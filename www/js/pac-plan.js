'use strict';
// ---------- Du modèle au plan : partagé entre l'appli et le calcul appli fermée ----------
// Fonctions pures (ni affichage, ni réseau, ni stockage), préfixe « pp ». L'appli (js/chauffage.js) et la
// page sans affichage du service Android (fond.html + js/fond.js) construisent le même plan avec ce fichier.
// P : réglages « pac » (confort, horaires, tarif, planning Netatmo…).

const PP_STEP = 900e3, PP_HALF = 1800e3;
const PP_FRESH = 8;                     // une sonde compte si elle a une mesure dans les 2 dernières heures
const PP_ABSMIN = 12;                   // absence : jamais de consigne plus basse, même si le réglage le demande
const PP_LATE = 4;                      // après le matin, heures pour passer du confort du matin à celui de la journée

// ---------- horaires, tarif, présence ----------
// heure « 6:30 », « 06h30 », « 6 h 30 », « 6.30 » ou « 6 » → 6,5 ; valeur par défaut si illisible
const ppHm = (s, def = NaN) => {
  const m = /^\s*(\d{1,2})\s*(?:[:hH.,]\s*(\d{1,2})?)?\s*$/.exec(String(s ?? ''));
  if (m) { const h = +m[1], mi = +(m[2] || 0); if (h <= 24 && mi < 60) return h + mi / 60; }
  return def;
};
const PP_HDEF = { lev: 6.5, levWe: 8, cou: 23, awayA: 8, awayB: 17.5 };
const ppHk = (P, k) => ppHm(P[k], PP_HDEF[k]);
const ppHour = ts => { const d = new Date(ts); return d.getHours() + d.getMinutes() / 60; };
const ppWe = ts => [0, 6].includes(new Date(ts).getDay());
const ppLev = (P, ts) => ppHk(P, ppWe(ts) ? 'levWe' : 'lev');
const ppConfM = P => Math.min(P.conf, pcOk(P.confM) ? P.confM : P.conf);
function ppSlots(str) { return String(str || '').split(/[,;]/).map(x => x.split('-').map(v => ppHm(v))).filter(x => x.length === 2 && x.every(v => v === v)); }
function ppIsHc(P, ts) {
  const mo = new Date(ts).getMonth() + 1, h = ppHour(ts), winter = mo >= 11 || mo <= 3;
  return ppSlots(winter ? P.hcW : P.hcS).some(([a, b]) => a > b ? (h >= a || h < b) : (h >= a && h < b));
}
// ---------- absences ----------
// Absence en cours ou prévue (absFrom, absTo) et absences passées (absHist, gardées pour l'apprentissage) :
// { a, b, vol } ; vol = volets fermés, donc pas de soleil dans la maison.
const ppMs = v => v ? new Date(v).getTime() : NaN;
function ppAbs(P) { const a = ppMs(P.absFrom), b = ppMs(P.absTo); return b > a ? { a, b, vol: P.absVol !== false } : null; }
const ppIn = (x, ts) => !!x && ts >= x.a && ts < x.b;
function ppAway(P, ts) { const x = ppAbs(P); return ppIn(x, ts) ? x : (P.absHist || []).find(h => ppIn(h, ts)) || null; }
const ppSun = (P, ts, g) => { const x = ppAway(P, ts); return x && x.vol ? 0 : g; };
// note l'absence dès qu'elle a commencé ; dates effacées ou changées pendant l'absence : elle s'arrête là
function ppAbsNote(P, now) {
  const x = ppAbs(P), H = (P.absHist || []).filter(h => h.b > now - 60 * 86400e3).map(h => ({ ...h }));
  for (const h of H) if (h.b > now && !(x && h.a === x.a)) h.b = now;
  if (x && x.a <= now) { const h = H.find(q => q.a === x.a); if (h) Object.assign(h, x); else H.push(x); }
  return H;
}
function ppOcc(P, ts) {
  const h = ppHour(ts), lev = ppLev(P, ts);
  const abs = ppAbs(P); if (ppIn(abs, ts)) return 'vac';
  if (h < lev || h >= ppHk(P, 'cou')) return 'nuit';
  if (!P.pres[new Date(ts).getDay()] && h >= ppHk(P, 'awayA') && h < ppHk(P, 'awayB')) return 'absent';
  if (h < lev + 2) return 'matin';
  return abs && ts >= abs.b && ts < abs.b + 2 * 3600e3 ? 'retour' : 'jour';
}
// température visée : confort du matin la nuit et 2 h après le lever, puis montée jusqu'au confort de la journée
// (le plancher gagne environ 0,2 °C par heure : un saut net ferait chauffer toute la nuit)
function ppTarget(P, ts) {
  const h = ppHour(ts), lev = ppLev(P, ts), a = ppConfM(P);
  if (h >= ppHk(P, 'cou') || h < lev + 2) return a;
  return a + (P.conf - a) * Math.min(1, (h - lev - 2) / PP_LATE);
}
// consigne du planning Netatmo à l'instant ts (minutes depuis lundi 0 h)
function ppSchedAt(S, ts) {
  if (!S || !S.tt || !S.tt.length) return NaN;
  const d = new Date(ts), mo = ((d.getDay() + 6) % 7) * 1440 + d.getHours() * 60 + d.getMinutes();
  let z = S.tt[S.tt.length - 1][1]; for (const [o, id] of S.tt) { if (o <= mo) z = id; else break; }
  const v = S.zones[z]; return v == null ? NaN : +v;
}

