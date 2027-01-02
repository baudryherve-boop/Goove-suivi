'use strict';
// ---------- Analyses (phase 4) ----------
// Confort, humidité et condensation, événements, performance de la maison,
// degrés-jours et cycles de chauffe, prévision 12 h, comparatifs et notes datées.
// Les calculs longs travaillent sur des moyennes par quart d'heure (35 jours lus dans IndexedDB),
// les événements sur les mesures fines des 7 derniers jours gardées en mémoire.

const ANA_STEP = 15 * 60e3, ANA_DAYS = 35, BH = ANA_STEP / 3600e3;   // pas en heures
// surface, inertie, vitrages… : paramètres du modèle (Réglages)
const ana = Object.assign({ tab: 'confort', per: 7, cmp: 'pieces', marks: true, trail: 24 }, settings.ana || {});
const saveAna = () => { settings.ana = ana; saveSettings(); };
const NOTES_KEY = 'g5075.notes';
let notes = store.get(NOTES_KEY, []);
const saveNotes = () => store.set(NOTES_KEY, notes);
let bins = null, binsAt = 0, binsBusy = false, anaKey = '', evCache = { at: 0, list: [] }, perfCache = { at: 0, res: null };

// ----- physique de l'air humide -----
const psat = t => 6.112 * Math.exp(17.62 * t / (243.12 + t));                 // hPa
const absHum = (t, h) => 216.7 * (h / 100 * psat(t)) / (273.15 + t);           // g/m³
const nanMean = a => { let s = 0, n = 0; for (const v of a) if (v === v) { s += v; n++; } return n ? s / n : NaN; };
const median = a => { const b = a.filter(v => v === v).sort((x, y) => x - y); return b.length ? b[b.length >> 1] : NaN; };
const hhmm = ts => new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const dayLbl = ts => new Date(ts).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
const startOfDay = ts => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };

// ----- lecture de l'historique en quarts d'heure -----
let binsP = null, binsDone = null;      // lecture en cours : loadBins() rend une promesse, tenue quand « bins » est à jour
function loadBins(force) {
  if (binsBusy) return binsP;
  if (!force && bins && Date.now() - binsAt < 30 * 60e3) return Promise.resolve();
  binsBusy = true; binsP = new Promise(r => { binsDone = r; });
  const now = Date.now(), t0 = Math.floor((now - ANA_DAYS * 86400e3) / ANA_STEP) * ANA_STEP, n = Math.ceil((now - t0) / ANA_STEP) + 1;
  const mk = () => ({ st: new Float64Array(n), sh: new Float64Array(n), sg: new Float64Array(n), sd: new Float64Array(n), c: new Uint16Array(n), ch: new Uint16Array(n), cg: new Uint16Array(n) });
  const accDb = new Map(), accMem = new Map();
  const add = (acc, r) => {
    const k = Math.floor((r.ts - t0) / ANA_STEP); if (k < 0 || k >= n || r.t == null) return;
    let a = acc.get(r.id); if (!a) acc.set(r.id, a = mk());
    a.st[k] += r.t; a.c[k]++;
    if (r.h != null) { a.sh[k] += r.h; a.ch[k]++; }
    if (r.g != null) { a.sg[k] += r.g; a.sd[k] += r.gd || 0; a.cg[k]++; }
  };
  const finish = () => {
    for (const s of sensors.values()) for (let i = lowerBound(s.data, t0); i < s.data.length; i++) add(accMem, s.data[i]);
    const by = new Map();
    for (const id of new Set([...accDb.keys(), ...accMem.keys()])) {
      const A = accDb.get(id), M = accMem.get(id), m = meta[id] || {}, ot = m.ot || 0, oh = m.oh || 0;
      const T = new Float32Array(n).fill(NaN), H = new Float32Array(n).fill(NaN), G = new Float32Array(n).fill(NaN), GD = new Float32Array(n).fill(NaN);
      for (let k = 0; k < n; k++) {
        const a = A && A.c[k] ? A : M && M.c[k] ? M : null; if (!a) continue;
        T[k] = a.st[k] / a.c[k] + ot;
        if (a.ch[k]) H[k] = clamp(a.sh[k] / a.ch[k] + oh, 0, 100);
        if (a.cg[k]) { G[k] = a.sg[k] / a.cg[k]; GD[k] = a.sd[k] / a.cg[k]; }
      }
      if (meta[id] && meta[id].virt) for (const X of [T, H, G, GD]) fillGaps(X, 12);   // mesures horaires : interpolation jusqu'à 3 h
      by.set(id, { T, H, G, GD });
    }
    bins = { t0, n, by }; binsAt = Date.now(); binsBusy = false; perfCache.at = 0; evCache.at = 0; anaKey = ''; prevAt = 0; renderAna(); if (typeof renderLegend === 'function') renderLegend(); binsDone();
  };
  if (!db) { finish(); return binsP; }
  // mesures brutes à partir de « from » (le reste vient des moyennes au quart d'heure déjà stockées)
  const readRaw = from => {
    try {
      const rq = db.transaction('samples').objectStore('samples').index('ts').openCursor(IDBKeyRange.lowerBound(from));
      rq.onsuccess = () => { const c = rq.result; if (c) { add(accDb, c.value); c.continue(); } else finish(); };
      rq.onerror = finish;
    } catch { finish(); }
  };
  if (typeof q15Sync !== 'function') { readRaw(t0); return binsP; }
  q15Sync().then(async ok => {
    const done = ok ? q15State.done : 0;
    if (!done || done <= t0) return readRaw(t0);
    const k0 = t0 / ANA_STEP;
    const okRead = await q15Read(t0, done, r => {
      const k = r.k - k0; if (k < 0 || k >= n || !r.c) return;
      let a = accDb.get(r.id); if (!a) accDb.set(r.id, a = mk());
      a.st[k] += r.st; a.c[k] += r.c; a.sh[k] += r.sh; a.ch[k] += r.ch; a.sg[k] += r.sg; a.sd[k] += r.sd; a.cg[k] += r.cg;
    });
    readRaw(okRead ? done : t0);
  }).catch(() => readRaw(t0));
  return binsP;
}
function fillGaps(X, maxGap) {
  let last = -1;
  for (let k = 0; k < X.length; k++) {
    if (X[k] !== X[k]) continue;
    if (last >= 0 && k - last > 1 && k - last <= maxGap) for (let m = last + 1; m < k; m++) X[m] = X[last] + (X[k] - X[last]) * (m - last) / (k - last);
    last = k;
  }
  // prolonge la dernière valeur d'une heure au plus (mesure horaire en cours)
  if (last >= 0) for (let m = last + 1; m < Math.min(X.length, last + 5); m++) X[m] = X[last];
}
const kOf = ts => Math.floor((ts - bins.t0) / ANA_STEP);
const tsOf = k => bins.t0 + (k + .5) * ANA_STEP;
const extB = () => bins && bins.by.get('EXT');
function rooms() {
  if (!bins) return [];
  return [...sensors.values()].filter(s => !s.virt && bins.by.has(s.id)).map(s => {
    let rid = null;
    if (s.m.pos && typeof toCm === 'function' && typeof geo !== 'undefined' && geo) { const [x, y] = toCm(s.m.pos.x, s.m.pos.y), k = roomAt(x, y); if (k >= 0) rid = geo.rooms[k].id; }
    return { s, id: s.id, name: dispName(s), color: s.m.color, rid, b: bins.by.get(s.id) };
  });
}
function houseMean() {
  const R = rooms(), n = bins.n, T = new Float32Array(n).fill(NaN);
  for (let k = 0; k < n; k++) { let s = 0, c = 0; for (const r of R) { const v = r.b.T[k]; if (v === v) { s += v; c++; } } if (c) T[k] = s / c; }
  return T;
}
function statRange(X, a, b) {
  let s = 0, n = 0, lo = Infinity, hi = -Infinity;
  for (let k = Math.max(0, kOf(a)); k < Math.min(bins.n, kOf(b) + 1); k++) { const v = X[k]; if (v !== v) continue; s += v; n++; if (v < lo) lo = v; if (v > hi) hi = v; }
  return n ? { mean: s / n, min: lo, max: hi, n } : { mean: NaN, min: NaN, max: NaN, n: 0 };
}
function extMean(days) { const E = extB(); return E ? statRange(E.T, Date.now() - days * 86400e3, Date.now()).mean : NaN; }

