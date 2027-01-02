package fr.govee.bg;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Pilotage de la PAC par le thermostat Netatmo, appli fermée comprise (étape 3).
 *
 * L'appli calcule le plan (consignes conseillées pour 48 h) et le confie ici. Toutes les 10 minutes,
 * le service lit l'état du thermostat et applique la consigne du moment. Appli fermée, PacCalc refait le
 * plan toutes les heures.
 *
 * Sécurités :
 *  · chaque consigne est envoyée en mode « manuel » avec une heure de fin à 2 h au plus, renouvelée tant
 *    que tout va bien : si le téléphone, le réseau ou l'appli s'arrêtent, le thermostat revient tout seul
 *    à son planning Netatmo au plus tard 2 h après ;
 *  · Netatmo injoignable ou thermostat hors de portée du relais pendant 30 min : alerte ;
 *  · hors-gel ou arrêt sans que l'appli l'ait demandé : alerte (avec un bouton pour revenir au planning) ;
 *  · consigne changée à la main (thermostat, appli Netatmo) : pilotage suspendu jusqu'à la fin de cette
 *    consigne manuelle ;
 *  · plan trop ancien (ni l'appli ni PacCalc ne l'ont refait depuis 12 h) : retour au planning ;
 *  · consigne toujours entre les bornes choisies ; garde-fou : en journée, si le thermostat mesure
 *    0,75 °C sous la température visée (confort du matin, puis de la journée), la consigne y remonte ;
 *  · absence : la consigne peut descendre jusqu'à la température choisie et le garde-fou ne surveille que
 *    celle-ci ; à l'approche du retour, si le téléphone n'est pas rentré, une notification propose de prolonger ;
 *  · pause : retour immédiat au planning, plus rien n'est envoyé jusqu'à la reprise.
 */
final class PacPilot {

