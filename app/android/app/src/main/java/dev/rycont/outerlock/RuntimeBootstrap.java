package dev.rycont.outerlock;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.os.Build;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.security.GeneralSecurityException;
import java.security.cert.CertificateFactory;

/** Native ABI shim. Only an app-private, signed runtime can be loaded in shell builds. */
final class RuntimeBootstrap {
    private static final String TAG = "OuterlockBootstrap";
    private static Context appContext;
    static { System.loadLibrary(BuildConfig.RUNTIME_HOT_SWAP ? "outerlock_bootstrap" : "outerlock"); }
    private RuntimeBootstrap() {}
    static void loadLibrary() {}
    private static native boolean prepareNative(String path, String packageName, byte[] installedSigner, int mode);
    private static native int updateNative(String path, String packageName, byte[] installedSigner, boolean foreground);
    private static native boolean readyNative();
    /** An open descriptor of the committed runtime, for the shell service process. */
    static native int activeRuntimeFd();
    /** The digest of the runtime this process verified, for the shell service to check. */
    static native String activeRuntimeSha256();
    static native int activeRuntimeSequence();

    /**
     * Whether the release that was running when this process last died crashed
     * before it ever showed a window. Below API 30 the system keeps no such
     * record, so nothing is marked bad there.
     */
    static boolean lastExitWasCrash(long sinceMillis) {
        Context context = appContext;
        if (context == null || sinceMillis <= 0 || Build.VERSION.SDK_INT < 30) return false;
        ActivityManager manager = context.getSystemService(ActivityManager.class);
        if (manager == null) return false;
        for (ApplicationExitInfo info : manager.getHistoricalProcessExitReasons(null, 0, 8)) {
            if (!context.getPackageName().equals(info.getProcessName())) continue;
            if (info.getTimestamp() < sinceMillis) continue;
            int reason = info.getReason();
            return reason == ApplicationExitInfo.REASON_CRASH
                || reason == ApplicationExitInfo.REASON_CRASH_NATIVE;
        }
        return false;
    }

    /** What is actually running, for the settings footer. */
    static String versionLabel() {
        int sequence = activeRuntimeSequence();
        String code = String.valueOf(BuildConfig.VERSION_CODE);
        return sequence > 0 ? "APK " + code + " · 런타임 " + sequence : "APK " + code;
    }
    private static String directory(Context context) {
        return new File(context.getNoBackupFilesDir(), "outerlock-runtimes-v1").getAbsolutePath();
    }
    static byte[] installedSigner(Context context) {
        if (Build.VERSION.SDK_INT < 28) return null;
        try {
            SigningInfo signing = context.getPackageManager().getPackageInfo(
                context.getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES).signingInfo;
            if (signing == null || signing.hasMultipleSigners()) return null;
            Signature[] signers = signing.getApkContentsSigners();
            if (signers == null || signers.length != 1) return null;
            return CertificateFactory.getInstance("X.509")
                .generateCertificate(new ByteArrayInputStream(signers[0].toByteArray()))
                .getPublicKey().getEncoded();
        } catch (GeneralSecurityException | PackageManager.NameNotFoundException e) {
            return null;
        }
    }
    private static boolean prepare(Context context, int mode) {
        appContext = context.getApplicationContext();
        byte[] signer = installedSigner(context);
        if (signer == null) {
            android.util.Log.e(TAG, "prepare mode=" + mode + ": the installed signing certificate could not be read");
            return false;
        }
        boolean ready = prepareNative(directory(context), context.getPackageName(), signer, mode);
        android.util.Log.i(TAG, "prepare mode=" + mode + " ready=" + ready);
        return ready;
    }
    /** Committed runtime only: background work never waits for the network. */
    static boolean loadCached(Context context) {
        return !BuildConfig.RUNTIME_HOT_SWAP || prepare(context, 0);
    }
    /** A staged runtime first, the committed one otherwise: still no network. */
    static boolean startCached(Context context) {
        return !BuildConfig.RUNTIME_HOT_SWAP || prepare(context, 3);
    }
    /** Nothing can run yet, so this may download and verify one before the window opens. */
    static boolean prepareForeground(Context context) {
        return BuildConfig.RUNTIME_HOT_SWAP && prepare(context, 1);
    }
    /** 0 up to date, 1 restart now, 2 staged for the next launch, negative failed. */
    static int update(Context context, boolean foreground) {
        if (!BuildConfig.RUNTIME_HOT_SWAP) return 0;
        byte[] signer = installedSigner(context);
        if (signer == null) {
            android.util.Log.e(TAG, "update: the installed signing certificate could not be read");
            return -1;
        }
        int outcome = updateNative(directory(context), context.getPackageName(), signer, foreground);
        android.util.Log.i(TAG, "update outcome=" + outcome);
        return outcome;
    }
    static boolean ready() { return !BuildConfig.RUNTIME_HOT_SWAP || readyNative(); }
}
