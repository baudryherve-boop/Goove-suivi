'use strict';
// ---------- Pilotage de la PAC : le calcul (sans affichage, sans réseau) ----------
// Repris de PAC-Pilote et amélioré avec les sondes :
//  · un modèle par pièce relié à la chauffe réelle (temps de chauffe Netatmo), avec un retard
//    en plusieurs étages pour le plancher chauffant, l'échange entre pièces, le soleil et les
//    habitudes de chaque tranche de 3 h ;
//  · un modèle du thermostat : quelle part du temps il fait chauffer selon l'écart consigne − mesure ;
//  · une recherche du plan de consignes le moins cher qui reste dans les limites de confort,
//    pièce par pièce, même avec deux fois moins de soleil que prévu.
// Pas de 15 min, aligné sur les moyennes au quart d'heure (bins) de l'appli.
// Tout est en fonctions pures, testables hors de l'appli (node).

const PC_DT = 0.25;                     // pas en heures
const PC_LAGS = [[0, 0], [-4, -1], [-12, -5], [-28, -13], [-60, -29]];   // chauffe : pendant, 1 h avant, 1 à 3 h, 3 à 7 h, 7 à 15 h
const PC_HIST = 60;                    // quarts d'heure de chauffe passée utiles (15 h)
const PC_NB = 8;                        // habitudes : 8 tranches de 3 h
const PC_NF = 3 + PC_LAGS.length + PC_NB;

const pcOk = v => v === v && v != null;
function pcSolve(A, b) {             // élimination de Gauss avec pivot partiel ; A : tableaux de lignes
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}
// moindres carrés avec un léger rappel vers zéro (ridge), par accumulation
function pcLsq(nf) {
  const A = Array.from({ length: nf }, () => new Float64Array(nf)), b = new Float64Array(nf);
  let n = 0, yy = 0;
  return {
    add(x, y, w = 1) { for (let i = 0; i < nf; i++) { const xi = x[i] * w; if (!xi) continue; b[i] += xi * y; for (let j = 0; j < nf; j++) A[i][j] += xi * x[j]; } n++; yy += y * y * w; },
    get n() { return n; },
    solve(lam) { const R = A.map((r, i) => Array.from(r, (v, j) => v + (i === j ? lam * Math.max(1, n) : 0))); return pcSolve(R, Array.from(b)); }
  };
}
const pcBlock = h => Math.min(PC_NB - 1, Math.floor((((h % 24) + 24) % 24) / 3));
const pcMean = (X, a, b) => { let s = 0, c = 0; for (let k = a; k <= b; k++) { const v = X[k]; if (v === v) { s += v; c++; } } return c ? s / c : NaN; };

// caractéristiques d'une pièce à l'instant k (U : part du temps en chauffe, par quart d'heure)
function pcFeat(x, T, Tm, te, g, Ulag, hour) {
  x.fill(0);
  x[0] = te - T; x[1] = Tm - T; x[2] = g / 1000;
  for (let i = 0; i < PC_LAGS.length; i++) x[3 + i] = Ulag[i];
  x[3 + PC_LAGS.length + pcBlock(hour)] = 1;
  return x;
}
// fenêtre ouverte, aération : chute brutale, on écarte l'heure autour
function pcAirMask(T, n) {
  const bad = new Uint8Array(n);
  for (let k = 1; k < n; k++) if (T[k] - T[k - 1] < -0.3) for (let m = Math.max(0, k - 4); m < Math.min(n, k + 8); m++) bad[m] = 1;
  return bad;
}
// D : { t0, n, step(ms), rooms:[{id,T}], th:{T} (thermostat), SP, U, Te, G, hourOf(k) }
function pcLagAt(U, k, hourMean) {
  const out = []; for (const [a, b] of PC_LAGS) out.push(a === 0 && hourMean ? pcMean(U, k, k + 3) : pcMean(U, k + a, k + b));
  return out;
}
// D.skip (facultatif) : quarts d'heure écartés de l'apprentissage et des épreuves (absences : maison vide)
function pcSkipped(D, a, b) { if (D.skip) for (let k = Math.max(0, a); k < Math.min(D.n, b); k++) if (D.skip[k]) return true; return false; }
function pcRoomsAll(D) { return D.th && D.th.T ? [...D.rooms, { id: 'NETATMO', name: 'Thermostat', T: D.th.T, isTh: true }] : D.rooms; }
// moyenne des pièces « d'échange » : les sondes ; le thermostat seulement s'il est seul
function pcTm(D, k) { let s = 0, c = 0; for (const r of D.rooms) { const v = r.T[k]; if (v === v) { s += v; c++; } } if (!c && D.th) { const v = D.th.T[k]; if (v === v) return v; } return c ? s / c : NaN; }

