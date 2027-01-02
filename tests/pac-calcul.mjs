// Test du calcul de pilotage (js/pac-calcul.js) sur une maison simulée :
// dalle chauffée par la PAC, 4 pièces, thermostat dans la cuisine, soleil et froid variables.
// Vérifie que le modèle appris prévoit mieux que « rien ne bouge » et que le plan conseillé
// chauffe moins que le planning fixe sans sortir des limites.
// Vérifie aussi js/pac-plan.js : jamais de plan sans température, bornes du pilotage, confort du matin,
// dates Netatmo, et recalcul appli fermée identique à celui de l'appli.
// Lancement : node tests/pac-calcul.mjs
import { readFile } from 'node:fs/promises';
process.env.TZ = 'Europe/Paris';
const lire = f => readFile(new URL('../www/js/' + f, import.meta.url), 'utf8');
const src = (await lire('pac-calcul.js')) + '\n' + (await lire('pac-plan.js')).replace("'use strict';", '');
const noms = 'pcCalibrate,pcCalibrateRC,pcCalibrateBest,pcBacktest,pcOptimize,pcOptimizeAsync,pcPulse,pcRamp,pcSimulate,pcPlanSegments,pcMeanMae,ppHm,ppTarget,ppNetatmoRows,ppRealign,ppGuide,ppBuild,ppSegments,ppSum,ppOurs,ppContext,ppBackground,ppAbsNote,ppOcc,ppSun,ppKw,ppPowerFit,ppParseSched,ppBlocks,pcTestWindows,pcThermo';
const P = new Function(src + `\n;return {${noms}};`)();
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
const SEL = await P.pcCalibrateBest(D, 0, N - 1, 3);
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

// ---- le plan (js/pac-plan.js) ----
const H = 3600e3, Q = 900e3;
const reg = { conf: 21, confM: 20, minJ: 19, minN: 18, maxT: 23, chN: 18, lev: '06:30', levWe: '08:00', cou: '23:00', pres: [1, 1, 1, 1, 1, 1, 1], awayA: '08:00', awayB: '17:30', absFrom: '', absTo: '', absT: 16,
  hcW: '23:00-07:00', hcS: '', hcRatio: 0.78, eco: 3, rampBelow: 5, rampRate: 0.5, bmin: 17, bmax: 22, sched: { zones: { a: 20, b: 19 }, tt: [0, 1, 2, 3, 4, 5, 6].flatMap(d => [[d * 1440, 'b'], [d * 1440 + 300, 'a'], [d * 1440 + 1200, 'b']]) } };
