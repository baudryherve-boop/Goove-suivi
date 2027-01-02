package fr.govee.bg;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import java.util.ArrayDeque;
import java.util.Calendar;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import org.json.JSONObject;

/**
 * Alertes calculées dans le service d'arrière-plan, appli fermée comprise :
 * chute rapide de température, capteur muet, pile faible.
 * Pendant la nuit silencieuse, les alertes arrivent sans son ni vibration.
 */
final class Alerts {

    static final String CH_ALERT = "govee_alertes";
    static final String CH_QUIET = "govee_alertes_nuit";
    private static final long COOLDOWN = 60 * 60_000L;

    private final Context ctx;
    private final Map<String, ArrayDeque<double[]>> hist = new HashMap<>();
    private final Map<String, Long> lastSeen = new HashMap<>();
    private final Map<String, Long> fired = new HashMap<>();
    private final long startedAt = System.currentTimeMillis();
    private JSONObject cfg = new JSONObject();
    private long cfgAt = 0;

    Alerts(Context c) {
        ctx = c;
        createChannels(c);
    }

    static void createChannels(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm == null) return;
        if (nm.getNotificationChannel(CH_ALERT) == null) {
            NotificationChannel ch = new NotificationChannel(CH_ALERT, "Alertes température", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("Chute rapide, capteur muet, pile faible");
            nm.createNotificationChannel(ch);
        }
        if (nm.getNotificationChannel(CH_QUIET) == null) {
            NotificationChannel ch = new NotificationChannel(CH_QUIET, "Alertes (nuit silencieuse)", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Les mêmes alertes, sans son, pendant la nuit silencieuse");
            ch.setSound(null, null);
            ch.enableVibration(false);
            nm.createNotificationChannel(ch);
        }
    }

    private JSONObject cfg() {
        long now = System.currentTimeMillis();
        if (now - cfgAt > 60_000) {
            cfgAt = now;
            try {
                cfg = new JSONObject(SampleStore.prefs(ctx).getString("alerts", "{}"));
            } catch (Exception e) {
                cfg = new JSONObject();
            }
        }
        return cfg;
    }

    private String nameOf(String id) {
        JSONObject n = cfg().optJSONObject("names");
        String s = n != null ? n.optString(id, "") : "";
        return s.isEmpty() ? id : s;
    }

    private boolean followed(String id) {
        JSONObject n = cfg().optJSONObject("names");
        return n == null || n.length() == 0 || n.has(id);
    }

    void onSample(String id, double t, int battery, long now) {
        JSONObject c = cfg();
        lastSeen.put(id, now);
        if (!c.optBoolean("on", true) || !followed(id)) return;
        // chute rapide : écart entre le maximum des N dernières minutes et la valeur actuelle
        int win = Math.max(5, c.optInt("dropMin", 10));
        double drop = c.optDouble("drop", 1.5);
        ArrayDeque<double[]> h = hist.get(id);
        if (h == null) hist.put(id, h = new ArrayDeque<>());
        h.addLast(new double[] { now, t });
        while (!h.isEmpty() && now - (long) h.peekFirst()[0] > win * 60_000L) h.pollFirst();
        double max = t;
        for (double[] p : h) max = Math.max(max, p[1]);
        if (max - t >= drop) {
            fire("drop:" + id, now, nameOf(id) + " : la température chute",
                String.format(Locale.FRANCE, "−%.1f °C en %d min (%.1f °C) : fenêtre ouverte ?", max - t, win, t));
        }
        int batt = c.optInt("battery", 15);
        if (battery > 0 && battery < batt) {
            fire("batt:" + id, now, nameOf(id) + " : pile faible", "Il reste " + battery + " % : pensez à changer les piles (2 × AAA).");
        }
    }

    /** Appelé toutes les 5 minutes par le service. */
    void periodic(long now) {
        JSONObject c = cfg();
        if (!c.optBoolean("on", true)) return;
        int silent = c.optInt("silentMin", 30);
        if (silent <= 0) return;
        JSONObject names = c.optJSONObject("names");
        if (names == null) return;
        for (Iterator<String> it = names.keys(); it.hasNext(); ) {
            String id = it.next();
            Long seen = lastSeen.get(id);
            long since = seen != null ? seen : startedAt;
            if (now - since > silent * 60_000L) {
                fire("mute:" + id, now, nameOf(id) + " ne répond plus",
                    "Aucune mesure depuis " + ((now - since) / 60_000L) + " min : trop loin du téléphone, ou pile vide ?");
            }
        }
    }

    private boolean quietNow(JSONObject c) {
        if (!c.optBoolean("quiet", true)) return false;
        Calendar k = Calendar.getInstance();
        int m = k.get(Calendar.HOUR_OF_DAY) * 60 + k.get(Calendar.MINUTE);
        int a = c.optInt("quietFrom", 22 * 60), b = c.optInt("quietTo", 7 * 60);
        return a <= b ? (m >= a && m < b) : (m >= a || m < b);
    }

    /** Alerte calculée par l'appli (appoint, pointe de puissance, usure) ; silencieuse la nuit comme les autres. */
    void fromApp(String key, String title, String text) {
        fire("app:" + key, System.currentTimeMillis(), title, text);
    }

    private void fire(String key, long now, String title, String text) {
        Long last = fired.get(key);
        if (last != null && now - last < COOLDOWN) return;
        fired.put(key, now);
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;
        Intent open = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
        PendingIntent pi = open == null ? null
            : PendingIntent.getActivity(ctx, 1, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder nb = new Notification.Builder(ctx, quietNow(cfg()) ? CH_QUIET : CH_ALERT)
            .setSmallIcon(R.drawable.ic_govee_bg)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setAutoCancel(true)
            .setCategory(Notification.CATEGORY_STATUS);
        if (pi != null) nb.setContentIntent(pi);
        try {
            nm.notify(key.hashCode(), nb.build());
        } catch (SecurityException ignored) {
            // notifications refusées par l'utilisateur
        }
    }
}
