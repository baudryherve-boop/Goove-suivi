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
        call.resolve(status());
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(status());
    }

    /** Renvoie les mesures accumulées depuis le dernier appel, puis les efface côté natif. */
    @PluginMethod
    public void drain(PluginCall call) {
        JSObject r = new JSObject();
        r.put("data", SampleStore.drain(getContext()));
        call.resolve(r);
    }

    /** Réglages des alertes (JSON) : on, drop, dropMin, silentMin, battery, quiet, quietFrom, quietTo, names. */
    @PluginMethod
    public void setAlerts(PluginCall call) {
        JSObject cfg = call.getObject("config", new JSObject());
        SampleStore.prefs(getContext()).edit().putString("alerts", cfg.toString()).apply();
        Alerts.createChannels(getContext());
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
