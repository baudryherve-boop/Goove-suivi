'use strict';
// ---------- Électricité : compteur Linky (Conso API, conso.boris.sh) ----------
// Conso API est un service gratuit et non officiel, qui relaie les API d'Enedis. Hervé donne son accord sur
// le site d'Enedis, reçoit un code personnel (jeton JWT) et le colle dans Réglages › Électricité. L'appli lit
// ensuite la courbe de charge (puissance moyenne par demi-heure, en W, toute la maison) jusqu'à la veille.
//
// Règles du service (conso.boris.sh/blocage-ip) : un abus bloque l'adresse IP sans préavis. Donc :
//  - une demande par jour, à partir de 8 h 05 – 9 h 25 (minute tirée au sort une fois par téléphone) ;
//  - elle couvre toujours les 7 derniers jours, ce qui comble les jours livrés en retard ;
//  - une 2e demande par jour au plus remonte une semaine plus ancienne (8 semaines d'historique) ;
//  - une seule relance, 2 h après, si la veille manque ; jamais plus de 3 demandes par jour, comptées ici ;
//  - code refusé (401, 403) : plus aucune demande tant qu'un nouveau code n'est pas saisi.
//
// Code personnel et compteur d'appels : localStorage « linky.cred » et « linky.st », sans le préfixe g5075.
// pour ne jamais partir dans la sauvegarde. Le code contient le numéro PRM : ni l'un ni l'autre dans le journal.
// Mesures : IndexedDB « linky », magasin « m », { ts (début de la demi-heure), sc (durée, ms), w }.

const LK_CRED = 'linky.cred', LK_ST = 'linky.st', LK_URL = 'https://conso.boris.sh/api/courbe_de_charge_consommation';
const LK_DAY = 86400e3, LK_MAX = 3, LK_WEEKS = 8, LK_RETRY = 2 * 3600e3, LK_FULL = 20 * 3600e3;
const LK_COL = '#3987e5', LK_HEAT = '#e8452c';
const lkHttp = CAP && CAP.Plugins && CAP.Plugins.CapacitorHttp;
let lkCred = store.get(LK_CRED, null);        // { tok, prm, bad }
let lkSt = Object.assign({ jit: 5 + Math.floor(Math.random() * 81), day: '', n: 0, rec: 0, old: 0, last: 0, ok: 0, err: '', skip: [] }, store.get(LK_ST, {}));
let lkDb = null, lkMem = [], lkBusy = false, lkSel = '', lkCur = null, lkKey = '';
const lkSaveSt = () => store.set(LK_ST, lkSt);
const lkOn = () => DEMO || !!(lkCred && lkCred.tok && lkCred.prm);

// ---------- dates (heure locale du téléphone) ----------
const lkP2 = n => String(n).padStart(2, '0');
const lkYmd = ts => { const d = new Date(ts); return `${d.getFullYear()}-${lkP2(d.getMonth() + 1)}-${lkP2(d.getDate())}`; };
const lkDay0 = ymd => { const [y, m, d] = ymd.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };
const lkAdd = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return lkYmd(new Date(y, m - 1, d + n, 12)); };
const lkFr = (ymd, o = { weekday: 'long', day: 'numeric', month: 'long' }) => new Date(lkDay0(ymd)).toLocaleDateString('fr-FR', o);

// ---------- code personnel : les numéros de compteur autorisés sont dans le jeton (champ « sub ») ----------
function lkToken(txt) {
  const tok = String(txt || '').replace(/^\s*Bearer\s+/i, '').replace(/\s+/g, ''), part = tok.split('.');
  if (part.length !== 3) return null;
  try {
    const o = JSON.parse(atob(part[1].replace(/-/g, '+').replace(/_/g, '/'))), prms = [].concat(o.sub || []).map(String).filter(x => /^\d{14}$/.test(x));
    return prms.length ? { tok, prms, exp: o.exp ? o.exp * 1000 : 0 } : null;
  } catch { return null; }
}
const lkMask = s => String(s).replace(/\d{14}/g, '(PRM)').replace(/[\w-]{10,}\.[\w-]{10,}\.[\w-]+/g, '(code)');

