'use strict';
// ---------- Réglages : modèle thermique et éditeur du plan (PR 8) ----------
// 1. « Modèle thermique » : schéma en coupe des paramètres utilisés par modele.js et
//    analyses.js (objet thermo), modifiables, avec un aperçu de la carte recalculée en direct.
// 2. « Éditeur du plan » : modifie le calque (murs extérieurs, pièces, fenêtres, portes,
//    verrière, équipements) avec aimantation à la grille de 5 cm et aux murs, annuler /
//    rétablir, export / import du SVG. Le calque modifié est gardé sur le téléphone
//    (clé g5075.calque) et remplace calque-maison.svg dans tous les calculs.

const THERMO_FIELDS = [
  ['Parois', [
    ['uMur', 'U des murs extérieurs', 'W/m²·K', 0.05, 'Brique isolée par l\'intérieur : 0,3 à 0,6.'],
    ['uw', 'Uw des fenêtres', 'W/m²·K', 0.1, 'Double vitrage 2010 (RT 2012) : environ 1,3.'],
    ['rVolet', 'Résistance ajoutée par un volet fermé', 'm²·K/W', 0.01, 'Volet roulant : 0,15 à 0,25.'],
    ['uPorte', 'U de la porte d\'entrée', 'W/m²·K', 0.1, 'Porte isolante récente : 1 à 2.'],
    ['hi', 'Échange de surface intérieur hi', 'W/m²·K', 0.1, 'Valeur normalisée : 7,7.']]],
  ['Soleil', [
    ['g', 'Facteur solaire g du vitrage', '0 à 1', 0.05, 'Part du rayonnement qui traverse la vitre : 0,5 à 0,7.'],
    ['kSun', 'Effet du soleil sur la carte', '°C par W/m²', 0.001, '0,004 : un plein soleil de 500 W/m² réchauffe de 1,2 °C le bord de la fenêtre.']]],
  ['Diffusion de la chaleur', [
    ['wallCost', 'Frein d\'un mur ou d\'une cloison', '×', 1, 'Combien de fois plus « loin » est la pièce voisine à travers un mur.'],
    ['doorShut', 'Frein d\'une porte fermée', '×', 0.5, 'Une porte ouverte vaut 1.']]],
  ['Maison (analyses)', [
    ['surf', 'Surface chauffée', 'm²', 1, ''],
    ['cSurf', 'Inertie par m² de plancher', 'kJ/m²·K', 5, 'Plancher chauffant sur dalle : 100 à 150.'],
    ['fRsi', 'Facteur de température des angles', '0 à 1', 0.05, 'Point le plus froid d\'un mur extérieur ; 0,7 en neuf, 0,6 en ancien.']]]
];

const MODEL_HTML = `<dialog id="dlgModel">
  <h3>Modèle thermique</h3>
  <p class="small" style="margin:0 0 8px">Ces paramètres servent à la carte (parois froides, soleil, portes) et aux analyses. Une valeur saisie dans l'éditeur du plan pour un élément précis l'emporte sur la valeur générale.</p>
  <div id="thPrevBox"><canvas id="thPrev"></canvas><p class="small" id="thNote" style="margin:4px 0 0"></p></div>
  <svg id="thSchema" viewBox="0 0 640 250" role="img" aria-label="Schéma du modèle thermique en coupe"></svg>
  <div id="thFields"></div>
  <div class="actions"><button class="btn" id="thDef">Valeurs par défaut</button><button class="btn" id="thEditor">✏️ Éditeur du plan</button><button class="btn pri" id="thOk">Fermer</button></div>
</dialog>
<dialog id="dlgEd">
  <div class="edTop">
    <b>Éditeur du plan</b>
    <div class="seg" id="edTool"><button data-t="sel" class="on">Sélection</button><button data-t="win">+ Fenêtre</button><button data-t="door">+ Porte</button><button data-t="room">+ Pièce</button><button data-t="eq">+ Équipement</button></div>
    <span class="edBtns"><button class="btn" id="edUndo" title="Annuler">↶</button><button class="btn" id="edRedo" title="Rétablir">↷</button><button class="btn" id="edZin" title="Zoom avant">＋</button><button class="btn" id="edZout" title="Zoom arrière">－</button><button class="btn" id="edFit" title="Tout voir">⤢</button></span>
  </div>
  <div id="edWrap"><canvas id="edCv"></canvas><div id="edHint"></div></div>
  <div id="edProps"></div>
  <div class="actions edFoot">
    <button class="btn" id="edExport">Exporter le SVG</button><button class="btn" id="edImport">Importer un SVG</button><button class="btn danger" id="edReset">Plan d'origine</button>
    <span style="flex:1"></span>
    <button class="btn" id="edCancel">Abandonner</button><button class="btn pri" id="edSave">Enregistrer</button>
  </div>
  <input type="file" id="edFile" accept=".svg,image/svg+xml" hidden>
</dialog>`;
const ED_CSS = `#dlgModel{width:min(96vw,760px)}
#thSchema{width:100%;height:auto;display:block;background:var(--bg);border:1px solid var(--line);border-radius:10px}
#thSchema text{font:12px system-ui,sans-serif;fill:var(--txt)}#thSchema .v{font-weight:700;fill:#ffd166}
.thGrp{margin-top:10px}.thGrp h4{margin:0 0 4px;font-size:13px;color:var(--mut);text-transform:uppercase;letter-spacing:.04em}
.thRow{display:grid;grid-template-columns:1fr 92px 74px;gap:4px 8px;align-items:center;padding:4px 0;border-bottom:1px solid var(--line);font-size:13px}
.thRow input{padding:6px 8px}.thRow .u{color:var(--mut);font-size:11px}.thRow .h{grid-column:1/-1;color:var(--mut);font-size:11px}.thRow.mod input{border-color:#ffd166}
#thPrevBox{position:sticky;top:-18px;z-index:2;background:var(--panel);padding:4px 0 8px;margin-bottom:8px}#thPrev{width:100%;display:block;border-radius:10px;background:var(--bg)}
#dlgEd{width:100vw;height:100dvh;max-width:none;max-height:none;margin:0;border-radius:0;padding:8px;box-sizing:border-box}
#dlgEd[open]{display:flex;flex-direction:column;gap:6px}
#edTool{overflow-x:auto;max-width:100%}#edTool button{white-space:nowrap}
.edTop{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center}.edBtns{display:inline-flex;gap:4px}.edBtns .btn{padding:6px 10px}
#edWrap{position:relative;flex:1 1 auto;min-height:180px;border:1px solid var(--line);border-radius:10px;overflow:hidden;touch-action:none;background:#0d1117}
#edCv{position:absolute;inset:0;width:100%;height:100%}
#edHint{position:absolute;left:8px;bottom:6px;font-size:12px;background:#0d1117cc;padding:3px 8px;border-radius:8px;pointer-events:none}
#edProps{max-height:34dvh;overflow:auto;font-size:13px}
#edProps .two{gap:6px}#edProps label{margin:6px 0 2px}#edProps input,#edProps select{padding:7px}
.edFoot{margin-top:0}`;

