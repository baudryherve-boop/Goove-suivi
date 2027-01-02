package fr.govee.bg;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.PowerManager;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

@CapacitorPlugin(
    name = "GoveeBg",
    permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications") }
)
public class GoveeBgPlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        Context c = getContext();
        int interval = call.getInt("interval", 30);
        SampleStore.prefs(c).edit().putBoolean("enabled", true).putInt("interval", interval).apply();
        try {
            GoveeScanService.start(c);
            call.resolve(status());
        } catch (Exception e) {
            call.reject("Démarrage impossible : " + e.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Context c = getContext();
        SampleStore.prefs(c).edit().putBoolean("enabled", false).apply();
        c.stopService(new Intent(c, GoveeScanService.class));
        // sans le service, plus de pilotage : le thermostat revient tout de suite à son planning
        if (PacPilot.on(c)) PacPilot.commandAsync(c, PacPilot.ACT_HOME, null);
        call.resolve(status());
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(status());
    }

    /**
     * Renvoie un morceau des mesures accumulées : { data, bytes, more }.
     * Rien n'est effacé tant que l'appli n'a pas appelé ack({ bytes }) après les avoir enregistrées.
     */
    @PluginMethod
    public void drain(PluginCall call) {
        Object[] d = SampleStore.drain(getContext());
        JSObject r = new JSObject();
        r.put("data", (String) d[0]);
        r.put("bytes", (int) (Integer) d[1]);
        r.put("more", (boolean) (Boolean) d[2]);
        call.resolve(r);
    }

    /** Dernières annonces reçues par le service : { data: "mac;ts;nom;t;h;batterie;rssi\n…" } (rien n'est enregistré). */
    @PluginMethod
    public void live(PluginCall call) {
        StringBuilder sb = new StringBuilder();
        for (java.util.Map.Entry<String, String> e : GoveeScanService.LIVE.entrySet()) sb.append(e.getKey()).append(';').append(e.getValue()).append('\n');
        JSObject r = new JSObject();
        r.put("data", sb.toString());
        r.put("running", GoveeScanService.running);
        call.resolve(r);
    }

    /** Confirme l'enregistrement du morceau rendu par drain() : { bytes }. */
    @PluginMethod
    public void ack(PluginCall call) {
        Integer b = call.getInt("bytes", 0);
        SampleStore.ack(getContext(), b == null ? 0 : b);
        call.resolve();
    }

    /** Réglages des alertes (JSON) : on, drop, dropMin, silentMin, battery, quiet, quietFrom, quietTo, names. */
    @PluginMethod
    public void setAlerts(PluginCall call) {
        JSObject cfg = call.getObject("config", new JSObject());
        SampleStore.prefs(getContext()).edit().putString("alerts", cfg.toString()).apply();
        Alerts.createChannels(getContext());
        call.resolve();
    }

    /** Notification d'une alerte du bilan : { key, title, text }. */
    @PluginMethod
    public void notifyUser(PluginCall call) {
        new Alerts(getContext()).fromApp(call.getString("key", ""), call.getString("title", ""), call.getString("text", ""));
        call.resolve();
    }

    /** Instantané pour les widgets : { snap: {names, colors, order, rows, ext, mapTs}, map: PNG en base64 }. */
    @PluginMethod
    public void updateWidgets(PluginCall call) {
        JSObject snap = call.getObject("snap", new JSObject());
        String map = call.getString("map", null);
        try {
            Widgets.setSnapshot(getContext(), snap, map);
            call.resolve();
        } catch (Exception e) {
            call.reject("Widgets : " + e.getMessage());
        }
    }

    /**
     * Récupération automatique de la mémoire des sondes :
     * { on, every (heures), at (minutes depuis minuit), sensors: [{ id, name }] }.
     */
    @PluginMethod
    public void setHistory(PluginCall call) {
        Context c = getContext();
        StringBuilder ids = new StringBuilder();
        try {
            com.getcapacitor.JSArray arr = call.getArray("sensors", new com.getcapacitor.JSArray());
            for (int i = 0; i < arr.length(); i++) {
                org.json.JSONObject o = arr.getJSONObject(i);
                ids.append(o.optString("id")).append('|').append(o.optString("name").replace('\n', ' ')).append('\n');
            }
        } catch (Exception e) {
            call.reject("Liste des sondes illisible");
            return;
        }
        SampleStore.prefs(c).edit()
            .putBoolean("hist_on", Boolean.TRUE.equals(call.getBoolean("on", false)))
            .putInt("hist_every", call.getInt("every", 24))
            .putInt("hist_at", call.getInt("at", 180))
            .putString("hist_ids", ids.toString())
            .apply();
        HistorySchedule.schedule(c);
        call.resolve(histStatus());
    }

    @PluginMethod
    public void historyStatus(PluginCall call) {
        call.resolve(histStatus());
    }

    /** Lance tout de suite la récupération native ({ minutes }, 0 = depuis la dernière). */
    @PluginMethod
    public void runHistory(PluginCall call) {
        try {
            GoveeScanService.startHistory(getContext(), call.getInt("minutes", 0));
            call.resolve(histStatus());
        } catch (Exception e) {
            call.reject("Lancement impossible : " + e.getMessage());
        }
    }

    private JSObject histStatus() {
        android.content.SharedPreferences p = SampleStore.prefs(getContext());
        JSObject r = new JSObject();
        r.put("on", p.getBoolean("hist_on", false));
        r.put("next", p.getLong("hist_next", 0));
        r.put("exact", p.getBoolean("hist_exact", true));
        r.put("lastTs", p.getLong("hist_run_ts", 0));
        r.put("lastTxt", p.getString("hist_run_txt", ""));
        r.put("busy", HistoryDownloader.busy);
        return r;
    }

    /**
     * Pilotage de la PAC (étape 3) : { cfg, cred, plan, ctx }, chacun facultatif.
     * cfg : { on, mode ('auto'|'valid'), home, room, therm, relay, conf, confM, late, lev, levWe, cou, bmin, bmax, guard, maxAgeH, notifSent }
     * plan : { at, sum, seg: [[début ms, fin ms, consigne ou null]] }
     * ctx : de quoi refaire le plan appli fermée (ppContext, www/js/pac-plan.js)
     */
    @PluginMethod
    public void pacPilotSet(PluginCall call) {
        Context c = getContext();
        PacPilot.set(c, call.getObject("cfg", null), call.getObject("cred", null), call.getObject("plan", null));
        JSObject ctx = call.getObject("ctx", null);
        if (ctx != null) PacCalc.setContext(c, ctx);
        PacPilot.createChannels(c);
        if (Boolean.TRUE.equals(call.getBoolean("tick", false))) PacPilot.tickAsync(c, true);
        try {
            call.resolve(JSObject.fromJSONObject(PacPilot.snapshot(c)));
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    @PluginMethod
    public void pacPilotStatus(PluginCall call) {
        try {
            call.resolve(JSObject.fromJSONObject(PacPilot.snapshot(getContext())));
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    /** { cmd: 'pause' | 'resume' | 'approve' | 'ignore' | 'home' | 'tick' } : attend la fin du passage. */
    @PluginMethod
    public void pacPilotCmd(PluginCall call) {
        String cmd = call.getString("cmd", "tick");
        String a = "pause".equals(cmd) ? PacPilot.ACT_PAUSE : "resume".equals(cmd) ? PacPilot.ACT_RESUME : "approve".equals(cmd) ? PacPilot.ACT_APPROVE
            : "ignore".equals(cmd) ? PacPilot.ACT_IGNORE : "home".equals(cmd) ? PacPilot.ACT_HOME : "tick";
        PacPilot.commandAsync(getContext(), a, () -> {
            try {
                call.resolve(JSObject.fromJSONObject(PacPilot.snapshot(getContext())));
            } catch (Exception e) {
                call.reject(e.getMessage());
            }
        });
    }

    @SuppressLint("BatteryLife")
    @PluginMethod
    public void requestBatteryExemption(PluginCall call) {
        Context c = getContext();
        PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
        JSObject r = new JSObject();
        if (pm != null && pm.isIgnoringBatteryOptimizations(c.getPackageName())) {
            r.put("exempt", true);
            call.resolve(r);
            return;
        }
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + c.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            c.startActivity(i);
        } catch (Exception e) {
            Intent i = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            c.startActivity(i);
        }
        r.put("exempt", false);
        call.resolve(r);
    }

    private JSObject status() {
        Context c = getContext();
        PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
        JSObject r = new JSObject();
        r.put("enabled", SampleStore.prefs(c).getBoolean("enabled", false));
        r.put("running", GoveeScanService.running);
        r.put("lastSample", GoveeScanService.lastSampleTs);
        r.put("count", GoveeScanService.sampleCount);
        r.put("pendingBytes", SampleStore.pendingBytes(c));
        r.put("batteryExempt", pm != null && pm.isIgnoringBatteryOptimizations(c.getPackageName()));
        return r;
    }
}
