package com.cretli.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;

public abstract class UsbInstallPlugin extends Plugin {
    static final boolean ENABLED = true;
    static boolean accepts(String command) { return "usbAdbInstall".equals(command); }

    protected abstract void dispatch(PluginCall call, String action);
    @PluginMethod public void install(PluginCall call) { dispatch(call, "install"); }

    static JSObject installHelper(MainActivity activity, String workspace) {
        String cookie = activity.sessionCookie();
        if (cookie == null || workspace.trim().isEmpty() || !activity.hasWindowFocus()) return new JSObject();
        return activity.usbHelper().install(new UsbHelperDownload(activity.serverOrigin(), cookie, workspace));
    }
}
