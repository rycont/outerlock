package dev.rycont.outerlock;

import android.Manifest;
import android.app.NativeActivity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Process;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import android.widget.Toast;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.GetPublicKeyCredentialOption;
import androidx.credentials.PublicKeyCredential;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;

public final class OuterlockActivity extends NativeActivity {
    private PhoneServices services;
    private volatile boolean active;
    private CancellationSignal passkeyRequest;
    private boolean updateChecked;
    private static final String PASSKEY_TAG = "OuterlockPasskey";
    private static native void nativePasskeyResult(String flowId, String assertion, boolean cancelled);

    @Override protected void onResume(){super.onResume();active=true;}
    @Override protected void onPause(){active=false;super.onPause();}
    boolean uiIsActive(){return active;}

    @Override protected void onCreate(Bundle saved) {
        services = new PhoneServices(this, this);
        // A staged runtime wins here, and the launch still stays offline: the
        // window opens on the saved session without waiting for an update check.
        boolean ready = RuntimeBootstrap.startCached(this);
        super.onCreate(saved);
        if (!ready) {
            startActivity(new Intent(this, RuntimeLauncherActivity.class));
            finish();
            return;
        }
        requestBatteryExemption();
        OuterlockPush.refreshToken(this);
        // Ask for the Shizuku grant while a window is in front of him; the request
        // cannot be raised from background work.
        new Thread(() -> ShellBridge.ensure(), "outerlock-shizuku").start();
        OuterlockJobs.schedulePeriodic(this);
        checkForUpdate();
    }