const w = { S0: { jour: 1, nuit: 0 }, S1: { jour: 0, nuit: 0 }, S2: { jour: 0.5, nuit: 0 }, S3: { jour: 0, nuit: 1 } };
const MB = SEL.M, now = t0 + N * Q - 60e3;
const fc = (t, k) => { const h = new Date(t).getHours() + new Date(t).getMinutes() / 60; return k === 't' ? 2 + 4 * Math.sin((h - 9) / 24 * 2 * Math.PI) : Math.max(0, Math.sin((h - 8) / 9 * Math.PI)) * 400 * (h > 8 && h < 17 ? 1 : 0); };
const inp = o => ({ P: reg, M: MB, D, k0, fcAt: fc, tEnd: now + 48 * H, live: null, ours: false, w, dev: 2, ...o });
const sans = (n, th) => ({ ...D, rooms: D.rooms.map(r => { const T = r.T.slice(); T.fill(NaN, N - n); return { ...r, T }; }), th: th ? D.th : { T: D.th.T.slice().fill(NaN, N - n) } });
check(!!P.ppBuild(inp({ D: sans(20, false) })).err, 'aucune température depuis 5 h : plan refusé');
const BT = P.ppBuild(inp({ D: sans(20, true) }));
check(!BT.err && BT.by === 'thermostat' && P.pcOptimize(BT.C).best.K.Tw.every(v => v === v), 'sondes muettes : le thermostat guide le plan');
const T1 = (h, d = 1) => P.ppTarget(reg, new Date(2026, 11, d, Math.floor(h), (h % 1) * 60).getTime());
check(T1(3) === 20 && T1(7) === 20 && T1(10.5) === 20.5 && T1(14) === 21 && P.ppTarget({ ...reg, conf: 19 }, now) === 19, 'confort du matin, puis montée jusqu\'au confort de la journée');
const B1 = P.ppBuild(inp()), t2 = Date.now(), O1 = P.pcOptimize(B1.C), SG1 = P.ppSegments(B1.ts, O1.best.spR, B1.C.spBase, 2);
console.log(`     ${O1.evals} simulations en ${Date.now() - t2} ms ; ${P.ppSum(O1, B1, 2, now)}`);
check(B1.C.blocks.every((b, i) => O1.vals[i] >= b.lo - 1e-6 && O1.vals[i] <= b.hi + 1e-6), 'plan cherché dans ±2 °C autour du planning');
check(SG1.length > 2 && SG1[0][0] <= now && SG1.every((x, i) => !i || x[0] === SG1[i - 1][1]), 'consignes à envoyer continues, dès maintenant');
const Oa = await P.pcOptimizeAsync(B1.C, async () => {});
check(JSON.stringify(Oa.vals) === JSON.stringify(O1.vals), 'recherche par morceaux : même plan');
const chaud = P.pcOptimize(P.ppBuild(inp({ P: { ...reg, confM: 21 } })).C);
const matin = O => { let s = 0, n = 0; B1.ts.forEach((t, m) => { const h = new Date(t).getHours(); if (h >= 5 && h < 8) { s += O.best.K.Tw[m]; n++; } }); return s / n; };
check(matin(O1) < matin(chaud), `moins chaud de bonne heure avec un confort du matin à 20 °C (${matin(O1).toFixed(2)} contre ${matin(chaud).toFixed(2)})`);
const lv = { ts: now, tin: 20, sp: 22, mode: 'manual', end: now + H, heat: true };
const spB = o => P.ppBuild(inp({ live: lv, ...o })).C.spBase;
check(spB({ ours: true })[0] !== 22 && spB({})[0] === 22 && P.ppOurs(lv, { mode: 'manual', sp: 22, end: now + H }) && !P.ppOurs(lv, { mode: 'manual', sp: 21, end: now + H }), 'consigne du pilotage non confondue avec le planning ; consigne choisie à la main respectée');

// ---- erreur habituelle du modèle ----
const M0 = { ...MR }; delete M0.bias;
check(!!MR.bias && P.pcMeanMae(BR) <= P.pcMeanMae(P.pcBacktest(M0, D, kCal, N)) + 0.03, `correction par tranche horaire (${P.pcMeanMae(P.pcBacktest(M0, D, kCal, N)).toFixed(3)} → ${P.pcMeanMae(BR).toFixed(3)})`);
check(SEL.tdays === 6 && Object.values(SEL.res).every(x => x.B.runs === Object.values(SEL.res)[0].B.runs), 'épreuve : 6 jours, les mêmes pour les deux modèles');

// ---- dates Netatmo ----
const h0 = Math.floor(now / 1800e3) * 1800e3 - 4 * H;
const NR = P.ppNetatmoRows([{ beg_time: h0 / 1000 + 900, step_time: 1800, value: [[20.1, 20], [20.2, 20]] }], [{ beg_time: h0 / 1000 + 900, step_time: 1800, value: [[900], [1800]] }]);
check(JSON.stringify(NR.map(r => [r.ts - h0, r.tin, r.on])) === JSON.stringify([[0, 20.1, 0.5], [1800e3, 20.2, 1]]), 'Netatmo date au milieu de la demi-heure : ramené au début');
const RA = P.ppRealign([{ ts: h0 + 900e3, sc: 1800e3, tin: 20, sp: 19, on: null }, { ts: h0 + 900e3 + 400e3, sc: 1800e3, tin: 21, sp: 19, on: 0.4 }]);
check(RA.length === 1 && RA[0].ts === h0 && RA[0].tin === 20 && RA[0].on === 0.4, 'anciennes lignes en double réunies sur la demi-heure ronde');

