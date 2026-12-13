'use strict';
// ---------- Zoom des graphiques au pincement ----------
// Pincement horizontal : zoom sur le temps (ou l'axe des X) ; pincement vertical : zoom sur les
// valeurs ; en diagonale : les deux. Deux doigts qui glissent : déplacement. Double toucher :
// retour à la vue entière. À la souris : molette = axe X, Maj + molette = axe Y, double clic = retour.
// Chaque graphique lit sa vue avec zdom(id, 'x' | 'y', début, fin).

const zoomV = {};                                   // id du canevas → fractions visibles { x0, x1, y0, y1 }
const ZOOM_PAD = { chart: { l: 42, r: 10, t: 8, b: 22 }, anaDia: { l: 34, r: 8, t: 8, b: 22 }, anaDju: { l: 30, r: 30, t: 8, b: 22 }, anaPrev: { l: 34, r: 8, t: 8, b: 22 },
  anaDew: { l: 34, r: 8, t: 8, b: 20 }, anaSkill: { l: 40, r: 8, t: 8, b: 22 }, pacCv: { l: 34, r: 30, t: 8, b: 22 } };
const ZOOM_DRAW = { chart: () => drawChart(), anaDia: () => drawDia(), anaDju: () => drawDju(), anaPrev: () => drawPrev(),
  anaDew: () => drawDew(), anaSkill: () => drawSkill(), pacCv: () => pacDrawPlan() };
const zv = id => zoomV[id] || { x0: 0, x1: 1, y0: 0, y1: 1 };
const zoomed = id => { const v = zoomV[id]; return !!v && (v.x0 > 1e-4 || v.x1 < 1 - 1e-4 || v.y0 > 1e-4 || v.y1 < 1 - 1e-4); };
// domaine visible d'un axe (y : 0 = valeur basse, 1 = valeur haute)
function zdom(id, ax, a, b) { const v = zv(id), f0 = ax === 'x' ? v.x0 : v.y0, f1 = ax === 'x' ? v.x1 : v.y1; return [a + (b - a) * f0, a + (b - a) * f1]; }
function zoomReset(id) { delete zoomV[id]; const f = ZOOM_DRAW[id]; if (f) try { f(); } catch {} }
// v : vue de départ ; f : facteur (> 1 = rapprocher) ; c : point fixe, en fraction de la vue ; d : glissement en fraction de la vue
function zoomAxis(v, ax, f, c, d) {
  const k0 = ax + '0', k1 = ax + '1', w = v[k1] - v[k0], nw = clamp(w / f, 0.01, 1);
  let n0 = v[k0] + w * c - nw * c - d * nw; n0 = clamp(n0, 0, 1 - nw);
  v[k0] = n0; v[k1] = n0 + nw;
}
function plotFrac(cv, x, y) {
  const r = cv.getBoundingClientRect(), p = ZOOM_PAD[cv.id];
  return [clamp((x - r.left - p.l) / (r.width - p.l - p.r), 0, 1), clamp(1 - (y - r.top - p.t) / (r.height - p.t - p.b), 0, 1), r, p];
}
// dessine « zoom » dans un coin, avec l'indication pour revenir
function zoomBadge(c, id, W, pad) {
  if (!zoomed(id)) return;
  c.save(); c.font = '11px system-ui,sans-serif'; c.textAlign = 'right'; c.textBaseline = 'top';
  const t = 'double toucher : vue entière', w = c.measureText(t).width + 12;
  c.fillStyle = '#0d1117cc'; c.fillRect(W - pad.r - w - 2, pad.t + 2, w, 18); c.fillStyle = '#e6edf3'; c.fillText(t, W - pad.r - 8, pad.t + 5); c.restore();
}

let zt = null, ztap = { t: 0, x: 0, y: 0 };
const zcv = e => { const cv = e.target && e.target.closest && e.target.closest('canvas'); return cv && ZOOM_DRAW[cv.id] ? cv : null; };
document.addEventListener('touchstart', e => {
  const cv = zcv(e); if (!cv) return;
  if (e.touches.length === 2) {
    const [a, b] = e.touches, dx = Math.abs(a.clientX - b.clientX), dy = Math.abs(a.clientY - b.clientY);
    const mx = (a.clientX + b.clientX) / 2, my = (a.clientY + b.clientY) / 2, [fx, fy] = plotFrac(cv, mx, my);
    zt = { cv, id: cv.id, v0: { ...zv(cv.id) }, dx: Math.max(dx, 24), dy: Math.max(dy, 24), mx, my, fx, fy, axis: dx > 1.7 * dy ? 'x' : dy > 1.7 * dx ? 'y' : 'xy' };
    e.preventDefault();
  }
}, { passive: false });
document.addEventListener('touchmove', e => {
  if (!zt || e.touches.length !== 2) return;
  e.preventDefault();
  const [a, b] = e.touches, dx = Math.max(Math.abs(a.clientX - b.clientX), 24), dy = Math.max(Math.abs(a.clientY - b.clientY), 24);
  const mx = (a.clientX + b.clientX) / 2, my = (a.clientY + b.clientY) / 2, r = zt.cv.getBoundingClientRect(), p = ZOOM_PAD[zt.id];
  const v = { ...zt.v0 };
  if (zt.axis !== 'y') zoomAxis(v, 'x', dx / zt.dx, zt.fx, (mx - zt.mx) / (r.width - p.l - p.r));
  if (zt.axis !== 'x') zoomAxis(v, 'y', dy / zt.dy, zt.fy, -(my - zt.my) / (r.height - p.t - p.b));
  zoomV[zt.id] = v;
  if (!zt.raf) zt.raf = requestAnimationFrame(() => { if (!zt) return; zt.raf = 0; ZOOM_DRAW[zt.id](); });
}, { passive: false });
document.addEventListener('touchend', e => {
  if (zt && e.touches.length < 2) { const id = zt.id; zt = null; ZOOM_DRAW[id](); return; }
  const cv = zcv(e); if (!cv || e.touches.length || e.changedTouches.length !== 1) return;
  const t = e.changedTouches[0], now = Date.now();
  if (now - ztap.t < 320 && Math.hypot(t.clientX - ztap.x, t.clientY - ztap.y) < 30) { ztap.t = 0; if (zoomed(cv.id)) { e.preventDefault(); zoomReset(cv.id); } return; }
  ztap = { t: now, x: t.clientX, y: t.clientY };
});
document.addEventListener('wheel', e => {
  const cv = zcv(e); if (!cv) return;
  e.preventDefault();
  const [fx, fy] = plotFrac(cv, e.clientX, e.clientY), v = { ...zv(cv.id) }, f = e.deltaY < 0 ? 1.2 : 1 / 1.2;
  if (e.shiftKey) zoomAxis(v, 'y', f, fy, 0); else zoomAxis(v, 'x', f, fx, 0);
  zoomV[cv.id] = v; ZOOM_DRAW[cv.id]();
}, { passive: false });
document.addEventListener('dblclick', e => { const cv = zcv(e); if (cv && zoomed(cv.id)) zoomReset(cv.id); });
// changer de période ou d'onglet remet la vue entière
document.addEventListener('click', e => {
  if (e.target.closest('#segRange [data-r], #segMetric [data-m]')) delete zoomV.chart;
  if (e.target.closest('#anaPer [data-per], #anaTabs [data-tab], [data-trail]')) { delete zoomV.anaDia; delete zoomV.anaDju; delete zoomV.anaPrev; delete zoomV.anaDew; delete zoomV.anaSkill; }
}, true);
