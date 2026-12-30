package dev.rycont.outerlock;

import android.content.Context;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;
import com.google.firebase.messaging.FirebaseMessaging;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

/**
 * The server sends every lock-state change to one topic, so an install has to be
 * subscribed to it. Without the subscription the messages are addressed to nobody
 * and the phone never hears about a change - which is what a build that only
 * fetched a token looked like.
 */
public final class OuterlockPush extends FirebaseMessagingService {
    static final String TOPIC = "outerlock-lock";

    @Override public void onNewToken(String token) {
        android.util.Log.i("OuterlockPush", "new token=" + token);
        update(this, token);
    }

    @Override public void onMessageReceived(RemoteMessage message) {
        Object type = message.getData().get("type");
        android.util.Log.i("OuterlockPush", "message type=" + type
            + " priority=" + message.getPriority());
        // Every message the server sends is a lock-state change, so the work is
        // enqueued without interpreting the payload further.
        OuterlockJobs.enqueue(this, OuterlockJobs.PUSHED, true);
    }

    @Override public void onDeletedMessages() {
        OuterlockJobs.enqueue(this, OuterlockJobs.PUSHED, false);
    }

    /** Subscribes this install to the topic and keeps the token on record. */
    static void refreshToken(Context context) {
        Context app = context.getApplicationContext();
        if (FirebaseApp.getApps(app).isEmpty()) {
            android.util.Log.e("OuterlockPush", "push unavailable: Firebase is not configured in this build");
            return;
        }
        // The project the token belongs to has to be the one the server sends
        // from; a token from another project subscribes to nobody's topic.
        try {
            FirebaseOptions options = FirebaseApp.getInstance().getOptions();
            android.util.Log.i("OuterlockPush", "firebase project=" + options.getProjectId()
                + " applicationId=" + options.getApplicationId()
                + " sender=" + options.getGcmSenderId());
        } catch (Throwable error) {
            android.util.Log.e("OuterlockPush", "firebase options unavailable: " + error);
        }
        FirebaseMessaging messaging = FirebaseMessaging.getInstance();
        messaging.subscribeToTopic(TOPIC).addOnCompleteListener(task ->
            android.util.Log.i("OuterlockPush", "subscribe " + TOPIC + " ok=" + task.isSuccessful()
                + (task.getException() == null ? "" : " error=" + task.getException())));
        messaging.getToken().addOnSuccessListener(token -> {
            // Logged in full on purpose: a token-addressed send is the only way to
            // tell a topic problem from a project mismatch.
            android.util.Log.i("OuterlockPush", "token=" + token);
            update(app, token);
        }).addOnFailureListener(error ->
            android.util.Log.e("OuterlockPush", "token unavailable: " + error));
    }

    private static void update(Context context, String token) {
        PhoneServices phone = new PhoneServices(context, null);
        if (phone.storePushToken(token)) phone.markPushRegistered(token);
    }
}
