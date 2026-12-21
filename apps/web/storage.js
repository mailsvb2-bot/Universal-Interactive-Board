const DB = "uib-local-v1";
const LOCAL_ID=/^[0-9a-f]{32}$/;
export function validLocalId(id){return id==="default"||typeof id==="string"&&LOCAL_ID.test(id);}
export function openStorage(board=null,localId="default") {
  if(board!==null&&!/^[0-9a-f]{64}$/.test(board))throw new Error("Некорректный идентификатор доски");
  if(!validLocalId(localId))throw new Error("Некорректный локальный документ");
  const name=board?DB+"-"+board:localId==="default"?DB:DB+"-document-"+localId;
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(name,4);
    req.onupgradeneeded=()=>{
      if(!req.result.objectStoreNames.contains("strokes"))req.result.createObjectStore("strokes",{autoIncrement:true});
      if(!req.result.objectStoreNames.contains("localHistory"))req.result.createObjectStore("localHistory");
      if(!req.result.objectStoreNames.contains("recordings"))req.result.createObjectStore("recordings",{keyPath:"id"});
      if(!req.result.objectStoreNames.contains("voiceChunks"))req.result.createObjectStore("voiceChunks",{keyPath:["recording","sequence"]});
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
// Two tabs may hold different undo snapshots of the same document. The
// cursor and its journal operations must win or lose in the same transaction.
function storeHistory(tx, history, fail, setStored=()=>{}) {
  const store=tx.objectStore("localHistory"),read=store.get("current");
  read.onsuccess=()=>{
    const revision=read.result?.revision??0;
    if(history.revision!==undefined&&history.revision!==revision+1){
      fail(new Error("Лист изменён в другой вкладке. Перезагрузите страницу и повторите действие."));
      return;
    }
    const current={...history,revision:revision+1};
    store.put(current,"current");
    setStored(current);
  };
}

export function persist(db,packet,history=null) {return persistBatch(db,[packet],history);}
export function persistBatch(db,packets,history=null,signal) {
  return new Promise((resolve,reject)=>{
    signal?.throwIfAborted();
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
    let historyError,storedHistory;
    if(history)storeHistory(tx,history,error=>{historyError=error;tx.abort();},value=>{storedHistory=value;});
    // If disconnect wins before commit, abort the whole journal transaction.
    // Once committed, IndexedDB owns completion even if its event is queued.
    const abort=()=>{try{tx.abort();}catch(error){if(error.name!=="InvalidStateError")throw error;}};
    const release=()=>signal?.removeEventListener("abort",abort);
    signal?.addEventListener("abort",abort,{once:true});
    tx.oncomplete=()=>{release();resolve(storedHistory);};
    tx.onabort=()=>{release();reject(signal?.reason??historyError??tx.error??new Error("Запись прервана"));};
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

// Replay and its undo cursor must come from the same IndexedDB snapshot.
export function loadDocumentSnapshot(db){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(["strokes","localHistory","recordings"],"readonly");
    const journal=tx.objectStore("strokes").getAll();
    const history=tx.objectStore("localHistory").get("current");
    const active=tx.objectStore("recordings").get("active");
    tx.oncomplete=()=>resolve({
      packets:journal.result,history:history.result??{undo:[],redo:[]},recordingActive:Boolean(active.result)
    });
    tx.onabort=tx.onerror=()=>reject(tx.error??new Error("Документ не восстановлен"));
  });
}

// The limit is a number of entries, not a cut through an action. Keep the
// one group overlapping the cutoff whole; once it is entirely outside
// the window it is discarded together. Both undo and redo use this rule.
export function trimHistory(items){
  let start=Math.max(0,items.length-4096);
  while(start>0&&items[start].group&&items[start-1].group===items[start].group)start--;
  return items.slice(start);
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
    let failure;
    storeHistory(tx,history,error=>{failure=error;tx.abort();});
    tx.oncomplete=()=>resolve();
    tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("История не сохранена"));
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
// A stale tab may still look empty while another is recording. Check both
// invariants in the same transaction so an import cannot skip lesson timing.
export function importEmptyDocument(db,packets){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(["strokes","localHistory","recordings"],"readwrite",{durability:"strict"});
    const store=tx.objectStore("strokes"),req=store.count();
    let failure,current;
    req.onsuccess=()=>{
      if(req.result!==0){failure=new Error("Импорт возможен только в пустую локальную доску");tx.abort();return;}
      const active=tx.objectStore("recordings").get("active");
      active.onsuccess=()=>{
        if(active.result){failure=new Error("Сначала завершите запись занятия в другой вкладке");tx.abort();return;}
        try{for(const p of packets)store.add(p);storeHistory(tx,{undo:[],redo:[]},error=>{failure=error;tx.abort();},value=>{current=value;});}
        catch(error){failure=error;tx.abort();}
      };
    };
    tx.oncomplete=()=>resolve(current);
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
        result={id,name,started,base,ended:null,duration:null,chapters:[]};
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
        if(result.voice?.state==="capturing")result.voice={...result.voice,state:"interrupted"};
        result.duration=Math.max(active.elapsed,Date.now()-active.started,result.voice?.ended??0,0);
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
    const tx=db.transaction(["recordings","recordingTimes","strokes","voiceChunks"],"readonly");
    let result,failure;
    const guarded=action=>()=>{try{action();}catch(error){failure=error;try{tx.abort();}catch{reject(error);}}};
    tx.oncomplete=()=>{if(result)resolve(result);else reject(new Error("Запись не прочитана"));};
    tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Запись недоступна"));
    const req=tx.objectStore("recordings").get(id);
    req.onsuccess=guarded(()=>{
      const record=req.result;
      if(!record||record.ended===null)throw new Error("Сначала завершите запись");
      if(!Number.isSafeInteger(record.base)||record.base<0||!Number.isFinite(record.duration)||record.duration<0)throw new Error("Некорректные метаданные записи");
      if(record.voice?.count){
        const chunks=tx.objectStore("voiceChunks").getAll(IDBKeyRange.bound([id,0],[id,Number.MAX_SAFE_INTEGER]));
        chunks.onsuccess=guarded(()=>{
          const rows=chunks.result;
          if(rows.length!==record.voice.count||rows.some((row,i)=>row.sequence!==i||!(row.blob instanceof Blob)))throw new Error("Голосовая дорожка неполна");
          const blob=new Blob(rows.map(row=>row.blob),{type:record.voice.mime});
          if(blob.size!==record.voice.bytes||blob.size>MAX_VOICE_BYTES)throw new Error("Размер голосовой дорожки неверен");
          record.voice={...record.voice,blob};
        });
      }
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


// Chapter metadata is attached to the existing recording, not its operation log.
const MAX_CHAPTERS=256;
function validatedChapters(chapters,duration){
  if(!Array.isArray(chapters)||chapters.length>MAX_CHAPTERS)throw new Error("Слишком много глав");
  let previous=-1;
  return chapters.map(chapter=>{
    const time=chapter?.time;
    if(!Number.isSafeInteger(time)||time<0||time<previous||time>duration)throw new Error("Некорректное время главы");
    previous=time;return {time,name:documentName(chapter.name)};
  });
}
export function addRecordingChapter(db,name){
  name=documentName(name);
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("recordings","readwrite",{durability:"strict"}),store=tx.objectStore("recordings");
    let result,failure;
    const guarded=action=>()=>{try{action();}catch(error){failure=error;tx.abort();}};
    tx.oncomplete=()=>resolve(result);tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Глава не сохранена"));
    const request=store.get("active");
    request.onsuccess=guarded(()=>{
      const active=request.result;if(!active)throw new Error("Нет активной записи");
      const req=store.get(active.recording);
      req.onsuccess=guarded(()=>{
        const record=req.result;if(!record||record.ended!==null)throw new Error("Запись недоступна");
        const time=Math.max(active.elapsed,Date.now()-active.started,0);
        result={time,name};record.chapters=validatedChapters([...(record.chapters??[]),result],time);
        active.elapsed=time;store.put(record);store.put(active);
      });
    });
  });
}
export function chapterPosition(recording,time){
  if(!Number.isSafeInteger(time)||time<0||time>recording.record.duration)throw new Error("Некорректная позиция главы");
  let lo=recording.baseline,hi=recording.elapsed.length;
  while(lo<hi){const mid=lo+Math.floor((hi-lo)/2);if(recording.elapsed[mid]<=time)lo=mid+1;else hi=mid;}
  return lo;
}

// Portable lesson envelope: the existing UIB document codec owns all operation
// bytes. Only presentation metadata and elapsed commit times are added.
const LESSON_MAGIC=new Uint8Array([85,73,66,82,1,0,0,0]);
const MAX_LESSON_DURATION=7*24*60*60*1000;
function lessonMetadata(recording){
  const name=documentName(recording.record?.name),duration=recording.record?.duration;
  const {baseline,elapsed,packets}=recording;
  if(!Array.isArray(packets)||packets.length>MAX_OPERATIONS||!Array.isArray(elapsed)||elapsed.length!==packets.length||
    !Number.isInteger(baseline)||baseline<0||baseline>packets.length||!Number.isSafeInteger(duration)||duration<0||duration>MAX_LESSON_DURATION)
    throw new Error("Некорректные параметры занятия");
  let previous=0;
  for(let i=0;i<elapsed.length;i++){
    const time=elapsed[i];
    if(!Number.isSafeInteger(time)||time<previous||time>duration||(i<baseline&&time!==0))throw new Error("Некорректная шкала времени занятия");
    previous=time;
  }
  return {name,duration,baseline,chapters:validatedChapters(recording.record.chapters??[],duration)};
}
export function encodeRecording(recording){
  if(recording.record.voice?.count||recording.record.voice?.blob)throw new Error("Экспорт занятия со звуком пока недоступен");
  const metadata=lessonMetadata(recording);
  const name=new TextEncoder().encode(metadata.name),document=encodeDocument(recording.packets);
  const chapters=metadata.chapters.length?new TextEncoder().encode(JSON.stringify(metadata.chapters)):null;
  const size=28+name.length+recording.elapsed.length*4+document.byteLength+(chapters?4+chapters.length:0);
  if(size>MAX_ARCHIVE)throw new Error("Запись превышает 64 МиБ");
  const buffer=new ArrayBuffer(size),bytes=new Uint8Array(buffer),view=new DataView(buffer);
  bytes.set(LESSON_MAGIC);if(chapters)bytes[4]=2;view.setUint32(8,name.length,true);view.setUint32(12,metadata.duration,true);
  view.setUint32(16,metadata.baseline,true);view.setUint32(20,recording.elapsed.length,true);
  view.setUint32(24,document.byteLength,true);bytes.set(name,28);
  let offset=28+name.length;
  for(const time of recording.elapsed){view.setUint32(offset,time,true);offset+=4;}
  bytes.set(new Uint8Array(document),offset);offset+=document.byteLength;
  if(chapters){view.setUint32(offset,chapters.length,true);bytes.set(chapters,offset+4);}
  return buffer;
}
export function decodeRecording(buffer){
  if(!(buffer instanceof ArrayBuffer)||buffer.byteLength<40||buffer.byteLength>MAX_ARCHIVE)throw new Error("Недопустимый размер записи");
  const bytes=new Uint8Array(buffer),view=new DataView(buffer);
  const version=bytes[4];
  if(version===3)return decodeVoiceRecording(buffer);
  if(![1,2].includes(version)||!LESSON_MAGIC.every((byte,i)=>i===4||bytes[i]===byte))throw new Error("Неизвестный формат или версия записи");
  const nameSize=view.getUint32(8,true),duration=view.getUint32(12,true),baseline=view.getUint32(16,true);
  const count=view.getUint32(20,true),docSize=view.getUint32(24,true),offset=28+nameSize+count*4;
  if(nameSize<1||nameSize>480||count>MAX_OPERATIONS||baseline>count||docSize<12||offset+docSize>buffer.byteLength||(version===1&&offset+docSize!==buffer.byteLength))throw new Error("Запись повреждена");
  const name=new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(28,28+nameSize));
  const elapsed=Array.from({length:count},(_,i)=>view.getUint32(28+nameSize+i*4,true));
  const end=offset+docSize,packets=decodeDocument(buffer.slice(offset,end));
  const recording={record:{name,duration},baseline,elapsed,packets};
  if(version===2){
    if(end+4>buffer.byteLength)throw new Error("Главы повреждены");
    const length=view.getUint32(end,true);
    if(length>512*1024||end+4+length!==buffer.byteLength)throw new Error("Главы повреждены");
    recording.record.chapters=validatedChapters(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(end+4))),duration);
  }
  lessonMetadata(recording);return recording;
}
export async function readRecording(file){
  if(file.size>MAX_ARCHIVE)throw new Error("Запись превышает 64 МиБ");
  return decodeRecording(await file.arrayBuffer());
}


// Montage is a projection of the source timeline. No operation bytes are removed,
// reordered, rewritten, or copied into a second persistent journal. A cut collapses
// a time interval to a single instant, retaining all causal dependencies.
// Endpoints are integer milliseconds on the source timeline.
export function editRecording(recording,{name=recording.record.name,cuts=[],chapters=recording.record.chapters??[]}={}){
  const source=lessonMetadata(recording);
  if(recording.record.voice?.count&&!recording.record.voice.blob)throw new Error("Голосовая дорожка не загружена");
  if(!Array.isArray(cuts)||cuts.length>256)throw new Error("Слишком много фрагментов монтажа");
  const ordered=cuts.map(cut=>{
    const start=cut?.start,end=cut?.end;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||end>source.duration)throw new Error("Некорректный диапазон монтажа");
    return {start,end};
  }).sort((a,b)=>a.start-b.start||a.end-b.end);
  const merged=[];
  for(const cut of ordered){
    const last=merged[merged.length-1];
    if(last&&cut.start<=last.end)last.end=Math.max(last.end,cut.end);else merged.push(cut);
  }
  // Prefix lengths permit a bounded binary search per operation/chapter.
  const ends=merged.map(c=>c.end),prefix=[0];
  for(const cut of merged)prefix.push(prefix[prefix.length-1]+cut.end-cut.start);
  function project(time){
    let lo=0,hi=ends.length;
    while(lo<hi){const mid=lo+Math.floor((hi-lo)/2);if(ends[mid]<=time)lo=mid+1;else hi=mid;}
    const partial=lo<merged.length?Math.max(0,time-merged[lo].start):0;
    return time-prefix[lo]-partial;
  }
  const duration=project(source.duration);
  const record={name:documentName(name),duration,chapters:validatedChapters(chapters,source.duration).map(c=>({...c,time:project(c.time)}))};
  const result={record,baseline:recording.baseline,elapsed:recording.elapsed.map(project),packets:recording.packets.slice()};
  if(recording.record.voice?.blob){
    const voice=recording.record.voice;
    const segments=voiceSegments(voice,source.duration),kept=[];
    for(const segment of segments){
      let start=segment.start;
      for(const cut of merged){
        if(cut.end<=start)continue;if(cut.start>=segment.end)break;
        if(cut.start>start)kept.push({start:project(start),end:project(cut.start),media:segment.media+start-segment.start});
        start=Math.max(start,cut.end);if(start>=segment.end)break;
      }
      if(start<segment.end)kept.push({start:project(start),end:project(segment.end),media:segment.media+start-segment.start});
    }
    if(kept.length)record.voice={state:voice.state,offset:kept[0].start,ended:kept[kept.length-1].end,blob:voice.blob,segments:kept};
    // No retained audio intervals means a deliberately silent derivative.
    if(record.voice)voiceSegments(record.voice,duration);
  }
  lessonMetadata(result);return result;
}
// Suggest only empty gaps, retaining a user-selected amount of reading time.
export function suggestRecordingCuts(recording,keepMs){
  const source=lessonMetadata(recording);
  if(!Number.isSafeInteger(keepMs)||keepMs<0||keepMs>source.duration)throw new Error("Некорректная длительность паузы");
  const cuts=[];let previous=0;
  for(let i=recording.baseline;i<=recording.elapsed.length;i++){
    const next=i===recording.elapsed.length?source.duration:recording.elapsed[i];
    if(next-previous>keepMs){cuts.push({start:previous+keepMs,end:next});if(cuts.length===256)break;}
    previous=next;
  }
  return cuts;
}


