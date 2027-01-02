package dev.rycont.outerlock;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.text.method.LinkMovementMethod;
import android.view.Gravity;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * Why this app asks Health Connect for meals and drinks.
 *
 * Health Connect opens this screen when the user taps the privacy link on the
 * permission sheet, so it has to say the same thing the permission asks for:
 * the app writes what he ate and drank, and nothing else.
 */
public final class HealthRationaleActivity extends Activity {
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        float density = getResources().getDisplayMetrics().density;
        int pad = Math.round(24 * density);

        TextView title = new TextView(this);
        title.setText("식단과 음주를 기록하고 헬스커넥트에 저장해요");
        title.setTextSize(20);
        title.setTextColor(Color.rgb(0x17, 0x17, 0x17));
        title.setGravity(Gravity.START);

        TextView body = new TextView(this);
        body.setText(
                "Outerlock은 대화로 받은 식단과 음주 기록을 서버에 두고, 그 기록을 헬스커넥트에 남겨요.\n\n"
                        + "쓰는 것은 두 가지뿐이에요. 무엇을 먹었는지(영양), 무엇을 마셨는지(음주). "
                        + "헬스커넥트에 있는 다른 기록은 읽지 않아요.\n\n"
                        + "권한은 헬스커넥트 화면에서 언제든 끌 수 있고, 끄면 그때부터 아무것도 쓰지 않아요.");
        body.setTextSize(16);
        body.setTextColor(Color.rgb(0x3d, 0x3d, 0x3d));
        body.setLineSpacing(0, 1.3f);
        body.setMovementMethod(LinkMovementMethod.getInstance());

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setPadding(pad, pad, pad, pad);
        column.addView(title);
        LinearLayout.LayoutParams gap = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, Math.round(16 * density));
        column.addView(new TextView(this), gap);
        column.addView(body);

        ScrollView scroll = new ScrollView(this);
        scroll.addView(column);
        setContentView(scroll);
    }
}
