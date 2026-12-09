const DB = "uib-local-v1";
export function openStorage(board=null) {
  if(board!==null&&!/^[0-9a-f]{64}$/.test(board))throw new Error("Некорректный идентификатор доски");
  const name=board?DB+"-"+board:DB;
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(name,2);
    req.onupgradeneeded=()=>{
      if(!req.result.objectStoreNames.contains("strokes"))req.result.createObjectStore("strokes",{autoIncrement:true});
      if(!req.result.objectStoreNames.contains("localHistory"))req.result.createObjectStore("localHistory");
    };
    req.onsuccess=()=>resolve(req.result);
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
    const tx=db.transaction(history?["strokes","localHistory"]:["strokes"],"readwrite",{durability:"strict"});
    for(const packet of packets)tx.objectStore("strokes").add(packet);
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
