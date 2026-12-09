// Live sync between phones through the shop's Supabase project.
//
// How it stays correct:
// • Push: events this phone made are uploaded in the order they were made. The
//   server numbers them (seq) and ignores any id it already has, so retrying after
//   a dropped connection can never create duplicates.
// • Pull: events are downloaded strictly by seq after the last one we saved. The
//   server serializes writes per ledger, so seq order is commit order and nothing
//   is skipped. We also compare our count with the server's and re-pull if short.
// • Every phone replays the same events in the same seq order, so every phone
//   ends up with the same totals. Clashes are shown under "Sync issues".
// • The app works fully offline; sync just catches up when there's signal.

import { store, arrayBufferToBase64, base64ToArrayBuffer } from './store.js';
import { SYNC_DEFAULTS } from './config.js';
import { thumbFromBlob, shrinkForUpload } from './images.js';

const PUSH_BATCH = 200;
const PUSH_BYTES = 900 * 1024;
const PULL_LIMIT = 500;
const POLL_MS = 20000;
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O, 1/I/L
const CODE_LENGTH = 24; // ~119 bits

const MESSAGES = {
  bad_code: 'That join code isn’t recognized by the sync server.',
  ledger_exists: 'This sync server already has a shop ledger. Use “Join” with the shop’s code instead.',
  bad_input: 'The sync server refused an entry as malformed.',
  too_large: 'An entry was too large for the sync server.',
};

export class SyncError extends Error {
  constructor(kind, message) { super(message); this.name = 'SyncError'; this.kind = kind; }
}

export function newJoinCode() {
  const out = [];
  const buf = new Uint8Array(64);
  while (out.length < CODE_LENGTH) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < 248 && out.length < CODE_LENGTH) out.push(CODE_ALPHABET[b % 31]); // 248 = 31 × 8: no bias
    }
  }
  return out.join('');
}

export function normalizeCode(s) {
  return String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
}

export function formatCode(code) {
  return normalizeCode(code).replace(/(.{4})(?=.)/g, '$1-');
}

function headersFor(key) {
  const h = { 'Content-Type': 'application/json', apikey: key };
  // Legacy anon keys are JWTs and also go in Authorization; new publishable keys must not.
  if (/^eyJ/.test(key)) h.Authorization = 'Bearer ' + key;
  return h;
}

export async function rpc(cfg, fn, args, { timeout = 25000 } = {}) {
  if (!cfg.url || !cfg.key) throw new SyncError('setup', 'Sync isn’t set up on this phone yet.');
  const url = cfg.url.trim().replace(/\/+$/, '') + '/rest/v1/rpc/' + fn;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res, text;
  try {
    res = await fetch(url, { method: 'POST', headers: headersFor(cfg.key.trim()), body: JSON.stringify(args), signal: ctrl.signal, cache: 'no-store' });
    text = await res.text();
  } catch {
    throw new SyncError('network', navigator.onLine === false ? 'No connection — changes are saved on this phone and will sync later.' : 'Couldn’t reach the sync server. Changes are saved on this phone.');
  } finally {
    clearTimeout(timer);
  }
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (res.ok) return body;
  const msg = body && typeof body.message === 'string' ? body.message : '';
  if (MESSAGES[msg]) throw new SyncError(msg, MESSAGES[msg]);
  if (res.status === 401 || res.status === 403) throw new SyncError('auth', 'The sync server refused the key. Check the project URL and key in Menu → Sync.');
  if (res.status === 404) throw new SyncError('setup', 'The sync server isn’t set up yet: run supabase/setup.sql in the Supabase SQL Editor.');
  throw new SyncError('server', `The sync server isn’t responding (${res.status}). If it’s a free Supabase project, it may be paused — open supabase.com and restore it. Changes are safe on this phone.`);
}

function toWire(e) {
  return {
    id: e.id, type: e.type, data: e.data, at: Math.round(Number(e.at) || 0),
    device: String(e.device || 'unknown').slice(0, 100), author: e.author ? String(e.author).slice(0, 100) : null,
  };
}

function fromWire(r) {
  return { id: String(r.id), type: String(r.type), data: r.data && typeof r.data === 'object' ? r.data : {}, at: Number(r.at), device: r.device || '', author: r.author || null, seq: Number(r.seq) };
}

const FATAL = new Set(['bad_code', 'auth', 'setup']);

