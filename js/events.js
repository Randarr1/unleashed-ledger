// The ledger is a list of EVENTS (bought, sold, edited, traded, cash added…).
// Nothing is ever overwritten: every phone keeps the full list, and the current
// state (shows, cards, people, cash) is rebuilt by replaying it in one fixed order.
//
// Why: two phones can work offline at the same show and later sync without
// overwriting each other. If they genuinely clash (the same card sold on both
// phones), the second event is REJECTED during replay — it changes nothing, and
// the app lists it under "Sync issues" so a person can sort it out.
//
// Order: events the server has numbered come first, by that number (seq), which
// is the same on every phone. Events not yet synced follow, in the order this
// phone created them. The replay is pure: same events in, same state out.

import { fmtMoney } from './money.js';

export const PAYMENTS = ['cash', 'digital'];
// A bought card may also be marked 'owned': the shop already had it (no money moved).
export const BUY_PAYMENTS = ['cash', 'digital', 'owned'];
export const CASH_KINDS = ['in', 'out', 'expense', 'move'];
const COMP_SOURCES = [null, 'comp', 'pct'];

export class LedgerError extends Error {
  constructor(code, message) { super(message); this.name = 'LedgerError'; this.code = code; }
}
// Kept as named classes so callers can catch the common cases.
export class AlreadySoldError extends LedgerError {
  constructor(message) { super('already_sold', message || 'This card is already marked sold.'); this.name = 'AlreadySoldError'; }
}

export function emptyState() {
  return {
    shows: new Map(),   // id -> show
    cards: new Map(),   // id -> card
    people: new Map(),  // id -> person
    cash: new Map(),    // id -> cash entry
    trades: new Map(),  // id -> trade
    rejected: [],       // [{ event, code, reason }]
    count: 0,           // events applied
  };
}

/** Deterministic replay order (see top of file). */
export function compareEvents(a, b) {
  const as = Number.isSafeInteger(a.seq) ? a.seq : null;
  const bs = Number.isSafeInteger(b.seq) ? b.seq : null;
  if (as !== null && bs !== null) return as - bs || cmpStr(a.id, b.id);
  if (as !== null) return -1;
  if (bs !== null) return 1;
  return ((a.local || 0) - (b.local || 0)) || cmpStr(a.id, b.id);
}
function cmpStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

export function orderEvents(events) {
  return [...events].sort(compareEvents);
}

export function replay(events) {
  const st = emptyState();
  for (const ev of orderEvents(events)) applyOrReject(st, ev);
  return st;
}

/** Apply one event; on failure record it as rejected. Returns null or the error. */
export function applyOrReject(st, ev) {
  let err = null;
  try {
    err = apply(st, ev);
  } catch (e) {
    err = { code: 'invalid', message: 'This entry is damaged and was skipped.' };
    console.warn('Event skipped', ev, e);
  }
  if (err) st.rejected.push({ event: ev, code: err.code, reason: err.message });
  else st.count++;
  return err;
}

// ---- validation helpers -----------------------------------------------------------

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 100;
const isCents = (v) => Number.isSafeInteger(v) && v >= 0;
// A real calendar day: '2026-02-30' or '2026-13-45' would sort and total wrongly.
const isDate = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
const isText = (v, max) => typeof v === 'string' && v.length <= max;
const isName = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const optId = (v) => v === null || v === undefined || isId(v);
const fail = (code, message) => ({ code, message });
const damaged = () => fail('invalid', 'This entry is damaged and was skipped.');

function q(name) { return '“' + String(name || '').slice(0, 60) + '”'; }
function showLabel(st, id) { const s = st.shows.get(id); return s ? s.name : 'a deleted show'; }
function personLabel(st, id) { const p = id && st.people.get(id); return p ? p.name : null; }

function validComp(c) {
  if (!COMP_SOURCES.includes(c.compSource ?? null)) return false;
  if (c.compSource === 'comp' && !isCents(c.compCents)) return false;
  if (c.compSource === 'pct' && !(typeof c.compPct === 'number' && Number.isFinite(c.compPct) && c.compPct > 0 && c.compPct <= 100000)) return false;
  return true;
}

function validRef(r) {
  return r === null || r === undefined || (isObj(r) && optId(r.imageId));
}

/** The fields of a newly acquired card shared by buys and trades. */
function validNewCard(c) {
  return isObj(c) && isId(c.id) && isName(c.name, 300) && isText(c.notes ?? '', 4000) &&
    validComp(c) && optId(c.photoId) && validRef(c.refImage);
}

