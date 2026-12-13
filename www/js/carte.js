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
const carte = Object.assign({ mode: 't', iso: true, grad: true, scale: 'fixe', alpha: 0.6, walls: true, doors: {}, advice: false, north: 0, northLock: true }, settings.carte || {});
// couches d'affichage (reprend les anciens réglages : mode « pastilles », isothermes, gradient)
if (!carte.layers) carte.layers = { maison: true, couleurs: carte.mode !== 'off', iso: carte.iso !== false, capteurs: true, temps: true, portes: true, volets: true, noms: false, grad: carte.grad !== false, soleil: false };
if (carte.mode === 'off') carte.mode = 't';
if (carte.layers.flux == null) carte.layers.flux = false;
if (carte.layers.alertes == null) carte.layers.alertes = true;
if (carte.consigne == null) carte.consigne = 19;
// échelle des couleurs : par défaut du min au max de l'instant affiché (choix d'Hervé, 13/12)
if (!carte.scaleV2) { carte.scale = 'inst'; carte.scaleV2 = 1; }
// couches regroupées : « Maison » = image aquarelle du plan (hors préréglages) ; les alertes sont toujours affichées ; « Sondes » = pastilles + bulles,
// « Portes et volets » = les deux, « Flux de chaleur » = flux + gradient entre sondes + classement
const CHIPS = [['maison', 'Maison', ['maison']], ['couleurs', 'Couleurs', ['couleurs']], ['sondes', 'Sondes', ['capteurs', 'temps']], ['noms', 'Noms des pièces', ['noms']], ['ouv', 'Portes et volets', ['portes', 'volets']], ['soleil', 'Soleil', ['soleil']], ['flux', 'Flux de chaleur', ['flux', 'grad']], ['iso', 'Isothermes', ['iso']]];
const PRESETS = [['essentiel', 'Essentiel', ['couleurs', 'sondes', 'ouv']], ['confort', 'Confort', ['couleurs', 'sondes', 'noms', 'ouv']], ['thermique', 'Thermique', ['couleurs', 'sondes', 'ouv', 'soleil', 'flux', 'iso']], ['tout', 'Tout', CHIPS.filter(c => c[0] !== 'maison').map(c => c[0])]];
const MODES = [['t', 'Température', 'Couleurs de 12 à 27 °C'], ['e', 'Écart à la consigne', 'Bleu sous la consigne, rouge au-dessus'], ['h', 'Humidité', 'Humidité relative estimée, buée sur les vitrages'], ['u', 'Incertitude', 'Où la carte est la moins sûre']];
const PRE_CHIPS = CHIPS.filter(c => c[0] !== 'maison');
const chipOn = k => CHIPS.find(c => c[0] === k)[2].every(l => carte.layers[l]);
function setChips(keys) { for (const [k, , ls] of PRE_CHIPS) for (const l of ls) carte.layers[l] = keys.includes(k); carte.layers.alertes = true; }
function normLayers() { for (const [, , ls] of CHIPS) { const on = ls.some(l => carte.layers[l]); for (const l of ls) carte.layers[l] = on; } if (carte.layers.maison == null) carte.layers.maison = true; carte.layers.alertes = true; }
normLayers();
// vue Simple : température, couches « Essentiel », pas de conseils de placement ; la vue Expert retrouve ses réglages
function applyViewToCarte(exp) {
  if (exp) { if (carte.saved) { carte.mode = carte.saved.mode; carte.layers = { ...carte.saved.layers, maison: carte.layers.maison }; carte.advice = carte.saved.advice; carte.saved = null; } }
  else { if (!carte.saved) carte.saved = { mode: carte.mode, layers: { ...carte.layers }, advice: carte.advice }; carte.mode = 't'; carte.advice = false; carte.layers = { ...carte.layers }; setChips(PRESETS[0][2]); }
  saveCarte(); carteKey = '';
}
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
let calqueBad = false;
async function loadGeo() {
  // calque modifié dans l'éditeur du plan (Réglages), sinon calque d'origine
  const saved = calqueBad ? null : store.get('g5075.calque', null);
  try {
    const txt = saved || await (await fetch('calque-maison.svg')).text();
    const doc = new DOMParser().parseFromString(txt, 'image/svg+xml'), svg = doc.documentElement;
    const [, , W, H] = (svg.getAttribute('viewBox') || '0 0 2110 1074').split(/\s+/).map(Number);
    const rooms = [...doc.querySelectorAll('#pieces polygon')].map(p => ({
      id: p.id, name: p.getAttribute('data-nom') || p.id,
      pts: p.getAttribute('points').trim().split(/\s+/).map(q => q.split(',').map(Number))
    }));
    geo = { W, H, rooms, custom: !!saved };
    if (typeof parseModel === 'function') parseModel(doc);
    const nx = Math.ceil(W / CELL), ny = Math.ceil(H / CELL), room = new Int16Array(nx * ny).fill(-1);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = (i + .5) * CELL, y = (j + .5) * CELL;
      room[j * nx + i] = rooms.findIndex(r => inPoly(x, y, r.pts));
    }
    grid = { nx, ny, room, T: new Float32Array(nx * ny), U: new Float32Array(nx * ny), H: new Float32Array(nx * ny) };
    if (typeof modelInit === 'function') try { modelInit(); } catch (e) { log('Modèle de la maison indisponible : ' + (e.message || e)); }
    carteKey = ''; renderAll();
  } catch (e) {
    log('Calque de la maison illisible : ' + (e.message || e));
    if (saved) { calqueBad = true; toast('Plan modifié illisible : plan d\'origine utilisé.'); return loadGeo(); }
  }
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
// écart à la consigne : bleu (froid) → blanc → rouge (chaud)
function rgbDiff(d) { const q = clamp(d / 3, -1, 1); return q < 0 ? [255 + q * 222, 255 + q * 153, 255 + q * 41] : [255 - q * 41, 255 - q * 207, 255 - q * 216]; }
// humidité relative : brun (sec) → vert (bien) → bleu → violet (trop humide)
const HSTOPS = [[30, [191, 129, 45]], [45, [0, 158, 115]], [60, [86, 180, 233]], [70, [0, 90, 200]], [85, [115, 65, 215]]];
function rgbHum(h) { if (!(h >= 0)) return [128, 128, 128]; if (h <= HSTOPS[0][0]) return HSTOPS[0][1]; for (let i = 1; i < HSTOPS.length; i++) if (h <= HSTOPS[i][0]) { const [a, ca] = HSTOPS[i - 1], [b, cb] = HSTOPS[i], q = (h - a) / (b - a); return ca.map((v, k) => v + (cb[k] - v) * q); } return HSTOPS.at(-1)[1]; }
const STOPS = [[12, [86, 180, 233]], [17, [0, 158, 115]], [20, [240, 228, 66]], [23, [230, 159, 0]], [27, [213, 94, 0]]];
function rgbOf(t) {
  if (t <= STOPS[0][0]) return STOPS[0][1];
  for (let i = 1; i < STOPS.length; i++) if (t <= STOPS[i][0]) { const [a, ca] = STOPS[i - 1], [b, cb] = STOPS[i], k = (t - a) / (b - a); return ca.map((v, j) => v + (cb[j] - v) * k); }
  return STOPS[STOPS.length - 1][1];
}
// min et max du champ de température à l'instant affiché (cellules des pièces), 1 °C d'écart au moins
function instRange(g) {
  let lo = Infinity, hi = -Infinity;
  for (let k = 0; k < g.T.length; k++) { if (g.room[k] < 0) continue; const v = g.T[k]; if (v !== v) continue; if (v < lo) lo = v; if (v > hi) hi = v; }
  if (!isFinite(lo)) return null;
  if (hi - lo < 1) { const m = (hi + lo) / 2; lo = m - .5; hi = m + .5; }
  return [lo, hi];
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
    wrap.addEventListener('click', onPlanTap);
  }
  if (!$('#carteCtl')) { $('#planBody').insertAdjacentHTML('afterend', CTL_HTML); $('#cCons2').addEventListener('input', e => { const v = parseFloat(e.target.value); if (v >= 10 && v <= 28) { carte.consigne = v; saveCarte(); renderCarte(); } }); }
  return cv;
}
const CTL_HTML = `<div id="carteCtl">
  <div class="cLegend"><div class="cBar" id="cBar"></div><div class="cTicks" id="cTicks"></div></div>
  <div class="row" id="cBar2" style="margin-top:8px">
    <button class="btn xp" id="cModeBtn"></button>
    <button class="btn xp" data-sheet="shLayers">${ic('lay')}Couches</button>
    <button class="btn" id="hBtn">${ic('play')}Rejouer</button>
    <button class="btn" data-sheet="shOuv">${ic('door')}Ouvertures</button>
    <button class="btn" data-sheet="shMore" aria-label="Plus">${ic('more')}</button>
  </div>
  <div id="cHist" hidden>
    <div class="cRow">
      <select id="hRange" aria-label="Période"><option value="24h">Dernières 24 h</option><option value="7j">7 derniers jours</option><option value="plage">Plage choisie</option></select>
      <span id="hPlage" hidden><input type="date" id="hFrom" aria-label="Du"> au <input type="date" id="hTo" aria-label="Au"></span>
      <button class="btn" id="hPlay"></button>
      <select id="hSpeed" aria-label="Durée de la lecture"><option value="1">en 20 s</option><option value="0.5">en 40 s</option><option value="2">en 10 s</option></select>
      <button class="btn" id="hLive">${ic('x')}Direct</button>
    </div>
    <div id="hBar"><input type="range" id="hTime" min="0" max="1000" value="1000" aria-label="Instant affiché" style="width:100%"><div class="small" id="hLabel"></div></div>
  </div>
  <p class="small xp" id="cNote" style="margin:6px 0 0"></p>
  <div id="advice" hidden></div>
  <div id="rank"></div>
  <div class="sheet" id="shMode" hidden><div class="grab"></div><div class="sh"><h3>Mode de la carte</h3><button class="ico" data-shclose aria-label="Fermer">${ic('x')}</button></div>
    ${MODES.map(([k, l, d]) => `<button class="btn opt" data-cm="${k}"><span>${l}<small>${d}</small></span></button>`).join('')}
    <label for="cCons2" id="cConsBox">Consigne : <input type="number" id="cCons2" step="0.5" min="10" max="28" style="width:90px;display:inline-block"> °C</label>
  </div>
  <div class="sheet" id="shLayers" hidden><div class="grab"></div><div class="sh"><h3>Couches</h3><button class="ico" data-shclose aria-label="Fermer">${ic('x')}</button></div>
    <div class="seg" id="cPre" style="width:100%">${PRESETS.map(([k, l]) => `<button data-pre="${k}" style="flex:1">${l}</button>`).join('')}</div>
    <div class="cLayers" id="cLayers">${CHIPS.map(([k, l]) => `<button class="chip" data-ly="${k}" aria-pressed="false">${l}</button>`).join('')}</div>
  </div>
  <div class="sheet" id="shOuv" hidden><div class="grab"></div><div class="sh"><h3>Ouvertures</h3><button class="ico" data-shclose aria-label="Fermer">${ic('x')}</button></div>
    <p class="small" id="ouvState" style="margin:0 0 8px"></p>
    <div class="row"><button class="btn" data-scn="ouvert">Tout ouvert</button><button class="btn" data-scn="nuit">Nuit (volets fermés)</button><button class="btn" data-scn="ch">Chambres fermées</button><button class="btn" data-scn="auto" id="scnAuto">Revenir au scénario</button></div>
    <div class="xp"><p class="small" style="margin:12px 0 4px">Portes</p><div class="row"><button class="btn" data-dall="1">Toutes ouvertes</button><button class="btn" data-dall="0">Toutes fermées</button></div>
      <p class="small" style="margin:12px 0 4px">Volets par groupe (toucher pour ouvrir ou fermer)</p><div class="row" id="cWinRow"></div></div>
    <p class="small" style="margin:12px 0 0">Touchez une porte ou un volet sur le plan pour l'ouvrir ou le fermer.</p>
  </div>
  <div class="sheet" id="shMore" hidden><div class="grab"></div><div class="sh"><h3>Plus</h3><button class="ico" data-shclose aria-label="Fermer">${ic('x')}</button></div>
    <button class="btn opt" id="cFs">${ic('full')}<span>Plein écran<small>Le plan en grand, en paysage</small></span></button>
    <button class="btn opt" id="cHouse">${ic('home')}<span>Image de la maison<small>Afficher ou masquer le dessin du plan</small></span></button>
    <button class="btn opt" data-sheet="shShare">${ic('share')}<span>Partager<small>Image de la carte, rapport de la semaine, données</small></span></button>
    <button class="btn opt xp" id="cAdvice">${ic('pin')}<span>Positions conseillées<small>Où placer les sondes, et où en ajouter</small></span></button>
    <button class="btn opt xp" id="cCmpGo">${ic('cmp')}<span>Comparer deux moments<small>Dans Analyses, rubrique Comparer</small></span></button>
  </div>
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
  const ok = !!grid && isDefaultPlan(), wrap = $('#planWrap'), L = carte.layers;
  $('#carteCtl').hidden = !ok;
  $('#planImg').style.opacity = ok && !L.maison ? '0' : '';
  $('#cHouse').classList.toggle('on', L.maison !== false);
  wrap.classList.toggle('noTemps', ok && !L.temps && !planEdit);
  if (!ok) { cv.hidden = true; wrap.classList.remove('hist'); placeBubbles(null); return; }
  const ts = frameTs(), pts = points(ts), heat = L.couleurs || carte.mode === 'u';
  wrap.classList.toggle('hist', ts != null);
  // contrôles (barre sous le plan, panneaux, réglages de la carte)
  document.querySelectorAll('#cLayers [data-ly]').forEach(b => b.setAttribute('aria-pressed', chipOn(b.dataset.ly)));
  const onChips = PRE_CHIPS.filter(c => chipOn(c[0])).map(c => c[0]).join();
  document.querySelectorAll('#cPre [data-pre]').forEach(b => b.classList.toggle('on', PRESETS.find(p => p[0] === b.dataset.pre)[2].join() === onChips));
  document.querySelectorAll('#shMode [data-cm]').forEach(b => b.classList.toggle('on', b.dataset.cm === carte.mode));
  const mb = `${ic('mode')}${MODES.find(m => m[0] === carte.mode)[1]} ▾`; if ($('#cModeBtn').dataset.h !== mb) { $('#cModeBtn').innerHTML = mb; $('#cModeBtn').dataset.h = mb; }
  $('#cConsBox').hidden = carte.mode !== 'e'; if (document.activeElement !== $('#cCons2')) $('#cCons2').value = carte.consigne;
  document.querySelectorAll('#cScale button').forEach(b => b.classList.toggle('on', b.dataset.cs === carte.scale));
  document.querySelectorAll('#cIso button').forEach(b => b.classList.toggle('on', +b.dataset.ci === (carte.isoStep || 0.5)));
  if (document.activeElement !== $('#cCons')) $('#cCons').value = carte.consigne;
  $('#cAlpha').value = carte.alpha;
  const hasModel = typeof model !== 'undefined' && !!model;
  $('#cWalls').checked = carte.walls !== false; $('#cAdvice').classList.toggle('on', !!carte.advice);
  if (!$('#shOuv').hidden) renderOuv(hasModel);
  const sp = histSpan();
  $('#cHist').hidden = !sp; $('#hBtn').classList.toggle('on', !!sp);
  $('#hRange').value = hist.range; $('#hPlage').hidden = hist.range !== 'plage';
  const pl = hist.play ? `${ic('pause')}Pause` : `${ic('play')}Lire`; if ($('#hPlay').dataset.h !== pl) { $('#hPlay').innerHTML = pl; $('#hPlay').dataset.h = pl; }
  if (sp) { $('#hTime').value = Math.round(hist.pos * 1000); $('#hLabel').textContent = new Date(ts).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }
  renderRank(pts, ts);
  renderCompass();
  const W = wrap.clientWidth, H = wrap.clientHeight, dpr = Math.min(window.devicePixelRatio || 1, 6000 / Math.max(W, H, 1));
  const pinKey = [...wrap.querySelectorAll('.pin, .snum')].map(p => p.dataset.h + p.style.left + p.style.top).join();
  const mk = (typeof plusKey === 'function' ? plusKey() : '') + (useModel() ? [doorKey(), voletsKey(), carte.north || 0, Math.floor((ts ?? Date.now()) / 600e3), carte.advice].join() : '');
  const key = [W, H, carte.isoStep, carte.mode, carte.scale, carte.alpha, JSON.stringify(L), planEdit, ts, mk, pinKey, pts.map(p => p.x.toFixed(0) + p.y.toFixed(0) + p.t.toFixed(2)).join()].join('|');
  if (key === carteKey) return; carteKey = key;
  cv.hidden = false;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
  const [u0, v0] = toImg(0, 0), X = x => (u0 + CAL.sx * x) * W, Y = y => (v0 + CAL.sy * y) * H;
  let st = null, umax = 0;
  const need = heat || L.iso || L.grad;
  if (pts.length >= 2 && need) {
    st = useModel() ? modelCompute(pts, ts) : compute(pts);
    const { nx, ny, room, T, U } = grid;
    const day = carte.scale === 'jour' ? dayRange() : carte.scale === 'inst' ? instRange(grid) : null;
    const norm = day ? (t => 12 + (t - day[0]) / (day[1] - day[0]) * 15) : (t => t);
    if (carte.mode === 'u') for (let k = 0; k < U.length; k++) if (room[k] >= 0 && U[k] > umax) umax = U[k];
    if (carte.mode === 'h') humField(pts, ts);
    if (heat) {
      const ofc = document.createElement('canvas'); ofc.width = nx; ofc.height = ny;
      const ox = ofc.getContext('2d'), img = ox.createImageData(nx, ny), A = Math.round(carte.alpha * 255);
      for (let k = 0; k < nx * ny; k++) {
        if (room[k] < 0) continue;
        let r, g, b;
        if (carte.mode === 'u') { const q = U[k] / (umax || 1); r = 255 - q * 140; g = 255 - q * 190; b = 255 - q * 40; }
        else if (carte.mode === 'e') [r, g, b] = rgbDiff(T[k] - carte.consigne);
        else if (carte.mode === 'h') [r, g, b] = rgbHum(grid.H[k]);
        else [r, g, b] = rgbOf(norm(T[k]));
        img.data[k * 4] = r; img.data[k * 4 + 1] = g; img.data[k * 4 + 2] = b; img.data[k * 4 + 3] = A;
      }
      ox.putImageData(img, 0, 0);
      c.imageSmoothingEnabled = true; c.drawImage(ofc, X(0), Y(0), X(nx * CELL) - X(0), Y(ny * CELL) - Y(0));
    }
    legend(heat ? (carte.mode === 'u' || carte.mode === 'e' || carte.mode === 'h' ? carte.mode : day || 'fixe') : null, umax);
  } else legend(null);
  // structure de la maison (calque SVG) toujours tracée ; la couche « Maison » ne règle que le dessin aquarelle
  roomOutlines(c, X, Y, L.maison !== false);
  if (L.soleil && typeof model !== 'undefined' && model) drawSun(c, X, Y, ts);
  if (L.noms) roomNames(c, X, Y);
  if (st && L.iso && carte.mode === 't') isolines(c, X, Y, st.lo, st.hi);
  const adv = carte.advice && typeof model !== 'undefined' && model && pts.length ? placementAdvice(pts) : null;
  if (st && carte.mode === 'u') { hatchEmpty(c, X, Y, pts); if (!adv) drawSuggestion(c, X, Y, suggestion(pts)); }
  if (st && L.grad && carte.mode === 't') arrows(c, X, Y, pts);
  if (typeof model !== 'undefined' && model && (L.portes || L.volets)) drawOpenings(c, X, Y, ts);
  if (adv) drawAdvice(c, X, Y, pts, adv);
  if (typeof plusDraw === 'function') plusDraw(c, X, Y, ts, pts, st);
  renderAdvice(adv, pts);
  placeBubbles(c, X, Y, ts, pts);
  if (typeof plusAfter === 'function') plusAfter(ts, pts, st);
  const sug = carte.mode === 'u' && !adv && st ? suggestion(pts) : null;
  $('#cNote').textContent = pts.length < 2 ? (pts.length ? 'Placez au moins deux sondes sur le plan pour tracer la carte.' : (ts == null ? 'Associez les sondes aux pièces pour tracer la carte.' : 'Pas de mesures à cet instant.'))
    : !st ? (L.soleil ? sunNote(ts) : '')
    : carte.mode === 'u'
      ? `Erreur typique entre sondes : ±${fmt(st.rms)} °C (validation croisée). Plus c'est foncé, moins la carte est sûre. Les pièces hachurées n'ont pas de sonde.` + (sug ? ` Une sonde de plus serait la plus utile en ${geo.rooms[sug.room]?.name || 'zone marquée'}.` : '')
      : carte.mode === 'e' ? `Écart à la consigne de ${fmt(carte.consigne, 1)} °C : bleu sous la consigne, rouge au-dessus.` + (useModel() ? modelNote(st.info) .replace(/^, /, ' Calcul : ') + '.' : '')
      : carte.mode === 'h' ? humNote(st)
      : `Estimation entre ${pts.length} sondes` + (useModel() ? ', en suivant les murs et les portes' + modelNote(st.info) : ', sans tenir compte des murs') + '.' + (L.soleil ? ' ' + sunNote(ts) : '') + ' Touchez une porte ou une fenêtre pour l\'ouvrir ou la fermer.';
}

// ----- couches : contours, noms, soleil -----
function roomOutlines(c, X, Y, onImg) {
  c.save(); c.strokeStyle = onImg ? '#1b2330d0' : '#e6edf3'; c.lineWidth = onImg ? 1.2 : 1.5;
  for (const r of geo.rooms) { c.beginPath(); r.pts.forEach(([x, y], i) => i ? c.lineTo(X(x), Y(y)) : c.moveTo(X(x), Y(y))); c.closePath(); c.stroke(); }
  if (geo.env) { c.lineWidth = onImg ? 2.5 : 3.5; c.beginPath(); geo.env.forEach(([x, y], i) => i ? c.lineTo(X(x), Y(y)) : c.moveTo(X(x), Y(y))); c.closePath(); c.stroke(); }
  c.restore();
}
function roomAnchor(r, k) {
  const xs = r.pts.map(p => p[0]), ys = r.pts.map(p => p[1]); let x = (Math.min(...xs) + Math.max(...xs)) / 2, y = (Math.min(...ys) + Math.max(...ys)) / 2;
  if (!inPoly(x, y, r.pts)) { let best = null, bd = Infinity; const { nx, ny, room } = grid; for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (room[j * nx + i] === k) { const cx = (i + .5) * CELL, cy = (j + .5) * CELL, d = Math.hypot(cx - x, cy - y); if (d < bd) { bd = d; best = [cx, cy]; } } if (best) [x, y] = best; }
  return [x, y];
}
function roomNames(c, X, Y) {
  c.save(); c.font = `600 ${c.canvas.clientWidth < 520 ? 9 : 11}px system-ui,sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
  geo.rooms.forEach((r, k) => { const [x, y] = roomAnchor(r, k), t = r.name.replace(' (verrière)', ''); c.lineWidth = 3; c.strokeStyle = '#0d1117cc'; c.strokeText(t, X(x), Y(y) + 22); c.fillStyle = '#e6edf3'; c.fillText(t, X(x), Y(y) + 22); });
  c.restore();
}
// taches de soleil au sol : rayons directs à travers chaque vitrage aux volets ouverts
function sunState(ts) {
  const t = ts ?? Date.now(), sp = sunPos(t), out = typeof outdoorAt === 'function' ? outdoorAt(t) : null;
  return { t, sp, gd: out ? out.gd : null };
}
function drawSun(c, X, Y, ts) {
  const { t, sp, gd } = sunState(ts); if (sp.el <= 1) return;
  const N0 = carte.north || 0, pa = (sp.az + N0) * RAD, dx = -Math.sin(pa), dy = Math.cos(pa), cot = 1 / Math.tan(sp.el * RAD);
  const alpha = gd == null ? 0.35 : clamp(gd / 600, 0, 0.5);
  if (alpha < 0.05) return;
  c.save();
  for (const w of geo.windows) {
    if (w.az == null || w.nx == null || (typeof winClosed === 'function' && winClosed(w.id, t))) continue;
    if (dx * -w.nx + dy * -w.ny <= 0.05) continue;                    // soleil derrière la façade
    const r = geo.rooms.find(q => q.id === w.room); if (!r) continue;
    const [x1, y1, x2, y2] = w.seg, wide = Math.hypot(x2 - x1, y2 - y1) >= 230, L1 = Math.min(1500, (w.allege ?? (wide ? 0 : 90)) * cot), L2 = Math.min(1500, (w.haut ?? 215) * cot);
    c.save(); c.beginPath(); r.pts.forEach(([x, y], i) => i ? c.lineTo(X(x), Y(y)) : c.moveTo(X(x), Y(y))); c.closePath(); c.clip();
    c.fillStyle = `rgba(255,230,0,${alpha})`; c.beginPath();
    c.moveTo(X(x1 + dx * L1), Y(y1 + dy * L1)); c.lineTo(X(x2 + dx * L1), Y(y2 + dy * L1)); c.lineTo(X(x2 + dx * L2), Y(y2 + dy * L2)); c.lineTo(X(x1 + dx * L2), Y(y1 + dy * L2)); c.closePath(); c.fill();
    c.restore();
  }
  c.restore();
}
function sunNote(ts) {
  const { sp, gd } = sunState(ts);
  if (sp.el <= 0) return 'Soleil couché.';
  return `Soleil à ${fmt(sp.el, 0)}° de hauteur, azimut ${fmt(sp.az, 0)}°` + (gd == null ? '' : gd < 25 ? ', ciel couvert : pas de tache de soleil.' : `, rayonnement direct ${fmt(gd, 0)} W/m².`);
}