// ---------- réponse → mesures ----------
// Les points portent l'heure de FIN de l'intervalle, en heure locale. La nuit du passage à l'heure d'hiver, une
// même heure revient deux fois : la seconde est décalée d'une heure.
function lkParse(data) {
  const out = [], seen = new Set();
  for (const g of (data && Array.isArray(data.grandeur) ? data.grandeur : [])) {
    if (g.grandeurMetier && g.grandeurMetier !== 'CONS') continue;
    const k = /^kW$/i.test(g.unite || '') ? 1000 : 1;
    for (const p of g.points || []) {
      const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)/.exec(p.d || ''), w = p.v == null || p.v === '' ? NaN : +p.v * k;
      if (!m || !(w >= 0)) continue;
      const q = /^PT(?:(\d+)H)?(?:(\d+)M)?$/.exec(p.p || ''), sc = (q ? (+(q[1] || 0) * 60 + +(q[2] || 0)) || 30 : 30) * 60e3;
      let end = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
      if (seen.has(p.d) && new Date(end + 3600e3).getHours() === +m[4]) end += 3600e3;
      seen.add(p.d);
      out.push({ ts: end - sc, sc, w });
    }
  }
  return out;
}

// ---------- stockage ----------
function lkDbOpen() {
  return new Promise((res, rej) => {
    const rq = indexedDB.open('linky', 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('m', { keyPath: 'ts' });
    rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
  });
}
function lkPut(recs) {
  if (!lkDb || !recs.length) return Promise.resolve();
  return new Promise((res, rej) => {
    const tx = lkDb.transaction('m', 'readwrite'), os = tx.objectStore('m');
    for (const r of recs) os.put(r);
    tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error || new Error('écriture impossible'));
  });
}
function lkRange(a, b) {
  if (!lkDb) return Promise.resolve([]);
  return new Promise(res => {
    const rq = lkDb.transaction('m').objectStore('m').getAll(IDBKeyRange.bound(a, b));
    rq.onsuccess = () => res(rq.result); rq.onerror = () => res([]);
  });
}
async function lkLoad() { lkMem = DEMO ? lkDemo() : await lkRange(Date.now() - (LK_WEEKS * 7 + 3) * LK_DAY, Date.now()); }

// jour → { dur, wh, hc (Wh en heures creuses), max, heat (heures de chauffe Netatmo), rows }
function lkDays() {
  const by = new Map();
  for (const r of lkMem) {
    const k = lkYmd(r.ts); let o = by.get(k); if (!o) by.set(k, o = { dur: 0, wh: 0, hc: 0, max: 0, heat: NaN, rows: [] });
    const e = r.w * r.sc / 3600e3; o.dur += r.sc; o.wh += e; o.max = Math.max(o.max, r.w); if (pacIsHc(r.ts)) o.hc += e; o.rows.push(r);
  }
  for (const r of pacSt.mem) { if (r.on == null) continue; const o = by.get(lkYmd(r.ts)); if (o) o.heat = (o.heat === o.heat ? o.heat : 0) + r.on * (r.sc || PAC_SLOT) / 3600e3; }
  return by;
}

