package com.cretli.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Capacitor plugin exposing the native USB ADB helper to the bundled bootstrap WebView.
 * The remote Cretli WebView accesses the same helper through the authenticated
 * `cretliMobileTransport` WebMessage channel in MainActivity.
 */
@CapacitorPlugin(name = "UsbAdbHelper")
public class UsbAdbHelperPlugin extends UsbInstallPlugin {
    protected void dispatch(PluginCall call, String action) {
        getActivity().runOnUiThread(() -> {
            if (!"https://localhost/".equals(getBridge().getWebView().getUrl())) {
                call.reject("Untrusted origin", "UNTRUSTED_ORIGIN");
                return;
            }
            MainActivity activity = (MainActivity) getActivity();
            JSObject result = "install".equals(action)
                    ? UsbInstallPlugin.installHelper(activity, call.getString("workspaceFolder", "")) : activity.usbAdbAction(action);
            call.resolve(result);
        });
    }

    @PluginMethod public void getState(PluginCall call) { dispatch(call, "status"); }
    @PluginMethod public void start(PluginCall call) { dispatch(call, "start"); }
    @PluginMethod public void retry(PluginCall call) { dispatch(call, "retry"); }
    @PluginMethod public void reset(PluginCall call) { dispatch(call, "reset"); }
    @PluginMethod public void openUsbSettings(PluginCall call) { dispatch(call, "openUsbSettings"); }
}
