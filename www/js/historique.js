'use strict';
// ---------- Mémoire interne des sondes H5075 (téléchargement Bluetooth) ----------
// La sonde garde 20 jours de relevés, un par minute. Protocole (cf. Heckie75/govee-h5075-thermo-hygrometer
// et wcbonner/GoveeBTTempLogger) : service « INTELLI_ROCKS_HW », commande 33 01 [début][fin] en minutes
// dans le passé sur …2012, relevés par paquets de 6 sur …2013, fin signalée par EE 01 [nb messages] sur …2012.

const GV = {
  svc: '494e5445-4c4c-495f-524f-434b535f4857',
  info: '494e5445-4c4c-495f-524f-434b535f2011',
  cmd: '494e5445-4c4c-495f-524f-434b535f2012',
  data: '494e5445-4c4c-495f-524f-434b535f2013',
  MAX_MIN: 28800 // 20 jours
};

// trame de 20 octets, complétée par des zéros, dernier octet = XOR des 19 premiers
function gvFrame(bytes) {
  const f = new Uint8Array(20); f.set(bytes.slice(0, 19));
  let x = 0; for (let i = 0; i < 19; i++) x ^= f[i]; f[19] = x;
  return f;
}
const gvHex = u => [...u].map(b => b.toString(16).padStart(2, '0')).join('');
const gvBytes = dv => dv ? [...new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)] : [];

// 3 octets big-endian, même codage que les annonces ; null si relevé absent
function gvDecode3(b0, b1, b2) {
  if (b0 === 0xff) return null;
  let v = (b0 << 16) | (b1 << 8) | b2;
  const neg = !!(v & 0x800000); v &= 0x7FFFFF;
  let t = Math.floor(v / 1000) / 10; if (neg) t = -t;
  const h = (v % 1000) / 10;
  return t < -40 || t > 85 || h < 0 || h > 100 ? null : { t, h };
}
// une notification de données → relevés horodatés (t0 = heure de la demande)
function gvParseData(u, t0) {
  if (u.length < 5) return [];
  const back = (u[0] << 8) | u[1], out = [];
  for (let i = 0; i < 6 && 2 + 3 * i + 2 < u.length; i++) {
    const p = gvDecode3(u[2 + 3 * i], u[3 + 3 * i], u[4 + 3 * i]); if (!p) continue;
    out.push({ ts: t0 - (back - i) * 60e3, t: p.t, h: p.h });
  }
  return out;
}

// minutes à demander selon le choix : 'gap' = depuis le plus ancien trou des 20 derniers jours.
// (Avant : depuis la dernière mesure, ce qui ne comblait rien quand l'appli avait déjà repris
// l'enregistrement : la dernière mesure datait de quelques secondes, le trou restait au milieu.)
const GV_HOLE = 12 * 60e3;                  // écart entre deux mesures compté comme un trou
const gvSeen = id => { try { return JSON.parse(localStorage.getItem('gvSeen:' + id)) || null; } catch { return null; } };
function gvMarkSeen(id, from, to) { try { localStorage.setItem('gvSeen:' + id, JSON.stringify({ from, to })); } catch {} }
// plus ancien trou à combler : ignore ceux qu'une lecture complète précédente a déjà couverts
async function gvOldestHole(s) {
  const now = Date.now(), from = now - GV.MAX_MIN * 60e3 + 5 * 60e3;
  let rows = s.data;
  if (!rows.length || rows[0].ts > from) {
    const db = (await dbRange(from)).filter(r => r.id === s.id).sort((a, b) => a.ts - b.ts);
    if (db.length >= rows.length) rows = db;
  }
  if (!rows.length) return from;
  const seen = gvSeen(s.id);
  const i0 = lowerBound(rows, from);
  if (i0 >= rows.length) return from;
  let prev = rows[i0].ts;
  for (let i = i0 + 1; i <= rows.length; i++) {
    const ts = i < rows.length ? rows[i].ts : now;
    if (ts - prev > GV_HOLE && !(seen && prev >= seen.from && ts <= seen.to)) return prev;
    prev = ts;
  }
  return null;
}
async function gvSpanMinutes(s, mode) {
  if (mode === 'gap') {
    const hole = await gvOldestHole(s);
    if (hole == null) return 0;
    return Math.min(GV.MAX_MIN, Math.max(5, Math.ceil((Date.now() - hole) / 60e3) + 3));
  }
  return Math.min(GV.MAX_MIN, Math.max(5, +mode || 60));
}

