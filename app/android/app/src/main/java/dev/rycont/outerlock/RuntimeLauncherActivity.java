package dev.rycont.outerlock;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Recovery surface used only by the shell if no signed runtime can start. */
public final class RuntimeLauncherActivity extends Activity {
    private TextView status;
    private Button retry;
    private Button update;
    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setGravity(Gravity.CENTER);
        int margin = Math.round(24 * getResources().getDisplayMetrics().density);
        layout.setPadding(margin, margin, margin, margin);
        status = new TextView(this);
        status.setGravity(Gravity.CENTER);
        status.setTextSize(16);
        layout.addView(status);
        retry = new Button(this);
        retry.setText("다시 시도");
        retry.setOnClickListener(v -> startRuntime());
        layout.addView(retry);
        update = new Button(this);
        update.setText("앱 업데이트 확인");
        update.setVisibility(android.view.View.GONE);
        update.setOnClickListener(v -> {
            if (!ShellPackageInstaller.canRequest(this)) {
                ShellPackageInstaller.openPermission(this);
                return;
            }
            update.setEnabled(false);
            status.setText("앱 업데이트를 확인하고 있어요.");
            Context context = getApplicationContext();
            new Thread(() -> {
                boolean submitted = ShellPackageInstaller.submit(context);
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    status.setText(submitted ? "Android에서 설치를 확인해 주세요." : "설치할 새 업데이트를 확인하지 못했어요.");
                    update.setEnabled(true);
                });
            }, "outerlock-shell-update").start();
        });
        layout.addView(update);
        setContentView(layout);
        startRuntime();
    }
    private void startRuntime() {
        retry.setEnabled(false);
        status.setText("Outerlock을 준비하고 있어요.");
        Context context = getApplicationContext();
        new Thread(() -> {
            boolean ready = RuntimeBootstrap.prepareForeground(context);
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                if (!ready) {
                    status.setText("앱을 열지 못했어요. 연결을 확인한 뒤 다시 시도해 보세요.");
                    retry.setEnabled(true);
                    if ("dev.rycont.outerlock".equals(getPackageName())) update.setVisibility(android.view.View.VISIBLE);
                    return;
                }
                // The window runs its own background update check from here.
                startActivity(new Intent(this, OuterlockActivity.class));
                finish();
            });
        }, "outerlock-start").start();
    }
}
