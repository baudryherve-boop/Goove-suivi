'use strict';
// ---------- Chauffage : thermostat Netatmo et conseils de consigne (étapes 1 et 2) ----------
// Étape 1 « lire » : connexion au compte Netatmo, import de l'historique (température du thermostat,
// consigne, temps de chauffe), état en direct, consigne et chauffe sous les courbes.
// Étape 2 « conseiller » : modèle par pièce relié à la chauffe (js/pac-calcul.js), plan de consignes
// conseillé pour 48 h, justesse mesurée sur les jours passés. Rien n'est envoyé au thermostat.
//
// Identifiants Netatmo : localStorage « pacNetatmo.cred », volontairement hors de la sauvegarde.
// Mesures Netatmo : IndexedDB « pac-netatmo » (une ligne par demi-heure : tin, sp, on).

const PAC_CRED = 'pacNetatmo.cred', PAC_API = 'https://api.netatmo.com', PAC_SLOT = 1800e3;
const pac = Object.assign({
  home: '', homeName: '', room: '', roomName: '', therm: '', relay: '', sched: null,
  conf: 21, minJ: 20, minN: 19, maxT: 23, chN: 19, lev: '06:30', levWe: '08:00', cou: '23:00',
  pres: [1, 1, 0, 1, 0, 1, 1],           // dimanche … samedi : quelqu'un à la maison en journée
  awayA: '08:00', awayB: '17:30', absFrom: '', absTo: '', absT: 16,
  hcW: '23:00-07:00', hcS: '02:00-07:00, 10:30-13:30', hcRatio: 0.78,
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
    const r = await pacReq('POST', '/oauth2/token', { grant_type: 'refresh_token', refresh_token: pacCred.rt, client_id: pacCred.cid, client_secret: pacCred.csec });
    if (r.status !== 200 || !r.data || !r.data.access_token) {
      const e = r.data && (r.data.error_description || r.data.error);
      throw new Error(`connexion Netatmo refusée (${r.status}${e ? ', ' + e : ''}). Vérifiez Client ID, Client Secret et jeton.`);
    }
    // Netatmo peut donner un nouveau jeton de rafraîchissement : il remplace l'ancien
    pacCred = { ...pacCred, at: r.data.access_token, rt: r.data.refresh_token || pacCred.rt, exp: Date.now() + (r.data.expires_in || 10800) * 1000 };
    store.set(PAC_CRED, pacCred);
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
async function pacDiscover() {
  const d = await pacApi('/api/homesdata', {});
  for (const h of d.body.homes || []) for (const m of h.modules || []) {
    if (m.type !== 'NATherm1') continue;
    const rid = m.room_id || (h.rooms && h.rooms[0] && h.rooms[0].id), room = (h.rooms || []).find(r => r.id === rid);
    Object.assign(pac, { home: h.id, homeName: h.name || '', room: rid, roomName: room ? room.name || '' : '', therm: m.id, relay: m.bridge || '' });
    pac.sched = pacParseSched(h, rid); savePac(); return;
  }
  throw new Error('aucun thermostat Netatmo (NATherm1) trouvé sur ce compte');
}
function pacParseSched(h, rid) {
  const s = (h.schedules || []).find(x => x.selected && (x.type || 'therm') === 'therm'); if (!s) return null;
  const zones = {};
  for (const z of s.zones || []) { const rr = (z.rooms || z.rooms_temp || []).find(r => (r.id || r.room_id) === rid); if (rr) zones[z.id] = rr.therm_setpoint_temperature ?? rr.temp; }
  return { name: s.name || '', zones, tt: (s.timetable || []).map(t => [t.m_offset, t.zone_id]).sort((a, b) => a[0] - b[0]), at: Date.now() };
}
// consigne du planning Netatmo à l'instant ts (minutes depuis lundi 0 h)
function pacSchedAt(ts) {
  const S = pac.sched; if (!S || !S.tt || !S.tt.length) return NaN;
  const d = new Date(ts), mo = ((d.getDay() + 6) % 7) * 1440 + d.getHours() * 60 + d.getMinutes();
  let z = S.tt[S.tt.length - 1][1]; for (const [o, id] of S.tt) { if (o <= mo) z = id; else break; }
  const v = S.zones[z]; return v == null ? NaN : +v;
}
async function pacStatus() {
  const d = await pacApi('/api/homestatus', { home_id: pac.home });
  const H = d.body.home || {}, r = (H.rooms || []).find(x => x.id === pac.room) || {}, m = (H.modules || []).find(x => x.id === pac.therm) || {};
  pacSt.live = { ts: Date.now(), tin: r.therm_measured_temperature, sp: r.therm_setpoint_temperature, mode: r.therm_setpoint_mode || '', end: r.therm_setpoint_end_time ? r.therm_setpoint_end_time * 1000 : 0, heat: m.boiler_status, batt: m.battery_state || '', ant: !!r.anticipating };
  store.set('g5075.pacLive', pacSt.live);
}
function pacParse(body) {   // → [[secondes, [valeurs]]]
  const out = [];
  if (Array.isArray(body)) for (const b of body) { const st = b.step_time || 1800; (b.value || []).forEach((v, i) => out.push([b.beg_time + i * st, v])); }
  else if (body && typeof body === 'object') for (const [k, v] of Object.entries(body)) out.push([+k, v]);
  return out.sort((a, b) => a[0] - b[0]);
}
const pacQ = (b, e, scale) => ({ scale, date_begin: String(Math.floor(b)), date_end: String(Math.floor(e)), limit: '1024', optimize: 'false', real_time: 'false' });
async function pacFetch(b, e, scale) {
  const room = pacParse((await pacApi('/api/getroommeasure', { home_id: pac.home, room_id: pac.room, type: 'temperature,sp_temperature', ...pacQ(b, e, scale) })).body);
  let boil = [];
  if (pac.relay) { try { boil = pacParse((await pacApi('/api/getmeasure', { device_id: pac.relay, module_id: pac.therm, type: 'sum_boiler_on', ...pacQ(b, e, scale) })).body); } catch (err) { log('Netatmo, temps de chauffe : ' + (err.message || err)); } }
  const sc = scale === '1hour' ? 3600 : 1800, by = new Map();
  for (const [t, v] of room) by.set(t, { ts: t * 1000, sc: sc * 1000, tin: v && v[0] != null ? +v[0] : null, sp: v && v[1] != null ? +v[1] : null });
  for (const [t, v] of boil) { const o = by.get(t) || { ts: t * 1000, sc: sc * 1000 }; o.on = v && v[0] != null ? Math.min(1, Math.max(0, v[0] / sc)) : null; by.set(t, o); }
  return [...by.values()];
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
async function pacLoadMem() {
  if (DEMO) { pacSt.mem = pacDemoMem(); return; }
  pacSt.mem = await pacRange(Date.now() - 40 * 86400e3, Date.now() + 86400e3);
}

// ---------- synchronisation ----------
async function pacSync() {
  if (DEMO || !pacOn() || pacSt.busy) return;
  pacSt.busy = 'sync';
  try {
    const now = Date.now() / 1000, from = Math.max(now - 20 * 86400, (pac.lastSync || now * 1000 - 2 * 86400e3) / 1000 - 3 * 3600);
    await pacPut(await pacFetch(from, now, '30min'));
    pac.lastSync = Date.now(); savePac();
    await pacStatus(); pacSt.err = '';
    await pacLoadMem(); pacSt.modelAt = 0; pacSt.planAt = 0;
  } catch (e) { pacSt.err = e.message || String(e); log('Netatmo : ' + pacSt.err); }
  finally { pacSt.busy = ''; pacSt.key = ''; renderPac(); }
}
async function pacLive() {
  if (DEMO || !pacOn() || pacSt.busy) return;
  try { await pacStatus(); pacSt.err = ''; } catch (e) { pacSt.err = e.message || String(e); }
  pacSt.key = ''; renderPac();
}
// import de tout l'historique, à reculons par paquets de 1024 demi-heures ; reprend où il en était
async function pacImport() {
  if (DEMO || !pacOn() || pacSt.busy) return;
  pacSt.busy = 'import'; const now = Date.now() / 1000, span = 1024 * 1800, oldest = now - 4 * 365 * 86400;
  let end = pac.impEnd && !pac.impDone ? pac.impEnd : now, empty = pac.impDone ? 0 : pac.impEmpty || 0, got = 0;
  try {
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
const pacHm = s => { const m = /^(\d{1,2})[:h](\d{2})/.exec(String(s || '').trim()); return m ? +m[1] + +m[2] / 60 : NaN; };
const pacHour = ts => { const d = new Date(ts); return d.getHours() + d.getMinutes() / 60; };
function pacSlots(str) { return String(str || '').split(/[,;]/).map(x => x.split('-').map(pacHm)).filter(x => x.length === 2 && x.every(v => v === v)); }
function pacIsHc(ts) {
  const d = new Date(ts), mo = d.getMonth() + 1, h = pacHour(ts), winter = mo >= 11 || mo <= 3;
  return pacSlots(winter ? pac.hcW : pac.hcS).some(([a, b]) => a > b ? (h >= a || h < b) : (h >= a && h < b));
}
function pacOcc(ts) {
  const d = new Date(ts), h = pacHour(ts), dow = d.getDay(), we = dow === 0 || dow === 6;
  if (pac.absFrom && pac.absTo) { const a = new Date(pac.absFrom).getTime(), b = new Date(pac.absTo).getTime(); if (ts >= a && ts < b) return 'vac'; }
  const lev = pacHm(we ? pac.levWe : pac.lev), cou = pacHm(pac.cou);
  if (h < lev || h >= cou) return 'nuit';
  if (!pac.pres[dow] && h >= pacHm(pac.awayA) && h < pacHm(pac.awayB)) return 'absent';
  return h < lev + 2 ? 'matin' : 'jour';
}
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
  for (const r of pacSt.mem) {
    const sc = r.sc || PAC_SLOT, a = Math.max(0, kOf(r.ts)), b = Math.min(n - 1, kOf(r.ts + sc - 1));
    for (let k = a; k <= b; k++) { if (r.sp != null) SP[k] = r.sp; if (r.on != null) U[k] = r.on; if (r.tin != null) TH[k] = r.tin; }
  }
  // depuis la dernière demi-heure connue : état en direct
  const L = pacSt.live, kNow = Math.min(n - 1, kOf(Date.now()));
  if (L && Date.now() - L.ts < 3 * 3600e3) for (let k = kNow; k > kNow - 8 && k >= 0; k--) {
    if (SP[k] !== SP[k] && L.sp != null) SP[k] = L.sp;
    if (U[k] !== U[k] && L.heat != null) U[k] = L.heat ? 1 : 0;
    if (TH[k] !== TH[k] && L.tin != null && k === kNow) TH[k] = L.tin;
  }
  const E = extB();
  const R = rooms().map(r => ({ id: r.id, name: r.name, color: r.color, T: r.b.T }));
  return { t0: bins.t0, n, step: ANA_STEP, rooms: R, th: TH.some(v => v === v) ? { T: TH } : null, SP, U, Te: E ? E.T : mk(), G: E ? E.G : mk(), hourOf: k => pacHour(tsOf(k)) };
}
function pacLastK(D) {
  let k = Math.min(D.n - 1, kOf(Date.now()));
  const has = k => D.rooms.some(r => r.T[k] === r.T[k]) || (D.th && D.th.T[k] === D.th.T[k]);
  while (k > 0 && !has(k)) k--;
  return k;
}
// apprentissage (chaque jour, ou après un import) et test sur les 7 derniers jours, non vus
function pacCalc(force) {
  if (pacSt.calcBusy || !pacOn() || !bins) return;
  if (!force && pacSt.model && Date.now() - pacSt.modelAt < 6 * 3600e3 && pacSt.modelBins === binsAt) return;
  const D = pacData(); if (!D || !D.U.some(v => v === v)) { pacSt.model = null; return; }
  pacSt.calcBusy = true;
  setTimeout(() => {
    try {
      const kNow = pacLastK(D), kT = kNow - 7 * 96;
      let test = null;
      const firstData = D.U.findIndex(v => v === v), days = (kNow - firstData) / 96;
      if (days >= 12) { const M0 = pcCalibrate(D, 0, kT); if (M0.rooms.length) test = { ...pcBacktest(M0, D, kT, kNow), unseen: true, M: M0 }; }
      const M = pcCalibrate(D, 0, kNow + 1);
      if (!test && M.rooms.length) test = { ...pcBacktest(M, D, Math.max(firstData + 96, kNow - 7 * 96), kNow), unseen: false, M };
      pacSt.model = M.rooms.length ? M : null; pacSt.test = test; pacSt.days = days;
      pacSt.modelAt = Date.now(); pacSt.modelBins = binsAt; pacSt.planAt = 0; pacSt.err = pacSt.model ? pacSt.err : pacSt.err;
    } catch (e) { pacSt.err = 'calcul : ' + (e.message || e); log('Chauffage : ' + (e.stack || e)); }
    pacSt.calcBusy = false; pacSt.key = ''; renderPac(); pacPlanCalc();
  }, 30);
}
// le plan conseillé pour les prochaines heures (48 h au plus, autant que la météo prévue)
function pacPlanCalc(force) {
  const M = pacSt.model; if (!M || !bins) return;
  if (!force && pacSt.plan && Date.now() - pacSt.planAt < 30 * 60e3) return;
  const D = pacData(), k0 = pacLastK(D), t0 = tsOf(k0), fc = (typeof meteo !== 'undefined' && meteo && meteo.fc) || [];
  const tEnd = fc.length ? fc[fc.length - 1].ts : t0, steps = Math.min(192, Math.floor((tEnd - t0) / ANA_STEP));
  if (steps < 24) { pacSt.plan = null; pacSt.planErr = 'il faut les prévisions météo (Réglages › Météo)'; return; }
  const te = [], g = [], spBase = [], price = [], occ = [], ts = [];
  const L = pacSt.live;
  for (let m = 0; m < steps; m++) {
    const t = t0 + (m + 1) * ANA_STEP; ts.push(t);
    const a = fcAt(t, 't'), b = fcAt(t, 'g'); te.push(a === a ? a : (te[m - 1] ?? 8)); g.push(b === b ? Math.max(0, b) : 0);
    let sp = pacSchedAt(t);
    if (L && L.mode === 'manual' && L.end > t && L.sp != null) sp = L.sp;           // consigne manuelle en cours
    if (sp !== sp) { const k7 = kOf(t - 7 * 86400e3), k1 = kOf(t - 86400e3); sp = D.SP[k7] === D.SP[k7] ? D.SP[k7] : D.SP[k1] === D.SP[k1] ? D.SP[k1] : pac.conf; }
    spBase.push(sp); price.push(pacIsHc(t) ? pac.hcRatio : 1); occ.push(pacOcc(t));
  }
  // blocs : un changement de présence, de tarif, ou midi / 17 h / 3 h avant le lever
  const cut = [0];
  for (let m = 1; m < steps; m++) {
    const h = pacHour(ts[m]), hp = pacHour(ts[m - 1]), we = [0, 6].includes(new Date(ts[m]).getDay()), pre = pacHm(we ? pac.levWe : pac.lev) - 3;
    if (occ[m] !== occ[m - 1] || price[m] !== price[m - 1] || spBase[m] !== spBase[m - 1] || [12, 17, pre].some(c => hp < c && h >= c)) cut.push(m);
  }
  cut.push(steps);
  const blocks = []; for (let i = 0; i + 1 < cut.length; i++) { if (blocks.length && cut[i + 1] - cut[i] < 3) blocks[blocks.length - 1].b = cut[i + 1]; else blocks.push({ a: cut[i], b: cut[i + 1] }); }
  const cfg = { conf: pac.conf, minJ: pac.minJ, minN: pac.minN, maxT: pac.maxT, chN: pac.chN, absMin: pac.minN, vacMin: pac.absT, bmin: pac.bmin, bmax: pac.bmax, eco: pac.eco, rampBelow: pac.rampBelow, rampRate: pac.rampRate };
  const spNow = L && L.sp != null ? L.sp : D.SP[k0];
  const C = { M, D, k0, steps, te, g, spBase: Float32Array.from(spBase), spNow, price, occ, w: pacWeights(M), cfg, blocks };
  try {
    const O = pcOptimize(C);
    pacSt.plan = { ...O, C, ts, at: Date.now() }; pacSt.planAt = Date.now(); pacSt.planErr = '';
    pacSnapshot();
  } catch (e) { pacSt.plan = null; pacSt.planErr = e.message || String(e); log('Chauffage, plan : ' + (e.stack || e)); }
  pacSt.key = ''; renderPac();
}
// bilan : la prévision de la nuit faite le soir (planning actuel) est gardée, puis comparée au matin
const PAC_SNAP = 'g5075.pacNight';
function pacSnapshot() {
  const P = pacSt.plan; if (!P) return;
  const h = pacHour(Date.now()), today = new Date().toDateString(), S = store.get(PAC_SNAP, null);
  if (h < 19 || h >= 23 || (S && S.day === today)) return;
  const T = {}; for (const r of P.C.M.rooms) T[r.id] = Array.from(P.base.S.T[r.id].slice(0, 56), v => Math.round(v * 100) / 100);
  store.set(PAC_SNAP, { day: today, t0: P.ts[0], T, E: Math.round(P.base.E * 100) / 100 });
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
  const mine = R.map(r => T.rooms[r.id] && T.rooms[r.id].mae24).filter(v => v === v);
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
    const f = P.base.S.T[r.id]; if (!f) continue;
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
  return pacSt.prevUsed ? `<p class="small"><b>Prévision reliée à la PAC</b> : elle tient compte de la consigne Netatmo et du temps de chauffe réel. Erreur moyenne à 24 h sur les 7 derniers jours : ${fmt(me, 2)} °C, contre ${fmt(old, 2)} °C pour la méthode par heure.</p>`
    : `<p class="small">La prévision reliée à la PAC (${fmt(me, 2)} °C d'erreur à 24 h) ne fait pas encore mieux que la méthode par heure (${fmt(old, 2)} °C) : elle prendra le relais quand elle aura assez appris.</p>`;
}

// ---------- consigne et chauffe sous les courbes ----------
function pacChartStrip(t0, t1, pad) {
  const cv = $('#pacStrip'); if (!cv) return;
  const show = pacOn() && pacSt.mem.length && t1 - t0 <= 40 * 86400e3;
  cv.hidden = !show; if (!show) return;
  const { c, W, H } = fitCanvas(cv), pw = W - pad.l - pad.r, X = t => pad.l + (t - t0) / (t1 - t0) * pw;
  const recs = pacSt.mem.filter(r => r.ts + (r.sc || PAC_SLOT) > t0 && r.ts < t1);
  const sps = recs.map(r => r.sp).filter(v => v != null && v > 8);
  let lo = Math.min(18, ...sps) - 0.5, hi = Math.max(22, ...sps) + 0.5; const Y = v => 4 + (1 - (v - lo) / (hi - lo)) * (H - 16);
  c.font = '10px system-ui,sans-serif'; c.fillStyle = '#8b96a3'; c.textAlign = 'right';
  c.fillText('chauffe', pad.l - 4, H - 4); c.fillText(fmt(hi - 0.5, 0) + '°', pad.l - 4, 10);
  for (const r of recs) { if (r.on == null) continue; const x = X(r.ts), w = Math.max(1, X(r.ts + (r.sc || PAC_SLOT)) - x); c.fillStyle = `rgba(232,69,44,${0.15 + 0.6 * r.on})`; c.fillRect(x, H - 10 - r.on * 10, w, r.on * 10); }
  c.strokeStyle = '#ff8a3d'; c.lineWidth = 1.6; c.beginPath(); let prev = null;
  for (const r of recs) { if (r.sp == null) { prev = null; continue; } const x = X(r.ts), y = Y(r.sp); if (prev == null) c.moveTo(x, y); else { c.lineTo(x, prev); c.lineTo(x, y); } c.lineTo(X(r.ts + (r.sc || PAC_SLOT)), y); prev = y; }
  c.stroke();
  c.textAlign = 'left'; c.fillStyle = '#ff8a3d'; c.fillText('consigne Netatmo', pad.l + 4, 10);
}

// ---------- onglet Chauffage ----------
const pacH = h => { const H = Math.floor(h), m = Math.round((h - H) * 60); return `${H} h${m ? String(m).padStart(2, '0') : ''}`; };
const pacDur = h => h >= 1 ? `${Math.floor(h)} h ${String(Math.round((h % 1) * 60)).padStart(2, '0')}` : `${Math.round(h * 60)} min`;
const pacDay = ts => new Date(ts).toLocaleDateString('fr-FR', { weekday: 'long' });
function pacNowHtml() {
  if (!pacOn()) return `<section class="panel"><h2>Relier le thermostat Netatmo</h2><p class="small">L'appli lit la consigne, la température du thermostat et le temps de chauffe de la PAC, puis vous conseille des consignes plus économiques en tenant compte des sondes et de la météo. Rien n'est envoyé au thermostat à cette étape.</p><button class="btn pri" data-pacgo>Relier Netatmo</button></section>`;
  const L = pacSt.live, imp = pacSt.imp;
  const mode = L ? ({ schedule: 'planning', manual: 'manuel' + (L.end ? ' jusqu\'à ' + hhmm(L.end) : ''), away: 'absent', hg: 'hors-gel', off: 'arrêt', max: 'maximum' }[L.mode] || L.mode) : '';
  return `<section class="panel"><div class="tools" style="margin:0"><h2 style="margin:0">Thermostat${pac.roomName ? ' · ' + esc(pac.roomName) : ''}</h2><button class="btn" data-pacsync ${pacSt.busy ? 'disabled' : ''}>${pacSt.busy === 'sync' ? 'Mise à jour…' : 'Actualiser'}</button></div>
    ${L ? `<div class="pacKv"><div><b>${fmt(L.tin)} °C</b><span>mesuré</span></div><div><b>${fmt(L.sp)} °C</b><span>consigne (${esc(mode)})</span></div><div><b style="color:${L.heat ? '#ff8a3d' : 'var(--mut)'}">${L.heat == null ? '—' : L.heat ? 'chauffe' : 'à l\'arrêt'}</b><span>PAC</span></div></div>
    <p class="small" style="margin:6px 0 0">Mis à jour ${ageStr(L.ts)}${DEMO ? ' · démonstration' : ''}${L.batt && L.batt !== 'full' && L.batt !== 'high' ? ` · pile du thermostat : ${esc(L.batt)}` : ''}</p>` : '<p class="small">Pas encore de mesure.</p>'}
    ${imp ? `<div class="pacBar"><i style="width:${Math.round(imp.done * 100)}%"></i></div><p class="small">Import de l'historique : ${new Date(imp.end * 1000).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })}…</p>` : ''}
    ${!DEMO && !pac.impDone && !imp ? `<p class="small">L'historique n'est pas encore importé : <button class="btn" data-pacimp>Importer l'historique Netatmo</button></p>` : ''}
    ${pacSt.err ? `<p class="small" style="color:var(--warn)">${esc(pacSt.err)}</p>` : ''}</section>`;
}
function pacPlanHtml() {
  const P = pacSt.plan, M = pacSt.model;
  if (!M) return `<section class="panel"><h2>Conseil pour les prochaines heures</h2><p class="small">${pacSt.calcBusy ? 'Apprentissage en cours…' : 'Il faut au moins un jour de mesures des sondes, de la météo et du temps de chauffe Netatmo pour apprendre comment la maison réagit.'}</p></section>`;
  if (!P) return `<section class="panel"><h2>Conseil pour les prochaines heures</h2><p class="small">${esc(pacSt.planErr || 'Calcul en cours…')}</p></section>`;
  const B = P.base, O = P.best, dE = B.E ? (O.E - B.E) / B.E * 100 : 0, dC = B.cost ? (O.cost - B.cost) / B.cost * 100 : 0;
  const h = P.ts.length * 0.25, st = O.K.stat, sb = B.K.stat;
  const rows = P.C.blocks.map((b, i) => {
    const a = P.ts[b.a] - ANA_STEP / 2, e = P.ts[b.b - 1] + ANA_STEP / 2, base = pcMean(P.C.spBase, b.a, b.b - 1), v = P.vals[i], o = P.C.occ[b.a];
    const lab = { nuit: 'nuit', matin: 'lever', jour: 'journée', absent: 'absents', vac: 'absence' }[o];
    return `<tr><td>${pacDay(a).slice(0, 3)} ${hhmm(a)} – ${hhmm(e)}</td><td class="mut">${lab}${P.C.price[b.a] < 1 ? ' · HC' : ''}</td><td>${fmt(base)}°</td><td><b style="color:${v > base + 0.01 ? '#ff8a3d' : v < base - 0.01 ? 'var(--acc)' : 'inherit'}">${fmt(v)}°</b></td></tr>`;
  }).join('');
  const kpi = (v, lbl) => `<div><b>${v}</b><span>${lbl}</span></div>`;
  return `<section class="panel" id="pacPlanP"><div class="tools" style="margin:0"><h2 style="margin:0">Conseil pour les ${Math.round(h)} prochaines heures</h2><button class="btn" data-pacplan>Recalculer</button></div>
    <div class="pacKv">${kpi((dC <= 0 ? '−' : '+') + fmt(Math.abs(dC), 0) + ' %', 'coût de chauffe')}${kpi(pacDur(O.E), `de chauffe (planning : ${pacDur(B.E)})`)}${kpi(st.minDay < 99 ? fmt(st.minDay) + '°' : '—', 'au plus bas en journée')}${kpi(st.minNight < 99 ? fmt(st.minNight) + '°' : '—', 'au plus bas la nuit')}</div>
    <canvas id="pacCv" class="anaCv" style="height:230px"></canvas>
    <p class="small">Orange : consigne conseillée et température prévue avec elle. Gris : le planning Netatmo actuel et la température prévue avec lui. Bandes bleues : heures creuses. Barres : part du temps où la PAC chaufferait (conseil).</p>
    ${Math.abs(dC) < 1 && Math.abs(dE) < 2 ? '<p class="small"><b>Le planning actuel est déjà bon</b> pour ces heures : le conseil n\'y change presque rien.</p>' : ''}
    ${sb.below > 0.2 && st.below < sb.below ? `<p class="small">Avec le planning actuel, la maison passerait ${pacDur(sb.below)} sous ${fmt(pac.minJ)} °C en journée ; le conseil l'évite.</p>` : ''}
    <div class="tblwrap"><table><tr><th>Plage</th><th></th><th>Planning</th><th>Conseil</th></tr>${rows}</table></div>
    <p class="small mut">Rien n'est envoyé au thermostat : l'envoi automatique arrivera à l'étape suivante. ${M.thermo ? '' : 'Le comportement du thermostat n\'est pas encore appris (valeurs de PAC-Pilote en attendant). '}Calcul ${ageStr(P.at)}.</p></section>`;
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
    <p class="small">Erreur moyenne des prévisions relancées toutes les 6 h sur les 7 derniers jours${T.unseen ? ', <b>jours que le modèle n\'avait pas vus</b>' : ' (le modèle a appris sur ces mêmes jours : le test est flatteur)'}, avec la consigne et la météo réelles. « Réf. » : l'erreur si l'on supposait que la température reste la même. Dernière colonne : ce que gagne la pièce après une heure de chauffe, et au bout de combien de temps (le plancher met du temps).</p>
    ${N ? `<h3>Bilan de la nuit</h3><p class="small">Prévision faite hier soir avec le planning, comparée à la nuit réelle : ${N.rows.map(r => `${esc(nm(r.id))} ${fmt(r.mae, 2)}° d'écart, ${fmt(r.lo)}° au plus bas`).join(' · ')}.</p>` : ''}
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
  const key = [pacOn(), pacSt.busy, pacSt.err, pacSt.imp && Math.round(pacSt.imp.done * 100), L && L.ts, pacSt.modelAt, P && P.at, pacSt.calcBusy, pacSt.planErr, Math.floor(Date.now() / 60e3), root.clientWidth].join('|');
  if (key === pacSt.key) return; pacSt.key = key;
  root.innerHTML = pacNowHtml() + (pacOn() ? pacPlanHtml() + pacTestHtml() + pacPlaceHtml() : '');
  pacDrawPlan();
}
function pacDrawPlan() {
  const cv = $('#pacCv'), P = pacSt.plan; if (!cv || !P) return;
  const { c, W, H } = fitCanvas(cv), pad = { l: 34, r: 8, t: 8, b: 34 }, ts = P.ts, n = ts.length, a = ts[0] - ANA_STEP, b = ts[n - 1];
  const X = t => pad.l + (t - a) / (b - a) * (W - pad.l - pad.r), O = P.best, B = P.base, hb = 18;
  const vals = [...O.K.Tw, ...B.K.Tw, ...O.spR, ...P.C.spBase].filter(v => v === v);
  let lo = Math.floor(Math.min(...vals) - 0.5), hi = Math.ceil(Math.max(...vals) + 0.5);
  const Y = v => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b - hb);
  c.font = '10px system-ui,sans-serif';
  for (let m = 0; m < n; m++) if (P.C.price[m] < 1) { c.fillStyle = '#4ea8ff22'; c.fillRect(X(ts[m] - ANA_STEP), pad.t, X(ts[m]) - X(ts[m] - ANA_STEP) + 0.5, H - pad.t - pad.b); }
  c.strokeStyle = '#2a323d'; c.fillStyle = '#8b96a3'; c.textAlign = 'right';
  for (let v = lo; v <= hi; v++) { c.beginPath(); c.moveTo(pad.l, Y(v)); c.lineTo(W - pad.r, Y(v)); c.stroke(); c.fillText(v + '°', pad.l - 3, Y(v) + 3); }
  c.textAlign = 'center';
  for (let t = Math.ceil(a / 21600e3) * 21600e3; t <= b; t += 21600e3) { const d = new Date(t); if (d.getHours() % 6) continue; c.fillText(d.getHours() ? d.getHours() + ' h' : pacDay(t).slice(0, 3), X(t), H - 4); }
  const yb = H - pad.b; for (let m = 0; m < n; m++) { const u = O.S.u[m]; if (u > 0.01) { c.fillStyle = `rgba(255,138,61,${0.25 + 0.5 * u})`; c.fillRect(X(ts[m] - ANA_STEP), yb - u * hb + 2, Math.max(1, X(ts[m]) - X(ts[m] - ANA_STEP)), u * hb); } }
  const line = (arr, col, w, dash, step) => { c.strokeStyle = col; c.lineWidth = w; c.setLineDash(dash); c.beginPath(); let f = true, py = 0; for (let m = 0; m < n; m++) { const v = arr[m]; if (v !== v) { f = true; continue; } const x = X(ts[m]), y = Y(v); if (f) c.moveTo(X(ts[m] - ANA_STEP), y); else if (step) { c.lineTo(X(ts[m] - ANA_STEP), py); c.lineTo(X(ts[m] - ANA_STEP), y); } c.lineTo(x, y); f = false; py = y; } c.stroke(); c.setLineDash([]); };
  line(P.C.spBase, '#8b96a3', 1.5, [5, 4], true);
  line(B.K.Tw, '#8b96a3', 1.5, [], false);
  line(O.spR, '#ff8a3d', 2, [], true);
  line(O.K.Tw, '#4ea8ff', 2.2, [], false);
}

// ---------- réglages ----------
function pacSetHtml() {
  const v = k => esc(pac[k] ?? ''), num = (id, k, st, lbl) => `<label>${lbl}<input type="number" id="${id}" data-pk="${k}" step="${st}" value="${v(k)}"></label>`;
  const txt = (id, k, lbl, ph = '') => `<label>${lbl}<input type="text" id="${id}" data-pk="${k}" value="${v(k)}" placeholder="${ph}"></label>`;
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
      ${num('pacConf', 'conf', 0.5, 'Confort visé en journée (°C)')}${num('pacMinJ', 'minJ', 0.5, 'Minimum en journée')}${num('pacMinN', 'minN', 0.5, 'Minimum la nuit')}${num('pacMax', 'maxT', 0.5, 'Maximum')}${num('pacChN', 'chN', 0.5, 'Chambre la nuit, au moins')}
      ${txt('pacLev', 'lev', 'Lever en semaine', '06:30')}${txt('pacLevWe', 'levWe', 'Lever le week-end', '08:00')}${txt('pacCou', 'cou', 'Coucher', '23:00')}</div>
      <p class="small" style="margin:8px 0 4px">Quelqu'un à la maison en journée :</p>
      <div class="row">${days.map((d, i) => `<label class="chk" style="margin:0"><input type="checkbox" data-ppres="${i}"${pac.pres[i] ? ' checked' : ''}> ${d}</label>`).join('')}</div>
      <div class="pacF">${txt('pacAwA', 'awayA', 'Absents de', '08:00')}${txt('pacAwB', 'awayB', 'jusqu\'à', '17:30')}</div>
      <p class="small" style="margin:8px 0 4px">Absence (vacances) : la maison reste à ${fmt(pac.absT, 0)} °C puis remonte pour votre retour.</p>
      <div class="pacF"><label>Départ<input type="datetime-local" id="pacAbsA" data-pk="absFrom" value="${v('absFrom')}"></label><label>Retour<input type="datetime-local" id="pacAbsB" data-pk="absTo" value="${v('absTo')}"></label>${num('pacAbsT', 'absT', 0.5, 'Pendant l\'absence (°C)')}</div></div>
    <div class="panel"><h3>Pièces qui comptent</h3><p class="small">Le conseil vise la moyenne de ces pièces, et surveille chacune.</p><div class="pacF">${roles || '<span class="small">Aucune sonde.</span>'}</div></div>
    <div class="panel"><h3>Tarif</h3><div class="pacF">
      ${txt('pacHcW', 'hcW', 'Heures creuses du 1/11 au 31/3', '23:00-07:00')}${txt('pacHcS', 'hcS', 'Heures creuses du 1/4 au 31/10', '02:00-07:00, 10:30-13:30')}${num('pacHcR', 'hcRatio', 0.01, 'Prix HC ÷ prix HP')}</div></div>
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
  if (e.target.closest('#pacOff')) { pacCred = null; localStorage.removeItem(PAC_CRED); Object.assign(pac, { home: '', room: '', therm: '', relay: '', sched: null, impDone: false, impEnd: 0, lastSync: 0 }); savePac(); pacSt.model = null; pacSt.plan = null; renderPacSettings(); toast('Netatmo déconnecté'); }
});
document.addEventListener('change', e => {
  const t = e.target; if (!t.closest || !t.closest('#rgPacBody')) return;
  if (t.dataset.pk) { const k = t.dataset.pk; pac[k] = t.type === 'number' || t.type === 'range' ? +t.value : t.value; }
  else if (t.dataset.ppres != null) pac.pres[+t.dataset.ppres] = t.checked ? 1 : 0;
  else if (t.dataset.prole) pac.roles[t.dataset.prole] = t.value;
  else return;
  savePac(); pacSt.planAt = 0; pacSt.key = '';
});
$('#bSet').addEventListener('click', renderPacSettings);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && pacOn()) pacLive(); });

bootDone.then(async () => {
  try { if (!DEMO) pacDb = await pacDbOpen(); } catch { log('Netatmo : stockage indisponible'); }
  await pacLoadMem();
  if (pacOn() && !DEMO) { pacSync(); if (!pac.impDone) setTimeout(pacImport, 5000); }
  setInterval(() => { if (document.visibilityState === 'visible') pacSync(); }, 30 * 60e3);
  setInterval(() => { if (document.visibilityState === 'visible' && curTab === 'chauffage') pacLive(); }, 5 * 60e3);
  setInterval(() => { if (DEMO) { pacSt.mem = pacDemoMem(); } }, 30 * 60e3);
  renderPac();
});
