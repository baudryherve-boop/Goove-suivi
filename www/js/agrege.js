'use strict';
// ---------- Moyennes au quart d'heure, gardées 3 ans ----------
// Les mesures brutes (toutes les 30 s) sont gardées 90 jours. Leurs sommes par quart d'heure
// sont stockées à part (magasin IndexedDB « q15 », clé [id, k], k = numéro du quart d'heure depuis 1970),
// ce qui permet :
//  - aux analyses et à la vue 30 j de lire 3 500 lignes au lieu de 100 000 ;
//  - de garder l'historique bien au-delà des 90 jours (vue « 1 an »).
// Les sommes sont brutes (sans correction d'étalonnage), comme les mesures.
// Tenue à jour : tout ce qui précède « done » est agrégé ; une mesure ancienne ajoutée après coup
// (tampon de l'arrière-plan, mémoire des sondes, import CSV) élargit la plage « dirty » à recalculer.

const Q15 = 15 * 60e3, Q15_KEEP = 3 * 365 * 86400e3, RAW_KEEP = 90 * 86400e3;
const Q15_STATE = 'g5075.q15';
const q15State = Object.assign({ done: 0, dirty: 0 }, store.get(Q15_STATE, {}));
const q15Save = () => store.set(Q15_STATE, q15State);
const q15k = ts => Math.floor(ts / Q15);
let q15Busy = null;

// appelé par mergeSamples quand des mesures anciennes arrivent
function q15Dirty(ts) {
  if (!isFinite(ts) || !q15State.done || ts >= q15State.done) return;
  q15State.dirty = q15State.dirty ? Math.min(q15State.dirty, ts) : ts; q15Save();
}
const q15Ok = () => !!(db && db.objectStoreNames.contains('q15'));

// recalcule les quarts d'heure de [from, to) à partir des mesures brutes, et les écrit (écrase)
function q15Build(from, to) {
  return new Promise(res => {
    const acc = new Map();
    const add = r => {
      if (r.t == null || r.ts >= to) return;
      const k = q15k(r.ts), key = r.id + '|' + k;
      let a = acc.get(key); if (!a) acc.set(key, a = { id: r.id, k, st: 0, c: 0, sh: 0, ch: 0, sg: 0, sd: 0, cg: 0 });
      a.st += r.t; a.c++;
      if (r.h != null) { a.sh += r.h; a.ch++; }
      if (r.g != null) { a.sg += r.g; a.sd += r.gd || 0; a.cg++; }
    };
    const write = () => {
      if (!acc.size) return res(0);
      try {
        const tx = db.transaction('q15', 'readwrite'), os = tx.objectStore('q15');
        for (const a of acc.values()) os.put(a);
        tx.oncomplete = () => res(acc.size); tx.onerror = tx.onabort = () => res(-1);
      } catch { res(-1); }
    };
    try {
      const rq = db.transaction('samples').objectStore('samples').index('ts').openCursor(IDBKeyRange.bound(from, to, false, true));
      rq.onsuccess = () => { const c = rq.result; if (c) { add(c.value); c.continue(); } else write(); };
      rq.onerror = () => res(-1);
    } catch { res(-1); }
  });
}

// met les moyennes à jour jusqu'au début du quart d'heure en cours ; renvoie true si elles sont utilisables
function q15Sync() {
  if (!q15Ok()) return Promise.resolve(false);
  if (q15Busy) return q15Busy;
  q15Busy = (async () => {
    const now = Date.now(), to = q15k(now) * Q15, rawFrom = q15k(now - RAW_KEEP) * Q15 + Q15;
    let from = q15State.done || rawFrom;
    if (q15State.dirty) from = Math.min(from, q15State.dirty);
    from = Math.max(rawFrom, q15k(from) * Q15);
    if (from >= to) return true;
    const t0 = performance.now(), n = await q15Build(from, to);
    if (n < 0) return !!q15State.done;
    q15State.done = to; q15State.dirty = 0; q15Save();
    if (to - from > 86400e3) log(`Moyennes au quart d'heure : ${n} recalculée(s) en ${Math.round(performance.now() - t0)} ms`);
    return true;
  })().finally(() => { q15Busy = null; });
  return q15Busy;
}

