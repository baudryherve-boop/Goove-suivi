'use strict';
// ---------- Interface simplifiée : trois onglets, Maison, Chauffage et Bilan (choix d'Hervé, 2/1/2027) ----------
// Préfixe « sx ». Les calculs du bilan sont dans js/bilan-calcul.js. Les anciens écrans restent intacts :
//  - dans la nouvelle interface, ils s'ouvrent depuis Réglages › Avancé ;
//  - settings.ui = 'ancienne' les remet à leur place (bouton dans les Réglages, à retirer début février 2027).
// Couleurs, partout les mêmes : bleu = mesuré, orange tireté = prévu, vert = zone de confort.

const SX_TABS = ['sxMaison', 'sxChauf', 'sxBilan'], SX_W = 340, SX_SLOT = 1800e3;
const SX_REF = 'g5075.bcRef', SX_PIL = 'g5075.bcPil', SX_NOTIF = 'g5075.bcNotif';
const sx = { home: 'sxMaison', key: {}, room: '', fcRoom: '', met: 't', conf: null, reg: {}, uid: 0, ref: store.get(SX_REF, null), refBusy: false, d: null, dKey: '' };

// ---------- réglages repris du formulaire, une seule fois ----------
if (!settings.sx) {
  settings.sx = { hMin: 40, hMax: 60, kva: 9 };
  Object.assign(pac, { conf: 20.5, confM: 20, minJ: 19.5, maxT: 23, minN: 19, chN: 19, pHp: 0.2142, pHc: 0.1589 }); pac.hcRatio = pac.pHc / pac.pHp;
  savePac();
}
const sxP = settings.sx;
const sxKva = () => `<label>Puissance de l'abonnement (kVA)<input type="number" data-sxset="kva" step="1" min="3" value="${sxP.kva}"></label>`;
const sxHumF = () => `<label>Humidité, au moins (%)<input type="number" data-sxset="hMin" step="5" value="${sxP.hMin}"></label><label>Humidité, au plus (%)<input type="number" data-sxset="hMax" step="5" value="${sxP.hMax}"></label>`;

// ---------- nouvelle ou ancienne interface ----------
function sxApply(init) {
  const on = uiNew(); document.body.classList.toggle('sx', on);
  $('#rgAv').hidden = !on;
  $('#rgUi .x').innerHTML = on ? 'Revenir à l\'ancienne interface<small>Possible jusqu\'à début février 2027</small>' : 'Passer à la nouvelle interface<small>Trois onglets : Maison, Chauffage, Bilan</small>';
  // plus de vue Simple ou Expert : dans Avancé, tout est montré ; l'ancienne interface retrouve sa vue
  if (on) { if (settings.view !== 'expert') { settings.viewAnc = settings.view; setView('expert', true); } }
  else if (settings.viewAnc) { const v = settings.viewAnc; delete settings.viewAnc; setView(v, true); }
  if (!init) placeChart();
  sx.key = {}; goTab(on ? 'sxMaison' : 'maison');
}
function sxTab(tab) {        // appelé par goTab
  if (SX_TABS.includes(tab)) sx.home = tab;
  document.body.classList.toggle('sxSub', !SX_TABS.includes(tab) && uiNew());
  if (uiNew() && tab === 'maison') $('#title').textContent = 'Carte';
  sx.key[tab] = '';
}
const SX_AV = [
  ['Carte et ses couches', 'Gradient, flux, soleil, isothermes, vent', () => goTab('maison')],
  ['Courbes détaillées', 'Toutes les sondes, de 1 h à 1 an', () => goTab('courbes')],
  ['Événements', 'Fenêtres ouvertes, pics d\'humidité, mise en chauffe', () => sxAna('events')],
  ['Comparaisons', 'Pièces, dates et notes', () => sxAna('cmp')],
  ['Inertie, pertes, degrés-jours', '', () => sxAna('perf')],
  ['Humidité et condensation', '', () => sxAna('humid')],
  ['Pilotage et commande du thermostat', 'Pause, mode, consigne à la main, journal', () => goTab('chauffage')],
  ['Modèles de prévision', 'Test et choix du modèle', () => { goTab('chauffage'); sxScroll('#pacSlot > .panel:nth-last-child(2)'); }],
  ['Électricité, demi-heure par demi-heure', '', () => { goTab('chauffage'); sxScroll('#lkSlot'); }],
  ['Placement des sondes', 'Conseils pour une nouvelle sonde', () => { goTab('reglages'); openRub('sondes'); }]
];
$('#sxAvList').innerHTML = SX_AV.map(([t, s], i) => `<button class="li" data-sxav="${i}"><span class="x">${t}${s ? `<small>${s}</small>` : ''}</span>${ic('chev')}</button>`).join('');
function sxAna(tab) { ana.tab = tab; saveAna(); anaKey = ''; goTab('analyses'); }
const sxScroll = sel => setTimeout(() => { const e = $(sel); if (e) e.scrollIntoView({ block: 'start' }); }, 250);

// ---------- petites aides ----------
const sxEur = v => fmt(Math.abs(v), Math.abs(v) < 10 ? 2 : 0) + ' €';
const sxPrice = ts => pacIsHc(ts) ? pac.pHc : pac.pHp;
const sxSgn = v => v > 0 ? '+' : v < 0 ? '−' : '';
const sxCard = (t, h, cls = '') => `<section class="panel ${cls}"><h2>${t}</h2>${h}</section>`;
const sxMsg = t => `<p class="small" style="margin:0">${t}</p>`;
const sxMet = () => `<div class="seg" role="group" aria-label="Mesure">${[['t', 'Température'], ['h', 'Humidité']].map(([k, l]) => `<button data-sxmet="${k}" aria-pressed="${sx.met === k}" class="${sx.met === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
const sxRooms = (R, cur, attr) => `<div class="seg" role="group" aria-label="Pièce" style="overflow-x:auto;scrollbar-width:none">${R.map(r => `<button data-${attr}="${esc(r.id)}" aria-pressed="${r.id === cur}" class="${r.id === cur ? 'on' : ''}">${esc(r.name)}</button>`).join('')}</div>`;
const sxLgd = L => `<div class="sxLg">${L.map(([c, t, k]) => `<span><i class="${k || ''}" style="${k && k[0] === 'l' ? 'border-color' : 'background'}:var(--${c})"></i>${t}</span>`).join('')}</div>`;
const sxList = () => rooms().sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true }));
const sxPick = (R, id) => (R.find(r => r.id === id) || R.find(r => /s[ée]jour|salon/i.test(r.name)) || R[0]);
// bornes du confort à un instant : le jour, la nuit, ou pendant une absence
function sxLim(ts, met) {
  if (met === 'h') return [sxP.hMin, sxP.hMax];
  if (ppAway(pac, ts)) return [Math.min(pac.absT, pac.minN), pac.maxT];
  return [ppOcc(pac, ts) === 'nuit' ? pac.minN : pac.minJ, pac.maxT];
}
const sxWord = (v, L, met) => v < L[0] ? (met === 't' ? 'trop froid' : 'trop sec') : v > L[1] ? (met === 't' ? 'trop chaud' : 'trop humide') : 'bien';
const sxU = met => met === 't' ? ' °C' : ' %';
const sxV = (v, met) => fmt(v, met === 't' ? 1 : 0);

