package com.cretli.guifixture;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import java.io.IOException;
import org.json.JSONException;

/** Test-only reset before a trial: deterministic data and a zeroed mutation counter. */
public class ResetReceiver extends BroadcastReceiver {
    static final String ACTION = "com.cretli.guifixture.RESET";
    static final int RESULT_DONE = 1;

    @Override
    public void onReceive(Context context, Intent intent) {
        String trialId = intent.getStringExtra("trialId");
        if (!ACTION.equals(intent.getAction()) || trialId == null || !trialId.matches("[A-Za-z0-9._-]{1,64}")) return;
        try {
            FixtureState.reset(context, trialId);
        } catch (IOException | JSONException e) {
            throw new IllegalStateException(e);
        }
        MainActivity.onStateReset();
        setResultCode(RESULT_DONE);
    }
}