// ----- confort -----
function comfortBand(rid) {
  const winter = !(extMean(7) >= 15);
  const bed = rid && (rid.startsWith('chambre') || rid.startsWith('dressing'));
  return { winter, t: winter ? (bed ? [17, 20] : [19, 22]) : [20, 26], h: [40, 60] };
}
function comfortStats(r, days) {
  const band = comfortBand(r.rid), a = kOf(Date.now() - days * 86400e3);
  let n = 0, ok = 0, cold = 0, hot = 0, dry = 0, wet = 0;
  for (let k = Math.max(0, a); k < bins.n; k++) {
    const t = r.b.T[k], h = r.b.H[k]; if (t !== t) continue; n++;
    const tc0 = t < band.t[0], th = t > band.t[1], hd = h === h && h < band.h[0], hw = h === h && h > band.h[1];
    if (tc0) cold++; if (th) hot++; if (hd) dry++; if (hw) wet++;
    if (!tc0 && !th && !hd && !hw) ok++;
  }
  return { band, n, score: n ? Math.round(ok / n * 100) : null, cold: cold * BH, hot: hot * BH, dry: dry * BH, wet: wet * BH };
}
function tabConfort() {
  const R = rooms(); if (!R.length) return '<p class="small">Pas encore de mesures.</p>';
  const rows = R.map(r => {
    const st = comfortStats(r, ana.per), t = tc(r.s), h = hc(r.s);
    const sc = st.score == null ? '—' : `<b style="color:${st.score >= 80 ? 'var(--ok)' : st.score >= 50 ? 'var(--warn)' : 'var(--bad)'}">${st.score}</b>`;
    return `<tr><td>${dot(r.color)}${esc(r.name)}</td><td>${fmt(t)}° · ${fmt(h, 0)} %</td><td>${st.band.t[0]}–${st.band.t[1]} °C</td>${uiNew() ? '' : `<td>${sc}</td>`}<td>${fmt(st.cold, 0)} h</td><td>${fmt(st.hot, 0)} h</td><td>${fmt(st.dry, 0)} h</td><td>${fmt(st.wet, 0)} h</td></tr>`;
  }).join('');
  const w = comfortBand(null).winter;
  const TR = [[6, '6 h'], [24, '24 h'], [72, '3 j'], [168, '7 j']];
  const old = !uiNew();   // trace et score : retirés de l'interface simplifiée
  return `${old ? `<div class="tools" style="margin:0 0 6px"><span class="small">Trace fantôme</span><div class="seg" id="anaTrail">${TR.map(([v, l]) => `<button data-trail="${v}" class="${ana.trail === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>` : ''}
  <canvas id="anaDia" class="anaCv" style="height:260px"></canvas>
  <p class="small">${old ? 'Trace fantôme : le chemin de chaque pièce, un point par quart d\'heure, qui s\'estompe avec l\'âge ; gros' : 'Gros'} point = maintenant. Pincez horizontalement ou verticalement pour zoomer. Cadre plein : zone de confort ${w ? 'des pièces de vie (19–22 °C)' : 'd\'été (20–26 °C)'}${w ? ', pointillés : chambres (17–20 °C)' : ''}, humidité 40–60 %.</p>
  <div class="tblwrap"><table><tr><th>Pièce</th><th>Maintenant</th><th>Visé</th>${old ? '<th>Score</th>' : ''}<th>Trop froid</th><th>Trop chaud</th><th>Trop sec</th><th>Trop humide</th></tr>${rows}</table></div>
  <p class="small">${old ? `Score = part du temps (${ana.per} derniers jours) dans la zone de confort, température et humidité ensemble. ` : ''}Repères ${w ? 'd\'hiver : ADEME, 19 °C dans les pièces de vie, 17 °C dans les chambres' : 'd\'été'}.</p>`;
}
function drawDia() {
  const cv = $('#anaDia'); if (!cv) return;
  const { c, W, H } = fitCanvas(cv), pad = ZOOM_PAD.anaDia, [T0, T1] = zdom('anaDia', 'x', 14, 28), [H0, H1] = zdom('anaDia', 'y', 20, 80), zz = zoomed('anaDia');
  // hors zoom, les valeurs extrêmes restent collées au bord ; en zoom, elles sortent du cadre
  const X = t => pad.l + ((zz ? t : clamp(t, T0, T1)) - T0) / (T1 - T0) * (W - pad.l - pad.r), Y = h => pad.t + (1 - ((zz ? h : clamp(h, H0, H1)) - H0) / (H1 - H0)) * (H - pad.t - pad.b);
  c.font = '11px system-ui,sans-serif'; c.fillStyle = '#8b96a3'; c.strokeStyle = '#2a323d'; c.lineWidth = 1;
  const sx = niceStep((T1 - T0) / 7), sy = niceStep((H1 - H0) / 6);
  for (let t = Math.ceil(T0 / sx - 1e-9) * sx; t <= T1 + 1e-9; t += sx) { c.beginPath(); c.moveTo(X(t), pad.t); c.lineTo(X(t), H - pad.b); c.stroke(); c.textAlign = 'center'; c.fillText(fmt(t, sx < 1 ? 1 : 0) + '°', X(t), H - 6); }
  for (let h = Math.ceil(H0 / sy - 1e-9) * sy; h <= H1 + 1e-9; h += sy) { c.beginPath(); c.moveTo(pad.l, Y(h)); c.lineTo(W - pad.r, Y(h)); c.stroke(); c.textAlign = 'right'; c.fillText(fmt(h, sy < 1 ? 1 : 0) + '%', pad.l - 4, Y(h) + 4); }
  c.save(); c.beginPath(); c.rect(pad.l, pad.t, W - pad.l - pad.r, H - pad.t - pad.b); c.clip();
  const band = comfortBand(null), box = (t, dash) => { c.setLineDash(dash); c.strokeStyle = '#3fb950'; c.lineWidth = 2; c.strokeRect(X(t[0]), Y(60), X(t[1]) - X(t[0]), Y(40) - Y(60)); c.setLineDash([]); };
  c.fillStyle = '#3fb95018'; c.fillRect(X(band.t[0]), Y(60), X(band.t[1]) - X(band.t[0]), Y(40) - Y(60)); box(band.t, []);
  if (band.winter) box([17, 20], [5, 4]);
  // trace fantôme : plus le point est ancien, plus il est petit et transparent
  const a = Math.max(0, kOf(Date.now() - (ana.trail || 24) * 3600e3)), kn = bins.n - 1, span = Math.max(1, kn - a);
  for (const r of rooms()) {
    let prev = null; c.strokeStyle = c.fillStyle = r.color; c.lineWidth = 1.5; c.lineJoin = 'round';
    if (!uiNew()) for (let k = a; k < bins.n; k++) {
      const t = r.b.T[k], h = r.b.H[k]; if (t !== t || h !== h) { prev = null; continue; }
      const fr = (k - a) / span, al = 0.05 + 0.75 * fr * fr, x = X(t), y = Y(h);
      if (prev) { c.globalAlpha = al * 0.7; c.beginPath(); c.moveTo(prev[0], prev[1]); c.lineTo(x, y); c.stroke(); }
      c.globalAlpha = al; c.beginPath(); c.arc(x, y, 1.2 + 2 * fr, 0, 7); c.fill(); prev = [x, y];
    }
    c.globalAlpha = 1;
    const t = tc(r.s), h = hc(r.s);
    if (t != null && h != null) { c.fillStyle = r.color; c.strokeStyle = '#0d1117'; c.lineWidth = 2; c.beginPath(); c.arc(X(t), Y(h), 6, 0, 7); c.fill(); c.stroke(); }
  }
  c.restore(); zoomBadge(c, 'anaDia', W, pad);
}

// ----- humidité, condensation, moisissures -----
function shuttersNow() { return typeof voletsClosed === 'function' && voletsClosed(Date.now()); }
function tabHumid() {
  const R = rooms(); if (!R.length) return '<p class="small">Pas encore de mesures.</p>';
  const E = sensors.get('EXT'), te = E ? tc(E) : null, he = E ? hc(E) : null, closed = shuttersNow();
  const uw = closed ? 1 / (1 / thermo.uw + thermo.rVolet) : thermo.uw;
  let ahIn = [], alerts = [];
  const rows = R.map(r => {
    const t = tc(r.s), h = hc(r.s); if (t == null || h == null) return '';
    const td = dew(t, h); ahIn.push(absHum(t, h));
    const a = kOf(Date.now() - ana.per * 86400e3); let h70 = 0; for (let k = Math.max(0, a); k < bins.n; k++) if (r.b.H[k] > 70) h70++;
    let tsv = '—', tsa = '—', hsa = '—', st = '<span style="color:var(--ok)">OK</span>';
    if (te != null) {
      const sv = t - uw / thermo.hi * (t - te), sa = te + thermo.fRsi * (t - te), hs = clamp(100 * psat(td) / psat(sa), 0, 100);
      tsv = fmt(sv); tsa = fmt(sa); hsa = fmt(hs, 0) + ' %';
      const w = [];
      if (sv < td) w.push('buée sur les vitrages');
      if (hs > 80) w.push('moisissure dans les angles');
      if (w.length) { st = `<span style="color:var(--bad)">${w.join(', ')}</span>`; alerts.push(`${r.name} : risque de ${w.join(' et de ')}.`); }
      else if (hs > 70) st = '<span style="color:var(--warn)">à surveiller</span>';
    }
    return `<tr><td>${dot(r.color)}${esc(r.name)}</td><td>${fmt(h, 0)} %</td><td>${fmt(td)}°</td><td>${tsv}°</td><td>${tsa}°</td><td>${hsa}</td><td>${fmt(h70 * BH, 0)} h</td><td style="text-align:left">${st}</td></tr>`;
  }).join('');
  let air = '';
  if (te != null && he != null && ahIn.length) {
    const ai = nanMean(ahIn), ae = absHum(te, he), hmax = Math.max(...R.map(r => hc(r.s) ?? 0));
    air = ae < ai - 1 && hmax > 55
      ? `<div class="advBox"><b>Aérer maintenant est efficace.</b> L'air extérieur contient ${fmt(ae)} g/m³ d'eau contre ${fmt(ai)} g/m³ dedans : 5 à 10 minutes fenêtres grandes ouvertes font baisser l'humidité sans refroidir les murs.</div>`
      : ae >= ai ? `<p class="small">Aérer n'assécherait pas : l'air extérieur contient ${fmt(ae)} g/m³ d'eau, autant ou plus que dedans (${fmt(ai)} g/m³).</p>`
        : `<p class="small">Air extérieur ${fmt(ae)} g/m³, intérieur ${fmt(ai)} g/m³ : humidité intérieure correcte, pas besoin d'aérer pour l'assécher.</p>`;
  }
  return (alerts.length ? `<div class="advBox" style="border-color:var(--bad)">${alerts.map(esc).join('<br>')}</div>` : '') + air +
    `<p class="anaH">Point de rosée sur ${ana.per} jours</p><canvas id="anaDew" class="anaCv" style="height:180px"></canvas>${anaLegend(R)}` +
    `<div class="tblwrap"><table><tr><th>Pièce</th><th>HR</th><th>Rosée</th><th>Vitrage</th><th>Angle de mur</th><th>HR en surface</th><th>HR &gt; 70 %</th><th style="text-align:left">État</th></tr>${rows}</table></div>
    <p class="small">Vitrage : température de la face intérieure (Uw ${fmt(thermo.uw)}${closed ? ', volets fermés' : ''}). Buée si elle passe sous le point de rosée. Angle de mur : point le plus froid d'un mur extérieur (facteur ${fmt(thermo.fRsi)}) ; au-delà de 80 % d'humidité en surface, des moisissures peuvent apparaître. Dernière colonne : heures au-dessus de 70 % sur ${ana.per} jours.</p>`;
}