// ----- bulles reliées au point exact de chaque sonde -----
function placeBubbles(c, X, Y, ts, pts) {
  const wrap = $('#planWrap'); if (!wrap) return;
  const pins = [...wrap.querySelectorAll(':scope > .pin[data-pin]')];
  // contenu des bulles : valeurs de l'instant affiché (direct ou rejoué), une seule bulle par sonde
  for (const p of pins) { const s = sensors.get(p.dataset.pin); if (!s) continue; const h = pinHtml(s); if (p.dataset.h !== h) { p.innerHTML = h; p.dataset.h = h; } }
  if (!c) { pins.forEach(p => { p.style.transform = ''; }); return; }
  const W = wrap.clientWidth, H = wrap.clientHeight, L = carte.layers;
  const dots = pins.map(p => ({ p, x: parseFloat(p.style.left) / 100 * W, y: parseFloat(p.style.top) / 100 * H, w: p.offsetWidth, h: p.offsetHeight }));
  if (drag) for (const d of dots) { d.ox = +d.p.dataset.ox || 0; d.oy = +d.p.dataset.oy || 0; d.p.style.transform = `translate(calc(-50% + ${d.ox}px), calc(-50% + ${d.oy}px))`; }
  else if (L.temps) {
    const placed = [], R = [30, 44, 60], A = [-90, -45, -135, 0, 180, 45, 135, 90];
    for (const d of [...dots].sort((a, b) => a.y - b.y)) {
      let best = null, bs = Infinity;
      for (const r of R) for (const a of A) {
        const ox = Math.cos(a * RAD) * (r + d.w / 2 - 14), oy = Math.sin(a * RAD) * (r + d.h / 2 - 4), cx = d.x + ox, cy = d.y + oy;
        const x0 = cx - d.w / 2, y0 = cy - d.h / 2, x1 = cx + d.w / 2, y1 = cy + d.h / 2;
        let sc = r * 0.4 + (a === -90 ? 0 : 3);
        if (x0 < 2 || y0 < 2 || x1 > W - 2 || y1 > H - 2) sc += 400;
        for (const q of placed) { const ix = Math.max(0, Math.min(x1, q.x1) - Math.max(x0, q.x0)), iy = Math.max(0, Math.min(y1, q.y1) - Math.max(y0, q.y0)); sc += ix * iy; }
        for (const o of dots) if (o.x > x0 - 8 && o.x < x1 + 8 && o.y > y0 - 8 && o.y < y1 + 8) sc += 300;
        if (sc < bs) { bs = sc; best = { ox, oy, x0, y0, x1, y1 }; }
      }
      placed.push(best); d.ox = best.ox; d.oy = best.oy; d.p.dataset.ox = best.ox.toFixed(1); d.p.dataset.oy = best.oy.toFixed(1);
      d.p.style.transform = `translate(calc(-50% + ${best.ox.toFixed(1)}px), calc(-50% + ${best.oy.toFixed(1)}px))`;
    }
    c.save(); c.lineWidth = 1.5;
    for (const d of dots) { c.strokeStyle = '#e6edf3'; c.beginPath(); c.moveTo(d.x, d.y); c.lineTo(d.x + d.ox, d.y + d.oy); c.stroke(); }
    c.restore();
  }
  // le point exact de chaque sonde est la pastille numérotée (élément .snum, déplaçable quand le plan est déverrouillé)
  wrap.classList.toggle('noCapt', !L.capteurs && !L.temps && !planEdit);
}