// ----- chiffrement des sondes récentes : AES-128-ECB (octets 0-15) + RC4 (octets 16-19), même clé -----
const gvAes = (() => {
  const S = new Uint8Array(256), SI = new Uint8Array(256);
  { let p = 1, q = 1;
    do {
      p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0);
      q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09;
      const x = q ^ ((q << 1) | (q >> 7)) & 0xff ^ ((q << 2) | (q >> 6)) & 0xff ^ ((q << 3) | (q >> 5)) & 0xff ^ ((q << 4) | (q >> 4)) & 0xff;
      S[p] = (x ^ 0x63) & 0xff;
    } while (p !== 1);
    S[0] = 0x63; for (let i = 0; i < 256; i++) SI[S[i]] = i; }
  const xt = b => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 0xff;
  const mul = (a, b) => { let r = 0; while (b) { if (b & 1) r ^= a; a = xt(a); b >>= 1; } return r; };
  function expand(key) {
    const w = new Uint8Array(176); w.set(key);
    for (let i = 16, rc = 1; i < 176; i += 4) {
      let t = w.slice(i - 4, i);
      if (i % 16 === 0) { t = [S[t[1]] ^ rc, S[t[2]], S[t[3]], S[t[0]]]; rc = xt(rc); }
      for (let j = 0; j < 4; j++) w[i + j] = w[i - 16 + j] ^ t[j];
    }
    return w;
  }
  const add = (s, w, r) => { for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i]; };
  function enc(block, key) {
    const w = expand(key), s = Uint8Array.from(block); add(s, w, 0);
    for (let r = 1; r <= 10; r++) {
      for (let i = 0; i < 16; i++) s[i] = S[s[i]];
      const t = Uint8Array.from(s); for (let c = 0; c < 4; c++) for (let rr = 0; rr < 4; rr++) s[c * 4 + rr] = t[((c + rr) % 4) * 4 + rr];
      if (r < 10) for (let c = 0; c < 4; c++) { const a = s.slice(c * 4, c * 4 + 4);
        s[c * 4] = xt(a[0]) ^ xt(a[1]) ^ a[1] ^ a[2] ^ a[3]; s[c * 4 + 1] = a[0] ^ xt(a[1]) ^ xt(a[2]) ^ a[2] ^ a[3];
        s[c * 4 + 2] = a[0] ^ a[1] ^ xt(a[2]) ^ xt(a[3]) ^ a[3]; s[c * 4 + 3] = xt(a[0]) ^ a[0] ^ a[1] ^ a[2] ^ xt(a[3]); }
      add(s, w, r);
    }
    return s;
  }
  function dec(block, key) {
    const w = expand(key), s = Uint8Array.from(block); add(s, w, 10);
    for (let r = 9; r >= 0; r--) {
      const t = Uint8Array.from(s); for (let c = 0; c < 4; c++) for (let rr = 0; rr < 4; rr++) s[((c + rr) % 4) * 4 + rr] = t[c * 4 + rr];
      for (let i = 0; i < 16; i++) s[i] = SI[s[i]];
      add(s, w, r);
      if (r > 0) for (let c = 0; c < 4; c++) { const a = s.slice(c * 4, c * 4 + 4);
        for (let k = 0; k < 4; k++) s[c * 4 + k] = mul(a[k], 14) ^ mul(a[(k + 1) % 4], 11) ^ mul(a[(k + 2) % 4], 13) ^ mul(a[(k + 3) % 4], 9); }
    }
    return s;
  }
  function rc4(data, key) {
    const st = new Uint8Array(256); for (let i = 0; i < 256; i++) st[i] = i;
    for (let i = 0, j = 0; i < 256; i++) { j = (j + st[i] + key[i % key.length]) & 255; [st[i], st[j]] = [st[j], st[i]]; }
    const out = new Uint8Array(data.length);
    for (let k = 0, i = 0, j = 0; k < data.length; k++) { i = (i + 1) & 255; j = (j + st[i]) & 255; [st[i], st[j]] = [st[j], st[i]]; out[k] = data[k] ^ st[(st[i] + st[j]) & 255]; }
    return out;
  }
  const pack = (a, b) => { const o = new Uint8Array(20); o.set(a); o.set(b, 16); return o; };
  return {
    encrypt: (p, key) => pack(enc(p.slice(0, 16), key), rc4(p.slice(16, 20), key)),
    decrypt: (c, key) => pack(dec(c.slice(0, 16), key), rc4(c.slice(16, 20), key))
  };
})();