function drawDew() {
  const cv = $('#anaDew'); if (!cv || !bins) return;
  const R = rooms(), { c, W, H } = fitCanvas(cv), pad = ZOOM_PAD.anaDew, [t0, now] = zdom('anaDew', 'x', Date.now() - ana.per * 86400e3, Date.now());
  const k0 = Math.max(0, kOf(t0)), step = Math.max(1, Math.round((bins.n - k0) / 300)), S = [];
  let lo = Infinity, hi = -Infinity;
  for (const r of R) { const pts = []; for (let k = k0; k < bins.n; k += step) { const t = r.b.T[k], h = r.b.H[k]; if (t !== t || h !== h) continue; const d = dew(t, h); pts.push([tsOf(k), d]); lo = Math.min(lo, d); hi = Math.max(hi, d); } S.push({ r, pts }); }
  if (!isFinite(lo)) return; if (hi - lo < 2) { const m = (hi + lo) / 2; lo = m - 1; hi = m + 1; }
  [lo, hi] = zdom('anaDew', 'y', lo, hi);
  const X = t => pad.l + (t - t0) / (now - t0) * (W - pad.l - pad.r), Y = v => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  c.font = '10px system-ui,sans-serif'; c.fillStyle = '#8b96a3'; c.strokeStyle = '#2a313b'; c.lineWidth = 1; c.textAlign = 'right';
  const st = niceStep((hi - lo) / 4); for (let v = Math.ceil(lo / st) * st; v <= hi; v += st) { c.beginPath(); c.moveTo(pad.l, Y(v)); c.lineTo(W - pad.r, Y(v)); c.stroke(); c.fillText(fmt(v, st < 1 ? 1 : 0) + '°', pad.l - 3, Y(v) + 3); }
  const dd = (now - t0) / 86400e3, js = dd > 10 ? 7 : dd > 3 ? 1 : 0;
  c.textAlign = 'center';
  if (js) for (let d = startOfDay(now); d > t0; d -= js * 86400e3) c.fillText(new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }), X(d), H - 5);
  else { const hs = dd > 1 ? 6 : dd > 0.4 ? 3 : 1; for (let t = Math.ceil(t0 / 3600e3) * 3600e3; t <= now; t += 3600e3) { const d = new Date(t); if (d.getHours() % hs) continue; c.fillText(d.getHours() ? d.getHours() + ' h' : d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }), X(t), H - 5); } }
  c.save(); c.beginPath(); c.rect(pad.l, pad.t, W - pad.l - pad.r, H - pad.t - pad.b); c.clip();
  c.lineWidth = 1.6; c.lineJoin = 'round';
  for (const { r, pts } of S) { c.strokeStyle = r.color; c.beginPath(); let prev = null; for (const [t, v] of pts) { if (!prev || t - prev > 3 * step * ANA_STEP) c.moveTo(X(t), Y(v)); else c.lineTo(X(t), Y(v)); prev = t; } c.stroke(); }
  c.restore(); zoomBadge(c, 'anaDew', W, pad);
}

// ----- prévision 12 h : une carte sous les sondes, sur l'écran Maison -----
let prevAt = 0;
function renderPrevCard() {
  const el = $('#prevCard'); if (!el || !bins || Date.now() - prevAt < 5 * 60e3 && el.dataset.done) return;
  prevAt = Date.now(); el.dataset.done = '1';
  let F = []; try { F = prevision(); } catch { F = []; }
  const at = (f, h) => f.fc[h * 4 - 1];
  const rows = F.filter(f => at(f, 12)).map(f => { const n = f.r.b.T[f.k0], v = at(f, 12).t, d = v - n; return `<tr><td><b class="num" style="background:${f.r.color}">${sensorNum(f.r.s)}</b> ${esc(f.r.name)}</td><td>${fmt(n)}°</td><td>${fmt(v)}°</td><td class="${d < -0.2 ? 'mut' : ''}">${d >= 0 ? '+' : '−'}${fmt(Math.abs(d))}</td></tr>`; });
  el.hidden = !rows.length;
  const h = rows.length ? `<div class="tools" style="margin:0 0 4px"><h2 style="margin:0">Prévision dans 12 h</h2><span class="small">vers ${new Date(Date.now() + 12 * 3600e3).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</span></div><table><tr><th>Sonde</th><th>Maintenant</th><th>+12 h</th><th>Écart</th></tr>${rows.join('')}</table>` : '';
  if (el.dataset.h !== h) { el.innerHTML = h; el.dataset.h = h; }
}

