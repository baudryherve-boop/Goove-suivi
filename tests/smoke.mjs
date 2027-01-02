// Test de fumée : ouvre l'appli dans Chromium et échoue à la moindre erreur JavaScript.
//  1. démo (navigateur) : interface simplifiée, ses 3 onglets et Avancé, puis ancienne interface, vues Simple et Expert, 5 durées ;
//  2. appli Android simulée (Capacitor factice) : lecture du tampon de l'arrière-plan,
//     moyennes au quart d'heure, vue « 1 an », sauvegarde puis restauration ;
//  3 et 4. pilotage de la PAC : réglages confiés au service, plan calculé appli cachée, page du recalcul appli fermée ;
//  5. compteur Linky, avec service simulé.
// Lancement : node tests/smoke.mjs [parties, ex. 3,4]  (Playwright doit être installé)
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
const partie = n => !process.argv[2] || process.argv[2].split(',').includes(String(n));     // « smoke.mjs 4 » : la partie 4 seulement
const browser = await chromium.launch();

async function page(init, meteo) {
  const ctx = await browser.newContext({ timezoneId: 'Europe/Paris', viewport: { width: 412, height: 900 }, acceptDownloads: true });
  const p = await ctx.newPage(), errs = [];
  p.on('pageerror', e => errs.push(e.message));
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
  await p.route(/^https:\/\//, r => r.abort());          // pas de réseau : Open-Meteo indisponible, l'appli doit le supporter
  if (meteo) await p.route(/^https:\/\/api\.open-meteo\.com\//, r => r.fulfill({ json: meteo }));
  if (init) await p.addInitScript(init);
  await p.goto(URL0); await p.waitForTimeout(4000);
  return { p, errs };
}

// ---------- 1. démo ----------
if (partie(1)) {
  console.log('Démo (navigateur)');
  const { p, errs } = await page();
  // interface simplifiée : trois onglets remplis, sans débordement, plié et déplié
  check(await p.evaluate(() => curTab === 'sxMaison' && pac.conf === 20.5 && pac.minN === 19 && Math.abs(pac.hcRatio - 0.1589 / 0.2142) < 1e-6), 'nouvelle interface au démarrage, confort et prix du formulaire repris');
  for (const [w, h] of [[412, 900], [840, 760]]) {
    await p.setViewportSize({ width: w, height: h });
    for (const [t, n, re] of [['sxMaison', 2, /Confort : 1?\d/], ['sxChauf', 3, /Thermostat : /], ['sxBilan', 3, /kWh par jour/]]) {
      await p.click(`#tabbar [data-tab="${t}"]`); await p.waitForTimeout(300);
      const r = await p.evaluate(([t, re]) => { const e = document.querySelector(VIEWS[t]); return [e.querySelectorAll('.panel').length, new RegExp(re).test(e.textContent), document.documentElement.scrollWidth <= innerWidth, /NaN|undefined|Infinity/.test(e.innerHTML)]; }, [t, re.source]);
      check(r[0] === n && r[1] && r[2] && !r[3], `${t} à ${w} px : ${JSON.stringify(r)}`);
    }
  }
  await p.setViewportSize({ width: 412, height: 900 });
  await p.click('#tabbar [data-tab="sxMaison"]'); await p.click('#vSxMaison [data-sxmet="h"]');
  check(await p.evaluate(() => /40 à 60 %/.test(document.querySelector('#vSxMaison').textContent)), 'humidité : zone de 40 à 60 %');
  // curseur : rien ne change avant « Appliquer », puis tout le confort suit, la nuit jamais au-dessus
  await p.click('#tabbar [data-tab="sxChauf"]');
  const cf = await p.evaluate(() => { const s = document.querySelector('#sxConf'), go = (v, b) => { const s = document.querySelector('#sxConf'); s.value = v; s.dispatchEvent(new Event('input', { bubbles: true })); const a = pac.conf; if (b) document.querySelector(b).click(); return a; }; const avant = go(18, '[data-sxok]'), bas = [pac.conf, pac.minJ, pac.minN]; go(22, '[data-sxno]'); const non = pac.conf; go(20.5, null); document.querySelector('[data-sxok]').click(); return [avant, bas, non, pac.conf, pac.minJ, pac.minN, pac.confM]; });
  check(JSON.stringify(cf) === '[20.5,[18,17,17],18,20.5,19.5,19,20]', 'curseur de confort : ' + JSON.stringify(cf));
  // Avancé : chaque entrée ouvre son écran, retour possible
  await p.click('#sxGear'); await p.click('#rgAv');
  const av = await p.evaluate(async () => { const o = []; for (let i = 0; i < SX_AV.length; i++) { goTab('reglages'); openRub('avance'); document.querySelector(`#sxAvList [data-sxav="${i}"]`).click(); await new Promise(r => setTimeout(r, 150)); o.push(curTab + (curTab === 'reglages' ? ':' + curRub : '')); } return o.join(); });
  check(av === 'maison,courbes,analyses,analyses,analyses,analyses,chauffage,chauffage,chauffage,reglages:sondes', 'Avancé : ' + av);
  check(await p.evaluate(() => { const v = s => getComputedStyle(document.querySelector(s)).display === 'none'; return v('#viewSw') && v('#hBtn'); }), 'Simple/Expert et Rejouer absents');
  // alertes : rien quand tout va bien, puis les quatre cas
  const al = await p.evaluate(() => { const k = () => sxAlerts().map(a => a[0]).join(), d = { ...sx.d }, P = pacSt.plan; pacSt.plan = null; sx.d = { days: [] }; const rien = k(); sx.d = { days: [], backup: { kwh: 8, h: 6 }, top: { ts: Date.now(), w: 8800 }, wear: { p: 0.2, bad: true }, gain: { n: 20 }, empty: { on: 5, t: 20, bad: true } }; const tout = k(); sx.d = d; pacSt.plan = P; return [rien, tout]; });
  check(al[0] === '' && al[1] === 'appoint,pointe,usure,absence', 'alertes : ' + JSON.stringify(al));
  // retour à l'ancienne interface
  await p.evaluate(() => { goTab('reglages'); openRub(null); }); await p.click('#rgUi'); await p.waitForTimeout(300);
  const an = await p.evaluate(() => { const v = s => getComputedStyle(document.querySelector(s)).display !== 'none'; return [curTab, settings.ui, settings.view, v('#tabbar [data-tab="sxMaison"]'), v('#viewSw')].join(); });
  check(an === 'maison,ancienne,simple,false,true', 'ancienne interface retrouvée : ' + an);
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
if (partie(2)) {
  console.log('Appli Android simulée');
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
if (partie(3)) {
  console.log('Pilotage de la PAC (service simulé)');
  const init = () => {
    const now = Date.now();
    localStorage.setItem('pacNetatmo.cred', JSON.stringify({ cid: 'c', csec: 'secretNetatmo', rt: 'r', at: 'a', exp: now + 3 * 3600e3 }));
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
  // absence : transmise au service, prolongée depuis la notification, volets
  const ab = await p.evaluate(async () => {
    const loc = t => new Date(t - new Date(t).getTimezoneOffset() * 60e3).toISOString().slice(0, 16), A = Math.floor(Date.now() / 60e3) * 60e3 - 3600e3;
    Object.assign(pac, { absFrom: loc(A), absTo: loc(A + 86400e3), absT: 17 }); savePac(); await pacPilotPush();
    const c = __pil[__pil.length - 1].cfg, st = await BG.pacPilotStatus(); BG.pacPilotStatus = async () => ({ ...st, absFrom: A, absTo: A + 2 * 86400e3 });
    await pacPilotPoll(); await pacPilotPush(); renderPacSettings(); const d = __pil[__pil.length - 1].cfg, H = pac.absHist, v = !!document.querySelector('#pacAbsV');
    Object.assign(pac, { absFrom: '', absTo: '', absHist: [] }); savePac();
    return { ok: c.absA === A && c.absB === A + 86400e3 && c.absT === 17, ext: d.absB === A + 2 * 86400e3, hist: H.length === 1 && H[0].b === A + 2 * 86400e3, v };
  });
  check(ab.ok && ab.ext && ab.hist && ab.v, 'absence transmise au service, prolongation reprise : ' + JSON.stringify(ab));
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
  const tete = JSON.parse(txt.split('\n')[0]);
  check(tete.nV === 2 && tete.diag && tete.diag.pilotage && tete.diag.pilotage.log.some(x => x.txt === 'pause') && !/secretNetatmo|"cred"|"rt"/.test(txt), 'journal du pilotage dans la sauvegarde, sans les identifiants Netatmo');
  check(errs.length === 0, 'aucune erreur JavaScript' + (errs.length ? ' : ' + errs.slice(0, 5).join(' | ') : ''));
  await p.context().close();
}

// ---------- 4. plan calculé appli cachée, puis page du recalcul appli fermée ----------
if (partie(4)) {
  console.log('Plan de chauffe : appli cachée, puis appli fermée');
  const init = () => {
    const now = Date.now(), ids = ['A1', 'A2', 'A3'], noms = ['Séjour', 'Cuisine', 'Chambre 1'];
    const temp = (i, ts) => 20.5 + [0, 0.2, -1][i] + 0.6 * Math.sin((ts / 3600e3 - 9) / 24 * 2 * Math.PI) + 0.05 * Math.sin(ts / 5e6);
    if (!localStorage.getItem('g5075.settings')) {
      localStorage.setItem('pacNetatmo.cred', JSON.stringify({ cid: 'c', csec: 'secretNetatmo', rt: 'r', at: 'a', exp: now + 9 * 3600e3 }));
      localStorage.setItem('g5075.sensors', JSON.stringify(Object.fromEntries(ids.map((id, i) => [id, { name: noms[i], ot: 0, oh: 0 }]))));
      localStorage.setItem('g5075.settings', JSON.stringify({ bg: true, interval: 30, pac: { home: 'H', room: 'R', therm: 'T', relay: 'L', impDone: true, lastSync: now - 9 * 86400e3, pilot: { on: true, mode: 'auto', guard: true, notif: true }, sched: { name: 'P', zones: { a: 20, b: 19 }, tt: [[0, 'b'], [300, 'a'], [1200, 'b']] } } }));
    }
    // le tampon du service : 9 jours de mesures, dont les 3 dernières heures ne sont rendues qu'une fois la page cachée
    const lignes = (a, b) => { const L = []; for (let t = a; t < b; t += 5 * 60e3) ids.forEach((id, i) => L.push(`${t};${id};GVH5075;${temp(i, t).toFixed(1)};50;90;-70`)); return L.join('\n') + '\n'; };
    window.__buf = localStorage.getItem('vu') ? '' : lignes(now - 9 * 86400e3, now - 3 * 3600e3); localStorage.setItem('vu', '1');
    window.__tard = () => { __buf += lignes(now - 3 * 3600e3, now); };
    window.__pil = []; window.__cache = false;
    Object.defineProperty(document, 'visibilityState', { get: () => window.__cache ? 'hidden' : 'visible' });
    const st = { state: 'actif', stateTxt: '', log: [], last: { mode: 'manual', sp: 21, end: now + 3600e3 } };
    const bg = {
      drain: async () => ({ data: __buf, bytes: __buf.length, more: false }), ack: async ({ bytes }) => { __buf = __buf.slice(bytes); }, live: async () => ({ data: '', running: true }),
      start: async () => ({}), stop: async () => ({}), status: async () => ({ running: true, count: 0, batteryExempt: true }),
      historyStatus: async () => ({ busy: false }), setAlerts: async () => {}, updateWidgets: async () => {}, setHistory: async () => ({}), requestPermissions: async () => ({}),
      pacPilotSet: async o => { __pil.push(JSON.parse(JSON.stringify(o))); return st; }, pacPilotStatus: async () => st, pacPilotCmd: async () => st
    };
    const ble = new Proxy({}, { get: (_, k) => k === 'then' ? undefined : k === 'isEnabled' ? async () => ({ value: true }) : async () => ({ remove: async () => {} }) });
    const http = { request: async ({ url, params }) => {
      const b = +(params.date_begin || 0), e = +(params.date_end || 0), n = Math.max(0, Math.floor((e - b) / 1800)), at = k => (b + 900 + k * 1800) * 1000, serie = f => [{ beg_time: b + 900, step_time: 1800, value: Array.from({ length: n }, (_, k) => f(at(k))) }];
      const body = /homestatus/.test(url) ? { home: { rooms: [{ id: 'R', therm_measured_temperature: 20.6, therm_setpoint_temperature: 21, therm_setpoint_mode: 'manual', therm_setpoint_end_time: Math.floor(now / 1000) + 3600 }], modules: [{ id: 'T', boiler_status: true }] } }
        : /getroommeasure/.test(url) ? serie(t => [temp(1, t), new Date(t).getHours() >= 5 && new Date(t).getHours() < 20 ? 20 : 19]) : serie(t => [900 + 800 * Math.sin(t / 9e6)]);
      window.__net = Object.assign(window.__net || {}, { [url.split('/').pop()]: body });
      return { status: 200, data: { status: 'ok', body } };
    } };
    window.Capacitor = { isNativePlatform: () => true, registerPlugin: n => n === 'GoveeBg' ? bg : n === 'BluetoothLe' ? ble : null, Plugins: { CapacitorHttp: http } };
  };
  const h0 = Math.floor(Date.now() / 3600e3) * 3600, time = Array.from({ length: 24 * 13 }, (_, i) => h0 - 10 * 86400 + i * 3600);
  const meteo = { hourly: { time, temperature_2m: time.map(t => 5 + 3 * Math.sin(t / 13750)), relative_humidity_2m: time.map(() => 80), wind_speed_10m: time.map(() => 5), shortwave_radiation: time.map(t => Math.max(0, 300 * Math.sin(t / 13750))), direct_radiation: time.map(() => 0) } };
  const { p, errs } = await page(`(${init})()`, meteo);
  await p.waitForFunction(() => pacSt.model && !pacSt.busy && !pacSt.planBusy && !pacSt.calcBusy && pacSt.plan, null, { timeout: 60000 }).catch(() => {});
  const avant = await p.evaluate(() => ({ by: pacSt.plan && pacSt.plan.by, err: pacSt.planErr || pacSt.err }));
  check(avant.by === 'thermostat', `sondes muettes depuis 3 h : plan guidé par le thermostat (${avant.by || avant.err})`);
  const apres = await p.evaluate(async () => { __cache = true; __tard(); const a = pacSt.plan ? pacSt.plan.at : 0; await pacSync(); for (let i = 0; i < 300 && !(pacSt.plan && pacSt.plan.at > a); i++) await new Promise(r => setTimeout(r, 100)); const o = __pil[__pil.length - 1]; return { by: pacSt.plan && pacSt.plan.by, err: pacSt.planErr, base: pacSt.plan && pacSt.plan.C.spBase[0], o }; });
  check(apres.by === 'sondes', `appli cachée : sondes lues avant le calcul (${apres.by || apres.err})`);
  check(apres.base === 19 || apres.base === 20, `la consigne du pilotage (21 °C) n'est pas prise pour le planning (${apres.base} °C)`);
  check(apres.o.plan && apres.o.ctx && apres.o.ctx.M.rooms.length >= 3 && !JSON.stringify(apres.o.ctx).includes('secretNetatmo'), 'plan et contexte confiés au service');
  const mem = await p.evaluate(() => pacSt.mem.every(r => r.ts % 1800e3 === 0));
  check(mem, 'mesures Netatmo rangées sur la demi-heure ronde');
  // la page ouverte par PacCalc.java, avec le vrai contexte et les réponses Netatmo simulées
  const entree = await p.evaluate(() => { const now = Date.now(), c = __pil[__pil.length - 1].ctx; return JSON.stringify({ ctx: c, now, bins: {}, room: __net.getroommeasure, boil: __net.getmeasure, live: pacSt.live, last: null }); });
  const q = await p.context().newPage(); q.on('pageerror', e => errs.push(e.message));
  await q.addInitScript(([e, m]) => { window.Fond = { input: () => JSON.stringify({ ...JSON.parse(e), meteo: m }), done: r => { window.__res = JSON.parse(r); } }; }, [entree, meteo]);
  await q.goto(URL0.replace('index.html', 'fond.html'));
  const res = await q.evaluate(() => window.__res);
  check(res && !res.err && res.src === 'fond' && res.seg.length > 0 && res.seg[0][0] <= Date.now(), 'recalcul appli fermée : ' + (res ? res.err || res.sum : 'pas de résultat'));
  check(errs.length === 0, 'aucune erreur JavaScript' + (errs.length ? ' : ' + errs.slice(0, 5).join(' | ') : ''));
  await p.context().close();
}

// ---------- 5. compteur Linky (Conso API simulée) ----------
if (partie(5)) {
  console.log('Compteur Linky (service simulé)');
  const PRM = '01234567890123', init = PRM => {
    window.__rq = []; window.__mode = window.__mode || 'ok';
    const p2 = n => String(n).padStart(2, '0');
    const http = { request: async o => {
      __rq.push(o); if (__mode === '401') return { status: 401, data: { error: 'refus pour ' + PRM } };
      const [y, m, d] = o.params.dateDebut.split('-').map(Number), end = o.params.dateFin.split('-').map(Number), stop = new Date(end[0], end[1] - 1, end[2]).getTime(), points = [];
      for (let t = new Date(y, m - 1, d).getTime() + 1800e3; t <= stop; t += 1800e3) { const e = new Date(t); points.push({ v: '1000', d: `${e.getFullYear()}-${p2(e.getMonth() + 1)}-${p2(e.getDate())} ${p2(e.getHours())}:${p2(e.getMinutes())}:00`, p: 'PT30M' }); }
      return { status: 200, data: { grandeur: [{ grandeurMetier: 'CONS', grandeurPhysique: 'PA', unite: 'W', points }] } };
    } };
    const bg = new Proxy({}, { get: (_, k) => k === 'then' ? undefined : async () => k === 'drain' ? { data: '', bytes: 0, more: false } : { data: '', running: true, busy: false } });
    const ble = new Proxy({}, { get: (_, k) => k === 'then' ? undefined : k === 'isEnabled' ? async () => ({ value: true }) : async () => ({ remove: async () => {} }) });
    window.Capacitor = { isNativePlatform: () => true, registerPlugin: n => n === 'GoveeBg' ? bg : n === 'BluetoothLe' ? ble : null, Plugins: { CapacitorHttp: http } };
  };
  const { p, errs } = await page(`(${init})(${JSON.stringify(PRM)})`);
  const linkyRq = () => p.evaluate(() => __rq.filter(o => /conso\.boris/.test(o.url)));
  check((await linkyRq()).length === 0, 'aucune demande sans code');
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url'), tok = `${b64({ alg: 'HS256' })}.${b64({ sub: [PRM] })}.signature`;
  await p.evaluate(() => { goTab('reglages'); openRub('elec'); });
  await p.fill('#lkTok', tok); await p.click('#lkConn'); await p.waitForTimeout(1200);
  let q = await linkyRq();
  check(q.length === 2 && q[0].params.pointId === PRM && q[0].headers.Authorization === 'Bearer ' + tok, `code saisi : semaine récente puis une semaine plus ancienne (${q.length} demandes)`);
  const D = await p.evaluate(() => [...lkDays()].map(([k, o]) => [k, o.wh, o.dur / 3600e3]));
  check(D.length === 14 && D.every(([, wh, h]) => Math.abs(wh - h * 1000) < 1 && h >= 23), `14 journées complètes (${D.length})`);
  await p.evaluate(async () => { await lkSync(); await lkSync(true); await lkSync(); });
  check((await linkyRq()).length === 2, 'données à jour : pas de nouvelle demande');
  await p.evaluate(() => goTab('chauffage')); await p.waitForTimeout(500);
  check(await p.evaluate(() => /24,0 kWh/.test(document.querySelector('#lkSlot').textContent)), 'consommation affichée dans l\'onglet Chauffage');
  // règles du calendrier : jamais plus de 3 demandes par jour, une seule relance après 2 h
  const R = await p.evaluate(() => {
    const at = (h, m = 0) => new Date(2026, 11, 23, h, m).getTime(), st = o => ({ jit: 30, day: '2026-12-23', n: 0, rec: 0, old: 0, last: 0, ok: 0, skip: [], ...o }), none = new Set(), k = (...a) => (lkDue(...a) || {}).kind || '';
    const all = new Set(); for (let i = 1; i <= 56; i++) all.add(lkAdd('2026-12-23', -i));
    const hole = new Set(all); hole.delete('2026-12-10');
    return [k(at(8, 20), none, st()), k(at(8, 31), none, st()), k(at(9), none, st({ n: 1, rec: 1, last: at(8, 31) })), k(at(10, 40), none, st({ n: 1, rec: 1, last: at(8, 31) })), k(at(14), none, st({ n: 2, rec: 2, last: at(10, 40) })),
      k(at(14), none, st({ n: 3, ok: 1 }), true), k(at(9), none, st({ day: '2026-12-22', n: 3, rec: 2, old: 1 })), k(at(9), all, st({ ok: 1 })), JSON.stringify(lkDue(at(9), hole, st({ ok: 1 }))), k(at(9), hole, st({ ok: 1, skip: ['2026-12-10'] }))].join(' / ');
  });
  check(R === ' / rec /  / rec /  /  / rec /  / {"kind":"old","from":"2026-12-04","to":"2026-12-11"} / ', 'calendrier des demandes respecté : ' + R);
  // passage à l'heure d'hiver : 50 demi-heures distinctes (seulement si la machine est à l'heure française)
  const W = await p.evaluate(() => { if (new Date(2026, 9, 25, 12).getTimezoneOffset() !== -60 || new Date(2026, 6, 1).getTimezoneOffset() !== -120) return null; const pt = [], p2 = n => String(n).padStart(2, '0');
    for (let t = new Date(2026, 9, 25).getTime() + 1800e3; t <= new Date(2026, 9, 26).getTime(); t += 1800e3) { const e = new Date(t); pt.push({ v: '1', d: `2026-10-${p2(e.getDate())} ${p2(e.getHours())}:${p2(e.getMinutes())}:00`, p: 'PT30M' }); }
    const r = lkParse({ grandeur: [{ points: pt }] }); return [new Set(r.map(x => x.ts)).size, r.every((x, i) => !i || x.ts - r[i - 1].ts === 1800e3)]; });
  check(W && W[0] === 50 && W[1], 'nuit du changement d\'heure sans doublon : ' + JSON.stringify(W));
  // sauvegarde : consommations oui, code et PRM non
  const dl = p.waitForEvent('download'); await p.evaluate(() => makeBackup());
  const { gunzipSync } = await import('node:zlib'), raw = await readFile(await (await dl).path()), txt = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString();
  check(/"l":\[\[\d+,1800000,1000\]/.test(txt) && !txt.includes(PRM) && !txt.includes(tok) && !txt.includes('linky.'), 'sauvegarde : consommations incluses, code et numéro du compteur absents');
  // code refusé : une seule demande, puis plus rien ; rien de privé dans le message
  const B = await p.evaluate(async () => { __mode = '401'; __rq.length = 0; Object.assign(lkSt, { day: '', n: 0 }); await new Promise(r => { const tx = lkDb.transaction('m', 'readwrite'); tx.objectStore('m').clear(); tx.oncomplete = r; }); await lkLoad(); await lkSync(true); await lkSync(true); return { n: __rq.length, err: lkSt.err, log: blelog.join() }; });
  check(B.n === 1 && /code refusé/.test(B.err) && !B.log.includes(PRM), `code refusé : ${B.n} demande, message clair, numéro absent du journal`);
  check(errs.length === 0, 'aucune erreur JavaScript' + (errs.length ? ' : ' + errs.slice(0, 5).join(' | ') : ''));
  await p.context().close();
}

await browser.close(); server.close();
if (fails.length) { console.error(`\n${fails.length} vérification(s) en échec`); process.exit(1); }
console.log('\nTout est bon.');
