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
    /** How long a frozen Shizuku app gets to answer a binder touch. */
    private static final long WAKE_WAIT_MS = 6000L;
    /** A bind from a cold process is slower: Shizuku has to start the service first. */
    private static final long COLD_BIND_WAIT_MS = 12000L;
    private static IOuterlockShell service;
    private static int version = 3;
    private static boolean requested;
    private static long bindStartedAt;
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

    /** Why the last ensure() failed, for the screen: frozen, permission, bind. */
    private static volatile String failure = "";

    public static String failureReason() {
        return failure;
    }

    /**
     * True when the shell service is bound right now. Asks nothing and binds
     * nothing, so a screen can show the state without waking Shizuku.
     */
    public static boolean connected() {
        synchronized (LOCK) {
            return service != null;
        }
    }

    /**
     * True when the service is bound and usable. Binds on first use.
     *
     * A vendor power manager can freeze the Shizuku app in the background; the
     * server stays alive but its binder stops answering. Talking to it again is
     * what wakes it, so this retries for a few seconds before giving up and says
     * which of the three things went wrong.
     */
    public static boolean ensure() {
        long wakeUntil = System.currentTimeMillis() + WAKE_WAIT_MS;
        for (int attempt = 1; !Shizuku.pingBinder(); attempt++) {
            failure = "shizuku-frozen";
            android.util.Log.i("OuterlockShell", "ensure: Shizuku is not running (attempt " + attempt + ")");
            if (System.currentTimeMillis() >= wakeUntil) return false;
            try {
                Thread.sleep(Math.min(1500L, 250L * attempt));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
        if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
            failure = "permission";
            // 첫 사용에서 한 번만 묻는다. 거절하면 아무것도 정지되지 않는다.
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
            long now = System.currentTimeMillis();
            // An attempt that never delivered must not latch. After the app has
            // been idle the first bind is slow, and a binder that died leaves
            // the flag set; either way the service path used to stay
            // unavailable for the rest of the process. Forget an attempt older
            // than its wait and bind again.
            if (requested && now - bindStartedAt > BIND_WAIT_MS) {
                try {
                    Shizuku.unbindUserService(args(version), CONNECTION, false);
                } catch (Throwable ignored) {
                    // The server may already be gone; binding again is what matters.
                }
                requested = false;
            }
            boolean cold = !requested;
            if (cold) {
                requested = true;
                bindStartedAt = now;
                Shizuku.bindUserService(args(version), CONNECTION);
            }
            long deadline = now + (cold ? COLD_BIND_WAIT_MS : BIND_WAIT_MS);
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
            failure = bound ? "" : "bind-timeout";
            // Nothing came back: let the next call try again instead of refusing
            // for the rest of the process.
            if (!bound) requested = false;
            android.util.Log.i(
                "OuterlockShell", "ensure: service bound=" + bound + (cold ? " (cold)" : ""));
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
