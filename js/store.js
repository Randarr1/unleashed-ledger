// App state. The ledger is the list of events in IndexedDB; everything on screen
// (shows, cards, people, money) is the replay of those events. A change is
// checked against the current state BEFORE it is saved, so an action that would
// be rejected (selling a sold card, deleting a show in use) never gets stored.

import { Ledger, newId, deleteDatabase } from './db.js';
import { replay, orderEvents, legacyToEvents, LedgerError, AlreadySoldError } from './events.js';
import { fmtMoney, fmtPct } from './money.js';
import { buildDemo } from './demo.js';

const listeners = new Set();
const urlCache = new Map(); // `${mode}:${imageId}:${size}` -> objectURL
const missingImages = new Set(); // ids we asked sync to download

// Meta keys that belong to THIS phone and are never taken from a backup.
const DEVICE_META = ['deviceId', 'myPersonId', 'sync', 'syncCursor', 'syncBlocked', 'dismissedIssues', 'installTipDismissed'];

export const store = {
  mode: 'real',
  ledger: null,
  events: [],
  eventIds: new Set(),
  state: replay([]),
  shows: [],
  cards: [],
  people: [],
  meta: {},
  showsById: new Map(),
  cardsById: new Map(),
  peopleById: new Map(),
  issues: [],          // rejected events not yet dismissed
  ready: false,
  localCounter: 0,
  sync: null,          // set by sync.js: { requestSync(), fetchImage(id), status }
  channel: null,

  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  emit() { for (const fn of listeners) fn(this); },

  async open(mode) {
    if (this.ledger) this.ledger.close();
    if (this.channel) { this.channel.close(); this.channel = null; }
    this.mode = mode;
    this.ledger = await Ledger.open(mode);
    if (mode === 'demo') {
      const data = await this.ledger.loadAll();
      if (!data.events.length) await this.ledger.replaceAll(buildDemo());
    }
    await this.reload();
    if (!this.meta.deviceId) {
      this.meta.deviceId = mode === 'demo' ? 'demo' : newId();
      await this.ledger.setMeta('deviceId', this.meta.deviceId);
    }
    try {
      this.channel = new BroadcastChannel('show-ledger-' + mode);
      this.channel.onmessage = () => { this.reload().catch((e) => console.warn(e)); };
    } catch { /* old browser: one tab only */ }
    this._cleanupImages().catch((e) => console.warn('Image cleanup skipped', e));
  },

  /** Load everything from the database and rebuild. Keeps events still being saved. */
  async reload() {
    const { events, meta } = await this.ledger.loadAll();
    const inFlight = this.events.filter((e) => e._saving && !events.some((x) => x.id === e.id));
    this.events = [...events, ...inFlight];
    this.eventIds = new Set(this.events.map((e) => e.id));
    this.localCounter = this.events.reduce((m, e) => Math.max(m, e.local || 0), 0);
    this.meta = meta;
    this.rebuild();
  },

  rebuild(state = replay(this.events)) {
    this.state = state;
    const shows = [...state.shows.values()];
    shows.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || 0) - (a.createdAt || 0));
    this.shows = shows;
    this.cards = [...state.cards.values()];
    this.people = [...state.people.values()].sort((a, b) => a.createdAt - b.createdAt);
    this.showsById = state.shows;
    this.cardsById = state.cards;
    this.peopleById = state.people;
    const dismissed = new Set(this.meta.dismissedIssues || []);
    this.issues = state.rejected.filter((r) => !dismissed.has(r.event.id));
    this.ready = true;
    this.emit();
  },

  get activeShow() {
    const id = this.meta.activeShowId;
    return (id && this.showsById.get(id)) || this.shows[0] || null;
  },

  get myPersonId() {
    const id = this.meta.myPersonId;
    return id && this.peopleById.has(id) ? id : null;
  },

  get activePeople() { return this.people.filter((p) => !p.archived); },

  showName(id) {
    const s = this.showsById.get(id);
    return s ? s.name : 'Unknown show';
  },

  personName(id) {
    const p = id && this.peopleById.get(id);
    return p ? p.name : null;
  },

  get syncEnabled() { return this.mode === 'real' && !!(this.meta.sync && this.meta.sync.enabled); },

  pendingCount() { return this.events.filter((e) => !Number.isSafeInteger(e.seq)).length; },

  // ---- the one way anything changes -------------------------------------------------

  /**
   * Record one event. Checks it against the current state first and throws a
   * LedgerError (or AlreadySoldError) if it would be rejected. The state updates
   * synchronously, before saving, so a second tap sees the first one.
   */
  async dispatch(type, data, { id } = {}) {
    // Save exactly what sync and backups will carry (JSON drops undefined fields).
    data = JSON.parse(JSON.stringify(data));
    const ev = {
      id: id || newId(), type, data, at: Date.now(),
      device: this.meta.deviceId || 'unknown', author: this.myPersonId,
      seq: null, local: this.localCounter + 1,
    };
    if (this.eventIds.has(ev.id)) return { event: ev, duplicate: true };
    const next = replay([...this.events, ev]);
    const rej = next.rejected.find((r) => r.event.id === ev.id);
    if (rej) throw rej.code === 'already_sold' ? new AlreadySoldError(rej.reason) : new LedgerError(rej.code, rej.reason);

    this.localCounter = ev.local;
    ev._saving = true;
    this.events.push(ev);
    this.eventIds.add(ev.id);
    this.rebuild(next);
    try {
      const { duplicate } = await this.ledger.addEvent(stripRuntime(ev));
      delete ev._saving;
      if (duplicate) { await this.reload(); return { event: ev, duplicate: true }; }
    } catch (err) {
      this.events = this.events.filter((e) => e !== ev);
      this.eventIds.delete(ev.id);
      this.rebuild();
      throw err;
    }
    this._changed();
    return { event: ev, duplicate: false };
  },

  _changed() {
    try { this.channel && this.channel.postMessage('changed'); } catch { /* ignore */ }
    if (this.sync && this.syncEnabled) this.sync.requestSync('local');
  },

  // ---- sync hooks (used by sync.js) ---------------------------------------------------

  pendingEvents() {
    return this.events.filter((e) => !Number.isSafeInteger(e.seq) && !e._saving).sort((a, b) => a.local - b.local);
  },

  /**
   * Merge what the server sent: seqs for events we pushed, and events from other phones.
   * Saved in one transaction together with the new cursor, then everything is replayed.
   */
  async applySynced({ seqById = new Map(), incoming = [], metaUpdates = {} }, { ledger } = {}) {
    if (ledger && ledger !== this.ledger) throw new Error('ledger-switched');
    const changed = [];
    const byId = new Map(this.events.map((e) => [e.id, e]));
    for (const [id, seq] of seqById) {
      const e = byId.get(id);
      if (e && e.seq !== seq) { e.seq = seq; changed.push(e); }
    }
    for (const r of incoming) {
      const e = byId.get(r.id);
      if (e) {
        if (e.seq !== r.seq) { e.seq = r.seq; changed.push(e); }
        continue;
      }
      const ev = { id: r.id, type: r.type, data: r.data, at: Number(r.at), device: r.device, author: r.author || null, seq: r.seq, local: 0 };
      this.events.push(ev);
      this.eventIds.add(ev.id);
      byId.set(ev.id, ev);
      changed.push(ev);
    }
    if (changed.length || Object.keys(metaUpdates).length) {
      await this.ledger.putEvents(changed.map(stripRuntime), metaUpdates);
      Object.assign(this.meta, metaUpdates);
    }
    if (changed.length) { this.rebuild(); try { this.channel && this.channel.postMessage('changed'); } catch { /* ignore */ } }
    return changed.length;
  },

  async setMeta(key, value) {
    this.meta[key] = value;
    await this.ledger.setMeta(key, value);
  },

  /** Before connecting to a (new) shop ledger: everything here counts as not yet uploaded. */
  async prepareForLedger() {
    for (let i = 0; i < 40 && this.events.some((e) => e._saving); i++) await new Promise((r) => setTimeout(r, 50));
    const ordered = orderEvents(this.events);
    let local = 0;
    for (const e of ordered) { e.seq = null; e.local = ++local; }
    this.events = ordered;
    this.localCounter = local;
    await this.ledger.putEvents(ordered.map(stripRuntime), { syncCursor: 0, syncBlocked: [] });
    await this.ledger.resetImageUploads();
    this.meta.syncCursor = 0;
    this.meta.syncBlocked = [];
    this.rebuild();
  },

  /** Erase this phone's ledger (keeps who-uses-this-phone and sync settings). */
  async eraseLocalLedger() {
    const meta = {};
    for (const k of DEVICE_META) if (this.meta[k] !== undefined) meta[k] = this.meta[k];
    Object.assign(meta, { syncCursor: 0, syncBlocked: [], dismissedIssues: [], activeShowId: null });
    await this.ledger.replaceAll({ events: [], images: [], meta });
    for (const url of urlCache.values()) URL.revokeObjectURL(url);
    urlCache.clear();
    this.events = [];
    await this.reload();
  },

  async dismissIssues(ids) {
    const set = new Set(this.meta.dismissedIssues || []);
    for (const id of ids) set.add(id);
    await this.setMeta('dismissedIssues', [...set]);
    this.rebuild(this.state);
  },

  // ---- Shows ----
  async setActiveShow(id) {
    this.meta.activeShowId = id;
    this.emit();
    await this.ledger.setMeta('activeShowId', id);
  },

  async createShow({ name, date, cashBroughtCents = null }) {
    const id = newId();
    await this.dispatch('show.create', { id, name: name.trim(), date, cashBroughtCents: cashBroughtCents ?? null });
    await this.setActiveShow(id);
    return this.showsById.get(id);
  },

  async updateShow(id, { name, date }) {
    const show = this.showsById.get(id);
    if (!show) return;
    const data = { id };
    if (name.trim() !== show.name) data.name = name.trim();
    if (date !== show.date) data.date = date;
    if (Object.keys(data).length > 1) await this.dispatch('show.edit', data);
  },

  async deleteShow(id) {
    await this.dispatch('show.delete', { id });
    if (this.meta.activeShowId === id) {
      const next = this.shows.find((s) => s.id !== id);
      await this.setActiveShow(next ? next.id : null);
    }
  },

  async setShowCash(showId, broughtCents) {
    await this.dispatch('show.cash', { showId, broughtCents });
  },

  async countDrawer(showId, countedCents, note = '') {
    await this.dispatch('show.count', { showId, countedCents, note });
  },

  // ---- People ----
  async addPerson(name) {
    const id = newId();
    await this.dispatch('person.add', { id, name: name.trim() });
    return id;
  },

  async editPerson(id, changes) {
    await this.dispatch('person.edit', { id, ...changes });
  },

  async setMyPerson(id) {
    await this.setMeta('myPersonId', id);
    this.emit();
  },

  // ---- Buying ----
  /** draft: { id, name, notes, buyShowId, costCents, compSource, compCents, compPct, boughtBy, payment, photo, ref } */
  async buyCard(draft) {
    if (this.eventIds.has(draft.id) || this.cardsById.has(draft.id)) return { duplicate: true, photoFailed: false, refFailed: false };
    const imgs = await this._saveDraftImages(draft);
    const card = {
      id: draft.id, name: draft.name.trim(), notes: (draft.notes || '').trim(),
      buyShowId: draft.buyShowId, costCents: draft.costCents,
      compSource: draft.compSource || null,
      compCents: draft.compSource === 'comp' ? draft.compCents : null,
      compPct: draft.compSource === 'pct' ? draft.compPct : null,
      boughtBy: draft.boughtBy || null, payment: draft.payment || 'cash',
      photoId: imgs.photoId, refImage: imgs.refImage,
    };
    const { duplicate } = await this.dispatch('card.buy', { card }, { id: draft.id });
    return { duplicate, photoFailed: imgs.photoFailed, refFailed: imgs.refFailed };
  },

  /** Save a draft's photo / reference image. A failure never blocks the deal. */
  async _saveDraftImages(draft) {
    let photoId = null, refImage = null, photoFailed = false, refFailed = false;
    try {
      if (draft.photo) {
        photoId = 'p-' + draft.id;
        await this.ledger.putImage({ id: photoId, kind: 'photo', full: draft.photo.full, thumb: draft.photo.thumb });
      }
    } catch (e) { console.warn('Photo not saved', e); photoId = null; photoFailed = true; }
    try {
      if (draft.ref) refImage = await this._storeRef(draft.id, draft.ref);
    } catch (e) { console.warn('Reference image not saved', e); refImage = null; refFailed = true; }
    return { photoId, refImage, photoFailed, refFailed };
  },

  async _storeRef(cardId, ref) {
    const imageId = ref.full ? 'r-' + cardId + '-' + Date.now().toString(36) : null;
    if (imageId) await this.ledger.putImage({ id: imageId, kind: 'ref', full: ref.full, thumb: ref.thumb || ref.full });
    return {
      imageId,
      url: ref.url || null,
      thumbUrl: ref.thumbUrl || ref.url || null,
      source: ref.source,
      label: ref.label,
      confirmedAt: Date.now(),
    };
  },

  // ---- Selling ----
  /** eventId: generated when the sell form opened, so a double tap can't record twice. */
  async sellCard(cardId, { showId, priceCents, feesCents = 0, shippingCents = 0, soldBy = null, payment = 'cash' }, { eventId } = {}) {
    const sale = { id: newId(), showId, priceCents, feesCents, shippingCents, soldBy: soldBy || null, payment };
    const { duplicate } = await this.dispatch('card.sell', { cardId, sale }, { id: eventId });
    if (duplicate) throw new AlreadySoldError();
    return this.cardsById.get(cardId);
  },

  async undoSale(cardId) {
    const card = this.cardsById.get(cardId);
    if (!card || !card.sale) return;
    const s = card.sale;
    const costs = (s.feesCents || 0) + (s.shippingCents || 0);
    const text = `Sale undone (was ${fmtMoney(s.priceCents)} at ${this.showName(s.showId)}${costs ? `, ${fmtMoney(costs)} costs` : ''})`;
    await this.dispatch('card.undoSale', { cardId, saleId: s.id, text });
  },

  // ---- Corrections ----
  /** changes may include: name, notes, costCents, buyShowId, compSource, compCents, compPct, boughtBy, payment,
   *  sale: { priceCents, feesCents, shippingCents, showId, soldBy, payment } */
  async editCard(cardId, changes) {
    const card = this.cardsById.get(cardId);
    if (!card) throw new LedgerError('missing', 'That card was deleted.');
    const notes = [];
    const patch = {};
    if (changes.name !== undefined && changes.name.trim() !== card.name) {
      notes.push(`Name changed from “${card.name}”`);
      patch.name = changes.name.trim();
    }
    if (changes.notes !== undefined && changes.notes.trim() !== (card.notes || '')) {
      patch.notes = changes.notes.trim();
      notes.push('Notes updated');
    }
    if (changes.costCents !== undefined && changes.costCents !== card.costCents) {
      notes.push(`Purchase price corrected ${fmtMoney(card.costCents)} → ${fmtMoney(changes.costCents)}`);
      patch.costCents = changes.costCents;
    }
    if (changes.buyShowId !== undefined && changes.buyShowId !== card.buyShowId) {
      notes.push(`Purchase show changed ${this.showName(card.buyShowId)} → ${this.showName(changes.buyShowId)}`);
      patch.buyShowId = changes.buyShowId;
    }
    if (changes.compSource !== undefined) {
      const after = { compSource: changes.compSource || null, compCents: changes.compSource === 'comp' ? changes.compCents : null, compPct: changes.compSource === 'pct' ? changes.compPct : null, costCents: patch.costCents ?? card.costCents };
      const b = describeComp(card);
      const a = describeComp(after);
      if (b !== a) {
        notes.push(`Comp estimate ${b} → ${a}`);
        patch.compSource = after.compSource; patch.compCents = after.compCents; patch.compPct = after.compPct;
      }
    }
    if (changes.boughtBy !== undefined && (changes.boughtBy || null) !== (card.boughtBy || null)) {
      notes.push(`Bought by ${this.personName(card.boughtBy) || 'nobody'} → ${this.personName(changes.boughtBy) || 'nobody'}`);
      patch.boughtBy = changes.boughtBy || null;
    }
    if (changes.payment !== undefined && changes.payment !== card.payment && !card.tradeId) {
      notes.push(`Paid with ${PAY[card.payment] || card.payment} → ${PAY[changes.payment] || changes.payment}`);
      patch.payment = changes.payment;
    }
    let salePatch = null;
    if (changes.sale && card.sale && !card.sale.tradeId) {
      const s = card.sale;
      const c = changes.sale;
      const sp = {};
      if (c.priceCents !== undefined && c.priceCents !== s.priceCents) { notes.push(`Sale price corrected ${fmtMoney(s.priceCents)} → ${fmtMoney(c.priceCents)}`); sp.priceCents = c.priceCents; }
      if (c.feesCents !== undefined && c.feesCents !== (s.feesCents || 0)) { notes.push(`Fees corrected ${fmtMoney(s.feesCents || 0)} → ${fmtMoney(c.feesCents)}`); sp.feesCents = c.feesCents; }
      if (c.shippingCents !== undefined && c.shippingCents !== (s.shippingCents || 0)) { notes.push(`Shipping corrected ${fmtMoney(s.shippingCents || 0)} → ${fmtMoney(c.shippingCents)}`); sp.shippingCents = c.shippingCents; }
      if (c.showId !== undefined && c.showId !== s.showId) { notes.push(`Sale show changed ${this.showName(s.showId)} → ${this.showName(c.showId)}`); sp.showId = c.showId; }
      if (c.soldBy !== undefined && (c.soldBy || null) !== (s.soldBy || null)) { notes.push(`Sold by ${this.personName(s.soldBy) || 'nobody'} → ${this.personName(c.soldBy) || 'nobody'}`); sp.soldBy = c.soldBy || null; }
      if (c.payment !== undefined && c.payment !== s.payment) { notes.push(`Sale paid with ${PAY[s.payment] || s.payment} → ${PAY[c.payment] || c.payment}`); sp.payment = c.payment; }
      if (Object.keys(sp).length) salePatch = { saleId: s.id, ...sp };
    }
    if (!Object.keys(patch).length && !salePatch) return false;
    await this.dispatch('card.edit', { cardId, patch, salePatch, text: notes.join(' · ') });
    return true;
  },

  async deleteCard(cardId) {
    await this.dispatch('card.delete', { cardId });
  },

  // ---- Images on an existing card ----
  async setPhoto(cardId, photo) {
    const card = this.cardsById.get(cardId);
    if (!card) return;
    const photoId = 'p-' + cardId + '-' + Date.now().toString(36);
    await this.ledger.putImage({ id: photoId, kind: 'photo', full: photo.full, thumb: photo.thumb });
    await this.dispatch('card.photo', { cardId, photoId, text: card.photoId ? 'Photo replaced' : 'Photo added' });
  },

  async removePhoto(cardId) {
    const card = this.cardsById.get(cardId);
    if (!card || !card.photoId) return;
    await this.dispatch('card.photo', { cardId, photoId: null, text: 'Photo removed' });
  },

  async setRefImage(cardId, ref) {
    const card = this.cardsById.get(cardId);
    if (!card) return;
    const refImage = await this._storeRef(cardId, ref);
    await this.dispatch('card.ref', { cardId, refImage, text: `Reference image set (${ref.source}: ${ref.label})` });
  },

  async removeRefImage(cardId) {
    const card = this.cardsById.get(cardId);
    if (!card || !card.refImage) return;
    await this.dispatch('card.ref', { cardId, refImage: null, text: 'Reference image removed' });
  },

  // ---- Money ----
  /** entry: { kind:'in'|'out'|'expense'|'move', amountCents, account, toAccount?, date, note, personId, showId } */
  async addCash(entry, { id } = {}) {
    const e = { id: id || newId(), ...entry };
    const { duplicate } = await this.dispatch('cash.add', { entry: e }, { id: id ? 'cash-' + id : undefined });
    return { id: e.id, duplicate };
  },

  async editCash(id, patch) {
    await this.dispatch('cash.edit', { id, patch });
  },

  async deleteCash(id) {
    await this.dispatch('cash.delete', { id });
  },

  // ---- Trades ----
  /**
   * draft: { id, showId, by, payment, note, gives:[{cardId, valueCents}],
   *          gets:[{ draft:{ id, name, notes, compSource, compCents, compPct, photo, ref }, valueCents }] }
   * cash is derived: value received − value given (positive = we paid).
   */
  async makeTrade(draft) {
    if (this.eventIds.has(draft.id)) return { duplicate: true, imagesFailed: false };
    let imagesFailed = false;
    const gets = [];
    for (const g of draft.gets) {
      const imgs = await this._saveDraftImages(g.draft);
      if (imgs.photoFailed || imgs.refFailed) imagesFailed = true;
      gets.push({
        valueCents: g.valueCents,
        card: {
          id: g.draft.id, name: g.draft.name.trim(), notes: (g.draft.notes || '').trim(),
          compSource: g.draft.compSource || null,
          compCents: g.draft.compSource === 'comp' ? g.draft.compCents : null,
          compPct: g.draft.compSource === 'pct' ? g.draft.compPct : null,
          photoId: imgs.photoId, refImage: imgs.refImage,
        },
      });
    }
    const gives = draft.gives.map((g) => ({ cardId: g.cardId, valueCents: g.valueCents }));
    const cashCents = gets.reduce((s, g) => s + g.valueCents, 0) - gives.reduce((s, g) => s + g.valueCents, 0);
    const trade = { id: draft.id, showId: draft.showId, by: draft.by || null, payment: draft.payment || 'cash', note: draft.note || '', cashCents, gives, gets };
    const { duplicate } = await this.dispatch('trade.make', { trade }, { id: draft.id });
    return { duplicate, imagesFailed };
  },

  async undoTrade(tradeId) {
    await this.dispatch('trade.undo', { tradeId });
  },

  // ---- Images ----
  /** Returns an object URL for a stored image (cached), or null. Missing images are fetched by sync. */
  async imageUrl(imageId, size = 'thumb') {
    const key = `${this.mode}:${imageId}:${size}`;
    if (urlCache.has(key)) return urlCache.get(key);
    const rec = await this.ledger.getImage(imageId);
    if (!rec) {
      if (this.sync && this.syncEnabled && !missingImages.has(imageId)) {
        missingImages.add(imageId);
        this.sync.fetchImage(imageId).then((ok) => { if (ok) this.emit(); else missingImages.delete(imageId); }).catch(() => missingImages.delete(imageId));
      }
      return null;
    }
    const blob = size === 'full' ? rec.full || rec.thumb : rec.thumb || rec.full;
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    urlCache.set(key, url);
    return url;
  },

  cachedImageUrl(imageId, size = 'thumb') {
    return urlCache.get(`${this.mode}:${imageId}:${size}`) || null;
  },

  /** Image ids the current ledger shows (photos and stored reference images). */
  referencedImageIds() {
    const ids = new Set();
    for (const c of this.cards) {
      if (c.photoId) ids.add(c.photoId);
      if (c.refImage && c.refImage.imageId) ids.add(c.refImage.imageId);
    }
    return ids;
  },

  /** Free space: drop images no card uses any more (kept a while if not yet synced). */
  async _cleanupImages() {
    const used = this.referencedImageIds();
    const now = Date.now();
    const list = await this.ledger.listImages();
    const drop = list.filter((i) => !used.has(i.id) && now - i.createdAt > 3600e3 &&
      (!this.syncEnabled || i.uploaded || now - i.createdAt > 7 * 86400e3)).map((i) => i.id);
    if (drop.length) {
      await this.ledger.deleteImages(drop);
      for (const id of drop) forgetUrls(this.mode, id);
    }
  },

  // ---- Modes ----
  async switchMode(mode) {
    try { sessionStorage.setItem('show-ledger.mode', mode); } catch {}
    await this.open(mode);
  },

  async resetDemo() {
    if (this.mode !== 'demo') return;
    for (const url of urlCache.values()) URL.revokeObjectURL(url);
    urlCache.clear();
    await this.ledger.replaceAll(buildDemo());
    this.events = [];
    await this.reload();
  },

  // ---- Backup ----
  /**
   * Backup file as a Blob built from parts (one per image), so a ledger with
   * hundreds of photos never becomes one giant string in memory.
   */
  async exportBackup() {
    const { events } = await this.ledger.loadAll();
    const images = await this.ledger.getAllImages();
    const enc = (p) => (p ? { type: p.type, data: arrayBufferToBase64(p.data) } : null);
    const head = {
      app: 'show-ledger', version: 2, mode: this.mode === 'demo' ? 'demo' : 'real',
      exportedAt: new Date().toISOString(),
      events: events.map(stripRuntime),
      meta: { activeShowId: this.meta.activeShowId || null },
    };
    const headJson = JSON.stringify(head);
    const parts = [headJson.slice(0, -1), ',"images":['];
    images.forEach((i, n) => {
      if (n) parts.push(',');
      parts.push(JSON.stringify({ id: i.id, kind: i.kind, full: enc(i.full), thumb: enc(i.thumb) }));
    });
    parts.push(']}');
    return new Blob(parts, { type: 'application/json' });
  },

  /** Turn a parsed backup (v1 or v2) into events, or throw before anything is touched. */
  _backupEvents(data) {
    const bad = (why) => { throw new Error('That file isn’t a usable Show Ledger backup (' + why + '). Nothing was changed.'); };
    if (!data || typeof data !== 'object' || data.app !== 'show-ledger') bad('not a Show Ledger file');
    const mode = data.mode === 'demo' ? 'demo' : 'real';
    if (mode !== (this.mode === 'demo' ? 'demo' : 'real')) {
      throw new Error(mode === 'demo'
        ? 'That’s a demo backup. Open the demo ledger to restore it — your real ledger was not changed.'
        : 'That’s a backup of your real ledger. Exit the demo to restore it.');
    }
    let events;
    if (data.version === 1 || (Array.isArray(data.shows) && Array.isArray(data.cards) && !Array.isArray(data.events))) {
      if (!Array.isArray(data.shows) || !Array.isArray(data.cards)) bad('missing shows or cards');
      events = legacyToEvents({ shows: data.shows, cards: data.cards });
    } else {
      if (!Array.isArray(data.events)) bad('missing events');
      for (const e of data.events) {
        if (!e || typeof e.id !== 'string' || typeof e.type !== 'string' || !e.data || typeof e.data !== 'object' || !Number.isFinite(e.at)) bad('an entry is malformed');
      }
      // Restored events are treated as not yet synced: the server matches them by id,
      // so nothing is duplicated, and anything it's missing gets uploaded.
      let local = 0;
      events = orderEvents(data.events)
        .map((e) => ({ id: e.id, type: e.type, data: e.data, at: e.at, device: e.device || 'backup', author: e.author || null, seq: null, local: ++local }));
    }
    for (const i of data.images || []) if (!i || typeof i.id !== 'string') bad('an image is malformed');
    const st = replay(events);
    if (events.length && st.rejected.length === events.length) bad('none of its entries could be read');
    return { events, state: st };
  },

  /** Check a parsed backup before anything is touched. Returns a summary or throws. */
  validateBackup(data) {
    const { state } = this._backupEvents(data);
    return { shows: state.shows.size, cards: state.cards.size, images: (data.images || []).length, skipped: state.rejected.length };
  },

  async restoreBackup(data) {
    const { events } = this._backupEvents(data);
    const dec = (p) => (p ? { type: p.type, data: base64ToArrayBuffer(p.data) } : null);
    const images = (data.images || []).map((i) => ({ id: i.id, kind: i.kind, uploaded: false, createdAt: Date.now(), full: dec(i.full), thumb: dec(i.thumb) }));
    const meta = {};
    for (const k of DEVICE_META) if (this.meta[k] !== undefined) meta[k] = this.meta[k];
    if (meta.syncCursor !== undefined) meta.syncCursor = 0; // pull everything again; ids de-duplicate
    meta.activeShowId = (data.meta && data.meta.activeShowId) || null;
    await this.ledger.replaceAll({ events, images, meta });
    for (const url of urlCache.values()) URL.revokeObjectURL(url);
    urlCache.clear();
    this.events = [];
    await this.reload();
    this._changed();
  },
};

const PAY = { cash: 'cash', digital: 'digital', owned: 'already owned', trade: 'trade' };

function describeComp(card) {
  if (card.compSource === 'comp') return `comp ${fmtMoney(card.compCents)}`;
  if (card.compSource === 'pct') return `${fmtPct(card.compPct)} of comp`;
  return 'none';
}

/** Events as stored: without in-memory flags. */
function stripRuntime(ev) {
  const { _saving, ...rest } = ev;
  return rest;
}

function forgetUrls(mode, imageId) {
  for (const size of ['thumb', 'full']) {
    const key = `${mode}:${imageId}:${size}`;
    const url = urlCache.get(key);
    if (url) { URL.revokeObjectURL(url); urlCache.delete(key); }
  }
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}

function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export { deleteDatabase, arrayBufferToBase64, base64ToArrayBuffer };
