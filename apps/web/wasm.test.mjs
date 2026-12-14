import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {BoardBridge,JournalPlayback,decodeText} from "./bridge.js";
import {drawPacket,exportPageSvg,exportDocumentPdf,layoutText,inkFontWeight} from "./renderer.js";
import {encodeDocument,decodeDocument,encodeRecording,encodeLesson,voicePosition,decodeRecording,chapterPosition,editRecording,suggestRecordingCuts} from "./storage.js";
const binary=await readFile(process.env.CARGO_TARGET_DIR ? process.env.CARGO_TARGET_DIR+"/wasm32-unknown-unknown/release/uib_web.wasm" : new URL("../../target/wasm32-unknown-unknown/release/uib_web.wasm",import.meta.url));
async function board(){
  const {instance,module}=await WebAssembly.instantiate(binary,{});
  return new BoardBridge(instance.exports,module);
}
test("canonical input, preview, storage transaction and restore via actual WASM",async()=>{
  const b=await board();
  assert.equal(b.begin(1,20,40,1,0x112233ff,3,2),true);
  assert.equal(b.append(1,[{x:24,y:44,time:2},{x:30,y:50,time:3}]),2);
  assert.equal(b.count(),0);
  const preview=b.render(0);
  assert.equal(new DataView(preview).getFloat64(50,true),10);
  const packet=b.prepare(1,.4);
  assert.equal(b.count(),0);
  b.abort();
  assert.equal(b.count(),0);
  assert.deepEqual(b.prepare(1,.4),packet);
  b.confirm();
  assert.equal(b.count(),1);
  assert.equal(b.render(1),null);
  const restored=await board();
  restored.restore(packet);restored.restore(packet);
  assert.equal(restored.count(),1);
  assert.deepEqual(restored.render(0),packet);
  const calls=[];
  const ctx={beginPath(){},moveTo(...a){calls.push(a);},lineTo(...a){calls.push(a);},stroke(){}};
  drawPacket(ctx,packet,2);
  assert.deepEqual(calls[0],[20,40]);
  assert.deepEqual(calls.at(-1),[30,50]);
});
test("invalid input and cancellation do not persist a stroke",async()=>{
  const b=await board();
  assert.equal(b.begin(1,0,0,-1,0xff,2,1),false);
  assert.equal(b.begin(1,1,1,1,0xff,2,1),true);
  assert.equal(b.append(2,[{x:2,y:2,time:2}]),0);
  assert.equal(b.cancel(1),true);
  assert.equal(b.count(),0);
});

test("calibration, frozen profile, marker and canonical shapes",async()=>{
  const b=await board();
  assert.equal(b.configureInput(0,0,10,-4,2),true);
  assert(b.begin(1,20,30,1,0x112233ff,3,2));
  assert.equal(b.configureInput(1,1,0,0,1),false);
  assert.equal(b.append(1,[{x:25,y:40,time:2}]),1);
  let p=b.prepare(1,0),v=new DataView(p);
  assert.equal(v.getFloat64(50,true),15);
  assert.equal(v.getFloat64(58,true),13);
  assert.equal(v.getFloat64(66,true),20);
  assert.equal(v.getFloat64(74,true),23);
  b.confirm();
  assert.equal(b.configureInput(1,1,0,0,1),true);
  assert(b.begin(2,1,2,3,0x112233ff,8,1));
  p=b.prepare(2,0);assert.equal(new Uint8Array(p)[37],96);b.confirm();
  for(const [tool,count] of [[2,2],[3,5],[4,97]]){
    assert(b.configureInput(2,tool,0,0,1));
    assert(b.begin(3,10,20,4,0x112233ff,2,1));
    assert.equal(b.append(3,[{x:40,y:60,time:5}]),1);
    assert.equal(new DataView(b.render(b.count())).getUint32(46,true),count);
    p=b.prepare(3,0);assert.equal(new DataView(p).getUint32(46,true),count);
    const remote=await board();remote.restore(p);assert.deepEqual(remote.render(0),p);
    b.confirm();
  }
  assert.equal(b.configureInput(0,0,101,0,1),false);
});

test("object edit converges on replay and restores deleted geometry",async()=>{
  const b=await board(),remote=await board();
  assert(b.begin(1,10,20,1,0x112233ff,3,1));
  assert.equal(b.append(1,[{x:30,y:20,time:2}]),1);
  const stroke=b.prepare(1,0);b.confirm();
  const target=b.selectObject(20,20,2);assert(target);
  const moved=b.prepareEdit(target,true,10,5);b.confirmEdit();
  assert.equal(new DataView(b.render(0)).getFloat64(50,true),20);
  const removed=b.prepareEdit(target,false,10,5);b.confirmEdit();assert.equal(b.count(),0);
  const restored=b.prepareEdit(target,true,10,5);b.confirmEdit();assert.equal(b.count(),1);
  for(const p of [removed,restored,stroke,moved,removed]){remote.validate(p);remote.restore(p);}
  assert.deepEqual(remote.render(0),b.render(0));
});