// ----- boussole -----
function renderCompass() {
  const wrap = $('#planWrap'); if (!wrap) return;
  let el = $('#compass');
  if (!el) {
    wrap.insertAdjacentHTML('beforeend', `<div id="compass" title="Nord du plan (réglable dans Réglages, rubrique Maison)"><svg viewBox="-20 -20 40 40" width="40" height="40"><circle r="18" fill="#0e1116cc" stroke="#e6edf3" stroke-width="1.5"/><g id="cmpN"><path d="M0 -15 L5 2 L0 -1 L-5 2Z" fill="#d7301f"/><path d="M0 15 L5 -2 L0 1 L-5 -2Z" fill="#e6edf3"/></g></svg></div>`);
    el = $('#compass');
  }
  $('#cmpN').setAttribute('transform', `rotate(${carte.north || 0})`);
}
// ----- groupes de volets -----
const WIN_GROUPS = [['sud', 'Sud', w => w.o === 'sud'], ['est', 'Est', w => w.o === 'est'], ['nord', 'Nord', w => w.o === 'nord'], ['ouest', 'Ouest', w => w.o === 'ouest'], ['ch', 'Chambres', w => /^chambre|^dressing/.test(w.room)], ['vie', 'Pièces de vie', w => /^sejour|^cuisine/.test(w.room)]];
const extWins = () => geo && geo.windows ? geo.windows.filter(w => w.az != null) : [];
// panneau Ouvertures : état des volets, scénarios, groupes
function renderOuv(hasModel) {
  const ws = hasModel ? extWins() : [], now = Date.now(), shut = ws.filter(w => winClosed(w.id, now)).length;
  const doorsShut = hasModel && geo.doors ? geo.doors.filter((d, k) => !d.ext && !doorOpen(k)).length : 0;
  const manual = manualWins() || (volets.ovr && now < volets.ovr.until);
  const pl = volets.on && typeof voletsPlanned === 'function' ? voletsPlanned(now).next : null;
  const st = `${shut ? shut + ' volet' + (shut > 1 ? 's' : '') + ' fermé' + (shut > 1 ? 's' : '') : 'Volets ouverts'} sur ${ws.length} · ${doorsShut ? doorsShut + ' porte' + (doorsShut > 1 ? 's' : '') + ' fermée' + (doorsShut > 1 ? 's' : '') : 'portes ouvertes'}` +
    (volets.on ? (manual ? ' · réglé à la main' : ` · scénario automatique${pl ? ', prochain changement ' + new Date(pl).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : ''}`) : '');
  if ($('#ouvState').textContent !== st) $('#ouvState').textContent = st;
  $('#scnAuto').hidden = !manual;
  if (hasModel) renderWinRow();
}
function renderWinRow() {
  const ws = extWins(), now = Date.now(), shut = ws.filter(w => winClosed(w.id, now)).length;
  const grp = WIN_GROUPS.filter(([, , f]) => ws.some(f)).map(([k, l, f]) => { const g = ws.filter(f), allShut = g.every(w => winClosed(w.id, now)); return `<button class="btn ${allShut ? 'on' : ''}" data-wg="${k}" title="${allShut ? 'Ouvrir' : 'Fermer'} ${l.toLowerCase()}">${l}</button>`; }).join('');
  const html = grp;
  const el = $('#cWinRow'); if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
}

