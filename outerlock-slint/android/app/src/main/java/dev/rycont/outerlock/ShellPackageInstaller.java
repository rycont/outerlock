package dev.rycont.outerlock;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.Settings;
import java.io.File;
import java.io.OutputStream;

/** PackageInstaller remains responsible for package identity, Android signature and consent. */
final class ShellPackageInstaller {
    private ShellPackageInstaller() {}
    private static native int stageNative(String path, String packageName, byte[] installedSigner, long installedVersion);
    static final String SESSION = "shell-update-session";
    static boolean canRequest(Context context) { return context.getPackageManager().canRequestPackageInstalls(); }
    static void openPermission(Context context) {
        context.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.fromParts("package", context.getPackageName(), null)));
    }
    static synchronized boolean submit(Context context) {
        if (!BuildConfig.RUNTIME_HOT_SWAP || !canRequest(context)) return false;
        RuntimeBootstrap.loadLibrary();
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        int id = -1;
        boolean committed = false;
        try {
            if (!installer.getMySessions().isEmpty()) return false;
            PackageInfo installed = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            long version = Build.VERSION.SDK_INT >= 28 ? installed.getLongVersionCode() : installed.versionCode;
            File cache = new File(context.getNoBackupFilesDir(), "outerlock-shell-apks-v1");
            byte[] signer = RuntimeBootstrap.installedSigner(context);
            if (signer == null) return false;
            int fd = stageNative(cache.getAbsolutePath(), context.getPackageName(), signer, version);
            if (fd < 0) return false;
            ParcelFileDescriptor file = ParcelFileDescriptor.adoptFd(fd);
            try (ParcelFileDescriptor.AutoCloseInputStream in = new ParcelFileDescriptor.AutoCloseInputStream(file)) {
                long size = file.getStatSize();
                if (size <= 0) return false;
                PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                params.setAppPackageName(context.getPackageName());
                params.setSize(size);
                if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED);
                id = installer.createSession(params);
                try (PackageInstaller.Session session = installer.openSession(id);
                     OutputStream out = session.openWrite("base.apk", 0, size)) {
                    byte[] buffer = new byte[65536];
                    long copied = 0;
                    for (int n; (n = in.read(buffer)) != -1;) {
                        copied += n;
                        if (copied > size) return false;
                        out.write(buffer, 0, n);
                    }
                    if (copied != size) return false;
                    session.fsync(out);
                }
            }
            if (!context.getSharedPreferences(SESSION, Context.MODE_PRIVATE).edit().putInt("sessionId", id).commit()) return false;
            Intent result = new Intent(context, ShellInstallStatusActivity.class)
                .setData(Uri.parse("outerlock-shell-install://session/" + id));
            PendingIntent pending = PendingIntent.getActivity(context, id, result,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
            try (PackageInstaller.Session session = installer.openSession(id)) {
                session.commit(pending.getIntentSender());
                committed = true;
            }
            return true;
        } catch (Exception unavailable) {
            return false;
        } finally {
            if (id >= 0 && !committed) {
                try { installer.abandonSession(id); } catch (RuntimeException ignored) { }
                context.getSharedPreferences(SESSION, Context.MODE_PRIVATE).edit().remove("sessionId").apply();
            }
        }
    }
}
