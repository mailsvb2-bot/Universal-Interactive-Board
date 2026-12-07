import {RoomConnection} from "./network.js";
import {BoardBridge} from "./bridge.js";
import {Renderer} from "./renderer.js";
import {openStorage,restoreStorage,persist,listPackets} from "./storage.js";
const el=id=>document.getElementById(id);
const canvas=el("board"), status=el("status");
let active=null, importing=false, saving=false, failed=false, invalidStroke=false, queue=[], flushScheduled=false;
function report(text){status.textContent=text;}
try{
  const bridge=await BoardBridge.load(), db=await openStorage();
  await restoreStorage(db,packet=>bridge.restore(packet));
  const renderer=new Renderer(canvas,bridge);
  const known=new Set();
  const key=p=>Array.from(new Uint8Array(p,18,16)).join(",");
  for(const p of await listPackets(db))known.add(key(p));
  const connection=new RoomConnection({
    packets:()=>listPackets(db),
    preview:packet=>{bridge.receivePreview(packet);renderer.request();},
    resetPreviews:()=>{bridge.clearPreviews();renderer.request();},
    report:message=>{el("network-status").textContent=message;},
    receive:async packet=>{
      bridge.validate(packet);
      if(known.has(key(packet)))return;
      // Do not mutate a board with an active local stroke. Reconnect will replay.
      if(active!==null||saving)throw new Error("Завершите локальный штрих и подключитесь повторно");
      importing=true;
      try{await persist(db,packet);bridge.restore(packet);known.add(key(packet));renderer.invalidate();}finally{importing=false;}
    }
  });
  const fragment=new URLSearchParams(location.hash.slice(1)).get("pair");
  if(fragment){el("pair").value=fragment;history.replaceState(null,"",location.pathname);}
  el("connect").onclick=()=>{try{if(!confirm("Подключиться к этой доске? В режиме редактора локальные штрихи будут переданы владельцу комнаты."))return;connection.connect(el("pair").value.trim());el("pair").value="";}catch(error){el("network-status").textContent=error.message;}};
  el("disconnect").onclick=()=>{connection.close();el("network-status").textContent="Локально";};
  new ResizeObserver(()=>renderer.resize()).observe(canvas);
  renderer.resize();
  report("Готово · локальное хранение");
  const tools=()=>{el("retry").disabled=!failed||saving||invalidStroke;el("cancel").disabled=active===null||saving;el("zoom").disabled=active!==null;};
  const settings=["tool","device","sensitivity","offset-x","offset-y","smooth","width","color"];
  const lockedTools=()=>{for(const id of settings)el(id).disabled=active!==null;el("reset-calibration").disabled=active!==null;};
  const saveSettings=()=>{try{localStorage.setItem("uib-input-settings",JSON.stringify(Object.fromEntries(settings.map(id=>[id,el(id).value]))));}catch{}};
  try{const saved=JSON.parse(localStorage.getItem("uib-input-settings")??"null");if(saved)for(const id of settings)if(typeof saved[id]==="string")el(id).value=saved[id];}catch{}
  for(const id of settings)el(id).addEventListener("change",saveSettings);
  el("reset-calibration").onclick=()=>{el("offset-x").value="0";el("offset-y").value="0";el("sensitivity").value="1";saveSettings();};
  const pos=e=>{const r=canvas.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top,time:e.timeStamp};};
  let streaming=false,streamGeneration=0;
  function streamPreview(){
    if(!streaming)return;
    if(connection.generation!==streamGeneration){streaming=false;return;}
    for(let packet; (packet=bridge.nextPreview());){
      if(!connection.sendPreview(packet)){const cancel=bridge.cancelPreview();if(cancel)connection.sendPreview(cancel);streaming=false;break;}
    }
  }
  function flush(){
    flushScheduled=false;
    if(active===null||!queue.length)return true;
    const batch=queue.splice(0,128);
    const n=bridge.append(active,batch);
    renderer.request();
    if(n!==batch.length){if(streaming){const packet=bridge.cancelPreview();if(packet)connection.sendPreview(packet);streaming=false;}invalidStroke=true;failed=true;tools();report("Часть координат отклонена. Отмените штрих.");el("retry").disabled=true;return false;}
    streamPreview();
    if(queue.length)return flush();
    return true;
  }
  function schedule(){if(!flushScheduled){flushScheduled=true;requestAnimationFrame(flush);}}
  let editMode=null,selected=null;
  const undo=[],redo=[];
  const updateEditControls=()=>{
    for(const id of ["segment-mode","erase-mode","select-mode","move-left","move-right","move-up","move-down","grow","shrink","rotate-left","rotate-right","layer-up","layer-down","undo-edit","redo-edit"])el(id).disabled=saving||importing||active!==null||connection.role==="viewer";
    el("segment-mode").setAttribute("aria-pressed",String(editMode==="segment"));
    el("erase-mode").setAttribute("aria-pressed",String(editMode==="erase"));
    el("select-mode").setAttribute("aria-pressed",String(editMode==="select"));
  };
  async function edit(target,next,record=true,mask=0,segment=0){
    if(!target||saving||importing||active!==null||connection.role==="viewer")return false;
    const before=bridge.objectState(target);if(!before)return false;
    if(mask===32)before.visible=bridge.segmentVisible(target,segment);
    const after={...before,...next};
    if(!mask){mask=(before.visible!==after.visible?1:0)|(before.dx!==after.dx||before.dy!==after.dy?2:0)|(before.scale!==after.scale?4:0)|(before.rotation!==after.rotation?8:0)|(before.layer!==after.layer?16:0);}
    if(!mask)return false;
    saving=true;updateEditControls();
    try{
      const packet=bridge.prepareMasked(target,after,mask,segment);
      await persist(db,packet);bridge.confirmEdit();known.add(key(packet));renderer.invalidate();
      if(record){undo.push({target,before,after,mask,segment});redo.length=0;if(undo.length>256)undo.shift();}
      void connection.pump().catch(()=>connection.close());report("Изменение сохранено");return true;
    }catch(error){bridge.abortEdit();report("Изменение не сохранено: "+error.message);return false;}
    finally{saving=false;updateEditControls();}
  }
  for(const [id,mode] of [["segment-mode","segment"],["erase-mode","erase"],["select-mode","select"]])el(id).onclick=()=>{editMode=editMode===mode?null:mode;selected=null;renderer.selection=null;renderer.dragOffset=null;renderer.request();updateEditControls();report(editMode==="segment"?"Коснитесь сегмента для стирания":editMode==="erase"?"Коснитесь объекта для удаления":editMode==="select"?"Коснитесь объекта для выделения":"Рисование");};
  for(const [id,x,y] of [["move-left",-10,0],["move-right",10,0],["move-up",0,-10],["move-down",0,10]])el(id).onclick=()=>{if(!selected)return;const state=bridge.objectState(selected);if(state?.visible)void edit(selected,{visible:true,dx:state.dx+x,dy:state.dy+y});};
  const actions={
    grow:s=>({...s,scale:Math.min(20,s.scale*1.25)}),
    shrink:s=>({...s,scale:Math.max(.05,s.scale/1.25)}),
    "rotate-left":s=>({...s,rotation:(s.rotation-15)%360}),
    "rotate-right":s=>({...s,rotation:(s.rotation+15)%360}),
    "layer-up":s=>({...s,layer:Math.min(1000,s.layer+1)}),
    "layer-down":s=>({...s,layer:Math.max(-1000,s.layer-1)})
  };
  for(const [id,action] of Object.entries(actions))el(id).onclick=()=>{if(!selected)return;const state=bridge.objectState(selected);if(state?.visible)void edit(selected,action(state));};
  let drag=null;
  canvas.addEventListener("pointermove",e=>{if(drag?.pointer===e.pointerId){const p=pos(e);drag.last=p;renderer.dragOffset={x:(p.x-drag.start.x)/renderer.scale,y:(p.y-drag.start.y)/renderer.scale};renderer.request();report("Перемещение объекта");}});
  canvas.addEventListener("pointerup",e=>{if(drag?.pointer!==e.pointerId)return;const item=drag;drag=null;renderer.dragOffset=null;renderer.request();const p=pos(e);const dx=(p.x-item.start.x)/renderer.scale,dy=(p.y-item.start.y)/renderer.scale;const current=bridge.objectState(item.target);if(current?.visible&&Math.hypot(dx,dy)>0.5)void edit(item.target,{...current,dx:current.dx+dx,dy:current.dy+dy});});
  canvas.addEventListener("pointercancel",()=>{drag=null;renderer.dragOffset=null;renderer.request();});
  canvas.addEventListener("lostpointercapture",()=>{drag=null;renderer.dragOffset=null;renderer.request();});
  el("undo-edit").onclick=async()=>{const item=undo.at(-1);if(item&&await edit(item.target,item.before,false,item.mask,item.segment)){undo.pop();redo.push(item);}};
  el("redo-edit").onclick=async()=>{const item=redo.at(-1);if(item&&await edit(item.target,item.after,false,item.mask,item.segment)){redo.pop();undo.push(item);}};
  updateEditControls();
  canvas.addEventListener("pointerdown",e=>{
    if(active!==null||saving||importing||connection.role==="viewer"||e.button!==0)return;
    e.preventDefault();const p=pos(e);
    if(editMode==="segment"){
      const hit=bridge.selectSegment(p.x/renderer.scale,p.y/renderer.scale,12/renderer.scale);
      if(hit)void edit(hit.target,{visible:false},true,32,hit.segment);
      else report("Сегмент не найден");
      return;
    }
    if(editMode){
      selected=bridge.selectObject(p.x/renderer.scale,p.y/renderer.scale,12/renderer.scale);renderer.selection=selected;renderer.request();
      if(selected&&editMode==="erase"){const state=bridge.objectState(selected);void edit(selected,{...state,visible:false});}
      else if(selected){const state=bridge.objectState(selected);drag={pointer:e.pointerId,target:selected,state,start:p,last:p};canvas.setPointerCapture(e.pointerId);report("Перетащите объект или используйте инструменты трансформации");}
      else report(selected?"Объект выбран. Используйте стрелки перемещения.":"Объект не найден");
      return;
    }
    const color=(parseInt(el("color").value.slice(1),16)*256+255)>>>0;
    const selected=el("device").value;
    const device=selected==="auto"?(e.pointerType==="pen"?1:e.pointerType==="mouse"?2:0):Number(selected);
    if(!bridge.configureInput(device,Number(el("tool").value),Number(el("offset-x").value),Number(el("offset-y").value),Number(el("sensitivity").value))){report("Проверьте параметры калибровки");return;}
    if(!bridge.begin(e.pointerId,p.x,p.y,p.time,color,Number(el("width").value),renderer.scale)){report("Ввод отклонён");return;}
    active=e.pointerId;invalidStroke=false;lockedTools();streaming=connection.paired&&connection.editor;streamGeneration=connection.generation;streamPreview();canvas.setPointerCapture(active);tools();renderer.request();
  });
  canvas.addEventListener("pointermove",e=>{
    if(e.pointerId!==active||saving||failed)return;
    const events=e.getCoalescedEvents?.()??[];for(const item of events.length?events:[e])queue.push(pos(item));
    if(queue.length>=128)flush();else schedule();
  });
  async function save(){
    if(active===null||saving||invalidStroke)return;
    if(!flush())return;
    saving=true;failed=false;tools();report("Сохранение…");
    try{
      const packet=bridge.prepare(active,Number(el("smooth").value));
      await persist(db,packet);bridge.confirm();streaming=false;known.add(key(packet));active=null;lockedTools();void connection.pump().catch(()=>connection.close());renderer.invalidate();report("Сохранено локально");
    }catch(error){bridge.abort();failed=true;report("Не сохранено: "+error.message);}
    finally{saving=false;tools();}
  }
  canvas.addEventListener("pointerup",e=>{if(e.pointerId===active&&!saving&&!failed){queue.push(pos(e));void save();}});
  function cancel(){
    if(active===null||saving)return;
    if(streaming){const packet=bridge.cancelPreview();if(packet)connection.sendPreview(packet);streaming=false;}
    queue=[];bridge.abort();bridge.cancel(active);active=null;lockedTools();invalidStroke=false;failed=false;renderer.request();tools();report("Штрих отменён");
  }
  canvas.addEventListener("pointercancel",e=>{if(e.pointerId===active)cancel();});
  canvas.addEventListener("lostpointercapture",e=>{if(e.pointerId===active&&!saving&&!failed)cancel();});
  el("retry").onclick=()=>void save();el("cancel").onclick=cancel;
  el("zoom").onchange=()=>{renderer.scale=Number(el("zoom").value);renderer.invalidate();};
  el("low").onchange=()=>{renderer.low=el("low").checked;connection.setLowPower(renderer.low);renderer.request();};
  window.addEventListener("beforeunload",e=>{if(active!==null){e.preventDefault();e.returnValue="";}});
}catch(error){report("Ошибка запуска: "+error.message);}