// lit les sommes des quarts d'heure de [from, to) : appelle add(r) avec { id, k, st, c, sh, ch, sg, sd, cg }
function q15Read(from, to, add) {
  return new Promise(res => {
    if (!q15Ok()) return res(false);
    try {
      const rq = db.transaction('q15').objectStore('q15').index('k').openCursor(IDBKeyRange.bound(q15k(from), q15k(to), false, true));
      rq.onsuccess = () => { const c = rq.result; if (c) { add(c.value); c.continue(); } else res(true); };
      rq.onerror = () => res(false);
    } catch { res(false); }
  });
}

// efface des moyennes : celles d'un capteur supprimé (id), ou toutes, ou les plus vieilles que 3 ans
function q15Delete(pred) {
  return new Promise(res => {
    if (!q15Ok()) return res();
    try {
      const tx = db.transaction('q15', 'readwrite'), rq = tx.objectStore('q15').openCursor();
      rq.onsuccess = () => { const c = rq.result; if (c) { if (pred(c.value)) c.delete(); c.continue(); } };
      tx.oncomplete = tx.onerror = tx.onabort = () => res();
    } catch { res(); }
  });
}
function q15Purge() {
  return new Promise(res => {
    if (!q15Ok()) return res();
    try {
      const tx = db.transaction('q15', 'readwrite');
      const rq = tx.objectStore('q15').index('k').openCursor(IDBKeyRange.upperBound(q15k(Date.now() - Q15_KEEP), true));
      rq.onsuccess = () => { const c = rq.result; if (c) { c.delete(); c.continue(); } };
      tx.oncomplete = tx.onerror = tx.onabort = () => res();
    } catch { res(); }
  });
}
function q15Reset() { q15State.done = 0; q15State.dirty = 0; q15Save(); }

// ----- série longue (vue « 1 an ») : moyennes horaires sur 400 jours, corrections d'étalonnage appliquées -----
const LONG_STEP = 3600e3, LONG_DAYS = 400;
let longBins = null, longAt = 0, longBusy = false;
async function loadLong(force) {
  if (longBusy || (!force && longBins && Date.now() - longAt < 30 * 60e3)) return;
  longBusy = true;
  try {
    await q15Sync();
    const now = Date.now(), t0 = Math.floor((now - LONG_DAYS * 86400e3) / LONG_STEP) * LONG_STEP, n = Math.ceil((now - t0) / LONG_STEP) + 1;
    const acc = new Map();
    const get = id => { let a = acc.get(id); if (!a) acc.set(id, a = { st: new Float64Array(n), c: new Uint32Array(n), sh: new Float64Array(n), ch: new Uint32Array(n) }); return a; };
    await q15Read(t0, now, r => {
      const i = Math.floor((r.k * Q15 - t0) / LONG_STEP); if (i < 0 || i >= n) return;
      const a = get(r.id); a.st[i] += r.st; a.c[i] += r.c; a.sh[i] += r.sh; a.ch[i] += r.ch;
    });
    // le quart d'heure en cours n'est pas encore agrégé : mesures en mémoire
    for (const s of sensors.values()) for (let j = lowerBound(s.data, q15State.done || now); j < s.data.length; j++) {
      const p = s.data[j], i = Math.floor((p.ts - t0) / LONG_STEP); if (i < 0 || i >= n || p.t == null) continue;
      const a = get(s.id); a.st[i] += p.t; a.c[i]++; if (p.h != null) { a.sh[i] += p.h; a.ch[i]++; }
    }
    const by = new Map();
    for (const [id, a] of acc) {
      const m = meta[id] || {}, ot = m.ot || 0, oh = m.oh || 0, T = new Float32Array(n).fill(NaN), H = new Float32Array(n).fill(NaN);
      for (let i = 0; i < n; i++) { if (a.c[i]) T[i] = a.st[i] / a.c[i] + ot; if (a.ch[i]) H[i] = clamp(a.sh[i] / a.ch[i] + oh, 0, 100); }
      by.set(id, { T, H });
    }
    longBins = { t0, n, step: LONG_STEP, by }; longAt = Date.now();
  } finally { longBusy = false; }
  if (settings.range === '1an') renderAll();
}

bootDone.then(async () => {
  await q15Purge();
  await q15Sync();
  if (typeof loadBins === 'function') loadBins(true);
  if (settings.range === '1an') loadLong(true);
  setInterval(() => { if (document.visibilityState !== 'visible') return; q15Sync(); if (settings.range === '1an') loadLong(); }, 10 * 60e3);
});