function newCard(c, extra) {
  return {
    id: c.id,
    name: c.name.trim(),
    notes: (c.notes || '').trim(),
    compSource: c.compSource || null,
    compCents: c.compSource === 'comp' ? c.compCents : null,
    compPct: c.compSource === 'pct' ? c.compPct : null,
    photoId: c.photoId || null,
    refImage: c.refImage ? { ...c.refImage } : null,
    sale: null,
    tradeId: null,
    ...extra,
  };
}

function log(card, ev, type, text) {
  card.log.push({ at: ev.at, type, text: text || '', by: ev.author || null, eventId: ev.id });
  card.updatedAt = ev.at;
}

function inUse(st, showId) {
  for (const c of st.cards.values()) {
    if (c.buyShowId === showId || (c.sale && c.sale.showId === showId)) return true;
  }
  for (const e of st.cash.values()) if (e.showId === showId) return true;
  for (const t of st.trades.values()) if (!t.undone && t.showId === showId) return true;
  return false;
}

function validCashEntry(st, e) {
  if (!isObj(e) || !isId(e.id) || !CASH_KINDS.includes(e.kind)) return false;
  if (!Number.isSafeInteger(e.amountCents) || e.amountCents <= 0) return false;
  if (!PAYMENTS.includes(e.account)) return false;
  if (e.kind === 'move' && (!PAYMENTS.includes(e.toAccount) || e.toAccount === e.account)) return false;
  if (!isDate(e.date) || !isText(e.note ?? '', 300)) return false;
  if (!optId(e.personId) || !optId(e.showId)) return false;
  return true;
}

// ---- the reducer --------------------------------------------------------------------

