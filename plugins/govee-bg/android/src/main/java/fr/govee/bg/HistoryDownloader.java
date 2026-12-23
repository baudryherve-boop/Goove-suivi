package fr.govee.bg;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import javax.crypto.Cipher;
import javax.crypto.spec.SecretKeySpec;

/**
 * Télécharge la mémoire interne des H5075 (20 jours, un relevé par minute), sonde après sonde.
 * Même protocole que www/js/historique.js : poignée de main chiffrée sur 00010203-…-1910 si la sonde
 * l'expose, puis 33 01 [N] 00 01 sur …2012 et relevés par paquets de 6 sur …2013.
 * Les relevés sont ajoutés au tampon de SampleStore avec « H » à la place du RSSI ;
 * l'appli les fusionne en ne comblant que les trous.
 */
final class HistoryDownloader {

    static final String TAG = "GoveeHist";
    static final int MAX_MIN = 28800;
    private static final UUID SVC = UUID.fromString("494e5445-4c4c-495f-524f-434b535f4857");
    private static final UUID INFO = UUID.fromString("494e5445-4c4c-495f-524f-434b535f2011");
    private static final UUID CMD = UUID.fromString("494e5445-4c4c-495f-524f-434b535f2012");
    private static final UUID DATA = UUID.fromString("494e5445-4c4c-495f-524f-434b535f2013");
    private static final UUID AUTH_SVC = UUID.fromString("00010203-0405-0607-0809-0a0b0c0d1910");
    private static final UUID AUTH_NOTIFY = UUID.fromString("00010203-0405-0607-0809-0a0b0c0d2b10");
    private static final UUID AUTH_WRITE = UUID.fromString("00010203-0405-0607-0809-0a0b0c0d2b11");
    private static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");
    private static final byte[] PSK = "MakingLifeSmarte".getBytes();
    private static final Object RUN = new Object();
    static volatile boolean busy = false;

    private HistoryDownloader() {}

