const DB = "uib-local-v1";
const LOCAL_ID=/^[0-9a-f]{32}$/;
export function validLocalId(id){return id==="default"||typeof id==="string"&&LOCAL_ID.test(id);}
export function openStorage(board=null,localId="default") {
  if(board!==null&&!/^[0-9a-f]{64}$/.test(board))throw new Error("Некорректный идентификатор доски");
  if(!validLocalId(localId))throw new Error("Некорректный локальный документ");
  const name=board?DB+"-"+board:localId==="default"?DB:DB+"-document-"+localId;
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(name,3);
    req.onupgradeneeded=()=>{
      if(!req.result.objectStoreNames.contains("strokes"))req.result.createObjectStore("strokes",{autoIncrement:true});
      if(!req.result.objectStoreNames.contains("localHistory"))req.result.createObjectStore("localHistory");
      if(!req.result.objectStoreNames.contains("recordings"))req.result.createObjectStore("recordings",{keyPath:"id"});
      if(!req.result.objectStoreNames.contains("recordingTimes"))req.result.createObjectStore("recordingTimes",{keyPath:["recording","key"]});
    };
    req.onsuccess=()=>{req.result.onversionchange=()=>req.result.close();resolve(req.result);};
    req.onerror=()=>reject(req.error);
    req.onblocked=()=>reject(new Error("Хранилище заблокировано"));
  });
}
export function restoreStorage(db, restore) {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("strokes","readonly");
    const req=tx.objectStore("strokes").openCursor();
    req.onsuccess=()=>{
      try {const cursor=req.result;if(cursor){restore(cursor.value);cursor.continue();}}
      catch(error){tx.abort();reject(error);}
    };
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error);
    tx.onabort=()=>reject(tx.error??new Error("Восстановление прервано"));
  });
}
export function persist(db,packet,history=null) {return persistBatch(db,[packet],history);}
export function persistBatch(db,packets,history=null) {
  return new Promise((resolve,reject)=>{
    // Strict durability where supported; transaction completion is required.
    const tx=db.transaction(["strokes","localHistory","recordings","recordingTimes"],"readwrite",{durability:"strict"});
    const records=tx.objectStore("recordings"),times=tx.objectStore("recordingTimes"),journal=tx.objectStore("strokes");
    const request=records.get("active");
    request.onsuccess=()=>{
      const active=request.result;
      const elapsed=active?Math.max(active.elapsed,Date.now()-active.started,0):0;
      for(const packet of packets){
        const added=journal.add(packet);
        if(active)added.onsuccess=()=>times.add({recording:active.recording,key:added.result,elapsed});
      }
      if(active){active.elapsed=elapsed;records.put(active);}
    };
    if(history)tx.objectStore("localHistory").put(history,"current");
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error);
    tx.onabort=()=>reject(tx.error??new Error("Запись прервана"));
  });
}

export async function listPackets(db) {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("strokes","readonly"),req=tx.objectStore("strokes").getAll();
    let packets;req.onsuccess=()=>{packets=req.result;};
    tx.oncomplete=()=>resolve(packets);
    tx.onabort=tx.onerror=()=>reject(tx.error??new Error("Восстановление прервано"));
  });
}

export function loadHistory(db){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("localHistory","readonly"),req=tx.objectStore("localHistory").get("current");
    let value;req.onsuccess=()=>{value=req.result;};
    tx.oncomplete=()=>resolve(value??{undo:[],redo:[]});
    tx.onabort=tx.onerror=()=>reject(tx.error??new Error("История недоступна"));
  });
}

export function saveHistory(db,history){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("localHistory","readwrite",{durability:"strict"});
    tx.objectStore("localHistory").put(history,"current");
    tx.oncomplete=()=>resolve();
    tx.onabort=tx.onerror=()=>reject(tx.error??new Error("История не сохранена"));
  });
}