function legend(kind, umax) {
  const bar = $('#cBar'), ticks = $('#cTicks'); if (!bar) return;
  bar.parentNode.hidden = !kind;
  if (!kind) return;
  if (kind === 'u') { bar.style.background = 'linear-gradient(90deg,#fff,#7341d7)'; ticks.innerHTML = `<span>sûre</span><span>±${fmt(umax)} °C</span>`; return; }
  if (kind === 'e') { bar.style.background = 'linear-gradient(90deg,' + [-3, -1.5, 0, 1.5, 3].map((d, i) => `rgb(${rgbDiff(d)}) ${i * 25}%`).join(',') + ')'; ticks.innerHTML = ['−3', '−1,5', 'consigne', '+1,5', '+3 °C'].map(v => `<span>${v}</span>`).join(''); return; }
  if (kind === 'h') { bar.style.background = 'linear-gradient(90deg,' + [30, 40, 50, 60, 70, 85].map((h, i) => `rgb(${rgbHum(h)}) ${i * 20}%`).join(',') + ')'; ticks.innerHTML = ['30', '40', '50', '60', '70', '85 %'].map(v => `<span>${v}</span>`).join(''); return; }
  bar.style.background = 'linear-gradient(90deg,' + STOPS.map(([t, c]) => `rgb(${c}) ${(t - 12) / 15 * 100}%`).join(',') + ')';
  const vals = kind === 'fixe' ? STOPS.map(s => s[0]) : STOPS.map(s => kind[0] + (s[0] - 12) / 15 * (kind[1] - kind[0]));
  ticks.innerHTML = vals.map(v => `<span>${fmt(v, kind === 'fixe' ? 0 : 1)}</span>`).join('');
}