function pcFitRoom(D, R, k0, k1) {
  const L = pcLsq(PC_NF), x = new Float64Array(PC_NF), bad = pcAirMask(R.T, D.n);
  let ss = 0, cnt = 0; const rows = [];
  for (let k = Math.max(k0, PC_HIST); k < Math.min(k1, D.n - 4); k++) {
    if (bad[k] || bad[k + 4] || (D.skip && (D.skip[k] || D.skip[k + 4]))) continue;
    const T = R.T[k], T4 = R.T[k + 4], Tm = pcTm(D, k), te = pcMean(D.Te, k, k + 3), g = pcMean(D.G, k, k + 3);
    if (!pcOk(T) || !pcOk(T4) || !pcOk(Tm) || !pcOk(te)) continue;
    const lag = pcLagAt(D.U, k, true); if (lag.some(v => !pcOk(v))) continue;
    pcFeat(x, T, Tm, te, pcOk(g) ? g : 0, lag, D.hourOf(k + 2));
    const y = T4 - T; L.add(x, y); rows.push([Float64Array.from(x), y]);
  }
  if (L.n < 96) return null;           // moins d'un jour utilisable
  const th = L.solve(2e-4); if (!th) return null;
  // l'échange avec l'extérieur ne peut pas réchauffer quand il fait plus froid dehors
  th[0] = Math.max(0, th[0]); th[1] = Math.max(0, th[1]);
  pcRefine(D, R, th, k0, k1, bad);
  for (const [xr, y] of rows) { let p = 0; for (let i = 0; i < PC_NF; i++) p += th[i] * xr[i]; ss += (y - p) ** 2; cnt++; }
  return { id: R.id, th, n: cnt, sd: Math.sqrt(ss / cnt), days: cnt / 96 };
}
// affinage : on corrige les coefficients pour que des prévisions de 24 h (lancées toutes les 12 h
// sur la période d'apprentissage, avec chauffe, météo et autres pièces mesurées) collent aux mesures.
// L'ajustement pas à pas ci-dessus est juste à 1 h mais dérive sur 24 h ; ceci corrige la dérive.
function pcRefine(D, R, th, k0, k1, bad) {
  const starts = [], H = 96;
  for (let k = Math.max(k0, PC_HIST); k + H < Math.min(k1, D.n); k += 48) if (pcOk(R.T[k]) && !bad[k] && !pcSkipped(D, k, k + H)) starts.push(k);
  if (starts.length < 3) return;
  // entrées précalculées pour chaque départ et chaque pas
  const pre = starts.map(k => { const a = []; for (let m = 0; m < H; m++) { const j = k + m; a.push([pcMean(D.Te, j, j), D.G[j], pcTm(D, j), pcLagAt(D.U, j, false), D.hourOf(j), R.T[j + 1]]); } return a; });
  const x = new Float64Array(PC_NF);
  const err = t => {
    let e = 0, c = 0;
    pre.forEach((P, s) => {
      let T = R.T[starts[s]];
      for (let m = 0; m < H; m++) {
        const [te, g, Tm, lag, hour, obs] = P[m]; if (!pcOk(te) || lag.some(v => !pcOk(v))) break;
        pcFeat(x, T, pcOk(Tm) ? Tm : T, te, pcOk(g) ? g : 0, lag, hour);
        let r = 0; for (let f = 0; f < PC_NF; f++) r += t[f] * x[f];
        T += r * PC_DT; if (pcOk(obs)) { e += (T - obs) ** 2; c++; }
      }
    });
    return c ? e / c : Infinity;
  };
  let best = err(th);
  const step = Array.from(th, (v, i) => Math.max(Math.abs(v) * 0.3, i < 3 ? 0.005 : 0.01));
  for (let pass = 0; pass < 6; pass++) {
    for (let i = 0; i < PC_NF; i++) for (const sg of [1, -1]) {
      const old = th[i]; th[i] = old + sg * step[i]; if ((i < 2) && th[i] < 0) th[i] = 0;
      const e = err(th); if (e < best) { best = e; step[i] *= 1.3; break; } th[i] = old;
    }
    for (let i = 0; i < PC_NF; i++) step[i] *= 0.6;
  }
}
// thermostat : part du temps en chauffe selon l'écart consigne − mesure et le froid dehors
const PC_TH_DEFAULT = [0.07, 1.26, -0.36, 0, 0];   // PAC-Pilote, faute de mieux
function pcThermoFeat(e, tth, te) { const ep = Math.max(0, e); return [1, Math.min(ep, 2), Math.min(ep, 2) ** 2, Math.max(-2, Math.min(0, e)), pcOk(te) ? (tth - te) / 10 : 1]; }
function pcFitThermo(D, k0, k1) {
  const L = pcLsq(5); if (!D.th) return null;
  for (let k = Math.max(0, k0); k < Math.min(k1, D.n); k++) {
    const t = D.th.T[k], sp = D.SP[k], u = D.U[k], te = D.Te[k];
    if (!pcOk(t) || !pcOk(sp) || !pcOk(u) || sp < 8) continue;   // hors-gel : rien à apprendre
    L.add(pcThermoFeat(sp - t, t, te), u);
  }
  if (L.n < 96) return null;
  const c = L.solve(1e-3); return c ? { c, n: L.n } : null;
}
function pcThermo(M, e, tth, te) {
  const c = (M.thermo && M.thermo.c) || PC_TH_DEFAULT, f = pcThermoFeat(e, tth, te);
  let u = 0; for (let i = 0; i < 5; i++) u += c[i] * f[i];
  if (e < 0) u *= Math.max(0, 1 + e / 0.5);      // mesuré : plus aucune chauffe 0,5 °C au-dessus de la consigne
  return Math.min(1, Math.max(0, u));
}
function pcCalibrate(D, k0, k1) {
  const rooms = []; for (const R of pcRoomsAll(D)) { const f = pcFitRoom(D, R, k0, k1); if (f) rooms.push(f); }
  return { kind: 'pc', rooms, thermo: pcFitThermo(D, k0, k1), k0, k1, thId: D.th ? 'NETATMO' : null };
}

