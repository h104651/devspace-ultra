// Only bounded version diagnostics from a successfully drained fixed runner.
// Java >=9 uses --version (stdout); adb also prints a local installation path.
// Never copy adb paths, host OS metadata, or JVM vendor/runtime details to artifacts.
const OUTPUTS: Readonly<Record<string,string>> = Object.freeze({
  node_version:'stdout.txt', python_version:'python-version.txt',
  java_version:'java-version.txt', adb_version:'adb-version.txt'
});
export function stagedVersionArtifactName(id:string):string|undefined {
  return Object.prototype.hasOwnProperty.call(OUTPUTS,id)?OUTPUTS[id]:undefined;
}
export function formatStagedVersionArtifact(id:string,stdout:string):string {
  if(typeof stdout!=='string'||stdout.length>4096||stdout.includes('\0'))
    throw new Error('STAGED_VERSION_OUTPUT_DENIED');
  if(id==='node_version'&&/^v[0-9]+\.[0-9]+\.[0-9]+\r?\n?$/.test(stdout)) return stdout;
  if(id==='python_version'&&/^Python [0-9]+\.[0-9]+\.[0-9]+\r?\n?$/.test(stdout)) return stdout;
  const lines=stdout.replace(/\r\n/g,'\n').trimEnd().split('\n');
  if(id==='java_version'&&lines.length===3) {
    const version=/^(?:openjdk|java) ([0-9]+(?:\.[0-9]+){0,3}(?:\+[0-9]+)?) [0-9]{4}-[0-9]{2}-[0-9]{2}(?: LTS)?$/.exec(lines[0]);
    if(version&&/^(?:OpenJDK|Java\(TM\)) Runtime Environment /.test(lines[1])&&/^(?:OpenJDK|Java HotSpot\(TM\)) .+ VM /.test(lines[2]))
      return 'Java '+version[1]+'\n';
  }
  if(id==='adb_version'&&lines.length>=2&&lines.length<=4) {
    const protocol=/^Android Debug Bridge version ([0-9]+\.[0-9]+\.[0-9]+)$/.exec(lines[0]);
    const version=/^Version ([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9]+)?)$/.exec(lines[1]);
    if(protocol&&version&&lines.slice(2).every(line=>/^(?:Installed as |Running on ).+/.test(line)))
      return 'Android Debug Bridge '+protocol[1]+'\nVersion '+version[1]+'\n';
  }
  throw new Error('STAGED_VERSION_OUTPUT_DENIED');
}
