// Test de fumée : ouvre l'appli dans Chromium et échoue à la moindre erreur JavaScript.
//  1. démo (navigateur) : 4 onglets, vues Simple et Expert, 5 durées de courbes ;
//  2. appli Android simulée (Capacitor factice) : lecture du tampon de l'arrière-plan,
//     moyennes au quart d'heure, vue « 1 an », sauvegarde puis restauration.
// Lancement : node tests/smoke.mjs  (Playwright doit être installé)
import { chromium } from 'playwright';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../www/', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer(async (rq, rs) => {
  const p = normalize(decodeURIComponent(new URL(rq.url, 'http://x').pathname)).replace(/^([/\\])+/, '') || 'index.html';
  try { const b = await readFile(join(ROOT, p)); rs.writeHead(200, { 'content-type': TYPES[extname(p)] || 'application/octet-stream' }); rs.end(b); }
  catch { rs.writeHead(404); rs.end(); }
});
await new Promise(r => server.listen(0, r));
const URL0 = `http://localhost:${server.address().port}/index.html`;

const fails = [];
const check = (ok, msg) => { console.log((ok ? '  ok   ' : '  ÉCHEC ') + msg); if (!ok) fails.push(msg); };
const browser = await chromium.launch();

async function page(init) {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 900 }, acceptDownloads: true });
  const p = await ctx.newPage(), errs = [];
  p.on('pageerror', e => errs.push(e.message));
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
  await p.route(/^https:\/\//, r => r.abort());          // pas de réseau : Open-Meteo indisponible, l'appli doit le supporter
  if (init) await p.addInitScript(init);
  await p.goto(URL0); await p.waitForTimeout(4000);
  return { p, errs };
}

// ---------- 1. démo ----------
console.log('Démo (navigateur)');
{
  const { p, errs } = await page();
  for (const v of ['simple', 'expert']) {
    await p.evaluate(v => setView(v), v);
    for (const tab of ['maison', 'courbes', 'analyses', 'chauffage', 'reglages']) { await p.evaluate(t => goTab(t), tab); await p.waitForTimeout(400); }
  }
  for (const r of ['1h', '24h', '7j', '30j', '1an']) { await p.evaluate(r => { settings.range = r; renderAll(); }, r); await p.waitForTimeout(300); }
  check(await p.evaluate(() => document.querySelectorAll('#cards .tile').length) === 4, '4 sondes de démonstration affichées');
  check(errs.length === 0, 'aucune erreur JavaScript' + (errs.length ? ' : ' + errs.slice(0, 5).join(' | ') : ''));
  await p.context().close();
}

