// IndexedDB storage. The real ledger and the demo ledger live in separate
// databases, so demo records can never mix with real ones.
//
// v2 stores:
//   events  — every change ever made (the ledger itself), keyed by event id
//   images  — photos and reference images (ArrayBuffers, for Safari)
//   meta    — this phone's settings (active show, sync position, who uses this phone…)
// Opening a v1 database converts its shows/cards into events in the same upgrade.

import { legacyToEvents } from './events.js';
export { AlreadySoldError, LedgerError } from './events.js';

const DB_VERSION = 2;
export const DB_NAMES = { real: 'show-ledger', demo: 'show-ledger-demo', test: 'show-ledger-test' };

export function newId() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  // Fallback for very old browsers: 128 random bits from getRandomValues if present.
  const b = new Uint8Array(16);
  if (globalThis.crypto && crypto.getRandomValues) crypto.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'));
  });
}

export function openDB(name) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(name, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      const tx = r.transaction;
      if (!db.objectStoreNames.contains('events')) db.createObjectStore('events', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      if (db.objectStoreNames.contains('shows') && db.objectStoreNames.contains('cards')) {
        // Upgrade from v1: turn records into events inside this same upgrade transaction,
        // so it either all happens or none of it does.
        const gs = tx.objectStore('shows').getAll();
        gs.onsuccess = () => {
          const gc = tx.objectStore('cards').getAll();
          gc.onsuccess = () => {
            const events = legacyToEvents({ shows: gs.result || [], cards: gc.result || [] });
            const store = tx.objectStore('events');
            for (const ev of events) store.put(ev);
            db.deleteObjectStore('shows');
            db.deleteObjectStore('cards');
          };
        };
      }
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('Storage is busy in another tab. Close other Show Ledger tabs and try again.'));
  });
}

export class Ledger {
  constructor(db, mode) { this.db = db; this.mode = mode; }

  static async open(mode) {
    const db = await openDB(DB_NAMES[mode]);
    db.onversionchange = () => db.close();
    return new Ledger(db, mode);
  }

  close() { this.db.close(); }

  async loadAll() {
    const tx = this.db.transaction(['events', 'meta'], 'readonly');
    const [events, meta] = await Promise.all([
      req(tx.objectStore('events').getAll()),
      req(tx.objectStore('meta').getAll()),
    ]);
    const metaObj = {};
    for (const m of meta) metaObj[m.key] = m.value;
    return { events, meta: metaObj };
  }

  async setMeta(key, value) {
    const tx = this.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key, value });
    await txDone(tx);
  }

  /**
   * Save a new event. add() fails if the id exists, so a double tap (same id,
   * generated when the form opened) can never save twice: we report `duplicate`.
   */
  async addEvent(ev) {
    const tx = this.db.transaction('events', 'readwrite');
    let duplicate = false;
    const r = tx.objectStore('events').add(ev);
    r.onerror = (e) => {
      if (r.error && r.error.name === 'ConstraintError') {
        duplicate = true;
        e.preventDefault();
        e.stopPropagation();
      }
    };
    await txDone(tx);
    return { duplicate };
  }

  /** Save events from sync (new ones, or ours now numbered) and meta, in one transaction. */
  async putEvents(events, meta = {}) {
    const tx = this.db.transaction(['events', 'meta'], 'readwrite');
    const done = txDone(tx);
    try {
      const es = tx.objectStore('events');
      for (const ev of events) es.put(ev);
      for (const [key, value] of Object.entries(meta)) tx.objectStore('meta').put({ key, value });
    } catch (err) {
      try { tx.abort(); } catch { /* already finished */ }
      await done.catch(() => {});
      throw err;
    }
    await done;
  }

  // ---- Images ----
  async putImage({ id, kind, full, thumb, uploaded = false }) {
    const rec = {
      id, kind, uploaded, createdAt: Date.now(),
      full: full ? { type: full.type, data: await full.arrayBuffer() } : null,
      thumb: thumb ? { type: thumb.type, data: await thumb.arrayBuffer() } : null,
    };
    const tx = this.db.transaction('images', 'readwrite');
    tx.objectStore('images').put(rec);
    await txDone(tx);
    return id;
  }

  async getImage(id) {
    const tx = this.db.transaction('images', 'readonly');
    const rec = await req(tx.objectStore('images').get(id));
    if (!rec) return null;
    const toBlob = (p) => (p ? new Blob([p.data], { type: p.type }) : null);
    return { id: rec.id, kind: rec.kind, uploaded: !!rec.uploaded, createdAt: rec.createdAt || 0, full: toBlob(rec.full), thumb: toBlob(rec.thumb) };
  }

  async getImageKeys() {
    const tx = this.db.transaction('images', 'readonly');
    return req(tx.objectStore('images').getAllKeys());
  }

  /** Light listing for sync / cleanup: id, uploaded, createdAt (no image bytes). */
  async listImages() {
    const tx = this.db.transaction('images', 'readonly');
    const out = [];
    await new Promise((resolve, reject) => {
      const c = tx.objectStore('images').openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) { resolve(); return; }
        out.push({ id: cur.value.id, uploaded: !!cur.value.uploaded, createdAt: cur.value.createdAt || 0 });
        cur.continue();
      };
      c.onerror = () => reject(c.error);
    });
    return out;
  }

  async markImagesUploaded(ids) {
    if (!ids.length) return;
    const tx = this.db.transaction('images', 'readwrite');
    const st = tx.objectStore('images');
    for (const id of ids) {
      const r = st.get(id);
      r.onsuccess = () => { if (r.result && !r.result.uploaded) st.put({ ...r.result, uploaded: true }); };
    }
    await txDone(tx);
  }

  /** A new sync server has none of our images yet. */
  async resetImageUploads() {
    const tx = this.db.transaction('images', 'readwrite');
    const st = tx.objectStore('images');
    const c = st.openCursor();
    c.onsuccess = () => {
      const cur = c.result;
      if (!cur) return;
      if (cur.value.uploaded) cur.update({ ...cur.value, uploaded: false });
      cur.continue();
    };
    await txDone(tx);
  }

  async deleteImages(ids) {
    if (!ids.length) return;
    const tx = this.db.transaction('images', 'readwrite');
    for (const id of ids) tx.objectStore('images').delete(id);
    await txDone(tx);
  }

  async getAllImages() {
    const tx = this.db.transaction('images', 'readonly');
    return req(tx.objectStore('images').getAll());
  }

  /**
   * Replace everything in ONE transaction (restore a backup, reset the demo).
   * If anything fails, the transaction aborts and the ledger is left as it was.
   */
  async replaceAll({ events = [], images = [], meta = {} }) {
    const names = ['events', 'images', 'meta'];
    const tx = this.db.transaction(names, 'readwrite');
    const done = txDone(tx);
    try {
      for (const s of names) tx.objectStore(s).clear();
      for (const e of events) tx.objectStore('events').put(e);
      for (const i of images) tx.objectStore('images').put(i);
      for (const [key, value] of Object.entries(meta)) tx.objectStore('meta').put({ key, value });
    } catch (err) {
      try { tx.abort(); } catch { /* already finished */ }
      await done.catch(() => {});
      throw err;
    }
    await done;
  }
}

export function deleteDatabase(mode) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.deleteDatabase(DB_NAMES[mode]);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
    r.onblocked = () => resolve();
  });
}
