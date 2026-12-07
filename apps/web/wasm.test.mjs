import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {BoardBridge} from "./bridge.js";
import {drawPacket} from "./renderer.js";
const binary=await readFile(process.env.CARGO_TARGET_DIR ? process.env.CARGO_TARGET_DIR+"/wasm32-unknown-unknown/release/uib_web.wasm" : new URL("../../target/wasm32-unknown-unknown/release/uib_web.wasm",import.meta.url));
async function board(){
  const {instance}=await WebAssembly.instantiate(binary,{});
  return new BoardBridge(instance.exports);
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