let gvBusy = false;
const GV_AUTH = { svc: '00010203-0405-0607-0809-0a0b0c0d1910', notify: '00010203-0405-0607-0809-0a0b0c0d2b10', write: '00010203-0405-0607-0809-0a0b0c0d2b11' };
const GV_PSK = Uint8Array.from('MakingLifeSmarte', c => c.charCodeAt(0)); // clé fixe de l'appli Govee Home
const gvWait = (ms, ok) => new Promise(res => { const t0 = Date.now(); const it = setInterval(() => { if (ok() || Date.now() - t0 > ms) { clearInterval(it); res(ok()); } }, 50); });

// Télécharge `minutes` de mémoire. onProg(reçus, attendus). Retourne { rows, complete, msgs, expected, ms }.
// Les sondes récentes (service 00010203-…-1910) exigent d'abord une poignée de main chiffrée :
// TX1 = E7 01 chiffré avec la clé fixe → la sonde renvoie la clé de session (octets 2 à 17),
// TX2 = E7 02, puis tous les échanges sur …2011/2012/2013 sont chiffrés avec la clé de session.
async function gvDownload(s, minutes, onProg) {
  if (!BLE) throw new Error("disponible dans l'appli Android seulement");
  const id = s.id, name = dispName(s), started = Date.now();
  const expected = Math.ceil(minutes / 6);
  const subs = [];
  let t0 = 0, msgs = 0, done = null, startedTx = false, lastAt = 0, disc = false, key = null, rx1 = null, rx2 = false;
  const rows = [];
  const dec = u => key ? [...gvAes.decrypt(Uint8Array.from(u), key)] : u;
  const listen = async (svc, ch, fn) => {
    subs.push(await BLE.addListener(`notification|${id}|${svc}|${ch}`, e => { try { fn(gvBytes(hexToDV(e && e.value))); } catch (err) { log('  notification illisible : ' + (err.message || err)); } }));
    await BLE.startNotifications({ deviceId: id, service: svc, characteristic: ch });
  };
  const send = (svc, ch, plain, k) => {
    const f = gvFrame(plain);
    return BLE.write({ deviceId: id, service: svc, characteristic: ch, value: gvHex(k ? gvAes.encrypt(f, k) : f) });
  };
  const write = bytes => send(GV.svc, GV.cmd, bytes, key);
  try {
    await BLE.initialize({ androidNeverForLocation: false }).catch(() => {});
    log(`${name} : connexion pour lire la mémoire (${minutes} min)…`);
    subs.push(await BLE.addListener(`disconnected|${id}`, () => { disc = true; }));
    await BLE.connect({ deviceId: id, timeout: 15000 });
    let uuids = [];
    try { uuids = ((await BLE.getServices({ deviceId: id })).services || []).map(x => String(x.uuid).toLowerCase()); } catch {}
    const crypt = uuids.includes(GV_AUTH.svc);
    log(`${name} : connecté, ${uuids.length} service(s)` + (crypt ? ', sonde chiffrée' : '') + (uuids.length && !uuids.includes(GV.svc) ? ', service Govee absent !' : ''));
    await listen(GV.svc, GV.info, u => log(`  …2011 ← ${gvHex(dec(u))}`));
    await listen(GV.svc, GV.cmd, raw => {
      const u = dec(raw);
      if (u[0] === 0x33 && u[1] === 0x01) { startedTx = true; log(`${name} : transfert commencé`); }
      else if (u[0] === 0xee && u[1] === 0x01) { done = (u[2] << 8) | u[3]; log(`${name} : fin annoncée, ${done} message(s)`); }
      else if (u[0] !== 0xaa) log(`  …2012 ← ${gvHex(u)}`);
    });
    await listen(GV.svc, GV.data, raw => {
      const u = dec(raw);
      msgs++; lastAt = Date.now();
      for (const r of gvParseData(u, t0)) rows.push(r);
      if (msgs === 1) log(`  1er paquet : ${gvHex(u)}`);
      if (msgs % 75 === 0) write([0xaa, 0x01]).catch(() => {}); // garde la connexion
      if (onProg) onProg(msgs, expected);
    });
    if (crypt) {
      await listen(GV_AUTH.svc, GV_AUTH.notify, raw => {
        const u = [...gvAes.decrypt(Uint8Array.from(raw), GV_PSK)];
        if (u[0] === 0xe7 && u[1] === 0x01) rx1 = Uint8Array.from(u.slice(2, 18));
        else if (u[0] === 0xe7 && u[1] === 0x02) rx2 = true;
        else log(`  …2b10 ← ${gvHex(u)}`);
      });
      await send(GV_AUTH.svc, GV_AUTH.write, [0xe7, 0x01], GV_PSK);
      if (!(await gvWait(5000, () => rx1 || disc))) throw new Error('la sonde n\'a pas envoyé de clé de session');
      if (disc) throw new Error('coupure pendant l\'authentification');
      await send(GV_AUTH.svc, GV_AUTH.write, [0xe7, 0x02], GV_PSK);
      await gvWait(3000, () => rx2 || disc);
      key = rx1;
      log(`${name} : authentifié` + (rx2 ? '' : ' (sans confirmation E7 02)'));
    }
    t0 = Math.floor(Date.now() / 60e3) * 60e3; lastAt = Date.now();
    await write([0x33, 0x01, minutes >> 8, minutes & 0xff, 0, 1]);
    // attente : fin annoncée, coupure, 15 s sans paquet, ou 6 min au total
    while (done == null && !disc) {
      await new Promise(r => setTimeout(r, 200));
      const now = Date.now();
      if (now - lastAt > 15000) { log(`${name} : plus rien reçu depuis 15 s`); break; }
      if (now - t0 > 6 * 60e3) { log(`${name} : délai total dépassé`); break; }
    }
    if (disc) log(`${name} : la sonde a coupé la connexion`);
    if (!startedTx && !msgs) log(`${name} : aucune réponse à la commande 33 01`);
  } finally {
    for (const l of subs) { try { await l.remove(); } catch {} }
    try { await BLE.disconnect({ deviceId: id }); } catch {}
  }
  rows.sort((a, b) => a.ts - b.ts);
  const complete = done != null && done === msgs;
  if (complete && t0) gvMarkSeen(id, t0 - minutes * 60e3, t0);
  log(`${name} : ${msgs} paquet(s), ${rows.length} relevé(s) en ${Math.round((Date.now() - started) / 1000)} s` + (complete ? '' : ' (incomplet)'));
  return { rows, complete, msgs, expected, ms: Date.now() - started };
}

