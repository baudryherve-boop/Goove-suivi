'use strict';
// ---------- Chauffage : thermostat Netatmo et conseils de consigne (étapes 1 et 2) ----------
// Étape 1 « lire » : connexion au compte Netatmo, import de l'historique (température du thermostat,
// consigne, temps de chauffe), état en direct, thermostat, consigne et chauffe superposés aux courbes.
// Étape 2 « conseiller » : modèle par pièce relié à la chauffe (js/pac-calcul.js), plan de consignes
// conseillé pour 48 h, justesse mesurée sur les jours passés. Envoi au thermostat sur demande (bouton).
// Étape 3 « piloter » : le plan est confié au service Android (PacPilot.java), qui l'applique appli fermée,
// avec validation par notification ou automatiquement, et toutes les sécurités (retour au planning).
// Étape 4 « affiner » : deux modèles appris chaque jour, le meilleur sur les jours non vus est retenu ;
// journal des prévisions comparé au mesuré (onglet Chauffage › Réel et prévu).
//
// Identifiants Netatmo : localStorage « pacNetatmo.cred », volontairement hors de la sauvegarde.
// Mesures Netatmo : IndexedDB « pac-netatmo » (une ligne par demi-heure : tin, sp, on).

const PAC_CRED = 'pacNetatmo.cred', PAC_API = 'https://api.netatmo.com', PAC_SLOT = 1800e3;
const pac = Object.assign({
  home: '', homeName: '', room: '', roomName: '', therm: '', relay: '', sched: null,
  conf: 21, confM: 20, minJ: 20, minN: 19, maxT: 23, chN: 19, lev: '06:30', levWe: '08:00', cou: '23:00',
  pres: [1, 1, 0, 1, 0, 1, 1],           // dimanche … samedi : quelqu'un à la maison en journée
  awayA: '08:00', awayB: '17:30', absFrom: '', absTo: '', absT: 16, absVol: true, absHist: [], pow: null,
  hcW: '23:00-07:00', hcS: '02:00-07:00, 10:30-13:30', hcRatio: 0.78, pHp: 0.2142, pHc: 0.1589,
  eco: 3, rampBelow: 5, rampRate: 0.5, bmin: 17, bmax: 22, roles: {},
  impDone: false, impEnd: 0, impEmpty: 0, lastSync: 0
}, settings.pac || {});
const savePac = () => { settings.pac = pac; saveSettings(); };
let pacCred = store.get(PAC_CRED, null);      // { cid, csec, rt, at, exp }
const pacSt = { live: store.get('g5075.pacLive', null), err: '', busy: '', imp: null, mem: [], model: null, test: null, modelAt: 0, plan: null, planAt: 0, key: '', calcBusy: false };
const pacHttp = CAP && CAP.Plugins && CAP.Plugins.CapacitorHttp;
const pacOn = () => DEMO || !!(pacCred && pacCred.rt && pac.home);

