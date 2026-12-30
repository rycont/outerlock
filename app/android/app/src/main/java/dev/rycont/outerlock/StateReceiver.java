package dev.rycont.outerlock;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class StateReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            new PhoneServices(context, null).restoreHome();
            OuterlockJobs.schedulePeriodic(context);
            OuterlockJobs.enqueue(context, OuterlockJobs.POLICY, false);
        }
    }
}
