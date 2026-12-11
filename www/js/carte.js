'use strict';
// ---------- Carte de chaleur (phase 2) ----------
// Interpolation par inverse des distances entre les sondes placées sur le plan
// par défaut, limitée à l'intérieur de la maison grâce au calque calque-maison.svg
// (en centimètres). Chargé après le script principal, dont il partage les globales.
// Phase 3 : si modele.js est chargé, l'interpolation suit les murs, portes, vitrages et le soleil.

// Calage du calque (cm) sur plan.jpg (1800 × 1013 px), relevé à la main
const CAL = { x0: 95 / 1800, y0: 118 / 1013, sx: 0.756 / 1800, sy: 0.752 / 1013 };
const toImg = (x, y) => [CAL.x0 + CAL.sx * x, CAL.y0 + CAL.sy * y];
const toCm = (u, v) => [(u - CAL.x0) / CAL.sx, (v - CAL.y0) / CAL.sy];
const CELL = 15;                    // maille de calcul, en cm
const EPS2 = 50 * 50;               // évite la division par zéro au pied d'une sonde
const carte = Object.assign({ mode: 't', iso: true, grad: true, scale: 'fixe', alpha: 0.6, walls: true, doors: {}, advice: false }, settings.carte || {});
let doorEdit = false;
const useModel = () => carte.walls !== false && typeof modelCompute === 'function' && typeof model !== 'undefined' && !!model;
const saveCarte = () => { settings.carte = carte; saveSettings(); };
let geo = null, grid = null, carteKey = '', sugCache = { key: '', best: null };
const hist = { range: 'direct', pos: 1, play: false, speed: 1, from: '', to: '', rows: null, raf: 0, last: 0 };

// ----- géométrie -----
function inPoly(x, y, pts) {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}
async function loadGeo() {
  try {
    const txt = await (await fetch('calque-maison.svg')).text();
    const doc = new DOMParser().parseFromString(txt, 'image/svg+xml'), svg = doc.documentElement;
    const [, , W, H] = (svg.getAttribute('viewBox') || '0 0 2110 1074').split(/\s+/).map(Number);
    const rooms = [...doc.querySelectorAll('#pieces polygon')].map(p => ({
      id: p.id, name: p.getAttribute('data-nom') || p.id,
      pts: p.getAttribute('points').trim().split(/\s+/).map(q => q.split(',').map(Number))
    }));
    geo = { W, H, rooms };
    if (typeof parseModel === 'function') parseModel(doc);
    const nx = Math.ceil(W / CELL), ny = Math.ceil(H / CELL), room = new Int16Array(nx * ny).fill(-1);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = (i + .5) * CELL, y = (j + .5) * CELL;
      room[j * nx + i] = rooms.findIndex(r => inPoly(x, y, r.pts));
    }
    grid = { nx, ny, room, T: new Float32Array(nx * ny), U: new Float32Array(nx * ny) };
    if (typeof modelInit === 'function') try { modelInit(); } catch (e) { log('Modèle de la maison indisponible : ' + (e.message || e)); }
    carteKey = ''; renderAll();
  } catch (e) { log('Calque de la maison illisible : ' + (e.message || e)); }
}
const roomAt = (x, y) => { if (!grid) return -1; const i = Math.floor(x / CELL), j = Math.floor(y / CELL); return i < 0 || j < 0 || i >= grid.nx || j >= grid.ny ? -1 : grid.room[j * grid.nx + i]; };

// ----- valeurs des sondes à un instant -----
function sampleAt(s, ts) {
  const arr = hist.rows ? (hist.rows.get(s.id) || []) : s.data;
  const i = lowerBound(arr, ts + 1) - 1;
  if (i < 0 || ts - arr[i].ts > 30 * 60e3) return null;
  return arr[i].t + off(s);
}
function points(ts) {
  if (!grid || !isDefaultPlan()) return [];
  const out = [];
  for (const s of sensors.values()) {
    if (s.virt || !s.m.pos) continue;
    const t = ts == null ? tc(s) : sampleAt(s, ts);
    if (t == null) continue;
    const [x, y] = toCm(s.m.pos.x, s.m.pos.y);
    out.push({ s, x, y, t, room: roomAt(x, y) });
  }
  return out;
}

