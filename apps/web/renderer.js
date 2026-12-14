import {decodeText} from "./bridge.js";
// A single layout projection is shared by Canvas, PNG, SVG and PDF.
export function layoutText(t,measure){
  const maxWidth=t.ink?.width?Infinity:Math.max(t.size,PAGE_WIDTH-t.x-24),rows=[];
  const segmenter=new Intl.Segmenter(undefined,{granularity:"grapheme"});
  for(const paragraph of t.text.split("\n")){
    let line="";
    for(const {segment} of segmenter.segment(paragraph)){
      if(line&&measure(line+segment)>maxWidth){
        const split=line.lastIndexOf(" ");
        if(split>0){rows.push(line.slice(0,split));line=line.slice(split+1);}
        else{rows.push(line);line="";}
        if(line&&measure(line+segment)>maxWidth){rows.push(line);line="";}
      }
      line+=segment;
    }
    rows.push(line);
  }
  return rows.map((line,i)=>({line,x:t.x,y:t.y+i*t.size*1.35,direction:/^[\s\p{P}\p{N}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(line)?"rtl":"ltr"}));
}
// Typography is a projection of preserved physical pen diameter, not an
// assertion that printed glyph outlines reproduce handwritten stroke widths.
export function inkFontWeight(penWidth,size){
  if(!Number.isFinite(penWidth)||!Number.isFinite(size)||size<=0)return 400;
  const ratio=penWidth/size;
  return ratio>=.16?900:ratio>=.08?700:400;
}
export function fitInkText(ctx,text,points,penWidth){
  if(!text.trim()||text.includes("\n")||!points.length||points.some(p=>!Number.isFinite(p.x)||!Number.isFinite(p.y)))return null;
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for(const p of points){left=Math.min(left,p.x);top=Math.min(top,p.y);right=Math.max(right,p.x);bottom=Math.max(bottom,p.y);}
  if(bottom-top<4)return null;
  ctx.save();
  try{
    ctx.font="100px sans-serif";ctx.textBaseline="top";ctx.textAlign="left";ctx.direction="ltr";
    const m=ctx.measureText(text),height=m.actualBoundingBoxAscent+m.actualBoundingBoxDescent;
    if(!(height>0))return null;
    const estimate=Math.max(8,Math.min(1600,(bottom-top)*100/height));
    const weight=inkFontWeight(penWidth,estimate);
    ctx.font=weight+" 100px sans-serif";
    const weighted=ctx.measureText(text),weightedHeight=weighted.actualBoundingBoxAscent+weighted.actualBoundingBoxDescent;
    if(!(weightedHeight>0))return null;
    const size=Math.max(8,Math.min(1600,(bottom-top)*100/weightedHeight));
    ctx.font=inkFontWeight(penWidth,size)+" "+size+"px sans-serif";
    const actual=ctx.measureText(text),width=right-left;
    if(!(actual.actualBoundingBoxLeft+actual.actualBoundingBoxRight>0))return null;
    return {size,x:width?left:left-(actual.actualBoundingBoxRight-actual.actualBoundingBoxLeft)/2,
      y:top+actual.actualBoundingBoxAscent,width};
  }finally{ctx.restore();}
}
function textRows(ctx,t){
  ctx.font=inkFontWeight(t.ink?.penWidth,t.size)+" "+t.size+"px sans-serif";
  ctx.textAlign="left";ctx.textBaseline="top";
  return layoutText(t,line=>ctx.measureText(line).width).map(row=>{
    ctx.direction=row.direction;
    const m=ctx.measureText(row.line),span=m.actualBoundingBoxLeft+m.actualBoundingBoxRight;
    const stretch=t.ink?.width&&span>0?t.ink.width/span:1;
    return {...row,x:row.x+(t.ink?.width?m.actualBoundingBoxLeft*stretch:0),stretch};
  });
}
function textColor(t){
  return t.ink?"#"+t.ink.rgba.toString(16).padStart(8,"0"):"#172554";
}
// Keep the same font metrics at every zoom and export scale.
export function drawText(ctx,packet,scale){
  const t=decodeText(packet);ctx.save();
  try{
    ctx.fillStyle=textColor(t);
    ctx.scale(scale,scale);
    for(const row of textRows(ctx,t)){
      ctx.save();ctx.direction=row.direction;ctx.translate(row.x,row.y);
      ctx.scale(row.stretch,1);ctx.fillText(row.line,0,0);ctx.restore();
    }
  }finally{ctx.restore();}
}
// Display-only decoding of the canonical stroke wire format. No document mutation.
export function drawPacket(ctx,packet,scale){
  const v=new DataView(packet);
  if(v.byteLength<66||v.getUint8(0)!==1||v.getUint8(1)!==1)throw new Error("Render format");
  const count=v.getUint32(46,true);
  if(v.byteLength!==50+count*16||!count)throw new Error("Render length");
  const rgba=Array.from(new Uint8Array(packet,34,4));
  ctx.strokeStyle=ctx.fillStyle="rgba("+rgba.slice(0,3).join(",")+","+rgba[3]/255+")";
  ctx.lineWidth=Math.max(.85,v.getFloat64(38,true)*scale);ctx.lineCap="round";ctx.lineJoin="round";
  const x=i=>v.getFloat64(50+i*16,true)*scale;
  const y=i=>v.getFloat64(58+i*16,true)*scale;
  ctx.beginPath();
  if(count===1){ctx.arc(x(0),y(0),ctx.lineWidth/2,0,2*Math.PI);ctx.fill();return;}
  ctx.moveTo(x(0),y(0));
  for(let i=1;i<count;i++)ctx.lineTo(x(i),y(i));
  ctx.stroke();
}
// Canonical page coordinates are independent of device CSS pixels.
export const PAGE_WIDTH=1600,PAGE_HEIGHT=900;
export function canvasPoint(clientX,clientY,rect,rotated=false){
  return rotated?{x:clientY-rect.top,y:rect.right-clientX}:{x:clientX-rect.left,y:clientY-rect.top};
}
export function fitScale(width,height,zoom=1){
  return Math.max(.001,Math.min(width/PAGE_WIDTH,height/PAGE_HEIGHT))*zoom;
}
export class Renderer {
  constructor(canvas,bridge){
    this.canvas=canvas;this.bridge=bridge;this.ctx=canvas.getContext("2d");this.scale=1;this.zoom=1;this.originX=0;this.originY=0;this.panX=0;this.panY=0;this.bounds=Object.freeze({minX:0,minY:0,maxX:PAGE_WIDTH,maxY:PAGE_HEIGHT});this.restoring=false;this.renderFps=60;this.pending=false;this.last=0;this.committed=document.createElement("canvas");this.dirty=true;this.selection=null;this.dragOffset=null;
  }
  resize(){
    const viewport=this.canvas.parentElement,style=getComputedStyle(viewport);
    const width=Math.max(1,viewport.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight));
    const height=Math.max(1,viewport.clientHeight-parseFloat(style.paddingTop)-parseFloat(style.paddingBottom));
    const bounds=this.bounds;
    const scale=Math.max(.000001,Math.min(width/(bounds.maxX-bounds.minX),height/(bounds.maxY-bounds.minY)))*this.zoom;
    const dpr=Math.min(devicePixelRatio||1,3),w=width,h=height;
    const originX=(width-(bounds.maxX-bounds.minX)*scale/this.zoom)/2-bounds.minX*scale+this.panX,originY=(height-(bounds.maxY-bounds.minY)*scale/this.zoom)/2-bounds.minY*scale+this.panY;
    this.fitOffsetX=(width-(bounds.maxX-bounds.minX)*scale/this.zoom)/2;
    this.fitOffsetY=(height-(bounds.maxY-bounds.minY)*scale/this.zoom)/2;
    const density=Math.min(dpr,8192/Math.max(w,h),Math.sqrt(24000000/(w*h)));
    // Do not resize the backing buffer unless its size actually changes.
    // Canvas CSS dimensions and backing pixels use the same aspect ratio.
    this.canvas.style.width=w+"px";this.canvas.style.height=h+"px";
    const bw=Math.max(1,Math.round(w*density)),bh=Math.max(1,Math.round(h*density));
    if(this.canvas.width===bw&&this.canvas.height===bh&&this.scale===scale&&this.dpr===density&&this.originX===originX&&this.originY===originY)return;
    this.canvas.width=bw;this.canvas.height=bh;
    this.scale=scale;this.dpr=density;this.originX=originX;this.originY=originY;this.dirty=true;this.request();
  }
  invalidate(){this.dirty=true;this.request();}
  fit(){this.panX=this.panY=0;this.zoom=1;this.resize();}
  pan(x,y){
    if(!Number.isFinite(x)||!Number.isFinite(y))return;
    this.panX=x;this.panY=y;
    // Keep the fitted coordinate system frozen during a pan gesture.
    this.originX=this.fitOffsetX-this.bounds.minX*this.scale+x;
    this.originY=this.fitOffsetY-this.bounds.minY*this.scale+y;
    this.dirty=true;this.request();
  }
  request(){
    if(this.pending)return;
    this.pending=true;
    const run=now=>{
      if(this.renderFps<60&&now-this.last<1000/this.renderFps){requestAnimationFrame(run);return;}
      this.pending=false;this.last=now;this.draw();
    };
    requestAnimationFrame(run);
  }
  draw(){
    const {canvas,ctx,bridge,dpr,scale}=this;
    if(this.restoring)return;
    if(this.dirty){
      this.committed.width=canvas.width;this.committed.height=canvas.height;
      const cache=this.committed.getContext("2d");cache.setTransform(1,0,0,1,0,0);cache.fillStyle="#e2e8f0";cache.fillRect(0,0,canvas.width,canvas.height);
      cache.setTransform(dpr,0,0,dpr,this.originX*dpr,this.originY*dpr);
      cache.fillStyle="#fff";const b=this.bounds;cache.fillRect(b.minX*scale,b.minY*scale,(b.maxX-b.minX)*scale,(b.maxY-b.minY)*scale);
      cache.beginPath();cache.rect(0,0,PAGE_WIDTH*scale,PAGE_HEIGHT*scale);cache.clip();
      for(const packet of bridge.displayPackets())drawPacket(cache,packet,scale);
      for(const packet of bridge.textPackets())drawText(cache,packet,scale);
      this.dirty=false;
    }
    ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(this.committed,0,0);
    ctx.setTransform(dpr,0,0,dpr,this.originX*dpr,this.originY*dpr);
    ctx.save();ctx.beginPath();ctx.rect(0,0,PAGE_WIDTH*scale,PAGE_HEIGHT*scale);ctx.clip();
    for(let i=0,n=bridge.remoteCount();i<n;i++){const remote=bridge.renderRemote(i);if(remote)drawPacket(ctx,remote,scale);}
    const preview=bridge.renderLocalPreview();if(preview)drawPacket(ctx,preview,scale);
    if(this.eraserCursor){
      const {x,y,radius}=this.eraserCursor;
      ctx.save();ctx.strokeStyle="#dc2626";ctx.lineWidth=1.5;ctx.setLineDash([3,3]);ctx.beginPath();ctx.arc(x,y,radius,0,Math.PI*2);ctx.stroke();ctx.restore();
    }
    if(this.selection){
      const offset=this.dragOffset??{x:0,y:0};
      for(let index=0,packet;(packet=bridge.renderFragment(this.selection,offset.x,offset.y,index));index++){
        if(this.dragOffset){ctx.save();ctx.globalAlpha=.55;drawPacket(ctx,packet,scale);ctx.restore();}
        const v=new DataView(packet),n=v.getUint32(46,true);
        let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
        for(let i=0;i<n;i++){const x=v.getFloat64(50+i*16,true)*scale,y=v.getFloat64(58+i*16,true)*scale;minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y);}
        ctx.save();ctx.strokeStyle="#2563eb";ctx.lineWidth=1.5;ctx.setLineDash([5,4]);ctx.strokeRect(minX-6,minY-6,maxX-minX+12,maxY-minY+12);ctx.restore();
      }
    }
    ctx.restore();
  }
}