// courbe SVG : o = { n, s: [{ v, c, n, d }], lim: [[bas, haut], …], x: [[i, texte]], f(i), now, gap, u, met, al }
function sxLine(o) {
  const W = SX_W, H = 180, L = 32, R = 8, T = 12, B = 24, id = 'sxg' + sx.uid++, n = o.n;
  const all = o.s.flatMap(s => s.v).concat((o.lim || []).flat()).filter(v => v != null && v === v); if (!all.length) return sxMsg('Pas encore de mesures.');
  const st = niceStep((Math.max(...all) - Math.min(...all) + 1) / 5), lo = Math.floor(Math.min(...all) / st) * st, hi = Math.ceil(Math.max(...all) / st) * st;
  const X = i => L + i / (n - 1) * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B), p = (x, y) => x.toFixed(1) + ' ' + y.toFixed(1);
  let g = '';
  if (o.lim) g += `<path fill="var(--okz)" d="M${o.lim.map((l, i) => p(X(i), Y(l[1]))).join('L')}L${o.lim.map((l, i) => p(X(i), Y(l[0]))).reverse().join('L')}Z"/>`;
  for (let v = lo; v <= hi + 1e-6; v += st) g += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--grid)"/><text x="${L - 6}" y="${Y(v) + 4}" text-anchor="end">${fmt(v, st < 1 ? 1 : 0)}${o.met === 't' ? '°' : ''}</text>`;
  for (const [i, t] of o.x) g += `<text x="${X(i)}" y="${H - 6}" text-anchor="middle">${t}</text>`;
  if (o.gap) g += `<g stroke="var(--pre)" stroke-opacity=".3" stroke-width="${((W - L - R) / n * 1.05).toFixed(2)}">${o.gap[0].map((v, i) => v != null && o.gap[1][i] != null ? `<line x1="${X(i).toFixed(1)}" x2="${X(i).toFixed(1)}" y1="${Y(v).toFixed(1)}" y2="${Y(o.gap[1][i]).toFixed(1)}"/>` : '').join('')}</g>`;
  if (o.now != null) g += `<line x1="${X(o.now)}" x2="${X(o.now)}" y1="${T}" y2="${H - B}" stroke="var(--mut)" stroke-dasharray="2 3"/>`;
  for (const s of o.s) { let d = '', on = 0; s.v.forEach((v, i) => { if (v == null || v !== v) { on = 0; return; } d += (on ? 'L' : 'M') + p(X(i), Y(v)); on = 1; }); g += `<path d="${d}" fill="none" stroke="var(--${s.c})" stroke-width="2.2" stroke-linejoin="round"${s.d ? ' stroke-dasharray="6 4"' : ''}/>`; }
  sx.reg[id] = { n, a: L, b: W - R, t: i => `${o.f(i)} : ${o.s.filter(s => s.v[i] != null && s.v[i] === s.v[i]).map(s => `${s.n} <b>${sxV(s.v[i], o.met)}${sxU(o.met)}</b>`).join(', ') || 'pas de mesure'}` };
  return sxSvg(id, H, o.al, g, T, H - B, 'Touche la courbe pour lire une valeur.');
}
const sxSvg = (id, H, al, g, y1, y2, hint) => `<div class="sxRd" id="${id}r">${hint}</div><svg class="sxC" id="${id}" data-sxln viewBox="0 0 ${SX_W} ${H}" role="img" aria-label="${esc(al)}">${g}<line class="cu" y1="${y1}" y2="${y2}" stroke="var(--txt)" visibility="hidden"/></svg>`;