// consigne « adoucie » : par temps froid, elle ne monte que de rate °C/h (appoint électrique)
function pcRamp(sp, te, start, below, rate) {
  const out = new Float32Array(sp.length); let cur = pcOk(start) ? start : sp[0];
  for (let m = 0; m < sp.length; m++) {
    const v = sp[m];
    if (v > cur + 1e-6 && pcOk(te[m]) && te[m] < below) cur = Math.min(v, cur + rate * PC_DT); else cur = v;
    out[m] = cur;
  }
  return out;
}
// ---------- erreur habituelle du modèle ----------
// Écart moyen prévu − mesuré par pièce et par tranche de 3 h, sur des prévisions rejouées ; la moitié en est
// retirée des prévisions (modèle simplifié seulement : sur le détaillé, elle n'améliore rien), progressivement sur les 6 premières heures (le départ, lui, est mesuré).
function pcBiasAt(M, id, hour, m) {
  const b = M.bias && M.bias[id]; if (!b) return 0;
  const x = hour / 3 - 0.5, i = Math.floor(x), f = x - i;      // entre les milieux de deux tranches
  return (b[(i + PC_NB) % PC_NB] * (1 - f) + b[(i + 1) % PC_NB] * f) * Math.min(1, (m + 1) / 24);
}
function pcUnbias(M, D, k0, steps, S) {
  if (!M.bias) return S;
  for (const id in S.T) if (M.bias[id]) for (let m = 0; m < steps; m++) S.T[id][m] -= pcBiasAt(M, id, D.hourOf(k0 + 1 + m), m);
  return S;
}
function pcLearnBias(M, D, k1, days = 4) {
  delete M.bias; const all = pcRoomsAll(D), acc = {}, steps = 96;
  let runs = 0;
  for (let k0 = Math.max(PC_HIST, k1 - days * 96); k0 + steps <= k1 && k0 + steps < D.n; k0 += 24) {
    if (pcSkipped(D, k0, k0 + steps)) continue;
    const X = pcReal(D, k0, steps); if (!X) continue;
    const S = pcSimulate(M, D, k0, steps, X); runs++;
    for (const r of M.rooms) {
      const src = all.find(q => q.id === r.id).T, a = acc[r.id] ||= { s: new Float64Array(PC_NB), n: new Float64Array(PC_NB) };
      for (let m = 24; m < steps; m++) { const e = S.T[r.id][m] - src[k0 + 1 + m], h = pcBlock(D.hourOf(k0 + 1 + m)); if (e === e) { a.s[h] += e; a.n[h]++; } }
    }
  }
  if (runs >= 6) M.bias = Object.fromEntries(Object.entries(acc).map(([id, a]) => [id, Array.from(a.s, (s, h) => a.n[h] ? 0.5 * s / a.n[h] : 0)]));
  return M;
}
// consigne et météo réellement mesurées après k0 (null s'il en manque)
function pcReal(D, k0, steps) {
  const X = { te: [], g: [], sp: [] };
  for (let m = 1; m <= steps; m++) { const k = k0 + m; X.te.push(pcOk(D.Te[k]) ? D.Te[k] : D.Te[k0]); X.g.push(pcOk(D.G[k]) ? D.G[k] : 0); X.sp.push(D.SP[k]); }
  return X.sp.some(v => !pcOk(v)) || X.te.some(v => !pcOk(v)) ? null : X;
}

// simulation depuis l'instant k0 (dernier quart d'heure mesuré), sur « steps » pas.
// X : { te[], g[], sp[] (déjà adoucie), u[] (facultatif : chauffe imposée) }
function pcSimulate(M, D, k0, steps, X, gScale = 1) {
  if (M.kind === 'rc') return pcSimRC(M, D, k0, steps, X, gScale);
  const R = M.rooms, nR = R.length, T = new Float64Array(nR), out = R.map(() => new Float32Array(steps));
  const thIdx = R.findIndex(r => r.id === M.thId), sondes = R.map(r => r.id !== M.thId);
  const all = pcRoomsAll(D);
  for (let i = 0; i < nR; i++) { const src = all.find(r => r.id === R[i].id); let v = NaN; for (let k = k0; k > k0 - 8 && !pcOk(v); k--) v = src.T[k]; T[i] = v; }
  // chauffe passée (pour le retard du plancher), puis chauffe simulée
  const UB = new Float32Array(PC_HIST + steps); for (let j = 0; j < PC_HIST; j++) { const v = D.U[k0 - PC_HIST + 1 + j]; UB[j] = pcOk(v) ? v : 0; }
  const u = new Float32Array(steps), x = new Float64Array(PC_NF), lag = PC_LAGS.map(() => 0), nS = sondes.filter(Boolean).length;
  for (let m = 0; m < steps; m++) {
    const te = X.te[m], g = (X.g[m] || 0) * gScale;
    let um;
    if (X.u) um = X.u[m];
    else if (thIdx >= 0 && pcOk(T[thIdx])) um = pcOk(X.sp[m]) ? pcThermo(M, X.sp[m] - T[thIdx], T[thIdx], te) : 0;
    else um = 0;
    u[m] = um; UB[PC_HIST + m] = um;
    let s = 0, c = 0; for (let i = 0; i < nR; i++) if (sondes[i] || !nS) { if (pcOk(T[i])) { s += T[i]; c++; } }
    const Tm = c ? s / c : NaN, j = PC_HIST + m;
    for (let l = 0; l < PC_LAGS.length; l++) { const [a, b] = PC_LAGS[l]; let q = 0; for (let t = j + a; t <= j + b; t++) q += UB[t]; lag[l] = q / (b - a + 1); }
    const hour = D.hourOf(k0 + 1 + m);
    for (let i = 0; i < nR; i++) {
      if (!pcOk(T[i])) { out[i][m] = NaN; continue; }
      pcFeat(x, T[i], pcOk(Tm) ? Tm : T[i], te, g, lag, hour);
      let rate = 0; const th = R[i].th; for (let f = 0; f < PC_NF; f++) rate += th[f] * x[f];
      T[i] += rate * PC_DT; out[i][m] = T[i];
    }
  }
  return pcUnbias(M, D, k0, steps, { T: Object.fromEntries(R.map((r, i) => [r.id, out[i]])), u });
}

