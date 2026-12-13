package fr.govee.bg;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.view.View;
import android.widget.RemoteViews;
import java.io.File;
import java.io.FileOutputStream;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Iterator;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Widgets d'écran d'accueil (et d'écran de couverture du Fold) :
 * « Températures » (liste des pièces + extérieur) et « Carte » (mini-carte envoyée par l'appli).
 * Les valeurs viennent du service d'arrière-plan, ou de l'appli quand elle est ouverte.
 */
final class Widgets {

    private static final String MAP_FILE = "govee_widget_map.png";
    private static final Object LOCK = new Object();
    private static JSONObject last = null;
    private static long flushedAt = 0;

    private Widgets() {}

    /** Mesure reçue par le service : mémorisée, widgets rafraîchis au plus une fois par minute. */
    static void onSample(Context c, String id, double t, double h, int b, long now) {
        synchronized (LOCK) {
            try {
                if (last == null) last = new JSONObject(SampleStore.prefs(c).getString("w_last", "{}"));
                // valeur brute de la sonde : la correction d'étalonnage est appliquée à l'affichage
                last.put(id, new JSONObject().put("t", t).put("h", h).put("b", b).put("ts", now).put("raw", true));
            } catch (Exception ignored) {
                return;
            }
            if (now - flushedAt < 60_000) return;
            flushedAt = now;
            SampleStore.prefs(c).edit().putString("w_last", last.toString()).apply();
        }
        refresh(c);
    }

    /** Instantané envoyé par l'appli (noms, couleurs, valeurs, extérieur, mini-carte en base64). */
    static void setSnapshot(Context c, JSONObject snap, String mapB64) {
        synchronized (LOCK) {
            try {
                if (last == null) last = new JSONObject(SampleStore.prefs(c).getString("w_last", "{}"));
                JSONArray rows = snap.optJSONArray("rows");
                if (rows != null) for (int i = 0; i < rows.length(); i++) {
                    JSONObject r = rows.getJSONObject(i);
                    JSONObject old = last.optJSONObject(r.getString("id"));
                    if (old == null || old.optLong("ts") <= r.optLong("ts")) last.put(r.getString("id"), r);
                }
                SampleStore.prefs(c).edit().putString("w_last", last.toString()).putString("w_snap", snap.toString()).apply();
            } catch (Exception ignored) {
            }
        }
        if (mapB64 != null && !mapB64.isEmpty()) {
            try (FileOutputStream o = new FileOutputStream(new File(c.getFilesDir(), MAP_FILE))) {
                o.write(android.util.Base64.decode(mapB64, android.util.Base64.DEFAULT));
            } catch (Exception ignored) {
            }
        }
        refresh(c);
    }

    static void refresh(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        if (m == null) return;
        int[] a = m.getAppWidgetIds(new ComponentName(c, GoveeWidget.class));
        if (a.length > 0) render(c, m, a, false);
        int[] b = m.getAppWidgetIds(new ComponentName(c, GoveeMapWidget.class));
        if (b.length > 0) render(c, m, b, true);
    }

    private static PendingIntent openApp(Context c) {
        Intent open = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
        return open == null ? null : PendingIntent.getActivity(c, 2, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static int color(String s, int def) {
        try {
            return s == null || s.isEmpty() ? def : Color.parseColor(s);
        } catch (Exception e) {
            return def;
        }
    }

    static void render(Context c, AppWidgetManager m, int[] ids, boolean map) {
        JSONObject snap, vals;
        try {
            snap = new JSONObject(SampleStore.prefs(c).getString("w_snap", "{}"));
            vals = new JSONObject(SampleStore.prefs(c).getString("w_last", "{}"));
        } catch (Exception e) {
            snap = new JSONObject();
            vals = new JSONObject();
        }
        long now = System.currentTimeMillis(), newest = 0;
        String pkg = c.getPackageName();
        RemoteViews v = new RemoteViews(pkg, map ? R.layout.govee_widget_map : R.layout.govee_widget);
        PendingIntent pi = openApp(c);
        if (pi != null) v.setOnClickPendingIntent(R.id.gw_root, pi);
        JSONObject names = snap.optJSONObject("names"), colors = snap.optJSONObject("colors");
        JSONObject offT = snap.optJSONObject("off"), offH = snap.optJSONObject("offH");
        JSONArray order = snap.optJSONArray("order");
        if (!map) {
            v.removeAllViews(R.id.gw_rows);
            int n = order != null ? order.length() : vals.length();
            Iterator<String> keys = vals.keys();
            for (int i = 0; i < n; i++) {
                String id = order != null ? order.optString(i) : keys.next();
                JSONObject r = vals.optJSONObject(id);
                if (r == null) continue;
                long ts = r.optLong("ts");
                newest = Math.max(newest, ts);
                boolean stale = now - ts > 15 * 60_000L;
                RemoteViews row = new RemoteViews(pkg, R.layout.govee_widget_row);
                row.setTextColor(R.id.gw_dot, color(colors != null ? colors.optString(id) : null, Color.LTGRAY));
                row.setTextViewText(R.id.gw_name, names != null ? names.optString(id, id) : id);
                boolean raw = r.optBoolean("raw", false);
                double tv = r.optDouble("t") + (raw && offT != null ? offT.optDouble(id, 0) : 0);
                double hv = r.optDouble("h") + (raw && offH != null ? offH.optDouble(id, 0) : 0);
                hv = Math.max(0, Math.min(100, hv));
                row.setTextViewText(R.id.gw_t, String.format(Locale.FRANCE, "%.1f°", tv));
                row.setTextViewText(R.id.gw_h, String.format(Locale.FRANCE, "%.0f %%", hv));
                row.setTextColor(R.id.gw_t, stale ? Color.GRAY : Color.WHITE);
                v.addView(R.id.gw_rows, row);
            }
            JSONObject ext = snap.optJSONObject("ext");
            if (ext != null && !Double.isNaN(ext.optDouble("t"))) {
                RemoteViews row = new RemoteViews(pkg, R.layout.govee_widget_row);
                row.setTextColor(R.id.gw_dot, Color.parseColor("#9aa7b4"));
                row.setTextViewText(R.id.gw_name, "Extérieur");
                row.setTextViewText(R.id.gw_t, String.format(Locale.FRANCE, "%.1f°", ext.optDouble("t")));
                row.setTextViewText(R.id.gw_h, Double.isNaN(ext.optDouble("h")) ? "" : String.format(Locale.FRANCE, "%.0f %%", ext.optDouble("h")));
                v.addView(R.id.gw_rows, row);
            }
            v.setViewVisibility(R.id.gw_empty, n == 0 ? View.VISIBLE : View.GONE);
        } else {
            File f = new File(c.getFilesDir(), MAP_FILE);
            Bitmap bm = f.exists() ? BitmapFactory.decodeFile(f.getAbsolutePath()) : null;
            if (bm != null) {
                v.setImageViewBitmap(R.id.gw_map, bm);
                v.setViewVisibility(R.id.gw_empty, View.GONE);
            } else {
                v.setViewVisibility(R.id.gw_empty, View.VISIBLE);
            }
            newest = snap.optLong("mapTs", 0);
        }
        String when = newest > 0 ? new SimpleDateFormat("HH:mm", Locale.FRANCE).format(new Date(newest)) : "—";
        v.setTextViewText(R.id.gw_title, (map ? "Carte · " : "Températures · ") + when);
        m.updateAppWidget(ids, v);
    }
}
