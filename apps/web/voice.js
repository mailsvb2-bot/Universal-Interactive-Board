// Native microphone adapter. Durability is delegated to the recording owner.
// At most four queued chunks; no unbounded in-memory recording buffer.
export class LessonVoiceCapture {
  constructor(stream,{onFailure=()=>{},onChunk=async()=>{},limit=32*1024*1024}={}){
    this.stream=stream;this.limit=limit;this.size=0;this.failure=null;this.finished=false;this.sequence=0;this.pending=0;this.writes=Promise.resolve();
    try{this.recorder=new MediaRecorder(stream,{audioBitsPerSecond:64000});}
    catch(error){this.release();throw error;}
    const fail=error=>{if(this.failure)return;this.failure=error;onFailure(error);if(this.recorder.state!=="inactive")this.recorder.stop();};
    this.done=new Promise(resolve=>{
      this.recorder.ondataavailable=event=>{
        if(!event.data.size||this.failure)return;
        this.size+=event.data.size;
        if(this.size>this.limit||this.pending>=4){fail(new Error("Лимит хранения голоса достигнут"));return;}
        const sequence=this.sequence++,at=Date.now();this.pending++;
        this.writes=this.writes.then(()=>onChunk(sequence,event.data,at)).catch(fail).finally(()=>this.pending--);
      };
      this.recorder.onerror=event=>fail(event.error??new Error("Ошибка микрофона"));
      this.recorder.onstop=async()=>{this.finished=true;this.release();await this.writes;resolve(!this.failure&&this.sequence>0);};
    });
  }
  start(){try{this.recorder.start(1000);}catch(error){this.release();throw error;}}
  stop(){if(this.recorder.state!=="inactive")this.recorder.stop();return this.done;}
  release(){for(const track of this.stream.getTracks())track.stop();}
}
