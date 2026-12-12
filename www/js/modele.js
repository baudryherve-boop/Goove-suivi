'use strict';
// ---------- Modèle de la maison (phase 3) ----------
// 1. Distance « à pied » : la chaleur se diffuse dans une pièce, passe par les portes
//    ouvertes (un peu par les portes fermées) et très peu à travers les murs.
// 2. Parois froides : chaque mur extérieur, vitrage et porte d'entrée rafraîchit sa zone
//    selon sa résistance (U) et l'écart avec l'extérieur ; les volets fermés isolent les vitrages.
// 3. Soleil : le rayonnement direct qui frappe un vitrage réchauffe sa zone, sauf volets fermés.

// Paramètres du modèle : valeurs par défaut, modifiables dans Réglages (settings.thermo)
const THERMO_DEF = { uMur: 0.5, uw: 1.3, rVolet: 0.19, uPorte: 1.5, g: 0.6, hi: 7.7, wallCost: 8, doorShut: 4, cSurf: 110, surf: 130, fRsi: 0.7, kSun: 0.004 };
const thermo = Object.assign({}, THERMO_DEF, settings.thermo || {});
const saveThermo = () => { settings.thermo = { ...thermo }; saveSettings(); if (typeof model !== 'undefined' && model) model.fields.clear(); };
const ORIENT = { nord: 0, est: 90, sud: 180, ouest: 270 };
const ROOM_W = { sejour: 1.3, cuisine: 0.8, degagement: 0.6, bains: 0.4, patio: 0.4, wc: 0.2, cellier: 0.2 };
let model = null;

function parseModel(doc) {
  const pts = el => el.getAttribute('points').trim().split(/\s+/).map(q => q.split(',').map(Number));
  const ln = el => ['x1', 'y1', 'x2', 'y2'].map(k => +el.getAttribute(k));
  const env = doc.querySelector('#enveloppe');
  const num = (el, a) => { const v = el && el.getAttribute(a); return v == null || v === '' ? null : +v; };
  geo.env = env ? pts(env) : null;
  geo.windows = [...doc.querySelectorAll('#vitrages line')].map(l => ({ id: l.id, seg: ln(l), o: l.getAttribute('data-orientation'), az: l.getAttribute('data-volet') === 'non' && /intérieur/.test(l.getAttribute('data-orientation') || '') ? null : ORIENT[l.getAttribute('data-orientation')], room: l.getAttribute('data-piece'), u: num(l, 'data-u'), volet: l.getAttribute('data-volet') !== 'non', allege: num(l, 'data-allege'), haut: num(l, 'data-haut') }));
  geo.uMurSvg = num(env, 'data-u');
  geo.doors = [...doc.querySelectorAll('#portes line')].map(l => ({ id: l.id, seg: ln(l), ext: l.hasAttribute('data-exterieure'), rooms: (l.getAttribute('data-entre') || l.getAttribute('data-piece') || '').split(/\s+/), u: num(l, 'data-u') }));
  for (const r of geo.rooms) { const el = doc.getElementById(r.id); r.hsp = num(el, 'data-hsp'); r.usage = num(el, 'data-usage'); }
  geo.roofs = [...doc.querySelectorAll('#vitrages-toit polygon')].map(p => ({ room: p.getAttribute('data-piece'), u: num(p, 'data-u') }));
  const pac = doc.querySelector('#pac-air-air'); geo.pac = pac ? pac.getAttribute('data-piece') : null;
}
function segDist(x, y, [x1, y1, x2, y2]) {
  const dx = x2 - x1, dy = y2 - y1, L = dx * dx + dy * dy, t = L ? clamp(((x - x1) * dx + (y - y1) * dy) / L, 0, 1) : 0;
  return Math.hypot(x - x1 - t * dx, y - y1 - t * dy);
}
const doorOpen = d => !(carte.doors && carte.doors[geo.doors[d].id] === false);
const doorKey = () => geo.doors.map((d, k) => d.ext ? '' : doorOpen(k) ? 1 : 0).join('');