test("canonical transform, layer ordering and legacy edit compatibility",async()=>{
  const b=await board(),remote=await board();
  assert(b.begin(1,10,20,1,0x112233ff,3,1));
  assert.equal(b.append(1,[{x:20,y:20,time:2}]),1);
  const stroke=b.prepare(1,0);b.confirm();
  const target=b.selectObject(15,20,2);assert(target);
  const legacy=b.prepareEdit(target,true,0,0);b.confirmEdit();assert.equal(legacy.byteLength,75);
  const state={visible:true,dx:5,dy:6,scale:2,rotation:90,layer:4};
  const op=b.prepareTransform(target,state);b.confirmEdit();assert.equal(op.byteLength,95);
  assert.deepEqual(b.objectState(target),state);
  const v=new DataView(b.render(0));assert.equal(v.getFloat64(50,true),15);
  assert.equal(v.getFloat64(58,true),26);
  assert(Math.abs(v.getFloat64(66,true)-15)<1e-8);
  assert.equal(v.getFloat64(74,true),46);
  const preview=new DataView(b.renderObject(target,10,0));assert.equal(preview.getFloat64(50,true),25);
  assert.equal(new DataView(b.render(0)).getFloat64(50,true),15);
  for(const p of [op,legacy,stroke,op]){remote.validate(p);remote.restore(p);}
  assert.deepEqual(remote.render(0),b.render(0));
  assert(b.begin(2,100,100,3,0xff0000ff,2,1));const second=b.prepare(2,0);b.confirm();
  assert.deepEqual(b.render(0),second);assert.equal(b.count(),2);
});

test("segment erasure and field-level conflict convergence",async()=>{
  const b=await board(),a=await board(),c=await board();
  assert(b.begin(1,0,10,1,0x112233ff,2,1));
  assert.equal(b.append(1,[{x:10,y:10,time:2},{x:20,y:10,time:3},{x:30,y:10,time:4}]),3);
  const stroke=b.prepare(1,0);b.confirm();a.restore(stroke);c.restore(stroke);
  const hit=b.selectSegment(15,10,1);assert.equal(hit.segment,1);
  const target=hit.target,state=b.objectState(target);
  const erase=b.prepareMasked(target,{...state,visible:false},32,1);b.confirmEdit();
  assert.equal(b.count(),2);assert.equal(b.selectSegment(15,10,1),null);
  const move=a.prepareMasked(target,{...state,dx:50},2);a.confirmEdit();
  const rotate=c.prepareMasked(target,{...state,rotation:90},8);c.confirmEdit();
  for(const p of [rotate,move])b.restore(p);
  for(const p of [erase,rotate])a.restore(p);
  for(const p of [move,erase])c.restore(p);
  assert.deepEqual(b.objectState(target),a.objectState(target));assert.deepEqual(a.objectState(target),c.objectState(target));
  assert.equal(b.objectState(target).dx,50);assert.equal(b.objectState(target).rotation,90);
  assert.equal(b.count(),2);assert.deepEqual(b.render(0),a.render(0));assert.deepEqual(a.render(1),c.render(1));
  const restore=b.prepareMasked(target,{...b.objectState(target),visible:true},32,1);b.confirmEdit();
  assert.equal(b.count(),1);assert.equal(b.objectState(target).rotation,90);
  const late=await board();for(const p of [restore,move,erase,rotate,stroke])late.restore(p);
  assert.deepEqual(late.render(0),b.render(0));
});

test("undo ownership survives replay and excludes superseded peer fields",async()=>{
  const b=await board(),peer=await board(),restart=await board();
  assert(b.begin(1,10,20,1,0x112233ff,2,1));
  assert.equal(b.append(1,[{x:20,y:20,time:2}]),1);
  const stroke=b.prepare(1,0);b.confirm();peer.restore(stroke);
  const target=b.selectObject(15,20,2),state=b.objectState(target);
  const local=b.prepareMasked(target,{...state,dx:10,rotation:30},10);b.confirmEdit();
  peer.restore(local);
  const remote=peer.prepareMasked(target,{...peer.objectState(target),rotation:90},8);peer.confirmEdit();
  for(const p of [remote,stroke,local])restart.restore(p);
  assert.equal(restart.ownedFields(target,local.slice(18,34),10,0),2);
  assert.throws(()=>restart.prepareGuardedHistory(target,state,10,0,local.slice(18,34)));
  const inverse=restart.prepareGuardedHistory(target,state,2,0,local.slice(18,34));restart.confirmEdit();
  assert.equal(restart.objectState(target).dx,0);
  assert.equal(restart.objectState(target).rotation,90);
  assert.equal(restart.ownedFields(target,inverse.slice(18,34),2,0),2);
});

