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
  assert.equal(sent.at(-1),"replay-ready");
  await c.message(socket,"changed",c.generation);
  await c.message(socket,"ready",c.generation);
  assert.deepEqual(sent,["replay","replay","replay-ready","replay"]);
  c.close();
});



test("initial replay publishes only after an empty replay with no pending writes",async()=>{
  const transitions=[],sent=[];
  const socket={readyState:1,bufferedAmount:0,send:v=>sent.push(v),close(){}};
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},onSync:v=>transitions.push(v),endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-editor",c.generation);
  const packet=new ArrayBuffer(66),v=new DataView(packet);v.setUint8(0,1);v.setUint8(1,1);
  await c.message(socket,packet,c.generation);await c.message(socket,"replay-end",c.generation);
  assert.deepEqual(transitions,[true]);await c.message(socket,"replay-end",c.generation);
  assert.deepEqual(transitions,[true]);
  await c.message(socket,"ready",c.generation);
  assert.deepEqual(transitions,[true,false]);c.close();
});



test("incoming journal records do not strand the initial replay barrier",async()=>{
  const transitions=[],packets=[],sent=[];
  const socket={readyState:1,bufferedAmount:0,send:v=>sent.push(v),close(){}};
  const c=new RoomConnection({packets:()=>packets,receive:async p=>packets.push(p),preview:()=>{},report:()=>{},onSync:v=>transitions.push(v),endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-editor",c.generation);
  const packet=new ArrayBuffer(66),v=new DataView(packet);v.setUint8(0,1);v.setUint8(1,1);v.setUint8(18,9);
  await c.message(socket,packet,c.generation);await c.message(socket,"replay-end",c.generation);await c.message(socket,"replay-end",c.generation);
  await c.message(socket,"ready",c.generation);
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
  assert.equal(states.at(-1).caughtUp,false);
  await c.message(socket,"ready",c.generation);
  assert.equal(states.at(-1).caughtUp,true);
  await c.message(socket,"changed",c.generation);assert.equal(states.at(-1).caughtUp,false);
  const p=new ArrayBuffer(66),v=new DataView(p);v.setUint8(0,1);v.setUint8(1,1);v.setUint8(18,1);
  await c.message(socket,p,c.generation);await c.message(socket,"replay-end",c.generation);assert.equal(states.at(-1).caughtUp,false);
  await c.message(socket,"replay-end",c.generation);await c.message(socket,"ready",c.generation);assert.equal(states.at(-1).caughtUp,true);c.close();assert.equal(states.at(-1).caughtUp,false);
});

test("the core resource window bounds durable writes without losing operations",async()=>{
  const sent=[],packets=Array.from({length:8},(_,i)=>{const p=new ArrayBuffer(66);new DataView(p).setUint8(18,i+1);return p;});
  const socket={readyState:1,bufferedAmount:0,send:v=>sent.push(v),close(){}};
  const c=new RoomConnection({packets:()=>packets,receive:async()=>{},preview:()=>{},report:()=>{},endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.setResourceBudget({renderFps:30,replayPackets:4});
  c.connect("a".repeat(64));await c.message(socket,"paired-editor",c.generation);
  assert.equal(c.pending.size,0);
  await c.message(socket,"replay-end",c.generation);
  assert.equal(c.pending.size,4);assert.equal(c.cursor,4);
  for(const p of packets.slice(0,4)){const ack=p.slice(0,34);new DataView(ack).setUint8(0,1);new DataView(ack).setUint8(1,2);await c.message(socket,ack,c.generation);}
  assert.equal(c.cursor,8);assert.equal(c.pending.size,4);c.close();
});

test("fit uses only immutable landscape page geometry",async()=>{
  const {Renderer,PAGE_WIDTH,PAGE_HEIGHT,fitScale}=await import("./renderer.js");
  const oldDoc=globalThis.document,oldStyle=globalThis.getComputedStyle,oldDpr=globalThis.devicePixelRatio,oldRaf=globalThis.requestAnimationFrame;
  try{
    globalThis.document={createElement:()=>({})};globalThis.getComputedStyle=()=>({paddingLeft:"0",paddingRight:"0",paddingTop:"0",paddingBottom:"0"});globalThis.devicePixelRatio=1;globalThis.requestAnimationFrame=()=>1;
    const canvas={parentElement:{clientWidth:800,clientHeight:450},style:{},getContext:()=>({})};
    const bridge={displayCount(){throw new Error("Fit must not inspect content");}};
    const renderer=new Renderer(canvas,bridge);renderer.resize();renderer.invalidate();renderer.fit();
    assert.deepEqual(renderer.bounds,{minX:0,minY:0,maxX:PAGE_WIDTH,maxY:PAGE_HEIGHT});assert.equal(renderer.scale,fitScale(800,450));
  }finally{globalThis.document=oldDoc;globalThis.getComputedStyle=oldStyle;globalThis.devicePixelRatio=oldDpr;globalThis.requestAnimationFrame=oldRaf;}
});

test("reconnect discovers durable remote records before uploading only missing local work",async()=>{
  const packet=i=>{const p=new ArrayBuffer(66),v=new DataView(p);v.setUint8(0,1);v.setUint8(1,1);v.setUint8(18,i);return p;};
  const known=packet(1),local=packet(2),sent=[],batches=[];
  const socket={readyState:1,bufferedAmount:0,send:v=>sent.push(v),close(){}};
  const c=new RoomConnection({packets:()=>[known,local],receiveBatch:async ps=>batches.push(ps),preview:()=>{},report:()=>{},endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-editor",c.generation);
  assert.deepEqual(sent,["replay"]);
  await c.message(socket,known,c.generation);assert.equal(batches.length,0);
  await c.message(socket,"replay-end",c.generation);assert.equal(batches.length,1);
  assert.equal(c.pending.size,0);
  await c.message(socket,"replay-end",c.generation);
  assert.equal(c.pending.size,1);assert.equal(sent.at(-1),local);
  c.close();
});

test("empty replay is not proof of readiness when host still has unconfirmed operations",async()=>{
  const transitions=[],sent=[],socket={readyState:1,bufferedAmount:0,send:v=>sent.push(v),close(){}};
  let timer;
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},onSync:v=>transitions.push(v),endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:fn=>{timer=fn;return 1;},unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-editor",c.generation);
  await c.message(socket,"replay-end",c.generation);assert.equal(sent.at(-1),"replay-ready");
  const requests=sent.length;
  await c.message(socket,"not-ready",c.generation);
  assert.equal(sent.length,requests);assert.equal(c.serverReady,false);assert.deepEqual(transitions,[true]);
  timer();assert.equal(sent.at(-1),"replay");
  await c.message(socket,"replay-end",c.generation);await c.message(socket,"ready",c.generation);assert.deepEqual(transitions,[true,false]);c.close();
});

test("offline invalidates in-flight recovery and manual pause prevents resurrection",async()=>{
  let next=0,resolveToken;
  const timers=new Map(),sockets=[];
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},endpoint:()=>"wss://example.test/room",
    recover:()=>new Promise(resolve=>{resolveToken=resolve;}),
    socketFactory:()=>{const ws={readyState:1,bufferedAmount:0,send(){},close(){this.readyState=3;this.onclose?.();}};sockets.push(ws);return ws;},
    schedule:fn=>{timers.set(++next,fn);return next;},unschedule:id=>timers.delete(id)});
  c.recoverConnection();
  const old=timers.get(c.retryTimer)();
  c.setOnline(false);c.setOnline(true);
  const retry=c.retryTimer;
  resolveToken("a".repeat(64));await old;
  assert.equal(sockets.length,0);assert.equal(c.retryTimer,retry);
  c.pause();c.setOnline(false);c.setOnline(true);c.wake();
  assert.equal(c.retryTimer,null);assert.equal(sockets.length,0);
});
test("foreground recovery fences a cancelled timer and revocation prevents automatic retry",async()=>{
  let next=0,calls=0;
  const timers=new Map();
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},endpoint:()=>"wss://example.test/room",
    recover:async()=>{calls++;throw Object.assign(new Error("revoked"),{status:403});},
    schedule:fn=>{timers.set(++next,fn);return next;},unschedule:id=>timers.delete(id)});
  c.recoverConnection();const stale=timers.get(c.retryTimer);
  c.wake();const current=c.retryTimer;await stale();
  assert.equal(c.retryTimer,current);assert.equal(calls,0);
  await timers.get(current)();assert.equal(calls,1);
  c.setOnline(false);c.setOnline(true);c.wake();
  assert.equal(c.retryTimer,null);assert.equal(c.wanted,false);
});