// ----- interpolation -----
function idw(x, y, pts, skip) {
  let sw = 0, sv = 0;
  for (let k = 0; k < pts.length; k++) { if (k === skip) continue; const p = pts[k], w = 1 / ((x - p.x) ** 2 + (y - p.y) ** 2 + EPS2); sw += w; sv += w * p.t; }
  return sv / sw;
}
// erreur de validation croisée (on retire une sonde, on la prédit avec les autres)
function looRms(pts) {
  if (pts.length < 3) return 1;
  let s = 0; pts.forEach((p, k) => { s += (idw(p.x, p.y, pts, k) - p.t) ** 2; });
  return Math.max(0.1, Math.sqrt(s / pts.length));
}
function dref(pts) {
  const nn = pts.map((p, k) => Math.min(...pts.filter((_, m) => m !== k).map(q => Math.hypot(p.x - q.x, p.y - q.y))));
  nn.sort((a, b) => a - b); return Math.max(150, nn[nn.length >> 1] || 400);
}
const dmin = (x, y, pts) => Math.min(...pts.map(p => Math.hypot(x - p.x, y - p.y)));
function compute(pts) {
  const { nx, ny, room, T, U } = grid, rms = looRms(pts), D = dref(pts);
  let lo = Infinity, hi = -Infinity;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = j * nx + i; if (room[c] < 0) continue;
    const x = (i + .5) * CELL, y = (j + .5) * CELL;
    const t = T[c] = idw(x, y, pts); U[c] = rms * clamp(dmin(x, y, pts) / D, 0.15, 1.5);
    if (t < lo) lo = t; if (t > hi) hi = t;
  }
  return { lo, hi, rms, D };
}
const uncertaintyAt = (x, y, pts) => looRms(pts) * clamp(dmin(x, y, pts) / dref(pts), 0.15, 1.5);

// meilleur emplacement d'une sonde de plus : celui qui réduit le plus la distance moyenne à la sonde la plus proche
function suggestion(pts) {
  const key = pts.map(p => p.x.toFixed(0) + ',' + p.y.toFixed(0)).join(';');
  if (key === sugCache.key) return sugCache.best;
  const { nx, ny, room } = grid, cells = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (room[j * nx + i] >= 0) cells.push([(i + .5) * CELL, (j + .5) * CELL]);
  const base = cells.map(([x, y]) => dmin(x, y, pts));
  let best = null, bs = Infinity;
  for (let k = 0; k < cells.length; k += 7) {
    const [cx, cy] = cells[k]; let sum = 0;
    for (let m = 0; m < cells.length; m += 2) { const [x, y] = cells[m]; sum += Math.min(base[m], Math.hypot(x - cx, y - cy)); }
    if (sum < bs) { bs = sum; best = { x: cx, y: cy, room: roomAt(cx, cy) }; }
  }
  sugCache = { key, best }; return best;
}

// ----- couleurs -----
const STOPS = [[12, [86, 180, 233]], [17, [0, 158, 115]], [20, [240, 228, 66]], [23, [230, 159, 0]], [27, [213, 94, 0]]];
function rgbOf(t) {
  if (t <= STOPS[0][0]) return STOPS[0][1];
  for (let i = 1; i < STOPS.length; i++) if (t <= STOPS[i][0]) { const [a, ca] = STOPS[i - 1], [b, cb] = STOPS[i], k = (t - a) / (b - a); return ca.map((v, j) => v + (cb[j] - v) * k); }
  return STOPS[STOPS.length - 1][1];
}
function dayRange() {
  let lo = Infinity, hi = -Infinity;
  for (const s of sensors.values()) { if (s.virt || !s.m.pos) continue; const r = rangeStats(s, 86400e3); if (r.n) { lo = Math.min(lo, r.tmin); hi = Math.max(hi, r.tmax); } }
  if (!isFinite(lo)) return null;
  if (hi - lo < 1) { const m = (hi + lo) / 2; lo = m - .5; hi = m + .5; }
  return [lo, hi];
}

