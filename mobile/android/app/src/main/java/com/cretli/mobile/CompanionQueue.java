package com.cretli.mobile;

import android.content.Context;
import android.graphics.*;
import android.util.AtomicFile;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/** Durable JPEG batches; only one replay worker may advance the upload cursor. */
final class CompanionQueue {
    private static final AtomicBoolean flushing=new AtomicBoolean();
    private static final AtomicBoolean flushAgain=new AtomicBoolean();
    static File enqueue(Context context,String origin,String workspace,String text,String status,CompanionDraft draft) throws Exception {
        File dir=new File(context.getFilesDir(),"companion-queue"); if(!dir.exists()&&!dir.mkdirs()) throw new IOException("queue directory");
        JSONArray images=new JSONArray(); String key=UUID.randomUUID().toString();
        try {
            for(int i=0;i<draft.images().length();i++) {
                JSONObject source=draft.images().getJSONObject(i);
                Bitmap bitmap=BitmapFactory.decodeFile(new File(draft.dir,source.getString("file")).getPath());
                if(bitmap==null) throw new IOException("missing draft image");
                CompanionAnnotations renderer=new CompanionAnnotations(context); renderer.setImage(bitmap,source.getJSONArray("marks"),draft.firstPin(i));
                Bitmap flat=null;
                String name=key+"-"+i+".jpg"; images.put(name);
                try(FileOutputStream out=new FileOutputStream(new File(dir,name))) {
                    flat=renderer.flatten(); if(!flat.compress(Bitmap.CompressFormat.JPEG,82,out)) throw new IOException("JPEG encoding");
                } finally { if(flat!=null) flat.recycle(); bitmap.recycle(); }
            }
            JSONObject item=new JSONObject().put("origin",origin).put("workspaceId",workspace).put("text",text).put("status",status).put("idempotencyKey",key).put("images",images);
            File entry=new File(dir,key+".json"); write(entry,item); return entry;
        } catch(Exception e) { for(int i=0;i<images.length();i++) new File(dir,images.optString(i)).delete(); throw e; }
    }
    static void flush(Context context) {
        flushAgain.set(true);
        if(!flushing.compareAndSet(false,true)) return;
        Context app=context.getApplicationContext();
        new Thread(()->{
            try {
                while(flushAgain.getAndSet(false)) {
                File dir=new File(app.getFilesDir(),"companion-queue"); File[] entries=dir.listFiles((d,n)->n.endsWith(".json")); if(entries==null) return;
                for(File entry:entries) { try {
                    JSONObject item=new JSONObject(new String(new AtomicFile(entry).readFully(),StandardCharsets.UTF_8));
                    String origin=item.getString("origin"),token=new CompanionStore(app).token(origin);
                    if(!item.has("todoId")) {
                        JSONObject body=new JSONObject().put("workspaceId",item.getString("workspaceId")).put("text",item.optString("text")).put("status",item.optString("status","idea")).put("idempotencyKey",item.getString("idempotencyKey"));
                        item.put("todoId",CompanionApi.request(origin,"/api/companion/reports","POST",body,token).getString("todoId")); write(entry,item);
                    }
                    JSONArray images=item.optJSONArray("images");
                    // Read the stage 3a single-image queue format as well.
                    if(images==null) { images=new JSONArray(); if(!item.optString("image").isEmpty()) images.put(item.getString("image")); }
                    for(int i=item.optInt("nextImage");i<images.length();i++) {
                        File image=new File(dir,images.getString(i));
                        JSONObject attach=new JSONObject().put("base64",android.util.Base64.encodeToString(readBytes(image),android.util.Base64.NO_WRAP)).put("filename","companion-screenshot-"+(i+1)+".jpg");
                        CompanionApi.request(origin,"/api/companion/reports/"+item.getString("todoId")+"/attachments","POST",attach,token);
                        item.put("nextImage",i+1); write(entry,item);
                    }
                    for(int i=0;i<images.length();i++) new File(dir,images.getString(i)).delete(); new AtomicFile(entry).delete();
                } catch(Exception ignored) { /* Keep the batch and cursor for the next network recovery. */ } }
                }
            } finally { flushing.set(false); if(flushAgain.get()) flush(app); }
        },"companion-upload").start();
    }
    private static void write(File file,JSONObject item) throws Exception {
        AtomicFile atomic=new AtomicFile(file); FileOutputStream out=null;
        try { out=atomic.startWrite(); out.write(item.toString().getBytes(StandardCharsets.UTF_8)); atomic.finishWrite(out); }
        catch(Exception e) { if(out!=null) atomic.failWrite(out); throw e; }
    }
    private static byte[] readBytes(File file) throws Exception { try(FileInputStream in=new FileInputStream(file); ByteArrayOutputStream out=new ByteArrayOutputStream()) { byte[] buffer=new byte[8192]; int n; while((n=in.read(buffer))!=-1) out.write(buffer,0,n); return out.toByteArray(); } }
}
