'use strict';
// ---------- Soleil et volets ----------
// Position du soleil (formules simplifiées de la NOAA, précision ~1 min sur les heures de lever / coucher)
// et scénario de volets : tous fermés la nuit, ouverts le jour, avec décalages réglables.

const RAD = Math.PI / 180;
function sunPos(ts, lat = meteoCfg.lat, lon = meteoCfg.lon) {
  const d = ts / 864e5 - 10957.5;                       // jours depuis J2000
  const g = (357.529 + 0.98560028 * d) * RAD, q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD, e = (23.439 - 0.00000036 * d) * RAD;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)), dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = ((18.697374558 + 24.06570982441908 * d) % 24 + 24) % 24;
  const H = gmst * 15 * RAD + lon * RAD - ra, phi = lat * RAD;
  const el = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)) / RAD + 180;   // 0 = nord, 90 = est
  return { el: el / RAD, az: (az + 360) % 360 };
}
const sunCache = new Map();
function sunTimes(ts) {
  const d0 = new Date(ts); d0.setHours(0, 0, 0, 0);
  const k = d0.getTime() + '|' + meteoCfg.lat.toFixed(2) + meteoCfg.lon.toFixed(2);
  if (sunCache.has(k)) return sunCache.get(k);
  let rise = null, set = null, prev = sunPos(d0.getTime()).el;
  for (let m = 1; m <= 1440; m++) {
    const t = d0.getTime() + m * 60e3, el = sunPos(t).el;
    if (prev < -0.833 && el >= -0.833 && rise == null) rise = t;
    if (prev >= -0.833 && el < -0.833) set = t;
    prev = el;
  }
  const r = { rise, set }; sunCache.set(k, r); return r;
}

const volets = Object.assign({ on: false, open: 0, close: 0, ovr: null, win: {} }, settings.volets || {});
if (!volets.win) volets.win = {};
const saveVolets = () => { settings.volets = volets; saveSettings(); };
// état programmé (true = fermés) et prochain changement
function voletsPlanned(ts) {
  const { rise, set } = sunTimes(ts);
  if (rise == null || set == null) return { closed: false, next: null };
  const o = rise + volets.open * 60e3, c = set + volets.close * 60e3;
  if (ts < o) return { closed: true, next: o };
  if (ts < c) return { closed: false, next: c };
  const t2 = sunTimes(ts + 86400e3); return { closed: true, next: t2.rise == null ? null : t2.rise + volets.open * 60e3 };
}
function voletsClosed(ts = Date.now()) {
  if (volets.ovr && ts < volets.ovr.until && ts >= volets.ovr.from) return volets.ovr.closed;
  if (!volets.on) return false;
  return voletsPlanned(ts).closed;
}
// état d'un volet : réglage manuel de ce volet (jusqu'au prochain changement du scénario), sinon état général
function winClosed(id, ts = Date.now()) {
  const o = volets.win[id];
  if (o && ts >= o.from && (o.until == null || ts < o.until)) return o.closed;
  return voletsClosed(ts);
}
function setWins(ids, closed) {
  const now = Date.now(), until = volets.on ? (voletsPlanned(now).next || now + 12 * 3600e3) : null;
  for (const id of ids) volets.win[id] = { from: now, until, closed };
  saveVolets();
}
function clearWins() { volets.win = {}; volets.ovr = null; saveVolets(); }
const manualWins = () => { const now = Date.now(); return Object.entries(volets.win).filter(([, o]) => now >= o.from && (o.until == null || now < o.until)).length; };
const hm = t => t == null ? '—' : new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
function voletsKey() { const now = Date.now(); return (volets.on ? voletsClosed(now) + '|' + voletsPlanned(now).next + '|' + (volets.ovr ? volets.ovr.until : '') : 'off') + '|' + JSON.stringify(volets.win); }
function voletsHtml() {
  const now = Date.now(), { rise, set } = sunTimes(now);
  const sun = `Soleil : lever ${hm(rise)}, coucher ${hm(set)}`;
  if (!volets.on) return `<p class="small" style="margin:8px 0 0">${sun}</p>`;
  const closed = voletsClosed(now), pl = voletsPlanned(now), forced = (volets.ovr && now < volets.ovr.until) || manualWins() > 0;
  return `<div class="volRow"><span class="volChip ${closed ? 'shut' : ''}">${closed ? 'Volets fermés' : 'Volets ouverts'}${forced ? (manualWins() ? ` (${manualWins()} réglé${manualWins() > 1 ? 's' : ''} à la main)` : ' (manuel)') : ''}</span>
    <span class="small">${sun} · prochain changement ${hm(volets.ovr && now < volets.ovr.until ? volets.ovr.until : pl.next)}</span>
    <button class="btn" id="volToggle">${closed ? 'Tout ouvrir' : 'Tout fermer'} maintenant</button>${forced ? '<button class="btn" id="volAuto">Revenir au scénario</button>' : ''}</div>`;
}
function renderVoletsSettings() {
  $('#fVol').checked = volets.on; $('#fVolOpen').value = volets.open; $('#fVolClose').value = volets.close;
  const { rise, set } = sunTimes(Date.now());
  $('#volStat').textContent = `Aujourd'hui : ouverture ${hm(rise == null ? null : rise + volets.open * 60e3)}, fermeture ${hm(set == null ? null : set + volets.close * 60e3)} (lever ${hm(rise)}, coucher ${hm(set)}).`;
}
document.addEventListener('click', e => {
  if (e.target.closest('#volToggle')) {
    const now = Date.now(); volets.ovr = { from: now, until: voletsPlanned(now).next || now + 6 * 3600e3, closed: !voletsClosed(now) }; volets.win = {};
    saveVolets(); extKey = ''; renderAll();
  } else if (e.target.closest('#volAuto')) { clearWins(); extKey = ''; renderAll(); }
});
const onVol = () => {
  volets.on = $('#fVol').checked; volets.open = clamp(+$('#fVolOpen').value || 0, -180, 180); volets.close = clamp(+$('#fVolClose').value || 0, -180, 180);
  saveVolets(); renderVoletsSettings(); extKey = ''; renderAll();
};
['#fVol', '#fVolOpen', '#fVolClose'].forEach(id => $(id).addEventListener('change', onVol));
$('#bSet').addEventListener('click', renderVoletsSettings);
