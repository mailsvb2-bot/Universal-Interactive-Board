import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {readFile,mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {BoardBridge} from "./bridge.js";
const dir=await mkdtemp(join(tmpdir(),"uib-stand-"));
const cert=join(dir,"cert.pem"),key=join(dir,"key.pem");
const openssl=spawn("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost,IP:127.0.0.1","-keyout",key,"-out",cert],{stdio:"ignore"});
assert.equal((await once(openssl,"exit"))[0],0);
const port=process.env.UIB_STAND_PORT??"18443";
const origin="https://127.0.0.1:"+port;
const binary=process.env.UIB_HOST_BINARY??"target/debug/uib-browser-host";
const host=spawn(binary,["127.0.0.1:"+port,origin,cert,key,join(dir,"room"),"dist/web"]);
const clients=[];
let output="";
host.stdout.on("data",b=>output+=b);
async function waitFor(fn){for(let i=0;i<200;i++){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,25));}throw new Error("stand timeout");}
try {
  const {Agent,fetch}=await import("undici");
  const dispatcher=new Agent({connect:{ca:await readFile(cert)}});
  let response;
  for(let i=0;i<50;i++){try{response=await fetch(origin,{dispatcher});break;}catch{await new Promise(r=>setTimeout(r,50));}}
  assert.equal(response.status,200);assert.match(await response.text(),/Universal Interactive Board/);
  const wasmResponse=await fetch(origin+"/uib_web.wasm",{dispatcher});
  const wasm=await wasmResponse.arrayBuffer();
  const makeBoard=async()=>new BoardBridge((await WebAssembly.instantiate(wasm,{})).instance.exports);
  const {WebSocket}=await import("undici");
  async function connect(token){
    const ws=new WebSocket(origin.replace("https:","wss:")+"/room",{dispatcher,headers:{origin}});
    clients.push(ws);const inbox=[];ws.binaryType="arraybuffer";
    ws.addEventListener("message",e=>inbox.push(e.data));
    await Promise.race([once(ws,"open"),once(ws,"error").then(()=>{throw new Error("WSS handshake failed");}),new Promise((_,reject)=>setTimeout(()=>reject(new Error("WSS timeout")),5000))]);ws.send(token);
    return {ws,inbox,next:()=>waitFor(()=>inbox.shift())};
  }
  host.stdin.write("editor\nviewer\n");
  const tokens=await waitFor(()=>{const m=[...output.matchAll(/#pair=([0-9a-f]{64})/g)];return m.length===2?m.map(x=>x[1]):null;});
  const editor=await connect(tokens[0]),viewer=await connect(tokens[1]);
  assert.equal(await editor.next(),"paired-editor");assert.equal(await viewer.next(),"paired-viewer");
  const source=await makeBoard(),target=await makeBoard();
  assert(source.begin(1,10,20,1,0x112233ff,3,1));
  editor.ws.send(source.nextPreview());
  target.receivePreview(await viewer.next());
  assert.equal(target.remoteCount(),1);
  assert.equal(target.count(),0);
  assert.equal(source.append(1,[{x:30,y:40,time:2}]),1);
  editor.ws.send(source.nextPreview());
  target.receivePreview(await viewer.next());
  assert.equal(new DataView(target.renderRemote(0)).getUint32(46,true),2);
  assert.equal(target.count(),0);
  const packet=source.prepare(1,.4);source.confirm();
  editor.ws.send(packet);
  const ack=await editor.next();assert.equal(new Uint8Array(ack)[1],2);
  target.receivePreview(await viewer.next());
  assert.equal(target.remoteCount(),0);
  viewer.ws.send("replay");
  const remote=await viewer.next();target.validate(remote);target.restore(remote);
  assert.deepEqual(remote,packet);assert.equal(target.count(),1);
  viewer.ws.send(ack);assert.equal(await viewer.next(),"replay-end");
  viewer.ws.send("replay");assert.equal(await viewer.next(),"replay-end");
  assert(source.begin(2,50,60,3,0x112233ff,3,1));
  editor.ws.send(source.nextPreview());target.receivePreview(await viewer.next());
  assert.equal(target.remoteCount(),1);
  editor.ws.send(source.cancelPreview());source.cancel(2);
  target.receivePreview(await viewer.next());assert.equal(target.remoteCount(),0);
  assert(source.begin(3,70,80,4,0x112233ff,3,1));
  editor.ws.send(source.nextPreview());target.receivePreview(await viewer.next());
  editor.ws.close();target.receivePreview(await viewer.next());assert.equal(target.remoteCount(),0);
  assert.equal(target.count(),1);
  console.log("STAND_OK live BEGIN/UPDATE before commit, CANCEL, disconnect cleanup, durable ACK");
  for(const client of clients)client.close();
  await dispatcher.destroy();
} finally {
  for(const client of clients)client.close();
  host.kill();await once(host,"exit");await rm(dir,{recursive:true,force:true});
}