    // ---------- chiffrement : AES-128-ECB sur 16 octets + RC4 sur 4 octets, même clé ----------
    static byte[] crypt(byte[] in, byte[] key, boolean enc) {
        try {
            Cipher c = Cipher.getInstance("AES/ECB/NoPadding");
            c.init(enc ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"));
            byte[] a = c.doFinal(in, 0, 16);
            byte[] out = new byte[20];
            System.arraycopy(a, 0, out, 0, 16);
            byte[] r = rc4(key, in, 16, 4);
            System.arraycopy(r, 0, out, 16, 4);
            return out;
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    static byte[] rc4(byte[] key, byte[] data, int off, int len) {
        int[] s = new int[256];
        for (int i = 0; i < 256; i++) s[i] = i;
        for (int i = 0, j = 0; i < 256; i++) {
            j = (j + s[i] + (key[i % key.length] & 0xff)) & 255;
            int t = s[i]; s[i] = s[j]; s[j] = t;
        }
        byte[] out = new byte[len];
        for (int k = 0, i = 0, j = 0; k < len; k++) {
            i = (i + 1) & 255; j = (j + s[i]) & 255;
            int t = s[i]; s[i] = s[j]; s[j] = t;
            out[k] = (byte) (data[off + k] ^ s[(s[i] + s[j]) & 255]);
        }
        return out;
    }

    static byte[] frame(int... bytes) {
        byte[] f = new byte[20];
        for (int i = 0; i < bytes.length && i < 19; i++) f[i] = (byte) bytes[i];
        int x = 0;
        for (int i = 0; i < 19; i++) x ^= f[i];
        f[19] = (byte) x;
        return f;
    }

    // ---------- sondes suivies : « mac|nom » séparés par des retours à la ligne ----------
    static List<String[]> sensors(Context c) {
        List<String[]> out = new ArrayList<>();
        String raw = SampleStore.prefs(c).getString("hist_ids", "");
        for (String l : raw.split("\n")) {
            if (l.trim().isEmpty()) continue;
            String[] p = l.split("\\|", 2);
            out.add(new String[] { p[0].trim(), p.length > 1 ? p[1] : p[0] });
        }
        return out;
    }

    /**
     * Récupère toutes les sondes suivies. minutes = 0 : depuis la dernière récupération réussie de
     * chaque sonde (20 jours au plus). Bloquant : à appeler hors du fil principal.
     */
    static String runAll(Context ctx, int minutes) {
        synchronized (RUN) {
            busy = true;
            StringBuilder sum = new StringBuilder();
            SharedPreferences p = SampleStore.prefs(ctx);
            int ok = 0, total = 0, n = 0;
            try {
                List<String[]> todo = sensors(ctx);
                n = todo.size();
                java.util.LinkedHashMap<String, String> res = new java.util.LinkedHashMap<>();
                java.util.HashSet<String> read = new java.util.HashSet<>();
                // second passage, après une minute, pour les sondes en échec ou au transfert incomplet
                for (int pass = 0; pass < 2 && !todo.isEmpty(); pass++) {
                    if (pass > 0) sleep(60_000);
                    List<String[]> again = new ArrayList<>();
                    for (String[] s : todo) {
                        int[] r = readOne(ctx, p, s, minutes);
                        if (r != null) {
                            total += r[0];
                            if (read.add(s[0])) ok++;
                            res.put(s[0], s[1] + " : " + r[0] + (r[1] == 1 ? "" : " (incomplet)") + (pass > 0 ? " au 2e essai" : ""));
                        } else if (!read.contains(s[0])) {
                            res.put(s[0], s[1] + " : échec");
                        }
                        if (r == null || r[1] != 1) again.add(s);
                        sleep(1500);
                    }
                    todo = again;
                }
                for (String x : res.values()) {
                    if (sum.length() > 0) sum.append(" · ");
                    sum.append(x);
                }
            } finally {
                busy = false;
            }
            String txt = n == 0 ? "aucune sonde à récupérer"
                : ok + "/" + n + " sonde(s), " + total + " relevé(s) — " + sum;
            p.edit().putLong("hist_run_ts", System.currentTimeMillis()).putString("hist_run_txt", txt).apply();
            Log.i(TAG, txt);
            return txt;
        }
    }

    /** Une sonde, deux tentatives : { relevés, 1 si complet }, ou null en cas d'échec. */
    private static int[] readOne(Context ctx, SharedPreferences p, String[] s, int minutes) {
        long last = p.getLong("hist_last_" + s[0], 0), now = System.currentTimeMillis();
        int m = minutes > 0 ? minutes : last <= 0 ? MAX_MIN : (int) Math.max(10, (now - last) / 60_000 + 10);
        m = Math.min(MAX_MIN, m);
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                int[] r = downloadOne(ctx, s[0], s[1], m);
                // transfert incomplet : on redemandera la même période la prochaine fois
                if (r[1] == 1) p.edit().putLong("hist_last_" + s[0], System.currentTimeMillis()).apply();
                return r;
            } catch (Exception e) {
                Log.w(TAG, s[1] + " : " + e.getMessage());
                sleep(3000);
            }
        }
        return null;
    }

    static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) {}
    }

    // ---------- une sonde ----------
    private static final class Session extends BluetoothGattCallback {
        final LinkedBlockingQueue<int[]> ops = new LinkedBlockingQueue<>();
        final String mac, name;
        final long t0;
        final StringBuilder lines = new StringBuilder();
        volatile byte[] key = null, rx1 = null;
        volatile boolean rx2 = false, disc = false;
        volatile int msgs = 0, records = 0, done = -1;
        volatile long lastAt = 0;
        BluetoothGatt gatt;

        Session(String mac, String name) {
            this.mac = mac; this.name = name.replace(';', ' ');
            this.t0 = (System.currentTimeMillis() / 60_000) * 60_000;
        }

        @Override public void onConnectionStateChange(BluetoothGatt g, int status, int state) {
            if (state == BluetoothProfile.STATE_DISCONNECTED) disc = true;
            ops.offer(new int[] { 1, status, state });
        }
        @Override public void onServicesDiscovered(BluetoothGatt g, int status) { ops.offer(new int[] { 2, status }); }
        @Override public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int status) { ops.offer(new int[] { 3, status }); }
        @Override public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic c, int status) { ops.offer(new int[] { 4, status }); }
        @Override public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c, byte[] value) { onData(c.getUuid(), value); }
        @SuppressWarnings("deprecation")
        @Override public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c) {
            if (Build.VERSION.SDK_INT < 33) onData(c.getUuid(), c.getValue());
        }

        void onData(UUID u, byte[] v) {
            if (v == null || v.length < 2) return;
            if (AUTH_NOTIFY.equals(u)) {
                if (v.length < 20) return;
                byte[] d = crypt(v, PSK, false);
                if ((d[0] & 0xff) == 0xe7 && d[1] == 1) { byte[] k = new byte[16]; System.arraycopy(d, 2, k, 0, 16); rx1 = k; }
                else if ((d[0] & 0xff) == 0xe7 && d[1] == 2) rx2 = true;
                return;
            }
            byte[] d = key != null && v.length >= 20 ? crypt(v, key, false) : v;
            if (CMD.equals(u)) {
                if ((d[0] & 0xff) == 0xee && d[1] == 1 && d.length >= 4) done = ((d[2] & 0xff) << 8) | (d[3] & 0xff);
            } else if (DATA.equals(u)) {
                msgs++; lastAt = System.currentTimeMillis();
                int back = ((d[0] & 0xff) << 8) | (d[1] & 0xff);
                for (int i = 0; i < 6 && 4 + 3 * i < d.length; i++) {
                    int b0 = d[2 + 3 * i] & 0xff;
                    if (b0 == 0xff) continue;
                    int v24 = (b0 << 16) | ((d[3 + 3 * i] & 0xff) << 8) | (d[4 + 3 * i] & 0xff);
                    boolean neg = (v24 & 0x800000) != 0;
                    v24 &= 0x7FFFFF;
                    double t = Math.floor(v24 / 1000.0) / 10.0;
                    if (neg) t = -t;
                    double h = (v24 % 1000) / 10.0;
                    if (t < -40 || t > 85 || h < 0 || h > 100) continue;
                    long ts = t0 - (long) (back - i) * 60_000;
                    // les notifications arrivent sur le fil Bluetooth, la lecture se fait sur le fil de récupération
                    synchronized (lines) {
                        lines.append(String.format(Locale.ROOT, "%d;%s;%s;%.1f;%.1f;;H\n", ts, mac, name, t, h));
                    }
                    records++;
                }
                if (msgs % 75 == 0) keepAlive = true;
            }
        }
        volatile boolean keepAlive = false;

        int[] await(int type, long ms) throws Exception {
            long end = System.currentTimeMillis() + ms;
            while (true) {
                long left = end - System.currentTimeMillis();
                if (left <= 0) throw new Exception("délai dépassé (" + type + ")");
                int[] e = ops.poll(left, TimeUnit.MILLISECONDS);
                if (e == null) throw new Exception("délai dépassé (" + type + ")");
                if (e[0] == 1 && e[2] == BluetoothProfile.STATE_DISCONNECTED && type != 1) throw new Exception("coupure");
                if (e[0] == type) return e;
            }
        }

        @SuppressWarnings("deprecation")
        void enableNotify(BluetoothGattCharacteristic ch) throws Exception {
            if (ch == null) return;
            gatt.setCharacteristicNotification(ch, true);
            BluetoothGattDescriptor d = ch.getDescriptor(CCCD);
            if (d == null) return;
            boolean ok;
            if (Build.VERSION.SDK_INT >= 33) ok = gatt.writeDescriptor(d, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) == 0;
            else { d.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE); ok = gatt.writeDescriptor(d); }
            if (!ok) throw new Exception("notification refusée");
            await(3, 5000);
        }

        @SuppressWarnings("deprecation")
        void write(BluetoothGattCharacteristic ch, byte[] v) throws Exception {
            if (ch == null) throw new Exception("caractéristique absente");
            boolean ok;
            if (Build.VERSION.SDK_INT >= 33) ok = gatt.writeCharacteristic(ch, v, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) == 0;
            else { ch.setValue(v); ch.setWriteType(BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT); ok = gatt.writeCharacteristic(ch); }
            if (!ok) throw new Exception("écriture refusée");
            await(4, 5000);
        }
    }

    static boolean canConnect(Context c) {
        if (Build.VERSION.SDK_INT >= 31) return c.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        return true;
    }

    /** Renvoie { relevés lus, 1 si transfert complet }, ou lève une exception. */
    static int[] downloadOne(Context ctx, String mac, String name, int minutes) throws Exception {
        if (!canConnect(ctx)) throw new Exception("permission Bluetooth manquante");
        BluetoothManager bm = (BluetoothManager) ctx.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter ad = bm != null ? bm.getAdapter() : null;
        if (ad == null || !ad.isEnabled()) throw new Exception("Bluetooth éteint");
        BluetoothDevice dev = ad.getRemoteDevice(mac);
        Session s = new Session(mac, name);
        try {
            s.gatt = dev.connectGatt(ctx, false, s, BluetoothDevice.TRANSPORT_LE);
            int[] c = s.await(1, 20_000);
            if (c[2] != BluetoothProfile.STATE_CONNECTED) throw new Exception("connexion impossible (" + c[1] + ")");
            sleep(300);
            if (!s.gatt.discoverServices()) throw new Exception("découverte refusée");
            s.await(2, 10_000);
            BluetoothGattService gv = s.gatt.getService(SVC);
            if (gv == null) throw new Exception("service Govee absent");
            BluetoothGattService auth = s.gatt.getService(AUTH_SVC);
            s.enableNotify(gv.getCharacteristic(INFO));
            s.enableNotify(gv.getCharacteristic(CMD));
            s.enableNotify(gv.getCharacteristic(DATA));
            BluetoothGattCharacteristic cmd = gv.getCharacteristic(CMD);
            if (auth != null && auth.getCharacteristic(AUTH_NOTIFY) != null) {
                s.enableNotify(auth.getCharacteristic(AUTH_NOTIFY));
                s.write(auth.getCharacteristic(AUTH_WRITE), crypt(frame(0xe7, 0x01), PSK, true));
                for (int i = 0; i < 100 && s.rx1 == null && !s.disc; i++) sleep(50);
                if (s.rx1 == null) throw new Exception("pas de clé de session");
                s.write(auth.getCharacteristic(AUTH_WRITE), crypt(frame(0xe7, 0x02), PSK, true));
                for (int i = 0; i < 60 && !s.rx2 && !s.disc; i++) sleep(50);
                s.key = s.rx1;
            }
            byte[] req = frame(0x33, 0x01, minutes >> 8, minutes & 0xff, 0, 1);
            s.lastAt = System.currentTimeMillis();
            s.write(cmd, s.key != null ? crypt(req, s.key, true) : req);
            long start = System.currentTimeMillis();
            while (s.done < 0 && !s.disc) {
                sleep(200);
                if (s.keepAlive) {
                    s.keepAlive = false;
                    byte[] ka = frame(0xaa, 0x01);
                    try { s.write(cmd, s.key != null ? crypt(ka, s.key, true) : ka); } catch (Exception ignored) {}
                }
                long now = System.currentTimeMillis();
                if (now - s.lastAt > 15_000 || now - start > 6 * 60_000) break;
            }
            if (s.records > 0) {
                String block;
                synchronized (s.lines) { block = s.lines.toString(); }
                SampleStore.appendBlock(ctx, block);
            }
            if (s.records == 0 && s.msgs == 0) throw new Exception("aucune réponse");
            return new int[] { s.records, s.done >= 0 && s.done == s.msgs ? 1 : 0 };
        } finally {
            if (s.gatt != null) {
                try { s.gatt.disconnect(); } catch (Exception ignored) {}
                sleep(300);
                try { s.gatt.close(); } catch (Exception ignored) {}
            }
        }
    }
}
