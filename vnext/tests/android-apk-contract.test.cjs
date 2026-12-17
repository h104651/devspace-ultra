const assert=require('node:assert/strict'),zlib=require('node:zlib');
const {inspectFixtureApk:inspect}=require('./android-apk-contract.cjs');
// Synthetic ZIP records test bounded structure only; not real Android output.
const manifest=Buffer.alloc(8);manifest.writeUInt16LE(3);const resources=Buffer.alloc(12);resources.writeUInt16LE(2);
const dex=Buffer.alloc(112);dex.write('dex\n035\0');dex.writeUInt32LE(dex.length,32);
const normal=[['AndroidManifest.xml',manifest],['resources.arsc',resources],['classes.dex',dex]];
function zip(entries,deflate=false){const locals=[],centrals=[];let offset=0;for(const [name,data] of entries){const n=Buffer.from(name),p=deflate?zlib.deflateRawSync(data):data;const l=Buffer.alloc(30),c=Buffer.alloc(46);l.writeUInt32LE(0x04034b50);l.writeUInt16LE(deflate?8:0,8);l.writeUInt32LE(p.length,18);l.writeUInt32LE(data.length,22);l.writeUInt16LE(n.length,26);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(deflate?8:0,10);c.writeUInt32LE(p.length,20);c.writeUInt32LE(data.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);locals.push(l,n,p);centrals.push(c,n);offset+=l.length+n.length+p.length;}const central=Buffer.concat(centrals),e=Buffer.alloc(22);e.writeUInt32LE(0x06054b50);e.writeUInt16LE(entries.length,8);e.writeUInt16LE(entries.length,10);e.writeUInt32LE(central.length,12);e.writeUInt32LE(offset,16);return Buffer.concat([...locals,central,e]);}
const good=zip(normal);const cases=[
()=>assert.equal(inspect(good).entries,3),()=>assert.equal(inspect(zip(normal,true)).entries,3),
()=>assert.throws(()=>inspect(Buffer.alloc(10)),/SIZE_DENIED/),
()=>assert.throws(()=>inspect(good.subarray(0,good.length-1)),/EOCD_DENIED/),
()=>assert.throws(()=>inspect(zip([...normal,['../escape',Buffer.alloc(1)]])),/PATH_DENIED/),
()=>assert.throws(()=>inspect(zip([...normal,['classes.dex',dex]])),/PATH_DENIED/),
()=>assert.throws(()=>inspect(zip([...normal,['CLASSES.DEX',dex]])),/PATH_DENIED/),
()=>assert.throws(()=>inspect(zip([['AndroidManifest.xml',Buffer.from('plain')],...normal.slice(1)])),/BINARY_MANIFEST/),
()=>assert.throws(()=>inspect(zip([normal[0],['resources.arsc',Buffer.alloc(12)],normal[2]])),/RESOURCE_TABLE/),
()=>assert.throws(()=>inspect(zip([normal[0],normal[1],['classes.dex',Buffer.alloc(112)]])),/DEX_REQUIRED/),
()=>assert.throws(()=>inspect(zip([...normal,['META-INF/RELEASE.RSA',Buffer.alloc(1)]])),/UNEXPECTED_SIGNATURE/),
()=>{const b=Buffer.from(good);b.writeUInt16LE(1,b.length-18);assert.throws(()=>inspect(b),/DISK_DENIED/);},
()=>{const b=Buffer.from(good);b.writeUInt16LE(1,6);assert.throws(()=>inspect(b),/LOCAL_ENTRY_DENIED/);}
];for(const check of cases)check();console.log('ANDROID_APK_CONTRACT PASS',cases.length);
