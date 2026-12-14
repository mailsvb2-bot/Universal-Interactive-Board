import test from "node:test";
import assert from "node:assert/strict";
import {inkFeatures,decodeCTC,ctcCandidates} from "./handwriting-model.js";

test("CTC blank separates repeated symbols",()=>{
  assert.equal(decodeCTC(new Float32Array([0,-3,-3,0,0,-3]),3,["a"])[0].label,"aa");
});
test("stroke feature adapter bounds input and marks stroke starts",()=>{
  const data=inkFeatures([[{x:0,y:0},{x:0,y:10}],[{x:2,y:0},{x:2,y:10}]],2);
  assert.equal(data[2],1);
  assert.equal(Array.from(data).filter((v,i)=>i%3===2&&v===1).length,2);
  assert.throws(()=>inkFeatures([[{x:0,y:0}]],2));
});
test("invalid CTC output fails closed",()=>{
  assert.throws(()=>decodeCTC(new Float32Array([NaN,0]),1,["a"]));
});

import {HandwritingProviders} from "./handwriting-model.js";

test("one-click switch only selects available providers and pins active inference",async()=>{
  const provider=(id,ready=true)=>({id,label:id,ready:()=>ready,recognize:async()=>[{label:id,score:0}]});
  const models=new HandwritingProviders([provider("glyph"),provider("sequence"),provider("onnx",false)],"glyph");
  assert.equal(models.cycle(),"sequence");
  assert.throws(()=>models.select("onnx"));
  assert.equal(models.selected,"sequence");
  const result=await models.run(async recognize=>{
    assert.throws(()=>models.cycle());
    return recognize([],1);
  });
  assert.deepEqual(result,[{label:"sequence",score:0}]);
  assert.equal(models.cycle(),"glyph");
});
test("failed inference never silently switches models",async()=>{
  const models=new HandwritingProviders([{id:"bad",ready:()=>true,recognize:()=>{throw Error("failed");}}],"bad");
  await assert.rejects(models.run(recognize=>recognize([],1)),/failed/);
  assert.equal(models.busy,false);
  assert.equal(models.selected,"bad");
});

import {decodeImageCTC,decodeAutoregressive,imageTensor,MODEL_SPECS,inkLayout} from "./handwriting-pack.js";

test("image CTC supports first and last blank",()=>{
  assert.equal(decodeImageCTC([-12,12,12,-12,-12,12],3,["Я"],0),"ЯЯ");
  assert.equal(decodeImageCTC([12,-12,-12,12,12,-12],3,["Я"],1),"ЯЯ");
});
test("autoregressive decoder stops at EOS and rejects truncation",async()=>{
  assert.equal(await decodeAutoregressive(async ids=>ids.length===1?[0,2,0]:[0,0,2],ids=>ids.join(","),0,2),"1");
  await assert.rejects(decodeAutoregressive(async()=>[0,1,0],()=>"",0,2,2),/не завершил/);
});
test("image input follows configured channel order",()=>{
  const image={width:1,height:1,data:new Uint8Array([255,0,0,255])};
  assert.deepEqual(Array.from(imageTensor(image,[0,0,0],[1,1,1],"bgr")),[0,0,1]);
  assert.equal(Object.keys(MODEL_SPECS).length,4);
});

test("ink layout preserves aspect ratio and reserves full pen radius",()=>{
  const layout=inkLayout({w:10,h:20},1022,182,"center");
  assert.equal(layout.a,layout.b);
  assert.ok(layout.x>=layout.lineWidth/2);
  assert.ok(layout.y>=layout.lineWidth/2);
  const wide=inkLayout({w:200,h:10},320,48,"ctc-pad");
  assert.ok(wide.contentWidth<=320);
  const thin=inkLayout({w:10,h:20},320,48,"ctc-pad");
  assert.ok(thin.contentWidth<320);
});
test("CTC right padding is zero after normalization, not white",()=>{
  const image={width:2,height:1,contentWidth:1,data:new Uint8Array([255,255,255,255,255,255,255,255])};
  assert.deepEqual(Array.from(imageTensor(image,[.5,.5,.5],[.5,.5,.5])),[1,0,1,0,1,0]);
});


