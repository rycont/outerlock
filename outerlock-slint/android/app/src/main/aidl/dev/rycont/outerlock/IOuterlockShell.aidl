// One opaque call: the request format lives in Rust on both sides, so the APK
// only changes when the binding itself changes.
package dev.rycont.outerlock;

import android.os.ParcelFileDescriptor;

interface IOuterlockShell {
    byte[] call(in byte[] request) = 1;
    // The app hands over an open descriptor of the verified runtime library; the
    // service maps it and runs the same Rust the app process runs, so the runtime
    // stays hot-swappable instead of being baked into the APK.
    // The digest the app verified travels with the descriptor, so the service checks
    // the bytes it maps against it before loading them.
    byte[] callWithRuntime(in ParcelFileDescriptor runtime, String sha256, in byte[] request) = 3;
    // Shizuku calls this on the old service when UserServiceArgs.version changes.
    oneway void destroy() = 16777114;
}