// planning en cours dans la réponse homesdata, pour la pièce du thermostat
function ppParseSched(h, rid, now) {
  const s = (h.schedules || []).find(x => x.selected && (x.type || 'therm') === 'therm'); if (!s) return null;
  const zones = {};
  for (const z of s.zones || []) { const rr = (z.rooms || z.rooms_temp || []).find(r => (r.id || r.room_id) === rid); if (rr) zones[z.id] = rr.therm_setpoint_temperature ?? rr.temp; }
  return { name: s.name || '', zones, tt: (s.timetable || []).map(t => [t.m_offset, t.zone_id]).sort((a, b) => a[0] - b[0]), at: now };
}

// ---------- ce que consomme la PAC selon le froid ----------
// kW en chauffe par tranche de température extérieure (milieux PP_KWT). Valeurs de départ : compteur Linky et
// temps de chauffe Netatmo du 26/11 au 29/12/2026 ; sous 6 °C, l'appoint électrique semble s'ajouter.
const PP_KWT = [1, 3, 5, 7, 9], PP_KW = [2.6, 2.6, 2.3, 1.5, 1.2];
function ppKw(P, te) {
  const K = (P.pow && P.pow.kw) || PP_KW, n = PP_KWT.length;
  if (!(te === te) || te <= PP_KWT[0]) return te === te ? K[0] : K[2];
  if (te >= PP_KWT[n - 1]) return K[n - 1];
  const i = Math.floor((te - PP_KWT[0]) / 2), f = (te - PP_KWT[i]) / 2; return K[i] * (1 - f) + K[i + 1] * f;
}
// net : demi-heures Netatmo { ts, on } ; lk : demi-heures Linky { ts, w } ; teAt(ts) : température extérieure.
// Consommation en chauffe continue moins celle de la maison à la même heure sans chauffe ; de 22 h à 2 h, le
// chauffe-eau brouille tout : ces heures sont écartées. Peu de mesures : on reste près des valeurs de départ.
function ppPowerFit(net, lk, teAt) {
  const W = new Map(lk.map(r => [r.ts, r.w])), med = a => { a.sort((x, y) => x - y); return a[a.length >> 1]; };
  const off = Array.from({ length: 24 }, () => []), on = [];
  for (const r of net) {
    const w = W.get(r.ts), h = new Date(r.ts).getHours(); if (w == null || r.on == null || h >= 22 || h < 2) continue;
    if (r.on < 0.05) off[h].push(w); else if (r.on > 0.9) on.push([w, h, teAt(r.ts + PP_HALF / 2)]);
  }
  const all = off.flat(); if (all.length < 48 || on.length < 24) return null;
  const m0 = med(all), base = off.map(a => a.length >= 5 ? med(a) : m0), S = PP_KW.map(() => [0, 0]);
  for (const [w, h, te] of on) { if (!(te === te)) continue; const i = Math.min(PP_KWT.length - 1, Math.max(0, Math.floor(te / 2))); S[i][0] += Math.max(0, w - base[h]) / 1000; S[i][1]++; }
  const G = S.map(([s, n], i) => ({ v: (s + 10 * PP_KW[i]) / (n + 10), w: n + 10, c: 1 }));
  // plus il fait froid, plus cela consomme : les tranches qui se contredisent sont réunies
  for (let i = 0; i + 1 < G.length;) if (G[i].v < G[i + 1].v) { const [a, b] = G.splice(i, 2), w = a.w + b.w; G.splice(i, 0, { v: (a.v * a.w + b.v * b.w) / w, w, c: a.c + b.c }); i = Math.max(0, i - 1); } else i++;
  return { kw: G.flatMap(x => Array(x.c).fill(Math.round(x.v * 100) / 100)), n: on.length };
}

