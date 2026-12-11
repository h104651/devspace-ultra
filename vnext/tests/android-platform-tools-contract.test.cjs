const assert=require('node:assert/strict');
const {VERSION,peArchitecture,validatePlatformTools:validate}=require('./android-platform-tools-contract.cjs');
function pe(machine){const b=Buffer.alloc(96);b.writeUInt16LE(0x5a4d,0);b.writeUInt32LE(64,0x3c);b.writeUInt32LE(0x4550,64);b.writeUInt16LE(machine,68);return b;}
const x86=pe(0x14c),x64=pe(0x8664),arm=pe(0xaa64),props='Pkg.Desc=Android SDK Platform-Tools\r\nPkg.Revision='+VERSION+'\r\n';
const set=b=>({'adb.exe':b,'AdbWinApi.dll':b,'AdbWinUsbApi.dll':b});
const cases=[
  ()=>assert.equal(peArchitecture(x64),'x64'),
  ()=>assert.equal(peArchitecture(arm),'arm64'),
  ()=>assert.equal(validate(props,set(x64),'x64').status,'native'),
  ()=>assert.equal(validate(props,set(arm),'arm64').status,'native'),
  ()=>assert.equal(validate(props,set(x64),'arm64').status,'blocked-architecture-mismatch'),
  ()=>assert.equal(validate(props,set(x86),'arm64').status,'blocked-architecture-mismatch'),
  ()=>assert.equal(validate(props,set(x86),'x64').status,'blocked-architecture-mismatch'),
  ()=>assert.equal(validate(props,set(x86),'arm64').architecture,'x86'),
  ()=>assert.throws(()=>validate(props,{...set(arm),'AdbWinApi.dll':x64},'arm64'),/DLL_ARCH_MISMATCH/),
  ()=>assert.throws(()=>validate(props.replace(VERSION,'0.0.0'),set(arm),'arm64'),/REVISION_MISMATCH/),
  ()=>assert.throws(()=>validate(props+props,set(arm),'arm64'),/DUPLICATE/),
  ()=>assert.throws(()=>validate(props,{...set(arm),'fastboot.exe':arm},'arm64'),/IMAGE_SET_MISMATCH/),
  ()=>assert.throws(()=>validate(props,set(arm),'ia32'),/HOST_ARCH_UNSUPPORTED/),
  ()=>assert.throws(()=>peArchitecture(pe(0x14c)),/MACHINE_UNSUPPORTED/),
  ()=>assert.throws(()=>validate(props,set(pe(0x0200)),'arm64'),/MACHINE_UNSUPPORTED/),
  ()=>assert.throws(()=>peArchitecture(Buffer.alloc(32)),/PE_BOUNDS/),
  ()=>assert.throws(()=>peArchitecture(Buffer.alloc(96)),/DOS_SIGNATURE/),
  ()=>{const b=Buffer.from(x64);b.writeUInt32LE(0xffffffff,0x3c);assert.throws(()=>peArchitecture(b),/HEADER_BOUNDS/);},
  ()=>{const b=Buffer.from(x64);b.writeUInt32LE(0,64);assert.throws(()=>peArchitecture(b),/PE_SIGNATURE/);}
];
for(const check of cases)check();
console.log('ANDROID_PLATFORM_TOOLS_CONTRACT PASS',cases.length);
