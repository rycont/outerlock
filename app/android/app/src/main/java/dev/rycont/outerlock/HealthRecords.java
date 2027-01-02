package dev.rycont.outerlock;

import android.content.Context;
import android.content.pm.PackageManager;
import android.health.connect.HealthConnectException;
import android.health.connect.HealthConnectManager;
import android.health.connect.InsertRecordsResponse;
import android.health.connect.datatypes.AlcoholConsumptionRecord;
import android.health.connect.datatypes.Metadata;
import android.health.connect.datatypes.NutritionRecord;
import android.health.connect.datatypes.Record;
import android.health.connect.datatypes.units.Energy;
import android.health.connect.datatypes.units.Mass;
import android.health.connect.datatypes.units.Volume;
import android.os.Build;
import android.os.OutcomeReceiver;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;

/**
 * Writes the meals and drinks the server holds into Health Connect.
 *
 * The app never invents a record: the server decides what was eaten or drunk and
 * this class only translates a row into the record type Health Connect expects.
 * Each row carries its server id, and Health Connect keeps one record per
 * {@code clientRecordId}, so the same sync twice writes nothing twice.
 *
 * Health Connect lives in the platform, so the call is the platform one:
 * {@code HealthConnectManager.insertRecords} with an {@link OutcomeReceiver}. It
 * is asynchronous, and the caller waits for the answer because the next sync
 * must not start before this one has landed.
 */
final class HealthRecords {
    private static final String TAG = "OuterlockHealth";

    /** Everything the caller asked for was written. */
    static final int WROTE = 0;
    /** Health Connect holds no write permission for this app yet. */
    static final int NO_PERMISSION = 1;
    /** This device has no Health Connect to write to. */
    static final int UNAVAILABLE = 2;
    /** Health Connect refused or failed the write. */
    static final int FAILED = 3;
    /** There was nothing in the payload to write. */
    static final int NOTHING = 4;

    /** Pure alcohol is 0.789 g per millilitre. */
    private static final double ETHANOL_DENSITY = 0.789;

    private HealthRecords() {}