// ---------- quelle demande faire maintenant ? ----------
// have : jours déjà complets. Rend { kind, from, to } (to exclu) ou null.
function lkDue(now, have, st, force) {
  const today = lkYmd(now), same = st.day === today, n = same ? st.n : 0, rec = same ? st.rec : 0, old = same ? st.old : 0;
  if (n >= LK_MAX) return null;
  const d = new Date(now), mins = d.getHours() * 60 + d.getMinutes();
  if (!have.has(lkAdd(today, -1)) && (force || (mins >= 480 + st.jit && (rec === 0 || (rec === 1 && now - st.last >= LK_RETRY)))))
    return { kind: 'rec', from: lkAdd(today, -7), to: today };
  // historique : la semaine manquante la plus récente, au-delà des 7 derniers jours
  if (old === 0 && st.ok) for (let i = 8; i <= LK_WEEKS * 7; i++) {
    const j = lkAdd(today, -i); if (have.has(j) || st.skip.includes(j)) continue;
    return { kind: 'old', from: lkAdd(j, -6), to: lkAdd(j, 1) };
  }
  return null;
}
async function lkAsk(q) {
  if (!lkHttp) throw new Error('disponible seulement dans l\'appli Android');
  const r = await lkHttp.request({ url: LK_URL, method: 'GET', params: { pointId: lkCred.prm, dateDebut: q.from, dateFin: q.to },
    headers: { Authorization: 'Bearer ' + lkCred.tok, Accept: 'application/json', 'User-Agent': 'suivi-linky/1.0' }, connectTimeout: 20000, readTimeout: 60000 });
  let d = r.data; if (typeof d === 'string') { try { d = JSON.parse(d); } catch {} }
  if (r.status === 200) return lkParse(d);
  const e = d && d.error, desc = (e && (e.error_description || e.error)) || (d && d.message) || '', txt = typeof desc === 'string' ? desc : '';
  if (r.status === 401 || r.status === 403) {
    lkCred.bad = 1; store.set(LK_CRED, lkCred);
    throw new Error('code refusé : il a peut-être expiré ou l\'accord a été retiré. Refaites l\'étape 2 et collez le nouveau code (Réglages › Électricité).');
  }
  if (r.status === 404 && /no_data_found|no measure/i.test(JSON.stringify(d))) return [];
  if (r.status === 429) throw new Error('le service reçoit trop de demandes en ce moment');
  throw new Error(`réponse ${r.status}${txt ? ' : ' + lkMask(txt).slice(0, 160) : ''}`);
}
async function lkSync(force) {
  if (DEMO || !lkOn() || !lkDb || lkBusy || lkCred.bad) return;
  lkBusy = true;
  try {
    for (let first = true; ; first = false) {
      const have = new Set([...lkDays()].filter(([, o]) => o.dur >= LK_FULL).map(([k]) => k));
      const q = lkDue(Date.now(), have, lkSt, force && first); if (!q) break;
      lkRender();
      // la demande est comptée avant de partir : une appli fermée au mauvais moment ne la répète pas
      const today = lkYmd(Date.now()); if (lkSt.day !== today) Object.assign(lkSt, { day: today, n: 0, rec: 0, old: 0 });
      lkSt.n++; lkSt[q.kind]++; lkSt.last = Date.now(); lkSaveSt();
      const recs = await lkAsk(q); await lkPut(recs); await lkLoad();
      if (q.kind === 'rec') {
        lkSt.err = recs.length ? '' : 'Enedis n\'a aucune donnée pour les 7 derniers jours. Vérifiez que l\'enregistrement ET la collecte de la consommation horaire sont activés sur votre compte Enedis.';
        if (recs.length) lkSt.ok = Date.now();
      } else {   // jours qu'Enedis n'a pas : on ne les redemande plus
        const got = lkDays(), lim = lkAdd(today, -LK_WEEKS * 7 - 7);
        for (let j = q.from; j < q.to; j = lkAdd(j, 1)) if (!(got.has(j) && got.get(j).dur >= LK_FULL)) lkSt.skip.push(j);
        lkSt.skip = [...new Set(lkSt.skip)].filter(j => j >= lim);
      }
      lkSaveSt();
      if (!recs.length && q.kind === 'rec') break;
    }
  } catch (e) { lkSt.err = lkMask(e.message || e); lkSaveSt(); log('Linky : ' + lkSt.err); }
  finally { lkBusy = false; lkRender(); lkSettings(); }
}

