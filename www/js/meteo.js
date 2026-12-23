'use strict';
// ---------- Météo extérieure (Open-Meteo, sans clé) ----------
// Chargé après le script principal : il partage ses constantes globales
// (sensors, meta, settings, store, dbAdd, mergeSamples, renderAll…).
// L'extérieur est un capteur virtuel « EXT » : ses mesures horaires entrent
// dans IndexedDB comme celles des sondes, donc graphique, stats, export et
// plan le traitent comme un capteur de plus.

const EXT_ID = 'EXT';
const METEO_KEY = 'g5075.meteo';            // dernière réponse (actuel + prévisions)
const METEO_EVERY = 30 * 60e3;              // rafraîchissement
const METEO_VARS = 'temperature_2m,relative_humidity_2m,wind_speed_10m,shortwave_radiation,direct_radiation';
const meteoCfg = Object.assign({ on: true, name: 'Montélier', lat: 44.9346, lon: 5.0313 }, settings.meteo || {});
let meteo = store.get(METEO_KEY, null);     // { at, cur:{ts,t,h,w,g}, fc:[{ts,t,h,w,g}] }
let meteoBusy = false, meteoErr = '', meteoTimer = null, extKey = '';

// sans délai maximal, un réseau qui ne répond pas laissait meteoBusy à vrai : plus aucune mise à jour jusqu'au redémarrage
async function fetchTimeout(url, ms = 20000) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const t = ac ? setTimeout(() => ac.abort(), ms) : null;
  try { return await fetch(url, ac ? { signal: ac.signal } : {}); }
  catch (e) { throw e && e.name === 'AbortError' ? new Error('pas de réponse en ' + Math.round(ms / 1000) + ' s') : e; }
  finally { if (t) clearTimeout(t); }
}
function saveMeteoCfg() { settings.meteo = meteoCfg; saveSettings(); }

function extSensor(create) {
  let s = sensors.get(EXT_ID);
  if (!s && create) {
    if (!meta[EXT_ID]) { meta[EXT_ID] = { name: 'Extérieur', ot: 0, oh: 0, color: '#9aa7b4', virt: true, pos: { x: 0.30, y: 0.88 } }; saveMeta(); }
    s = makeSensor(EXT_ID, 'Open-Meteo', meta[EXT_ID]);
  }
  if (s) s.virt = true;
  return s;
}

// URL de l'API de prévision : mesures passées (past_days) + 3 jours de prévisions
function meteoUrl(pastDays) {
  const q = new URLSearchParams({
    latitude: meteoCfg.lat.toFixed(4), longitude: meteoCfg.lon.toFixed(4),
    current: 'temperature_2m,relative_humidity_2m,wind_speed_10m',
    hourly: METEO_VARS, past_days: String(pastDays), forecast_days: '3',
    timezone: 'auto', timeformat: 'unixtime'
  });
  return 'https://api.open-meteo.com/v1/forecast?' + q;
}

// Transforme la réponse en échantillons { ts, t, h, w (km/h), g (W/m²), gd (W/m² direct) }
function parseMeteo(j) {
  const H = j.hourly || {}, out = [];
  (H.time || []).forEach((sec, i) => {
    const t = H.temperature_2m?.[i], h = H.relative_humidity_2m?.[i];
    if (t == null || h == null) return;
    out.push({ ts: sec * 1000, t, h, w: H.wind_speed_10m?.[i] ?? null, g: H.shortwave_radiation?.[i] ?? null, gd: H.direct_radiation?.[i] ?? null });
  });
  const C = j.current;
  const cur = C && C.temperature_2m != null ? { ts: C.time * 1000, t: C.temperature_2m, h: C.relative_humidity_2m, w: C.wind_speed_10m ?? null } : null;
  if (cur) { // rayonnement : valeur horaire la plus proche
    let best = null; for (const p of out) if (!best || Math.abs(p.ts - cur.ts) < Math.abs(best.ts - cur.ts)) best = p;
    cur.g = best ? best.g : null; cur.gd = best ? best.gd : null;
  }
  return { hours: out, cur };
}

