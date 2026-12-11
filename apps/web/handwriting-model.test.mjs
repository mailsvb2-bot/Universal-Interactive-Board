import test from "node:test";
import assert from "node:assert/strict";
import {inkFeatures,decodeCTC} from "./handwriting-model.js";

test("CTC blank separates repeated symbols",()=>{
  assert.deepEqual(decodeCTC(new Float32Array([0,-3,-3,0,0,-3]),3,["a"]),[{label:"aa",score:0}]);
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

import {decodeImageCTC,decodeAutoregressive,imageTensor,MODEL_SPECS} from "./handwriting-pack.js";

test("image CTC supports first and last blank",()=>{
  assert.equal(decodeImageCTC([0,1,1,0,0,1],3,["Я"],0),"ЯЯ");
  assert.equal(decodeImageCTC([1,0,0,1,1,0],3,["Я"],1),"ЯЯ");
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
