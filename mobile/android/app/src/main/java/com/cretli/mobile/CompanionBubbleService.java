package com.cretli.mobile;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.IBinder;
import android.view.*;
import android.widget.TextView;
import androidx.core.app.NotificationCompat;

/** User-controlled foreground service for the draggable companion bubble. */
public final class CompanionBubbleService extends Service {
    static CompanionBubbleService active;
    private WindowManager windows; private View bubble; private WindowManager.LayoutParams layout;
    @Override public void onCreate() {
        super.onCreate(); active=this; windows=getSystemService(WindowManager.class); createChannel();
        // Never activate media projection before the user's capture consent.
        if (Build.VERSION.SDK_INT >= 29) startForeground(71, notification(), foregroundTypes(Build.VERSION.SDK_INT, false));
        else startForeground(71, notification());
        showBubble();
    }
    void promoteForProjection() {
        // Called only after RESULT_OK, before obtaining the MediaProjection instance.
        if (Build.VERSION.SDK_INT >= 29) startForeground(71, notification(), foregroundTypes(Build.VERSION.SDK_INT, true));
    }
    static int foregroundTypes(int sdk, boolean projectionGranted) {
        int types=sdk>=34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0;
        if (sdk>=29 && projectionGranted) types|=ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
        return types;
    }
    private Notification notification() {
        return new NotificationCompat.Builder(this,"companion-bubble").setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.companion_running)).setOngoing(true).build();
    }
    private void showBubble() {
        if (bubble != null) return;
        TextView view = new TextView(this); view.setText("C"); view.setTextColor(0xffffffff); view.setTextSize(20); view.setGravity(Gravity.CENTER); view.setBackgroundResource(R.drawable.companion_bubble);
        int type = Build.VERSION.SDK_INT >= 26 ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY : WindowManager.LayoutParams.TYPE_PHONE;
        layout = new WindowManager.LayoutParams(56, 56, type, WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN, PixelFormat.TRANSLUCENT);
        layout.gravity = Gravity.TOP | Gravity.START; layout.x = 12; layout.y = 180;
        view.setOnTouchListener(new View.OnTouchListener() {
            float sx, sy; int ox, oy; boolean dragged, held;
            final android.os.Handler handler=new android.os.Handler(android.os.Looper.getMainLooper());
            final Runnable longPress=()->{ held=true; openDraft(true); };
            public boolean onTouch(View v, MotionEvent e) {
                switch(e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        sx=e.getRawX(); sy=e.getRawY(); ox=layout.x; oy=layout.y; dragged=false; held=false;
                        handler.postDelayed(longPress,ViewConfiguration.getLongPressTimeout()); return true;
                    case MotionEvent.ACTION_MOVE:
                        if(held) return true;
                        int slop=ViewConfiguration.get(CompanionBubbleService.this).getScaledTouchSlop();
                        if(Math.hypot(e.getRawX()-sx,e.getRawY()-sy)>slop) { dragged=true; handler.removeCallbacks(longPress); }
                        if(dragged&&bubble!=null) { layout.x=ox+(int)(e.getRawX()-sx); layout.y=oy+(int)(e.getRawY()-sy); windows.updateViewLayout(bubble,layout); } return true;
                    case MotionEvent.ACTION_UP:
                        handler.removeCallbacks(longPress); if(!held) { if(dragged) snap(); else openDraft(false); } return true;
                    case MotionEvent.ACTION_CANCEL: handler.removeCallbacks(longPress); return true;
                    default: return true;
                }
            }
        });
        bubble=view; windows.addView(view, layout);
    }
    private void openDraft(boolean dictate) {
        startActivity(new Intent(this,CompanionDraftActivity.class).putExtra("dictate",dictate)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
    }
    private void snap() { layout.x = layout.x < getResources().getDisplayMetrics().widthPixels/2 ? 0 : getResources().getDisplayMetrics().widthPixels-56; windows.updateViewLayout(bubble,layout); }
    void hideBubble() { if (bubble != null) { windows.removeView(bubble); bubble=null; } }
    void restoreBubble() { showBubble(); }
    @Override public int onStartCommand(Intent intent,int flags,int id) { if(intent!=null && "stop".equals(intent.getAction())) stopSelf(); return START_STICKY; }
    @Override public void onDestroy() { hideBubble(); active=null; super.onDestroy(); }
    @Override public IBinder onBind(Intent intent) { return null; }
    private void createChannel() { if(Build.VERSION.SDK_INT>=26) getSystemService(NotificationManager.class).createNotificationChannel(new NotificationChannel("companion-bubble",getString(R.string.companion_running),NotificationManager.IMPORTANCE_LOW)); }
}