// Export uses the same display decoder and canonical visible fragments as Canvas.
// The SVG sink serializes only numeric geometry and generated colors, never markup from documents.
export function exportPageSvg(bridge){
  const elements=[];let path=[],length=0;
  const number=n=>{if(!Number.isFinite(n))throw new Error("Некорректная геометрия");return String(n);};
  const add=element=>{length+=element.length;if(length>64*1024*1024)throw new Error("SVG превышает 64 МиБ");elements.push(element);};
  const sink={
    beginPath(){path=[];},
    moveTo(x,y){path.push("M"+number(x)+" "+number(y));},
    lineTo(x,y){path.push("L"+number(x)+" "+number(y));},
    arc(x,y,r){path=[number(x),number(y),number(r)];},
    stroke(){add('<path d="'+path.join(" ")+'" fill="none" stroke="'+this.strokeStyle+'" stroke-width="'+number(this.lineWidth)+'" stroke-linecap="round" stroke-linejoin="round"/>');},
    fill(){add('<circle cx="'+path[0]+'" cy="'+path[1]+'" r="'+path[2]+'" fill="'+this.fillStyle+'"/>');}
  };
  for(const packet of bridge.displayPackets())drawPacket(sink,packet,1);
  const escape=s=>s.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[c]));
  for(const packet of bridge.textPackets()){
    const t=decodeText(packet),ctx=document.createElement("canvas").getContext("2d");
    for(const row of textRows(ctx,t)){
      const transform='translate('+number(row.x)+' '+number(row.y)+') scale('+row.stretch+' 1)';
      add('<text transform="'+transform+'" y="'+number(t.size*.9)+'" font-size="'+number(t.size)+'" font-family="sans-serif" font-weight="'+inkFontWeight(t.ink?.penWidth,t.size)+'" fill="'+textColor(t)+'" direction="'+row.direction+'" unicode-bidi="embed" text-anchor="'+(row.direction==="rtl"?"end":"start")+'" xml:space="preserve">'+escape(row.line)+'</text>');
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" width="'+PAGE_WIDTH+'" height="'+PAGE_HEIGHT+'" viewBox="0 0 '+PAGE_WIDTH+' '+PAGE_HEIGHT+'"><defs><clipPath id="page"><rect width="'+PAGE_WIDTH+'" height="'+PAGE_HEIGHT+'"/></clipPath></defs><rect width="100%" height="100%" fill="white"/><g clip-path="url(#page)">'+elements.join("")+'</g></svg>';
}
export async function exportPagePng(bridge){
  const canvas=document.createElement("canvas");canvas.width=PAGE_WIDTH;canvas.height=PAGE_HEIGHT;
  const ctx=canvas.getContext("2d");if(!ctx)throw new Error("Canvas недоступен");
  ctx.fillStyle="#fff";ctx.fillRect(0,0,PAGE_WIDTH,PAGE_HEIGHT);
  for(const packet of bridge.displayPackets())drawPacket(ctx,packet,1);
  for(const packet of bridge.textPackets())drawText(ctx,packet,1);
  return new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error("PNG не создан")),"image/png"));
}