// ----- dessin -----
function ensureDom() {
  const wrap = $('#planWrap'); if (!wrap) return null;
  let cv = wrap.querySelector('#heat');
  if (!cv) {
    cv = document.createElement('canvas'); cv.id = 'heat'; carteKey = '';
    wrap.insertBefore(cv, $('#planImg').nextSibling);
    const tip = document.createElement('div'); tip.id = 'heatTip'; tip.hidden = true; wrap.appendChild(tip);
    wrap.addEventListener('pointermove', onTip); wrap.addEventListener('pointerdown', onTip);
    wrap.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') $('#heatTip').hidden = true; });
    wrap.addEventListener('click', onDoorTap);
  }
  if (!$('#carteCtl')) $('#planBody').insertAdjacentHTML('afterend', CTL_HTML);
  return cv;
}
const CTL_HTML = `<div id="carteCtl">
  <div class="tools" style="margin:8px 0 6px">
    <div class="seg" id="cMode"><button data-cm="off">Pastilles</button><button data-cm="t">Carte</button><button data-cm="u">Incertitude</button></div>
    <div class="seg" id="cScale"><button data-cs="fixe">Échelle fixe</button><button data-cs="jour">Échelle du jour</button></div>
  </div>
  <div class="cRow">
    <label class="chk"><input type="checkbox" id="cIso"> Isothermes 0,5 °C</label>
    <label class="chk"><input type="checkbox" id="cGrad"> Gradient</label>
    <label class="chk">Opacité <input type="range" id="cAlpha" min="0.2" max="0.9" step="0.05"></label>
  </div>
  <div class="cRow" id="cModel" hidden>
    <label class="chk"><input type="checkbox" id="cWalls"> Murs, vitrages et soleil</label>
    <button class="btn" id="cDoors">🚪 Portes</button>
    <span id="cDoorBtns" hidden><button class="btn" id="cDoorsOpen">Toutes ouvertes</button> <button class="btn" id="cDoorsShut">Toutes fermées</button></span>
    <button class="btn" id="cAdvice">📍 Positions conseillées</button>
  </div>
  <div class="cLegend"><div class="cBar" id="cBar"></div><div class="cTicks" id="cTicks"></div></div>
  <div class="cRow" id="cHist">
    <select id="hRange" aria-label="Période"><option value="direct">En direct</option><option value="24h">Rejouer 24 h</option><option value="7j">Rejouer 7 jours</option><option value="plage">Plage choisie</option></select>
    <span id="hPlage" hidden><input type="date" id="hFrom" aria-label="Du"> → <input type="date" id="hTo" aria-label="Au"></span>
    <button class="btn" id="hPlay" hidden>▶ Lire</button>
    <select id="hSpeed" hidden aria-label="Vitesse"><option value="1">20 s</option><option value="0.5">40 s</option><option value="2">10 s</option></select>
  </div>
  <div id="hBar" hidden><input type="range" id="hTime" min="0" max="1000" value="1000" aria-label="Instant affiché"><div class="small" id="hLabel"></div></div>
  <p class="small" id="cNote" style="margin:6px 0 0"></p>
  <div id="advice" hidden></div>
  <div id="rank"></div>
</div>`;

function histSpan() {
  const now = Date.now();
  if (hist.range === '24h') return [now - 86400e3, now];
  if (hist.range === '7j') return [now - 7 * 86400e3, now];
  if (hist.range === 'plage' && hist.from && hist.to) { const a = new Date(hist.from + 'T00:00').getTime(), b = Math.min(now, new Date(hist.to + 'T23:59').getTime()); if (b > a) return [a, b]; }
  return null;
}
function frameTs() { const sp = histSpan(); return sp ? sp[0] + (sp[1] - sp[0]) * hist.pos : null; }

