'use strict';
// ---------- Phase 5 : alertes et widgets Android ----------
// Les alertes tournent dans le service natif (appli fermée comprise) ; l'appli lui transmet
// ses réglages et les noms des capteurs. Les widgets reçoivent un instantané (valeurs, noms,
// couleurs, extérieur) et une mini-carte de chaleur dessinée ici.

const alerts = Object.assign({ on: true, drop: 1.5, dropMin: 10, silentMin: 30, battery: 15, quiet: true, quietFrom: 22 * 60, quietTo: 7 * 60 }, settings.alerts || {});
let alKey = '', wAt = 0, wMapAt = 0;
const toHm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const fromHm = s => { const [h, m] = (s || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
function followedNames() { const o = {}; for (const s of sensors.values()) if (!s.virt) o[s.id] = dispName(s); return o; }
function pushAlerts(force) {
  const cfg = { ...alerts, names: followedNames() }, key = JSON.stringify(cfg);
  if (!BG || !BG.setAlerts || (!force && key === alKey)) return;
  alKey = key; BG.setAlerts({ config: cfg }).catch(e => log('Alertes : ' + (e.message || e)));
}
function renderAlertSettings() {
  if (!$('#fAl')) return;
  $('#fAl').checked = alerts.on; $('#fAlDrop').value = alerts.drop; $('#fAlDropMin').value = alerts.dropMin;
  $('#fAlMute').value = alerts.silentMin; $('#fAlBatt').value = alerts.battery; $('#fAlQuiet').checked = alerts.quiet;
  $('#fAlQFrom').value = toHm(alerts.quietFrom); $('#fAlQTo').value = toHm(alerts.quietTo);
  $('#alStat').textContent = !BG ? 'Disponible dans l\'appli Android seulement.'
    : !settings.bg ? 'Activez « Enregistrer en arrière-plan » pour recevoir les alertes appli fermée.'
    : `Chute de ${fmt(alerts.drop)} °C en ${alerts.dropMin} min, capteur muet ${alerts.silentMin} min, pile sous ${alerts.battery} %` + (alerts.quiet ? `, sans son de ${toHm(alerts.quietFrom)} à ${toHm(alerts.quietTo)}.` : '.');
}
document.addEventListener('change', e => {
  const id = e.target.id; if (!/^fAl/.test(id)) return;
  alerts.on = $('#fAl').checked; alerts.drop = Math.max(0.5, +$('#fAlDrop').value || 1.5); alerts.dropMin = Math.max(5, +$('#fAlDropMin').value || 10);
  alerts.silentMin = Math.max(0, +$('#fAlMute').value || 0); alerts.battery = clamp(+$('#fAlBatt').value || 0, 0, 100); alerts.quiet = $('#fAlQuiet').checked;
  alerts.quietFrom = fromHm($('#fAlQFrom').value); alerts.quietTo = fromHm($('#fAlQTo').value);
  settings.alerts = alerts; saveSettings(); pushAlerts(true); renderAlertSettings();
});
$('#bSet').addEventListener('click', renderAlertSettings);

// ----- mini-carte : plan + carte de chaleur + températures, en PNG -----
function miniMap(width = 640) {
  const img = $('#planImg'), heat = $('#heat'), wrap = $('#planWrap');
  if (!img || !img.complete || !img.naturalWidth || !wrap) return null;
  const W = width, H = Math.round(width * img.naturalHeight / img.naturalWidth), cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  c.fillStyle = '#0d1117'; c.fillRect(0, 0, W, H);
  c.globalAlpha = 0.85; c.drawImage(img, 0, 0, W, H); c.globalAlpha = 1;
  if (heat && !heat.hidden && heat.width) c.drawImage(heat, 0, 0, W, H);
  c.font = `600 ${Math.round(W / 34)}px system-ui,sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
  for (const s of sensors.values()) {
    if (!s.m.pos) continue; const t = tc(s); if (t == null) continue;
    const x = s.m.pos.x * W, y = s.m.pos.y * H, txt = fmt(t) + '°', w = c.measureText(txt).width + 12, h = W / 22;
    c.fillStyle = '#0d1117e6'; c.strokeStyle = tempColor(t); c.lineWidth = 2; c.beginPath(); c.roundRect(x - w / 2, y - h / 2, w, h, h / 2); c.fill(); c.stroke();
    c.fillStyle = '#e6edf3'; c.fillText(txt, x, y + 1);
  }
  try { return cv.toDataURL('image/png'); } catch { return null; }
}
function pushWidgets() {
  if (!BG || !BG.updateWidgets) return;
  const now = Date.now(); if (now - wAt < 60e3) return; wAt = now;
  const list = [...sensors.values()].filter(s => !s.virt), E = sensors.get('EXT');
  const snap = {
    names: Object.fromEntries(list.map(s => [s.id, dispName(s)])), colors: Object.fromEntries(list.map(s => [s.id, s.m.color])),
    // corrections d'étalonnage : le widget les applique aux mesures brutes reçues par le service
    off: Object.fromEntries(list.map(s => [s.id, s.m.ot || 0])), offH: Object.fromEntries(list.map(s => [s.id, s.m.oh || 0])),
    order: list.map(s => s.id), rows: list.filter(s => s.t != null).map(s => ({ id: s.id, t: tc(s), h: hc(s), b: s.b ?? 0, ts: s.ts })),
    ext: E && E.t != null ? { t: tc(E), h: hc(E) } : null, mapTs: wMapAt
  };
  let map = null;
  if (now - wMapAt > 5 * 60e3 && document.visibilityState === 'visible') { const u = miniMap(); if (u) { map = u.split(',')[1]; wMapAt = snap.mapTs = now; } }
  BG.updateWidgets({ snap, map }).catch(e => log('Widgets : ' + (e.message || e)));
}
// branché sur renderAll via le hook ci-dessous
function natifTick() { pushAlerts(false); pushWidgets(); }
bootDone.then(() => { natifTick(); setInterval(natifTick, 60e3); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { wAt = 0; natifTick(); } });