// Portable container contains only canonical operation bytes, never room credentials.
const MAGIC=new Uint8Array([85,73,66,74,1,0,0,0]);
const MAX_ARCHIVE=64*1024*1024,MAX_OPERATIONS=100000,MAX_PACKET=300000;
export function encodeDocument(packets){
  if(packets.length>MAX_OPERATIONS)throw new Error("Слишком много операций");
  let size=12;
  for(const p of packets){
    if(!(p instanceof ArrayBuffer)||p.byteLength<34||p.byteLength>MAX_PACKET)throw new Error("Некорректная операция");
    size+=4+p.byteLength;if(size>MAX_ARCHIVE)throw new Error("Документ превышает 64 МиБ");
  }
  const bytes=new Uint8Array(size),v=new DataView(bytes.buffer);
  bytes.set(MAGIC);v.setUint32(8,packets.length,true);
  let offset=12;
  for(const p of packets){v.setUint32(offset,p.byteLength,true);offset+=4;bytes.set(new Uint8Array(p),offset);offset+=p.byteLength;}
  return bytes.buffer;
}
export function decodeDocument(buffer){
  if(!(buffer instanceof ArrayBuffer)||buffer.byteLength<12||buffer.byteLength>MAX_ARCHIVE)throw new Error("Недопустимый размер документа");
  const bytes=new Uint8Array(buffer),v=new DataView(buffer);
  if(!MAGIC.every((n,i)=>bytes[i]===n))throw new Error("Неизвестный формат или версия UIB");
  const count=v.getUint32(8,true);if(count>MAX_OPERATIONS)throw new Error("Слишком много операций");
  const packets=[];let offset=12;
  for(let i=0;i<count;i++){
    if(offset+4>bytes.length)throw new Error("Документ повреждён");
    const size=v.getUint32(offset,true);offset+=4;
    if(size<34||size>MAX_PACKET||offset+size>bytes.length)throw new Error("Некорректная длина операции");
    packets.push(buffer.slice(offset,offset+size));offset+=size;
  }
  if(offset!==bytes.length)throw new Error("Лишние данные в документе");
  return packets;
}
export async function readDocument(file){
  if(file.size>MAX_ARCHIVE)throw new Error("Документ превышает 64 МиБ");
  return decodeDocument(await file.arrayBuffer());
}
// Empty-document requirement is checked inside the same transaction, including other tabs.
export function importEmptyDocument(db,packets){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(["strokes","localHistory"],"readwrite",{durability:"strict"});
    const store=tx.objectStore("strokes"),req=store.count();
    let failure;
    req.onsuccess=()=>{
      if(req.result!==0){failure=new Error("Импорт возможен только в пустую локальную доску");tx.abort();return;}
      try{for(const p of packets)store.add(p);tx.objectStore("localHistory").put({undo:[],redo:[]},"current");}
      catch(error){failure=error;tx.abort();}
    };
    tx.oncomplete=()=>resolve();
    tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Импорт не сохранён"));
  });
}


// Catalog stores metadata only. Every document retains its existing canonical
// operation journal and local history in its own IndexedDB database.
const CATALOG=DB+"-catalog";
const DEFAULT_DOCUMENT={id:"default",name:"Основная доска",archived:false,created:0};
function catalog(){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(CATALOG,1);
    req.onupgradeneeded=()=>req.result.createObjectStore("documents",{keyPath:"id"});
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
    req.onblocked=()=>reject(new Error("Библиотека заблокирована"));
  });
}
async function catalogTransaction(mode,action){
  const db=await catalog();
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction("documents",mode,{durability:"strict"});
    let result,failure;
    const fail=error=>{failure=error;tx.abort();};
    try{action(tx.objectStore("documents"),value=>{result=value;},fail);}
    catch(error){fail(error);}
    tx.oncomplete=()=>resolve(result);
    tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Библиотека недоступна"));
  });}finally{db.close();}
}
function documentName(name){
  if(typeof name!=="string")throw new Error("Укажите название документа");
  name=name.trim();
  if(!name||name.length>120||/[\u0000-\u001f\u007f]/.test(name))throw new Error("Название: от 1 до 120 символов");
  return name;
}
export async function listDocuments(){
  const records=await catalogTransaction("readonly",(store,done)=>{
    const req=store.getAll();req.onsuccess=()=>done(req.result);
  });
  if(!records.some(record=>record.id==="default"))records.unshift({...DEFAULT_DOCUMENT});
  return records.sort((a,b)=>a.created-b.created||a.id.localeCompare(b.id));
}
export async function createLocalDocument(name,packets=[]){
  name=documentName(name);
  // Reserve an independent identity, then publish metadata only after the
  // canonical journal transaction has completed. No credentials or undo ownership.
  const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join("");
  const db=await openStorage(null,id);
  try{await importEmptyDocument(db,packets);}finally{db.close();}
  const record={id,name,archived:false,created:Date.now()};
  await catalogTransaction("readwrite",(store,done)=>{store.add(record);done(record);});
  return record;
}
export async function updateLocalDocument(id,patch){
  if(!validLocalId(id))throw new Error("Некорректный документ");
  const name=patch.name===undefined?undefined:documentName(patch.name);
  return catalogTransaction("readwrite",(store,done,fail)=>{
    const req=store.get(id);
    req.onsuccess=()=>{
      const record=req.result??(id==="default"?{...DEFAULT_DOCUMENT}:null);
      if(!record){fail(new Error("Документ не найден"));return;}
      if(name!==undefined)record.name=name;
      if(typeof patch.archived==="boolean")record.archived=patch.archived;
      store.put(record);done(record);
    };
  });
}


