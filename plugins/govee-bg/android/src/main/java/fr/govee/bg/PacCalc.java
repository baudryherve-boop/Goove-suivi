package fr.govee.bg;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Refait le plan de chauffe appli fermée, environ une fois par heure.
 *
 * L'appli confie un contexte (réglages, modèle appris, 3 jours de mesures). On y joint les sondes entendues
 * depuis (RecentBins), l'historique Netatmo et la météo, puis une page web sans affichage (www/fond.html)
 * refait le plan avec les mêmes fichiers JavaScript que l'appli : une seule version du calcul.
 * Au moindre échec, l'ancien plan reste en place ; après 12 h, PacPilot revient au planning.
 */
final class PacCalc {

    private static final String FILE = "govee_pac_ctx.json";
    private static final long EVERY = 55 * 60_000L, RETRY = 25 * 60_000L, DAY = 86400_000L;
    private static final String METEO = "https://api.open-meteo.com/";

    private PacCalc() {}

    static void setContext(Context c, JSONObject ctx) {
        File f = new File(c.getFilesDir(), FILE), tmp = new File(c.getFilesDir(), FILE + ".tmp");
        try (FileOutputStream o = new FileOutputStream(tmp)) {
            o.write(ctx.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            Log.w(PacPilot.TAG, "Contexte du calcul", e);
            return;
        }
        if (!tmp.renameTo(f)) Log.w(PacPilot.TAG, "Contexte du calcul non enregistré");
    }

    /** Appelé à chaque passage du pilotage (fil à part) : refait le plan s'il a plus de 55 min. */
    static void refresh(Context c, JSONObject cfg, JSONObject status, long now) {
        SharedPreferences p = PacPilot.prefs(c);
        long planAt = PacPilot.obj(p, "plan").optLong("at", 0);
        if (planAt == 0 || (now - planAt < EVERY && !p.getBoolean("recalc", false)) || now - p.getLong("bgTry", 0) < RETRY) return;
        File f = new File(c.getFilesDir(), FILE);
        if (!f.exists()) return;
        p.edit().putLong("bgTry", now).apply();
        String err;
        try {
            JSONObject ctx = new JSONObject(new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8));
            JSONObject plan = new JSONObject(compute(c, input(c, cfg, ctx, status, now)));
            err = plan.optString("err");
            JSONArray seg = plan.optJSONArray("seg");
            if (err.isEmpty() && (seg == null || seg.length() == 0)) err = "plan vide";
            if (err.isEmpty()) {
                p.edit().putBoolean("recalc", false).apply();
                // l'appli a pu en envoyer un plus récent pendant le calcul
                if (PacPilot.storePlan(c, plan)) PacPilot.log(c, "Plan refait appli fermée" + ("thermostat".equals(plan.optString("by")) ? " (thermostat seul, sondes muettes)" : ""));
            }
        } catch (Exception e) {
            err = e.getMessage() == null ? e.toString() : e.getMessage();
        }
        if (!err.isEmpty() && !err.equals(p.getString("bgErr", ""))) PacPilot.log(c, "Plan non refait appli fermée : " + err);
        p.edit().putString("bgErr", err).apply();
    }

    private static String input(Context c, JSONObject cfg, JSONObject ctx, JSONObject status, long now) throws Exception {
        String url = ctx.optString("url");
        if (!url.startsWith(METEO)) throw new Exception("adresse de la météo absente");
        JSONObject meteo = new JSONObject(get(url));
        // Netatmo : depuis le contexte (3 jours au plus), début calé sur la demi-heure ronde
        long from = Math.max(now - 3 * DAY, ctx.optLong("at", now) - 3 * 3600_000L) / 1800_000L * 1800L;
        String q = "&scale=30min&date_begin=" + from + "&date_end=" + (now / 1000L) + "&limit=1024&optimize=false&real_time=false";
        JSONObject room = PacPilot.api(c, "GET", "/api/getroommeasure", "home_id=" + PacPilot.enc(cfg.optString("home")) + "&room_id=" + PacPilot.enc(cfg.optString("room")) + "&type=temperature,sp_temperature" + q);
        Object boil = JSONObject.NULL;
        if (!cfg.optString("relay").isEmpty()) {
            JSONObject b = PacPilot.api(c, "GET", "/api/getmeasure", "device_id=" + PacPilot.enc(cfg.optString("relay")) + "&module_id=" + PacPilot.enc(cfg.optString("therm")) + "&type=sum_boiler_on" + q);
            if (b.has("body")) boil = b.get("body");
        }
        SharedPreferences p = PacPilot.prefs(c);
        JSONObject in = new JSONObject();
        homes(c, p, cfg, ctx, in, now);
        JSONArray pl = PacPilot.obj(p, "plan").optJSONArray("pl");
        long end = PacPilot.absEnd(p, cfg);
        if (pl != null) in.put("prev", pl);
        if (end > 0) in.put("absTo", end);
        return in.put("ctx", ctx).put("now", now).put("bins", RecentBins.json(c)).put("room", room.opt("body")).put("boil", boil)
            .put("live", status).put("last", PacPilot.obj(p, "last")).put("meteo", meteo).toString();
    }

