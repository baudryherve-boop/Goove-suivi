package fr.govee.bg;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Boutons des notifications du pilotage : valider, ignorer, suspendre, revenir au planning. */
public class PacPilotReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        String a = intent.getAction();
        if (a == null || !a.startsWith("fr.govee.bg.PAC_")) return;
        final PendingResult pr = goAsync();
        PacPilot.commandAsync(c, a, pr::finish);
    }
}