// ---------- 2. appli Android simulée ----------
console.log('Appli Android simulée');
{
  const MAC = 'AA:BB:CC:DD:96:ED';
  const init = (MAC) => {
    if (!localStorage.getItem('g5075.sensors')) {
      localStorage.setItem('g5075.sensors', JSON.stringify({ [MAC]: { name: 'Chambre', ot: -0.3, oh: 0, color: '#56B4E9' } }));
      localStorage.setItem('g5075.settings', JSON.stringify({ bg: true, interval: 30 }));
    }
    let lines = [];
    if (!sessionStorage.getItem('fed')) {
      sessionStorage.setItem('fed', '1');
      const now = Date.now();
      for (let i = 0; i < 6000; i++) lines.push(`${now - (6000 - i) * 120000};${MAC};GVH5075_96ED;${(20 + 2 * Math.sin(i / 300)).toFixed(1)};50.0;80;-70`);
    }
    let buf = new TextEncoder().encode(lines.length ? lines.join('\n') + '\n' : '');
    window.__acked = 0; window.__scans = 0;
    const bg = {
      drain: async () => { const end = Math.min(buf.length, 100000); let e = end; if (end < buf.length) while (e > 0 && buf[e - 1] !== 10) e--; return { data: new TextDecoder().decode(buf.slice(0, e)), bytes: e, more: e < buf.length }; },
      ack: async ({ bytes }) => { buf = buf.slice(bytes); window.__acked += bytes; },
      live: async () => ({ data: `${MAC};${Date.now()};GVH5075_96ED;23.4;51.0;77;-60\n`, running: true }),
      start: async () => ({}), stop: async () => ({}), status: async () => ({ running: true, count: 0, batteryExempt: true }),
      historyStatus: async () => ({ busy: false }), setAlerts: async () => {}, updateWidgets: async () => {}, setHistory: async () => ({}), requestPermissions: async () => ({})
    };
    const ble = new Proxy({}, { get: (_, k) => k === 'then' ? undefined : k === 'isEnabled' ? async () => ({ value: true }) : k === 'requestLEScan' ? async () => { window.__scans++; } : async () => ({ remove: async () => {} }) });
    window.Capacitor = { isNativePlatform: () => true, registerPlugin: n => n === 'GoveeBg' ? bg : n === 'BluetoothLe' ? ble : null, Plugins: {} };
  };
  const { p, errs } = await page(`(${init})(${JSON.stringify(MAC)})`);
  await p.waitForTimeout(2000);
  const st = await p.evaluate(async MAC => { await q15Sync(); const s = sensors.get(MAC), rows = await dbRange(null); let q = 0; await q15Read(0, Date.now(), () => q++);
    return { rows: rows.length, uniq: new Set(rows.map(r => r.ts)).size, q, scans: __scans, live: s.t, wake: settings.wake }; }, MAC);
  check(st.rows === 6000 && st.uniq === 6000, `tampon de l'arrière-plan lu sans perte ni doublon (${st.rows} mesures)`);
  check(st.q > 0, `moyennes au quart d'heure calculées (${st.q})`);
  check(st.scans === 0, 'une seule écoute Bluetooth (pas de scan de l\'appli quand le service tourne)');
  check(st.live === 23.4, 'valeurs en direct lues dans le service');
  check(st.wake === false, 'écran pas gardé allumé avec l\'arrière-plan');
  const long = await p.evaluate(async MAC => { settings.range = '1an'; await loadLong(true); renderAll(); return [...longBins.by.get(MAC).T].filter(v => v === v).length; }, MAC);
  check(long > 100, `vue « 1 an » remplie (${long} heures)`);
  const dl = p.waitForEvent('download');
  await p.evaluate(() => makeBackup());
  const file = await (await dl).path();
  await p.evaluate(async () => { await dbDelete(() => true); await q15Delete(() => true); });
  p.once('dialog', d => d.accept());
  await p.setInputFiles('#restFile', file);
  await p.waitForNavigation({ timeout: 60000 }); await p.waitForTimeout(4000);
  const back = await p.evaluate(async () => (await dbRange(null)).length);
  check(back === 6000, `sauvegarde puis restauration : ${back} mesures retrouvées`);
  check(errs.length === 0, 'aucune erreur JavaScript' + (errs.length ? ' : ' + errs.slice(0, 5).join(' | ') : ''));
  await p.context().close();
}

