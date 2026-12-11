'use strict';
// ---------- Phase 5 : rapport de la semaine (écran + PDF) ----------
// Synthèse des 7 derniers jours comparés aux 7 précédents, mini-carte, courbe de la semaine,
// tableau par pièce. Le PDF est écrit directement (A4, Helvetica, images JPEG), sans bibliothèque.

function reportData() {
  const now = Date.now(), a = now - 7 * 86400e3, p0 = now - 14 * 86400e3, R = rooms(), E = extB(), HM = houseMean(), P = perf(), ev = detectEvents().filter(e => e.ts >= a);
  const rows = R.map(r => {
    const s = statRange(r.b.T, a, now), sp = statRange(r.b.T, p0, a), h = statRange(r.b.H, a, now), cs = comfortStats(r, 7);
    let h70 = 0; for (let k = Math.max(0, kOf(a)); k < bins.n; k++) if (r.b.H[k] > 70) h70++;
    const tau = (P.rooms.find(x => x.r.id === r.id) || {}).tau;
    return { r, s, sp, h, cs, h70: h70 * BH, tau };
  });
  const days = P.days.filter(d => d.d >= startOfDay(a) && !d.partial), daysP = P.days.filter(d => d.d >= startOfDay(p0) && d.d < startOfDay(a));
  const sum = (ds, f) => ds.reduce((x, d) => x + (d[f] === d[f] ? d[f] : 0), 0);
  return {
    a, now, rows, ev,
    house: statRange(HM, a, now).mean, houseP: statRange(HM, p0, a).mean,
    ext: E ? statRange(E.T, a, now) : null, extP: E ? statRange(E.T, p0, a).mean : NaN,
    dju: sum(days, 'dju'), djuP: sum(daysP, 'dju'), heat: days.length ? sum(days, 'heat') / days.length : NaN, heatP: daysP.length ? sum(daysP, 'heat') / daysP.length : NaN,
    H: P.H
  };
}
const sgn = v => (v >= 0 ? '+' : '−') + fmt(Math.abs(v));
function reportLines(D) {
  const L = [], ok = D.rows.filter(x => x.s.n);
  if (D.house === D.house) L.push(`Température moyenne de la maison : ${fmt(D.house)} °C` + (D.houseP === D.houseP ? ` (${sgn(D.house - D.houseP)} °C par rapport à la semaine précédente).` : '.'));
  if (D.ext && D.ext.n) L.push(`Dehors : ${fmt(D.ext.mean)} °C en moyenne (de ${fmt(D.ext.min)} à ${fmt(D.ext.max)} °C), ${fmt(D.dju, 0)} degrés-jours` + (D.djuP ? ` contre ${fmt(D.djuP, 0)} la semaine précédente.` : '.'));
  if (D.heat === D.heat) L.push(`Montées en température détectées (chauffe) : ${fmt(D.heat)} h par jour en moyenne` + (D.heatP === D.heatP ? ` (${fmt(D.heatP)} h la semaine précédente).` : '.'));
  if (ok.length > 1) {
    const hot = ok.reduce((x, y) => y.s.mean > x.s.mean ? y : x), cold = ok.reduce((x, y) => y.s.mean < x.s.mean ? y : x);
    L.push(`Pièce la plus chaude : ${hot.r.name} (${fmt(hot.s.mean)} °C) ; la plus froide : ${cold.r.name} (${fmt(cold.s.mean)} °C).`);
    const sc = ok.filter(x => x.cs.score != null), best = sc.reduce((x, y) => y.cs.score > x.cs.score ? y : x, sc[0]), worst = sc.reduce((x, y) => y.cs.score < x.cs.score ? y : x, sc[0]);
    if (best && worst && best !== worst) L.push(`Confort : ${best.r.name} ${best.cs.score} %, ${worst.r.name} ${worst.cs.score} % du temps dans la zone visée.`);
  }
  const wet = ok.filter(x => x.h70 >= 1).sort((x, y) => y.h70 - x.h70);
  L.push(wet.length ? `Humidité au-dessus de 70 % : ${wet.map(x => `${x.r.name} ${fmt(x.h70, 0)} h`).join(', ')}. Aérez après les douches et la cuisine.` : 'Humidité : jamais au-dessus de 70 %, pas de risque de moisissure.');
  const cnt = k => D.ev.filter(e => e.kind === k).length;
  const pl = (n, one, many) => `${n} ${n > 1 ? many : one}`;
  L.push(`Événements : ${pl(cnt('fen'), 'chute rapide (fenêtre ouverte ?)', 'chutes rapides (fenêtres ouvertes ?)')}, ${pl(cnt('hum'), "pic d'humidité", "pics d'humidité")}, ${pl(cnt('chf'), 'montée de chauffe', 'montées de chauffe')}, ${pl(cnt('sol'), 'apport solaire', 'apports solaires')}.`);
  if (D.H === D.H) L.push(`Déperditions estimées de la maison : ${fmt(D.H, 0)} W/°C.`);
  return L;
}
function weekChart(W = 900, H = 300) {
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const c = cv.getContext('2d'), now = Date.now(), t0 = now - 7 * 86400e3, pad = { l: 44, r: 10, t: 10, b: 26 };
  c.fillStyle = '#ffffff'; c.fillRect(0, 0, W, H);
  const series = rooms().map(r => ({ col: r.color, X: r.b.T, dash: [] }));
  const E = extB(); if (E) series.push({ col: '#6b7785', X: E.T, dash: [8, 5] });
  let lo = Infinity, hi = -Infinity;
  for (const s of series) for (let k = Math.max(0, kOf(t0)); k < bins.n; k++) { const v = s.X[k]; if (v === v) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }
  if (!isFinite(lo)) return cv;
  const st = niceStep((hi - lo) / 5), y0 = Math.floor(lo / st) * st, y1 = Math.ceil(hi / st) * st;
  const X = t => pad.l + (t - t0) / (now - t0) * (W - pad.l - pad.r), Y = v => pad.t + (1 - (v - y0) / (y1 - y0)) * (H - pad.t - pad.b);
  c.font = '14px Helvetica,Arial,sans-serif'; c.fillStyle = '#555'; c.strokeStyle = '#e3e6ea'; c.lineWidth = 1;
  c.textAlign = 'right'; for (let v = y0; v <= y1 + 1e-9; v += st) { c.beginPath(); c.moveTo(pad.l, Y(v)); c.lineTo(W - pad.r, Y(v)); c.stroke(); c.fillText(fmt(v, st < 1 ? 1 : 0) + '°', pad.l - 6, Y(v) + 5); }
  c.textAlign = 'center'; for (let d = startOfDay(t0) + 86400e3; d < now; d += 86400e3) { c.beginPath(); c.moveTo(X(d), pad.t); c.lineTo(X(d), H - pad.b); c.stroke(); c.fillText(new Date(d).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric' }), X(d + 43200e3), H - 8); }
  c.lineWidth = 2.5;
  for (const s of series) {
    c.strokeStyle = s.col; c.setLineDash(s.dash); c.beginPath(); let on = false;
    for (let k = Math.max(0, kOf(t0)); k < bins.n; k++) { const v = s.X[k]; if (v !== v) { on = false; continue; } on ? c.lineTo(X(tsOf(k)), Y(v)) : c.moveTo(X(tsOf(k)), Y(v)); on = true; }
    c.stroke();
  }
  c.setLineDash([]); return cv;
}
const rep = { D: null, map: null, chart: null };
function openReport() {
  if (!bins) { loadBins(true); toast('Lecture de l\'historique… réessayez dans un instant'); return; }
  let dlg = $('#dlgRep');
  if (!dlg) {
    document.body.insertAdjacentHTML('beforeend', `<dialog id="dlgRep" style="width:min(96vw,760px)"><h3>Rapport de la semaine</h3><div id="repBody"></div>
      <div class="actions"><button class="btn" id="repPdf">📄 Partager en PDF</button><button class="btn pri" id="repClose">Fermer</button></div></dialog>`);
    dlg = $('#dlgRep');
    $('#repClose').onclick = () => dlg.close();
    $('#repPdf').onclick = () => sharePdf().catch(e => toast('PDF impossible : ' + (e.message || e)));
  }
  const D = rep.D = reportData(), L = reportLines(D);
  rep.map = typeof miniMap === 'function' ? miniMap(900) : null;
  rep.chart = weekChart();
  const per = `du ${dayLbl(D.a)} au ${dayLbl(D.now)}`;
  $('#repBody').innerHTML = `<p class="small" style="margin-top:0">${esc(per)}</p><ul class="repList">${L.map(l => `<li>${esc(l)}</li>`).join('')}</ul>
    ${rep.map ? `<img src="${rep.map}" alt="Carte de chaleur" style="width:100%;border-radius:10px;margin:6px 0">` : ''}
    <img src="${rep.chart.toDataURL('image/png')}" alt="Courbe de la semaine" style="width:100%;border-radius:10px;margin:6px 0;background:#fff">
    <div class="tblwrap"><table><tr><th style="text-align:left">Pièce</th><th>Moy.</th><th>Min</th><th>Max</th><th>vs sem. préc.</th><th>HR moy.</th><th>Confort</th><th>HR &gt; 70 %</th></tr>
    ${D.rows.map(x => `<tr><td style="text-align:left">${dot(x.r.color)}${esc(x.r.name)}</td><td>${fmt(x.s.mean)}</td><td>${fmt(x.s.min)}</td><td>${fmt(x.s.max)}</td><td>${x.sp.n ? sgn(x.s.mean - x.sp.mean) : '—'}</td><td>${fmt(x.h.mean, 0)} %</td><td>${x.cs.score ?? '—'} %</td><td>${fmt(x.h70, 0)} h</td></tr>`).join('')}</table></div>`;
  dlg.showModal();
}

// ----- PDF minimal -----
const WIN = { '€': 128, '‚': 130, '„': 132, '…': 133, '‰': 137, '‹': 139, 'Œ': 140, '‘': 145, '’': 146, '“': 147, '”': 148, '•': 149, '–': 150, '—': 151, '›': 155, 'œ': 156, 'Ÿ': 159 };
function winBytes(str) {
  const out = [];
  for (const ch of str.replace(/→/g, '->').replace(/−/g, '-').replace(/[≈]/g, '~').replace(/ᵉ/g, 'e').replace(/[  ]/g, ' ')) {
    const c = ch.codePointAt(0);
    out.push(WIN[ch] ?? (c < 256 ? c : 63));
  }
  return out;
}
const pdfEsc = bytes => bytes.map(b => b === 40 || b === 41 || b === 92 ? '\\' + String.fromCharCode(b) : String.fromCharCode(b)).join('');
function makePdf() {
  const pages = [], images = []; let ops = null, y = 0;
  const PW = 595, PH = 842, M = 42;
  const newPage = () => { ops = []; pages.push(ops); y = M; };
  const ensure = h => { if (y + h > PH - M) newPage(); };
  const rgb = hex => { const n = parseInt((hex || '#000000').slice(1, 7), 16); return [(n >> 16) / 255, (n >> 8 & 255) / 255, (n & 255) / 255].map(v => v.toFixed(3)).join(' '); };
  const text = (x, yy, size, str, bold, col) => ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${rgb(col)} rg ${x.toFixed(1)} ${(PH - yy).toFixed(1)} Td (${pdfEsc(winBytes(String(str)))}) Tj ET`);
  const para = (str, size = 10, bold = false, col = '#222222', indent = 0) => {
    const maxc = Math.floor((PW - 2 * M - indent) / (size * 0.5)), words = str.split(' '); let line = '';
    const flush = () => { ensure(size * 1.4); text(M + indent, y + size, size, line, bold, col); y += size * 1.4; line = ''; };
    for (const w of words) { if ((line + ' ' + w).trim().length > maxc && line) flush(); line = (line ? line + ' ' : '') + w; }
    if (line) flush();
  };
  const image = (cv, wPt) => {
    const url = cv.toDataURL('image/jpeg', 0.85), bin = atob(url.split(',')[1]), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const hPt = wPt * cv.height / cv.width; ensure(hPt + 6);
    images.push({ bytes, w: cv.width, h: cv.height });
    ops.push(`q ${wPt.toFixed(1)} 0 0 ${hPt.toFixed(1)} ${M} ${(PH - y - hPt).toFixed(1)} cm /Im${images.length} Do Q`); y += hPt + 8;
  };
  const dotAt = (x, yy, col) => ops.push(`${rgb(col)} rg ${x} ${(PH - yy).toFixed(1)} 6 6 re f`);
  const hline = () => { ops.push(`0.85 0.87 0.9 RG 0.5 w ${M} ${(PH - y).toFixed(1)} m ${PW - M} ${(PH - y).toFixed(1)} l S`); };
  // contenu
  const D = rep.D;
  newPage();
  text(M, y + 18, 18, 'Rapport de la semaine', true, '#111111'); y += 26;
  para(`Du ${dayLbl(D.a)} au ${dayLbl(D.now)} · Govee Suivi`, 10, false, '#666666'); y += 4;
  for (const l of reportLines(D)) para('• ' + l, 10.5);
  y += 6;
  const toCanvas = src => new Promise(res => { if (!src) return res(null); const im = new Image(); im.onload = () => { const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0); res(c); }; im.onerror = () => res(null); im.src = src; });
  return toCanvas(rep.map).then(mapCv => {
    if (mapCv) { para('Carte de chaleur au moment du rapport', 11, true); image(mapCv, PW - 2 * M); }
    para('Températures de la semaine (tirets : extérieur)', 11, true); image(rep.chart, PW - 2 * M);
    ensure(40); para('Détail par pièce', 11, true);
    const cols = [M, M + 150, M + 195, M + 240, M + 285, M + 345, M + 400, M + 450], head = ['Pièce', 'Moy.', 'Min', 'Max', 'vs préc.', 'HR moy.', 'Confort', 'HR>70 %'];
    ensure(16); head.forEach((h, i) => text(cols[i], y + 10, 9, h, true, '#555555')); y += 15; hline(); y += 4;
    for (const x of D.rows) {
      ensure(16); dotAt(M, y + 8, x.r.color);
      const v = [x.r.name, fmt(x.s.mean), fmt(x.s.min), fmt(x.s.max), x.sp.n ? sgn(x.s.mean - x.sp.mean) : '-', fmt(x.h.mean, 0) + ' %', (x.cs.score ?? '-') + ' %', fmt(x.h70, 0) + ' h'];
      v.forEach((t, i) => text(cols[i] + (i ? 0 : 10), y + 10, 9.5, t, false, '#222222')); y += 15;
    }
    y += 10; para('Températures en °C. Confort : part du temps dans la zone visée (hiver : 19–22 °C pièces de vie, 17–20 °C chambres ; 40–60 % d\'humidité).', 8.5, false, '#777777');
    return build(pages, images, PW, PH);
  });
}
function build(pages, images, PW, PH) {
  const chunks = [], offs = []; let len = 0;
  const put = s => { const b = typeof s === 'string' ? Uint8Array.from(s, ch => ch.charCodeAt(0) & 255) : s; chunks.push(b); len += b.length; };
  const nImg = images.length, firstImg = 5, firstPage = firstImg + nImg;
  const obj = (n, body) => { offs[n] = len; put(`${n} 0 obj\n`); body(); put('\nendobj\n'); };
  put('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  const kids = pages.map((_, i) => `${firstPage + i * 2 + 1} 0 R`).join(' ');
  obj(1, () => put('<< /Type /Catalog /Pages 2 0 R >>'));
  obj(2, () => put(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`));
  obj(3, () => put('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'));
  obj(4, () => put('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'));
  images.forEach((im, i) => obj(firstImg + i, () => { put(`<< /Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.bytes.length} >>\nstream\n`); put(im.bytes); put('\nendstream'); }));
  const xo = images.map((_, i) => `/Im${i + 1} ${firstImg + i} 0 R`).join(' ');
  pages.forEach((ops, i) => {
    const content = ops.join('\n'), cn = firstPage + i * 2, pn = cn + 1;
    obj(cn, () => { put(`<< /Length ${content.length} >>\nstream\n`); put(content); put('\nendstream'); });
    obj(pn, () => put(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Contents ${cn} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << ${xo} >> >> >>`));
  });
  const total = firstPage + pages.length * 2, xref = len;
  put(`xref\n0 ${total}\n0000000000 65535 f \n` + Array.from({ length: total - 1 }, (_, i) => String(offs[i + 1]).padStart(10, '0') + ' 00000 n \n').join(''));
  put(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  const out = new Uint8Array(len); let p = 0; for (const c of chunks) { out.set(c, p); p += c.length; } return out;
}
async function sharePdf() {
  const bytes = await makePdf(), fname = `rapport-govee-${new Date().toLocaleDateString('sv-SE')}.pdf`;
  let b64 = ''; for (let i = 0; i < bytes.length; i += 0x8000) b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); b64 = btoa(b64);
  const FS = plug('Filesystem'), SH = plug('Share');
  if (FS && SH) {
    try { const w = await FS.writeFile({ path: fname, data: b64, directory: 'CACHE' }); await SH.share({ title: 'Rapport de la semaine', files: [w.uri] }); return; }
    catch (e) { if (/cancel/i.test(e.message || '')) return; log('Partage PDF : ' + (e.message || e)); }
  }
  const blob = new Blob([bytes], { type: 'application/pdf' }), file = new File([blob], fname, { type: 'application/pdf' });
  try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: fname }); return; } } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fname; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10e3);
}

// bouton dans le panneau Analyses
function ensureRepBtn() {
  const h = $('#anaPanel .tools'); if (!h || $('#bRep')) return;
  h.querySelector('#anaPer').insertAdjacentHTML('beforebegin', '<button class="btn" id="bRep" style="margin-left:auto;margin-right:6px">📄 Rapport de la semaine</button>');
}
document.addEventListener('click', e => { if (e.target.closest('#bRep')) openReport(); });
bootDone.then(() => { ensureRepBtn(); setInterval(ensureRepBtn, 5e3); });