// ---------- démonstration : talon, repas, chauffe-eau la nuit et PAC ----------
function lkDemo() {
  const out = [], b = lkDay0(lkYmd(Date.now()));
  for (let ts = b - 7 * LK_DAY; ts < b; ts += 1800e3) {
    const h = pacHour(ts), p = pacSt.mem.find(r => r.ts === ts), r = Math.abs(Math.sin(ts / 7.3e6));
    out.push({ ts, sc: 1800e3, w: Math.round(220 + 180 * r + (h >= 23 ? 2800 : 0) + (h >= 12 && h < 13 ? 900 : 0) + (h >= 19 && h < 20.5 ? 1300 * r : 0) + (p && p.on || 0) * 1400) });
  }
  return out;
}

// ---------- affichage : bas de l'onglet Chauffage ----------
const lkKwh = (wh, d = 1) => fmt(wh / 1000, d);
function lkRender() {
  const sub = $('#rgSubLinky'); if (sub) { const t = DEMO ? 'Démonstration' : !lkOn() ? 'Compteur Linky non relié' : lkCred.bad ? 'Code refusé' : 'Compteur Linky relié'; if (sub.textContent !== t) sub.textContent = t; }
  const root = $('#lkSlot'); if (!root || curTab !== 'chauffage') return;
  // appelé à chaque rafraîchissement de l'appli : on ne redessine que si quelque chose a changé
  const key = [lkOn(), lkBusy, lkSt.err, lkSt.ok, lkSel, lkMem.length, pacSt.mem.length, pacSt.mem.length && pacSt.mem[pacSt.mem.length - 1].ts, pac.hcW, pac.hcS, Math.floor(Date.now() / 600e3), root.clientWidth].join('|');
  if (key === lkKey && root.firstChild) return; lkKey = key;
  if (!lkOn()) { root.innerHTML = '<section class="panel"><h2>Électricité</h2><p class="small">Reliez le compteur Linky pour voir ici la consommation de la maison, demi-heure par demi-heure, à côté de la chauffe de la PAC.</p><button class="btn" data-lkgo>Relier le compteur</button></section>'; return; }
  const D = lkDays(), days = [...D.keys()].sort(), err = !DEMO && lkSt.err ? `<p class="small" style="color:var(--warn)">${esc(lkSt.err)}</p>` : '';
  if (!days.length) { root.innerHTML = `<section class="panel"><h2>Électricité</h2><p class="small">${lkBusy ? 'Récupération en cours…' : 'Pas encore de données.'}</p>${err}</section>`; return; }
  if (!D.has(lkSel)) lkSel = days[days.length - 1];
  const o = D.get(lkSel), i = days.indexOf(lkSel), full = o.dur >= LK_FULL, share = x => x.wh ? Math.round(x.hc / x.wh * 100) + ' %' : '—';
  const rows = days.slice(-7).reverse().map(k => { const x = D.get(k); return `<tr><td>${lkFr(k, { weekday: 'short', day: 'numeric', month: 'numeric' })}</td><td>${lkKwh(x.wh)}${x.dur >= LK_FULL ? '' : ' *'}</td><td>${share(x)}</td><td>${lkKwh(x.max)}</td><td>${x.heat === x.heat ? pacDur(x.heat) : '—'}</td></tr>`; }).join('');
  const part = days.slice(-7).some(k => D.get(k).dur < LK_FULL), kpi = (v, l) => `<div><b>${v}</b><span>${l}</span></div>`;
  root.innerHTML = `<section class="panel"><h2>Électricité, toute la maison</h2>
    <div class="tools" style="margin:0"><button class="btn" data-lkday="${days[i - 1] || ''}" ${i > 0 ? '' : 'disabled'} aria-label="Jour précédent">‹</button><b>${lkFr(lkSel)}</b><button class="btn" data-lkday="${days[i + 1] || ''}" ${i < days.length - 1 ? '' : 'disabled'} aria-label="Jour suivant">›</button></div>
    <div class="pacKv">${kpi(lkKwh(o.wh) + ' kWh', full ? 'dans la journée' : 'journée incomplète')}${kpi(share(o), 'en heures creuses')}${kpi(lkKwh(o.max) + ' kW', 'demi-heure la plus forte')}${o.heat === o.heat ? kpi(pacDur(o.heat), 'de chauffe PAC') : ''}</div>
    <canvas id="lkCv" class="anaCv" style="height:230px;touch-action:pan-y"></canvas>
    <p class="small mut">Barres : puissance moyenne de la maison par demi-heure (kW). Fond bleuté : heures creuses. Bande rouge : temps de chauffe de la PAC selon Netatmo. Touchez une barre pour lire sa valeur. Tableau : pointe en kW, durée de chauffe de la PAC.</p>
    <div class="tblwrap"><table><tr><th>Jour</th><th>kWh</th><th>En HC</th><th>Pointe</th><th>PAC</th></tr>${rows}</table></div>
    ${part ? '<p class="small mut">* journée incomplète chez Enedis.</p>' : ''}${err}
    <p class="small mut">${DEMO ? 'Données simulées.' : lkBusy ? 'Récupération en cours…' : lkSt.ok ? `Dernière récupération ${ageStr(lkSt.ok)}. Enedis publie la veille vers 8 h, parfois plus tard.` : ''}</p></section>`;
  lkDraw();
}
function lkDraw() {
  const cv = $('#lkCv'), o = lkDays().get(lkSel); if (!cv || !o) return;
  const { c, W, H } = fitCanvas(cv), pad = { l: 34, r: 8, t: 8, b: 36 }, a = lkDay0(lkSel), b = lkDay0(lkAdd(lkSel, 1));
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b, st = niceStep(Math.max(1, o.max / 1000) / 4), hi = Math.ceil(Math.max(1, o.max / 1000) / st) * st;
  const X = t => pad.l + (t - a) / (b - a) * pw, Y = kw => pad.t + (1 - kw / hi) * ph;
  c.fillStyle = '#4ea8ff1c';
  for (let t = a, s = null; t <= b; t += 1800e3) { const hc = t < b && pacIsHc(t); if (hc && s == null) s = t; else if (!hc && s != null) { c.fillRect(X(s), pad.t, X(t) - X(s), ph); s = null; } }
  c.font = '10px system-ui,sans-serif'; c.lineWidth = 1; c.strokeStyle = '#2a323d'; c.fillStyle = '#8b96a3'; c.textAlign = 'right';
  for (let v = 0; v <= hi + 1e-6; v += st) { const y = Math.round(Y(v)) + .5; c.beginPath(); c.moveTo(pad.l, y); c.lineTo(W - pad.r, y); c.stroke(); c.fillText(fmt(v, st < 1 ? 1 : 0), pad.l - 4, y + 3); }
  c.textAlign = 'center'; for (let t = a; t < b; t += 1800e3) { const d = new Date(t); if (d.getMinutes() || d.getHours() % 6) continue; c.fillText(d.getHours() + ' h', Math.max(X(t), pad.l + 6), H - 6); }
  for (const r of o.rows) { const x = X(r.ts), w = Math.max(1, X(r.ts + r.sc) - x - 2), y = Y(r.w / 1000); c.fillStyle = LK_COL; c.beginPath(); c.roundRect(x + 1, y, w, Y(0) - y, [Math.min(3, w / 2), Math.min(3, w / 2), 0, 0]); c.fill(); }
  for (const r of pacSt.mem) if (r.on > 0.005 && r.ts >= a && r.ts < b) { const x = X(r.ts); c.globalAlpha = 0.25 + 0.75 * r.on; c.fillStyle = LK_HEAT; c.fillRect(x + 1, Y(0) + 4, Math.max(1, X(r.ts + (r.sc || PAC_SLOT)) - x - 2), 6); c.globalAlpha = 1; }
  if (lkCur == null || lkCur < pad.l || lkCur > W - pad.r) return;
  const t = a + (lkCur - pad.l) / pw * (b - a), r = o.rows.find(r => r.ts <= t && t < r.ts + r.sc); if (!r) return;
  const p = pacSt.mem.find(q => q.ts <= t && t < q.ts + (q.sc || PAC_SLOT)), x = X(r.ts + r.sc / 2);
  c.strokeStyle = '#e6edf3'; c.beginPath(); c.moveTo(x, pad.t); c.lineTo(x, Y(0)); c.stroke();
  const L = [`${hhmm(r.ts)} – ${hhmm(r.ts + r.sc)}${pacIsHc(r.ts) ? ' · heures creuses' : ''}`, `Maison : ${lkKwh(r.w, 2)} kW`]; if (p && p.on != null) L.push(`Chauffe PAC : ${Math.round(p.on * 100)} %`);
  c.font = '12px system-ui,sans-serif'; c.textAlign = 'left';
  const bw = Math.max(...L.map(s => c.measureText(s).width)) + 16, bx = clamp(x + 12 + bw > W - 4 ? x - 12 - bw : x + 12, 4, W - bw - 4);
  c.fillStyle = '#0d1117ee'; c.strokeStyle = '#2a323d'; c.beginPath(); c.roundRect(bx, pad.t + 4, bw, 10 + L.length * 17, 8); c.fill(); c.stroke();
  L.forEach((s, i) => { c.fillStyle = i ? '#e6edf3' : '#8b96a3'; c.fillText(s, bx + 8, pad.t + 21 + i * 17); });
}