// Montage versions are metadata attached to the original recording. They
// reference its immutable operation range; no second document or journal.
const MAX_MONTAGE_VERSIONS=32;
function recordingMutation(db,id,action,withTimes=false){
  if(typeof id!=="string"||!LOCAL_ID.test(id))return Promise.reject(new Error("Некорректный идентификатор записи"));
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(withTimes?["recordings","recordingTimes","voiceChunks"]:["recordings"],"readwrite",{durability:"strict"});
    const store=tx.objectStore("recordings");
    let result,failure;
    const guarded=fn=>()=>{try{fn();}catch(error){failure=error;tx.abort();}};
    tx.oncomplete=()=>resolve(result);tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Изменение не сохранено"));
    const active=store.get("active");
    active.onsuccess=guarded(()=>{
      if(active.result)throw new Error("Сначала завершите текущую запись");
      const req=store.get(id);
      req.onsuccess=guarded(()=>{
        const record=req.result;
        if(!record||record.ended===null)throw new Error("Запись недоступна");
        result=action(record,store,tx);
      });
    });
  });
}
export function saveMontageVersion(db,id,draft){
  // The persisted source duration is authoritative even in another tab.
  return recordingMutation(db,id,(record,store)=>{
    const name=documentName(draft.name);
    const chapters=validatedChapters(draft.chapters,record.duration);
    const cuts=draft.cuts;
    if(!Array.isArray(cuts)||cuts.length>256)throw new Error("Слишком много интервалов");
    const validated=cuts.map(c=>{
      if(!Number.isSafeInteger(c?.start)||!Number.isSafeInteger(c?.end)||c.start<0||c.end<=c.start||c.end>record.duration)throw new Error("Некорректный диапазон монтажа");
      return {start:c.start,end:c.end};
    });
    const versions=record.montages??[];
    if(versions.length>=MAX_MONTAGE_VERSIONS)throw new Error("Лимит версий: удалите ненужную версию");
    const version={id:crypto.randomUUID(),created:Date.now(),name,cuts:validated,chapters};
    record.montages=[...versions,version];store.put(record);return version;
  });
}
export function deleteMontageVersion(db,id,versionId){
  return recordingMutation(db,id,(record,store)=>{
    const versions=record.montages??[];
    if(!versions.some(v=>v.id===versionId))throw new Error("Версия не найдена");
    record.montages=versions.filter(v=>v.id!==versionId);store.put(record);
  });
}
export function deleteRecording(db,id){
  return recordingMutation(db,id,(record,store,tx)=>{
    // Atomic deletion of the recording and its derived metadata only.
    // The canonical strokes store is intentionally outside this transaction.
    tx.objectStore("recordingTimes").delete(IDBKeyRange.bound([id,0],[id,Number.MAX_SAFE_INTEGER]));
    tx.objectStore("voiceChunks").delete(IDBKeyRange.bound([id,0],[id,Number.MAX_SAFE_INTEGER]));
    store.delete(id);
  },true);
}
export function setRecordingRetention(db,id,days){
  if(![0,7,30,90,365].includes(days))return Promise.reject(new Error("Недопустимый срок хранения"));
  return recordingMutation(db,id,(record,store)=>{
    record.expiresAt=days===0?null:Date.now()+days*86400000;
    store.put(record);return record.expiresAt;
  });
}
export function purgeExpiredRecordings(db,now=Date.now()){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(["recordings","recordingTimes","voiceChunks"],"readwrite",{durability:"strict"});
    const store=tx.objectStore("recordings"),times=tx.objectStore("recordingTimes");
    let count=0,failure;
    const req=store.openCursor();
    req.onsuccess=()=>{
      try{
        const cursor=req.result;if(!cursor)return;
        const record=cursor.value;
        if(record.id!=="active"&&record.ended!==null&&Number.isSafeInteger(record.expiresAt)&&record.expiresAt<=now){
          times.delete(IDBKeyRange.bound([record.id,0],[record.id,Number.MAX_SAFE_INTEGER]));tx.objectStore("voiceChunks").delete(IDBKeyRange.bound([record.id,0],[record.id,Number.MAX_SAFE_INTEGER]));cursor.delete();count++;
        }
        cursor.continue();
      }catch(error){failure=error;tx.abort();}
    };
    tx.oncomplete=()=>resolve(count);tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Очистка записей не завершена"));
  });
}



