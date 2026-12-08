import test from "node:test";
import assert from "node:assert/strict";
import {RoomConnection} from "./network.js";

test("browser-native timers retain global receiver on connect, handshake and close", async()=>{
  const originalSet=globalThis.setTimeout,originalClear=globalThis.clearTimeout;
  let next=0;
  const timers=new Map();
  globalThis.setTimeout=function(fn,ms){assert.equal(this,globalThis);timers.set(++next,{fn,ms});return next;};
  globalThis.clearTimeout=function(id){assert.equal(this,globalThis);timers.delete(id);};
  try{
    const sent=[];
    const socket={readyState:1,bufferedAmount:0,send:v=>sent.push(v),close(){}};
    const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},endpoint:()=>"wss://example.test/room",socketFactory:()=>socket});
    c.connect("a".repeat(64));socket.onopen();
    assert.equal(sent[0],"a".repeat(64));
    await c.message(socket,"paired-editor",c.generation);
    assert.equal(c.paired,true);assert.equal(sent[1],"replay");
    c.close();assert.equal(timers.size,0);
  }finally{globalThis.setTimeout=originalSet;globalThis.clearTimeout=originalClear;}
});

test("a durable change immediately requests replay, including changes during replay",async()=>{
  const sent=[];
  const socket={readyState:1,bufferedAmount:0,send:v=>sent.push(v),close(){}};
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));
  await c.message(socket,"paired-editor",c.generation);
  assert.deepEqual(sent,["replay"]);
  await c.message(socket,"changed",c.generation);
  assert.deepEqual(sent,["replay"]);
  await c.message(socket,"replay-end",c.generation);
  assert.deepEqual(sent,["replay","replay"]);
  await c.message(socket,"replay-end",c.generation);
  await c.message(socket,"changed",c.generation);
  assert.deepEqual(sent,["replay","replay","replay"]);
  c.close();
});

test("viewport bounds include off-page ink and pen width",async()=>{
  const {packetBounds,PAGE_WIDTH,PAGE_HEIGHT}=await import("./renderer.js");
  const packet=new ArrayBuffer(82),v=new DataView(packet);
  v.setUint32(46,2,true);v.setFloat64(38,10,true);
  v.setFloat64(50,-100,true);v.setFloat64(58,20,true);
  v.setFloat64(66,2000,true);v.setFloat64(74,1200,true);
  assert.deepEqual(packetBounds(packet,{minX:0,minY:0,maxX:PAGE_WIDTH,maxY:PAGE_HEIGHT}),{minX:-105,minY:0,maxX:2005,maxY:1205});
});

test("initial replay publishes only after an empty replay with no pending writes",async()=>{
  const transitions=[],sent=[];
  const socket={readyState:1,bufferedAmount:0,send:v=>sent.push(v),close(){}};
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},onSync:v=>transitions.push(v),endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-editor",c.generation);
  const packet=new ArrayBuffer(66),v=new DataView(packet);v.setUint8(0,1);v.setUint8(1,1);
  await c.message(socket,packet,c.generation);await c.message(socket,"replay-end",c.generation);
  assert.deepEqual(transitions,[true]);await c.message(socket,"replay-end",c.generation);
  assert.deepEqual(transitions,[true,false]);c.close();
});

test("wide and tall content retain a common landscape document ratio",async()=>{
  const {landscapeBounds,PAGE_WIDTH,PAGE_HEIGHT}=await import("./renderer.js");
  for(const bounds of [{minX:0,minY:0,maxX:1600,maxY:900},{minX:-105,minY:0,maxX:2005,maxY:1205},{minX:0,minY:-100,maxX:1600,maxY:2500}]){
    const fitted=landscapeBounds(bounds);
    assert(Math.abs((fitted.maxX-fitted.minX)/(fitted.maxY-fitted.minY)-PAGE_WIDTH/PAGE_HEIGHT)<1e-10);
    assert(fitted.minX<=bounds.minX&&fitted.minY<=bounds.minY&&fitted.maxX>=bounds.maxX&&fitted.maxY>=bounds.maxY);
  }
});

test("incoming journal records do not strand the initial replay barrier",async()=>{
  const transitions=[],packets=[],sent=[];
  const socket={readyState:1,bufferedAmount:0,send:v=>sent.push(v),close(){}};
  const c=new RoomConnection({packets:()=>packets,receive:async p=>packets.push(p),preview:()=>{},report:()=>{},onSync:v=>transitions.push(v),endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-editor",c.generation);
  const packet=new ArrayBuffer(66),v=new DataView(packet);v.setUint8(0,1);v.setUint8(1,1);v.setUint8(18,9);
  await c.message(socket,packet,c.generation);await c.message(socket,"replay-end",c.generation);await c.message(socket,"replay-end",c.generation);
  assert.deepEqual(transitions,[true,false]);assert.equal(c.cursor,1);assert.equal(c.pending.size,0);c.close();
});
test("rotated input is inverse of a clockwise display transform",async()=>{
  const {canvasPoint}=await import("./renderer.js");const rect={left:10,top:20,right:310,bottom:620};
  assert.deepEqual(canvasPoint(310,20,rect,true),{x:0,y:0});
  assert.deepEqual(canvasPoint(10,620,rect,true),{x:600,y:300});
  assert.deepEqual(canvasPoint(250,120,rect,true),{x:100,y:60});
  assert.deepEqual(canvasPoint(110,80,rect,false),{x:100,y:60});
});

test("a progressing replay refreshes the initial inactivity deadline",async()=>{
  const socket={readyState:1,bufferedAmount:0,send(){},close(){}};
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-viewer",c.generation);c.initialDeadline=Date.now()-1;
  const p=new ArrayBuffer(66),v=new DataView(p);v.setUint8(0,1);v.setUint8(1,1);v.setUint8(18,1);
  await c.message(socket,p,c.generation);assert(c.initialDeadline>Date.now());c.close();
});

test("readiness is invalidated on a live change until the final empty replay",async()=>{
  const states=[],socket={readyState:1,bufferedAmount:0,send(){},close(){}};
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},onProgress:s=>states.push(s),endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-viewer",c.generation);await c.message(socket,"replay-end",c.generation);
  assert.equal(states.at(-1).caughtUp,true);
  await c.message(socket,"changed",c.generation);assert.equal(states.at(-1).caughtUp,false);
  const p=new ArrayBuffer(66),v=new DataView(p);v.setUint8(0,1);v.setUint8(1,1);v.setUint8(18,1);
  await c.message(socket,p,c.generation);await c.message(socket,"replay-end",c.generation);assert.equal(states.at(-1).caughtUp,false);
  await c.message(socket,"replay-end",c.generation);assert.equal(states.at(-1).caughtUp,true);c.close();assert.equal(states.at(-1).caughtUp,false);
});