// ---------- réglages : rubrique Électricité ----------
function lkSettings() {
  const el = $('#rgLinkyBody'); if (!el || (el.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName))) return;
  const T = lkCred && lkToken(lkCred.tok), on = !DEMO && lkOn();
  const tail = p => '… ' + p.slice(-4), miss = LK_WEEKS * 7;
  el.innerHTML = `<div class="panel"><h3>Compteur Linky</h3>
    ${on ? `<p class="small">Relié au compteur finissant par ${esc(tail(lkCred.prm))}${T && T.exp ? `, code valable jusqu'au ${new Date(T.exp).toLocaleDateString('fr-FR')}` : ''}.${lkSt.ok ? ` Dernière récupération ${ageStr(lkSt.ok)}.` : ''}</p>` : ''}
    <ol class="small" style="padding-left:20px;margin:6px 0">
      <li>Sur votre compte Enedis, activez <a href="https://mon-compte-particulier.enedis.fr/enregistrement-collecte-donnees" style="color:var(--acc)" target="_blank" rel="noopener">l'enregistrement et la collecte de la consommation horaire</a>.</li>
      <li>Sur <a href="https://conso.boris.sh/" style="color:var(--acc)" target="_blank" rel="noopener">conso.boris.sh</a>, donnez votre accord avec votre compte Enedis. Le site affiche alors votre code personnel.</li>
      <li>Collez ce code ici. Le numéro du compteur est dedans, il n'y a rien d'autre à saisir.</li></ol>
    <div class="pacF"><label>Code personnel<input type="password" id="lkTok" autocomplete="off" placeholder="${on ? '(enregistré)' : ''}"></label>
    ${on && T && T.prms.length > 1 ? `<label>Compteur<select id="lkPrm">${T.prms.map(p => `<option value="${esc(p)}"${p === lkCred.prm ? ' selected' : ''}>${esc(tail(p))}</option>`).join('')}</select></label>` : ''}</div>
    <div class="row"><button class="btn pri" id="lkConn" ${lkBusy ? 'disabled' : ''}>Enregistrer et récupérer</button>${on ? '<button class="btn danger" id="lkOff">Déconnecter</button>' : ''}</div>
    <p class="small" id="lkMsg"${lkSt.err ? ' style="color:var(--warn)"' : ''}>${lkBusy ? 'Récupération en cours…' : esc(on ? lkSt.err : '')}</p></div>
    <div class="panel"><h3>Comment ça marche</h3><p class="small">Une fois par jour, après 8 h, l'appli demande les derniers jours dès qu'elle est ouverte. Si vous ne l'ouvrez pas pendant quelques jours, elle rattrape les jours manquants ensuite. L'historique des ${LK_WEEKS} dernières semaines arrive petit à petit, une semaine par jour, pour respecter les limites du service.</p>
    <p class="small">Conso API est un service gratuit et non officiel : vos données transitent par lui, et il peut changer ou s'arrêter. Le code et le numéro du compteur restent sur le téléphone et ne vont pas dans la sauvegarde ; les consommations y vont. Pour retirer l'accord : compte Enedis, « Partage de mes données avec des tiers ».</p></div>`;
}
async function lkConnect() {
  const T = lkToken($('#lkTok').value); if (!T) return toast('Ce code n\'est pas complet : copiez-le en entier depuis conso.boris.sh');
  if (DEMO) return toast('Démonstration : à faire dans l\'appli Android');
  const prev = lkCred && lkCred.prm;
  lkCred = { tok: T.tok, prm: T.prms.includes(prev) ? prev : T.prms[0] }; store.set(LK_CRED, lkCred);
  lkSt.err = ''; lkSaveSt(); $('#lkTok').value = ''; $('#lkTok').blur();
  if (lkSt.day === lkYmd(Date.now()) && lkSt.n >= LK_MAX) { toast('Code enregistré. Déjà 3 demandes aujourd\'hui : récupération demain matin.'); lkSettings(); return; }
  const p = lkSync(true); lkSettings(); await p;
  toast(lkSt.err ? 'Linky : voir le message sous le code' : 'Compteur Linky relié');
}