// ---- recalcul appli fermée : même plan que l'appli avec les mêmes mesures ----
// contexte pris 6 h plus tôt, puis complété par ce que le service a mesuré
const nA = N - 24, cutD = X => X.slice(0, nA), DA = { ...D, n: nA, rooms: D.rooms.map(r => ({ ...r, T: cutD(r.T) })), th: { T: cutD(D.th.T) }, SP: cutD(SP), U: cutD(U), Te: cutD(Te), G: cutD(G) };
const ctx = JSON.parse(JSON.stringify(P.ppContext({ P: reg, M: MB, D: DA, w, dev: 2, url: '', off: { S0: 0.5 }, now: now - 6 * H })));
const qk = k => t0 / Q + k, bins = Object.fromEntries(D.rooms.map(r => [r.id, Array.from({ length: 24 }, (_, i) => [qk(nA + i), 3 * (r.T[nA + i] - (r.id === 'S0' ? 0.5 : 0)), 3])]));
const moy = (X, k) => (X[k] + X[k + 1]) / 2, dem = Array.from({ length: 12 }, (_, i) => nA + 2 * i), mid = (t0 + nA * Q) / 1000 + 900;
const room = [{ beg_time: mid, step_time: 1800, value: dem.map(k => [moy(Tth, k), moy(SP, k)]) }], boil = [{ beg_time: mid, step_time: 1800, value: dem.map(k => [moy(U, k) * 1800]) }];
const time = Array.from({ length: 80 }, (_, i) => (t0 + (N - 28) * Q) / 1000 + i * 3600), meteo = { hourly: { time, temperature_2m: time.map(s => fc(s * 1000, 't')), shortwave_radiation: time.map(s => fc(s * 1000, 'g')) } };
const liveB = { ts: now, tin: Tth[N - 1], sp: 20, mode: 'schedule', end: 0, heat: false };
const BG = P.ppBackground({ ctx, now, bins, room, boil, live: liveB, last: null, meteo });
console.log(`     appli fermée : ${BG.err || BG.sum} ; contexte ${Math.round(JSON.stringify(ctx).length / 1024)} Ko`);
// même calcul, côté appli
const at = (t, k) => { const i = Math.floor((t / 1000 - time[0]) / 3600), V = meteo.hourly[k === 't' ? 'temperature_2m' : 'shortwave_radiation']; return V[i] + (V[i + 1] - V[i]) * (t / 1000 - time[i]) / 3600; };
const DB = { ...D, th: { T: Tth.slice() }, SP: SP.slice(), U: U.slice(), Te: Te.slice(), G: G.slice() };
for (const k of dem) for (const X of [DB.th.T, DB.SP, DB.U]) X[k] = X[k + 1] = moy(X, k);
for (let k = 0; k < N; k++) { const t = t0 + (k + .5) * Q; if (t / 1000 >= time[0]) { DB.Te[k] = at(t, 't'); DB.G[k] = at(t, 'g'); } }
const BA = P.ppBuild(inp({ D: DB, fcAt: at, live: liveB })), OA = P.pcOptimize(BA.C), SA = P.ppSegments(BA.ts, OA.best.spR, BA.C.spBase, 2);
check(!BG.err && BG.src === 'fond' && JSON.stringify(BG.seg) === JSON.stringify(SA), 'recalcul appli fermée : mêmes consignes que l\'appli');
if (!BG.err && JSON.stringify(BG.seg) !== JSON.stringify(SA)) console.log(JSON.stringify(BG.seg), '\n', JSON.stringify(SA));
check(!!P.ppBackground({ ctx, now: now + 8 * 86400e3, bins, room, boil, live: liveB, meteo }).err && !!P.ppBackground({ ctx, now, bins: {}, room: [], boil: [], live: null, meteo }).err, 'contexte trop vieux ou aucune mesure récente : pas de plan');