function renderCarte() {
  const cv = ensureDom(); if (!cv) return;
  const ok = !!grid && isDefaultPlan();
  $('#carteCtl').hidden = !ok;
  const wrap = $('#planWrap');
  if (!ok || carte.mode === 'off') { cv.hidden = true; wrap.classList.remove('hist'); if (!ok) return; }
  const ts = frameTs(), pts = points(ts);
  wrap.classList.toggle('hist', ts != null && carte.mode !== 'off');
  // contrôles
  document.querySelectorAll('#cMode button').forEach(b => b.classList.toggle('on', b.dataset.cm === carte.mode));
  document.querySelectorAll('#cScale button').forEach(b => b.classList.toggle('on', b.dataset.cs === carte.scale));
  $('#cScale').style.display = carte.mode === 't' ? '' : 'none';
  $('#cIso').checked = carte.iso; $('#cGrad').checked = carte.grad; $('#cAlpha').value = carte.alpha;
  const hasModel = typeof model !== 'undefined' && !!model;
  $('#cModel').hidden = !hasModel || carte.mode === 'off';
  if (hasModel) {
    $('#cWalls').checked = carte.walls !== false;
    $('#cDoors').classList.toggle('on', doorEdit); $('#cDoors').textContent = doorEdit ? '🚪 Touchez une porte pour l\'ouvrir ou la fermer' : '🚪 Portes';
    $('#cDoorBtns').hidden = !doorEdit; $('#cAdvice').classList.toggle('on', !!carte.advice);
  }
  const sp = histSpan();
  $('#hRange').value = hist.range; $('#hPlage').hidden = hist.range !== 'plage';
  $('#hPlay').hidden = $('#hSpeed').hidden = $('#hBar').hidden = !sp;
  $('#hPlay').textContent = hist.play ? '❚❚ Pause' : '▶ Lire';
  if (sp) { $('#hTime').value = Math.round(hist.pos * 1000); $('#hLabel').textContent = new Date(ts).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }
  renderRank(pts, ts);
  if (carte.mode === 'off') { $('#cNote').textContent = ''; legend(null); renderAdvice(null); return; }
  const W = wrap.clientWidth, H = wrap.clientHeight, dpr = window.devicePixelRatio || 1;
  const mk = useModel() ? [doorKey(), voletsClosed(ts ?? Date.now()), voletsKey(), Math.floor((ts ?? Date.now()) / 600e3), carte.advice, doorEdit].join() : '';
  const key = [W, H, carte.mode, carte.scale, carte.iso, carte.grad, carte.alpha, ts, mk, pts.map(p => p.x.toFixed(0) + p.y.toFixed(0) + p.t.toFixed(2)).join()].join('|');
  if (key === carteKey) return; carteKey = key;
  cv.hidden = false;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
  if (pts.length < 2) { renderAdvice(null); $('#cNote').textContent = pts.length ? 'Placez au moins deux sondes sur le plan pour tracer la carte.' : (ts == null ? 'Associez les sondes aux pièces pour tracer la carte.' : 'Pas de mesures à cet instant.'); legend(null); return; }
  const st = useModel() ? modelCompute(pts, ts) : compute(pts), { nx, ny, room, T, U } = grid;
  const day = carte.scale === 'jour' ? dayRange() : null;
  const norm = day ? (t => 12 + (t - day[0]) / (day[1] - day[0]) * 15) : (t => t);
  let umax = 0; if (carte.mode === 'u') for (let c2 = 0; c2 < U.length; c2++) if (room[c2] >= 0 && U[c2] > umax) umax = U[c2];
  // image de la grille puis mise à l'échelle lissée sur le plan
  const ofc = document.createElement('canvas'); ofc.width = nx; ofc.height = ny;
  const ox = ofc.getContext('2d'), img = ox.createImageData(nx, ny), A = Math.round(carte.alpha * 255);
  for (let k = 0; k < nx * ny; k++) {
    if (room[k] < 0) continue;
    let r, g, b;
    if (carte.mode === 'u') { const q = U[k] / (umax || 1); r = 255 - q * 140; g = 255 - q * 190; b = 255 - q * 40; }
    else [r, g, b] = rgbOf(norm(T[k]));
    img.data[k * 4] = r; img.data[k * 4 + 1] = g; img.data[k * 4 + 2] = b; img.data[k * 4 + 3] = A;
  }
  ox.putImageData(img, 0, 0);
  const [u0, v0] = toImg(0, 0), X = x => (u0 + CAL.sx * x) * W, Y = y => (v0 + CAL.sy * y) * H;
  c.imageSmoothingEnabled = true; c.drawImage(ofc, X(0), Y(0), X(nx * CELL) - X(0), Y(ny * CELL) - Y(0));
  if (carte.iso && carte.mode === 't') isolines(c, X, Y, st.lo, st.hi);
  if (typeof model !== 'undefined' && model && (useModel() || doorEdit)) drawOpenings(c, X, Y, st.info);
  const adv = carte.advice && model ? placementAdvice(pts) : null;
  if (carte.mode === 'u') { hatchEmpty(c, X, Y, pts); if (!adv) drawSuggestion(c, X, Y, suggestion(pts)); }
  if (adv) drawAdvice(c, X, Y, pts, adv);
  renderAdvice(adv, pts);
  if (carte.grad && carte.mode === 't') arrows(c, X, Y, pts);
  if (ts != null) for (const p of pts) label(c, X(p.x), Y(p.y), fmt(p.t) + '°', p.s.m.color);
  legend(carte.mode === 'u' ? 'u' : day || 'fixe', umax);
  const sug = carte.mode === 'u' && !adv ? suggestion(pts) : null;
  $('#cNote').textContent = carte.mode === 'u'
    ? `Erreur typique entre sondes : ±${fmt(st.rms)} °C (validation croisée). Plus c'est foncé, moins la carte est sûre. Les pièces hachurées n'ont pas de sonde.` + (sug ? ` Une 5ᵉ sonde serait la plus utile en ${geo.rooms[sug.room]?.name || 'zone marquée'}.` : '')
    : `Estimation entre ${pts.length} sondes` + (useModel() ? ', en suivant les murs et les portes' + modelNote(st.info) : ', sans tenir compte des murs') + '. Touchez le plan pour lire une valeur.';
}