// ---------- Maison ----------
function sxNowHtml() {
  const met = sx.met, real = [...sensors.values()].filter(s => !s.virt), now = Date.now(), L = sxLim(now, met);
  if (!real.length) return sxCard('Maintenant', '<p class="sxVer">Aucune sonde</p><p class="sxSubt">Ajoute tes sondes Govee pour voir la maison.</p><button class="btn pri" data-sxgo="sondes">Ajouter une sonde</button>');
  const V = real.map(s => ({ s, v: met === 't' ? tc(s) : hc(s), old: isStale(s) })).sort((a, b) => dispName(a.s).localeCompare(dispName(b.s), 'fr')), ok = V.filter(x => x.v != null && !x.old);
  const g = {}; for (const x of ok) { const w = sxWord(x.v, L, met); if (w !== 'bien') (g[w] ||= []).push(dispName(x.s).toLowerCase()); }
  const ver = !ok.length ? 'Pas de mesure récente' : Object.keys(g).length ? Object.entries(g).map(([w, a]) => `${w[0].toUpperCase() + w.slice(1)} : ${esc(a.join(', '))}`).join('. ') : 'Tout va bien';
  const E = sensors.get('EXT'), out = E && E.t != null && !isStale(E) ? `Dehors ${fmt(tc(E))} °C, ${fmt(hc(E), 0)} %` : 'Météo extérieure indisponible';
  const col = x => x.old || x.v == null ? '#c9ccd1' : { bien: '#b4e6c2', 'trop froid': '#8fc0f5', 'trop sec': '#8fc0f5' }[sxWord(x.v, L, met)] || '#f5a884';
  let map = '';
  if (isDefaultPlan() && geo) {
    const seen = new Set(), pol = V.map(x => { const p = x.s.m.pos; if (!p) return ''; const k = roomAt(...toCm(p.x, p.y)); if (k < 0 || seen.has(k)) return ''; seen.add(k); return `<polygon points="${geo.rooms[k].pts.map(q => toImg(...q).map(v => (v * 1000).toFixed(1)).join()).join(' ')}" fill="${col(x)}" fill-opacity=".88"/>`; }).join('');
    map = `<div class="sxPl"><img src="${DEFAULT_PLAN}" alt="Plan de la maison"><svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">${pol}</svg>${V.filter(x => x.s.m.pos).map(x => `<button data-sxroom="${esc(x.s.id)}" class="${x.old ? 'old' : ''}" aria-label="${esc(dispName(x.s))}, ${sxV(x.v, met)}${sxU(met)}" style="left:${x.s.m.pos.x * 100}%;top:${x.s.m.pos.y * 100}%">${sxV(x.v, met)}${met === 't' ? '°' : ' %'}</button>`).join('')}</div>`;
  } else map = `<div class="pacKv">${V.map(x => `<div><b>${sxV(x.v, met)}${sxU(met)}</b><span>${esc(dispName(x.s))}</span></div>`).join('')}</div>`;
  return sxCard('Maintenant', `<div class="sxRow">${sxMet()}</div><p class="sxVer">${ver}</p><p class="sxSubt">${out}. Confort : ${sxV(L[0], met).replace(',0', '')} à ${sxV(L[1], met).replace(',0', '')}${sxU(met)}</p>${map}${sxLgd(met === 't' ? [['pcold', 'trop froid'], ['pok', 'bien'], ['pwarm', 'trop chaud']] : [['pcold', 'trop sec'], ['pok', 'bien'], ['pwarm', 'trop humide']])}`);
}
function sxPastHtml() {
  const R = bins ? sxList() : [], r = sxPick(R, sx.room); if (!r) return sxCard('Les jours passés', sxMsg(bins ? 'Pas encore de mesures.' : 'Lecture des mesures…'));
  const met = sx.met, X = met === 't' ? r.b.T : r.b.H, end = Math.floor(Date.now() / 3600e3) * 3600e3 + 3600e3, n = 168, a = end - n * 3600e3, v = [], lim = [], x = [];
  let bad = { lo: 0, hi: 0 }, c = 0;
  for (let i = 0; i < n; i++) {
    const t = a + i * 3600e3, k = kOf(t), q = []; for (let j = k; j < k + 4; j++) if (X[j] === X[j] && X[j] != null) q.push(X[j]);
    const m = q.length ? q.reduce((s, z) => s + z, 0) / q.length : null, l = sxLim(t + SX_SLOT, met); v.push(m); lim.push(l);
    if (m != null) { c++; if (m < l[0]) bad.lo++; else if (m > l[1]) bad.hi++; }
    if (new Date(t).getHours() === 12 && i > 5 && i < 163) x.push([i, new Date(t).toLocaleDateString('fr-FR', { weekday: 'short' }).replace('.', '')]);
  }
  const W = met === 't' ? ['trop froid', 'trop chaud'] : ['trop sec', 'trop humide'], L = [bad.lo ? `${bad.lo} h ${W[0]}` : '', bad.hi ? `${bad.hi} h ${W[1]}` : ''].filter(Boolean);
  return sxCard('Les jours passés', `<div class="sxRow">${sxRooms(R, r.id, 'sxroom')}${sxMet()}</div><p class="sxVer">${esc(r.name)} : ${!c ? 'aucune mesure' : L.join(', ') || 'toujours dans le confort'}</p><p class="sxSubt">Sur les 7 derniers jours</p>
    ${sxLine({ n, s: [{ v, c: 'mes', n: 'mesuré' }], lim, x, met, f: i => `${dayLbl(a + i * 3600e3)} ${new Date(a + i * 3600e3).getHours()} h`, al: `${r.name}, sept jours de mesures` })}${sxLgd([['mes', 'mesuré', 'l'], ['okz', 'confort']])}`);
}

