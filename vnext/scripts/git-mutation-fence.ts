import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { GitBranchAdapter, GitBranchLease } from './execute-git-branch-mutations';

// The protected directory is provisioned by local operator policy, never by
// an MCP task. Its ACL must deny the child identity writes and deletion.
// A single staged-execution fence deliberately serializes Git mutations even
// across project aliases; every competing workspace writer must honor it
// before enabling the production adapter. No automatic stale lock recovery.
export interface DurableStagedFence {
  finish(disposition:'release'|'quarantine'):Promise<void>;
}
function protectedRoot(protectedDirectory:string):string {
  if (!path.isAbsolute(protectedDirectory)) throw new Error('GIT_FENCE_DIRECTORY_DENIED');
  const root=fs.realpathSync(protectedDirectory);
  if (path.relative(root,path.resolve(protectedDirectory))!==''||
      !fs.lstatSync(root).isDirectory()||fs.lstatSync(protectedDirectory).isSymbolicLink()) {
    throw new Error('GIT_FENCE_DIRECTORY_DENIED');
  }
  return root;
}
// All cooperating staged writers use the *same* filename, even for project
// aliases. The policy must provision one shared protected directory.
export function acquireDurableStagedFence(protectedDirectory:string,projectId:string,kind:'git'|'toolchain'):DurableStagedFence {
  const root=protectedRoot(protectedDirectory);
  if(!/^[a-z0-9_.-]{1,128}$/.test(projectId)) throw new Error('GIT_FENCE_PROJECT_DENIED');
  const lockPath=path.join(root,'git-mutation.lock');
  const owner=JSON.stringify({projectId,kind,pid:process.pid,nonce:crypto.randomUUID(),createdAt:Date.now()});
  let fd:number;
  try {fd=fs.openSync(lockPath,'wx',0o600);}
  catch(err:any) {
    if(err.code==='EEXIST') throw new Error('GIT_MUTATION_FENCE_HELD');
    throw err;
  }
  try {fs.writeFileSync(fd,owner,'utf8');fs.fsyncSync(fd);}
  finally {fs.closeSync(fd);}
  let finished=false;
  return {async finish(disposition) {
    if(finished) throw new Error('GIT_MUTATION_LEASE_CLOSED');
    finished=true;
    if(disposition!=='release')return;
    const stat=fs.lstatSync(lockPath);
    if(protectedRoot(root)!==root||!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||
       fs.readFileSync(lockPath,'utf8')!==owner) throw new Error('GIT_MUTATION_FENCE_OWNER_UNCERTAIN');
    fs.unlinkSync(lockPath);
  }};
}
export function withDurableGitFence(protectedDirectory: string, inner: GitBranchAdapter): GitBranchAdapter {
  const root=protectedRoot(protectedDirectory);
  return {
    async acquire(projectId: string): Promise<GitBranchLease> {
      const fence=acquireDurableStagedFence(root,projectId,'git');
      // Failure to acquire the inner lease is conservatively uncertain.
      const lease=await inner.acquire(projectId);
      let finished=false;
      return {
        approvedTargets: lease.approvedTargets,
        emptyHooksDirectory: lease.emptyHooksDirectory,
        indexWorkspace: lease.indexWorkspace,
        query: lease.query ? (args) => {
          if (finished) throw new Error('GIT_MUTATION_LEASE_CLOSED');
          return lease.query!(args);
        } : undefined,
        snapshot(intent) {
          if (finished) throw new Error('GIT_MUTATION_LEASE_CLOSED');
          return lease.snapshot(intent);
        },
        run(args) {
          if (finished) throw new Error('GIT_MUTATION_LEASE_CLOSED');
          return lease.run(args);
        },
        async finish(disposition) {
          if (finished) throw new Error('GIT_MUTATION_LEASE_CLOSED');
          finished=true;
          await lease.finish(disposition);
          await fence.finish(disposition);
        }
      };
    }
  };
}
