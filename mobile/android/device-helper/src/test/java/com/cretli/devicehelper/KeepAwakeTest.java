package com.cretli.devicehelper;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class KeepAwakeTest {
    @Test
    public void chargingModeNeedsPowerAndAlwaysDoesNot() {
        assertTrue(KeepAwake.wanted(KeepAwake.CHARGING, true, true, false));
        assertFalse(KeepAwake.wanted(KeepAwake.CHARGING, false, true, false));
        assertTrue(KeepAwake.wanted(KeepAwake.ALWAYS, false, true, false));
        assertFalse(KeepAwake.wanted(KeepAwake.OFF, true, true, false));
    }

    @Test
    public void aLockedOrDarkScreenIsLeftAlone() {
        for (int mode : new int[] {KeepAwake.OFF, KeepAwake.CHARGING, KeepAwake.ALWAYS}) {
            assertFalse(KeepAwake.wanted(mode, true, false, false));
            assertFalse(KeepAwake.wanted(mode, true, true, true));
        }
    }

    @Test
    public void theLabelsFollowTheModeNumbers() {
        assertEquals(R.string.awake_off, StatusActivity.AWAKE_LABELS[KeepAwake.OFF]);
        assertEquals(R.string.awake_charging, StatusActivity.AWAKE_LABELS[KeepAwake.CHARGING]);
        assertEquals(R.string.awake_always, StatusActivity.AWAKE_LABELS[KeepAwake.ALWAYS]);
    }
}