const MAX_VOICE_BYTES=32*1024*1024;
const VOICE_TYPES=/^audio\/(webm|ogg|mp4)(;codecs=[a-zA-Z0-9., -]+)?$/;
function voiceMutation(db,id,action){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(["recordings","voiceChunks"],"readwrite",{durability:"strict"}),store=tx.objectStore("recordings");
    let failure;
    const guard=fn=>()=>{try{fn();}catch(e){failure=e;tx.abort();}};
    tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(failure??tx.error??new Error("Звук не сохранён"));
    const active=store.get("active");
    active.onsuccess=guard(()=>{
      if(active.result?.recording!==id)throw new Error("Запись занятия завершена");
      const req=store.get(id);
      req.onsuccess=guard(()=>{const record=req.result;if(!record||record.ended!==null)throw new Error("Запись недоступна");action(record,tx);store.put(record);});
    });
  });
}
export function beginVoiceTrack(db,id,offset){
  return voiceMutation(db,id,record=>{
    if(record.voice)throw new Error("Голосовая дорожка уже существует");
    if(!Number.isSafeInteger(offset)||offset<0)throw new Error("Некорректное начало звука");
    record.voice={state:"capturing",offset,ended:offset,bytes:0,count:0,mime:""};
  });
}
export function appendVoiceChunk(db,id,sequence,blob,ended){
  return voiceMutation(db,id,(record,tx)=>{
    const voice=record.voice;
    if(voice?.state!=="capturing"||sequence!==voice.count)throw new Error("Нарушена последовательность звука");
    if(!(blob instanceof Blob)||!VOICE_TYPES.test(blob.type)||!blob.size||voice.bytes+blob.size>MAX_VOICE_BYTES||!Number.isSafeInteger(ended)||ended<voice.ended||(voice.mime&&voice.mime!==blob.type))throw new Error("Некорректный фрагмент звука");
    tx.objectStore("voiceChunks").add({recording:id,sequence,blob});
    voice.mime=blob.type;voice.bytes+=blob.size;voice.count++;voice.ended=ended;
  });
}
export function finishVoiceTrack(db,id,ended){
  return voiceMutation(db,id,record=>{
    const voice=record.voice;
    if(voice?.state!=="capturing"||!voice.count||!Number.isSafeInteger(ended)||ended<voice.offset)throw new Error("Нет полной голосовой дорожки");
    voice.state="complete";voice.ended=Math.max(voice.ended,ended);
  });
}
export function interruptVoiceTrack(db,id){
  return voiceMutation(db,id,record=>{if(record.voice?.state==="capturing")record.voice.state="interrupted";});
}


