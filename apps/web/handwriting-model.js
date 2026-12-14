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

// One probabilistic CTC decoder for both ink and image providers.
// Prefix state distinguishes paths ending in blank and in a symbol.
function logAdd(a,b){
  if(a===-Infinity)return b;
  if(b===-Infinity)return a;
  const hi=Math.max(a,b);
  return hi+Math.log1p(Math.exp(Math.min(a,b)-hi));
}
export function ctcCandidates(data,steps,charset,blank,{format="logits",beamWidth=8,topK=8}={}){
  const n=charset.length+1;
  if(!Number.isInteger(steps)||steps<1||steps>MAX_STEPS||data.length!==steps*n||!Number.isInteger(blank)||blank<0||blank>=n||!Number.isInteger(beamWidth)||beamWidth<1||beamWidth>16||!Number.isInteger(topK)||topK<1||topK>16||!["logits","probabilities","log_probs"].includes(format)||n>4097)throw Error("Некорректный CTC выход");
  let beam=[{ids:[],pb:0,pn:-Infinity}];
  for(let t=0;t<steps;t++){
    const row=data.subarray?data.subarray(t*n,(t+1)*n):data.slice(t*n,(t+1)*n);
    let max=-Infinity,sum=0;
    for(const v of row){
      if(!Number.isFinite(v)||(format==="probabilities"&&(v<0||v>1.00001)))throw Error("Некорректные вероятности CTC");
      max=Math.max(max,v);if(format==="probabilities")sum+=v;
    }
    if(format==="probabilities"&&!(sum>0))throw Error("Пустое распределение CTC");
    if(format!=="probabilities")for(const v of row)sum+=Math.exp(v-max);
    const logp=i=>format==="probabilities"?(row[i]===0?-Infinity:Math.log(row[i]/sum)):row[i]-max-Math.log(sum);
    const symbols=[];
    for(let i=0;i<n;i++){
      if(i===blank)continue;
      if(symbols.length<topK||row[i]>row[symbols.at(-1)]){
        symbols.push(i);symbols.sort((a,b)=>row[b]-row[a]||a-b);if(symbols.length>topK)symbols.pop();
      }
    }
    const next=new Map();
    function add(ids,pb,pn){
      const key=ids.join(",");
      let v=next.get(key);
      if(!v){v={ids,pb:-Infinity,pn:-Infinity};next.set(key,v);}
      v.pb=logAdd(v.pb,pb);v.pn=logAdd(v.pn,pn);
    }
    for(const p of beam){
      const total=logAdd(p.pb,p.pn),last=p.ids.at(-1);
      add(p.ids,total+logp(blank),-Infinity);
      // Always retain the last symbol even if it is outside the top-K.
      for(const c of last!==undefined&&!symbols.includes(last)?[...symbols,last]:symbols){
        const lp=logp(c);
        if(lp===-Infinity)continue;
        if(c===last){
          add(p.ids,-Infinity,p.pn+lp);
          if(p.ids.length<64)add([...p.ids,c],-Infinity,p.pb+lp);
        }else if(p.ids.length<64)add([...p.ids,c],-Infinity,total+lp);
      }
    }
    beam=[...next.values()].filter(p=>logAdd(p.pb,p.pn)>-Infinity).sort((a,b)=>logAdd(b.pb,b.pn)-logAdd(a.pb,a.pn)).slice(0,beamWidth);
  }
  // An empty best path means abstention, not automatic invention of text.
  if(!beam[0]?.ids.length)return [];
  return beam.filter(p=>p.ids.length).slice(0,3).map(p=>({label:p.ids.map(i=>charset[i-(i>blank?1:0)]).join(""),score:Math.max(0,-logAdd(p.pb,p.pn))}));
}
export function decodeCTC(logits,steps,charset){
  return ctcCandidates(logits,steps,charset,charset.length,{format:"log_probs"});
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
    const ink=new this.ort.Tensor("float32",data,[data.length/3,1,3]);
    let output;
    try{
      output=await this.session.run({ink});
      const result=output.log_probs;
      if(!result||result.dims.length!==3||result.dims[1]!==1||result.dims[2]!==this.config.charset.length+1)throw Error("Несовместимая размерность модели");
      return decodeCTC(result.data,result.dims[0],this.config.charset);
    }finally{ink.dispose();for(const result of Object.values(output??{}))result.dispose();}
  }
  async release(){await this.session.release();}
}