function apply(st, ev) {
  if (!isObj(ev) || !isId(ev.id) || typeof ev.type !== 'string' || !isObj(ev.data) || !Number.isFinite(ev.at)) return damaged();
  const d = ev.data;

  switch (ev.type) {
    // ---- shows ----
    case 'show.create': {
      if (!isId(d.id) || !isName(d.name, 120) || !isDate(d.date)) return damaged();
      if (st.shows.has(d.id)) return fail('duplicate', 'That show already exists.');
      st.shows.set(d.id, {
        id: d.id, name: d.name.trim(), date: d.date, createdAt: ev.at,
        cashBroughtCents: isCents(d.cashBroughtCents) ? d.cashBroughtCents : null,
        countedCents: null, countedAt: null, countedBy: null, countNote: '',
        createdBy: ev.author || null,
      });
      return null;
    }
    case 'show.edit': {
      const s = st.shows.get(d.id);
      if (!s) return fail('missing', 'That show was deleted on another phone, so this change was skipped.');
      if (d.name !== undefined && !isName(d.name, 120)) return damaged();
      if (d.date !== undefined && !isDate(d.date)) return damaged();
      if (d.name !== undefined) s.name = d.name.trim();
      if (d.date !== undefined) s.date = d.date;
      return null;
    }
    case 'show.delete': {
      if (!st.shows.has(d.id)) return fail('missing', 'That show was already deleted.');
      if (inUse(st, d.id)) return fail('in_use', `${q(showLabel(st, d.id))} still has deals recorded on another phone, so it wasn't deleted.`);
      st.shows.delete(d.id);
      return null;
    }
    case 'show.cash': {
      const s = st.shows.get(d.showId);
      if (!s) return fail('missing', 'That show was deleted, so the cash brought wasn’t saved.');
      if (d.broughtCents !== null && !isCents(d.broughtCents)) return damaged();
      s.cashBroughtCents = d.broughtCents;
      if (d.broughtCents === null) { s.countedCents = null; s.countedAt = null; s.countedBy = null; s.countNote = ''; }
      return null;
    }
    case 'show.count': {
      const s = st.shows.get(d.showId);
      if (!s) return fail('missing', 'That show was deleted, so the cash count wasn’t saved.');
      if (d.countedCents !== null && !isCents(d.countedCents)) return damaged();
      if (d.countedCents !== null && s.cashBroughtCents === null) return fail('no_start', 'Enter the cash brought to the show before counting the drawer.');
      if (!isText(d.note ?? '', 300)) return damaged();
      s.countedCents = d.countedCents;
      s.countedAt = d.countedCents === null ? null : ev.at;
      s.countedBy = d.countedCents === null ? null : (ev.author || null);
      s.countNote = d.countedCents === null ? '' : (d.note || '').trim();
      return null;
    }

    // ---- people ----
    case 'person.add': {
      if (!isId(d.id) || !isName(d.name, 60)) return damaged();
      if (st.people.has(d.id)) return fail('duplicate', 'That person already exists.');
      st.people.set(d.id, { id: d.id, name: d.name.trim(), archived: false, createdAt: ev.at });
      return null;
    }
    case 'person.edit': {
      const p = st.people.get(d.id);
      if (!p) return fail('missing', 'That person wasn’t found.');
      if (d.name !== undefined && !isName(d.name, 60)) return damaged();
      if (d.archived !== undefined && typeof d.archived !== 'boolean') return damaged();
      if (d.name !== undefined) p.name = d.name.trim();
      if (d.archived !== undefined) p.archived = d.archived;
      return null;
    }

    // ---- cards ----
    case 'card.buy': {
      const c = d.card;
      if (!validNewCard(c) || !isCents(c.costCents) || !BUY_PAYMENTS.includes(c.payment ?? 'cash') || !optId(c.boughtBy)) return damaged();
      if (st.cards.has(c.id)) return fail('duplicate', 'This card was already saved.');
      if (!st.shows.has(c.buyShowId)) return fail('missing', `The show for ${q(c.name)} was deleted on another phone, so this purchase wasn't recorded.`);
      const card = newCard(c, {
        buyShowId: c.buyShowId, buyAt: ev.at, costCents: c.costCents,
        boughtBy: c.boughtBy || null, payment: c.payment || 'cash',
        createdAt: ev.at, updatedAt: ev.at, log: [],
      });
      if (Array.isArray(d.legacyLog)) {
        for (const l of d.legacyLog) if (isObj(l) && Number.isFinite(l.at) && typeof l.type === 'string') card.log.push({ at: l.at, type: l.type, text: String(l.text || ''), by: null, eventId: ev.id });
        if (Number.isFinite(d.legacyBuyAt)) card.buyAt = d.legacyBuyAt;
      } else {
        log(card, ev, 'buy', '');
      }
      st.cards.set(card.id, card);
      return null;
    }
    case 'card.sell': {
      const card = st.cards.get(d.cardId);
      const s = d.sale;
      if (!isObj(s) || !isId(s.id) || !isCents(s.priceCents) || !isCents(s.feesCents ?? 0) || !isCents(s.shippingCents ?? 0) ||
          !PAYMENTS.includes(s.payment ?? 'cash') || !optId(s.soldBy)) return damaged();
      if (!card) return fail('missing', 'That card was deleted on another phone, so this sale wasn’t recorded.');
      if (card.sale) {
        const who = personLabel(st, card.sale.soldBy);
        return fail('already_sold', `${q(card.name)} was already sold (${fmtMoney(card.sale.priceCents)} at ${showLabel(st, card.sale.showId)}${who ? ' by ' + who : ''}), so this ${fmtMoney(s.priceCents)} sale wasn't counted.`);
      }
      if (!st.shows.has(s.showId)) return fail('missing', `The show for the sale of ${q(card.name)} was deleted, so the sale wasn't recorded.`);
      card.sale = {
        id: s.id, showId: s.showId, at: Number.isFinite(d.legacyAt) ? d.legacyAt : ev.at,
        priceCents: s.priceCents, feesCents: s.feesCents || 0, shippingCents: s.shippingCents || 0,
        soldBy: s.soldBy || null, payment: s.payment || 'cash', tradeId: null, eventId: ev.id,
      };
      if (!Number.isFinite(d.legacyAt)) log(card, ev, 'sell', `Sold at ${showLabel(st, s.showId)} for ${fmtMoney(s.priceCents)}`);
      return null;
    }
    case 'card.undoSale': {
      const card = st.cards.get(d.cardId);
      if (!card) return fail('missing', 'That card was deleted on another phone.');
      if (!card.sale || card.sale.id !== d.saleId) return fail('changed', `The sale of ${q(card.name)} was already undone or changed on another phone, so this undo was skipped.`);
      if (card.sale.tradeId) return fail('in_trade', `${q(card.name)} left in a trade. Undo the trade instead.`);
      card.sale = null;
      log(card, ev, 'undo-sale', isText(d.text ?? '', 500) ? d.text : 'Sale undone');
      return null;
    }
    case 'card.edit': {
      const card = st.cards.get(d.cardId);
      if (!card) return fail('missing', 'That card was deleted on another phone, so this correction was skipped.');
      const p = d.patch || {};
      if (!isObj(p)) return damaged();
      const next = { ...card };
      if (p.name !== undefined) { if (!isName(p.name, 300)) return damaged(); next.name = p.name.trim(); }
      if (p.notes !== undefined) { if (!isText(p.notes, 4000)) return damaged(); next.notes = p.notes.trim(); }
      // A card from a trade is valued by the trade (its cost is the agreed value, and the trade's
      // cash difference depends on it), so its cost and show are changed by undoing the trade.
      if (card.tradeId && ((p.costCents !== undefined && p.costCents !== card.costCents) || (p.buyShowId !== undefined && p.buyShowId !== card.buyShowId))) {
        return fail('in_trade', `${q(card.name)} came from a trade; undo the trade to change its value or show.`);
      }
      if (p.costCents !== undefined) { if (!isCents(p.costCents)) return damaged(); next.costCents = p.costCents; }
      if (p.buyShowId !== undefined) {
        if (!st.shows.has(p.buyShowId)) return fail('missing', 'That show was deleted, so the correction was skipped.');
        next.buyShowId = p.buyShowId;
      }
      if (p.compSource !== undefined) {
        const comp = { compSource: p.compSource || null, compCents: p.compCents ?? null, compPct: p.compPct ?? null };
        if (!validComp(comp)) return damaged();
        next.compSource = comp.compSource;
        next.compCents = comp.compSource === 'comp' ? comp.compCents : null;
        next.compPct = comp.compSource === 'pct' ? comp.compPct : null;
      }
      if (p.boughtBy !== undefined) { if (!optId(p.boughtBy)) return damaged(); next.boughtBy = p.boughtBy || null; }
      if (p.payment !== undefined) {
        if (!BUY_PAYMENTS.includes(p.payment)) return damaged();
        if (card.tradeId) return fail('in_trade', `${q(card.name)} came from a trade; its payment can’t change.`);
        next.payment = p.payment;
      }
      const sp = d.salePatch;
      if (sp !== undefined && sp !== null) {
        if (!isObj(sp)) return damaged();
        if (!card.sale || card.sale.id !== sp.saleId) return fail('changed', `The sale of ${q(card.name)} was undone or changed on another phone, so this correction was skipped.`);
        if (card.sale.tradeId) return fail('in_trade', `${q(card.name)} left in a trade. Undo the trade to change it.`);
        const s = { ...card.sale };
        if (sp.priceCents !== undefined) { if (!isCents(sp.priceCents)) return damaged(); s.priceCents = sp.priceCents; }
        if (sp.feesCents !== undefined) { if (!isCents(sp.feesCents)) return damaged(); s.feesCents = sp.feesCents; }
        if (sp.shippingCents !== undefined) { if (!isCents(sp.shippingCents)) return damaged(); s.shippingCents = sp.shippingCents; }
        if (sp.showId !== undefined) {
          if (!st.shows.has(sp.showId)) return fail('missing', 'That show was deleted, so the correction was skipped.');
          s.showId = sp.showId;
        }
        if (sp.soldBy !== undefined) { if (!optId(sp.soldBy)) return damaged(); s.soldBy = sp.soldBy || null; }
        if (sp.payment !== undefined) { if (!PAYMENTS.includes(sp.payment)) return damaged(); s.payment = sp.payment; }
        next.sale = s;
      }
      if (!isText(d.text ?? '', 1000)) return damaged();
      Object.assign(card, next);
      if (d.text) log(card, ev, 'edit', d.text);
      else card.updatedAt = ev.at;
      return null;
    }
    case 'card.delete': {
      const card = st.cards.get(d.cardId);
      if (!card) return fail('missing', 'That card was already deleted.');
      if (card.tradeId || (card.sale && card.sale.tradeId)) return fail('in_trade', `${q(card.name)} is part of a trade. Undo the trade instead.`);
      st.cards.delete(d.cardId);
      return null;
    }
    case 'card.photo': {
      const card = st.cards.get(d.cardId);
      if (!card) return fail('missing', 'That card was deleted on another phone.');
      if (!optId(d.photoId)) return damaged();
      card.photoId = d.photoId || null;
      log(card, ev, 'edit', isText(d.text ?? '', 300) && d.text ? d.text : (d.photoId ? 'Photo set' : 'Photo removed'));
      return null;
    }
    case 'card.ref': {
      const card = st.cards.get(d.cardId);
      if (!card) return fail('missing', 'That card was deleted on another phone.');
      if (!validRef(d.refImage)) return damaged();
      card.refImage = d.refImage ? { ...d.refImage } : null;
      log(card, ev, 'edit', isText(d.text ?? '', 300) && d.text ? d.text : (d.refImage ? 'Reference image set' : 'Reference image removed'));
      return null;
    }

    // ---- cash ----
    case 'cash.add': {
      const e = d.entry;
      if (!validCashEntry(st, e)) return damaged();
      if (st.cash.has(e.id)) return fail('duplicate', 'That entry was already saved.');
      if (e.showId && !st.shows.has(e.showId)) return fail('missing', 'That show was deleted, so this money entry wasn’t saved.');
      st.cash.set(e.id, cleanCash(e, ev));
      return null;
    }
    case 'cash.edit': {
      const cur = st.cash.get(d.id);
      if (!cur) return fail('missing', 'That money entry was deleted on another phone.');
      if (!isObj(d.patch)) return damaged();
      // Skip undefined fields: sync and backups are JSON, which drops them, so every
      // phone must read an undefined field as "unchanged".
      const p = Object.fromEntries(Object.entries(d.patch).filter(([, v]) => v !== undefined));
      const merged = { ...cur, ...p, id: cur.id };
      if (!validCashEntry(st, merged)) return damaged();
      if (merged.showId && !st.shows.has(merged.showId)) return fail('missing', 'That show was deleted, so the change was skipped.');
      st.cash.set(cur.id, { ...cleanCash(merged, ev), createdAt: cur.createdAt, createdBy: cur.createdBy, updatedAt: ev.at });
      return null;
    }
    case 'cash.delete': {
      if (!st.cash.has(d.id)) return fail('missing', 'That money entry was already deleted.');
      st.cash.delete(d.id);
      return null;
    }

    // ---- trades ----
    case 'trade.make': return applyTrade(st, ev, d.trade);
    case 'trade.undo': {
      const t = st.trades.get(d.tradeId);
      if (!t || t.undone) return fail('missing', 'That trade was already undone.');
      for (const g of t.gets) {
        const c = st.cards.get(g.cardId);
        if (!c) return fail('changed', 'A card from this trade was deleted, so the trade can’t be undone.');
        if (c.sale) return fail('changed', `${q(c.name)} from this trade has since been sold. Undo that sale first.`);
      }
      for (const g of t.gives) {
        const c = st.cards.get(g.cardId);
        if (!c || !c.sale || c.sale.tradeId !== t.id) return fail('changed', 'A card in this trade changed on another phone, so the trade wasn’t undone.');
      }
      for (const g of t.gets) st.cards.delete(g.cardId);
      for (const g of t.gives) {
        const c = st.cards.get(g.cardId);
        c.sale = null;
        log(c, ev, 'undo-sale', 'Trade undone — back in inventory');
      }
      t.undone = true;
      t.undoneAt = ev.at;
      return null;
    }

    default:
      return fail('unknown', 'This entry came from a newer version of the app. Update the app to see it.');
  }
}