// UIBR v3 wraps an unchanged v1/v2 archive with local encoded media.
export async function encodeLesson(recording){
  const voice=recording.record.voice;
  if(!voice?.blob){
    if(voice?.count)throw new Error("Голосовая дорожка не загружена");
    return encodeRecording(recording);
  }
  const metadata=validateVoice(voice,recording.record.duration);
  const {voice:ignored,...record}=recording.record;
  const archive=encodeRecording({...recording,record});
  const header=new TextEncoder().encode(JSON.stringify(metadata));
  const size=20+header.length+archive.byteLength+voice.blob.size;
  if(size>MAX_ARCHIVE)throw new Error("Запись со звуком превышает 64 МиБ");
  const buffer=new ArrayBuffer(size),view=new DataView(buffer),bytes=new Uint8Array(buffer);
  bytes.set(LESSON_MAGIC);bytes[4]=3;
  view.setUint32(8,header.length,true);view.setUint32(12,archive.byteLength,true);view.setUint32(16,voice.blob.size,true);
  bytes.set(header,20);bytes.set(new Uint8Array(archive),20+header.length);
  bytes.set(new Uint8Array(await voice.blob.arrayBuffer()),20+header.length+archive.byteLength);
  return buffer;
}
function validateVoice(voice,duration){
  const {state,offset,ended,blob}=voice;
  if(!["complete","interrupted"].includes(state)||!(blob instanceof Blob)||!VOICE_TYPES.test(blob.type)||
    !blob.size||blob.size>MAX_VOICE_BYTES||!Number.isSafeInteger(offset)||!Number.isSafeInteger(ended)||offset<0||ended<offset||ended>duration)
    throw new Error("Некорректная голосовая дорожка");
  const segments=voiceSegments(voice,duration);
  return {state,offset,ended,mime:blob.type,...(voice.segments?{segments}: {})};
}
function decodeVoiceRecording(buffer){
  const bytes=new Uint8Array(buffer),view=new DataView(buffer);
  if(!LESSON_MAGIC.every((byte,i)=>i===4||bytes[i]===byte)||buffer.byteLength<20)throw new Error("Запись повреждена");
  const header=view.getUint32(8,true),length=view.getUint32(12,true),audio=view.getUint32(16,true);
  const start=20+header,end=start+length;
  if(!header||header>65536||length<40||!audio||audio>MAX_VOICE_BYTES||end+audio!==buffer.byteLength||![1,2].includes(bytes[start+4]))throw new Error("Запись со звуком повреждена");
  const meta=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(20,start)));
  if(typeof meta?.mime!=="string"||!VOICE_TYPES.test(meta.mime))throw new Error("Неподдерживаемый тип звука");
  const recording=decodeRecording(buffer.slice(start,end));
  const voice={state:meta.state,offset:meta.offset,ended:meta.ended,blob:new Blob([buffer.slice(end)],{type:meta.mime}),...(meta.segments!==undefined?{segments:meta.segments}:{})};
  validateVoice(voice,recording.record.duration);recording.record.voice=voice;return recording;
}


// Single presentation mapping shared by montage, archive validation and player.
// Media remains immutable; cuts are edit decisions, NOT privacy redaction.
export function voiceSegments(voice,duration){
  const segments=voice.segments??(voice.ended>voice.offset?[{start:voice.offset,end:voice.ended,media:0}]:[]);
  if(!Array.isArray(segments)||segments.length>512)throw new Error("Слишком много звуковых фрагментов");
  let previous=0,mediaEnd=0;
  for(const segment of segments){
    const {start,end,media}=segment;
    if(![start,end,media].every(Number.isSafeInteger)||start<previous||end<=start||end>duration||media<mediaEnd||media+end-start>MAX_LESSON_DURATION)throw new Error("Некорректная шкала звука");
    previous=end;mediaEnd=media+end-start;
  }
  if(segments.length&&(segments[0].start!==voice.offset||previous!==voice.ended))throw new Error("Границы звука не совпадают");
  return segments;
}
export function voicePosition(segments,time){
  let lo=0,hi=segments.length;
  while(lo<hi){const mid=(lo+hi)>>1;if(segments[mid].end<=time)lo=mid+1;else hi=mid;}
  const segment=segments[lo];
  return segment&&time>=segment.start?segment.media+time-segment.start:null;
}
