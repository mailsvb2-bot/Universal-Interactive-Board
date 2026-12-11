import * as ort from "onnxruntime-web/wasm";
import {Tokenizer} from "@huggingface/tokenizers";
ort.env.wasm.numThreads=1;
ort.env.wasm.proxy=false;
ort.env.wasm.wasmPaths={
  mjs:new URL("./ort-wasm-simd-threaded.mjs",import.meta.url).href,
  wasm:new URL("./ort-wasm-simd-threaded.wasm",import.meta.url).href
};
export {ort};
export function tokenizer(json){
  const value=JSON.parse(json);
  if(!value.tokenizer||!value.config)throw Error("Missing tokenizer metadata");
  return new Tokenizer(value.tokenizer,value.config);
}
