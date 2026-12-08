// Shared offline diagnostic contract. Never executes ADB or enables a device.
const assert=require('node:assert/strict');
const VERSION='37.0.3';
const MACHINES=Object.freeze({x64:0x8664,arm64:0xaa64});
const KNOWN_MACHINES=Object.freeze({x86:0x014c,x64:0x8664,arm64:0xaa64});
function readPeMachine(bytes) {
  assert.ok(Buffer.isBuffer(bytes)&&bytes.length>=64&&bytes.length<=128*1024*1024,'ANDROID_PE_BOUNDS');
  assert.equal(bytes.readUInt16LE(0),0x5a4d,'ANDROID_PE_DOS_SIGNATURE');
  const pe=bytes.readUInt32LE(0x3c);
  assert.ok(pe>=64&&pe<=bytes.length-6,'ANDROID_PE_HEADER_BOUNDS');
  assert.equal(bytes.readUInt32LE(pe),0x4550,'ANDROID_PE_SIGNATURE');
  return bytes.readUInt16LE(pe+4);
}
function peArchitecture(bytes) {
  const machine=readPeMachine(bytes);
  const arch=Object.keys(MACHINES).find(key=>MACHINES[key]===machine);
  assert.ok(arch,'ANDROID_PE_MACHINE_UNSUPPORTED');
  return arch;
}
function detectPeArchitecture(bytes) {
  const machine=readPeMachine(bytes);
  const arch=Object.keys(KNOWN_MACHINES).find(key=>KNOWN_MACHINES[key]===machine);
  assert.ok(arch,'ANDROID_PE_MACHINE_UNSUPPORTED');
  return arch;
}
function validatePlatformTools(sourceProperties,images,hostArch) {
  assert.ok(Object.hasOwn(MACHINES,hostArch),'ANDROID_HOST_ARCH_UNSUPPORTED');
  assert.ok(typeof sourceProperties==='string'&&sourceProperties.length<=4096&&!sourceProperties.includes('\0'),'ANDROID_PROPERTIES_BOUNDS');
  const revisions=sourceProperties.split(/\r?\n/).filter(line=>/^\s*Pkg\.Revision\s*=/.test(line));
  assert.equal(revisions.length,1,'ANDROID_REVISION_MISSING_OR_DUPLICATE');
  assert.equal(revisions[0].split('=').slice(1).join('=').trim(),VERSION,'ANDROID_REVISION_MISMATCH');
  assert.ok(images&&Object.keys(images).sort().join(',')==='AdbWinApi.dll,AdbWinUsbApi.dll,adb.exe','ANDROID_IMAGE_SET_MISMATCH');
  const architecture=detectPeArchitecture(images['adb.exe']);
  for(const name of ['AdbWinApi.dll','AdbWinUsbApi.dll'])assert.equal(detectPeArchitecture(images[name]),architecture,'ANDROID_DLL_ARCH_MISMATCH');
  return Object.freeze({version:VERSION,architecture,status:architecture===hostArch?'native':'blocked-architecture-mismatch'});
}
module.exports={VERSION,peArchitecture,validatePlatformTools};