// justesse : prévisions de 24 h relancées sur le passé (toutes les 6 h), avec consigne et météo réelles,
// la chauffe venant du modèle du thermostat (comme pour un vrai plan) ; référence : « rien ne bouge »
function pcBacktest(M, D, kA, kB, steps = 96) {
  const res = {}; for (const r of M.rooms) res[r.id] = { e6: 0, n6: 0, e24: 0, n24: 0, p24: 0, runs: 0 };
  let runs = 0;
  for (let k0 = kA; k0 + steps < Math.min(kB, D.n); k0 += 24) {
    if (pcSkipped(D, k0, k0 + steps)) continue;
    const X = pcReal(D, k0, steps); if (!X) continue;
    const S = pcSimulate(M, D, k0, steps, X); runs++;
    const all = pcRoomsAll(D);
    for (const r of M.rooms) {
      const src = all.find(q => q.id === r.id), t0 = src.T[k0], P = S.T[r.id], A = res[r.id]; if (!pcOk(t0)) continue;
      let used = false;
      for (let m = 0; m < steps; m++) {
        const v = src.T[k0 + 1 + m]; if (!pcOk(v) || !pcOk(P[m])) continue;
        const e = Math.abs(v - P[m]); used = true;
        if (m < 24) { A.e6 += e; A.n6++; }
        A.e24 += e; A.p24 += Math.abs(v - t0); A.n24++;
      }
      if (used) A.runs++;
    }
  }
  for (const id in res) { const A = res[id]; A.mae6 = A.n6 ? A.e6 / A.n6 : NaN; A.mae24 = A.n24 ? A.e24 / A.n24 : NaN; A.ref24 = A.n24 ? A.p24 / A.n24 : NaN; }
  return { rooms: res, runs };
}

// réponse d'une pièce à une heure de chauffe : hausse maximale et délai (plancher)
function pcPulse(room) {
  if (room.kind === 'rc') return pcPulseRC(room);
  const th = room.th, a = th[0], tr = []; let T = 0, best = 0, at = 0; const UB = new Float32Array(PC_HIST + 96);
  for (let m = 0; m < 4; m++) UB[PC_HIST + m] = 1;
  for (let m = 0; m < 96; m++) {
    const j = PC_HIST + m; let rate = -a * T;
    for (let l = 0; l < PC_LAGS.length; l++) { const [p, q] = PC_LAGS[l]; let s = 0; for (let t = j + p; t <= j + q; t++) s += UB[t]; rate += th[3 + l] * s / (q - p + 1); }
    T += rate * PC_DT; tr.push(T); if (T > best) { best = T; at = (m + 1) * PC_DT; }
  }
  const half = tr.findIndex(v => v >= best / 2);
  return { rise: best, delay: at, half: half < 0 ? NaN : (half + 1) * PC_DT };
}

