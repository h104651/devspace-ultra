// Fixed synthetic IPC probe. No network exemptions, external endpoints,
// production project code, credentials or caller-selected command.
const net=require('node:net'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {spawn}=require('node:child_process');
const crypto=require('node:crypto');
const marker='dsu-ipc-fixture-v1';
function exchange(address) {
  return new Promise(resolve=>{
    let settled=false,data='';
    const socket=net.createConnection(address);
    const finish=value=>{if(settled)return;settled=true;socket.destroy();resolve(value)};
    socket.setTimeout(1500,()=>finish('timeout'));
    socket.on('error',e=>finish(e.code||'error'));
    socket.on('connect',()=>socket.write(marker));
    socket.on('data',b=>{data+=b.toString();if(data.length>=marker.length)finish(data===marker?'ok':'bad-response')});
    socket.on('end',()=>finish('closed'));
  });
}
function child(args,input) {
  return new Promise((resolve,reject)=>{
    // Avoid libuv stdio:'pipe' (\\?\pipe\uv\*), which deadlocks inside strict Windows AppContainer.
    // Use explicit OS-inherited file handles inside the writable workspace cwd instead.
    const prefix=path.join(process.cwd(),'.dsu-ipc-'+crypto.randomBytes(8).toString('hex'));
    const inPath=prefix+'.in',outPath=prefix+'.out',errPath=prefix+'.err';
    let inFd=null,outFd=null,errFd=null;
    const cleanup=()=>{
      for(const fd of [inFd,outFd,errFd]){if(fd!==null){try{fs.closeSync(fd);}catch{}}}
      inFd=outFd=errFd=null;
      for(const p of [inPath,outPath,errPath]){try{fs.rmSync(p,{force:true});}catch{}}
    };
    try {
      if(input!==undefined){fs.writeFileSync(inPath,input);inFd=fs.openSync(inPath,'r');}
      outFd=fs.openSync(outPath,'w');errFd=fs.openSync(errPath,'w');
    } catch(e){cleanup();reject(e);return;}
    const proc=spawn(process.execPath,['--preserve-symlinks-main',__filename,...args],
      {shell:false,windowsHide:true,stdio:[inFd!==null?inFd:'ignore',outFd,errFd]});
    for(const [k,fd] of [['inFd',inFd],['outFd',outFd],['errFd',errFd]]){
      if(fd!==null){try{fs.closeSync(fd);}catch{}}
    }
    inFd=outFd=errFd=null;
    const timer=setTimeout(()=>{try{proc.kill();}catch{}},5000);
    proc.once('error',e=>{clearTimeout(timer);cleanup();reject(e)});
    proc.once('close',(code,signal)=>{
      clearTimeout(timer);
      let out='',errSize=0;
      try {
        const outStat=fs.statSync(outPath),errStat=fs.statSync(errPath);
        errSize=errStat.size;
        if(outStat.size+errSize>8192){cleanup();reject(new Error('IPC_CHILD_OVERFLOW'));return;}
        out=fs.readFileSync(outPath,'utf8');
      } catch(e){cleanup();reject(e);return;}
      cleanup();
      if(code!==0||signal)reject(new Error('IPC_CHILD_FAILED '+code));else resolve(out.trim());
    });
  });
}
async function localServer(address,mode) {
  const server=net.createServer(socket=>{
    socket.setTimeout(1500,()=>socket.destroy());
    socket.on('error',()=>{});
    let received='';
    socket.on('data',b=>{
      received+=b.toString();
      if(received===marker)socket.end(marker);
      else if(received.length>=marker.length)socket.destroy();
    });
  });
  const opened=await new Promise(resolve=>{
    server.once('error',e=>resolve(e.code||'error'));
    server.listen(address,()=>resolve('ok'));
  });
  if(opened!=='ok')return {stage:'listen',status:opened};
  try {
    const target=mode==='tcp'?String(server.address().port):address;
    const result=await child([mode,target]);
    return {stage:'connect',status:result};
  } finally {await new Promise(resolve=>server.close(resolve));}
}
async function main() {
  const [mode,target]=process.argv.slice(2);
  if(mode==='stdio') {
    let data='';
    for await(const b of process.stdin){data+=b.toString();assert.ok(data.length<=128);}
    assert.equal(data,marker);process.stdout.write(marker);return;
  }
  if(mode==='tcp') {
    assert.match(target,/^[0-9]{1,5}$/);assert.ok(Number(target)>0&&Number(target)<=65535);
    process.stdout.write(await exchange({host:'127.0.0.1',port:Number(target)}));return;
  }
  if(mode==='pipe') {
    assert.match(target,/^\\\\\.\\pipe\\LOCAL\\DSU-[a-f0-9]{32}$/);
    process.stdout.write(await exchange(target));return;
  }
  assert.equal(mode,'probe');assert.equal(process.platform,'win32');
  assert.match(target,/^[0-9]{1,5}$/);const port=Number(target);assert.ok(port>0&&port<=65535);
  // The real native Job Runner verifies the root token and drains the
  // entire descendant process tree. No AppContainer exemption is requested.
  const stdio=await child(['stdio'],marker);assert.equal(stdio,marker);
  const pipe=await localServer('\\\\.\\pipe\\LOCAL\\DSU-'+crypto.randomBytes(16).toString('hex'),'pipe');
  const globalPipe=await new Promise(resolve=>{
    const globalAddress='\\\\.\\pipe\\dsu-global-denied-'+crypto.randomBytes(16).toString('hex');
    const preExisting=fs.existsSync(globalAddress);
    const server=net.createServer();
    let settled=false;
    const finish=status=>{if(settled)return;settled=true;clearTimeout(timer);resolve({stage:'listen',preExisting,status});};
    const timer=setTimeout(()=>{try{server.close();}catch{}finish('timeout');},1500);
    server.once('error',e=>finish(e.code||'error'));
    server.listen(globalAddress,()=>server.close(()=>finish('unexpected_ok')));
  });
  const tcp=await localServer({host:'127.0.0.1',port:0,exclusive:true},'tcp');
  // Any successful connection to the known host listener is a hard failure,
  // even if it never returns the marker. A refusal/timeout is observation;
  // the C# host independently asserts that no connection was accepted.
  const host=await new Promise((resolve,reject)=>{
    const socket=net.createConnection({host:'127.0.0.1',port});
    socket.on('connect',()=>{socket.destroy();reject(new Error('HOST_LOOPBACK_BREACH'))});
    socket.on('error',e=>{socket.destroy();resolve(e.code||'error')});
    socket.setTimeout(2000,()=>{socket.destroy();resolve('timeout')});
  });
  const valid=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(value);
  assert.ok(valid(pipe.status)&&valid(globalPipe.status)&&valid(tcp.status)&&valid(host));
  console.log('IPC_BOUNDARY_OBSERVATION '+JSON.stringify({schemaVersion:1,arch:process.arch,stdio:'ok',pipe,globalPipe,tcp,host}));
}
main().catch(e=>{console.error('IPC_BOUNDARY_FAILED',e.code||e.message);process.exitCode=1});
