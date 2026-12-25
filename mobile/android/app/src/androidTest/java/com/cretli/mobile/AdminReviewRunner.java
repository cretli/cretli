package com.cretli.mobile;

import android.app.Activity;
import android.os.Bundle;
import androidx.test.runner.AndroidJUnitRunner;

/** Exercise the real dialog in its restored state, which never starts pairing or signing. */
public final class AdminReviewRunner extends AndroidJUnitRunner {
    @Override public void callActivityOnCreate(Activity activity, Bundle state) {
        super.callActivityOnCreate(activity, activity instanceof AdminActivity ? new Bundle() : state);
    }
}