test("ink conflict stops automatic retransmission without acknowledging or deleting local work",async()=>{
  const packet=new ArrayBuffer(66),v=new DataView(packet);v.setUint8(0,1);v.setUint8(1,11);v.setUint8(18,9);
  const packets=[packet],sent=[],reports=[],conflicts=[];let closed=false;
  const socket={readyState:1,bufferedAmount:0,send:p=>sent.push(p),close(){closed=true;}};
  const c=new RoomConnection({packets:()=>packets,receive:async()=>{},preview:()=>{},report:m=>reports.push(m),onConflict:()=>conflicts.push([c.wanted,c.paired]),endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,recover:async()=>null,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-editor",c.generation);
  await c.message(socket,"replay-end",c.generation);
  const key="09"+"00".repeat(15);
  assert(c.pending.has(key));
  await c.message(socket,"ink-conflict:"+key,c.generation);
  assert.deepEqual(conflicts,[[false,false]]);
  assert.equal(closed,true);assert.equal(c.stopped,true);
  assert.equal(c.confirmed.has(key),false);assert.deepEqual(packets,[packet]);
  assert.match(reports.at(-1),/Конфликт/);
  socket.onclose();
  c.wake();
  c.setOnline(false);
  c.setOnline(true);
  assert.equal(c.retryTimer,null);
  assert.equal(c.stopped,true);
  assert.deepEqual(packets,[packet]);
  assert.match(reports.at(-1),/Конфликт/);
  c.recoverConnection();
  assert.notEqual(c.retryTimer,null);
  c.close();
});

test("late packets from a conflicted socket cannot publish or acknowledge work",async()=>{
  const make=(kind,n)=>{const p=new ArrayBuffer(66),v=new DataView(p);v.setUint8(0,1);v.setUint8(1,kind);v.setUint8(18,n);return p;};
  const local=make(11,9),late=make(1,7),journal=[local],sent=[],reports=[];
  const socket={readyState:1,bufferedAmount:0,send:p=>sent.push(p),close(){this.readyState=2;}};
  const c=new RoomConnection({packets:()=>journal,receive:async p=>journal.push(p),preview:()=>{},report:m=>reports.push(m),
    endpoint:()=>"wss://example.test/room",socketFactory:()=>socket,schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(socket,"paired-editor",c.generation);
  await c.message(socket,"replay-end",c.generation);
  const oldOnMessage=socket.onmessage;
  await c.message(socket,"ink-conflict:09"+"00".repeat(15),c.generation);
  const sentBefore=sent.slice();
  oldOnMessage({data:late});await c.chain;
  assert.deepEqual(journal,[local]);
  assert.deepEqual(sent,sentBefore);
  assert.match(reports.at(-1),/Конфликт/);
  assert.equal(c.paired,false);
});

test("late readiness cannot unlock editing on a replacement room connection",async()=>{
  let resolvePackets;
  const transitions=[],reports=[];
  const socket=()=>({readyState:1,bufferedAmount:0,send(){},close(){}});
  const first=socket(),next=socket(),sockets=[first,next];
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:v=>reports.push(v),onSync:v=>transitions.push(v),endpoint:()=>"wss://example.test/room",socketFactory:()=>sockets.shift(),schedule:()=>1,unschedule:()=>{}});
  c.connect("a".repeat(64));await c.message(first,"paired-editor",c.generation);
  await c.message(first,"replay-end",c.generation);
  c.packets=()=>new Promise(resolve=>{resolvePackets=resolve;});
  const pending=c.message(first,"ready",c.generation);
  assert.equal(typeof resolvePackets,"function");
  c.connect("b".repeat(64));await c.message(next,"paired-editor",c.generation);
  resolvePackets([]);await pending;
  assert.equal(c.synchronizing,true);assert.equal(c.serverReady,false);
  assert.deepEqual(transitions,[true,true]);
  assert.equal(reports.includes("Подключено"),false);
  c.packets=()=>[];
  await c.message(next,"replay-end",c.generation);
  await c.message(next,"ready",c.generation);
  assert.deepEqual(transitions,[true,true,false]);assert.equal(c.serverReady,true);
  c.close();
});

test("a previous room journal failure cannot close the replacement socket",async()=>{
  let rejectPackets;
  const ticks=[];
  const socket=()=>({readyState:1,bufferedAmount:0,closed:0,send(){},close(){this.closed++;}});
  const first=socket(),next=socket(),sockets=[first,next];
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report(){},endpoint:()=>"wss://example.test/room",socketFactory:()=>sockets.shift(),schedule:(fn,delay)=>{if(delay<15000)ticks.push(fn);return ticks.length;},unschedule(){}});
  c.connect("a".repeat(64));await c.message(first,"paired-editor",c.generation);
  await c.message(first,"replay-end",c.generation);await c.message(first,"ready",c.generation);
  c.packets=()=>new Promise((_resolve,reject)=>{rejectPackets=reject;});
  ticks[0]();
  assert.equal(typeof rejectPackets,"function");
  c.connect("b".repeat(64));await c.message(next,"paired-editor",c.generation);
  rejectPackets(Error("old journal read failed"));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(next.closed,0);assert.equal(c.ws,next);
  c.close();
});

