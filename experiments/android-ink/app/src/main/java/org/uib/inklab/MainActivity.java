package org.uib.inklab;
import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.view.WindowManager;
import android.widget.TextView;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.common.model.DownloadConditions;
import com.google.mlkit.common.model.RemoteModelManager;
import com.google.mlkit.vision.digitalink.recognition.Ink;
import com.google.mlkit.vision.digitalink.common.RecognitionResult;
import com.google.mlkit.vision.digitalink.common.RecognitionCandidate;
import com.google.mlkit.vision.digitalink.recognition.*;
import java.util.concurrent.TimeUnit;
public class MainActivity extends Activity {
 static final String TAG="UIB_INK_TEST";
 @Override public void onCreate(Bundle b) {
  super.onCreate(b);
  getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
  TextView v=new TextView(this); v.setText("UIB isolated handwriting test"); setContentView(v);
  new Thread(() -> { for(String lang:new String[]{"en-US","ru"}) {
   try { test(lang); } catch(Exception e) { Log.e(TAG,"FAIL "+lang,e); }
  } Log.i(TAG,"FINISHED"); new InkEndpoint(this).serve(); }).start();
 }
 void test(String lang) throws Exception {
  DigitalInkRecognitionModelIdentifier id=DigitalInkRecognitionModelIdentifier.fromLanguageTag(lang);
  if(id==null) throw new IllegalStateException("missing model "+lang);
  DigitalInkRecognitionModel model=DigitalInkRecognitionModel.builder(id).build();
  RemoteModelManager manager=RemoteModelManager.getInstance();
  Tasks.await(manager.download(model,new DownloadConditions.Builder().build()),180,TimeUnit.SECONDS);
  Log.i(TAG,"MODEL "+lang+" downloaded="+Tasks.await(manager.isModelDownloaded(model),10,TimeUnit.SECONDS));
  DigitalInkRecognizer r=DigitalInkRecognition.getClient(DigitalInkRecognizerOptions.builder(model).build());
  try {
   sample(r,lang,"5",new float[][]{{80,10,20,10,15,50,45,45,75,55,80,75,65,95,35,100,10,85}});
   sample(r,lang,"А/A",new float[][]{{10,100,50,10,90,100},{30,62,70,62}});
   if(lang.equals("ru")) sample(r,lang,"КОТ",new float[][]{{10,10,10,90},{55,10,10,50,55,90},{105,10,80,10,65,35,65,65,80,90,105,90,120,65,120,35,105,10},{130,10,190,10},{160,10,160,90}});
   else sample(r,lang,"CAT",new float[][]{{55,15,35,10,15,20,10,50,15,80,35,90,55,85},{65,90,90,10,115,90},{77,60,103,60},{125,10,185,10},{155,10,155,90}});
  } finally { r.close(); }
 }
 void sample(DigitalInkRecognizer r,String lang,String expected,float[][] strokes) throws Exception {
  Ink.Builder ink=Ink.builder(); long t=0;
  for(float[] points:strokes){ Ink.Stroke.Builder s=Ink.Stroke.builder();
   for(int i=0;i<points.length;i+=2){s.addPoint(Ink.Point.create(points[i],points[i+1],t)); t+=20;}
   ink.addStroke(s.build()); t+=100;
  }
  long start=android.os.SystemClock.elapsedRealtime();
  RecognitionResult result=Tasks.await(r.recognize(ink.build()),30,TimeUnit.SECONDS);
  StringBuilder candidates=new StringBuilder();
  for(RecognitionCandidate c:result.getCandidates()) candidates.append(c.getText()).append("|");
  Log.i(TAG,"RESULT "+lang+" expected="+expected+" candidates="+candidates+" ms="+(android.os.SystemClock.elapsedRealtime()-start));
 }
}