// PDF 1.4 vector sink for the existing display decoder. No new document model.
// Coordinates stay in canonical page units; the PDF CTM converts the y axis.
export async function exportDocumentPdf(bridge,packets){
  const replica=await bridge.emptyReplica();
  for(const packet of packets)replica.restore(packet);
  const pages=replica.pages(),encoder=new TextEncoder(),chunks=[],offsets=[0];
  const MAX_BYTES=64*1024*1024;
  let length=0;
  const append=text=>{
    const bytes=encoder.encode(text);
    if(length+bytes.length>MAX_BYTES)throw new Error("PDF превышает 64 МиБ");
    chunks.push(bytes);length+=bytes.length;
  };
  const object=(id,body)=>{offsets[id]=length;append(id+" 0 obj\n"+body+"\nendobj\n");};
  const num=n=>{if(!Number.isFinite(n))throw new Error("Некорректная геометрия");return Number(n.toFixed(5)).toFixed(5);};
  const alphas=new Set();
  append("%PDF-1.4\n");
  object(1,"<< /Type /Catalog /Pages 2 0 R >>");
  object(2,"<< /Type /Pages /Count "+pages.length+" /Kids ["+pages.map((_,i)=>(3+i*2)+" 0 R").join(" ")+"] >>");
  for(let i=0;i<pages.length;i++){
    if(!replica.selectPage(pages[i].id))throw new Error("Страница недоступна");
    const pageId=3+i*2,contentId=pageId+1;
    const commands=["q 1 0 0 -1 0 "+PAGE_HEIGHT+" cm 0 0 "+PAGE_WIDTH+" "+PAGE_HEIGHT+" re W n 1 1 1 rg 0 0 "+PAGE_WIDTH+" "+PAGE_HEIGHT+" re f"];
    let commandBytes=commands[0].length, path=[],pathBytes=0;
    const used=new Set();
    const emit=command=>{commandBytes+=command.length+1;if(commandBytes+length>MAX_BYTES)throw new Error("PDF превышает 64 МиБ");commands.push(command);};
    const point=command=>{pathBytes+=command.length+1;if(pathBytes+commandBytes+length>MAX_BYTES)throw new Error("PDF превышает 64 МиБ");path.push(command);};
    const paint=(style,fill)=>{
      const color=style.slice(5,-1).split(",").map(Number);
      if(color.length!==4||color.some(n=>!Number.isFinite(n)))throw new Error("Некорректный цвет");
      const alpha=Math.round(color[3]*255);used.add(alpha);alphas.add(alpha);
      return "/A"+alpha+" gs "+color.slice(0,3).map(n=>num(n/255)).join(" ")+(fill?" rg":" RG");
    };
    const sink={
      beginPath(){path=[];pathBytes=0;},
      moveTo(x,y){point(num(x)+" "+num(y)+" m");},
      lineTo(x,y){point(num(x)+" "+num(y)+" l");},
      arc(x,y,r){
        const k=r*0.5522847498307936;
        this.moveTo(x+r,y);
        const curve=(a,b,c,d,e,f)=>point([a,b,c,d,e,f].map(num).join(" ")+" c");
        curve(x+r,y+k,x+k,y+r,x,y+r);curve(x-k,y+r,x-r,y+k,x-r,y);
        curve(x-r,y-k,x-k,y-r,x,y-r);curve(x+k,y-r,x+r,y-k,x+r,y);
        point("h");
      },
      stroke(){emit(paint(this.strokeStyle,false)+" "+num(this.lineWidth)+" w 1 J 1 j "+path.join(" ")+" S");},
      fill(){emit(paint(this.fillStyle,true)+" "+path.join(" ")+" f");}
    };
    for(const packet of replica.displayPackets())drawPacket(sink,packet,1);
    // Preserve vector ink. Render Unicode text with the same browser shaping into a
    // transparent page layer and serializes its nontransparent runs.
    // UIB/SVG retain editable text semantics.
    if(!replica.textPackets().next().done){
      const canvas=document.createElement("canvas");canvas.width=PAGE_WIDTH;canvas.height=PAGE_HEIGHT;
      const ctx=canvas.getContext("2d");
      for(const packet of replica.textPackets())drawText(ctx,packet,1);
      const rgba=ctx.getImageData(0,0,PAGE_WIDTH,PAGE_HEIGHT).data;
      // Emit horizontal runs of nontransparent pixels as vector rectangles.
      // Alpha is represented by existing PDF ExtGState resources.
      for(let y=0;y<PAGE_HEIGHT;y++){
        for(let x=0;x<PAGE_WIDTH;){
          let p=(y*PAGE_WIDTH+x)*4;
          if(!rgba[p+3]){x++;continue;}
          const start=x,r=rgba[p],g=rgba[p+1],b=rgba[p+2],a=rgba[p+3];x++;
          while(x<PAGE_WIDTH){p=(y*PAGE_WIDTH+x)*4;if(rgba[p]!==r||rgba[p+1]!==g||rgba[p+2]!==b||rgba[p+3]!==a)break;x++;}
          used.add(a);alphas.add(a);
          emit("/A"+a+" gs "+[r,g,b].map(n=>num(n/255)).join(" ")+" rg "+start+" "+y+" "+(x-start)+" 1 re f");
        }
      }
    }
    emit("Q");
    const content=commands.join("\n")+"\n";
    const alphaBase=3+pages.length*2;
    const resources=[...used].map(a=>"/A"+a+" "+(alphaBase+a)+" 0 R").join(" ");
    object(pageId,"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 "+PAGE_WIDTH+" "+PAGE_HEIGHT+"] /Resources << /ExtGState << "+resources+" >> >> /Contents "+contentId+" 0 R >>");
    object(contentId,"<< /Length "+encoder.encode(content).length+" >>\nstream\n"+content+"endstream");
    // Yield to the browser between pages without touching the live board.
    await new Promise(resolve=>setTimeout(resolve,0));
  }
  const alphaBase=3+pages.length*2;
  for(const alpha of [...alphas].sort((a,b)=>a-b))object(alphaBase+alpha,"<< /Type /ExtGState /CA "+num(alpha/255)+" /ca "+num(alpha/255)+" >>");
  const xref=length,count=offsets.length;
  append("xref\n0 "+count+"\n0000000000 65535 f \n");
  // Link unused object numbers into the PDF free-object chain.
  const free=[];for(let i=1;i<count;i++)if(offsets[i]===undefined)free.push(i);
  if(free.length){
    // Replace object zero's entry before calculating the final trailer.
    const last=chunks.pop();length-=last.length;
    append("xref\n0 "+count+"\n"+String(free[0]).padStart(10,"0")+" 65535 f \n");
  }
  let freeIndex=0;
  for(let i=1;i<count;i++){
    if(offsets[i]!==undefined)append(String(offsets[i]).padStart(10,"0")+" 00000 n \n");
    else{freeIndex++;append(String(free[freeIndex]??0).padStart(10,"0")+" 00000 f \n");}
  }
  append("trailer\n<< /Size "+count+" /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n");
  return new Blob(chunks,{type:"application/pdf"});
}