test("detached room aborts its pending durable write and cannot ACK or cancel its successor",async()=>{
  const sockets=[],stored=[];
  let entered;
  const started=new Promise(resolve=>{entered=resolve;});
  const c=new RoomConnection({packets:()=>[],preview:()=>{},report:()=>{},
    endpoint:()=>"wss://example.test/room",schedule:()=>1,unschedule:()=>{},
    socketFactory:()=>{const sent=[];const ws={sent,bufferedAmount:0,readyState:1,send:v=>sent.push(v),close(){}};sockets.push(ws);return ws;},
    receiveBatch:async(batch,current,signal)=>{
      assert.ok(signal instanceof AbortSignal);
      if(sockets.length===1){
        entered(signal);
        await new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
      }
      assert.equal(current(),true);assert.equal(signal.aborted,false);
      stored.push(...batch);
    }});
  const packet=new ArrayBuffer(66),bytes=new Uint8Array(packet);bytes[0]=1;bytes[1]=1;bytes[18]=7;
  c.connect("a".repeat(64));
  let ws=sockets[0];
  await c.message(ws,"paired-viewer",c.generation);
  await c.message(ws,packet,c.generation);
  const old=c.message(ws,"replay-end",c.generation);
  const startedOrError=Promise.race([started,old.then(()=>assert.fail("old write did not wait"))]);
  const signal=await startedOrError;
  const discarded=assert.rejects(old,{name:"AbortError"});
  c.close();
  assert.equal(signal.aborted,true);
  await discarded;
  assert.equal(ws.sent.some(p=>p instanceof Uint8Array),false);
  c.connect("b".repeat(64));
  ws=sockets[1];
  await c.message(ws,"paired-viewer",c.generation);
  await c.message(ws,packet,c.generation);
  await c.message(ws,"replay-end",c.generation);
  assert.deepEqual(stored,[packet]);
  assert.equal(ws.sent.filter(p=>p instanceof Uint8Array).length,1);
  c.close();
});

