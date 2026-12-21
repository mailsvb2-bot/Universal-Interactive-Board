// Wire projection only; Rust owns validation, ordering and persistence.
export function decodeText(packet){
  const v=new DataView(packet);
  if(v.byteLength!==8337||v.getUint8(0)!==1||v.getUint8(1)!==10)throw new Error("Text packet");
  const len=v.getUint32(99,true);
  if(len>8192)throw new Error("Text length");
  const style=v.getUint8(8295);
  const ink=style===1||style===2?{rgba:v.getUint32(8296),width:v.getFloat64(8300,true),...(style===2?{penWidth:v.getFloat64(8308,true)}:{})}:null;
  return {ink,operation:packet.slice(18,34),object:packet.slice(34,50),page:packet.slice(50,66),visible:v.getUint8(74)===1,x:v.getFloat64(75,true),y:v.getFloat64(83,true),size:v.getFloat64(91,true),text:new TextDecoder("utf-8",{fatal:true}).decode(new Uint8Array(packet,103,len))};
}
export class BoardBridge {
  constructor(wasm,module=null){this.w=wasm;this.module=module;}
  async emptyReplica(){if(!this.module)throw new Error("WASM module unavailable");return new BoardBridge((await WebAssembly.instantiate(this.module,{})).exports,this.module);}
  configureResources(low){if(this.w.configure_resources(low?1:0)!==0)throw new Error("Resource profile rejected");return {renderFps:this.w.resource_render_fps(),replayPackets:this.w.resource_replay_packets()};}
  static async load(){
    const response=await fetch("./uib_web.wasm");
    if(!response.ok)throw new Error("WASM unavailable");
    const {instance,module}=WebAssembly.instantiateStreaming&&response.headers.get("content-type")?.split(";")[0]==="application/wasm"
      ?await WebAssembly.instantiateStreaming(response,{})
      :await WebAssembly.instantiate(await response.arrayBuffer(),{});
    return new BoardBridge(instance.exports,module);
  }
  write(bytes){
    const ptr=this.w.buffer(bytes.byteLength);
    if(!ptr)throw new Error("Buffer capacity");
    new Uint8Array(this.w.memory.buffer,ptr,bytes.byteLength).set(new Uint8Array(bytes));
  }
  read(length){
    if(length<=0)throw new Error("Invalid packet");
    return new Uint8Array(this.w.memory.buffer,this.w.data_ptr(),length).slice().buffer;
  }
  validate(packet){this.write(packet);if(this.w.validate_packet()!==0)throw new Error("Invalid remote stroke");}
  restore(packet){this.write(packet);if(this.w.restore()!==0)throw new Error("Invalid stored stroke");}
  pages(){
    const bytes=this.read(this.w.list_pages()),v=new DataView(bytes),pages=[];
    for(let i=0;i<bytes.byteLength;){
      const id=v.getBigUint64(i,true)+(v.getBigUint64(i+8,true)<<64n);
      const order=v.getInt32(i+16,true),length=v.getUint8(i+20);i+=21;
      if(i+length>bytes.byteLength)throw new Error("Invalid page directory");
      const name=new TextDecoder("utf-8",{fatal:true}).decode(new Uint8Array(bytes,i,length));i+=length;
      pages.push({id:id.toString(16),order,name});
    }
    return pages;
  }
  selectPage(id){
    const value=BigInt("0x"+id);
    return this.w.select_page(value>>64n,BigInt.asUintN(64,value))===0;
  }
  preparePage(page,order,name,visible=true){
    const value=BigInt("0x"+page),id=crypto.getRandomValues(new BigUint64Array(2));
    this.write(new TextEncoder().encode(name).buffer);
    return this.read(this.w.prepare_page(id[0],id[1],value>>64n,BigInt.asUintN(64,value),order,visible?1:0));
  }
  selectObject(x,y,radius){const n=this.w.select_object(x,y,radius);return n===0?null:this.read(n);}
  objectState(target){const v=new DataView(target);const n=this.w.object_state(v.getBigUint64(8,true),v.getBigUint64(0,true));if(n===0)return null;const p=new DataView(this.read(n));return {visible:p.getUint8(0)===1,dx:p.getFloat64(1,true),dy:p.getFloat64(9,true),scale:p.getFloat64(17,true),rotation:p.getFloat64(25,true),layer:p.getInt32(33,true)};}
  prepareEdit(target,visible,dx,dy){const id=crypto.getRandomValues(new BigUint64Array(2)),v=new DataView(target);return this.read(this.w.prepare_edit(id[0],id[1],v.getBigUint64(8,true),v.getBigUint64(0,true),visible?1:0,dx,dy));}
  renderObject(target,dx=0,dy=0){const v=new DataView(target);const n=this.w.render_object(v.getBigUint64(8,true),v.getBigUint64(0,true),dx,dy);return n===0?null:this.read(n);}
  prepareTransform(target,state){const id=crypto.getRandomValues(new BigUint64Array(2)),v=new DataView(target);return this.read(this.w.prepare_transform(id[0],id[1],v.getBigUint64(8,true),v.getBigUint64(0,true),state.visible?1:0,state.dx,state.dy,state.scale??1,state.rotation??0,state.layer??0));}
  selectSegment(x,y,radius){const n=this.w.select_segment(x,y,radius);if(!n)return null;const p=this.read(n);return {target:p.slice(0,16),segment:new DataView(p).getUint32(16,true)};}
  segmentVisible(target,segment){const v=new DataView(target);return this.w.segment_visible(v.getBigUint64(8,true),v.getBigUint64(0,true),segment)===1;}
  prepareGuardedHistory(target,state,mask,segment,source){const id=crypto.getRandomValues(new BigUint64Array(2)),v=new DataView(target),o=new DataView(source);return this.read(this.w.prepare_guarded_history(id[0],id[1],v.getBigUint64(8,true),v.getBigUint64(0,true),state.visible?1:0,state.dx,state.dy,state.scale??1,state.rotation??0,state.layer??0,mask,segment,o.getBigUint64(8,true),o.getBigUint64(0,true)));}
  prepareMasked(target,state,mask,segment=0){const id=crypto.getRandomValues(new BigUint64Array(2)),v=new DataView(target);return this.read(this.w.prepare_masked_edit(id[0],id[1],v.getBigUint64(8,true),v.getBigUint64(0,true),state.visible?1:0,state.dx,state.dy,state.scale??1,state.rotation??0,state.layer??0,mask,segment));}
  renderFragment(target,dx,dy,index){const v=new DataView(target);const n=this.w.render_fragment(v.getBigUint64(8,true),v.getBigUint64(0,true),dx,dy,index);return n===0?null:this.read(n);}
  ownedFields(target,operation,mask,segment){const t=new DataView(target),o=new DataView(operation);return this.w.owned_fields(t.getBigUint64(8,true),t.getBigUint64(0,true),o.getBigUint64(8,true),o.getBigUint64(0,true),mask,segment);}
  sweepEraser(points,radius){
    const data=new ArrayBuffer(points.length*16),v=new DataView(data);
    points.forEach((p,i)=>{v.setFloat64(i*16,p.x,true);v.setFloat64(i*16+8,p.y,true);});
    this.write(data);const n=this.w.sweep_eraser(radius);
    if(n<0)throw new Error("Превышен бюджет ластика");
    const hits=[];if(n){const data=this.read(n),v=new DataView(data);for(let i=0;i<n;i+=20)hits.push({target:data.slice(i,i+16),segment:v.getUint32(i+16,true)});}
    return hits;
  }
  prepareHide(targets){
    if(!targets.length||targets.length>512)throw new Error("Недопустимое число штрихов");
    const bytes=new Uint8Array(targets.length*32);
    targets.forEach((target,i)=>{bytes.set(new Uint8Array(target),i*32);bytes.set(crypto.getRandomValues(new Uint8Array(16)),i*32+16);});
    this.write(bytes.buffer);
    return this.decodeBatch(this.w.prepare_hide(),targets.length);
  }
  prepareReplacementVisibility(target,source){
    const bytes=new Uint8Array(64);
    bytes.set(new Uint8Array(target),0);bytes.set(new Uint8Array(source),16);
    bytes.set(crypto.getRandomValues(new Uint8Array(32)),32);
    this.write(bytes.buffer);return this.read(this.w.prepare_replacement_visibility());
  }
  prepareInkReplacement(packets){
    const data=new ArrayBuffer(packets.reduce((n,p)=>n+4+p.byteLength,0)),v=new DataView(data),bytes=new Uint8Array(data);
    let offset=0;
    for(const packet of packets){v.setUint32(offset,packet.byteLength,true);offset+=4;bytes.set(new Uint8Array(packet),offset);offset+=packet.byteLength;}
    this.write(data);return this.read(this.w.prepare_ink_replacement());
  }
  prepareClear(){return this.prepareBatch(this.w.clear_target_count(),()=>this.w.prepare_clear());}
  prepareEraser(count){return this.prepareBatch(count,()=>this.w.prepare_eraser());}
  prepareBatch(count,prepare){
    if(!count)return [];
    const ids=new Uint8Array(count*16);
    for(let i=0;i<ids.length;i+=65536)crypto.getRandomValues(ids.subarray(i,i+65536));
    this.write(ids.buffer);
    return this.decodeBatch(prepare(),count);
  }
  decodeBatch(length,count){
    const data=this.read(length),v=new DataView(data),packets=[];
    for(let offset=0;offset<data.byteLength;){
      const size=v.getUint32(offset,true);offset+=4;
      if(size<34||offset+size>data.byteLength)throw new Error("Некорректный пакет ластика");
      packets.push(data.slice(offset,offset+size));offset+=size;
    }
    if(packets.length!==count)throw new Error("Неполный пакет ластика");
    return packets;
  }
  confirmEraser(){if(this.w.confirm_eraser()!==0)throw new Error("Eraser confirmation failed");}
  cancelEraser(){this.w.cancel_eraser();}
  confirmEdit(){if(this.w.confirm_edit()!==0)throw new Error("Edit confirmation failed");}
  abortEdit(){this.w.abort_edit();}
  configureInput(device,tool,x,y,sensitivity){return this.w.configure_input(device,tool,x,y,sensitivity)===0;}
  begin(pointer,x,y,time,color,width,scale){
    const id=crypto.getRandomValues(new Uint32Array(4));
    const hi=(BigInt(id[0])<<32n)|BigInt(id[1]);
    const lo=(BigInt(id[2])<<32n)|BigInt(id[3]);
    return this.w.begin(pointer,x,y,time,hi,lo,color,width,0,0,scale)===0;
  }
  append(pointer,samples){
    const bytes=new ArrayBuffer(samples.length*24), view=new DataView(bytes);
    samples.forEach((s,i)=>{view.setFloat64(i*24,s.x,true);view.setFloat64(i*24+8,s.y,true);view.setFloat64(i*24+16,s.time,true);});
    this.write(bytes);
    return this.w.append_batch(pointer);
  }
  prepare(pointer,smooth){return this.read(this.w.prepare(pointer,smooth));}
  recognize(target){const v=new DataView(target),id=crypto.getRandomValues(new BigUint64Array(2));const n=this.w.recognize_stroke(v.getBigUint64(8,true),v.getBigUint64(0,true),id[0],id[1]);return n===0?null:this.read(n);}
  confirm(){if(this.w.confirm()!==0)throw new Error("Commit confirmation failed");}
  abort(){this.w.abort_storage();}
  cancel(pointer){return this.w.cancel(pointer)===0;}
  nextPreview(){const n=this.w.next_preview_packet();return n===0?null:this.read(n);}
  cancelPreview(){const n=this.w.cancel_preview_packet();return n===0?null:this.read(n);}
  receivePreview(packet){this.write(packet);if(this.w.receive_preview()!==0)throw new Error("Invalid preview");}
  clearPreviews(){this.w.clear_remote_previews();}
  remoteCount(){return this.w.remote_preview_count();}
  renderRemote(index){const n=this.w.render_remote_preview(index);return n===0?null:this.read(n);}
  *textPackets(){for(let i=0,n=this.w.text_count();i<n;i++)yield this.read(this.w.text_packet(i));}
  handwritingInput(strokes,alphabet){
    const count=strokes.reduce((n,s)=>n+s.length,0);
    if(!strokes.length||strokes.length>128||count>8192)throw new Error("Слишком много штрихов");
    const bytes=new ArrayBuffer(4+4*strokes.length+16*count),v=new DataView(bytes);
    v.setUint32(0,strokes.length,true);let offset=4;
    for(const stroke of strokes){v.setUint32(offset,stroke.length,true);offset+=4;for(const p of stroke){v.setFloat64(offset,p.x,true);v.setFloat64(offset+8,p.y,true);offset+=16;}}
    this.write(bytes);const n=this.w.recognize_digit(alphabet);
    if(n<0)throw new Error("Некорректные штрихи");
    return n?this.read(n):null;
  }
  recognizeDigit(strokes,alphabet=0){const bytes=this.handwritingInput(strokes,alphabet);return bytes?new TextDecoder().decode(bytes).split(","):[];}
  recognizeGlyph(strokes,alphabet){
    const bytes=this.handwritingInput(strokes,300+alphabet);
    return bytes?new TextDecoder().decode(bytes).split("\n").map(row=>{const [score,label]=row.split("\t");return {score:Number(score),label};}):[];
  }
  recognizeWord(strokes,alphabet){
    const bytes=this.handwritingInput(strokes,200+alphabet);
    return bytes?new TextDecoder().decode(bytes).split("\n").map(row=>{const [score,label]=row.split("\t");return {score:Number(score),label};}):[];
  }
  handwritingContext(tokens,alphabet){
    const input=tokens.map(t=>t.slice(0,3).map(c=>c.score+"\t"+c.label).join(";")).join("\n");
    this.write(new TextEncoder().encode(input).buffer);
    const n=this.w.handwriting_context(alphabet);
    if(n<0)throw new Error("Некорректный контекст");
    return n?new TextDecoder().decode(this.read(n)).split("\n"):[];
  }
  handwritingDelay(gap,previous,letters){return this.w.handwriting_delay(gap,previous,Number(letters));}
  segmentHandwriting(strokes,words=false){const bytes=this.handwritingInput(strokes,words?102:100);return bytes?new TextDecoder().decode(bytes).split("\n").map(line=>line.split(";").map(group=>group.split(",").map(Number))):[];}
  handwritingDescriptor(strokes){const bytes=this.handwritingInput(strokes,101);return bytes?Array.from(new Uint8Array(bytes)):null;}
  handwritingDistance(a,b){if(a.length!==32||b.length!==32)return Infinity;this.write(Uint8Array.from([...a,...b]).buffer);return this.w.handwriting_distance();
  }
  textWinner(object){const v=new DataView(object),n=this.w.text_winner(v.getBigUint64(8,true),v.getBigUint64(0,true));return n===0?null:decodeText(this.read(n));}
  prepareTexts(values){
    if(values.length>this.w.text_capacity())throw Error("Превышен лимит текстовых операций");
    return values.map(v=>this.prepareText(v));
  }
  prepareText(value){
    const text=new TextEncoder().encode(value.text);
    if(text.length>8192)throw new Error("Текст превышает 8192 байта");
    const packet=new ArrayBuffer(8337),v=new DataView(packet),bytes=new Uint8Array(packet);
    bytes[0]=1;bytes[1]=10;bytes[2]=1;
    bytes.set(crypto.getRandomValues(new Uint8Array(16)),18);
    bytes.set(new Uint8Array(value.object),34);bytes.set(new Uint8Array(value.page),50);
    v.setBigUint64(66,1n,true);bytes[74]=value.visible?1:0;
    v.setFloat64(75,value.x,true);v.setFloat64(83,value.y,true);v.setFloat64(91,value.size,true);v.setUint32(99,text.length,true);bytes.set(text,103);
    if(value.ink){
      bytes[8295]=value.ink.penWidth===undefined?1:2;v.setUint32(8296,value.ink.rgba);v.setFloat64(8300,value.ink.width,true);
      if(bytes[8295]===2)v.setFloat64(8308,value.ink.penWidth,true);
    }
    this.write(packet);return this.read(this.w.prepare_text());
  }
  count(){return this.w.stroke_count();}
  *displayPackets(){const n=this.w.begin_display();try{for(let i=0;i<n;i++)yield this.read(this.w.display_packet(i));}finally{this.w.end_display();}}
  renderLocalPreview(){const n=this.w.render_local_preview();return n===0?null:this.read(n);}
  displayCount(){return this.w.display_count();}
  renderDisplay(index){const n=this.w.render_display(index);return n===0?null:this.read(n);}
  render(index){
    const len=this.w.render_stroke(index);
    return len===0?null:this.read(len);
  }
}


