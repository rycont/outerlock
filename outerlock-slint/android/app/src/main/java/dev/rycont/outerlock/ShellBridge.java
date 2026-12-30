package dev.rycont.outerlock;

import android.content.ComponentName;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.os.IBinder;
import android.os.RemoteException;
import rikka.shizuku.Shizuku;

/** Fixed shim: bind the Shizuku user service and forward opaque bytes. No policy logic. */
public final class ShellBridge {
    private static final Object LOCK = new Object();
    private static final long BIND_WAIT_MS = 5000L;
    private static IOuterlockShell service;
    private static int version = 3;
    private static boolean requested;
    private static boolean permissionAsked;

    private static final ServiceConnection CONNECTION = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            synchronized (LOCK) {
                service = IOuterlockShell.Stub.asInterface(binder);
                LOCK.notifyAll();
            }
        }
        @Override public void onServiceDisconnected(ComponentName name) {
            synchronized (LOCK) { service = null; }
        }
    };

    private static Shizuku.UserServiceArgs args(int tag) {
        return new Shizuku.UserServiceArgs(
                new ComponentName(BuildConfig.APPLICATION_ID, OuterlockShellService.class.getName()))
            .tag("outerlock-shell")
            .version(tag)
            .processNameSuffix("shell")
            .debuggable(false)
            .daemon(false);
    }

    /** True when the service is bound and usable. Binds on first use. */
    public static boolean ensure() {
        if (!Shizuku.pingBinder()) {
            android.util.Log.i("OuterlockShell", "ensure: Shizuku is not running");
            return false;
        }
        if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
            // 첫 사용에서 한 번만 묻는다. 거절하면 rish 경로가 계속 맡는다.
            synchronized (LOCK) {
                if (!permissionAsked) {
                    permissionAsked = true;
                    try {
                        Shizuku.requestPermission(1001);
                        android.util.Log.i("OuterlockShell", "ensure: asked for the Shizuku grant");
                    } catch (Throwable ignored) {
                        // Shizuku가 없거나 권한 요청을 받을 수 없는 상태다.
                    }
                }
            }
            android.util.Log.i("OuterlockShell", "ensure: Shizuku permission not granted");
            return false;
        }
        synchronized (LOCK) {
            if (service != null) return true;
            if (!requested) {
                requested = true;
                Shizuku.bindUserService(args(version), CONNECTION);
            }
            long deadline = System.currentTimeMillis() + BIND_WAIT_MS;
            while (service == null) {
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) break;
                try {
                    LOCK.wait(left);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            boolean bound = service != null;
            android.util.Log.i("OuterlockShell", "ensure: service bound=" + bound);
            return bound;
        }
    }

    /** Binds a fresh service version; Shizuku starts the new one and calls destroy on the old. */
    public static boolean restart(int nextVersion) {
        synchronized (LOCK) {
            if (requested) {
                try {
                    Shizuku.unbindUserService(args(version), CONNECTION, true);
                } catch (Throwable ignored) {
                    // The server may already be gone; binding again below is what matters.
                }
            }
            service = null;
            requested = false;
            version = nextVersion;
        }
        return ensure();
    }

    /** Runs one request against the runtime the app just handed over. */
    public static byte[] callWithRuntime(int fd, byte[] request) throws RemoteException {
        IOuterlockShell target;
        synchronized (LOCK) { target = service; }
        if (target == null) throw new RemoteException("outerlock shell service is not bound");
        android.os.ParcelFileDescriptor runtime = android.os.ParcelFileDescriptor.adoptFd(fd);
        try {
            // The service re-checks the bytes it maps against the digest this
            // process verified, so it never maps a payload it cannot account for.
            return target.callWithRuntime(runtime, RuntimeBootstrap.activeRuntimeSha256(), request);
        } finally {
            try { runtime.close(); } catch (Throwable ignored) {
                // The service already has its own descriptor.
            }
        }
    }

    public static byte[] call(byte[] request) throws RemoteException {
        IOuterlockShell target;
        synchronized (LOCK) { target = service; }
        if (target == null) throw new RemoteException("outerlock shell service is not bound");
        return target.call(request);
    }
}