    static final String TAG = "GoveePac";
    static final String CH = "govee_chauffage", CH_INFO = "govee_chauffage_info";
    static final String ACT_APPROVE = "fr.govee.bg.PAC_APPROVE", ACT_IGNORE = "fr.govee.bg.PAC_IGNORE",
        ACT_PAUSE = "fr.govee.bg.PAC_PAUSE", ACT_RESUME = "fr.govee.bg.PAC_RESUME", ACT_HOME = "fr.govee.bg.PAC_HOME", ACT_EXTEND = "fr.govee.bg.PAC_EXTEND";
    static final long TICK = 10 * 60_000L, MAX_END = 2 * 3600_000L, FAIL_ALERT = 30 * 60_000L;
    /** La consigne dépasse un peu la fin de sa tranche : le passage suivant la remplace, sans retour au planning entre les deux. */
    static final long OVERLAP = 15 * 60_000L;
    private static final long HOUR = 3600_000L, BEFORE = 14 * HOUR, AWAY = 2 * HOUR;
    private static final String API = "https://api.netatmo.com";
    private static final ExecutorService EX = Executors.newSingleThreadExecutor();
    private static volatile boolean busy = false;

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("govee_pac", Context.MODE_PRIVATE);
    }

    static JSONObject obj(SharedPreferences p, String k) {
        try {
            return new JSONObject(p.getString(k, "{}"));
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    static boolean on(Context c) {
        return obj(prefs(c), "cfg").optBoolean("on", false);
    }

    // ---------- appels depuis le service et le pont ----------

    /** Appelé par le service toutes les 5 min : un passage toutes les 10 min (ou tout de suite si forcé). */
    static void tickAsync(Context c, boolean force) {
        Context app = c.getApplicationContext();
        if (busy) return;
        SharedPreferences p = prefs(app);
        if (!force && System.currentTimeMillis() - p.getLong("tickAt", 0) < TICK - 30_000) return;
        if (!obj(p, "cfg").optBoolean("on", false) && !p.getBoolean("homePending", false)) return;
        EX.execute(() -> runSafe(app, null));
    }

    /** Commande (pause, reprise, validation…) sur un fil à part ; done appelé à la fin. */
    static void commandAsync(Context c, String action, Runnable done) {
        Context app = c.getApplicationContext();
        EX.execute(() -> {
            runSafe(app, action);
            if (done != null) done.run();
        });
    }

    private static void runSafe(Context c, String action) {
        busy = true;
        try {
            if (action != null) command(c, action);
            tick(c);
        } catch (Exception e) {
            Log.w(TAG, "Pilotage", e);
        } finally {
            busy = false;
        }
    }

    private static void command(Context c, String a) throws Exception {
        SharedPreferences p = prefs(c);
        long now = System.currentTimeMillis();
        SharedPreferences.Editor ed = p.edit();
        cancel(c, "valid");
        switch (a) {
            case ACT_PAUSE:
                ed.putLong("pausedUntil", Long.MAX_VALUE).putBoolean("homePending", true).apply();
                log(c, "Pilotage suspendu : retour au planning Netatmo");
                break;
            case ACT_RESUME:
                ed.putLong("pausedUntil", 0).putLong("takeoverUntil", 0).putBoolean("perimeNotified", false).putLong("tickAt", 0).apply();
                log(c, "Pilotage repris");
                break;
            case ACT_APPROVE:
                ed.putLong("approvedUntil", now + 24 * 3600_000L).putLong("ignoredUntil", 0).apply();
                log(c, "Plan validé pour 24 h");
                break;
            case ACT_IGNORE:
                ed.putLong("ignoredUntil", now + 6 * 3600_000L).apply();
                log(c, "Plan ignoré (nouvelle proposition dans 6 h)");
                break;
            case ACT_HOME:
                ed.putBoolean("homePending", true).apply();
                log(c, "Retour au planning demandé");
                break;
            case ACT_EXTEND: {
                cancel(c, "retour");
                JSONObject cfg = obj(p, "cfg");
                long end = absEnd(p, cfg);
                if (end == 0) break;
                long to = Math.max(end, now) + 24 * HOUR;
                ed.putLong("absExtA", cfg.optLong("absA", 0)).putLong("absExtTo", to).putBoolean("recalc", true).putLong("bgTry", 0).apply();
                log(c, "Absence prolongée jusqu'au " + dhm(to));
                break;
            }
            default:
                break;
        }
    }

    // ---------- absence ----------

    /** Fin de l'absence, prolongée ou non depuis la notification ; 0 sans absence. */
    static long absEnd(SharedPreferences p, JSONObject cfg) {
        long a = cfg.optLong("absA", 0), b = cfg.optLong("absB", 0);
        if (a == 0 || b <= a) return 0;
        return p.getLong("absExtA", 0) == a ? Math.max(b, p.getLong("absExtTo", 0)) : b;
    }

    private static boolean absent(SharedPreferences p, JSONObject cfg, long now) {
        return cfg.optLong("absA", 0) <= now && now < absEnd(p, cfg);
    }

    /** Le téléphone n'entend plus les sondes alors que le retour approche ou est passé : proposer de prolonger. */
    private static void checkReturn(Context c, SharedPreferences p, JSONObject cfg, long now) {
        long end = absEnd(p, cfg), heard = RecentBins.lastAt(c);
        if (end == 0 || now < cfg.optLong("absA", 0) || now < end - BEFORE || now > end + 12 * HOUR) return;
        if (heard == 0 || now - heard < AWAY) {
            if (now >= end) cancel(c, "retour");
            return;
        }
        String key = end + (now < end ? "a" : "b");
        if (key.equals(p.getString("retourAsked", ""))) return;
        p.edit().putString("retourAsked", key).apply();
        String txt = now < end
            ? "Retour prévu le " + dhm(end) + " : la maison va se réchauffer d'ici là. Si vous rentrez plus tard, prolongez l'absence."
            : "L'absence est terminée depuis le " + dhm(end) + ", mais le téléphone n'est pas rentré. La maison est chauffée normalement.";
        Notification.Builder nb = builder(c, CH, now < end ? "Retour bientôt ?" : "Toujours absents ?", txt);
        nb.addAction(new Notification.Action.Builder((android.graphics.drawable.Icon) null, "Prolonger de 24 h", action(c, ACT_EXTEND, 35)).build());
        post(c, "retour", nb);
    }

    // ---------- le passage régulier ----------

    private static void tick(Context c) throws Exception {
        SharedPreferences p = prefs(c);
        JSONObject cfg = obj(p, "cfg");
        long now = System.currentTimeMillis();
        p.edit().putLong("tickAt", now).apply();
        boolean active = cfg.optBoolean("on", false);
        if (!active && !p.getBoolean("homePending", false)) {
            state(c, "off", "Pilotage arrêté : le thermostat suit son planning Netatmo.");
            return;
        }
        String home = cfg.optString("home"), room = cfg.optString("room");
        if (home.isEmpty() || room.isEmpty()) {
            state(c, "panne", "Thermostat Netatmo non relié.");
            return;
        }
        // 1. état du thermostat
        JSONObject st;
        try {
            st = status(c, home, room, cfg.optString("therm"));
        } catch (Exception e) {
            fail(c, now, "Netatmo injoignable : " + e.getMessage());
            return;
        }
        p.edit().putString("status", st.toString()).apply();
        if (!st.optBoolean("reach", true)) {
            fail(c, now, "Le thermostat ne répond plus au relais (pile, portée ?)");
            return;
        }
        long fs = p.getLong("failSince", 0);
        if (fs > 0) {
            p.edit().putLong("failSince", 0).apply();
            if (p.getBoolean("failNotified", false)) {
                p.edit().putBoolean("failNotified", false).apply();
                notify(c, "fail", CH, "Thermostat de nouveau joignable", "La communication avec le thermostat Netatmo est rétablie.", false);
            }
            log(c, "Communication rétablie");
        }
        JSONObject last = obj(p, "last");
        String mode = st.optString("mode");
        double sp = st.optDouble("sp", Double.NaN), tin = st.optDouble("tin", Double.NaN);
        long end = st.optLong("end", 0);
        boolean ours = "manual".equals(last.optString("mode")) && last.optLong("end", 0) > now;
        // dans les 2 dernières minutes, le thermostat a pu reprendre son planning tout seul : ce n'est pas une reprise en main
        boolean ending = ours && last.optLong("end", 0) - now < 120_000L && !"manual".equals(mode);

        // 2. retour au planning demandé (pause, arrêt, bouton)
        if (p.getBoolean("homePending", false)) {
            if ("manual".equals(mode)) {
                sendHome(c, home, room);
                log(c, "Thermostat remis sur son planning");
            }
            p.edit().putBoolean("homePending", false).putString("last", new JSONObject().put("mode", "home").put("at", now).toString()).apply();
            if (!active) {
                state(c, "off", "Pilotage arrêté : le thermostat suit son planning Netatmo.");
                return;
            }
            last = obj(p, "last");
            ours = false;
            mode = "schedule";
        }

        // 3. hors-gel ou arrêt sans demande
        if ("hg".equals(mode) || "off".equals(mode)) {
            if (!mode.equals(p.getString("hgSeen", ""))) {
                p.edit().putString("hgSeen", mode).apply();
                String what = "hg".equals(mode) ? "hors-gel" : "arrêt";
                log(c, "Thermostat passé en " + what + " sans demande de l'appli");
                notifyHome(c, "hg", "Thermostat en " + what, "Le thermostat est passé en " + what + " sans que l'appli le demande. Le pilotage attend. Touchez « Revenir au planning » si ce n'est pas voulu.");
            }
            state(c, "attente", "Thermostat en " + ("hg".equals(mode) ? "hors-gel" : "arrêt") + " : pilotage en attente.");
            return;
        } else if (!p.getString("hgSeen", "").isEmpty()) {
            p.edit().putString("hgSeen", "").apply();
            cancel(c, "hg");
        }

        // absence : la maison reste chaude et chauffe encore, un jour après le départ et avant la remontée du retour
        if (absent(p, cfg, now) && now - cfg.optLong("absA", 0) > 24 * HOUR && absEnd(p, cfg) - now > 24 * HOUR) {
            double abs = cfg.optDouble("absT", 16);
            if (st.optBoolean("heat") && tin > abs + 1.5 && now - p.getLong("emptyAt", 0) > 24 * HOUR) {
                p.edit().putLong("emptyAt", now).apply();
                notify(c, "empty", CH, "Maison vide, mais chauffée", String.format(Locale.FRANCE, "%.1f °C au thermostat pour %.1f °C demandés pendant l'absence, et la PAC chauffe encore.", tin, abs), false);
                log(c, "Absence : la PAC chauffe encore");
            }
        }

        // 4. pause
        if (p.getLong("pausedUntil", 0) > now) {
            state(c, "pause", "Pilotage suspendu : le thermostat suit son planning Netatmo.");
            return;
        }

        // 5. reprise en main : consigne changée ailleurs que par l'appli
        if (ours && !ending && !("manual".equals(mode) && Math.abs(sp - last.optDouble("sp", -99)) < 0.05 && Math.abs(end - last.optLong("end", 0)) < 120_000)) {
            long until = "manual".equals(mode) && end > now ? end : last.optLong("end", now + 3600_000L);
            if ("away".equals(mode)) until = Math.max(until, now + 3 * 3600_000L);
            p.edit().putLong("takeoverUntil", until).putString("last", new JSONObject().put("mode", "user").put("at", now).toString()).apply();
            String txt = "Consigne changée hors de l'appli : pilotage suspendu jusqu'à " + hm(until) + ".";
            log(c, txt);
            notify(c, "takeover", CH_INFO, "Reprise en main", txt, false);
        }
        long tko = p.getLong("takeoverUntil", 0);
        if (tko > now) {
            state(c, "reprise", "Reprise en main : pilotage suspendu jusqu'à " + hm(tko) + ".");
            return;
        }
        if ("away".equals(mode)) {
            state(c, "attente", "Thermostat en mode absent : pilotage en attente.");
            return;
        }

        checkReturn(c, p, cfg, now);

        // 6. plan, refait ici s'il a vieilli (avec validation : seulement une fois validé, pour ne pas redemander)
        if (!"valid".equals(cfg.optString("mode")) || p.getLong("approvedUntil", 0) > now) PacCalc.refresh(c, cfg, st, now);
        JSONObject plan = obj(p, "plan");
        long planAt = plan.optLong("at", 0), maxAge = cfg.optLong("maxAgeH", 12) * 3600_000L;
        if (planAt == 0 || now - planAt > maxAge) {
            if (ours) {
                sendHome(c, home, room);
                p.edit().putString("last", new JSONObject().put("mode", "home").put("at", now).toString()).apply();
            }
            if (!p.getBoolean("perimeNotified", false) && planAt > 0) {
                p.edit().putBoolean("perimeNotified", true).apply();
                log(c, "Plan trop ancien : retour au planning");
                notify(c, "perime", CH, "Pilotage en attente", "Le plan date de plus de " + (maxAge / 3600_000L) + " h : le thermostat suit son planning. Ouvrez l'appli pour le recalculer.", false);
            }
            state(c, "perime", planAt == 0 ? "Pas encore de plan : ouvrez l'onglet Chauffage." : "Plan trop ancien : le thermostat suit son planning.");
            return;
        }
        p.edit().putBoolean("perimeNotified", false).apply();

        // 7. validation par notification
        if ("valid".equals(cfg.optString("mode")) && p.getLong("approvedUntil", 0) < now) {
            if (ours) {
                sendHome(c, home, room);
                p.edit().putString("last", new JSONObject().put("mode", "home").put("at", now).toString()).apply();
            }
            boolean changes = hasChanges(plan, now);
            if (changes && p.getLong("ignoredUntil", 0) < now && (planAt != p.getLong("askedPlan", 0) && now - p.getLong("askedAt", 0) > 3 * 3600_000L)) {
                p.edit().putLong("askedPlan", planAt).putLong("askedAt", now).apply();
                askApproval(c, plan.optString("sum", "Nouveau plan de consignes pour les prochaines heures."));
                log(c, "Plan proposé : en attente de validation");
            }
            state(c, "validation", changes ? "Plan en attente de votre validation (notification)." : "Le planning Netatmo convient : rien à changer.");
            return;
        }

        // 8. consigne du moment
        JSONArray seg = plan.optJSONArray("seg");
        double want = Double.NaN;
        long segEnd = 0;
        if (seg != null) for (int i = 0; i < seg.length(); i++) {
            JSONArray s = seg.optJSONArray(i);
            if (s == null) continue;
            long a = s.optLong(0), b = s.optLong(1);
            if (a <= now && now < b) {
                want = s.isNull(2) ? Double.NaN : s.optDouble(2);
                segEnd = b;
                break;
            }
        }
        if (segEnd == 0) {
            state(c, "perime", "Le plan ne couvre plus l'heure actuelle : le thermostat suit son planning.");
            if (ours) sendHome(c, home, room);
            return;
        }
        double bmin = cfg.optDouble("bmin", 17), bmax = cfg.optDouble("bmax", 22), goal = goal(cfg);
        boolean away = absent(p, cfg, now);
        if (away) {
            goal = cfg.optDouble("absT", bmin);
            bmin = Math.min(bmin, goal);
        }
        // garde-fou du confort en journée
        boolean guard = false;
        if (cfg.optBoolean("guard", true) && (away || day(cfg)) && !Double.isNaN(tin)) {
            double target = Double.isNaN(want) ? sp : want;
            if (tin < goal - 0.75 && target < goal) {
                want = goal;
                guard = true;
                if (now - p.getLong("guardAt", 0) > 3 * 3600_000L) {
                    p.edit().putLong("guardAt", now).apply();
                    String txt = String.format(Locale.FRANCE, "Il fait %.1f °C au thermostat : consigne remontée à %.1f °C.", tin, goal);
                    log(c, "Garde-fou : " + txt);
                    notify(c, "guard", CH, "Garde-fou du confort", txt, false);
                }
                segEnd = Math.min(segEnd, now + 3600_000L);
            }
        }
        if (Double.isNaN(want)) {
            if (ours) {
                sendHome(c, home, room);
                p.edit().putString("last", new JSONObject().put("mode", "home").put("at", now).toString()).apply();
                log(c, "Retour au planning (le plan le suit jusqu'à " + hm(segEnd) + ")");
            }
            state(c, "actif", "Pilotage actif : le planning Netatmo convient jusqu'à " + hm(segEnd) + ".");
            return;
        }
        want = Math.max(bmin, Math.min(bmax, Math.round(want * 2) / 2.0));
        long newEnd = Math.min(segEnd + OVERLAP, now + MAX_END);
        newEnd = (newEnd / 60_000L) * 60_000L;
        boolean same = "manual".equals(mode) && Math.abs(sp - want) < 0.05;
        boolean renew = same && end - now < 40 * 60_000L && newEnd - end > 10 * 60_000L;
        if (!same || renew || !ours) {
            sendManual(c, home, room, want, newEnd);
            p.edit().putString("last", new JSONObject().put("mode", "manual").put("sp", want).put("end", newEnd).put("at", now).toString()).apply();
            if (!same || !ours) {
                String txt = String.format(Locale.FRANCE, "Consigne %.1f °C jusqu'à %s%s", want, hm(newEnd), guard ? " (garde-fou)" : "");
                log(c, txt);
                if (obj(prefs(c), "cfg").optBoolean("notifSent", true)) notify(c, "sent", CH_INFO, "Chauffage piloté", txt, true);
            }
        }
        state(c, "actif", String.format(Locale.FRANCE, "Pilotage actif : %.1f °C jusqu'à %s.", want, hm(segEnd)));
    }

    private static boolean hasChanges(JSONObject plan, long now) {
        JSONArray seg = plan.optJSONArray("seg");
        if (seg == null) return false;
        for (int i = 0; i < seg.length(); i++) {
            JSONArray s = seg.optJSONArray(i);
            if (s != null && s.optLong(1) > now && s.optLong(0) < now + 24 * 3600_000L && !s.isNull(2)) return true;
        }
        return false;
    }

    private static double hour() {
        Calendar k = Calendar.getInstance();
        return k.get(Calendar.HOUR_OF_DAY) + k.get(Calendar.MINUTE) / 60.0;
    }

    private static double lever(JSONObject cfg) {
        int dow = Calendar.getInstance().get(Calendar.DAY_OF_WEEK);
        boolean we = dow == Calendar.SATURDAY || dow == Calendar.SUNDAY;
        return cfg.optDouble(we ? "levWe" : "lev", we ? 8 : 6.5);
    }

    /** Température visée en ce moment, au demi-degré : même courbe que ppTarget (www/js/pac-plan.js). */
    private static double goal(JSONObject cfg) {
        double conf = cfg.optDouble("conf", 21), am = Math.min(conf, cfg.optDouble("confM", conf));
        double x = (hour() - lever(cfg) - 2) / cfg.optDouble("late", 4);
        return Math.round((am + (conf - am) * Math.max(0, Math.min(1, x))) * 2) / 2.0;
    }

    private static boolean day(JSONObject cfg) {
        double h = hour();
        return h >= lever(cfg) && h < cfg.optDouble("cou", 23);
    }

    private static void fail(Context c, long now, String why) {
        SharedPreferences p = prefs(c);
        long fs = p.getLong("failSince", 0);
        if (fs == 0) {
            p.edit().putLong("failSince", now).apply();
            fs = now;
            log(c, why);
        }
        if (now - fs >= FAIL_ALERT && !p.getBoolean("failNotified", false)) {
            p.edit().putBoolean("failNotified", true).apply();
            notify(c, "fail", CH, "Thermostat injoignable", why + ". Depuis " + hm(fs) + ". Le thermostat reviendra seul à son planning Netatmo au plus tard 2 h après le dernier envoi.", false);
        }
        state(c, "panne", why + " (depuis " + hm(fs) + ")");
    }

    // ---------- Netatmo ----------

    private static String token(Context c, boolean force) throws Exception {
        SharedPreferences p = prefs(c);
        JSONObject cr = obj(p, "cred");
        if (cr.optString("rt").isEmpty()) throw new Exception("identifiants absents");
        if (!force && !cr.optString("at").isEmpty() && System.currentTimeMillis() < cr.optLong("exp", 0) - 120_000) return cr.optString("at");
        JSONObject r = http("POST", "/oauth2/token", "grant_type=refresh_token&refresh_token=" + enc(cr.optString("rt")) + "&client_id=" + enc(cr.optString("cid")) + "&client_secret=" + enc(cr.optString("csec")), null);
        if (r.optInt("_status") != 200 || r.optString("access_token").isEmpty()) throw new Exception("connexion refusée (" + r.optInt("_status") + ")");
        cr.put("at", r.optString("access_token"));
        if (!r.optString("refresh_token").isEmpty()) cr.put("rt", r.optString("refresh_token"));
        cr.put("exp", System.currentTimeMillis() + r.optLong("expires_in", 10800) * 1000L);
        p.edit().putString("cred", cr.toString()).apply();
        return cr.optString("at");
    }

    static JSONObject api(Context c, String method, String path, String q) throws Exception {
        for (int i = 0; i < 2; i++) {
            JSONObject r = "GET".equals(method) ? http("GET", path + "?" + q, null, token(c, i > 0)) : http("POST", path, q, token(c, i > 0));
            int s = r.optInt("_status");
            if (s == 200) return r;
            if ((s == 401 || s == 403) && i == 0) continue;
            JSONObject er = r.optJSONObject("error");
            throw new Exception("Netatmo " + s + (er != null ? " : " + er.optString("message") : ""));
        }
        throw new Exception("Netatmo : accès refusé");
    }

    private static JSONObject status(Context c, String home, String room, String therm) throws Exception {
        JSONObject d = api(c, "GET", "/api/homestatus", "home_id=" + enc(home));
        JSONObject H = d.optJSONObject("body") != null ? d.optJSONObject("body").optJSONObject("home") : null;
        if (H == null) throw new Exception("réponse illisible");
        JSONObject out = new JSONObject().put("ts", System.currentTimeMillis());
        JSONArray rooms = H.optJSONArray("rooms");
        boolean found = false;
        if (rooms != null) for (int i = 0; i < rooms.length(); i++) {
            JSONObject r = rooms.optJSONObject(i);
            if (r == null || !room.equals(r.optString("id"))) continue;
            found = true;
            if (r.has("therm_measured_temperature")) out.put("tin", r.optDouble("therm_measured_temperature"));
            if (r.has("therm_setpoint_temperature")) out.put("sp", r.optDouble("therm_setpoint_temperature"));
            out.put("mode", r.optString("therm_setpoint_mode"));
            out.put("end", r.optLong("therm_setpoint_end_time", 0) * 1000L);
            out.put("reach", r.optBoolean("reachable", true));
        }
        if (!found) throw new Exception("pièce du thermostat introuvable");
        JSONArray mods = H.optJSONArray("modules");
        if (mods != null) for (int i = 0; i < mods.length(); i++) {
            JSONObject m = mods.optJSONObject(i);
            if (m == null || !therm.equals(m.optString("id"))) continue;
            if (m.has("reachable")) out.put("reach", m.optBoolean("reachable", true) && out.optBoolean("reach", true));
            if (m.has("boiler_status")) out.put("heat", m.optBoolean("boiler_status"));
            out.put("batt", m.optString("battery_state"));
        }
        return out;
    }

    private static void sendManual(Context c, String home, String room, double t, long end) throws Exception {
        api(c, "POST", "/api/setroomthermpoint", "home_id=" + enc(home) + "&room_id=" + enc(room) + "&mode=manual&temp=" + String.format(Locale.US, "%.1f", t) + "&endtime=" + (end / 1000L));
    }

    private static void sendHome(Context c, String home, String room) throws Exception {
        api(c, "POST", "/api/setroomthermpoint", "home_id=" + enc(home) + "&room_id=" + enc(room) + "&mode=home");
    }

    private static JSONObject http(String method, String path, String body, String auth) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL(API + path).openConnection();
        h.setConnectTimeout(20_000);
        h.setReadTimeout(30_000);
        h.setRequestMethod(method);
        if (auth != null) h.setRequestProperty("Authorization", "Bearer " + auth);
        if (body != null) {
            h.setDoOutput(true);
            h.setRequestProperty("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8");
            try (OutputStream o = h.getOutputStream()) {
                o.write(body.getBytes(StandardCharsets.UTF_8));
            }
        }
        int s = h.getResponseCode();
        InputStream in = s >= 400 ? h.getErrorStream() : h.getInputStream();
        String txt = "";
        if (in != null) {
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
            in.close();
            txt = b.toString("UTF-8");
        }
        h.disconnect();
        JSONObject r;
        try {
            r = new JSONObject(txt);
        } catch (Exception e) {
            r = new JSONObject();
        }
        r.put("_status", s);
        return r;
    }

    static String enc(String s) throws Exception {
        return URLEncoder.encode(s == null ? "" : s, "UTF-8");
    }

    // ---------- état, journal, notifications ----------

    private static String hm(long ts) {
        if (ts <= 0 || ts == Long.MAX_VALUE) return "—";
        return new SimpleDateFormat("HH:mm", Locale.FRANCE).format(new Date(ts));
    }

    private static String dhm(long ts) {
        return new SimpleDateFormat("dd/MM 'à' HH:mm", Locale.FRANCE).format(new Date(ts));
    }

    private static void state(Context c, String st, String txt) {
        prefs(c).edit().putString("state", st).putString("stateTxt", txt).apply();
    }

    static void log(Context c, String txt) {
        SharedPreferences p = prefs(c);
        try {
            JSONArray a = new JSONArray(p.getString("log", "[]")), b = new JSONArray();
            for (int i = Math.max(0, a.length() - 199); i < a.length(); i++) b.put(a.get(i));
            b.put(new JSONObject().put("ts", System.currentTimeMillis()).put("txt", txt));
            p.edit().putString("log", b.toString()).apply();
        } catch (Exception ignored) {
            // journal illisible : on repart de zéro
            p.edit().putString("log", "[]").apply();
        }
        Log.i(TAG, txt);
    }

    static void createChannels(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm == null) return;
        if (nm.getNotificationChannel(CH) == null) {
            NotificationChannel ch = new NotificationChannel(CH, "Chauffage : alertes", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("Thermostat injoignable, hors-gel non demandé, garde-fou, plan à valider");
            nm.createNotificationChannel(ch);
        }
        if (nm.getNotificationChannel(CH_INFO) == null) {
            NotificationChannel ch = new NotificationChannel(CH_INFO, "Chauffage : consignes envoyées", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Chaque consigne envoyée au thermostat, reprise en main");
            ch.setSound(null, null);
            ch.enableVibration(false);
            nm.createNotificationChannel(ch);
        }
    }

    private static PendingIntent action(Context c, String act, int code) {
        Intent i = new Intent(c, PacPilotReceiver.class).setAction(act);
        return PendingIntent.getBroadcast(c, code, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static Notification.Builder builder(Context c, String ch, String title, String text) {
        createChannels(c);
        Intent open = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
        PendingIntent pi = open == null ? null : PendingIntent.getActivity(c, 7, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder nb = new Notification.Builder(c, ch).setSmallIcon(R.drawable.ic_govee_bg).setContentTitle(title)
            .setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text)).setAutoCancel(true);
        if (pi != null) nb.setContentIntent(pi);
        return nb;
    }

    private static void post(Context c, String key, Notification.Builder nb) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm == null) return;
        try {
            nm.notify(("pac:" + key).hashCode(), nb.build());
        } catch (SecurityException ignored) {
            // notifications refusées
        }
    }

    static void cancel(Context c, String key) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(("pac:" + key).hashCode());
    }

    private static void notify(Context c, String key, String ch, String title, String text, boolean pauseBtn) {
        Notification.Builder nb = builder(c, ch, title, text);
        if (pauseBtn) nb.addAction(new Notification.Action.Builder((android.graphics.drawable.Icon) null, "Suspendre le pilotage", action(c, ACT_PAUSE, 31)).build());
        post(c, key, nb);
    }

    private static void notifyHome(Context c, String key, String title, String text) {
        Notification.Builder nb = builder(c, CH, title, text);
        nb.addAction(new Notification.Action.Builder((android.graphics.drawable.Icon) null, "Revenir au planning", action(c, ACT_HOME, 32)).build());
        post(c, key, nb);
    }

    private static void askApproval(Context c, String sum) {
        Notification.Builder nb = builder(c, CH, "Plan de chauffe à valider", sum);
        nb.addAction(new Notification.Action.Builder((android.graphics.drawable.Icon) null, "Appliquer 24 h", action(c, ACT_APPROVE, 33)).build());
        nb.addAction(new Notification.Action.Builder((android.graphics.drawable.Icon) null, "Ignorer", action(c, ACT_IGNORE, 34)).build());
        post(c, "valid", nb);
    }

    /** État pour l'appli : réglages, dernier état du thermostat, journal, jeton à jour. */
    static JSONObject snapshot(Context c) {
        SharedPreferences p = prefs(c);
        JSONObject r = new JSONObject();
        try {
            r.put("cfg", obj(p, "cfg"));
            r.put("status", obj(p, "status"));
            r.put("last", obj(p, "last"));
            r.put("state", p.getString("state", "off"));
            r.put("stateTxt", p.getString("stateTxt", ""));
            r.put("tickAt", p.getLong("tickAt", 0));
            r.put("pausedUntil", p.getLong("pausedUntil", 0) == Long.MAX_VALUE ? -1 : p.getLong("pausedUntil", 0));
            r.put("takeoverUntil", p.getLong("takeoverUntil", 0));
            r.put("approvedUntil", p.getLong("approvedUntil", 0));
            r.put("failSince", p.getLong("failSince", 0));
            r.put("planAt", obj(p, "plan").optLong("at", 0));
            r.put("planSrc", obj(p, "plan").optString("src"));
            r.put("planPl", obj(p, "plan").optJSONArray("pl"));
            r.put("absFrom", obj(p, "cfg").optLong("absA", 0));
            r.put("absTo", absEnd(p, obj(p, "cfg")));
            r.put("bgTry", p.getLong("bgTry", 0));
            r.put("bgErr", p.getString("bgErr", ""));
            r.put("log", new JSONArray(p.getString("log", "[]")));
            r.put("cred", obj(p, "cred"));
        } catch (Exception ignored) {
            // état partiel
        }
        return r;
    }

    /** Réglages, identifiants et plan venant de l'appli (chacun facultatif). */
    static void set(Context c, JSONObject cfg, JSONObject cred, JSONObject plan) {
        SharedPreferences p = prefs(c);
        SharedPreferences.Editor ed = p.edit();
        if (cfg != null) {
            boolean was = obj(p, "cfg").optBoolean("on", false), now = cfg.optBoolean("on", false);
            String wasMode = obj(p, "cfg").optString("mode");
            JSONObject old = obj(p, "cfg");
            if (old.optLong("absA", 0) != cfg.optLong("absA", 0) || old.optLong("absB", 0) != cfg.optLong("absB", 0)) {
                ed.remove("absExtA").remove("absExtTo");      // l'appli a repris ou changé les dates
                cancel(c, "retour");
            }
            ed.putString("cfg", cfg.toString());
            if (was && !now) ed.putBoolean("homePending", true);
            if (!was && now) ed.putLong("pausedUntil", 0).putLong("takeoverUntil", 0).putLong("tickAt", 0);
            if (now && !cfg.optString("mode").equals(wasMode)) ed.putLong("approvedUntil", 0).putLong("askedAt", 0).putLong("tickAt", 0);
            if (was != now || now && !cfg.optString("mode").equals(wasMode)) log(c, now ? "Pilotage mis en marche (" + ("valid".equals(cfg.optString("mode")) ? "avec validation" : "automatique") + ")" : "Pilotage arrêté depuis l'appli");
        }
        if (cred != null) {
            // garder le jeton le plus récent (le service a pu le renouveler entre-temps), sauf identifiants changés
            JSONObject old = obj(p, "cred");
            boolean changed = !cred.optString("cid").equals(old.optString("cid")) || old.optString("rt").isEmpty();
            if (changed || cred.optLong("exp", 0) > old.optLong("exp", 0)) ed.putString("cred", cred.toString());
        }
        ed.apply();
        if (plan != null) storePlan(c, plan);
    }

    /** Garde le plan le plus récent, de l'appli ou du recalcul appli fermée ; faux s'il est déjà dépassé. */
    static synchronized boolean storePlan(Context c, JSONObject plan) {
        SharedPreferences p = prefs(c);
        long old = obj(p, "plan").optLong("at", 0);
        if (plan.optLong("at", 0) < old && old <= System.currentTimeMillis()) return false;
        p.edit().putString("plan", plan.toString()).apply();
        return true;
    }
}