// ===================== 1. Modèle thermique =====================
let thTimer = 0;
function thSchema() {
  const v = k => fmt(thermo[k], k === 'kSun' ? 3 : 2);
  return `<defs><linearGradient id="thSky" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#1e3a5f"/><stop offset="1" stop-color="#0d1117"/></linearGradient>
    <marker id="thAr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10z" fill="#ffd166"/></marker></defs>
  <rect x="0" y="0" width="190" height="250" fill="url(#thSky)"/>
  <circle cx="40" cy="38" r="18" fill="#ffd166"/><text x="12" y="76">Extérieur</text><text x="12" y="92" class="small">météo Open-Meteo</text>
  <line x1="58" y1="52" x2="250" y2="120" stroke="#ffd166" stroke-width="2" stroke-dasharray="6 4" marker-end="url(#thAr)"/>
  <rect x="190" y="20" width="34" height="62" fill="#8b5a3c"/><rect x="224" y="20" width="10" height="62" fill="#e6edf3" opacity=".7"/>
  <text x="240" y="40">Mur : U = <tspan class="v">${v('uMur')}</tspan></text>
  <rect x="190" y="82" width="44" height="88" fill="#4aa3ff" opacity=".35" stroke="#4aa3ff"/><rect x="182" y="82" width="8" height="40" fill="#7a8696"/>
  <text x="240" y="100">Fenêtre : Uw = <tspan class="v">${v('uw')}</tspan>, g = <tspan class="v">${v('g')}</tspan></text>
  <text x="240" y="116">Volet fermé : + <tspan class="v">${v('rVolet')}</tspan> m²·K/W</text>
  <text x="240" y="132">Soleil : <tspan class="v">${v('kSun')}</tspan> °C par W/m²</text>
  <rect x="190" y="170" width="44" height="50" fill="#b5501a"/><text x="240" y="196">Porte d'entrée : U = <tspan class="v">${v('uPorte')}</tspan></text>
  <rect x="190" y="220" width="450" height="12" fill="#5a4636"/><path d="M200 226h420" stroke="#ff7a59" stroke-width="2" stroke-dasharray="3 5"/>
  <text x="240" y="246">Plancher chauffant · ${fmt(thermo.surf, 0)} m² · inertie <tspan class="v">${fmt(thermo.cSurf, 0)}</tspan> kJ/m²·K</text>
  <rect x="470" y="20" width="8" height="200" fill="#1d2433" stroke="#7a8696"/><rect x="470" y="100" width="8" height="50" fill="#e08a1e"/>
  <text x="484" y="60">Cloison : frein ×<tspan class="v">${fmt(thermo.wallCost, 0)}</tspan></text>
  <text x="484" y="126">Porte fermée :</text><text x="484" y="142">frein ×<tspan class="v">${fmt(thermo.doorShut, 1)}</tspan></text>
  <text x="484" y="186">Surface : hi = <tspan class="v">${v('hi')}</tspan></text><text x="484" y="202">angles : f = <tspan class="v">${v('fRsi')}</tspan></text>`;
}
function renderModelDlg() {
  $('#thSchema').innerHTML = thSchema();
  $('#thFields').innerHTML = THERMO_FIELDS.map(([g, rows]) => `<div class="thGrp"><h4>${g}</h4>${rows.map(([k, l, u, st, h]) =>
    `<div class="thRow${thermo[k] !== THERMO_DEF[k] ? ' mod' : ''}"><span>${l}</span><input type="number" inputmode="decimal" data-th="${k}" step="${st}" min="0" value="${thermo[k]}"><span class="u">${u}</span>${h ? `<span class="h">${h} Par défaut : ${String(THERMO_DEF[k]).replace('.', ',')}.</span>` : ''}</div>`).join('')}</div>`).join('');
  drawPreview();
}
function drawPreview() {
  const cv = $('#thPrev'), img = $('#planImg'), heat = $('#heat');
  if (!cv || !img || !img.naturalWidth) { $('#thNote').textContent = 'Aperçu indisponible : choisissez le plan par défaut.'; return; }
  carteKey = ''; renderCarte();
  const W = cv.clientWidth || 600, H = Math.round(W * img.naturalHeight / img.naturalWidth), dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.height = H + 'px';
  const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.globalAlpha = carte.layers.maison ? 1 : 0.1; c.drawImage(img, 0, 0, W, H); c.globalAlpha = 1;
  if (heat && !heat.hidden) c.drawImage(heat, 0, 0, W, H);
  const [u0, v0] = toImg(0, 0), X = x => (u0 + CAL.sx * x) * W, Y = y => (v0 + CAL.sy * y) * H, pts = points(null);
  c.font = '600 11px system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'bottom';
  for (const p of pts) { const t = fmt(p.t, 1) + '°'; c.lineWidth = 3; c.strokeStyle = '#0d1117'; c.strokeText(t, X(p.x), Y(p.y) - 6); c.fillStyle = '#fff'; c.fillText(t, X(p.x), Y(p.y) - 6); }
  $('#thNote').textContent = pts.length >= 2 ? (useModel() ? 'Aperçu en direct · ' + $('#cNote').textContent.replace(/ Touchez une porte.*$/, '') : 'Le modèle (murs, vitrages et soleil) est désactivé sous la carte : les paramètres n\'ont pas d\'effet.') : 'Placez au moins deux sondes sur le plan pour voir l\'effet des paramètres.';
}
function openModelDlg() { if (!$('#dlgModel')) return; renderModelDlg(); $('#dlgModel').showModal(); requestAnimationFrame(drawPreview); }

// ===================== 2. Éditeur du plan =====================
const ED = { E: null, undo: [], redo: [], tool: 'sel', sel: null, view: { s: 0.3, ox: 0, oy: 0 }, drag: null, pend: [], dirty: false, img: null };
const ORIENTS = ['nord', 'est', 'sud', 'ouest', 'intérieur (patio)', 'intérieur'];
const USAGES = [[0.2, 'Rare (WC, cellier)'], [0.4, 'Faible (salle de bains, dégagement)'], [0.8, 'Moyen (cuisine)'], [1, 'Important (chambre)'], [1.3, 'Très important (séjour)']];
const CHAUFF = [['plancher', 'Plancher chauffant'], ['pac-air-air', 'PAC air/air'], ['poele', 'Poêle'], ['radiateur', 'Radiateur'], ['aucun', 'Aucun']];
const EQTYPES = ['PAC air/air', 'Poêle', 'Radiateur', 'Sèche-serviettes', 'Cheminée', 'VMC'];
const r1 = v => Math.round(v * 10) / 10;
const ptsOf = el => (el.getAttribute('points') || '').trim().split(/\s+/).filter(Boolean).map(q => q.split(',').map(Number));
const attrN = (el, a) => { const v = el && el.getAttribute(a); return v == null || v === '' ? null : +v; };