// enregistre les relevés téléchargés en ne comblant que les trous
async function gvSave(s, rows) {
  const min = Date.now() - 90 * 86400e3;
  const arr = rows.filter(r => r.ts >= min && r.ts <= Date.now()).map(r => ({ id: s.id, ts: r.ts, t: r.t, h: r.h, b: null, r: null }));
  return mergeSamples(s, arr, 50e3);
}

// la récupération automatique du service Android occupe peut-être déjà les sondes : deux connexions à la fois échouent
async function gvNativeBusy() {
  if (!BG || !BG.historyStatus) return false;
  try { return !!(await BG.historyStatus()).busy; } catch { return false; }
}
async function gvRun() {
  const s = sensors.get(editId); if (!s || gvBusy) return;
  const st = $('#histStat'), btn = $('#sHist');
  if (await gvNativeBusy()) { st.textContent = 'La récupération automatique est en cours : réessaie dans quelques minutes.'; return; }
  const minutes = await gvSpanMinutes(s, $('#fHistSpan').value);
  if (!minutes) { st.textContent = 'Aucun trou dans les mesures des 20 derniers jours : rien à récupérer.'; return; }
  gvBusy = true; btn.disabled = true;
  const dur = m => m >= 1440 ? `${Math.round(m / 144) / 10} j` : m >= 60 ? `${Math.round(m / 6) / 10} h` : `${m} min`;
  st.textContent = `Connexion à la sonde (${dur(minutes)} demandés)…`;
  try {
    const res = await gvDownload(s, minutes, (n, exp) => { st.textContent = `Réception… ${Math.min(100, Math.round(n * 100 / exp))} % (${n}/${exp} paquets)`; });
    if (!res.rows.length) {
      st.textContent = res.msgs ? 'Paquets reçus mais aucun relevé lisible. Le journal Bluetooth (Réglages) contient le détail.'
        : 'La sonde n\'a rien envoyé. Rapproche le téléphone et réessaie ; le journal Bluetooth (Réglages) contient le détail.';
      return;
    }
    const n = await gvSave(s, res.rows);
    const d = ts => new Date(ts).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    st.textContent = `${res.rows.length} relevés lus du ${d(res.rows[0].ts)} au ${d(res.rows[res.rows.length - 1].ts)} en ${Math.round(res.ms / 1000)} s. `
      + `${n} ajouté(s), ${res.rows.length - n} déjà couverts.` + (res.complete ? '' : ' Transfert interrompu avant la fin : relance pour compléter.');
    toast(`${n} mesure(s) récupérée(s) de « ${dispName(s)} »`);
    renderAll();
  } catch (e) {
    st.textContent = 'Échec : ' + (e.message || e); log(`${dispName(s)} : échec lecture mémoire (${e.message || e})`);
  } finally { gvBusy = false; btn.disabled = false; }
}