    /**
     * Writes every record in {@code json} that Health Connect does not have.
     *
     * @return one of the codes above. The caller turns it into a log line or a
     *     screen message; this class never decides what the user is told.
     */
    static int write(Context context, String json) {
        if (Build.VERSION.SDK_INT < 34) return UNAVAILABLE;
        HealthConnectManager manager = context.getSystemService(HealthConnectManager.class);
        if (manager == null) return UNAVAILABLE;
        if (!granted(context)) return NO_PERMISSION;

        List<Record> records;
        try {
            records = build(json);
        } catch (Exception malformed) {
            Log.e(TAG, "payload is not a record list: " + malformed.getClass().getSimpleName());
            return FAILED;
        }
        if (records.isEmpty()) return NOTHING;

        CountDownLatch done = new CountDownLatch(1);
        int[] outcome = {FAILED};
        Executor executor = Runnable::run;
        manager.insertRecords(
                records,
                executor,
                new OutcomeReceiver<InsertRecordsResponse, HealthConnectException>() {
                    @Override
                    public void onResult(InsertRecordsResponse response) {
                        outcome[0] = WROTE;
                        done.countDown();
                    }

                    @Override
                    public void onError(HealthConnectException error) {
                        // A refused permission arrives here too, so the caller
                        // learns it needs a grant instead of a retry.
                        outcome[0] = error.getErrorCode() == HealthConnectException.ERROR_SECURITY
                                ? NO_PERMISSION
                                : FAILED;
                        Log.w(TAG, "insert failed, code " + error.getErrorCode());
                        done.countDown();
                    }
                });
        try {
            if (!done.await(20, TimeUnit.SECONDS)) {
                Log.w(TAG, "insert did not answer within 20s");
                return FAILED;
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return FAILED;
        }
        return outcome[0];
    }

    /** Whether this app may write meals and drinks right now. */
    static boolean granted(Context context) {
        return has(context, "android.permission.health.WRITE_NUTRITION");
    }

    /** Whether this app may write drinks. Alcohol needs a newer platform. */
    static boolean alcoholGranted(Context context) {
        return Build.VERSION.SDK_INT >= 37
                && has(context, "android.permission.health.WRITE_ALCOHOL_CONSUMPTION");
    }

    private static boolean has(Context context, String permission) {
        return context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private static List<Record> build(String json) throws Exception {
        JSONArray rows = new JSONArray(json);
        List<Record> records = new ArrayList<>(rows.length());
        for (int index = 0; index < rows.length(); index++) {
            JSONObject row = rows.getJSONObject(index);
            Record record = "alcohol".equals(row.getString("kind"))
                    ? drink(row)
                    : meal(row);
            if (record != null) records.add(record);
        }
        return records;
    }

    private static Record meal(JSONObject row) throws Exception {
        Instant start = Instant.ofEpochMilli(row.getLong("at"));
        Instant end = row.isNull("until") ? start : Instant.ofEpochMilli(row.getLong("until"));
        NutritionRecord.Builder builder =
                new NutritionRecord.Builder(metadata(row), start, end)
                        .setMealType(mealType(row.optString("meal", "")));
        String label = row.optString("label", "");
        if (!label.isEmpty()) builder.setMealName(label);
        if (!row.isNull("kcal")) builder.setEnergy(Energy.fromCalories(row.getDouble("kcal")));
        if (!row.isNull("sugarGrams")) builder.setSugar(Mass.fromGrams(row.getDouble("sugarGrams")));
        return builder.build();
    }

    private static Record drink(JSONObject row) throws Exception {
        // A drink is only writable where the platform has the record type. On an
        // older platform the row stays on the server and nothing is written.
        if (Build.VERSION.SDK_INT < 37) return null;
        Instant start = Instant.ofEpochMilli(row.getLong("at"));
        Instant end = row.isNull("until") ? start : Instant.ofEpochMilli(row.getLong("until"));
        AlcoholConsumptionRecord.Builder builder =
                new AlcoholConsumptionRecord.Builder(
                        metadata(row), start, end, beverageType(row.optString("beverage", "")));
        if (!row.isNull("alcoholGrams")) {
            // Health Connect stores how much was drunk, not the ethanol mass, so
            // the pure alcohol is written as its own volume.
            double millilitres = row.getDouble("alcoholGrams") / ETHANOL_DENSITY;
            builder.setServingVolume(Volume.fromLiters(millilitres / 1000));
        }
        String label = row.optString("label", "");
        if (!label.isEmpty()) builder.setNotes(label);
        return builder.build();
    }

    private static Metadata metadata(JSONObject row) throws Exception {
        // The server id is the record id, which is what keeps a repeated sync
        // from writing the same meal again.
        return new Metadata.Builder().setClientRecordId(row.getString("id")).build();
    }

    private static int mealType(String meal) {
        switch (meal) {
            case "breakfast":
                return NutritionRecord.MEAL_TYPE_BREAKFAST;
            case "lunch":
                return NutritionRecord.MEAL_TYPE_LUNCH;
            case "dinner":
                return NutritionRecord.MEAL_TYPE_DINNER;
            case "snack":
                return NutritionRecord.MEAL_TYPE_SNACK;
            default:
                return NutritionRecord.MEAL_TYPE_UNKNOWN;
        }
    }

    private static int beverageType(String beverage) {
        switch (beverage) {
            case "beer":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_BEER;
            case "soju":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_SOJU;
            case "sake":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_SAKE;
            case "wine":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_WINE;
            case "whiskey":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_WHISKEY;
            case "vodka":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_VODKA;
            case "gin":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_GIN;
            case "rum":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_RUM;
            case "tequila":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_TEQUILA;
            case "cocktail":
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_COCKTAIL;
            default:
                return AlcoholConsumptionRecord.BEVERAGE_TYPE_OTHER;
        }
    }
}