// ----- événements -----
function resample(arr, t0, step, off0) {
  const n = Math.ceil((Date.now() - t0) / step), T = new Float32Array(n).fill(NaN), H = new Float32Array(n).fill(NaN), st = new Float64Array(n), sh = new Float64Array(n), c = new Uint16Array(n);
  for (let i = lowerBound(arr, t0); i < arr.length; i++) { const p = arr[i], k = Math.floor((p.ts - t0) / step); if (k >= n) break; st[k] += p.t; sh[k] += p.h ?? 0; c[k]++; }
  for (let k = 0; k < n; k++) if (c[k]) { T[k] = st[k] / c[k] + off0.t; H[k] = sh[k] / c[k] + off0.h; }
  return { T, H, n };
}
function sunAt(ts) { const E = extB(); if (!E) return 0; const k = kOf(ts); return k >= 0 && k < bins.n && E.GD[k] === E.GD[k] ? E.GD[k] : 0; }
function detectEvents() {
  if (Date.now() - evCache.at < 5 * 60e3) return evCache.list;
  const step = 5 * 60e3, t0 = Math.floor((Date.now() - 7 * 86400e3) / step) * step, out = [];
  for (const s of sensors.values()) {
    if (s.virt) continue;
    const { T, H, n } = resample(s.data, t0, step, { t: off(s), h: offH(s) }), at = k => t0 + (k + .5) * step;
    let skip = -1;
    for (let k = 0; k + 2 < n; k++) {
      if (k < skip) continue;
      if (T[k] - T[k + 2] >= 1) { out.push({ ts: at(k), id: s.id, kind: 'fen', txt: `chute de ${fmt(T[k] - T[k + 2])} °C en 10 min : fenêtre ou porte ouverte ?` }); skip = k + 6; continue; }
      if (k + 3 < n && H[k + 3] - H[k] >= 8) { out.push({ ts: at(k), id: s.id, kind: 'hum', txt: `+${fmt(H[k + 3] - H[k], 0)} % d'humidité en 15 min : douche, cuisine ou séchage` }); skip = k + 12; continue; }
      if (k + 12 < n && T[k + 12] - T[k] >= 0.8 && T[k + 1] >= T[k] && T[k + 6] >= T[k + 1]) {
        const sun = sunAt(at(k + 6)) > 150;
        out.push({ ts: at(k), id: s.id, kind: sun ? 'sol' : 'chf', txt: `+${fmt(T[k + 12] - T[k])} °C en 1 h : ${sun ? 'apport solaire' : 'chauffage ou présence'}` }); skip = k + 24;
      }
    }
  }
  // une montée simultanée dans plusieurs pièces = un seul événement
  out.sort((a, b) => a.ts - b.ts);
  const merged = [];
  for (const e of out) {
    const prev = merged.findLast(m => m.kind === e.kind && e.ts - m.ts < 45 * 60e3 && !m.ids.includes(e.id));
    if (prev && (e.kind === 'chf' || e.kind === 'sol')) prev.ids.push(e.id); else merged.push({ ...e, ids: [e.id] });
  }
  for (const m of merged) if (m.ids.length > 1) m.txt = m.txt.replace(/^\+[\d,]+ °C en 1 h/, 'montée de température');
  const list = merged.reverse();
  evCache = { at: Date.now(), list }; return list;
}
// repères des événements : icône au trait dans les listes, pastille colorée sur la courbe
const EV_IC = { fen: 'cold', hum: 'drop', chf: 'ana', sol: 'sun', note: 'doc' };
const EV_COL = { fen: '#56b4e9', hum: '#4ea8ff', chf: '#f0883e', sol: '#e3c008', note: '#d29922' };
const EV_LBL = { fen: 'chute rapide', hum: 'pic d\'humidité', chf: 'montée sans soleil', sol: 'montée au soleil', note: 'note' };
const evIc = k => `<span style="color:${EV_COL[k]}">${ic(EV_IC[k])}</span>`;
function tabEvents() {
  const ev = detectEvents(), byDay = new Map();
  for (const e of ev.slice(0, 60)) { const d = dayLbl(e.ts); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(e); }
  const list = [...byDay].map(([d, es]) => `<div class="small" style="margin:8px 0 2px"><b>${esc(d)}</b></div>` + es.map(e => { const nm = e.ids.length === rooms().length && e.ids.length > 2 ? 'Toute la maison' : e.ids.map(id => { const s = sensors.get(id); return s ? dispName(s) : id; }).join(', '), col = e.ids.length > 1 ? '#8b96a3' : sensors.get(e.id)?.m.color; return `<div class="evRow">${evIc(e.kind)} <span class="mut">${hhmm(e.ts)}</span> ${dot(col)}<b>${esc(nm)}</b> ${esc(e.txt)}</div>`; }).join('')).join('');
  const counts = Object.entries(ev.reduce((a, e) => (a[e.kind] = (a[e.kind] || 0) + 1, a), {})).map(([k, v]) => `${v} ${EV_LBL[k]}`).join(' · ');
  return `<label class="chk"><input type="checkbox" id="anaMarks"${ana.marks ? ' checked' : ''}> Afficher les événements et les notes sur la courbe</label>
  <p class="small">7 derniers jours${counts ? ' : ' + counts : ''}. ${['fen', 'hum', 'chf', 'sol'].map(k => evIc(k) + ' ' + EV_LBL[k]).join(' · ')}.</p>${list || '<p class="small">Aucun événement détecté.</p>'}`;
}
// repères sur la courbe principale (appelé par drawChart)
function chartMarks(c, X, pad, ph, t0, t1) {
  if (!ana.marks) return;
  const marks = detectEvents().filter(e => e.ts >= t0 && e.ts <= t1 && e.ids.some(id => !(sensors.get(id) || {}).hidden)).map(e => ({ ts: e.ts, k: e.kind }))
    .concat(notes.filter(n => n.ts >= t0 && n.ts <= t1).map(n => ({ ts: n.ts, k: 'note' })));
  c.save(); c.font = '12px system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'top';
  let lastX = -99, row = 0;
  for (const m of marks.sort((a, b) => a.ts - b.ts)) {
    const x = X(m.ts); row = x - lastX < 14 ? (row + 1) % 3 : 0; lastX = x;
    if (m.k === 'note') { c.strokeStyle = '#d29922'; c.setLineDash([3, 3]); c.beginPath(); c.moveTo(x, pad.t); c.lineTo(x, pad.t + ph); c.stroke(); c.setLineDash([]); }
    c.fillStyle = EV_COL[m.k]; c.beginPath(); c.arc(x, pad.t + 7 + row * 14, 5, 0, 7); c.fill();
  }
  c.restore();
}