// ----- interface : section dans « Réglages du capteur » -----
(function gvUi() {
  const dlg = $('#dlgSensor'); if (!dlg) return;
  const box = document.createElement('div');
  box.id = 'histBox';
  box.innerHTML = `<label for="fHistSpan">Mémoire de la sonde (20 jours max.)</label>
    <div style="display:grid;grid-template-columns:1fr auto;gap:8px;align-items:center">
      <select id="fHistSpan">
        <option value="gap">Combler les trous</option>
        <option value="180">3 dernières heures</option>
        <option value="1440" selected>24 dernières heures</option>
        <option value="10080">7 derniers jours</option>
        <option value="28800">Tout (20 jours)</option>
      </select>
      <button class="btn" id="sHist" type="button">Récupérer</button>
    </div>
    <p class="small" id="histStat" style="margin:6px 0 0">Seules les périodes sans mesure sont complétées.</p>`;
  dlg.insertBefore(box, dlg.querySelector('.actions'));
  $('#sHist').addEventListener('click', gvRun);
  const refresh = () => {
    $('#histStat').textContent = !BLE ? 'Disponible dans l\'appli Android seulement.'
      : gvBusy ? $('#histStat').textContent : 'Seules les périodes sans mesure sont complétées. Garde le téléphone près de la sonde.';
    $('#sHist').disabled = !BLE || gvBusy;
  };
  $('#detEdit').addEventListener('click', refresh);
  // raccourci depuis la fiche d'une sonde (toucher la sonde sur le plan ou son nom)
  const go = document.createElement('button');
  go.className = 'btn'; go.id = 'detHist'; go.type = 'button'; go.innerHTML = ic('dl') + 'Récupérer la mémoire';
  $('#dlgDet .actions').insertBefore(go, $('#detEdit'));
  go.addEventListener('click', () => { $('#detEdit').click(); requestAnimationFrame(() => $('#histBox').scrollIntoView({ block: 'center' })); });
})();

