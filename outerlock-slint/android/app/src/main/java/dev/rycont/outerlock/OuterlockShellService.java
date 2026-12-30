package dev.rycont.outerlock;

/**
 * Runs in Shizuku's shell process (UID 2000). Nothing but a byte pipe: every
 * decision is made in Rust, on this side and on the app side.
 */
public final class OuterlockShellService extends IOuterlockShell.Stub {
    private static final boolean LOADED = load();

    /**
     * The service-side Rust ships as its own library in the shell APK: this
     * process runs as uid 2000 and cannot open the app's private runtime slot,
     * and the bootstrap library does not carry the service entry point.
     */
    private static boolean load() {
        for (String name : new String[] {"outerlock_service", "outerlock", "outerlock_bootstrap"}) {
            try {
                System.loadLibrary(name);
                android.util.Log.i("OuterlockShell", "service library loaded: " + name);
                return true;
            } catch (Throwable error) {
                android.util.Log.i("OuterlockShell", "service library " + name + " unavailable: " + error);
            }
        }
        android.util.Log.e("OuterlockShell", "no service library; every call will fall back to rish");
        return false;
    }

    public OuterlockShellService() {}

    /** Maps the descriptor the app handed over, once, then runs the same Rust. */
    @Override
    public byte[] callWithRuntime(android.os.ParcelFileDescriptor runtime, String sha256, byte[] request) {
        if (!LOADED) return null;
        if (runtime != null) {
            int fd = runtime.detachFd();
            boolean mapped;
            try {
                mapped = nativeUseRuntime(fd, sha256 == null ? "" : sha256);
            } catch (Throwable error) {
                android.util.Log.e("OuterlockShell", "mapping the runtime descriptor failed: " + error);
                mapped = false;
            }
            android.util.Log.i("OuterlockShell", "runtime descriptor mapped=" + mapped);
        }
        return call(request);
    }

    /** True when the descriptor was mapped and its service entry point resolved. */
    private static native boolean nativeUseRuntime(int fd, String expectedSha256);

    @Override
    public byte[] call(byte[] request) {
        if (!LOADED) return null;
        try {
            return nativeCall(request);
        } catch (Throwable error) {
            android.util.Log.e("OuterlockShell", "nativeCall failed: " + error);
            return null;
        }
    }

    /** A new version of the service is starting; this process is done. */
    @Override
    public void destroy() {
        System.exit(0);
    }

    private static native byte[] nativeCall(byte[] request);
}
