package com.cretli.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Only the bundled bootstrap WebView owns a Capacitor bridge. */
@CapacitorPlugin(name = "CretliBootstrap")
public class CretliBootstrapPlugin extends Plugin {
    private void dispatch(PluginCall call, String action) {
        getActivity().runOnUiThread(() -> {
            if (!"https://localhost/".equals(getBridge().getWebView().getUrl())) {
                call.reject("Untrusted bootstrap", "UNTRUSTED_ORIGIN");
                return;
            }
            MainActivity activity = (MainActivity) getActivity();
            switch (action) {
                case "connect": activity.connect(call.getString("server", "")); break;
                case "retry": activity.retry(); break;
                case "return": activity.returnToServer(); break;
                default: break;
            }
            JSObject state = activity.state();
            call.resolve(state);
        });
    }
    @PluginMethod public void getState(PluginCall call) { dispatch(call, "state"); }
    @PluginMethod public void connect(PluginCall call) { dispatch(call, "connect"); }
    @PluginMethod public void retry(PluginCall call) { dispatch(call, "retry"); }
    @PluginMethod public void returnToServer(PluginCall call) { dispatch(call, "return"); }
}
