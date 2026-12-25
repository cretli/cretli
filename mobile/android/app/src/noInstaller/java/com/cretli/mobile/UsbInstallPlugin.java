package com.cretli.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;

public abstract class UsbInstallPlugin extends Plugin {
    static final boolean ENABLED = false;
    static boolean accepts(String command) { return false; }
    static JSObject installHelper(MainActivity activity, String workspace) { return new JSObject(); }
}
