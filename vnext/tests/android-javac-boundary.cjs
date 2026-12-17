// Exact known JDK 21 Windows ZipFS close failure. Generic compiler failures
// remain FAIL; this classification does not grant permissions or allow fallback.
const path=require('node:path');
function isAndroidJarZipfsCloseDenied({arch,code,exitCode,diagnostics,expectedJar}){
  if(arch!=='x64'||code!=='LOCAL_PROCESS_FAILED'||exitCode!==1||typeof diagnostics!=='string'||typeof expectedJar!=='string')return false;
  const denied=diagnostics.match(/java\.nio\.file\.AccessDeniedException:\s*([^\r\n]+)/);
  return Boolean(denied&&denied[1].trim().toLowerCase()===expectedJar.toLowerCase()&&
    /NATIVE_RUNNER_OFFLINE_TOKEN_VERIFIED/.test(diagnostics)&&
    /Fatal Error: Cannot close compiler resources/.test(diagnostics)&&
    /sun\.nio\.fs\.WindowsLinkSupport\.getRealPath/.test(diagnostics)&&
    /sun\.nio\.fs\.WindowsPath\.toRealPath/.test(diagnostics)&&
    /jdk\.nio\.zipfs\.ZipFileSystemProvider\.(?:lambda\$)?removeFileSystem/.test(diagnostics)&&
    /jdk\.nio\.zipfs\.ZipFileSystem\.close/.test(diagnostics)&&
    /JavacFileManager\$ArchiveContainer\.close/.test(diagnostics)&&
    /NATIVE_RUNNER_CHILD_EXIT 0x00000003\b/.test(diagnostics));
}
module.exports={isAndroidJarZipfsCloseDenied};