// ---------- mesures Netatmo ----------
function ppParse(body) {   // réponse getmeasure / getroommeasure → [[secondes, [valeurs]]]
  const out = [];
  if (Array.isArray(body)) for (const b of body) { const st = b.step_time || 1800; (b.value || []).forEach((v, i) => out.push([b.beg_time + i * st, v])); }
  else if (body && typeof body === 'object') for (const [k, v] of Object.entries(body)) out.push([+k, v]);
  return out.sort((a, b) => a[0] - b[0]);
}
// Netatmo date chaque moyenne au MILIEU de sa demi-heure, comptée depuis le début demandé. On enregistre le
// début, ramené à la demi-heure ronde : une seule ligne par demi-heure, quel que soit le moment de la lecture.
const ppSlot = (tsMid, sc = PP_HALF) => Math.round((tsMid - sc / 2) / PP_HALF) * PP_HALF;
function ppNetatmoRows(room, boil, scSec = 1800) {
  const by = new Map(), sc = scSec * 1000;
  for (const [t, v] of ppParse(room)) { const ts = ppSlot(t * 1000, sc); by.set(ts, { ts, sc, tin: v && v[0] != null ? +v[0] : null, sp: v && v[1] != null ? +v[1] : null }); }
  for (const [t, v] of ppParse(boil)) { const ts = ppSlot(t * 1000, sc), o = by.get(ts) || { ts, sc }; o.on = v && v[0] != null ? Math.min(1, Math.max(0, v[0] / scSec)) : null; by.set(ts, o); }
  return [...by.values()];
}
// anciennes lignes (avant le 23/12/2026) : datées au milieu, avec des séries décalées qui se chevauchent
function ppRealign(rows) {
  const best = new Map();
  for (const r of rows) {
    const sc = r.sc || PP_HALF, start = r.ts - sc / 2, ts = Math.round(start / PP_HALF) * PP_HALF, d = Math.abs(start - ts), b = best.get(ts);
    if (!b) { best.set(ts, { d, r: { ...r, ts } }); continue; }
    const [near, far] = d < b.d ? [r, b.r] : [b.r, r], m = { ...far };
    for (const k of Object.keys(near)) if (near[k] != null) m[k] = near[k];
    best.set(ts, { d: Math.min(d, b.d), r: { ...m, ts } });
  }
  return [...best.values()].map(x => x.r).sort((a, b) => a.ts - b.ts);
}
// remplit SP, U, TH (au quart d'heure depuis t0) avec les demi-heures Netatmo puis l'état en direct
function ppFillNetatmo(D, rows, live, now) {
  const { t0, n, SP, U, TH } = D, kOf_ = ts => Math.floor((ts - t0) / PP_STEP);
  for (const r of rows) {
    const a = Math.max(0, kOf_(r.ts)), b = Math.min(n - 1, kOf_(r.ts + (r.sc || PP_HALF) - 1));
    for (let k = a; k <= b; k++) { if (r.sp != null) SP[k] = r.sp; if (r.on != null) U[k] = r.on; if (r.tin != null) TH[k] = r.tin; }
  }
  const kNow = Math.min(n - 1, kOf_(now));
  if (live && now - live.ts < 3 * 3600e3) for (let k = kNow; k > kNow - 8 && k >= 0; k--) {
    if (SP[k] !== SP[k] && live.sp != null) SP[k] = live.sp;
    if (U[k] !== U[k] && live.heat != null) U[k] = live.heat ? 1 : 0;
    if (TH[k] !== TH[k] && live.tin != null && k === kNow) TH[k] = live.tin;
  }
}