document.addEventListener('click', e => {
  const t = e.target;
  if (t.closest('[data-lkgo]')) { goTab('reglages'); openRub('elec'); return; }
  const d = t.closest('[data-lkday]'); if (d && d.dataset.lkday) { lkSel = d.dataset.lkday; lkCur = null; lkRender(); return; }
  if (t.closest('#lkConn')) { lkConnect(); return; }
  if (t.closest('#lkOff')) { lkCred = null; localStorage.removeItem(LK_CRED); lkSt.err = ''; lkSt.ok = 0; lkSaveSt(); lkSettings(); lkRender(); toast('Compteur déconnecté. Les consommations déjà reçues restent sur le téléphone.'); return; }
});
document.addEventListener('change', e => {   // autre compteur : ses données remplaceront celles du premier
  if (e.target.id !== 'lkPrm') return;
  lkCred.prm = e.target.value; store.set(LK_CRED, lkCred); e.target.blur(); lkSt.skip = []; lkSaveSt();
  if (lkDb) { const tx = lkDb.transaction('m', 'readwrite'); tx.objectStore('m').clear(); tx.oncomplete = () => lkLoad().then(() => lkSync(true)); }
});
document.addEventListener('pointerdown', e => { if (e.target.id === 'lkCv') { lkCur = e.clientX - e.target.getBoundingClientRect().left; lkDraw(); } });
document.addEventListener('pointermove', e => { if (e.target.id === 'lkCv') { lkCur = e.clientX - e.target.getBoundingClientRect().left; lkDraw(); } });
$('#bSet').addEventListener('click', () => { lkSettings(); lkRender(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { lkRender(); lkSync(); } });

bootDone.then(async () => {
  lkSaveSt();   // garde la minute tirée au sort
  try { if (!DEMO) lkDb = await lkDbOpen(); } catch { log('Linky : stockage indisponible'); }
  if (typeof pacLoadMem === 'function' && !pacSt.mem.length) await pacLoadMem();   // chauffe Netatmo, pour la bande rouge
  await lkLoad(); lkRender(); lkSync();
  setInterval(() => { lkSync(); lkRender(); }, 10 * 60e3);
});