function legend(kind, umax) {
  const bar = $('#cBar'), ticks = $('#cTicks'); if (!bar) return;
  bar.parentNode.hidden = !kind;
  if (!kind) return;
  if (kind === 'u') { bar.style.background = 'linear-gradient(90deg,#fff,#7341d7)'; ticks.innerHTML = `<span>sûre</span><span>±${fmt(umax)} °C</span>`; return; }
  bar.style.background = 'linear-gradient(90deg,' + STOPS.map(([t, c]) => `rgb(${c}) ${(t - 12) / 15 * 100}%`).join(',') + ')';
  const vals = kind === 'fixe' ? STOPS.map(s => s[0]) : STOPS.map(s => kind[0] + (s[0] - 12) / 15 * (kind[1] - kind[0]));
  ticks.innerHTML = vals.map(v => `<span>${fmt(v, kind === 'fixe' ? 0 : 1)}</span>`).join('');
}

// lignes d'égale température (carrés marchants)
function isolines(c, X, Y, lo, hi) {
  const { nx, ny, room, T } = grid, cx = i => X((i + .5) * CELL), cy = j => Y((j + .5) * CELL);
  c.lineWidth = 1; c.font = '10px system-ui,sans-serif';
  for (let lv = Math.ceil(lo * 2) / 2; lv <= hi; lv += 0.5) {
    c.strokeStyle = Number.isInteger(lv) ? 'rgba(20,20,20,.75)' : 'rgba(20,20,20,.35)';
    c.beginPath();
    for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, d = a + nx, e = d + 1;
      if (room[a] < 0 || room[b] < 0 || room[d] < 0 || room[e] < 0) continue;
      const v = [T[a], T[b], T[e], T[d]], P = [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]], hits = [];
      for (let k = 0; k < 4; k++) {
        const v1 = v[k], v2 = v[(k + 1) % 4];
        if ((v1 < lv) !== (v2 < lv)) { const f = (lv - v1) / (v2 - v1), p1 = P[k], p2 = P[(k + 1) % 4]; hits.push([cx(p1[0] + (p2[0] - p1[0]) * f), cy(p1[1] + (p2[1] - p1[1]) * f)]); }
      }
      for (let k = 0; k + 1 < hits.length; k += 2) { c.moveTo(hits[k][0], hits[k][1]); c.lineTo(hits[k + 1][0], hits[k + 1][1]); }
    }
    c.stroke();
  }
}

function label(c, x, y, txt, col) {
  c.font = '600 12px system-ui,sans-serif'; const w = c.measureText(txt).width + 12;
  c.fillStyle = '#0d1117e6'; c.strokeStyle = col || '#e6edf3'; c.lineWidth = 2;
  c.beginPath(); c.roundRect(x - w / 2, y - 10, w, 20, 8); c.fill(); c.stroke();
  c.fillStyle = '#e6edf3'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(txt, x, y + 1);
}

// flèches de la pièce chaude vers la froide, entre sondes voisines
function arrows(c, X, Y, pts) {
  // arbre couvrant minimal : chaque sonde reliée à ses voisines les plus proches, sans doublon
  const pairs = new Set(), inT = new Set([0]);
  while (inT.size < pts.length) {
    let best = null;
    for (const k of inT) pts.forEach((q, m) => { if (inT.has(m)) return; const d = Math.hypot(pts[k].x - q.x, pts[k].y - q.y); if (!best || d < best[2]) best = [k, m, d]; });
    inT.add(best[1]); pairs.add(best[0] + '-' + best[1]);
  }
  for (const pr of pairs) {
    let [a, b] = pr.split('-').map(Number).map(k => pts[k]);
    if (Math.abs(a.t - b.t) < 0.3) continue;
    if (a.t < b.t) [a, b] = [b, a];
    const x1 = X(a.x), y1 = Y(a.y), x2 = X(b.x), y2 = Y(b.y), L = Math.hypot(x2 - x1, y2 - y1), ux = (x2 - x1) / L, uy = (y2 - y1) / L;
    const sx = x1 + ux * L * .25, sy = y1 + uy * L * .25, ex = x1 + ux * L * .75, ey = y1 + uy * L * .75, dT = a.t - b.t;
    c.strokeStyle = '#d7301f'; c.fillStyle = '#d7301f'; c.lineWidth = Math.min(7, 1.5 + dT * 1.5);
    c.beginPath(); c.moveTo(sx, sy); c.lineTo(ex - ux * 8, ey - uy * 8); c.stroke();
    c.beginPath(); c.moveTo(ex, ey); c.lineTo(ex - ux * 14 - uy * 7, ey - uy * 14 + ux * 7); c.lineTo(ex - ux * 14 + uy * 7, ey - uy * 14 - ux * 7); c.closePath(); c.fill();
    const m = Math.hypot(a.x - b.x, a.y - b.y) / 100;
    if (c.canvas.clientWidth >= 520) label(c, (sx + ex) / 2, (sy + ey) / 2 - 14, `−${fmt(dT)}° · ${fmt(dT / m, 2)}°/m`, '#d7301f');
  }
}

