// Test de fumée : ouvre l'appli dans Chromium et échoue à la moindre erreur JavaScript.
//  1. démo (navigateur) : 4 onglets, vues Simple et Expert, 5 durées de courbes ;
//  2. appli Android simulée (Capacitor factice) : lecture du tampon de l'arrière-plan,
//     moyennes au quart d'heure, vue « 1 an », sauvegarde puis restauration.
//  3. pilotage de la PAC et 4. compteur Linky, avec services simulés.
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
  const ctx = await browser.newContext({ timezoneId: 'Europe/Paris', viewport: { width: 412, height: 900 }, acceptDownloads: true });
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

// ---------- 4. compteur Linky (Conso API simulée) ----------
console.log('Compteur Linky (service simulé)');
{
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