// ---------- Chauffage ----------
const sxCur = () => sx.conf ?? pac.conf;
const sxKw = te => ppKw(pac, te);
const sxAvg = () => { const D = sx.d, t = D && D.week ? D.week : null; return t && t.wh ? (t.hc * pac.pHc + (t.wh - t.hc) * pac.pHp) / t.wh : (pac.pHp + pac.pHc) / 2; };
function sxConfTxt() {
  const D = sx.d, w = D && D.pac7, v = sxCur(), d = v - pac.conf, p = sxAvg(), k = w ? w.kw : sxKw(6), dk = d * BC_DEG * k;
  if (d) { const kwh = w ? Math.max(0, w.kwh + dk) : null; return `${kwh != null ? `≈ ${fmt(kwh, 0)} kWh, ${sxEur(kwh * p)} par jour<br>` : ''}<b>${sxSgn(d)}${sxEur(dk * p * 30)} par mois</b> par rapport à ${fmt(pac.conf)} °C`; }
  return w ? `PAC : ≈ ${fmt(w.kwh, 0)} kWh, ${sxEur(w.kwh * p)} par jour<br>en moyenne sur ${w.n} jour${w.n > 1 ? 's' : ''}` : 'Ton réglage actuel';
}
function sxPilTxt() {
  if (DEMO) return 'Démonstration'; if (!pac.pilot.on) return 'Pilotage arrêté';
  const S = pacSt.pilot || {}, t = (PAC_STATE[S.state] || PAC_STATE.off)[0]; return `Pilotage : ${t.toLowerCase()}`;
}
function sxConfHtml() {
  const L = pacSt.live, v = sxCur();
  return sxCard('Mon confort', `<div class="sxCf"><button class="sxBig" data-sxav="6" id="sxCv" aria-label="Température voulue, ouvrir la commande du thermostat">${fmt(v)} °C</button><span id="sxCt">${sxConfTxt()}</span></div>
    <input type="range" id="sxConf" min="18" max="22" step="0.5" value="${v}" aria-label="Température voulue"><div class="sxEnds"><span>18° économie</span><span>22° chaleur</span></div>
    <div class="sxRow" id="sxCa"${v === pac.conf ? ' hidden' : ''}><button class="btn pri" data-sxok>Appliquer</button><button class="btn" data-sxno>Annuler</button></div>
    <p class="small" style="margin:0">${L ? `Thermostat : ${fmt(L.tin)} °C, consigne ${fmt(L.sp)} °C, PAC ${L.heat ? 'en chauffe' : 'à l\'arrêt'}. ` : ''}${sxPilTxt()}. Estimation : 1 °C de plus demande environ ${fmt(BC_DEG * 60, 0)} min de chauffe par jour, d'après trois hivers.</p>`);
}
function sxPlanData() {
  const P = pacSt.plan; if (!P) return null;
  const F = pacFollowed(P), dev = pacPilotDev(), a = Math.floor(Date.now() / SX_SLOT) * SX_SLOT, S = Array.from({ length: 48 }, (_, i) => ({ ts: a + i * SX_SLOT, u: 0, n: 0 }));
  let h = 0, kwh = 0, eur = 0, lo = Infinity, hi = -Infinity; const bk = [];
  P.ts.forEach((t, m) => {
    const q = S[Math.floor((t - ANA_STEP / 2 - a) / SX_SLOT)]; if (!q) return; const u = F.S.u[m] || 0, te = P.C.te[m], e = u * 0.25 * sxKw(te);
    const sp = F === P.best ? ppClamp(P.best.spR[m], P.C.spBase[m], dev, P.C.low[m]) : P.C.spBase[m];
    q.u += u; q.n++; h += u * 0.25; kwh += e; eur += e * sxPrice(t); lo = Math.min(lo, sp); hi = Math.max(hi, sp); bk.push({ h: 0.25, on: u, te });
  });
  for (const q of S) q.u = q.n ? q.u / q.n : 0;
  return { S, h, kwh, eur, lo: Math.round(lo * 2) / 2, hi: Math.round(hi * 2) / 2, bk: bcBackup(bk, sxKw), adv: F === P.best };
}
function sxPlanHtml() {
  const D = sxPlanData(); if (!D) return sxCard('Chauffe à venir', sxMsg(esc(pacSt.planErr ? 'Pas de plan : ' + pacSt.planErr + '.' : pacSt.calcBusy || pacSt.planBusy || !pacSt.model ? 'Calcul en cours. Il faut aussi quelques jours de mesures Netatmo.' : 'Pas encore de plan.')));
  const W = SX_W, w = W / 48, B = 92, id = 'sxg' + sx.uid++; let g = '', s = null;
  for (let i = 0; i <= 48; i++) { const hc = i < 48 && pacIsHc(D.S[i].ts); if (hc && s == null) s = i; else if (!hc && s != null) { g += `<rect x="${s * w}" width="${(i - s) * w}" y="4" height="${B - 4}" fill="var(--panel2)"/>${i - s >= 12 ? `<text x="${(s + i) / 2 * w}" y="18" text-anchor="middle">heures creuses</text>` : ''}`; s = null; } }
  D.S.forEach((q, i) => { if (q.u > 0.01) g += `<rect x="${i * w + 1}" width="${w - 2}" y="${B - q.u * 64}" height="${q.u * 64}" rx="2" fill="var(--pre)"/>`; const d = new Date(q.ts); if (!d.getMinutes() && !(d.getHours() % 6) && i > 1 && i < 47) g += `<text x="${i * w}" y="109" text-anchor="middle">${d.getHours() ? d.getHours() + ' h' : 'minuit'}</text>`; });
  g += `<line x1="0" x2="${W}" y1="${B}" y2="${B}" stroke="var(--mut)"/>`;
  sx.reg[id] = { n: 48, a: w / 2, b: W - w / 2, t: i => `${hhmm(D.S[i].ts)} : chauffe <b>${Math.round(D.S[i].u * 100)} %</b>${pacIsHc(D.S[i].ts) ? ', heures creuses' : ''}` };
  return sxCard('Chauffe à venir', `<p class="sxVer">${fmt(D.h, 0)} h de chauffe ${D.h < 1.5 ? 'prévue' : 'prévues'}</p><p class="sxSubt">Prochaines 24 h, ≈ ${fmt(D.kwh, 0)} kWh et ${sxEur(D.eur)}. Consigne ${D.lo === D.hi ? `de ${fmt(D.lo)}` : `entre ${fmt(D.lo)} et ${fmt(D.hi)}`} °C${D.adv ? '' : ', planning Netatmo'}</p>${sxSvg(id, 114, 'Chauffe prévue, demi-heure par demi-heure', g, 4, B, 'Touche une barre pour lire une heure.')}${sxLgd([['pre', 'PAC en marche'], ['panel2', 'heures creuses']])}`);
}
function sxFcHtml() {
  const R = bins ? sxList() : [], r = sxPick(R, sx.fcRoom); if (!r) return sxCard('Prévu et mesuré', sxMsg('Pas encore de mesures.'));
  const day0 = startOfDay(Date.now()), a = startOfDay(day0 - 6.5 * 86400e3), n = Math.round((Math.floor(Date.now() / SX_SLOT) * SX_SLOT + 86400e3 - a) / SX_SLOT) + 1, now = Math.round((Date.now() - a) / SX_SLOT);
  const J = store.get(PAC_JOUR, []).slice(), P = bcForecast(J, r.id, a, n), M = Array.from({ length: n }, (_, i) => { const v = r.b.T[kOf(a + i * SX_SLOT)]; return i <= now && v != null && v === v ? v : null; });
  // après maintenant : le plan en cours, plus récent que le dernier instantané
  const Pl = pacSt.plan; if (Pl) { const T = pacFollowed(Pl).S.T[r.id]; if (T) for (let i = now + 1; i < n; i++) { const m = Math.round((a + i * SX_SLOT - Pl.ts[0]) / ANA_STEP); if (m >= 0 && m < T.length && T[m] === T[m]) P[i] = T[m]; } }
  let e = 0, c = 0; for (let i = 0; i <= now && i < n; i++) if (P[i] != null && M[i] != null) { e += Math.abs(P[i] - M[i]); c++; }
  const F = P.slice(now + 1).filter(v => v != null), x = []; for (let i = 0; i < n; i++) { const d = new Date(a + i * SX_SLOT); if (d.getHours() === 12 && !d.getMinutes() && i > 8 && i < n - 8) x.push([i, d.toLocaleDateString('fr-FR', { weekday: 'short' }).replace('.', '')]); }
  const ver = c > 24 ? `Erreur moyenne : ${fmt(e / c)} °C` : 'Pas encore assez de prévisions à comparer', sub = `${F.length ? `D'ici demain : ${fmt(Math.min(...F))} à ${fmt(Math.max(...F))} °C. ` : ''}Avant « maintenant », chaque prévision a été faite jusqu'à 24 h plus tôt. Un trou orange : appli pas ouverte ce jour-là.`;
  return sxCard('Prévu et mesuré', `<div class="sxRow">${sxRooms(R, r.id, 'sxfc')}</div><p class="sxVer">${ver}</p><p class="sxSubt">${sub}</p>${sxLine({ n, s: [{ v: P, c: 'pre', n: 'prévu', d: 1 }, { v: M, c: 'mes', n: 'mesuré' }], gap: [P, M], now: Math.min(now, n - 1), x, met: 't', f: i => `${dayLbl(a + i * SX_SLOT)} ${hhmm(a + i * SX_SLOT)}`, al: `${r.name}, prévu et mesuré sur une semaine` })}${sxLgd([['mes', 'mesuré', 'l'], ['pre', 'prévu', 'l d']])}`);
}

// ---------- données du bilan ----------
const sxRefNow = () => sx.ref && sx.ref.b ? sx.ref : BC_REF;
// repère des trois derniers hivers : historique Netatmo du téléphone et météo passée (Open-Meteo), une seule fois
async function sxRefBuild() {
  if (DEMO || sx.refBusy || !pacDb || !pac.impDone || !meteoCfg.on || (sx.ref && (sx.ref.b || Date.now() - sx.ref.at < 20 * 3600e3))) return;
  sx.refBusy = true;
  try {
    const rows = await pacRange(new Date(2023, 9, 31).getTime(), BC_CUT); let R = null, why = 'historique Netatmo trop court';
    if (rows.length > 90 * 48) {
      const W = new Map(), first = rows[0].ts;
      for (const y of [2023, 2024, 2025, 2026]) {
        const a = Math.max(first - 86400e3, new Date(y, 9, 31).getTime()), b = Math.min(BC_CUT - 3600e3, new Date(y + 1, 2, 31, 12).getTime()); if (b - a < 3 * 86400e3) continue;
        const q = new URLSearchParams({ latitude: meteoCfg.lat.toFixed(4), longitude: meteoCfg.lon.toFixed(4), hourly: 'temperature_2m,shortwave_radiation', start_date: bcYmd(a), end_date: bcYmd(b), timezone: 'auto', timeformat: 'unixtime' });
        const r = await fetchTimeout('https://historical-forecast-api.open-meteo.com/v1/forecast?' + q, 60000); if (!r.ok) throw new Error('météo passée, réponse ' + r.status);
        const H = (await r.json()).hourly || {}; for (const [k, v] of bcWeather((H.time || []).map(s => s * 1000), H.temperature_2m || [], H.shortwave_radiation || [])) W.set(k, v);
      }
      R = bcFit(bcDays(bcHeat(rows), W, 24)); why = 'trop peu de journées complètes';
    }
    sx.ref = R ? { ...R, at: Date.now() } : { at: Date.now() }; log(R ? `Bilan : repère fait sur ${R.n} jours d'hiver` : 'Bilan : ' + why);
  } catch (e) { sx.ref = { at: Date.now() }; log('Bilan : ' + (e.message || e)); }
  store.set(SX_REF, sx.ref); sx.refBusy = false; sx.dKey = ''; sx.key = {};
}
const sxDayOn = ymd => store.get(SX_PIL, {})[ymd] !== 0;       // jour piloté, sauf si l'appli a noté le contraire
function sxPilNote() {
  if (DEMO || !pacOn() || !pacPilotOk() || !pacSt.pilot) return; const k = bcYmd(Date.now()), L = store.get(SX_PIL, {}), v = pacPilotActive() ? 1 : 0; if (L[k] === 1 || L[k] === v) return;
  L[k] = v; for (const d of Object.keys(L)) if (bcTs(d) < Date.now() - 60 * 86400e3) delete L[d]; store.set(SX_PIL, L);
}
function sxData() {
  const last = pacSt.mem[pacSt.mem.length - 1], key = [Math.floor(Date.now() / 600e3), binsAt, pacSt.mem.length, last && last.ts, lkMem.length, sx.ref && sx.ref.at, pac.hcW, pac.absFrom, pac.absTo, pac.maxT, pac.pow && pac.pow.at, sxP.hMax].join('|');
  if (sx.dKey === key) return sx.d; if (!bins) return null; sx.dKey = key;
  const now = Date.now(), E = extB(), teAt = ts => { const k = kOf(ts); return E && k >= 0 && k < bins.n ? E.T[k] : NaN; }, D = sx.d = { at: now };
  const ts = Array.from({ length: bins.n }, (_, k) => tsOf(k)), W = E ? bcWeather(ts, E.T, E.G) : new Map(), today = bcYmd(now);
  const all = bcDays(bcHeat(pacSt.mem), W, 96).filter(d => d.d < today), R = sxRefNow();
  // gain : 30 derniers jours pilotés d'hiver, hors absences (maison vide : ce n'est pas le pilotage qui économise)
  const vide = d => { const x = ppAbs(pac), H = (pac.absHist || []).concat(x ? [x] : []); return H.some(h => h.a < d.ts + 86400e3 && h.b > d.ts); };
  const S = all.filter(d => d.ts >= BC_CUT && d.ts >= now - 31 * 86400e3 && bcCold(d.d) && sxDayOn(d.d));
  D.days = S.filter(d => !vide(d)); D.nVide = S.length - D.days.length; D.gain = bcGain(D.days, R, sxKw); D.wear = bcWear(D.gain);
  const w = all.filter(d => d.ts >= now - 8 * 86400e3 && !vide(d)); if (w.length) D.pac7 = { n: w.length, kwh: w.reduce((a, d) => a + d.on * sxKw(d.te), 0) / w.length, kw: w.reduce((a, d) => a + sxKw(d.te), 0) / w.length };
  // compteur : 7 dernières journées complètes
  const L = [...lkDays()].filter(([, o]) => o.dur >= LK_FULL).sort((a, b) => a[0] < b[0] ? -1 : 1), L7 = L.slice(-7), by = new Map();
  for (const r of pacSt.mem) if (r.on != null) { const k = bcYmd(r.ts), h = (r.sc || SX_SLOT) / 3600e3, te = teAt(r.ts + SX_SLOT / 2), q = by.get(k) || { kwh: 0, h: 0, L: [] }; q.h += h; q.kwh += r.on * h * sxKw(te); q.L.push({ h, on: r.on, te }); by.set(k, q); }
  if (L7.length) {
    D.lk = L7.map(([d, o]) => { const p = by.get(d); return { d, kwh: o.wh / 1000, pac: p && p.h >= 20 ? Math.min(p.kwh, o.wh / 1000) : null, eur: (o.hc * pac.pHc + (o.wh - o.hc) * pac.pHp) / 1000, max: o.max, rows: o.rows }; });
    D.week = { wh: L7.reduce((a, [, o]) => a + o.wh, 0), hc: L7.reduce((a, [, o]) => a + o.hc, 0) };
    D.base = bcBase(L7.flatMap(([, o]) => o.rows)); D.base0 = bcBase(L.slice(-35, -7).flatMap(([, o]) => o.rows));
    let top = null; for (const [, o] of L7) for (const r of o.rows) if (!top || r.w > top.w) top = r; D.top = top;
  }
  const y = by.get(bcYmd(now - 86400e3)); D.backup = y ? bcBackup(y.L, sxKw) : null;
  const ab = ppAbs(pac); D.empty = ab ? bcEmpty(ab, pacSt.mem, pac.absT, now) : null;
  return D;
}