// ---------- réseau ----------
async function pacReq(method, path, params, auth) {
  const url = PAC_API + path, headers = {};
  if (auth) headers.Authorization = 'Bearer ' + auth;
  if (pacHttp) {   // appel natif : pas de blocage CORS
    const o = { url, method, headers, connectTimeout: 20000, readTimeout: 40000 };
    if (method === 'GET') o.params = params; else { headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8'; o.data = params; }
    const r = await pacHttp.request(o);
    let d = r.data; if (typeof d === 'string') { try { d = JSON.parse(d); } catch {} }
    return { status: r.status, data: d };
  }
  const q = new URLSearchParams(params).toString();
  const r = method === 'GET' ? await fetchTimeout(url + (q ? '?' + q : ''), 30000).catch(e => { throw e; })
    : await fetch(url, { method, headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: q });
  let d = null; try { d = await r.json(); } catch {}
  return { status: r.status, data: d };
}
let pacTokP = null;
async function pacToken(force) {
  if (!pacCred || !pacCred.rt) throw new Error('Netatmo non relié (Réglages › Chauffage)');
  if (!force && pacCred.at && Date.now() < pacCred.exp - 120e3) return pacCred.at;
  if (pacTokP) return pacTokP;
  pacTokP = (async () => {
    // le service de pilotage a peut-être déjà un jeton neuf
    if (!force && typeof pacPilotPoll === 'function') { await pacPilotPoll(); if (pacCred.at && Date.now() < pacCred.exp - 120e3) return pacCred.at; }
    const r = await pacReq('POST', '/oauth2/token', { grant_type: 'refresh_token', refresh_token: pacCred.rt, client_id: pacCred.cid, client_secret: pacCred.csec });
    if (r.status !== 200 || !r.data || !r.data.access_token) {
      const e = r.data && (r.data.error_description || r.data.error);
      throw new Error(`connexion Netatmo refusée (${r.status}${e ? ', ' + e : ''}). Vérifiez Client ID, Client Secret et jeton.`);
    }
    // Netatmo peut donner un nouveau jeton de rafraîchissement : il remplace l'ancien
    pacCred = { ...pacCred, at: r.data.access_token, rt: r.data.refresh_token || pacCred.rt, exp: Date.now() + (r.data.expires_in || 10800) * 1000 };
    store.set(PAC_CRED, pacCred);
    if (typeof pacPilotPush === 'function') pacPilotPush();
    return pacCred.at;
  })();
  try { return await pacTokP; } finally { pacTokP = null; }
}
async function pacApi(path, params) {
  for (let i = 0; i < 2; i++) {
    const r = await pacReq('GET', path, params, await pacToken(i > 0));
    if (r.status === 200 && r.data && r.data.body !== undefined) return r.data;
    const er = r.data && r.data.error, code = er && er.code;
    if ((r.status === 401 || r.status === 403) && [2, 3, 26].includes(code) && i === 0) continue;   // jeton expiré : on le renouvelle
    throw new Error(`Netatmo ${r.status}${er ? ' : ' + (er.message || er) : ''}`);
  }
}
// écriture (consigne) : Netatmo répond { status: 'ok' } sans « body »
async function pacPost(path, params) {
  for (let i = 0; i < 2; i++) {
    const r = await pacReq('POST', path, params, await pacToken(i > 0));
    if (r.status === 200 && r.data && (r.data.status === 'ok' || r.data.body !== undefined)) return r.data;
    const er = r.data && r.data.error, code = er && er.code, msg = er && (er.message || er) || '';
    if ((r.status === 401 || r.status === 403) && [2, 3].includes(code) && i === 0) continue;
    if (code === 13 || /scope/i.test(String(msg))) throw new Error('le jeton Netatmo n\'a pas le droit de modifier la consigne. Sur dev.netatmo.com, générez un nouveau jeton en cochant read_thermostat ET write_thermostat, puis collez le Refresh Token dans Réglages › Chauffage.');
    throw new Error(`Netatmo ${r.status}${msg ? ' : ' + msg : ''}`);
  }
}
async function pacDiscover() {
  const d = await pacApi('/api/homesdata', {});
  for (const h of d.body.homes || []) for (const m of h.modules || []) {
    if (m.type !== 'NATherm1') continue;
    const rid = m.room_id || (h.rooms && h.rooms[0] && h.rooms[0].id), room = (h.rooms || []).find(r => r.id === rid);
    Object.assign(pac, { home: h.id, homeName: h.name || '', room: rid, roomName: room ? room.name || '' : '', therm: m.id, relay: m.bridge || '' });
    pac.sched = ppParseSched(h, rid, Date.now()); savePac(); return;
  }
  throw new Error('aucun thermostat Netatmo (NATherm1) trouvé sur ce compte');
}
// planning Netatmo relu une fois par jour : un changement fait dans l'appli Netatmo est pris en compte
async function pacSchedRefresh() {
  if (pac.sched && Date.now() - (pac.sched.at || 0) < 20 * 3600e3) return;
  const d = await pacApi('/api/homesdata', { home_id: pac.home }), h = (d.body.homes || []).find(x => x.id === pac.home), S = h && ppParseSched(h, pac.room, Date.now());
  if (S) { pac.sched = S; savePac(); }
}
const pacSchedAt = ts => ppSchedAt(pac.sched, ts);
async function pacStatus() {
  const d = await pacApi('/api/homestatus', { home_id: pac.home });
  const H = d.body.home || {}, r = (H.rooms || []).find(x => x.id === pac.room) || {}, m = (H.modules || []).find(x => x.id === pac.therm) || {};
  pacSt.live = { ts: Date.now(), tin: r.therm_measured_temperature, sp: r.therm_setpoint_temperature, mode: r.therm_setpoint_mode || '', end: r.therm_setpoint_end_time ? r.therm_setpoint_end_time * 1000 : 0, heat: m.boiler_status, batt: m.battery_state || '', ant: !!r.anticipating };
  store.set('g5075.pacLive', pacSt.live);
}
const pacQ = (b, e, scale) => ({ scale, date_begin: String(Math.floor(b)), date_end: String(Math.floor(e)), limit: '1024', optimize: 'false', real_time: 'false' });
// Début calé sur la demi-heure ronde, demi-heures terminées seulement (voir ppNetatmoRows pour les dates)
async function pacFetch(b, e, scale) {
  b = Math.floor(b / 1800) * 1800;
  const room = (await pacApi('/api/getroommeasure', { home_id: pac.home, room_id: pac.room, type: 'temperature,sp_temperature', ...pacQ(b, e, scale) })).body;
  let boil = null;
  if (pac.relay) { try { boil = (await pacApi('/api/getmeasure', { device_id: pac.relay, module_id: pac.therm, type: 'sum_boiler_on', ...pacQ(b, e, scale) })).body; } catch (err) { log('Netatmo, temps de chauffe : ' + (err.message || err)); } }
  return ppNetatmoRows(room, boil, scale === '1hour' ? 3600 : 1800).filter(r => r.ts + r.sc <= Date.now());
}

// ---------- stockage ----------
let pacDb = null;
function pacDbOpen() {
  return new Promise((res, rej) => {
    const rq = indexedDB.open('pac-netatmo', 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('m', { keyPath: 'ts' });
    rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
  });
}
function pacPut(recs) {
  if (!pacDb || !recs.length) return Promise.resolve();
  return new Promise(res => {
    const tx = pacDb.transaction('m', 'readwrite'), os = tx.objectStore('m');
    for (const r of recs) { const g = os.get(r.ts); g.onsuccess = () => { const o = g.result || {}; const m = { ...o }; for (const k of Object.keys(r)) if (r[k] != null) m[k] = r[k]; os.put(m); }; }
    tx.oncomplete = res; tx.onerror = res; tx.onabort = res;
  });
}
function pacRange(a, b) {
  if (!pacDb) return Promise.resolve([]);
  return new Promise(res => {
    const out = [], rq = pacDb.transaction('m').objectStore('m').openCursor(IDBKeyRange.bound(a, b));
    rq.onsuccess = () => { const c = rq.result; if (c) { out.push(c.value); c.continue(); } else res(out); };
    rq.onerror = () => res(out);
  });
}
// anciennes lignes, datées 15 min trop tard et en plusieurs séries décalées : remises une fois sur la demi-heure
async function pacMigrate() {
  if (DEMO || pac.gridV >= 2 || !pacDb) return;
  const old = await pacRange(0, Date.now() + 86400e3), rows = ppRealign(old);
  if (old.length) await new Promise((res, rej) => {
    const tx = pacDb.transaction('m', 'readwrite'), os = tx.objectStore('m');
    // par lots enchaînés dans la même transaction (tout ou rien), sans figer l'écran : l'historique compte des années
    let i = 0; const lot = () => { let q = null; for (const e = Math.min(rows.length, i + 1000); i < e; i++) q = os.put(rows[i]); if (q) q.onsuccess = lot; };
    os.clear().onsuccess = lot;
    tx.oncomplete = res; tx.onerror = tx.onabort = () => rej(tx.error || new Error('stockage Netatmo'));
  });
  pac.gridV = 2; savePac();
  if (old.length) log(`Netatmo : ${old.length} lignes ramenées à ${rows.length} demi-heures rondes`);
}
async function pacLoadMem() {
  if (DEMO) { pacSt.mem = pacDemoMem(); return; }
  pacSt.mem = await pacRange(Date.now() - 40 * 86400e3, Date.now() + 86400e3);
}

// ---------- synchronisation ----------
// Avant chaque plan : relever les sondes gardées par le service et refaire les quarts d'heure. L'affichage le
// fait quand l'écran est allumé ; sans cela, un plan calculé appli cachée ignorait toutes les sondes.
async function pacFresh() {
  if (DEMO) return;
  try {
    if (BG) await drainBg();
    if (typeof fetchMeteo === 'function') await fetchMeteo();
    if (binsBusy) await loadBins();      // lecture commencée avant l'arrivée de ces mesures : on en refait une
    await loadBins(true);
  } catch (e) { log('Chauffage, mesures : ' + (e.message || e)); }
}
async function pacSync() {
  if (DEMO || !pacOn() || pacSt.busy) return;
  pacSt.busy = 'sync';
  try {
    await pacMigrate();
    const now = Date.now() / 1000, from = Math.max(now - 20 * 86400, (pac.lastSync || now * 1000 - 2 * 86400e3) / 1000 - 3 * 3600);
    await pacPut(await pacFetch(from, now, '30min'));
    pac.lastSync = Date.now(); savePac();
    await pacStatus(); pacSt.err = '';
    try { await pacSchedRefresh(); } catch (e) { log('Netatmo, planning : ' + (e.message || e)); }
    await pacLoadMem(); await pacPilotPoll(); await pacFresh(); pacSt.planAt = 0; if (!pacSt.model) pacSt.modelAt = 0;
  } catch (e) { pacSt.err = e.message || String(e); log('Netatmo : ' + pacSt.err); }
  finally { pacSt.busy = ''; pacSt.key = ''; renderPac(); }
}
async function pacLive() {
  if (DEMO || !pacOn() || pacSt.busy === 'sync') return;
  try { await pacStatus(); pacSt.err = ''; } catch (e) { pacSt.err = e.message || String(e); }
  pacSt.key = ''; renderPac();
}
// import de tout l'historique, à reculons par paquets de 1024 demi-heures ; reprend où il en était
async function pacImport() {
  if (DEMO || !pacOn() || pacSt.busy) return;
  pacSt.busy = 'import'; const now = Date.now() / 1000, span = 1024 * 1800, oldest = now - 4 * 365 * 86400;
  let end = pac.impEnd && !pac.impDone ? pac.impEnd : now, empty = pac.impDone ? 0 : pac.impEmpty || 0, got = 0;
  try {
    await pacMigrate();
    while (end > oldest && empty < 3) {
      pacSt.imp = { done: Math.min(1, (now - end) / (now - oldest)), end };
      pacSt.key = ''; renderPac();
      let recs = await pacFetch(end - span, end, '30min');
      if (!recs.some(r => r.tin != null)) recs = await pacFetch(end - 2 * span, end, '1hour'), end -= span;   // données anciennes : à l'heure
      const n = recs.filter(r => r.tin != null).length; got += n;
      empty = n ? 0 : empty + 1;
      await pacPut(recs);
      end -= span; pac.impEnd = end; pac.impEmpty = empty; savePac();
      await new Promise(r => setTimeout(r, 350));   // Netatmo limite le nombre d'appels
    }
    pac.impDone = true; pac.impEnd = 0; pac.impEmpty = 0; pac.lastSync = Date.now(); savePac();
    toast(`Historique Netatmo importé (${Math.round(got / 48)} jours)`);
    await pacLoadMem(); pacSt.modelAt = 0; pacSt.planAt = 0; pacSt.err = '';
  } catch (e) { pacSt.err = 'import interrompu : ' + (e.message || e) + ' (il reprendra où il en était)'; log('Netatmo : ' + pacSt.err); }
  finally { pacSt.busy = ''; pacSt.imp = null; pacSt.key = ''; renderPac(); }
}

// ---------- démonstration ----------
function pacDemoMem() {
  const s = [...sensors.values()].find(x => /cuisine/i.test(dispName(x))) || [...sensors.values()].find(x => !x.virt);
  if (!s || !s.data.length) return [];
  const out = [], t1 = Date.now();
  for (let t = Math.ceil((t1 - 7 * 86400e3) / PAC_SLOT) * PAC_SLOT; t < t1 - PAC_SLOT; t += PAC_SLOT) {
    const i = lowerBound(s.data, t), p = s.data[i]; if (!p) continue;
    const sp = pacSchedDemo(t), on = Math.min(1, Math.max(0, (sp - p.t) * 1.2 + 0.25));
    out.push({ ts: t, sc: PAC_SLOT, tin: Math.round((p.t + 0.1) * 10) / 10, sp, on });
  }
  const l = out[out.length - 1];
  if (l) pacSt.live = { ts: t1, tin: l.tin, sp: pacSchedDemo(t1), mode: 'schedule', end: 0, heat: l.on > 0.5, batt: 'full', ant: false };
  return out;
}
function pacSchedDemo(ts) { const h = new Date(ts).getHours(); return h >= 6 && h < 23 ? 21 : 19; }

// ---------- horaires, tarif, présence ----------
const pacHm = ppHm;      // calculs partagés avec le recalcul appli fermée : js/pac-plan.js
const pacHmStr = h => h === h ? String(Math.floor(h)).padStart(2, '0') + ':' + String(Math.round((h % 1) * 60)).padStart(2, '0') : '';
const pacHk = k => ppHk(pac, k), pacHour = ppHour, pacIsHc = ts => ppIsHc(pac, ts), pacOcc = ts => ppOcc(pac, ts);
// rôle d'une sonde dans le confort : jour (1), cuisine (½, la cuisson la réchauffe), nuit (chambre), ignorée
function pacRole(s) {
  const r = pac.roles[s.id]; if (r) return r;
  const n = dispName(s); return /chambre/i.test(n) ? 'nuit' : /cuisine/i.test(n) ? 'demi' : /s[ée]jour|salon|entr[ée]e|bureau/i.test(n) ? 'jour' : 'non';
}
const PAC_ROLES = [['jour', 'Journée'], ['demi', 'Journée, compte moitié'], ['nuit', 'Nuit (chambre)'], ['both', 'Jour et nuit'], ['non', 'Ne compte pas']];
function pacWeights(M) {
  const w = {};
  for (const r of M.rooms) {
    const s = sensors.get(r.id); if (!s) continue;
    const ro = pacRole(s); w[r.id] = { jour: ro === 'jour' || ro === 'both' ? 1 : ro === 'demi' ? 0.5 : 0, nuit: ro === 'nuit' || ro === 'both' ? 1 : 0 };
  }
  return w;
}

// ---------- données au quart d'heure pour le calcul ----------
function pacData() {
  if (typeof bins === 'undefined' || !bins) return null;
  const n = bins.n, mk = () => new Float32Array(n).fill(NaN), SP = mk(), U = mk(), TH = mk();
  ppFillNetatmo({ t0: bins.t0, n, SP, U, TH }, pacSt.mem, pacSt.live, Date.now());
  const E = extB();
  const R = rooms().map(r => ({ id: r.id, name: r.name, color: r.color, T: r.b.T }));
  // absences : pas de soleil derrière des volets fermés, et rien à apprendre des habitudes d'une maison vide
  const H = pac.absHist || [], skip = new Uint8Array(n); let G = E ? E.G : mk();
  if (H.length) { G = G.slice(); for (let k = 0; k < n; k++) { const x = H.find(h => ppIn(h, tsOf(k))); if (x) { skip[k] = 1; if (x.vol) G[k] = 0; } } }
  return { skip, t0: bins.t0, n, step: ANA_STEP, rooms: R, th: TH.some(v => v === v) ? { T: TH } : null, SP, U, Te: E ? E.T : mk(), G, hourOf: k => pacHour(tsOf(k)) };
}
function pacLastK(D) {
  let k = Math.min(D.n - 1, kOf(Date.now()));
  const has = k => D.rooms.some(r => r.T[k] === r.T[k]) || (D.th && D.th.T[k] === D.th.T[k]);
  while (k > 0 && !has(k)) k--;
  return k;
}
const pacPause = () => document.visibilityState === 'visible' ? new Promise(r => setTimeout(r, 0)) : Promise.resolve();   // appli cachée : les minuteries y sont ralenties
// apprentissage (toutes les 6 h, ou après un import) et test sur les derniers jours, non vus
async function pacCalc(force) {
  if (pacSt.calcBusy || pacSt.busy === 'sync' || !pacOn() || !bins || !pacSt.ready) return;      // ready : mesures Netatmo lues
  if (!force && Date.now() - pacSt.modelAt < (pacSt.model ? 6 * 3600e3 : pacSt.modelBins === binsAt ? 5 * 60e3 : 0)) return;
  if (!DEMO) pacAbsSync();
  const D = pacData(); if (!D || !D.U.some(v => v === v)) { pacSt.model = null; return; }
  pacSt.calcBusy = true; pacSt.modelAt = Date.now(); pacSt.modelBins = binsAt;
  try {
    await new Promise(r => setTimeout(r, 30));
    const kNow = pacLastK(D);
    // jours où l'on a à la fois la chauffe Netatmo et au moins une sonde : c'est sur eux que le modèle apprend
    const firstU = D.U.findIndex(v => v === v), firstR = Math.min(...D.rooms.map(r => { const i = r.T.findIndex(v => v === v); return i < 0 ? Infinity : i; }));
    const firstData = Math.max(firstU, isFinite(firstR) ? firstR : firstU), days = (kNow - firstData - D.skip.reduce((a, v, k) => a + (v && k >= firstData && k < kNow ? 1 : 0), 0)) / 96, folds = pcFolds(days);
    let M = null, test = null; const sel = folds ? await pcCalibrateBest(D, firstData, kNow, folds, pacPause, (store.get(PAC_LEARN, []).slice(-1)[0] || {}).kind) : null;
    if (sel) { M = sel.M; test = { ...sel.res[sel.kind].B, unseen: true, tdays: sel.tdays }; }
    else {
      M = pcCalibrateRC(D, 0, kNow + 1); if (!M.rooms.length) M = pcCalibrate(D, 0, kNow + 1);
      if (M.rooms.length) test = { ...pcBacktest(M, D, Math.max(firstData + 96, kNow - 6 * 96), kNow), unseen: false, tdays: Math.max(1, Math.min(6, Math.floor(days - 1))) };
    }
    pacSt.model = M.rooms.length ? M : null; pacSt.test = test; pacSt.days = days;
    pacSt.sel = sel ? { kind: sel.kind, cmp: sel.cmp, ref: sel.ref, tdays: sel.tdays } : null;
    pacTrust(); pacPowLearn(D);
    if (sel) pacLearnNote(sel, sel.tdays, days);
    pacSt.planAt = 0;
  } catch (e) { pacSt.err = 'calcul : ' + (e.message || e); log('Chauffage : ' + (e.stack || e)); }
  pacSt.calcBusy = false; pacSt.key = ''; renderPac();
}
// consommation de la PAC selon le froid, apprise du compteur Linky quand il est relié
function pacPowLearn(D) {
  if (DEMO || typeof lkMem === 'undefined' || !lkMem || !lkMem.length) return;
  const F = ppPowerFit(pacSt.mem.filter(r => (r.sc || PAC_SLOT) === PAC_SLOT), lkMem.filter(r => (r.sc || PAC_SLOT) === PAC_SLOT), ts => { const k = kOf(ts); return k >= 0 && k < D.n ? D.Te[k] : NaN; });
  if (F) { pac.pow = { ...F, at: Date.now() }; savePac(); }
}
// Fiable : erreur sous 80 % de la référence, ou sous 0,7 °C (quand la maison bouge peu, la référence est
// imbattable alors que le modèle est bon). Une fois fiable, il faut dépasser 90 % et 0,85 °C pour cesser de l'être :
// la marge du pilotage (±1 ou ±2 °C) ne change pas d'un jour à l'autre pour quelques centièmes.
const PAC_OK = 'g5075.pacOk';
function pacTestMean(k) { const v = Object.values((pacSt.test || {}).rooms || {}).map(x => x[k]).filter(x => typeof x === 'number' && x === x); return v.length ? v.reduce((a, b) => a + b) / v.length : NaN; }
function pacTrust() {
  const e = pacTestMean('mae24'), x = e / pacTestMean('ref24'), was = store.get(PAC_OK, false) === true;
  pacSt.ok = !!(pacSt.model && pacSt.test && pacSt.test.unseen && pacSt.days >= 7 && (x < (was ? 0.9 : 0.8) || e < (was ? 0.85 : 0.7)));
  store.set(PAC_OK, pacSt.ok);
}
// plan en cours, bloc par bloc : le plus récent, de l'appli ou du service (moins de 12 h)
function pacPrev() {
  const A = pacSt.plan, S = pacSt.pilot, a = A ? A.at : 0, b = S && S.planPl && S.planPl.length ? S.planAt : 0;
  return Math.max(a, b) < Date.now() - 12 * 3600e3 ? null : b > a ? S.planPl : A.pl;
}
// le plan conseillé pour les prochaines heures (48 h au plus, autant que la météo prévue)
async function pacPlanCalc(force) {
  const M = pacSt.model; if (!M || !bins || pacSt.planBusy || pacSt.calcBusy || pacSt.busy === 'sync') return;
  if (!force && Date.now() - pacSt.planAt < (pacSt.plan ? 30 : 2) * 60e3) return;
  pacSt.planBusy = true; pacSt.planAt = Date.now();      // remis à 0 pendant le calcul (réglage changé) : on recommencera
  try {
    // mesures vieilles de plus de 30 min : on les relit d'abord
    if (Date.now() - binsAt > 30 * 60e3) await pacFresh();
    const D = pacData(), fc = (typeof meteo !== 'undefined' && meteo && meteo.fc) || [], L = pacSt.live;
    const dev = pac.pilot.on && pacPilotOk() ? pacPilotDev() : null;
    const B = ppBuild({ P: pac, M, D, k0: pacLastK(D), fcAt, tEnd: fc.length ? fc[fc.length - 1].ts : 0, live: L, ours: ppOurs(L, pacSt.pilot && pacSt.pilot.last), w: pacWeights(M), dev, prev: pacPrev() });
    if (B.err) {
      if (pacSt.planErr !== B.err) log('Chauffage, pas de plan : ' + B.err);
      pacSt.plan = null; pacSt.planErr = B.err;
    } else {
      const O = await pcOptimizeAsync(B.C, pacPause);
      pacSt.plan = { ...O, C: B.C, ts: B.ts, by: B.by, miss: B.miss, dev, pl: ppBlocks(B.ts, B.C.blocks, O.vals), at: Date.now() }; pacSt.planErr = '';
      pacSnapshot(); pacJourSnap(); pacPilotPush();
    }
  } catch (e) { pacSt.plan = null; pacSt.planErr = e.message || String(e); log('Chauffage, plan : ' + (e.stack || e)); }
  pacSt.planBusy = false; pacSt.key = ''; renderPac();
}
// prévision du plan vraiment suivi : le conseil si le pilotage est actif, sinon le planning
const pacFollowed = P => pacPilotActive() ? P.best : P.base;
// bilan : la prévision de la nuit faite le soir (plan suivi) est gardée, puis comparée au matin
const PAC_SNAP = 'g5075.pacNight';
function pacSnapshot() {
  const P = pacSt.plan; if (!P) return;
  const h = pacHour(Date.now()), today = new Date().toDateString(), S = store.get(PAC_SNAP, null);
  if (h < 19 || h >= 23 || (S && S.day === today)) return;
  const T = {}, F = pacFollowed(P); for (const r of P.C.M.rooms) T[r.id] = Array.from(F.S.T[r.id].slice(0, 56), v => Math.round(v * 100) / 100);
  store.set(PAC_SNAP, { day: today, t0: P.ts[0], T, E: Math.round(F.E * 100) / 100 });
}
function pacNightReport() {
  const S = store.get(PAC_SNAP, null); if (!S || !bins || Date.now() < S.t0 + 10 * 3600e3) return null;
  const rows = [];
  for (const [id, arr] of Object.entries(S.T)) {
    const src = id === 'NETATMO' ? (pacData() || {}).th : bins.by.get(id); if (!src) continue;
    let e = 0, n = 0, lo = Infinity; arr.forEach((v, m) => { const k = kOf(S.t0 + m * ANA_STEP), o = src.T[k]; if (o === o && v === v) { e += Math.abs(o - v); n++; lo = Math.min(lo, o); } });
    if (n > 10) rows.push({ id, mae: e / n, lo });
  }
  return rows.length ? { at: S.t0, rows } : null;
}

// ---------- prévision 24 h de l'onglet Analyses ----------
// si le modèle relié à la chauffe s'est mieux trompé que la méthode « par heure », il la remplace
function pacPrevision() {
  const M = pacSt.model, P = pacSt.plan, T = pacSt.test; if (!M || !P || !T || !bins) return null;
  const R = rooms(); if (!R.length) return null;
  const mine = R.map(r => T.rooms[r.id] && T.rooms[r.id].mae24).filter(v => typeof v === 'number' && v === v);
  if (!mine.length) return null;
  const S = typeof predSkill === 'function' ? predSkill().slice(-28) : [];
  const old = S.length ? S.reduce((a, s) => a + s.mae, 0) / S.length : Infinity, me = mine.reduce((a, b) => a + b) / mine.length;
  pacSt.prevUsed = me < old; pacSt.prevCmp = { me, old };
  if (!pacSt.prevUsed) return null;
  const D = P.C.D, k0 = P.C.k0, out = [];
  // test : même calcul lancé il y a 24 h avec la consigne, la chauffe et la météo réelles
  const X = { te: [], g: [], sp: [] }, kb = k0 - 96;
  for (let m = 1; m <= 96; m++) { const k = kb + m; X.te.push(D.Te[k] === D.Te[k] ? D.Te[k] : 8); X.g.push(D.G[k] === D.G[k] ? D.G[k] : 0); X.sp.push(D.SP[k] === D.SP[k] ? D.SP[k] : pac.conf); }
  const BT = kb > 60 ? pcSimulate(M, D, kb, 96, X) : null;
  for (const r of R) {
    const f = pacFollowed(P).S.T[r.id]; if (!f) continue;
    const fc = Array.from(f.slice(0, 96), (t, m) => ({ ts: P.ts[m], t }));
    const bt = BT && BT.T[r.id] ? Array.from(BT.T[r.id], (t, m) => ({ ts: tsOf(kb + 1 + m), t })) : [];
    let e = 0, n = 0; for (const p of bt) { const v = r.b.T[kOf(p.ts)]; if (v === v) { e += Math.abs(v - p.t); n++; } }
    out.push({ r, tau: NaN, fc, bt, mae: n ? e / n : NaN, k0, learn: { days: pacSt.days || 0 } });
  }
  return out.length ? out : null;
}
function pacPrevNote() {
  if (!pacSt.prevCmp) return '';
  const { me, old } = pacSt.prevCmp;
  return pacSt.prevUsed ? `<p class="small"><b>Prévision reliée à la PAC</b> : elle tient compte de la consigne Netatmo et du temps de chauffe réel. Erreur moyenne à 24 h sur les ${(pacSt.test || {}).tdays || 6} derniers jours : ${fmt(me, 2)} °C, contre ${fmt(old, 2)} °C pour la méthode par heure.</p>`
    : `<p class="small">La prévision reliée à la PAC (${fmt(me, 2)} °C d'erreur à 24 h) ne fait pas encore mieux que la méthode par heure (${fmt(old, 2)} °C) : elle prendra le relais quand elle aura assez appris.</p>`;
}

// ---------- thermostat, consigne et chauffe sur le graphique des sondes ----------
// Trois séries qu'on affiche ou masque dans la légende, comme les sondes : température du thermostat,
// consigne (en escalier), chauffe de la PAC (barres, en % de la demi-heure, échelle de droite).
const PAC_CS = { tin: ['#ffffff', 'Thermostat Netatmo'], sp: ['#ff6b3d', 'Consigne Netatmo'], on: ['#e8452c', 'Chauffe PAC (%)'] };
if (!pac.show) pac.show = { tin: true, sp: true, on: true };
function pacChartSeries(t0, t1) {
  if (!pacOn() || !pacSt.mem.length || settings.metric !== 't' || t1 - t0 > 41 * 86400e3) return null;
  const recs = pacSt.mem.filter(r => r.ts + (r.sc || PAC_SLOT) > t0 && r.ts < t1); if (!recs.length) return null;
  const L = pacSt.live, live = L && Date.now() - L.ts < 3 * 3600e3 ? L : null;
  const vals = [];
  if (pac.show.tin) for (const r of recs) if (r.tin != null) vals.push(r.tin);
  if (pac.show.sp) for (const r of recs) if (r.sp != null && r.sp > 5) vals.push(r.sp);
  const at = t => { let r = null; for (const q of recs) if (q.ts <= t && t < q.ts + (q.sc || PAC_SLOT)) { r = q; break; } if (!r && live && t > recs[recs.length - 1].ts) return { tin: live.tin, sp: live.sp, on: live.heat == null ? null : live.heat ? 1 : 0 }; return r; };
  return { recs, live, vals, show: pac.show, at };
}
function pacChartDraw(c, PX, X, Y, pad, pw, ph, W) {
  const sc = r => r.sc || PAC_SLOT, Yu = u => pad.t + (1 - u * PAC_UH) * ph;
  if (PX.show.on) {
    for (const r of PX.recs) { if (r.on == null || r.on < 0.005) continue; const x = X(r.ts), w = Math.max(1, X(r.ts + sc(r)) - x - 0.5); c.fillStyle = 'rgba(232,69,44,.28)'; c.fillRect(x, Yu(r.on), w, Yu(0) - Yu(r.on)); }
  }
  if (PX.show.sp) {
    c.strokeStyle = PAC_CS.sp[0]; c.lineWidth = 1.6; c.setLineDash([5, 3]); c.beginPath(); let py = null;
    for (const r of PX.recs) { if (r.sp == null || r.sp <= 5) { py = null; continue; } const x = X(r.ts), y = Y(r.sp); if (py == null) c.moveTo(x, y); else { c.lineTo(x, py); c.lineTo(x, y); } c.lineTo(X(r.ts + sc(r)), y); py = y; }
    c.stroke(); c.setLineDash([]);
  }
  if (PX.show.tin) {
    c.strokeStyle = PAC_CS.tin[0]; c.lineWidth = 1.8; c.beginPath(); let prev = null;
    for (const r of PX.recs) { if (r.tin == null) { prev = null; continue; } const x = X(r.ts + sc(r) / 2), y = Y(r.tin); if (prev == null || r.ts - prev > 2 * sc(r)) c.moveTo(x, y); else c.lineTo(x, y); prev = r.ts; }
    c.stroke();
  }
}
// échelle de droite (chauffe en %)
function pacChartAxis(c, PX, pad, ph, W) {
  if (!PX || !PX.show.on) return;
  c.save(); c.font = '10px system-ui,sans-serif'; c.fillStyle = PAC_CS.on[0]; c.textAlign = 'left'; c.textBaseline = 'middle';
  for (const u of [0, 0.5, 1]) c.fillText(Math.round(u * 100) + '%', W - pad.r + 3, pad.t + (1 - u * PAC_UH) * ph);
  c.restore();
}
function pacChartHover(PX, t) {
  if (!PX) return [];
  const r = PX.at(t); if (!r) return [];
  const out = [];
  if (PX.show.tin && r.tin != null) out.push([PAC_CS.tin[0], `Thermostat : ${fmt(r.tin)} °C`]);
  if (PX.show.sp && r.sp != null) out.push([PAC_CS.sp[0], `Consigne : ${fmt(r.sp)} °C`]);
  if (PX.show.on && r.on != null) out.push([PAC_CS.on[0], `Chauffe : ${Math.round(r.on * 100)} %`]);
  return out;
}
function pacLegendHtml() {
  if (!pacOn() || !pacSt.mem.length || settings.metric !== 't') return '';
  const sw = k => k === 'on' ? `<i style="background:${PAC_CS.on[0]};opacity:.6;border-radius:2px"></i>` : `<i style="width:16px;height:0;border-radius:0;border-top:${k === 'sp' ? '2px dashed' : '3px solid'} ${PAC_CS[k][0]}"></i>`;
  return Object.keys(PAC_CS).map(k => `<button class="${pac.show[k] ? '' : 'off'}" data-pactog="${k}">${sw(k)}${PAC_CS[k][1]}</button>`).join('');
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-pactog]'); if (!b) return;
  const k = b.dataset.pactog; pac.show[k] = !pac.show[k]; savePac(); renderLegend(); drawChart();
});

