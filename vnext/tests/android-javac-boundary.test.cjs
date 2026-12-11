const assert=require('node:assert/strict');
const {isAndroidJarZipfsCloseDenied:classify}=require('./android-javac-boundary.cjs');
const jar=String.raw`<FIXTURE_ROOT>\offline-context\sdk\android\platforms\android-36\android.jar`;
const lines=['[STDERR] NATIVE_RUNNER_OFFLINE_TOKEN_VERIFIED',
  '[STDERR] Fatal Error: Cannot close compiler resources',
  '[STDERR] java.nio.file.AccessDeniedException: '+jar,
  'at java.base/sun.nio.fs.WindowsLinkSupport.getRealPath(WindowsLinkSupport.java:288)',
  'at java.base/sun.nio.fs.WindowsPath.toRealPath(WindowsPath.java:947)',
  'at jdk.zipfs/jdk.nio.zipfs.ZipFileSystemProvider.lambda$removeFileSystem$0(ZipFileSystemProvider.java:324)',
  'at jdk.zipfs/jdk.nio.zipfs.ZipFileSystem.close(ZipFileSystem.java:526)',
  'at jdk.compiler/com.sun.tools.javac.file.JavacFileManager$ArchiveContainer.close(JavacFileManager.java:657)',
  '[STDERR] NATIVE_RUNNER_CHILD_EXIT 0x00000003'];
const known={arch:'x64',code:'LOCAL_PROCESS_FAILED',exitCode:1,diagnostics:lines.join('\n'),expectedJar:jar};
assert.equal(classify(known),true);
for(let i=0;i<lines.length;i++)assert.equal(classify({...known,diagnostics:lines.filter((_,j)=>i!==j).join('\n')}),false,'missing evidence '+i);
for(const altered of [{arch:'arm64'},{code:'LOCAL_PROCESS_TREE_UNCERTAIN'},{exitCode:3},{expectedJar:jar+'.other'},{diagnostics:'Process failed'},{diagnostics:known.diagnostics.replace('0x00000003','0x00000001')}])
  assert.equal(classify({...known,...altered}),false);
console.log('ANDROID_JAVAC_BOUNDARY_CONTRACT PASS');
