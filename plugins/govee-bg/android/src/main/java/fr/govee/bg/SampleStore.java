package fr.govee.bg;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileReader;
import java.io.FileWriter;
import java.io.IOException;

/** Tampon des mesures enregistrées en arrière-plan, lu puis vidé par l'appli. */
final class SampleStore {

    static final String PREFS = "govee_bg";
    private static final String FILE = "govee_bg_samples.txt";
    private static final Object LOCK = new Object();
    /** Au-delà, les plus anciennes lignes sont abandonnées (environ 60 jours pour 4 capteurs à 30 s). */
    private static final long MAX_BYTES = 40L * 1024 * 1024;

    private SampleStore() {}

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static void append(Context c, String line) {
        synchronized (LOCK) {
            File f = new File(c.getFilesDir(), FILE);
            if (f.length() > MAX_BYTES) return;
            try (FileWriter w = new FileWriter(f, true)) {
                w.write(line);
                w.write('\n');
            } catch (IOException ignored) {
            }
        }
    }

    /** Ajoute un bloc de lignes déjà terminées par « \n » (relevés téléchargés). */
    static void appendBlock(Context c, String block) {
        synchronized (LOCK) {
            File f = new File(c.getFilesDir(), FILE);
            try (FileWriter w = new FileWriter(f, true)) {
                w.write(block);
            } catch (IOException ignored) {
            }
        }
    }

    /** Renvoie tout le contenu et vide le fichier. */
    static String drain(Context c) {
        synchronized (LOCK) {
            File f = new File(c.getFilesDir(), FILE);
            if (!f.exists()) return "";
            StringBuilder sb = new StringBuilder((int) Math.min(f.length(), Integer.MAX_VALUE - 16));
            try (BufferedReader r = new BufferedReader(new FileReader(f))) {
                String l;
                while ((l = r.readLine()) != null) sb.append(l).append('\n');
            } catch (IOException e) {
                return "";
            }
            //noinspection ResultOfMethodCallIgnored
            f.delete();
            return sb.toString();
        }
    }

    static long pendingBytes(Context c) {
        File f = new File(c.getFilesDir(), FILE);
        return f.exists() ? f.length() : 0;
    }
}
