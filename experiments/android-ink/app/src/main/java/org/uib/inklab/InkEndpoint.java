package org.uib.inklab;
import android.content.Context;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.common.model.RemoteModelManager;
import com.google.mlkit.vision.digitalink.recognition.*;
import com.google.mlkit.vision.digitalink.common.*;
import org.json.*;
import java.util.*;
import java.util.concurrent.TimeUnit;
import java.nio.charset.StandardCharsets;
import java.io.*;
import java.net.*;
final class InkEndpoint {
 private final Map<String,DigitalInkRecognizer> models=new HashMap<>();
 private final Context context;
 InkEndpoint(Context c){context=c;}
 private DigitalInkRecognizer model(String lang) throws Exception {
  DigitalInkRecognizer r=models.get(lang); if(r!=null)return r;
  DigitalInkRecognitionModelIdentifier id=DigitalInkRecognitionModelIdentifier.fromLanguageTag(lang);
  if(id==null)throw new IllegalArgumentException("language");
  DigitalInkRecognitionModel m=DigitalInkRecognitionModel.builder(id).build();
  if(!Tasks.await(RemoteModelManager.getInstance().isModelDownloaded(m),5,TimeUnit.SECONDS))throw new IllegalStateException("model not downloaded");
  r=DigitalInkRecognition.getClient(DigitalInkRecognizerOptions.builder(m).build()); models.put(lang,r);return r;
 }
 static boolean alphabet(String s,String lang){
  if(s.trim().isEmpty()||s.getBytes(StandardCharsets.UTF_8).length>64)return false;
  boolean any=false;
  for(int cp:s.codePoints().toArray()){
   if(Character.isLetter(cp)){
    any=true;
    if(lang.equals("digits")||Character.UnicodeScript.of(cp)!=(lang.equals("ru")?Character.UnicodeScript.CYRILLIC:Character.UnicodeScript.LATIN))return false;
   } else if(cp>='0'&&cp<='9'){any=true;}
   else if(lang.equals("digits")||" .,!?:-".indexOf(cp)<0)return false;
  }
  return any;
 }
 JSONObject recognize(JSONObject req) throws Exception {
  String lang=req.getString("language");
  if(!Arrays.asList("ru","en-US","digits").contains(lang))throw new IllegalArgumentException("language");
  JSONArray strokes=req.getJSONArray("strokes");
  if(strokes.length()<1||strokes.length()>128)throw new IllegalArgumentException("strokes");
  Ink.Builder ink=Ink.builder(); int count=0; long last=-1;
  boolean allTimed=true;
  double minX=Double.POSITIVE_INFINITY,minY=Double.POSITIVE_INFINITY,maxX=Double.NEGATIVE_INFINITY,maxY=Double.NEGATIVE_INFINITY;
  for(int i=0;i<strokes.length();i++){
   JSONArray points=strokes.getJSONArray(i); if(points.length()==0)throw new IllegalArgumentException("empty stroke");
   for(int j=0;j<points.length();j++){
    JSONObject p=points.getJSONObject(j); double x=p.getDouble("x"), y=p.getDouble("y");
    boolean timed=p.has("t"); allTimed&=timed;
    long t=p.optLong("t",last+1);
    if(++count>8192||!Double.isFinite(x)||!Double.isFinite(y)||Math.abs(x)>1000000||Math.abs(y)>1000000||t<0||t<last||t>86400000)throw new IllegalArgumentException("point");
    minX=Math.min(minX,x); minY=Math.min(minY,y); maxX=Math.max(maxX,x); maxY=Math.max(maxY,y);
    last=t;
   }
  }
  for(int i=0;i<strokes.length();i++){
   JSONArray points=strokes.getJSONArray(i); Ink.Stroke.Builder stroke=Ink.Stroke.builder();
   for(int j=0;j<points.length();j++){
    JSONObject p=points.getJSONObject(j); float x=(float)(p.getDouble("x")-minX),y=(float)(p.getDouble("y")-minY);
    stroke.addPoint(allTimed?Ink.Point.create(x,y,p.getLong("t")):Ink.Point.create(x,y));
   }
   ink.addStroke(stroke.build());
  }
  long begin=android.os.SystemClock.elapsedRealtime();
  // Width and height describe the current segmented line, not the board.
  float width=(float)Math.max(1,maxX-minX),height=(float)Math.max(1,maxY-minY);
  String pre=req.optString("pre_context","");
  if(pre.codePointCount(0,pre.length())>20||pre.indexOf('\n')>=0||pre.indexOf('\r')>=0)throw new IllegalArgumentException("pre_context");
  RecognitionContext rc=RecognitionContext.builder().setWritingArea(new WritingArea(width,height)).setPreContext(pre).build();
  RecognitionResult rr=Tasks.await(model(lang.equals("digits")?"en-US":lang).recognize(ink.build(),rc),10,TimeUnit.SECONDS);
  JSONArray out=new JSONArray(); int rank=0;
  for(RecognitionCandidate c:rr.getCandidates()){
   String label=c.getText(); if(alphabet(label,lang))out.put(new JSONObject().put("label",label).put("rank",rank));
   rank++; if(out.length()==3)break;
  }
  return new JSONObject().put("candidates",out).put("elapsed_ms",android.os.SystemClock.elapsedRealtime()-begin).put("manual_only",true);
 }
 void serve(){
  // Private Android loopback only; host integration is not exposed here.
  try(ServerSocket server=new ServerSocket(18443,4,InetAddress.getByName("127.0.0.1"))){
   android.util.Log.i("UIB_INK_TEST","ENDPOINT_READY");
   while(true)try(Socket client=server.accept()){
    client.setSoTimeout(3000);
    DataInputStream in=new DataInputStream(client.getInputStream()); DataOutputStream out=new DataOutputStream(client.getOutputStream());
    int n=in.readInt(); if(n<2||n>524288)continue;
    byte[] body=new byte[n]; in.readFully(body);
    JSONObject reply;
    try{reply=recognize(new JSONObject(new String(body,StandardCharsets.UTF_8)));}
    catch(JSONException|IllegalArgumentException e){reply=new JSONObject().put("error","invalid_request");}
    catch(Exception e){reply=new JSONObject().put("error","recognition_unavailable");}
    byte[] bytes=reply.toString().getBytes(StandardCharsets.UTF_8);out.writeInt(bytes.length);out.write(bytes);out.flush();
   }catch(IOException ignored){}
  }catch(Exception e){android.util.Log.e("UIB_INK_TEST","ENDPOINT_FAILED",e);}
 }
}