function hatchEmpty(c, X, Y, pts) {
  const used = new Set(pts.map(p => p.room));
  c.save(); c.strokeStyle = 'rgba(60,40,120,.45)'; c.lineWidth = 1;
  geo.rooms.forEach((r, k) => {
    if (used.has(k)) return;
    c.save(); c.beginPath(); r.pts.forEach(([x, y], i) => i ? c.lineTo(X(x), Y(y)) : c.moveTo(X(x), Y(y))); c.closePath(); c.clip();
    const xs = r.pts.map(p => X(p[0])), ys = r.pts.map(p => Y(p[1])), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    c.beginPath(); for (let d = x0 - (y1 - y0); d < x1; d += 8) { c.moveTo(d, y1); c.lineTo(d + (y1 - y0), y0); } c.stroke();
    c.restore();
  });
  c.restore();
}
function drawSuggestion(c, X, Y, s) {
  if (!s) return;
  const x = X(s.x), y = Y(s.y);
  c.strokeStyle = '#7341d7'; c.lineWidth = 3; c.setLineDash([4, 3]); c.beginPath(); c.arc(x, y, 14, 0, 7); c.stroke(); c.setLineDash([]);
  c.beginPath(); c.moveTo(x - 7, y); c.lineTo(x + 7, y); c.moveTo(x, y - 7); c.lineTo(x, y + 7); c.stroke();
  label(c, x, y - 26, '5ᵉ sonde ici', '#7341d7');
}

function renderRank(pts, ts) {
  const el = $('#rank'); if (!el) return;
  if (pts.length < 2) { el.innerHTML = ''; return; }
  const list = [...pts].sort((a, b) => b.t - a.t), d = list[0].t - list[list.length - 1].t;
  const html = `<div class="small" style="margin:8px 0 4px">${ts == null ? 'De la plus chaude à la plus froide' : 'Classement à cet instant'} · écart ${fmt(d)} °C</div><div class="rankRow">` +
    list.map(p => `<span><i style="background:${tempColor(p.t)}"></i>${esc(dispName(p.s))} <b>${fmt(p.t)}°</b></span>`).join('') + '</div>';
  if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
}

// valeur au doigt
function onTip(e) {
  const tip = $('#heatTip'); if (!tip) return;
  if (planEdit || doorEdit || carte.mode === 'off' || !grid || !isDefaultPlan() || e.target.closest('.pin')) { tip.hidden = true; return; }
  const wrap = $('#planWrap'), r = wrap.getBoundingClientRect(), u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height;
  const [x, y] = toCm(u, v), k = roomAt(x, y), pts = points(frameTs());
  if (k < 0 || pts.length < 2) { tip.hidden = true; return; }
  const c = useModel() ? cellOf(x, y) : -1;
  tip.textContent = c >= 0 ? `${geo.rooms[k].name} · ${fmt(grid.T[c])} °C ± ${fmt(grid.U[c])}` : `${geo.rooms[k].name} · ${fmt(idw(x, y, pts))} °C ± ${fmt(uncertaintyAt(x, y, pts))}`;
  tip.hidden = false;
  tip.style.left = clamp(u * 100, 12, 88) + '%'; tip.style.top = Math.max(0, v * 100 - 7) + '%';
}

// ----- historique animé -----
function step(now) {
  if (!hist.play) return;
  const dt = hist.last ? now - hist.last : 0; hist.last = now;
  hist.pos += dt / 20000 * hist.speed;
  if (hist.pos >= 1) { hist.pos = 1; hist.play = false; }
  renderCarte();
  if (hist.play) hist.raf = requestAnimationFrame(step);
}
function setPlay(on) {
  hist.play = on; cancelAnimationFrame(hist.raf); hist.last = 0;
  if (on) { if (hist.pos >= 1) hist.pos = 0; hist.raf = requestAnimationFrame(step); }
  renderCarte();
}
async function loadPlage() {
  hist.rows = null;
  const sp = histSpan(); if (hist.range !== 'plage' || !sp) return;
  const by = new Map();
  for (const r of await dbRange(sp[0] - 30 * 60e3)) { if (r.ts > sp[1]) continue; if (!by.has(r.id)) by.set(r.id, []); by.get(r.id).push(r); }
  for (const a of by.values()) a.sort((p, q) => p.ts - q.ts);
  hist.rows = by; carteKey = ''; renderCarte();
}