// ---------- Récupération des 4 sondes d'un coup (bouton au-dessus de la carte) ----------
const realSensors = () => [...sensors.values()].filter(s => !s.virt);
async function gvRunAll(mode) {
  if (gvBusy) return;
  const list = realSensors(), st = $('#histAllStat'), btn = $('#bHistAll');
  if (!list.length) return toast('Aucune sonde suivie');
  if (await gvNativeBusy()) return toast('La récupération automatique est déjà en cours');
  gvBusy = true; btn.disabled = true; st.hidden = false;
  const res = [];
  let added = 0, read = 0;
  try {
    for (let i = 0; i < list.length; i++) {
      const s = list[i], minutes = await gvSpanMinutes(s, mode), pre = `${i + 1}/${list.length} · ${dispName(s)}`;
      if (!minutes) { res.push(`${dispName(s)} complète`); continue; }
      st.textContent = `${pre} : connexion…`;
      let r = null;
      for (let k = 0; k < 2 && !r; k++) {
        try { r = await gvDownload(s, minutes, (n, exp) => { st.textContent = `${pre} : ${Math.min(100, Math.round(n * 100 / exp))} %`; }); }
        catch (e) { log(`${dispName(s)} : échec lecture mémoire (${e.message || e})`); if (k === 0) { st.textContent = `${pre} : nouvel essai…`; await new Promise(z => setTimeout(z, 2500)); } }
        if (r && !r.rows.length && k === 0) { r = null; await new Promise(z => setTimeout(z, 2500)); }
      }
      if (r && r.rows.length) {
        const n = await gvSave(s, r.rows); added += n; read += r.rows.length;
        res.push(`${dispName(s)} ${n}` + (r.complete ? '' : ' (incomplet)'));
      } else res.push(`${dispName(s)} échec`);
      renderAll();
      await new Promise(z => setTimeout(z, 1200));
    }
    st.textContent = `${read} relevés lus, ${added} ajoutés : ` + res.join(' · ');
    toast(`${added} mesure(s) récupérée(s) sur ${list.length} sonde(s)`);
  } finally { gvBusy = false; btn.disabled = false; }
}
(function gvAllUi() {
  const panel = $('#rgHist'); if (!panel) return;
  if (!BLE) { panel.insertAdjacentHTML('beforeend', '<p class="small" style="margin:0">Lecture de la mémoire interne des sondes (20 jours) : disponible dans l\'appli Android seulement.</p>'); return; }
  const bar = document.createElement('div');
  bar.id = 'histAllBar';
  bar.style.cssText = 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:0';
  bar.innerHTML = `<button class="btn" id="bHistAll" type="button">${ic('dl')}Récupérer les 4 sondes</button>
    <select id="fHistAll" style="width:auto;padding:8px">
      <option value="gap" selected>combler les trous</option>
      <option value="180">3 dernières heures</option>
      <option value="1440">24 dernières heures</option>
      <option value="10080">7 derniers jours</option>
      <option value="28800">20 jours</option>
    </select>
    <span class="small" id="histAllStat" hidden style="flex-basis:100%"></span>`;
  panel.appendChild(bar);
  $('#bHistAll').addEventListener('click', () => gvRunAll($('#fHistAll').value));
})();