test("disconnect removes an old write waiter while local editing is still busy",async()=>{
  const {waitForLocalWrite}=await import("./network.js");
  const waiters=new Set(), stale=new AbortController(), live=new AbortController();
  let ready=false;
  const old=waitForLocalWrite(waiters,()=>ready,stale.signal);
  const oldCancelled=assert.rejects(old,{name:"AbortError"});
  const current=waitForLocalWrite(waiters,()=>ready,live.signal);
  assert.equal(waiters.size,2);
  stale.abort();
  await oldCancelled;
  assert.equal(waiters.size,1);
  ready=true;
  for(const wake of waiters)wake();
  await current;
  assert.equal(waiters.size,0);
});

test("a local stroke waiting on another write still commits without a network signal",async()=>{
  const {waitForLocalWrite}=await import("./network.js");
  const waiters=new Set();
  let ready=false;
  const pending=waitForLocalWrite(waiters,()=>ready);
  assert.equal(waiters.size,1);
  ready=true;
  for(const wake of waiters)wake();
  await pending;
  assert.equal(waiters.size,0);
});

test("the history limit keeps the one action spanning the cutoff on both stacks",async()=>{
  const {trimHistory}=await import("./storage.js");
  const clear=Array.from({length:4100},(_,i)=>({id:i,group:"clear",page:"1"}));
  const later={id:4100,page:"1"};
  assert.deepEqual(trimHistory([{id:-1},...clear,later]),[...clear,later]);
  assert.deepEqual(trimHistory([...clear].reverse()),[...clear].reverse());
  const newer=Array.from({length:4096},(_,i)=>({id:i+4100,page:"1"}));
  assert.deepEqual(trimHistory([...clear,...newer]),newer);
});

