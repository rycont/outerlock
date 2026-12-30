package dev.rycont.outerlock;

import android.os.IBinder;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * Hidden IPackageManager calls for the shell user service. The suspend method changes
 * shape between Android releases (extra bundles, a dialog message, a rename to
 * setPackagesSuspendedAsUser), so it is found by name on the interface this device
 * actually has, its signature is logged, and the arguments are filled by type. The
 * return value is the list of packages the package manager refused.
 */
final class ShellPackageApi {
    private static Object pm;
    private static Method suspend;

    private ShellPackageApi() {}

    private static synchronized Object pm() throws Exception {
        if (pm != null) return pm;
        Class<?> serviceManager = Class.forName("android.os.ServiceManager");
        IBinder binder = (IBinder) serviceManager.getMethod("getService", String.class).invoke(null, "package");
        if (binder == null) throw new IllegalStateException("no package service");
        Class<?> stub = Class.forName("android.content.pm.IPackageManager$Stub");
        pm = stub.getMethod("asInterface", IBinder.class).invoke(null, binder);
        return pm;
    }

    private static synchronized Method suspend() throws Exception {
        if (suspend != null) return suspend;
        Method chosen = null;
        for (Method method : pm().getClass().getMethods()) {
            String name = method.getName();
            if (!name.equals("setPackagesSuspended") && !name.equals("setPackagesSuspendedAsUser")) continue;
            android.util.Log.i("OuterlockShell", "suspend candidate " + method);
            // setPackagesSuspended is the plain call; the AsUser form carries a dialog.
            if (chosen == null || name.equals("setPackagesSuspended")) chosen = method;
        }
        if (chosen == null) throw new NoSuchMethodException("setPackagesSuspended(AsUser)");
        android.util.Log.i("OuterlockShell", "suspend chosen " + chosen);
        suspend = chosen;
        return suspend;
    }

    /** Packages the package manager refused, or an exception that names the cause. */
    static String[] setSuspended(String[] packages, boolean suspended) throws Exception {
        Method method = suspend();
        Class<?>[] types = method.getParameterTypes();
        Object[] args = new Object[types.length];
        for (int index = 0; index < types.length; index++) {
            Class<?> type = types[index];
            if (type == boolean.class) args[index] = suspended;
            else if (type == int.class) args[index] = 0;
            else if (type == String[].class) args[index] = packages;
            else if (type == String.class) args[index] = "com.android.shell";
            else args[index] = null;
        }
        try {
            return (String[]) method.invoke(pm(), args);
        } catch (InvocationTargetException error) {
            Throwable cause = error.getCause() == null ? error : error.getCause();
            android.util.Log.e("OuterlockShell", "suspend failed: " + cause);
            throw new Exception(cause.toString(), cause);
        }
    }
}