function modelInit() {
  if (!geo.env) return;
  const { nx, ny, room } = grid, N = nx * ny, cx = i => (i + .5) * CELL;
  const inEnv = new Uint8Array(N), doorCell = new Int16Array(N).fill(-1);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = j * nx + i, x = cx(i), y = cx(j);
    if (room[c] >= 0 || inPoly(x, y, geo.env)) inEnv[c] = 1;
    let best = 36;
    geo.doors.forEach((d, k) => { if (d.ext) return; const dd = segDist(x, y, d.seg); if (dd < best) { best = dd; doorCell[c] = k; } });
  }
  // échantillons de paroi le long de l'enveloppe (tous les 40 cm), rattachés à la cellule de pièce la plus proche
  const E = geo.env, area = E.reduce((a, p, k) => { const q = E[(k + 1) % E.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0), sgn = area > 0 ? 1 : -1;
  const samples = [];
  for (let k = 0; k < E.length; k++) {
    const [x1, y1] = E[k], [x2, y2] = E[(k + 1) % E.length], L = Math.hypot(x2 - x1, y2 - y1), n = Math.max(1, Math.round(L / 40));
    const nxo = sgn * (y2 - y1) / L, nyo = -sgn * (x2 - x1) / L;      // normale sortante
    const azWall = (Math.atan2(nxo, -nyo) / RAD + 360) % 360;
    for (let m = 0; m < n; m++) {
      const x = x1 + (x2 - x1) * (m + .5) / n, y = y1 + (y2 - y1) * (m + .5) / n;
      const win = geo.windows.find(w => w.az != null && segDist(x, y, w.seg) < 12);
      const door = geo.doors.find(d => d.ext && segDist(x, y, d.seg) < 12);
      let cell = -1;
      for (let s = 10; s <= 80 && cell < 0; s += 7) { const c = roomAt(x - nxo * s, y - nyo * s); if (c >= 0) { const i = Math.floor((x - nxo * s) / CELL), j = Math.floor((y - nyo * s) / CELL); cell = j * nx + i; } }
      if (cell < 0) continue;
      const kind = win ? 'vitre' : door ? 'porte' : 'mur', lam = win ? 60 : 35, near = [];
      const r = room[cell], i0 = Math.floor(x / CELL), j0 = Math.floor(y / CELL), R = Math.ceil(3 * lam / CELL);
      for (let j = Math.max(0, j0 - R); j <= Math.min(ny - 1, j0 + R); j++) for (let i = Math.max(0, i0 - R); i <= Math.min(nx - 1, i0 + R); i++) {
        const c = j * nx + i; if (room[c] !== r) continue;
        const d = Math.hypot(cx(i) - x, cx(j) - y); if (d < 3 * lam) near.push(c, Math.exp(-d / lam) * L / n / 40);
      }
      if (win) { win.paz = azWall; win.nx = nxo; win.ny = nyo; }
      samples.push({ x, y, kind, az: azWall, wid: win ? win.id : null, uOwn: win ? win.u : kind === 'porte' ? door.u : geo.uMurSvg, cell, near });
    }
  }
  const roofRooms = geo.roofs.map(r => ({ idx: geo.rooms.findIndex(q => q.id === r.room), u: r.u }));
  model = { inEnv, doorCell, samples, roofRooms, fields: new Map(), base: new Float32Array(N), corr: new Float32Array(N), wsum: new Float32Array(N) };
}

// ----- distance à pied (Dijkstra sur la grille) -----
function geoField(px, py) {
  const { nx, ny, room } = grid, i0 = clamp(Math.floor(px / CELL), 0, nx - 1), j0 = clamp(Math.floor(py / CELL), 0, ny - 1);
  const key = i0 + ',' + j0 + '|' + doorKey() + '|' + thermo.wallCost + ',' + thermo.doorShut;
  if (model.fields.has(key)) return model.fields.get(key);
  const N = nx * ny, dist = new Float64Array(N).fill(Infinity), { inEnv, doorCell } = model;
  const heap = [], push = (d, c) => { heap.push([d, c]); let k = heap.length - 1; while (k) { const p = (k - 1) >> 1; if (heap[p][0] <= heap[k][0]) break; [heap[p], heap[k]] = [heap[k], heap[p]]; k = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let k = 0; for (;;) { const a = 2 * k + 1, b = a + 1; let m = k; if (a < heap.length && heap[a][0] < heap[m][0]) m = a; if (b < heap.length && heap[b][0] < heap[m][0]) m = b; if (m === k) break; [heap[m], heap[k]] = [heap[k], heap[m]]; k = m; } } return top; };
  const s0 = j0 * nx + i0; dist[s0] = 0; push(0, s0);
  const NB = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414]];
  while (heap.length) {
    const [d, a] = pop(); if (d > dist[a]) continue;
    const i = a % nx, j = (a - i) / nx;
    for (const [di, dj, st] of NB) {
      const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
      const b = jj * nx + ii; if (!inEnv[b]) continue;
      let mult = 1;
      if (room[a] !== room[b] || room[b] < 0) { const dc = doorCell[a] >= 0 ? doorCell[a] : doorCell[b]; mult = dc >= 0 ? (doorOpen(dc) ? 1 : thermo.doorShut) : thermo.wallCost; }
      const nd = d + st * CELL * mult;
      if (nd < dist[b]) { dist[b] = nd; push(nd, b); }
    }
  }
  if (model.fields.size > 40) model.fields.clear();
  model.fields.set(key, dist); return dist;
}
const cellOf = (x, y) => clamp(Math.floor(y / CELL), 0, grid.ny - 1) * grid.nx + clamp(Math.floor(x / CELL), 0, grid.nx - 1);

