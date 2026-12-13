package fr.govee.bg;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FileWriter;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;

/**
 * Tampon des mesures enregistrées en arrière-plan, lu par l'appli en deux temps :
 * drain() renvoie un morceau, ack() ne l'efface qu'une fois l'appli sûre de l'avoir enregistré.
 * Si l'appli est tuée entre les deux, le même morceau est relu à l'ouverture suivante
 * (l'appli ignore les mesures qu'elle a déjà).
 */
final class SampleStore {

    static final String PREFS = "govee_bg";
    private static final String FILE = "govee_bg_samples.txt";
    /** Morceau en cours de lecture par l'appli (renommé depuis FILE, effacé par ack). */
    private static final String PENDING = "govee_bg_pending.txt";
    private static final Object LOCK = new Object();
    /** Au-delà, les nouvelles mesures en direct sont abandonnées (environ 55 jours pour 4 capteurs à 30 s). */
    private static final long MAX_BYTES = 40L * 1024 * 1024;
    /** Taille maximale d'un morceau rendu à l'appli : évite de passer des dizaines de Mo d'un coup. */
    static final int CHUNK = 1024 * 1024;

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

    /**
     * Renvoie { texte, octets lus, reste-t-il des données } sans rien effacer.
     * Le texte s'arrête sur une fin de ligne et ne dépasse pas CHUNK octets.
     */
    static Object[] drain(Context c) {
        synchronized (LOCK) {
            File dir = c.getFilesDir();
            File p = new File(dir, PENDING), f = new File(dir, FILE);
            if ((!p.exists() || p.length() == 0) && f.exists() && f.length() > 0) {
                //noinspection ResultOfMethodCallIgnored
                p.delete();
                if (!f.renameTo(p)) return new Object[] { "", 0, false };
            }
            if (!p.exists() || p.length() == 0) return new Object[] { "", 0, f.exists() && f.length() > 0 };
            long len = p.length();
            int n = (int) Math.min(len, CHUNK);
            byte[] buf = new byte[n];
            try (FileInputStream in = new FileInputStream(p)) {
                int off = 0;
                while (off < n) {
                    int r = in.read(buf, off, n - off);
                    if (r < 0) break;
                    off += r;
                }
                n = off;
            } catch (IOException e) {
                return new Object[] { "", 0, false };
            }
            int end = n;
            if (n < len) {   // morceau partiel : on coupe après le dernier « \n »
                end = 0;
                for (int i = n - 1; i >= 0; i--) if (buf[i] == '\n') { end = i + 1; break; }
                if (end == 0) end = n;   // ligne géante (fichier abîmé) : on la rend telle quelle
            }
            boolean more = end < len || (f.exists() && f.length() > 0);
            return new Object[] { new String(buf, 0, end, StandardCharsets.UTF_8), end, more };
        }
    }

    /** L'appli a enregistré les « bytes » premiers octets rendus par drain() : on les efface. */
    static void ack(Context c, long bytes) {
        if (bytes <= 0) return;
        synchronized (LOCK) {
            File p = new File(c.getFilesDir(), PENDING);
            if (!p.exists()) return;
            long len = p.length();
            if (bytes >= len) {
                //noinspection ResultOfMethodCallIgnored
                p.delete();
                return;
            }
            File tmp = new File(c.getFilesDir(), PENDING + ".tmp");
            try (RandomAccessFile in = new RandomAccessFile(p, "r"); FileOutputStream out = new FileOutputStream(tmp)) {
                in.seek(bytes);
                byte[] b = new byte[64 * 1024];
                int r;
                while ((r = in.read(b)) > 0) out.write(b, 0, r);
            } catch (IOException e) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
                return;
            }
            //noinspection ResultOfMethodCallIgnored
            p.delete();
            //noinspection ResultOfMethodCallIgnored
            tmp.renameTo(p);
        }
    }

    static long pendingBytes(Context c) {
        File f = new File(c.getFilesDir(), FILE), p = new File(c.getFilesDir(), PENDING);
        return (f.exists() ? f.length() : 0) + (p.exists() ? p.length() : 0);
    }
}
