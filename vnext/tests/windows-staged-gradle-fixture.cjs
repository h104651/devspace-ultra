// Hosted fixture only. A real, pinned Gradle Wrapper and JDK run under the
// zero-capability AppContainer. This is a Java/Gradle test, NOT Android AGP.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {pathToFileURL}=require('node:url');
const VERSION='9.9.3';
const ZIP_SHA='4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b';
const JAR_SHA='621008afc4f5d59357fcf06ffa644dd5aade5e091bdc363742710445f73cdaf8';
function verifiedCopy(source,dest,sha,maxBytes) {
  const info=fs.lstatSync(source);
  assert.ok(info.isFile()&&!info.isSymbolicLink()&&info.size>0&&info.size<=maxBytes);
  assert.equal(fs.realpathSync(source).toLowerCase(),path.resolve(source).toLowerCase(),'Fixture source reparse denied');
  const bytes=fs.readFileSync(source);
  if(sha)assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),sha);
  fs.writeFileSync(dest,bytes,{flag:'wx'});
}
function stageGradleFixture(offline,workspace,jdk,port) {
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  assert.equal(process.platform,'win32');
  const src=process.env.DSU_FIXTURE_GRADLE_SOURCE;
  assert.ok(src&&path.isAbsolute(src));
  assert.ok(Number.isInteger(Number(port))&&Number(port)>0&&Number(port)<=65535);
  const sdk=path.join(offline,'sdk','gradle');
  fs.mkdirSync(sdk);
  const zip=path.join(sdk,'gradle-'+VERSION+'-bin.zip');
  verifiedCopy(path.join(src,path.basename(zip)),zip,ZIP_SHA,256*1024*1024);
  const wrapper=path.join(workspace,'gradlew.bat');
  const wrapperDir=path.join(workspace,'gradle','wrapper');
  fs.mkdirSync(wrapperDir,{recursive:true});
  verifiedCopy(path.join(src,'gradlew.bat'),wrapper,undefined,32768);
  verifiedCopy(path.join(src,'gradle-wrapper.jar'),path.join(wrapperDir,'gradle-wrapper.jar'),JAR_SHA,256*1024);
  // File URL only, protected ZIP, writable private Gradle cache. Wrapper
  // installation must verify the pinned checksum before using the archive.
  fs.writeFileSync(path.join(wrapperDir,'gradle-wrapper.properties'),[
    'distributionBase=GRADLE_USER_HOME','distributionPath=wrapper/dists',
    'distributionUrl='+pathToFileURL(zip).href,'distributionSha256Sum='+ZIP_SHA,
    'zipStoreBase=GRADLE_USER_HOME','zipStorePath=wrapper/dists','networkTimeout=10000',''
  ].join('\n'),{flag:'wx'});
  fs.writeFileSync(path.join(workspace,'settings.gradle'),"rootProject.name = 'dsu-offline-java-fixture'\n",{flag:'wx'});
  fs.writeFileSync(path.join(workspace,'gradle.properties'),[
    'org.gradle.daemon=false','org.gradle.jvmargs=','org.gradle.vfs.watch=false',
    'org.gradle.java.installations.auto-download=false','org.gradle.java.installations.auto-detect=false',
    'org.gradle.workers.max=2',''
  ].join('\n'),{flag:'wx'});
  const sourceDir=path.join(workspace,'src','main','java');
  fs.mkdirSync(sourceDir,{recursive:true});
  // Independent host assertions inspect actual javac class bytes and an
  // exclusive fresh result written by the Java child after its checks pass.
  // Do not add a fake Gradle implementation or use a host fallback.
  fs.writeFileSync(path.join(sourceDir,'Phase4Fixture.java'),[
    'import java.nio.file.*;',
    'import java.net.*;',
    'import java.io.IOException;',
    'public class Phase4Fixture {',
    '  static int sum(int a,int b) { return a+b; }',
    '  public static void main(String[] args) throws Exception {',
    '    if (sum(17,25)!=42 || sum(-2,3)!=1) throw new AssertionError("arithmetic");',
    '    if (!Files.isSameFile(Path.of(System.getProperty("java.home")),Path.of(args[0]))) throw new AssertionError("JDK identity");',
    '    if (!System.getProperty("os.arch").equalsIgnoreCase(args[1])) throw new AssertionError("JDK architecture");',
    '    if (System.getenv("DSU_FIXTURE_JAVA_HOME")!=null || System.getenv("DSU_FIXTURE_GRADLE_SOURCE")!=null) throw new AssertionError("host env leaked");',
    '    boolean denied=false;',
    '    try (Socket socket=new Socket()) { socket.connect(new InetSocketAddress("127.0.0.1",Integer.parseInt(args[2])),1000); } catch (IOException e) { denied=true; }',
    '    if (!denied) throw new AssertionError("loopback allowed");',
    '    Files.writeString(Path.of("gradle-test-result.json"),"{\"schemaVersion\":1,\"tests\":4,\"passed\":4,\"failed\":0}",StandardOpenOption.CREATE_NEW,StandardOpenOption.WRITE);',
    '  }','}'
  ].join('\n'),{flag:'wx'});
  // The built-in Java plugin compiles real code. A JavaExec assertion task
  // is attached to test; there are no external Maven/JUnit dependencies.
  // This fixture is not a claim that Android assembleDebug was exercised.
  const groovy=s=>"'"+s.replace(/\\/g,'\\\\').replace(/'/g,"\\'")+"'";
  fs.writeFileSync(path.join(workspace,'build.gradle'),[
    "plugins { id 'java' }",
    "tasks.register('verifyFixture', JavaExec) {",
    "  dependsOn tasks.named('classes')",
    "  classpath = sourceSets.main.runtimeClasspath",
    "  mainClass = 'Phase4Fixture'",
    "  workingDir = projectDir",
    "  args "+groovy(jdk.destination)+", "+groovy(process.arch==='arm64'?'aarch64':'amd64')+", "+groovy(String(port)),
    "}",
    "tasks.named('test') { dependsOn tasks.named('verifyFixture') }",
    ''
  ].join('\n'),{flag:'wx'});
  const expected={schemaVersion:1,tests:4,passed:4,failed:0};
  return {wrapper:fs.realpathSync(wrapper),expected,verify(generated) {
    assert.deepEqual(JSON.parse(generated.toString()),expected);
    const compiled=fs.readFileSync(path.join(workspace,'build','classes','java','main','Phase4Fixture.class'));
    assert.ok(compiled.length>16&&compiled.readUInt32BE(0)===0xcafebabe,'Real javac class output required');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex'),ZIP_SHA);
  }};
}
module.exports={stageGradleFixture};
