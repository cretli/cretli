package com.cretli.mobile;

import android.Manifest;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.*;
import android.media.projection.*;
import android.os.*;
import android.speech.*;
import android.widget.*;
import androidx.appcompat.app.AppCompatActivity;
import org.json.*;
import java.io.*;
import java.util.ArrayList;

/** Native report composer with editable annotations, dictation and a durable image batch. */
public final class CompanionDraftActivity extends AppCompatActivity {
    private EditText text;
    private Spinner projects, images;
    private CompanionAnnotations editor;
    private CompanionDraft draft;
    private String origin;
    private int selected;
    private SpeechRecognizer speech;
    private boolean listening, busy, capturePending;
    private MediaProjection projection;
    private android.media.ImageReader reader;
    private android.hardware.display.VirtualDisplay display;
    private final Handler handler=new Handler(Looper.getMainLooper());
    private final Runnable captureTimeout=()->{ if(capturePending) captureFailed(); };
    private final ArrayList<String> workspaceIds=new ArrayList<>();
    private final ArrayList<Button> actions=new ArrayList<>();

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        origin=getSharedPreferences("cretli-mobile",MODE_PRIVATE).getString("server","");
        try { draft=new CompanionDraft(this,origin); } catch(Exception e) { error(); finish(); return; }
        LinearLayout root=new LinearLayout(this); root.setPadding(16,16,16,16); root.setOrientation(LinearLayout.VERTICAL);
        images=new Spinner(this); root.addView(images);
        images.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
            public void onNothingSelected(android.widget.AdapterView<?> parent) {}
            public void onItemSelected(android.widget.AdapterView<?> parent,android.view.View view,int position,long id) { selected=position; showImage(); }
        });
        editor=new CompanionAnnotations(this); root.addView(editor,new LinearLayout.LayoutParams(-1,0,1));
        editor.changed=()->save();
        editor.pinRequest=(x,y)->{ EditText note=new EditText(this); note.setHint(R.string.companion_pin_note);
            new androidx.appcompat.app.AlertDialog.Builder(this).setTitle(R.string.companion_pin_note).setView(note)
                .setPositiveButton(android.R.string.ok,(d,w)->editor.pin(x,y,note.getText().toString())).setNegativeButton(android.R.string.cancel,null).show(); };
        HorizontalScrollView toolbar=new HorizontalScrollView(this); LinearLayout tools=new LinearLayout(this); toolbar.addView(tools); root.addView(toolbar);
        button(tools,R.string.companion_rectangle,()->editor.tool="rectangle");
        button(tools,R.string.companion_arrow,()->editor.tool="arrow");
        button(tools,R.string.companion_brush,()->editor.tool="brush");
        button(tools,R.string.companion_pin,()->editor.tool="pin");
        button(tools,R.string.companion_undo,()->editor.undo());
        button(root,R.string.companion_add_capture,()->{
            if(draft.images().length()>=CompanionDraft.MAX_IMAGES) { Toast.makeText(this,R.string.companion_image_limit,Toast.LENGTH_LONG).show(); return; }
            draft.data.remove("capturePending"); try { draft.data.put("capturePending",true); } catch(JSONException e) { error(); return; }
            save(); if(CompanionBubbleService.active!=null) CompanionBubbleService.active.restoreBubble(); moveTaskToBack(true);
        });
        text=new EditText(this); text.setHint(R.string.companion_description); text.setMinLines(2); text.setMaxLines(4); text.setText(draft.data.optString("text")); root.addView(text);
        button(root,R.string.companion_dictate,this::dictate);
        projects=new Spinner(this); root.addView(projects);
        button(root,R.string.companion_save_idea,()->submit("idea"));
        button(root,R.string.companion_send,()->submit("ready"));
        setContentView(root); refreshImages(); loadWorkspaces(); handleIntent(getIntent());
    }
    private void button(LinearLayout root,int label,Runnable action) { Button b=new Button(this); b.setText(label); root.addView(b); b.setOnClickListener(v->action.run()); actions.add(b); }
    private void error() { Toast.makeText(this,R.string.companion_error,Toast.LENGTH_LONG).show(); }
    private String token() throws Exception { return new CompanionStore(this).token(origin); }
    private void save() {
        if(draft==null||busy) return;
        try { if(text!=null) draft.data.put("text",text.getText().toString());
            if(projects!=null&&projects.getSelectedItemPosition()>=0&&projects.getSelectedItemPosition()<workspaceIds.size()) draft.data.put("workspaceId",workspaceIds.get(projects.getSelectedItemPosition()));
            draft.save();
        } catch(Exception e) { error(); }
    }
    private void refreshImages() {
        ArrayList<String> labels=new ArrayList<>(); for(int i=0;i<draft.images().length();i++) labels.add(getString(R.string.companion_image_number,i+1,draft.images().length()));
        images.setAdapter(new ArrayAdapter<>(this,android.R.layout.simple_spinner_dropdown_item,labels));
        if(!labels.isEmpty()) { images.setSelection(Math.min(selected,labels.size()-1)); showImage(); }
    }
    private void showImage() {
        JSONObject image=draft.images().optJSONObject(selected); if(image==null) return;
        Bitmap previous=editor.image;
        editor.setImage(BitmapFactory.decodeFile(new File(draft.dir,image.optString("file")).getPath()),image.optJSONArray("marks"),draft.firstPin(selected));
        if(previous!=null&&previous!=editor.image) previous.recycle();
    }
    private void loadWorkspaces() {
        new Thread(()->{try {
            String bearer=token(); JSONObject resolved=CompanionApi.request(origin,"/api/companion/resolve","GET",null,bearer);
            JSONObject data=CompanionApi.request(origin,"/api/companion/workspaces","GET",null,bearer); JSONArray list=data.optJSONArray("workspaces"); if(list==null) list=data.optJSONArray("items");
            ArrayList<String> ids=new ArrayList<>(),labels=new ArrayList<>(); int choice=0;
            String best=draft.data.optString("workspaceId",resolved.optJSONObject("best")==null?"":resolved.optJSONObject("best").optString("workspaceId"));
            for(int i=0;list!=null&&i<list.length();i++) { JSONObject item=list.getJSONObject(i); ids.add(item.optString("id")); labels.add(item.optString("label",item.optString("id"))); if(item.optString("id").equals(best)) choice=i; }
            final int suggested=choice;
            runOnUiThread(()->{if(isDestroyed()) return; workspaceIds.clear(); workspaceIds.addAll(ids); projects.setAdapter(new ArrayAdapter<>(this,android.R.layout.simple_spinner_dropdown_item,labels)); projects.setSelection(suggested);});
        } catch(Exception e) { runOnUiThread(this::error); }}).start();
    }
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent); setIntent(intent);
        String current=getSharedPreferences("cretli-mobile",MODE_PRIVATE).getString("server","");
        if(!origin.equals(current)) { save(); recreate(); return; }
        handleIntent(intent);
    }
    private void handleIntent(Intent intent) {
        if(intent.getBooleanExtra("dictate",false)) { intent.removeExtra("dictate"); dictate(); }
        else if(draft.data.optBoolean("capturePending")) { draft.data.remove("capturePending"); save(); capture(); }
    }
    @Override protected void onResume() { super.onResume(); if(CompanionBubbleService.active!=null) CompanionBubbleService.active.hideBubble(); }
    private void capture() {
        if(draft.images().length()>=CompanionDraft.MAX_IMAGES||capturePending) return;
        capturePending=true;
        startActivityForResult(((MediaProjectionManager)getSystemService(MEDIA_PROJECTION_SERVICE)).createScreenCaptureIntent(),41);
    }
    @Override protected void onActivityResult(int requestCode,int resultCode,Intent data) {
        super.onActivityResult(requestCode,resultCode,data);
        if(requestCode!=41) return;
        if(resultCode!=RESULT_OK||data==null) { capturePending=false; return; }
        try {
            if(CompanionBubbleService.active==null) throw new IllegalStateException("bubble service required");
            CompanionBubbleService.active.promoteForProjection();
            projection=((MediaProjectionManager)getSystemService(MEDIA_PROJECTION_SERVICE)).getMediaProjection(resultCode,data);
            projection.registerCallback(new MediaProjection.Callback() { @Override public void onStop() { releaseProjection(); } },handler);
            moveTaskToBack(true);
            handler.postDelayed(this::captureFrame,600);
        } catch(Exception e) { captureFailed(); }
    }
    private void captureFrame() {
        try {
            if(projection==null||isDestroyed()) return;
            android.util.DisplayMetrics metrics=getResources().getDisplayMetrics(); Point size=new Point(); getWindowManager().getDefaultDisplay().getRealSize(size);
            // Bound source pixels to the server's 16 MP limit and the phone's memory budget.
            float scale=Math.min(1f,(float)Math.sqrt(4000000d/((double)size.x*size.y))); int width=Math.max(1,(int)(size.x*scale)),height=Math.max(1,(int)(size.y*scale));
            reader=android.media.ImageReader.newInstance(width,height,PixelFormat.RGBA_8888,2);
            reader.setOnImageAvailableListener(source->{
                try(android.media.Image image=source.acquireLatestImage()) {
                    if(image==null||!capturePending) return;
                    android.media.Image.Plane plane=image.getPlanes()[0]; int stride=plane.getPixelStride(); int padding=plane.getRowStride()-stride*width;
                    Bitmap full=Bitmap.createBitmap(width+padding/stride,height,Bitmap.Config.ARGB_8888); full.copyPixelsFromBuffer(plane.getBuffer());
                    Bitmap cropped=Bitmap.createBitmap(full,0,0,width,height); draft.add(cropped); if(cropped!=full) cropped.recycle(); full.recycle();
                    selected=draft.images().length()-1; refreshImages(); capturePending=false;
                    handler.post(()->{releaseProjection(); startActivity(new Intent(this,CompanionDraftActivity.class).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));});
                } catch(Exception e) { captureFailed(); }
            },handler);
            display=projection.createVirtualDisplay("cretli-companion",width,height,metrics.densityDpi,android.hardware.display.DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,reader.getSurface(),null,handler);
            handler.postDelayed(captureTimeout,5000);
        } catch(Exception e) { captureFailed(); }
    }
    private void captureFailed() {
        capturePending=false; releaseProjection(); error();
        if(!isDestroyed()) startActivity(new Intent(this,CompanionDraftActivity.class).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
    }
    private void releaseProjection() {
        handler.removeCallbacks(captureTimeout);
        if(display!=null) { display.release(); display=null; }
        if(reader!=null) { reader.close(); reader=null; }
        if(projection!=null) { MediaProjection old=projection; projection=null; old.stop(); }
    }
    private void dictate() {
        if(busy||listening) return;
        if(checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED) { requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO},42); return; }
        if(!SpeechRecognizer.isRecognitionAvailable(this)) { Toast.makeText(this,R.string.companion_speech_error,Toast.LENGTH_LONG).show(); return; }
        speech=SpeechRecognizer.createSpeechRecognizer(this);
        speech.setRecognitionListener(new RecognitionListener() {
            public void onReadyForSpeech(Bundle p) { Toast.makeText(CompanionDraftActivity.this,R.string.companion_listening,Toast.LENGTH_SHORT).show(); }
            public void onBeginningOfSpeech() {} public void onRmsChanged(float v) {} public void onBufferReceived(byte[] b) {} public void onEndOfSpeech() {} public void onEvent(int type,Bundle p) {} public void onPartialResults(Bundle p) {}
            public void onError(int code) { stopSpeech(); Toast.makeText(CompanionDraftActivity.this,R.string.companion_speech_error,Toast.LENGTH_LONG).show(); }
            public void onResults(Bundle result) { ArrayList<String> values=result.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                if(values!=null&&!values.isEmpty()) { text.append((text.length()>0?"\n":"")+values.get(0)); save(); } stopSpeech(); }
        });
        Intent request=new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH); request.putExtra(RecognizerIntent.EXTRA_LANGUAGE,"pl-PL"); request.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        listening=true; try { speech.startListening(request); } catch(RuntimeException e) { stopSpeech(); error(); }
    }
    private void stopSpeech() { listening=false; if(speech!=null) { speech.destroy(); speech=null; } }
    @Override public void onRequestPermissionsResult(int code,String[] permissions,int[] results) { super.onRequestPermissionsResult(code,permissions,results); if(code==42) { if(results.length>0&&results[0]==PackageManager.PERMISSION_GRANTED) dictate(); else Toast.makeText(this,R.string.companion_speech_error,Toast.LENGTH_LONG).show(); } }
    private void submit(String status) {
        if(busy) return;
        int position=projects.getSelectedItemPosition(); if(position<0||position>=workspaceIds.size()) { Toast.makeText(this,R.string.companion_project_required,Toast.LENGTH_LONG).show(); return; }
        stopSpeech(); save(); setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LOCKED); busy=true; for(Button action:actions) action.setEnabled(false); text.setEnabled(false); images.setEnabled(false); editor.setEnabled(false);
        final String body=draft.body(text.getText().toString()),workspace=workspaceIds.get(position);
        new Thread(()->{try {
            CompanionQueue.enqueue(this,origin,workspace,body,status,draft);
            draft.clear();
            runOnUiThread(()->{Toast.makeText(this,R.string.companion_queued,Toast.LENGTH_LONG).show(); finish(); CompanionQueue.flush(this);});
        } catch(Exception e) { runOnUiThread(()->{busy=false; setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED); for(Button action:actions) action.setEnabled(true); text.setEnabled(true); images.setEnabled(true); editor.setEnabled(true); error();}); }}).start();
    }
    @Override protected void onPause() { stopSpeech(); save(); super.onPause(); }
    @Override protected void onStop() { super.onStop(); if(!capturePending&&CompanionBubbleService.active!=null) CompanionBubbleService.active.restoreBubble(); }
    @Override protected void onDestroy() { handler.removeCallbacksAndMessages(null); releaseProjection(); stopSpeech(); if(editor!=null&&editor.image!=null) editor.image.recycle(); super.onDestroy(); }
}
