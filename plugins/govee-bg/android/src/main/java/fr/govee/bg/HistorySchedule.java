package fr.govee.bg;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;
import java.util.Calendar;

/**
 * Planification de la récupération automatique de la mémoire des sondes.
 * Réglages (SharedPreferences) : hist_on, hist_every (heures), hist_at (minutes depuis minuit).
 * Une alarme exacte réveille le téléphone et lance GoveeScanService avec ACTION_HISTORY,
 * appli fermée comprise (une alarme exacte autorise le démarrage d'un service au premier plan).
 */
public class HistorySchedule extends BroadcastReceiver {

    static final String ACTION_ALARM = "fr.govee.bg.HISTORY_ALARM";

    static long next(SharedPreferences p, long now) {
        int every = Math.max(1, p.getInt("hist_every", 24));
        int at = p.getInt("hist_at", 3 * 60);
        Calendar c = Calendar.getInstance();
        c.setTimeInMillis(now);
        c.set(Calendar.HOUR_OF_DAY, at / 60);
        c.set(Calendar.MINUTE, at % 60);
        c.set(Calendar.SECOND, 0);
        c.set(Calendar.MILLISECOND, 0);
        long t = c.getTimeInMillis();
        // première échéance de la journée à l'heure choisie, puis toutes les « every » heures
        while (t - (long) every * 3_600_000L > now) t -= (long) every * 3_600_000L;
        while (t <= now + 30_000) t += (long) every * 3_600_000L;
        return t;
    }

    private static PendingIntent pi(Context c) {
        Intent i = new Intent(c, HistorySchedule.class).setAction(ACTION_ALARM);
        return PendingIntent.getBroadcast(c, 5076, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static void schedule(Context c) {
        SharedPreferences p = SampleStore.prefs(c);
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        am.cancel(pi(c));
        if (!p.getBoolean("hist_on", false)) {
            p.edit().putLong("hist_next", 0).apply();
            return;
        }
        long t = next(p, System.currentTimeMillis());
        boolean exact = Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms();
        try {
            if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, pi(c));
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, pi(c));
        } catch (SecurityException e) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, pi(c));
            exact = false;
        }
        p.edit().putLong("hist_next", t).putBoolean("hist_exact", exact).apply();
    }

    @Override
    public void onReceive(Context c, Intent intent) {
        if (!ACTION_ALARM.equals(intent.getAction())) return;
        try {
            if (SampleStore.prefs(c).getBoolean("hist_on", false)) GoveeScanService.startHistory(c, 0);
        } catch (Exception e) {
            Log.w(HistoryDownloader.TAG, "Récupération automatique impossible", e);
            SampleStore.prefs(c).edit().putLong("hist_run_ts", System.currentTimeMillis())
                .putString("hist_run_txt", "non lancée : " + e.getMessage()).apply();
        }
        schedule(c);
    }
}