// ---------- quelles pièces guident le plan ----------
const ppHas = (T, k0) => { for (let k = k0; k > k0 - PP_FRESH && k >= 0; k--) if (pcOk(T[k])) return true; return false; };
// w : rôle de chaque sonde. On ne garde que celles qui ont une mesure récente. Sans aucune sonde de jour, le
// thermostat les remplace. Sans thermostat non plus : null, aucun plan (jamais de plan « à l'aveugle »).
function ppGuide(M, D, k0, w) {
  const all = pcRoomsAll(D), has = id => { const r = all.find(x => x.id === id); return !!r && ppHas(r.T, k0); };
  const roles = M.rooms.filter(r => r.id !== M.thId && w[r.id] && (w[r.id].jour || w[r.id].nuit)).map(r => r.id);
  const ok = roles.filter(has), g = Object.fromEntries(ok.map(id => [id, w[id]]));
  const miss = roles.filter(id => !ok.includes(id));
  if (ok.some(id => w[id].jour)) return { w: g, by: miss.length ? 'partiel' : 'sondes', miss };
  if (M.thId && M.rooms.some(r => r.id === M.thId) && has(M.thId)) return { w: { ...g, [M.thId]: { jour: 1, nuit: 0 } }, by: 'thermostat', miss };
  return null;
}

