'use strict';
// ---------- Sauvegarde et restauration ----------
// Un fichier .json.gz : réglages (localStorage g5075.* et gvSeen:*), mesures brutes (90 jours),
// moyennes au quart d'heure (3 ans), historique Netatmo (lignes « n » : ts, sc, tin, sp, on ; nV = 2 : ts sur la
// demi-heure ronde) et état du service (diag). La restauration remplace les réglages et FUSIONNE les mesures
// (celles déjà présentes, à 2 s près, ne sont pas dupliquées), puis recharge l'appli.

const BK_FMT = 'govee-suivi-sauvegarde', BK_LAST = 'g5075.lastBackup';
const bkKeys = () => Object.keys(localStorage).filter(k => /^g5075\./.test(k) || /^gvSeen:/.test(k));
const bkGz = typeof CompressionStream === 'function';

function bkStat(txt) {
  const el = $('#bkStat'); if (!el) return;
  if (txt != null) { el.textContent = txt; return; }
  const last = store.get(BK_LAST, 0);
  el.textContent = last ? `Dernière sauvegarde : ${new Date(last).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })}` + (Date.now() - last > 30 * 86400e3 ? ' (plus d\'un mois : pense à en refaire une).' : '.')
    : 'Aucune sauvegarde faite depuis ce téléphone.';
}

// lit tout un magasin IndexedDB, par lots, en appelant fn(valeur)
const bkScan = (name, fn) => new Promise(res => {
  if (!db || !db.objectStoreNames.contains(name)) return res(0);
  let n = 0;
  try {
    const rq = db.transaction(name).objectStore(name).openCursor();
    rq.onsuccess = () => { const c = rq.result; if (c) { fn(c.value); n++; c.continue(); } else res(n); };
    rq.onerror = () => res(n);
  } catch { res(n); }
});

// version de l'APK, écrite par la CI (www/version.json) ; absente d'une version de travail
let bkVersion = null;
fetch('version.json').then(r => r.ok ? r.json() : null).then(v => { bkVersion = v; }).catch(() => {});
// état du service : journal du pilotage, dernière consigne, plan, récupération des sondes. SANS les
// identifiants Netatmo que le service rend aussi à l'appli.
async function bkDiag() {
  const d = { app: bkVersion, ua: navigator.userAgent }, get = async f => { try { return await f(); } catch { return null; } };
  if (!BG) return d;
  d.service = await get(() => BG.status());
  d.sondes = await get(() => BG.historyStatus());
  const p = BG.pacPilotStatus ? await get(() => BG.pacPilotStatus()) : null;
  if (p) d.pilotage = Object.fromEntries(['cfg', 'status', 'last', 'state', 'stateTxt', 'tickAt', 'pausedUntil', 'takeoverUntil', 'approvedUntil', 'failSince', 'planAt', 'planSrc', 'bgTry', 'bgErr', 'log'].map(k => [k, p[k]]));
  return d;
}
async function makeBackup() {
  bkStat('Préparation de la sauvegarde…');
  await dbFlush();
  const parts = [], ids = [], idx = new Map();
  const idOf = id => { if (!idx.has(id)) { idx.set(id, ids.length); ids.push(id); } return idx.get(id); };
  const ls = {}; for (const k of bkKeys()) ls[k] = localStorage.getItem(k);
  // mesures : [capteur, ts, t, h, batterie, rssi, vent, rayonnement, direct] ; une ligne JSON par lot de 5000
  let rows = [], nS = 0, nQ = 0;
  const flush = (kind) => { if (rows.length) { parts.push(JSON.stringify({ [kind]: rows }) + '\n'); rows = []; } };
  nS = await bkScan('samples', r => { rows.push([idOf(r.id), r.ts, r.t, r.h, r.b ?? null, r.r ?? null, r.w ?? null, r.g ?? null, r.gd ?? null]); if (rows.length >= 5000) flush('s'); });
  flush('s');
  nQ = await bkScan('q15', r => { rows.push([idOf(r.id), r.k, r.st, r.c, r.sh, r.ch, r.sg, r.sd, r.cg]); if (rows.length >= 5000) flush('q'); });
  flush('q');
  // historique Netatmo (thermostat, consigne, chauffe : une ligne par demi-heure), s'il est relié
  let nN = 0;
  if (typeof pacRange === 'function') for (const r of await pacRange(0, Date.now() + 86400e3)) { rows.push([r.ts, r.sc ?? null, r.tin ?? null, r.sp ?? null, r.on ?? null]); nN++; if (rows.length >= 5000) flush('n'); }
  flush('n');
  // consommation Linky (lignes « l » : ts, sc, w) ; jamais le code personnel ni le numéro du compteur
  if (typeof lkRange === 'function') for (const r of await lkRange(0, Date.now())) { rows.push([r.ts, r.sc, r.w]); if (rows.length >= 5000) flush('l'); }
  flush('l');
  const head = JSON.stringify({ fmt: BK_FMT, v: 1, at: Date.now(), ids, ls, nS, nQ, nN, nV: 2, diag: await bkDiag() }) + '\n';
  let blob = new Blob([head, ...parts], { type: 'application/json' }), ext = 'json';
  if (bkGz) { blob = await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob(); ext = 'json.gz'; }
  const fname = `govee-suivi-sauvegarde-${new Date().toISOString().slice(0, 10)}.${ext}`;
  await shareBlob(new Blob([blob], { type: bkGz ? 'application/gzip' : 'application/json' }), fname, 'Sauvegarde Govee Suivi');
  store.set(BK_LAST, Date.now());
  bkStat(`${nS.toLocaleString('fr-FR')} mesures et ${nQ.toLocaleString('fr-FR')} moyennes sauvegardées (${(blob.size / 1048576).toFixed(1).replace('.', ',')} Mo).`);
}

