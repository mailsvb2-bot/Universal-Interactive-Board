import {LocalHandwritingModel} from "./handwriting-model.js";

export const MODEL_SPECS=Object.freeze({
  onlinehtr:{label:"OnlineHTR · английский",kind:"ink",alphabet:1},
  cyrillic:{label:"Cyrillic HTR · русский",kind:"vision",alphabet:2},
  ppocr:{label:"PP-OCR · кириллица",kind:"ctc",alphabet:2},
  trocr:{label:"TrOCR · русский",kind:"vision",alphabet:2}
});
const MAX_BYTES=400*1024*1024;
const MAX_TOKENS=64;

export function rasterInk(strokes,width,height,stretch=false){
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<16||height<16||width>2048||height>512)throw Error("Некорректный размер изображения");
  const points=strokes.flat();
  if(!points.length||points.length>8192||points.some(p=>!Number.isFinite(p.x)||!Number.isFinite(p.y)))throw Error("Некорректные штрихи");
  const x=Math.min(...points.map(p=>p.x)),y=Math.min(...points.map(p=>p.y));
  const w=Math.max(1,Math.max(...points.map(p=>p.x))-x),h=Math.max(1,Math.max(...points.map(p=>p.y))-y);
  const sx=(width-8)/w,sy=(height-8)/h,scale=Math.min(sx,sy);
  const a=stretch?sx:scale,b=stretch?sy:scale;
  const canvas=document.createElement("canvas");canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext("2d",{willReadFrequently:true});
  if(!ctx)throw Error("Растеризация недоступна");
  ctx.fillStyle="#fff";ctx.fillRect(0,0,width,height);
  ctx.strokeStyle="#000";ctx.fillStyle="#000";ctx.lineWidth=Math.max(1,height/24);ctx.lineCap="round";ctx.lineJoin="round";
  for(const stroke of strokes){
    if(!stroke.length)continue;
    ctx.beginPath();ctx.moveTo(4+(stroke[0].x-x)*a,4+(stroke[0].y-y)*b);
    for(const p of stroke.slice(1))ctx.lineTo(4+(p.x-x)*a,4+(p.y-y)*b);
    if(stroke.length===1){ctx.arc(4+(stroke[0].x-x)*a,4+(stroke[0].y-y)*b,ctx.lineWidth/2,0,Math.PI*2);ctx.fill();}
    else ctx.stroke();
  }
  return ctx.getImageData(0,0,width,height);
}

export function imageTensor(image,mean,std,order="rgb"){
  if(!Array.isArray(mean)||!Array.isArray(std)||mean.length!==3||std.length!==3||mean.some(v=>!Number.isFinite(v))||std.some(v=>!Number.isFinite(v)||v<=0)||!["rgb","bgr"].includes(order))throw Error("Некорректная нормализация");
  const n=image.width*image.height,out=new Float32Array(3*n);
  for(let c=0;c<3;c++)for(let i=0;i<n;i++)out[c*n+i]=(image.data[4*i+(order==="bgr"?2-c:c)]/255-mean[c])/std[c];
  return out;
}

export function decodeImageCTC(data,steps,charset,blank){
  const n=charset.length+1;
  if(!Number.isInteger(steps)||steps<1||steps>4096||data.length!==steps*n||!Number.isInteger(blank)||blank<0||blank>=n)throw Error("Некорректный CTC выход");
  let text="",prev=blank;
  for(let i=0;i<steps;i++){
    let best=0;
    for(let j=0;j<n;j++){if(!Number.isFinite(data[i*n+j]))throw Error("Некорректный CTC выход");if(data[i*n+j]>data[i*n+best])best=j;}
    if(best!==blank&&best!==prev)text+=charset[best-(best>blank?1:0)];
    prev=best;
  }
  return text;
}

export async function decodeAutoregressive(step,decode,start,eos,maxTokens=MAX_TOKENS){
  if(!Number.isInteger(start)||start<0||!Number.isInteger(eos)||eos<0||!Number.isInteger(maxTokens)||maxTokens<1||maxTokens>MAX_TOKENS)throw Error("Некорректные токены декодера");
  const ids=[start];
  for(let i=0;i<maxTokens;i++){
    const logits=await step(ids);
    if(!logits.length||logits.length>1000000||eos>=logits.length)throw Error("Некорректный словарь декодера");
    let best=0;
    for(let j=0;j<logits.length;j++){if(!Number.isFinite(logits[j]))throw Error("Некорректный выход декодера");if(logits[j]>logits[best])best=j;}
    if(best===eos)return decode(ids.slice(1));
    ids.push(best);
  }
  throw Error("Декодер не завершил строку");
}

function checkedConfig(config,id){
  const spec=MODEL_SPECS[id];
  if(!spec||config.id!==id||config.kind!==spec.kind||config.version!==1)throw Error("Несовместимый манифест");
  if(!config.files||typeof config.files!=="object")throw Error("Нет файлов модели");
  const roles=spec.kind==="vision"?["encoder","decoder","tokenizer"]:spec.kind==="ink"?["model","config"]:["model"];
  if(Object.keys(config.files).length!==roles.length||roles.some(role=>!config.files[role]))throw Error("Неполный комплект модели");
  return spec;
}