// ----- recherche du plan conseillé -----
// C : { M, D, k0, steps, te[], g[], spBase[], spNow, price[], occ[] ('jour'|'matin'|'absent'|'vac'|'nuit'),
//       w: { id: { jour, nuit } }, cfg: { conf, minJ, minN, maxT, chN, absMin, vacMin, bmin, bmax, eco, rampBelow, rampRate },
//       blocks: [{ a, b }] (pas de début et de fin, b exclu) }
const PC_LAMBDA = [2, 5, 10, 20, 40], PC_PULL = [0.05, 0.2, 0.5, 1.5, 4];
const PC_WAKE = 6;                      // le lever et le retour d'absence comptent plus que le reste de la journée
const PC_OVER = 0.5, PC_BLIND = 1e4;   // poids de ce qui dépasse la température visée ; pas de temps sans température connue
// C.kw (facultatif) : ce que consomme une heure de chauffe selon le froid dehors, 1 = par temps doux
// C.prev (facultatif) : consigne du plan précédent pour chaque bloc (NaN si inconnue)
// C.tgt (facultatif) : température visée à chaque pas (confort du matin, puis de la journée) ; à défaut cfg.conf
function pcComfort(C, S) {
  const { cfg, occ, w } = C, R = C.M.rooms.map(r => r.id), steps = C.steps;
  const wDay = R.map(id => (w[id] && w[id].jour) || 0), wNight = R.map(id => (w[id] && w[id].nuit) || 0);
  if (!wDay.some(Boolean) && !wNight.some(Boolean)) { const i = R.indexOf(C.M.thId); if (i >= 0) { wDay[i] = 1; wNight[i] = 1; } }
  const pull = PC_PULL[(cfg.eco || 3) - 1];
  let P = 0; const Tw = new Float32Array(steps), Tn = new Float32Array(steps), stat = { minDay: Infinity, minNight: Infinity, below: 0, over: 0 };
  for (let m = 0; m < steps; m++) {
    let sd = 0, wd = 0, sn = 0, wn = 0;
    for (let i = 0; i < R.length; i++) { const v = S.T[R[i]][m]; if (!pcOk(v)) continue; if (wDay[i]) { sd += wDay[i] * v; wd += wDay[i]; } if (wNight[i]) { sn += wNight[i] * v; wn += wNight[i]; } }
    const td = wd ? sd / wd : NaN, tn = wn ? sn / wn : td; Tw[m] = td; Tn[m] = tn;
    const o = occ[m], want = C.tgt ? C.tgt[m] : cfg.conf; let p = 0;
    if (!pcOk(td)) p += PC_BLIND;      // un plan sans température ne doit jamais passer pour confortable
    // trop chaud, y compris la nuit (préchauffage) : au-delà de 0,5 °C au-dessus de la température visée
    if (pcOk(td) && o !== 'vac') p += PC_OVER * Math.max(0, td - want - 0.5) ** 2;
    if (o === 'nuit') {
      if (pcOk(tn)) { p += 20 * Math.max(0, cfg.minN - tn) ** 2; stat.minNight = Math.min(stat.minNight, tn); }
      if (pcOk(td)) p += 10 * Math.max(0, cfg.minN - td) ** 2;
      for (let i = 0; i < R.length; i++) if (wNight[i]) { const v = S.T[R[i]][m]; if (pcOk(v)) p += 20 * Math.max(0, cfg.chN - v) ** 2; }
    } else if (o === 'absent' || o === 'vac') {
      if (pcOk(td)) p += 20 * Math.max(0, (o === 'vac' ? cfg.vacMin - 0.5 : cfg.absMin) - td) ** 2;
    } else if (pcOk(td)) {
      p += 20 * Math.max(0, cfg.minJ - td) ** 2 + pull * (o === 'matin' || o === 'retour' ? PC_WAKE : 1) * Math.max(0, want - td) ** 2 + 3 * Math.max(0, td - cfg.maxT) ** 2;
      for (let i = 0; i < R.length; i++) if (wDay[i]) { const v = S.T[R[i]][m]; if (pcOk(v)) p += 10 * Math.max(0, cfg.minJ - 0.5 - v) ** 2; }
      stat.minDay = Math.min(stat.minDay, td);
      if (td < cfg.minJ - 0.05) stat.below += PC_DT;
      if (td > cfg.maxT + 0.05) stat.over += PC_DT;
    }
    P += p * PC_DT;
  }
  return { P, Tw, Tn, stat };
}
function pcEval(C, sp) {
  const spR = pcRamp(sp, C.te, C.spNow, C.cfg.rampBelow, C.cfg.rampRate);
  const X = { te: C.te, g: C.g, sp: spR };
  const S = pcSimulate(C.M, C.D, C.k0, C.steps, X), Sp = pcSimulate(C.M, C.D, C.k0, C.steps, X, 0.5);
  let E = 0, cost = 0; for (let m = 0; m < C.steps; m++) { E += S.u[m] * PC_DT; cost += S.u[m] * PC_DT * C.price[m] * (C.kw ? C.kw[m] : 1); }
  // absence : à chauffe égale, la consigne la plus basse (sinon rien ne départage deux consignes sans effet)
  if (C.low) for (let m = 0; m < C.steps; m++) if (C.occ[m] === 'vac') cost += 0.002 * Math.max(0, sp[m] - C.cfg.vacMin);
  const K = pcComfort(C, S), Kp = pcComfort(C, Sp), lam = PC_LAMBDA[(C.cfg.eco || 3) - 1];
  return { total: cost + lam * Math.max(K.P, Kp.P), E, cost, S, K, Kp, spR };
}
// Recherche bloc par bloc, relancée depuis plusieurs départs : partie d'un seul (le planning), elle s'arrêtait
// souvent sur un plan qui chauffe trop. Un bloc peut porter ses propres bornes (lo, hi).
const PC_STARTS = [null, -2, -0.5, 1];    // le planning, puis une consigne constante par rapport au confort
// Fonctions génératrices : un « yield » de temps en temps permet à l'appli de rendre la main à l'écran.
const pcQ = v => Math.round(v * 2) / 2;
function pcLimits(C) {
  const { bmin, bmax } = C.cfg, cl = v => Math.min(bmax, Math.max(bmin, v));
  return C.blocks.map(B => { if (B.free != null) return [B.free, Math.max(B.free, cl(Math.floor((B.hi ?? bmax) * 2 + 1e-6) / 2))];      // absence : jusqu'à la température choisie
    const lo = cl(Math.ceil((B.lo ?? bmin) * 2 - 1e-6) / 2); return [lo, Math.max(lo, cl(Math.floor((B.hi ?? bmax) * 2 + 1e-6) / 2))]; });
}
function pcSpOf(C, vals) { const sp = new Float32Array(C.steps); C.blocks.forEach((B, i) => { for (let m = B.a; m < B.b; m++) sp[m] = vals[i]; }); return sp; }
function* pcSearch(C, lim, start) {        // descente bloc par bloc
  const vals = C.blocks.map((B, i) => { const b = pcMean(C.spBase, B.a, B.b - 1), v = start == null ? (pcOk(b) ? b : C.cfg.conf) : C.cfg.conf + start; return Math.min(lim[i][1], Math.max(lim[i][0], pcQ(v))); });
  let cur = pcEval(C, pcSpOf(C, vals)), evals = 1;
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (let i = 0; i < vals.length; i++) {
      const keep = vals[i]; let bv = keep;
      for (let v = lim[i][0]; v <= lim[i][1] + 1e-9; v += 0.5) {
        if (v === keep) continue;
        vals[i] = v; const r = pcEval(C, pcSpOf(C, vals)); evals++;
        if (r.total < cur.total - 1e-6) { cur = r; bv = v; }
      }
      vals[i] = bv; if (bv !== keep) moved = true;
      if (i % 4 === 3) yield;
    }
    if (!moved) break;
  }
  return { vals, best: cur, evals };
}
// retouche : deux blocs voisins ensemble (un peu plus tôt, un peu plus tard), ce que la descente ne voit pas
function* pcPolish(C, lim, R) {
  const vals = [...R.vals]; let cur = R.best, evals = R.evals;
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (let i = 0; i + 1 < vals.length; i++) {
      const a = vals[i], b = vals[i + 1]; let ba = a, bb = b;
      for (const [x, y] of [[0.5, -0.5], [-0.5, 0.5], [1, -1], [-1, 1], [2, -2], [-2, 2], [0.5, 0.5], [-0.5, -0.5]]) {
        const p = a + x, q = b + y; if (p < lim[i][0] || p > lim[i][1] || q < lim[i + 1][0] || q > lim[i + 1][1]) continue;
        vals[i] = p; vals[i + 1] = q; const r = pcEval(C, pcSpOf(C, vals)); evals++;
        if (r.total < cur.total - 1e-6) { cur = r; ba = p; bb = q; }
      }
      vals[i] = ba; vals[i + 1] = bb; if (ba !== a || bb !== b) moved = true;
      if (i % 4 === 3) yield;
    }
    if (!moved) break;
  }
  return { vals, best: cur, evals };
}
// plans stables : chaque bloc reprend la consigne du plan précédent si cela ne coûte presque rien
function* pcSettle(C, lim, R) {
  if (!C.prev) return R;
  const vals = [...R.vals], max = R.best.total + Math.max(PC_TOL[0], PC_TOL[1] * R.best.cost); let cur = R.best, evals = R.evals;
  const old = C.prev.map((v, i) => pcOk(v) ? Math.min(lim[i][1], Math.max(lim[i][0], pcQ(v))) : vals[i]);
  if (old.every((v, i) => v === vals[i])) return R;
  const all = pcEval(C, pcSpOf(C, old)); evals++;
  if (all.total <= max) return { vals: old, best: all, evals };
  for (let i = 0; i < vals.length; i++) {
    if (vals[i] === old[i]) continue;
    const v = vals[i]; vals[i] = old[i]; const r = pcEval(C, pcSpOf(C, vals)); evals++;
    if (r.total <= max) cur = r; else vals[i] = v;
    if (i % 4 === 3) yield;
  }
  return { vals, best: cur, evals };
}
const PC_TOL = [0.2, 0.03];               // gain minimal pour changer le plan : 0,2 h de chauffe ou 3 %
function* pcOptimizeSteps(C) {
  const lim = pcLimits(C); let best = null, evals = 0;
  for (const s of PC_STARTS) { const r = yield* pcSearch(C, lim, s); evals += r.evals; if (!best || r.best.total < best.best.total - 1e-6) best = r; }
  best = yield* pcPolish(C, lim, { ...best, evals });
  best = yield* pcSettle(C, lim, best);
  return { ...best, sp: pcSpOf(C, best.vals), base: pcEval(C, C.spBase) };
}
function pcOptimize(C) { const g = pcOptimizeSteps(C); let r; do r = g.next(); while (!r.done); return r.value; }
async function pcOptimizeAsync(C, pause) { const g = pcOptimizeSteps(C); let r; while (!(r = g.next()).done) await pause(); return r.value; }