async function readBackup(file) {
  let stream = file.stream();
  const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  if (magic[0] === 0x1f && magic[1] === 0x8b) {
    if (typeof DecompressionStream !== 'function') throw new Error('fichier compressé illisible sur cet appareil');
    stream = stream.pipeThrough(new DecompressionStream('gzip'));
  }
  const lines = (await new Response(stream).text()).split('\n').filter(Boolean);
  const head = JSON.parse(lines[0] || '{}');
  if (head.fmt !== BK_FMT) throw new Error('ce fichier n\'est pas une sauvegarde Govee Suivi');
  return { head, lines: lines.slice(1) };
}

// ajoute à IndexedDB les mesures absentes (à 2 s près), par lots
async function restoreSamples(ids, list) {
  const have = new Map();
  await bkScan('samples', r => { let a = have.get(r.id); if (!a) have.set(r.id, a = []); a.push(r.ts); });
  for (const a of have.values()) a.sort((x, y) => x - y);
  const near = (a, ts) => { if (!a) return false; let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < ts) lo = m + 1; else hi = m; } return (lo < a.length && a[lo] - ts < 2000) || (lo > 0 && ts - a[lo - 1] < 2000); };
  const keep = Date.now() - RAW_KEEP;
  let added = 0, minTs = Infinity;
  for (let i = 0; i < list.length; i += 5000) {
    const batch = [];
    for (const r of list.slice(i, i + 5000)) {
      const id = ids[r[0]], ts = r[1]; if (ts < keep || near(have.get(id), ts)) continue;
      const o = { id, ts, t: r[2], h: r[3], b: r[4], r: r[5] };
      if (r[6] != null) o.w = r[6]; if (r[7] != null) o.g = r[7]; if (r[8] != null) o.gd = r[8];
      batch.push(o); if (ts < minTs) minTs = ts;
    }
    if (!batch.length) continue;
    await new Promise(res => { const tx = db.transaction('samples', 'readwrite'), os = tx.objectStore('samples'); for (const o of batch) os.add(o); tx.oncomplete = tx.onerror = tx.onabort = res; });
    added += batch.length;
  }
  return { added, minTs };
}
async function restoreQ15(ids, list) {
  if (!q15Ok()) return 0;
  for (let i = 0; i < list.length; i += 5000) {
    await new Promise(res => {
      const tx = db.transaction('q15', 'readwrite'), os = tx.objectStore('q15');
      for (const r of list.slice(i, i + 5000)) os.put({ id: ids[r[0]], k: r[1], st: r[2], c: r[3], sh: r[4], ch: r[5], sg: r[6], sd: r[7], cg: r[8] });
      tx.oncomplete = tx.onerror = tx.onabort = res;
    });
  }
  return list.length;
}

async function restoreBackup(file) {
  bkStat('Lecture de la sauvegarde…');
  const { head, lines } = await readBackup(file);
  const when = new Date(head.at).toLocaleString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (!confirm(`Restaurer la sauvegarde du ${when} (${(head.nS || 0).toLocaleString('fr-FR')} mesures) ?\n\nLes réglages, le plan et le calque actuels seront remplacés. Les mesures seront ajoutées à celles du téléphone, sans doublon. L'appli redémarrera ensuite.`)) { bkStat(); return; }
  if (!db) throw new Error('stockage local indisponible');
  const S = [], Q = [], N = [], K = [];
  for (const l of lines) { const o = JSON.parse(l); if (o.s) for (const r of o.s) S.push(r); if (o.q) for (const r of o.q) Q.push(r); if (o.n) for (const r of o.n) N.push(r); if (o.l) for (const r of o.l) K.push(r); }
  bkStat(`Restauration de ${S.length.toLocaleString('fr-FR')} mesures…`);
  const { added } = await restoreSamples(head.ids, S);
  const nq = await restoreQ15(head.ids, Q);
  if (N.length && typeof pacPut === 'function') {
    const rows = N.map(r => ({ ts: r[0], sc: r[1], tin: r[2], sp: r[3], on: r[4] }));
    await pacPut(head.nV >= 2 ? rows : ppRealign(rows));      // sauvegarde d'avant le 23/12/2026 : dates à recaler
  }
  if (K.length && typeof lkPut === 'function') await lkPut(K.map(r => ({ ts: r[0], sc: r[1], w: r[2] })));
  // réglages : on remplace ; l'état des moyennes est remis à zéro pour tout recalculer à partir des mesures
  for (const k of bkKeys()) if (!(k in head.ls)) localStorage.removeItem(k);
  for (const [k, v] of Object.entries(head.ls)) { try { localStorage.setItem(k, v); } catch {} }
  localStorage.removeItem('g5075.q15');
  { const s = store.get('g5075.settings', {}); s.pac = { ...(s.pac || {}), gridV: 2 }; store.set('g5075.settings', s); }   // déjà recalé ci-dessus
  log(`Sauvegarde du ${when} restaurée : ${added} mesure(s) ajoutée(s), ${nq} moyenne(s)`);
  toast(`${added.toLocaleString('fr-FR')} mesure(s) restaurée(s), redémarrage…`);
  setTimeout(() => location.reload(), 1200);
}

$('#bBackup').addEventListener('click', () => makeBackup().catch(e => { bkStat(); toast('Sauvegarde impossible : ' + (e.message || e)); }));
$('#bRestore').addEventListener('click', () => { $('#restFile').value = ''; $('#restFile').click(); });
$('#restFile').addEventListener('change', e => { const f = e.target.files[0]; if (f) restoreBackup(f).catch(err => { bkStat(); toast('Restauration impossible : ' + (err.message || err)); }); });
$('#bSet').addEventListener('click', () => bkStat());
