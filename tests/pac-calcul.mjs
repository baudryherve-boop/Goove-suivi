// Test du calcul de pilotage (js/pac-calcul.js) sur une maison simulée :
// dalle chauffée par la PAC, 4 pièces, thermostat dans la cuisine, soleil et froid variables.
// Vérifie que le modèle appris prévoit mieux que « rien ne bouge » et que le plan conseillé
// chauffe moins que le planning fixe sans sortir des limites.
// Lancement : node tests/pac-calcul.mjs
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const src = await readFile(new URL('../www/js/pac-calcul.js', import.meta.url), 'utf8');
const ctx = {}; vm.createContext(ctx); vm.runInContext(src + '\n;globalThis.P={pcCalibrate,pcCalibrateRC,pcCalibrateBest,pcBacktest,pcOptimize,pcPulse,pcRamp,pcSimulate,pcPlanSegments};', ctx);
const P = ctx.P;
const fails = []; const check = (ok, msg) => { console.log((ok ? '  ok   ' : '  ÉCHEC ') + msg); if (!ok) fails.push(msg); };

// ---- maison « vraie » ----
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
const N = 35 * 96, t0 = Date.UTC(2026, 10, 8, 0, 0) - 3600e3;   // minuit, heure de Paris
const hourOf = k => ((((t0 + (k + .5) * 900e3) / 3600e3 + 1) % 24) + 24) % 24;
const sched = k => { const h = hourOf(k); return h >= 6 && h < 23 ? 21 : 19; };
const Te = new Float32Array(N), G = new Float32Array(N), SP = new Float32Array(N), U = new Float32Array(N), Tth = new Float32Array(N);
const names = ['Séjour', 'Couloir', 'Cuisine', 'Chambre 1'], cf = [[0.035, 0.30, 2.2], [0.03, 0.25, 0.4], [0.04, 0.28, 0.6], [0.05, 0.22, 0.8]];
const Tr = names.map(() => new Float32Array(N));
let ts = 26, ta = names.map(() => 20.5), lp = 0;
for (let k = 0; k < N; k++) {
  const h = hourOf(k), day = Math.floor(k / 96);
  Te[k] = 4 + 4 * Math.sin((h - 9) / 24 * 2 * Math.PI) + 3 * Math.sin(day / 3) + rnd();
  G[k] = Math.max(0, Math.sin((h - 8) / 9 * Math.PI)) * (350 + 250 * Math.sin(day * 1.7)) * (h > 8 && h < 17 ? 1 : 0);
  SP[k] = sched(k);
  const th = ta[2] + 0.05 * rnd();
  Tth[k] = th;
  const u = Math.min(1, Math.max(0, (SP[k] - th) * 1.3 + 0.15 + 0.02 * (18 - Te[k]))); U[k] = u;
  ts += (0.9 * u * (35 - ts) / 10 - 0.12 * (ts - (ta[0] + ta[3]) / 2)) * 0.25;
  const tm = ta.reduce((a, b) => a + b) / 4;
  ta = ta.map((t, i) => { const [a, b, s] = cf[i]; let r = a * (Te[k] - t) + 0.25 * (ts - t) * (i === 1 ? 0.6 : 1) + b * (tm - t) * 0.3 + s * G[k] / 1000 + (i === 2 && (h > 18.5 && h < 20) ? 0.6 : 0); return t + r * 0.25 + 0.01 * rnd(); });
  ta.forEach((t, i) => { Tr[i][k] = Math.round(t * 100) / 100; });
}
const D = { t0, n: N, step: 900e3, rooms: names.map((n, i) => ({ id: 'S' + i, name: n, T: Tr[i] })), th: { T: Tth }, SP, U, Te, G, hourOf };

// ---- apprentissage et test ----
const kCal = N - 7 * 96;
const M = P.pcCalibrate(D, 0, kCal);
check(M.rooms.length === 5, `5 pièces modélisées (${M.rooms.length}), thermostat appris : ${!!M.thermo}`);
const B = P.pcBacktest(M, D, kCal, N);
for (const r of M.rooms) { const A = B.rooms[r.id]; console.log(`     ${r.id} : erreur 6 h ${A.mae6.toFixed(2)}, 24 h ${A.mae24.toFixed(2)}, « rien ne bouge » ${A.ref24.toFixed(2)} ; ${JSON.stringify(P.pcPulse(r))}`); }
check(M.rooms.every(r => B.rooms[r.id].mae24 < B.rooms[r.id].ref24), 'mieux que « rien ne bouge » à 24 h dans chaque pièce');
check(M.rooms.every(r => B.rooms[r.id].mae24 < 0.6), 'erreur moyenne à 24 h sous 0,6 °C');