// lignes d'égale température (carrés marchants)
function isolines(c, X, Y, lo, hi) {
  const { nx, ny, room, T } = grid, cx = i => X((i + .5) * CELL), cy = j => Y((j + .5) * CELL);
  c.lineWidth = 1; c.font = '10px system-ui,sans-serif';
  const st = carte.isoStep || 0.5;
  for (let m = Math.ceil(lo / st - 1e-9); m * st <= hi; m++) {
    const lv = m * st, major = Math.abs(lv - Math.round(lv)) < 1e-6;
    c.strokeStyle = major ? 'rgba(20,20,20,.75)' : st < 0.3 ? 'rgba(20,20,20,.22)' : 'rgba(20,20,20,.35)';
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
  if (pts.length < 2 || !carte.layers.flux) { el.innerHTML = ''; el.dataset.h = ''; return; }
  const list = [...pts].sort((a, b) => b.t - a.t), d = list[0].t - list[list.length - 1].t;
  const html = `<div class="small" style="margin:8px 0 4px">${ts == null ? 'De la plus chaude à la plus froide' : 'Classement à cet instant'} · écart ${fmt(d)} °C</div><div class="rankRow">` +
    list.map(p => `<span><i style="background:${tempColor(p.t)}"></i>${esc(dispName(p.s))} <b>${fmt(p.t)}°</b></span>`).join('') + '</div>';
  if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
}

// valeur au doigt
function onTip(e) {
  const tip = $('#heatTip'); if (!tip) return;
  if (planEdit || !(carte.layers.couleurs || carte.mode === 'u') || !grid || !isDefaultPlan() || e.target.closest('.pin, .snum')) { tip.hidden = true; return; }
  const wrap = $('#planWrap'), r = wrap.getBoundingClientRect(), u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height;
  const [x, y] = toCm(u, v), k = roomAt(x, y), pts = points(frameTs());
  if (k < 0 || pts.length < 2) { tip.hidden = true; return; }
  const c = useModel() ? cellOf(x, y) : -1;
  tip.textContent = c >= 0 ? `${geo.rooms[k].name} · ${fmt(grid.T[c])} °C ± ${fmt(grid.U[c])}` + (carte.mode === 'h' ? ` · ${fmt(grid.H[c], 0)} %` : carte.mode === 'e' ? ` · ${grid.T[c] >= carte.consigne ? '+' : ''}${fmt(grid.T[c] - carte.consigne)}` : '') : `${geo.rooms[k].name} · ${fmt(idw(x, y, pts))} °C ± ${fmt(uncertaintyAt(x, y, pts))}`;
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
  const shb = e.target.closest('[data-sheet]'); if (shb) { openSheet(shb.dataset.sheet); return; }
  if (e.target.closest('#cModeBtn')) { openSheet('shMode'); return; }
  const m = e.target.closest('#shMode [data-cm]'); if (m) { carte.mode = m.dataset.cm; saveCarte(); if (carte.mode !== 'e') closeSheets(); renderCarte(); return; }
  const pr = e.target.closest('#cPre [data-pre]'); if (pr) { setChips(PRESETS.find(p => p[0] === pr.dataset.pre)[2]); saveCarte(); renderAll(); return; }
  const sc = e.target.closest('[data-scn]'); if (sc) { scenario(sc.dataset.scn); return; }
  if (e.target.closest('#hBtn')) { if (hist.range === 'direct') { hist.range = '24h'; hist.pos = 0; setPlay(true); } else { hist.range = 'direct'; hist.pos = 1; setPlay(false); loadPlage(); } renderAll(); return; }
  if (e.target.closest('#hLive')) { hist.range = 'direct'; hist.pos = 1; setPlay(false); loadPlage(); renderAll(); return; }
  const ci = e.target.closest('#cIso [data-ci]'); if (ci) { carte.isoStep = +ci.dataset.ci; saveCarte(); renderCarte(); return; }
  const s = e.target.closest('#cScale [data-cs]'); if (s) { carte.scale = s.dataset.cs; saveCarte(); renderCarte(); return; }
  if (e.target.closest('#hPlay')) setPlay(!hist.play);
  const ly = e.target.closest('#cLayers [data-ly]'); if (ly) { const on = !chipOn(ly.dataset.ly); for (const l of CHIPS.find(c => c[0] === ly.dataset.ly)[2]) carte.layers[l] = on; saveCarte(); renderAll(); return; }
  const da = e.target.closest('[data-dall]'); if (da) { const v = da.dataset.dall; carte.doors = {}; if (v !== '1') geo.doors.forEach(d => { if (!d.ext && (v === '0' || d.rooms.some(r => /^chambre|^dressing/.test(r)))) carte.doors[d.id] = false; }); if (v === 'ch') geo.doors.forEach(d => { if (d.rooms.some(r => /^dressing/.test(r))) delete carte.doors[d.id]; }); saveCarte(); renderCarte(); return; }
  const wa = e.target.closest('[data-wall]'); if (wa) { const v = wa.dataset.wall; if (v === 'auto') clearWins(); else setWins(extWins().map(w => w.id), v === '1'); extKey = ''; renderAll(); return; }
  const wg = e.target.closest('[data-wg]'); if (wg) { const g = extWins().filter(WIN_GROUPS.find(q => q[0] === wg.dataset.wg)[2]), all = g.every(w => winClosed(w.id)); setWins(g.map(w => w.id), !all); extKey = ''; renderAll(); return; }
  if (e.target.closest('#cHouse')) { carte.layers.maison = carte.layers.maison === false; saveCarte(); carteKey = ''; renderAll(); return; }
  if (e.target.closest('#cAdvice')) { carte.advice = !carte.advice; saveCarte(); closeSheets(); renderCarte(); }
});
// scénarios d'ouverture : tout ouvert, nuit (volets fermés), chambres fermées, retour au scénario automatique
function scenario(k) {
  if (!geo || !geo.doors) return;
  if (k === 'auto') clearWins();
  else if (k === 'ouvert') { carte.doors = {}; setWins(extWins().map(w => w.id), false); }
  else if (k === 'nuit') setWins(extWins().map(w => w.id), true);
  else if (k === 'ch') { carte.doors = {}; geo.doors.forEach(d => { if (!d.ext && d.rooms.some(r => /^chambre/.test(r)) && !d.rooms.some(r => /^dressing/.test(r))) carte.doors[d.id] = false; }); }
  saveCarte(); extKey = ''; carteKey = ''; renderAll();
  toast({ ouvert: 'Portes et volets ouverts', nuit: 'Volets fermés', ch: 'Portes des chambres fermées', auto: 'Volets : retour au scénario automatique' }[k]);
}
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'cWalls') { carte.walls = t.checked; saveCarte(); }
  else if (t.id === 'hRange') { hist.range = t.value; hist.pos = 1; setPlay(false); if (hist.range === 'plage') { const d = new Date(), iso = x => x.toLocaleDateString('sv-SE'); hist.to = hist.to || iso(d); hist.from = hist.from || iso(new Date(d - 7 * 86400e3)); $('#hFrom').value = hist.from; $('#hTo').value = hist.to; } loadPlage(); }
  else if (t.id === 'hFrom' || t.id === 'hTo') { hist[t.id === 'hFrom' ? 'from' : 'to'] = t.value; hist.pos = 0; loadPlage(); }
  else if (t.id === 'hSpeed') hist.speed = +t.value;
  else return;
  renderCarte();
});
document.addEventListener('input', e => {
  if (e.target.id === 'cCons') { const v = parseFloat(e.target.value); if (v >= 10 && v <= 28) { carte.consigne = v; saveCarte(); renderCarte(); } }
  if (e.target.id === 'cAlpha') { carte.alpha = +e.target.value; saveCarte(); renderCarte(); }
  if (e.target.id === 'hTime') { hist.pos = +e.target.value / 1000; if (hist.play) setPlay(false); renderCarte(); }
});
window.addEventListener('resize', () => { carteKey = ''; renderCarte(); });