// ----- performance : constante de temps, déperditions, degrés-jours, cycles -----
function perf() {
  if (perfCache.res && Date.now() - perfCache.at < 10 * 60e3) return perfCache.res;
  const E = extB(), R = rooms(), res = { rooms: [], days: [], tauHouse: NaN, H: NaN };
  // constante de temps : nuits de 23 h à 6 h, dTi/dt = (Te − Ti)/τ ajusté par moindres carrés (pentes sur 1 h)
  for (const r of R) {
    const taus = [];
    if (E) for (let d = startOfDay(bins.t0) + 86400e3; d < Date.now(); d += 86400e3) {
      const a = kOf(d - 3600e3), b = kOf(d + 6 * 3600e3); if (a < 0 || b >= bins.n) continue;
      let sxx = 0, sxy = 0, n = 0, ok = true;
      for (let k = a; k + 4 <= b; k++) {
        const t1 = r.b.T[k], t2 = r.b.T[k + 4], te = (E.T[k] + E.T[k + 4]) / 2;
        if (t1 !== t1 || t2 !== t2 || te !== te || t1 - te < 4) { ok = false; break; }
        const x = te - (t1 + t2) / 2, y = t2 - t1; sxx += x * x; sxy += x * y; n++;
      }
      if (!ok || n < 20 || !(r.b.T[b] < r.b.T[a] - 0.2) || sxy <= 0) continue;
      const tau = sxx / sxy; if (tau > 3 && tau < 400) taus.push(tau);
    }
    res.rooms.push({ r, tau: median(taus), nights: taus.length });
  }
  res.tauHouse = median(res.rooms.map(x => x.tau));
  if (res.tauHouse === res.tauHouse) res.H = thermo.cSurf * 1e3 * thermo.surf / (res.tauHouse * 3600);
  // degrés-jours (base 18) et chauffe détectée sur la moyenne de la maison
  const HM = houseMean();
  for (let d = startOfDay(bins.t0) + 86400e3; d <= Date.now(); d += 86400e3) {
    const a = kOf(d), b = Math.min(bins.n - 1, kOf(d + 86400e3) - 1);
    const te = E ? statRange(E.T, d, d + 86400e3 - 1) : { mean: NaN, n: 0 };
    let heat = 0, cycles = 0, run = 0;
    for (let k = Math.max(a, 4); k <= b; k++) {
      const sl = (HM[k] - HM[k - 4]);                    // °C par heure
      const on = sl > 0.25 && !(E && E.GD[k] > 150);
      if (on) { heat++; run++; } else { if (run >= 2) cycles++; run = 0; }
    }
    if (run >= 2) cycles++;
    const full = te.n >= 48;
    res.days.push({ d, te: te.mean, dju: full ? Math.max(0, 18 - te.mean) : NaN, heat: heat * BH, cycles, partial: d + 86400e3 > Date.now() });
  }
  perfCache = { at: Date.now(), res }; return res;
}
function tabPerf() {
  const P = perf(), R = P.rooms.filter(x => x.tau === x.tau).sort((a, b) => a.tau - b.tau);
  const sum = days => P.days.slice(-days).reduce((a, d) => a + (d.dju === d.dju ? d.dju : 0), 0);
  const rows = P.rooms.map(x => `<tr><td>${dot(x.r.color)}${esc(x.r.name)}</td><td>${x.tau === x.tau ? fmt(x.tau, 0) + ' h' : '—'}</td><td>${x.nights}</td><td>${x.tau === x.tau ? fmt(15 / x.tau, 2) + ' °C/h' : '—'}</td><td style="text-align:left">${R.length > 1 && x === R[0] ? '<span style="color:var(--warn)">se refroidit le plus vite</span>' : R.length > 1 && x === R[R.length - 1] ? '<span style="color:var(--ok)">la mieux protégée</span>' : ''}</td></tr>`).join('');
  const te7 = extMean(7);
  const H = P.H === P.H ? `<div class="advBox"><b>Déperditions estimées : ${fmt(P.H, 0)} W/°C</b> (constante de temps de la maison ${fmt(P.tauHouse, 0)} h, inertie supposée ${fmt(thermo.cSurf * thermo.surf / 1e3, 1)} MJ/°C pour ${thermo.surf} m²)${te7 === te7 ? `, soit environ ${fmt(P.H * Math.max(0, 19 - te7) / 1000, 1)} kW en moyenne cette semaine pour garder 19 °C` : ''}.</div>` : '';
  return `${H}<div class="tblwrap"><table><tr><th>Pièce</th><th>Constante de temps</th><th>Nuits</th><th>Perte si 15 °C d'écart</th><th></th></tr>${rows}</table></div>
  <p class="small">La constante de temps se mesure les nuits où la température baisse (23 h – 6 h) : plus elle est longue, mieux la pièce garde la chaleur. Le plancher chauffant qui tourne la nuit l'allonge : la valeur est « apparente », utile surtout pour comparer les pièces entre elles.</p>
  <h3 class="anaH">Degrés-jours et chauffe</h3>
  <p class="small">Degrés-jours (base 18) : 7 j ${fmt(sum(7), 0)} · 30 j ${fmt(sum(30), 0)}. Barres : degrés-jours ; points : heures de montée en température détectées (chauffe).</p>
  <canvas id="anaDju" class="anaCv" style="height:170px"></canvas>`;
}
function drawDju() {
  const cv = $('#anaDju'); if (!cv) return;
  const P = perf(), D = P.days.slice(-30), { c, W, H } = fitCanvas(cv), pad = ZOOM_PAD.anaDju, n = D.length;
  if (!n) return;
  const dmax = Math.max(5, ...D.map(d => d.dju === d.dju ? d.dju : 0)), hmax = Math.max(4, ...D.map(d => d.heat));
  const [i0, i1] = zdom('anaDju', 'x', 0, n), [d0, d1] = zdom('anaDju', 'y', 0, dmax), [h0, h1] = zdom('anaDju', 'y', 0, hmax), ph = H - pad.t - pad.b;
  const bw = (W - pad.l - pad.r) / (i1 - i0), Y = v => pad.t + (1 - (v - d0) / (d1 - d0)) * ph, Y2 = v => pad.t + (1 - (v - h0) / (h1 - h0)) * ph;
  c.font = '10px system-ui,sans-serif'; c.fillStyle = '#8b96a3'; c.textAlign = 'right'; c.fillText(fmt(d1, d1 < 10 ? 1 : 0) + ' DJ', pad.l - 2, pad.t + 8); c.textAlign = 'left'; c.fillText(fmt(h1, h1 < 10 ? 1 : 0) + ' h', W - pad.r + 3, pad.t + 8);
  c.save(); c.beginPath(); c.rect(pad.l, 0, W - pad.l - pad.r, H); c.clip();
  D.forEach((d, i) => {
    if (i + 1 < i0 || i > i1) return;
    const x = pad.l + (i - i0) * bw;
    if (d.dju === d.dju) { c.fillStyle = d.partial ? '#56b4e955' : '#56b4e9'; c.fillRect(x + 1, Y(d.dju), bw - 2, Y(0) - Y(d.dju)); }
    c.fillStyle = '#e69f00'; c.beginPath(); c.arc(x + bw / 2, Y2(d.heat), 2.5, 0, 7); c.fill();
    if (new Date(d.d).getDay() === 1 || i1 - i0 <= 10) { c.fillStyle = '#8b96a3'; c.textAlign = 'center'; c.fillText(new Date(d.d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'numeric' }), x + bw / 2, H - 6); }
  });
  c.restore(); zoomBadge(c, 'anaDju', W, pad);
}