import {HandwritingProfile} from "./handwriting-model.js";
function profileFixture(){
  const storage=new Map();
  const profile=new HandwritingProfile({getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},(a,b)=>Math.abs(a[0]-b[0])/10);
  return {profile,storage};
}
const feature=n=>[n,...Array(31).fill(1)];
test("explicit correction improves repeated personal recognition and survives reload",()=>{
  const {profile,storage}=profileFixture(),f=feature(10),base=[{label:"ошибка",score:0}];
  assert.equal(profile.suggest(f,2,"line",base)[0].label,"ошибка");
  assert.equal(profile.learn([{feature:f,alphabet:2,scope:"line",label:"ошибка"}],"привет"),1);
  assert.equal(profile.suggest(f,2,"line",base)[0].label,"привет");
  const restored=new HandwritingProfile({getItem:k=>storage.get(k)},(a,b)=>Math.abs(a[0]-b[0])/10);
  assert.equal(restored.suggest(f,2,"line",base)[0].label,"привет");
  assert.equal(restored.suggest(f,1,"line",base)[0].label,"ошибка");
  assert.equal(restored.suggest(f,2,"glyph",base)[0].label,"ошибка");
});
test("conflicting nearby personal samples do not override model",()=>{
  const {profile}=profileFixture();
  profile.learn([{feature:feature(10),alphabet:2,scope:"glyph",label:"Б"}],"А");
  profile.learn([{feature:feature(12),alphabet:2,scope:"glyph",label:"А"}],"Б");
  const base=[{label:"В",score:0}];
  assert.deepEqual(profile.suggest(feature(11),2,"glyph",base),base);
  profile.reset();assert.equal(profile.count(),0);
});
test("profile rejects ambiguous alignment and unsafe labels",()=>{
  const {profile}=profileFixture(),v={feature:feature(10),alphabet:2,scope:"word",label:"нет"};
  assert.equal(profile.learn([v,v],"два слова"),0);
  assert.equal(profile.learn([v],"да;нет"),0);
  assert.equal(profile.learn([v],"да\nнет"),0);
  assert.equal(profile.count(),0);
});
test("same descriptor correction supersedes obsolete label",()=>{
  const {profile}=profileFixture(),v={feature:feature(10),alphabet:2,scope:"word",label:"нет"};
  profile.learn([v],"да");profile.learn([{...v,label:"да"}],"мир");
  assert.equal(profile.count(),1);
  assert.equal(profile.suggest(v.feature,2,"word",[])[0].label,"мир");
});


test("CTC sums alignments rather than selecting individual greedy symbols",()=>{
  // Each frame prefers blank, yet P(a)=.64 exceeds P(empty)=.36.
  const result=ctcCandidates([.6,.4,.6,.4],2,["a"],0,{format:"probabilities"});
  assert.equal(result[0].label,"a");
  assert.ok(Math.abs(result[0].score+Math.log(.64))<1e-10);
});
test("CTC prefix beam agrees with exhaustive path probability",()=>{
  const rows=[[.25,.5,.25],[.5,.25,.25],[.25,.25,.5]];
  const sums=new Map();
  for(let a=0;a<3;a++)for(let b=0;b<3;b++)for(let c=0;c<3;c++){
    const ids=[a,b,c],label=ids.filter((v,i)=>v!==0&&(i===0||v!==ids[i-1])).map(v=>["","a","b"][v]).join("");
    sums.set(label,(sums.get(label)??0)+rows[0][a]*rows[1][b]*rows[2][c]);
  }
  const expected=[...sums].filter(([s])=>s).sort((a,b)=>b[1]-a[1]);
  const actual=ctcCandidates(rows.flat(),3,["a","b"],0,{format:"probabilities",beamWidth:16});
  assert.equal(actual[0].label,expected[0][0]);
  for(const candidate of actual)assert.ok(Math.abs(Math.exp(-candidate.score)-sums.get(candidate.label))<1e-10);
});
test("blank-dominant CTC abstains and malformed probabilities fail",()=>{
  assert.deepEqual(ctcCandidates([.99,.01],1,["a"],0,{format:"probabilities"}),[]);
  assert.throws(()=>ctcCandidates([1.2,-.2],1,["a"],0,{format:"probabilities"}));
});


