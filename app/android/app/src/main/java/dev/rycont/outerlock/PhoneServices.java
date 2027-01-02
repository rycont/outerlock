package dev.rycont.outerlock;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.SystemClock;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicReference;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

public final class PhoneServices {
    private static final Object LOCK = new Object();
    private static final String KEY = "outerlock-passkey-owner-session";
    private static final float HOME_RADIUS_METERS = 150;
    private static final String ACTION_HOME = "dev.rycont.outerlock.ENTER_HOME";
    private static final String HOME_ID = "home_id";
    private static final String HOME_INSIDE = "home_inside";
    private static final String LOCLAT = "lat_";
    private static final String LOCLON = "lon_";
    private final Context context;
    private final OuterlockActivity activity;
    private final SharedPreferences settings;

    PhoneServices(Context context, OuterlockActivity activity) {
        this.context = context.getApplicationContext();
        this.activity = activity;
        this.settings = this.context.getSharedPreferences("outerlock_slint", Context.MODE_PRIVATE);
    }

    public String applicationLabel(String packageName) {
        try {
            PackageManager manager = context.getPackageManager();
            return manager.getApplicationLabel(manager.getApplicationInfo(packageName, 0)).toString();
        } catch (PackageManager.NameNotFoundException | SecurityException unavailable) {
            return null;
        }
    }

    public boolean uiIsActive(){return activity!=null&&activity.uiIsActive();}

    public boolean runtimeReady() { return RuntimeBootstrap.ready(); }
    public String runtimeVersion() { return RuntimeBootstrap.versionLabel(); }
    public boolean requestPasskey(String flowId, String options) { return activity != null && activity.requestPasskey(flowId, options); }
    public void requestNotifications() { if (activity != null) activity.notificationPermission(); }
    public void requestHealthPermissions() { if (activity != null) activity.healthPermission(); }

    /** 서버가 준 기록을 Health Connect로 넘긴다. 결과는 int 코드다. */
    public int writeHealthRecords(String json) { return HealthRecords.write(context, json); }

    /** 이 앱이 지금 식단·음주를 쓸 수 있는지. 화면 문구를 정할 때 쓴다. */
    public String healthPermissionState() {
        if (!HealthRecords.granted(context)) return "none";
        return HealthRecords.alcoholGranted(context) ? "all" : "nutrition";
    }