test("continuous eraser crosses unsampled geometry and commits bounded canonical batch",async()=>{
  const b=await board(),peer=await board();
  for(let i=0;i<3;i++){
    assert(b.begin(i+1,10+i*20,0,1,0x112233ff,2,1));
    assert.equal(b.append(i+1,[{x:10+i*20,y:40,time:2}]),1);
    const packet=b.prepare(i+1,0);b.confirm();peer.restore(packet);
  }
  assert.equal(b.sweepEraser([{x:0,y:20},{x:60,y:20}],1).length,3);
  assert.equal(b.count(),3);
  assert.equal(b.displayCount(),0);
  assert.equal(peer.displayCount(),3);
  b.cancelEraser();assert.equal(b.count(),3);assert.equal(b.displayCount(),3);
  const hits=b.sweepEraser([{x:0,y:20},{x:60,y:20}],1);
  const packets=b.prepareEraser(hits.length);assert.equal(packets.length,3);
  assert.equal(b.count(),3);assert.equal(b.displayCount(),0);b.confirmEraser();assert.equal(b.count(),0);assert.equal(b.displayCount(),0);
  for(const packet of packets.reverse()){peer.validate(packet);peer.restore(packet);}
  assert.equal(peer.count(),0);
});

test("live eraser splits a stroke immediately, preserves other objects, and restores exact bytes on cancel",async()=>{
  const b=await board();
  for(let i=0;i<2;i++){
    assert(b.begin(i+1,0,i*100,1,0x112233ff,2,1));
    assert.equal(b.append(i+1,[{x:20,y:i*100,time:2},{x:40,y:i*100,time:3},{x:60,y:i*100,time:4}]),3);
    b.prepare(i+1,0);b.confirm();
  }
  const original=Array.from({length:b.count()},(_,i)=>b.render(i));
  assert.equal(b.sweepEraser([{x:30,y:-5},{x:30,y:5}],1).length,1);
  assert.equal(b.count(),2);assert.equal(b.displayCount(),3);
  const preview=Array.from({length:b.displayCount()},(_,i)=>b.renderDisplay(i));
  assert(preview.some(p=>original.some(q=>Buffer.from(p).equals(Buffer.from(q)))));
  b.cancelEraser();
  assert.equal(b.displayCount(),2);
  for(let i=0;i<2;i++)assert.deepEqual(b.renderDisplay(i),original[i]);
});

test("incoming durable stroke and edit coexist with unstaged local ink",async()=>{
  const local=await board(),peer=await board();
  assert(local.begin(1,0,0,1,0x112233ff,2,1));
  assert(peer.begin(2,100,100,1,0x223344ff,3,1));
  peer.append(2,[{x:120,y:100,time:2}]);
  const remote=peer.prepare(2,0);peer.confirm();
  local.validate(remote);local.restore(remote);
  assert.equal(local.count(),1);
  assert.equal(local.append(1,[{x:20,y:0,time:2}]),1);
  const target=peer.selectObject(110,100,2);
  const edit=peer.prepareEdit(target,false,0,0);peer.confirmEdit();
  local.restore(edit);assert.equal(local.count(),0);
  const pending=local.prepare(1,0);
  assert.throws(()=>local.restore(remote));
  local.confirm();peer.restore(pending);
  assert.equal(local.count(),1);assert.deepEqual(local.render(0),peer.render(0));
});

test("resource profile is owned by the core Governor",async()=>{
  const b=await board();
  assert.deepEqual(b.configureResources(false),{renderFps:60,replayPackets:16});
  assert.deepEqual(b.configureResources(true),{renderFps:30,replayPackets:4});
  assert.deepEqual(b.configureResources(false),{renderFps:60,replayPackets:16});
});

test("guarded undo and redo of a newly created stroke use canonical visibility ownership",async()=>{
  const b=await board();assert(b.begin(1,10,20,1,0x112233ff,2,1));
  b.prepare(1,0);b.confirm();const target=b.selectObject(10,20,4),state=b.objectState(target),zero=new ArrayBuffer(16);
  const undo=b.prepareGuardedHistory(target,{...state,visible:false},1,0,zero);b.confirmEdit();assert.equal(b.objectState(target).visible,false);
  assert.throws(()=>b.prepareGuardedHistory(target,state,1,0,zero));
  b.prepareGuardedHistory(target,state,1,0,undo.slice(18,34));b.confirmEdit();assert.equal(b.objectState(target).visible,true);
});