// ---------- plan ----------
// I : { P, M, D, k0, fcAt(ts, 't'|'g'), tEnd, live, ours, w, dev, prev }
//  ours : la consigne manuelle en cours vient du pilotage ; elle ne compte pas comme planning
//  dev  : écart permis autour du planning (°C) ; null = conseil libre. Pendant une absence, la consigne peut
//         toujours descendre jusqu'à la température choisie
//  prev : plan précédent, [[début, fin, consigne], …]
function ppBuild(I) {
  const { P, M, D, k0, fcAt: fc, live: L } = I, t0 = D.t0 + (k0 + 0.5) * PP_STEP, steps = Math.min(192, Math.floor((I.tEnd - t0) / PP_STEP));
  if (steps < 24) return { err: 'il faut les prévisions météo (Réglages › Météo)' };
  const G = ppGuide(M, D, k0, I.w);
  if (!G) return { err: 'aucune température récente, ni des sondes ni du thermostat : pas de plan tant qu\'elles manquent' };
  const te = [], g = [], spBase = [], price = [], occ = [], tgt = [], ts = [];
  for (let m = 0; m < steps; m++) {
    const t = t0 + (m + 1) * PP_STEP, a = fc(t, 't'), b = fc(t, 'g'); ts.push(t);
    te.push(a === a ? a : (te[m - 1] ?? 8)); g.push(b === b ? ppSun(P, t, Math.max(0, b)) : 0);
    let sp = ppSchedAt(P.sched, t);
    if (!I.ours && L && L.mode === 'manual' && L.end > t && L.sp != null) sp = L.sp;    // consigne choisie à la main
    if (sp !== sp) { const v = [7, 1].map(d => D.SP[k0 + 1 + m - d * 96]).find(pcOk); sp = v ?? P.conf; }
    spBase.push(sp); price.push(ppIsHc(P, t) ? P.hcRatio : 1); occ.push(ppOcc(P, t)); tgt.push(ppTarget(P, t));
  }
  // blocs : un changement de présence, de tarif, de planning, ou midi / 17 h / 3 h avant le lever
  const cut = [0];
  for (let m = 1; m < steps; m++) {
    const h = ppHour(ts[m]), hp = ppHour(ts[m - 1]);
    if (occ[m] !== occ[m - 1] || price[m] !== price[m - 1] || spBase[m] !== spBase[m - 1] || [12, 17, ppLev(P, ts[m]) - 3].some(c => hp < c && h >= c)) cut.push(m);
  }
  cut.push(steps);
  const blocks = [];
  for (let i = 0; i + 1 < cut.length; i++) { if (blocks.length && cut[i + 1] - cut[i] < 3) blocks[blocks.length - 1].b = cut[i + 1]; else blocks.push({ a: cut[i], b: cut[i + 1] }); }
  // pilotage : le plan est cherché directement dans la marge permise autour du planning
  if (I.dev != null) for (const B of blocks) { const b = pcMean(spBase, B.a, B.b - 1); B.lo = b - I.dev; B.hi = b + I.dev; }
  const absT = Math.max(PP_ABSMIN, Math.round(P.absT * 2) / 2), low = occ.map(o => o === 'vac' ? absT : NaN);
  for (const B of blocks) if (occ.slice(B.a, B.b).every(o => o === 'vac')) B.free = Math.min(absT, B.lo != null ? Math.max(P.bmin, B.lo) : P.bmin);
  // une heure de chauffe par grand froid consomme environ deux fois plus : compté en heures de chauffe par temps doux
  const kw = te.map(t => ppKw(P, t)), km = ppKw(P, 99);
  const prev = I.prev && I.prev.length ? blocks.map(B => {
    let s = 0, c = 0; for (let m = B.a; m < B.b; m++) { const x = I.prev.find(q => ts[m] >= q[0] && ts[m] < q[1]); if (x) { s += x[2]; c++; } }
    return c * 2 >= B.b - B.a ? s / c : NaN;
  }) : null;
  const cfg = { conf: P.conf, minJ: P.minJ, minN: P.minN, maxT: P.maxT, chN: P.chN, absMin: P.minN, vacMin: absT, bmin: P.bmin, bmax: P.bmax, eco: P.eco, rampBelow: P.rampBelow, rampRate: P.rampRate };
  const spNow = L && L.sp != null ? L.sp : D.SP[k0];
  return { ts, by: G.by, miss: G.miss, C: { M, D, k0, steps, te, g, spBase: Float32Array.from(spBase), spNow, price, kw: kw.map(v => v / km), prev, low, occ, tgt, w: G.w, cfg, blocks } };
}
// borne à ±dev du planning ; low : température d'absence, jusqu'où l'on peut toujours descendre
const ppClamp = (v, b, dev, low) => { if (dev == null || !(b === b)) return v; return Math.min(b + dev, Math.max(low === low && low != null ? Math.min(low, b - dev) : b - dev, v)); };
// le plan tel que choisi, bloc par bloc, gardé pour que le suivant n'en change pas sans raison
const ppBlocks = (ts, blocks, vals) => blocks.map((b, i) => [ts[b.a] - PP_STEP / 2, ts[b.b - 1] + PP_STEP / 2, vals[i]]);
// consignes à envoyer : [début, fin, consigne ou null (= planning)], bornées à ±dev du planning
function ppSegments(ts, spR, spBase, dev, low) {
  const sp = Array.from(spR, (v, m) => ppClamp(v, spBase[m], dev, low && low[m]));
  const S = pcPlanSegments(ts.map(t => t + PP_STEP / 2), sp, spBase, PP_STEP);
  // le plan commence au quart d'heure suivant : sans cela, rien ne couvrait l'instant présent et le service
  // renvoyait le thermostat au planning juste après avoir reçu le plan
  if (S.length) S[0][0] -= 4 * PP_STEP;
  return S;
}
const ppFr = (v, d = 1) => v === v && v != null ? v.toFixed(d).replace('.', ',') : '—';
// résumé du plan (notification, journal). O : résultat de pcOptimize ; B : construction (ppBuild)
function ppSum(O, B, dev, now) {
  const C = B.C, b = O.base, dC = b.cost ? (O.best.cost - b.cost) / b.cost * 100 : 0, s = O.best.K.stat;
  let i = B.ts.findIndex(t => t + PP_STEP / 2 > now); if (i < 0) i = 0;
  const v = ppClamp(O.sp[i], C.spBase[i], dev, C.low[i]);
  const low = [s.minDay < 99 ? `${ppFr(s.minDay)} °C en journée` : '', s.minNight < 99 ? `${ppFr(s.minNight)} °C la nuit` : ''].filter(Boolean).join(', ');
  return `Maintenant : ${ppFr(v)} °C (planning ${ppFr(C.spBase[i])} °C). Coût de chauffe ${dC <= 0 ? '−' : '+'}${ppFr(Math.abs(dC), 0)} % sur ${Math.round(B.ts.length / 4)} h${low ? `, au plus bas ${low}` : ''}.${dev != null ? ` Consigne envoyée à ±${dev} °C au plus du planning.` : ''}`;
}
// la consigne manuelle en cours est-elle la dernière envoyée par le pilotage ?
const ppOurs = (live, last) => !!(live && last && last.mode === 'manual' && live.mode === 'manual' && Math.abs(live.sp - last.sp) < 0.05 && Math.abs((live.end || 0) - (last.end || 0)) < 120e3);