    /** Samsung's freezer defers this app's alarms and freezes the process, which
     *  is what stops a lock from being applied on time. Ask once for the
     *  battery-optimization exemption so the lock window can keep working. */
    private void requestBatteryExemption() {
        android.os.PowerManager power = getSystemService(android.os.PowerManager.class);
        boolean exempt = power != null && power.isIgnoringBatteryOptimizations(getPackageName());
        android.util.Log.i("OuterlockPower", "battery exemption=" + exempt);
        if (exempt) return;
        android.content.SharedPreferences prefs = getSharedPreferences("outerlock", MODE_PRIVATE);
        if (prefs.getBoolean("batteryAsked", false)) return;
        prefs.edit().putBoolean("batteryAsked", true).apply();
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:" + getPackageName())));
        } catch (Throwable ignored) {
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Throwable ignoredToo) {
                // Nothing else to try; the apply path still runs when the process is awake.
            }
        }
    }

    private void checkForUpdate() {
        if (updateChecked) return;
        updateChecked = true;
        Context context = getApplicationContext();
        new Thread(() -> {
            int outcome = RuntimeBootstrap.update(context, active);
            if (outcome == 1) runOnUiThread(this::restartWithStagedRuntime);
        }, "outerlock-update").start();
    }

    /** The staged runtime only takes effect in a new process. */
    private void restartWithStagedRuntime() {
        if (isFinishing() || isDestroyed()) return;
        Context context = getApplicationContext();
        AlarmManager manager = context.getSystemService(AlarmManager.class);
        if (manager == null) return;
        PendingIntent relaunch = PendingIntent.getActivity(context, 0,
            new Intent(context, OuterlockActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        manager.set(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + 300, relaunch);
        Process.killProcess(Process.myPid());
    }

    public PhoneServices services() { return services; }

    boolean requestPasskey(String flowId, String options) {
        if (!active || flowId == null || !flowId.matches("[A-Za-z0-9_-]{16,128}") ||
            options == null || options.length() > 12288) {
            Log.w(PASSKEY_TAG, "request refused active=" + active
                + " flow=" + (flowId == null ? "null" : "present")
                + " options=" + (options == null ? -1 : options.length()));
            return false;
        }
        Log.i(PASSKEY_TAG, "request flow=" + flowId.substring(0, 6) + " options=" + options.length());
        runOnUiThread(() -> {
            CancellationSignal old = passkeyRequest;
            CancellationSignal current = new CancellationSignal();
            passkeyRequest = current;
            if (old != null) old.cancel();
            try {
                GetCredentialRequest request = new GetCredentialRequest.Builder()
                    .addCredentialOption(new GetPublicKeyCredentialOption(options))
                    .build();
                CredentialManager.create(this).getCredentialAsync(this, request, current, this::runOnUiThread,
                    new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                        @Override public void onResult(GetCredentialResponse response) {
                            if (passkeyRequest != current) return;
                            passkeyRequest = null;
                            String assertion = response.getCredential() instanceof PublicKeyCredential
                                ? ((PublicKeyCredential) response.getCredential()).getAuthenticationResponseJson() : null;
                            Log.i(PASSKEY_TAG, "result credential="
                                + response.getCredential().getClass().getSimpleName()
                                + " assertion=" + (assertion == null ? "null" : assertion.length()));
                            nativePasskeyResult(flowId, assertion, false);
                        }
                        @Override public void onError(GetCredentialException error) {
                            if (passkeyRequest != current) return;
                            passkeyRequest = null;
                            // The reason the sheet failed is the only way to tell a missing
                            // provider from a rejected association, so it goes to the log and
                            // to the screen instead of disappearing with the callback.
                            String why = error.getClass().getSimpleName() + " type=" + error.getType()
                                + " " + String.valueOf(error.getMessage());
                            Log.e(PASSKEY_TAG, "error " + why);
                            Toast.makeText(OuterlockActivity.this, "패스키: " + why, Toast.LENGTH_LONG).show();
                            nativePasskeyResult(flowId, null, error instanceof GetCredentialCancellationException);
                        }
                    });
            } catch (RuntimeException unavailable) {
                Log.e(PASSKEY_TAG, "request threw " + unavailable.getClass().getName() + " " + unavailable.getMessage());
                Toast.makeText(this, "패스키: " + unavailable.getClass().getSimpleName() + " " + unavailable.getMessage(), Toast.LENGTH_LONG).show();
                if (passkeyRequest == current) {
                    passkeyRequest = null;
                    nativePasskeyResult(flowId, null, false);
                }
            }
        });
        return true;
    }

    @Override protected void onDestroy() {
        CancellationSignal current = passkeyRequest;
        passkeyRequest = null;
        if (current != null) current.cancel();
        super.onDestroy();
    }

    void notificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            runOnUiThread(() -> requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 4));
        }
    }

    /**
     * Health Connect's own screen for this app, where the meals and drinks
     * permissions are granted. Health Connect draws it, so the app asks once and
     * the answer lives there.
     */
    void healthPermission() {
        if (HealthRecords.granted(this)) return;
        // 한 번만 묻는다. 거절했거나 나중에 켜려면 헬스커넥트 앱에서 직접 한다.
        android.content.SharedPreferences asked =
                getSharedPreferences("outerlock_slint", MODE_PRIVATE);
        if (asked.getBoolean("healthPermissionAsked", false)) return;
        asked.edit().putBoolean("healthPermissionAsked", true).apply();
        runOnUiThread(() -> {
            Intent manage = new Intent("android.health.connect.action.MANAGE_HEALTH_PERMISSIONS");
            manage.putExtra(Intent.EXTRA_PACKAGE_NAME, getPackageName());
            try {
                startActivity(manage);
            } catch (RuntimeException missing) {
                Log.e("OuterlockHealth", "no Health Connect screen: " + missing.getClass().getName());
            }
        });
    }

    void locationPermission() {
        runOnUiThread(() -> {
            if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}, 5);
            } else if (Build.VERSION.SDK_INT >= 29 && checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                if (Build.VERSION.SDK_INT == 29) requestPermissions(new String[]{Manifest.permission.ACCESS_BACKGROUND_LOCATION}, 6);
                else startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", getPackageName(), null)));
            }
        });
    }
}