test("linear display snapshot matches canonical order and eraser projection",async()=>{
  const b=await board();
  for(let i=0;i<80;i++){
    assert(b.begin(i+1,10+i,20,1,0x112233ff,2,1));
    b.append(i+1,[{x:10+i,y:40,time:2}]);b.prepare(i+1,0);b.confirm();
  }
  const check=()=>assert.deepEqual([...b.displayPackets()],Array.from({length:b.displayCount()},(_,i)=>b.renderDisplay(i)));
  check();
  const hits=b.sweepEraser([{x:12,y:30},{x:40,y:30}],1);assert(hits.length);
  check();b.prepareEraser(hits.length);b.confirmEraser();check();
  assert.equal(b.renderLocalPreview(),null);
  assert(b.begin(999,20,20,1,0x112233ff,2,1));
  assert.deepEqual(b.renderLocalPreview(),b.render(b.count()));b.cancel(999);
});

test("clear current page is atomic, cancelable and replayable through canonical edits",async()=>{
  const b=await board(),peer=await board();
  for(let i=0;i<3;i++){assert(b.begin(i+1,10+i*20,20,1,0x112233ff,2,1));const p=b.prepare(i+1,0);b.confirm();peer.restore(p);}
  const clear=b.prepareClear();assert.equal(clear.length,3);assert.equal(b.displayCount(),0);assert.equal(b.count(),3);
  b.cancelEraser();assert.equal(b.displayCount(),3);
  const committed=b.prepareClear();b.confirmEraser();assert.equal(b.count(),0);
  for(const p of committed)peer.restore(p);assert.equal(peer.count(),0);
  for(const p of committed){const target=p.slice(34,50),state=b.objectState(target);b.prepareGuardedHistory(target,{...state,visible:true},1,0,p.slice(18,34));b.confirmEdit();}
  assert.equal(b.count(),3);
});

test("overflow of accumulated eraser hits preserves the previous transaction and permits exact retry",async()=>{
  const b=await board(),peer=await board();
  for(let i=0;i<600;i++){
    assert(b.begin(i+1,10+i*4,20,1,0x112233ff,2,1));
    b.append(i+1,[{x:10+i*4,y:40,time:2}]);
    const packet=b.prepare(i+1,0);b.confirm();peer.restore(packet);
  }
  const first=[{x:10,y:30},{x:806,y:30}];
  const second=[{x:810,y:30},{x:2406,y:30}];
  const hits=b.sweepEraser(first,1);assert.equal(hits.length,200);
  assert.throws(()=>b.sweepEraser(second,1),/бюджет/);
  assert.equal(b.count(),600);assert.equal(b.displayCount(),400);
  const a=b.prepareEraser(hits.length);b.confirmEraser();
  const remaining=b.sweepEraser(second,1);assert.equal(remaining.length,400);
  const c=b.prepareEraser(remaining.length);b.confirmEraser();
  for(const p of [...a,...c])peer.restore(p);
  assert.equal(b.count(),0);assert.equal(peer.count(),0);
});

test("portable document preserves canonical geometry, page directory and transformed objects",async()=>{
  const b=await board(),packets=[];
  const page=b.preparePage("2",1,"Second",true);b.restore(page);packets.push(page);
  assert(b.selectPage("2"));
  assert(b.begin(1,10,20,1,0x112233ff,2,1));b.append(1,[{x:30,y:20,time:2}]);
  const stroke=b.prepare(1,0);b.confirm();packets.push(stroke);
  const target=b.selectObject(20,20,2);assert(target);
  const edit=b.prepareEdit(target,true,5,7);b.confirmEdit();packets.push(edit);
  const archive=encodeDocument(packets);
  assert.deepEqual(decodeDocument(archive),packets);
  const restored=await b.emptyReplica();
  for(const p of decodeDocument(archive)){restored.validate(p);restored.restore(p);}
  assert.deepEqual(restored.pages(),b.pages());assert(restored.selectPage("2"));
  assert.deepEqual([...restored.displayPackets()],[...b.displayPackets()]);
  const svg=exportPageSvg(restored);assert.match(svg,/viewBox="0 0 1600 900"/);assert.match(svg,/M15 27 L35 27/);
  assert(restored.selectPage("1"));assert.doesNotMatch(exportPageSvg(restored),/<path /);
  assert.throws(()=>decodeDocument(archive.slice(0,-1)));
  const invalid=archive.slice(0);new Uint8Array(invalid)[4]=2;assert.throws(()=>decodeDocument(invalid));
});


