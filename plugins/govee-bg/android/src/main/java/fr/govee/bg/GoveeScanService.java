package fr.govee.bg;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Service au premier plan : écoute les annonces Bluetooth des Govee H5075
 * (identifiant constructeur 0xEC88), écran éteint compris, et enregistre
 * une mesure par capteur à l'intervalle choisi.
 */
public class GoveeScanService extends Service {

    static final String TAG = "GoveeBg";
    static final String CHANNEL = "govee_bg";
    static final int NOTIF_ID = 5075;
    static final int COMPANY_ID = 0xEC88;
    static volatile boolean running = false;
    static volatile long lastSampleTs = 0;
    static volatile int sampleCount = 0;
    /** Dernière annonce de chaque sonde (« ts;nom;t;h;batterie;rssi »), avant le tri par intervalle : l'appli ouverte la lit toutes les 5 s. */
    static final java.util.concurrent.ConcurrentHashMap<String, String> LIVE = new java.util.concurrent.ConcurrentHashMap<>();
    static final String ACTION_HISTORY = "fr.govee.bg.HISTORY";
    private volatile String histNote = null;

    private BluetoothLeScanner scanner;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Map<String, Long> lastRec = new HashMap<>();
    private final Map<String, String> lastLine = new HashMap<>();
    private long intervalMs = 30_000;
    private boolean scanning = false;
    private long lastRestart = 0;
    private Alerts alerts;

    private final ScanCallback callback = new ScanCallback() {
        @Override
        public void onScanResult(int callbackType, ScanResult result) {
            handle(result);
        }

        @Override
        public void onBatchScanResults(List<ScanResult> results) {
            for (ScanResult r : results) handle(r);
        }

        @Override
        public void onScanFailed(int errorCode) {
            Log.w(TAG, "Scan échoué : " + errorCode);
            // SCAN_FAILED_ALREADY_STARTED : le scan tourne déjà, inutile de relancer en boucle
            if (errorCode == SCAN_FAILED_ALREADY_STARTED) { scanning = true; return; }
            scanning = false;
            retryLater(30_000);
        }
    };

    /** Une seule relance en attente à la fois (sinon les relances s'empilent quand le Bluetooth reste éteint). */
    private final Runnable retry = this::startScan;

    private void retryLater(long ms) {
        handler.removeCallbacks(retry);
        handler.postDelayed(retry, ms);
    }

    /** Bluetooth coupé puis rallumé : le scan est mort sans prévenir, on le relance tout de suite. */
    private final BroadcastReceiver btState = new BroadcastReceiver() {
        @Override
        public void onReceive(Context c, Intent i) {
            int st = i.getIntExtra(BluetoothAdapter.EXTRA_STATE, -1);
            if (st == BluetoothAdapter.STATE_ON) {
                Log.i(TAG, "Bluetooth rallumé : relance du scan");
                scanning = false;
                retryLater(2_000);
            } else if (st == BluetoothAdapter.STATE_OFF) {
                scanning = false;
                scanner = null;
            }
        }
    };
    private boolean btStateRegistered = false;

    /** Android coupe les scans trop longs : on relance régulièrement. */
    private final Runnable restart = new Runnable() {
        @Override
        public void run() {
            lastRestart = System.currentTimeMillis();
            stopScan();
            startScan();
            handler.postDelayed(this, 20 * 60_000);
        }
    };

    /** Capteurs muets : vérification toutes les 5 minutes. */
    private final Runnable watch = new Runnable() {
        @Override
        public void run() {
            long now = System.currentTimeMillis();
            if (alerts != null) alerts.periodic(now);
            RecentBins.save(GoveeScanService.this);
            PacPilot.tickAsync(GoveeScanService.this, false);
            // aucune mesure depuis 5 min alors que des sondes émettaient : certains téléphones
            // (Samsung notamment) arrêtent le scan sans prévenir ; on le relance
            if (lastSampleTs > 0 && now - lastSampleTs > 5 * 60_000 && now - lastRestart > 5 * 60_000) {
                Log.i(TAG, "Aucune mesure depuis 5 min : relance du scan");
                lastRestart = now;
                stopScan();
                startScan();
            }
            handler.postDelayed(this, 5 * 60_000);
        }
    };

