package dev.rycont.outerlock;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.os.Bundle;
import android.widget.Toast;

/** Non-exported recipient of the platform installer result. */
public final class ShellInstallStatusActivity extends Activity {
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            Intent result = getIntent();
            SharedPreferences preferences = getSharedPreferences(ShellPackageInstaller.SESSION, MODE_PRIVATE);
            int expected = preferences.getInt("sessionId", -1);
            if (expected < 0 || result.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -2) != expected ||
                result.getData() == null || !Integer.toString(expected).equals(result.getData().getLastPathSegment())) return;
            int code = result.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            if (code == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                Intent confirm = Build.VERSION.SDK_INT >= 33 ? result.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class)
                    : result.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm != null) startActivity(confirm);
            } else {
                preferences.edit().remove("sessionId").apply();
                Toast.makeText(this, code == PackageInstaller.STATUS_SUCCESS ? "앱을 업데이트했어요." : "앱을 업데이트하지 못했어요.", Toast.LENGTH_SHORT).show();
            }
        } finally { finish(); }
    }
}
