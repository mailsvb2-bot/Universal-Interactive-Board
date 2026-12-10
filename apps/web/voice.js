export class LessonVoiceCapture {
  constructor(stream,{onFailure=()=>{},limit=32*1024*1024}={}){
    this.stream=stream;this.limit=limit;this.chunks=[];this.size=0;this.failure=null;this.finished=false;
    try{this.recorder=new MediaRecorder(stream,{audioBitsPerSecond:64000});}
    catch(error){this.release();throw error;}
    this.done=new Promise(resolve=>{
      this.recorder.ondataavailable=event=>{
        if(!event.data.size||this.failure)return;
        this.size+=event.data.size;
        if(this.size>this.limit){this.failure=new Error("Лимит записи голоса достигнут");this.chunks=[];onFailure(this.failure);this.stop();return;}
        this.chunks.push(event.data);
      };
      this.recorder.onerror=event=>{this.failure=event.error??new Error("Ошибка микрофона");onFailure(this.failure);this.stop();};
      this.recorder.onstop=()=>{this.finished=true;this.release();resolve(this.failure?null:new Blob(this.chunks,{type:this.recorder.mimeType}));this.chunks=[];};
    });
  }
  start(){try{this.recorder.start(1000);}catch(error){this.release();throw error;}}
  stop(){if(this.recorder.state!=="inactive")this.recorder.stop();return this.done;}
  release(){for(const track of this.stream.getTracks())track.stop();}
}