test("multi-page PDF uses committed canonical geometry and leaves live page intact",async()=>{
  const b=await board(),packets=[];
  const page=b.preparePage("2",1,"Second",true);b.restore(page);packets.push(page);
  assert(b.selectPage("2"));
  assert(b.begin(1,10,20,1,0x112233ff,2,1));b.append(1,[{x:30,y:20,time:2}]);
  const stroke=b.prepare(1,0);b.confirm();packets.push(stroke);
  const target=b.selectObject(20,20,2);assert(target);
  const edit=b.prepareEdit(target,true,5,7);b.confirmEdit();packets.push(edit);
  const before=[...b.displayPackets()];
  const blob=await exportDocumentPdf(b,packets);
  assert.equal(blob.type,"application/pdf");
  const pdf=await blob.text();
  assert.match(pdf,/^%PDF-1\.4/);
  assert.match(pdf,/\/Count 2\b/);
  assert.match(pdf,/15\.00000 27\.00000 m 35\.00000 27\.00000 l/);
  assert.deepEqual([...b.displayPackets()],before);
  const start=Number(/startxref\n(\d+)/.exec(pdf)[1]);
  assert.equal(pdf.slice(start,start+4),"xref");
  const entries=pdf.slice(start).split("\n");
  const count=Number(entries[1].split(" ")[1]);
  for(let i=1;i<count;i++){
    const [offset,,kind]=entries[i+2].split(" ");
    if(kind==="n")assert(pdf.startsWith(i+" 0 obj",Number(offset)));
  }
  for(const match of pdf.matchAll(/\/Length (\d+) >>\nstream\n([\s\S]*?)endstream/g)){
    assert.equal(new TextEncoder().encode(match[2]).length,Number(match[1]));
  }
});


test("journal playback seeks canonical edits without mutating live document",async()=>{
  const b=await board(),packets=[];
  const page=b.preparePage("2",1,"Second",true);b.restore(page);packets.push(page);
  assert(b.selectPage("2"));
  assert(b.begin(1,10,20,1,0x112233ff,2,1));b.append(1,[{x:30,y:20,time:2}]);
  const stroke=b.prepare(1,0);b.confirm();packets.push(stroke);
  const target=b.selectObject(20,20,2);assert(target);
  const edit=b.prepareEdit(target,true,5,7);b.confirmEdit();packets.push(edit);
  const before=[...b.displayPackets()];
  const playback=new JournalPlayback(b,packets);
  const empty=await playback.seek(0,"2");assert.equal(empty.displayCount(),0);assert.equal(empty.pages().length,1);
  const original=await playback.seek(2,"2");assert.match(exportPageSvg(original),/M10 20 L30 20/);
  const moved=await playback.seek(3,"2");assert.equal(moved,original);
  assert.deepEqual([...moved.displayPackets()],before);
  const reversed=await playback.seek(2,"2");assert.notEqual(reversed,moved);
  assert.match(exportPageSvg(reversed),/M10 20 L30 20/);
  assert.deepEqual([...b.displayPackets()],before);
  await assert.rejects(playback.seek(4));
  playback.close();await assert.rejects(playback.seek(0));
});

test("obsolete journal seeks and closed projections cannot publish",async()=>{
  const b=await board(),playback=new JournalPlayback(b,[]);
  const old=playback.seek(0),latest=playback.seek(0);
  assert.equal(await old,null);assert(await latest);
  const pending=new JournalPlayback(b,[]);
  const seek=pending.seek(0);pending.close();assert.equal(await seek,null);
});


test("portable lesson preserves baseline, timing, canonical edits and rejects damaged envelopes",async()=>{
  const b=await board(),packets=[];
  const page=b.preparePage("2",1,"Second",true);b.restore(page);packets.push(page);
  assert(b.selectPage("2"));
  assert(b.begin(1,10,20,1,0x112233ff,2,1));b.append(1,[{x:30,y:20,time:2}]);
  const stroke=b.prepare(1,0);b.confirm();packets.push(stroke);
  const target=b.selectObject(20,20,2);assert(target);
  const edit=b.prepareEdit(target,true,5,7);b.confirmEdit();packets.push(edit);
  const lesson={record:{name:"Урок",duration:3200},baseline:1,elapsed:[0,500,1800],packets};
  const archive=encodeRecording(lesson);
  assert.deepEqual(decodeRecording(archive),lesson);
  const restored=decodeRecording(archive),playback=new JournalPlayback(b,restored.packets);
  assert.equal((await playback.seek(restored.baseline,"2")).displayCount(),0);
  assert.deepEqual([...(await playback.seek(3,"2")).displayPackets()],[...b.displayPackets()]);
  playback.close();
  assert.throws(()=>decodeRecording(archive.slice(0,-1)));
  const badVersion=archive.slice(0);new Uint8Array(badVersion)[4]=2;assert.throws(()=>decodeRecording(badVersion));
  const badCount=archive.slice(0);new DataView(badCount).setUint32(20,100001,true);assert.throws(()=>decodeRecording(badCount));
  assert.throws(()=>encodeRecording({...lesson,elapsed:[0,2000,1000]}));
  assert.throws(()=>encodeRecording({...lesson,elapsed:[1,500,1800]}));
  assert.throws(()=>encodeRecording({...lesson,baseline:4}));
  assert.throws(()=>encodeRecording({...lesson,record:{name:"Урок",duration:100}}));
  const empty={record:{name:"Пауза",duration:500},baseline:0,elapsed:[],packets:[]};
  assert.deepEqual(decodeRecording(encodeRecording(empty)),empty);
});