// ---------- modèle simplifié (« rc ») ----------
// Constat sur les mesures du 11 au 20/12/2026 : le modèle ci-dessus (16 coefficients par pièce) apprend
// le bruit sur quelques jours (coefficients de retard à signes alternés) et prévoit moins bien que
// « rien ne bouge ». Celui-ci n'a que 5 coefficients par pièce, tous physiques :
//   dT/dt = a·(Te − T) + b·(Tm − T) + s·Gs/1000 + h·F + c
// F = chauffe filtrée par le plancher (retard tf), Gs = soleil filtré (retard tg), communs à la maison.
// Apprentissage : moindres carrés à 1 h pour chaque couple (tf, tg) d'une grille, choix du couple qui
// prévoit le mieux à 24 h, puis affinage pièce par pièce sur l'erreur des prévisions de 24 h.
const RC_TF = [0.5, 1, 2, 3, 5, 8], RC_TG = [0.5, 1.5, 3];
function rcFilter(X, k0, k1, tau, init) {      // filtre du premier ordre, valeurs manquantes = 0 (ou dernière valeur)
  const out = new Float32Array(Math.max(0, k1 - k0)); let f = init || 0;
  for (let k = k0; k < k1; k++) { const v = X[k]; f += PC_DT * ((pcOk(v) ? v : 0) - f) / tau; out[k - k0] = f; }
  return out;
}
function rcFeat(x, T, Tm, te, gs, F) { x[0] = te - T; x[1] = Tm - T; x[2] = gs / 1000; x[3] = F; x[4] = 1; return x; }
function rcStep(p, T, Tm, te, gs, F) { return T + PC_DT * (p[0] * (te - T) + p[1] * (Tm - T) + p[2] * gs / 1000 + p[3] * F + p[4]); }
function rcFitLin(D, R, k0, k1, Fs, Gs, bad) {
  const L = pcLsq(5), x = new Float64Array(5);
  for (let k = Math.max(k0, 4); k < Math.min(k1, D.n - 4); k++) {
    if (bad[k] || bad[k + 4] || (D.skip && (D.skip[k] || D.skip[k + 4]))) continue;
    const T = R.T[k], T4 = R.T[k + 4], Tm = pcTm(D, k), te = pcMean(D.Te, k, k + 3);
    if (!pcOk(T) || !pcOk(T4) || !pcOk(Tm) || !pcOk(te)) continue;
    rcFeat(x, T, Tm, te, (Gs[k] + Gs[k + 4]) / 2, (Fs[k] + Fs[k + 4]) / 2);
    L.add(x, T4 - T);
  }
  if (L.n < 96) return null;
  const p = L.solve(1e-4); if (!p) return null;
  for (let i = 0; i < 4; i++) p[i] = Math.max(0, p[i]);
  return { p, n: L.n };
}
// erreur des prévisions de 24 h (chauffe mesurée) lancées toutes les 12 h, pour une pièce
function rcErr(D, R, p, starts, Fs, Gs) {
  let e = 0, c = 0;
  for (const k of starts) {
    let T = R.T[k];
    for (let m = 1; m <= 96 && k + m < D.n; m++) {
      const j = k + m - 1, te = D.Te[j], Tm = pcTm(D, j);
      if (!pcOk(te)) break;
      T = rcStep(p, T, pcOk(Tm) ? Tm : T, te, Gs[j], Fs[j]);
      const o = R.T[j + 1]; if (pcOk(o)) { e += (T - o) ** 2; c++; }
    }
  }
  return c ? e / c : Infinity;
}
function pcCalibrateRC(D, k0, k1) {
  const all = pcRoomsAll(D), bads = all.map(R => pcAirMask(R.T, D.n));
  const starts = R => { const a = []; for (let k = Math.max(k0, 8); k + 96 < Math.min(k1, D.n); k += 48) if (pcOk(R.T[k]) && !pcSkipped(D, k, k + 96)) a.push(k); return a; };
  const firstU = D.U.findIndex(pcOk); if (firstU < 0) return { rooms: [], kind: 'rc' };
  let best = null;
  for (const tf of RC_TF) for (const tg of RC_TG) {
    const Fs = rcFilter(D.U, 0, D.n, tf), Gs = rcFilter(D.G, 0, D.n, tg);
    let tot = 0, cnt = 0; const rooms = [];
    all.forEach((R, i) => {
      const f = rcFitLin(D, R, Math.max(k0, firstU + 8), k1, Fs, Gs, bads[i]); if (!f) return;
      const st = starts(R); const e = st.length ? rcErr(D, R, f.p, st, Fs, Gs) : NaN;
      rooms.push({ R, f, st, e }); if (pcOk(e) && isFinite(e)) { tot += e; cnt++; }
    });
    const score = cnt ? tot / cnt : Infinity;
    if (rooms.length && (!best || score < best.score)) best = { tf, tg, rooms, score, Fs, Gs };
  }
  if (!best) return { rooms: [], kind: 'rc' };
  // affinage pièce par pièce sur l'erreur à 24 h
  const rooms = best.rooms.map(({ R, f, st }) => {
    const p = Array.from(f.p);
    if (st.length >= 2) {
      let e0 = rcErr(D, R, p, st, best.Fs, best.Gs);
      const step = p.map((v, i) => Math.max(Math.abs(v) * 0.3, i === 4 ? 0.02 : 0.005));
      for (let pass = 0; pass < 6; pass++) {
        for (let i = 0; i < 5; i++) for (const sg of [1, -1]) {
          const old = p[i]; p[i] = old + sg * step[i]; if (i < 4 && p[i] < 0) p[i] = 0;
          const e = rcErr(D, R, p, st, best.Fs, best.Gs); if (e < e0) { e0 = e; step[i] *= 1.3; break; } p[i] = old;
        }
        for (let i = 0; i < 5; i++) step[i] *= 0.6;
      }
    }
    return { id: R.id, kind: 'rc', p, tf: best.tf, tg: best.tg, n: f.n, days: f.n / 96 };
  });
  return pcLearnBias({ kind: 'rc', rooms, tf: best.tf, tg: best.tg, thermo: pcFitThermo(D, k0, k1), k0, k1, thId: D.th ? 'NETATMO' : null }, D, k1);
}
function pcSimRC(M, D, k0, steps, X, gScale = 1) {
  const R = M.rooms, nR = R.length, T = new Float64Array(nR), out = R.map(() => new Float32Array(steps));
  const thIdx = R.findIndex(r => r.id === M.thId), sondes = R.map(r => r.id !== M.thId), nS = sondes.filter(Boolean).length;
  const all = pcRoomsAll(D);
  for (let i = 0; i < nR; i++) { const src = all.find(r => r.id === R[i].id); let v = NaN; for (let k = k0; k > k0 - 8 && !pcOk(v); k--) v = src.T[k]; T[i] = v; }
  // état du plancher et du soleil filtré à l'instant k0, rejoué sur les 2 derniers jours
  const a = Math.max(0, k0 - 191), Fp = rcFilter(D.U, a, k0 + 1, M.tf), Gp = rcFilter(D.G, a, k0 + 1, M.tg);
  let F = Fp.length ? Fp[Fp.length - 1] : 0, Gs = Gp.length ? Gp[Gp.length - 1] : 0;
  const u = new Float32Array(steps);
  for (let m = 0; m < steps; m++) {
    const te = X.te[m], g = (X.g[m] || 0) * gScale;
    let um;
    if (X.u) um = X.u[m];
    else if (thIdx >= 0 && pcOk(T[thIdx])) um = pcOk(X.sp[m]) ? pcThermo(M, X.sp[m] - T[thIdx], T[thIdx], te) : 0;
    else um = 0;
    u[m] = um;
    let s = 0, c = 0; for (let i = 0; i < nR; i++) if ((sondes[i] || !nS) && pcOk(T[i])) { s += T[i]; c++; }
    const Tm = c ? s / c : NaN;
    for (let i = 0; i < nR; i++) {
      if (!pcOk(T[i])) { out[i][m] = NaN; continue; }
      T[i] = rcStep(R[i].p, T[i], pcOk(Tm) ? Tm : T[i], te, Gs, F); out[i][m] = T[i];
    }
    F += PC_DT * (um - F) / M.tf; Gs += PC_DT * (g - Gs) / M.tg;
  }
  return pcUnbias(M, D, k0, steps, { T: Object.fromEntries(R.map((r, i) => [r.id, out[i]])), u });
}
function pcPulseRC(room) {
  const p = room.p, tf = room.tf || 2; let T = 0, F = 0, best = 0, at = 0; const tr = [];
  for (let m = 0; m < 96; m++) {
    T += PC_DT * (-p[0] * T + p[3] * F); F += PC_DT * ((m < 4 ? 1 : 0) - F) / tf;
    tr.push(T); if (T > best) { best = T; at = (m + 1) * PC_DT; }
  }
  const half = tr.findIndex(v => v >= best / 2);
  return { rise: best, delay: at, half: half < 0 ? NaN : (half + 1) * PC_DT };
}
// apprendre et garder le meilleur : les deux modèles sont appris sur [k0, kT[ et testés sur les jours
// suivants (non vus) ; celui qui prévoit le mieux à 24 h est réappris sur tout et retenu.
function pcMeanMae(B) { const v = Object.values(B.rooms).map(x => x.mae24).filter(x => pcOk(x)); return v.length ? v.reduce((a, b) => a + b) / v.length : Infinity; }
function pcMeanRef(B) { const v = Object.values(B.rooms).map(x => x.ref24).filter(x => pcOk(x)); return v.length ? v.reduce((a, b) => a + b) / v.length : NaN; }
// L'épreuve est toujours la même : les 6 derniers jours, en 3 fois 2 jours, chacun prévu par un modèle qui n'a
// appris que sur les jours d'avant. (Un test de 3 puis 7 jours faisait sauter la fiabilité d'un jour à l'autre.)
const PC_FOLD = 2;
const pcFolds = days => days >= 10 ? 3 : days >= 8 ? 2 : days >= 6 ? 1 : 0;
function pcMergeTests(L) {
  const rooms = {}; let runs = 0;
  for (const B of L) {
    runs += B.runs;
    for (const id in B.rooms) { const a = rooms[id] ||= { e6: 0, n6: 0, e24: 0, n24: 0, p24: 0, runs: 0 }; for (const k in a) a[k] += B.rooms[id][k]; }
  }
  for (const id in rooms) { const A = rooms[id]; A.mae6 = A.n6 ? A.e6 / A.n6 : NaN; A.mae24 = A.n24 ? A.e24 / A.n24 : NaN; A.ref24 = A.n24 ? A.p24 / A.n24 : NaN; }
  return { rooms, runs };
}
// Les jours d'absence sont sautés : l'épreuve remonte alors plus loin dans le passé.
function pcTestWindows(D, k0, kEnd, folds) {
  const W = [], len = PC_FOLD * 96;
  for (let k = kEnd - len; W.length < folds && k >= k0 + PC_HIST + 2 * 96;) if (pcSkipped(D, k, k + len)) k -= 24; else { W.push(k); k -= len; }
  return W.reverse();
}
// keep : modèle retenu la fois d'avant ; il faut que l'autre se trompe 10 % de moins pour en changer
async function pcCalibrateBest(D, k0, kEnd, folds, pause = async () => {}, keep = '') {
  const cand = { pc: pcCalibrate, rc: pcCalibrateRC }, res = {}, W = pcTestWindows(D, k0, kEnd, folds);
  for (const [kind, fn] of Object.entries(cand)) {
    const L = [];
    for (const kT of W) {
      const M = fn(D, k0, kT); await pause();
      if (!M.rooms.length) continue;
      L.push(pcBacktest(M, D, kT, kT + PC_FOLD * 96)); await pause();
    }
    const B = pcMergeTests(L); if (B.runs) res[kind] = { B, mae: pcMeanMae(B), ref: pcMeanRef(B) };
  }
  const kinds = Object.keys(res); if (!kinds.length) return null;
  // sans choix précédent, à erreur presque égale (5 %) : le modèle simple, plus robuste
  const adj = k => res[k].mae * (keep ? (k === keep ? 0.9 : 1) : k === 'rc' ? 0.95 : 1);
  kinds.sort((a, b) => adj(a) - adj(b));
  const kind = kinds[0]; await pause();
  return { kind, res, M: cand[kind](D, k0, kEnd + 1), cmp: Object.fromEntries(kinds.map(k => [k, res[k].mae])), ref: res[kind].ref, tdays: W.length * PC_FOLD };
}

// ---------- plan → consignes à envoyer ----------
// À partir des consignes du plan (déjà adoucies) et du planning, des tranches [début, fin, consigne] ;
// consigne null = laisser le planning Netatmo. Arrondi au demi-degré, tranches identiques fusionnées.
function pcPlanSegments(ts, spPlan, spBase, step) {
  const seg = [];
  for (let m = 0; m < ts.length; m++) {
    const a = ts[m] - step, b = ts[m], v = spPlan[m], base = spBase[m];
    let sp = pcOk(v) ? Math.round(v * 2) / 2 : null;
    if (sp != null && pcOk(base) && Math.abs(sp - base) < 0.01) sp = null;
    const L = seg[seg.length - 1];
    if (L && L[2] === sp && Math.abs(L[1] - a) < 1) L[1] = b; else seg.push([a, b, sp]);
  }
  return seg;
}