test("repeated manual reconnect preserves the in-flight one-time room grant",async()=>{
  const timers=new Map(),sockets=[],packets=[],tokens=[];
  let next=0,resolveGrant,calls=0;
  const c=new RoomConnection({packets:()=>packets,receive:async p=>packets.push(p),preview:()=>{},report:()=>{},
    recover:()=>{calls++;return new Promise(resolve=>{resolveGrant=resolve;});},
    endpoint:()=>"wss://example.test/room",
    socketFactory:()=>{
      const ws={readyState:0,bufferedAmount:0,send:v=>tokens.push(v),close(){this.readyState=3;}};
      sockets.push(ws);return ws;
    },
    schedule:fn=>{timers.set(++next,fn);return next;},unschedule:id=>timers.delete(id)
  });
  c.recoverConnection();
  const ticket=c.retryTimer;
  c.recoverConnection();
  assert.equal(c.retryTimer,ticket,"second click must not reschedule the active retry");
  const task=timers.get(ticket)();await Promise.resolve();
  c.recoverConnection();
  assert.equal(calls,1);
  assert.equal(c.retryTimer,null,"second click must not supersede a pending grant");
  resolveGrant("a".repeat(64));await task;
  const ws=sockets[0];
  c.recoverConnection();
  assert.equal(c.ws,ws,"second click during handshake must keep the original socket");
  ws.readyState=1;ws.onopen();
  await c.message(ws,"paired-editor",c.generation);
  await c.message(ws,"replay-end",c.generation);
  await c.message(ws,"ready",c.generation);
  assert.deepEqual(tokens,["a".repeat(64),"replay","replay-ready"]);
  assert.equal(c.paired,true);assert.equal(c.serverReady,true);
  c.pause();
  c.recoverConnection();
  assert.notEqual(c.retryTimer,null,"explicit pause still allows a new reconnect");
  c.close();
});