import {agreeCandidates} from "./handwriting-model.js";
test("model agreement uses rank not incompatible scores and preserves primary on disagreement",()=>{
  const primary=[{label:"тир",score:0},{label:"мир",score:100}];
  assert.equal(agreeCandidates(primary,[{label:"МИР",score:0}])[0].label,"мир");
  assert.equal(agreeCandidates(primary,[{label:"дом",score:-100}])[0].label,"тир");
  assert.equal(agreeCandidates([],primary)[0].label,"тир");
});
test("optional verifier runs for each line, same alphabet, within pinned operation",async()=>{
  let calls=0;
  const models=new HandwritingProviders([
    {id:"ppocr",label:"P",scope:"line",alphabet:2,ready:()=>true,recognize:()=>[{label:"тир",score:0},{label:"мир",score:1}]},
    {id:"trocr",label:"T",scope:"line",alphabet:2,ready:()=>true,recognize:()=>{calls++;return [{label:"мир",score:0}];}},
    {id:"en",label:"E",scope:"line",alphabet:1,ready:()=>true,recognize:()=>{throw Error("wrong language");}}
  ],"ppocr");
  await models.run(async recognize=>{
    assert.equal((await recognize([],2))[0].label,"мир");
    assert.equal((await recognize([],2))[0].label,"мир");
  },{verify:true});
  assert.equal(calls,2);
  assert.equal(models.selected,"ppocr");
});
test("verifier failure preserves primary and reports degraded execution",async()=>{
  const events=[];
  const models=new HandwritingProviders([
    {id:"ppocr",label:"P",scope:"line",alphabet:2,ready:()=>true,recognize:()=>[{label:"текст",score:0}]},
    {id:"trocr",label:"T",scope:"line",alphabet:2,ready:()=>true,recognize:()=>{throw Error("failed");}}
  ],"ppocr");
  const result=await models.run(recognize=>recognize([],2),{verify:true,onVerification:e=>events.push(e.status)});
  assert.equal(result[0].label,"текст");
  assert.equal(result.verificationRejected,true);
  assert.deepEqual(events,["running","failed"]);
});

test("smart model respects language and installed packs, with explicit single-model fallback",async()=>{
  let ready=false;
  const models=new HandwritingProviders(["glyph","sequence","mnist","ppocr"].map(id=>({
    id,ready:()=>id!=="ppocr"||ready,alphabet:({mnist:0,ppocr:2})[id],
    scope:id==="ppocr"?"line":"glyph",recognize:()=>[{label:"дом",score:0}]
  })),"glyph");
  assert.equal(models.smartModel(0),"mnist");
  assert.equal(models.smartModel(2),"sequence");
  ready=true;
  assert.equal(models.smartModel(1),"sequence");
  models.select(models.smartModel(2));
  assert.equal(models.selected,"ppocr");
  const events=[];
  const result=await models.run(r=>r([],2),{verify:true,onVerification:e=>events.push(e.status)});
  assert.equal(result[0].label,"дом");
  assert.equal(result.verificationRejected,true);
  assert.deepEqual(events,["unavailable"]);
});

 test("automatic verification requires matching top predictions, even when alternatives overlap",()=>{
  const a=[{label:"мир",score:0},{label:"тир",score:1}];
  assert.equal(agreeCandidates(a,[{label:"МИР",score:0}]).verificationRejected,undefined);
  assert.equal(agreeCandidates(a,[{label:"тир",score:0},{label:"мир",score:1}]).verificationRejected,true);
  assert.equal(agreeCandidates(a,[]).verificationRejected,true);
  assert.equal(agreeCandidates([],a).verificationRejected,true);
});

