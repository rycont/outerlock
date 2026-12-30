package dev.rycont.outerlock;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.OutOfQuotaPolicy;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.util.concurrent.TimeUnit;

public final class OuterlockJobs extends Worker {
    static final int POLICY=1, PUSHED=4;
    static { RuntimeBootstrap.loadLibrary(); }
    public OuterlockJobs(@NonNull Context context,@NonNull WorkerParameters params){super(context,params);}
    private static native boolean runNative(PhoneServices services,int kind);
    @NonNull @Override public Result doWork(){
        int kind=getInputData().getInt("kind",0);
        if(kind!=POLICY&&kind!=PUSHED)return Result.failure();
        // A launch can leave a runtime staged but not yet committed, so background
        // work adopts one the way the window does: staged first, committed second,
        // and never over the network.
        boolean loaded=RuntimeBootstrap.startCached(getApplicationContext());
        boolean ran=loaded&&runNative(new PhoneServices(getApplicationContext(),null),kind);
        android.util.Log.i("OuterlockJobs","work kind="+kind+" runtime="+loaded+" ran="+ran+" attempt="+getRunAttemptCount());
        if(ran)return Result.success();
        return getRunAttemptCount()<4?Result.retry():Result.failure();
    }
    /**
     * The server can lock while the window is closed, so the phone has to read
     * the policy on its own. Fifteen minutes is the shortest interval Android
     * allows for periodic work.
     */
    static void schedulePeriodic(Context context){
        PeriodicWorkRequest request=new PeriodicWorkRequest.Builder(OuterlockJobs.class,15,TimeUnit.MINUTES)
            .setInputData(new Data.Builder().putInt("kind",POLICY).build())
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build();
        WorkManager.getInstance(context).enqueueUniquePeriodicWork("outerlock-policy",ExistingPeriodicWorkPolicy.KEEP,request);
    }
    static void enqueue(Context context,int kind,boolean urgent){
        OneTimeWorkRequest.Builder request=new OneTimeWorkRequest.Builder(OuterlockJobs.class)
            .setInputData(new Data.Builder().putInt("kind",kind).build())
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL,10,TimeUnit.SECONDS);
        if(urgent)request.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST);
        // Keep a dirty hint queued while any currently running reconciliation finishes.
        WorkManager.getInstance(context).enqueueUniqueWork("outerlock-"+kind,ExistingWorkPolicy.APPEND_OR_REPLACE,request.build());
    }
}
