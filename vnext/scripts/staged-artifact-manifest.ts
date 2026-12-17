import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

// Read only after confirmed job drain, in an exclusive, protected staged
// workspace. No upload, arbitrary host reads, archives, or task-supplied roots.
export function collectStagedArtifactManifest(root:string, requested:readonly string[], approved:readonly string[]):{path:string;sizeBytes:number;sha256:string}[] {
  if(!path.isAbsolute(root)||!fs.lstatSync(root).isDirectory()||fs.lstatSync(root).isSymbolicLink()||
     path.relative(path.resolve(root),fs.realpathSync(root))!=='') throw new Error('ARTIFACT_ROOT_DENIED');
  if(!Array.isArray(requested)||requested.length<1||requested.length>32) throw new Error('ARTIFACT_COUNT_DENIED');
  const seen=new Set<string>();
  let total=0;
  return requested.map(relative=>{
    validateOutputPath(relative,approved,seen);
    let file=root;
    for(const part of relative.split('/')) {
      file=path.join(file,part);
      if(fs.lstatSync(file).isSymbolicLink()||path.relative(file,fs.realpathSync(file))!=='') throw new Error('ARTIFACT_PATH_DENIED');
    }
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.nlink!==1||stat.size>16*1024*1024||(total+=stat.size)>32*1024*1024) throw new Error('ARTIFACT_SIZE_OR_TYPE_DENIED');
    const bytes=fs.readFileSync(file), after=fs.lstatSync(file);
    if(bytes.length!==stat.size||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||after.ino!==stat.ino) throw new Error('ARTIFACT_CHANGED');
    return {path:relative,sizeBytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
  });
}

// Validate before launch, while holding the same exclusive writer fence used
// for the post-drain capture. Refuse pre-existing outputs; never delete or
// rename caller workspace files to manufacture freshness.
function validateOutputPath(relative:string,approved:readonly string[],seen:Set<string>):void {
    if(typeof relative!=='string'||relative.length>240||!(/^[A-Za-z0-9_-][A-Za-z0-9_. -]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_. -]*)*$/).test(relative)||
       relative.split('/').some(p=>/[. ]$/.test(p)||/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))||
       !approved.includes(relative)||seen.has(relative.toLowerCase())) throw new Error('ARTIFACT_PATH_DENIED');
    seen.add(relative.toLowerCase());
}

export function assertStagedArtifactOutputsAbsent(root:string,requested:readonly string[],approved:readonly string[]):void {
  if(!path.isAbsolute(root)||!fs.lstatSync(root).isDirectory()||fs.lstatSync(root).isSymbolicLink()||
     path.relative(path.resolve(root),fs.realpathSync(root))!=='') throw new Error('ARTIFACT_ROOT_DENIED');
  if(!Array.isArray(requested)||requested.length<1||requested.length>32) throw new Error('ARTIFACT_COUNT_DENIED');
  const seen=new Set<string>();
  for(const relative of requested) {
    validateOutputPath(relative,approved,seen);
    const parts=relative.split('/');
    let current=root;
    for(let i=0;i<parts.length;i++) {
      current=path.join(current,parts[i]);
      let stat:fs.Stats;
      try {stat=fs.lstatSync(current);}
      catch(error:any) {
        if(error?.code==='ENOENT') break;
        throw error;
      }
      if(stat.isSymbolicLink()||path.relative(current,fs.realpathSync(current))!=='')
        throw new Error('ARTIFACT_PATH_DENIED');
      if(i===parts.length-1) throw new Error('ARTIFACT_OUTPUT_ALREADY_EXISTS');
      if(!stat.isDirectory()) throw new Error('ARTIFACT_PATH_DENIED');
    }
  }
}