document.addEventListener('click', e => {
  const m = e.target.closest('#cMode [data-cm]'); if (m) { carte.mode = m.dataset.cm; saveCarte(); renderCarte(); return; }
  const s = e.target.closest('#cScale [data-cs]'); if (s) { carte.scale = s.dataset.cs; saveCarte(); renderCarte(); return; }
  if (e.target.closest('#hPlay')) setPlay(!hist.play);
  if (e.target.closest('#cDoors')) { doorEdit = !doorEdit; carteKey = ''; renderCarte(); }
  if (e.target.closest('#cDoorsOpen') || e.target.closest('#cDoorsShut')) { const open = !!e.target.closest('#cDoorsOpen'); carte.doors = {}; if (!open) geo.doors.forEach(d => { if (!d.ext) carte.doors[d.id] = false; }); saveCarte(); renderCarte(); }
  if (e.target.closest('#cAdvice')) { carte.advice = !carte.advice; saveCarte(); renderCarte(); }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'cIso') { carte.iso = t.checked; saveCarte(); }
  else if (t.id === 'cGrad') { carte.grad = t.checked; saveCarte(); }
  else if (t.id === 'cWalls') { carte.walls = t.checked; saveCarte(); }
  else if (t.id === 'hRange') { hist.range = t.value; hist.pos = 1; setPlay(false); if (hist.range === 'plage') { const d = new Date(), iso = x => x.toLocaleDateString('sv-SE'); hist.to = hist.to || iso(d); hist.from = hist.from || iso(new Date(d - 7 * 86400e3)); $('#hFrom').value = hist.from; $('#hTo').value = hist.to; } loadPlage(); }
  else if (t.id === 'hFrom' || t.id === 'hTo') { hist[t.id === 'hFrom' ? 'from' : 'to'] = t.value; hist.pos = 0; loadPlage(); }
  else if (t.id === 'hSpeed') hist.speed = +t.value;
  else return;
  renderCarte();
});
document.addEventListener('input', e => {
  if (e.target.id === 'cAlpha') { carte.alpha = +e.target.value; saveCarte(); renderCarte(); }
  if (e.target.id === 'hTime') { hist.pos = +e.target.value / 1000; if (hist.play) setPlay(false); renderCarte(); }
});
window.addEventListener('resize', () => { carteKey = ''; renderCarte(); });