async function verifiedFile(files,entry){
  if(!entry||typeof entry.name!=="string"||!/^[-a-zA-Z0-9_.]+$/.test(entry.name)||!/^[a-f0-9]{64}$/.test(entry.sha256))throw Error("Некорректный файл манифеста");
  const file=files.get(entry.name);
  if(!file||file.size<1||file.size>MAX_BYTES)throw Error("Отсутствует файл: "+entry.name);
  const bytes=await file.arrayBuffer();
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),v=>v.toString(16).padStart(2,"0")).join("");
  if(hash!==entry.sha256)throw Error("Контрольная сумма не совпадает: "+entry.name);
  return file;
}

export class ModelPacks{
  #packs=new Map();
  #active=null;
  #session=null;
  constructor(runtime){this.runtime=runtime;}
  ready(id){return this.#packs.has(id);}
  async install(files){
    const map=new Map();
    for(const file of files){if(map.has(file.name))throw Error("Повторное имя файла");map.set(file.name,file);}
    const manifest=map.get("uib-model.json");
    if(!manifest||manifest.size>65536)throw Error("Выберите комплект с uib-model.json");
    const config=JSON.parse(await manifest.text()),spec=checkedConfig(config,config.id);
    let total=0;const verified={};
    for(const [role,entry] of Object.entries(config.files)){
      const file=await verifiedFile(map,entry);total+=file.size;
      if(total>MAX_BYTES)throw Error("Комплект превышает лимит памяти");
      verified[role]=file;
    }
    const runtime=await this.runtime();
    if(!runtime?.ort?.InferenceSession||!runtime.ort.Tensor)throw Error("Локальный ONNX Runtime недоступен");
    // Install only after a real session has been created and smoke-tested.
    await this.release();
    const session=await this.open({config,spec,verified},runtime);
    try{
      const test=await session.recognize([[{x:0,y:0},{x:8,y:16},{x:16,y:0}]]);
      if(!Array.isArray(test))throw Error("Ошибка проверки модели");
    }catch(error){await session.release();throw error;}
    this.#packs.set(config.id,{config,spec,verified});
    this.#active=config.id;this.#session=session;
    return config.id;
  }
  async release(){
    const session=this.#session;this.#session=null;this.#active=null;
    if(session)await session.release();
  }
  async recognize(id,strokes,alphabet){
    const pack=this.#packs.get(id);
    if(!pack||pack.spec.alphabet!==alphabet)throw Error("Выберите подходящий алфавит и установленную модель");
    if(this.#active!==id){
      await this.release();
      this.#session=await this.open(pack,await this.runtime());this.#active=id;
    }
    return this.#session.recognize(strokes);
  }
  async open(pack,runtime){
    const {config:c,spec,verified:f}=pack,{ort}=runtime;
    if(spec.kind==="ink")return LocalHandwritingModel.load(f.model,f.config,ort);
    const sessions=[];
    async function open(file){
      const session=await ort.InferenceSession.create(await file.arrayBuffer(),{executionProviders:["wasm"],graphOptimizationLevel:"all"});
      sessions.push(session);return session;
    }
    const release=async()=>{for(const session of sessions.reverse())await session.release();};
    try{
      const first=await open(spec.kind==="vision"?f.encoder:f.model);
      const input=c.input;
      if(!input||!first.inputNames.includes(input.name))throw Error("Несовместимый вход изображения");
      const tensor=strokes=>new ort.Tensor("float32",imageTensor(rasterInk(strokes,input.width,input.height,input.stretch===true),input.mean,input.std,input.order),[1,3,input.height,input.width]);
      const proposal=text=>typeof text==="string"&&text.trim()?[{label:text.trim(),score:0}]:[];
      if(spec.kind==="ctc"){
        if(typeof c.charset!=="string"||!c.charset.length||Array.from(c.charset).length>4096||!first.outputNames.includes(c.output))throw Error("Несовместимый CTC комплект");
        const charset=Array.from(c.charset);
        return {release,recognize:async strokes=>{
          const out=(await first.run({[input.name]:tensor(strokes)}))[c.output];
          if(!out||out.dims.length!==3||out.dims[0]!==1||out.dims[2]!==charset.length+1)throw Error("Размерность CTC не совпадает");
          return proposal(decodeImageCTC(out.data,out.dims[1],charset,c.blank));
        }};
      }
      if(typeof runtime.tokenizer!=="function")throw Error("Локальный токенизатор недоступен");
      const tokenizer=await runtime.tokenizer(await f.tokenizer.text());
      const second=await open(f.decoder),d=c.decoder;
      if(!d||!first.outputNames.includes(c.output)||!second.inputNames.includes(d.ids)||!second.inputNames.includes(d.hidden)||!second.outputNames.includes(d.output)||second.inputNames.length!==2)throw Error("Несовместимая сигнатура энкодера/декодера");
      return {release,recognize:async strokes=>{
        const hidden=(await first.run({[input.name]:tensor(strokes)}))[c.output];
        if(!hidden)throw Error("Нет выхода энкодера");
        const text=await decodeAutoregressive(async ids=>{
          const result=(await second.run({[d.ids]:new ort.Tensor("int64",BigInt64Array.from(ids,BigInt),[1,ids.length]),[d.hidden]:hidden}))[d.output];
          if(!result||result.dims.length!==3||result.dims[0]!==1||result.dims[1]!==ids.length)throw Error("Размерность декодера не совпадает");
          return result.data.subarray((ids.length-1)*result.dims[2],ids.length*result.dims[2]);
        },ids=>tokenizer.decode(ids,{skip_special_tokens:true}),d.start,d.eos);
        return proposal(text);
      }};
    }catch(error){await release();throw error;}
  }
}