export const sync = {
  status: { state: 'off', message: '', lastSyncAt: null, pending: 0, fatal: false },
  listeners: new Set(),
  running: false,
  again: false,
  timer: null,
  retryTimer: null,
  failures: 0,
  imageFetches: new Map(),
  started: false,

  onStatus(fn) { this.listeners.add(fn); fn(this.status); return () => this.listeners.delete(fn); },
  setStatus(patch) {
    Object.assign(this.status, patch);
    this.status.pending = store.syncEnabled ? store.pendingCount() : 0;
    for (const fn of this.listeners) fn(this.status);
  },

  /** Current connection settings: what was entered on this phone, else the app's defaults. */
  cfg() {
    const s = store.meta.sync || {};
    return { url: s.url || SYNC_DEFAULTS.url, key: s.key || SYNC_DEFAULTS.key, code: s.code || '', name: s.name || '' };
  },

  hasDefaults() { return !!(SYNC_DEFAULTS.url && SYNC_DEFAULTS.key); },

  init() {
    store.sync = this;
    if (this.started) return;
    this.started = true;
    window.addEventListener('online', () => this.requestSync('online'));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.requestSync('visible'); });
    setInterval(() => { if (document.visibilityState === 'visible') this.requestSync('poll'); }, POLL_MS);
    store.subscribe(() => { if (this.status.pending !== (store.syncEnabled ? store.pendingCount() : 0)) this.setStatus({}); });
    this.refresh();
  },

  /** Call after the mode or sync settings change. */
  refresh() {
    clearTimeout(this.retryTimer);
    if (!store.syncEnabled) { this.setStatus({ state: 'off', message: '', fatal: false }); return; }
    this.setStatus({ fatal: false });
    this.requestSync('start');
  },

  requestSync(reason) {
    if (!store.syncEnabled) return;
    if (this.status.fatal && reason !== 'manual') return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), reason === 'local' ? 700 : 0);
  },

  /** Run one full sync now and wait for it (for "Sync now"). */
  async syncNow() {
    if (!store.syncEnabled) return;
    this.status.fatal = false;
    if (this.running) { this.again = true; return; }
    await this.run();
  },

  async run() {
    if (!store.syncEnabled) return;
    if (this.running) { this.again = true; return; }
    this.running = true;
    this.again = false;
    clearTimeout(this.retryTimer);
    const ledger = store.ledger;
    const cfg = this.cfg();
    this.setStatus({ state: 'syncing', message: '' });
    try {
      await this.pushAll(cfg, ledger);
      await this.pullAll(cfg, ledger);
      await this.uploadImages(cfg, ledger);
      this.failures = 0;
      this.setStatus({ state: 'idle', message: '', fatal: false, lastSyncAt: Date.now() });
      this.prefetchImages(cfg, ledger);
    } catch (e) {
      const kind = e instanceof SyncError ? e.kind : 'server';
      if (e && e.message === 'ledger-switched') {
        this.setStatus({ state: store.syncEnabled ? 'idle' : 'off', message: '' });
      } else if (FATAL.has(kind)) {
        this.setStatus({ state: 'error', message: e.message, fatal: true });
      } else {
        this.failures++;
        const offline = kind === 'network';
        this.setStatus({ state: offline ? 'offline' : 'error', message: e.message || 'Sync failed.', fatal: false });
        const wait = Math.min(60000, 5000 * 2 ** Math.min(this.failures - 1, 4));
        this.retryTimer = setTimeout(() => this.requestSync('retry'), wait);
        if (!(e instanceof SyncError)) console.warn('Sync error', e);
      }
    } finally {
      this.running = false;
      if (this.again && store.syncEnabled) this.requestSync('again');
    }
  },

  checkLedger(ledger) {
    if (store.ledger !== ledger || !store.syncEnabled) throw new Error('ledger-switched');
  },

  async pushAll(cfg, ledger) {
    const blocked = new Set(store.meta.syncBlocked || []);
    const pendingNow = () => store.pendingEvents().filter((e) => !blocked.has(e.id));
    let pending = pendingNow();
    let guard = 0;
    while (pending.length) {
      if (++guard > 10000) throw new SyncError('server', 'Sync stopped: the server kept returning unexpected replies.');
      // At most PUSH_BATCH entries and ~900 KB per request: well inside the server's time limit.
      const batch = [];
      let bytes = 0;
      for (const ev of pending) {
        const size = JSON.stringify(toWire(ev)).length;
        if (batch.length && (batch.length >= PUSH_BATCH || bytes + size > PUSH_BYTES)) break;
        batch.push(ev);
        bytes += size;
      }
      let results;
      try {
        results = await rpc(cfg, 'sl_push_events', { p_code: cfg.code, p_events: batch.map(toWire) });
      } catch (e) {
        if (!(e instanceof SyncError) || (e.kind !== 'bad_input' && e.kind !== 'too_large')) throw e;
        // Find the one entry the server refuses; keep it on this phone and carry on with the rest.
        results = [];
        for (const ev of batch) {
          try {
            const r = await rpc(cfg, 'sl_push_events', { p_code: cfg.code, p_events: [toWire(ev)] });
            results.push(...(r || []));
          } catch (e2) {
            if (e2 instanceof SyncError && (e2.kind === 'bad_input' || e2.kind === 'too_large')) {
              blocked.add(ev.id);
              this.checkLedger(ledger);
              await store.setMeta('syncBlocked', [...blocked]);
            } else throw e2;
          }
        }
      }
      if (!Array.isArray(results)) throw new SyncError('server', 'The sync server sent an unexpected reply.');
      const seqById = new Map();
      for (const r of results) if (r && typeof r.id === 'string' && Number.isSafeInteger(Number(r.seq))) seqById.set(r.id, Number(r.seq));
      this.checkLedger(ledger);
      await store.applySynced({ seqById }, { ledger });
      const stuck = batch.filter((e) => !blocked.has(e.id) && !Number.isSafeInteger(e.seq));
      if (stuck.length) throw new SyncError('server', 'The sync server didn’t confirm some entries. It will retry.');
      pending = pendingNow();
    }
  },

  async pullAll(cfg, ledger, { fromStart = false } = {}) {
    let cursor = fromStart ? 0 : Number(store.meta.syncCursor) || 0;
    let serverCount = null;
    for (let guard = 0; guard < 100000; guard++) {
      const res = await rpc(cfg, 'sl_pull_events', { p_code: cfg.code, p_after: cursor, p_limit: PULL_LIMIT });
      if (!res || !Array.isArray(res.events)) throw new SyncError('server', 'The sync server sent an unexpected reply.');
      const incoming = res.events.map(fromWire);
      const last = incoming.length ? incoming[incoming.length - 1].seq : cursor;
      if (!Number.isSafeInteger(last) || last < cursor) throw new SyncError('server', 'The sync server sent entries out of order.');
      this.checkLedger(ledger);
      await store.applySynced({ incoming, metaUpdates: { syncCursor: last } }, { ledger });
      cursor = last;
      serverCount = Number(res.event_count);
      if (incoming.length < PULL_LIMIT) break;
    }
    const localSynced = store.events.filter((e) => Number.isSafeInteger(e.seq)).length;
    if (!fromStart && Number.isFinite(serverCount) && localSynced < serverCount) {
      // Something was missed (shouldn't happen): fetch everything again; ids de-duplicate.
      await this.pullAll(cfg, ledger, { fromStart: true });
    }
  },

  /** Upload photos / reference images that cards use and the server doesn't have yet. */
  async uploadImages(cfg, ledger) {
    const used = store.referencedImageIds();
    const list = await store.ledger.listImages();
    const todo = list.filter((i) => !i.uploaded && used.has(i.id)).map((i) => i.id).slice(0, 500);
    if (!todo.length) return;
    const have = await rpc(cfg, 'sl_has_images', { p_code: cfg.code, p_ids: todo });
    const haveSet = new Set(Array.isArray(have) ? have : []);
    this.checkLedger(ledger);
    await store.ledger.markImagesUploaded([...haveSet]);
    let sent = 0;
    for (const id of todo) {
      if (haveSet.has(id)) continue;
      if (sent >= 25) break; // the rest go next round, so a big backlog never blocks deals
      const rec = await store.ledger.getImage(id);
      if (!rec) continue;
      const source = rec.full || rec.thumb;
      if (!source) continue;
      // ~100–200 KB each: the free database (500 MB) holds a couple of thousand photos.
      let blob = await shrinkForUpload(source, 1000, 0.8);
      try {
        await this.pushImage(cfg, id, blob);
      } catch (e) {
        if (!(e instanceof SyncError) || e.kind !== 'too_large') throw e;
        blob = await shrinkForUpload(source, 800, 0.7);
        try { await this.pushImage(cfg, id, blob); } catch (e2) { if (e2 instanceof SyncError && e2.kind === 'too_large') continue; throw e2; }
      }
      this.checkLedger(ledger);
      await store.ledger.markImagesUploaded([id]);
      sent++;
    }
  },

  async pushImage(cfg, id, blob) {
    const type = /^image\/(jpeg|png|webp)$/.test(blob.type) ? blob.type : 'image/jpeg';
    const data = arrayBufferToBase64(await blob.arrayBuffer());
    await rpc(cfg, 'sl_push_image', { p_code: cfg.code, p_id: id, p_mime: type, p_data: data }, { timeout: 60000 });
  },

  /** Download one image another phone uploaded. Resolves true when it's saved here. */
  fetchImage(id, cfg = this.cfg(), ledger = store.ledger) {
    if (!store.syncEnabled) return Promise.resolve(false);
    if (this.imageFetches.has(id)) return this.imageFetches.get(id);
    const p = (async () => {
      const res = await rpc(cfg, 'sl_pull_image', { p_code: cfg.code, p_id: id }, { timeout: 60000 });
      if (!res || typeof res.data !== 'string') return false;
      const blob = new Blob([base64ToArrayBuffer(res.data)], { type: res.mime || 'image/jpeg' });
      const thumb = await thumbFromBlob(blob);
      this.checkLedger(ledger);
      await store.ledger.putImage({ id, kind: id.startsWith('r-') ? 'ref' : 'photo', full: blob, thumb: thumb || blob, uploaded: true });
      return true;
    })().catch(() => false).finally(() => this.imageFetches.delete(id));
    this.imageFetches.set(id, p);
    return p;
  },

  /** After a sync, download (in the background) images other phones added, for offline use. */
  async prefetchImages(cfg, ledger) {
    try {
      const keys = new Set(await store.ledger.getImageKeys());
      const missing = [...store.referencedImageIds()].filter((id) => !keys.has(id)).slice(0, 40);
      let got = 0;
      for (const id of missing) {
        if (store.ledger !== ledger) return;
        if (await this.fetchImage(id, cfg, ledger)) got++;
      }
      if (got && store.ledger === ledger) store.emit();
    } catch { /* best effort */ }
  },

  // ---- setup ------------------------------------------------------------------------

  /** Check a URL + key reach a server with setup.sql installed. */
  async testConnection(url, key) {
    try {
      await rpc({ url, key }, 'sl_ledger_info', { p_code: 'CONNECTIONTEST0000000000' });
      return { ok: true };
    } catch (e) {
      if (e instanceof SyncError && e.kind === 'bad_code') return { ok: true };
      return { ok: false, message: e.message };
    }
  },

  /** Create the shop ledger on the server (first phone only). Returns the join code. */
  async createLedger({ url, key, name }) {
    if (store.mode !== 'real') throw new Error('Exit the demo first.');
    const code = newJoinCode();
    await rpc({ url, key }, 'sl_create_ledger', { p_code: code, p_name: name });
    await store.prepareForLedger();
    await store.setMeta('sync', { enabled: true, url: url.trim(), key: key.trim(), code, name, since: Date.now() });
    this.refresh();
    return code;
  },

  /**
   * Join the shop ledger with its code. keepLocal: upload what's already on this
   * phone (true) or erase it from this phone first (false).
   */
  async joinLedger({ url, key, code, keepLocal }) {
    if (store.mode !== 'real') throw new Error('Exit the demo first.');
    const c = normalizeCode(code);
    if (c.length < 20) throw new SyncError('bad_code', 'That join code is too short — check it and try again.');
    const info = await rpc({ url, key }, 'sl_ledger_info', { p_code: c });
    if (keepLocal) await store.prepareForLedger();
    else await store.eraseLocalLedger();
    await store.setMeta('sync', { enabled: true, url: url.trim(), key: key.trim(), code: c, name: (info && info.name) || 'Shop ledger', since: Date.now() });
    this.refresh();
    return info;
  },

  async turnOff() {
    const s = store.meta.sync || {};
    await store.setMeta('sync', { ...s, enabled: false });
    this.refresh();
    store.emit();
  },

  async turnOn() {
    const s = store.meta.sync || {};
    if (!s.code) return;
    await store.setMeta('sync', { ...s, enabled: true });
    this.refresh();
    store.emit();
  },
};
