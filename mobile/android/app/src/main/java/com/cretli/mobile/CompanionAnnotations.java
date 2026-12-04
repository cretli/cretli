package com.cretli.mobile;

import android.content.Context;
import android.graphics.*;
import android.view.MotionEvent;
import android.view.View;
import org.json.*;

/** Image-coordinate annotations shared by the preview and JPEG renderer. */
final class CompanionAnnotations extends View {
    interface PinRequest { void request(float x, float y); }
    Bitmap image;
    JSONArray marks = new JSONArray();
    String tool = "brush";
    int firstPin = 1;
    Runnable changed = () -> {};
    PinRequest pinRequest;
    private JSONObject gesture;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF bounds = new RectF();

    CompanionAnnotations(Context context) { super(context); setContentDescription(context.getString(R.string.companion_editor)); }
    void setImage(Bitmap value, JSONArray annotations, int pin) { image=value; marks=annotations; firstPin=pin; invalidate(); }
    void undo() {
        if (marks.length()==0) return;
        marks.remove(marks.length()-1); changed.run(); invalidate();
    }
    void pin(float x, float y, String note) {
        if (note.trim().isEmpty()) return;
        try { JSONObject mark=new JSONObject(); mark.put("tool","pin"); mark.put("x",x); mark.put("y",y); mark.put("note",note.trim()); marks.put(mark); changed.run(); invalidate(); }
        catch(JSONException e) { throw new IllegalStateException(e); }
    }
    @Override protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        if(image==null) return;
        float scale=Math.min((float)getWidth()/image.getWidth(),(float)getHeight()/image.getHeight());
        float left=(getWidth()-image.getWidth()*scale)/2, top=(getHeight()-image.getHeight()*scale)/2;
        bounds.set(left,top,left+image.getWidth()*scale,top+image.getHeight()*scale);
        canvas.save(); canvas.translate(left,top); canvas.scale(scale,scale);
        render(canvas); canvas.restore();
    }
    private void render(Canvas canvas) {
        canvas.drawBitmap(image,0,0,null);
        int number=firstPin;
        for(int i=0;i<marks.length();i++) {
            JSONObject m=marks.optJSONObject(i); if(m==null) continue;
            drawMark(canvas,m,number); if("pin".equals(m.optString("tool"))) number++;
        }
        if(gesture!=null) drawMark(canvas,gesture,number);
    }
    private void drawMark(Canvas c,JSONObject m,int number) {
        float unit=Math.max(2,image.getWidth()/200f);
        paint.setColor(Color.RED); paint.setStrokeWidth(unit); paint.setStyle(Paint.Style.STROKE); paint.setStrokeCap(Paint.Cap.ROUND); paint.setStrokeJoin(Paint.Join.ROUND);
        float x=(float)m.optDouble("x"),y=(float)m.optDouble("y"),ex=(float)m.optDouble("ex",x),ey=(float)m.optDouble("ey",y);
        switch(m.optString("tool")) {
            case "rectangle": c.drawRect(Math.min(x,ex),Math.min(y,ey),Math.max(x,ex),Math.max(y,ey),paint); break;
            case "arrow":
                c.drawLine(x,y,ex,ey,paint); double angle=Math.atan2(ey-y,ex-x); float head=unit*8;
                c.drawLine(ex,ey,ex-head*(float)Math.cos(angle-0.5),ey-head*(float)Math.sin(angle-0.5),paint);
                c.drawLine(ex,ey,ex-head*(float)Math.cos(angle+0.5),ey-head*(float)Math.sin(angle+0.5),paint); break;
            case "pin":
                paint.setStyle(Paint.Style.FILL); c.drawCircle(x,y,unit*6,paint);
                paint.setColor(Color.WHITE); paint.setTextSize(unit*7); paint.setTextAlign(Paint.Align.CENTER);
                c.drawText(String.valueOf(number),x,y-(paint.ascent()+paint.descent())/2,paint); break;
            default:
                JSONArray points=m.optJSONArray("points"); if(points==null) break;
                Path path=new Path(); path.moveTo(x,y);
                for(int p=0;p<points.length();p+=2) path.lineTo((float)points.optDouble(p),(float)points.optDouble(p+1));
                if(points.length()==2) c.drawPoint(x,y,paint); else c.drawPath(path,paint);
        }
    }
    Bitmap flatten() {
        Bitmap result=Bitmap.createBitmap(image.getWidth(),image.getHeight(),Bitmap.Config.ARGB_8888);
        Canvas canvas=new Canvas(result); canvas.drawColor(Color.WHITE); render(canvas); return result;
    }
    @Override public boolean onTouchEvent(MotionEvent event) {
        if(!isEnabled() || image==null || bounds.isEmpty()) return false;
        float x=Math.max(0,Math.min(image.getWidth(),(event.getX()-bounds.left)*image.getWidth()/bounds.width()));
        float y=Math.max(0,Math.min(image.getHeight(),(event.getY()-bounds.top)*image.getHeight()/bounds.height()));
        try {
            switch(event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    if(!bounds.contains(event.getX(),event.getY())) return false;
                    if("pin".equals(tool)) { if(pinRequest!=null) pinRequest.request(x,y); return true; }
                    gesture=new JSONObject(); gesture.put("tool",tool); gesture.put("x",x); gesture.put("y",y); gesture.put("points",new JSONArray().put(x).put(y)); break;
                case MotionEvent.ACTION_MOVE:
                case MotionEvent.ACTION_UP:
                    if(gesture==null) return true;
                    gesture.put("ex",x); gesture.put("ey",y); gesture.getJSONArray("points").put(x).put(y);
                    if(event.getActionMasked()==MotionEvent.ACTION_UP) { marks.put(gesture); gesture=null; changed.run(); performClick(); } break;
                case MotionEvent.ACTION_CANCEL: gesture=null; break;
            }
        } catch(JSONException e) { throw new IllegalStateException(e); }
        invalidate(); return true;
    }
    @Override public boolean performClick() { super.performClick(); return true; }
}