// ----- phase 3 : ouvertures, portes, conseils de placement -----
function modelNote(info) {
  if (!info) return ' (pas de température extérieure : parois ignorées)';
  const v = info.nClosed === 0 ? 'volets ouverts' : info.closed ? 'volets fermés' : `${info.nClosed}/${info.nWin} volets fermés`;
  const sun = info.el <= 0 ? 'nuit' : info.sunOn ? `soleil sur ${info.sunOn > 25 ? 'les' : 'des'} vitrages` : 'pas de soleil direct sur les vitrages';
  return `, dehors ${fmt(info.ext)} °C, ${v}, ${sun}`;
}
function drawOpenings(c, X, Y, ts) {
  const t = ts ?? Date.now(), L = carte.layers;
  c.save(); c.lineCap = 'round';
  if (L.volets) for (const w of geo.windows) {
    if (w.az == null) continue;
    const [x1, y1, x2, y2] = w.seg, shut = typeof winClosed === 'function' && winClosed(w.id, t);
    c.strokeStyle = shut ? '#30363d' : '#56b4e9'; c.lineWidth = shut ? 6 : 4;
    c.beginPath(); c.moveTo(X(x1), Y(y1)); c.lineTo(X(x2), Y(y2)); c.stroke();
  }
  if (L.portes) geo.doors.forEach((d, k) => {
    if (d.ext) return;
    const [x1, y1, x2, y2] = d.seg, open = doorOpen(k);
    c.strokeStyle = open ? '#e69f00' : '#d7301f'; c.lineWidth = 4;
    if (open) c.setLineDash([5, 4]);
    c.beginPath(); c.moveTo(X(x1), Y(y1)); c.lineTo(X(x2), Y(y2)); c.stroke(); c.setLineDash([]);
  });
  c.restore();
}
// un appui sur une porte ou une fenêtre l'ouvre ou la ferme
function onPlanTap(e) {
  if (planEdit || !geo || !geo.doors || e.target.closest('.pin, .snum') || e.target.closest('#compass') || frameTs() != null) return;
  const L = carte.layers, r = $('#planWrap').getBoundingClientRect(), [x, y] = toCm((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  const tol = 22 / (r.width * CAL.sx);                        // 22 px à l'écran, en cm
  let best = null, bd = Math.max(35, tol);
  if (L.portes) geo.doors.forEach((d, k) => { if (d.ext) return; const dd = segDist(x, y, d.seg); if (dd < bd) { bd = dd; best = { k: 'd', i: k }; } });
  if (L.volets) geo.windows.forEach(w => { if (w.az == null) return; const dd = segDist(x, y, w.seg); if (dd < bd) { bd = dd; best = { k: 'w', w }; } });
  if (!best) { if (typeof openRoomSheet === 'function') { const k = roomAt(x, y); if (k >= 0) openRoomSheet(k); } return; }
  e.stopPropagation(); $('#heatTip').hidden = true;
  const nm = id => geo.rooms.find(q => q.id === id)?.name || id;
  if (best.k === 'd') {
    const d = geo.doors[best.i]; carte.doors = carte.doors || {};
    if (doorOpen(best.i)) carte.doors[d.id] = false; else delete carte.doors[d.id];
    saveCarte(); renderCarte(); toast(`Porte ${d.rooms.map(nm).join(' – ')} ${doorOpen(best.i) ? 'ouverte' : 'fermée'}`);
  } else {
    const shut = !winClosed(best.w.id); setWins([best.w.id], shut); extKey = ''; renderAll();
    toast(`Volet ${nm(best.w.room)} (${best.w.o || 'fenêtre'}) ${shut ? 'fermé' : 'ouvert'}`);
  }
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
    c.fillStyle = '#111'; c.font = '700 11px system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(p ? String(sensorNum(p.s)) : '+', x, y + 1);
  });
  c.restore();
}
const ADVICE_TIPS = ['Fixée à 1,2–1,5 m du sol sur une cloison (les positions proposées sont toutes sur un mur) ; jamais au sol : plancher chauffant.',
  'À plus de 1 m des fenêtres et des murs extérieurs, hors soleil direct.',
  'Loin du four, de la plaque, de la télévision et du souffle de la PAC air/air du patio.',
  'Une sonde par pièce de vie principale ; les petites pièces (WC, cellier) sont déduites des voisines.'];