let meteoP = Promise.resolve();
function fetchMeteo(force) {      // appel déjà en cours : on attend celui-là
  if (!meteoBusy) meteoP = meteoRun(force);
  return meteoP;
}
async function meteoRun(force) {
  if (!meteoCfg.on) return;
  if (!force && meteo && Date.now() - meteo.at < METEO_EVERY - 60e3) return;
  meteoBusy = true;
  try {
    const s = extSensor(true);
    const last = s.data.length ? s.data[s.data.length - 1].ts : 0;
    // premier appel : 92 jours (max de l'API) pour remplir l'historique ; ensuite juste le trou
    const past = last ? Math.min(92, Math.max(1, Math.ceil((Date.now() - last) / 86400e3) + 1)) : 92;
    const rq = await fetchTimeout(meteoUrl(past));
    if (!rq.ok) throw new Error('HTTP ' + rq.status);
    const { hours, cur } = parseMeteo(await rq.json());
    const now = Date.now();
    const pastPts = hours.filter(p => p.ts <= now).map(p => ({ id: EXT_ID, ts: p.ts, t: p.t, h: p.h, b: null, r: null, w: p.w, g: p.g, gd: p.gd }));
    const n = await mergeSamples(s, pastPts, 20 * 60e3);
    if (cur) {
      s.t = cur.t; s.h = cur.h; s.ts = cur.ts;
      const smp = { id: EXT_ID, ts: cur.ts, t: cur.t, h: cur.h, b: null, r: null, w: cur.w, g: cur.g, gd: cur.gd };
      await mergeSamples(s, [smp], 10 * 60e3);
    } else if (s.data.length) { const l = s.data[s.data.length - 1]; s.t = l.t; s.h = l.h; s.ts = l.ts; }
    meteo = { at: now, cur, fc: hours.filter(p => p.ts > now - 3600e3).slice(0, 49) };
    store.set(METEO_KEY, meteo);
    meteoErr = '';
    if (n > 3) log(`Météo : ${n} mesure(s) extérieure(s) ajoutée(s)`);
  } catch (e) {
    meteoErr = navigator.onLine === false ? 'hors ligne' : (e.message || String(e));
    log('Météo indisponible : ' + meteoErr);
  } finally { meteoBusy = false; extKey = ''; renderAll(); }
}

// Recherche de commune (géocodage Open-Meteo)
async function geocode(name) {
  const q = new URLSearchParams({ name, count: '5', language: 'fr', format: 'json' });
  const rq = await fetchTimeout('https://geocoding-api.open-meteo.com/v1/search?' + q);
  if (!rq.ok) throw new Error('HTTP ' + rq.status);
  return ((await rq.json()).results || []).map(r => ({ name: r.name, lat: r.latitude, lon: r.longitude, where: [r.admin2 || r.admin1, r.country_code].filter(Boolean).join(', ') }));
}

