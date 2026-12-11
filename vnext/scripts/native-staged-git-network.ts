import * as fs from 'fs';
import * as path from 'path';
import { GitBranchAdapter,GitBranchLease } from './execute-git-branch-mutations';
import { GitNetworkBroker,GitNetworkLease } from './execute-git-network';
import { GitNetworkIntent,GitNetworkPolicy,parseGitNetworkIntent,validateGitNetworkEndpoint,authorizeGitNetworkIntent } from './plan-git-network';
import { createPinnedGitHttpsTransport, createIsolatedTestPinnedGitHttpsTransport, ProtectedGitCredentialProvider, IsolatedTestTlsTarget } from './git-https-transport';
import { verifyGitPack,preflightGitPackExpansion } from './git-smart-http';
import { collectStagedGitSnapshot,validateCommitTree } from './git-branch-snapshot';
import { createNativeStagedGitAdapter,StagedGitPolicy } from './native-staged-git-adapter';
import { TaskExecutor } from '../src/local-agent/task-executor';

type Transport=ReturnType<typeof createPinnedGitHttpsTransport>;
const MAX_PACK=32*1024*1024;
function exactOid(value:string):string {
  if(!/^[a-f0-9]{40}$/.test(value)||/^0+$/.test(value))throw new Error('GIT_NETWORK_OBJECT_DENIED');
  return value;
}
function dir(input:string):string {
  if(!path.isAbsolute(input)||!fs.lstatSync(input).isDirectory()||fs.lstatSync(input).isSymbolicLink()||
     path.relative(input,fs.realpathSync(input))!=='')throw new Error('GIT_NETWORK_STAGE_DIR_DENIED');
  return input;
}
function regular(file:string,limit:number):Buffer {
  const s=fs.lstatSync(file);
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>limit||path.relative(file,fs.realpathSync(file))!=='')
    throw new Error('GIT_NETWORK_STAGE_FILE_DENIED');
  const bytes=fs.readFileSync(file);
  if(bytes.length!==s.size)throw new Error('GIT_NETWORK_STAGE_FILE_CHANGED');
  return bytes;
}
function writeNew(file:string,bytes:Buffer):void {
  const fd=fs.openSync(file,'wx',0o600);
  try {fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function exists(file:string):boolean {
  try{fs.lstatSync(file);return true;}catch(e:any){if(e.code==='ENOENT')return false;throw e;}
}
function objectSet(output:string):Set<string> {
  const lines=output.trim().split(/\r?\n/);
  if(!output.trim()||lines.length>10000)throw new Error('GIT_NETWORK_GRAPH_LIMIT');
  return new Set(lines.map(exactOid));
}
function frozenPolicy(input:GitNetworkPolicy):GitNetworkPolicy {
  return Object.freeze({projectId:input.projectId,remotes:Object.freeze(input.remotes.map(remote=>
    Object.freeze({id:remote.id,url:validateGitNetworkEndpoint(remote.url),
      approvedBranches:Object.freeze([...remote.approvedBranches]),operations:Object.freeze([...remote.operations])})))});
}

// Internal binding of one locally provisioned transport and fenced native Git
// adapter. No MCP registration, environment credential helper, or host fallback.
// Synthetic fixtures can use this same coordinator with real disposable git.
export function bindStagedGitNetworkBroker(payload:unknown,inputPolicy:GitNetworkPolicy,adapter:GitBranchAdapter,transport:Transport):GitNetworkBroker {
  const intent=Object.freeze(parseGitNetworkIntent(payload)),policy=frozenPolicy(inputPolicy);
  const matches=policy.remotes.filter(r=>r.id===intent.remoteId);
  const ref='refs/heads/'+intent.branch;
  if(policy.projectId!==intent.projectId||matches.length!==1||!matches[0].approvedBranches.includes(intent.branch)||
     !matches[0].operations.includes(intent.operation)||transport.endpoint!==matches[0].url||transport.ref!==ref||
     JSON.stringify(transport.intent)!==JSON.stringify(intent))throw new Error('GIT_NETWORK_BINDING_DENIED');
  let acquired=false;
  return {async acquire(projectId:string):Promise<GitNetworkLease> {
    if(acquired||projectId!==intent.projectId)throw new Error('GIT_NETWORK_BINDING_DENIED');
    acquired=true;
    // The existing native adapter owns the shared durable writer fence.
    const lease=await adapter.acquire(projectId);
    if(!lease.indexWorkspace||!lease.query||!lease.approvedTargets.includes(intent.branch)) {
      await lease.finish('quarantine');throw new Error('GIT_NETWORK_LOCAL_POLICY_DENIED');
    }
    let root:string,gitDir:string;
    try {root=dir(lease.indexWorkspace.root);gitDir=dir(path.join(root,'.git'));}
    catch(error){await lease.finish('quarantine');throw error;}
    let closed=false;
    const check=()=>{if(closed)throw new Error('GIT_NETWORK_LEASE_CLOSED');};
    const common=['--no-pager','--no-replace-objects','--literal-pathspecs','--git-dir=.git','--work-tree=.',
      '-c','protocol.allow=never','-c','core.fsmonitor=false','-c','gc.auto=0','-c','maintenance.auto=false',
      '-c','core.hooksPath='+lease.emptyHooksDirectory,'-c','submodule.recurse=false','-c','commit.gpgsign=false'];
    const query=async(args:string[])=>{check();return lease.query!([...common,...args]);};
    const rawQuery=(args:readonly string[])=>{check();return lease.query!(args);};
    const localSnapshot=()=>collectStagedGitSnapshot(root,intent.expectedLocalHead,intent.branch,rawQuery);
    const commits=async()=>{
      const output=await query(['cat-file','--batch-all-objects','--batch-check=%(objectname) %(objecttype)','--unordered']);
      const lines=output.trim().split(/\r?\n/);
      if(!output.trim()||lines.length>10000)throw new Error('GIT_NETWORK_GRAPH_LIMIT');
      const result=new Set<string>();
      for(const line of lines) {
        const m=/^([a-f0-9]{40}) (commit|tree|blob|tag)$/.exec(line);
        if(!m)throw new Error('GIT_NETWORK_GRAPH_INVALID');
        if(m[2]==='commit')result.add(m[1]);
      }
      return result;
    };
    const observe=async(remoteHead:string)=>{
      check();exactOid(remoteHead);
      const snapshot=await localSnapshot();
      const available=await commits();
      if(!available.has(snapshot.head)||snapshot.targetHead!==snapshot.head||snapshot.targetCheckedOutElsewhere)
        throw new Error('GIT_NETWORK_LOCAL_STATE_DENIED');
      let localIsAncestorOfRemote=false,remoteIsAncestorOfLocal=false;
      if(available.has(remoteHead)) {
        localIsAncestorOfRemote=objectSet(await query(['rev-list',remoteHead,'--'])).has(snapshot.head);
        remoteIsAncestorOfLocal=objectSet(await query(['rev-list',snapshot.head,'--'])).has(remoteHead);
      }
      return {currentBranch:snapshot.currentBranch,localHead:snapshot.head,remoteHead,clean:snapshot.clean,
        operationInProgress:snapshot.operationInProgress,localIsAncestorOfRemote,remoteIsAncestorOfLocal};
    };
    const exactCall=(endpoint:string,requestedRef:string,remoteHead?:string)=>{
      check();if(endpoint!==transport.endpoint||requestedRef!==ref||remoteHead!==undefined&&remoteHead!==intent.expectedRemoteHead)
        throw new Error('GIT_NETWORK_BINDING_DENIED');
    };
    const importPack=async(pack:Buffer,head:string)=>{
      preflightGitPackExpansion(pack);exactOid(head);
      // Import in a new directory inside the staged .git, under the common
      // writer fence. No helper, arbitrary filename, ref update or network.
      const staging=fs.mkdtempSync(path.join(gitDir,'dsu-network-'));
      const source=path.join(staging,'incoming.pack'),index=path.join(staging,'incoming.idx');
      writeNew(source,pack);
      const hash=pack.subarray(-20).toString('hex');
      if((await query(['index-pack','--strict','--threads=1',source])).trim()!==hash)throw new Error('GIT_NETWORK_PACK_INDEX_MISMATCH');
      regular(index,MAX_PACK);
      const report=await query(['verify-pack','-v',index]);
      const ids=new Set<string>();
      let expandedBytes=0;
      for(const line of report.split(/\r?\n/).filter(Boolean)) {
        const m=/^([a-f0-9]{40}) +(commit|tree|blob|tag) +([0-9]+) +[0-9]+ +[0-9]+(?: +[0-9]+ +[a-f0-9]{40})?$/.exec(line);
        if(m){
          if(ids.has(m[1]))throw new Error('GIT_NETWORK_PACK_DUPLICATE');
          const size=Number(m[3]);expandedBytes+=size;
          if(!Number.isSafeInteger(size)||size>16*1024*1024||expandedBytes>128*1024*1024||ids.size>=10000)
            throw new Error('GIT_NETWORK_PACK_EXPANSION_LIMIT');
          ids.add(m[1]);continue;
        }
        if(/^(?:non delta: [0-9]+ objects?|chain length = [0-9]+: [0-9]+ objects?)$/.test(line)||line.endsWith(': ok'))continue;
        throw new Error('GIT_NETWORK_PACK_REPORT_INVALID');
      }
      if(ids.size!==pack.readUInt32BE(8)||!ids.has(head))throw new Error('GIT_NETWORK_PACK_HEAD_MISSING');
      const objects=dir(path.join(gitDir,'objects')),packs=dir(path.join(objects,'pack'));
      const dest=path.join(packs,'pack-'+hash+'.pack'),destIndex=path.join(packs,'pack-'+hash+'.idx');
      if(exists(dest)||exists(destIndex)) {
        if(!exists(dest)||!exists(destIndex)||!regular(dest,MAX_PACK).equals(pack)||
           !regular(destIndex,MAX_PACK).equals(regular(index,MAX_PACK)))throw new Error('GIT_NETWORK_PACK_COLLISION');
      } else {
        // No other cooperating writer may enter while the lease is held.
        // Partial publication retains the fence for reconciliation.
        fs.renameSync(source,dest);fs.renameSync(index,destIndex);
      }
      const reachable=objectSet(await query(['rev-list','--objects','--no-object-names',head,'--']));
      if([...ids].some(id=>!reachable.has(id))||!((await commits()).has(head)))throw new Error('GIT_NETWORK_PACK_UNREACHABLE_OBJECT');
      await validateCommitTree(head,query);
      fs.rmSync(staging,{recursive:true,force:false});
    };
    const exportPack=async()=>{
      const staging=fs.mkdtempSync(path.join(gitDir,'dsu-network-'));
      const bundle=path.join(staging,'outgoing.bundle');
      await query(['bundle','create','--version=2',bundle,ref,'^'+intent.expectedRemoteHead]);
      const bytes=regular(bundle,MAX_PACK+65536),split=bytes.indexOf(Buffer.from('\n\n'));
      if(split<0||split>65536)throw new Error('GIT_NETWORK_BUNDLE_HEADER_DENIED');
      const lines=bytes.subarray(0,split).toString('utf8').split('\n');
      if(lines.length!==3||lines[0]!=='# v2 git bundle'||
         !lines[1].startsWith('-'+intent.expectedRemoteHead+' ')||
         /[\u0000-\u001f\u007f\ufffd]/.test(lines[1])||
         lines[2]!==intent.expectedLocalHead+' '+ref)throw new Error('GIT_NETWORK_BUNDLE_HEAD_DENIED');
      const pack=Buffer.from(bytes.subarray(split+2));verifyGitPack(pack);
      fs.rmSync(staging,{recursive:true,force:false});
      return pack;
    };
    return {
      policy,
      async observe(requested,endpoint,requestedRef) {
        exactCall(endpoint,requestedRef);
        if(JSON.stringify(parseGitNetworkIntent(requested))!==JSON.stringify(intent))throw new Error('GIT_NETWORK_BINDING_DENIED');
        return observe(await transport.observe());
      },
      async fetchPinned(endpoint,requestedRef,expectedRemoteHead) {
        exactCall(endpoint,requestedRef,expectedRemoteHead);
        if(intent.operation==='git_push')throw new Error('GIT_NETWORK_OPERATION_DENIED');
        await importPack(await transport.fetchPinned(),expectedRemoteHead);
      },
      async fastForward(expectedLocalHead,expectedRemoteHead) {
        check();
        if(intent.operation!=='git_pull_ff'||expectedLocalHead!==intent.expectedLocalHead||expectedRemoteHead!==intent.expectedRemoteHead)
          throw new Error('GIT_NETWORK_BINDING_DENIED');
        authorizeGitNetworkIntent(intent,policy,await observe(expectedRemoteHead));
        await validateCommitTree(expectedRemoteHead,query);
        await query(['merge','--ff-only','--no-edit','--no-autostash','--no-stat',expectedRemoteHead]);
      },
      async pushFastForwardCas(endpoint,requestedRef,expectedRemoteHead,expectedLocalHead) {
        exactCall(endpoint,requestedRef,expectedRemoteHead);
        if(intent.operation!=='git_push'||expectedLocalHead!==intent.expectedLocalHead)throw new Error('GIT_NETWORK_BINDING_DENIED');
        authorizeGitNetworkIntent(intent,policy,await observe(expectedRemoteHead));
        const pack=await exportPack();
        authorizeGitNetworkIntent(intent,policy,await observe(expectedRemoteHead));
        await transport.pushCas(pack);
      },
      async hasFetchedObject(head) {
        check();if(head!==intent.expectedRemoteHead)throw new Error('GIT_NETWORK_BINDING_DENIED');
        return (await commits()).has(head);
      },
      async finish(disposition) {
        check();closed=true;await lease.finish(disposition);
      }
    };
  }};
}
export function createNativeHttpsGitNetworkBroker(payload:unknown,policy:GitNetworkPolicy,staged:StagedGitPolicy,
  credentials:ProtectedGitCredentialProvider,executor:TaskExecutor,signal?:AbortSignal,tlsTarget?:IsolatedTestTlsTarget):GitNetworkBroker {
  const intent=parseGitNetworkIntent(payload);
  if(staged.projectId!==intent.projectId||!staged.approvedTargets.includes(intent.branch))throw new Error('GIT_NETWORK_LOCAL_POLICY_DENIED');
  const fixed=frozenPolicy(policy);
  const transport = tlsTarget
    ? createIsolatedTestPinnedGitHttpsTransport(intent,fixed,credentials,tlsTarget,signal)
    : createPinnedGitHttpsTransport(intent,fixed,credentials,signal);
  return bindStagedGitNetworkBroker(intent,fixed,createNativeStagedGitAdapter(executor,staged,signal),transport);
}