test("the first room grant survives an offline interval only until its first send",async()=>{
  for(const startOffline of [true,false]){
    let next=0;
    const timers=new Map(),sockets=[],sent=[];
    const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},
      endpoint:()=>"wss://example.test/room",
      socketFactory:()=>{const ws={readyState:0,bufferedAmount:0,send:v=>sent.push(v),close(){this.readyState=3;this.onclose?.();}};
        sockets.push(ws);return ws;},
      schedule:fn=>{timers.set(++next,fn);return next;},unschedule:id=>timers.delete(id)
    });
    if(startOffline)c.setOnline(false);
    const grant="a".repeat(64);
    c.connect(grant);
    if(!startOffline)c.setOnline(false);
    assert.deepEqual(sent,[]);
    c.recoverConnection();
    const discarded=startOffline?null:sockets[0];
    c.setOnline(true);
    assert.ok(timers.has(c.retryTimer),"unsent invitation must remain usable after the connection returns");
    await timers.get(c.retryTimer)();
    const ws=sockets.at(-1);
    discarded?.onopen?.();
    ws.readyState=1;ws.onopen();
    assert.deepEqual(sent,[grant]);
    c.setOnline(false);c.setOnline(true);
    assert.equal(c.retryTimer,null,"never auto-resend a possibly consumed invitation without a continuation");
    c.close();
  }
});

test("an explicit pause abandons an unsent room grant",()=>{
  let sockets=0;
  const c=new RoomConnection({packets:()=>[],receive:async()=>{},preview:()=>{},report:()=>{},
    endpoint:()=>"wss://example.test/room",
    socketFactory:()=>{sockets++;throw new Error("must stay offline");}
  });
  c.setOnline(false);
  c.connect("a".repeat(64));
  c.pause();
  c.setOnline(true);
  c.wake();
  assert.equal(sockets,0);
  assert.equal(c.retryTimer,null);
  assert.equal(c.wanted,false);
});

test("pausing a room aborts a pending recovery and fences off its late grant", async()=>{
  const timers=new Map(),reports=[],sockets=[];
  let timer=0, signal, deliver;
  const c=new RoomConnection({
    packets:()=>[],receive:async()=>{},preview:()=>{},report:v=>reports.push(v),
    endpoint:()=>"wss://example.test/room",
    socketFactory:()=>{const ws={readyState:1,send(){},close(){}};sockets.push(ws);return ws;},
    schedule:(fn,ms)=>{timers.set(++timer,{fn,ms});return timer;},
    unschedule:id=>timers.delete(id),
    recover:nextSignal=>{signal=nextSignal;return new Promise(resolve=>{deliver=resolve;});}
  });
  const start=()=>{const [key,entry]=timers.entries().next().value;timers.delete(key);return entry.fn();};
  c.recoverConnection();
  const old=start();
  assert(signal instanceof AbortSignal);
  c.pause();
  assert.equal(signal.aborted,true);
  c.setOnline(false);c.setOnline(true);
  assert.equal(timers.size,0);
  deliver("b".repeat(64));
  await old;
  assert.equal(sockets.length,0);
  c.recoverConnection();
  const next=start();
  assert.equal(signal.aborted,false);
  deliver("c".repeat(64));
  await next;
  assert.equal(sockets.length,1);
  assert.equal(c.unsentGrant,"c".repeat(64));
  c.close();
});