// ---------- bandeau extérieur ----------
const kmh = v => v == null ? '—' : Math.round(v) + ' km/h';
const wm2 = v => v == null ? '—' : Math.round(v) + ' W/m²';
function sparkSvg(fc) {
  if (!fc || fc.length < 2) return '';
  const W = 300, H = 66, t0 = fc[0].ts, t1 = fc[fc.length - 1].ts;
  const vs = fc.map(p => p.t), lo = Math.min(...vs), hi = Math.max(...vs), span = Math.max(1, hi - lo);
  const X = ts => 4 + (ts - t0) / (t1 - t0) * (W - 8), Y = v => 14 + (1 - (v - lo) / span) * (H - 36);
  const path = fc.map((p, i) => (i ? 'L' : 'M') + X(p.ts).toFixed(1) + ' ' + Y(p.t).toFixed(1)).join('');
  const iMin = vs.indexOf(lo), iMax = vs.indexOf(hi);
  const days = [];
  for (const p of fc) { const d = new Date(p.ts); if (d.getHours() === 0) days.push(`<line x1="${X(p.ts)}" x2="${X(p.ts)}" y1="2" y2="${H - 14}" stroke="#2a323d"/><text x="${X(p.ts) + 3}" y="${H - 2}" fill="#8b96a3" font-size="10">${esc(d.toLocaleDateString('fr-FR', { weekday: 'short' }))}</text>`); }
  const lab = (i, above) => `<text x="${clamp(X(fc[i].ts), 14, W - 14)}" y="${Y(fc[i].t) + (above ? -4 : 12)}" text-anchor="middle" fill="#e6edf3" font-size="10">${fmt(fc[i].t)}°</text>`;
  return `<svg viewBox="0 0 ${W} ${H}" class="spark" role="img" aria-label="Prévisions sur 48 h">${days.join('')}<path d="${path}" fill="none" stroke="#9aa7b4" stroke-width="2"/>${lab(iMax, true)}${lab(iMin, false)}</svg>`;
}
let extOpen = false;
document.addEventListener('click', e => { if (e.target.closest('#extTog')) { extOpen = !extOpen; extKey = ''; renderExt(); } });
function renderExt() {
  const panel = $('#extPanel'); if (!panel) return;
  const s = sensors.get(EXT_ID);
  if (!meteoCfg.on || !s || s.t == null) {
    panel.hidden = !(meteoCfg.on && meteoErr);
    if (!panel.hidden) { const k = 'err' + meteoErr; if (k !== extKey) { extKey = k; panel.innerHTML = `<div class="row" style="justify-content:space-between"><span class="small">Extérieur · ${esc(meteoCfg.name)} : météo indisponible.</span><button class="btn" id="extRetry">Réessayer</button></div>`; } }
    return;
  }
  panel.hidden = false;
  const inside = [...sensors.values()].filter(x => !x.virt && !isStale(x) && x.t != null).map(tc);
  const avg = inside.length ? inside.reduce((a, b) => a + b, 0) / inside.length : null;
  const te = tc(s), fc = (meteo && meteo.fc) || [];
  const cur = (meteo && meteo.cur) || {};
  const next24 = fc.filter(p => p.ts <= Date.now() + 24 * 3600e3).map(p => p.t);
  const fresh = meteo ? `mise à jour ${ageStr(meteo.at)}` : `dernière mesure ${ageStr(s.ts)}`;
  const key = [te, s.h, avg == null ? '' : avg.toFixed(1), cur.w, cur.g, fresh, meteoErr, fc.length && fc[0].ts, extOpen].join('|');
  if (key === extKey) return; extKey = key;
  // une ligne ; le détail (vent, soleil, prévisions 48 h) s'ouvre d'un toucher
  panel.innerHTML = `<button class="extLine" id="extTog" aria-expanded="${extOpen}">${ic('sun')}<span class="mut">Extérieur</span><b>${fmt(te)} °C</b><span class="mut">${fmt(hc(s), 0)} %${next24.length ? ` · 24 h : ${fmt(Math.min(...next24), 0)} à ${fmt(Math.max(...next24), 0)} °C` : ''}</span><span class="chev">${extOpen ? '▴' : '▾'}</span></button>` + (!extOpen ? '' : `<div class="extRow">
      <div class="extKv">
        <div><b>${fmt(hc(s), 0)} %</b><span>humidité</span></div>
        <div><b>${kmh(cur.w)}</b><span>vent</span></div>
        <div><b>${wm2(cur.g)}</b><span>ensoleillement</span></div>
        <div><b>${avg == null ? '—' : (avg - te >= 0 ? '+' : '−') + fmt(Math.abs(avg - te))}°</b><span>écart intérieur</span></div>
      </div>
      <div class="extFc">${sparkSvg(fc)}<div class="small">Prévisions 48 h, ${esc(meteoCfg.name)}</div></div>
    </div>
    <p class="small" style="margin:6px 0 0">${esc(fresh)}${meteoErr ? ` · dernière tentative en échec (${esc(meteoErr)})` : ''} · données Open-Meteo</p>`);
}

// ---------- réglages ----------
function renderMeteoSettings() {
  $('#fMeteo').checked = meteoCfg.on;
  $('#fCity').value = meteoCfg.name;
  $('#meteoStat').textContent = `${meteoCfg.name} (${meteoCfg.lat.toFixed(3)}, ${meteoCfg.lon.toFixed(3)})` + (meteo ? ` · mise à jour ${ageStr(meteo.at)}` : '') + (meteoErr ? ` · erreur : ${meteoErr}` : '');
}
$('#fMeteo').onchange = e => { meteoCfg.on = e.target.checked; saveMeteoCfg(); extKey = ''; if (meteoCfg.on) fetchMeteo(true); renderAll(); };
$('#bCity').onclick = async () => {
  const name = $('#fCity').value.trim(); if (!name) return;
  try {
    const list = await geocode(name);
    if (!list.length) return toast('Commune introuvable');
    $('#cityList').innerHTML = list.map((c, i) => `<button class="btn" data-city="${i}">${esc(c.name)} <span class="mut">${esc(c.where)}</span></button>`).join('');
    $('#cityList').onclick = e => {
      const b = e.target.closest('[data-city]'); if (!b) return;
      const c = list[+b.dataset.city];
      Object.assign(meteoCfg, { name: c.name, lat: c.lat, lon: c.lon }); saveMeteoCfg();
      $('#cityList').innerHTML = ''; meteo = null; store.set(METEO_KEY, null);
      renderMeteoSettings(); fetchMeteo(true); toast('Météo : ' + c.name);
    };
  } catch (e) { toast('Recherche impossible : ' + (e.message || e)); }
};
$('#bSet').addEventListener('click', renderMeteoSettings);
document.addEventListener('click', e => { if (e.target.closest('#extRetry')) fetchMeteo(true); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') fetchMeteo(false); });
window.addEventListener('online', () => fetchMeteo(true));

bootDone.then(() => {
  const s = sensors.get(EXT_ID); if (s) s.virt = true;
  fetchMeteo(false);
  clearInterval(meteoTimer); meteoTimer = setInterval(() => fetchMeteo(false), 5 * 60e3);
  renderAll();
});