function edParse(txt) {
  const doc = new DOMParser().parseFromString(txt, 'image/svg+xml'), svg = doc.documentElement;
  if (doc.querySelector('parsererror') || !doc.querySelector('#pieces')) throw new Error('ce fichier n\'est pas un calque de la maison (groupe « pieces » absent)');
  const [, , W, H] = (svg.getAttribute('viewBox') || '0 0 2110 1074').split(/\s+/).map(Number);
  const env = doc.querySelector('#enveloppe'), mg = doc.querySelector('#murs-ext'), roofs = [...doc.querySelectorAll('#vitrages-toit polygon')];
  const vg = doc.querySelector('#vitrages');
  return {
    W, H, uw: attrN(vg, 'data-uw'),
    comment: [...doc.childNodes, ...svg.childNodes].filter(n => n.nodeType === 8).map(n => n.data).join(' ').trim(),
    env: { pts: env ? ptsOf(env) : [], u: attrN(env, 'data-u') ?? null, mat: mg ? mg.getAttribute('data-materiau') || '' : '', iso: mg ? mg.getAttribute('data-isolation') || '' : '', uGrp: attrN(mg, 'data-u') },
    rooms: [...doc.querySelectorAll('#pieces polygon')].map(p => {
      const roof = roofs.find(r => r.getAttribute('data-piece') === p.id);
      return { id: p.id, nom: p.getAttribute('data-nom') || p.id, pts: ptsOf(p), hsp: attrN(p, 'data-hsp'), usage: attrN(p, 'data-usage'), ch: p.getAttribute('data-chauffage') || 'plancher', plancher: p.getAttribute('data-plancher') || '', roof: !!roof, roofU: roof ? attrN(roof, 'data-u') : null, roofId: roof ? roof.id : null };
    }),
    wins: [...doc.querySelectorAll('#vitrages line')].map(l => ({ id: l.id, seg: ['x1', 'y1', 'x2', 'y2'].map(k => +l.getAttribute(k)), o: l.getAttribute('data-orientation') || 'sud', piece: l.getAttribute('data-piece') || '', u: attrN(l, 'data-u'), volet: l.getAttribute('data-volet') !== 'non', allege: attrN(l, 'data-allege'), haut: attrN(l, 'data-haut') })),
    doors: [...doc.querySelectorAll('#portes line')].map(l => ({ id: l.id, seg: ['x1', 'y1', 'x2', 'y2'].map(k => +l.getAttribute(k)), ext: l.hasAttribute('data-exterieure'), entre: (l.getAttribute('data-entre') || l.getAttribute('data-piece') || '').split(/\s+/).filter(Boolean), u: attrN(l, 'data-u') })),
    equip: [...doc.querySelectorAll('#equipements rect')].map(r => ({ id: r.id, type: r.getAttribute('data-type') || 'PAC air/air', piece: r.getAttribute('data-piece') || '', pos: r.getAttribute('data-position') || '', x: +r.getAttribute('x'), y: +r.getAttribute('y'), w: +r.getAttribute('width') || 80, h: +r.getAttribute('height') || 24 })),
    sondes: (doc.querySelector('#sondes') || {}).innerHTML || ''
  };
}
const xe = s => esc(s ?? '');
const P = pts => pts.map(p => r1(p[0]) + ',' + r1(p[1])).join(' ');
const opt = (k, v) => v == null || v === '' ? '' : ` ${k}="${xe(typeof v === 'number' ? r1(v) : v)}"`;
function edSerialize(E) {
  const label = r => { const [x, y] = polyCenter(r.pts); return `  <text x="${Math.round(x)}" y="${Math.round(y)}">${xe(r.nom)}</text>`; };
  const ln = s => `x1="${r1(s[0])}" y1="${r1(s[1])}" x2="${r1(s[2])}" y2="${r1(s[3])}"`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!--${(E.comment || 'Calque thermique Govee Suivi. Unité : centimètre.').replace(/--/g, '-')} Modifié dans l'éditeur du plan le ${new Date().toLocaleDateString('fr-FR')}. -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${E.W} ${E.H}" width="${E.W}" height="${E.H}" data-unite="cm" data-nord="haut" data-hsp-defaut="250">
<g id="pieces">
${E.rooms.map(r => `  <polygon id="${xe(r.id)}" data-nom="${xe(r.nom)}"${opt('data-hsp', r.hsp)}${opt('data-usage', r.usage)} data-chauffage="${xe(r.ch)}"${opt('data-plancher', r.plancher)}${r.roof ? ' data-toiture="verriere"' : ''} points="${P(r.pts)}" fill="#cfe0ff" fill-opacity=".35" stroke="none"/>`).join('\n')}
</g>
<g id="murs-ext" fill="none" stroke="#1d2433" stroke-width="20"${opt('data-isolation', E.env.iso)}${opt('data-materiau', E.env.mat)}${opt('data-u', E.env.uGrp)}>
  <polygon id="enveloppe"${opt('data-u', E.env.u)} points="${P(E.env.pts)}"/>
</g>
<g id="cloisons" fill="none" stroke="#1d2433" stroke-width="7">
${E.rooms.map(r => `  <polygon data-piece="${xe(r.id)}" points="${P(r.pts)}"/>`).join('\n')}
</g>
<g id="vitrages" stroke="#4aa3ff" stroke-width="16" data-type="double vitrage"${opt('data-uw', E.uw)}>
${E.wins.map(w => `  <line id="${xe(w.id)}" data-orientation="${xe(w.o)}" data-piece="${xe(w.piece)}" data-largeur="${Math.round(segLen(w.seg))}"${opt('data-u', w.u)}${w.volet ? '' : ' data-volet="non"'}${opt('data-allege', w.allege)}${opt('data-haut', w.haut)} ${ln(w.seg)}/>`).join('\n')}
</g>
<g id="portes" stroke="#e08a1e" stroke-width="12">
${E.doors.map(d => d.ext
    ? `  <line id="${xe(d.id)}" data-exterieure="1" data-piece="${xe(d.entre[0] || '')}"${opt('data-u', d.u)} stroke="#b5501a" ${ln(d.seg)}/>`
    : `  <line id="${xe(d.id)}" data-entre="${xe(d.entre.join(' '))}" data-etat="ouverte" ${ln(d.seg)}/>`).join('\n')}
</g>
<g id="equipements">
${E.equip.map(q => `  <rect id="${xe(q.id)}" data-type="${xe(q.type)}" data-piece="${xe(q.piece)}"${opt('data-position', q.pos)} x="${r1(q.x)}" y="${r1(q.y)}" width="${r1(q.w)}" height="${r1(q.h)}" fill="#7b4fd6"/>`).join('\n')}
</g>
<g id="vitrages-toit" fill="#4aa3ff" fill-opacity=".25" stroke="#4aa3ff" stroke-width="4"${opt('data-uw', E.uw)}>
${E.rooms.filter(r => r.roof).map(r => `  <polygon id="${xe(r.roofId || 'verriere-' + r.id)}" data-piece="${xe(r.id)}" data-orientation="toit"${opt('data-u', r.roofU)} points="${P(r.pts)}"/>`).join('\n')}
</g>
<g id="sondes">${E.sondes}</g>
<g id="etiquettes" font-family="sans-serif" font-size="34" fill="#1d2433" text-anchor="middle">
${E.rooms.map(label).join('\n')}
</g>
</svg>
`;
}
const segLen = s => Math.hypot(s[2] - s[0], s[3] - s[1]);
function polyArea(pts) { let a = 0; pts.forEach((p, k) => { const q = pts[(k + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; }); return a / 2; }
function polyCenter(pts) {
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]); let x = (Math.min(...xs) + Math.max(...xs)) / 2, y = (Math.min(...ys) + Math.max(...ys)) / 2;
  if (!inPoly(x, y, pts)) { let best = null, bd = Infinity; for (let j = Math.min(...ys); j < Math.max(...ys); j += 10) for (let i = Math.min(...xs); i < Math.max(...xs); i += 10) if (inPoly(i, j, pts)) { const d = Math.hypot(i - x, j - y); if (d < bd) { bd = d; best = [i, j]; } } if (best) [x, y] = best; }
  return [x, y];
}
function projSeg(x, y, s) { const dx = s[2] - s[0], dy = s[3] - s[1], L = dx * dx + dy * dy, t = L ? clamp(((x - s[0]) * dx + (y - s[1]) * dy) / L, 0, 1) : 0; const px = s[0] + t * dx, py = s[1] + t * dy; return { x: px, y: py, d: Math.hypot(x - px, y - py) }; }
const edges = pts => pts.map((p, k) => { const q = pts[(k + 1) % pts.length]; return [p[0], p[1], q[0], q[1]]; });
const allPolys = E => [E.env.pts, ...E.rooms.map(r => r.pts)];

// ----- vue -----
const W2S = (x, y) => [ED.view.ox + ED.view.s * x, ED.view.oy + ED.view.s * y];
const S2W = (u, v) => [(u - ED.view.ox) / ED.view.s, (v - ED.view.oy) / ED.view.s];
const tolCm = px => px / ED.view.s;
function edFit() {
  const cv = $('#edCv'), W = cv.clientWidth, H = cv.clientHeight, E = ED.E, m = 60;
  const s = Math.min(W / (E.W + 2 * m), H / (E.H + 2 * m));
  ED.view = { s, ox: (W - E.W * s) / 2, oy: (H - E.H * s) / 2 };
}
function edZoom(f, u, v) {
  const cv = $('#edCv'); if (u == null) { u = cv.clientWidth / 2; v = cv.clientHeight / 2; }
  const [x, y] = S2W(u, v); ED.view.s = clamp(ED.view.s * f, 0.05, 6); ED.view.ox = u - x * ED.view.s; ED.view.oy = v - y * ED.view.s; edDraw();
}

// ----- aimantation : sommets, puis murs, puis grille de 5 cm -----
function edSnap(x, y, skip, linked) {
  const E = ED.E, tol = tolCm(14), ign = new Set([skip, ...(linked || [])]);
  let best = null, bd = tol;
  for (const pts of allPolys(E)) for (const p of pts) { if (ign.has(p)) continue; const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; best = { x: p[0], y: p[1], k: 'sommet' }; } }
  if (best) return best;
  bd = tol;
  for (const pts of allPolys(E)) for (const s of edges(pts)) { if (skip && ((s[0] === skip[0] && s[1] === skip[1]) || (s[2] === skip[0] && s[3] === skip[1]))) continue; const q = projSeg(x, y, s); if (q.d < bd) { bd = q.d; best = { x: q.x, y: q.y, k: 'mur', s }; } }
  if (best) {
    // sur un mur horizontal ou vertical, on garde la grille le long du mur
    const s = best.s; if (Math.abs(s[1] - s[3]) < 0.5) best.x = Math.round(best.x / 5) * 5; else if (Math.abs(s[0] - s[2]) < 0.5) best.y = Math.round(best.y / 5) * 5;
    return best;
  }
  return { x: Math.round(x / 5) * 5, y: Math.round(y / 5) * 5, k: 'grille' };
}

// ----- historique -----
function edPush() { ED.undo.push(JSON.stringify(ED.E)); if (ED.undo.length > 100) ED.undo.shift(); ED.redo = []; ED.dirty = true; edBtns(); }
function edUndo() { if (!ED.undo.length) return; ED.redo.push(JSON.stringify(ED.E)); ED.E = JSON.parse(ED.undo.pop()); edFixSel(); edAll(); }
function edRedo() { if (!ED.redo.length) return; ED.undo.push(JSON.stringify(ED.E)); ED.E = JSON.parse(ED.redo.pop()); edFixSel(); edAll(); }
function edBtns() { $('#edUndo').disabled = !ED.undo.length; $('#edRedo').disabled = !ED.redo.length; }
function edFixSel() { const s = ED.sel; if (s && s.t !== 'env' && !edObj(s)) ED.sel = null; }
const edList = t => ({ room: ED.E.rooms, win: ED.E.wins, door: ED.E.doors, eq: ED.E.equip })[t];
const edObj = s => !s ? null : s.t === 'env' ? ED.E.env : edList(s.t)[s.i];

// ----- dessin -----
function edDraw() {
  const cv = $('#edCv'); if (!cv || !ED.E) return;
  const W = cv.clientWidth, H = cv.clientHeight, dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const c = cv.getContext('2d'), E = ED.E, s = ED.view.s; c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
  const poly = pts => { c.beginPath(); pts.forEach((p, k) => { const [u, v] = W2S(p[0], p[1]); k ? c.lineTo(u, v) : c.moveTo(u, v); }); c.closePath(); };
  const line = sg => { const [a, b] = W2S(sg[0], sg[1]), [d, e] = W2S(sg[2], sg[3]); c.beginPath(); c.moveTo(a, b); c.lineTo(d, e); };
  // plan aquarelle calé sous le calque
  if (ED.img && ED.img.complete && ED.img.naturalWidth) {
    const [x0, y0] = toCm(0, 0), [x1, y1] = toCm(1, 1), [a, b] = W2S(x0, y0), [d, e] = W2S(x1, y1);
    c.globalAlpha = 0.45; c.drawImage(ED.img, a, b, d - a, e - b); c.globalAlpha = 1;
  }
  // grille de 1 m (et 5 cm quand on zoome fort)
  c.strokeStyle = '#ffffff10'; c.lineWidth = 1; const step = s > 2 ? 5 : s > 0.6 ? 50 : 100;
  for (let x = 0; x <= E.W; x += step) { const [u] = W2S(x, 0); c.beginPath(); c.moveTo(u, W2S(0, 0)[1]); c.lineTo(u, W2S(0, E.H)[1]); c.stroke(); }
  for (let y = 0; y <= E.H; y += step) { const [, v] = W2S(0, y); c.beginPath(); c.moveTo(W2S(0, 0)[0], v); c.lineTo(W2S(E.W, 0)[0], v); c.stroke(); }
  // pièces
  E.rooms.forEach((r, i) => {
    const on = ED.sel && ED.sel.t === 'room' && ED.sel.i === i;
    poly(r.pts); c.fillStyle = on ? '#ffd16640' : r.roof ? '#4aa3ff30' : '#cfe0ff22'; c.fill();
    c.strokeStyle = on ? '#ffd166' : '#e6edf3aa'; c.lineWidth = on ? 2.5 : 1.2; c.stroke();
    if (r.roof) { c.save(); poly(r.pts); c.clip(); c.strokeStyle = '#4aa3ff66'; c.lineWidth = 1; const [cx0, cy0] = W2S(...r.pts[0]); for (let k = -2000; k < 2000; k += 14) { c.beginPath(); c.moveTo(cx0 + k, cy0 - 1000); c.lineTo(cx0 + k + 1000, cy0); c.stroke(); } c.restore(); }
    const [x, y] = polyCenter(r.pts), [u, v] = W2S(x, y);
    c.font = `600 ${clamp(s * 34, 10, 16)}px system-ui,sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillStyle = '#e6edf3'; c.fillText(r.nom, u, v);
    if (r.hsp) { c.font = `${clamp(s * 26, 9, 12)}px system-ui,sans-serif`; c.fillStyle = '#9aa7b4'; c.fillText(`HSP ${fmt(r.hsp / 100, 2)} m`, u, v + 15); }
  });
  // murs extérieurs
  poly(E.env.pts); const envOn = ED.sel && ED.sel.t === 'env';
  c.strokeStyle = envOn ? '#ffd166' : '#e6edf3'; c.lineWidth = Math.max(3, 20 * s); c.globalAlpha = 0.85; c.stroke(); c.globalAlpha = 1;
  // équipements
  E.equip.forEach((q, i) => { const [a, b] = W2S(q.x, q.y), on = ED.sel && ED.sel.t === 'eq' && ED.sel.i === i; c.fillStyle = on ? '#ffd166' : '#7b4fd6'; c.fillRect(a, b, q.w * s, Math.max(4, q.h * s)); });
  // fenêtres et portes
  E.wins.forEach((w, i) => { line(w.seg); c.strokeStyle = ED.sel && ED.sel.t === 'win' && ED.sel.i === i ? '#ffd166' : w.volet ? '#4aa3ff' : '#9fd3ff'; c.lineWidth = Math.max(4, 16 * s); c.stroke(); });
  E.doors.forEach((d, i) => { line(d.seg); c.strokeStyle = ED.sel && ED.sel.t === 'door' && ED.sel.i === i ? '#ffd166' : d.ext ? '#b5501a' : '#e08a1e'; c.lineWidth = Math.max(4, 12 * s); c.stroke(); });
  // poignées de l'élément choisi
  for (const h of edHandles()) { const [u, v] = W2S(h.p[0], h.p[1]); c.beginPath(); c.arc(u, v, h.mid ? 5 : 7, 0, 7); c.fillStyle = h.mid ? '#0d1117' : '#ffd166'; c.fill(); c.strokeStyle = '#ffd166'; c.lineWidth = 2; c.stroke(); }
  // tracé en cours
  if (ED.pend.length) {
    c.strokeStyle = '#7ee787'; c.lineWidth = 2; c.setLineDash([6, 4]); c.beginPath(); ED.pend.forEach((p, k) => { const [u, v] = W2S(p[0], p[1]); k ? c.lineTo(u, v) : c.moveTo(u, v); }); if (ED.hover) c.lineTo(...W2S(ED.hover.x, ED.hover.y)); c.stroke(); c.setLineDash([]);
    for (const p of ED.pend) { const [u, v] = W2S(p[0], p[1]); c.beginPath(); c.arc(u, v, 5, 0, 7); c.fillStyle = '#7ee787'; c.fill(); }
  }
  if (ED.hover && ED.tool !== 'sel') { const [u, v] = W2S(ED.hover.x, ED.hover.y); c.beginPath(); c.arc(u, v, 6, 0, 7); c.strokeStyle = ED.hover.k === 'grille' ? '#9aa7b4' : '#7ee787'; c.lineWidth = 2; c.stroke(); }
  // boussole : le haut du calque est le nord
  c.fillStyle = '#e6edf3'; c.font = '600 12px system-ui,sans-serif'; c.textAlign = 'right'; c.fillText('↑ N (haut du plan)', W - 8, 14);
}
function edHandles() {
  const s = ED.sel, o = edObj(s); if (!o) return [];
  if (s.t === 'win' || s.t === 'door') return [{ p: [o.seg[0], o.seg[1]], k: 0 }, { p: [o.seg[2], o.seg[3]], k: 1 }];
  if (s.t === 'eq') return [{ p: [o.x + o.w, o.y + o.h], k: 'size' }];
  const pts = o.pts, out = pts.map((p, k) => ({ p, k }));
  pts.forEach((p, k) => { const q = pts[(k + 1) % pts.length]; out.push({ p: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], k, mid: true }); });
  return out;
}