    private static SecretKey key() throws Exception {
        KeyStore store=KeyStore.getInstance("AndroidKeyStore"); store.load(null);
        if (store.containsAlias(KEY)) return (SecretKey) store.getKey(KEY, null);
        KeyGenerator g=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        g.init(new KeyGenParameterSpec.Builder(KEY,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return g.generateKey();
    }

    public boolean ownerPaired(){return settings.getBoolean("owner_initialized", false);}

    public String loadOwnerSession() {
        synchronized (LOCK) {
            String stored=settings.getString("owner_session",null);
            if (stored==null) return "";
            try {
                String[] values=stored.split("[.]",-1);
                if (values.length!=2) return null;
                Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(values[0],Base64.NO_WRAP)));
                return new String(cipher.doFinal(Base64.decode(values[1],Base64.NO_WRAP)),StandardCharsets.UTF_8);
            } catch (Exception ignored) { return null; }
        }
    }
    public boolean saveOwnerSession(String token) {
        synchronized (LOCK) {
            try {
                Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE,key());
                String stored=Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+"."+
                    Base64.encodeToString(cipher.doFinal(token.getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
                return settings.edit().putString("owner_session",stored).putBoolean("owner_initialized",true).commit();
            } catch (Exception ignored) { return false; }
        }
    }

    /** The device's own secret for reading what it must enforce. */
    public String loadDeviceSecret() {
        synchronized (LOCK) {
            String stored=settings.getString("device_secret",null);
            if (stored==null) return "";
            try {
                String[] values=stored.split("[.]",-1);
                if (values.length!=2) return "";
                Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(values[0],Base64.NO_WRAP)));
                return new String(cipher.doFinal(Base64.decode(values[1],Base64.NO_WRAP)),StandardCharsets.UTF_8);
            } catch (Exception ignored) { return ""; }
        }
    }
    public boolean saveDeviceSecret(String secret) {
        synchronized (LOCK) {
            if (secret==null || secret.isEmpty() || secret.length()>128) return false;
            try {
                Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE,key());
                String stored=Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+"."+
                    Base64.encodeToString(cipher.doFinal(secret.getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
                return settings.edit().putString("device_secret",stored).commit();
            } catch (Exception ignored) { return false; }
        }
    }

    boolean storePushToken(String token) {
        synchronized(LOCK){
            if(token==null||token.isEmpty()||token.length()>4096)return false;
            return settings.edit().putString("fcm_token",token).commit();
        }
    }
    public String pushToken(){return settings.getString("fcm_token","");}
    public boolean pushIsRegistered(String token){return token.equals(settings.getString("registered_push",""));}
    public boolean markPushRegistered(String token){
        synchronized(LOCK){return token.equals(pushToken()) && settings.edit().putString("registered_push",token).commit();}
    }
    public void notifyLock(boolean locked) {
        NotificationManager manager=context.getSystemService(NotificationManager.class);
        if (manager == null || !manager.areNotificationsEnabled()) return;
        manager.createNotificationChannel(new NotificationChannel("lock-change","잠금 상태",NotificationManager.IMPORTANCE_DEFAULT));
        manager.notify(1,new Notification.Builder(context,"lock-change").setSmallIcon(android.R.drawable.ic_lock_lock)
            .setContentTitle("Outerlock").setContentText(locked?"잠겼어요.":"잠금이 풀렸어요.").setAutoCancel(true).build());
    }

    private boolean fineLocation() { return context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED; }
    private boolean backgroundLocation() { return Build.VERSION.SDK_INT<29||context.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION)==PackageManager.PERMISSION_GRANTED; }
    private PendingIntent intent(String id) {
        Intent intent=new Intent(context,HomeReceiver.class).setAction(ACTION_HOME).setData(Uri.fromParts("outerlock-home",id,null));
        // The location service must attach its enter/exit extra. Receiver is explicit and non-exported.
        return PendingIntent.getBroadcast(context,0,intent,PendingIntent.FLAG_UPDATE_CURRENT|(Build.VERSION.SDK_INT>=31?PendingIntent.FLAG_MUTABLE:0));
    }
    private Location currentLocation() throws Exception {
        LocationManager manager=context.getSystemService(LocationManager.class);
        if(manager==null) return null;
        if(Build.VERSION.SDK_INT>=30) {
            CountDownLatch latch=new CountDownLatch(1); AtomicReference<Location> fix=new AtomicReference<>();
            CancellationSignal signal=new CancellationSignal();
            manager.getCurrentLocation(LocationManager.GPS_PROVIDER,signal,Runnable::run,location->{fix.set(location);latch.countDown();});
            if(!latch.await(12,TimeUnit.SECONDS)) signal.cancel();
            return fix.get();
        }
        return manager.getLastKnownLocation(LocationManager.GPS_PROVIDER);
    }
    public boolean registerHome(String id) {
        if(!fineLocation()||!backgroundLocation()) { if(activity!=null) activity.locationPermission();return false; }
        try {
            Location fix=currentLocation();
            if(fix==null||!fix.hasAccuracy()||fix.getAccuracy()>50||
                SystemClock.elapsedRealtimeNanos()-fix.getElapsedRealtimeNanos()>TimeUnit.SECONDS.toNanos(30)) return false;
            synchronized(LOCK) {
                String old=settings.getString(HOME_ID,null);
                if(!settings.edit().putString(LOCLAT+id,Double.toString(fix.getLatitude()))
                    .putString(LOCLON+id,Double.toString(fix.getLongitude())).commit()) return false;
                // Registration itself occurs at home, so an initial ENTER isn't a new arrival.
                if(!restoreOne(id) || !settings.edit().putString(HOME_ID,id).putBoolean(HOME_INSIDE,true).commit()) {
                    cancelHome(id);
                    return false;
                }
                cancelHome(old);
                return true;
            }
        } catch(Exception ignored) {return false;}
    }
    private boolean restoreOne(String id) {
        try {
            if(id==null||!fineLocation()||!backgroundLocation()) return false;
            double lat=Double.parseDouble(settings.getString(LOCLAT+id,"NaN"));
            double lon=Double.parseDouble(settings.getString(LOCLON+id,"NaN"));
            if (!Double.isFinite(lat)||!Double.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180) return false;
            LocationManager manager=context.getSystemService(LocationManager.class);
            if(manager==null) return false;
            manager.addProximityAlert(lat,lon,HOME_RADIUS_METERS,-1,intent(id));
            return true;
        } catch(Exception ignored) {return false;}
    }
    private void cancelHome(String id) {
        if(id==null)return;
        LocationManager manager=context.getSystemService(LocationManager.class);
        PendingIntent callback=intent(id);
        try {if(manager!=null)manager.removeProximityAlert(callback);} catch(RuntimeException ignored) {}
        callback.cancel();
        settings.edit().remove(LOCLAT+id).remove(LOCLON+id).commit();
    }
    public boolean hasHome() { return settings.contains(HOME_ID); }
    void restoreHome() { synchronized(LOCK){restoreOne(settings.getString(HOME_ID,null));} }
    public boolean currentHome(String id) {
        return id!=null && id.equals(settings.getString(HOME_ID,null)) && settings.getBoolean(HOME_INSIDE,false);
    }
    String consumeHomeArrival(Intent incoming) {
        Uri data=incoming.getData();
        if(!ACTION_HOME.equals(incoming.getAction()) || data==null || !"outerlock-home".equals(data.getScheme())
            || !incoming.hasExtra(LocationManager.KEY_PROXIMITY_ENTERING)) return null;
        String id=data.getSchemeSpecificPart();
        boolean inside=incoming.getBooleanExtra(LocationManager.KEY_PROXIMITY_ENTERING,false);
        synchronized(LOCK) {
            if(id==null||!id.equals(settings.getString(HOME_ID,null))||inside==settings.getBoolean(HOME_INSIDE,false)) return null;
            if(!settings.edit().putBoolean(HOME_INSIDE,inside).commit())return null;
            return inside?id:null;
        }
    }
}
