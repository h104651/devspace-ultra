// Fixed fixture APK layout verification; not Android signature verification.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const zlib=require('node:zlib');
const MAX=16*1024*1024;
function inspectFixtureApk(bytes) {
  assert.ok(Buffer.isBuffer(bytes)&&bytes.length>=22&&bytes.length<=MAX,'APK_SIZE_DENIED');
  // jar/aapt2 fixture has no ZIP comment, ZIP64, multi-disk or encryption.
  const end=bytes.length-22;
  assert.equal(bytes.readUInt32LE(end),0x06054b50,'APK_EOCD_DENIED');
  assert.equal(bytes.readUInt16LE(end+4),0,'APK_DISK_DENIED');
  assert.equal(bytes.readUInt16LE(end+6),0,'APK_DISK_DENIED');
  const count=bytes.readUInt16LE(end+10),length=bytes.readUInt32LE(end+12),start=bytes.readUInt32LE(end+16);
  assert.ok(count>=3&&count<=128&&bytes.readUInt16LE(end+8)===count&&bytes.readUInt16LE(end+20)===0&&start+length===end,'APK_DIRECTORY_DENIED');
  const names=new Set(),ranges=[];let cursor=start,total=0;
  const required=new Map();
  for(let i=0;i<count;i++) {
    assert.ok(cursor+46<=end&&bytes.readUInt32LE(cursor)===0x02014b50,'APK_CENTRAL_HEADER_DENIED');
    const flags=bytes.readUInt16LE(cursor+8),method=bytes.readUInt16LE(cursor+10),size=bytes.readUInt32LE(cursor+24),compressed=bytes.readUInt32LE(cursor+20);
    const nl=bytes.readUInt16LE(cursor+28),extra=bytes.readUInt16LE(cursor+30),comment=bytes.readUInt16LE(cursor+32),off=bytes.readUInt32LE(cursor+42);
    assert.ok((flags&~0x080e)===0&&[0,8].includes(method)&&size<=MAX&&compressed<=MAX&&nl>0&&nl<=240&&cursor+46+nl+extra+comment<=end,'APK_ENTRY_DENIED');
    const name=bytes.subarray(cursor+46,cursor+46+nl).toString('utf8');
    assert.ok(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/?$/.test(name)&&!name.split('/').some(p=>p==='.'||p==='..')&&!names.has(name.toLowerCase()),'APK_PATH_DENIED');
    names.add(name.toLowerCase());
    assert.ok(off+30<=start&&bytes.readUInt32LE(off)===0x04034b50,'APK_LOCAL_HEADER_DENIED');
    const localName=bytes.readUInt16LE(off+26),localExtra=bytes.readUInt16LE(off+28),data=off+30+localName+localExtra;
    assert.ok(bytes.readUInt16LE(off+6)===flags&&bytes.readUInt16LE(off+8)===method&&data+compressed<=start&&bytes.subarray(off+30,off+30+localName).toString('utf8')===name,'APK_LOCAL_ENTRY_DENIED');
    ranges.push([off,data+compressed]);total+=size;assert.ok(total<=MAX,'APK_EXPANSION_DENIED');
    if(['AndroidManifest.xml','resources.arsc','classes.dex'].includes(name)) {
      const packed=bytes.subarray(data,data+compressed);
      const unpacked=method===0?packed:zlib.inflateRawSync(packed,{maxOutputLength:Math.max(1,size)});
      assert.equal(unpacked.length,size,'APK_ENTRY_LENGTH_DENIED');required.set(name,unpacked);
    }
    cursor+=46+nl+extra+comment;
  }
  assert.equal(cursor,end,'APK_DIRECTORY_LENGTH_DENIED');
  ranges.sort((a,b)=>a[0]-b[0]);for(let i=1;i<ranges.length;i++)assert.ok(ranges[i-1][1]<=ranges[i][0],'APK_OVERLAP_DENIED');
  const manifest=required.get('AndroidManifest.xml'),resources=required.get('resources.arsc'),dex=required.get('classes.dex');
  assert.ok(manifest&&manifest.length>=8&&manifest.readUInt16LE(0)===3,'APK_BINARY_MANIFEST_REQUIRED');
  assert.ok(resources&&resources.length>=12&&resources.readUInt16LE(0)===2,'APK_RESOURCE_TABLE_REQUIRED');
  assert.ok(dex&&dex.length>=112&&/^dex\n0[0-9]{2}\x00$/.test(dex.subarray(0,8).toString('latin1'))&&dex.readUInt32LE(32)===dex.length,'APK_DEX_REQUIRED');
  assert.ok(![...names].some(n=>/^meta-inf\/[^/]+\.(rsa|dsa|ec|sf)$/.test(n)),'APK_UNEXPECTED_SIGNATURE');
  return Object.freeze({schemaVersion:1,sizeBytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex'),entries:count});
}
module.exports={inspectFixtureApk};