// ----- choix d'un élément au toucher -----
function edHit(x, y) {
  const E = ED.E, tol = tolCm(16);
  for (const h of edHandles()) if (Math.hypot(h.p[0] - x, h.p[1] - y) < tol) return { t: 'handle', h };
  let best = null, bd = tol;
  E.wins.forEach((w, i) => { const d = projSeg(x, y, w.seg).d; if (d < bd) { bd = d; best = { t: 'win', i }; } });
  E.doors.forEach((w, i) => { const d = projSeg(x, y, w.seg).d; if (d < bd) { bd = d; best = { t: 'door', i }; } });
  if (best) return best;
  const q = E.equip.findIndex(q => x >= q.x - 5 && x <= q.x + q.w + 5 && y >= q.y - 5 && y <= q.y + q.h + 5); if (q >= 0) return { t: 'eq', i: q };
  if (edges(E.env.pts).some(s => projSeg(x, y, s).d < tol)) return { t: 'env' };
  const rs = E.rooms.map((r, i) => ({ i, a: Math.abs(polyArea(r.pts)) })).filter(o => inPoly(x, y, E.rooms[o.i].pts)).sort((a, b) => a.a - b.a);
  return rs.length ? { t: 'room', i: rs[0].i } : null;
}
function roomAtE(x, y) { const r = ED.E.rooms.filter(r => inPoly(x, y, r.pts)).sort((a, b) => Math.abs(polyArea(a.pts)) - Math.abs(polyArea(b.pts)))[0]; return r ? r.id : ''; }
function sidesOf(seg) {
  const mx = (seg[0] + seg[2]) / 2, my = (seg[1] + seg[3]) / 2, L = segLen(seg) || 1, nx = -(seg[3] - seg[1]) / L, ny = (seg[2] - seg[0]) / L;
  const a = roomAtE(mx + nx * 20, my + ny * 20), b = roomAtE(mx - nx * 20, my - ny * 20), outA = !inPoly(mx + nx * 20, my + ny * 20, ED.E.env.pts), outB = !inPoly(mx - nx * 20, my - ny * 20, ED.E.env.pts);
  let o = 'intérieur';
  if (outA || outB) { const ox = outA ? nx : -nx, oy = outA ? ny : -ny; o = Math.abs(ox) > Math.abs(oy) ? (ox > 0 ? 'est' : 'ouest') : (oy > 0 ? 'sud' : 'nord'); }
  return { a, b, ext: outA || outB, o, inside: outA ? b : a };
}
const newId = (pre, list) => { let k = 1; while (list.some(o => o.id === pre + k)) k++; return pre + k; };