test("returning to the tab during a fresh room handshake cannot interrupt durable recovery",async()=>{
  const timers=new Map(),sockets=[],packets=[],sent=[];
  let next=0;
  const c=new RoomConnection({packets:()=>packets,receive:async p=>packets.push(p),preview:()=>{},report:()=>{},
    endpoint:()=>"wss://example.test/room",
    socketFactory:()=>{const ws={readyState:0,bufferedAmount:0,send:v=>sent.push(v),close(){this.readyState=3;this.onclose?.();}};
      sockets.push(ws);return ws;},
    schedule:fn=>{timers.set(++next,fn);return next;},unschedule:id=>timers.delete(id)});
  function opened(ws){ws.readyState=1;ws.onopen();}
  c.connect("a".repeat(64));
  opened(sockets[0]);
  await c.message(sockets[0],"resume:"+"b".repeat(64),c.generation);
  await c.message(sockets[0],"paired-editor",c.generation);
  c.initialDeadline=Date.now()-1; // backgrounded past the first sync deadline
  c.setOnline(false);
  const local=new ArrayBuffer(66),view=new DataView(local);
  view.setUint8(0,1);view.setUint8(1,1);view.setUint8(18,9);
  packets.push(local);
  c.setOnline(true);
  await timers.get(c.retryTimer)();
  const recovered=sockets[1];
  c.wake(); // visibility event during the valid new handshake
  assert.equal(c.ws,recovered,"the previous socket's deadline no longer applies");
  assert.equal(recovered.readyState,0);
  opened(recovered);
  await c.message(recovered,"paired-editor",c.generation);
  await c.message(recovered,"replay-end",c.generation);
  const ack=local.slice(0,34);
  new DataView(ack).setUint8(1,2);
  await c.message(recovered,ack,c.generation);
  await c.message(recovered,"replay-end",c.generation);
  await c.message(recovered,"ready",c.generation);
  assert.equal(c.synchronizing,false);
  assert.equal(sent.filter(item=>item===local).length,1);
  assert.deepEqual(packets,[local]);
  c.close();
});

test("manual reconnect expires a frozen acknowledgement without disturbing healthy synchronization",async()=>{
  const timers=new Map(),sockets=[],packets=[],sent=[];
  let next=0;
  const local=new ArrayBuffer(66),view=new DataView(local);view.setUint8(0,1);view.setUint8(1,1);view.setUint8(18,9);
  const c=new RoomConnection({packets:()=>packets,receive:async()=>{},preview:()=>{},report:()=>{},
    endpoint:()=>"wss://example.test/room",recover:async()=>null,
    socketFactory:()=>{const ws={readyState:1,bufferedAmount:0,send:v=>sent.push([ws,v]),close(){this.readyState=3;this.onclose?.();}};
      sockets.push(ws);return ws;},
    schedule:fn=>{timers.set(++next,fn);return next;},unschedule:id=>timers.delete(id)});
  c.connect("a".repeat(64));
  let ws=sockets[0];
  ws.onopen();
  await c.message(ws,"resume:"+"b".repeat(64),c.generation);
  await c.message(ws,"paired-editor",c.generation);
  await c.message(ws,"replay-end",c.generation);
  await c.message(ws,"ready",c.generation);
  packets.push(local);
  await c.pump();
  assert.equal(c.pending.size,1);
  c.recoverConnection();
  assert.equal(c.ws,ws,"a normal pending acknowledgement does not justify closing the room");
  c.ackDeadline=Date.now()-1; // timer throttled while browser was backgrounded
  c.recoverConnection();
  assert.equal(ws.readyState,3,"the button must recover a paired but wedged socket");
  assert.deepEqual(packets,[local],"the unconfirmed stroke remains durable");
  const retry=c.retryTimer;
  c.recoverConnection();
  assert.equal(c.retryTimer,retry,"repeated clicks cannot restart the new attempt");
  await timers.get(retry)();
  ws=sockets[1];ws.onopen();
  await c.message(ws,"paired-editor",c.generation);
  await c.message(ws,"replay-end",c.generation);
  const ack=local.slice(0,34);new DataView(ack).setUint8(1,2);
  await c.message(ws,ack,c.generation);
  await c.message(ws,"replay-end",c.generation);
  await c.message(ws,"ready",c.generation);
  assert.equal(c.synchronizing,false);
  assert.equal(sent.filter(([socket,packet])=>socket===ws&&packet===local).length,1);
  assert.deepEqual(packets,[local]);
  c.close();
});
