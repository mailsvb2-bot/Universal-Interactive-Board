// Durable delivery from the existing local document store, with bounded in-flight packets.
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
const id=packet=>hex(new Uint8Array(packet,18,16));
export class RoomConnection {
  constructor({packets,receive,preview,resetPreviews,report}) {
    this.packets=packets;this.receive=receive;this.preview=preview;this.resetPreviews=resetPreviews;this.report=report;
    this.ws=null;this.paired=false;this.editor=false;this.pending=new Map();this.confirmed=new Set();this.chain=Promise.resolve();
    this.timer=null;this.pumping=false;
  }
  connect(token){
    this.close();
    if(location.protocol!=="https:"||! /^[0-9a-f]{64}$/.test(token))throw new Error("Нужен HTTPS и одноразовое приглашение");
    const ws=new WebSocket("wss://"+location.host+"/room");ws.binaryType="arraybuffer";this.ws=ws;
    ws.onopen=()=>ws.send(token);
    ws.onmessage=e=>{this.chain=this.chain.then(async()=>{
      if(this.ws!==ws)return;
      if(e.data==="paired-editor"||e.data==="paired-viewer"){this.paired=true;this.editor=e.data==="paired-editor";this.report("Подключено");await this.pump();ws.send("replay");this.timer=setInterval(()=>{if(this.ws===ws&&this.paired&&ws.bufferedAmount<300000){ws.send("replay");void this.pump().catch(()=>this.close());}},100);return;}
      if(e.data==="replay-end")return;
      if(!(e.data instanceof ArrayBuffer))throw new Error("Protocol");
      const data=e.data,view=new DataView(data);
      if(view.getUint8(0)!==1)throw new Error("Version");
      if(view.getUint8(1)===2){if(data.byteLength!==34)throw new Error("ACK");const key=id(data);if(this.pending.delete(key))this.confirmed.add(key);await this.pump();return;}
      if([3,4,5].includes(view.getUint8(1))){this.preview(data);return;}
      if(view.getUint8(1)!==1)throw new Error("Packet");
      await this.receive(data);
      this.confirmed.add(id(data));
      const ack=new Uint8Array(34);ack.set(new Uint8Array(data,0,34));ack[1]=2;
      if(this.ws===ws&&this.paired)ws.send(ack);
    }).catch(error=>{this.report("Ошибка синхронизации: "+error.message);this.close();});};
    ws.onerror=()=>this.report("Ошибка защищённого соединения");
    ws.onclose=()=>{if(this.ws===ws){this.close();this.report("Отключено. Данные сохранены локально; нужно новое приглашение.");}};
  }
  sendPreview(packet){const ws=this.ws;if(!this.paired||!this.editor||!ws||ws.readyState!==WebSocket.OPEN||ws.bufferedAmount>300000)return false;ws.send(packet);return true;}
  async pump(){
    const ws=this.ws;if(!this.paired||!this.editor||!ws||ws.readyState!==WebSocket.OPEN)return;
    if(this.pumping)return;this.pumping=true;
    try{for(const packet of await this.packets()){
      if(this.ws!==ws||!this.paired)return;
      const key=id(packet);
      if(this.confirmed.has(key)||this.pending.has(key))continue;
      if(this.pending.size>=16||ws.bufferedAmount>300000)break;
      this.pending.set(key,packet);ws.send(packet);
    }}finally{this.pumping=false;}
  }
  close(){
    this.resetPreviews?.();
    clearInterval(this.timer);this.timer=null;this.paired=false;this.editor=false;this.pending.clear();this.confirmed.clear();
    const ws=this.ws;this.ws=null;if(ws)ws.close();
  }
}
