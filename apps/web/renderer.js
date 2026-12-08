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
export function landscapeBounds(bounds){
  const width=bounds.maxX-bounds.minX,height=bounds.maxY-bounds.minY;
  const targetWidth=Math.max(width,height*PAGE_WIDTH/PAGE_HEIGHT),targetHeight=Math.max(height,width*PAGE_HEIGHT/PAGE_WIDTH);
  return {minX:bounds.minX-(targetWidth-width)/2,maxX:bounds.maxX+(targetWidth-width)/2,minY:bounds.minY-(targetHeight-height)/2,maxY:bounds.maxY+(targetHeight-height)/2};
}
export function packetBounds(packet,bounds){
  const v=new DataView(packet),n=v.getUint32(46,true),r=v.getFloat64(38,true)/2;
  for(let i=0;i<n;i++){
    const x=v.getFloat64(50+i*16,true),y=v.getFloat64(58+i*16,true);
    bounds.minX=Math.min(bounds.minX,x-r);bounds.minY=Math.min(bounds.minY,y-r);
    bounds.maxX=Math.max(bounds.maxX,x+r);bounds.maxY=Math.max(bounds.maxY,y+r);
  }
  return bounds;
}
export class Renderer {
  constructor(canvas,bridge){
    this.canvas=canvas;this.bridge=bridge;this.ctx=canvas.getContext("2d");this.scale=1;this.zoom=1;this.originX=0;this.originY=0;this.panX=0;this.panY=0;this.boundsDirty=true;this.bounds=null;this.restoring=false;this.low=false;this.pending=false;this.last=0;this.committed=document.createElement("canvas");this.dirty=true;this.selection=null;this.dragOffset=null;
  }
  resize(){
    const viewport=this.canvas.parentElement,style=getComputedStyle(viewport);
    const width=Math.max(1,viewport.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight));
    const height=Math.max(1,viewport.clientHeight-parseFloat(style.paddingTop)-parseFloat(style.paddingBottom));
    if(this.boundsDirty||!this.bounds){
      const bounds={minX:0,minY:0,maxX:PAGE_WIDTH,maxY:PAGE_HEIGHT};
      for(let i=0,n=this.bridge.displayCount();i<n;i++){
        const packet=this.bridge.renderDisplay(i);if(packet)packetBounds(packet,bounds);
      }
      this.bounds=landscapeBounds(bounds);this.boundsDirty=false;
    }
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
  invalidate(){this.dirty=true;this.boundsDirty=true;this.request();}
  fit(){this.panX=this.panY=0;this.zoom=1;this.boundsDirty=true;this.resize();}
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
      if(this.low&&now-this.last<33){requestAnimationFrame(run);return;}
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
      for(let i=0,n=bridge.displayCount();i<n;i++)drawPacket(cache,bridge.renderDisplay(i),scale);
      this.dirty=false;
    }
    ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(this.committed,0,0);
    ctx.setTransform(dpr,0,0,dpr,this.originX*dpr,this.originY*dpr);
    for(let i=0,n=bridge.remoteCount();i<n;i++){const remote=bridge.renderRemote(i);if(remote)drawPacket(ctx,remote,scale);}
    const preview=bridge.render(bridge.count());if(preview)drawPacket(ctx,preview,scale);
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
  }
}
