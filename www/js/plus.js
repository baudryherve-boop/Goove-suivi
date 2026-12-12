'use strict';
// ---------- Carte : capteurs supplémentaires et propositions (PR 9) ----------
// Sondes supplémentaires placées là où les écarts sont grands ; fiche d'une pièce au toucher ;
// écart à la consigne et carte d'humidité (rendu dans carte.js) ; flux de chaleur ; alertes
// dessinées sur la carte ; effet des occupants ; étalonnage automatique du modèle ;
// plein écran paysage ; deux moments côte à côte ; partage d'une image ; options repliables.

if (carte.extra == null) carte.extra = 2;
const plus = { sheet: -1, cmp: null, extraKey: '', extraRes: null, fs: false };

// ===================== humidité et buée =====================
function humAt(s, ts) {
  if (ts == null) return hc(s);
  const arr = hist.rows ? (hist.rows.get(s.id) || []) : s.data, i = lowerBound(arr, ts + 1) - 1;
  if (i < 0 || ts - arr[i].ts > 30 * 60e3 || arr[i].h == null) return null;
  return clamp(arr[i].h + offH(s), 0, 100);
}
// l'humidité absolue varie peu dans un logement : on l'interpole entre les sondes,
// puis on la ramène à la température locale de chaque maille (coins froids = plus humides)
function humField(pts, ts) {
  const { nx, ny, room, T, H } = grid, ah = [];
  for (const p of pts) { const h = humAt(p.s, ts); if (h != null) ah.push({ x: p.x, y: p.y, t: absHum(p.t, h) }); }
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = j * nx + i; if (room[c] < 0) continue;
    if (!ah.length) { H[c] = NaN; continue; }
    const a = idw((i + .5) * CELL, (j + .5) * CELL, ah), t = T[c];
    H[c] = clamp(100 * a * (273.15 + t) / 216.7 / psat(t), 0, 100);
  }
}
// fenêtres où la vitre intérieure passe sous le point de rosée
function bueeWins(ts) {
  const out = typeof outdoorAt === 'function' ? outdoorAt(ts) : null; if (!out || !geo.windows) return [];
  const t = ts ?? Date.now(), res = [];
  for (const w of geo.windows) {
    if (w.az == null) continue;
    const mx = (w.seg[0] + w.seg[2]) / 2 - (w.nx || 0) * 40, my = (w.seg[1] + w.seg[3]) / 2 - (w.ny || 0) * 40, c = cellOf(mx, my);
    const ti = grid.T[c], hi = grid.H[c]; if (!(hi >= 0) || !(ti === ti)) continue;
    const shut = typeof winClosed === 'function' && winClosed(w.id, t), u0 = w.u ?? thermo.uw, u = shut ? 1 / (1 / u0 + thermo.rVolet) : u0;
    const sv = ti - u / thermo.hi * (ti - out.t), td = dew(ti, hi);
    if (sv <= td + 0.5) res.push({ w, sv, td });
  }
  return res;
}
function humNote(st) {
  const { room, H } = grid; let n = 0, s = 0, hi = 0;
  for (let c = 0; c < H.length; c++) if (room[c] >= 0 && H[c] >= 0) { n++; s += H[c]; if (H[c] > hi) hi = H[c]; }
  if (!n) return 'Pas de mesure d\'humidité.';
  const bw = bueeWins(frameTs());
  return `Humidité relative estimée : ${fmt(s / n, 0)} % en moyenne, jusqu'à ${fmt(hi, 0)} % près des parois froides. ` +
    (bw.length ? `💧 Buée probable sur ${bw.length} vitrage(s) : ${[...new Set(bw.map(b => geo.rooms.find(r => r.id === b.w.room)?.name || b.w.room))].join(', ')}.` : 'Pas de buée attendue sur les vitrages.') + ' Idéal : 40 à 60 %.';
}

// ===================== moyennes par pièce =====================
function roomMeans() {
  const { room, T } = grid, s = new Float64Array(geo.rooms.length), n = new Uint32Array(geo.rooms.length), lo = geo.rooms.map(() => Infinity), hi = geo.rooms.map(() => -Infinity);
  for (let c = 0; c < T.length; c++) { const r = room[c]; if (r < 0) continue; s[r] += T[c]; n[r]++; if (T[c] < lo[r]) lo[r] = T[c]; if (T[c] > hi[r]) hi[r] = T[c]; }
  return geo.rooms.map((_, r) => ({ t: n[r] ? s[r] / n[r] : NaN, lo: lo[r], hi: hi[r], cells: n[r] }));
}
const roomIdx = id => geo.rooms.findIndex(r => r.id === id);
const winArea = w => { const L = Math.hypot(w.seg[2] - w.seg[0], w.seg[3] - w.seg[1]); return L / 100 * ((w.haut ?? 215) - (w.allege ?? (L >= 230 ? 0 : 90))) / 100; };