    private final Runnable refreshNotif = new Runnable() {
        @Override
        public void run() {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.notify(NOTIF_ID, buildNotification());
            handler.postDelayed(this, 60_000);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        alerts = new Alerts(this);
        try {
            registerReceiver(btState, new IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED));
            btStateRegistered = true;
        } catch (Exception e) {
            Log.w(TAG, "Suivi de l'état Bluetooth impossible", e);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        intervalMs = Math.max(5, SampleStore.prefs(this).getInt("interval", 30)) * 1000L;
        boolean hist = intent != null && ACTION_HISTORY.equals(intent.getAction());
        boolean rec = SampleStore.prefs(this).getBoolean("enabled", false);
        if (hist) histNote = "Récupération de la mémoire des sondes…";
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, buildNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
            } else {
                startForeground(NOTIF_ID, buildNotification());
            }
        } catch (Exception e) {
            Log.e(TAG, "startForeground impossible", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (hist) runHistory(intent.getIntExtra("minutes", 0));
        if (!rec) return hist ? START_NOT_STICKY : stopNow();
        running = true;
        if (!scanning) startScan();
        handler.removeCallbacks(restart);
        handler.postDelayed(restart, 20 * 60_000);
        handler.removeCallbacks(refreshNotif);
        handler.postDelayed(refreshNotif, 60_000);
        handler.removeCallbacks(watch);
        handler.postDelayed(watch, 5 * 60_000);
        PacPilot.tickAsync(this, false);
        return START_STICKY;
    }

    private int stopNow() {
        if (!HistoryDownloader.busy) stopSelf();
        return START_NOT_STICKY;
    }

    /** Téléchargement sur un fil à part ; le service s'arrête ensuite si l'enregistrement est désactivé. */
    private void runHistory(int minutes) {
        if (HistoryDownloader.busy) return;
        Thread th = new Thread(() -> {
            String txt;
            try {
                txt = HistoryDownloader.runAll(getApplicationContext(), minutes);
            } catch (Exception e) {
                txt = "échec : " + e.getMessage();
                Log.w(TAG, "Récupération", e);
            }
            final String done = txt;
            handler.post(() -> {
                histNote = null;
                NotificationManager nm = getSystemService(NotificationManager.class);
                if (nm != null) nm.notify(NOTIF_ID, buildNotification());
                Log.i(TAG, "Mémoire des sondes : " + done);
                if (!SampleStore.prefs(this).getBoolean("enabled", false)) {
                    stopForeground(STOP_FOREGROUND_REMOVE);
                    stopSelf();
                }
            });
        }, "govee-history");
        th.start();
    }

    @Override
    public void onDestroy() {
        running = false;
        RecentBins.save(this);
        handler.removeCallbacksAndMessages(null);
        if (btStateRegistered) {
            try { unregisterReceiver(btState); } catch (Exception ignored) {}
            btStateRegistered = false;
        }
        stopScan();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private boolean canScan() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED;
        }
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private void startScan() {
        if (scanning) return;
        if (!canScan()) {
            Log.w(TAG, "Permission Bluetooth manquante");
            return;
        }
        BluetoothManager bm = (BluetoothManager) getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter ad = bm != null ? bm.getAdapter() : null;
        if (ad == null || !ad.isEnabled()) {
            retryLater(60_000);
            return;
        }
        scanner = ad.getBluetoothLeScanner();
        if (scanner == null) return;
        // Un filtre est indispensable pour que le scan continue écran éteint.
        List<ScanFilter> filters = new ArrayList<>();
        filters.add(new ScanFilter.Builder().setManufacturerData(COMPANY_ID, new byte[0], new byte[0]).build());
        ScanSettings settings = new ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_POWER)
            .setReportDelay(0)
            .build();
        try {
            scanner.startScan(filters, settings, callback);
            scanning = true;
        } catch (SecurityException | IllegalStateException e) {
            Log.w(TAG, "startScan", e);
        }
    }

    private void stopScan() {
        if (scanner != null && scanning) {
            try {
                scanner.stopScan(callback);
            } catch (SecurityException | IllegalStateException ignored) {
            }
        }
        scanning = false;
    }

    private void handle(ScanResult r) {
        ScanRecord rec = r.getScanRecord();
        if (rec == null) return;
        byte[] d = rec.getManufacturerSpecificData(COMPANY_ID);
        if (d == null || d.length < 5) return;
        int v = ((d[1] & 0xFF) << 16) | ((d[2] & 0xFF) << 8) | (d[3] & 0xFF);
        boolean neg = (v & 0x800000) != 0;
        v &= 0x7FFFFF;
        double t = Math.floor(v / 1000.0) / 10.0;
        if (neg) t = -t;
        double h = (v % 1000) / 10.0;
        int b = Math.min(100, d[4] & 0xFF);
        if (t < -40 || t > 85 || h < 0 || h > 100) return;

        String id = r.getDevice().getAddress();
        long now = System.currentTimeMillis();
        String name = rec.getDeviceName();
        if (name == null) name = "";
        LIVE.put(id, String.format(Locale.ROOT, "%d;%s;%.1f;%.1f;%d;%d", now, name.replace(';', ' '), t, h, b, r.getRssi()));
        Long last = lastRec.get(id);
        if (last != null && now - last < intervalMs) return;
        lastRec.put(id, now);

        String line = String.format(Locale.ROOT, "%d;%s;%s;%.1f;%.1f;%d;%d",
            now, id, name.replace(';', ' '), t, h, b, r.getRssi());
        SampleStore.append(this, line);
        RecentBins.add(this, id, t, now);
        lastLine.put(id, String.format(Locale.FRANCE, "%.1f°", t));
        lastSampleTs = now;
        sampleCount++;
        try {
            if (alerts != null) alerts.onSample(id, t, b, now);
            Widgets.onSample(this, id, t, h, b, now);
        } catch (Exception e) {
            Log.w(TAG, "Alertes / widgets", e);
        }
    }

    private void createChannel() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Enregistrement Govee", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Indique que les thermomètres sont enregistrés en arrière-plan");
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
    }

    private Notification buildNotification() {
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pi = open == null ? null
            : PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        StringBuilder txt = new StringBuilder();
        if (histNote != null) {
            txt.append(histNote);
        } else if (lastLine.isEmpty()) {
            txt.append("Recherche des capteurs…");
        } else {
            txt.append(lastLine.size()).append(" capteur(s) : ");
            int i = 0;
            for (String s : lastLine.values()) {
                if (i++ > 0) txt.append(" · ");
                txt.append(s);
            }
        }
        Notification.Builder nb = new Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_govee_bg)
            .setContentTitle("Suivi Govee actif")
            .setContentText(txt.toString())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE);
        if (pi != null) nb.setContentIntent(pi);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            nb.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return nb.build();
    }

    static void start(Context c) {
        Intent i = new Intent(c, GoveeScanService.class);
        c.startForegroundService(i);
    }

    /** minutes = 0 : depuis la dernière récupération réussie de chaque sonde. */
    static void startHistory(Context c, int minutes) {
        Intent i = new Intent(c, GoveeScanService.class).setAction(ACTION_HISTORY).putExtra("minutes", minutes);
        c.startForegroundService(i);
    }
}
