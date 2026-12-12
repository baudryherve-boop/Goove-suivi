package fr.govee.bg;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/** Relance l'enregistrement au démarrage du téléphone s'il était actif. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        try {
            HistorySchedule.schedule(c);
        } catch (Exception e) {
            Log.w(GoveeScanService.TAG, "Planification de la récupération impossible", e);
        }
        if (!SampleStore.prefs(c).getBoolean("enabled", false)) return;
        try {
            GoveeScanService.start(c);
        } catch (Exception e) {
            Log.w(GoveeScanService.TAG, "Relance au démarrage impossible", e);
        }
    }
}