    /** Planning Netatmo relu une fois par jour ; sans réponse, celui du contexte reste en usage. */
    private static void homes(Context c, SharedPreferences p, JSONObject cfg, JSONObject ctx, JSONObject in, long now) throws Exception {
        JSONObject P = ctx.optJSONObject("P"), s = P == null ? null : P.optJSONObject("sched");
        long at = s == null ? 0 : s.optLong("at", 0);
        if (now - Math.max(at, p.getLong("homesAt", 0)) > 20 * 3600_000L) {
            try {
                JSONObject b = PacPilot.api(c, "GET", "/api/homesdata", "home_id=" + PacPilot.enc(cfg.optString("home"))).optJSONObject("body");
                if (b != null) p.edit().putString("homes", b.toString()).putLong("homesAt", now).apply();
            } catch (Exception e) {
                Log.w(PacPilot.TAG, "Planning Netatmo", e);
            }
        }
        if (p.getLong("homesAt", 0) > at) in.put("homes", PacPilot.obj(p, "homes")).put("roomId", cfg.optString("room"));
    }

    private static String get(String url) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL(url).openConnection();
        h.setConnectTimeout(20_000);
        h.setReadTimeout(30_000);
        try {
            int s = h.getResponseCode();
            if (s != 200) throw new Exception("météo indisponible (" + s + ")");
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            try (InputStream in = h.getInputStream()) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
            }
            return b.toString("UTF-8");
        } finally {
            h.disconnect();
        }
    }

    /** Objet « Fond » vu par js/fond.js. */
    static final class Bridge {
        private final String in;
        private final CountDownLatch end = new CountDownLatch(1);
        private volatile String out = null;

        Bridge(String in) {
            this.in = in;
        }

        @JavascriptInterface
        public String input() {
            return in;
        }

        @JavascriptInterface
        public void done(String json) {
            out = json;
            end.countDown();
        }
    }

    /** Ouvre la page sur le fil principal et attend son résultat, 90 s au plus. */
    @SuppressLint({ "SetJavaScriptEnabled", "JavascriptInterface" })
    private static String compute(Context c, String input) throws Exception {
        Bridge b = new Bridge(input);
        Handler main = new Handler(Looper.getMainLooper());
        WebView[] w = new WebView[1];
        String[] why = { null };
        main.post(() -> {
            if (b.end.getCount() == 0) return;      // délai déjà dépassé
            try {
                WebView v = new WebView(c.getApplicationContext());
                w[0] = v;
                WebSettings s = v.getSettings();
                s.setJavaScriptEnabled(true);
                s.setBlockNetworkLoads(true);
                v.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
                v.addJavascriptInterface(b, "Fond");
                v.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest rq) {
                        return true;
                    }

                    @Override
                    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail d) {
                        why[0] = "calcul interrompu par Android";
                        b.end.countDown();
                        return true;
                    }
                });
                v.resumeTimers();
                v.loadUrl("file:///android_asset/public/fond.html");
            } catch (Throwable e) {      // WebView absente ou en cours de mise à jour
                why[0] = "calcul impossible (" + e.getMessage() + ")";
                b.end.countDown();
            }
        });
        boolean ok = b.end.await(90, TimeUnit.SECONDS);
        b.end.countDown();
        main.post(() -> {
            if (w[0] != null) {
                w[0].removeJavascriptInterface("Fond");
                w[0].destroy();
                w[0] = null;
            }
        });
        if (b.out != null) return b.out;
        throw new Exception(why[0] != null ? why[0] : ok ? "calcul sans résultat" : "calcul trop long");
    }
}
