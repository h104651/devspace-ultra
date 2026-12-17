import * as crypto from 'crypto';
import { inflateSync } from 'zlib';

export type SmartGitService='git-upload-pack'|'git-receive-pack';
const MAX_PACK=32*1024*1024;
function oid(value:string):void {
  if(typeof value!=='string'||!/^[a-f0-9]{40}$/.test(value)||/^0+$/.test(value))throw new Error('GIT_HTTP_OID_DENIED');
}
function branchRef(value:string):void {
  if(typeof value!=='string'||value.length>139||!/^refs\/heads\/(?:feat|feature|fix|chore|test)\/[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/.test(value)||
     value.split('/').some(p=>/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(p)))throw new Error('GIT_HTTP_REF_DENIED');
}
export function gitPacket(text:string):Buffer {
  const body=Buffer.from(text,'utf8'),len=body.length+4;
  if(len<5||len>65520)throw new Error('GIT_HTTP_PACKET_SIZE');
  return Buffer.concat([Buffer.from(len.toString(16).padStart(4,'0'),'ascii'),body]);
}
const flush=Buffer.from('0000','ascii');
function packet(buffer:Buffer,offset:number):{next:number;data:Buffer|null} {
  if(offset+4>buffer.length)throw new Error('GIT_HTTP_PACKET_TRUNCATED');
  const header=buffer.toString('latin1',offset,offset+4);
  if(!/^[0-9a-f]{4}$/.test(header))throw new Error('GIT_HTTP_PACKET_INVALID');
  const length=parseInt(header,16);
  if(length===0)return {next:offset+4,data:null};
  if(length<5||length>65520||offset+length>buffer.length)throw new Error('GIT_HTTP_PACKET_INVALID');
  return {next:offset+length,data:buffer.subarray(offset+4,offset+length)};
}
function ascii(bytes:Buffer):string {
  for(const byte of bytes)if(byte>127)throw new Error('GIT_HTTP_NON_ASCII_CONTROL');
  return bytes.toString('ascii');
}
// SHA-1 protocol v0 only; reject ambiguous framing and duplicate desired refs.
export function parseSmartGitAdvertisement(body:Buffer,service:SmartGitService,ref:string):{head:string;reportStatus:boolean} {
  branchRef(ref);
  if(body.length>2*1024*1024)throw new Error('GIT_HTTP_ADVERTISEMENT_LIMIT');
  let p=packet(body,0);
  if(!p.data||ascii(p.data)!=='# service='+service+'\n')throw new Error('GIT_HTTP_SERVICE_MISMATCH');
  p=packet(body,p.next);
  if(p.data!==null)throw new Error('GIT_HTTP_ADVERTISEMENT_INVALID');
  let offset=p.next,head:string|undefined,reportStatus=false,count=0;
  while(true) {
    p=packet(body,offset);offset=p.next;
    if(p.data===null)break;
    if(++count>20000)throw new Error('GIT_HTTP_ADVERTISEMENT_LIMIT');
    const parsed=/^([a-f0-9]{40}) ([^\x00\r\n ]+)(?:\x00([^\x00\r\n]*))?\n?$/.exec(ascii(p.data));
    if(!parsed||parsed[3]!==undefined&&count!==1)throw new Error('GIT_HTTP_ADVERTISEMENT_INVALID');
    if(parsed[3]!==undefined) {
      const caps=parsed[3].split(' ');
      if(caps.some(cap=>cap.startsWith('object-format=')&&cap!=='object-format=sha1'))throw new Error('GIT_HTTP_OBJECT_FORMAT_DENIED');
      reportStatus=caps.includes('report-status');
    }
    if(parsed[2]===ref) {
      if(head!==undefined)throw new Error('GIT_HTTP_REF_DUPLICATE');
      oid(parsed[1]);head=parsed[1];
    }
  }
  if(offset!==body.length||!head)throw new Error('GIT_HTTP_REF_NOT_FOUND');
  if(service==='git-receive-pack'&&!reportStatus)throw new Error('GIT_HTTP_REPORT_STATUS_REQUIRED');
  return {head,reportStatus};
}
export function makePinnedFetchRequest(head:string):Buffer {
  oid(head);
  return Buffer.concat([gitPacket('want '+head+'\n'),flush,gitPacket('done\n')]);
}
export function verifyGitPack(pack:Buffer):void {
  if(!Buffer.isBuffer(pack)||pack.length<32||pack.length>MAX_PACK||
     pack.toString('latin1',0,4)!=='PACK'||![2,3].includes(pack.readUInt32BE(4))||
     pack.readUInt32BE(8)>100000)throw new Error('GIT_HTTP_PACK_DENIED');
  if(!crypto.createHash('sha1').update(pack.subarray(0,-20)).digest().equals(pack.subarray(-20)))throw new Error('GIT_HTTP_PACK_CHECKSUM');
}
// Bound compressed input before invoking native index-pack. The entry header
// describes the inflated representation; for delta entries the second
// embedded varint describes the reconstructed object size. Both budgets
// matter. index-pack remains responsible for object identity and delta bases.
export function preflightGitPackExpansion(pack:Buffer):void {
  verifyGitPack(pack);
  const maxObject=16*1024*1024,maxTotal=128*1024*1024;
  const count=pack.readUInt32BE(8),end=pack.length-20;
  if(count>10000)throw new Error('GIT_NETWORK_PACK_EXPANSION_LIMIT');
  let pos=12,inflatedTotal=0,resultTotal=0;
  const invalid=()=>new Error('GIT_NETWORK_PACK_ENCODING_DENIED');
  const limit=()=>new Error('GIT_NETWORK_PACK_EXPANSION_LIMIT');
  const byte=()=>{if(pos>=end)throw invalid();return pack[pos++];};
  for(let i=0;i<count;i++) {
    const start=pos;
    let b=byte(),type=(b>>4)&7,size=b&15,shift=4;
    while(b&128) {
      if(shift>25)throw limit();
      b=byte();size+=(b&127)*2**shift;shift+=7;
      if(size>maxObject)throw limit();
    }
    inflatedTotal+=size;
    if(size>maxObject||inflatedTotal>maxTotal)throw limit();
    if(type===6) {
      // OFS_DELTA: variable-length backwards distance, never outside pack.
      b=byte();let distance=b&127;
      while(b&128){b=byte();distance=(distance+1)*128+(b&127);if(distance>start-12)throw invalid();}
      if(distance===0||distance>start-12)throw invalid();
    } else if(type===7) {
      if(pos+20>end)throw invalid();
      pos+=20;
    } else if(type<1||type>4)throw invalid();
    let out:{buffer:Buffer;engine:{bytesWritten:number}};
    try {
      out=inflateSync(pack.subarray(pos,end),{info:true,maxOutputLength:Math.max(1,size)}) as unknown as typeof out;
    } catch {throw invalid();}
    if(!Buffer.isBuffer(out.buffer)||out.buffer.length!==size||!Number.isSafeInteger(out.engine.bytesWritten)||
       out.engine.bytesWritten<=0||pos+out.engine.bytesWritten>end)throw invalid();
    pos+=out.engine.bytesWritten;
    let reconstructed=size;
    if(type===6||type===7) {
      let p=0;
      const deltaSize=()=>{
        let result=0,bits=0,c:number;
        do {
          if(p>=out.buffer.length||bits>28)throw invalid();
          c=out.buffer[p++];result+=(c&127)*2**bits;bits+=7;
          if(result>maxObject)throw limit();
        } while(c&128);
        return result;
      };
      deltaSize(); // declared base size
      reconstructed=deltaSize();
    }
    resultTotal+=reconstructed;
    if(resultTotal>maxTotal)throw limit();
  }
  if(pos!==end)throw invalid();
}
export function parsePinnedFetchResponse(body:Buffer):Buffer {
  const first=packet(body,0);
  if(!first.data||ascii(first.data)!=='NAK\n')throw new Error('GIT_HTTP_FETCH_RESPONSE_DENIED');
  const pack=body.subarray(first.next);verifyGitPack(pack);
  // The isolated importer must still validate objects, connectivity and head.
  return Buffer.from(pack);
}
export function makeCasPushRequest(ref:string,oldHead:string,newHead:string,pack:Buffer):Buffer {
  branchRef(ref);oid(oldHead);oid(newHead);
  if(oldHead===newHead)throw new Error('GIT_HTTP_PUSH_NO_CHANGE');
  verifyGitPack(pack);
  // Single ref CAS. Local trusted broker must separately prove FF ancestry.
  return Buffer.concat([gitPacket(oldHead+' '+newHead+' '+ref+'\0report-status\n'),flush,pack]);
}
export function verifyCasPushResponse(body:Buffer,ref:string):void {
  branchRef(ref);
  const first=packet(body,0);
  if(!first.data||ascii(first.data)!=='unpack ok\n')throw new Error('GIT_HTTP_PUSH_UNPACK_REJECTED');
  const second=packet(body,first.next);
  if(!second.data||ascii(second.data)!=='ok '+ref+'\n')throw new Error('GIT_HTTP_PUSH_REF_REJECTED');
  const end=packet(body,second.next);
  if(end.data!==null||end.next!==body.length)throw new Error('GIT_HTTP_PUSH_RESPONSE_DENIED');
}