// A recording references journal keys, never duplicates canonical operations.
// The active marker and timestamp rows commit in the same transaction as ink.
export function startRecording(db,name){
  name=documentName(name);
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(["strokes","recordings"],"readwrite",{durability:"strict"});
    const records=tx.objectStore("recordings"),request=records.get("active");
    let result,failure;
    request.onsuccess=()=>{
      if(request.result){failure=new Error("Запись уже идёт");tx.abort();return;}
      const last=tx.objectStore("strokes").openKeyCursor(null,"prev");
      last.onsuccess=()=>{
        const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join("");
        const started=Date.now(),base=last.result?.key??0;
        result={id,name,started,base,ended:null,duration:null};
        records.add(result);records.add({id:"active",recording:id,started,elapsed:0});
      };
    };
    tx.oncomplete=()=>resolve(result);tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Запись не начата"));
  });
}
export function stopRecording(db){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(["recordings"],"readwrite",{durability:"strict"}),records=tx.objectStore("recordings");
    let result,failure;const req=records.get("active");
    req.onsuccess=()=>{
      const active=req.result;
      if(!active){failure=new Error("Нет активной записи");tx.abort();return;}
      const record=records.get(active.recording);
      record.onsuccess=()=>{
        result=record.result;
        if(!result){failure=new Error("Запись повреждена");tx.abort();return;}
        result.duration=Math.max(active.elapsed,Date.now()-active.started,0);
        result.ended=active.started+result.duration;
        records.put(result);records.delete("active");
      };
    };
    tx.oncomplete=()=>resolve(result);tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Запись не завершена"));
  });
}
export function listRecordings(db){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("recordings","readonly"),req=tx.objectStore("recordings").getAll();
    let result;req.onsuccess=()=>{const rows=req.result;result={active:rows.find(r=>r.id==="active")??null,recordings:rows.filter(r=>r.id!=="active").sort((a,b)=>b.started-a.started)};};
    tx.oncomplete=()=>resolve(result);tx.onabort=tx.onerror=()=>reject(tx.error??new Error("Записи недоступны"));
  });
}
export function loadRecording(db,id){
  if(typeof id!=="string"||!LOCAL_ID.test(id))return Promise.reject(new Error("Некорректный идентификатор записи"));
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(["recordings","recordingTimes","strokes"],"readonly");
    let result,failure;
    const guarded=action=>()=>{try{action();}catch(error){failure=error;try{tx.abort();}catch{reject(error);}}};
    tx.oncomplete=()=>{if(result)resolve(result);else reject(new Error("Запись не прочитана"));};
    tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Запись недоступна"));
    const req=tx.objectStore("recordings").get(id);
    req.onsuccess=guarded(()=>{
      const record=req.result;
      if(!record||record.ended===null)throw new Error("Сначала завершите запись");
      if(!Number.isSafeInteger(record.base)||record.base<0||!Number.isFinite(record.duration)||record.duration<0)throw new Error("Некорректные метаданные записи");
      const stamps=tx.objectStore("recordingTimes").openCursor(IDBKeyRange.bound([id,0],[id,Number.MAX_SAFE_INTEGER]));
      const byKey=new Map();
      let last=record.base,previous=0;
      stamps.onsuccess=guarded(()=>{
        const row=stamps.result;
        if(row){
          const value=row.value;
          if(value.recording!==id||!Number.isSafeInteger(value.key)||value.key<=last||!Number.isFinite(value.elapsed)||value.elapsed<previous||value.elapsed>record.duration)throw new Error("Некорректная временная метка записи");
          byKey.set(value.key,value.elapsed);last=value.key;previous=value.elapsed;
          row.continue();return;
        }
        const packets=[],elapsed=[];
        result={record,packets,elapsed,baseline:0};
        if(last===0)return;
        const cursor=tx.objectStore("strokes").openCursor(IDBKeyRange.upperBound(last));
        cursor.onsuccess=guarded(()=>{
          const entry=cursor.result;
          if(!entry){
            if(byKey.size!==0)throw new Error("Журнал записи неполон");
            return;
          }
          if(entry.key<=record.base){
            packets.push(entry.value);elapsed.push(0);result.baseline++;
          }else if(byKey.has(entry.key)){
            packets.push(entry.value);elapsed.push(byKey.get(entry.key));byKey.delete(entry.key);
          }
          entry.continue();
        });
      });
    });
  });
}
