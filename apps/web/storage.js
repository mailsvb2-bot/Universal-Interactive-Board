const DB = "uib-local-v1";
export function openStorage() {
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(DB,1);
    req.onupgradeneeded=()=>req.result.createObjectStore("strokes",{autoIncrement:true});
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
export function persist(db,packet) {
  return new Promise((resolve,reject)=>{
    // Strict durability where supported; transaction completion is required.
    const tx=db.transaction("strokes","readwrite",{durability:"strict"});
    tx.objectStore("strokes").add(packet);
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error);
    tx.onabort=()=>reject(tx.error??new Error("Запись прервана"));
  });
}

export async function listPackets(db) {
  const packets=[];
  await restoreStorage(db,p=>packets.push(p));
  return packets;
}