// ---------- Récupération automatique planifiée (service natif, appli fermée comprise) ----------
const histCfg = Object.assign({ on: false, every: 24, at: 3 * 60 }, settings.histAuto || {});
const gvHm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
function histPush() {
  if (!BG || !BG.setHistory) return Promise.resolve(null);
  const list = realSensors().map(s => ({ id: s.id, name: dispName(s) }));
  return BG.setHistory({ ...histCfg, sensors: list }).catch(e => { log('Récupération auto : ' + (e.message || e)); return null; });
}
async function histRender(st) {
  const el = $('#histAutoStat'); if (!el) return;
  if (!BG || !BG.historyStatus) { el.textContent = 'Disponible dans l\'appli Android seulement.'; return; }
  try { st = st || await BG.historyStatus(); } catch { st = null; }
  if (!st) { el.textContent = ''; return; }
  const d = ts => new Date(ts).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const parts = [];
  if (st.busy) parts.push('Récupération en cours…');
  if (st.on && st.next) parts.push(`Prochaine : ${d(st.next)}` + (st.exact ? '' : ' (heure approximative : alarmes exactes refusées par Android)'));
  if (st.lastTs) parts.push(`Dernière : ${d(st.lastTs)}, ${st.lastTxt}`);
  el.textContent = parts.join('. ') || 'Jamais lancée.';
}
(function histAutoUi() {
  const box = $('#bgBox'); if (!box) return;
  const div = document.createElement('div');
  div.id = 'histAutoBox';
  div.innerHTML = `<label class="chk"><input type="checkbox" id="fHistOn"> Récupérer automatiquement la mémoire des sondes (appli fermée comprise)</label>
    <div class="two">
      <div><label for="fHistEvery">Fréquence</label><select id="fHistEvery">
        <option value="6">Toutes les 6 h</option><option value="12">Toutes les 12 h</option>
        <option value="24">1 fois par jour</option><option value="48">Tous les 2 jours</option><option value="168">1 fois par semaine</option>
      </select></div>
      <div><label for="fHistAt">Heure</label><input type="time" id="fHistAt" value="03:00"></div>
    </div>
    <p class="small" id="histAutoStat" style="margin:6px 0 0"></p>
    <p class="small" style="margin:4px 0 0">Chaque sonde n'envoie que ce qui manque depuis la dernière récupération (20 jours au plus). Le téléphone doit être à portée des sondes à l'heure choisie.</p>
    <div class="actions" style="justify-content:flex-start;margin-top:8px"><button class="btn" id="bHistNow" type="button">Lancer maintenant</button></div>`;
  box.appendChild(div);
  const fill = () => { $('#fHistOn').checked = histCfg.on; $('#fHistEvery').value = String(histCfg.every); $("#fHistAt").value = gvHm(histCfg.at); };
  fill();
  const save = async () => {
    histCfg.on = $('#fHistOn').checked; histCfg.every = +$('#fHistEvery').value || 24;
    const [h, m] = ($('#fHistAt').value || '03:00').split(':').map(Number); histCfg.at = (h || 0) * 60 + (m || 0);
    settings.histAuto = { ...histCfg }; saveSettings();
    histRender(await histPush());
  };
  ['fHistOn', 'fHistEvery', 'fHistAt'].forEach(id => $('#' + id).addEventListener('change', save));
  $('#bHistNow').addEventListener('click', async () => {
    await histPush();
    try { histRender(await BG.runHistory({ minutes: 0 })); toast('Récupération lancée en arrière-plan'); } catch (e) { toast('Récupération : ' + (e.message || e)); }
    // les relevés arrivent par le tampon de l'arrière-plan, lu toutes les 15 s
    let k = 0; const it = setInterval(async () => { k++; const st = await BG.historyStatus().catch(() => null); histRender(st); if (!st || !st.busy || k > 60) { clearInterval(it); drainBg(); } }, 5000);
  });
  $('#bSet').addEventListener('click', () => { fill(); histRender(); });
})();
// liste des sondes et noms transmis au service natif au démarrage (les noms peuvent changer)
bootDone.then(() => { if (histCfg.on) histPush(); });