test("lesson chapters survive portable export and resolve canonical operation boundaries",()=>{
  const packets=[new ArrayBuffer(34),new ArrayBuffer(34),new ArrayBuffer(34)];
  const lesson={record:{name:"Урок",duration:3000,chapters:[{name:"Введение",time:0},{name:"Пример",time:1200},{name:"Итог",time:3000}]},baseline:1,elapsed:[0,500,1800],packets};
  const archive=encodeRecording(lesson);
  assert.equal(new Uint8Array(archive)[4],2);
  assert.deepEqual(decodeRecording(archive),lesson);
  assert.equal(chapterPosition(lesson,0),1);
  assert.equal(chapterPosition(lesson,1200),2);
  assert.equal(chapterPosition(lesson,1800),3);
  assert.equal(chapterPosition(lesson,3000),3);
  assert.throws(()=>chapterPosition(lesson,3001));
  assert.throws(()=>encodeRecording({...lesson,record:{...lesson.record,chapters:[{name:"A",time:2000},{name:"B",time:1000}]}}));
  assert.throws(()=>encodeRecording({...lesson,record:{...lesson.record,chapters:[{name:"A",time:3001}]}}));
  assert.throws(()=>decodeRecording(archive.slice(0,-1)));
});


test("lesson montage compresses overlapping intervals and retains operation dependencies",async()=>{
  const b=await board(),packets=[];
  const page=b.preparePage("2",1,"Second",true);b.restore(page);packets.push(page);assert(b.selectPage("2"));
  assert(b.begin(1,10,20,1,0x112233ff,2,1));b.append(1,[{x:30,y:20,time:2}]);const stroke=b.prepare(1,0);b.confirm();packets.push(stroke);
  const target=b.selectObject(20,20,2);assert(target);const edit=b.prepareEdit(target,true,5,7);b.confirmEdit();packets.push(edit);
  const source={record:{name:"Original",duration:10000,chapters:[{name:"A",time:1000},{name:"B",time:6000}]},baseline:1,elapsed:[0,2000,8000],packets};
  const before=encodeRecording(source);
  const result=editRecording(source,{name:"Copy",cuts:[{start:1000,end:5000},{start:3000,end:6000},{start:9000,end:10000}]});
  assert.equal(result.record.duration,4000);assert.deepEqual(result.elapsed,[0,1000,3000]);
  assert.deepEqual(result.record.chapters,[{name:"A",time:1000},{name:"B",time:1000}]);
  assert.deepEqual(result.packets,source.packets);assert.deepEqual(encodeRecording(source),before);
  const imported=decodeRecording(encodeRecording(result)),playback=new JournalPlayback(b,imported.packets);
  assert.deepEqual([...(await playback.seek(3,"2")).displayPackets()],[...b.displayPackets()]);
  playback.close();
  assert.deepEqual(suggestRecordingCuts(source,1000),[{start:1000,end:2000},{start:3000,end:8000},{start:9000,end:10000}]);
  assert.throws(()=>editRecording(source,{cuts:[{start:2,end:1}]}));
  assert.throws(()=>editRecording(source,{cuts:[{start:0,end:10001}]}));
  const compressed=editRecording(source,{cuts:[{start:0,end:10000}]});
  assert.equal(compressed.record.duration,0);assert.deepEqual(compressed.elapsed,[0,0,0]);
});


test("voice envelope preserves the canonical archive, audio bytes and original timing",async()=>{
  // Synthetic bytes exercise envelope validation only. Native media decoding
  // is independently exercised by Chromium's real MediaRecorder acceptance.
  const source={record:{name:"Voice",duration:3000,voice:{state:"complete",offset:100,ended:2900,blob:new Blob([new Uint8Array([1,2,3,4])],{type:"audio/webm"})}},baseline:0,elapsed:[],packets:[]};
  const archive=await encodeLesson(source);assert.equal(new Uint8Array(archive)[4],3);
  const decoded=decodeRecording(archive);
  assert.equal(decoded.record.voice.offset,100);assert.equal(decoded.record.voice.ended,2900);
  assert.deepEqual(new Uint8Array(await decoded.record.voice.blob.arrayBuffer()),new Uint8Array([1,2,3,4]));
  assert.deepEqual(decoded.packets,source.packets);assert.equal(decoded.record.duration,3000);
  assert.throws(()=>decodeRecording(archive.slice(0,-1)));
  await assert.rejects(encodeLesson({...source,record:{...source.record,voice:{...source.record.voice,ended:3001}}}));
  const edited=editRecording(source,{cuts:[{start:500,end:1500}]});
  assert.equal(edited.record.duration,2000);
  assert.deepEqual(edited.record.voice.segments,[{start:100,end:500,media:0},{start:500,end:1900,media:1400}]);
  assert.equal(voicePosition(edited.record.voice.segments,500),1400);
  assert.equal(voicePosition(edited.record.voice.segments,99),null);
  const reopened=decodeRecording(await encodeLesson(edited));
  assert.deepEqual(reopened.record.voice.segments,edited.record.voice.segments);
  assert.deepEqual(new Uint8Array(await reopened.record.voice.blob.arrayBuffer()),new Uint8Array([1,2,3,4]));
  assert.equal(source.record.duration,3000);
  assert.equal(editRecording(source,{cuts:[{start:0,end:3000}]}).record.voice,undefined);
});