// ---------- calcul appli fermée ----------
// L'appli confie au service un « contexte » : réglages, modèle appris, 3 derniers jours de mesures. Le service
// y ajoute ce qu'il a mesuré depuis (sondes, Netatmo, météo) et refait le plan avec les mêmes fonctions.
const PP_CTX_DAYS = 3, PP_CTX_MAX = 7 * 86400e3;
const PP_KEYS = ['conf', 'confM', 'minJ', 'minN', 'maxT', 'chN', 'lev', 'levWe', 'cou', 'pres', 'awayA', 'awayB', 'absFrom', 'absTo', 'absT', 'absVol', 'absHist', 'pow', 'hcW', 'hcS', 'hcRatio', 'eco', 'rampBelow', 'rampRate', 'bmin', 'bmax', 'sched'];
const ppPlain = o => JSON.parse(JSON.stringify(o, (k, v) => ArrayBuffer.isView(v) ? Array.from(v) : v));
function ppContext({ P, M, D, w, dev, url, off, now }) {
  const a = Math.max(0, D.n - PP_CTX_DAYS * 96), cut = X => Array.from(X.subarray(a), v => v === v ? Math.round(v * 1000) / 1000 : null);
  return {
    v: 1, at: now, P: Object.fromEntries(PP_KEYS.map(k => [k, P[k]])), M: ppPlain(M), w, dev, url, off,
    D: { t0: D.t0 + a * PP_STEP, rooms: D.rooms.map(r => ({ id: r.id, T: cut(r.T) })), TH: D.th ? cut(D.th.T) : null, SP: cut(D.SP), U: cut(D.U), Te: cut(D.Te), G: cut(D.G) }
  };
}
// I : { ctx, now, bins: { sonde: [[n° de quart d'heure depuis 1970, somme, nombre]] }, room, boil (réponses Netatmo),
//       prev (plan en cours, bloc par bloc), homes (réponse homesdata, planning relu), roomId, absTo (absence
//       prolongée depuis la notification),
//       live: { ts, tin, sp, mode, end, heat }, last (dernière consigne envoyée), meteo (réponse Open-Meteo) }
function ppBackground(I) {
  const X = I.ctx, now = I.now;
  if (!X || X.v !== 1 || !X.M || !X.M.rooms || !X.M.rooms.length) return { err: 'modèle absent : ouvrez l\'onglet Chauffage' };
  if (now - X.at > PP_CTX_MAX) return { err: 'modèle appris il y a plus de 7 jours : ouvrez l\'appli' };
  const R = { ...X.P };
  if (I.absTo && ppAbs(R)) R.absTo = I.absTo;
  R.absHist = ppAbsNote(R, now);
  if (I.homes) for (const h of I.homes.homes || []) if ((h.rooms || []).some(r => r.id === I.roomId)) R.sched = ppParseSched(h, I.roomId, now) || R.sched;
  const S = X.D, t0 = S.t0, n = Math.floor((now - t0) / PP_STEP) + 1; if (n < 96) return { err: 'horloge du téléphone incohérente' };
  const ext = A => { const o = new Float32Array(n).fill(NaN); (A || []).forEach((v, k) => { if (k < n && v != null) o[k] = v; }); return o; };
  const D = { t0, n, step: PP_STEP, rooms: S.rooms.map(r => ({ id: r.id, T: ext(r.T) })), th: null, SP: ext(S.SP), U: ext(S.U), Te: ext(S.Te), G: ext(S.G), TH: ext(S.TH) };
  D.hourOf = k => ppHour(t0 + (k + 0.5) * PP_STEP);
  for (const r of D.rooms) for (const [q, s, c] of (I.bins && I.bins[r.id]) || []) { const k = q - Math.round(t0 / PP_STEP); if (k >= 0 && k < n && c > 0) r.T[k] = s / c + ((X.off && X.off[r.id]) || 0); }
  // l'état en direct de l'appli occupait les derniers quarts d'heure : les moyennes Netatmo les remplacent
  ppFillNetatmo(D, ppNetatmoRows(I.room, I.boil).filter(r => r.ts + r.sc <= now), I.live, now);
  D.th = D.TH.some(v => v === v) ? { T: D.TH } : null;
  const H = (I.meteo && I.meteo.hourly) || {}, ht = (H.time || []).map(s => s * 1000);
  const at = (ts, key) => {
    const V = key === 't' ? H.temperature_2m : H.shortwave_radiation; if (!V || !ht.length) return NaN;
    const i = Math.floor((ts - ht[0]) / 3600e3); if (i < 0 || i + 1 >= ht.length || V[i] == null || V[i + 1] == null) return NaN;
    return V[i] + (V[i + 1] - V[i]) * (ts - ht[i]) / 3600e3;
  };
  for (let k = 0; k < n; k++) { const ts = t0 + (k + 0.5) * PP_STEP, a = at(ts, 't'), g = at(ts, 'g'); if (a === a) D.Te[k] = a; if (g === g) D.G[k] = ppSun(R, ts, g); }
  let k0 = n - 1; const has = k => D.rooms.some(r => r.T[k] === r.T[k]) || (D.th && D.th.T[k] === D.th.T[k]);
  while (k0 > 0 && !has(k0)) k0--;
  if (now - (t0 + k0 * PP_STEP) > 2 * 3600e3) return { err: 'aucune mesure depuis plus de 2 h' };
  const B = ppBuild({ P: R, M: X.M, D, k0, fcAt: at, tEnd: Math.min(now + 48 * 3600e3, ht.length ? ht[ht.length - 1] : 0), live: I.live, ours: ppOurs(I.live, I.last), w: X.w, dev: X.dev, prev: I.prev });
  if (B.err) return B;
  const O = pcOptimize(B.C);
  return { at: now, src: 'fond', by: B.by, sum: ppSum(O, B, X.dev, now), seg: ppSegments(B.ts, O.best.spR, B.C.spBase, X.dev, B.C.low), pl: ppBlocks(B.ts, B.C.blocks, O.vals) };
}