// conditions extérieures à un instant (mesure Open-Meteo la plus proche)
function outdoorAt(ts) {
  const s = sensors.get('EXT'); if (!s || !s.data.length) return null;
  const t = ts == null ? Date.now() : ts, i = lowerBound(s.data, t + 1) - 1, p = s.data[Math.max(0, i)];
  if (!p || Math.abs(t - p.ts) > 3 * 3600e3) return null;
  let gd = p.gd, g = p.g;
  if (gd == null && typeof meteo !== 'undefined' && meteo && meteo.fc) { let best = null; for (const q of meteo.fc) if (!best || Math.abs(q.ts - t) < Math.abs(best.ts - t)) best = q; if (best && Math.abs(best.ts - t) < 2 * 3600e3) { gd = best.gd; g = best.g; } }
  return { t: p.t + off(s), gd: gd || 0, g: g || 0 };
}

function modelCompute(pts, ts) {
  const { nx, ny, room, T, U } = grid, N = nx * ny;
  const F = pts.map(p => geoField(p.x, p.y)), sc = pts.map(p => cellOf(p.x, p.y));
  // validation croisée et distance de référence, en distance à pied
  let e2 = 0;
  pts.forEach((p, k) => { let sw = 0, sv = 0; pts.forEach((q, m) => { if (m === k) return; const w = 1 / (F[m][sc[k]] ** 2 + EPS2); sw += w; sv += w * q.t; }); e2 += (sv / sw - p.t) ** 2; });
  const rms = pts.length < 3 ? 1 : Math.max(0.1, Math.sqrt(e2 / pts.length));
  const nn = pts.map((p, k) => Math.min(...pts.map((q, m) => m === k ? Infinity : F[m][sc[k]]))).sort((a, b) => a - b), D = Math.max(150, nn[nn.length >> 1] || 400);
  const base = model.base;
  for (let c = 0; c < N; c++) {
    if (room[c] < 0) continue;
    let sw = 0, sv = 0, dm = Infinity;
    for (let k = 0; k < pts.length; k++) { const d = F[k][c]; if (d < dm) dm = d; const w = 1 / (d * d + EPS2); sw += w; sv += w * pts[k].t; }
    base[c] = sv / sw; U[c] = rms * clamp(dm / D, 0.15, 1.5);
  }
  // parois, vitrages, soleil
  const corr = model.corr.fill(0), wsum = model.wsum.fill(0), out = carte.walls !== false ? outdoorAt(ts) : null;
  let info = null;
  if (out) {
    const t = ts == null ? Date.now() : ts, sp = sunPos(t), N0 = carte.north || 0, wc = {};
    for (const w of geo.windows) if (w.az != null && w.volet !== false) wc[w.id] = typeof winClosed === 'function' && winClosed(w.id, t);
    const nClosed = Object.values(wc).filter(Boolean).length, closed = nClosed > 0 && nClosed === Object.keys(wc).length;
    const dni = sp.el > 2 ? Math.min(900, out.gd / Math.sin(sp.el * RAD)) : 0;
    let sunOn = 0;
    for (const s of model.samples) {
      const tl = base[s.cell];
      const u0 = s.uOwn ?? (s.kind === 'vitre' ? thermo.uw : s.kind === 'porte' ? thermo.uPorte : thermo.uMur);
      const shut = s.kind === 'vitre' && wc[s.wid], u = shut ? 1 / (1 / u0 + thermo.rVolet) : u0;
      let dT = -(u / thermo.hi) * (tl - out.t);
      if (s.kind === 'vitre' && !shut && dni > 0) { const ci = Math.cos(sp.el * RAD) * Math.cos((sp.az - (s.az - N0)) * RAD); if (ci > 0) { dT += dni * ci * thermo.g * thermo.kSun; sunOn++; } }
      for (let k = 0; k < s.near.length; k += 2) { const c = s.near[k], w = s.near[k + 1]; corr[c] += w * dT; wsum[c] += w; }
    }
    for (const r of model.roofRooms) if (r.idx >= 0) for (let c = 0; c < N; c++) if (room[c] === r.idx) {
      const dT = -((r.u ?? thermo.uw) / thermo.hi) * (base[c] - out.t) * 0.5 + out.g * thermo.g * thermo.kSun * 0.7;
      corr[c] += dT * 0.6; wsum[c] += 0.4;
    }
    info = { ext: out.t, closed, nClosed, nWin: Object.keys(wc).length, sunOn, el: sp.el, az: sp.az, gd: out.gd };
  }
  let lo = Infinity, hi = -Infinity;
  for (let c = 0; c < N; c++) {
    if (room[c] < 0) continue;
    const t = T[c] = base[c] + (wsum[c] ? corr[c] / (1 + wsum[c]) : 0);
    if (t < lo) lo = t; if (t > hi) hi = t;
  }
  return { lo, hi, rms, D, info };
}