test("a failed verifier cannot authorize later groups in the same operation",async()=>{
  let calls=0;
  const models=new HandwritingProviders([
    {id:"a",alphabet:2,scope:"line",ready:()=>true,recognize:()=>[{label:"мир",score:0}]},
    {id:"b",alphabet:2,scope:"line",ready:()=>true,recognize:()=>{calls++;return [];}}
  ],"a");
  await models.run(async recognize=>{
    assert.equal((await recognize([],2)).verificationRejected,true);
    assert.equal((await recognize([],2)).verificationRejected,true);
  },{verify:true});
  assert.equal(calls,1);
  assert.equal((await models.run(recognize=>recognize([],2))).verificationRejected,undefined);
});

test("pending correction evidence survives reload and is consumed or cleared",()=>{
  const {profile,storage}=profileFixture();
  const key=Array(16).fill(1).join(",");
  const sample={feature:feature(10),label:"А",alphabet:2,scope:"glyph"};
  profile.remember(key,sample);
  profile.remember("invalid",sample);
  const restored=new HandwritingProfile({getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},()=>0);
  assert.deepEqual(restored.sample(key),sample);
  assert.equal(restored.pending().size,1);
  assert.equal(restored.learn([restored.sample(key)],"Л"),1);
  restored.forget(key);
  assert.equal(profile.sample(key),undefined);
  profile.remember(key,sample);
  restored.clearPending();
  assert.equal(profile.pending().size,0);
  assert.equal(profile.count(),1);
  profile.remember(key,sample);
  restored.reset();
  assert.equal(profile.pending().size,0);
  assert.equal(profile.count(),0);
});

