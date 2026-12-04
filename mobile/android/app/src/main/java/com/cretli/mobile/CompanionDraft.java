package com.cretli.mobile;

import android.content.Context;
import android.graphics.Bitmap;
import android.util.AtomicFile;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/** Private, origin-bound draft surviving activity recreation and process death. */
final class CompanionDraft {
    static final int MAX_IMAGES=10;
    final File dir;
    final AtomicFile file;
    JSONObject data;
    CompanionDraft(Context context, String origin) throws Exception {
        dir=new File(context.getFilesDir(),"companion-draft-"+UUID.nameUUIDFromBytes(origin.getBytes(StandardCharsets.UTF_8))); if(!dir.exists()&&!dir.mkdirs()) throw new IOException("draft directory");
        file=new AtomicFile(new File(dir,"draft.json"));
        try { data=new JSONObject(new String(file.readFully(),StandardCharsets.UTF_8)); }
        catch(FileNotFoundException e) { data=new JSONObject(); }
        if(!origin.equals(data.optString("origin"))) { clear(); data.put("origin",origin); }
        if(!data.has("images")) data.put("images",new JSONArray());
    }
    JSONArray images() { return data.optJSONArray("images"); }
    void save() throws Exception {
        FileOutputStream out=null;
        try { out=file.startWrite(); out.write(data.toString().getBytes(StandardCharsets.UTF_8)); file.finishWrite(out); }
        catch(Exception e) { if(out!=null) file.failWrite(out); throw e; }
    }
    void add(Bitmap bitmap) throws Exception {
        if(images().length()>=MAX_IMAGES) throw new IllegalStateException("image limit");
        String name=UUID.randomUUID()+".png";
        try(FileOutputStream out=new FileOutputStream(new File(dir,name))) { if(!bitmap.compress(Bitmap.CompressFormat.PNG,100,out)) throw new IOException("image encoding"); }
        images().put(new JSONObject().put("file",name).put("marks",new JSONArray())); save();
    }
    int firstPin(int index) {
        int number=1;
        for(int i=0;i<index;i++) { JSONArray marks=images().optJSONObject(i).optJSONArray("marks"); for(int j=0;j<marks.length();j++) if("pin".equals(marks.optJSONObject(j).optString("tool"))) number++; }
        return number;
    }
    String body(String text) {
        StringBuilder result=new StringBuilder(text.trim()); int number=1;
        for(int i=0;i<images().length();i++) {
            JSONArray marks=images().optJSONObject(i).optJSONArray("marks");
            for(int j=0;j<marks.length();j++) { JSONObject mark=marks.optJSONObject(j); if("pin".equals(mark.optString("tool"))) {
                if(result.length()>0) result.append('\n');
                result.append(number++).append(". ").append(mark.optString("note").replaceAll("[\\r\\n]+"," "));
            } }
        }
        return result.toString();
    }
    void clear() { File[] files=dir.listFiles(); if(files!=null) for(File child:files) child.delete(); data=new JSONObject(); }
}