// ---- absence : température choisie, volets fermés, retour ----
const abs = { ...reg, absFrom: now - H, absTo: now + 30 * H, absT: 16, absVol: true }, BV = P.ppBuild(inp({ P: abs })), OV = P.pcOptimize(BV.C);
const SV = P.ppSegments(BV.ts, OV.best.spR, BV.C.spBase, 2, BV.C.low), vac = BV.ts.map(t => t < now + 30 * H);
check(SV.some(x => x[2] === 16) && BV.C.g.every((v, m) => !vac[m] || v === 0) && BV.C.g.some(v => v > 0), 'absence : la consigne descend jusqu\'à 16 °C malgré la marge et la borne basse ; volets fermés, pas de soleil');
const OL = P.pcOptimize(P.ppBuild(inp({ P: { ...abs, absTo: now + 90 * H, absVol: false } })).C);
check(OL.best.E < 0.8 * O1.best.E, `longue absence, même soleil : moins de chauffe (${OL.best.E.toFixed(1)} h contre ${O1.best.E.toFixed(1)} h)`);
const J11 = new Date(2026, 11, 2, 11).getTime();
check(P.ppOcc({ ...reg, absFrom: J11 - 48 * H, absTo: J11 }, J11 + H) === 'retour' && P.ppOcc({ ...reg, absFrom: J11 - 48 * H, absTo: J11 }, J11 - H) === 'vac' && P.ppOcc(reg, J11) === 'jour', 'retour d\'absence : 2 h où le confort compte autant qu\'au lever');
const n1 = P.ppAbsNote(abs, now), n2 = P.ppAbsNote({ ...abs, absTo: now + 50 * H, absHist: n1 }, now), n3 = P.ppAbsNote({ ...reg, absHist: n2 }, now);
check(n1.length === 1 && n2.length === 1 && n2[0].b === now + 50 * H && n3.length === 1 && n3[0].b === now, 'absence notée une fois, prolongée, puis arrêtée si les dates sont effacées');
const DS = { ...D, skip: new Uint8Array(N).fill(1, N - 4 * 96) }, WS = P.pcTestWindows(DS, 0, N - 1, 3);
check(WS.length === 3 && WS.every(k => k + 192 <= N - 4 * 96), 'jours d\'absence écartés de l\'épreuve');
const SK = await P.pcCalibrateBest(DS, 0, N - 1, 3), KP = await P.pcCalibrateBest(DS, 0, N - 1, 3, async () => {}, 'rc');
check(SK && SK.tdays === 6 && KP.kind === (SK.cmp.pc < 0.9 * SK.cmp.rc ? 'pc' : 'rc'), 'modèle changé seulement s\'il se trompe 10 % de moins');
// absence prolongée depuis la notification et planning Netatmo relu, appli fermée
const homes = { homes: [{ id: 'H', rooms: [{ id: 'R' }], schedules: [{ selected: true, type: 'therm', name: 'N', zones: [{ id: 1, rooms: [{ id: 'R', therm_setpoint_temperature: 18 }] }], timetable: [{ m_offset: 0, zone_id: 1 }] }] }] };
const ctxA = { ...ctx, P: { ...ctx.P, absFrom: now - 20 * H, absTo: now + H, absT: 16, absVol: true } }, I0 = { now, bins, room, boil, live: liveB, last: null, meteo };
const BX = P.ppBackground({ ...I0, ctx: ctxA, absTo: now + 60 * H }), BY = P.ppBackground({ ...I0, ctx: ctxA }), BH = P.ppBackground({ ...I0, ctx, homes, roomId: 'R' });
check(!BX.err && Math.max(...BX.pl.map(x => x[2])) <= Math.max(...BY.pl.map(x => x[2])) && BX.pl.filter(x => x[2] === 16).length > BY.pl.filter(x => x[2] === 16).length, 'absence prolongée : prise en compte appli fermée');
check(!BH.err && /planning 18,0/.test(BH.sum), 'planning Netatmo relu : pris en compte appli fermée');

// ---- plans stables ----
const b0 = P.ppBuild(inp()), o0 = P.pcOptimize(b0.C), pl0 = P.ppBlocks(b0.ts, b0.C.blocks, o0.vals), froid = (t, k) => fc(t, k) - (k === 't' ? 0.3 : 0);
const ec = prev => { const b = P.ppBuild(inp({ fcAt: froid, prev })), o = P.pcOptimize(b.C); return [o.vals.filter((v, i) => v !== o0.vals[i]).length, o.best.total]; };
const [e1, tt1] = ec(null), [e2, tt2] = ec(pl0);
check(e2 <= e1 && tt2 <= tt1 + Math.max(0.2, 0.03 * tt1) + 1e-6, `météo à peine changée : ${e2} consigne(s) modifiée(s) au lieu de ${e1}, coût total ${tt1.toFixed(2)} → ${tt2.toFixed(2)}`);