// ----- prévision 24 h -----
// dTi/dt = (Te − Ti)/τ + q(heure) + a·G : q = apport moyen de chaque heure (chauffage, occupants),
// a = effet du rayonnement solaire G (W/m²), appris sur les LEARN_D jours qui précèdent le départ.
const LEARN_D = 14, PREV_H = 24, PS = PREV_H * 4;
function learnRoom(r, tau, endK) {
  const E = extB(), a0 = Math.max(4, endK - LEARN_D * 96), N = 24;
  const sr = new Float64Array(N), sg = new Float64Array(N), n = new Uint16Array(N), pts = [];
  for (let k = a0; k < endK; k++) {
    const ti = r.b.T[k], t0 = r.b.T[k - 4], te = E ? E.T[k] : NaN; if (ti !== ti || t0 !== t0 || te !== te) continue;
    const g = E.G[k] === E.G[k] ? E.G[k] : 0, h = new Date(tsOf(k)).getHours(), res = (ti - t0) - (te - ti) / tau;
    sr[h] += res; sg[h] += g; n[h]++; pts.push([h, res, g]);
  }
  const mr = sr.map((v, h) => n[h] ? v / n[h] : 0), mg = sg.map((v, h) => n[h] ? v / n[h] : 0);
  let num = 0, den = 0; for (const [h, res, g] of pts) { num += (res - mr[h]) * (g - mg[h]); den += (g - mg[h]) ** 2; }
  const a = den > 1e3 ? Math.max(0, num / den) : 0;
  return { q: mr.map((v, h) => v - a * mg[h]), a, mg, days: pts.length / 96 };
}
function forecastRoom(r, tau, startK, steps, teAt, gAt) {
  const L = learnRoom(r, tau, startK);
  let ti = r.b.T[startK]; if (ti !== ti) return null;
  const out = [];
  for (let m = 1; m <= steps; m++) {
    const ts = tsOf(startK + m), te = teAt(ts); if (te !== te) return out;
    const h = new Date(ts).getHours(), g0 = gAt(ts), g = g0 === g0 ? g0 : L.mg[h];
    ti += BH * ((te - ti) / tau + L.q[h] + L.a * g); out.push({ ts, t: ti });
  }
  out.learn = L; return out;
}
function fcAt(ts, key) {
  const fc = (typeof meteo !== 'undefined' && meteo && meteo.fc) || [];
  for (let i = 1; i < fc.length; i++) if (fc[i].ts >= ts && fc[i - 1].ts <= ts) { const a = fc[i - 1], b = fc[i]; if (a[key] == null || b[key] == null) break; return a[key] + (b[key] - a[key]) * (ts - a.ts) / (b.ts - a.ts); }
  const E = extB(), k = E ? kOf(ts) : -1; return k >= 0 && k < bins.n ? E[key === 't' ? 'T' : 'G'][k] : NaN;
}
const teForecast = ts => fcAt(ts, 't'), gForecast = ts => fcAt(ts, 'g');
const measured = (E, X) => ts => { const k = kOf(ts); return k >= 0 && k < bins.n ? E[X][k] : NaN; };
function roomTau(P, x) { return x.tau === x.tau ? x.tau : P.tauHouse === P.tauHouse ? P.tauHouse : 40; }
function prevision() {
  // modèle relié à la PAC (js/chauffage.js), s'il prévoit mieux que la méthode par heure
  if (typeof pacPrevision === 'function') { const R = pacPrevision(); if (R) return R; }
  const P = perf(), E = extB(), nowK = kOf(Date.now()) - 1, out = [];
  if (!E) return out;
  for (const x of P.rooms) {
    const r = x.r, tau = roomTau(P, x);
    let k0 = nowK; while (k0 > nowK - 4 && r.b.T[k0] !== r.b.T[k0]) k0--;
    const fc = forecastRoom(r, tau, k0, PS, teForecast, gForecast);
    // test : même calcul lancé il y a 24 h avec l'extérieur réellement mesuré
    const bt = forecastRoom(r, tau, k0 - PS, PS, measured(E, 'T'), measured(E, 'G'));
    let e = 0, n = 0; if (bt) for (const p of bt) { const v = r.b.T[kOf(p.ts)]; if (v === v) { e += Math.abs(v - p.t); n++; } }
    out.push({ r, tau, fc: fc || [], bt: bt || [], mae: n ? e / n : NaN, k0, learn: fc && fc.learn });
  }
  return out;
}
// justesse au fil de l'apprentissage : prévisions de 24 h relancées toutes les 6 h sur le passé,
// chacune n'apprenant que sur ce qui la précède ; référence = « la température ne bouge pas »
let skillCache = { at: 0, res: null };
function predSkill() {
  if (skillCache.res && skillCache.at === binsAt) return skillCache.res;
  const P = perf(), E = extB(), res = [];
  if (E) {
    const end = kOf(Date.now()) - PS, first = Math.max(4 + 96, 0);
    for (let k = end; k >= first; k -= 24) {
      let e = 0, ep = 0, n = 0, learn = 0, nr = 0;
      for (const x of P.rooms) {
        const r = x.r, t0 = r.b.T[k]; if (t0 !== t0) continue;
        const f = forecastRoom(r, roomTau(P, x), k, PS, measured(E, 'T'), measured(E, 'G')); if (!f || f.length < PS) continue;
        let fe = 0, fp = 0, fn = 0;
        for (const p of f) { const v = r.b.T[kOf(p.ts)]; if (v === v) { fe += Math.abs(v - p.t); fp += Math.abs(v - t0); fn++; } }
        if (fn < PS / 2) continue;
        e += fe / fn; ep += fp / fn; n++; learn += f.learn.days; nr++;
      }
      if (n && learn / nr >= 0.5) res.push({ ts: tsOf(k), mae: e / n, ref: ep / n, days: learn / nr });
    }
    res.reverse();
  }
  skillCache = { at: binsAt, res }; return res;
}
function tabPrev() {
  const F = prevision(); if (!F.length) return '<p class="small">Il faut la météo extérieure (réglages) et quelques heures de mesures.</p>';
  const at = (f, h) => { const p = f.fc[h * 4 - 1]; return p ? fmt(p.t) + '°' : '—'; };
  const S = predSkill(), last = S.slice(-28), mean = k => last.length ? last.reduce((a, s) => a + s[k], 0) / last.length : NaN;
  const m = mean('mae'), ref = mean('ref'), gain = ref > 0 ? (1 - m / ref) * 100 : NaN, L = F.find(f => f.learn) || {};
  const days = L.learn ? Math.min(LEARN_D, L.learn.days) : 0;
  const skill = S.length >= 2 ? `<h3 class="anaH">Justesse des prévisions au fil de l'apprentissage</h3>
  <canvas id="anaSkill" class="anaCv" style="height:180px"></canvas>
  <p class="small">Chaque point : une prévision de 24 h relancée sur le passé (toutes les 6 h), qui n'apprend que sur les jours qui la précèdent, comparée à ce qui s'est passé. Trait plein : erreur moyenne de la méthode ; tirets gris : erreur si l'on supposait que la température ne bouge pas. Sur les 7 derniers jours : <b>±${fmt(m)} °C</b> contre ±${fmt(ref)} °C, soit ${gain === gain ? `<b>${gain >= 0 ? fmt(gain, 0) + ' % de mieux' : fmt(-gain, 0) + ' % de moins bien'}</b>` : '—'} que « rien ne bouge ».</p>` : '<p class="small">La courbe de justesse apparaîtra après deux jours de mesures et de météo.</p>';
  return `<canvas id="anaPrev" class="anaCv" style="height:240px"></canvas>
  ${anaLegend(F.map(f => f.r), [['#8b96a3', 'mesuré'], ['#8b96a3', 'prévu', 'dashed'], ['#8b96a3', 'test d\'il y a 24 h', 'dotted']])}
  <div class="tblwrap"><table><tr><th>Pièce</th><th>Maintenant</th><th>+3 h</th><th>+6 h</th><th>+12 h</th><th>+24 h</th><th>Erreur du test</th></tr>${F.map(f => `<tr><td>${dot(f.r.color)}${esc(f.r.name)}</td><td>${fmt(f.r.b.T[f.k0])}°</td><td>${at(f, 3)}</td><td>${at(f, 6)}</td><td>${at(f, 12)}</td><td>${at(f, 24)}</td><td>${f.mae === f.mae ? '±' + fmt(f.mae) + ' °C' : '—'}</td></tr>`).join('')}</table></div>
  <p class="small">Trait plein : mesures des 24 dernières heures ; tirets : prévision avec la météo annoncée (température et soleil) ; pointillés fins : la même méthode lancée il y a 24 h, comparée à ce qui s'est passé (« erreur du test »). La méthode apprend, pour chaque heure de la journée, l'effet moyen du chauffage et des occupants, et l'effet du soleil selon l'ensoleillement, sur ${LEARN_D} jours au plus (${fmt(days, 1)} j disponibles aujourd'hui).</p>
  ${typeof pacPrevNote === 'function' ? pacPrevNote() : ''}${skill}`;
}
function drawPrev() {
  const cv = $('#anaPrev'); if (!cv) return;
  const F = prevision(), { c, W, H } = fitCanvas(cv), pad = ZOOM_PAD.anaPrev, now = Date.now(), [t0, t1] = zdom('anaPrev', 'x', now - PREV_H * 3600e3, now + PREV_H * 3600e3);
  let lo = Infinity, hi = -Infinity; const upd = v => { if (v === v) { lo = Math.min(lo, v); hi = Math.max(hi, v); } };
  for (const f of F) { for (let k = Math.max(0, kOf(t0)); k <= f.k0; k++) upd(f.r.b.T[k]); f.fc.forEach(p => upd(p.t)); f.bt.forEach(p => upd(p.t)); }
  if (!isFinite(lo)) return; if (hi - lo < 2) { const m = (hi + lo) / 2; lo = m - 1; hi = m + 1; }
  [lo, hi] = zdom('anaPrev', 'y', lo, hi);
  const X = t => pad.l + (t - t0) / (t1 - t0) * (W - pad.l - pad.r), Y = v => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  c.font = '10px system-ui,sans-serif'; c.fillStyle = '#8b96a3'; c.strokeStyle = '#2a323d'; c.lineWidth = 1; c.textAlign = 'right';
  const st = niceStep((hi - lo) / 4); for (let v = Math.ceil(lo / st) * st; v <= hi; v += st) { c.beginPath(); c.moveTo(pad.l, Y(v)); c.lineTo(W - pad.r, Y(v)); c.stroke(); c.fillText(fmt(v, st < 1 ? 1 : 0) + '°', pad.l - 3, Y(v) + 3); }
  const hs = [1, 2, 3, 6, 12].find(v => v >= (t1 - t0) / 3600e3 / 6) || 12, x0 = X(t0), x1 = X(t1);
  for (let h = -PREV_H; h <= PREV_H; h += hs) { const x = X(now + h * 3600e3); if (x < x0 - 1 || x > x1 + 1) continue; c.textAlign = x - x0 < 20 ? 'left' : x1 - x < 20 ? 'right' : 'center'; c.fillText(h ? (h > 0 ? '+' : '') + h + ' h' : 'maintenant', x, H - 6); }
  c.save(); c.beginPath(); c.rect(pad.l, pad.t, W - pad.l - pad.r, H - pad.t - pad.b); c.clip();
  c.strokeStyle = '#8b96a3'; c.beginPath(); c.moveTo(X(now), pad.t); c.lineTo(X(now), H - pad.b); c.stroke();
  for (const f of F) {
    c.strokeStyle = f.r.color; c.lineWidth = 2; c.beginPath(); let first = true;
    for (let k = Math.max(0, kOf(t0)); k <= f.k0; k++) { const v = f.r.b.T[k]; if (v !== v) { first = true; continue; } first ? c.moveTo(X(tsOf(k)), Y(v)) : c.lineTo(X(tsOf(k)), Y(v)); first = false; }
    c.stroke();
    const line = (pts, dash, w) => { if (!pts.length) return; c.setLineDash(dash); c.lineWidth = w; c.beginPath(); pts.forEach((p, i) => i ? c.lineTo(X(p.ts), Y(p.t)) : c.moveTo(X(p.ts), Y(p.t))); c.stroke(); c.setLineDash([]); };
    line(f.fc, [6, 4], 2); line(f.bt, [2, 3], 1);
  }
  c.restore(); zoomBadge(c, 'anaPrev', W, pad);
  drawSkill();
}
function drawSkill() {
  const cv = $('#anaSkill'); if (!cv) return;
  const S = predSkill(); if (S.length < 2) return;
  const { c, W, H } = fitCanvas(cv), pad = ZOOM_PAD.anaSkill, [a, b] = zdom('anaSkill', 'x', S[0].ts, Math.max(S[0].ts + 3600e3, S[S.length - 1].ts));
  const [lo, hi] = zdom('anaSkill', 'y', 0, Math.max(0.5, ...S.map(s => Math.max(s.mae, s.ref))) * 1.1);
  const X = t => pad.l + (t - a) / Math.max(1, b - a) * (W - pad.l - pad.r), Y = v => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  c.font = '10px system-ui,sans-serif'; c.fillStyle = '#8b96a3'; c.strokeStyle = '#2a323d'; c.lineWidth = 1; c.textAlign = 'right';
  const st = niceStep((hi - lo) / 4); for (let v = Math.ceil(lo / st) * st; v <= hi; v += st) { c.beginPath(); c.moveTo(pad.l, Y(v)); c.lineTo(W - pad.r, Y(v)); c.stroke(); c.fillText('±' + fmt(v, st < 1 ? 1 : 0) + '°', pad.l - 3, Y(v) + 3); }
  const days = (b - a) / 86400e3, step = days > 20 ? 7 : days > 8 ? 2 : 1; c.textAlign = 'center';
  for (let d = startOfDay(b); d >= a; d -= step * 86400e3) c.fillText(new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'numeric' }), X(d), H - 6);
  c.save(); c.beginPath(); c.rect(pad.l, pad.t, W - pad.l - pad.r, H - pad.t - pad.b); c.clip();
  const line = (k, col, dash, w) => { c.strokeStyle = col; c.lineWidth = w; c.setLineDash(dash); c.beginPath(); S.forEach((s, i) => i ? c.lineTo(X(s.ts), Y(s[k])) : c.moveTo(X(s.ts), Y(s[k]))); c.stroke(); c.setLineDash([]); };
  line('ref', '#8b96a3', [5, 4], 1.5);
  // erreur de la méthode : points + moyenne glissante sur 2 jours
  c.fillStyle = '#4ea8ff88'; for (const s of S) { c.beginPath(); c.arc(X(s.ts), Y(s.mae), 2.2, 0, 7); c.fill(); }
  const sm = S.map((s, i) => { const w = S.slice(Math.max(0, i - 7), i + 1); return { ts: s.ts, v: w.reduce((x, y) => x + y.mae, 0) / w.length }; });
  c.strokeStyle = '#4ea8ff'; c.lineWidth = 2; c.beginPath(); sm.forEach((s, i) => i ? c.lineTo(X(s.ts), Y(s.v)) : c.moveTo(X(s.ts), Y(s.v))); c.stroke();
  c.restore(); zoomBadge(c, 'anaSkill', W, pad);
}