// ===================== flux de chaleur =====================
function arrow(c, x1, y1, x2, y2, w, col) {
  const a = Math.atan2(y2 - y1, x2 - x1), h = 5 + w * 1.6;
  c.strokeStyle = c.fillStyle = col; c.lineWidth = w; c.lineCap = 'round';
  c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2 - Math.cos(a) * h * .6, y2 - Math.sin(a) * h * .6); c.stroke();
  c.beginPath(); c.moveTo(x2, y2); c.lineTo(x2 - Math.cos(a - .45) * h, y2 - Math.sin(a - .45) * h); c.lineTo(x2 - Math.cos(a + .45) * h, y2 - Math.sin(a + .45) * h); c.closePath(); c.fill();
}
function fluxData(ts) {
  const M = roomMeans(), out = typeof outdoorAt === 'function' ? outdoorAt(ts) : null, t = ts ?? Date.now(), res = { doors: [], wins: [], rooms: [] };
  geo.doors.forEach((d, k) => {
    if (d.ext || d.rooms.length < 2) return; const a = roomIdx(d.rooms[0]), b = roomIdx(d.rooms[1]); if (a < 0 || b < 0) return;
    const dT = M[a].t - M[b].t; if (!(Math.abs(dT) >= 0.2)) return;
    res.doors.push({ d, from: dT > 0 ? a : b, to: dT > 0 ? b : a, dT: Math.abs(dT), open: doorOpen(k) });
  });
  if (out && model) {
    const sp = sunPos(t), dni = sp.el > 2 ? Math.min(900, out.gd / Math.sin(sp.el * RAD)) : 0, N0 = carte.north || 0;
    const per = geo.rooms.map(() => ({ mur: 0, vit: 0, sun: 0 }));
    for (const w of geo.windows) {
      if (w.az == null || w.paz == null) continue; const r = roomIdx(w.room); if (r < 0) continue;
      const shut = typeof winClosed === 'function' && winClosed(w.id, t), u0 = w.u ?? thermo.uw, u = shut ? 1 / (1 / u0 + thermo.rVolet) : u0, A = winArea(w);
      const loss = u * A * (M[r].t - out.t), ci = Math.cos(sp.el * RAD) * Math.cos((sp.az - (w.paz - N0)) * RAD), gain = !shut && dni > 0 && ci > 0 ? dni * ci * thermo.g * A : 0;
      res.wins.push({ w, loss, gain }); per[r].vit += loss; per[r].sun += gain;
    }
    for (const s of model.samples) if (s.kind !== 'vitre') { const r = grid.room[s.cell]; if (r < 0) continue; const hsp = (geo.rooms[r].hsp || 250) / 100, u = s.uOwn ?? (s.kind === 'porte' ? thermo.uPorte : thermo.uMur); per[r].mur += u * 0.4 * (s.kind === 'porte' ? 2.15 : hsp) * (M[r].t - out.t); }
    res.rooms = per.map((p, r) => ({ r, ...p, tot: p.mur + p.vit - p.sun })); res.ext = out.t;
  }
  return res;
}
function drawFlux(c, X, Y, ts) {
  const F = fluxData(ts), K = c.canvas.clientWidth / 900;
  c.save();
  for (const f of F.doors) {
    const [x1, y1, x2, y2] = f.d.seg, mx = (x1 + x2) / 2, my = (y1 + y2) / 2, L = Math.hypot(x2 - x1, y2 - y1) || 1;
    let nx = -(y2 - y1) / L, ny = (x2 - x1) / L; const [tx, ty] = roomAnchor(geo.rooms[f.to], f.to); if ((tx - mx) * nx + (ty - my) * ny < 0) { nx = -nx; ny = -ny; }
    const len = (18 + Math.min(3, f.dT) * 14) * Math.max(.6, K), w = f.open ? 2 + Math.min(3, f.dT) * 2 : 1.5;
    arrow(c, X(mx) - nx * len / 2, Y(my) - ny * len / 2, X(mx) + nx * len / 2, Y(my) + ny * len / 2, w, f.open ? '#ff5a36' : '#ff5a3688');
  }
  for (const f of F.wins) {
    const [x1, y1, x2, y2] = f.w.seg, mx = X((x1 + x2) / 2), my = Y((y1 + y2) / 2), nx = f.w.nx, ny = f.w.ny;
    if (f.loss > 5) { const w = clamp(f.loss / 40, 1.5, 7), len = clamp(14 + f.loss / 6, 14, 46) * Math.max(.6, K); arrow(c, mx - nx * 6, my - ny * 6, mx + nx * len, my + ny * len, w, '#56b4e9'); }
    if (f.gain > 20) { const w = clamp(f.gain / 120, 1.5, 7), len = clamp(14 + f.gain / 25, 14, 46) * Math.max(.6, K); arrow(c, mx + nx * (len + 6), my + ny * (len + 6), mx - nx * 4, my - ny * 4, w, '#ffd166'); }
  }
  if (F.rooms.length) {
    c.font = `600 ${K < .6 ? 9 : 11}px system-ui,sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
    for (const r of F.rooms) { if (Math.abs(r.tot) < 15) continue; const [x, y] = roomAnchor(geo.rooms[r.r], r.r), t = (r.tot > 0 ? '−' : '+') + fmt(Math.abs(r.tot), 0) + ' W'; c.lineWidth = 3; c.strokeStyle = '#0d1117cc'; const dy = carte.layers.noms ? 38 : 24; c.strokeText(t, X(x), Y(y) + dy); c.fillStyle = r.tot > 0 ? '#9fd3ff' : '#ffd166'; c.fillText(t, X(x), Y(y) + dy); }
  }
  c.restore();
  return F;
}

// ===================== alertes dessinées =====================
function sensorAlerts(s, ts) {
  const out = [], now = ts ?? Date.now(), al = typeof alerts !== 'undefined' ? alerts : { drop: 1.5, dropMin: 10, battery: 15 };
  if (ts == null && isStale(s)) out.push(['⚠️', 'muet depuis ' + Math.round((Date.now() - s.ts) / 60e3) + ' min']);
  if (s.b != null && s.b <= al.battery) out.push(['🔋', `pile ${s.b} %`]);
  const arr = s.data, i1 = lowerBound(arr, now + 1) - 1;
  if (i1 >= 0) { const i0 = lowerBound(arr, now - al.dropMin * 60e3); let mx = -Infinity; for (let i = i0; i <= i1; i++) mx = Math.max(mx, arr[i].t); if (mx - arr[i1].t >= al.drop) out.push(['❄️', `chute de ${fmt(mx - arr[i1].t)} °C en ${al.dropMin} min`]); }
  const h = humAt(s, ts); if (h != null && h >= 70) out.push(['💧', `humidité ${fmt(h, 0)} %`]);
  return out;
}
function drawAlerts(c, X, Y, ts, pts) {
  c.save(); c.font = '13px system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
  const badge = (x, y, e) => { c.fillStyle = '#ffffffe6'; c.beginPath(); c.arc(x, y, 10, 0, 7); c.fill(); c.strokeStyle = '#d7301f'; c.lineWidth = 2; c.stroke(); c.fillStyle = '#000'; c.fillText(e, x, y + 1); };
  for (const p of pts) sensorAlerts(p.s, ts).forEach(([e], k) => badge(X(p.x) + 14 + k * 21, Y(p.y) + 14, e));
  if (grid.H && carte.mode === 'h') for (const b of bueeWins(ts)) badge(X((b.w.seg[0] + b.w.seg[2]) / 2) - b.w.nx * 16, Y((b.w.seg[1] + b.w.seg[3]) / 2) - b.w.ny * 16, '💧');
  c.restore();
}

// ===================== sondes supplémentaires (là où les écarts sont grands) =====================
function gradField(T) {
  const { nx, ny, room } = grid, G = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = j * nx + i, r = room[c]; if (r < 0) continue;
    const v = (di, dj) => { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) return T[c]; const q = jj * nx + ii; return room[q] === r ? T[q] : T[c]; };
    G[c] = Math.hypot(v(1, 0) - v(-1, 0), v(0, 1) - v(0, -1)) / (2 * CELL / 100);   // °C par mètre
  }
  return G;
}
function extraPlan(pts, n) {
  const hr = Math.floor(Date.now() / 3600e3), key = n + '|' + hr + '|' + pts.map(p => p.x.toFixed(0) + ',' + p.y.toFixed(0)).join(';') + '|' + (useModel() ? 1 : 0);
  if (plus.extraKey === key) return plus.extraRes;
  const { nx, ny, room } = grid, N = nx * ny, Gs = new Float32Array(N); let used = 0;
  // écarts : gradient moyen sur les dernières 24 h (6 instants)
  for (let k = 0; k < 6; k++) {
    const t = k ? Date.now() - k * 4 * 3600e3 : null, p = points(t); if (p.length < 2) continue;
    useModel() ? modelCompute(p, t) : compute(p); const G = gradField(grid.T); for (let c = 0; c < N; c++) Gs[c] += G[c]; used++;
  }
  // remet le champ de l'instant affiché
  const pf = points(frameTs()); if (pf.length >= 2) useModel() ? modelCompute(pf, frameTs()) : compute(pf);
  const cells = []; let gsum = 0, gn = 0;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = j * nx + i; if (room[c] < 0) continue;
    const x = (i + .5) * CELL, y = (j + .5) * CELL, rr = geo.rooms[room[c]], id = rr.id, g = used ? Gs[c] / used : 0; gsum += g; gn++;
    const u = rr.usage ?? (id.startsWith('chambre') ? 1 : id.startsWith('dressing') ? 0.3 : ROOM_W[id] ?? 0.5);
    let dw = Infinity; if (model) for (const s of model.samples) { const d = Math.hypot(x - s.x, y - s.y); if (d < dw) dw = d; }
    cells.push({ x, y, r: room[c], u, g, dw, door: model ? model.doorCell[c] >= 0 : false });
  }
  const gm = gsum / (gn || 1) || 1;
  for (const c of cells) c.w = c.u * (0.25 + c.g / gm);
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) * (a.r === b.r ? 1 : 1.6);
  const cur = cells.map(c => pts.length ? Math.min(...pts.map(p => dist(c, { x: p.x, y: p.y, r: p.room }))) : 2000);
  const cost = d => { let s = 0, W = 0; cells.forEach((c, k) => { s += c.w * d[k]; W += c.w; }); return s / W; };
  const before = cost(cur), picks = [];
  for (let m = 0; m < n; m++) {
    let best = null, bg = 0;
    for (let k = 0; k < cells.length; k += 3) {
      const q = cells[k]; if (q.door || q.dw < 80) continue; let gain = 0;
      for (let i = 0; i < cells.length; i += 2) { const d = dist(cells[i], q); if (d < cur[i]) gain += cells[i].w * (cur[i] - d); }
      if (gain > bg) { bg = gain; best = q; }
    }
    if (!best) break;
    cells.forEach((c, i) => { cur[i] = Math.min(cur[i], dist(c, best)); });
    let gl = 0, wl = 0; for (const c of cells) { const d = Math.hypot(c.x - best.x, c.y - best.y); if (d < 150) { gl += c.g; wl++; } }
    const ws = typeof wallSpot === 'function' ? wallSpot(best.x, best.y, best.r, [...pts, ...picks]) : null;
    picks.push({ x: ws ? ws.x : best.x, y: ws ? ws.y : best.y, r: best.r, g: wl ? gl / wl : 0, wall: ws ? ws.wall : '' });
  }
  const res = { picks, before, after: cost(cur), gm };
  plus.extraKey = key; plus.extraRes = res; return res;
}
function drawExtra(c, X, Y, res) {
  c.save(); c.font = '700 11px system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
  res.picks.forEach((p, k) => { const x = X(p.x), y = Y(p.y); c.setLineDash([4, 3]); c.strokeStyle = '#7ee787'; c.lineWidth = 3; c.fillStyle = '#0d1117d9'; c.beginPath(); c.arc(x, y, 13, 0, 7); c.fill(); c.stroke(); c.setLineDash([]); c.fillStyle = '#7ee787'; c.fillText('+' + (k + 1), x, y + 1); });
  c.restore();
}
function renderExtra(res) {
  const el = $('#extraBox'); if (!el) return;
  if (!carte.advice) { el.hidden = true; el.dataset.h = ''; return; }
  const list = res ? res.picks.map((p, k) => `<li><b style="color:#7ee787">+${k + 1}</b> : ${esc(geo.rooms[p.r]?.name || '')}${p.wall ? ', sur la ' + esc(p.wall) : ''} (écarts de ${fmt(p.g, 1)} °C/m autour, moyenne de la maison ${fmt(res.gm, 1)})</li>`).join('') : '';
  const gain = res && res.picks.length ? `<p class="small">Distance pondérée à la sonde la plus proche : ${fmt(res.before / 100)} m aujourd'hui, ${fmt(res.after / 100)} m avec ${res.picks.length === 1 ? 'cette sonde' : 'ces ' + res.picks.length + ' sondes'} (−${fmt(100 * (1 - res.after / res.before), 0)} %). Les zones où la température change vite d'un point à l'autre (fenêtres, verrière, portes) comptent plus.</p>` : '';
  const html = `<div class="advBox"><b>Sondes supplémentaires</b> <select id="cExtra" aria-label="Nombre de sondes à ajouter">${[0, 1, 2, 3, 4].map(v => `<option value="${v}"${v === carte.extra ? ' selected' : ''}>${v ? '+ ' + v : 'aucune'}</option>`).join('')}</select>
    ${list ? `<ol style="list-style:none;padding-left:0">${list}</ol>` : ''}${gain}</div>`;
  el.hidden = false; if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
}

// ===================== fiche d'une pièce =====================
function nightHum(s, a, b) {
  const arr = s.data, i0 = lowerBound(arr, a), i1 = lowerBound(arr, b); if (i1 - i0 < 6) return null;
  const pts = arr.slice(i0, i1).filter(p => p.h != null), k = Math.max(1, Math.floor(pts.length / 10)); if (pts.length < 6) return null;
  const ah = p => absHum(p.t + off(s), clamp(p.h + offH(s), 0, 100)), start = pts.slice(0, k).reduce((v, p) => v + ah(p), 0) / k;
  let mx = -Infinity; for (const p of pts) mx = Math.max(mx, ah(p));
  return { d: mx - start, h0: pts[0].h + offH(s), h1: Math.max(...pts.map(p => p.h + offH(s))) };
}
function occupants(r, sens) {
  const a = (() => { const d = new Date(); d.setHours(22, 0, 0, 0); if (Date.now() < d.getTime() + 9 * 3600e3) d.setDate(d.getDate() - 1); return d.getTime(); })(), b = a + 9 * 3600e3;
  if (b > Date.now() + 60e3 && Date.now() - a < 3 * 3600e3) return null;
  const all = [...sensors.values()].filter(s => !s.virt && s.m.pos).map(s => ({ s, n: nightHum(s, a, Math.min(b, Date.now())) })).filter(o => o.n);
  const mine = all.filter(o => sens.includes(o.s)), others = all.filter(o => !sens.includes(o.s)).map(o => o.n.d).sort((x, y) => x - y);
  if (!mine.length) return null;
  const ref = others.length ? others[others.length >> 1] : 0, d = Math.max(...mine.map(o => o.n.d)) - ref;
  const V = Math.abs(polyArea(r.pts)) / 1e4 * (r.hsp || 250) / 100, pers = d * 0.5 * V / 45;
  return d < 0.4 ? 'Nuit dernière : pas de hausse d\'humidité propre à la pièce (pièce probablement inoccupée ou bien aérée).'
    : `Nuit dernière : +${fmt(d, 1)} g/m³ d'humidité de plus que le reste de la maison, signe de présence (environ ${pers < 1.5 ? 'une personne' : Math.round(pers) + ' personnes'} pour ${fmt(V, 0)} m³, en supposant un renouvellement d'air de 0,5 vol/h).`;
}
function openRoomSheet(k) { plus.sheet = k; renderRoomSheet(); const el = $('#roomSheet'); if (el && !el.hidden) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
function renderRoomSheet() {
  const el = $('#roomSheet'); if (!el) return;
  const k = plus.sheet; if (k < 0 || !geo || !geo.rooms[k]) { el.hidden = true; return; }
  const r = geo.rooms[k], ts = frameTs(), pts = points(ts);
  if (pts.length >= 2) useModel() ? modelCompute(pts, ts) : compute(pts);
  const M = pts.length >= 2 ? roomMeans()[k] : null, area = Math.abs(polyArea(r.pts)) / 1e4, hsp = (r.hsp || 250) / 100;
  const sens = pts.filter(p => p.room === k), wins = (geo.windows || []).filter(w => w.room === r.id), doors = (geo.doors || []).filter(d => d.rooms.includes(r.id));
  const t = ts ?? Date.now(), shut = wins.filter(w => w.az != null && winClosed(w.id, t)).length;
  const F = carte.walls !== false && model ? fluxData(ts) : null, fr = F && F.rooms[k];
  const ch = { plancher: 'plancher chauffant', 'pac-air-air': 'PAC air/air', poele: 'poêle', radiateur: 'radiateurs', aucun: 'aucun' }[r.ch] || 'plancher chauffant';
  const occ = occupants(r, sens.map(p => p.s));
  const al = sens.flatMap(p => sensorAlerts(p.s, ts).map(([e, m]) => `${e} ${esc(dispName(p.s))} : ${m}`));
  const diff = M ? M.t - carte.consigne : NaN;
  const html = `<div class="tools" style="margin:0"><h2 style="margin:0">${esc(r.name)}</h2><button class="btn" id="rsClose" aria-label="Fermer la fiche">✕</button></div>
  <div class="kv"><div><b>${M ? fmt(M.t) : '—'}°</b><span>moyenne estimée</span></div><div><b>${M ? fmt(M.lo) + '–' + fmt(M.hi) : '—'}</b><span>min – max (°C)</span></div><div><b style="color:${diff < -0.5 ? '#56b4e9' : diff > 0.5 ? '#ff7a59' : 'inherit'}">${M ? (diff >= 0 ? '+' : '') + fmt(diff) : '—'}</b><span>écart à ${fmt(carte.consigne, 1)} °C</span></div></div>
  <p class="small" style="margin:4px 0">${fmt(area, 1)} m² · ${fmt(hsp, 2)} m sous plafond · ${fmt(area * hsp, 0)} m³ · chauffage : ${ch}${geo.roofs.some(q => q.room === r.id) ? ' · verrière' : ''}</p>
  <p class="small" style="margin:4px 0">${sens.length ? 'Sonde' + (sens.length > 1 ? 's' : '') + ' : ' + sens.map(p => `<b style="color:${p.s.m.color}">${esc(dispName(p.s))}</b> ${fmt(p.t)} °C${humAt(p.s, ts) != null ? ' · ' + fmt(humAt(p.s, ts), 0) + ' %' : ''}`).join(', ') : 'Pas de sonde dans cette pièce : valeurs déduites des pièces voisines.'}</p>
  <p class="small" style="margin:4px 0">${wins.length ? `${wins.length} fenêtre(s) ${[...new Set(wins.map(w => w.o))].join(', ')}${wins.some(w => w.az != null) ? `, volets ${shut ? shut + ' fermé(s)' : 'ouverts'}` : ''}` : 'Pas de fenêtre'} · ${doors.length} porte(s), ${doors.filter(d => !d.ext && !doorOpen(geo.doors.indexOf(d))).length} fermée(s)</p>
  ${fr ? `<p class="small" style="margin:4px 0">Échanges avec l'extérieur (${fmt(F.ext)} °C) : murs ${fmt(fr.mur, 0)} W, vitrages ${fmt(fr.vit, 0)} W${fr.sun > 1 ? `, soleil +${fmt(fr.sun, 0)} W` : ''} → bilan ${fr.tot > 0 ? '−' : '+'}${fmt(Math.abs(fr.tot), 0)} W.</p>` : ''}
  ${occ ? `<p class="small" style="margin:4px 0">👤 ${occ}</p>` : ''}
  ${al.length ? `<p class="small" style="margin:4px 0;color:var(--warn)">${al.join(' · ')}</p>` : ''}`;
  el.hidden = false; if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
}

// ===================== image de la carte, comparaison, plein écran =====================
function mapComposite(Wout) {
  const wrap = $('#planWrap'), img = $('#planImg'), heat = $('#heat'); if (!wrap || !img || !img.naturalWidth) return null;
  const W = wrap.clientWidth, H = wrap.clientHeight, k = Wout / W, foot = 26, cv = document.createElement('canvas');
  cv.width = Math.round(W * k); cv.height = Math.round((H + foot) * k);
  const c = cv.getContext('2d'); c.scale(k, k); c.fillStyle = '#0d1117'; c.fillRect(0, 0, W, H + foot);
  c.globalAlpha = carte.layers.maison ? 1 : 0.1; c.drawImage(img, 0, 0, W, H); c.globalAlpha = 1;
  if (heat && !heat.hidden) c.drawImage(heat, 0, 0, W, H);
  const r0 = wrap.getBoundingClientRect();
  const fts = frameTs();
  if (carte.layers.temps && fts != null) {
    // historique : les bulles affichent le direct, on écrit les valeurs de l'instant rejoué
    const [u0, v0] = toImg(0, 0), X = x => (u0 + CAL.sx * x) * W, Y = y => (v0 + CAL.sy * y) * H;
    c.font = '600 13px system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'bottom';
    for (const p of points(fts)) { const t = fmt(p.t) + '°'; c.lineWidth = 3; c.strokeStyle = '#0d1117'; c.strokeText(t, X(p.x), Y(p.y) - 8); c.fillStyle = '#fff'; c.fillText(t, X(p.x), Y(p.y) - 8); }
  } else if (carte.layers.temps) for (const p of wrap.querySelectorAll(':scope > .pin[data-pin]')) {
    const r = p.getBoundingClientRect(), x = r.left - r0.left, y = r.top - r0.top, col = getComputedStyle(p).getPropertyValue('--c') || '#fff';
    c.fillStyle = '#0d1117e6'; c.strokeStyle = col.trim() || '#fff'; c.lineWidth = 2; c.beginPath(); c.roundRect(x, y, r.width, r.height, 10); c.fill(); c.stroke();
    c.fillStyle = '#e6edf3'; c.font = '600 13px system-ui,sans-serif'; c.textBaseline = 'middle'; c.textAlign = 'center'; c.fillText(p.textContent.replace(/\s+/g, ' ').trim(), x + r.width / 2, y + r.height / 2);
  }
  for (const n of wrap.querySelectorAll('.snum')) {
    if (getComputedStyle(n).display === 'none') continue;
    const r = n.getBoundingClientRect(), x = r.left - r0.left + r.width / 2, y = r.top - r0.top + r.height / 2;
    c.fillStyle = n.style.background || '#fff'; c.strokeStyle = '#0d1117'; c.lineWidth = 2; c.beginPath(); c.arc(x, y, r.width / 2, 0, 7); c.fill(); c.stroke();
    c.fillStyle = '#0d1117'; c.font = '700 11px system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(n.textContent, x, y + 1);
  }
  const ts = frameTs(), when = new Date(ts ?? Date.now()).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const mode = { t: 'Températures', e: `Écart à la consigne (${fmt(carte.consigne, 1)} °C)`, h: 'Humidité', u: 'Incertitude' }[carte.mode];
  c.fillStyle = '#9aa7b4'; c.font = '12px system-ui,sans-serif'; c.textAlign = 'left'; c.textBaseline = 'middle'; c.fillText(`Govee Suivi · ${mode} · ${when}`, 8, H + foot / 2);
  return cv;
}
async function shareBlob(blob, fname, title) {
  const FS = typeof plug === 'function' && plug('Filesystem'), SH = typeof plug === 'function' && plug('Share');
  if (FS && SH) {
    try { const b64 = await new Promise((ok, ko) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1]); fr.onerror = ko; fr.readAsDataURL(blob); }); const w = await FS.writeFile({ path: fname, data: b64, directory: 'CACHE' }); await SH.share({ title, files: [w.uri] }); return; }
    catch (e) { if (/cancel/i.test(e.message || '')) return; log('Partage image : ' + (e.message || e)); }
  }
  const file = new File([blob], fname, { type: blob.type });
  try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title }); return; } } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fname; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10e3);
}
async function shareMap() {
  const cv = mapComposite(1600); if (!cv) { toast('Carte indisponible.'); return; }
  const blob = await new Promise(ok => cv.toBlob(ok, 'image/png'));
  await shareBlob(blob, `carte-govee-${new Date().toLocaleString('sv-SE').replace(/[: ]/g, '-').slice(0, 16)}.png`, 'Carte de la maison');
}
const mapMean = () => { const M = roomMeans(); let s = 0, n = 0; M.forEach(m => { if (m.cells) { s += m.t * m.cells; n += m.cells; } }); return n ? s / n : NaN; };
const frameLabel = () => { const ts = frameTs(); return ts == null ? 'Maintenant ' + new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : new Date(ts).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };
function toggleCompare() {
  if (plus.cmp) { plus.cmp = null; renderCmp(); renderTop(); return; }
  const cv = mapComposite(900); if (!cv) return;
  plus.cmp = { a: cv.toDataURL('image/jpeg', 0.85), la: frameLabel(), ma: mapMean() };
  renderCmp(); renderTop(); toast('Moment A figé. Changez l\'instant (historique) ou attendez : le moment B suit la carte.');
}
function renderCmp() {
  const el = $('#cmpBox'); if (!el) return;
  if (!plus.cmp) { el.hidden = true; el.innerHTML = ''; return; }
  const cv = mapComposite(900), mb = mapMean(), d = mb - plus.cmp.ma;
  el.hidden = false;
  el.innerHTML = `<figure><img src="${plus.cmp.a}" alt="Moment A"><figcaption><b>A</b> · ${esc(plus.cmp.la)} · ${fmt(plus.cmp.ma)} °C</figcaption></figure>` +
    `<figure><img src="${cv ? cv.toDataURL('image/jpeg', 0.85) : ''}" alt="Moment B"><figcaption><b>B</b> · ${esc(frameLabel())} · ${fmt(mb)} °C (${d >= 0 ? '+' : ''}${fmt(d)} °C)</figcaption></figure>`;
}
function setFs(on) {
  plus.fs = on; const p = $('#planPanel'); p.classList.toggle('fs', on);
  try { if (on && document.documentElement.requestFullscreen && !document.fullscreenElement) document.documentElement.requestFullscreen().then(() => screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape').catch(() => {})).catch(() => {}); else if (!on && document.fullscreenElement) { screen.orientation && screen.orientation.unlock && screen.orientation.unlock(); document.exitFullscreen().catch(() => {}); } } catch {}
  renderTop(); carteKey = ''; setTimeout(() => { carteKey = ''; renderAll(); }, 150);
}
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && plus.fs) setFs(false); });

// ===================== zoom de la carte =====================
// la carte s'agrandit dans un cadre défilant : les bulles gardent leur taille, la carte se redessine nette
plus.z = 1;
function setMapZoom(z, fx, fy) {
  const view = $('#planView'), wrap = $('#planWrap'); if (!view || !wrap) return;
  z = clamp(z, 1, 4); const vr = view.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
  if (fx == null) { fx = vr.left + vr.width / 2; fy = vr.top + vr.height / 2; }
  const ux = (fx - wr.left) / wr.width, uy = (fy - wr.top) / wr.height;
  plus.z = z; wrap.style.width = z * 100 + '%'; view.classList.toggle('zoomed', z > 1.001);
  const nw = wrap.getBoundingClientRect();
  view.scrollLeft = ux * nw.width - (fx - vr.left); view.scrollTop = uy * nw.height - (fy - vr.top);
  carteKey = ''; renderCarte(); renderTop();
}
let pz = null;
document.addEventListener('touchstart', e => {
  const view = e.target.closest && e.target.closest('#planView'); if (!view || e.touches.length !== 2 || planEdit) return;
  const [a, b] = e.touches; pz = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1, z: plus.z }; e.preventDefault();
}, { passive: false });
document.addEventListener('touchmove', e => {
  if (!pz || e.touches.length !== 2) return; e.preventDefault();
  const [a, b] = e.touches, d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), z = clamp(pz.z * d / pz.d, 1, 4);
  if (Math.abs(z - plus.z) > 0.02 && !pz.raf) pz.raf = requestAnimationFrame(() => { if (pz) pz.raf = 0; setMapZoom(z, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2); });
}, { passive: false });
document.addEventListener('touchend', e => { if (pz && e.touches.length < 2) pz = null; });
document.addEventListener('wheel', e => {
  const view = e.target.closest && e.target.closest('#planView'); if (!view || !e.ctrlKey) return;
  e.preventDefault(); setMapZoom(plus.z * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX, e.clientY);
}, { passive: false });

// ===================== barre du haut, options repliables =====================
function renderTop() {
  const el = $('#cTop'); if (!el) return;
  const html = `<button class="btn" id="cFold" aria-expanded="${!carte.fold}">${carte.fold ? '▸ Options' : '▾ Options'}</button><button class="btn" id="cLegTog" aria-pressed="${!carte.noLegend}">${carte.noLegend ? '▸ Légende' : '▾ Légende'}</button>` +
    `<span class="zoomBtns"><button class="btn" id="cZout" aria-label="Dézoomer la carte"${plus.z <= 1 ? ' disabled' : ''}>－</button><span class="small">${Math.round(plus.z * 100)} %</span><button class="btn" id="cZin" aria-label="Zoomer sur la carte"${plus.z >= 4 ? ' disabled' : ''}>＋</button></span>` +
    `<button class="btn" id="cFs">${plus.fs ? '✕ Quitter le plein écran' : '⛶ Plein écran'}</button><button class="btn${plus.cmp ? ' on' : ''}" id="cCmp">${plus.cmp ? '✕ Fin de la comparaison' : '📸 Comparer deux moments'}</button><button class="btn" id="cShare">↗ Partager l'image</button>`;
  if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
  $('#carteCtl').classList.toggle('folded', !!carte.fold); $('#carteCtl').classList.toggle('noLeg', !!carte.noLegend);
  const w = $('#planWrap'); if (w) w.classList.toggle('folded', !!carte.fold);
}
function ensurePlusDom() {
  const ctl = $('#carteCtl'); if (!ctl) return;
  if (!$('#extraBox')) $('#advice').insertAdjacentHTML('afterend', '<div id="extraBox" hidden></div>');
  if (!$('#roomSheet')) ctl.insertAdjacentHTML('afterend', '<div id="roomSheet" class="rsBox" hidden></div><div id="cmpBox" hidden></div>');
}

// ===================== branchements dans renderCarte =====================
function plusKey() { return [carte.extra, carte.consigne, carte.fold, carte.noLegend, plus.fs, carte.layers.flux, carte.layers.alertes, Math.floor(Date.now() / 60e3)].join() + '|'; }
function plusDraw(c, X, Y, ts, pts, st) {
  ensurePlusDom();
  const L = carte.layers;
  if (L.flux && pts.length >= 2 && st) drawFlux(c, X, Y, ts);
  const ex = carte.advice && carte.extra > 0 && pts.length >= 2 && st ? extraPlan(pts, carte.extra) : null;
  if (ex) drawExtra(c, X, Y, ex);
  renderExtra(ex);
  if (L.alertes && pts.length) drawAlerts(c, X, Y, ts, pts);
}
function plusAfter() { ensurePlusDom(); const zw = $('#planWrap'); if (zw && plus.z > 1 && zw.style.width !== plus.z * 100 + '%') { zw.style.width = plus.z * 100 + '%'; $('#planView').classList.add('zoomed'); } renderTop(); renderRoomSheet(); if (plus.cmp) renderCmp(); }

// ===================== étalonnage automatique du modèle =====================
// cherche les freins (cloisons, portes fermées) qui prédisent le mieux chaque sonde à partir des autres
async function calibrate() {
  if (!model) return null;
  const now = Date.now(), times = [];
  for (let k = 0; k < 24 && times.length < 8; k++) { const t = now - k * 3 * 3600e3, p = points(k ? t : null); if (p.length >= 3) times.push(k ? t : null); }
  if (!times.length) return { err: 'Il faut au moins 3 sondes placées sur le plan, avec des mesures.' };
  const save = { wallCost: thermo.wallCost, doorShut: thermo.doorShut }, err = () => { let s = 0; for (const t of times) { const r = modelCompute(points(t), t).rms; s += r * r; } return Math.sqrt(s / times.length); };
  const e0 = err(); let best = { ...save, e: e0 };
  for (const wc of [3, 5, 8, 12, 18, 25]) for (const ds of [1.5, 2.5, 4, 6]) {
    thermo.wallCost = wc; thermo.doorShut = ds; const e = err(); if (e < best.e * 0.98) best = { wallCost: wc, doorShut: ds, e };
    await new Promise(r => setTimeout(r, 0));
  }
  Object.assign(thermo, { wallCost: best.wallCost, doorShut: best.doorShut });
  model.fields.clear(); saveThermo();
  return { e0, e1: best.e, n: times.length, best, save };
}

// ===================== initialisation =====================
function initPlus() {
  document.head.insertAdjacentHTML('beforeend', `<style>
#cMode{flex-wrap:wrap}
.zoomBtns{display:inline-flex;align-items:center;gap:4px}.zoomBtns .btn{padding:6px 10px}
#planView{overflow:auto;border-radius:10px;max-height:85dvh}#planView.zoomed #planWrap{touch-action:pan-x pan-y;border-radius:0}#planView.zoomed #planWrap.edit{touch-action:none}
.cTop{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 2px}.cTop .btn{padding:6px 10px;font-size:13px}
#carteCtl.folded>:not(#cTop):not(.cLegend){display:none}#carteCtl.noLeg .cLegend{display:none}#planWrap.folded #compass{display:none}
.rsBox{background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:10px;margin-top:8px}
#cmpBox{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:8px;margin-top:8px}#cmpBox figure{margin:0}#cmpBox img{width:100%;border-radius:8px;display:block}#cmpBox figcaption{font-size:12px;color:var(--mut);margin-top:3px}
#planPanel.fs{position:fixed;inset:0;z-index:20;margin:0;border-radius:0;overflow:auto;padding:8px}
#planPanel.fs #planView{max-width:calc((100dvh - 24px) * 1800 / 1013);margin:0 auto}
@media (orientation:landscape){#planPanel.fs{display:grid;grid-template-columns:minmax(0,auto) minmax(260px,340px);gap:10px;align-content:start}#planPanel.fs>.tools{grid-column:1/-1}#planPanel.fs #planBody{grid-column:1}#planPanel.fs #carteCtl,#planPanel.fs #roomSheet,#planPanel.fs #cmpBox{grid-column:2}#planPanel.fs #cmpBox{grid-template-columns:1fr}}
</style>`);
  document.addEventListener('click', e => {
    if (e.target.closest('#cFold')) { carte.fold = !carte.fold; saveCarte(); renderTop(); return; }
    if (e.target.closest('#cLegTog')) { carte.noLegend = !carte.noLegend; saveCarte(); renderTop(); return; }
    if (e.target.closest('#cFs')) { setFs(!plus.fs); return; }
    if (e.target.closest('#cZin')) { setMapZoom(plus.z * 1.5); return; }
    if (e.target.closest('#cZout')) { setMapZoom(plus.z / 1.5); return; }
    if (e.target.closest('#cCmp')) { toggleCompare(); return; }
    if (e.target.closest('#cShare')) { shareMap().catch(err => toast('Partage impossible : ' + (err.message || err))); return; }
    if (e.target.closest('#rsClose')) { plus.sheet = -1; renderRoomSheet(); return; }
    if (e.target.closest('#thCal')) {
      const b = e.target.closest('#thCal'); b.disabled = true; b.textContent = 'Étalonnage…';
      calibrate().then(r => {
        b.disabled = false; b.textContent = '🎯 Étalonner sur les mesures';
        if (!r) return; if (r.err) { toast(r.err); return; }
        $('#thCalRes').textContent = r.best.wallCost === r.save.wallCost && r.best.doorShut === r.save.doorShut ? `Étalonné sur ${r.n} instants des dernières 24 h : les réglages actuels sont déjà les meilleurs (erreur entre sondes ±${fmt(r.e0, 2)} °C). Rien n'a été changé.` : `Étalonné sur ${r.n} instants des dernières 24 h : erreur entre sondes ±${fmt(r.e0, 2)} → ±${fmt(r.e1, 2)} °C. Frein des cloisons ×${r.best.wallCost} (avant ×${r.save.wallCost}), porte fermée ×${r.best.doorShut} (avant ×${r.save.doorShut}). Les U et le soleil restent ceux saisis : les sondes, loin des parois, ne permettent pas de les mesurer.`;
        if (typeof renderModelDlg === 'function') renderModelDlg();
      });
    }
  });
  document.addEventListener('change', e => { if (e.target.id === 'cExtra') { carte.extra = +e.target.value; saveCarte(); carteKey = ''; renderCarte(); } });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && plus.fs) setFs(false); });
  const act = $('#thDef'); if (act) { act.insertAdjacentHTML('beforebegin', '<button class="btn" id="thCal">🎯 Étalonner sur les mesures</button>'); act.parentElement.insertAdjacentHTML('beforebegin', '<p class="small" id="thCalRes" style="margin:8px 0 0"></p>'); }
}
initPlus();
