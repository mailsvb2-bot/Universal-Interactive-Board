import {BoardBridge} from "./bridge.js";
import {Renderer} from "./renderer.js";
import {openStorage,restoreStorage,persist} from "./storage.js";
const el=id=>document.getElementById(id);
const canvas=el("board"), status=el("status");
let active=null, saving=false, failed=false, queue=[], flushScheduled=false;
function report(text){status.textContent=text;}
try{
  const bridge=await BoardBridge.load(), db=await openStorage();
  await restoreStorage(db,packet=>bridge.restore(packet));
  const renderer=new Renderer(canvas,bridge);
  new ResizeObserver(()=>renderer.resize()).observe(canvas);
  renderer.resize();
  report("Готово · локальное хранение");
  const tools=()=>{el("retry").disabled=!failed||saving;el("cancel").disabled=active===null||saving;el("zoom").disabled=active!==null;};
  const pos=e=>{const r=canvas.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top,time:e.timeStamp};};
  function flush(){
    flushScheduled=false;
    if(active===null||!queue.length)return true;
    const batch=queue.splice(0,queue.length);
    const n=bridge.append(active,batch);
    renderer.request();
    if(n!==batch.length){failed=true;tools();report("Часть координат отклонена. Отмените штрих.");el("retry").disabled=true;return false;}
    return true;
  }
  function schedule(){if(!flushScheduled){flushScheduled=true;requestAnimationFrame(flush);}}
  canvas.addEventListener("pointerdown",e=>{
    if(active!==null||saving||e.button!==0)return;
    e.preventDefault();const p=pos(e);
    const color=(parseInt(el("color").value.slice(1),16)*256+255)>>>0;
    if(!bridge.begin(e.pointerId,p.x,p.y,p.time,color,Number(el("width").value),renderer.scale)){report("Ввод отклонён");return;}
    active=e.pointerId;canvas.setPointerCapture(active);tools();renderer.request();
  });
  canvas.addEventListener("pointermove",e=>{
    if(e.pointerId!==active||saving||failed)return;
    const events=e.getCoalescedEvents?.()??[];for(const item of events.length?events:[e])queue.push(pos(item));
    if(queue.length>=128)flush();else schedule();
  });
  async function save(){
    if(active===null||saving)return;
    if(!flush())return;
    saving=true;failed=false;tools();report("Сохранение…");
    try{
      const packet=bridge.prepare(active,Number(el("smooth").value));
      await persist(db,packet);bridge.confirm();active=null;renderer.invalidate();report("Сохранено локально");
    }catch(error){bridge.abort();failed=true;report("Не сохранено: "+error.message);}
    finally{saving=false;tools();}
  }
  canvas.addEventListener("pointerup",e=>{if(e.pointerId===active&&!saving&&!failed){queue.push(pos(e));void save();}});
  function cancel(){
    if(active===null||saving)return;
    queue=[];bridge.abort();bridge.cancel(active);active=null;failed=false;renderer.request();tools();report("Штрих отменён");
  }
  canvas.addEventListener("pointercancel",e=>{if(e.pointerId===active)cancel();});
  canvas.addEventListener("lostpointercapture",e=>{if(e.pointerId===active&&!saving&&!failed)cancel();});
  el("retry").onclick=()=>void save();el("cancel").onclick=cancel;
  el("zoom").onchange=()=>{renderer.scale=Number(el("zoom").value);renderer.invalidate();};
  el("low").onchange=()=>{renderer.low=el("low").checked;renderer.request();};
  window.addEventListener("beforeunload",e=>{if(active!==null){e.preventDefault();e.returnValue="";}});
}catch(error){report("Ошибка запуска: "+error.message);}