// ----- comparatifs et notes -----
function tabCmp() {
  const R = rooms(), E = extB(), now = Date.now(), d0 = startOfDay(now);
  const modes = [['pieces', 'Pièces'], ['semaine', 'Semaines'], ['jour', 'Jours'], ['ie', 'Intérieur / extérieur'], ['notes', 'Avant / après'], ['carte', 'Deux moments sur la carte']];
  let body = '';
  if (ana.cmp === 'carte') {
    body = `<p class="small">Figez la carte telle qu'elle est (moment A), puis rejouez un autre instant sur l'écran Maison ou attendez : le moment B suit la carte.</p>
      <div class="row"><button class="btn${plus.cmp ? ' on' : ''}" id="cCmp">${ic('cmp')}${plus.cmp ? 'Terminer la comparaison' : 'Figer le moment A'}</button></div><div id="cmpBox" hidden></div>`;
    return `<div class="seg anaTabs" id="anaCmp">${modes.map(([k, l]) => `<button data-cmp="${k}" class="${ana.cmp === k ? 'on' : ''}">${l}</button>`).join('')}</div><div style="margin-top:8px">${body}</div>`;
  }
  const delta = (a, b) => a === a && b === b ? `<span style="color:${b - a > 0.05 ? 'var(--warn)' : b - a < -0.05 ? 'var(--acc)' : 'var(--mut)'}">${b - a >= 0 ? '+' : '−'}${fmt(Math.abs(b - a))}</span>` : '—';
  if (ana.cmp === 'pieces') {
    const a = now - ana.per * 86400e3, te = E ? statRange(E.T, a, now).mean : NaN;
    body = `<table><tr><th>Pièce</th><th>Moy.</th><th>Min</th><th>Max</th><th>HR moy.</th><th>Écart avec dehors</th></tr>` + R.map(r => { const s = statRange(r.b.T, a, now), h = statRange(r.b.H, a, now); return `<tr><td>${dot(r.color)}${esc(r.name)}</td><td>${fmt(s.mean)}</td><td>${fmt(s.min)}</td><td>${fmt(s.max)}</td><td>${fmt(h.mean, 0)} %</td><td>${fmt(s.mean - te)}</td></tr>`; }).join('') + '</table>';
  } else if (ana.cmp === 'semaine' || ana.cmp === 'jour') {
    const w = ana.cmp === 'semaine', [a1, b1, a0, b0] = w ? [now - 7 * 86400e3, now, now - 14 * 86400e3, now - 7 * 86400e3] : [d0, now, d0 - 86400e3, now - 86400e3];
    const lab = w ? ['7 jours précédents', '7 derniers jours'] : ['Hier (même heure)', "Aujourd'hui"];
    const line = (nm, col, X) => { const p = statRange(X, a0, b0).mean, c2 = statRange(X, a1, b1).mean; return `<tr><td>${dot(col)}${esc(nm)}</td><td>${fmt(p)}</td><td>${fmt(c2)}</td><td>${delta(p, c2)}</td></tr>`; };
    body = `<table><tr><th>Moyenne (°C)</th><th>${lab[0]}</th><th>${lab[1]}</th><th>Écart</th></tr>${R.map(r => line(r.name, r.color, r.b.T)).join('')}${E ? line('Extérieur', '#9aa7b4', E.T) : ''}</table>`;
  } else if (ana.cmp === 'ie') {
    // amortissement : amplitude jour/nuit intérieure rapportée à l'extérieure, et retard du maximum
    body = `<table><tr><th>Pièce</th><th>Écart moyen avec dehors</th><th>Amplitude jour/nuit</th><th>Amortissement</th><th>Retard du max.</th></tr>` + R.map(r => {
      const amp = [], ampE = [], lag = [];
      for (let d = startOfDay(now) - 7 * 86400e3; d < startOfDay(now); d += 86400e3) {
        const si = statRange(r.b.T, d, d + 86400e3 - 1), se = E ? statRange(E.T, d, d + 86400e3 - 1) : null;
        if (si.n < 80) continue; amp.push(si.max - si.min);
        if (se && se.n >= 80) { ampE.push(se.max - se.min); let ki = -1, ke = -1, vi = -Infinity, ve = -Infinity; for (let k = kOf(d); k < kOf(d + 86400e3); k++) { if (r.b.T[k] > vi) { vi = r.b.T[k]; ki = k; } if (E.T[k] > ve) { ve = E.T[k]; ke = k; } } lag.push((ki - ke) * BH); }
      }
      const a = median(amp), ae = median(ampE), l = median(lag), s = statRange(r.b.T, now - 7 * 86400e3, now).mean, te = E ? statRange(E.T, now - 7 * 86400e3, now).mean : NaN;
      return `<tr><td>${dot(r.color)}${esc(r.name)}</td><td>${fmt(s - te)} °C</td><td>${fmt(a)} °C</td><td>${a === a && ae === ae ? fmt(100 - 100 * a / ae, 0) + ' %' : '—'}</td><td>${l === l ? (l >= 0 ? '+' : '−') + fmt(Math.abs(l), 1) + ' h' : '—'}</td></tr>`;
    }).join('') + `</table><p class="small">Amortissement : de combien la maison réduit les variations jour/nuit de l'extérieur (sur 7 jours). Retard : décalage entre le maximum extérieur et le maximum intérieur.</p>`;
  } else {
    const HM = houseMean(), P = perf();
    const per = (a, b) => { const ti = statRange(HM, a, b).mean, te = E ? statRange(E.T, a, b).mean : NaN; const ds = P.days.filter(d => d.d >= startOfDay(a) && d.d < b && !d.partial); return { ti, te, dju: nanMean(ds.map(d => d.dju)), heat: nanMean(ds.map(d => d.heat)) }; };
    body = `<div class="cRow"><input type="datetime-local" id="noteTs" aria-label="Date de la note"><input type="text" id="noteTxt" maxlength="80" placeholder="ex. consigne PAC 20 → 19 °C" style="flex:1;min-width:160px"><button class="btn" id="noteAdd">Ajouter la note</button></div>` +
      (notes.length ? `<table><tr><th>Note</th><th></th><th>Maison</th><th>Dehors</th><th>Écart</th><th>DJ/jour</th><th>Chauffe/jour</th><th></th></tr>` + [...notes].sort((a, b) => b.ts - a.ts).map(n => {
        const b = per(n.ts - 7 * 86400e3, n.ts), a = per(n.ts, Math.min(now, n.ts + 7 * 86400e3));
        const r2 = (lbl, x) => `<td>${lbl}</td><td>${fmt(x.ti)}°</td><td>${fmt(x.te)}°</td><td>${fmt(x.ti - x.te)}°</td><td>${fmt(x.dju)}</td><td>${fmt(x.heat)} h</td>`;
        return `<tr><td rowspan="2" style="text-align:left;white-space:normal"><b>${esc(n.txt)}</b><br><span class="mut">${dayLbl(n.ts)} ${hhmm(n.ts)}</span></td>${r2('7 j avant', b)}<td rowspan="2"><button class="ico" data-note-del="${n.ts}" aria-label="Supprimer">${ic('x')}</button></td></tr><tr>${r2('après', a)}</tr>`;
      }).join('') + '</table>' : '<p class="small">Notez un changement (réglage de la PAC, travaux, nouvelle habitude) pour comparer les 7 jours avant et après. Les notes apparaissent aussi sur la courbe.</p>');
  }
  return `<div class="seg anaTabs" id="anaCmp">${modes.map(([k, l]) => `<button data-cmp="${k}" class="${ana.cmp === k ? 'on' : ''}">${l}</button>`).join('')}</div><div class="tblwrap" style="margin-top:8px">${body}</div>`;
}