// Read-only historical projection. The same canonical engine applies every
// operation; seeking backwards reconstructs a fresh isolated replica.
export class JournalPlayback {
  constructor(bridge,packets){
    this.source=bridge;this.packets=packets.slice();this.replica=null;this.position=0;this.closed=false;this.generation=0;this.pending=false;
  }
  async seek(position,page="1"){
    if(this.closed)throw new Error("Воспроизведение завершено");
    if(!Number.isInteger(position)||position<0||position>this.packets.length)throw new Error("Некорректная позиция истории");
    const generation=++this.generation;
    // Never share a mutable partially reconstructed replica across requests.
    // Forward playback reuses the already committed projection when no seek is in flight.
    // Detach it from publication while building; overlapping seeks use fresh replicas.
    const reuse=!this.pending&&this.replica!==null&&position>=this.position&&position-this.position<128;
    const start=reuse?this.position:0;
    const previous=reuse?this.replica:null;
    this.pending=true;
    const current=()=>!this.closed&&this.generation===generation;
    try{
    const replica=previous??await this.source.emptyReplica();
    for(let i=start;i<position;i++){
      if(!current())return null;
      replica.restore(this.packets[i]);
      if(!reuse&&i%128===127)await new Promise(resolve=>setTimeout(resolve,0));
    }
    if(!current())return null;
    if(!replica.selectPage(page)&&!replica.selectPage("1"))throw new Error("Страница истории недоступна");
    this.replica=replica;this.position=position;
    return replica;
    }catch(error){if(current()){this.replica=null;this.position=0;}throw error;}finally{if(current())this.pending=false;}
  }
  close(){this.closed=true;this.generation++;this.replica=null;this.packets=[];}
}
