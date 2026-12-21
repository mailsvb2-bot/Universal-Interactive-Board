import {HandwritingProviders,HandwritingProfile,acceptsAutomaticCandidate} from "./handwriting-model.js";
import {MODEL_SPECS,ModelPacks} from "./handwriting-pack.js";
import {LessonVoiceCapture} from "./voice.js";
import {RoomConnection,waitForLocalWrite} from "./network.js";
import {BoardBridge,JournalPlayback,decodeText} from "./bridge.js";
import {Renderer,canvasPoint,PAGE_WIDTH,PAGE_HEIGHT,exportPageSvg,exportPagePng,exportDocumentPdf,fitInkText} from "./renderer.js";
import {openStorage,persist,persistBatch,listPackets,loadDocumentSnapshot,saveHistory,trimHistory,encodeDocument,readDocument,importEmptyDocument,validLocalId,listDocuments,createLocalDocument,updateLocalDocument,startRecording,stopRecording,listRecordings,loadRecording,encodeRecording,encodeLesson,voiceSegments,voicePosition,readRecording,addRecordingChapter,chapterPosition,editRecording,suggestRecordingCuts,saveMontageVersion,deleteMontageVersion,deleteRecording,setRecordingRetention,purgeExpiredRecordings,beginVoiceTrack,appendVoiceChunk,finishVoiceTrack,interruptVoiceTrack} from "./storage.js";
const el=id=>document.getElementById(id);
const canvas=el("board"), status=el("status");
let erasing=null;
let active=null, importing=false, saving=false, failed=false, invalidStroke=false, queue=[], flushScheduled=false;
function report(text){status.textContent=text;}
try{
  const params=new URLSearchParams(location.hash.slice(1));
  const validSecret=value=>typeof value==="string"&&/^[0-9a-f]{64}$/.test(value);
  const fragment=params.get("pair"), incoming=params.get("board");
  let previous=null;
  try{previous=JSON.parse(sessionStorage.getItem("uib-board-session")??"null");}catch{}
  let boardId=validSecret(incoming)&&validSecret(fragment)?incoming:null;
  let boardOwner=false,autoReconnect=false,conflicted=false,initialJoin=null;
  if(!fragment&&previous&&validSecret(previous.board)){
    boardId=previous.board;boardOwner=previous.owner===true;
    conflicted=previous.conflicted===true;autoReconnect=previous.connected===true&&!conflicted;
  }
  // Keep the board identity, but do not recover an invitation we never sent.
  // Never persist the bearer invitation itself.
  if(boardId&&fragment){
    try{sessionStorage.setItem("uib-board-session",JSON.stringify({board:boardId,owner:false,connected:false,role:"viewer"}));}catch{}
  }
  if(fragment||incoming)window.history.replaceState(null,"",location.pathname);
  let recordingActive=false,voiceCapture=null,voiceRecord=null;
  let localId="default";
  try{const saved=sessionStorage.getItem("uib-local-document");if(validLocalId(saved))localId=saved;}catch{}
  let [bridge,openedDb]=await Promise.all([BoardBridge.load(),openStorage(boardId,localId)]);
  let db=openedDb;
  const {packets:packetCache,history:openedHistory,recordingActive:openedRecording}=await loadDocumentSnapshot(db);
  recordingActive=openedRecording;
  for(const packet of packetCache)bridge.restore(packet);
  const renderer=new Renderer(canvas,bridge);
  const touchBoard=matchMedia("(pointer: coarse)");
  document.body.classList.toggle("touch-board",touchBoard.matches);
  const mobilePortrait=matchMedia("(pointer: coarse) and (orientation: portrait)");
  const syncOrientation=()=>{document.body.classList.toggle("forced-landscape",mobilePortrait.matches);};
  syncOrientation();
  const pageTools=document.querySelector(".page-tools"),advanced=document.querySelector(".advanced"),drawer=el("tool-drawer"),handwritingTools=document.querySelector(".handwriting-tools");
  const setMenu=open=>{
    document.body.classList.toggle("menu-open",Boolean(open&&touchBoard.matches));
    el("mobile-menu").setAttribute("aria-expanded",String(Boolean(open&&touchBoard.matches)));
  };
  const placePageTools=()=>{
    setMenu(false);
    if(touchBoard.matches){advanced.before(pageTools);handwritingTools.open=false;}
    else{canvas.parentElement.before(pageTools);handwritingTools.open=false;}
  };
  el("mobile-menu").onclick=()=>setMenu(!document.body.classList.contains("menu-open"));
  el("mobile-menu-close").onclick=()=>{setMenu(false);el("mobile-menu").focus();};
  document.addEventListener("keydown",event=>{if(event.key==="Escape"&&document.body.classList.contains("menu-open")&&!document.querySelector("dialog[open]")){setMenu(false);el("mobile-menu").focus();}});
  // Dismiss on outside press without converting that press into a stroke.
  document.addEventListener("pointerdown",event=>{
    if(!document.body.classList.contains("menu-open")||drawer.contains(event.target)||el("mobile-menu").contains(event.target))return;
    if(canvas.parentElement.contains(event.target)){event.preventDefault();event.stopImmediatePropagation();}
    setMenu(false);
  },true);
  drawer.addEventListener("click",event=>{
    if(["handwriting-start","text-new","text-edit","pair-create","fit-board","draw-mode"].includes(event.target.closest("button")?.id))setMenu(false);
  });
  placePageTools();
  touchBoard.addEventListener("change",()=>{document.body.classList.toggle("touch-board",touchBoard.matches);placePageTools();});
  let initialSync=Boolean(boardId&&!boardOwner&&(fragment||autoReconnect));
  canvas.dataset.sync=initialSync?"pending":"offline";
  canvas.parentElement.dataset.sync=canvas.dataset.sync;
  // Publish a single complete frame after the authoritative recovery barrier.
  // Never animate the arrival of historical operations.
  renderer.restoring=initialSync;canvas.classList.toggle("restoring",renderer.restoring);
  let currentPage="1",desiredPage=null;
  try{desiredPage=sessionStorage.getItem("uib-page-"+(boardId??(localId==="default"?"local":"local-"+localId)));}catch{}
  if(!bridge.selectPage(currentPage))throw new Error("Первая страница недоступна");
  const known=new Map();
  let syncFailure=conflicted;
  // The creator owns the local document independently of the transport grant.
  // Guests must not acquire offline authority from cached role metadata.
  const editingBlocked=()=>initialSync||Boolean(boardId&&!boardOwner&&(syncFailure||!connection.paired||!connection.editor));
  const key=p=>Array.from(new Uint8Array(p,18,16)).join(",");
  for(const p of packetCache)known.set(key(p),p);
  function recordPacket(packet){known.set(key(packet),packet);packetCache.push(packet);if(boardId)canvas.dataset.sync="pending";}
  const writeWaiters=new Set();
  function notifyWrites(){for(const wake of writeWaiters)wake();writeWaiters.clear();}
  let drag=null, finishingStroke=false,panPointer=null,recognizeGesture=false;
  function remember(connected=true){
    if(!boardId)return;
    try{sessionStorage.setItem("uib-board-session",JSON.stringify({board:boardId,owner:boardOwner,connected:connected&&!conflicted,conflicted,role:connection.role}));}catch{}
  }
  async function boardRequest(action,token,signal){
    signal?.throwIfAborted();
    const headers=token?{Authorization:"Bearer "+token}:{};
    const controller=new AbortController();
    const abort=()=>controller.abort();
    signal?.addEventListener("abort",abort,{once:true});
    const timeout=setTimeout(abort,10000);
    try{
    const response=await fetch("./operator/board"+(boardId?"/"+boardId+"/"+action:""),{method:"POST",headers,credentials:"same-origin",cache:"no-store",redirect:"error",referrerPolicy:"no-referrer",signal:controller.signal});
    if(!response.ok){const error=new Error(response.status===401?"Доступ к доске завершён":response.status===429?"Лимит подключений. Попробуйте позже.":"Сеанс доски недоступен");error.status=response.status;throw error;}
    return await response.json();
    }finally{clearTimeout(timeout);signal?.removeEventListener("abort",abort);}
  }
  async function transportToken(action,token,signal){
    const data=await boardRequest(action,token,signal);
    if(typeof data.token!=="string"||!/^(?:resume:)?[0-9a-f]{64}$/.test(data.token))throw new Error("Некорректное подключение");
    return data.token;
  }
  function showConflictActions(){
    for(const id of ["conflict-copy","conflict-library-copy"])el(id).hidden=!conflicted;
  }
  const connection=new RoomConnection({
    endpoint:()=>location.protocol==="https:"?"wss://"+location.host+"/room"+(boardId?"/"+boardId:""):null,
    packets:()=>packetCache,
    recover:signal=>boardId?transportToken(boardOwner?"connect":"resume",undefined,signal):null,
    onRole:()=>{remember();updateEditControls();},
    onConflict:()=>{conflicted=true;showConflictActions();remember(false);},
    onProgress:state=>{if(!boardId)return;const ready=state.paired&&!state.synchronizing&&state.caughtUp&&!state.pending&&(!state.editor||state.cursor>=packetCache.length);canvas.dataset.sync=ready?"ready":state.paired?"pending":"offline";el("network-status").textContent=ready?"Синхронизировано":state.paired?"Синхронизация…":"Нет связи";canvas.parentElement.dataset.sync=canvas.dataset.sync;updateEditControls();},
    onSync:pending=>{
      if(pending&&!boardOwner){initialSync=true;canvas.parentElement.dataset.sync="pending";renderer.restoring=true;canvas.classList.add("restoring");}
      if(!pending){
        if(conflicted){conflicted=false;showConflictActions();remember();}
        syncFailure=false;el("reconnect-now").hidden=true;report("Доска синхронизирована");
        initialSync=false;renderer.restoring=false;refreshPages();
        if(active===null&&!erasing&&!drag&&!panPointer&&renderer.zoom===1)renderer.fit();else renderer.resizePending=true;
        renderer.dirty=true;renderer.draw();canvas.classList.remove("restoring");
      }
      updateEditControls();
    },
    preview:packet=>{bridge.receivePreview(packet);renderer.request();},
    resetPreviews:()=>{bridge.clearPreviews();renderer.request();},
    report:message=>{el("network-status").textContent=message;if(connection.stopped&&boardId){syncFailure=true;el("reconnect-now").hidden=false;if(initialSync){initialSync=false;renderer.restoring=false;canvas.classList.remove("restoring");renderer.invalidate();renderer.fit();}updateEditControls();report(boardOwner?"Нет связи · изменения сохраняются локально":"Связь потеряна · локальная копия может быть неполной");}},
    receiveBatch:async (packets,isCurrent,signal)=>{
      await waitForLocalWrite(writeWaiters,()=>!saving&&!erasing&&!drag&&!importing&&!replayingHistory,signal);
      if(!isCurrent())throw new Error("Сеанс завершён");
      importing=true;updateEditControls();
      try{
        const fresh=[],batchKeys=new Map();
        for(const packet of packets){
          const k=key(packet),previous=known.get(k)??batchKeys.get(k);
          if(previous){
            if(previous.byteLength!==packet.byteLength||!new Uint8Array(previous).every((v,i)=>v===new Uint8Array(packet)[i]))throw new Error("Конфликт идентификатора операции");
            continue;
          }
          batchKeys.set(k,packet);fresh.push(packet);
        }
        if(!fresh.length)return;
        // Validate causal dependencies and aggregate limits in the same Rust engine.
        const replica=await bridge.emptyReplica();
        if(!isCurrent())throw new Error("Сеанс завершён");
        for(const packet of packetCache)replica.restore(packet);
        for(const packet of fresh){replica.validate(packet);replica.restore(packet);}
        if(!isCurrent())throw new Error("Сеанс завершён");
        await persistBatch(db,fresh,null,signal);
        // Completion won the race with disconnect. Keep the durable local
        // replica in step; RoomConnection still fences the outgoing ACK.
        for(const packet of fresh){bridge.restore(packet);recordPacket(packet);}
        if(initialSync){
          // Keep the live canvas unpublished while journal chunks arrive.
          renderer.dirty=true;
        }else{
          renderer.invalidate();fitIfIdle();
          if(fresh.some(p=>new DataView(p).getUint8(1)===7))refreshPages();
        }
      }finally{importing=false;notifyWrites();updateEditControls();}
    }
  });
  function joinRoom(token){
    if(recordingActive||active!==null||saving||importing||erasing)throw new Error("Сначала завершите запись и редактирование");
    if(!boardId&&!confirm("Подключиться к этой доске? В режиме редактора локальные штрихи будут переданы владельцу комнаты."))return false;
    connection.connect(token);el("pair").value="";return true;
  }
  if(boardId&&!boardOwner)connection.role="viewer";
  if(fragment&&!boardId)el("pair").value=fragment;
  function updateConnectionControls(){
    el("pair-manual").hidden=Boolean(boardId);
    el("connect").textContent=boardId?"Восстановить связь":"Подключить";
    el("pair-create").hidden=Boolean(boardId&&!boardOwner);
    el("device-management").hidden=!boardOwner;
    el("library-open").hidden=Boolean(boardId);
  }
  el("connect").onclick=()=>{try{
    if(boardId){if(!initialJoin){connection.recoverConnection();remember();}return;}
    joinRoom(el("pair").value.trim());
  }catch(error){el("network-status").textContent=error.message;}};
  el("reconnect-now").onclick=()=>{try{if(!initialJoin){connection.recoverConnection();remember();}}catch(error){el("network-status").textContent=error.message;}};
  el("disconnect").onclick=()=>{
    initialJoin?.abort();
    if(boardId)connection.pause();else connection.close();
    initialSync=false;renderer.restoring=false;canvas.classList.remove("restoring");renderer.fit();remember(false);updateEditControls();el("network-status").textContent=boardId?"Связь приостановлена · данные сохранены":"Локально";
  };
  updateConnectionControls();
  const dialog=el("pair-dialog");
  let invitedPeer=null,expires=0,expiryTimer=null,requestGeneration=0;
  function clearInvite(){
    invitedPeer=null;expires=0;el("pair-result").hidden=true;el("pair-expiry").textContent="";
    const c=el("pair-qr");c.getContext("2d").clearRect(0,0,c.width,c.height);
    if(expiryTimer!==null){clearInterval(expiryTimer);expiryTimer=null;}
  }
  function showExpiry(){
    const remaining=Math.max(0,Math.ceil((expires-Date.now())/1000));
    el("pair-expiry").textContent="Приглашение действует ещё "+remaining+" сек.";
    if(!remaining){clearInvite();el("pair-feedback").textContent="Код истёк";el("pair-renew").hidden=false;}
  }
  let creating=null;
  async function createBoard(onInvitation){
    if(recordingActive||active!==null||saving||importing||erasing||drag||replayingHistory)throw new Error("Сначала завершите запись и редактирование");
    if(!connection.stopped)throw new Error("Сначала отключитесь от текущей доски");
    importing=true;updateEditControls();
    let nextDb=null;
    try{
      // Pin the publication to one committed local snapshot before asking the
      // host for a room. Another tab may already have edited or begun a lesson.
      const snapshot=await loadDocumentSnapshot(db);
      if(snapshot.recordingActive)throw new Error("Сначала завершите запись занятия в другой вкладке");
      if(snapshot.packets.length!==packetCache.length||(snapshot.history.revision??0)!==(allHistory.revision??0)){
        throw new Error("Доска изменена в другой вкладке. Перезагрузите страницу и повторите подключение.");
      }
      const data=await boardRequest("");
      if(!validSecret(data.board)||!validSecret(data.token)||!data.invite)throw new Error("Некорректный сеанс");
      // Display the validated invitation immediately. The server publication
      // barrier keeps the guest hidden until migration and upload finish.
      onInvitation(data.invite,data.board);
      // Do not switch local identity until the copy transaction commits.
      nextDb=await openStorage(data.board);
      // A room is a new journal. Copy the cursor contents, not its old
      // database's revision, and adopt the committed revision for this room.
      const {undo,redo}=snapshot.history;
      allHistory=await persistBatch(nextDb,snapshot.packets,{undo,redo,revision:1});
      const oldDb=db;db=nextDb;nextDb=null;oldDb.close();
      boardId=data.board;boardOwner=true;
      updateConnectionControls();remember();
      connection.connect(data.token,{preserveRole:true});
      return data.invite;
    }finally{
      nextDb?.close();importing=false;notifyWrites();updateEditControls();
    }
  }
  async function issue(role,generation,onInvitation){
    if(location.protocol!=="https:")throw new Error("Для QR-подключения откройте доску по HTTPS");
    let result;
    if(!boardId){
      if(!creating)creating=createBoard((invite,id)=>{
        if(role==="editor")onInvitation(validateInvitation(invite,id));
      }).finally(()=>{creating=null;});
      const initial=await creating;
      if(role==="editor")result=initial;
    }
    if(!boardOwner)throw new Error("Приглашения создаёт компьютер, открывший доску.");
    if(connection.stopped){connection.recoverConnection();remember();}
    // Invitation issuance is independent of journal upload. The joining
    // device must pass the owner's publication barrier before it is ready.
    if(!result)result=await boardRequest(role);
    return validateInvitation(result,boardId);
  }
  function validateInvitation(result,id){
    const url=new URL(result.url);
    if(url.origin!==location.origin||url.pathname!=="/"||url.search||!new RegExp("^#board="+id+"&pair=[0-9a-f]{64}$").test(url.hash)||!Number.isInteger(result.width)||result.width<21||result.width>177||!new RegExp("^[01]{"+result.width*result.width+"}$").test(result.modules)||result.ttl!==120)throw new Error("Некорректное приглашение");
    return result;
  }
  function drawQr(result){
    const c=el("pair-qr"),ctx=c.getContext("2d"),side=result.width+8,scale=Math.max(1,Math.floor(300/side));
    c.width=c.height=side*scale;ctx.fillStyle="#fff";ctx.fillRect(0,0,c.width,c.height);ctx.fillStyle="#000";
    for(let i=0;i<result.modules.length;i++)if(result.modules[i]==="1")ctx.fillRect((i%result.width+4)*scale,(Math.floor(i/result.width)+4)*scale,scale,scale);
  }
  async function createInvite(role){
    const generation=++requestGeneration;
    clearInvite();el("pair-renew").hidden=true;
    el("pair-feedback").textContent="Создаём приглашение…";
    const show=result=>{
      if(generation!==requestGeneration||!dialog.open)return;
      if(typeof result.peer!=="string"||!/^[0-9]+$/.test(result.peer))throw new Error("Некорректный номер подключения");
      if(invitedPeer===result.peer)return;
      clearInvite();
      invitedPeer=result.peer;expires=Date.now()+result.ttl*1000;drawQr(result);el("pair-result").hidden=false;
      el("pair-feedback").textContent="Ожидаем подключения телефона…";
      showExpiry();expiryTimer=setInterval(showExpiry,1000);void refreshParticipants();
    };
    try{
      show(await issue(role,generation,show));
    }catch(error){if(generation===requestGeneration){clearInvite();el("pair-feedback").textContent=error.message;el("pair-renew").hidden=false;}}
  }
  el("pair-create").onclick=()=>{clearInvite();el("pair-feedback").textContent="";dialog.showModal();participantRefresh=setInterval(()=>void refreshParticipants(),200);void createInvite("editor");};
  el("pair-close").onclick=()=>dialog.close();
  let participantRefresh=null,participantRequest=0,participantBusy=false;
  async function refreshParticipants(){
    if(!boardOwner||participantBusy||(!dialog.open&&!el("device-management").open))return;
    participantBusy=true;
    const generation=requestGeneration,request=++participantRequest;
    try{
      const data=await boardRequest("participants");
      if(generation!==requestGeneration||request!==participantRequest)return;
      if(dialog.open&&invitedPeer){
        const joined=data.participants.find(p=>p.id===invitedPeer&&p.online===true);
        if(joined){
          if(joined.ready){dialog.close();report("Телефон подключён · синхронизировано");return;}
          el("pair-feedback").textContent="Телефон подключён · восстановление доски продолжается";
        }
      }
      const list=el("participants");list.replaceChildren();
      for(const participant of data.participants){
        if(!/^[0-9]+$/.test(participant.id))continue;
        const line=document.createElement("li");
        line.textContent=participant.id==="1"?"Этот компьютер":participant.role==="editor"?"Устройство · рисование":"Устройство · просмотр";
        line.textContent+=participant.ready===true?" · синхронизирован":participant.online===true?" · восстановление":" · не в сети";
        if(participant.id!=="1"){const button=document.createElement("button");button.textContent="Отключить";button.onclick=async()=>{try{await boardRequest("revoke/"+participant.id);await refreshParticipants();}catch(error){el("pair-feedback").textContent=error.message;}};line.append(" ",button);}
        list.append(line);
      }
      el("participant-count").textContent="В сети: "+data.participants.filter(p=>p.online===true).length+" / "+data.participants.length;
    }catch(error){if(generation===requestGeneration&&request===participantRequest)el("participant-count").textContent=error.message;}
    finally{participantBusy=false;}
  }
  el("refresh-participants").onclick=()=>void refreshParticipants();
  dialog.addEventListener("close",()=>{requestGeneration++;participantRequest++;clearInterval(participantRefresh);participantRefresh=null;clearInvite();});
  el("pair-renew").onclick=()=>void createInvite("editor");
  el("device-management").addEventListener("toggle",()=>void refreshParticipants());
  function resizeBoard(){
    // Freeze the input coordinate transform while a pointer gesture is active.
    if(active!==null||erasing||drag||panPointer){renderer.resizePending=true;return;}
    renderer.resizePending=false;renderer.resize();
  }
  new ResizeObserver(resizeBoard).observe(canvas.parentElement);
  mobilePortrait.addEventListener("change",()=>{syncOrientation();resizeBoard();});
  renderer.resize();
  report("Готово · локальное хранение");
  el("landscape").onclick=async()=>{
    try{if(document.fullscreenElement){await document.exitFullscreen();return;}if(!document.documentElement.requestFullscreen)throw new Error("unsupported");await document.documentElement.requestFullscreen();try{await screen.orientation?.lock?.("landscape");}catch{ /* CSS rotation remains the fallback. */ }}catch{report("Браузер не поддерживает полноэкранный режим");el("network-status").textContent="Полный экран недоступен в этом браузере";}
    resizeBoard();
  };
  document.addEventListener("fullscreenchange",()=>{el("landscape").setAttribute("aria-pressed",String(Boolean(document.fullscreenElement)));resizeBoard();});
  function fitIfIdle(){
    if(renderer.zoom!==1||renderer.panX!==0||renderer.panY!==0||initialSync)return;
    if(active!==null||erasing||drag||panPointer){renderer.resizePending=true;return;}
    resizeBoard();
  }
  const tools=()=>{el("retry").disabled=!failed||saving||invalidStroke;el("cancel").disabled=active===null||saving;el("zoom").disabled=active!==null;};
  const settings=["tool","device","sensitivity","offset-x","offset-y","smooth","width","color"];
  const lockedTools=()=>{for(const id of settings)if(id!=="tool")el(id).disabled=active!==null;el("tool").disabled=active!==null||editingBlocked();el("reset-calibration").disabled=active!==null;};
  const saveSettings=()=>{try{localStorage.setItem("uib-input-settings",JSON.stringify(Object.fromEntries(settings.map(id=>[id,el(id).value]))));}catch{}};
  try{const saved=JSON.parse(localStorage.getItem("uib-input-settings")??"null");if(saved)for(const id of settings)if(typeof saved[id]==="string")el(id).value=saved[id];}catch{}
  for(const id of settings)el(id).addEventListener("change",saveSettings);
  const updatePenButtons=()=>{for(const [id,value] of [["pen-tool","0"],["marker-tool","1"]]){el(id).setAttribute("aria-pressed",String(editMode===null&&el("tool").value===value));}};
  el("tool").addEventListener("change",()=>{setMode(null);updatePenButtons();});
  for(const [id,value] of [["pen-tool","0"],["marker-tool","1"]])el(id).onclick=()=>{if(active!==null||saving||importing||erasing||drag||editingBlocked())return;el("tool").value=value;setMode(null);saveSettings();updatePenButtons();};
  el("reset-calibration").onclick=()=>{el("offset-x").value="0";el("offset-y").value="0";el("sensitivity").value="1";saveSettings();report("Калибровка сброшена");};
  const screenPoint=e=>canvasPoint(e.clientX,e.clientY,canvas.getBoundingClientRect(),document.body.classList.contains("forced-landscape"));
  const pos=e=>{const p=screenPoint(e);return {x:p.x-renderer.originX,y:p.y-renderer.originY,time:e.timeStamp};};
  const insidePage=p=>p.x>=0&&p.y>=0&&p.x<=PAGE_WIDTH*renderer.scale&&p.y<=PAGE_HEIGHT*renderer.scale;
  const bounded=p=>({...p,x:Math.max(0,Math.min(PAGE_WIDTH*renderer.scale,p.x)),y:Math.max(0,Math.min(PAGE_HEIGHT*renderer.scale,p.y))});
  let streaming=false,streamGeneration=0;
  function streamPreview(){
    if(!streaming)return;
    if(!connection.paired||connection.generation!==streamGeneration){streaming=false;return;}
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
  let editMode=null,selected=null;
  // Only locally created actions enter this history; received peer packets never do.
  // The packet and cursor are persisted in the same IndexedDB transaction.
  let allHistory=openedHistory;
  const pageOf=item=>item.page??"1";
  const historyForPage=(value,page)=>({
    undo:value.undo.filter(item=>pageOf(item)===page),
    redo:value.redo.filter(item=>pageOf(item)===page)
  });
  let history=historyForPage(allHistory,currentPage);
  function mergeHistory(next){
    const merge=direction=>[
      ...allHistory[direction].filter(item=>pageOf(item)!==currentPage),
      ...next[direction].map(item=>({...item,page:currentPage}))
    ];
    return {undo:merge("undo"),redo:merge("redo"),revision:(allHistory.revision??0)+1};
  }
  function acceptHistory(next,merged){allHistory=merged;history=next;}

  let replayingHistory=false;
  const opId=packet=>packet.slice(18,34);
  const transformIds=["move-left","move-right","move-up","move-down","grow","shrink","rotate-left","rotate-right","layer-up","layer-down"];
  const updateEditControls=()=>{
    const busy=active!==null||saving||importing||Boolean(erasing)||Boolean(drag)||replayingHistory,readonly=editingBlocked();
    for(const id of ["segment-mode","select-mode","draw-mode","tool","pen-tool","marker-tool","clear-board","text-new","text-edit"])if(el(id).disabled!==(readonly||busy))el(id).disabled=readonly||busy;
    const canTransform=editMode==="select"&&selected!==null&&Boolean(bridge.objectState(selected)?.visible);
    el("delete-selected").disabled=busy||readonly||!canTransform;
    for(const id of transformIds){el(id).disabled=busy||readonly||!canTransform;el(id).title=canTransform?"":"Сначала нажмите «Выделить» и выберите объект";}
    el("undo-edit").disabled=busy||readonly||!history.undo.length||(history.undo.at(-1).page??"1")!==currentPage;
    el("redo-edit").disabled=busy||readonly||!history.redo.length||(history.redo.at(-1).page??"1")!==currentPage;
    canvas.dataset.mode=editMode==="pan"?"pan":readonly?"viewer":editMode??"draw";
    updatePageControls();updatePenButtons();handwritingControls();
    el("pan-mode").setAttribute("aria-pressed",String(editMode==="pan"));
    el("draw-mode").setAttribute("aria-pressed",String(editMode===null));
    el("segment-mode").setAttribute("aria-pressed",String(editMode==="segment"));
    el("select-mode").setAttribute("aria-pressed",String(editMode==="select"));
  };
  function pageBusy(){return initialSync||active!==null||saving||importing||Boolean(erasing)||Boolean(drag)||replayingHistory||Boolean(panPointer);}
  function updatePageControls(){
    const busy=pageBusy(),readonly=editingBlocked(),list=el("page-list");
    for(const id of ["document-export","page-export-svg","page-export-png","document-export-pdf"])el(id).disabled=busy;
    el("document-import").disabled=recordingActive||busy||Boolean(boardId)||connection.wanted||packetCache.length!==0;
    el("library-open").disabled=busy||Boolean(boardId)||connection.wanted||recordingActive;
    el("recording-toggle").disabled=busy||Boolean(boardId)||connection.wanted;
    el("recording-toggle").textContent=recordingActive?"■ Завершить запись":"● Записать занятие";
    el("recording-indicator").hidden=!recordingActive;
    el("recording-voice").disabled=busy||recordingActive||Boolean(boardId)||connection.wanted;
    el("voice-indicator").hidden=!voiceCapture||Boolean(voiceCapture.failure)||voiceCapture.finished;
    el("recording-chapter").disabled=busy||!recordingActive||Boolean(boardId)||connection.wanted;
    el("pair-create").disabled=recordingActive||busy;
    el("recordings-open").disabled=busy||Boolean(boardId)||connection.wanted||recordingActive;
    el("recording-import").disabled=busy||Boolean(boardId)||connection.wanted||recordingActive;
    el("playback-open").disabled=busy||Boolean(boardId)||connection.wanted;
    if(!busy&&!bridge.pages().some(page=>page.id===currentPage)){showPage("1");return;}
    list.disabled=busy;
    el("page-add").disabled=busy||readonly;
    el("page-rename").disabled=busy||readonly;
    el("page-delete").disabled=busy||readonly||currentPage==="1";
    el("page-prev").disabled=busy||list.selectedIndex<=0;
    el("page-next").disabled=busy||list.selectedIndex<0||list.selectedIndex>=list.options.length-1;
  }
  function showPage(id){
    if(pageBusy()||!bridge.selectPage(id))return false;
    stopSmartWriting();handwriting=null;currentPage=id;desiredPage=id;history=historyForPage(allHistory,id);selected=null;renderer.selection=null;renderer.dragOffset=null;
    renderer.invalidate();renderer.fit();el("zoom").value="1";
    try{sessionStorage.setItem("uib-page-"+(boardId??(localId==="default"?"local":"local-"+localId)),id);}catch{}
    el("page-list").value=id;updateEditControls();return true;
  }
  function refreshPages(){
    const pages=bridge.pages(),list=el("page-list");
    list.replaceChildren(...pages.map(page=>{const option=document.createElement("option");option.value=page.id;option.textContent=page.name;return option;}));
    if(!pages.some(page=>page.id===currentPage)){
      if(!showPage("1")){updatePageControls();return;}
    }
    if(desiredPage&&desiredPage!==currentPage&&pages.some(page=>page.id===desiredPage))showPage(desiredPage);
    list.value=currentPage;updatePageControls();
  }
  async function changePage(page,name,visible=true){
    if(pageBusy()||editingBlocked())return false;
    saving=true;updateEditControls();
    try{
      const packet=bridge.preparePage(page.id,page.order,name,visible);
      // Page structure belongs to the same durable editing snapshot. A
      // second tab must not keep drawing into a page just deleted here.
      const merged=mergeHistory(history);
      bridge.validate(packet);await persist(db,packet,merged);acceptHistory(history,merged);
      bridge.restore(packet);recordPacket(packet);
      renderer.invalidate();void connection.pump().catch(()=>connection.interrupt());return true;
    }catch(error){report("Страница: "+error.message);return false;}
    finally{saving=false;notifyWrites();refreshPages();updateEditControls();}
  }
  el("page-list").onchange=()=>{if(!showPage(el("page-list").value))refreshPages();};
  for(const [id,delta] of [["page-prev",-1],["page-next",1]])el(id).onclick=()=>{const list=el("page-list"),option=list.options[list.selectedIndex+delta];if(option)showPage(option.value);};
  el("page-add").onclick=async()=>{
    if(pageBusy()||editingBlocked())return;
    const pages=bridge.pages(),name=prompt("Название страницы","Страница "+(pages.length+1));if(!name?.trim())return;
    const bytes=crypto.getRandomValues(new BigUint64Array(2)),id=((bytes[0]<<64n)|bytes[1]).toString(16);
    const order=Math.min(2147483647,Math.max(0,...pages.map(p=>p.order))+1);
    if(await changePage({id,order},name.trim()))showPage(id);
  };
  el("page-rename").onclick=async()=>{const page=bridge.pages().find(p=>p.id===currentPage);if(!page)return;const name=prompt("Название страницы",page.name);if(name?.trim())await changePage(page,name.trim());};
  el("page-delete").onclick=async()=>{const page=bridge.pages().find(p=>p.id===currentPage);if(page&&page.id!=="1"&&confirm("Удалить страницу? Рисунки сохранятся в журнале."))await changePage(page,page.name,false);};
  async function edit(target,next,record=true,mask=0,segment=0,transition=null){
    if(!target||saving||importing||active!==null||erasing||drag||editingBlocked()||(replayingHistory&&!transition))return false;
    const before=bridge.objectState(target);if(!before)return false;
    if(mask===32)before.visible=bridge.segmentVisible(target,segment);
    const after={...before,...next};
    if(!mask){mask=(before.visible!==after.visible?1:0)|(before.dx!==after.dx||before.dy!==after.dy?2:0)|(before.scale!==after.scale?4:0)|(before.rotation!==after.rotation?8:0)|(before.layer!==after.layer?16:0);}
    if(!mask)return false;
    saving=true;updateEditControls();
    try{
      const packet=transition?bridge.prepareGuardedHistory(target,after,mask,segment,transition.item.operation):bridge.prepareMasked(target,after,mask,segment);
      let nextHistory=history;
      const operation=opId(packet);
      const sameTarget=(a,b)=>new Uint8Array(a).every((v,i)=>v===new Uint8Array(b)[i]);
      const overlap=(a,b)=>sameTarget(a.target,b.target)&&(a.mask===32||b.mask===32?(a.mask===b.mask&&a.segment===b.segment):Boolean(a.mask&b.mask));
      if(record){
        const predecessors=[];
        let pending=mask;
        for(let i=history.undo.length-1;i>=0&&pending;i--){
          const prev=history.undo[i];
          if(prev.kind==="text"||!overlap(prev,{target,mask:pending,segment}))continue;
          const shared=bridge.ownedFields(target,prev.operation,prev.mask&pending,segment);
          if(shared){predecessors.push({operation:prev.operation,mask:shared});pending&=~shared;}
        }
        nextHistory={undo:trimHistory([...history.undo,{target,before,after,mask,segment,operation,predecessors,page:currentPage}]),redo:[]};
      }else if(transition){
        const {direction,item}=transition;
        const moved={...item,mask,operation};
        const remaining=history[direction].slice(0,-1);
        // Transfer ownership only for fields actually reversed. Split a multi-field
        // earlier action when only part of its current version can be restored.
        const updated=remaining.slice();
        let pending=mask;
        for(let i=updated.length-1;i>=0&&pending;i--){
          const prev=updated[i];
          if(prev.kind==="text"||!overlap(prev,{...item,mask:pending}))continue;
          const linked=(item.predecessors??[]).filter(p=>sameTarget(p.operation,prev.operation)).reduce((m,p)=>m|p.mask,0);
          const shared=prev.mask&pending&linked;
          if(!shared)continue;
          const unchanged=prev.mask&~shared;
          if(unchanged)updated.splice(i,1,{...prev,mask:unchanged},{...prev,mask:shared,operation});
          else updated[i]={...prev,operation};
          pending&=~shared;
        }
        nextHistory=direction==="undo"?{undo:trimHistory(updated),redo:trimHistory([...history.redo,moved])}:{undo:trimHistory([...history.undo,moved]),redo:trimHistory(updated)};
      }
      const merged=mergeHistory(nextHistory);await persist(db,packet,merged);bridge.confirmEdit();acceptHistory(nextHistory,merged);recordPacket(packet);renderer.invalidate();fitIfIdle();
      void connection.pump().catch(()=>connection.interrupt());report("Изменение сохранено");return true;
    }catch(error){bridge.abortEdit();report("Изменение не сохранено: "+error.message);return false;}
    finally{saving=false;updateEditControls();notifyWrites();}
  }
  function setMode(mode){
    if(active!==null||erasing||drag||replayingHistory||panPointer||(editingBlocked()&&mode!==null&&mode!=="pan"))return;
    if(smartWriting&&(mode!==null||el("tool").value!=="0"))stopSmartWriting();
    editMode=mode;selected=null;renderer.selection=null;renderer.dragOffset=null;renderer.request();updateEditControls();
    report(mode==="segment"?"Ластик включён":mode==="select"?"Коснитесь объекта для выделения":"Рисование · "+el("tool").selectedOptions[0].textContent);
  }
  for(const [id,mode] of [["segment-mode","segment"],["select-mode","select"]])el(id).onclick=()=>setMode(editMode===mode?null:mode);
  el("pan-mode").onclick=()=>setMode(editMode==="pan"?null:"pan");
  el("fit-board").onclick=()=>{if(active!==null||erasing||drag||panPointer)return;el("zoom").value="1";renderer.fit();};
  canvas.addEventListener("pointermove",e=>{
    if(panPointer?.id!==e.pointerId)return;
    const p=screenPoint(e);renderer.pan(panPointer.x+p.x-panPointer.startX,panPointer.y+p.y-panPointer.startY);
  });
  for(const name of ["pointerup","pointercancel","lostpointercapture"])canvas.addEventListener(name,e=>{if(panPointer?.id===e.pointerId){panPointer=null;if(renderer.resizePending)resizeBoard();updatePageControls();}});
  el("draw-mode").onclick=()=>setMode(null);
  el("delete-selected").onclick=()=>{if(selected&&editMode==="select")void edit(selected,{visible:false});};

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
  canvas.addEventListener("pointermove",e=>{if(drag?.pointer===e.pointerId){const p=pos(e);drag.last=p;renderer.dragOffset={x:(p.x-drag.start.x)/renderer.scale,y:(p.y-drag.start.y)/renderer.scale};renderer.request();report("Перемещение объекта");}});
  canvas.addEventListener("pointerup",e=>{if(drag?.pointer!==e.pointerId)return;const item=drag;drag=null;renderer.dragOffset=null;renderer.request();notifyWrites();updateEditControls();const p=pos(e);const dx=(p.x-item.start.x)/renderer.scale,dy=(p.y-item.start.y)/renderer.scale;const current=bridge.objectState(item.target);if(current?.visible&&Math.hypot(dx,dy)>0.5)void edit(item.target,{...current,dx:current.dx+dx,dy:current.dy+dy});if(renderer.resizePending)resizeBoard();});
  canvas.addEventListener("pointercancel",e=>{if(drag?.pointer!==e.pointerId)return;drag=null;renderer.dragOffset=null;if(renderer.resizePending)resizeBoard();renderer.request();notifyWrites();updateEditControls();});
  canvas.addEventListener("lostpointercapture",e=>{if(drag?.pointer!==e.pointerId)return;drag=null;renderer.dragOffset=null;if(renderer.resizePending)resizeBoard();renderer.request();notifyWrites();updateEditControls();});
  async function replayHistory(direction){
    if(editingBlocked()||replayingHistory||saving||importing||active!==null||erasing||drag)return;
    cancelSmartPending();
    replayingHistory=true;
    try{
      const latest=history[direction].at(-1);if(!latest||(latest.page??"1")!==currentPage)return;
      const group=latest.group;
      // Reject a stale grouped action before persisting any of its members.
      if(group){
        const members=[];
        for(let i=history[direction].length-1;i>=0&&history[direction][i].group===group;i--)members.push(history[direction][i]);
        const owned=members.every(item=>item.kind==="text"
          ?keyText(bridge.textWinner(item.after.object)?.operation)===keyText(item.operation)
          :bridge.ownedFields(item.target,item.operation,item.mask,item.segment)===item.mask);
        if(!owned){
          // A stale group must never be applied in part. Let the user remove
          // only its local history entry so earlier actions remain reachable.
          if(confirm("Группа уже изменена. Пропустить её в истории? Сама доска не изменится.")){
            const next={...history,[direction]:history[direction].slice(0,-members.length)};
            const merged=mergeHistory(next);
            try{
              await saveHistory(db,merged);acceptHistory(next,merged);
              report("Группа пропущена в истории · доска не изменена");
            }catch(error){report("Не удалось сохранить историю: "+error.message);}
          }else report("Группа оставлена в истории · доска не изменена");
          return;
        }
        const envelope=members.some(item=>item.replacement===true||(
          item.kind==="text"&&packetCache.some(p=>new Uint8Array(p)[1]===11&&key(p)===keyText(item.operation))
        ));
        // Mixed clear/restore changes disjoint visibility fields or text
        // objects. Their journal and history must commit as one local action.
        const clearGroup=members.every(item=>(item.kind==="text"||item.mask===1)&&
          item.before?.visible===true&&item.after?.visible===false);
        if(envelope||clearGroup){await replayVisibilityGroup(direction,members,envelope);return;}
      }
      do{
        const before=history[direction].at(-1);
        if(!before)break;
        await replayHistoryItem(direction);
        if(history[direction].at(-1)===before)break;
      }while(group&&history[direction].at(-1)?.group===group);
    }catch(error){report("История: "+error.message);}
    finally{replayingHistory=false;notifyWrites();updateEditControls();}
  }
  async function replayVisibilityGroup(direction,members,envelope){
    saving=true;updateEditControls();
    try{
      const textMembers=members.filter(item=>item.kind==="text");
      const inkMembers=members.filter(item=>item.kind!=="text");
      if((envelope&&(!textMembers.length||!inkMembers.length))||inkMembers.some(item=>item.mask!==1))throw Error("Неполная группа преобразования");
      if(new Set(textMembers.map(item=>keyText(item.after.object))).size!==textMembers.length||
         new Set(inkMembers.map(item=>keyText(item.target))).size!==inkMembers.length)throw Error("Группа содержит повторяющиеся объекты");
      const texts=bridge.prepareTexts(textMembers.map(item=>direction==="undo"?item.before:item.after));
      const edits=inkMembers.map(item=>bridge.prepareReplacementVisibility(item.target,item.operation));
      const packets=envelope?[bridge.prepareInkReplacement([...texts,...edits])]:[...texts,...edits];
      const operations=new Map([...textMembers.map((item,i)=>[item,opId(texts[i])]),...inkMembers.map((item,i)=>[item,opId(edits[i])])]);
      const remaining=history[direction].slice(0,-members.length);
      const moved=members.map(item=>({...item,operation:operations.get(item),replacement:envelope}));
      // Transfer ownership of the preceding action only for the exact field it owned.
      for(const item of inkMembers){
        const index=remaining.findLastIndex(prev=>prev.kind!=="text"&&prev.mask===1&&keyText(prev.target)===keyText(item.target)&&(item.predecessors??[]).some(p=>p.mask===1&&keyText(p.operation)===keyText(prev.operation)));
        if(index>=0)remaining[index]={...remaining[index],operation:operations.get(item)};
      }
      for(const item of textMembers){
        if(!item.predecessor)continue;
        const index=remaining.findLastIndex(prev=>prev.kind==="text"&&keyText(prev.operation)===keyText(item.predecessor));
        if(index>=0)remaining[index]={...remaining[index],operation:operations.get(item)};
      }
      const next=direction==="undo"?{undo:remaining,redo:trimHistory([...history.redo,...moved])}:{undo:trimHistory([...history.undo,...moved]),redo:remaining};
      const merged=mergeHistory(next);
      await persistBatch(db,packets,merged);
      for(const packet of packets){bridge.restore(packet);recordPacket(packet);}
      acceptHistory(next,merged);renderer.invalidate();
      void connection.pump().catch(()=>connection.interrupt());
      report(envelope?"Преобразование сохранено":"Группа сохранена");
    }catch(error){report((envelope?"Преобразование не сохранено: ":"Группа не сохранена: ")+error.message);}
    finally{saving=false;notifyWrites();updateEditControls();}
  }
  async function commitText(value,transition=null,source=null){
    if(editingBlocked()||saving||importing||active!==null||erasing||drag||(!transition&&replayingHistory))return false;
    saving=true;updateEditControls();
    try{
      const values=Array.isArray(value)?value:[value];
      if(!values.length||values.length>128||(!source&&values.length!==1)||new Set(values.map(v=>keyText(v.object))).size!==values.length)throw Error("Некорректная группа текста");
      const before=bridge.textWinner(values[0].object);
      const packets=bridge.prepareTexts(values),afters=packets.map(decodeText),after=afters[0],operation=after.operation;
      let next,hidden=[];
      if(source&&!transition){
        if(source.page!==currentPage||source.ink.length>512)throw new Error("Исходная рукопись недоступна");
        const group=crypto.randomUUID();
        const entries=source.ink.map(({target,fragments,state})=>{
          const current=bridge.objectState(target);
          if(!current?.visible||JSON.stringify(current)!==JSON.stringify(state)||inkFingerprint(target)!==fragments)throw new Error("Рукопись изменена; повторите распознавание");
          const predecessors=[];
          for(let i=history.undo.length-1;i>=0;i--){
            const prev=history.undo[i];
            if(prev.kind==="text"||!(prev.mask&1)||keyText(prev.target)!==keyText(target))continue;
            if(bridge.ownedFields(target,prev.operation,1,0)){predecessors.push({operation:prev.operation,mask:1});break;}
          }
          return {target,before:current,after:{...current,visible:false},mask:1,segment:0,predecessors,group,page:currentPage};
        });
        hidden=bridge.prepareHide(entries.map(e=>e.target));
        entries.forEach((entry,i)=>{entry.operation=opId(hidden[i]);entry.replacement=true;});
        for(const text of afters)entries.push({kind:"text",before:{...text,visible:false},after:text,operation:text.operation,predecessor:null,group,replacement:true,page:currentPage});
        next={undo:trimHistory([...history.undo,...entries]),redo:[]};
      }else if(transition){
        const {direction,item}=transition;
        const remaining=history[direction].slice(0,-1);
        // Restore ownership of the preceding local edit only when it was the actual predecessor.
        const prev=remaining.findLastIndex(p=>p.kind==="text"&&keyText(p.operation)===keyText(item.predecessor));
        if(prev>=0)remaining[prev]={...remaining[prev],operation};
        const moved={...item,operation};
        next=direction==="undo"?{undo:remaining,redo:[...history.redo,moved]}:{undo:[...history.undo,moved],redo:remaining};
      }else{
        next={undo:trimHistory([...history.undo,{kind:"text",before:before??{...after,visible:false},after,operation,predecessor:before?.operation??null,page:currentPage}]),redo:[]};
      }
      const durable=hidden.length?[bridge.prepareInkReplacement(packets)]:packets;
      const merged=mergeHistory(next);await persistBatch(db,durable,merged);
      if(hidden.length)bridge.cancelEraser();
      for(const packet of durable){bridge.restore(packet);recordPacket(packet);}
      acceptHistory(next,merged);renderer.invalidate();void connection.pump().catch(()=>connection.interrupt());return true;
    }catch(error){bridge.cancelEraser();report("Текст: "+error.message);return false;}
    finally{saving=false;notifyWrites();updateEditControls();}
  }
  const keyText=value=>value?Array.from(new Uint8Array(value)).join(","):"";
  let textDraft=null;
  let handwriting=null,handwritingSource=null;
  let smartWriting=false,smartTimer=null,smartEpoch=0;
  const smartPreference="uib-smart-writing-v1";
  function rememberSmartWriting(enabled){try{sessionStorage.setItem(smartPreference,enabled?"1":"0");}catch{}}
  let modelInstalling=false;
  // Only consented, local, still-current edits can teach the profile.
  const smartCadence=new Map();
  const modelPacks=new ModelPacks(async()=>{
    // Only the administrator-installed same-origin runtime can supply code.
    const runtime=await import("./htr-runtime.js").catch(()=>{throw Error("Локальный runtime моделей не установлен");});
    return runtime;
  });
  const handwritingProviders=new HandwritingProviders([
    {id:"glyph",label:"Символы · Rust",ready:()=>true,recognize:(s,a)=>bridge.recognizeGlyph(s,a)},
    {id:"mnist",label:"Цифры · MNIST",alphabet:0,scope:"glyph",ready:()=>modelPacks.ready("mnist"),recognize:(s,a)=>a===0?modelPacks.recognizeDigit(s):[]},
    {id:"sequence",label:"Связные слова · Rust",ready:()=>true,recognize:(s,a)=>bridge.recognizeWord(s,a)},
    ...Object.entries(MODEL_SPECS).map(([id,spec])=>({id,label:spec.label,alphabet:spec.alphabet,scope:"line",ready:()=>modelPacks.ready(id),reason:"Локальный комплект не установлен",recognize:(s,a)=>modelPacks.recognize(id,s,a)}))
  ],"glyph");
  function refreshHandwritingModels(){
    const list=handwritingProviders.list(),select=el("handwriting-model");
    select.replaceChildren(...list.map(p=>{const option=document.createElement("option");option.value=p.id;option.textContent=p.label+(p.ready?"":" · недоступна");option.disabled=!p.ready;return option;}));
    select.value=handwritingProviders.selected;
    el("handwriting-connected").checked=!["glyph","mnist"].includes(handwritingProviders.selected);
    const spec=MODEL_SPECS[handwritingProviders.selected];
    if(spec)el("handwriting-alphabet").value=String(spec.alphabet);
    if(handwritingProviders.selected==="mnist")el("handwriting-alphabet").value="0";
  }
  async function selectHandwritingModel(id){
    if(handwriting||handwritingProviders.busy||modelInstalling){refreshHandwritingModels();report("Завершите текущую рукопись перед переключением");return;}
    modelInstalling=true;handwritingControls();
    try{await modelPacks.release();handwritingProviders.select(id);}catch(e){report(e.message);}
    finally{modelInstalling=false;handwritingControls();}
    refreshHandwritingModels();
  }
  el("handwriting-model").onchange=()=>selectHandwritingModel(el("handwriting-model").value);
  el("handwriting-model-next").onclick=async()=>{
    if(handwriting||handwritingProviders.busy||modelInstalling)return;
    modelInstalling=true;handwritingControls();
    try{await modelPacks.release();handwritingProviders.cycle();refreshHandwritingModels();report("Модель: "+el("handwriting-model").selectedOptions[0].textContent);}catch(e){report(e.message);}
    finally{modelInstalling=false;handwritingControls();}
  };
  el("handwriting-pack").onchange=async()=>{
    if(handwriting||handwritingProviders.busy||modelInstalling)return;
    modelInstalling=true;handwritingControls();
    try{const id=await modelPacks.install(Array.from(el("handwriting-pack").files));handwritingProviders.select(id);refreshHandwritingModels();report("Комплект установлен для текущего сеанса");}
    catch(e){report(e.message);}
    finally{el("handwriting-pack").value="";modelInstalling=false;handwritingControls();}
  };
  el("handwriting-connected").onchange=()=>selectHandwritingModel(el("handwriting-connected").checked?"sequence":"glyph");
  refreshHandwritingModels();
  // Exact projected fragment fingerprint detects segment erasures and transforms
  // between recognition and confirmation, without persisting another ink copy.
  function inkFingerprint(target){
    const parts=[];
    for(let i=0,p;(p=bridge.renderFragment(target,0,0,i));i++)parts.push(keyText(p));
    return parts.join("|");
  }
  function cancelSmartPending(){
    clearTimeout(smartTimer);smartTimer=null;smartEpoch++;
    if(handwriting?.automatic)handwriting=null;
  }
  function stopSmartWriting(){
    cancelSmartPending();smartWriting=false;rememberSmartWriting(false);
    el("smart-writing").setAttribute("aria-pressed","false");
    el("smart-writing-status").hidden=true;
  }
  function scheduleSmartWriting(){
    clearTimeout(smartTimer);
    const epoch=++smartEpoch;
    const setting=el("handwriting-delay").value;
    const delay=setting==="auto"?(handwriting.delay??1400):Number(setting);
    smartTimer=setTimeout(()=>void finishSmartWriting(epoch),delay);
  }
  function handwritingControls(){
    const busy=modelInstalling||handwritingProviders.busy||pageBusy()||editingBlocked();
    for(const id of ["handwriting-model","handwriting-model-next","handwriting-pack","handwriting-connected","handwriting-alphabet","handwriting-auto","handwriting-learn","handwriting-reset","handwriting-verify"])el(id).disabled=Boolean(handwriting)||busy;
    el("handwriting-start").disabled=Boolean(handwriting)||busy||smartWriting;
    el("smart-writing").disabled=busy||Boolean(handwriting&&!handwriting.automatic);
    el("handwriting-delay").disabled=Boolean(handwriting)||busy;
    const actions=document.querySelector(".handwriting-actions");
    actions.dataset.active=String(Boolean(handwriting)||smartWriting);
    actions.dataset.automatic=String(smartWriting);
    for(const id of ["handwriting-next","handwriting-space","handwriting-line","handwriting-finish","handwriting-cancel"])el(id).disabled=!handwriting||busy;
  }
  // One local profile owner, using the existing canonical WASM metric.
  const profileStorage={getItem:key=>localStorage.getItem(key),setItem:(key,value)=>localStorage.setItem(key,value),removeItem:key=>localStorage.removeItem(key)};
  const handwritingProfile=new HandwritingProfile(profileStorage,(a,b)=>bridge.handwritingDistance(a,b));
  function refreshProfileCount(){el("handwriting-profile-count").textContent="Образцов: "+handwritingProfile.count();}
  refreshProfileCount();
  async function handwritingCandidate(strokes,alphabet,recognize,scope){
    const feature=bridge.handwritingDescriptor(strokes);
    let rankedCandidates=await recognize(strokes,alphabet);
    const verification={verificationRejected:rankedCandidates.verificationRejected===true,verifiedLabel:rankedCandidates.verifiedLabel};
    if(feature&&el("handwriting-learn").checked)rankedCandidates=handwritingProfile.suggest(feature,alphabet,scope,rankedCandidates);
    return {feature,candidates:rankedCandidates.map(c=>c.label),rankedCandidates,scope,verification};
  }
  el("handwriting-learn").onchange=()=>{if(!el("handwriting-learn").checked)try{handwritingProfile.clearPending();}catch{report("Не удалось удалить локальные образцы");}};
  el("handwriting-reset").onclick=()=>{
    try{handwritingProfile.reset();refreshProfileCount();report("Персональные образцы удалены");}
    catch{report("Не удалось удалить локальный профиль");}
  };
  async function handwritingGroup(){
    if(!handwriting||!handwriting.pending.length)return false;
    const source=handwriting,pending=source.pending.slice();
    const operation=handwritingProviders.run(async(recognize,providerId)=>{
    const strokes=[];
    const ink=pending.map(target=>({target,state:bridge.objectState(target),fragments:inkFingerprint(target)}));
    for(const [index,target] of pending.entries()){
      const packet=bridge.renderFragment(target,0,0,0);if(!packet||bridge.renderFragment(target,0,0,1))throw new Error("Штрих разделён или изменён; исходная рукопись сохранена");
      const v=new DataView(packet),n=v.getUint32(46,true),points=[];
      ink[index].rgba=v.getUint32(34);
      ink[index].penWidth=v.getFloat64(38,true);
      if(packet.byteLength!==50+n*16)throw new Error("Некорректный штрих");
      for(let i=0;i<n;i++)points.push({x:v.getFloat64(50+i*16,true),y:v.getFloat64(58+i*16,true)});
      strokes.push(points);
    }
    const alphabet=Number(el("handwriting-alphabet").value);
    const auto=el("handwriting-auto").checked;
    const segmented=auto?bridge.segmentHandwriting(strokes,providerId==="sequence"):[[strokes.map((_,i)=>i)]];
    const lines=MODEL_SPECS[providerId]?segmented.map(line=>[line.flat()]):segmented;
    if(!lines.length)throw Error("Не удалось выделить символы");
    const all=strokes.flat();
    const bounds={x:Math.min(...all.map(p=>p.x)),y:Math.min(...all.map(p=>p.y)),right:Math.max(...all.map(p=>p.x)),bottom:Math.max(...all.map(p=>p.y))};
    let confident=true;
    const uncertain=[];
    let candidates=[];
    const features=[];
    const outputs=[], replacements=[];
    for(const line of lines){
      let right=null;
      const pieces=[];
      for(const indices of line){
        const group=indices.map(i=>strokes[i]),points=group.flat();
        const left=Math.min(...points.map(p=>p.x)),end=Math.max(...points.map(p=>p.x));
        const height=Math.max(8,Math.max(...points.map(p=>p.y))-Math.min(...points.map(p=>p.y)));
        const gap=right!==null&&left-right>height*.55?" ":"";right=end;
        const scope=MODEL_SPECS[providerId]?"line":["glyph","mnist"].includes(providerId)?"glyph":"word";
        if(handwriting!==source)throw Error("Распознавание отменено");
        const result=await handwritingCandidate(group,alphabet,recognize,scope);candidates.push(...result.candidates);
        pieces.push({gap,result,indices,points});
      }
      // Only word-sized groups participate in contextual ranking; isolated
      // characters are not misrepresented as separate words.
      const connected=!["glyph","mnist"].includes(providerId);
      const contextual=connected&&pieces.every((p,i)=>i===0||p.gap===" ");
      const evidence=pieces.map(p=>p.result.rankedCandidates[0]?.personal?p.result.rankedCandidates.slice(0,1):p.result.rankedCandidates);
      const prior=outputs.length===0?source.groups.join("").split("\n").at(-1)?.trim():"";
      const last=prior?.split(/\s+/u).at(-1);
      const prefix=last&&new TextEncoder().encode(last).length<=64&&!/[\t\r\n;]/u.test(last)?[[{label:last,score:0}]]:[];
      const labels=contextual?bridge.handwritingContext([...prefix,...evidence],alphabet).slice(prefix.length):pieces.map(p=>p.result.candidates[0]??"?");
      outputs.push(pieces.map((p,i)=>{
        const label=labels[i]??"?";
        const ranked=p.result.rankedCandidates;
        const accepted=source.automatic?acceptsAutomaticCandidate(providerId,label,ranked,p.result.verification,el("handwriting-verify").checked):Boolean(ranked.length&&label!=="?");
        if(!accepted){
          confident=false;
          uncertain.push(ranked.map(c=>c.label).join("/")||"нет вариантов");
        }
        const sample={feature:p.result.feature,label,alphabet,scope:p.result.scope};
        const {rgba,penWidth}=ink[p.indices[0]];
        if(accepted&&p.indices.every(i=>ink[i].rgba===rgba&&ink[i].penWidth===penWidth)){
          replacements.push({label,indices:p.indices,points:p.points,rgba,penWidth,sample});
        }
        features.push(sample);
        return p.gap+label;
      }).join(""));
    }
    const output=outputs.join("\n");
    if(handwriting!==source||source.page!==currentPage||source.pending.length!==pending.length||pending.some((p,i)=>p!==source.pending[i]))throw Error("Рукопись изменилась во время распознавания");
    if(ink.some(v=>!v.state?.visible||JSON.stringify(bridge.objectState(v.target))!==JSON.stringify(v.state)||inkFingerprint(v.target)!==v.fragments))throw Error("Исходные штрихи изменены во время распознавания");
    if(handwriting.ink.length+ink.length>512)throw new Error("Ограничение: 512 штрихов за преобразование");
    handwriting.bounds=bounds;handwriting.confident=confident;handwriting.uncertain=uncertain;
    if(source.automatic)source.replacements=replacements;
    handwriting.features.push(...features);
    handwriting.ink.push(...ink);
    handwriting.groups.push(output);handwriting.pending=[];
    report(candidates.length?"Варианты: "+candidates.join(", ")+" · результат можно исправить":"Символ не распознан · исправьте вручную");
    return true;
    },{verify:el("handwriting-verify").checked,onVerification:status=>{
      if(status.status==="unavailable"||status.status==="failed")source.singleModel=true;
      if(status.status==="running")report("Дополнительная проверка: "+status.id+" · может занять время");
      if(status.status==="failed")report("Дополнительная модель не ответила; сохранён основной вариант");
    }});
    handwritingControls();
    try{return await operation;}finally{handwritingControls();}
  }
  async function finishSmartWriting(epoch,forced=false){
    if(epoch!==smartEpoch||!smartWriting||!handwriting?.automatic)return;
    const source=handwriting;
    if(source.page!==currentPage){cancelSmartPending();handwritingControls();return;}
    if(editingBlocked()){
      el("smart-writing-status").textContent="Рукопись сохранена · ожидание связи для преобразования";
      scheduleSmartWriting();return;
    }
    if(pageBusy()||handwritingProviders.busy){scheduleSmartWriting();return;}
    if(document.querySelector("dialog[open]")){scheduleSmartWriting();return;}
    try{
      source.singleModel=false;
      await handwritingGroup();
      if(epoch!==smartEpoch||handwriting!==source||!smartWriting)return;
      if(pageBusy()||editingBlocked()||document.querySelector("dialog[open]")){
        source.pending=source.ink.map(entry=>entry.target);
        source.ink=[];source.groups=[];source.features=[];source.replacements=[];
        scheduleSmartWriting();return;
      }
      // Ambiguous or incomplete symbols may receive another stroke. Keep the
      // same durable ink group open for one bounded grace interval, then abstain.
      if(!forced&&el("handwriting-delay").value==="auto"&&!source.graceUsed&&!source.confident&&!source.singleModel){
        source.graceUsed=true;
        source.pending=source.ink.map(entry=>entry.target);
        source.ink=[];source.groups=[];source.features=[];source.replacements=[];
        const nextEpoch=++smartEpoch;
        smartTimer=setTimeout(()=>void finishSmartWriting(nextEpoch),Math.min(1800,Math.max(800,source.delay??1400)));
        el("smart-writing-status").textContent="Уточнение рукописи · можно дописать";
        return;
      }
      const page=new ArrayBuffer(16),view=new DataView(page),id=BigInt("0x"+currentPage);
      view.setBigUint64(0,BigInt.asUintN(64,id),true);view.setBigUint64(8,id>>64n,true);
      const values=[],selected=[],samples=[];
      for(const proposal of (source.replacements??[]).slice(0,128)){
        const geometry=fitInkText(renderer.ctx,proposal.label,proposal.points,proposal.penWidth);
        if(!geometry)continue;
        const {width,...position}=geometry;
        values.push({object:crypto.getRandomValues(new Uint8Array(16)).buffer,page,visible:true,...position,ink:{rgba:proposal.rgba,width,penWidth:proposal.penWidth},text:proposal.label});
        samples.push(proposal.sample);
        selected.push(...proposal.indices.map(i=>source.ink[i]));
      }
      if(!values.length){
        el("smart-writing-status").textContent="Не уверен в распознавании"+(source.uncertain?.length?" ("+source.uncertain.slice(0,4).join(", ")+")":"")+" · рукопись сохранена";return;
      }
      const text=values.map(v=>v.text).join(" ");
      if(await commitText(values,null,{...source,ink:selected})){
        if(el("handwriting-learn").checked)values.forEach((v,i)=>{
          const current=bridge.textWinner(v.object);
          if(!current||!samples[i].feature)return;
          try{handwritingProfile.remember(keyText(current.operation),samples[i]);}catch{report("Текст сохранён; профиль обучения недоступен");}
        });
        el("smart-writing-status").textContent="Распознано: "+text+(source.singleModel?" · без второй модели":"")+(selected.length<source.ink.length?" · остальная рукопись сохранена":"")+" · ↶ отменить";
        report("Умное письмо: "+text);
      }else el("smart-writing-status").textContent="Рукопись сохранена · преобразование не выполнено";
    }catch(error){if(epoch===smartEpoch&&handwriting===source){report(error.message);el("smart-writing-status").textContent="Рукопись сохранена · "+error.message;}}
    finally{if(handwriting===source){if(epoch===smartEpoch)handwriting=null;handwritingControls();}}
  }
  el("smart-writing").onclick=()=>{
    if(smartWriting){stopSmartWriting();handwritingControls();return;}
    if(pageBusy()||editingBlocked()||handwriting)return;
    el("pen-tool").click();
    handwritingProviders.select(handwritingProviders.smartModel(Number(el("handwriting-alphabet").value)));
    refreshHandwritingModels();
    smartWriting=true;rememberSmartWriting(true);el("smart-writing").setAttribute("aria-pressed","true");
    el("smart-writing-status").hidden=false;
    el("smart-writing-status").textContent="Умное письмо · "+el("handwriting-alphabet").selectedOptions[0].textContent+" · пишите на этом устройстве";
    handwritingControls();
  };
  el("handwriting-alphabet").addEventListener("change",()=>{
    if(!smartWriting)return;
    const a=Number(el("handwriting-alphabet").value);
    handwritingProviders.select(handwritingProviders.smartModel(a));
    refreshHandwritingModels();
    el("smart-writing-status").textContent="Умное письмо · "+el("handwriting-alphabet").selectedOptions[0].textContent;
  });
  el("handwriting-start").onclick=()=>{
    if(pageBusy()||editingBlocked()||handwriting)return;
    handwriting={page:currentPage,pending:[],groups:[],ink:[],features:[]};
    el("pen-tool").click();
    report("Пишите на доске. Для связного почерка включите режим слов; затем нажмите «В текст»");handwritingControls();
  };
  el("handwriting-next").onclick=async()=>{
    if(pageBusy()||editingBlocked()||handwriting?.page!==currentPage)return;
    if(handwriting?.automatic)return;
    try{await handwritingGroup();}catch(e){report(e.message);}
  };
  for(const [id,separator] of [["handwriting-space"," "],["handwriting-line","\n"]])el(id).onclick=async()=>{
    if(pageBusy()||editingBlocked()||handwriting?.page!==currentPage)return;
    if(handwriting?.automatic)return;
    try{await handwritingGroup();if(handwriting?.groups.length)handwriting.groups.push(separator);}catch(e){report(e.message);}
  };
  el("handwriting-cancel").onclick=()=>{cancelSmartPending();handwriting=null;handwritingControls();report("Распознавание сброшено; штрихи сохранены");};
  el("handwriting-finish").onclick=async()=>{
    if(pageBusy()||editingBlocked()||handwriting?.page!==currentPage)return;
    if(handwriting.automatic){clearTimeout(smartTimer);await finishSmartWriting(smartEpoch,true);return;}
    try{
      await handwritingGroup();
      if(!handwriting?.groups.length)return;
      const proposal=handwriting.groups.join("");
      const source=handwriting;handwriting=null;handwritingControls();
      el("text-new").click();
      if(textDraft&&el("text-dialog").open){
        handwritingSource=source;
        el("handwriting-replace-label").hidden=false;
        el("handwriting-replace").checked=false;
        el("text-content").value=proposal;
        report("Проверьте результат. Замена рукописи обратима через отмену.");
      }
    }catch(e){report(e.message);}
  };
  el("text-new").onclick=()=>{
    if(pageBusy()||editingBlocked())return;
    const page=new ArrayBuffer(16),v=new DataView(page),id=BigInt("0x"+currentPage);v.setBigUint64(0,BigInt.asUintN(64,id),true);v.setBigUint64(8,id>>64n,true);
    handwritingSource=null;el("handwriting-replace-label").hidden=true;
    textDraft={object:crypto.getRandomValues(new Uint8Array(16)).buffer,page,visible:true,x:40,y:40,size:24,text:""};
    el("text-content").value="";el("text-size").value="24";el("text-x").value="40";el("text-y").value="40";el("text-dialog").showModal();
  };
  el("text-edit").onclick=()=>{
    if(pageBusy()||editingBlocked())return;
    handwritingSource=null;el("handwriting-replace-label").hidden=true;
    const values=[...bridge.textPackets()].map(decodeText),list=el("text-list");
    list.replaceChildren(...values.map((t,i)=>{const o=document.createElement("option");o.value=String(i);o.textContent=t.text.slice(0,80);return o;}));
    if(!values.length){report("На листе нет текста");return;}
    el("text-list-dialog").showModal();
    el("text-list-open").onclick=()=>{const t=values[Number(list.value)];if(!t)return;textDraft=t;el("text-content").value=t.text;el("text-size").value=t.size;el("text-x").value=t.x;el("text-y").value=t.y;el("text-list-dialog").close();el("text-dialog").showModal();};
  };
  el("text-save").onclick=async()=>{
    if(!textDraft)return;
    const current=bridge.textWinner(textDraft.object);
    if(textDraft.operation&&keyText(current?.operation)!==keyText(textDraft.operation)){report("Текст изменён другим участником; откройте его заново");el("text-dialog").close();return;}
    const value={...textDraft,text:el("text-content").value.replace(/\r\n?/g,"\n"),size:Number(el("text-size").value),x:Number(el("text-x").value),y:Number(el("text-y").value)};
    if(value.ink&&(value.text.includes("\n")||value.size!==textDraft.size))value.ink={...value.ink,width:0};
    if(handwritingSource&&el("handwriting-replace").checked){
      const first=handwritingSource.ink[0];
      if(!first||!handwritingSource.ink.every(s=>s.rgba===first.rgba&&s.penWidth===first.penWidth)){
        report("Разные цвет или толщина штрихов · сохраните текст без замены рукописи");return;
      }
      value.ink={rgba:first.rgba,width:0,penWidth:first.penWidth};
    }
    const sample=handwritingProfile.sample(keyText(textDraft.operation));
    if(await commitText(value,null,el("handwriting-replace").checked?handwritingSource:null)){
      if((handwritingSource||sample)&&el("handwriting-learn").checked){
        try{
          const added=handwritingProfile.learn(handwritingSource?.features??[sample],value.text);
          if(sample)handwritingProfile.forget(keyText(textDraft.operation));
          refreshProfileCount();
          if(added)report("Текст сохранён · персональных исправлений: "+added);
        }catch{report("Текст сохранён; профиль обучения недоступен");}
      }
      handwritingSource=null;el("text-dialog").close();
    }
  };
  el("text-delete").onclick=async()=>{if(textDraft?.operation&&keyText(bridge.textWinner(textDraft.object)?.operation)===keyText(textDraft.operation)&&await commitText({...textDraft,visible:false}))el("text-dialog").close();};
  el("text-cancel").onclick=()=>el("text-dialog").close();
  el("text-dialog").addEventListener("close",()=>{handwritingSource=null;});
  el("text-list-close").onclick=()=>el("text-list-dialog").close();
  async function replayHistoryItem(direction){
    if(saving||importing||active!==null||erasing||drag||editingBlocked())return;
    const item=history[direction].at(-1);if(!item)return;
    if(item.kind==="text"){
      const current=bridge.textWinner(item.after.object);
      if(keyText(current?.operation)!==keyText(item.operation)){
        const next={...history,[direction]:history[direction].slice(0,-1)},merged=mergeHistory(next);await saveHistory(db,merged);acceptHistory(next,merged);report("Текст уже изменён другим действием");return;
      }
      await commitText(direction==="undo"?item.before:item.after,{direction,item});return;
    }
    const mask=bridge.ownedFields(item.target,item.operation,item.mask,item.segment);
    if(!mask){
      saving=true;updateEditControls();
      try{const next={...history,[direction]:history[direction].slice(0,-1)};const merged=mergeHistory(next);await saveHistory(db,merged);acceptHistory(next,merged);report("Пропущено: объект уже изменён другим действием");}
      catch(error){report("Не удалось сохранить историю: "+error.message);}
      finally{saving=false;updateEditControls();notifyWrites();}
      return;
    }
    await edit(item.target,direction==="undo"?item.before:item.after,false,mask,item.segment,{direction,item});
  }
  el("clear-board").onclick=async()=>{
    if(pageBusy()||editingBlocked())return;
    if(!confirm("Очистить текущий лист на всех подключённых устройствах?"))return;
    cancelSmartPending();saving=true;updateEditControls();
    try{
      const texts=[...bridge.textPackets()].map(decodeText);
      const textPackets=bridge.prepareTexts(texts.map(t=>({...t,visible:false})));
      const packets=bridge.prepareClear();
      if(!packets.length&&!textPackets.length)return;
      const group=crypto.randomUUID();
      const entries=packets.map(packet=>{
        const target=packet.slice(34,50),before=bridge.objectState(target),operation=opId(packet);
        if(!before)throw new Error("Объект не найден");
        const predecessors=[];
        for(let i=history.undo.length-1;i>=0;i--){
          const prev=history.undo[i];
          if(prev.kind==="text"||!(prev.mask&1)||!new Uint8Array(prev.target).every((v,j)=>v===new Uint8Array(target)[j]))continue;
          if(bridge.ownedFields(target,prev.operation,1,0)){predecessors.push({operation:prev.operation,mask:1});break;}
        }
        return {target,before,after:{...before,visible:false},mask:1,segment:0,operation,predecessors,group,page:currentPage};
      });
      entries.push(...textPackets.map((packet,i)=>({kind:"text",before:texts[i],after:decodeText(packet),operation:opId(packet),predecessor:texts[i].operation,group,page:currentPage})));
      const nextHistory={undo:trimHistory([...history.undo,...entries]),redo:[]};
      const merged=mergeHistory(nextHistory);
      renderer.invalidate();
      await persistBatch(db,[...packets,...textPackets],merged);
      if(packets.length)bridge.confirmEraser();
      for(const packet of textPackets)bridge.restore(packet);
      acceptHistory(nextHistory,merged);
      for(const packet of [...packets,...textPackets])recordPacket(packet);
      selected=null;renderer.selection=null;renderer.invalidate();
      void connection.pump().catch(()=>connection.interrupt());
      report("Лист очищен");
    }catch(error){bridge.cancelEraser();renderer.invalidate();report("Очистка не сохранена: "+error.message);}
    finally{saving=false;notifyWrites();updateEditControls();}
  };
  el("undo-edit").onclick=()=>void replayHistory("undo");
  el("redo-edit").onclick=()=>void replayHistory("redo");
  const library=el("library-dialog"),libraryList=el("library-list");
  let libraryRecords=[];
  function libraryAllowed(){return !pageBusy()&&!boardId&&!connection.wanted&&!recordingActive;}
  function librarySelection(){return libraryRecords.find(record=>record.id===libraryList.value);}
  async function refreshLibrary(){
    libraryRecords=await listDocuments();
    const archived=el("library-archived").checked;
    libraryList.replaceChildren(...libraryRecords.filter(record=>record.archived===archived).map(record=>{
      const option=document.createElement("option");option.value=record.id;option.textContent=record.name+(!boardId&&record.id===localId?" · открыта":"");return option;
    }));
    if(!boardId&&libraryRecords.some(record=>record.id===localId&&record.archived===archived))libraryList.value=localId;
    libraryButtons();
  }
  function libraryButtons(){
    const record=librarySelection(),current=!boardId&&record?.id===localId;
    el("library-select").disabled=!record||record.archived||current;
    el("library-rename").disabled=!record;
    el("library-archive").disabled=!record||current;
    el("library-archive").textContent=record?.archived?"Восстановить":"В архив";
  }
  function switchLocalDocument(id){
    if(!validLocalId(id))throw new Error("Документ не найден");
    // Library navigation is restricted to local documents; shared session
    // ownership and recovery metadata must never be discarded by this path.
    if(recordingActive||boardId||connection.wanted)throw new Error("Сначала завершите запись или общий сеанс");
    sessionStorage.setItem("uib-local-document",id);
    location.reload();
  }
  async function libraryAction(action){
    if(!libraryAllowed()){report("Сначала завершите редактирование");return;}
    importing=true;updateEditControls();
    try{await action();}
    catch(error){el("library-status").textContent=error.message;}
    finally{importing=false;notifyWrites();updateEditControls();}
  }
  el("library-open").onclick=()=>void libraryAction(async()=>{
    el("library-status").textContent="Документы хранятся в этом браузере.";
    await refreshLibrary();library.showModal();
  });
  el("library-close").onclick=()=>library.close();
  libraryList.onchange=libraryButtons;
  el("library-archived").onchange=()=>void libraryAction(refreshLibrary);
  el("library-new").onclick=()=>void libraryAction(async()=>{
    const name=prompt("Название новой доски","Новая доска");if(name===null)return;
    const record=await createLocalDocument(name);switchLocalDocument(record.id);
  });
  el("library-copy").onclick=()=>void libraryAction(async()=>{
    const name=prompt("Название копии текущей доски","Копия доски");if(name===null)return;
    const record=await createLocalDocument(name,await listPackets(db));switchLocalDocument(record.id);
  });
  el("library-select").onclick=()=>void libraryAction(async()=>{
    const record=librarySelection();if(record&&!record.archived)switchLocalDocument(record.id);
  });
  el("library-rename").onclick=()=>void libraryAction(async()=>{
    const record=librarySelection();if(!record)return;
    const name=prompt("Название доски",record.name);if(name===null)return;
    await updateLocalDocument(record.id,{name});await refreshLibrary();
  });
  el("library-archive").onclick=()=>void libraryAction(async()=>{
    const record=librarySelection();if(!record||(!boardId&&record.id===localId))return;
    await updateLocalDocument(record.id,{archived:!record.archived});await refreshLibrary();
  });
  let playbackTiming=null,playbackDuration=0,playbackBaseline=0,playbackFinished=false,playbackRecording=null,playbackElapsed=0;
  const playbackDialog=el("playback-dialog"),playbackRange=el("playback-position");
  let playback=null,playbackRenderer=null,playbackTimer=null,playbackRequest=0,playbackPlaying=false,playbackSeeking=false;
  const voiceAudio=el("playback-voice");
  let voiceUrl=null,voiceTrack=null,voiceSegment=null,clockStart=0,clockBase=0,clockRate=1;
  const timelineNow=()=>Math.min(playbackDuration,clockBase+(performance.now()-clockStart)*clockRate);
  function syncVoice(time,playing){
    if(!voiceTrack)return;
    const offset=voicePosition(voiceTrack.segments,time);
    if(offset===null){voiceSegment=null;voiceAudio.pause();return;}
    const segment=voiceTrack.segments.find(s=>time>=s.start&&time<s.end);
    const seconds=offset/1000;
    if(segment!==voiceSegment||Math.abs(voiceAudio.currentTime-seconds)>.20||!playing)try{voiceAudio.currentTime=seconds;}catch{}
    voiceSegment=segment;
    voiceAudio.playbackRate=clockRate;
    if(playing&&voiceAudio.paused){const session=playback;voiceAudio.play().then(()=>{if(session===playback&&(!playbackPlaying||!playbackDialog.open))voiceAudio.pause();}).catch(()=>{if(session===playback&&playbackPlaying){stopPlayback();el("playback-status").textContent="Звук недоступен. Повторите запуск.";}});}
  }
  function stopPlayback(){
    if(playbackPlaying&&playbackTiming)playbackElapsed=timelineNow();
    voiceAudio.pause();
    playbackPlaying=false;clearTimeout(playbackTimer);playbackTimer=null;
    el("playback-play").textContent="Воспроизвести";
  }
  async function seekPlayback(position,time=null){
    const session=playback,request=++playbackRequest;
    if(!session)return false;
    playbackSeeking=true;playbackFinished=false;el("playback-play").disabled=true;
    try{
      const replica=await session.seek(position,el("playback-page").value||"1");
      if(!replica||session!==playback||request!==playbackRequest)return false;
      const pages=replica.pages(),list=el("playback-page"),wanted=list.value;
      list.replaceChildren(...pages.map(page=>{const option=document.createElement("option");option.value=page.id;option.textContent=page.name;return option;}));
      list.value=pages.some(page=>page.id===wanted)?wanted:"1";
      playbackRenderer.bridge=replica;playbackRenderer.invalidate();playbackRenderer.resize();
      playbackRange.value=String(position);
      playbackElapsed=time??(position>playbackBaseline?playbackTiming?.[position-1]??0:0);
      if(!playbackPlaying)syncVoice(playbackElapsed,false);
      el("playback-status").textContent=position+" / "+session.packets.length+" операций";
      return true;
    }catch(error){if(session===playback&&request===playbackRequest){stopPlayback();el("playback-status").textContent=error.message;}return false;}
    finally{if(session===playback&&request===playbackRequest){playbackSeeking=false;el("playback-play").disabled=false;}}
  }
  function playbackStep(){
    if(!playbackPlaying||!playback||!playbackDialog.open){stopPlayback();return;}
    const session=playback;
    if(playbackTiming){
      const time=timelineNow();syncVoice(time,true);
      const next=Math.max(session.position,chapterPosition(playbackRecording,Math.floor(time)));
      const advance=async()=>{
        if(next>session.position&&!await seekPlayback(next,time))return;
        if(!playbackPlaying||session!==playback)return;
        if(time>=playbackDuration&&session.position===session.packets.length){playbackFinished=true;stopPlayback();return;}
        playbackTimer=setTimeout(playbackStep,50);
      };void advance();return;
    }
    playbackTimer=setTimeout(async()=>{
      if(!playbackPlaying||session!==playback)return;
      const next=Math.min(session.position+1,session.packets.length);
      if(!await seekPlayback(next)||session!==playback||!playbackPlaying)return;
      if(next===session.packets.length){playbackFinished=true;stopPlayback();return;}
      playbackStep();
    },500/Number(el("playback-speed").value));
  }
  async function openPlayback(recordingId=null,file=null,edited=null){
    if(pageBusy()||boardId||connection.wanted)return;
    importing=true;updateEditControls();
    try{
      const recording=edited??(file?await readRecording(file):recordingId?await loadRecording(db,recordingId):null);
      if(file){
        const check=await bridge.emptyReplica();
        for(let i=0;i<recording.packets.length;i++){
          check.validate(recording.packets[i]);check.restore(recording.packets[i]);
          if(i%128===127)await new Promise(resolve=>setTimeout(resolve,0));
        }
      }
      const packets=recording?recording.packets:await listPackets(db);
      playbackRecording=recording;playbackElapsed=0;
      voiceTrack=recording?.record.voice?.blob?recording.record.voice:null;
      if(voiceTrack){voiceTrack={...voiceTrack,segments:voiceSegments(voiceTrack,recording.record.duration)};voiceUrl=URL.createObjectURL(voiceTrack.blob);voiceAudio.src=voiceUrl;}
      voiceAudio.onerror=()=>{if(voiceTrack){stopPlayback();el("playback-voice-status").textContent="Голосовая дорожка не декодируется";}};
      el("playback-voice-status").textContent=voiceTrack?(voiceTrack.state==="interrupted"?"Сохранённая часть голоса (запись прервана)":"Голос преподавателя"):recording?.record.voice?.state==="interrupted"?"Голосовая запись прервана":"Без звука";
      const chapters=el("playback-chapters");
      chapters.replaceChildren(new Option("Перейти к главе",""),...(recording?.record.chapters??[]).map((chapter,index)=>new Option(Math.floor(chapter.time/60000)+":"+String(Math.floor(chapter.time/1000)%60).padStart(2,"0")+" · "+chapter.name,String(index))));
      chapters.hidden=chapters.options.length===1;
      playbackTiming=recording?.elapsed??null;playbackDuration=recording?.record.duration??0;playbackBaseline=recording?.baseline??0;playbackFinished=false;
      el("playback-description").textContent=recording?"Запись занятия: "+recording.record.name+" · "+Math.round(playbackDuration/1000)+" сек.":"История операций без исходных интервалов времени.";
      playback=new JournalPlayback(bridge,packets);
      playbackRange.min=String(playbackBaseline);playbackRange.max=String(packets.length);playbackRange.value=String(playbackBaseline);
      playbackDialog.showModal();
      playbackRenderer=new Renderer(el("playback-canvas"),bridge);
      await seekPlayback(playbackBaseline);
    }catch(error){
      closePlayback();
      report("История: "+error.message);
    }
  }
  el("playback-open").onclick=()=>void openPlayback();
  function disposePlayback(){
    stopPlayback();voiceAudio.onerror=null;voiceAudio.removeAttribute("src");voiceAudio.load();if(voiceUrl)URL.revokeObjectURL(voiceUrl);voiceUrl=null;voiceTrack=null;voiceSegment=null;playbackRecording=null;playbackRequest++;playbackSeeking=false;playback?.close();playback=null;playbackRenderer=null;
    importing=false;notifyWrites();updateEditControls();
  }
  function closePlayback(){
    disposePlayback();if(playbackDialog.open)playbackDialog.close();
  }
  playbackDialog.addEventListener("cancel",event=>{event.preventDefault();closePlayback();});
  playbackDialog.addEventListener("close",()=>{if(!playbackDialog.open&&playback)disposePlayback();});
  el("playback-close").onclick=closePlayback;
  playbackRange.oninput=()=>{stopPlayback();void seekPlayback(Number(playbackRange.value));};
  el("playback-page").onchange=()=>{stopPlayback();void seekPlayback(Number(playbackRange.value),playbackElapsed);};
  el("playback-chapters").onchange=()=>{
    const value=el("playback-chapters").value;if(value===""||!playbackRecording)return;
    const chapter=playbackRecording.record.chapters[Number(value)];if(!chapter)return;
    stopPlayback();void seekPlayback(chapterPosition(playbackRecording,chapter.time),chapter.time);el("playback-chapters").value="";
  };
  el("playback-play").onclick=async()=>{
    if(!playback||playbackSeeking)return;
    if(playbackPlaying){stopPlayback();return;}
    const session=playback;
    if((playbackFinished||(!playbackTiming&&session.position>=session.packets.length))&&!await seekPlayback(playbackBaseline))return;
    if(session!==playback||(!playbackTiming&&!session.packets.length))return;
    clockBase=playbackElapsed;clockStart=performance.now();clockRate=Number(el("playback-speed").value);
    playbackPlaying=true;el("playback-play").textContent="Пауза";playbackStep();
  };
  el("playback-speed").onchange=()=>{
    if(playbackPlaying&&playbackTiming){clockBase=timelineNow();clockStart=performance.now();clockRate=Number(el("playback-speed").value);syncVoice(clockBase,true);}
  };
  window.addEventListener("pagehide",()=>{voiceCapture?.release();});
  el("recording-chapter").onclick=async()=>{
    if(pageBusy()||!recordingActive||boardId||connection.wanted)return;
    const name=prompt("Название главы","Новая глава");if(name===null)return;
    importing=true;updateEditControls();
    try{await addRecordingChapter(db,name);report("Глава сохранена");}
    catch(error){report("Глава: "+error.message);}
    finally{importing=false;notifyWrites();updateEditControls();}
  };
  el("recording-toggle").onclick=async()=>{
    if(pageBusy()||boardId||connection.wanted)return;
    const name=recordingActive?null:prompt("Название занятия","Занятие");
    if(!recordingActive&&name===null)return;
    importing=true;updateEditControls();
    try{
      if(recordingActive){
        let warning="";
        if(voiceCapture){
          const capture=voiceCapture,record=voiceRecord;
          const ended=Math.max(0,Date.now()-record.started);
          try{const complete=await capture.stop();if(!complete)throw capture.failure??new Error("Звук прерван");await finishVoiceTrack(db,record.id,ended);}
          catch(error){warning=" · голос не сохранён: "+error.message;await interruptVoiceTrack(db,record.id);}
          finally{capture.release();voiceCapture=null;voiceRecord=null;}
        }
        await stopRecording(db);recordingActive=false;report("Запись занятия сохранена"+warning);
      }else{
        let capture=null;
        if(el("recording-voice").checked){
          if(!navigator.mediaDevices?.getUserMedia||typeof MediaRecorder==="undefined")throw new Error("Запись микрофона недоступна");
          const stream=await navigator.mediaDevices.getUserMedia({audio:true,video:false});
          capture=new LessonVoiceCapture(stream,{onFailure:error=>{el("voice-indicator").hidden=true;report("Голос: "+error.message);},onChunk:(sequence,blob,at)=>appendVoiceChunk(db,voiceRecord.id,sequence,blob,Math.max(0,at-voiceRecord.started))});
        }
        try{
          const record=await startRecording(db,name);recordingActive=true;
          if(capture){
            await beginVoiceTrack(db,record.id,Math.max(0,Date.now()-record.started));
            voiceRecord=record;capture.start();voiceCapture=capture;
          }
          report("Запись занятия начата");
        }catch(error){capture?.release();throw error;}
      }
    }catch(error){report("Запись: "+error.message);}
    finally{importing=false;notifyWrites();updateEditControls();}
  };
  async function refreshRecordings(){
    await purgeExpiredRecordings(db);
    const data=await listRecordings(db),list=el("recordings-list"),selected=list.value;
    list.replaceChildren(...data.recordings.filter(r=>r.ended!==null).map(record=>{
      const option=document.createElement("option");option.value=record.id;option.textContent=record.name+" · "+Math.round(record.duration/1000)+" сек."+(record.expiresAt?" · до "+new Date(record.expiresAt).toLocaleDateString():"");return option;
    }));
    if([...list.options].some(o=>o.value===selected))list.value=selected;
    for(const id of ["recordings-play","recordings-export","recordings-edit","recordings-delete","recordings-retention"])el(id).disabled=!list.options.length;
    return data;
  }
  async function recordingsMutation(action){
    if(pageBusy()||boardId||connection.wanted||recordingActive)return;
    const id=el("recordings-list").value;if(!id)return;
    importing=true;updateEditControls();
    try{await action(id);await refreshRecordings();el("recordings-status").textContent="Изменения сохранены";}
    catch(error){el("recordings-status").textContent=error.message;}
    finally{importing=false;notifyWrites();updateEditControls();}
  }
  el("recordings-delete").onclick=()=>{
    if(!confirm("Удалить запись занятия, её главы и версии монтажа? Сама доска и скачанные файлы сохранятся."))return;
    void recordingsMutation(id=>deleteRecording(db,id));
  };
  el("recordings-retention").onclick=()=>void recordingsMutation(id=>setRecordingRetention(db,id,Number(el("recordings-days").value)));
  el("recordings-open").onclick=async()=>{
    if(pageBusy()||boardId||connection.wanted||recordingActive)return;
    importing=true;updateEditControls();
    try{
      el("recordings-status").textContent="";
      await refreshRecordings();
      el("recordings-dialog").showModal();
    }catch(error){report("Записи: "+error.message);}
    finally{importing=false;notifyWrites();updateEditControls();}
  };
  el("recordings-close").onclick=()=>el("recordings-dialog").close();
  el("recordings-play").onclick=()=>{
    const id=el("recordings-list").value;if(!id)return;
    el("recordings-dialog").close();void openPlayback(id);
  };
  el("recordings-export").onclick=async()=>{
    const id=el("recordings-list").value;if(!id||pageBusy()||boardId||connection.wanted||recordingActive)return;
    importing=true;updateEditControls();
    el("recordings-export").disabled=true;el("recordings-play").disabled=true;
    try{
      const data=await encodeLesson(await loadRecording(db,id));
      downloadDocument(new Blob([data],{type:"application/octet-stream"}),"lesson-"+id+".uibr");
      el("recordings-dialog").close();report("Запись занятия экспортирована");
    }catch(error){report("Экспорт записи: "+error.message);el("recordings-status").textContent=error.message;}
    finally{importing=false;notifyWrites();updateEditControls();el("recordings-export").disabled=false;el("recordings-play").disabled=false;}
  };
  el("recording-import").onchange=()=>{
    const input=el("recording-import"),file=input.files?.[0];input.value="";
    if(!file||recordingActive||pageBusy()||boardId||connection.wanted)return;
    void openPlayback(null,file);
  };
  // Draft state is ephemeral until explicitly saved as immutable montage metadata.
  const montageDialog=el("montage-dialog"),montageList=el("montage-cuts");
  let montageSource=null,montageCuts=[],montageChapters=[],montageVersions=[];
  function montageTime(id){
    const raw=el(id).value;
    if(raw.trim()==="")throw new Error("Укажите время в секундах");
    const time=Math.round(Number(raw)*1000);
    if(!Number.isSafeInteger(time)||time<0)throw new Error("Некорректное время");
    return time;
  }
  function montageResult(){
    if(!montageSource)throw new Error("Запись не открыта");
    return editRecording(montageSource,{name:el("montage-name").value,cuts:montageCuts,chapters:montageChapters});
  }
  function refreshMontage(){
    montageList.replaceChildren(...montageCuts.map((cut,i)=>new Option((cut.start/1000).toFixed(3)+"–"+(cut.end/1000).toFixed(3)+" сек.",String(i))));
    el("montage-remove").disabled=!montageCuts.length;
    const chapters=el("montage-chapters");
    chapters.replaceChildren(...montageChapters.map((chapter,i)=>new Option((chapter.time/1000).toFixed(3)+" сек. · "+chapter.name,String(i))));
    el("montage-chapter-remove").disabled=!montageChapters.length;
    const result=montageResult();
    el("montage-status").textContent="Исходная длительность: "+(montageSource.record.duration/1000).toFixed(3)+" сек. · После монтажа: "+(result.record.duration/1000).toFixed(3)+" сек.";
    return result;
  }
  function montageAction(action){
    if(!montageSource)return;
    const oldCuts=montageCuts.slice(),oldChapters=montageChapters.slice();
    try{action();refreshMontage();}
    catch(error){montageCuts=oldCuts;montageChapters=oldChapters;try{refreshMontage();}catch{}el("montage-status").textContent=error.message;}
  }
  el("recordings-edit").onclick=async()=>{
    const id=el("recordings-list").value;if(!id||pageBusy()||boardId||connection.wanted||recordingActive)return;
    importing=true;updateEditControls();
    try{
      const source=await loadRecording(db,id);
      montageSource=source;montageCuts=[];montageChapters=(source.record.chapters??[]).slice();montageVersions=(source.record.montages??[]).slice();refreshMontageVersions();
      el("montage-name").value=source.record.name;
      el("montage-start").value="0";el("montage-end").value=(source.record.duration/1000).toString();
      el("montage-keep").value="2";el("montage-chapter-time").value="0";el("montage-chapter-name").value="";
      refreshMontage();el("recordings-dialog").close();montageDialog.showModal();
    }catch(error){el("recordings-status").textContent=error.message;montageSource=null;}
    finally{importing=false;notifyWrites();updateEditControls();}
  };
  function refreshMontageVersions(){
    const list=el("montage-versions");
    list.replaceChildren(...montageVersions.map(v=>new Option(v.name+" · "+new Date(v.created).toLocaleString(),v.id)));
    el("montage-version-load").disabled=!montageVersions.length;
    el("montage-version-delete").disabled=!montageVersions.length;
  }
  async function changeMontageVersions(action){
    if(!montageSource||pageBusy()||boardId||connection.wanted||recordingActive)return;
    const source=montageSource;
    importing=true;updateEditControls();
    try{
      await action(source.record.id);
      if(source!==montageSource)return;
      const refreshed=await loadRecording(db,source.record.id);
      if(source!==montageSource)return;
      montageVersions=(refreshed.record.montages??[]).slice();refreshMontageVersions();
      el("montage-status").textContent="Версии сохранены";
    }catch(error){if(source===montageSource)el("montage-status").textContent=error.message;}
    finally{importing=false;notifyWrites();updateEditControls();}
  }
  el("montage-save").onclick=()=>void changeMontageVersions(id=>{
    montageResult();return saveMontageVersion(db,id,{name:el("montage-name").value,cuts:montageCuts,chapters:montageChapters});
  });
  el("montage-version-load").onclick=()=>montageAction(()=>{
    const version=montageVersions.find(v=>v.id===el("montage-versions").value);if(!version)return;
    montageCuts=version.cuts.slice();montageChapters=version.chapters.slice();el("montage-name").value=version.name;
  });
  el("montage-version-delete").onclick=()=>{
    const version=el("montage-versions").value;if(!version||!confirm("Удалить сохранённую версию монтажа?"))return;
    void changeMontageVersions(id=>deleteMontageVersion(db,id,version));
  };
  el("montage-add").onclick=()=>montageAction(()=>{montageCuts.push({start:montageTime("montage-start"),end:montageTime("montage-end")});});
  el("montage-remove").onclick=()=>montageAction(()=>{const i=montageList.selectedIndex;if(i>=0)montageCuts.splice(i,1);});
  el("montage-auto").onclick=()=>{if(montageSource?.record.voice?.blob&&!confirm("Автоматическое сжатие ориентируется на действия доски, а не тишину микрофона. Речь в этих интервалах будет пропущена. Продолжить?"))return;montageAction(()=>{montageCuts=suggestRecordingCuts(montageSource,montageTime("montage-keep"));});};
  el("montage-reset").onclick=()=>montageAction(()=>{montageCuts=[];montageChapters=(montageSource.record.chapters??[]).slice();el("montage-name").value=montageSource.record.name;});
  el("montage-chapter-add").onclick=()=>montageAction(()=>{
    montageChapters.push({time:montageTime("montage-chapter-time"),name:el("montage-chapter-name").value});
    montageChapters.sort((a,b)=>a.time-b.time);
  });
  el("montage-chapter-remove").onclick=()=>montageAction(()=>{const i=el("montage-chapters").selectedIndex;if(i>=0)montageChapters.splice(i,1);});
  el("montage-name").onchange=()=>montageAction(()=>{});
  el("montage-preview").onclick=()=>{
    if(pageBusy())return;
    try{const result=montageResult();montageDialog.close();void openPlayback(null,null,result);}
    catch(error){el("montage-status").textContent=error.message;}
  };
  el("montage-export").onclick=async()=>{
    if(pageBusy())return;
    importing=true;updateEditControls();
    try{const data=await encodeLesson(montageResult());downloadDocument(new Blob([data],{type:"application/octet-stream"}),"lesson-edited.uibr");el("montage-status").textContent="Копия сохранена в файле. Исходная запись не изменена.";}
    catch(error){el("montage-status").textContent=error.message;}
    finally{importing=false;notifyWrites();updateEditControls();}
  };
  el("montage-close").onclick=()=>montageDialog.close();
  montageDialog.addEventListener("close",()=>{montageSource=null;montageCuts=[];montageChapters=[];montageVersions=[];});
  function downloadDocument(blob,name){
    const url=URL.createObjectURL(blob),link=document.createElement("a");
    link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  for(const [id,extension] of [["page-export-svg","svg"],["page-export-png","png"]])el(id).onclick=async()=>{
    if(pageBusy())return;
    try{
      const page=currentPage;
      const blob=extension==="svg"?new Blob([exportPageSvg(bridge)],{type:"image/svg+xml"}):await exportPagePng(bridge);
      downloadDocument(blob,"page-"+page+"."+extension);report("Страница экспортирована");
    }catch(error){report("Экспорт: "+error.message);}
  };
  el("document-export-pdf").onclick=async()=>{
    if(pageBusy())return;
    importing=true;updateEditControls();
    try{
      const blob=await exportDocumentPdf(bridge,await listPackets(db));
      downloadDocument(blob,"board-"+new Date().toISOString().slice(0,10)+".pdf");
      report("PDF экспортирован");
    }catch(error){report("Экспорт PDF: "+error.message);}
    finally{importing=false;notifyWrites();updateEditControls();}
  };
  el("conflict-library-copy").onclick=async()=>{
    if(!boardId||!conflicted||pageBusy())return;
    importing=true;updateEditControls();
    try{
      // Fork through the existing library and journal owners. Keep the
      // suspended shared session and its unacknowledged edits untouched.
      await createLocalDocument("Копия после конфликта",await listPackets(db));
      report("Копия сохранена. Откройте доску в новой вкладке → «Мои доски». Общая доска не изменена.");
    }catch(error){report("Не удалось сохранить копию: "+error.message);}
    finally{importing=false;notifyWrites();updateEditControls();}
  };
  el("conflict-copy").onclick=el("document-export").onclick=async()=>{
    if(pageBusy())return;
    try{
      const data=encodeDocument(await listPackets(db));
      downloadDocument(new Blob([data],{type:"application/octet-stream"}),"board-"+new Date().toISOString().slice(0,10)+".uib");report("Документ экспортирован");
    }catch(error){report("Экспорт: "+error.message);}
  };
  el("document-import").onchange=async()=>{
    const input=el("document-import"),file=input.files?.[0];input.value="";
    if(!file)return;
    if(recordingActive||boardId||connection.wanted||packetCache.length||pageBusy()){report("Импорт доступен только в пустую локальную доску");return;}
    importing=true;updateEditControls();
    try{
      const packets=await readDocument(file),replica=await bridge.emptyReplica(),ids=new Set();
      for(const packet of packets){
        const id=key(packet);if(ids.has(id))throw new Error("Повтор идентификатора операции");
        ids.add(id);replica.validate(packet);replica.restore(packet);
      }
      const budget=replica.configureResources(el("low").checked);
      if(!replica.selectPage("1"))throw new Error("Первая страница недоступна");
      const importedHistory=await importEmptyDocument(db,packets);
      stopSmartWriting();bridge=replica;renderer.bridge=replica;
      for(const packet of packets)recordPacket(packet);
      allHistory=importedHistory;history=historyForPage(allHistory,"1");
      currentPage="1";desiredPage="1";selected=null;renderer.selection=null;renderer.dragOffset=null;
      renderer.renderFps=budget.renderFps;connection.setResourceBudget(budget);
      renderer.invalidate();renderer.fit();report("Документ импортирован");
    }catch(error){report("Импорт: "+error.message);}
    finally{importing=false;notifyWrites();refreshPages();updateEditControls();}
  };
  refreshPages();
  if(desiredPage)showPage(desiredPage);
  updateEditControls();
  // One gesture, incremental durable transactions. No second edit protocol:
  // each swept batch uses the same WASM preparation and canonical edit packets.
  function addEraserPoint(p){
    if(!erasing||erasing.ending)return;
    // Bound the queue on slow storage; preserve the latest endpoint.
    if(erasing.points.length>=1024)erasing.points.splice(1,1);
    const point={x:p.x/erasing.scale,y:p.y/erasing.scale};
    erasing.points.push(point);
    renderer.eraserCursor={x:p.x,y:p.y,radius:12};
    renderer.request();
    // Sweep once per animation frame, rather than doing heavy geometry work
    // inside a high-frequency pointer event.
  }
  function finishEraserUi(){
    if(erasing?.frame!==null&&erasing?.frame!==undefined)cancelAnimationFrame(erasing.frame);
    erasing=null;renderer.eraserCursor=null;renderer.invalidate();if(renderer.resizePending)resizeBoard();else fitIfIdle();notifyWrites();el("zoom").disabled=active!==null;updateEditControls();
  }
  function abortEraser(message){
    if(!erasing)return;
    erasing.ending=true;erasing.points.length=0;erasing.cancelled=true;
    if(!erasing.running){bridge.cancelEraser();finishEraserUi();}
    report(message);
  }
  function scheduleEraser(){
    if(erasing&&!erasing.running&&erasing.frame===null)
      erasing.frame=requestAnimationFrame(()=>void flushEraser());
  }
  async function flushEraser(){
    const gesture=erasing;
    if(!gesture||gesture.running)return;
    if(editingBlocked()){abortEraser("Редактирование приостановлено");return;}
    if(gesture.frame!==null){cancelAnimationFrame(gesture.frame);gesture.frame=null;}
    if(!gesture.points.length&&(!gesture.ending||!gesture.last))return;
    const points=gesture.points.splice(0,128);
    if(gesture.last)points.unshift(gesture.last);
    gesture.last=points.at(-1);
    gesture.running=true;saving=true;
    try{
      let hits;
      try{
        hits=bridge.sweepEraser(points,12/gesture.scale);
      }catch(error){
        // A failed sweep leaves the previous canonical hit set intact.
        // Persist that set before retrying the same path on the next frame.
        if(!gesture.hits?.length)throw error;
        hits=gesture.hits;
        gesture.points.unshift(...points);
        gesture.last=null;
      }
      gesture.hits=hits;
      renderer.invalidate();
      // Keep the canonical staged projection live across pointer frames.
      // Commit on gesture end or before the bounded core hit window fills.
      // This avoids a storage round trip for every movement.
      if(hits.length&&(gesture.ending||hits.length>=256||gesture.last===null)){
        // The frame callback already bounds sweep frequency. Yield only once
        // before a durable batch, and discard uncommitted work on cancellation.
        await new Promise(resolve=>setTimeout(resolve,0));
        if(gesture.cancelled||editingBlocked()){gesture.cancelled=true;bridge.cancelEraser();return;}
        const packets=bridge.prepareEraser(hits.length);
        const entries=packets.map((packet,index)=>{
          const {target,segment}=hits[index];
          const before={...bridge.objectState(target),visible:true};
          return {target,segment,mask:32,before,after:{...before,visible:false},operation:opId(packet),predecessors:[],group:gesture.group,page:currentPage};
        });
        const nextHistory={undo:trimHistory([...history.undo,...entries]),redo:[]};
        const merged=mergeHistory(nextHistory);await persistBatch(db,packets,merged);
        bridge.confirmEraser();gesture.hits=[];acceptHistory(nextHistory,merged);
        for(const packet of packets)recordPacket(packet);
        gesture.count+=hits.length;
        void connection.pump().catch(()=>connection.interrupt());
        report("Стерто сегментов: "+gesture.count);
      }else if(gesture.ending)bridge.cancelEraser();
    }catch(error){
      bridge.cancelEraser();gesture.ending=true;gesture.points.length=0;
      report("Ластик: "+error.message);
    }finally{
      saving=false;gesture.running=false;renderer.invalidate();notifyWrites();
      if(erasing===gesture){
        if(gesture.cancelled){bridge.cancelEraser();finishEraserUi();}
        else if(gesture.ending&&!gesture.points.length)finishEraserUi();
        else if(gesture.points.length||gesture.ending)scheduleEraser();
      }
    }
  }
  canvas.addEventListener("pointermove",e=>{
    if(erasing?.pointer!==e.pointerId||erasing.ending)return;
    const events=e.getCoalescedEvents?.()??[];
    for(const event of events.length?events:[e]){if(!erasing)break;addEraserPoint(bounded(pos(event)));}
    scheduleEraser();
  });
  canvas.addEventListener("pointerup",e=>{
    if(erasing?.pointer!==e.pointerId||erasing.ending)return;
    addEraserPoint(bounded(pos(e)));if(!erasing)return;erasing.ending=true;
    if(!erasing.running)void flushEraser();
  });
  window.addEventListener("keydown",e=>{if(e.key==="Escape"&&erasing&&!erasing.ending)abortEraser("Стирание остановлено; сохранённые изменения можно отменить");});
  for(const name of ["pointercancel","lostpointercapture"])canvas.addEventListener(name,e=>{
    if(erasing?.pointer===e.pointerId&&!erasing.ending)abortEraser("Стирание остановлено; сохранённые изменения можно отменить");
  });
  canvas.addEventListener("pointerdown",e=>{
    const kind=e.pointerType==="pen"?"Перо":e.pointerType==="touch"?"Касание":e.pointerType==="mouse"?"Мышь":"Неизвестный указатель";
    el("input-diagnostics").textContent=kind+" · событие получено"+(e.pointerType==="pen"&&Number.isFinite(e.pressure)?" · давление "+e.pressure.toFixed(2):"");
    if(editMode==="pan"){if(!panPointer&&e.isPrimary&&e.button===0){e.preventDefault();const p=screenPoint(e);panPointer={id:e.pointerId,x:renderer.panX,y:renderer.panY,startX:p.x,startY:p.y};canvas.setPointerCapture(e.pointerId);updatePageControls();}return;}
    if(editingBlocked()){el("network-status").textContent="Редактирование недоступно · проверьте подключение";return;}
    if(replayingHistory)return;
    if(active!==null||erasing||drag||saving||importing||e.button!==0)return;
    e.preventDefault();const p=pos(e);
    if(!insidePage(p))return;
    if(editMode==="segment"){
      bridge.cancelEraser();
      erasing={pointer:e.pointerId,scale:renderer.scale,last:null,count:0,points:[],frame:null,running:false,ending:false,group:crypto.randomUUID()};
      canvas.setPointerCapture(e.pointerId);updateEditControls();el("zoom").disabled=true;
      addEraserPoint(p);void flushEraser();return;
    }
    if(editMode){
      selected=bridge.selectObject(p.x/renderer.scale,p.y/renderer.scale,Math.min(1000,20/renderer.scale));renderer.selection=selected;renderer.request();
      if(selected){const state=bridge.objectState(selected);drag={pointer:e.pointerId,target:selected,state,start:p,last:p};canvas.setPointerCapture(e.pointerId);updateEditControls();report("Перетащите объект или используйте инструменты трансформации");}
      else report("Объект не найден");
      updateEditControls();
      return;
    }
    const color=(parseInt(el("color").value.slice(1),16)*256+255)>>>0;
    const selected=el("device").value;
    const device=selected==="auto"?(e.pointerType==="pen"?1:e.pointerType==="mouse"?2:0):Number(selected);
    if(!bridge.configureInput(device,Number(el("tool").value),Number(el("offset-x").value),Number(el("offset-y").value),Number(el("sensitivity").value))){report("Проверьте параметры калибровки");return;}
    if(!bridge.begin(e.pointerId,p.x,p.y,p.time,color,Number(el("width").value),renderer.scale)){report("Ввод отклонён");return;}
    if(smartWriting){
      clearTimeout(smartTimer);smartEpoch++;
      if(handwritingProviders.busy&&handwriting?.automatic){
        // The input device owns recognition. Keep its unresolved durable ink
        // when a new stroke interrupts inference; invalidate only the proposal.
        const source=handwriting;
        handwriting={automatic:true,page:source.page,pending:source.pending.slice(),groups:[],ink:[],features:[],ended:source.ended,delay:source.delay};
      }
      if(handwriting?.automatic)handwriting.gap=Math.max(1,Math.round(performance.now()-handwriting.ended));
    }
    active=e.pointerId;recognizeGesture=!smartWriting&&!handwriting&&el("adaptive-geometry").checked&&el("tool").value==="0";invalidStroke=false;lockedTools();streaming=connection.paired&&connection.editor;streamGeneration=connection.generation;streamPreview();canvas.setPointerCapture(active);tools();updateEditControls();renderer.request();
  });
  canvas.addEventListener("pointermove",e=>{
    if(e.pointerId!==active||saving||failed||finishingStroke)return;
    const events=e.getCoalescedEvents?.()??[];for(const item of events.length?events:[e])queue.push(bounded(pos(item)));
    flush();
  });
  // A second durable transaction replaces only the presentation of committed ink.
  // The original remains in the same journal; grouped undo restores it.
  async function recognizeCommitted(target){
    if(editingBlocked())return false;
    try{
      const replacement=bridge.recognize(target);if(!replacement)return false;
      const before=bridge.objectState(target);if(!before?.visible)return false;
      const hidden=bridge.prepareMasked(target,{...before,visible:false},1);
      const group=crypto.randomUUID(),newTarget=opId(replacement);
      const initial={visible:false,dx:0,dy:0,scale:1,rotation:0,layer:0};
      const entries=[
        {target,before,after:{...before,visible:false},mask:1,segment:0,operation:opId(hidden),predecessors:[{operation:new ArrayBuffer(16),mask:1}],group,page:currentPage},
        {target:newTarget,before:initial,after:{...initial,visible:true},mask:1,segment:0,operation:new ArrayBuffer(16),predecessors:[],group,page:currentPage}
      ];
      const nextHistory={undo:trimHistory([...history.undo,...entries]),redo:[]},merged=mergeHistory(nextHistory);
      await persistBatch(db,[replacement,hidden],merged);
      bridge.confirmEdit();bridge.restore(replacement);acceptHistory(nextHistory,merged);
      recordPacket(replacement);recordPacket(hidden);
      return true;
    }catch(error){bridge.abortEdit();report("Исходный штрих сохранён; преобразование: "+error.message);return false;}
  }
  async function save(){
    if(active===null||saving||invalidStroke||finishingStroke)return;
    const strokeEnded=performance.now();
    finishingStroke=true;
    try{await waitForLocalWrite(writeWaiters,()=>!importing);}finally{finishingStroke=false;}
    if(active===null||saving||invalidStroke)return;
    if(editingBlocked()){cancel();return;}
    if(!flush())return;
    saving=true;failed=false;tools();report("Сохранение…");
    try{
      const packet=bridge.prepare(active,Number(el("smooth").value));
      const target=opId(packet),before={visible:false,dx:0,dy:0,scale:1,rotation:0,layer:0};
      const nextHistory={undo:trimHistory([...history.undo,{target,before,after:{...before,visible:true},mask:1,segment:0,operation:new ArrayBuffer(16),predecessors:[],page:currentPage}]),redo:[]};
      const merged=mergeHistory(nextHistory);await persist(db,packet,merged);bridge.confirm();acceptHistory(nextHistory,merged);streaming=false;recordPacket(packet);active=null;if(smartWriting&&el("tool").value==="0"){if(!handwriting)handwriting={automatic:true,page:currentPage,pending:[],groups:[],ink:[],features:[]};}if(handwriting?.page===currentPage&&el("tool").value==="0"){handwriting.pending.push(target);if(handwriting.automatic){
        handwriting.ended=strokeEnded;
        const alphabet=el("handwriting-alphabet").value;
        if(handwriting.gap)smartCadence.set(alphabet,bridge.handwritingDelay(handwriting.gap,smartCadence.get(alphabet)??0,alphabet!=="0"));
        handwriting.delay=smartCadence.get(alphabet)??bridge.handwritingDelay(0,0,alphabet!=="0");
        handwriting.gap=0;
        scheduleSmartWriting();
      }}const recognized=recognizeGesture&&await recognizeCommitted(target);renderer.invalidate();if(renderer.resizePending)resizeBoard();else fitIfIdle();lockedTools();void connection.pump().catch(()=>connection.interrupt());report(recognized?"Фигура распознана · отмена вернёт исходный штрих":boardId?(connection.paired?"Сохранено · отправка":"Сохранено локально · нет связи"):"Сохранено локально");
    }catch(error){bridge.abort();failed=true;report("Не сохранено: "+error.message);}
    finally{saving=false;tools();updateEditControls();notifyWrites();}
  }
  canvas.addEventListener("pointerup",e=>{if(e.pointerId===active&&!saving&&!failed){queue.push(bounded(pos(e)));void save();}});
  function cancel(){
    if(active===null||saving||finishingStroke)return;
    if(streaming){const packet=bridge.cancelPreview();if(packet)connection.sendPreview(packet);streaming=false;}
    queue=[];bridge.abort();bridge.cancel(active);active=null;if(handwriting?.automatic&&handwriting.pending.length)scheduleSmartWriting();if(renderer.resizePending)resizeBoard();lockedTools();invalidStroke=false;failed=false;renderer.request();tools();updateEditControls();report("Штрих отменён");
  }
  canvas.addEventListener("pointercancel",e=>{if(e.pointerId===active)cancel();});
  canvas.addEventListener("lostpointercapture",e=>{if(e.pointerId===active&&!saving&&!failed)cancel();});
  el("retry").onclick=()=>void save();el("cancel").onclick=cancel;
  el("zoom").onchange=()=>{if(active!==null||erasing||drag||panPointer)return;renderer.zoom=Number(el("zoom").value);renderer.resize();};
  const applyResourceProfile=()=>{const low=el("low").checked,budget=bridge.configureResources(low);renderer.renderFps=budget.renderFps;connection.setResourceBudget(budget);renderer.request();};
  applyResourceProfile();
  el("low").onchange=()=>{applyResourceProfile();report(el("low").checked?"Экономия энергии включена":"Обычный режим энергии");};
  // Restore explicit writing mode only on the originating device, after
  // the existing editor readiness barrier has been satisfied.
  let restoreSmart=false;
  try{restoreSmart=sessionStorage.getItem(smartPreference)==="1";}catch{}
  if(restoreSmart){
    const restore=()=>{if(editingBlocked()||pageBusy())return;observer.disconnect();const previous=status.textContent;el("smart-writing").click();report(previous);};
    const observer=new MutationObserver(restore);
    observer.observe(el("smart-writing"),{attributes:true,attributeFilter:["disabled"]});
    restore();
  }
  // Only an explicitly connected room may wake; a local board or manual pause stays offline.
  const refreshNetwork=()=>connection.setOnline(navigator.onLine!==false);
  window.addEventListener("online",refreshNetwork);
  window.addEventListener("offline",refreshNetwork);
  window.addEventListener("pageshow",()=>{refreshNetwork();connection.wake();});
  document.addEventListener("visibilitychange",()=>{if(!document.hidden){refreshNetwork();connection.wake();}});
  refreshNetwork();
  function waitForJoinNetwork(signal){
    if(signal.aborted||navigator.onLine!==false)return Promise.resolve();
    return new Promise(resolve=>{
      const done=()=>{
        window.removeEventListener("online",online);
        signal.removeEventListener("abort",done);
        resolve();
      };
      const online=()=>{if(navigator.onLine!==false)done();};
      window.addEventListener("online",online);
      signal.addEventListener("abort",done,{once:true});
    });
  }
  if(boardId&&fragment){
    const attempt=initialJoin=new AbortController();
    const waiting=navigator.onLine===false;
    let waitExpired=false;
    const timeout=waiting?setTimeout(()=>{waitExpired=true;attempt.abort();},120000):null;
    try{
      if(waiting){
        el("network-status").textContent="Нет сети · подключение по приглашению продолжится после восстановления связи";
        await waitForJoinNetwork(attempt.signal);
      }
      clearTimeout(timeout);
      if(!attempt.signal.aborted){
        // If the request reaches the host but its reply is lost, recover via
        // the scoped cookie. Waiting offline never enables this recovery.
        remember(true);
        const token=await transportToken("join",fragment,attempt.signal);
        if(!attempt.signal.aborted){connection.connect(token,{preserveRole:true});remember();}
      }else if(waitExpired){
        remember(false);
        el("network-status").textContent="Связь не восстановилась · нужно новое приглашение";
      }
    }catch(error){
      if(!attempt.signal.aborted){
        // A claim may have succeeded before its response or socket was interrupted.
        // Recover via the scoped cookie rather than sending the invitation again.
        remember(true);
        try{connection.recoverConnection();}catch{el("network-status").textContent=error.message;}
      }
    }finally{
      clearTimeout(timeout);
      if(initialJoin===attempt)initialJoin=null;
    }
  }else if(boardId&&autoReconnect){
    try{connection.recoverConnection();remember();}
    catch(error){el("network-status").textContent=error.message;}
  }else if(boardId&&conflicted){
    showConflictActions();
    el("network-status").textContent="Конфликт преобразования · локальные данные сохранены";
    el("reconnect-now").hidden=false;
  }else if(fragment){try{joinRoom(fragment);}catch(error){el("network-status").textContent=error.message;}}
  window.addEventListener("beforeunload",e=>{if(active!==null||erasing||saving){e.preventDefault();e.returnValue="";}});
}catch(error){report("Ошибка запуска: "+error.message);}