function cleanCash(e, ev) {
  return {
    id: e.id, kind: e.kind, amountCents: e.amountCents, account: e.account,
    toAccount: e.kind === 'move' ? e.toAccount : null,
    date: e.date, note: (e.note || '').trim(),
    personId: e.personId || null, showId: e.showId || null,
    createdAt: ev.at, createdBy: ev.author || null, updatedAt: ev.at,
  };
}

/**
 * A trade: cards out at agreed values, cards in at agreed values, cash for the
 * difference. Cards given are sold at their trade value (profit = value − cost);
 * cards received start with their trade value as cost. Values must balance:
 *   value of cards received − value of cards given = cash we paid (negative = cash we got).
 */
function applyTrade(st, ev, t) {
  if (!isObj(t) || !isId(t.id) || !Array.isArray(t.gives) || !Array.isArray(t.gets)) return damaged();
  if (!t.gives.length || !t.gets.length || t.gives.length > 100 || t.gets.length > 100) return damaged();
  if (!Number.isSafeInteger(t.cashCents) || !PAYMENTS.includes(t.payment ?? 'cash') || !optId(t.by) || !isText(t.note ?? '', 1000)) return damaged();
  if (st.trades.has(t.id)) return fail('duplicate', 'This trade was already saved.');
  if (!st.shows.has(t.showId)) return fail('missing', 'The show for this trade was deleted, so the trade wasn’t recorded.');
  const giveIds = new Set();
  let giveTotal = 0;
  for (const g of t.gives) {
    if (!isObj(g) || !isId(g.cardId) || !isCents(g.valueCents) || giveIds.has(g.cardId)) return damaged();
    giveIds.add(g.cardId);
    const c = st.cards.get(g.cardId);
    if (!c) return fail('missing', 'A card in this trade was deleted on another phone, so the trade wasn’t recorded.');
    if (c.sale) return fail('already_sold', `${q(c.name)} was already sold (${fmtMoney(c.sale.priceCents)} at ${showLabel(st, c.sale.showId)}), so this trade wasn't recorded.`);
    giveTotal += g.valueCents;
  }
  const getIds = new Set();
  let getTotal = 0;
  for (const g of t.gets) {
    if (!isObj(g) || !isCents(g.valueCents) || !validNewCard(g.card) || getIds.has(g.card.id) || giveIds.has(g.card.id)) return damaged();
    if (st.cards.has(g.card.id)) return fail('duplicate', 'This trade was already saved.');
    getIds.add(g.card.id);
    getTotal += g.valueCents;
  }
  if (getTotal - giveTotal !== t.cashCents) return damaged();

  const by = t.by || null;
  for (const g of t.gives) {
    const c = st.cards.get(g.cardId);
    c.sale = {
      id: t.id + ':' + g.cardId, showId: t.showId, at: ev.at,
      priceCents: g.valueCents, feesCents: 0, shippingCents: 0,
      soldBy: by, payment: 'trade', tradeId: t.id, eventId: ev.id,
    };
    log(c, ev, 'sell', `Traded away at ${showLabel(st, t.showId)} at ${fmtMoney(g.valueCents)}`);
  }
  for (const g of t.gets) {
    const card = newCard(g.card, {
      buyShowId: t.showId, buyAt: ev.at, costCents: g.valueCents,
      boughtBy: by, payment: 'trade', createdAt: ev.at, updatedAt: ev.at, log: [],
    });
    card.tradeId = t.id;
    log(card, ev, 'buy', '');
    st.cards.set(card.id, card);
  }
  st.trades.set(t.id, {
    id: t.id, showId: t.showId, at: ev.at, by,
    payment: t.payment || 'cash', cashCents: t.cashCents, note: (t.note || '').trim(),
    gives: t.gives.map((g) => ({ cardId: g.cardId, valueCents: g.valueCents })),
    gets: t.gets.map((g) => ({ cardId: g.card.id, valueCents: g.valueCents })),
    giveTotal, getTotal, undone: false, undoneAt: null,
  });
  return null;
}