// ----- phase 3 : ouvertures, portes, conseils de placement -----
function modelNote(info) {
  if (!info) return ' (pas de température extérieure : parois ignorées)';
  const v = info.closed ? 'volets fermés' : 'volets ouverts';
  const sun = info.el <= 0 ? 'nuit' : info.sunOn ? `soleil sur ${info.sunOn > 25 ? 'les' : 'des'} vitrages` : 'pas de soleil direct sur les vitrages';
  return `, dehors ${fmt(info.ext)} °C, ${v}, ${sun}`;
}
function drawOpenings(c, X, Y, info) {
  const closed = info ? info.closed : (typeof voletsClosed === 'function' && voletsClosed(Date.now()));
  c.save(); c.lineCap = 'round';
  for (const w of geo.windows) {
    if (w.az == null) continue;
    const [x1, y1, x2, y2] = w.seg;
    c.strokeStyle = closed ? '#30363d' : '#56b4e9'; c.lineWidth = closed ? 5 : 3;
    c.beginPath(); c.moveTo(X(x1), Y(y1)); c.lineTo(X(x2), Y(y2)); c.stroke();
  }
  geo.doors.forEach((d, k) => {
    if (d.ext) return;
    const [x1, y1, x2, y2] = d.seg, open = doorOpen(k);
    c.strokeStyle = open ? '#e69f00' : '#d7301f'; c.lineWidth = doorEdit ? 6 : 3;
    if (open) c.setLineDash([5, 4]);
    c.beginPath(); c.moveTo(X(x1), Y(y1)); c.lineTo(X(x2), Y(y2)); c.stroke(); c.setLineDash([]);
  });
  c.restore();
}
function onDoorTap(e) {
  if (!doorEdit || !geo || !geo.doors) return;
  const r = $('#planWrap').getBoundingClientRect(), [x, y] = toCm((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  let best = -1, bd = 70;
  geo.doors.forEach((d, k) => { if (d.ext) return; const dd = segDist(x, y, d.seg); if (dd < bd) { bd = dd; best = k; } });
  if (best < 0) return;
  e.stopPropagation();
  const d = geo.doors[best]; carte.doors = carte.doors || {};
  if (doorOpen(best)) carte.doors[d.id] = false; else delete carte.doors[d.id];
  saveCarte(); renderCarte();
  toast(`Porte ${d.rooms.map(id => geo.rooms.find(q => q.id === id)?.name || id).join(' – ')} ${doorOpen(best) ? 'ouverte' : 'fermée'}`);
}
function drawAdvice(c, X, Y, pts, adv) {
  c.save();
  pts.forEach((p, k) => {
    const t = adv.targets[adv.assign[k]]; if (!t || Math.hypot(p.x - t.x, p.y - t.y) < 100) return;
    c.strokeStyle = p.s.m.color || '#7341d7'; c.lineWidth = 2; c.setLineDash([6, 4]);
    c.beginPath(); c.moveTo(X(p.x), Y(p.y)); c.lineTo(X(t.x), Y(t.y)); c.stroke();
  });
  c.setLineDash([]);
  adv.targets.forEach((t, m) => {
    const k = adv.assign.indexOf(m), p = k >= 0 ? pts[k] : null, x = X(t.x), y = Y(t.y);
    c.fillStyle = '#ffffffd9'; c.strokeStyle = p ? p.s.m.color || '#7341d7' : '#7341d7'; c.lineWidth = 3;
    c.beginPath(); c.arc(x, y, 11, 0, 7); c.fill(); c.stroke();
    c.fillStyle = '#111'; c.font = '700 11px system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(String(m + 1), x, y + 1);
  });
  c.restore();
}
const ADVICE_TIPS = ['À 1,2–1,5 m du sol, sur un mur intérieur ou un meuble (jamais au sol : plancher chauffant).',
  'À plus de 1 m des fenêtres et des murs extérieurs, hors soleil direct.',
  'Loin du four, de la plaque, de la télévision et du souffle de la PAC air/air du patio.',
  'Une sonde par pièce de vie principale ; les petites pièces (WC, cellier) sont déduites des voisines.'];
function renderAdvice(adv, pts) {
  const el = $('#advice'); if (!el) return;
  if (!adv) { el.hidden = true; el.dataset.h = ''; return; }
  const dirOf = (dx, dy) => { const a = (Math.atan2(dx, -dy) / RAD + 360) % 360; return ['le nord', 'le nord-est', "l'est", 'le sud-est', 'le sud', 'le sud-ouest', "l'ouest", 'le nord-ouest'][Math.round(a / 45) % 8]; };
  const rows = pts.map((p, k) => {
    const t = adv.targets[adv.assign[k]], d = Math.hypot(p.x - t.x, p.y - t.y), rn = geo.rooms[t.r]?.name || '';
    return `<li><b style="color:${p.s.m.color}">${esc(dispName(p.s))}</b> → ${adv.assign[k] + 1} : ` +
      (d < 100 ? 'déjà bien placée.' : (p.room === t.r ? `déplacer de ${fmt(d / 100)} m vers ${dirOf(t.x - p.x, t.y - p.y)} dans la même pièce.` : `mettre en ${esc(rn)} (${fmt(d / 100)} m vers ${dirOf(t.x - p.x, t.y - p.y)}).`)) + '</li>';
  });
  adv.targets.forEach((t, m) => { if (!adv.assign.includes(m) || adv.assign.indexOf(m) >= pts.length) rows.push(`<li>Sonde supplémentaire → ${m + 1} : ${esc(geo.rooms[t.r]?.name || '')}.</li>`); });
  const gain = adv.before != null ? `<p class="small">Distance moyenne d'un point de la maison à la sonde la plus proche : ${fmt(adv.before / 100)} m aujourd'hui, ${fmt(adv.after / 100)} m avec ces positions (pondérée par l'usage des pièces).</p>` : '';
  const html = `<div class="advBox"><b>Positions conseillées</b> (cercles numérotés sur le plan)<ol>${rows.join('')}</ol>${gain}<p class="small" style="margin:6px 0 2px">Pour une mesure fiable :</p><ul class="small">${ADVICE_TIPS.map(x => `<li>${x}</li>`).join('')}</ul><p class="small">Après déplacement, déverrouillez le plan (cadenas) et glissez chaque pastille à sa nouvelle place.</p></div>`;
  el.hidden = false; if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
}

bootDone.then(loadGeo);
