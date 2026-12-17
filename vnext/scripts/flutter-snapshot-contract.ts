// Local trusted preparation contract; no MCP profile or activation.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FLUTTER_SNAPSHOT_PIN=Object.freeze({
  flutter:'3.44.9',dart:'3.12.2',
  framework:'6b182d2c7585eba26d4edce0f97630effd256c33',
  engine:'5a2a6a42cce67f965cf540fcecf616faca624aa1',
  x64ArchiveSha256:'8ef1107d226654736755bc51b969d6bd46787ff0241650f942e774fb0ca7d0ac'
});
const FILES=Object.freeze({
  dart:'bin/cache/dart-sdk/bin/dart.exe',
  snapshot:'bin/cache/flutter_tools.snapshot',
  config:'packages/flutter_tools/.dart_tool/package_config.json',
  stamp:'bin/cache/engine.stamp',
  installed:'bin/cache/engine-dart-sdk.stamp',
  engine:'bin/internal/engine.version',
  version:'bin/cache/dart-sdk/version',
  framework:'bin/cache/flutter.version.json'
});
const limits:Record<keyof typeof FILES,number>={dart:128<<20,snapshot:128<<20,config:2<<20,stamp:4096,
  installed:4096,engine:4096,version:4096,framework:16384};
export type FlutterSnapshotSeal=Readonly<Record<keyof typeof FILES,string>>;
function deny():never {throw new Error('FLUTTER_PREPARED_SNAPSHOT_DENIED');}
function within(parent:string,child:string):boolean {
  const rel=path.relative(parent,child);
  return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));
}
export function directFlutterDirectory(dir:string):string {
  if(!path.isAbsolute(dir)||path.resolve(dir)!==dir)deny();
  // Check every ancestor, not only the final component.
  for(let p=dir;;p=path.dirname(p)) {
    const info=fs.lstatSync(p);
    if(!info.isDirectory()||info.isSymbolicLink())deny();
    if(path.dirname(p)===p)break;
  }
  if(path.relative(dir,fs.realpathSync(dir))!=='')deny();
  return dir;
}
function regular(file:string,max:number):Buffer {
  directFlutterDirectory(path.dirname(file));
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size<1||st.size>max||
     path.relative(file,fs.realpathSync(file))!=='')deny();
  const bytes=fs.readFileSync(file);
  if(bytes.length!==st.size)deny();
  return bytes;
}
export function assertNativeFlutterPe(bytes:Buffer,arch:string):void {
  if(!['x64','arm64'].includes(arch)||bytes.length<64||bytes.readUInt16LE(0)!==0x5a4d)deny();
  const pe=bytes.readUInt32LE(0x3c);
  if(pe>bytes.length-6||bytes.readUInt32LE(pe)!==0x4550||
     bytes.readUInt16LE(pe+4)!==(arch==='arm64'?0xaa64:0x8664))deny();
}
function verifyPackageConfig(bytes:Buffer,config:string,sdk:string,pub:string) {
  const cfg=JSON.parse(bytes.toString('utf8'));
  if(cfg?.configVersion!==2||!Array.isArray(cfg.packages)||!cfg.packages.length||cfg.packages.length>1024)deny();
  const names=new Set<string>();
  for(const item of cfg.packages) {
    if(!item||typeof item.name!=='string'||!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(item.name)||names.has(item.name)||
       typeof item.rootUri!=='string'||item.rootUri.length>2048||typeof item.packageUri!=='string')deny();
    names.add(item.name);
    const uri=new URL(item.rootUri,pathToFileURL(config));
    if(uri.protocol!=='file:'||uri.host||uri.search||uri.hash)deny();
    const packageRoot=directFlutterDirectory(path.resolve(fileURLToPath(uri)));
    if(!within(sdk,packageRoot))deny();
    // The package URI must resolve within its declared local root.
    if(!/^(?:[a-zA-Z0-9_.-]+\/)*$/.test(item.packageUri)||
       item.packageUri.split('/').some((part:string)=>part==='..'||part==='.'))deny();
    const resolvedPackageDir=path.resolve(packageRoot,item.packageUri);
    if(!within(packageRoot,resolvedPackageDir))deny();
    // Asset-only pub dependencies (such as flutter_template_images) may omit lib/ on disk.
    for(let p=resolvedPackageDir;p!==packageRoot&&within(packageRoot,p);p=path.dirname(p)) {
      try {
        fs.lstatSync(p);
        const packageDir=directFlutterDirectory(p);
        if(!within(packageRoot,packageDir))deny();
        break;
      } catch (err:unknown) {
        if((err as NodeJS.ErrnoException)?.code==='ENOENT')continue;
        throw err;
      }
    }
  }
  if(!names.has('flutter_tools'))deny();
}
export function normalizeFlutterVersion(stdout:string,sdk:string):string {
  if(typeof stdout!=='string'||stdout.length>16384||stdout.includes('\0'))deny();
  const value=JSON.parse(stdout);
  if(!value||Array.isArray(value)||value.frameworkVersion!==FLUTTER_SNAPSHOT_PIN.flutter||
    value.flutterVersion!==FLUTTER_SNAPSHOT_PIN.flutter||value.dartSdkVersion!==FLUTTER_SNAPSHOT_PIN.dart||
    value.frameworkRevision!==FLUTTER_SNAPSHOT_PIN.framework||value.channel!=='stable'||
    typeof value.engineRevision!=='string'||!/^[a-f0-9]{40}$/.test(value.engineRevision)||
    typeof value.flutterRoot!=='string'||!path.isAbsolute(value.flutterRoot)||
    path.relative(sdk,path.resolve(value.flutterRoot))!=='')deny();
  // Discard SDK paths, repository URLs, arbitrary metadata and host details.
  return JSON.stringify({flutter:value.frameworkVersion,dart:value.dartSdkVersion,
    frameworkRevision:value.frameworkRevision,engineRevision:value.engineRevision,channel:value.channel})+'\n';
}
export function inspectPreparedFlutterSnapshot(root:string,arch:string,expected?:FlutterSnapshotSeal) {
  const sdk=directFlutterDirectory(path.join(directFlutterDirectory(root),'sdk','flutter'));
  // Tool package roots must be protected SDK content, not project-controlled
  // dependencies. Provision tool dependencies under the SDK itself.
  const pub=directFlutterDirectory(path.join(sdk,'tool-pub-cache'));
  const entries=Object.entries(FILES) as [keyof typeof FILES,string][];
  const seal={} as Record<keyof typeof FILES,string>;
  for(const [key,relative] of entries) {
    const file=path.join(sdk,...relative.split('/')),bytes=regular(file,limits[key]);
    seal[key]=createHash('sha256').update(bytes).digest('hex');
    if(expected&&(!Object.prototype.hasOwnProperty.call(expected,key)||expected[key]!==seal[key]))deny();
    if(key==='dart')assertNativeFlutterPe(bytes,arch);
    if(key==='config')verifyPackageConfig(bytes,file,sdk,pub);
    if(['stamp','installed','engine'].includes(key)&&bytes.toString().trim()!==FLUTTER_SNAPSHOT_PIN.engine)deny();
    if(key==='version'&&bytes.toString().trim()!==FLUTTER_SNAPSHOT_PIN.dart)deny();
    if(key==='framework') {
      const v=JSON.parse(bytes.toString());
      if(v?.frameworkRevision!==FLUTTER_SNAPSHOT_PIN.framework||v?.frameworkVersion!==FLUTTER_SNAPSHOT_PIN.flutter||
         v?.dartSdkVersion!==FLUTTER_SNAPSHOT_PIN.dart||v?.channel!=='stable')deny();
    }
  }
  if(expected&&Object.keys(expected).length!==entries.length)deny();
  const executable=path.join(sdk,...FILES.dart.split('/'));
  const args=['--packages='+path.join(sdk,...FILES.config.split('/')),path.join(sdk,...FILES.snapshot.split('/')),
    '--no-version-check','--suppress-analytics','--version','--machine'];
  return {sdk,executable,args,seal:Object.freeze(seal)};
}