function renderAdvice(adv, pts) {
  const el = $('#advice'); if (!el) return;
  if (!adv) { el.hidden = true; el.dataset.h = ''; return; }
  const dirOf = (dx, dy) => { const a = (Math.atan2(dx, -dy) / RAD + 360) % 360; return ['le nord', 'le nord-est', "l'est", 'le sud-est', 'le sud', 'le sud-ouest', "l'ouest", 'le nord-ouest'][Math.round(a / 45) % 8]; };
  const rows = pts.map((p, k) => {
    const t = adv.targets[adv.assign[k]], d = Math.hypot(p.x - t.x, p.y - t.y), rn = geo.rooms[t.r]?.name || '';
    return `<li><b style="color:${p.s.m.color}">${sensorNum(p.s)} · ${esc(dispName(p.s))}</b> : ` +
      (d < 100 ? 'déjà bien placée.' : (p.room === t.r ? `déplacer de ${fmt(d / 100)} m vers ${dirOf(t.x - p.x, t.y - p.y)} dans la même pièce` : `mettre en ${esc(rn)} (${fmt(d / 100)} m vers ${dirOf(t.x - p.x, t.y - p.y)})`) + (t.wall ? `, à fixer sur la ${esc(t.wall)}.` : '.')) + '</li>';
  });
  adv.targets.forEach((t, m) => { if (!adv.assign.includes(m) || adv.assign.indexOf(m) >= pts.length) rows.push(`<li>Sonde supplémentaire (+) : ${esc(geo.rooms[t.r]?.name || '')}${t.wall ? ', sur la ' + esc(t.wall) : ''}.</li>`); });
  const gain = adv.before != null ? `<p class="small">Distance moyenne d'un point de la maison à la sonde la plus proche : ${fmt(adv.before / 100)} m aujourd'hui, ${fmt(adv.after / 100)} m avec ces positions sur les murs (pondérée par l'usage des pièces).${adv.after > adv.before ? ' Vos sondes actuelles couvrent un peu mieux la maison, mais elles ne sont pas toutes contre un mur : ces positions sont le meilleur compromis pour une sonde fixée.' : ''}</p>` : '';
  const html = `<div class="advBox"><b>Positions conseillées</b> (cercles blancs portant le numéro de la sonde à y mettre)<ol>${rows.join('')}</ol>${gain}<p class="small" style="margin:6px 0 2px">Pour une mesure fiable :</p><ul class="small">${ADVICE_TIPS.map(x => `<li>${x}</li>`).join('')}</ul><p class="small">Après déplacement, déverrouillez le plan (cadenas) et glissez chaque pastille à sa nouvelle place.</p></div>`;
  el.hidden = false; if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
}

bootDone.then(loadGeo);