// ----- gestes -----
function edPos(e) { const r = $('#edCv').getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
function edDown(e) {
  const [u, v] = edPos(e), [x, y] = S2W(u, v);
  $('#edCv').setPointerCapture(e.pointerId);
  if (ED.tool !== 'sel') { ED.drag = { kind: 'tap', u, v, x, y, moved: false, pan: { ox: ED.view.ox, oy: ED.view.oy } }; return; }
  const hit = edHit(x, y);
  if (hit && hit.t === 'handle') {
    edPush(); const o = edObj(ED.sel), h = hit.h;
    if (h.mid) { o.pts.splice(h.k + 1, 0, [h.p[0], h.p[1]]); ED.drag = { kind: 'vtx', o, k: h.k + 1, linked: [] }; }
    else if (ED.sel.t === 'win' || ED.sel.t === 'door') ED.drag = { kind: 'end', o, k: h.k };
    else if (h.k === 'size') ED.drag = { kind: 'size', o };
    else { const p = o.pts[h.k], linked = []; for (const pts of allPolys(ED.E)) for (const q of pts) if (q !== p && Math.hypot(q[0] - p[0], q[1] - p[1]) < 1) linked.push(q); ED.drag = { kind: 'vtx', o, k: h.k, linked }; }
    return;
  }
  if (hit && ED.sel && hit.t === ED.sel.t && hit.i === ED.sel.i && hit.t !== 'env') {
    edPush(); const o = edObj(hit); ED.drag = { kind: 'move', o, x, y, orig: JSON.stringify(o) }; return;
  }
  ED.drag = { kind: 'pan', u, v, ox: ED.view.ox, oy: ED.view.oy, moved: false, hit };
}
function edMove(e) {
  const [u, v] = edPos(e), [x, y] = S2W(u, v), d = ED.drag;
  if (ED.tool !== 'sel') { ED.hover = edSnap(x, y); }
  if (!d) { if (ED.tool !== 'sel') edDraw(); return; }
  if (d.kind === 'tap' || d.kind === 'pan') {
    if (Math.hypot(u - d.u, v - d.v) > 6) d.moved = true;
    if (d.moved) { const o = d.pan || d; ED.view.ox = o.ox + u - d.u; ED.view.oy = o.oy + v - d.v; }
  } else if (d.kind === 'vtx') {
    const p = d.o.pts[d.k], sn = edSnap(x, y, p, d.linked); p[0] = sn.x; p[1] = sn.y; for (const q of d.linked) { q[0] = sn.x; q[1] = sn.y; }
    edHint(`Sommet : ${fmt(sn.x / 100, 2)} m, ${fmt(sn.y / 100, 2)} m · aimanté ${sn.k === 'grille' ? 'à la grille de 5 cm' : 'au ' + sn.k}${d.linked.length ? ' · ' + d.linked.length + ' sommet(s) lié(s) suivent' : ''}`);
  } else if (d.kind === 'end') {
    const sn = edSnap(x, y); d.o.seg[d.k * 2] = sn.x; d.o.seg[d.k * 2 + 1] = sn.y; edHint(`Largeur ${fmt(segLen(d.o.seg), 0)} cm · aimanté ${sn.k === 'grille' ? 'à la grille' : 'au ' + sn.k}`);
  } else if (d.kind === 'size') {
    d.o.w = Math.max(10, Math.round((x - d.o.x) / 5) * 5); d.o.h = Math.max(5, Math.round((y - d.o.y) / 5) * 5);
  } else if (d.kind === 'move') {
    const o0 = JSON.parse(d.orig), dx = Math.round((x - d.x) / 5) * 5, dy = Math.round((y - d.y) / 5) * 5, o = d.o;
    if (o.seg) { o.seg = [o0.seg[0] + dx, o0.seg[1] + dy, o0.seg[2] + dx, o0.seg[3] + dy]; const m = edSnap((o.seg[0] + o.seg[2]) / 2, (o.seg[1] + o.seg[3]) / 2); if (m.k !== 'grille') { const ex = m.x - (o.seg[0] + o.seg[2]) / 2, ey = m.y - (o.seg[1] + o.seg[3]) / 2; o.seg = [o.seg[0] + ex, o.seg[1] + ey, o.seg[2] + ex, o.seg[3] + ey]; } }
    else if (o.pts) o.pts = o0.pts.map(p => [p[0] + dx, p[1] + dy]);
    else { o.x = o0.x + dx; o.y = o0.y + dy; }
  }
  edDraw();
}
function edUp(e) {
  const d = ED.drag; ED.drag = null; if (!d) return;
  if (d.kind === 'tap' && !d.moved) { const [u, v] = edPos(e), [x, y] = S2W(u, v); edAdd(edSnap(x, y)); }
  else if (d.kind === 'pan' && !d.moved) { ED.sel = d.hit && d.hit.t !== 'handle' ? d.hit : null; edProps(); }
  else if (d.kind !== 'pan' && d.kind !== 'tap') {
    if (d.kind === 'end' && segLen(d.o.seg) < 20) { edUndo(); toast('Trop court : 20 cm au moins.'); return; }
    if (d.kind === 'end' || d.kind === 'move') edAutoSides(d.o, ED.sel.t);
    edProps();
  }
  edDraw();
}
// après déplacement d'une fenêtre ou d'une porte : pièce(s) et orientation recalculées
function edAutoSides(o, t) {
  if (t !== 'win' && t !== 'door') return;
  const sd = sidesOf(o.seg);
  if (t === 'win') { if (sd.ext) { if (!/intérieur/.test(o.o)) o.o = sd.o; o.piece = sd.inside || o.piece; } }
  else if (sd.ext) { o.ext = true; o.entre = [sd.inside].filter(Boolean); }
  else if (sd.a && sd.b && sd.a !== sd.b) { o.ext = false; o.entre = [sd.a, sd.b]; }
}
function edAdd(sn) {
  const E = ED.E, p = [sn.x, sn.y];
  if (ED.tool === 'eq') {
    edPush(); E.equip.push({ id: newId('equipement-', E.equip), type: 'PAC air/air', piece: roomAtE(sn.x, sn.y), pos: '', x: sn.x - 40, y: sn.y - 12, w: 80, h: 24 });
    ED.sel = { t: 'eq', i: E.equip.length - 1 }; edTool('sel'); return;
  }
  if (ED.tool === 'room') {
    if (ED.pend.length >= 3 && Math.hypot(p[0] - ED.pend[0][0], p[1] - ED.pend[0][1]) < tolCm(18)) { edCloseRoom(); return; }
    ED.pend.push(p); edHint(`${ED.pend.length} sommet(s). Touchez le premier point ou « Terminer la pièce » pour fermer.`); edProps(); edDraw(); return;
  }
  ED.pend.push(p);
  if (ED.pend.length < 2) { edHint('Touchez l\'autre bout de l\'ouverture.'); edDraw(); return; }
  const seg = [...ED.pend[0], ...ED.pend[1]]; ED.pend = [];
  if (segLen(seg) < 20) { toast('Trop court : 20 cm au moins.'); edDraw(); return; }
  edPush(); const sd = sidesOf(seg);
  if (ED.tool === 'win') { E.wins.push({ id: newId('v-', E.wins), seg, o: sd.ext ? sd.o : 'intérieur', piece: sd.inside || sd.a || sd.b, u: null, volet: sd.ext, allege: null, haut: null }); ED.sel = { t: 'win', i: E.wins.length - 1 }; }
  else { E.doors.push({ id: newId('p-', E.doors), seg, ext: sd.ext, entre: sd.ext ? [sd.inside].filter(Boolean) : [sd.a, sd.b].filter(Boolean), u: null }); ED.sel = { t: 'door', i: E.doors.length - 1 }; }
  edTool('sel');
}
function edCloseRoom() {
  if (ED.pend.length < 3) { toast('Une pièce a au moins trois sommets.'); return; }
  edPush(); const E = ED.E; E.rooms.push({ id: newId('piece-', E.rooms), nom: 'Nouvelle pièce', pts: ED.pend, hsp: null, usage: null, ch: 'plancher', plancher: '', roof: false, roofU: null, roofId: null });
  ED.pend = []; ED.sel = { t: 'room', i: E.rooms.length - 1 }; edTool('sel');
}
function edTool(t) {
  ED.tool = t; ED.pend = []; ED.hover = null;
  document.querySelectorAll('#edTool button').forEach(b => b.classList.toggle('on', b.dataset.t === t));
  edHint({ sel: 'Touchez un élément pour le choisir, puis faites glisser ses poignées. Glissez dans le vide pour déplacer la vue.', win: 'Touchez un bout de la fenêtre sur un mur, puis l\'autre bout.', door: 'Touchez un bout de la porte, puis l\'autre bout.', room: 'Touchez chaque angle de la pièce, dans l\'ordre.', eq: 'Touchez l\'endroit de l\'équipement.' }[t]);
  edProps(); edDraw();
}
function edHint(t) { $('#edHint').textContent = t || ''; }

// ----- fiche de l'élément choisi -----
function edProps() {
  const box = $('#edProps'), s = ED.sel, o = edObj(s), E = ED.E;
  if (ED.tool === 'room' && ED.pend.length) { box.innerHTML = `<div class="actions" style="justify-content:flex-start;margin:4px 0"><button class="btn pri" data-ed="close">Terminer la pièce</button><button class="btn" data-ed="pendUndo">Retirer le dernier point</button></div>`; return; }
  if (!o) { box.innerHTML = `<p class="small" style="margin:4px 0">${E.rooms.length} pièces · ${E.wins.length} fenêtres · ${E.doors.length} portes · ${E.equip.length} équipement(s). Aimantation : sommets et murs à moins de 14 px, sinon grille de 5 cm.</p>`; return; }
  const roomOpts = (v, empty) => (empty ? `<option value="">—</option>` : '') + E.rooms.map(r => `<option value="${xe(r.id)}"${r.id === v ? ' selected' : ''}>${xe(r.nom)}</option>`).join('');
  const num = (k, l, v, ph, st = 1) => `<div><label>${l}</label><input type="number" data-k="${k}" step="${st}" value="${v ?? ''}" placeholder="${ph}"></div>`;
  const del = `<button class="btn danger" data-ed="del">Supprimer</button>`;
  let h = '';
  if (s.t === 'env') h = `<b>Murs extérieurs</b> <span class="small">(${o.pts.length} sommets, ${E.env.mat || 'matériau ?'}${E.env.iso ? ', isolé par l\'' + E.env.iso : ''})</span>
    <div class="two">${num('u', 'U des murs (W/m²·K)', o.u, 'général : ' + fmt(thermo.uMur, 2), 0.05)}<div><label>Sommets</label><button class="btn" data-ed="vdel">Supprimer le sommet touché en dernier</button></div></div>
    <p class="small">Les ronds noirs au milieu des murs ajoutent un sommet. Les sommets des pièces au même endroit suivent.</p>`;
  else if (s.t === 'room') h = `<b>Pièce</b><div class="two"><div><label>Nom</label><input type="text" data-k="nom" value="${xe(o.nom)}"></div>${num('hsp', 'Hauteur sous plafond (cm)', o.hsp, 'défaut 250', 5)}</div>
    <div class="two"><div><label>Usage (poids pour placer les sondes)</label><select data-k="usage"><option value="">Selon le nom</option>${USAGES.map(([v, l]) => `<option value="${v}"${o.usage === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
    <div><label>Chauffage</label><select data-k="ch">${CHAUFF.map(([v, l]) => `<option value="${v}"${o.ch === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div></div>
    <label class="chk"><input type="checkbox" data-k="roof"${o.roof ? ' checked' : ''}> Toiture vitrée (verrière)</label>
    ${o.roof ? `<div class="two">${num('roofU', 'U de la verrière (W/m²·K)', o.roofU, 'général : ' + fmt(thermo.uw, 2), 0.1)}<div></div></div>` : ''}
    <div class="actions" style="justify-content:flex-start;margin-top:8px"><button class="btn" data-ed="vdel">Supprimer le sommet touché en dernier</button>${del}</div>`;
  else if (s.t === 'win') h = `<b>Fenêtre</b> <span class="small">${xe(o.id)} · largeur ${fmt(segLen(o.seg), 0)} cm</span>
    <div class="two"><div><label>Orientation</label><select data-k="o">${ORIENTS.map(v => `<option${o.o === v ? ' selected' : ''}>${v}</option>`).join('')}</select></div><div><label>Pièce</label><select data-k="piece">${roomOpts(o.piece)}</select></div></div>
    <div class="two">${num('largeur', 'Largeur (cm)', Math.round(segLen(o.seg)), '', 1)}${num('u', 'Uw (W/m²·K)', o.u, 'général : ' + fmt(thermo.uw, 2), 0.1)}</div>
    <div class="two">${num('allege', 'Allège (cm du sol)', o.allege, segLen(o.seg) >= 230 ? 'baie : 0' : '90', 5)}${num('haut', 'Haut de la vitre (cm)', o.haut, '215', 5)}</div>
    <label class="chk"><input type="checkbox" data-k="volet"${o.volet ? ' checked' : ''}> Volet roulant</label><div class="actions" style="justify-content:flex-start;margin-top:8px">${del}</div>`;
  else if (s.t === 'door') h = `<b>Porte</b> <span class="small">${xe(o.id)} · largeur ${fmt(segLen(o.seg), 0)} cm</span>
    <label class="chk"><input type="checkbox" data-k="ext"${o.ext ? ' checked' : ''}> Porte extérieure</label>
    ${o.ext ? `<div class="two"><div><label>Pièce</label><select data-k="a">${roomOpts(o.entre[0], true)}</select></div>${num('u', 'U (W/m²·K)', o.u, 'général : ' + fmt(thermo.uPorte, 2), 0.1)}</div>`
      : `<div class="two"><div><label>Entre</label><select data-k="a">${roomOpts(o.entre[0], true)}</select></div><div><label>et</label><select data-k="b">${roomOpts(o.entre[1], true)}</select></div></div>`}
    <div class="two">${num('largeur', 'Largeur (cm)', Math.round(segLen(o.seg)), '', 1)}<div></div></div><div class="actions" style="justify-content:flex-start;margin-top:8px">${del}</div>`;
  else if (s.t === 'eq') h = `<b>Équipement de chauffage</b><div class="two"><div><label>Type</label><select data-k="type">${[...new Set([o.type, ...EQTYPES])].map(v => `<option${o.type === v ? ' selected' : ''}>${xe(v)}</option>`).join('')}</select></div><div><label>Pièce</label><select data-k="piece">${roomOpts(o.piece, true)}</select></div></div>
    <div class="two"><div><label>Position</label><input type="text" data-k="pos" value="${xe(o.pos)}" placeholder="ex. au-dessus de la porte"></div><div></div></div><div class="actions" style="justify-content:flex-start;margin-top:8px">${del}</div>`;
  box.innerHTML = h;
}
function edSetProp(el) {
  const s = ED.sel, o = edObj(s); if (!o) return;
  const k = el.dataset.k, v = el.type === 'checkbox' ? el.checked : el.value, n = v === '' ? null : +v;
  edPush();
  if (k === 'largeur') { if (!(n >= 20)) return; const [x1, y1, x2, y2] = o.seg, L = segLen(o.seg); o.seg = [x1, y1, x1 + (x2 - x1) * n / L, y1 + (y2 - y1) * n / L]; }
  else if (k === 'a' || k === 'b') { o.entre[k === 'a' ? 0 : 1] = v; o.entre = o.entre.filter(Boolean); }
  else if (k === 'usage') o.usage = n;
  else if (['u', 'hsp', 'allege', 'haut', 'roofU'].includes(k)) o[k] = n;
  else o[k] = v;
  if (k === 'roof' && v && !o.roofId) o.roofId = 'verriere-' + o.id;
  if (k === 'ext') o.entre = o.entre.slice(0, o.ext ? 1 : 2);
  if (['roof', 'ext', 'largeur'].includes(k)) edProps();
  edDraw();
}
function edAction(a) {
  const s = ED.sel, E = ED.E;
  if (a === 'close') return edCloseRoom();
  if (a === 'pendUndo') { ED.pend.pop(); edProps(); edDraw(); return; }
  if (a === 'del' && s && s.t !== 'env') {
    const o = edObj(s);
    if (s.t === 'room' && !confirmDel(o)) return;
    edPush(); edList(s.t).splice(s.i, 1); ED.sel = null; edAll(); return;
  }
  if (a === 'vdel') {
    const o = edObj(s), k = ED.lastV; if (!o || !o.pts || k == null || o.pts.length <= 3 || k >= o.pts.length) { toast('Touchez d\'abord un sommet (rond jaune).'); return; }
    edPush(); o.pts.splice(k, 1); ED.lastV = null; edAll();
  }
}
function confirmDel(r) { const n = ED.E.wins.filter(w => w.piece === r.id).length + ED.E.doors.filter(d => d.entre.includes(r.id)).length; if (n) toast(`${n} fenêtre(s) ou porte(s) de « ${r.nom} » restent à rattacher.`); return true; }
function edAll() { edBtns(); edProps(); edDraw(); }

async function edOpen() {
  try {
    const saved = store.get('g5075.calque', null);
    const txt = saved || await (await fetch('calque-maison.svg')).text();
    ED.E = edParse(txt);
  } catch (e) { toast('Calque illisible : ' + (e.message || e)); return; }
  ED.undo = []; ED.redo = []; ED.sel = null; ED.pend = []; ED.dirty = false; ED.lastV = null;
  if (!ED.img) { ED.img = new Image(); ED.img.onload = edDraw; ED.img.src = DEFAULT_PLAN; }
  $('#dlgEd').showModal(); requestAnimationFrame(() => { edFit(); edTool('sel'); edAll(); });
}
async function edSave() {
  const E = ED.E;
  if (E.env.pts.length < 3 || !E.rooms.length) { toast('Il faut des murs extérieurs et au moins une pièce.'); return; }
  const txt = edSerialize(E);
  try { edParse(txt); } catch (e) { toast('Enregistrement impossible : ' + e.message); return; }
  store.set('g5075.calque', txt);
  ED.dirty = false; $('#dlgEd').close();
  if (typeof advCache !== 'undefined') advCache.key = '';
  sugCache.key = ''; await loadGeo(); toast('Plan enregistré : la carte utilise le nouveau calque.');
}

function initEditeur() {
  document.head.insertAdjacentHTML('beforeend', `<style>${ED_CSS}</style>`);
  document.body.insertAdjacentHTML('beforeend', MODEL_HTML);
  // accès depuis Réglages
  const anchor = $('#bCsv') && $('#bCsv').parentElement;
  if (anchor) anchor.insertAdjacentHTML('beforebegin', `<label>Maison</label><div class="actions" style="justify-content:flex-start;margin-top:0"><button class="btn" id="bModel">🌡 Modèle thermique</button><button class="btn" id="bEditor">✏️ Éditeur du plan</button></div><p class="small" id="edStat" style="margin:6px 0 0"></p>`);
  const stat = () => { const el = $('#edStat'); if (el) el.textContent = store.get('g5075.calque', null) ? 'Plan modifié dans l\'éditeur (enregistré sur ce téléphone).' : 'Plan d\'origine.'; };
  stat(); $('#bSet').addEventListener('click', stat);
  $('#bModel').onclick = () => { if (!geo || !model) { toast('Le plan de la maison n\'est pas encore chargé.'); return; } $('#dlgSet').close(); openModelDlg(); };
  $('#bEditor').onclick = () => { $('#dlgSet').close(); edOpen(); };
  // modèle thermique
  $('#thFields').addEventListener('input', e => {
    const el = e.target.closest('[data-th]'); if (!el) return; const v = parseFloat(el.value); if (!(v >= 0)) return;
    thermo[el.dataset.th] = v; el.parentElement.classList.toggle('mod', v !== THERMO_DEF[el.dataset.th]);
    clearTimeout(thTimer); thTimer = setTimeout(() => { saveThermo(); $('#thSchema').innerHTML = thSchema(); drawPreview(); if (typeof renderAna === 'function') renderAna(); }, 200);
  });
  $('#thDef').onclick = () => { Object.assign(thermo, THERMO_DEF); saveThermo(); renderModelDlg(); if (typeof renderAna === 'function') renderAna(); toast('Valeurs par défaut rétablies.'); };
  $('#thOk').onclick = () => { $('#dlgModel').close(); carteKey = ''; renderAll(); };
  $('#thEditor').onclick = () => { $('#dlgModel').close(); edOpen(); };
  // éditeur
  const cv = $('#edCv');
  // deux doigts : zoom (pincer) ; un doigt : gestes de l'éditeur
  const touches = new Map(); let pinch = null;
  const pinchState = () => { const [a, b] = [...touches.values()]; return { d: Math.hypot(a[0] - b[0], a[1] - b[1]), u: (a[0] + b[0]) / 2, v: (a[1] + b[1]) / 2 }; };
  cv.addEventListener('pointerdown', e => {
    touches.set(e.pointerId, edPos(e));
    if (touches.size === 2) { if (ED.drag && ED.drag.kind !== 'pan' && ED.drag.kind !== 'tap') edUndo(); ED.drag = null; pinch = pinchState(); return; }
    if (touches.size > 2) return;
    edDown(e); const d = ED.drag; if (d && d.kind === 'vtx') ED.lastV = d.k;
  });
  cv.addEventListener('pointermove', e => {
    if (touches.has(e.pointerId)) touches.set(e.pointerId, edPos(e));
    if (pinch && touches.size === 2) { const p = pinchState(); edZoom(p.d / (pinch.d || 1), p.u, p.v); ED.view.ox += p.u - pinch.u; ED.view.oy += p.v - pinch.v; pinch = p; edDraw(); return; }
    edMove(e);
  });
  const up = e => { touches.delete(e.pointerId); if (pinch) { if (!touches.size) pinch = null; return; } edUp(e); };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', e => { touches.delete(e.pointerId); pinch = null; ED.drag = null; });
  cv.addEventListener('wheel', e => { e.preventDefault(); const [u, v] = edPos(e); edZoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, u, v); }, { passive: false });
  $('#edTool').onclick = e => { const b = e.target.closest('[data-t]'); if (b) edTool(b.dataset.t); };
  $('#edUndo').onclick = edUndo; $('#edRedo').onclick = edRedo;
  $('#edZin').onclick = () => edZoom(1.4); $('#edZout').onclick = () => edZoom(1 / 1.4); $('#edFit').onclick = () => { edFit(); edDraw(); };
  $('#edProps').addEventListener('change', e => { const el = e.target.closest('[data-k]'); if (el) edSetProp(el); });
  $('#edProps').addEventListener('click', e => { const b = e.target.closest('[data-ed]'); if (b) edAction(b.dataset.ed); });
  $('#edExport').onclick = () => shareText(edSerialize(ED.E), 'calque-maison.svg', 'image/svg+xml');
  $('#edImport').onclick = () => $('#edFile').click();
  $('#edFile').onchange = async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try { const E = edParse(await f.text()); edPush(); ED.E = E; ED.sel = null; edFit(); edAll(); toast('Calque importé. « Enregistrer » pour l\'utiliser.'); }
    catch (err) { toast('Import impossible : ' + (err.message || err)); }
  };
  $('#edReset').onclick = async () => {
    try { const E = edParse(await (await fetch('calque-maison.svg')).text()); edPush(); ED.E = E; ED.sel = null; edAll(); toast('Plan d\'origine chargé. « Enregistrer » pour le reprendre.'); }
    catch (err) { toast('Plan d\'origine illisible : ' + (err.message || err)); }
  };
  $('#edCancel').onclick = () => { if (ED.dirty && !confirm('Abandonner les modifications du plan ?')) return; $('#dlgEd').close(); };
  $('#edSave').onclick = edSave;
  $('#dlgEd').addEventListener('cancel', e => { if (ED.dirty && !confirm('Abandonner les modifications du plan ?')) e.preventDefault(); });
  window.addEventListener('resize', () => { if ($('#dlgEd').open) edDraw(); if ($('#dlgModel').open) drawPreview(); });
  document.addEventListener('keydown', e => { if (!$('#dlgEd').open || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return; if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); e.shiftKey ? edRedo() : edUndo(); } else if ((e.ctrlKey || e.metaKey) && e.key === 'y') { e.preventDefault(); edRedo(); } });
}
initEditeur();