import {serverInkProvider} from "./handwriting-model.js";
test("remote ink is opt-in and manual only even with verification",async()=>{
  let enabled=false,calls=0;
  const remote=serverInkProvider({alphabet:2,enabled:()=>enabled,request:async body=>{
    calls++;assert.equal(body.language,"ru");assert.deepEqual(body.strokes,[[{x:1,y:2}]]);
    return {manual_only:true,candidates:[{label:"Дом",rank:0}]};
  }});
  const local={id:"glyph",ready:()=>true,recognize:()=>[]};
  const models=new HandwritingProviders([local,remote],"glyph");
  assert.throws(()=>models.select(remote.id));assert.equal(calls,0);
  enabled=true;assert.equal(models.smartModel(2),"sequence");
  models.select(remote.id);
  const result=await models.run(r=>r([[{x:1,y:2}]],2),{verify:true});
  assert.equal(result[0].label,"Дом");assert.equal(result.verificationRejected,true);
  enabled=false;await assert.rejects(models.run(r=>r([[{x:1,y:2}]],2)));assert.equal(calls,1);
});
test("remote ink rejects mixed scripts, malformed replies and invalid coordinates",async()=>{
  let reply={manual_only:true,candidates:[{label:"Koт",rank:0}]};
  const remote=serverInkProvider({alphabet:2,enabled:()=>true,request:async()=>reply});
  const ink=[[{x:0,y:1}]];
  await assert.rejects(remote.recognize(ink,2));
  reply={manual_only:false,candidates:[]};await assert.rejects(remote.recognize(ink,2));
  await assert.rejects(remote.recognize([[{x:NaN,y:1}]],2));
  await assert.rejects(remote.recognize(ink,1));
  reply={manual_only:true,candidates:[]};assert.deepEqual(await remote.recognize(ink,2),[]);
});

 test("consented remote automatic recognition requires independent agreement",async()=>{
 let enabled=true,label="Дом";const remote=serverInkProvider({alphabet:2,enabled:()=>enabled,request:async()=>({manual_only:true,candidates:[{label:"Дом",rank:0}]})});
 const verifier={id:"ppocr",alphabet:2,scope:"line",ready:()=>true,recognize:()=>[{label,score:0}]};
 const models=new HandwritingProviders([remote,verifier],"ppocr");
 assert.equal(models.smartModel(2), "ppocr");assert.equal(models.smartModel(2,{remote:true}),remote.id);models.select(remote.id);
 const run=()=>models.run(r=>r([[{x:1,y:2}]],2),{automatic:true});
 assert.equal((await run()).verificationRejected,undefined);label="Лом";assert.equal((await run()).verificationRejected,true);
 enabled=false;await assert.rejects(run());
 });

 test("experimental remote-only replacement is opt-in and fails closed on instability",async()=>{
 let calls=0,stable=true,enabled=true;
 const remote=serverInkProvider({alphabet:2,enabled:()=>enabled,request:async()=>({manual_only:true,candidates:[{label:++calls%2===1||stable?"Дом":"Лом",rank:0}]})});
 const models=new HandwritingProviders([remote],remote.id);
 const run=options=>models.run(r=>r([[{x:10,y:20},{x:30,y:40}]],2),options);
 assert.equal((await run({automatic:true})).verificationRejected,true);
 calls=0;assert.equal((await run({automatic:true,allowStableRemote:true})).verificationRejected,undefined);assert.equal(calls,2);
 calls=0;stable=false;assert.equal((await run({automatic:true,allowStableRemote:true})).verificationRejected,true);
 calls=0;assert.equal((await run({automatic:true,allowStableRemote:true,verify:true})).verificationRejected,true);assert.equal(calls,1);
 });

 test("digit routing accepts only independent numeric agreement, without comparing language ranks",async()=>{
 const calls=[];const provider=alphabet=>serverInkProvider({alphabet,enabled:()=>true,request:async body=>{calls.push(body.language);return {manual_only:true,candidates:[{label:alphabet===0?"123":"К",rank:0}]};}});
 const models=new HandwritingProviders([provider(0),provider(2)],"server-ink-2");
 const ink=[[{x:1,y:2}]];
 const result=await models.run(r=>r(ink,2),{automatic:true,digitEvidence:()=> "123"});
 assert.equal(result[0].label,"123");assert.equal(result.verificationRejected,undefined);assert.deepEqual(calls,["digits"]);
 calls.length=0;const rejected=await models.run(r=>r(ink,2),{automatic:true,digitEvidence:()=> "124"});
 assert.equal(rejected.verificationRejected,true);assert.deepEqual(calls,["digits","ru"]);
 });

 test("remote context is bounded and not sent to the numeric model",async()=>{
 const calls=[];const provider=alphabet=>serverInkProvider({alphabet,enabled:()=>true,request:async body=>{calls.push(body);return {manual_only:true,candidates:[]};}});
 const ink=[[{x:1,y:2}]];await provider(2).recognize(ink,2,{preContext:"01234567890123456789012345"});await provider(0).recognize(ink,0,{preContext:"secret"});
 assert.equal(calls[0].pre_context,"67890123456789012345");assert.equal("pre_context" in calls[1],false);
 });

 test("explicit primary ML Kit policy uses one request and cannot bypass requested independent verification",async()=>{
 let calls=0,rank=0,enabled=true;const remote=serverInkProvider({alphabet:2,enabled:()=>enabled,request:async()=>{calls++;return {manual_only:true,candidates:[{label:"Дом",rank}]};}});
 const models=new HandwritingProviders([remote],remote.id),ink=[[{x:10,y:20},{x:30,y:40}]];
 const run=options=>models.run(r=>r(ink,2),{automatic:true,...options});
 assert.equal((await run({allowPrimaryRemote:true})).verificationRejected,undefined);assert.equal(calls,1);
 rank=1;assert.equal((await run({allowPrimaryRemote:true})).verificationRejected,true);
 rank=0;assert.equal((await run({allowPrimaryRemote:true,verify:true})).verificationRejected,true);
 assert.equal((await run({})).verificationRejected,true);
 enabled=false;await assert.rejects(run({allowPrimaryRemote:true}));
 });
