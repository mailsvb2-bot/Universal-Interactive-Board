// Explicit local model adapter. Never fetch model weights or execute imported JS.
const MAX_MODEL_BYTES=64*1024*1024;
const MAX_STEPS=4096;

export function inkFeatures(strokes,pointsPerUnit){
  if(!Number.isFinite(pointsPerUnit)||pointsPerUnit<1||pointsPerUnit>100)throw Error("Некорректная частота модели");
  const points=strokes.flat();
  if(!points.length||points.length>8192||points.some(p=>!Number.isFinite(p.x)||!Number.isFinite(p.y)))throw Error("Некорректная рукопись");
  const height=Math.max(...points.map(p=>p.y))-Math.min(...points.map(p=>p.y));
  if(height<1e-6)throw Error("Недостаточная высота рукописи");
  const step=height/pointsPerUnit,rows=[];
  let previous=null;
  function emit(p,start){
    if(rows.length>=MAX_STEPS*3)throw Error("Рукопись слишком длинная для модели");
    rows.push(previous?(p.x-previous.x)/height:0,previous?(p.y-previous.y)/height:0,start?1:0);
    previous=p;
  }
  for(const stroke of strokes){
    if(!stroke.length)continue;
    emit(stroke[0],true);
    let remaining=step;
    for(let i=1;i<stroke.length;i++){
      let a=stroke[i-1];const b=stroke[i];
      let length=Math.hypot(b.x-a.x,b.y-a.y);
      while(length>=remaining&&length>0){
        const t=remaining/length,p={x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t};
        emit(p,false);a=p;length=Math.hypot(b.x-a.x,b.y-a.y);remaining=step;
      }
      remaining-=length;
    }
    const last=stroke.at(-1);
    if(last.x!==previous.x||last.y!==previous.y)emit(last,false);
  }
  return new Float32Array(rows);
}

export function decodeCTC(logits,steps,charset){
  const classes=charset.length+1,blank=classes-1;
  if(!Number.isInteger(steps)||steps<1||steps>MAX_STEPS||logits.length!==steps*classes)throw Error("Некорректный выход модели");
  let previous=blank,text="",cost=0;
  for(let t=0;t<steps;t++){
    let best=0;
    for(let c=0;c<classes;c++){
      const v=logits[t*classes+c];
      if(!Number.isFinite(v))throw Error("Некорректные вероятности модели");
      if(v>logits[t*classes+best])best=c;
    }
    if(best!==blank&&best!==previous){text+=charset[best];cost-=logits[t*classes+best];}
    previous=best;
  }
  return text&&Array.from(text).length<=64?[{label:text,score:Math.max(0,cost/Array.from(text).length)}]:[];
}

export class LocalHandwritingModel{
  constructor(session,ort,config){this.session=session;this.ort=ort;this.config=config;}
  static async load(modelFile,configFile,ort){
    if(!ort?.InferenceSession||!ort?.Tensor)throw Error("Локальная ONNX Runtime не установлена");
    if(!modelFile||modelFile.size<1||modelFile.size>MAX_MODEL_BYTES||!configFile||configFile.size>65536)throw Error("Недопустимый комплект модели");
    const config=JSON.parse(await configFile.text()),charset=Array.from(config.charset??"");
    const pointsPerUnit=config.features?.points_per_unit;
    if(!charset.length||charset.length>256||new Set(charset).size!==charset.length||charset.some(c=>Array.from(c).length!==1)||!Number.isFinite(pointsPerUnit)||pointsPerUnit<1||pointsPerUnit>100)throw Error("Несовместимая конфигурация OnlineHTR");
    const session=await ort.InferenceSession.create(await modelFile.arrayBuffer(),{executionProviders:["wasm"],graphOptimizationLevel:"all"});
    if(!session.inputNames.includes("ink")||!session.outputNames.includes("log_probs")){await session.release();throw Error("Несовместимая сигнатура модели");}
    return new LocalHandwritingModel(session,ort,{charset,pointsPerUnit});
  }
  async recognize(strokes){
    const data=inkFeatures(strokes,this.config.pointsPerUnit);
    const output=await this.session.run({ink:new this.ort.Tensor("float32",data,[data.length/3,1,3])});
    const result=output.log_probs;
    if(!result||result.dims.length!==3||result.dims[1]!==1||result.dims[2]!==this.config.charset.length+1)throw Error("Несовместимая размерность модели");
    return decodeCTC(result.data,result.dims[0],this.config.charset);
  }
  async release(){await this.session.release();}
}