// ---- migration from the first version (records, not events) ---------------------

/** Turn a v1 ledger (shows + cards with sale/log) into events, preserving dates and history. */
export function legacyToEvents({ shows = [], cards = [] }, { device = 'migrated' } = {}) {
  const out = [];
  let local = 0;
  const push = (type, data, at) => out.push({ id: 'mig-' + type + '-' + (data.id || data.cardId || (data.card && data.card.id)) , type, data, at, device, author: null, seq: null, local: ++local });
  const sortedShows = [...shows].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  for (const s of sortedShows) push('show.create', { id: s.id, name: s.name, date: s.date }, s.createdAt || Date.parse(s.date + 'T12:00:00') || 0);
  const sortedCards = [...cards].sort((a, b) => (a.buyAt || 0) - (b.buyAt || 0));
  for (const c of sortedCards) {
    // The v1 log already holds every buy / sell / undo / edit line, so it's carried over as is.
    const legacyLog = (c.log || []).filter((l) => l && typeof l.type === 'string');
    push('card.buy', {
      card: {
        id: c.id, name: c.name, notes: c.notes || '', buyShowId: c.buyShowId, costCents: c.costCents,
        compSource: c.compSource || null, compCents: c.compCents ?? null, compPct: c.compPct ?? null,
        photoId: c.photoId || null, refImage: c.refImage || null, boughtBy: null, payment: 'cash',
      },
      legacyLog, legacyBuyAt: c.buyAt,
    }, c.createdAt || c.buyAt || 0);
  }
  for (const c of sortedCards) {
    if (!c.sale) continue;
    const s = c.sale;
    out.push({
      id: 'mig-card.sell-' + c.id, type: 'card.sell', at: s.at || 0, device, author: null, seq: null, local: ++local,
      data: { cardId: c.id, legacyAt: s.at, sale: { id: 'mig-sale-' + c.id, showId: s.showId, priceCents: s.priceCents, feesCents: s.feesCents || 0, shippingCents: s.shippingCents || 0, soldBy: null, payment: 'cash' } },
    });
  }
  return out;
}