// ---- modèle simplifié et choix automatique ----
const MR = P.pcCalibrateRC(D, 0, kCal), BR = P.pcBacktest(MR, D, kCal, N);
for (const r of MR.rooms) { const A = BR.rooms[r.id]; console.log(`     simplifié ${r.id} : 24 h ${A.mae24.toFixed(2)} ; ${JSON.stringify(P.pcPulse(r))}`); }
check(MR.rooms.length === 5 && MR.rooms.every(r => BR.rooms[r.id].mae24 < BR.rooms[r.id].ref24), `modèle simplifié : 5 pièces, mieux que « rien ne bouge » (retard plancher ${MR.tf} h)`);
const SEL = P.pcCalibrateBest(D, 0, kCal, N);
console.log(`     choix : ${SEL.kind} ; erreurs ${JSON.stringify(SEL.cmp)}`);
check(!!SEL && SEL.cmp[SEL.kind] <= Math.min(...Object.values(SEL.cmp)) / 0.95 + 1e-9, 'le modèle retenu est le meilleur (ou le simple à 5 % près)');
const SG = P.pcPlanSegments([1, 2, 3, 4, 5].map(x => x * 900e3), [19, 19, 20.2, 20, 21], [19, 19, 20, 20, 20], 900e3);
check(JSON.stringify(SG) === JSON.stringify([[0, 3600e3, null], [3600e3, 4500e3, 21]]), 'tranches à envoyer : planning fusionné, demi-degré : ' + JSON.stringify(SG));

// ---- plan conseillé sur 48 h ----
const M2 = P.pcCalibrate(D, 0, N), k0 = N - 1, steps = 192;
const occ = [], price = [], te = [], g = [], spBase = [], blocks = [];
for (let m = 0; m < steps; m++) {
  const k = k0 + 1 + m, h = hourOf(k);
  occ.push(h >= 23 || h < 6.5 ? 'nuit' : h < 8.5 ? 'matin' : 'jour'); price.push(h >= 23 || h < 7 ? 0.78 : 1);
  te.push(4 + 4 * Math.sin((h - 9) / 24 * 2 * Math.PI) - 2); g.push(Math.max(0, Math.sin((h - 8) / 9 * Math.PI)) * 400 * (h > 8 && h < 17 ? 1 : 0));
  spBase.push(sched(k));
}
const cuts = [0]; for (let m = 1; m < steps; m++) { const h = hourOf(k0 + 1 + m), hp = hourOf(k0 + m); for (const c of [3.5, 6.5, 12, 17, 23]) if (hp < c && h >= c) cuts.push(m); }
cuts.push(steps); for (let i = 0; i + 1 < cuts.length; i++) blocks.push({ a: cuts[i], b: cuts[i + 1] });
const D2 = { ...D, hourOf: k => hourOf(k) };
const cfg = { conf: 21, minJ: 20, minN: 19, maxT: 23, chN: 19, absMin: 19, bmin: 17, bmax: 22, eco: 3, rampBelow: 5, rampRate: 0.5 };
const C = { M: M2, D: D2, k0, steps, te, g, spBase, spNow: SP[k0], price, occ, w: { S0: { jour: 1 }, S2: { jour: 0.5 }, S3: { nuit: 1 } }, cfg, blocks };
const t = Date.now(), O = P.pcOptimize(C);
console.log(`     ${O.evals} simulations en ${Date.now() - t} ms ; blocs : ${O.vals.join(' ')}`);
console.log(`     chauffe : planning ${O.base.E.toFixed(1)} h, conseil ${O.best.E.toFixed(1)} h ; coût ${O.base.cost.toFixed(1)} → ${O.best.cost.toFixed(1)} ; min jour ${O.best.K.stat.minDay.toFixed(2)}, min nuit ${O.best.K.stat.minNight.toFixed(2)}`);
check(O.best.total <= O.base.total, 'le plan conseillé fait au moins aussi bien que le planning');
check(O.best.K.stat.minDay > cfg.minJ - 0.3, 'confort de jour tenu (à 0,3 °C près)');
check(Date.now() - t < 5000, 'calcul en moins de 5 s');
console.log(fails.length ? `\n${fails.length} échec(s)` : '\nTout est bon.');
process.exit(fails.length ? 1 : 0);