// ---------- Bilan ----------
function sxGainHtml() {
  const D = sx.d, R = sxRefNow(), G = D && D.gain, p = sxAvg(); if (!pacOn()) return sxCard('Gain du pilotage', `${sxMsg('Relie le thermostat Netatmo pour comparer la chauffe à celle des hivers passés.')}<button class="btn" style="margin-top:8px" data-sxgo="chauffage">Relier Netatmo</button>`);
  const W = SX_W, H = 206, X = t => 34 + (clamp(t, -4, 18) + 4) / 22 * 298, Y = h => 8 + (16 - clamp(h, 0, 16)) / 16 * 166;
  const ln = [-4, 16.4].map(t => [t, R.lin[0] + R.lin[1] * t]);
  const svg = `<svg class="sxC" viewBox="0 0 ${W} ${H}" role="img" aria-label="Heures de chauffe par jour selon la température extérieure">${[0, 4, 8, 12, 16].map(h => `<line x1="34" x2="332" y1="${Y(h)}" y2="${Y(h)}" stroke="var(--grid)"/><text x="28" y="${Y(h) + 4}" text-anchor="end">${h} h</text>`).join('')}${[0, 5, 10, 15].map(t => `<text x="${X(t)}" y="194" text-anchor="middle">${t} °C</text>`).join('')}${R.pts.map(q => `<circle cx="${X(q[0]).toFixed(1)}" cy="${Y(q[1]).toFixed(1)}" r="2.6" fill="var(--oth)"/>`).join('')}<line x1="${X(ln[0][0])}" y1="${Y(ln[0][1])}" x2="${X(ln[1][0])}" y2="${Y(Math.max(0, ln[1][1]))}" stroke="var(--txt)" stroke-width="2"/>${(D && D.days || []).map(d => `<circle cx="${X(d.te).toFixed(1)}" cy="${Y(bcPt(R, d)).toFixed(1)}" r="5.5" fill="var(--mes)" stroke="var(--panel)" stroke-width="2"><title>${dayLbl(d.ts)} : ${fmt(d.on)} h</title></circle>`).join('')}</svg>`;
  let ver = 'Pas encore de journée à comparer', sub = 'Il faut au moins une journée complète, avec pilotage et maison habitée.', more = '';
  if (G) {
    const e = Math.abs(G.d), rg = `entre ${fmtS(G.d - G.m)} et ${fmtS(G.d + G.m)} kWh`;
    ver = !G.sure ? 'Gain pas encore prouvé' : G.d < 0 ? `${fmt(e, 0)} kWh économisés, soit ${sxEur(e * p)}` : `${fmt(e, 0)} kWh de plus, soit ${sxEur(e * p)}`;
    sub = `${G.n} jour${G.n > 1 ? 's' : ''} : ${fmt(G.real, 0)} kWh au lieu de ${fmt(G.exp, 0)} attendus. Écart ${fmtS(G.d)} kWh, ${rg} avec la marge d'erreur.`;
    if (G.dT === G.dT && Math.abs(G.dT) >= 0.2) more = `<p class="small" style="margin:8px 0 0">Maison plus ${G.dT > 0 ? 'chaude' : 'fraîche'} de ${fmt(Math.abs(G.dT))} °C qu'aux hivers passés : cela compte pour environ ${fmtS(G.warm)} kWh.</p>`;
  }
  return sxCard('Gain du pilotage', `<p class="sxVer">${ver}</p><p class="sxSubt">${sub}</p>${svg}${sxLgd([...(R.pts.length ? [['oth', 'hivers passés', 'o']] : []), ['mes', 'avec pilotage', 'o'], ['txt', 'd\'habitude', 'l']])}${more}<p class="small" style="margin:8px 0 0">Un point par jour : heures de chauffe selon le froid, effet du soleil et de la veille retiré. Sous la ligne, on économise. kWh de la PAC estimés d'après le temps de chauffe${D && D.nVide ? `, ${D.nVide} jour${D.nVide > 1 ? 's' : ''} d'absence mis de côté` : ''}.${R.pts.length || DEMO ? '' : ' Les points des hivers passés arrivent dès que la météo passée est lue.'}</p>`);
}
const fmtS = v => sxSgn(Math.round(v)) + fmt(Math.abs(v), 0);
function sxConsoHtml() {
  const D = sx.d, L = D && D.lk; if (!L) return sxCard('Consommation', lkOn() ? sxMsg('Pas encore de journée complète du compteur Linky.') : `${sxMsg('Relie le compteur Linky pour voir la consommation de chaque jour.')}<button class="btn" style="margin-top:8px" data-sxgo="elec">Relier le compteur</button>`);
  const n = L.length, m = Math.max(...L.map(x => x.kwh)), s = k => L.reduce((a, x) => a + x[k], 0) / n, hasP = L.some(x => x.pac != null);
  return sxCard('Consommation', `<p class="sxVer">${fmt(s('kwh'), 0)} kWh par jour</p><p class="sxSubt">Environ ${sxEur(s('eur'))} par jour hors abonnement, sur ${n} jour${n > 1 ? 's' : ''}</p><div class="sxHb">${L.map(x => `<span>${lkFr(x.d, { weekday: 'short', day: 'numeric' })}</span><div>${x.pac != null ? `<i style="width:${x.pac / m * 100}%;background:var(--mes);border-radius:0"></i>` : ''}<i style="width:${(x.kwh - (x.pac || 0)) / m * 100}%;background:var(--oth)"></i></div><span>${fmt(x.kwh, 0)} kWh</span>`).join('')}</div>${sxLgd([...(hasP ? [['mes', 'PAC (estimée)']] : []), ['oth', hasP ? 'reste de la maison' : 'toute la maison']])}`);
}
// alertes : seulement quand il y a un problème. [clé, gravité, titre, détail]
function sxAlerts() {
  const D = sx.d, out = []; if (!D) return out; const p = sxAvg(), B = D.backup, P = sxPlanData(), nx = P ? P.bk : { kwh: 0 };
  if ((B && B.kwh >= 2) || nx.kwh >= 2) out.push(['appoint', 'w', 'Appoint électrique de la PAC', `${B && B.kwh >= 2 ? `Sans doute en marche hier pendant ${fmt(B.h, 0)} h : ≈ ${fmt(B.kwh, 0)} kWh, ${sxEur(B.kwh * p)}. ` : ''}${nx.kwh >= 2 ? `Probable d'ici demain : ≈ ${fmt(nx.kwh, 0)} kWh. ` : ''}Estimation d'après le froid.`]);
  if (D.top && D.top.w >= sxP.kva * 900) out.push(['pointe', D.top.w >= sxP.kva * 1000 ? 'b' : 'w', `Pointe de puissance : ${fmt(D.top.w / 1000)} kW`, `${dayLbl(D.top.ts)} à ${hhmm(D.top.ts)}, pour un abonnement de ${fmt(sxP.kva, 0)} kVA (à vérifier dans Réglages › Chauffage). Moyenne sur une demi-heure : l'instant peut être plus haut.`]);
  if (D.wear && D.wear.bad) out.push(['usure', 'w', `La PAC tourne ${fmt(D.wear.p * 100, 0)} % de plus que d'habitude`, `À froid et à température égaux, sur ${D.gain.n} jours. Si cela dure, fais vérifier la PAC (filtre, fluide, circulation d'eau).`]);
  if (D.empty && D.empty.bad) out.push(['absence', 'b', 'Maison vide, mais chauffée', `${fmt(D.empty.t)} °C au thermostat pour ${fmt(pac.absT)} °C demandés, et ${fmt(D.empty.on, 0)} h de chauffe en 24 h.`]);
  return out;
}
function sxHealth() {
  const bad = [], real = [...sensors.values()].filter(s => !s.virt), st = real.filter(isStale), ba = real.filter(s => s.b != null && s.b <= alerts.battery), now = Date.now(), nm = a => esc(a.map(dispName).join(', '));
  if (!real.length) bad.push('aucune sonde'); if (st.length) bad.push(`sonde muette : ${nm(st)}`); if (ba.length) bad.push(`pile faible : ${nm(ba)}`);
  if (pacOn() && !DEMO) {
    if (pacSt.err) bad.push('Netatmo : ' + esc(pacSt.err)); else if (pacSt.live && now - pacSt.live.ts > 3 * 3600e3) bad.push('Netatmo muet ' + ageStr(pacSt.live.ts).replace('il y a', 'depuis'));
    if (pacSt.planErr) bad.push('plan de chauffe : ' + esc(pacSt.planErr)); const S = pacSt.pilot && pacSt.pilot.state; if (pac.pilot.on && (S === 'panne' || S === 'perime')) bad.push('pilotage : ' + PAC_STATE[S][0].toLowerCase());
    if (pac.pilot.on && !settings.bg) bad.push('enregistrement en arrière-plan arrêté');
  }
  if (lkOn() && !DEMO) { const L = lkMem[lkMem.length - 1]; if (lkCred.bad) bad.push('code Linky refusé'); else if (L && now - L.ts > 4 * 86400e3) bad.push('Linky : rien depuis ' + Math.floor((now - L.ts) / 86400e3) + ' jours'); }
  return bad;
}
function sxWatchHtml() {
  const D = sx.d || {}, A = [], row = (c, t, s, go) => A.push(`<div class="sxAl ${c}"${go ? ` data-sxgo="${go}"` : ''}><i></i><div>${t}<small>${s}</small></div></div>`);
  for (const [, g, t, s] of sxAlerts()) row(g, `<b>${t}</b>`, s);
  const R = bins ? rooms() : [], a = Date.now() - 7 * 86400e3, part = (X, f) => { let n = 0, c = 0; for (let k = Math.max(0, kOf(a)); k < bins.n; k++) if (X[k] === X[k]) { n++; if (f(X[k])) c++; } return n ? [c / n, c / 4, n / 4] : [0, 0, 0]; };
  const bed = R.find(r => /chambre\s*1\b/i.test(r.name)) || R.find(r => /^chambre/.test(r.rid || ''));
  if (bed) {
    const h = hc(bed.s), t = tc(bed.s), q = part(bed.b.H, v => v > sxP.hMax), E = sensors.get('EXT'), i = t != null && h != null ? absHum(t, h) : NaN, o = E && E.t != null && !isStale(E) ? absHum(tc(E), hc(E)) : NaN, wet = h > sxP.hMax;
    row(wet ? 'w' : '', `${esc(bed.name)} : ${fmt(h, 0)} % d'humidité`, `${wet ? (o < i - 1 ? `Aère 10 minutes : l'air dehors contient moins d'eau (${fmt(o, 0)} g/m³ contre ${fmt(i, 0)}). ` : 'Aérer maintenant n\'assécherait pas la pièce. ') : ''}Au-dessus de ${sxP.hMax} % pendant ${fmt(q[1], 0)} h sur ${fmt(q[2], 0)} h.`);
  }
  if (R.length) {
    const H = R.map(r => ({ r, q: part(r.b.T, v => v > pac.maxT) })).sort((x, y) => y.q[1] - x.q[1])[0], hot = R.filter(r => tc(r.s) > pac.maxT && !isStale(r.s)).map(r => r.name);
    row(hot.length ? 'w' : '', hot.length ? `Surchauffe : ${esc(hot.join(', ').toLowerCase())}` : 'Pas de surchauffe en ce moment', H.q[1] >= 1 ? `${esc(H.r.name)} au-dessus de ${fmt(pac.maxT, 0)} °C pendant ${fmt(H.q[1], 0)} h en 7 jours.` : `Aucune pièce au-dessus de ${fmt(pac.maxT, 0)} °C en 7 jours.`);
  }
  const S = sxHealth(); row(S.length ? 'w' : '', S.length ? 'Système à vérifier' : 'Système en bon état', S.length ? S.join('. ').replace(/^./, c => c.toUpperCase()) + '.' : 'Sondes, piles, Netatmo, Linky et calcul du plan.');
  if (D.base === D.base && D.base != null) { const r = D.base0 > 0 ? D.base / D.base0 - 1 : 0, up = r > 0.25 && D.base - D.base0 > 60; row(up ? 'w' : '', `Consommation de fond : ${fmt(D.base / 1000)} kW`, `${fmt(D.base * 0.024, 0)} kWh par jour. ${!(D.base0 > 0) ? 'Pas encore de comparaison.' : up ? `${fmt(r * 100, 0)} % de plus que les semaines d'avant : un appareil est resté allumé ?` : r < -0.25 ? 'Moins que les semaines d\'avant.' : 'Comme les semaines d\'avant.'}`); }
  if (D.week) row('n', `${fmt(D.week.hc / D.week.wh * 100, 0)} % en heures creuses`, `Sur ${D.lk.length} jour${D.lk.length > 1 ? 's' : ''}, toute la maison.`);
  return sxCard('À surveiller', A.join('') || sxMsg('Pas encore de mesures.'));
}

// ---------- alertes : pastille, bandeau et notification ----------
function sxNotify() {
  const A = sxAlerts(), b = $('#tabbar [data-tab="sxBilan"]'), u = b.querySelector('u'); if (A.length && !u) b.insertAdjacentHTML('beforeend', '<u aria-label="alerte"></u>'); else if (!A.length && u) u.remove();
  if (!BG || !BG.notifyUser || !alerts.on) return;
  const N = store.get(SX_NOTIF, {}), now = Date.now(); let ch = false;
  // l'absence est aussi surveillée appli fermée par PacPilot.java ; ici, une notification par sujet, tous les 3 jours au plus
  for (const [k, , t, s] of A) if (k !== 'absence' && !(now - (N[k] || 0) < 3 * 86400e3)) { N[k] = now; ch = true; BG.notifyUser({ key: k, title: t, text: s }).catch(() => {}); }
  if (ch) store.set(SX_NOTIF, N);
}
const sxBanner = () => sxAlerts().map(([, g, t]) => `<button class="alrt sxBan full${g === 'b' ? ' bad' : ''}" data-tabgo="sxBilan">${ic('warn')}<span><b>${esc(t)}</b><br><small>Voir le Bilan</small></span></button>`).join('');

// ---------- affichage ----------
let sxCalcAt = 0;
function sxRender() {
  if (Date.now() - sxCalcAt > 15e3 || !sx.d) {           // les calculs servent aussi aux notifications, quel que soit l'onglet
    sxCalcAt = Date.now(); if (!bins && !binsBusy && typeof loadBins === 'function' && sensors.size) loadBins();
    sxPilNote(); sxRefBuild(); const o = sx.dKey; if (pacSt.ready) { sxData(); if (o !== sx.dKey) sxNotify(); }
  }
  if (!uiNew() || !SX_TABS.includes(curTab)) return;
  const root = $(VIEWS[curTab] + ' .sxg'), live = curTab === 'sxMaison' ? [...sensors.values()].map(s => [s.t, s.h && Math.round(s.h), isStale(s)]).join() : '', L = pacSt.live, P = pacSt.plan;
  const key = [Math.floor(Date.now() / 60e3), live, sx.met, sx.room, sx.fcRoom, sx.dKey, binsAt, !!geo, L && L.ts, P && P.at, pacSt.planErr, pacSt.calcBusy, pacSt.pilot && pacSt.pilot.state, pac.pilot.on, pac.conf, pac.minJ, pac.minN, pac.maxT, sxP.hMin, sxP.hMax, sxP.kva, pac.pHp, pac.pHc, lkOn()].join('|');
  if (key === sx.key[curTab]) return;
  if (sx.hold > Date.now() && root.firstChild && sx.holdTab === curTab) return;         // lecture ou réglage en cours
  sx.key[curTab] = key; sx.reg = {};
  root.innerHTML = curTab === 'sxMaison' ? sxBanner() + sxNowHtml() + sxPastHtml() : curTab === 'sxChauf' ? (pacOn() ? sxConfHtml() + sxPlanHtml() + sxFcHtml() : sxCard('Relier le thermostat Netatmo', `${sxMsg('L\'appli lit la consigne et le temps de chauffe de la PAC, puis calcule les heures de chauffe.')}<button class="btn pri" style="margin-top:8px" data-sxgo="chauffage">Relier Netatmo</button>`)) : sxGainHtml() + sxConsoHtml() + sxWatchHtml();
}
const sxRedraw = () => { sx.hold = 0; sx.key = {}; sxRender(); };
// le curseur règle tout le confort ensemble : matin 0,5 °C plus bas, minimum 1 °C plus bas, nuit jamais au-dessus
function sxSetConf(v) {
  pac.nuit0 ??= [pac.minN, pac.chN];
  Object.assign(pac, { conf: v, confM: v - 0.5, minJ: v - 1, minN: Math.min(pac.nuit0[0], v - 1), chN: Math.min(pac.nuit0[1], v - 1), maxT: Math.max(pac.maxT, v + 1) });
  savePac(); pacSt.planAt = 0; pacSt.key = ''; renderPacSettings(); pacPilotPush(); toast(`Confort réglé à ${fmt(v)} °C : le plan de chauffe est recalculé`);
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-sxmet],[data-sxroom],[data-sxfc],[data-sxgo],[data-sxav],[data-sxok],[data-sxno],[data-tabgo],#sxGear,#sxBack,#rgUi'); if (!t) return; const d = t.dataset;
  if (t.id === 'sxGear') { openRub(null); goTab('reglages'); }
  else if (t.id === 'sxBack') { if (curTab === 'reglages') { if (curRub) openRub(null); else goTab(sx.home); } else { goTab('reglages'); openRub('avance'); } }
  else if (t.id === 'rgUi') { settings.ui = uiNew() ? 'ancienne' : 'simple'; saveSettings(); openRub(null); sxApply(); }
  else if (d.sxmet) { sx.met = d.sxmet; sxRedraw(); } else if (d.sxroom) { sx.room = d.sxroom; sxRedraw(); } else if (d.sxfc) { sx.fcRoom = d.sxfc; sxRedraw(); }
  else if (d.sxgo) { goTab('reglages'); openRub(d.sxgo); } else if (d.sxav) SX_AV[+d.sxav][2](); else if (d.tabgo) goTab(d.tabgo);
  else if ('sxok' in d) { const v = sxCur(); sx.conf = null; sxSetConf(v); sxRedraw(); } else { sx.conf = null; sxRedraw(); }
});
document.addEventListener('input', e => {
  if (e.target.id !== 'sxConf') return; sx.conf = +e.target.value; sx.hold = Date.now() + 15e3; sx.holdTab = curTab; if (sx.conf === pac.conf) sx.conf = null;
  $('#sxCv').textContent = fmt(sxCur()) + ' °C'; $('#sxCt').innerHTML = sxConfTxt(); $('#sxCa').hidden = sx.conf == null;
});
document.addEventListener('change', e => { const k = e.target.dataset && e.target.dataset.sxset; if (!k || !(+e.target.value > 0)) return; sxP[k] = +e.target.value; saveSettings(); sx.dKey = ''; });
{ const rd = e => {
    const s = e.target.closest && e.target.closest('svg[data-sxln]'), g = s && sx.reg[s.id]; if (!g) return;
    const b = s.getBoundingClientRect(), i = clamp(Math.round(((e.clientX - b.left) / b.width * SX_W - g.a) / (g.b - g.a) * (g.n - 1)), 0, g.n - 1), x = g.a + i / (g.n - 1) * (g.b - g.a), c = s.querySelector('.cu');
    c.setAttribute('x1', x); c.setAttribute('x2', x); c.setAttribute('visibility', 'visible'); $('#' + s.id + 'r').innerHTML = g.t(i); sx.hold = Date.now() + 15e3; sx.holdTab = curTab;
  }; document.addEventListener('pointerdown', rd); document.addEventListener('pointermove', rd); }