// ---- consommation selon le froid, thermostat ----
const net = [], lk = []; for (let i = 0; i < 1500; i++) { const ts = t0 + i * 1800e3, te = 5 + 6 * Math.sin(i / 60), on = i % 3 ? 0 : 1; net.push({ ts, on }); lk.push({ ts, w: 400 + (on ? (te < 5 ? 3500 : 1300) : 0) }); }
const PW = P.ppPowerFit(net, lk, ts => 5 + 6 * Math.sin((ts - t0) / 1800e3 / 60));
check(PW && PW.kw[0] > 2.9 && PW.kw[4] < 1.4 && PW.kw.every((v, i) => !i || v <= PW.kw[i - 1]) && P.ppKw({ pow: PW }, -5) === PW.kw[0] && P.ppKw({}, 20) === 1.2, 'consommation selon le froid apprise du compteur : ' + (PW && PW.kw.join(' ')));
check(P.ppPowerFit(net.slice(0, 20), lk, () => 5) === null, 'trop peu de mesures du compteur : valeurs de départ');
check(P.pcThermo(MR, -0.6, 20, 5) === 0, 'thermostat : aucune chauffe 0,6 °C au-dessus de la consigne');
// ---- bilan : gain du pilotage et alertes (js/bilan-calcul.js) ----
{
  const B = new Function((await lire('bilan-calcul.js')) + '\n;return {bcFit,bcGain,bcDays,bcHeat,bcWeather,bcWear,bcBackup,bcYmd,bcForecast,bcEmpty,BC_CUT};')();
  const J = 86400e3, vrai = d => 10.5 - 0.5 * d.te - 0.07 * d.te1 - 0.01 * d.g;
  const jours = (t, n, f) => { let p = 6; return Array.from({ length: n }, (_, i) => { const te = 6 + 5 * Math.sin(i / 9) + 4 * rnd(), d = { d: B.bcYmd(t + i * J + 12 * 3600e3), ts: t + i * J, te, te1: p, g: 60 + 50 * Math.sin(i / 3), tin: 21 }; p = te; d.on = Math.max(0, vrai(d) * f + 1.5 * rnd()); return d; }); };
  const nov = new Date(2025, 10, 1).getTime(), R = B.bcFit(jours(nov, 150, 1)), kw = te => te < 5 ? 2.5 : 1.4;
  check(R && Math.abs(R.b[1] + 0.5) < 0.05 && Math.abs(R.b[3] + 0.01) < 0.004, `repère retrouvé (${R && R.b.map(v => v.toFixed(3)).join(' ; ')})`);
  check(B.bcFit(jours(nov, 60, 1)) === null, 'repère refusé sur un historique trop court');
  const [g0, g1, g2] = [1, 0.7, 1.3].map(f => B.bcGain(jours(B.BC_CUT, 30, f), R, kw));
  check(!g0.sure && g1.sure && g1.d < 0 && !B.bcWear(g0).bad && B.bcWear(g2).bad, `gain : rien à froid égal (${g0.d.toFixed(0)} ± ${g0.m.toFixed(0)} kWh), 30 % de moins prouvé (${g1.d.toFixed(0)}), 30 % de plus signalé comme usure`);
  const t0 = new Date(2026, 11, 22).getTime(), net = Array.from({ length: 96 }, (_, i) => ({ ts: t0 + i * 1800e3, sc: 1800e3, tin: 20, on: 0.25 }));
  const D2 = B.bcDays(B.bcHeat(net), B.bcWeather(net.map(r => r.ts), net.map((_, i) => i < 48 ? 4 : 8), net.map(() => 50)), 48);
  check(D2.length === 1 && D2[0].on === 6 && D2[0].te === 8 && D2[0].te1 === 4, 'journées : chauffe, froid du jour et de la veille');
  const ap = B.bcBackup([{ h: 2, on: 1, te: 2 }, { h: 2, on: 1, te: 8 }], te => te < 5 ? 2.6 : 1.5);
  check(Math.abs(ap.kwh - 2.2) < 1e-9 && ap.h === 2, 'appoint compté par grand froid seulement');
  const F = B.bcForecast([{ t0: 1800e3 * 4, T: { a: [5, 6] } }, { t0: 0, T: { a: [1, 2, 3, 4, 4.5] } }], 'a', 0, 8);
  check(JSON.stringify(F) === '[null,1,2,3,4,4.5,6,null]', 'prévu : l\'instantané le plus ancien gagne');
  const now = t0 + 2 * J, x = { a: t0, b: t0 + 6 * J };
  check(B.bcEmpty(x, net, 16, now).bad && !B.bcEmpty(x, net, 19, now).bad && B.bcEmpty({ a: t0, b: now + J / 2 }, net, 16, now) === null, 'absence : alerte si la maison chauffe, pas pendant la remontée du retour');
}

console.log(fails.length ? `\n${fails.length} échec(s)` : '\nTout est bon.');
process.exit(fails.length ? 1 : 0);
