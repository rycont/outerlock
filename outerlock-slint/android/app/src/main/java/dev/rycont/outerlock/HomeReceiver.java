package dev.rycont.outerlock;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.SystemClock;
import java.util.concurrent.TimeUnit;

public final class HomeReceiver extends BroadcastReceiver {
    static { RuntimeBootstrap.loadLibrary(); }
    private static native boolean runArrival(PhoneServices services,String generation);
    @Override public void onReceive(Context context, Intent intent) {
        Context app=context.getApplicationContext();
        PhoneServices services=new PhoneServices(app,null);
        String generation=services.consumeHomeArrival(intent);
        if(generation==null)return;
        ConnectivityManager manager=app.getSystemService(ConnectivityManager.class);
        Network network=manager==null?null:manager.getActiveNetwork();
        NetworkCapabilities caps=network==null?null:manager.getNetworkCapabilities(network);
        if(caps==null||!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED))return;
        long started=SystemClock.elapsedRealtime();
        PendingResult pending=goAsync();
        new Thread(()->{
            try {
                if(RuntimeBootstrap.loadCached(app) && SystemClock.elapsedRealtime()-started<TimeUnit.SECONDS.toMillis(1) && runArrival(services,generation))
                    OuterlockJobs.enqueue(app,OuterlockJobs.POLICY,false);
            } finally { pending.finish(); }
        },"outerlock-arrival").start();
    }
}