// ----- points de fixation : sur une cloison (sinon un mur extérieur), loin des portes et des fenêtres -----
let wallCache = { geo: null, list: null };
function wallCands(r) {
  if (wallCache.geo !== geo) wallCache = { geo, list: geo.rooms.map((_, k) => wallList(k)) };
  return wallCache.list[r] || [];
}
function wallList(r) {
  const room = geo.rooms[r], out = []; if (!room) return out;
  const P = room.pts, area = P.reduce((a, p, k) => { const q = P[(k + 1) % P.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0), sg = area > 0 ? 1 : -1;
  const envD = (px, py) => { let d = Infinity; const E = geo.env || []; for (let k = 0; k < E.length; k++) { const a = E[k], b = E[(k + 1) % E.length]; d = Math.min(d, segDist(px, py, [a[0], a[1], b[0], b[1]])); } return d; };
  for (let k = 0; k < P.length; k++) {
    const [x1, y1] = P[k], [x2, y2] = P[(k + 1) % P.length], L = Math.hypot(x2 - x1, y2 - y1); if (L < 60) continue;
    const nx = -sg * (y2 - y1) / L, ny = sg * (x2 - x1) / L;                     // normale vers l'intérieur de la pièce
    for (let s = 30; s <= L - 30; s += 10) {
      const wx = x1 + (x2 - x1) * s / L, wy = y1 + (y2 - y1) * s / L, px = wx + nx * 8, py = wy + ny * 8;
      if (roomAt(px, py) !== r) continue;
      const o = roomAt(wx - nx * 30, wy - ny * 30);
      if (o >= 0 && o !== r && !geo.rooms[o]) continue;
      const de = envD(wx, wy), ext = de < 40;
      if (!ext && de < 70) continue;                                                // angle avec un mur extérieur
      if (!ext && o < 0) continue;                                                  // pas de mur en face (pièce ouverte)
      if (geo.doors.some(d => segDist(wx, wy, d.seg) < 45)) continue;              // passage de porte
      if (geo.windows.some(w => segDist(wx, wy, w.seg) < 90)) continue;            // près d'un vitrage
      out.push({ x: px, y: py, r, ext, wall: ext ? 'mur extérieur' : o !== r ? 'cloison avec ' + geo.rooms[o].name : 'cloison' });
    }
  }
  return out;
}
function wallSpot(x, y, r, taken = []) {
  let best = null, bs = Infinity;
  for (const w of wallCands(r)) {
    let sc = Math.hypot(w.x - x, w.y - y) + (w.ext ? 250 : 0);                     // une cloison est préférable à un mur extérieur
    for (const q of taken) { const dq = Math.hypot(w.x - q.x, w.y - q.y); if (dq < 250) sc += (250 - dq) * 3; }   // pas deux sondes côte à côte
    if (sc < bs) { bs = sc; best = w; }
  }
  return best;
}

// ----- conseils de placement : k-moyennes pondérées par l'usage des pièces -----
let advCache = { key: '', res: null };
function placementAdvice(pts) {
  const n = Math.max(pts.length, 4), key = n + '|' + pts.map(p => p.x.toFixed(0) + ',' + p.y.toFixed(0)).join(';');
  if (advCache.key === key) return advCache.res;
  const { nx, ny, room } = grid, cells = [];
  // distance au mur extérieur le plus proche (on évite < 80 cm)
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = j * nx + i; if (room[c] < 0) continue;
    const x = (i + .5) * CELL, y = (j + .5) * CELL, id = geo.rooms[room[c]].id;
    const rr = geo.rooms[room[c]], w = rr.usage ?? (id.startsWith('chambre') ? 1 : id.startsWith('dressing') ? 0.3 : ROOM_W[id] ?? 0.5);
    let dw = Infinity; for (const s of model.samples) { const d = Math.hypot(x - s.x, y - s.y); if (d < dw) dw = d; }
    cells.push({ x, y, r: room[c], w, dw, door: model.doorCell[c] >= 0 });
  }
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) * (a.r === b.r ? 1 : 1.6);
  // départ : positions actuelles, complétées par les points les plus éloignés
  let C = pts.map(p => ({ x: p.x, y: p.y, r: p.room }));
  while (C.length < n) { let best = null, bd = -1; for (const c of cells) { const d = Math.min(...C.map(q => dist(c, q))) * c.w; if (d > bd) { bd = d; best = c; } } C.push({ x: best.x, y: best.y, r: best.r }); }
  const cost = cs => { let s = 0, W = 0; for (const c of cells) { s += c.w * Math.min(...cs.map(q => dist(c, q))); W += c.w; } return s / W; };
  const before = pts.length ? cost(pts.map(p => ({ x: p.x, y: p.y, r: p.room }))) : null;
  for (let it = 0; it < 20; it++) {
    const acc = C.map(() => ({ x: 0, y: 0, w: 0, rw: new Map() }));
    for (const c of cells) { let k = 0, bd = Infinity; C.forEach((q, m) => { const d = dist(c, q); if (d < bd) { bd = d; k = m; } }); const a = acc[k]; a.x += c.w * c.x; a.y += c.w * c.y; a.w += c.w; a.rw.set(c.r, (a.rw.get(c.r) || 0) + c.w); }
    C = acc.map((a, k) => {
      if (!a.w) return C[k];
      const r = [...a.rw.entries()].sort((p, q) => q[1] - p[1])[0][0], gx = a.x / a.w, gy = a.y / a.w;
      // point admissible le plus proche du barycentre : dans la pièce dominante, à 80 cm des murs extérieurs, hors passage de porte
      // point de fixation le plus proche du barycentre, sur un mur de la pièce dominante
      const ws = wallSpot(gx, gy, r); if (ws) return ws;
      let best = null, bd = Infinity;
      for (const c of cells) { if (c.r !== r || c.door) continue; const pen = c.dw < 80 ? 400 : 0, d = Math.hypot(c.x - gx, c.y - gy) + pen; if (d < bd) { bd = d; best = c; } }
      return best ? { x: best.x, y: best.y, r } : C[k];
    });
  }
  // départ sans mur (sonde actuelle) : on la ramène sur un mur, sans doublon
  const taken = []; C = C.map(t => { const w = t.wall ? t : wallSpot(t.x, t.y, t.r, taken); if (w) taken.push(w); return w || t; });
  const after = cost(C);
  // association sonde actuelle → cible (toutes les permutations, n ≤ 6)
  let assign = C.map((_, k) => k);
  if (pts.length) {
    const perm = a => a.length <= 1 ? [a] : a.flatMap((v, i) => perm([...a.slice(0, i), ...a.slice(i + 1)]).map(r => [v, ...r]));
    let bs = Infinity;
    for (const p of perm(C.map((_, k) => k))) { const s = pts.reduce((acc, q, k) => acc + Math.hypot(q.x - C[p[k]].x, q.y - C[p[k]].y), 0); if (s < bs) { bs = s; assign = p; } }
  }
  const res = { targets: C, assign, before, after };
  advCache = { key, res }; return res;
}
