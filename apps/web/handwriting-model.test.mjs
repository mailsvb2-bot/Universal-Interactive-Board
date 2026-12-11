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
