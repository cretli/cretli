package com.cretli.mobile;

import static org.junit.Assert.*;
import android.content.Context;
import android.graphics.*;
import android.view.MotionEvent;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.*;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.io.*;

@RunWith(AndroidJUnit4.class)
public class CompanionDraftTest {
    private Context context() { return InstrumentationRegistry.getInstrumentation().getTargetContext(); }
    private Bitmap white() { Bitmap b=Bitmap.createBitmap(200,300,Bitmap.Config.ARGB_8888); b.eraseColor(Color.WHITE); return b; }
    @Test public void notesAreGlobalAcrossImagesAndSurviveReloadWithUndoAndLimit() throws Exception {
        CompanionDraft draft=new CompanionDraft(context(),"https://draft-test.example"); draft.clear(); draft=new CompanionDraft(context(),"https://draft-test.example");
        Bitmap bitmap=white();
        try {
            draft.add(bitmap); draft.add(bitmap);
            draft.images().getJSONObject(0).getJSONArray("marks").put(new JSONObject().put("tool","pin").put("note","First"));
            draft.images().getJSONObject(1).getJSONArray("marks").put(new JSONObject().put("tool","brush"));
            draft.images().getJSONObject(1).getJSONArray("marks").put(new JSONObject().put("tool","pin").put("note","Second\nline"));
            draft.data.put("text","Editable dictation"); draft.save();
            CompanionDraft restored=new CompanionDraft(context(),"https://draft-test.example");
            assertEquals("Editable dictation",restored.data.getString("text"));
            assertEquals(2,restored.firstPin(1)); assertEquals("Description\n1. First\n2. Second line",restored.body("Description"));
            CompanionDraft value=restored;
            InstrumentationRegistry.getInstrumentation().runOnMainSync(()->{
                CompanionAnnotations editor=new CompanionAnnotations(context()); editor.setImage(bitmap,value.images().optJSONObject(1).optJSONArray("marks"),2); editor.undo();
            });
            assertEquals("1. First",restored.body("")); restored.save();
            assertEquals("1. First",new CompanionDraft(context(),"https://draft-test.example").body(""));
            for(int i=restored.images().length();i<10;i++) restored.add(bitmap);
            try { restored.add(bitmap); fail("Eleventh image accepted"); } catch(IllegalStateException expected) { assertEquals(10,restored.images().length()); }
            CompanionDraft other=new CompanionDraft(context(),"https://other-draft-test.example"); assertEquals(0,other.images().length()); other.clear();
        } finally { draft.clear(); bitmap.recycle(); }
    }
    @Test public void queueStoresAllFlattenedJpegsBeforePublishingBatch() throws Exception {
        CompanionDraft draft=new CompanionDraft(context(),"https://queue-draft-test.example"); draft.clear(); draft=new CompanionDraft(context(),"https://queue-draft-test.example");
        Bitmap bitmap=white(); File entry=null;
        try {
            draft.add(bitmap); draft.add(bitmap);
            draft.images().getJSONObject(0).getJSONArray("marks").put(new JSONObject().put("tool","pin").put("x",50).put("y",60).put("note","Keep this note"));
            entry=CompanionQueue.enqueue(context(),"https://queue-draft-test.example","workspace","Description\n1. Keep this note","idea",draft);
            JSONObject queued=new JSONObject(new String(java.nio.file.Files.readAllBytes(entry.toPath()),java.nio.charset.StandardCharsets.UTF_8));
            assertEquals("Description\n1. Keep this note",queued.getString("text"));
            assertEquals(2,queued.getJSONArray("images").length());
            for(int i=0;i<2;i++) {
                File image=new File(entry.getParentFile(),queued.getJSONArray("images").getString(i));
                byte[] bytes=java.nio.file.Files.readAllBytes(image.toPath()); assertEquals(0xff,bytes[0]&255); assertEquals(0xd8,bytes[1]&255);
                Bitmap jpeg=BitmapFactory.decodeByteArray(bytes,0,bytes.length); assertNotNull(jpeg);
                assertEquals(200,jpeg.getWidth());
                if(i==0) assertTrue(Color.red(jpeg.getPixel(53,63))>Color.green(jpeg.getPixel(53,63)));
                jpeg.recycle();
            }
        } finally {
            if(entry!=null) {
                String prefix=entry.getName().replace(".json",""); File[] files=entry.getParentFile().listFiles((dir,name)->name.startsWith(prefix));
                if(files!=null) for(File file:files) file.delete();
            }
            draft.clear(); bitmap.recycle();
        }
    }
    @Test public void everyToolRendersIntoJpegAndUndoRemovesItAtScaledCoordinates() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync(()->{
            Bitmap bitmap=white(); CompanionAnnotations editor=new CompanionAnnotations(context());
            editor.layout(0,0,400,600);
            for(String tool:new String[]{"rectangle","arrow","brush","pin"}) {
                editor.setImage(bitmap,new JSONArray(),3); editor.tool=tool;
                Bitmap preview=Bitmap.createBitmap(400,600,Bitmap.Config.ARGB_8888); editor.draw(new Canvas(preview)); preview.recycle();
                if(tool.equals("pin")) editor.pin(50,60,"Note");
                else {
                    editor.onTouchEvent(MotionEvent.obtain(0,0,MotionEvent.ACTION_DOWN,100,120,0));
                    editor.onTouchEvent(MotionEvent.obtain(0,1,MotionEvent.ACTION_MOVE,200,240,0));
                    editor.onTouchEvent(MotionEvent.obtain(0,2,MotionEvent.ACTION_UP,300,360,0));
                }
                assertEquals(1,editor.marks.length()); assertEquals(50,editor.marks.optJSONObject(0).optDouble("x"),0.01);
                Bitmap flattened=editor.flatten(); boolean colored=false;
                for(int y=0;y<300;y++) for(int x=0;x<200;x++) if(flattened.getPixel(x,y)!=Color.WHITE) colored=true;
                assertTrue(tool,colored);
                ByteArrayOutputStream bytes=new ByteArrayOutputStream(); assertTrue(flattened.compress(Bitmap.CompressFormat.JPEG,82,bytes));
                Bitmap jpeg=BitmapFactory.decodeByteArray(bytes.toByteArray(),0,bytes.size()); assertEquals(200,jpeg.getWidth()); assertEquals(300,jpeg.getHeight()); jpeg.recycle(); flattened.recycle();
                editor.undo(); flattened=editor.flatten(); assertEquals(Color.WHITE,flattened.getPixel(50,60)); assertEquals(0,editor.marks.length()); flattened.recycle();
            }
            bitmap.recycle();
        });
    }
}