// Single selected provider per recognition operation. Unavailable providers
// cannot silently fall back. The lease pins the selection during inference.
export class HandwritingProviders {
  #providers=new Map();
  #selected;
  #busy=false;
  constructor(providers,initial){
    for(const provider of providers)this.register(provider);
    this.select(initial);
  }
  register(provider){
    if(!provider||typeof provider.id!=="string"||!provider.id||this.#providers.has(provider.id)||typeof provider.recognize!=="function"||typeof provider.ready!=="function")throw Error("Некорректный поставщик распознавания");
    if(this.#busy)throw Error("Распознавание выполняется");
    this.#providers.set(provider.id,provider);
  }
  get selected(){return this.#selected;}
  get busy(){return this.#busy;}
  list(){return Array.from(this.#providers.values(),p=>({id:p.id,label:p.label,ready:p.ready(),reason:p.reason??""}));}
  select(id){
    if(this.#busy)throw Error("Распознавание выполняется");
    const provider=this.#providers.get(id);
    if(!provider?.ready())throw Error(provider?.reason??"Модель недоступна");
    this.#selected=id;
    return id;
  }
  cycle(){
    const available=this.list().filter(p=>p.ready);
    const index=available.findIndex(p=>p.id===this.#selected);
    if(!available.length)throw Error("Нет доступных моделей");
    return this.select(available[(index+1)%available.length].id);
  }
  async run(operation){
    if(this.#busy)throw Error("Распознавание выполняется");
    const provider=this.#providers.get(this.#selected);
    if(!provider?.ready())throw Error("Модель недоступна");
    this.#busy=true;
    try{
      return await operation(async(strokes,alphabet)=>{
        const result=await provider.recognize(strokes,alphabet);
        if(!Array.isArray(result))throw Error("Некорректный ответ модели");
        return result.filter(c=>typeof c.label==="string"&&c.label.length>0&&new TextEncoder().encode(c.label).length<=64&&!/[\t\r\n;]/u.test(c.label)&&Number.isFinite(c.score)).slice(0,3);
      },provider.id);
    }finally{this.#busy=false;}
  }
}


// Personalization policy uses the canonical Rust descriptor and distance.
// Model scores are not calibrated across providers: never compare them to
// descriptor distances. A strong unambiguous personal match is a preference,
// not an authorization to replace ink.
const PROFILE_LIMIT=128;
const PROFILE_KEY="uib-handwriting-profile-v1";
const safeLabel=label=>typeof label==="string"&&label.trim()===label&&label.length>0&&label!=="?"&&new TextEncoder().encode(label).length<=64&&!/[\t\r\n;]/u.test(label);
const validFeature=feature=>Array.isArray(feature)&&feature.length===32&&feature.some(n=>n!==0)&&feature.every(n=>Number.isInteger(n)&&n>=0&&n<=255);
const validAlphabet=a=>Number.isInteger(a)&&a>=0&&a<=3;
const validScope=s=>s==="glyph"||s==="word"||s==="line";
const featureKey=f=>f.join(",");
export class HandwritingProfile{
  constructor(storage,distance){this.storage=storage;this.distance=distance;}
  read(){
    try{
      const data=JSON.parse(this.storage.getItem(PROFILE_KEY)??"[]");
      if(!Array.isArray(data))return [];
      return data.filter(v=>v&&validFeature(v.feature)&&safeLabel(v.label)&&validAlphabet(v.alphabet)&&validScope(v.scope??(Array.from(v.label).length===1?"glyph":"word")))
        .slice(-PROFILE_LIMIT).map(v=>({...v,scope:v.scope??(Array.from(v.label).length===1?"glyph":"word")}));
    }catch{return [];}
  }
  count(){return this.read().length;}
  reset(){this.storage.removeItem(PROFILE_KEY);}
  suggest(feature,alphabet,scope,candidates){
    if(!validFeature(feature)||!validAlphabet(alphabet)||!validScope(scope))return candidates;
    const matches=new Map();
    for(const sample of this.read()){
      if(sample.alphabet!==alphabet||sample.scope!==scope)continue;
      const d=this.distance(feature,sample.feature);
      if(!Number.isFinite(d)||d<0)continue;
      const prior=matches.get(sample.label);
      if(!prior||d<prior.distance)matches.set(sample.label,{label:sample.label,distance:d});
    }
    const ranked=[...matches.values()].sort((a,b)=>a.distance-b.distance);
    const best=ranked[0],other=ranked[1];
    // Fail closed on ambiguous personal examples; require a stricter
    // distance for word/line rasters because 16x16 loses fine detail.
    const threshold=scope==="glyph"?.65:.35;
    if(!best||best.distance>threshold||(other&&other.distance-best.distance<.20))return candidates;
    // Keep alternative model candidates for confirmation. Use rank only,
    // never claim neural-network confidence from a descriptor.
    return [{label:best.label,score:0,personal:true},...candidates.filter(c=>c.label!==best.label).map((c,i)=>({...c,score:Math.max(.25+i*.2,c.score)}))].slice(0,3);
  }
  learn(features,corrected){
    if(!Array.isArray(features)||!features.length||typeof corrected!=="string")return 0;
    // Only align entire single group, or an exact-length glyph sequence.
    // Mixed groups and multiple line/word segments cannot safely be aligned
    // from an edited final string without an explicit group editor.
    let labels;
    if(features.length===1)labels=[corrected.trim()];
    else if(features.every(v=>v.scope==="glyph")){
      labels=Array.from(corrected).filter(c=>!/\s/u.test(c));
      if(labels.length!==features.length)return 0;
    }else return 0;
    const profile=this.read();
    let added=0;
    for(let i=0;i<features.length;i++){
      const v=features[i],label=labels[i];
      if(!validFeature(v.feature)||!safeLabel(label)||!validAlphabet(v.alphabet)||!validScope(v.scope)||label===v.label||(v.scope==="glyph"&&Array.from(label).length!==1))continue;
      const key=featureKey(v.feature);
      // The newest explicit correction supersedes the same exact descriptor.
      // Similar but distinct descriptors remain independent evidence.
      for(let j=profile.length-1;j>=0;j--)if(profile[j].alphabet===v.alphabet&&profile[j].scope===v.scope&&featureKey(profile[j].feature)===key)profile.splice(j,1);
      profile.push({alphabet:v.alphabet,scope:v.scope,feature:[...v.feature],label});
      added++;
    }
    if(added)this.storage.setItem(PROFILE_KEY,JSON.stringify(profile.slice(-PROFILE_LIMIT)));
    return added;
  }
}
