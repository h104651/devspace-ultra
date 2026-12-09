import * as https from 'https';
import { Resolver } from 'dns/promises';
import { isIPv4 } from 'net';
import { GitNetworkPolicy,parseGitNetworkIntent,validateGitNetworkEndpoint } from './plan-git-network';
import { SmartGitService,parseSmartGitAdvertisement,makePinnedFetchRequest,parsePinnedFetchResponse,makeCasPushRequest,verifyCasPushResponse } from './git-smart-http';

export interface ProtectedGitCredential {username:string;token:string;}
export interface ProtectedGitCredentialProvider {
  // Locally provisioned short-lived, repository/service-limited credential.
  // No credential is supplied by the MCP task or inherited environment.
  getCredential(projectId:string,remoteId:string,endpoint:string,service:SmartGitService):Promise<ProtectedGitCredential>;
}
export function publicBrokerIPv4(address:string):boolean {
  if(!isIPv4(address))return false;
  const [a,b,c]=address.split('.').map(Number);
  return !(a===0||a===10||a===127||a>=224||a===100&&b>=64&&b<=127||
    a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&(b===168||b===0&&(c===0||c===2)||b===88&&c===99)||
    a===198&&(b===18||b===19||b===51&&c===100)||a===203&&b===0&&c===113);
}
function checkCancelled(signal?:AbortSignal):void {if(signal?.aborted)throw new Error('GIT_NETWORK_CANCELLED');}
async function pinHost(host:string,signal?:AbortSignal):Promise<string> {
  checkCancelled(signal);
  const resolver=new Resolver({timeout:2500,tries:2});
  let addresses:string[];
  const cancel=()=>resolver.cancel();
  signal?.addEventListener('abort',cancel,{once:true});
  try {addresses=await resolver.resolve4(host);}
  catch {checkCancelled(signal);throw new Error('GIT_HTTPS_DNS_FAILED');}
  finally {signal?.removeEventListener('abort',cancel);}
  checkCancelled(signal);
  if(!addresses.length||addresses.length>16||addresses.some(ip=>!publicBrokerIPv4(ip)))throw new Error('GIT_HTTPS_DNS_DENIED');
  return addresses[0];
}
function basicAuth(credential:ProtectedGitCredential):string {
  if(!credential||typeof credential.username!=='string'||typeof credential.token!=='string'||
     !/^[A-Za-z0-9_.-]{1,128}$/.test(credential.username)||!/^[\x21-\x7e]{1,4096}$/.test(credential.token))
    throw new Error('GIT_HTTPS_CREDENTIAL_DENIED');
  return 'Basic '+Buffer.from(credential.username+':'+credential.token,'utf8').toString('base64');
}
export interface IsolatedTestTlsTarget {
  address: string;
  port: number;
  ca: string | Buffer;
}
async function request(endpoint:string,service:SmartGitService,credential:ProtectedGitCredential,body?:Buffer,signal?:AbortSignal,tlsTarget?:IsolatedTestTlsTarget):Promise<Buffer> {
  const url=new URL(validateGitNetworkEndpoint(endpoint));
  const address=tlsTarget ? tlsTarget.address : await pinHost(url.hostname,signal),isPost=body!==undefined;
  const port=tlsTarget ? tlsTarget.port : 443;
  checkCancelled(signal);
  const limit=isPost&&service==='git-upload-pack'?32*1024*1024+65536:2*1024*1024;
  const mime='application/x-'+service+'-'+(isPost?'result':'advertisement');
  const path=url.pathname+(isPost?'/'+service:'/info/refs?service='+service);
  const authorization=basicAuth(credential);
  const agent=new https.Agent({keepAlive:false,maxSockets:1});
  try {
    return await new Promise<Buffer>((resolve,reject)=>{
      let completed=false,timer:ReturnType<typeof setTimeout>|undefined;
      const finish=(err?:Error,data?:Buffer)=>{
        if(completed)return;
        completed=true;if(timer)clearTimeout(timer);
        signal?.removeEventListener('abort',cancel);
        if(err)reject(err);else resolve(data!);
      };
      const req=https.request({
        hostname:url.hostname,port,servername:url.hostname,path,method:isPost?'POST':'GET',
        agent,family:4,rejectUnauthorized:true,minVersion:'TLSv1.2',maxHeaderSize:16384,
        ...(tlsTarget ? { ca: tlsTarget.ca } : {}),
        lookup:(host:string,options:any,cb:any)=>{
          if(host!==url.hostname){cb(new Error('GIT_HTTPS_HOST_MISMATCH'));return;}
          if(options?.all)cb(null,[{address,family:4}]);else cb(null,address,4);
        },
        headers:{Authorization:authorization,Accept:mime,'Accept-Encoding':'identity','User-Agent':'DevSpace-Git-Broker/1',
          ...(isPost?{'Content-Type':'application/x-'+service+'-request','Content-Length':String(body!.length)}:{})}
      },res=>{
        const fail=(code:string)=>{finish(new Error(code));res.destroy();req.destroy();};
        const ct=String(res.headers['content-type']||'').split(';')[0].trim().toLowerCase();
        const encoding=String(res.headers['content-encoding']||'identity').toLowerCase();
        if(res.statusCode!==200||ct!==mime||encoding!=='identity'){fail('GIT_HTTPS_RESPONSE_DENIED');return;}
        const length=res.headers['content-length'];
        if(length!==undefined&&(!/^[0-9]+$/.test(length)||Number(length)>limit)){fail('GIT_HTTPS_RESPONSE_LIMIT');return;}
        let size=0;const chunks:Buffer[]=[];
        res.on('data',(chunk:Buffer)=>{
          if(completed)return;
          size+=chunk.length;if(size>limit){fail('GIT_HTTPS_RESPONSE_LIMIT');return;}
          chunks.push(chunk);
        });
        res.once('end',()=>{if(completed)return;if(length!==undefined&&size!==Number(length))fail('GIT_HTTPS_RESPONSE_TRUNCATED');else finish(undefined,Buffer.concat(chunks,size));});
        res.once('aborted',()=>fail('GIT_HTTPS_RESPONSE_TRUNCATED'));
        res.once('error',()=>fail('GIT_HTTPS_RESPONSE_FAILED'));
      });
      req.once('socket',socket=>{
        socket.once('secureConnect',()=>{
          if(socket.remoteAddress!==address){finish(new Error('GIT_HTTPS_PEER_MISMATCH'));req.destroy();}
        });
      });
      req.once('error',()=>finish(new Error('GIT_HTTPS_REQUEST_FAILED')));
      timer=setTimeout(()=>{finish(new Error('GIT_HTTPS_DEADLINE'));req.destroy();},30000);
      const cancel=()=>{finish(new Error('GIT_NETWORK_CANCELLED'));req.destroy();};
      signal?.addEventListener('abort',cancel,{once:true});
      if(signal?.aborted)cancel();else req.end(body);
    });
  } finally {agent.destroy();}
}
// Bound to one approved immutable intent; not a general HTTP client.
// No redirects, proxy, arbitrary URL/credential, raw shell or auto retry.
// Local pack validation and FF proof are still required before activation.
function buildPinnedTransport(payload:unknown,policy:GitNetworkPolicy,credentials:ProtectedGitCredentialProvider,signal?:AbortSignal,tlsTarget?:IsolatedTestTlsTarget) {
  const intent=Object.freeze(parseGitNetworkIntent(payload));
  const matches=policy.remotes.filter(r=>r.id===intent.remoteId);
  if(policy.projectId!==intent.projectId||matches.length!==1||
     !matches[0].approvedBranches.includes(intent.branch)||!matches[0].operations.includes(intent.operation))
    throw new Error('GIT_HTTPS_POLICY_DENIED');
  const endpoint=validateGitNetworkEndpoint(matches[0].url),ref='refs/heads/'+intent.branch;
  const service:SmartGitService=intent.operation==='git_push'?'git-receive-pack':'git-upload-pack';
  const ask=async(body?:Buffer)=>{
    checkCancelled(signal);
    let credential:ProtectedGitCredential,timer:ReturnType<typeof setTimeout>|undefined;
    let cancel:()=>void=()=>{};
    try {
      credential=await Promise.race([credentials.getCredential(intent.projectId,intent.remoteId,endpoint,service),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('credential deadline')),10000);
          cancel=()=>reject(new Error('GIT_NETWORK_CANCELLED'));signal?.addEventListener('abort',cancel,{once:true});
          if(signal?.aborted)cancel();})]);
    } catch {checkCancelled(signal);throw new Error('GIT_HTTPS_CREDENTIAL_UNAVAILABLE');}
    finally {if(timer)clearTimeout(timer);signal?.removeEventListener('abort',cancel);}
    checkCancelled(signal);
    return request(endpoint,service,credential,body,signal,tlsTarget);
  };
  const observe=async()=>parseSmartGitAdvertisement(await ask(),service,ref).head;
  return Object.freeze({
    intent,endpoint,ref,observe,
    async fetchPinned():Promise<Buffer> {
      if(intent.operation==='git_push')throw new Error('GIT_HTTPS_OPERATION_DENIED');
      if(await observe()!==intent.expectedRemoteHead)throw new Error('GIT_HTTPS_REMOTE_HEAD_CHANGED');
      const pack=parsePinnedFetchResponse(await ask(makePinnedFetchRequest(intent.expectedRemoteHead)));
      if(await observe()!==intent.expectedRemoteHead)throw new Error('GIT_HTTPS_REMOTE_HEAD_CHANGED');
      return pack;
    },
    // Internal primitive. NOT independent authorization; broker must hold
    // shared fence and prove clean state, pinned HEAD and remote ancestry.
    async pushCas(pack:Buffer):Promise<void> {
      if(intent.operation!=='git_push')throw new Error('GIT_HTTPS_OPERATION_DENIED');
      if(await observe()!==intent.expectedRemoteHead)throw new Error('GIT_HTTPS_REMOTE_HEAD_CHANGED');
      verifyCasPushResponse(await ask(makeCasPushRequest(ref,intent.expectedRemoteHead,intent.expectedLocalHead,pack)),ref);
      if(await observe()!==intent.expectedLocalHead)throw new Error('GIT_HTTPS_PUSH_UNCERTAIN');
    }
  });
}
export function createPinnedGitHttpsTransport(payload:unknown,policy:GitNetworkPolicy,credentials:ProtectedGitCredentialProvider,signal?:AbortSignal) {
  return buildPinnedTransport(payload,policy,credentials,signal);
}
// Isolated local loopback TLS verification helper ONLY; rejects non-loopback addresses.
export function createIsolatedTestPinnedGitHttpsTransport(payload:unknown,policy:GitNetworkPolicy,credentials:ProtectedGitCredentialProvider,tlsTarget:IsolatedTestTlsTarget,signal?:AbortSignal) {
  if(!tlsTarget||tlsTarget.address!=='127.0.0.1'||!Number.isInteger(tlsTarget.port)||tlsTarget.port<=0||tlsTarget.port>65535||!tlsTarget.ca)
    throw new Error('GIT_HTTPS_TEST_TARGET_DENIED');
  return buildPinnedTransport(payload,policy,credentials,signal,tlsTarget);
}