// Single selected provider per recognition operation. Unavailable providers
// cannot silently fall back. The lease pins the selection during inference.
// Retain manual alternatives, but never silently authorize automatic ink replacement.
function verificationRejected(candidates){
  return Object.assign(candidates.slice(),{verificationRejected:true});
}
export function agreeCandidates(primary,secondary){
  if(!primary.length)return verificationRejected(secondary.slice(0,3));
  if(!secondary.length)return verificationRejected(primary.slice(0,3));
  const key=s=>s.normalize("NFC").toLowerCase();
  const second=new Map(secondary.map((c,i)=>[key(c.label),i]));
  const shared=primary.map((c,i)=>({c,i,j:second.get(key(c.label))})).filter(v=>v.j!==undefined);
  shared.sort((a,b)=>a.i+a.j-b.i-b.j||a.i-b.i);
  const best=shared[0]?.c??primary[0];
  const ordered=[best,...primary,...secondary],seen=new Set();
  const ranked=ordered.filter(c=>{const k=key(c.label);if(seen.has(k))return false;seen.add(k);return true;}).slice(0,3).map((c,i)=>({...c,score:i*.25}));
  return key(primary[0].label)===key(secondary[0].label)?ranked:verificationRejected(ranked);
}

// Explicitly enabled remote recognition adapter. Rank is not confidence.
// Transport is supplied by the existing authenticated room connection.
export function serverInkProvider({alphabet,enabled,request}){
  const language=["digits","en-US","ru"][alphabet];
  if(!language||typeof enabled!=="function"||typeof request!=="function")throw Error("Некорректный серверный поставщик");
  return {id:"server-ink-"+alphabet,label:"Серверное распознавание · "+language,alphabet,scope:"line",manualOnly:true,
    ready:()=>enabled()===true,
    async recognize(strokes,a,context={}){
      if(enabled()!==true||a!==alphabet)throw Error("Серверное распознавание недоступно");
      if(!Array.isArray(strokes)||!strokes.length||strokes.length>128)throw Error("Некорректная рукопись");
      let count=0;
      const ink=strokes.map(s=>{
        if(!Array.isArray(s)||!s.length)throw Error("Пустой штрих");
        return s.map(p=>{
          if(++count>8192||!Number.isFinite(p?.x)||!Number.isFinite(p?.y)||Math.abs(p.x)>1e6||Math.abs(p.y)>1e6)throw Error("Некорректная точка");
          return {x:p.x,y:p.y};
        });
      });
      const pre=typeof context.preContext==="string"?Array.from(context.preContext.replace(/[\r\n\t]/gu," ")).slice(-20).join(""):"";
      const reply=await request({language,strokes:ink,...(pre&&alphabet!==0?{pre_context:pre}:{})});
      if(enabled()!==true||reply?.manual_only!==true||!Array.isArray(reply.candidates)||reply.candidates.length>3)throw Error("Некорректный ответ распознавателя");
      let last=-1;
      const labels=new Set();
      return reply.candidates.map(c=>{
        const label=c?.label;
        const script=alphabet===0?/^[0-9]+$/u:alphabet===1?/^[\p{Script=Latin}0-9 .,!?:-]+$/u:/^[\p{Script=Cyrillic}0-9 .,!?:-]+$/u;
        if(typeof label!=="string"||!label.trim()||new TextEncoder().encode(label).length>64||!script.test(label)||labels.has(label)||!Number.isSafeInteger(c.rank)||c.rank<=last||c.rank>1000)throw Error("Некорректный вариант распознавания");
        labels.add(label);last=c.rank;
        return {label,score:c.rank};
      });
    }
  };
}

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
  smartModel(alphabet,{remote=false}={}){
    const available=[...this.#providers.values()].filter(p=>p.alphabet===alphabet&&p.ready());
    return (remote?available.find(p=>p.manualOnly)?.id:undefined)??
      available.find(p=>!p.manualOnly&&p.id===this.#selected)?.id??
      available.find(p=>p.id==="ppocr")?.id??available.find(p=>!p.manualOnly)?.id??(alphabet===0?"glyph":"sequence");
  }
  async run(operation,{verify=false,automatic=false,allowStableRemote=false,allowPrimaryRemote=false,digitEvidence=null,onVerification=()=>{}}={}){
    if(this.#busy)throw Error("Распознавание выполняется");
    const provider=this.#providers.get(this.#selected);
    if(!provider?.ready())throw Error("Модель недоступна");
    this.#busy=true;
    try{
      let verificationFailed=false,lastRemoteStart=-Infinity;
      const recognize=async(p,strokes,alphabet,context)=>{
        if(p.manualOnly){
          const wait=300-(performance.now()-lastRemoteStart);
          if(wait>0)await new Promise(resolve=>setTimeout(resolve,wait));
          if(!p.ready())throw Error("Серверное распознавание недоступно");
          lastRemoteStart=performance.now();
        }
        const result=await p.recognize(strokes,alphabet,context);
        if(!Array.isArray(result))throw Error("Некорректный ответ модели");
        return result.filter(c=>typeof c.label==="string"&&c.label.length>0&&new TextEncoder().encode(c.label).length<=64&&!/[\t\r\n;]/u.test(c.label)&&Number.isFinite(c.score)).slice(0,3);
      };
      return await operation(async(strokes,alphabet,context={})=>{
        let primary;
        const digitProvider=this.#providers.get("server-ink-0");
        if(automatic&&provider.manualOnly&&alphabet!==0&&digitProvider?.ready()&&digitEvidence&&!allowPrimaryRemote){
          const expected=await digitEvidence(strokes);
          if(typeof expected==="string"&&/^[0-9]+$/u.test(expected)){
            const digits=await recognize(digitProvider,strokes,0);
            if(digits[0]?.score===0&&digits[0].label===expected){
              onVerification({status:"digit-agreement",id:digitProvider.id});
              return digits;
            }
          }
        }
        primary=await recognize(provider,strokes,alphabet,context);
        if(provider.manualOnly&&!automatic)return verificationRejected(primary);
        if(!verify&&!provider.manualOnly)return primary;
        if(provider.manualOnly&&automatic&&allowPrimaryRemote&&!verify){
          if(provider.ready()&&primary[0]?.score===0){onVerification({status:"primary-remote",id:provider.id});return primary;}
          onVerification({status:"primary-rejected",id:provider.id});return verificationRejected(primary);
        }
        if(verificationFailed)return verificationRejected(primary);
        if(provider.alphabet!==alphabet||provider.scope!=="line"){
          onVerification({status:"unavailable"});return verificationRejected(primary);
        }
        const verifier=[...this.#providers.values()].find(p=>p.id!==provider.id&&!p.manualOnly&&p.scope==="line"&&p.alphabet===alphabet&&p.ready()&&p.id==="ppocr")??
          [...this.#providers.values()].find(p=>p.id!==provider.id&&!p.manualOnly&&p.scope==="line"&&p.alphabet===alphabet&&p.ready());
        if(!verifier){
          // Explicit experimental policy, not independent verification or confidence.
          // Preserve all ink on disagreement, missing candidates, or transport failure.
          if(provider.manualOnly&&automatic&&allowStableRemote&&!verify&&primary[0]?.score===0){
            onVerification({status:"stability-running",id:provider.id});
            try{
              const origin=strokes[0][0];
              const shifted=strokes.map(s=>s.map(p=>({x:(p.x-origin.x)*0.85+32,y:(p.y-origin.y)*0.85+32})));
              // The existing server transport enforces a global 250 ms admission interval.
              if(!provider.ready())return verificationRejected(primary);
              const repeated=await recognize(provider,shifted,alphabet,context);
              if(repeated[0]?.score===0&&primary[0].label.normalize("NFC")===repeated[0].label.normalize("NFC")){
                onVerification({status:"stable-remote",id:provider.id});
                return primary;
              }
            }catch(error){onVerification({status:"failed",error:String(error)});}
          }
          onVerification({status:"unavailable"});return verificationRejected(primary);
        }
        onVerification({id:verifier.id,status:"running"});
        try{
          const secondary=await recognize(verifier,strokes,alphabet);
          if(!secondary.length)throw Error("Нет второго результата");
          onVerification({id:verifier.id,status:"completed"});
          return agreeCandidates(primary,secondary);
        }catch(error){
          verificationFailed=true;
          onVerification({id:verifier.id,status:"failed",error:String(error)});
          return verificationRejected(primary);
        }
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
const PENDING_KEY="uib-handwriting-pending-v1";
const validOperation=k=>typeof k==="string"&&k.split(",").length===16&&k.split(",").every(v=>/^(0|[1-9][0-9]{0,2})$/.test(v)&&Number(v)<=255);
const validSample=v=>v&&validFeature(v.feature)&&safeLabel(v.label)&&validAlphabet(v.alphabet)&&validScope(v.scope);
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
  reset(){this.storage.removeItem(PROFILE_KEY);this.clearPending();}
  pending(){
    try{
      const rows=JSON.parse(this.storage.getItem(PENDING_KEY)??"[]");
      return new Map(Array.isArray(rows)?rows.filter(row=>Array.isArray(row)&&row.length===2&&validOperation(row[0])&&validSample(row[1])).slice(-PROFILE_LIMIT):[]);
    }catch{return new Map();}
  }
  remember(operation,sample){
    if(!validOperation(operation)||!validSample(sample))return;
    const rows=this.pending();rows.delete(operation);rows.set(operation,sample);
    this.storage.setItem(PENDING_KEY,JSON.stringify([...rows].slice(-PROFILE_LIMIT)));
  }
  sample(operation){return this.pending().get(operation);}
  forget(operation){
    const rows=this.pending();if(rows.delete(operation))this.storage.setItem(PENDING_KEY,JSON.stringify([...rows]));
  }
  clearPending(){this.storage.removeItem(PENDING_KEY);}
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