test("adaptive geometry preserves original journal and canonical replay",async()=>{
  const b=await board(),remote=await board();
  assert(b.configureInput(2,0,0,0,1));
  assert(b.begin(1,100,100,1,0x112233ff,3,1));
  assert.equal(b.append(1,Array.from({length:20},(_,i)=>({x:105+i*5,y:100+i%2,time:i+2}))),20);
  const original=b.prepare(1,0);b.confirm();
  const target=original.slice(18,34),replacement=b.recognize(target);
  assert(replacement);assert.equal(new DataView(replacement).getUint32(46,true),2);
  assert.deepEqual(b.render(0),original);
  const hidden=b.prepareMasked(target,{...b.objectState(target),visible:false},1);
  b.confirmEdit();b.restore(replacement);
  assert.equal(b.count(),1);assert.deepEqual(b.render(0),replacement);
  for(const packet of [original,hidden,replacement]){remote.validate(packet);remote.restore(packet);}
  assert.deepEqual(remote.render(0),replacement);
  assert.equal(b.recognize(target),null);
  const remove=b.prepareMasked(replacement.slice(18,34),{...b.objectState(replacement.slice(18,34)),visible:false},1);b.confirmEdit();
  const show=b.prepareMasked(target,{...b.objectState(target),visible:true},1);b.confirmEdit();
  assert.deepEqual(b.render(0),original);
  remote.restore(remove);remote.restore(show);
  assert.deepEqual(remote.render(0),original);
});

test("Unicode text is a durable canonical operation with tombstone and replay",async()=>{
  const b=await board(),remote=await board(),page=new ArrayBuffer(16);
  new DataView(page).setBigUint64(0,1n,true);
  const object=crypto.getRandomValues(new Uint8Array(16)).buffer;
  const value={object,page,visible:true,x:40,y:40,size:24,text:"Привет\n你好\nمرحبا"};
  const first=b.prepareText(value);assert.equal([...b.textPackets()].length,0);
  b.validate(first);b.restore(first);remote.restore(first);
  assert.equal(decodeText([...remote.textPackets()][0]).text,value.text);
  const changed=b.prepareText({...value,text:"новый текст"});b.restore(changed);
  const deleted=b.prepareText({...value,visible:false});b.restore(deleted);
  assert.equal([...b.textPackets()].length,0);
  remote.restore(deleted);remote.restore(changed);assert.equal([...remote.textPackets()].length,0);
  const restored=b.prepareText(value);b.restore(restored);remote.restore(restored);
  assert.equal(remote.textWinner(object).text,value.text);
  const archive=decodeDocument(encodeDocument([first,changed,deleted,restored]));
  const playback=new JournalPlayback(b,archive);const replica=await playback.seek(4);
  assert.equal(replica.textWinner(object).text,value.text);
});
test("text layout wraps graphemes and preserves explicit paragraphs",()=>{
  const rows=layoutText({text:"ab😀cd\n你好",x:1540,y:20,size:24},s=>Array.from(s).length*12);
  assert.equal(rows.map(r=>r.line).join(""),"ab😀cd你好");
  assert(rows.length>=3);assert.equal(rows[1].y,20+24*1.35);
});

test("local digit recognition uses canonical WASM and rejects malformed traces",async()=>{
  const b=await board();
  const candidates=b.recognizeDigit([[{x:10,y:30},{x:40,y:0},{x:40,y:100}]]);
  assert.equal(candidates[0],"1");
  assert.deepEqual(b.recognizeDigit([[{x:1,y:1},{x:1,y:1}]]),[]);
  assert.throws(()=>b.recognizeDigit([]));
});

test("local alphabet recognition supports explicit Latin and Cyrillic selection",async()=>{
  const b=await board(),a=[[{x:0,y:100},{x:40,y:0},{x:80,y:100}],[{x:20,y:60},{x:60,y:60}]];
  assert.equal(b.recognizeDigit(a,1)[0],"A");
  assert.equal(b.recognizeDigit(a,2)[0],"А");
  assert.deepEqual(b.recognizeDigit(a,99),[]);
});

