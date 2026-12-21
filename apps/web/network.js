// Canonical durable packets are replayed from IndexedDB after every reconnect.
// Continuation credentials exist only in this connection object, never in URLs or storage.
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
const id=packet=>hex(new Uint8Array(packet,18,16));
const MAX_RETRIES=40;
export const ROOM_PROTOCOL="uib-room-ink-v1";
export async function waitForLocalWrite(waiters,ready,signal){
  for(;;){
    signal?.throwIfAborted();
    if(ready())return;
    await new Promise((resolve,reject)=>{
      const release=()=>{waiters.delete(wake);signal?.removeEventListener("abort",cancel);};
      const wake=()=>{release();resolve();};
      const cancel=()=>{release();reject(signal?.reason);};
      waiters.add(wake);
      signal?.addEventListener("abort",cancel,{once:true});
    });
  }
}
export class RoomConnection {
  constructor({packets,receive,receiveBatch,preview,resetPreviews,report,recover,onRole,onSync,onProgress,onConflict, socketFactory, endpoint, schedule, unschedule}){
    Object.assign(this,{packets,receive,receiveBatch,preview,resetPreviews,report,recover,onRole,onSync,onProgress,onConflict});
    this.socketFactory=socketFactory??((url,protocol)=>new WebSocket(url,protocol));
    this.endpoint=endpoint??(()=>location.protocol==="https:"?"wss://"+location.host+"/room":null);
    this.schedule=schedule??((fn,ms)=>globalThis.setTimeout(fn,ms));this.unschedule=unschedule??(id=>globalThis.clearTimeout(id));
    this.ws=null;this.receiveController=null;this.paired=false;this.editor=false;this.role=null;
    this.pending=new Map();this.confirmed=new Set();this.chain=Promise.resolve();this.cursor=0;
    this.timer=null;this.retryTimer=null;this.handshakeTimer=null;this.resume=null;this.unsentGrant=null;
    this.generation=0;this.recovering=null;this.retryIdentity=null;this.retries=0;this.pumping=null;this.replayPending=false;
    this.stopped=true;this.wanted=false;this.online=true;this.low=false;this.replayPackets=16;this.synchronizing=false;
    this.replayDeadline=0;this.ackDeadline=0;this.idlePolls=0;this.replayReceived=false;this.replayWake=false;this.initialDeadline=0;this.initialStarted=0;this.replayCaughtUp=false;this.initialInboundDone=false;this.inbound=[];this.verifying=false;this.serverReady=false;this.verifyDeadline=0;
  }
  connect(token,{preserveRole=false}={}){
    if(!this.endpoint()||! /^(?:resume:)?[0-9a-f]{64}$/.test(token))throw new Error("Нужен HTTPS и одноразовое приглашение");
    const role=this.role;
    this.close({leave:!preserveRole});
    if(preserveRole)this.role=role;
    this.wanted=true;this.stopped=false;this.retries=0;this.initialStarted=Date.now();
    this.unsentGrant=token;
    if(this.online)this.open(token);else this.report("Нет сети · подключение продолжится после восстановления сети");
  }
  recoverConnection(){
    if(!this.endpoint()||(!this.unsentGrant&&!this.resume&&!this.recover))throw new Error("Нет сохранённого подключения");
    // A mobile browser can defer the timer while its socket still looks paired.
    // Reuse the foreground deadline check without closing a progressing sync.
    if(this.paired){this.wake();return;}
    // Both reconnect controls feed this owner. Do not abandon an active
    // grant or close a socket that may already be redeeming that grant.
    if(this.wanted&&!this.stopped&&(this.retryTimer!==null||this.recovering!==null||
      (this.ws&&this.ws.readyState<2)||(!this.online&&this.unsentGrant)))return;
    const resume=this.resume,unsentGrant=this.unsentGrant;
    this.pause();this.resume=resume;this.unsentGrant=unsentGrant;this.wanted=true;this.stopped=false;this.retries=0;this.initialStarted=Date.now();this.reconnect();
  }
  // Browser lifecycle events feed the existing session owner; never create a second socket path.
  setOnline(online){
    const changed=this.online!==online;this.online=online;
    if(!changed||!this.wanted)return;
    if(!online){
      this.unschedule(this.retryTimer);this.retryTimer=null;this.retryIdentity=null;
      const ws=this.ws;
      ++this.generation;this.detach();
      if(ws)ws.close();
      this.report("Нет сети · локальные данные сохранены");
      return;
    }
    this.wake();
  }
  wake(){
    if(!this.wanted||!this.online||(!this.unsentGrant&&!this.resume&&!this.recover))return;
    const now=Date.now();
    if(this.ws){
      if(this.ws.readyState>=2||(this.replayDeadline&&now>=this.replayDeadline)||(this.ackDeadline&&now>=this.ackDeadline)||(this.verifyDeadline&&now>=this.verifyDeadline)||(this.initialDeadline&&now>=this.initialDeadline)){
        const ws=this.ws;++this.generation;this.detach();ws.close();
      }else return;
    }
    if(this.recovering!==null)return;
    this.unschedule(this.retryTimer);this.retryTimer=null;this.retryIdentity=null;
    this.stopped=false;this.retries=0;this.initialStarted=Date.now();this.reconnect();
  }
  pause(){
    const role=this.role;
    this.close({leave:false});
    this.role=role;
  }
  open(auth){
    const url=this.endpoint();
    if(!url){this.close();return;}
    const generation=++this.generation;
    this.unsentGrant=auth;
    let ws;
    try{ws=this.socketFactory(url,ROOM_PROTOCOL);}catch(error){
      this.report("Ошибка защищённого соединения: "+error.message);
      this.reconnect();return;
    }
    this.ws=ws;this.receiveController=new AbortController();ws.binaryType="arraybuffer";
    this.handshakeTimer=this.schedule(()=>{if(this.ws===ws&&!this.paired)ws.close();},15000);
    ws.onopen=()=>{
      if(this.ws!==ws||this.unsentGrant!==auth)return;
      // Preserve a grant only before its first send. Even a failed
      // handshake may have consumed it once sent.
      this.unsentGrant=null;
      try{ws.send(auth);}catch{ws.close();}
    };
    ws.onmessage=e=>{
      this.chain=this.chain.then(async()=>{
        if(this.ws!==ws||this.generation!==generation)return;
        await this.message(ws,e.data,generation);
      }).catch(error=>{
        if(this.ws!==ws||this.generation!==generation)return;
        this.report("Ошибка синхронизации: "+error.message);
        ws.close();
      });
    };
    ws.onerror=()=>{if(this.ws===ws)this.report("Ошибка защищённого соединения");};
    ws.onclose=()=>{
      if(this.ws!==ws)return;
      this.detach();
      this.reconnect();
    };
  }
  reconnect(){
    if(this.stopped||!this.online||this.retryTimer!==null||this.recovering!==null)return;
    if((!this.unsentGrant&&!this.resume&&!this.recover)||this.retries>=MAX_RETRIES||(this.initialStarted&&Date.now()-this.initialStarted>=45000)){
      this.stopped=true;this.report("Связь потеряна. Локальные данные сохранены.");return;
    }
    const generation=this.generation,attempt=++this.retries;
    const delay=Math.min(15000,250*2**Math.min(attempt-1,10));
    this.report("Восстановление связи… Локальные данные сохранены.");
    const identity={};this.retryIdentity=identity;
    this.retryTimer=this.schedule(async()=>{
      if(this.retryIdentity!==identity)return;
      this.retryTimer=null;this.retryIdentity=null;
      if(this.stopped||!this.online||generation!==this.generation)return;
      const recovery=new AbortController();
      this.recovering=recovery;
      try{
        const recovered=this.unsentGrant??((!this.resume||attempt>1)?await this.recover?.(recovery.signal):null);
        if(this.stopped||generation!==this.generation)return;
        const auth=recovered??(this.resume?"resume:"+this.resume:null);
        if(!auth){this.wanted=false;this.stopped=true;this.report("Нужно новое приглашение.");return;}
        this.recovering=null;
        this.open(auth);
      }catch(error){
        if(this.stopped||generation!==this.generation)return;
        if([401,403,404].includes(error.status)){this.wanted=false;this.stopped=true;this.report("Доступ к доске завершён. Локальные данные сохранены.");return;}
        this.recovering=null;this.reconnect();
      }finally{if(this.recovering===recovery)this.recovering=null;}
    },delay);
  }
  interrupt(){this.ws?.close();}
  progress(){this.onProgress?.({paired:this.paired,synchronizing:this.synchronizing,caughtUp:this.replayCaughtUp&&this.serverReady,pending:this.pending.size,cursor:this.cursor,editor:this.editor});}
  async message(ws,data,generation){
    if(typeof data==="string"&&/^resume:[0-9a-f]{64}$/.test(data)){
      this.resume=data.slice(7);return;
    }
    if(data==="paired-editor"||data==="paired-viewer"){
      this.unschedule(this.handshakeTimer);this.handshakeTimer=null;
      this.paired=true;this.editor=data==="paired-editor";this.role=this.editor?"editor":"viewer";
      this.synchronizing=true;this.initialStarted ||= Date.now();this.initialDeadline=this.initialStarted+45000;this.onSync?.(true);this.report("Восстановление доски…");this.onRole?.(this.role);
      if(this.ws===ws){this.requestReplay();this.tick(generation);}
      return;
    }
    if(!this.paired)throw new Error("No grant");
    if(typeof data==="string"&&/^ink-conflict:[0-9a-f]{32}$/.test(data)){
      const key=data.slice(13),packet=this.pending.get(key);
      if(!packet||new Uint8Array(packet)[1]!==11)throw new Error("Unexpected ink conflict");
      // A conflict is not an ACK. Keep the durable local journal unchanged.
      // Suspend automatic retries, including lifecycle wake-ups. An explicit
      // reconnect can still retry after reconciliation.
      this.wanted=false;this.stopped=true;
      // Fence already queued messages now; the browser close event can arrive later.
      ++this.generation;this.detach();ws.close();
      this.onConflict?.();
      this.report("Конфликт преобразования · локальные данные сохранены");return;
    }
    if(data==="changed"){
      this.serverReady=false;this.replayCaughtUp=false;this.replayWake=true;this.idlePolls=0;this.progress();this.requestReplay();return;
    }
    if(data==="ready"||data==="not-ready"){
      if(!this.verifying)throw new Error("Unexpected readiness response");
      this.verifying=false;this.verifyDeadline=0;
      this.serverReady=data==="ready"&&this.replayCaughtUp&&!this.replayWake;
      if(!this.serverReady){
        const changed=this.replayWake;
        this.replayCaughtUp=false;this.progress();
        if(changed)this.requestReplay();
        // A server publication barrier can be waiting on another peer.
        // Retry through the existing bounded timer, not a tight request loop.
        return;
      }
      if(this.synchronizing&&!this.pending.size){
        const length=this.editor?(await this.packets()).length:0;
        if(this.ws!==ws||this.generation!==generation)return;
        if(this.serverReady&&!this.pending.size&&this.cursor>=length){
          this.synchronizing=false;this.initialStarted=0;this.initialDeadline=0;this.retries=0;this.onSync?.(false);this.report("Подключено");
        }
      }
      this.progress();return;
    }
    if(data==="replay-end"){
      await this.flushInbound(ws,generation);
      if(this.ws!==ws||this.generation!==generation)return;
      this.replayPending=false;this.replayDeadline=0;
      this.idlePolls=this.replayReceived?0:Math.min(4,this.idlePolls+1);
      this.replayCaughtUp=!this.replayWake&&!this.replayReceived;
      if(this.replayCaughtUp)this.initialInboundDone=true;
      // Only upload local records after discovering what the host already has.
      await this.pump();
      if(this.ws!==ws||this.generation!==generation)return;
      if(!this.replayCaughtUp)this.requestReplay();
      else if(!this.pending.size){
        const length=this.editor?(await this.packets()).length:0;
        if(this.ws!==ws||this.generation!==generation)return;
        if(this.replayCaughtUp&&!this.pending.size&&this.cursor>=length)this.verifyReady();
      }
      this.progress();return;
    }
    if(!(data instanceof ArrayBuffer)||data.byteLength<18)throw new Error("Protocol");
    const view=new DataView(data);
    if(view.getUint8(0)!==1)throw new Error("Version");
    const kind=view.getUint8(1);
    if(kind===2){
      if(data.byteLength!==34)throw new Error("ACK");
      const key=id(data);
      if(this.pending.delete(key)){this.confirmed.add(key);this.ackDeadline=this.pending.size?Date.now()+15000:0;}
      await this.pump();
      if(this.ws!==ws||this.generation!==generation)return;
      this.progress();
      if(this.synchronizing&&!this.pending.size)this.requestReplay();
      return;
    }
    // Historical recovery must never create a transient drawing animation.
    if((kind>=3&&kind<=5)||kind===9){if(!this.synchronizing)this.preview(data);return;}
    if(kind!==1&&kind!==6&&kind!==7&&kind!==8&&kind!==10&&kind!==11)throw new Error("Packet");
    this.serverReady=false;this.replayCaughtUp=false;this.replayReceived=true;this.progress();
    if(this.synchronizing){this.initialStarted=Date.now();this.initialDeadline=this.initialStarted+45000;}
    this.inbound.push(data);
    // The host sends bounded batches with replay-end. ACK only after the
    // complete batch has been validated and durably persisted.
    if(!this.receiveBatch||this.inbound.length>=16||!this.replayPending)await this.flushInbound(ws,generation);
  }
  async flushInbound(ws,generation){
    if(!this.inbound.length||this.ws!==ws||this.generation!==generation)return;
    const signal=this.receiveController.signal;
    const batch=this.inbound.splice(0),current=()=>this.ws===ws&&this.generation===generation&&!signal.aborted;
    if(this.receiveBatch)await this.receiveBatch(batch,current,signal);
    else for(const packet of batch)await this.receive(packet,current);
    if(!current())return;
    for(const packet of batch){
      this.confirmed.add(id(packet));
      const ack=new Uint8Array(34);ack.set(new Uint8Array(packet,0,34));ack[1]=2;ws.send(ack);
    }
    this.progress();
  }
  verifyReady(){
    if(this.verifying||!this.paired||!this.ws||this.replayPending)return;
    this.verifying=true;this.verifyDeadline=Date.now()+15000;this.ws.send("replay-ready");
  }
  requestReplay(){
    if(!this.paired||this.replayPending||this.verifying||!this.ws||this.ws.bufferedAmount>300000)return;
    this.replayPending=true;this.replayReceived=false;this.replayWake=false;this.replayDeadline=Date.now()+15000;
    this.ws.send("replay");
  }
  tick(generation){
    this.timer=this.schedule(()=>{
      this.timer=null;
      if(!this.paired||generation!==this.generation)return;
      const now=Date.now();
      if(this.synchronizing&&this.initialDeadline&&now>=this.initialDeadline){this.stopped=true;this.report("Восстановление не завершено. Повторите подключение.");this.interrupt();return;}
      if((this.replayDeadline&&now>=this.replayDeadline)||(this.ackDeadline&&now>=this.ackDeadline)||(this.verifyDeadline&&now>=this.verifyDeadline)){
        this.report("Синхронизация не подтверждена. Восстанавливаем связь…");this.interrupt();return;
      }
      const ws=this.ws;
      try{this.requestReplay();void this.pump().catch(()=>{if(this.ws===ws&&this.generation===generation)ws?.close();});}
      catch{this.interrupt();return;}
      this.tick(generation);
    },this.low?1000:Math.min(1000,100*2**this.idlePolls));
  }
  setResourceBudget(budget){if(!Number.isInteger(budget.replayPackets)||budget.replayPackets<1||budget.replayPackets>64)throw new Error("Invalid resource budget");this.replayPackets=budget.replayPackets;this.low=budget.renderFps<60;}
  sendPreview(packet){
    const ws=this.ws;
    if(!this.paired||!this.editor||!ws||ws.readyState!==1||ws.bufferedAmount>300000)return false;
    try{ws.send(packet);return true;}catch{this.interrupt();return false;}
  }
  async pump(){
    const ws=this.ws;
    if(!this.paired||!this.editor||!ws||ws.readyState!==1||!this.initialInboundDone)return;
    if(this.pumping===ws)return;
    this.pumping=ws;
    try{
      const packets=await this.packets();
      while(this.cursor<packets.length){
        if(this.ws!==ws||!this.paired)return;
        const packet=packets[this.cursor],key=id(packet);
        if(this.confirmed.has(key)||this.pending.has(key)){this.cursor++;continue;}
        if(this.pending.size>=this.replayPackets||ws.bufferedAmount>300000)break;
        if(!this.pending.size)this.ackDeadline=Date.now()+15000;
        this.serverReady=false;this.pending.set(key,packet);ws.send(packet);this.cursor++;
      }
    }finally{if(this.pumping===ws){this.pumping=null;this.progress();}}
  }
  detach(){
    this.receiveController?.abort();this.receiveController=null;
    this.unschedule(this.timer);this.timer=null;
    this.unschedule(this.handshakeTimer);this.handshakeTimer=null;
    this.recovering?.abort();this.recovering=null;this.ws=null;this.paired=false;this.editor=false;this.replayPending=false;this.synchronizing=false;this.replayCaughtUp=false;this.initialInboundDone=false;this.inbound=[];this.verifying=false;this.serverReady=false;this.verifyDeadline=0;
    this.pending.clear();this.confirmed.clear();this.cursor=0;this.pumping=null;this.chain=Promise.resolve();
    // This deadline belongs to the old socket; the next handshake still
    // has its own timer and respects the overall initialStarted budget.
    this.initialDeadline=0;
    this.replayDeadline=0;this.ackDeadline=0;this.idlePolls=0;this.replayReceived=false;this.replayWake=false;this.resetPreviews?.();this.progress();
  }
  close({leave=true}={}){
    this.wanted=false;this.stopped=true;this.resume=null;this.unsentGrant=null;this.role=null;this.initialStarted=0;this.initialDeadline=0;++this.generation;
    this.unschedule(this.retryTimer);this.retryTimer=null;this.retryIdentity=null;
    const ws=this.ws;
    if(leave&&ws&&this.paired&&ws.readyState===1){try{ws.send("leave");}catch{}}
    this.detach();if(ws)ws.close();
  }
}
