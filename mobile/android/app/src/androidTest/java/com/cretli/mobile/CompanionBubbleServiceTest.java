package com.cretli.mobile;

import static org.junit.Assert.*;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.provider.Settings;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@RunWith(AndroidJUnit4.class)
public class CompanionBubbleServiceTest {
    @Test public void foregroundTypesRequireConsentAndPreserveSpecialUse() {
        int special=ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE;
        int projection=ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
        for(int sdk:new int[]{24,28,29,33,34,36,37}) {
            assertEquals(sdk>=34?special:0,CompanionBubbleService.foregroundTypes(sdk,false));
            assertEquals((sdk>=34?special:0)|(sdk>=29?projection:0),CompanionBubbleService.foregroundTypes(sdk,true));
        }
    }

    /** Starts only the bubble; neither capture consent nor microphone access is requested. */
    @Test public void serviceStartsBeforeProjectionConsentWithoutProjectionType() throws Exception {
        Instrumentation instrumentation=InstrumentationRegistry.getInstrumentation();
        Context context=instrumentation.getTargetContext();
        UiAutomation automation=instrumentation.getUiAutomation();
        String packageName=context.getPackageName();
        String previous=shell(automation,"appops get "+packageName+" SYSTEM_ALERT_WINDOW");
        Matcher mode=Pattern.compile("SYSTEM_ALERT_WINDOW: (allow|deny|ignore|default|foreground|errored)").matcher(previous);
        String restoreMode=mode.find()?mode.group(1):"default";
        boolean grantOverlay=!Settings.canDrawOverlays(context);
        Intent service=new Intent(context,CompanionBubbleService.class);
        boolean started=false;
        assertNull("Do not interfere with an already running user service",CompanionBubbleService.active);
        try {
            if(grantOverlay) shell(automation,"appops set "+packageName+" SYSTEM_ALERT_WINDOW allow");
            assertTrue("Overlay permission is required to exercise the real startup path",Settings.canDrawOverlays(context));
            automation.adoptShellPermissionIdentity("android.permission.START_FOREGROUND_SERVICES_FROM_BACKGROUND");
            if(Build.VERSION.SDK_INT>=26) context.startForegroundService(service); else context.startService(service);
            started=true;
            long deadline=SystemClock.uptimeMillis()+5000;
            while(CompanionBubbleService.active==null&&SystemClock.uptimeMillis()<deadline) SystemClock.sleep(25);
            instrumentation.waitForIdleSync();
            instrumentation.runOnMainSync(()->{
                CompanionBubbleService running=CompanionBubbleService.active;
                assertNotNull("Service must survive onCreate before projection consent",running);
                if(Build.VERSION.SDK_INT>=29) {
                    assertEquals(CompanionBubbleService.foregroundTypes(Build.VERSION.SDK_INT,false),running.getForegroundServiceType());
                    assertEquals(0,running.getForegroundServiceType()&ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
                }
            });
        } finally {
            if(started) { context.stopService(service); instrumentation.waitForIdleSync(); }
            automation.dropShellPermissionIdentity();
            if(grantOverlay) shell(automation,"appops set "+packageName+" SYSTEM_ALERT_WINDOW "+restoreMode);
        }
    }
    private String shell(UiAutomation automation,String command) throws Exception {
        try(ParcelFileDescriptor descriptor=automation.executeShellCommand(command);
            FileInputStream in=new FileInputStream(descriptor.getFileDescriptor());
            ByteArrayOutputStream out=new ByteArrayOutputStream()) {
            byte[] buffer=new byte[1024]; int count;
            while((count=in.read(buffer))!=-1) out.write(buffer,0,count);
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }
}