test("selected ink hide reuses canonical visibility batch and leaves other ink untouched",async()=>{
  const b=await board(),targets=[];
  for(let i=0;i<2;i++){
    assert(b.begin(1,20+i*100,20,1,0x112233ff,3,1));
    b.append(1,[{x:30+i*100,y:50,time:2}]);
    const p=b.prepare(1,0);b.confirm();targets.push(p.slice(18,34));
  }
  assert.equal(b.count(),2);
  const hidden=b.prepareHide([targets[0]]);
  assert.equal(hidden.length,1);b.confirmEraser();
  assert.equal(b.count(),1);assert.equal(b.objectState(targets[0]).visible,false);
  assert.equal(b.objectState(targets[1]).visible,true);
});

test("automatic spatial segmentation and local descriptor use the canonical recognizer",async()=>{
  const b=await board(),a=[{x:0,y:0},{x:0,y:40}],c=[{x:50,y:0},{x:50,y:40}],d=[{x:0,y:100},{x:0,y:140}];
  assert.deepEqual(b.segmentHandwriting([a,c,d]),[[[0],[1]],[[2]]]);
  const feature=b.handwritingDescriptor([a]);assert.equal(feature.length,32);
  assert.equal(b.handwritingDistance(feature,feature),0);
  assert.equal(b.recognizeDigit([[{x:0,y:100},{x:40,y:0},{x:80,y:100}],[{x:20,y:60},{x:60,y:60}]],3)[0],"Α");
});

test("sequence context ranks only visually supplied alternatives",async()=>{
  const b=await board();
  assert.deepEqual(b.handwritingContext([[{label:"HELLO",score:.1}],[{label:"WORD",score:.1},{label:"WORLD",score:.2}],[]],1),["HELLO","WORLD","?"]);
  const a=[[{x:0,y:100},{x:40,y:0},{x:80,y:100}],[{x:20,y:60},{x:60,y:60}]];
  assert.equal(b.recognizeWord(a,1)[0].label,"A");
});

test("ink geometry and color survive remote replay and document import",async()=>{
  const b=await board(),page=new ArrayBuffer(16);
  new DataView(page).setBigUint64(0,1n,true);
  const object=crypto.getRandomValues(new Uint8Array(16)).buffer;
  const ink={rgba:0x0344aaff,width:192.25};
  const value={object,page,visible:true,x:80,y:50,size:120,text:"Привет",ink};
  const packet=b.prepareText(value);
  const replay=new JournalPlayback(b,decodeDocument(encodeDocument([packet])));
  const replica=await replay.seek(1);
  assert.deepEqual(replica.textWinner(object).ink,ink);
  const styled={...ink,penWidth:12.25};
  const styledPacket=b.prepareText({...value,ink:styled});
  const styledReplica=await board();
  styledReplica.restore(styledPacket);
  assert.deepEqual(styledReplica.textWinner(object).ink,styled);
  const imported=await new JournalPlayback(b,decodeDocument(encodeDocument([styledPacket]))).seek(1);
  assert.deepEqual(imported.textWinner(object).ink,styled);
  for(const penWidth of [0,-1,101,NaN,Infinity])assert.throws(()=>b.prepareText({...value,ink:{...ink,penWidth}}));
  assert.equal(inkFontWeight(undefined,100),400);
  assert.equal(inkFontWeight(3,100),400);
  assert.equal(inkFontWeight(12,100),700);
  assert.equal(inkFontWeight(24,100),900);
  assert.throws(()=>b.prepareText({...value,ink:{...ink,width:-1}}));
  assert.throws(()=>b.prepareText({...value,ink:{...ink,rgba:0}}));
  assert.equal(b.handwritingDelay(0,0,false),1400);
  assert.ok(b.handwritingDelay(100,1400,true)<b.handwritingDelay(1000,1400,true));
});

test("word spacing distinguishes МИР from a separate following letter",async()=>{
  const b=await board();
  const strokes=[
    [[0,10],[0,0],[4,6],[8,0],[8,10]],
    [[10,0],[10,10],[18,0],[18,10]],
    [[20,10],[20,0],[25,0],[28,2],[28,4],[25,5],[20,5]],
    [[40,0],[40,10],[48,0],[48,10]]
  ].map(s=>s.map(([x,y])=>({x,y})));
  assert.deepEqual(b.segmentHandwriting(strokes,true),[[[0,1,2],[3]]]);
  assert.equal(b.recognizeWord(strokes.slice(0,3),2)[0].label,"МИР");
  assert.equal(b.recognizeWord(strokes.slice(3),2)[0].label,"И");
});