// ---------- étape 4 : apprendre, comparer le réel au prévu ----------
// Chaque jour, les deux modèles (détaillé et simplifié) sont appris sans les derniers jours et testés
// dessus ; le meilleur est retenu. Le résultat de chaque jour est gardé pour suivre les progrès.
const PAC_LEARN = 'g5075.pacLearn', PAC_JOUR = 'g5075.pacJour';
function pacLearnNote(sel, tdays, days) {
  const L = store.get(PAC_LEARN, []), d = new Date().toISOString().slice(0, 10);
  const e = { d, kind: sel.kind, pc: sel.cmp.pc, rc: sel.cmp.rc, ref: sel.ref, td: tdays, days: Math.round(days) };
  for (const k of ['pc', 'rc', 'ref']) if (typeof e[k] === 'number' && isFinite(e[k])) e[k] = Math.round(e[k] * 1000) / 1000; else delete e[k];
  const i = L.findIndex(x => x.d === d); if (i >= 0) L[i] = e; else L.push(e);
  store.set(PAC_LEARN, L.slice(-90));
}
const PAC_KIND = { pc: 'détaillé (16 coefficients par pièce)', rc: 'simplifié (5 coefficients par pièce)' };
// journal du prévu : toutes les 3 h, la prévision des 24 h suivantes (pas de 30 min) pour chaque pièce,
// avec le plan qui sera vraiment suivi (conseil si le pilotage est actif, planning sinon). 15 jours gardés.
function pacJourSnap() {
  const P = pacSt.plan; if (!P) return;
  const J = store.get(PAC_JOUR, []), t0 = P.ts[0] - ANA_STEP, last = J[J.length - 1];
  if (last && t0 - last.t0 < 3 * 3600e3 - 60e3) return;
  const pil = pacPilotActive(), S = pacFollowed(P).S, T = {};
  for (const id of Object.keys(S.T)) T[id] = Array.from({ length: 48 }, (_, m) => { const v = S.T[id][m * 2 + 1]; return v === v ? Math.round(v * 20) / 20 : null; });
  J.push({ t0, k: pacSt.model ? pacSt.model.kind || 'pc' : '', pil: pil ? 1 : 0, T });
  store.set(PAC_JOUR, J.filter(x => x.t0 > Date.now() - 15 * 86400e3));
}
// écart prévu − réel de chaque instantané, pièce par pièce, à 6 h et à 24 h
function pacJourEval() {
  const J = store.get(PAC_JOUR, []), D = pacData(); if (!D || !J.length) return [];
  const src = id => id === 'NETATMO' ? D.th : D.rooms.find(r => r.id === id);
  return J.map(s => {
    const rows = {}; let e6 = 0, n6 = 0, e24 = 0, n24 = 0, b = 0;
    for (const [id, arr] of Object.entries(s.T)) {
      const R = src(id); if (!R) continue; let re = 0, rn = 0, rb = 0;
      arr.forEach((v, m) => {
        if (v == null) return; const k = kOf(s.t0 + (m + 1) * 1800e3), o = R.T[k]; if (!(o === o)) return;
        const e = Math.abs(o - v); re += e; rb += v - o; rn++; e24 += e; n24++; b += v - o; if (m < 12) { e6 += e; n6++; }
      });
      if (rn) rows[id] = { mae: re / rn, bias: rb / rn, n: rn };
    }
    return { ...s, rows, mae6: n6 ? e6 / n6 : NaN, mae24: n24 ? e24 / n24 : NaN, bias: n24 ? b / n24 : NaN, done: Date.now() > s.t0 + 24 * 3600e3 };
  });
}
function pacRealHtml() {
  const E = pacJourEval(), done = E.filter(x => x.done && x.mae24 === x.mae24), L = store.get(PAC_LEARN, []), S = pacSt.sel;
  // un jour par ligne : moyenne des instantanés partis ce jour-là
  const byDay = new Map(); for (const x of done) { const d = new Date(x.t0).toDateString(); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(x); }
  const avg = (a, k) => { const v = a.map(x => x[k]).filter(x => x === x); return v.length ? v.reduce((p, q) => p + q) / v.length : NaN; };
  const dayRows = [...byDay.entries()].slice(-10).reverse().map(([d, a]) => `<tr><td>${new Date(d).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'numeric' })}</td><td>${fmt(avg(a, 'mae6'), 2)}°</td><td>${fmt(avg(a, 'mae24'), 2)}°</td><td>${(b => (b >= 0 ? '+' : '−') + fmt(Math.abs(b), 2))(avg(a, 'bias'))}°</td><td class="mut">${a.some(x => x.pil) ? 'pilotage' : 'planning'}</td></tr>`).join('');
  const lrows = L.slice(-7).reverse().map(x => `<tr><td>${new Date(x.d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'numeric' })}</td><td>${x.kind === 'rc' ? 'simplifié' : 'détaillé'}</td><td>${fmt(x.rc, 2)}°</td><td>${fmt(x.pc, 2)}°</td><td class="mut">${fmt(x.ref, 2)}°</td></tr>`).join('');
  const has = E.length > 0;
  return `<section class="panel"><h2>Réel et prévu</h2>
    ${S ? `<p class="small">Modèle retenu aujourd'hui : <b>${PAC_KIND[S.kind]}</b>. Sur les ${S.tdays} derniers jours, qu'il n'avait pas vus, il se trompe de ${fmt(S.cmp[S.kind], 2)} °C en moyenne à 24 h${S.cmp[S.kind === 'rc' ? 'pc' : 'rc'] != null ? `, contre ${fmt(S.cmp[S.kind === 'rc' ? 'pc' : 'rc'], 2)} °C pour l'autre` : ''} et ${fmt(S.ref, 2)} °C si l'on supposait que rien ne bouge.</p>` : '<p class="small">Le choix du meilleur modèle commencera après 6 jours de mesures communes (sondes et Netatmo).</p>'}
    ${has ? `<canvas id="pacRvCv" class="anaCv" style="height:220px"></canvas><p class="small mut">Trait plein : mesuré ; tirets : prévu il y a 24 h (avec le plan suivi). Une couleur par pièce, blanc : thermostat.</p>` : '<p class="small">Les prévisions sont gardées toutes les 3 h ; la comparaison apparaîtra demain.</p>'}
    ${dayRows ? `<div class="tblwrap"><table><tr><th>Prévision partie le</th><th>0–6 h</th><th>0–24 h</th><th>Biais</th><th></th></tr>${dayRows}</table></div><p class="small mut">Écart moyen entre prévu et mesuré, toutes pièces. Biais positif : la prévision était trop chaude.</p>` : ''}
    ${lrows ? `<h3>Apprentissage, jour après jour</h3><div class="tblwrap"><table><tr><th>Jour</th><th>Retenu</th><th>Simplifié</th><th>Détaillé</th><th>Réf.</th></tr>${lrows}</table></div><p class="small mut">Erreur à 24 h de chaque modèle sur les jours qu'il n'avait pas vus. Le modèle est réappris chaque jour avec les nouvelles mesures.</p>` : ''}
  </section>`;
}
function pacDrawReal() {
  const cv = $('#pacRvCv'); if (!cv) return;
  const E = pacJourEval(), now = Date.now();
  // l'instantané le plus proche d'il y a 24 h (à défaut, le plus ancien)
  let s = null; for (const x of E) if (x.t0 <= now - 20 * 3600e3) s = x; if (!s) s = E[0]; if (!s) return;
  const D = pacData(); if (!D) return;
  const { c, W, H } = fitCanvas(cv), pad = { l: 34, r: 8, t: 8, b: 22 }, a = s.t0, b = s.t0 + 24 * 3600e3;
  const ids = Object.keys(s.T), col = id => id === 'NETATMO' ? '#e6edf3' : ((D.rooms.find(r => r.id === id) || {}).color || '#888');
  const src = id => id === 'NETATMO' ? D.th : D.rooms.find(r => r.id === id);
  const vals = []; for (const id of ids) { for (const v of s.T[id]) if (v != null) vals.push(v); const R = src(id); if (R) for (let k = Math.max(0, kOf(a)); k <= Math.min(D.n - 1, kOf(b)); k++) if (R.T[k] === R.T[k]) vals.push(R.T[k]); }
  if (!vals.length) return;
  const lo = Math.floor(Math.min(...vals) - 0.3), hi = Math.ceil(Math.max(...vals) + 0.3), pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const X = t => pad.l + (t - a) / (b - a) * pw, Y = v => pad.t + (1 - (v - lo) / (hi - lo)) * ph;
  c.font = '10px system-ui,sans-serif'; c.lineWidth = 1; c.strokeStyle = '#2a323d'; c.fillStyle = '#8b96a3'; c.textAlign = 'right';
  const st = niceStep((hi - lo) / 5); for (let v = Math.ceil(lo / st) * st; v <= hi + 1e-6; v += st) { const y = Math.round(Y(v)) + .5; c.beginPath(); c.moveTo(pad.l, y); c.lineTo(W - pad.r, y); c.stroke(); c.fillText(fmt(v, st < 1 ? 1 : 0) + '°', pad.l - 3, y + 3); }
  c.textAlign = 'center'; for (let t = Math.ceil(a / 3600e3) * 3600e3; t <= b; t += 3600e3) { const d = new Date(t); if (d.getHours() % 6) continue; c.fillText(d.getHours() ? d.getHours() + ' h' : pacDay(t).slice(0, 3), X(t), H - 6); }
  for (const id of ids) {
    const R = src(id); c.strokeStyle = col(id); c.lineWidth = 1.8;
    if (R) { c.setLineDash([]); c.beginPath(); let f = true; for (let k = Math.max(0, kOf(a)); k <= Math.min(D.n - 1, kOf(Math.min(b, now))); k++) { const v = R.T[k]; if (!(v === v)) { f = true; continue; } const x = X(tsOf(k)), y = Y(v); if (f) c.moveTo(x, y); else c.lineTo(x, y); f = false; } c.stroke(); }
    c.setLineDash([5, 4]); c.beginPath(); let f = true; s.T[id].forEach((v, m) => { if (v == null) { f = true; return; } const x = X(a + (m + 1) * 1800e3), y = Y(v); if (f) c.moveTo(x, y); else c.lineTo(x, y); f = false; }); c.stroke(); c.setLineDash([]);
  }
}

// ---------- étape 3 : pilotage automatique (exécuté par le service Android) ----------
// L'appli calcule le plan et le confie au service natif (PacPilot.java), qui applique la consigne du moment
// toutes les 10 min, appli fermée comprise. Sécurités : voir PacPilot.java (consigne manuelle limitée à 2 h,
// alertes, reprise en main, plan périmé, garde-fou, pause).
if (!pac.pilot) pac.pilot = { on: false, mode: 'valid', guard: true, notif: true };
const pacPilotOk = () => !!(BG && BG.pacPilotSet);
const pacPilotActive = () => pac.pilot.on && pacPilotOk() && (pac.pilot.mode === 'auto' || (pacSt.pilot && pacSt.pilot.approvedUntil > Date.now())) && !(pacSt.pilot && (pacSt.pilot.pausedUntil === -1 || pacSt.pilot.pausedUntil > Date.now()));
let pacPilotKey = '';
function pacPilotCfg() {
  return { on: !!pac.pilot.on, mode: pac.pilot.mode === 'auto' ? 'auto' : 'valid', home: pac.home, room: pac.room, therm: pac.therm, relay: pac.relay, conf: pac.conf, confM: ppConfM(pac), late: PP_LATE,
    lev: pacHk('lev'), levWe: pacHk('levWe'), cou: pacHk('cou'), bmin: pac.bmin, bmax: pac.bmax, guard: pac.pilot.guard !== false, notifSent: pac.pilot.notif !== false, maxAgeH: 12, ...((x) => x ? { absA: x.a, absB: x.b, absT: Math.max(PP_ABSMIN, pac.absT) } : {})(ppAbs(pac)) };
}
const pacPilotDev = () => pacWeak() ? 1 : 2;
function pacCtx(P) {
  const off = {}; for (const r of P.C.D.rooms) off[r.id] = (meta[r.id] && meta[r.id].ot) || 0;
  return ppContext({ P: pac, M: P.C.M, D: P.C.D, w: pacWeights(P.C.M), dev: pacPilotDev(), url: meteoUrl(3), off, now: Date.now() });
}
async function pacPilotPush(force) {
  if (!pacPilotOk() || DEMO) return;
  pacAbsSync(); const P = pacSt.plan, cfg = pacPilotCfg();
  const plan = P ? { at: P.at, src: 'appli', sum: ppSum(P, P, pacPilotDev(), Date.now()), seg: ppSegments(P.ts, P.best.spR, P.C.spBase, pacPilotDev(), P.C.low), pl: P.pl } : null;
  const key = JSON.stringify([cfg, plan && plan.at, pacCred && pacCred.rt, pacCred && pacCred.exp]);
  if (!force && key === pacPilotKey) return;
  pacPilotKey = key;
  const ctx = P && cfg.on ? pacCtx(P) : null;      // de quoi refaire le plan appli fermée
  try { pacSt.pilot = await BG.pacPilotSet({ cfg, cred: pacCred || {}, plan, ctx, tick: !!force }); pacPilotAdopt(); }
  catch (e) { log('Pilotage : ' + (e.message || e)); }
}
// absence commencée, changée ou finie : notée pour l'apprentissage et le calcul
function pacAbsSync() {
  const H = ppAbsNote(pac, Date.now()); if (JSON.stringify(H) !== JSON.stringify(pac.absHist || [])) { pac.absHist = H; savePac(); }
}
// le service a pu renouveler le jeton Netatmo : l'appli reprend le plus récent
function pacPilotAdopt() {
  // absence prolongée depuis la notification
  const x = ppAbs(pac), to = pacSt.pilot && pacSt.pilot.absTo;
  if (x && pacSt.pilot.absFrom === x.a && to > x.b) {
    const d = new Date(to), p2 = n => String(n).padStart(2, '0');
    pac.absTo = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}`; savePac(); pacAbsSync(); pacSt.planAt = 0; renderPacSettings();
  }
  const c = pacSt.pilot && pacSt.pilot.cred;
  if (c && c.rt && pacCred && c.cid === pacCred.cid && (c.exp || 0) > (pacCred.exp || 0)) { pacCred = { ...pacCred, ...c }; store.set(PAC_CRED, pacCred); }
}
async function pacPilotPoll() {
  if (!pacPilotOk() || !BG.pacPilotStatus) return;
  try { pacSt.pilot = await BG.pacPilotStatus(); pacPilotAdopt(); } catch {}
}
async function pacPilotCmd(cmd) {
  if (!pacPilotOk()) return;
  pacSt.pilotBusy = cmd; pacSt.key = ''; renderPac();
  try { pacSt.pilot = await BG.pacPilotCmd({ cmd }); pacPilotAdopt(); }
  catch (e) { toast('Pilotage : ' + (e.message || e)); }
  finally { pacSt.pilotBusy = ''; pacSt.key = ''; renderPac(); setTimeout(pacLive, 4000); }
}
const PAC_STATE = { off: ['Arrêté', 'var(--mut)'], actif: ['Actif', 'var(--ok)'], validation: ['En attente de validation', '#ff8a3d'], pause: ['En pause', 'var(--mut)'], reprise: ['Reprise en main', '#ff8a3d'], attente: ['En attente', '#ff8a3d'], perime: ['Plan à recalculer', '#ff8a3d'], panne: ['Thermostat injoignable', 'var(--warn)'] };
function pacPilotHtml() {
  if (!pacOn()) return '';
  if (!pacPilotOk() || DEMO) return `<section class="panel"><h2>Pilotage automatique</h2><p class="small">Disponible dans l'appli Android : c'est le service d'arrière-plan qui envoie les consignes, appli fermée comprise.</p></section>`;
  const S = pacSt.pilot || {}, st = PAC_STATE[S.state] || PAC_STATE.off, on = pac.pilot.on, busy = pacSt.pilotBusy;
  const paused = S.pausedUntil === -1 || S.pausedUntil > Date.now();
  const logs = (S.log || []).slice(-8).reverse().map(x => `<li><span class="mut">${new Date(x.ts).toLocaleString('fr-FR', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</span> ${esc(x.txt)}</li>`).join('');
  return `<section class="panel"><h2>Pilotage automatique</h2>
    <div class="pacF"><label>Mode<select id="pacPilMode"><option value="off"${!on ? ' selected' : ''}>Arrêté (conseil seulement)</option><option value="valid"${on && pac.pilot.mode !== 'auto' ? ' selected' : ''}>Avec validation (notification)</option><option value="auto"${on && pac.pilot.mode === 'auto' ? ' selected' : ''}>Automatique</option></select></label></div>
    ${on ? `<p class="small" style="margin:6px 0"><b style="color:${st[1]}">${st[0]}</b>${S.stateTxt ? ' · ' + esc(S.stateTxt) : ''}${S.tickAt ? ` <span class="mut">(vérifié ${ageStr(S.tickAt)})</span>` : ''}</p>` : ''}
    ${on && S.planAt ? `<p class="small mut" style="margin:6px 0">Plan suivi : calculé ${ageStr(S.planAt)}${S.planSrc === 'fond' ? ', appli fermée' : ''}.${S.bgErr ? ' Dernier recalcul appli fermée : ' + esc(S.bgErr) + '.' : ''}</p>` : ''}
    ${on && !settings.bg ? `<p class="small" style="color:var(--warn)">Activez « Enregistrer en arrière-plan » (Réglages) : c'est ce service qui pilote, appli fermée comprise.</p>` : ''}
    ${on && pacWeak() ? `<p class="small" style="color:var(--warn)">Le conseil est encore peu fiable (voir plus bas) : la validation par notification est plus prudente pour l'instant.</p>` : ''}
    ${on ? `<div class="row">${paused ? `<button class="btn pri" data-pacpil="resume" ${busy ? 'disabled' : ''}>Reprendre le pilotage</button>` : `<button class="btn" data-pacpil="pause" ${busy ? 'disabled' : ''}>Suspendre et revenir au planning</button>`}
      ${pac.pilot.mode !== 'auto' && !paused && !(S.approvedUntil > Date.now()) ? `<button class="btn" data-pacpil="approve" ${busy ? 'disabled' : ''}>Valider le plan (24 h)</button>` : ''}
      ${S.takeoverUntil > Date.now() ? `<button class="btn" data-pacpil="resume" ${busy ? 'disabled' : ''}>Reprendre maintenant</button>` : ''}</div>` : ''}
    <label class="chk"><input type="checkbox" id="pacPilGuard"${pac.pilot.guard !== false ? ' checked' : ''}> Garde-fou : en journée, si le thermostat mesure 0,75 °C sous la température visée (${fmt(ppConfM(pac))} °C le matin, ${fmt(pac.conf)} °C ensuite), la consigne y remonte</label>
    <label class="chk"><input type="checkbox" id="pacPilNotif"${pac.pilot.notif !== false ? ' checked' : ''}> Notification discrète à chaque consigne envoyée</label>
    <details class="small"><summary>Sécurités</summary><ul>
      <li>Chaque consigne part en mode manuel pour 2 h au plus, renouvelée tant que tout va bien : si le téléphone, le réseau ou l'appli s'arrêtent, le thermostat revient seul à son planning Netatmo.</li>
      <li>Netatmo injoignable ou thermostat hors de portée pendant 30 min : alerte. Passage en hors-gel ou en arrêt sans demande : alerte, avec un bouton pour revenir au planning.</li>
      <li>Consigne changée sur le thermostat ou dans l'appli Netatmo : le pilotage s'efface jusqu'à la fin de cette consigne.</li>
      <li>Appli fermée, le service refait le plan toutes les heures avec les sondes, Netatmo et la météo du moment. S'il n'y arrive pas pendant 12 h : retour au planning.</li>
      <li>Aucune température récente, ni des sondes ni du thermostat : aucun plan n'est calculé. Consigne toujours entre ${fmt(pac.bmin)} et ${fmt(pac.bmax)} °C, et à ±${pacPilotDev()} °C au plus du planning Netatmo${pacPilotDev() < 2 ? ' tant que le modèle reste peu fiable (±2 °C ensuite)' : ''}.</li>
      <li>Pendant une absence, la consigne peut descendre jusqu'à la température choisie, et le garde-fou ne surveille que celle-ci. Si le téléphone n'est pas rentré à l'approche du retour, une notification propose de prolonger de 24 h.</li>
      <li>Pause, ou arrêt de l'enregistrement en arrière-plan : retour immédiat au planning.</li></ul></details>
    ${logs ? `<h3>Journal</h3><ul class="small pacLog">${logs}</ul>` : ''}</section>`;
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-pacpil]'); if (!b) return;
  pacPilotCmd(b.dataset.pacpil);
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'pacPilMode') {
    const v = t.value; pac.pilot.on = v !== 'off'; if (v !== 'off') pac.pilot.mode = v; savePac();
    if (pac.pilot.on) toast(v === 'auto' ? 'Pilotage automatique en marche' : 'Pilotage avec validation : une notification vous proposera le plan');
    else toast('Pilotage arrêté : retour au planning Netatmo');
    pacPilotPush(true).then(() => { pacSt.key = ''; renderPac(); });
  } else if (t.id === 'pacPilGuard' || t.id === 'pacPilNotif') {
    pac.pilot[t.id === 'pacPilGuard' ? 'guard' : 'notif'] = t.checked; savePac(); pacPilotPush();
  }
});

// ---------- onglet Chauffage ----------
const pacH = h => { const H = Math.floor(h), m = Math.round((h - H) * 60); return `${H} h${m ? String(m).padStart(2, '0') : ''}`; };
const pacDur = h => h >= 1 ? `${Math.floor(h)} h ${String(Math.round((h % 1) * 60)).padStart(2, '0')}` : `${Math.round(h * 60)} min`;
const pacDay = ts => new Date(ts).toLocaleDateString('fr-FR', { weekday: 'long' });
function pacNowHtml() {
  if (!pacOn()) return `<section class="panel"><h2>Relier le thermostat Netatmo</h2><p class="small">L'appli lit la consigne, la température du thermostat et le temps de chauffe de la PAC, puis vous conseille des consignes plus économiques en tenant compte des sondes et de la météo. Rien n'est envoyé au thermostat sans que vous le demandiez.</p><button class="btn pri" data-pacgo>Relier Netatmo</button></section>`;
  const L = pacSt.live, imp = pacSt.imp;
  const mode = L ? ({ schedule: 'planning', manual: 'manuel' + (L.end ? ' jusqu\'à ' + hhmm(L.end) : ''), away: 'absent', hg: 'hors-gel', off: 'arrêt', max: 'maximum' }[L.mode] || L.mode) : '';
  return `<section class="panel"><div class="tools" style="margin:0"><h2 style="margin:0">Thermostat${pac.roomName ? ' · ' + esc(pac.roomName) : ''}</h2><button class="btn" data-pacsync ${pacSt.busy ? 'disabled' : ''}>${pacSt.busy === 'sync' ? 'Mise à jour…' : 'Actualiser'}</button></div>
    ${L ? `<div class="pacKv"><div><b>${fmt(L.tin)} °C</b><span>mesuré</span></div><div><b>${fmt(L.sp)} °C</b><span>consigne (${esc(mode)})</span></div><div><b style="color:${L.heat ? '#ff8a3d' : 'var(--mut)'}">${L.heat == null ? '—' : L.heat ? 'chauffe' : 'à l\'arrêt'}</b><span>PAC</span></div></div>
    <p class="small" style="margin:6px 0 0">Mis à jour ${ageStr(L.ts)}${DEMO ? ' · démonstration' : ''}${L.batt && L.batt !== 'full' && L.batt !== 'high' ? ` · pile du thermostat : ${esc(L.batt)}` : ''}</p>` : '<p class="small">Pas encore de mesure.</p>'}
    ${pacSendHtml()}
    ${imp ? `<div class="pacBar"><i style="width:${Math.round(imp.done * 100)}%"></i></div><p class="small">Import de l'historique : ${new Date(imp.end * 1000).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })}…</p>` : ''}
    ${!DEMO && !pac.impDone && !imp ? `<p class="small">L'historique n'est pas encore importé : <button class="btn" data-pacimp>Importer l'historique Netatmo</button></p>` : ''}
    ${pacSt.err ? `<p class="small" style="color:var(--warn)">${esc(pacSt.err)}</p>` : ''}</section>`;
}
// le conseil en ce moment : le bloc en cours (le suivant s'il reste moins de 20 min)
function pacAdvNow() {
  const P = pacSt.plan; if (!P) return null;
  const now = Date.now(), B = P.C.blocks, end = b => P.ts[b.b - 1] + ANA_STEP / 2;
  let i = B.findIndex(b => end(b) > now); if (i < 0) return null;
  if (end(B[i]) - now < 20 * 60e3 && B[i + 1]) i++;
  const b = B[i]; return { v: P.vals[i], end: end(b), base: pcMean(P.C.spBase, b.a, b.b - 1) };
}
// le modèle est-il assez rodé pour qu'on suive le conseil sans réfléchir ?
function pacWeak() {
  if (!pacSt.model) return '';
  if (pacSt.ok) return '';
  const d = pacSt.days || 0, me = pacTestMean('mae24'), ref = pacTestMean('ref24');
  return `<b>Conseil encore peu fiable</b> : le calcul n'a appris que sur ${d < 2 ? fmt(d, 1) + ' jour' : fmt(d, 0) + ' jours'} où les sondes et la chauffe Netatmo sont toutes deux mesurées${me === me ? `, et ses prévisions à 24 h se trompent en moyenne de ${fmt(me, 1)} °C (${fmt(ref, 1)} °C si l'on supposait que rien ne bouge)` : ''}. Comptez une bonne semaine de mesures avant de le suivre tel quel.`;
}
function pacSendHtml() {
  const L = pacSt.live, A = pacAdvNow(), w = pacWeak();
  const v = pacSt.sendT ?? (A ? A.v : L && L.sp != null ? L.sp : pac.conf), e = pacSt.sendE ?? pacHmStr(pacHour(A ? A.end : Date.now() + 3 * 3600e3));
  const busy = pacSt.sending;
  return `<div class="pacSend"><h3 style="margin:12px 0 4px">Commander le thermostat</h3>
    ${A ? `<p class="small" style="margin:0 0 6px">Conseil en ce moment : <b>${fmt(A.v)} °C jusqu'à ${hhmm(A.end)}</b> (planning : ${fmt(A.base)} °C).</p>` : ''}
    ${w ? `<p class="small" style="color:var(--warn);margin:0 0 6px">Conseil encore peu fiable : voir l'explication plus bas.</p>` : ''}
    <div class="pacF"><label>Consigne (°C)<input type="number" id="pacSendT" step="0.5" min="${pac.bmin}" max="${pac.bmax}" value="${v}"></label><label>Jusqu'à<input type="time" id="pacSendE" value="${e}"></label></div>
    <div class="row"><button class="btn pri" id="pacSendGo" ${busy ? 'disabled' : ''}>${busy ? 'Envoi…' : 'Appliquer au thermostat'}</button><button class="btn" id="pacSendHome" ${busy ? 'disabled' : ''}>Revenir au planning Netatmo</button></div>
    <p class="small mut" style="margin:6px 0 0">Le thermostat passe en manuel jusqu'à l'heure choisie, puis reprend tout seul son planning. Rien ne part sans que vous touchiez un de ces boutons (deux fois, pour confirmer).</p></div>`;
}
async function pacSend(mode) {
  if (pacSt.sending) return;
  const params = { home_id: pac.home, room_id: pac.room, mode };
  let t = NaN, end = 0;
  if (mode === 'manual') {
    t = Math.round(+$('#pacSendT').value * 2) / 2; const hm = pacHm($('#pacSendE').value);
    if (t !== t || t < pac.bmin || t > pac.bmax) return toast(`Consigne entre ${fmt(pac.bmin)} et ${fmt(pac.bmax)} °C (Réglages › Chauffage)`);
    if (hm !== hm) return toast('Heure de fin illisible');
    const d = new Date(); d.setHours(Math.floor(hm), Math.round((hm % 1) * 60), 0, 0); end = d.getTime(); if (end <= Date.now() + 5 * 60e3) end += 86400e3;
    Object.assign(params, { temp: String(t), endtime: String(Math.floor(end / 1000)) });
  }
  const what = mode === 'manual' ? `${fmt(t)} °C jusqu'à ${hhmm(end)}` : 'retour au planning';
  if (DEMO) { toast('Démonstration : rien n\'est envoyé (' + what + ')'); return; }
  pacSt.sending = true; pacSt.key = ''; renderPac();
  try {
    await pacPost('/api/setroomthermpoint', params);
    toast('Thermostat : ' + what); log('Netatmo, envoyé : ' + what);
    pacSt.sendT = pacSt.sendE = undefined; pacSt.err = '';
    if (pacSt.live) Object.assign(pacSt.live, mode === 'manual' ? { sp: t, mode: 'manual', end } : { mode: 'schedule', end: 0, ...(pacSchedAt(Date.now()) === pacSchedAt(Date.now()) ? { sp: pacSchedAt(Date.now()) } : {}) });
    setTimeout(pacLive, 6000);
  } catch (e) { pacSt.err = 'envoi refusé : ' + (e.message || e); toast('Envoi refusé, voir l\'onglet Chauffage'); log('Netatmo : ' + pacSt.err); }
  finally { pacSt.sending = false; pacSt.key = ''; pacSt.planAt = 0; renderPac(); }
}
function pacPlanHtml() {
  const P = pacSt.plan, M = pacSt.model;
  if (!M) return `<section class="panel"><h2>Conseil pour les prochaines heures</h2><p class="small">${pacSt.calcBusy ? 'Apprentissage en cours…' : 'Il faut au moins un jour de mesures des sondes, de la météo et du temps de chauffe Netatmo pour apprendre comment la maison réagit.'}</p></section>`;
  if (!P) return `<section class="panel"><h2>Conseil pour les prochaines heures</h2><p class="small">${esc(pacSt.planErr || 'Calcul en cours…')}</p></section>`;
  const B = P.base, O = P.best, dE = B.E ? (O.E - B.E) / B.E * 100 : 0, dC = B.cost ? (O.cost - B.cost) / B.cost * 100 : 0;
  const h = P.ts.length * 0.25, st = O.K.stat, sb = B.K.stat;
  const rows = P.C.blocks.map((b, i) => {
    const a = P.ts[b.a] - ANA_STEP / 2, e = P.ts[b.b - 1] + ANA_STEP / 2, base = pcMean(P.C.spBase, b.a, b.b - 1), v = P.vals[i], o = P.C.occ[b.a];
    const lab = { nuit: 'nuit', matin: 'lever', jour: 'journée', absent: 'absents', vac: 'absence', retour: 'retour' }[o];
    return `<tr><td>${pacDay(a).slice(0, 3)} ${hhmm(a)} – ${hhmm(e)}</td><td class="mut">${lab}${P.C.price[b.a] < 1 ? ' · HC' : ''}</td><td>${fmt(base)}°</td><td><b style="color:${v > base + 0.01 ? '#ff8a3d' : v < base - 0.01 ? 'var(--acc)' : 'inherit'}">${fmt(v)}°</b></td></tr>`;
  }).join('');
  const kpi = (v, lbl) => `<div><b>${v}</b><span>${lbl}</span></div>`;
  return `<section class="panel" id="pacPlanP"><div class="tools" style="margin:0"><h2 style="margin:0">Conseil pour les ${Math.round(h)} prochaines heures</h2><button class="btn" data-pacplan>Recalculer</button></div>
    <div class="pacKv">${kpi((dC <= 0 ? '−' : '+') + fmt(Math.abs(dC), 0) + ' %', 'coût de chauffe')}${kpi(pacDur(O.E), `de chauffe (planning : ${pacDur(B.E)})`)}${kpi(st.minDay < 99 ? fmt(st.minDay) + '°' : '—', 'au plus bas en journée')}${kpi(st.minNight < 99 ? fmt(st.minNight) + '°' : '—', 'au plus bas la nuit')}</div>
    ${pacWeak() ? `<div class="advBox" style="border-color:var(--warn)">${pacWeak()}</div>` : ''}
    ${P.by === 'thermostat' ? '<p class="small" style="color:var(--warn)">Les sondes n\'ont pas de mesure récente : ce plan se guide sur le thermostat seul.</p>' : P.miss && P.miss.length ? `<p class="small" style="color:var(--warn)">Sans mesure récente, donc hors du calcul : ${P.miss.map(id => esc((sensors.get(id) && dispName(sensors.get(id))) || id)).join(', ')}.</p>` : ''}
    <canvas id="pacCv" class="anaCv" style="height:260px;touch-action:pan-y"></canvas>
    ${pacPlanLegend()}
    <p class="small mut">Touchez le graphique pour lire les valeurs ; pincez pour zoomer (à l'horizontale : le temps, à la verticale : les degrés), double toucher pour revenir. Touchez une entrée de la légende pour la masquer. Les températures prévues sont la moyenne des pièces qui comptent (Réglages › Chauffage).</p>
    ${Math.abs(dC) < 1 && Math.abs(dE) < 2 ? '<p class="small"><b>Le planning actuel est déjà bon</b> pour ces heures : le conseil n\'y change presque rien.</p>' : ''}
    ${sb.below > 0.2 && st.below < sb.below ? `<p class="small">Avec le planning actuel, la maison passerait ${pacDur(sb.below)} sous ${fmt(pac.minJ)} °C en journée ; le conseil l'évite.</p>` : ''}
    <div class="tblwrap"><table><tr><th>Plage</th><th></th><th>Planning</th><th>Conseil</th></tr>${rows}</table></div>
    <p class="small mut">${pac.pilot.on ? `Le pilotage automatique (plus haut) applique ce plan, à ±${pacPilotDev()} °C au plus du planning.` : 'Rien n\'est envoyé tout seul : « Appliquer au thermostat » envoie le conseil en cours, ou mettez en marche le pilotage automatique.'} Le coût tient compte du froid : une heure de chauffe compte pour ${fmt(ppKw(pac, 3), 1)} kW à 3 °C dehors et ${fmt(ppKw(pac, 9), 1)} kW à 9 °C${pac.pow ? ', d\'après votre compteur Linky' : ''}. ${M.thermo ? '' : 'Le comportement du thermostat n\'est pas encore appris (valeurs de PAC-Pilote en attendant). '}Calcul ${ageStr(P.at)}.</p></section>`;
}
function pacTestHtml() {
  const T = pacSt.test, M = pacSt.model; if (!T || !M) return '';
  const all = rooms(), nm = id => id === 'NETATMO' ? 'Thermostat Netatmo' : ((all.find(r => r.id === id) || {}).name || id);
  const col = id => id === 'NETATMO' ? '#ff8a3d' : ((all.find(r => r.id === id) || {}).color || '#888');
  const rows = M.rooms.map(r => {
    const A = T.rooms[r.id] || {}, p = pcPulse(r);
    return `<tr><td>${dot(col(r.id))}${esc(nm(r.id))}</td><td>${fmt(A.mae6, 2)}°</td><td>${fmt(A.mae24, 2)}°</td><td class="mut">${fmt(A.ref24, 2)}°</td><td>${p.rise > 0.02 ? `+${fmt(p.rise, 1)}° en ${pacDur(p.delay)}` : '—'}</td></tr>`;
  }).join('');
  const N = pacNightReport();
  return `<section class="panel"><h2>Fiabilité des prévisions</h2>
    <div class="tblwrap"><table><tr><th>Pièce</th><th>6 h</th><th>24 h</th><th>Réf.</th><th>1 h de chauffe</th></tr>${rows}</table></div>
    <p class="small">Erreur moyenne des prévisions relancées toutes les 6 h sur les ${T.tdays} derniers jours${T.unseen ? ', <b>jours que le modèle n\'avait pas vus</b>' : ' (le modèle a appris sur ces mêmes jours : le test est flatteur)'}, avec la consigne et la météo réelles. « Réf. » : l'erreur si l'on supposait que la température reste la même. Dernière colonne : ce que gagne la pièce après une heure de chauffe, et au bout de combien de temps (le plancher met du temps).</p>
    ${N ? `<h3>Bilan de la nuit</h3><p class="small">Prévision faite hier soir, comparée à la nuit réelle : ${N.rows.map(r => `${esc(nm(r.id))} ${fmt(r.mae, 2)}° d'écart, ${fmt(r.lo)}° au plus bas`).join(' · ')}.</p>` : ''}
    <p class="small mut">Appris sur ${fmt(pacSt.days || 0, 0)} jour(s), recalculé chaque jour.</p></section>`;
}
// thermostat et sondes : où est le thermostat, où mettre la sonde qui fait doublon
function pacPlaceHtml() {
  const D = pacData(); if (!D || !D.th) return '';
  const a = kOf(Date.now() - 7 * 86400e3), b = kOf(Date.now()), res = [];
  for (const r of D.rooms) {
    let n = 0, sd = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (let k = Math.max(0, a); k < Math.min(D.n, b); k++) { const x = D.th.T[k], y = r.T[k]; if (x !== x || y !== y) continue; n++; sd += x - y; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; }
    if (n < 96) continue;
    const cov = sxy / n - sx * sy / n / n, vx = sxx / n - (sx / n) ** 2, vy = syy / n - (sy / n) ** 2;
    res.push({ r, d: sd / n, c: vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : NaN, mad: 0 });
  }
  if (!res.length) return '';
  res.sort((x, y) => Math.abs(x.d) + (1 - x.c) * 3 - (Math.abs(y.d) + (1 - y.c) * 3));
  const t = res[0], same = Math.abs(t.d) < 0.3 && t.c > 0.9;
  return `<section class="panel"><h2>Thermostat et sondes</h2>
    <div class="tblwrap"><table><tr><th>Sonde</th><th>Écart moyen</th><th>Mêmes variations</th></tr>${res.map(x => `<tr><td>${dot(x.r.color)}${esc(x.r.name)}</td><td>${x.d >= 0 ? '+' : '−'}${fmt(Math.abs(x.d), 2)} °C</td><td>${fmt(x.c * 100, 0)} %</td></tr>`).join('')}</table></div>
    <p class="small">Comparaison du thermostat Netatmo avec chaque sonde sur 7 jours.</p>${same ? `<p class="small"><b>Le thermostat lit comme la sonde « ${esc(t.r.name)} »</b> : ils sont au même endroit, l'une des deux mesures fait doublon.</p>` : ''}
    <div class="advBox"><b>Où mettre le thermostat</b><ul>
      <li>Dans le séjour, la pièce où vous vivez le jour et qui pèse le plus dans le confort, sur une cloison intérieure à 1,5 m du sol.</li>
      <li>Loin des baies vitrées au sud et des taches de soleil, de la cuisine (la cuisson coupe la chauffe de toute la maison), des portes vers le patio ou l'entrée, et des appareils qui chauffent (télé, lampe).</li>
      <li>Le relais reste près de la PAC : seul le thermostat (à piles) se déplace.</li>
    </ul>${same ? `<b>Et la sonde « ${esc(t.r.name)} »</b><ul><li>Si le thermostat quitte la cuisine, laissez-la où elle est : la cuisine reste mesurée et vous gagnez un 5ᵉ point de mesure sans rien acheter.</li><li>Si le thermostat reste en cuisine, déplacez-la vers les chambres 3 et 4, côté nord et loin des sondes actuelles : c'est la zone la moins couverte. Réglages › Sondes › Placement des sondes calcule le meilleur endroit d'après vos mesures.</li></ul>` : ''}</div></section>`;
}
function renderPac() {
  const root = $('#pacSlot'); if (!root) return;
  const sub = $('#rgSubPac'); if (sub) { const t = pacOn() ? (DEMO ? 'Démonstration' : `Netatmo relié${pac.roomName ? ' · ' + pac.roomName : ''}`) : 'Netatmo non relié'; if (sub.textContent !== t) sub.textContent = t; }
  pacCalc(); pacPlanCalc();     // aussi hors de l'onglet : la prévision 24 h s'en sert
  if (curTab !== 'chauffage') return;
  const L = pacSt.live, P = pacSt.plan;
  const key = [pacOn(), pacSt.busy, pacSt.sending, pacSt.pilotBusy, pacSt.pilot && pacSt.pilot.tickAt, pacSt.pilot && pacSt.pilot.state, pac.pilot.on, pacSt.err, pacSt.imp && Math.round(pacSt.imp.done * 100), L && L.ts, pacSt.modelAt, P && P.at, pacSt.calcBusy, pacSt.planErr, Math.floor(Date.now() / 60e3), root.clientWidth].join('|');
  if (key === pacSt.key) return;
  if (root.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;   // saisie en cours
  pacSt.key = key;
  root.innerHTML = pacNowHtml() + (pacOn() ? pacPilotHtml() + pacPlanHtml() + pacRealHtml() + pacTestHtml() + pacPlaceHtml() : '');
  pacDrawPlan(); pacDrawReal();
}
// séries du graphique du plan : [clé, couleur, texte, trait] ; un toucher sur la légende les masque
const PAC_PL = [['spO', '#ff8a3d', 'Consigne conseillée', 'solid'], ['spB', '#8b96a3', 'Planning Netatmo', 'dashed'],
  ['tO', '#4ea8ff', 'Prévue avec le conseil', 'solid'], ['tB', '#c9d1d9', 'Prévue avec le planning', 'solid'],
  ['u', '#e8452c', 'Chauffe PAC (%)', 'bar'], ['hc', '#4ea8ff', 'Heures creuses', 'band']];
const PAC_UH = 0.45;                                 // la chauffe occupe le bas du graphique (45 % de la hauteur)
const pacPlHide = new Set(store.get('g5075.pacPlHide', []));
let pacCur = null;                                   // curseur du graphique du plan (abscisse en px)
function pacSwatch(col, st) {
  if (st === 'bar') return `<i style="display:inline-block;width:10px;height:12px;background:${col};opacity:.7;vertical-align:middle;margin-right:6px;border-radius:2px"></i>`;
  if (st === 'band') return `<i style="display:inline-block;width:14px;height:12px;background:${col}33;vertical-align:middle;margin-right:6px;border-radius:2px"></i>`;
  return `<i style="display:inline-block;width:20px;height:0;border-top:${st === 'dashed' ? '2px dashed' : '3px solid'} ${col};vertical-align:middle;margin-right:6px;border-radius:0"></i>`;
}
function pacPlanLegend() {
  return `<div class="legend" id="pacPlLeg">${PAC_PL.map(([k, col, t, st]) => `<button class="${pacPlHide.has(k) ? 'off' : ''}" data-pacpl="${k}">${pacSwatch(col, st)}${t}</button>`).join('')}</div>`;
}
function pacDrawPlan() {
  const cv = $('#pacCv'), P = pacSt.plan; if (!cv || !P) return;
  const { c, W, H } = fitCanvas(cv), pad = ZOOM_PAD.pacCv, ts = P.ts, n = ts.length, O = P.best, B = P.base, on = k => !pacPlHide.has(k);
  const [a, b] = zdom('pacCv', 'x', ts[0] - ANA_STEP, ts[n - 1]);
  const vals = [...(on('tO') ? O.K.Tw : []), ...(on('tB') ? B.K.Tw : []), ...(on('spO') ? O.spR : []), ...(on('spB') ? P.C.spBase : [])].filter(v => v === v);
  if (!vals.length) vals.push(19, 21);
  let [lo, hi] = zdom('pacCv', 'y', Math.floor(Math.min(...vals) - 0.5), Math.ceil(Math.max(...vals) + 0.5));
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const X = t => pad.l + (t - a) / (b - a) * pw, Y = v => pad.t + (1 - (v - lo) / (hi - lo)) * ph, Yu = u => pad.t + (1 - u * PAC_UH) * ph;
  c.font = '10px system-ui,sans-serif'; c.lineWidth = 1;
  // axes : température à gauche, chauffe en % à droite
  const st = niceStep((hi - lo) / 5), dec = st < 1 ? 1 : 0;
  c.strokeStyle = '#2a323d'; c.fillStyle = '#8b96a3'; c.textAlign = 'right';
  for (let v = Math.ceil(lo / st) * st; v <= hi + 1e-6; v += st) { const y = Math.round(Y(v)) + .5; c.beginPath(); c.moveTo(pad.l, y); c.lineTo(W - pad.r, y); c.stroke(); c.fillText(fmt(v, dec) + '°', pad.l - 3, y + 3); }
  if (on('u')) { c.textAlign = 'left'; c.fillStyle = '#e8452c'; for (const u of [0, 0.5, 1]) c.fillText(Math.round(u * 100) + ' %', W - pad.r + 3, Yu(u) + 3); }
  // heures : graduations selon le zoom
  const hrs = (b - a) / 3600e3, hs = [1, 2, 3, 6, 12].find(v => v >= hrs / 7) || 12;
  c.textAlign = 'center'; c.fillStyle = '#8b96a3';
  for (let t = Math.ceil(a / 3600e3) * 3600e3; t <= b; t += 3600e3) {
    const d = new Date(t); if (d.getHours() % hs) continue;
    const x = X(t); c.strokeStyle = '#212934'; c.beginPath(); c.moveTo(x, pad.t); c.lineTo(x, H - pad.b); c.stroke();
    c.fillText(d.getHours() ? d.getHours() + ' h' : pacDay(t).slice(0, 3), x, H - 6);
  }
  c.save(); c.beginPath(); c.rect(pad.l, pad.t, pw, ph); c.clip();
  if (on('hc')) for (let m = 0; m < n; m++) if (P.C.price[m] < 1) { c.fillStyle = '#4ea8ff1c'; c.fillRect(X(ts[m] - ANA_STEP), pad.t, X(ts[m]) - X(ts[m] - ANA_STEP) + 0.5, ph); }
  // « maintenant »
  const xn = X(Date.now()); if (xn > pad.l && xn < W - pad.r) { c.strokeStyle = '#8b96a3'; c.setLineDash([2, 3]); c.beginPath(); c.moveTo(xn, pad.t); c.lineTo(xn, H - pad.b); c.stroke(); c.setLineDash([]); }
  if (on('u')) for (let m = 0; m < n; m++) { const u = O.S.u[m]; if (u > 0.005) { const x0 = X(ts[m] - ANA_STEP); c.fillStyle = 'rgba(232,69,44,.3)'; c.fillRect(x0, Yu(u), Math.max(1, X(ts[m]) - x0 - 0.5), Yu(0) - Yu(u)); } }
  const line = (arr, col, w, dash, step) => { c.strokeStyle = col; c.lineWidth = w; c.setLineDash(dash); c.beginPath(); let f = true, py = 0; for (let m = 0; m < n; m++) { const v = arr[m]; if (v !== v) { f = true; continue; } const x = X(ts[m]), y = Y(v); if (f) c.moveTo(X(ts[m] - ANA_STEP), y); else if (step) { c.lineTo(X(ts[m] - ANA_STEP), py); c.lineTo(X(ts[m] - ANA_STEP), y); } c.lineTo(x, y); f = false; py = y; } c.stroke(); c.setLineDash([]); };
  if (on('spB')) line(P.C.spBase, '#8b96a3', 1.5, [5, 4], true);
  if (on('tB')) line(B.K.Tw, '#c9d1d9', 1.5, [], false);
  if (on('spO')) line(O.spR, '#ff8a3d', 2.4, [], true);
  if (on('tO')) line(O.K.Tw, '#4ea8ff', 2.4, [], false);
  c.restore();
  zoomBadge(c, 'pacCv', W, pad);
  // curseur : valeurs à l'instant touché
  if (pacCur == null || pacCur < pad.l || pacCur > W - pad.r) return;
  const t = a + (pacCur - pad.l) / pw * (b - a), m = clamp(Math.ceil((t - ts[0]) / ANA_STEP), 0, n - 1);
  c.strokeStyle = '#e6edf3'; c.lineWidth = 1; c.beginPath(); c.moveTo(pacCur, pad.t); c.lineTo(pacCur, H - pad.b); c.stroke();
  const pts = [['tO', O.K.Tw[m]], ['tB', B.K.Tw[m]], ['spO', O.spR[m]], ['spB', P.C.spBase[m]]];
  for (const [k, v] of pts) if (on(k) && v === v) { c.fillStyle = PAC_PL.find(x => x[0] === k)[1]; c.beginPath(); c.arc(pacCur, Y(v), 3.5, 0, 7); c.fill(); }
  const L = [[null, `${pacDay(ts[m]).slice(0, 3)} ${hhmm(ts[m] - ANA_STEP)}${P.C.price[m] < 1 ? ' · heures creuses' : ''}`],
    ['#ff8a3d', `Consigne conseillée ${fmt(O.spR[m])}°`], ['#8b96a3', `Planning ${fmt(P.C.spBase[m])}°`],
    ['#4ea8ff', `Prévue (conseil) ${fmt(O.K.Tw[m])}°`], ['#c9d1d9', `Prévue (planning) ${fmt(B.K.Tw[m])}°`], ['#e8452c', `Chauffe ${Math.round((O.S.u[m] || 0) * 100)} %`]];
  c.font = '12px system-ui,sans-serif'; c.textAlign = 'left';
  const bw = Math.max(...L.map(([col, s]) => c.measureText(s).width + (col ? 16 : 0))) + 16, bh = 10 + L.length * 17;
  let bx = pacCur + 12; if (bx + bw > W - 4) bx = pacCur - 12 - bw; bx = Math.max(4, bx);
  c.fillStyle = '#0d1117ee'; c.strokeStyle = '#2a323d'; c.beginPath(); c.roundRect(bx, pad.t + 4, bw, bh, 8); c.fill(); c.stroke();
  L.forEach(([col, s], i) => { const y = pad.t + 4 + 17 + i * 17; if (col) { c.fillStyle = col; c.fillRect(bx + 8, y - 9, 8, 8); } c.fillStyle = col ? '#e6edf3' : '#8b96a3'; c.fillText(s, bx + (col ? 22 : 8), y); });
}
{ const setCur = e => { const cv = e.target.closest && e.target.closest('#pacCv');
    if (!cv) { if (e.type === 'pointerdown' && pacCur != null && !e.target.closest('#pacPlLeg')) { pacCur = null; pacDrawPlan(); } return; }
    if (e.pointerType === 'touch' && !e.isPrimary) return; pacCur = e.clientX - cv.getBoundingClientRect().left; pacDrawPlan(); };
  document.addEventListener('pointerdown', setCur); document.addEventListener('pointermove', e => { if (e.target.id === 'pacCv') setCur(e); });
  document.addEventListener('pointerout', e => { if (e.pointerType === 'mouse' && e.target.id === 'pacCv') { pacCur = null; pacDrawPlan(); } });
  document.addEventListener('click', e => { const b = e.target.closest('[data-pacpl]'); if (!b) return; const k = b.dataset.pacpl; pacPlHide.has(k) ? pacPlHide.delete(k) : pacPlHide.add(k); store.set('g5075.pacPlHide', [...pacPlHide]); b.classList.toggle('off', pacPlHide.has(k)); pacDrawPlan(); }); }

// ---------- réglages ----------
function pacSetHtml() {
  const v = k => esc(pac[k] ?? ''), num = (id, k, st, lbl) => `<label>${lbl}<input type="number" id="${id}" data-pk="${k}" step="${st}" value="${v(k)}"></label>`;
  const txt = (id, k, lbl, ph = '') => `<label>${lbl}<input type="text" id="${id}" data-pk="${k}" value="${v(k)}" placeholder="${ph}"></label>`;
  const tim = (id, k, lbl) => `<label>${lbl}<input type="time" id="${id}" data-pk="${k}" value="${pacHmStr(pacHk(k))}"></label>`;
  const days = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
  const real = [...sensors.values()].filter(s => !s.virt);
  const roles = real.map(s => `<label>${esc(dispName(s))}<select data-prole="${esc(s.id)}">${PAC_ROLES.map(([k, l]) => `<option value="${k}"${pacRole(s) === k ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`).join('');
  const conn = pacCred && pacCred.rt;
  return `<div class="panel"><h3>Compte Netatmo</h3>
      ${conn && pac.home ? `<p class="small">Relié : ${esc(pac.homeName)}${pac.roomName ? ', thermostat de la pièce « ' + esc(pac.roomName) + ' »' : ''}${pac.sched ? ', planning « ' + esc(pac.sched.name) + ' »' : ''}.</p>` : ''}
      <p class="small">Sur dev.netatmo.com, ouvrez votre application. Dans « Token generator », cochez read_thermostat (et write_thermostat pour l'étape suivante), cliquez sur « Generate token », puis copiez le « Refresh Token » ci-dessous. Ces identifiants restent sur le téléphone et ne vont pas dans la sauvegarde. Si PAC-Pilote utilise le même jeton, il risque d'être déconnecté.</p>
      <div class="pacF"><label>Client ID<input type="text" id="pacCid" autocomplete="off" value="${esc(pacCred && pacCred.cid || '')}"></label>
      <label>Client Secret<input type="password" id="pacCsec" autocomplete="off" placeholder="${conn ? '(enregistré)' : ''}"></label>
      <label>Refresh Token<input type="password" id="pacRt" autocomplete="off" placeholder="${conn ? '(enregistré)' : ''}"></label></div>
      <div class="row"><button class="btn pri" id="pacConn">Enregistrer et se connecter</button>${conn ? '<button class="btn" data-pacimp>Réimporter l\'historique</button><button class="btn danger" id="pacOff">Déconnecter</button>' : ''}</div>
      <p class="small" id="pacConnSt">${esc(pacSt.err)}</p></div>
    <div class="panel"><h3>Confort</h3><div class="pacF">
      ${num('pacConf', 'conf', 0.5, 'Confort visé en journée (°C)')}${num('pacConfM', 'confM', 0.5, 'Confort du matin (°C)')}${num('pacMinJ', 'minJ', 0.5, 'Minimum en journée')}${num('pacMinN', 'minN', 0.5, 'Minimum la nuit')}${num('pacMax', 'maxT', 0.5, 'Maximum')}${num('pacChN', 'chN', 0.5, 'Chambre la nuit, au moins')}${typeof sxHumF === 'function' ? sxHumF() : ''}
      ${tim('pacLev', 'lev', 'Lever en semaine')}${tim('pacLevWe', 'levWe', 'Lever le week-end')}${tim('pacCou', 'cou', 'Coucher')}</div>
      <p class="small mut" style="margin:6px 0 0">Le confort du matin est visé la nuit et pendant les 2 h qui suivent le lever, puis la température monte en ${PP_LATE} h jusqu'au confort de la journée (le plancher est lent).</p>
      <p class="small" style="margin:8px 0 4px">Quelqu'un à la maison en journée :</p>
      <div class="row">${days.map((d, i) => `<label class="chk" style="margin:0"><input type="checkbox" data-ppres="${i}"${pac.pres[i] ? ' checked' : ''}> ${d}</label>`).join('')}</div>
      <div class="pacF">${tim('pacAwA', 'awayA', 'Absents de')}${tim('pacAwB', 'awayB', 'jusqu\'à')}</div>
      <p class="small" style="margin:8px 0 4px">Absence (vacances) : la maison reste à ${fmt(pac.absT, 0)} °C puis remonte pour votre retour.</p>
      <div class="pacF"><label>Départ<input type="datetime-local" id="pacAbsA" data-pk="absFrom" value="${v('absFrom')}"></label><label>Retour<input type="datetime-local" id="pacAbsB" data-pk="absTo" value="${v('absTo')}"></label>${num('pacAbsT', 'absT', 0.5, 'Pendant l\'absence (°C)')}</div>
      <label class="chk"><input type="checkbox" id="pacAbsV" data-pk="absVol"${pac.absVol !== false ? ' checked' : ''}> Volets fermés pendant l'absence (le soleil n'est pas compté)</label>
      <p class="small mut" style="margin:6px 0 0">Rentré plus tôt ou plus tard ? Corrigez l'heure de retour, même après coup : ces jours ne servent pas à l'apprentissage.</p></div>
    <div class="panel"><h3>Pièces qui comptent</h3><p class="small">Le conseil vise la moyenne de ces pièces, et surveille chacune.</p><div class="pacF">${roles || '<span class="small">Aucune sonde.</span>'}</div></div>
    <div class="panel"><h3>Tarif</h3><div class="pacF">
      ${txt('pacHcW', 'hcW', 'Heures creuses du 1/11 au 31/3', '23:00-07:00')}${txt('pacHcS', 'hcS', 'Heures creuses du 1/4 au 31/10', '02:00-07:00, 10:30-13:30')}${num('pacPHp', 'pHp', 0.0001, 'Prix du kWh en heures pleines (€)')}${num('pacPHc', 'pHc', 0.0001, 'Prix du kWh en heures creuses (€)')}${typeof sxKva === 'function' ? sxKva() : ''}</div></div>
    <div class="panel"><h3>Calcul</h3>
      <label for="pacEco">Économie ← → confort</label><input type="range" id="pacEco" data-pk="eco" min="1" max="5" step="1" value="${pac.eco}" style="width:100%">
      <div class="pacF">${num('pacRb', 'rampBelow', 1, 'Montée douce sous (°C dehors)')}${num('pacRr', 'rampRate', 0.25, 'au plus (°C par heure)')}${num('pacBmin', 'bmin', 0.5, 'Consigne jamais sous')}${num('pacBmax', 'bmax', 0.5, 'ni au-dessus de')}</div></div>`;
}
function renderPacSettings() {
  const el = $('#rgPacBody'); if (!el) return;
  if (el.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName)) return;
  el.innerHTML = pacSetHtml();
}
async function pacConnect() {
  const cid = $('#pacCid').value.trim(), csec = $('#pacCsec').value.trim(), rt = $('#pacRt').value.trim();
  if (!cid || (!csec && !(pacCred && pacCred.csec)) || (!rt && !(pacCred && pacCred.rt))) return toast('Indiquez Client ID, Client Secret et Refresh Token');
  pacCred = { cid, csec: csec || pacCred.csec, rt: rt || pacCred.rt, at: '', exp: 0 }; store.set(PAC_CRED, pacCred);
  $('#pacConnSt').textContent = 'Connexion…';
  try {
    await pacToken(true); await pacDiscover(); await pacStatus(); pacSt.err = '';
    toast('Netatmo relié' + (pac.roomName ? ' : ' + pac.roomName : ''));
    renderPacSettings(); pacImport();
  } catch (e) { pacSt.err = e.message || String(e); $('#pacConnSt').textContent = pacSt.err; }
}

document.addEventListener('click', e => {
  if (e.target.closest('[data-pacgo]')) { openRub('chauffage'); return; }
  if (e.target.closest('[data-pacsync]')) { pacSync(); return; }
  if (e.target.closest('[data-pacimp]')) { if (pac.impDone) { pac.impDone = false; pac.impEnd = 0; pac.impEmpty = 0; savePac(); } goTab('chauffage'); pacImport(); return; }
  if (e.target.closest('[data-pacplan]')) { pacCalc(true); return; }
  if (e.target.closest('#pacConn')) { pacConnect(); return; }
  const go = e.target.closest('#pacSendGo, #pacSendHome');
  if (go) {   // deux touchers : le premier arme, le second envoie
    if (go.dataset.arm && Date.now() - +go.dataset.arm < 6000) { delete go.dataset.arm; pacSend(go.id === 'pacSendGo' ? 'manual' : 'home'); return; }
    const t = $('#pacSendT'), en = $('#pacSendE');
    go.dataset.arm = Date.now(); go.textContent = go.id === 'pacSendGo' ? `Toucher encore : ${fmt(Math.round(+t.value * 2) / 2)} °C jusqu'à ${en.value}` : 'Toucher encore pour revenir au planning';
    setTimeout(() => { if (go.isConnected && go.dataset.arm) { delete go.dataset.arm; go.textContent = go.id === 'pacSendGo' ? 'Appliquer au thermostat' : 'Revenir au planning Netatmo'; } }, 6000);
    return;
  }
  if (e.target.closest('#pacOff')) { pacCred = null; localStorage.removeItem(PAC_CRED); Object.assign(pac, { home: '', room: '', therm: '', relay: '', sched: null, impDone: false, impEnd: 0, lastSync: 0 }); pac.pilot.on = false; savePac(); pacPilotPush(true); pacSt.model = null; pacSt.plan = null; renderPacSettings(); toast('Netatmo déconnecté'); }
});
document.addEventListener('input', e => { if (e.target.id === 'pacSendT') pacSt.sendT = e.target.value; else if (e.target.id === 'pacSendE') pacSt.sendE = e.target.value; });
document.addEventListener('change', e => {
  const t = e.target; if (!t.closest || !t.closest('#rgPacBody')) return;
  if (t.dataset.pk) { const k = t.dataset.pk; pac[k] = t.type === 'checkbox' ? t.checked : t.type === 'number' || t.type === 'range' ? +t.value : t.value; if ((k === 'pHp' || k === 'pHc') && pac.pHp > 0 && pac.pHc > 0) pac.hcRatio = pac.pHc / pac.pHp; if (k === 'minN' || k === 'chN') delete pac.nuit0; if (k.startsWith('abs')) { pacAbsSync(); pacPilotPush(); } }
  else if (t.dataset.ppres != null) pac.pres[+t.dataset.ppres] = t.checked ? 1 : 0;
  else if (t.dataset.prole) pac.roles[t.dataset.prole] = t.value;
  else return;
  savePac(); pacSt.planAt = 0; pacSt.key = '';
});
$('#bSet').addEventListener('click', renderPacSettings);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && pacOn()) { pacLive(); pacPilotPoll().then(() => { pacSt.key = ''; renderPac(); }); } });

bootDone.then(async () => {
  try { if (!DEMO) pacDb = await pacDbOpen(); } catch { log('Netatmo : stockage indisponible'); }
  try { await pacMigrate(); } catch (e) { log('Netatmo : ' + (e.message || e)); }
  await pacLoadMem(); pacSt.ready = true;
  if (pacOn() && !DEMO) { pacSync(); if (!pac.impDone) setTimeout(pacImport, 5000); }
  // pilotage en marche : synchronisation et recalcul aussi appli en arrière-plan, tant qu'Android la laisse tourner
  setInterval(() => { if (document.visibilityState === 'visible' || pac.pilot.on) pacSync(); }, 30 * 60e3);
  setInterval(() => { if (document.visibilityState === 'visible' && curTab === 'chauffage' && pac.pilot.on) pacPilotPoll().then(() => renderPac()); }, 60e3);
  await pacPilotPoll(); pacPilotPush(true);
  setInterval(() => { if (document.visibilityState === 'visible' && curTab === 'chauffage') pacLive(); }, 5 * 60e3);
  setInterval(() => { if (DEMO) { pacSt.mem = pacDemoMem(); } }, 30 * 60e3);
  renderPac();
});
