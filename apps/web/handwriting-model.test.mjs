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
