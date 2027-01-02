'use strict';
// ---------- Bilan : gain du pilotage et points à surveiller (calculs seuls) ----------
// Fonctions pures, préfixe « bc » : ni affichage, ni réseau, ni stockage. Testées par tests/pac-calcul.mjs.
//
// Gain : heures de chauffe d'une journée comparées à celles des hivers passés à froid, veille et soleil égaux.
//   heures attendues = b0 + b1·T dehors + b2·T dehors la veille + b3·rayonnement moyen
// Le repère est refait sur le téléphone avec l'historique Netatmo et la météo passée (js/simple.js). Tant qu'il
// n'est pas prêt, BC_REF sert : mêmes calculs, faits une fois sur 423 jours de novembre à mars.

const BC_CUT = new Date(2026, 11, 21).getTime();     // premier jour entier de pilotage
const BC_REF = { b: [10.519, -0.509, -0.0738, -0.00993], sd: 1.55, n: 423, tin: 20.96, lin: [9.696, -0.589], pts: [] };
const BC_DEG = 0.58;                    // heures de chauffe par jour pour 1 °C de plus dans la maison (3 hivers)
const BC_BIAS = 0.025;                  // écart constaté d'un hiver à l'autre
const BC_Z = 1.645;                     // marge à 90 %
const bcNum = v => typeof v === 'number' && v === v;
const bcYmd = ts => { const d = new Date(ts), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const bcPrev = ymd => { const [y, m, d] = ymd.split('-').map(Number); return bcYmd(new Date(y, m - 1, d - 1, 12).getTime()); };
const bcCold = ymd => { const m = +ymd.slice(5, 7); return m >= 11 || m <= 3; };
const bcTs = ymd => { const [y, m, d] = ymd.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };

// demi-heures Netatmo → jour : { on (heures de chauffe), tin, h (heures mesurées) }
function bcHeat(rows) {
  const by = new Map();
  for (const r of rows) {
    if (r.on == null) continue;
    const k = bcYmd(r.ts), h = (r.sc || 1800e3) / 3600e3; let o = by.get(k); if (!o) by.set(k, o = { on: 0, h: 0, s: 0, n: 0 });
    o.on += r.on * h; o.h += h; if (r.tin != null) { o.s += r.tin; o.n++; }
  }
  for (const o of by.values()) o.tin = o.n ? o.s / o.n : NaN;
  return by;
}
// mesures météo régulières → jour : { te, g, n }
function bcWeather(ts, T, G) {
  const by = new Map();
  for (let i = 0; i < ts.length; i++) {
    if (!bcNum(T[i])) continue; const k = bcYmd(ts[i]); let o = by.get(k); if (!o) by.set(k, o = { te: 0, n: 0, g: 0, ng: 0 });
    o.te += T[i]; o.n++; if (bcNum(G[i])) { o.g += G[i]; o.ng++; }
  }
  for (const o of by.values()) { o.te /= o.n; o.g = o.ng ? o.g / o.ng : 0; }
  return by;
}
// journées complètes : { d, ts, on, tin, te, te1, g }. full : points météo d'une journée entière
function bcDays(heat, W, full) {
  const out = [];
  for (const [d, o] of heat) {
    const w = W.get(d), v = W.get(bcPrev(d)); if (o.h < 22.5 || !w || !v || w.n < full * 0.9 || v.n < full * 0.9) continue;
    out.push({ d, ts: bcTs(d), on: o.on, tin: o.tin, te: w.te, te1: v.te, g: w.g });
  }
  return out.sort((a, b) => a.ts - b.ts);
}
// moindres carrés : X lignes de variables, y
function bcLsq(X, y) {
  const n = X[0].length, A = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  X.forEach((r, k) => { for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) A[i][j] += r[i] * r[j]; A[i][n] += r[i] * y[k]; } });
  for (let i = 0; i < n; i++) {
    let p = i; for (let k = i + 1; k < n; k++) if (Math.abs(A[k][i]) > Math.abs(A[p][i])) p = k;
    [A[i], A[p]] = [A[p], A[i]]; if (Math.abs(A[i][i]) < 1e-9) return null;
    for (let k = 0; k < n; k++) if (k !== i) { const f = A[k][i] / A[i][i]; for (let j = i; j <= n; j++) A[k][j] -= f * A[i][j]; }
  }
  return A.map((r, i) => r[n] / r[i]);
}
const bcRaw = (R, d) => R.b[0] + R.b[1] * d.te + R.b[2] * d.te1 + R.b[3] * d.g;
const bcExpect = (R, d) => Math.max(0, bcRaw(R, d));
// repère : journées de novembre à mars avant le pilotage, PAC en service. null si l'historique est trop court
function bcFit(days) {
  const S = days.filter(d => d.ts < BC_CUT && bcCold(d.d) && d.on > 0.3); if (S.length < 90) return null;
  const b = bcLsq(S.map(d => [1, d.te, d.te1, d.g]), S.map(d => d.on)), lin = bcLsq(S.map(d => [1, d.te]), S.map(d => d.on)); if (!b || !lin || b[1] >= 0) return null;
  const R = { b, lin, n: S.length, pts: [] }, e = S.map(d => d.on - bcRaw(R, d));
  R.sd = Math.sqrt(e.reduce((a, v) => a + v * v, 0) / (S.length - 4));
  const t = S.filter(d => bcNum(d.tin)); R.tin = t.reduce((a, d) => a + d.tin, 0) / t.length;
  R.pts = S.map((d, i) => [Math.round(d.te * 10) / 10, Math.round(bcPt(R, d) * 10) / 10]);
  return R;
}
// position sur le nuage : la droite au froid du jour, plus l'écart à l'attendu (soleil et veille déjà retirés)
const bcPt = (R, d) => Math.max(0, R.lin[0] + R.lin[1] * d.te + d.on - bcExpect(R, d));
// bilan d'une suite de journées pilotées. kw(te) : puissance de la PAC en chauffe. Négatif = économie.
function bcGain(days, R, kw) {
  if (!days.length) return null;
  let real = 0, exp = 0, k2 = 0, hr = 0, he = 0, tin = 0, nt = 0, warm = 0;
  for (const d of days) {
    const k = kw(d.te), x = bcExpect(R, d); real += d.on * k; exp += x * k; k2 += k * k; hr += d.on; he += x;
    if (bcNum(d.tin)) { tin += d.tin; nt++; warm += (d.tin - R.tin) * BC_DEG * k; }
  }
  const n = days.length, m = Math.sqrt(BC_Z * BC_Z * R.sd * R.sd * k2 + (BC_BIAS * exp) ** 2), dk = real - exp;
  return { n, real, exp, d: dk, m, hr, he, dT: nt ? tin / nt - R.tin : NaN, warm, sure: Math.abs(dk) > m, mh: Math.sqrt(BC_Z * BC_Z * R.sd * R.sd * n + (BC_BIAS * he) ** 2) };
}
// usure : la PAC tourne nettement plus qu'avant à froid ET à température intérieure égaux
function bcWear(G, n = 14) {
  if (!G || G.n < n || !(G.he > 10) || !bcNum(G.dT)) return null;
  const x = G.hr - G.dT * BC_DEG * G.n - G.he, p = x / G.he; return { p, bad: p > 0.15 && x > G.mh };
}
// appoint électrique (estimation) : puissance au-delà de celle de la PAC à 7 °C dehors. L : [{ h, on, te }]
function bcBackup(L, kw) {
  const k7 = kw(7); let wh = 0, h = 0;
  for (const x of L) if (bcNum(x.te) && x.te < 6 && x.on > 0) { const p = Math.max(0, kw(x.te) - k7); if (p > 0.3) { wh += p * x.on * x.h; h += x.on * x.h; } }
  return { kwh: wh, h };
}
// consommation de fond : la demi-heure basse (5e centile), en W
function bcBase(rows) { const a = rows.map(r => r.w).filter(bcNum).sort((x, y) => x - y); return a.length >= 48 ? a[Math.floor(a.length * 0.05)] : NaN; }
// prévision faite la veille : pour chaque demi-heure, l'instantané le plus ancien qui la couvre (24 h au plus)
function bcForecast(J, id, a, n) {
  const P = new Array(n).fill(null), S = [...J].sort((x, y) => x.t0 - y.t0);
  for (const s of S) { const T = s.T[id]; if (!T) continue; T.forEach((v, m) => { const i = Math.round((s.t0 + (m + 1) * 1800e3 - a) / 1800e3); if (i >= 0 && i < n && P[i] == null && v != null) P[i] = v; }); }
  return P;
}
// absence : la maison reste chaude et chauffe encore, plus d'un jour après le départ et avant la remontée du retour
function bcEmpty(x, rows, absT, now) {
  if (!x || now < x.a + 24 * 3600e3 || now > x.b - 24 * 3600e3) return null;
  const L = rows.filter(r => r.ts >= now - 24 * 3600e3 && r.ts < now); let on = 0, t = NaN; for (const r of L) { on += (r.on || 0) * (r.sc || 1800e3) / 3600e3; if (r.tin != null) t = r.tin; }
  return { on, t, bad: on >= 2 && t > absT + 1.5 };
}
