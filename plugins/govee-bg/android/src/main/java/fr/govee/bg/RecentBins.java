package fr.govee.bg;

import android.content.Context;
import android.util.Log;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.TreeMap;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Températures des 3 derniers jours, en sommes par quart d'heure et par sonde : c'est ce que lit le recalcul
 * du plan appli fermée (PacCalc). Le tampon de SampleStore ne convient pas : l'appli l'efface en le lisant.
 * Valeurs brutes, sans l'étalonnage (il est dans le contexte confié par l'appli).
 */
final class RecentBins {

    static final long STEP = 15 * 60_000L;
    private static final int KEEP = 3 * 96;
    private static final String FILE = "govee_recent_bins.json";
    /** sonde → n° de quart d'heure depuis 1970 → { somme, nombre } */
    private static Map<String, TreeMap<Long, double[]>> bins = null;
    private static boolean dirty = false;

    private RecentBins() {}

    static synchronized void add(Context c, String id, double t, long now) {
        load(c);
        TreeMap<Long, double[]> m = bins.computeIfAbsent(id, k -> new TreeMap<>());
        double[] a = m.computeIfAbsent(now / STEP, k -> new double[2]);
        a[0] += t;
        a[1]++;
        m.headMap(now / STEP - KEEP).clear();
        dirty = true;
    }

    /** Dernière fois qu'une sonde a été entendue (au quart d'heure), 0 si jamais. */
    static synchronized long lastAt(Context c) {
        load(c);
        long k = 0;
        for (TreeMap<Long, double[]> m : bins.values()) if (!m.isEmpty()) k = Math.max(k, m.lastKey() + 1);
        return k * STEP;
    }

    /** { sonde: [[quart d'heure, somme, nombre], …] } */
    static synchronized JSONObject json(Context c) throws Exception {
        load(c);
        JSONObject r = new JSONObject();
        for (Map.Entry<String, TreeMap<Long, double[]>> e : bins.entrySet()) {
            JSONArray a = new JSONArray();
            for (Map.Entry<Long, double[]> b : e.getValue().entrySet())
                a.put(new JSONArray().put((long) b.getKey()).put(Math.round(b.getValue()[0] * 100) / 100.0).put((int) b.getValue()[1]));
            r.put(e.getKey(), a);
        }
        return r;
    }

    /** Écrit sur disque, toutes les 5 min et à l'arrêt du service. */
    static synchronized void save(Context c) {
        if (!dirty || bins == null) return;
        File f = new File(c.getFilesDir(), FILE), tmp = new File(c.getFilesDir(), FILE + ".tmp");
        try (FileOutputStream o = new FileOutputStream(tmp)) {
            o.write(json(c).toString().getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            Log.w(GoveeScanService.TAG, "Quarts d'heure récents", e);
            return;
        }
        if (tmp.renameTo(f)) dirty = false;
    }

    private static void load(Context c) {
        if (bins != null) return;
        bins = new HashMap<>();
        File f = new File(c.getFilesDir(), FILE);
        if (!f.exists()) return;
        try {
            JSONObject o = new JSONObject(new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8));
            for (Iterator<String> it = o.keys(); it.hasNext(); ) {
                String id = it.next();
                JSONArray a = o.getJSONArray(id);
                TreeMap<Long, double[]> m = new TreeMap<>();
                for (int i = 0; i < a.length(); i++) {
                    JSONArray b = a.getJSONArray(i);
                    m.put(b.getLong(0), new double[] { b.getDouble(1), b.getDouble(2) });
                }
                bins.put(id, m);
            }
        } catch (Exception e) {
            Log.w(GoveeScanService.TAG, "Quarts d'heure récents illisibles : on repart de zéro", e);
            bins = new HashMap<>();
        }
    }
}