// ---------- 3. pilotage de la PAC (service simulé) ----------
console.log('Pilotage de la PAC (service simulé)');
{
  const init = () => {
    const now = Date.now();
    localStorage.setItem('pacNetatmo.cred', JSON.stringify({ cid: 'c', csec: 's', rt: 'r', at: 'a', exp: now + 3 * 3600e3 }));
    localStorage.setItem('g5075.settings', JSON.stringify({ bg: true, interval: 30, pac: { home: 'H', room: 'R', therm: 'T', impDone: true, lastSync: now } }));
    window.__pil = []; window.__cmd = [];
    let st = { state: 'off', stateTxt: '', log: [], cred: { cid: 'c', rt: 'r', at: 'b', exp: now + 4 * 3600e3 } };
    const bg = {
      drain: async () => ({ data: '', bytes: 0, more: false }), ack: async () => {}, live: async () => ({ data: '', running: true }),
      start: async () => ({}), stop: async () => ({}), status: async () => ({ running: true, count: 0, batteryExempt: true }),
      historyStatus: async () => ({ busy: false }), setAlerts: async () => {}, updateWidgets: async () => {}, setHistory: async () => ({}), requestPermissions: async () => ({}),
      pacPilotSet: async o => { __pil.push(JSON.parse(JSON.stringify(o))); if (o.cfg) st = { ...st, cfg: o.cfg, state: o.cfg.on ? 'actif' : 'off', stateTxt: o.cfg.on ? 'Pilotage actif' : '' }; return st; },
      pacPilotStatus: async () => st,
      pacPilotCmd: async ({ cmd }) => { __cmd.push(cmd); st = { ...st, state: cmd === 'pause' ? 'pause' : 'actif', pausedUntil: cmd === 'pause' ? -1 : 0, log: [...st.log, { ts: Date.now(), txt: cmd }] }; return st; }
    };
    const ble = new Proxy({}, { get: (_, k) => k === 'then' ? undefined : k === 'isEnabled' ? async () => ({ value: true }) : async () => ({ remove: async () => {} }) });
    window.Capacitor = { isNativePlatform: () => true, registerPlugin: n => n === 'GoveeBg' ? bg : n === 'BluetoothLe' ? ble : null, Plugins: {} };
  };
  const { p, errs } = await page(`(${init})()`);
  await p.evaluate(() => goTab('chauffage')); await p.waitForTimeout(800);
  check(await p.evaluate(() => !!document.querySelector('#pacPilMode')), 'panneau « Pilotage automatique » affiché');
  await p.selectOption('#pacPilMode', 'auto'); await p.waitForTimeout(800);
  const last = await p.evaluate(() => __pil[__pil.length - 1]);
  check(last && last.cfg.on === true && last.cfg.mode === 'auto' && last.cfg.home === 'H' && last.cfg.maxAgeH === 12, 'réglages transmis au service (marche, automatique)');
  check(await p.evaluate(() => pacCred.at === 'b'), 'jeton plus récent du service repris par l\'appli');
  await p.click('[data-pacpil="pause"]'); await p.waitForTimeout(600);
  check(await p.evaluate(() => __cmd.includes('pause') && !!document.querySelector('[data-pacpil="resume"]')), 'pause : commande envoyée, bouton « Reprendre » affiché');
  await p.selectOption('#pacPilMode', 'off'); await p.waitForTimeout(600);
  check(await p.evaluate(() => __pil[__pil.length - 1].cfg.on === false), 'arrêt transmis au service (retour au planning)');
  const segs = await p.evaluate(() => pcPlanSegments([1, 2, 3].map(x => x * 900e3), [19, 21, 21], [19, 20, 20], 900e3));
  check(JSON.stringify(segs) === JSON.stringify([[0, 900e3, null], [900e3, 2700e3, 21]]), 'plan découpé en consignes à envoyer');
  // historique Netatmo dans la sauvegarde
  await p.evaluate(async () => { await pacPut([{ ts: Date.now() - 3600e3, sc: 1800e3, tin: 20.5, sp: 20, on: 0.4 }]); });
  const dl = p.waitForEvent('download');
  await p.evaluate(() => makeBackup());
  const { gunzipSync } = await import('node:zlib'); const { readFile: rf } = await import('node:fs/promises');
  const raw = await rf(await (await dl).path()), txt = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString();
  check(/"n":\[\[\d+,1800000,20\.5,20,0\.4\]\]/.test(txt), 'historique Netatmo inclus dans la sauvegarde');
  check(errs.length === 0, 'aucune erreur JavaScript' + (errs.length ? ' : ' + errs.slice(0, 5).join(' | ') : ''));
  await p.context().close();
}

await browser.close(); server.close();
if (fails.length) { console.error(`\n${fails.length} vérification(s) en échec`); process.exit(1); }
console.log('\nTout est bon.');