// ----- panneau -----
const TABS = [['confort', 'Confort'], ['humid', 'Humidité'], ['events', 'Événements'], ['perf', 'Performance', 'xp'], ['prev', 'Prévision 24 h'], ['cmp', 'Comparer', 'xp']];
function applyViewToAna(exp) { if (!exp && (ana.tab === 'perf' || ana.tab === 'cmp')) { ana.tab = 'confort'; saveAna(); } anaKey = ''; }
const dot = col => `<span class="dot" style="display:inline-block;width:10px;height:10px;border-radius:50%;vertical-align:middle;background:${col || '#888'};margin-right:6px"></span>`;
// légende des couleurs sous un graphique : une pastille par pièce, plus des entrées libres [couleur, texte, style]
const anaLegend = (R, extra = []) => `<div class="legend" style="margin:4px 0 8px">${R.map(r => `<span class="small">${dot(r.color)}${esc(r.name)}</span>`).join('')}${extra.map(([c, t, st]) => `<span class="small"><i style="display:inline-block;width:18px;height:0;border-top:2px ${st || 'solid'} ${c};vertical-align:middle;margin-right:6px;border-radius:0"></i>${t}</span>`).join('')}</div>`;
function fitCanvas(cv) {
  const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1, W = r.width, H = r.height;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H); return { c, W, H };
}
function ensureAna() {
  let el = $('#anaPanel'); if (el) return el;
  $('#anaSlot').insertAdjacentHTML('beforeend', `<section class="panel" id="anaPanel">
    <div class="seg anaTabs" id="anaTabs">${TABS.map(([k, l, c]) => `<button data-tab="${k}"${c ? ` class="${c}"` : ''}>${l}</button>`).join('')}</div>
    <div class="tools" style="margin:10px 0 0"><div class="seg" id="anaPer"><button data-per="7">7 jours</button><button data-per="30">30 jours</button></div><span class="row" style="gap:4px"><button class="btn" data-sheet="shShare">${ic('share')}Partager</button><button class="ico pfsBtn" data-pfs="anaPanel" type="button" aria-label="Plein écran">${ic('full')}</button></span></div>
    <div id="anaBody" style="margin-top:10px"></div></section>`);
  return $('#anaPanel');
}
function renderAna() {
  const el = ensureAna(); if (!el) return;
  if (!document.body.classList.contains('expert') && (ana.tab === 'perf' || ana.tab === 'cmp')) ana.tab = 'confort';
  document.querySelectorAll('#anaTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === ana.tab));
  document.querySelectorAll('#anaPer button').forEach(b => b.classList.toggle('on', +b.dataset.per === ana.per));
  // la période (7 ou 30 jours) ne sert qu'aux onglets qui l'utilisent ; ailleurs la durée est fixe
  $('#anaPer').hidden = !(ana.tab === 'confort' || ana.tab === 'humid' || (ana.tab === 'cmp' && ana.cmp === 'pieces'));
  loadBins();
  if (!bins) { $('#anaBody').innerHTML = '<p class="small">Lecture de l\'historique…</p>'; return; }
  // pas plus d'un recalcul par minute, sauf changement d'onglet ou de réglage
  const key = [ana.tab, ana.per, ana.cmp, ana.marks, notes.length, Math.floor(Date.now() / 60e3), $('#anaBody').clientWidth].join('|');
  if (key === anaKey) return; anaKey = key;
  const active = document.activeElement && $('#anaBody').contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName);
  if (active) { anaKey = ''; return; }   // ne pas effacer une saisie en cours
  const f = { confort: tabConfort, humid: tabHumid, events: tabEvents, perf: tabPerf, prev: tabPrev, cmp: tabCmp }[ana.tab] || tabConfort;
  try { $('#anaBody').innerHTML = f(); } catch (e) { $('#anaBody').innerHTML = '<p class="small">Analyse indisponible : ' + esc(e.message || String(e)) + '</p>'; log('Analyses : ' + (e.stack || e)); return; }
  if (ana.tab === 'confort') drawDia();
  if (ana.tab === 'humid') drawDew();
  if (ana.tab === 'cmp' && ana.cmp === 'carte') renderCmp();
  if (ana.tab === 'perf') drawDju();
  if (ana.tab === 'prev') drawPrev();
  if (ana.tab === 'cmp' && ana.cmp === 'notes' && $('#noteTs')) $('#noteTs').value = new Date(Date.now() - new Date().getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
}

document.addEventListener('click', e => {
  const t = e.target.closest('#anaTabs [data-tab]'); if (t) { ana.tab = t.dataset.tab; saveAna(); renderAna(); return; }
  const p = e.target.closest('#anaPer [data-per]'); if (p) { ana.per = +p.dataset.per; saveAna(); renderAna(); return; }
  const tr = e.target.closest('#anaTrail [data-trail]'); if (tr) { ana.trail = +tr.dataset.trail; saveAna(); anaKey = ''; renderAna(); return; }
  const m = e.target.closest('#anaCmp [data-cmp]'); if (m) { ana.cmp = m.dataset.cmp; saveAna(); renderAna(); return; }
  if (e.target.closest('#noteAdd')) {
    const ts = new Date($('#noteTs').value).getTime(), txt = $('#noteTxt').value.trim();
    if (!txt || !(ts > 0)) return toast('Indiquez une date et un texte');
    notes.push({ ts, txt }); saveNotes(); $('#noteTxt').blur(); anaKey = ''; renderAna(); drawChart(); toast('Note ajoutée');
    return;
  }
  const d = e.target.closest('[data-note-del]'); if (d) { notes = notes.filter(n => n.ts !== +d.dataset.noteDel); saveNotes(); anaKey = ''; renderAna(); drawChart(); }
});
document.addEventListener('change', e => { if (e.target.id === 'anaMarks') { ana.marks = e.target.checked; saveAna(); drawChart(); } });
window.addEventListener('resize', () => { anaKey = ''; renderAna(); });
bootDone.then(() => { loadBins(true); setInterval(() => loadBins(), 10 * 60e3); });
