// Pure ledger math. Every total in the app is derived from card records here,
// so a correction or an undone sale is reflected everywhere at once and
// nothing can be counted twice.
//
// Card record:
// {
//   id, name, notes,
//   buyShowId, buyAt (ms), costCents,
//   compSource: 'comp' | 'pct' | null, compCents, compPct,   // whichever was entered
//   photoId, refImage: { imageId, url, source, label, confirmedAt } | null,
//   sale: { showId, at, priceCents, feesCents, shippingCents } | null,
//   log: [{ at, type, text }], createdAt, updatedAt
// }

import { centsToDecimal, fmtMoney } from './money.js';

export function sellingCosts(sale) {
  if (!sale) return 0;
  return (sale.feesCents || 0) + (sale.shippingCents || 0);
}

/** Realized profit for a sold card: sale price - purchase price - selling costs. null when unsold. */
export function profitOf(card) {
  if (!card.sale) return null;
  return card.sale.priceCents - card.costCents - sellingCosts(card.sale);
}

/** Preview helper for the sell form. */
export function previewProfit(priceCents, costCents, feesCents = 0, shippingCents = 0) {
  return priceCents - costCents - (feesCents || 0) - (shippingCents || 0);
}

// ---- Comp math -------------------------------------------------------------

/** Paid $800 at 80% of comp -> comp $1,000. Returns cents or null. */
export function compFromPct(costCents, pct) {
  if (!Number.isFinite(costCents) || !Number.isFinite(pct) || pct <= 0 || costCents <= 0) return null;
  return Math.round((costCents * 100) / pct);
}

/** Paid $800 of a $1,000 comp -> 80. Returns a number or null. */
export function pctFromComp(costCents, compCents) {
  if (!Number.isFinite(costCents) || !Number.isFinite(compCents) || compCents <= 0 || costCents < 0) return null;
  return (costCents / compCents) * 100;
}

/** Estimated comp value in cents for a card, from whichever value was entered. */
export function compValueOf(card) {
  if (card.compSource === 'comp') return card.compCents ?? null;
  if (card.compSource === 'pct') return compFromPct(card.costCents, card.compPct);
  return null;
}

/** Percent of comp paid for a card. */
export function compPctOf(card) {
  if (card.compSource === 'pct') return card.compPct ?? null;
  if (card.compSource === 'comp') return pctFromComp(card.costCents, card.compCents);
  return null;
}

// ---- Totals ----------------------------------------------------------------

/**
 * Totals for one show.
 * Spent = purchases made at this show (whether or not later sold).
 * Sales / realized profit = sales made at this show (wherever the card was bought).
 */
export function showTotals(cards, showId) {
  let spent = 0, sales = 0, profit = 0, bought = 0, sold = 0;
  for (const c of cards) {
    if (c.buyShowId === showId) { spent += c.costCents; bought++; }
    if (c.sale && c.sale.showId === showId) {
      sales += c.sale.priceCents;
      profit += profitOf(c);
      sold++;
    }
  }
  return { spent, sales, profit, bought, sold };
}

/** Totals across every show. Estimated comp is reported separately and never counted as profit. */
export function overallTotals(cards) {
  let spent = 0, sales = 0, profit = 0, costs = 0;
  let inventoryCost = 0, inventoryCount = 0, compEstimate = 0, compCount = 0, soldCount = 0;
  for (const c of cards) {
    spent += c.costCents;
    if (c.sale) {
      sales += c.sale.priceCents;
      costs += sellingCosts(c.sale);
      profit += profitOf(c);
      soldCount++;
    } else {
      inventoryCost += c.costCents;
      inventoryCount++;
      const comp = compValueOf(c);
      if (comp !== null) { compEstimate += comp; compCount++; }
    }
  }
  return { spent, sales, profit, costs, inventoryCost, inventoryCount, compEstimate, compCount, soldCount, cardCount: cards.length };
}

/**
 * Activity for a show, newest first. A card can appear twice (bought here, sold here).
 * A trade is ONE row (its cards aren't listed again), and money entries tagged to the
 * show (table fee, cash added…) are listed too.
 */
export function showActivity(state, showId) {
  const items = [];
  for (const c of state.cards.values()) {
    if (c.buyShowId === showId && !c.tradeId) items.push({ type: 'buy', at: c.buyAt, card: c, key: c.id + ':buy' });
    if (c.sale && c.sale.showId === showId && !c.sale.tradeId) items.push({ type: 'sell', at: c.sale.at, card: c, key: c.id + ':sell' });
  }
  for (const t of state.trades.values()) {
    if (!t.undone && t.showId === showId) items.push({ type: 'trade', at: t.at, trade: t, key: t.id + ':trade' });
  }
  for (const e of state.cash.values()) {
    if (e.showId === showId) items.push({ type: 'cash', at: e.createdAt, entry: e, key: e.id + ':cash' });
  }
  const order = { sell: 0, trade: 1, cash: 2, buy: 3 };
  // Newest first; when timestamps tie, the sale is the later event.
  items.sort((a, b) => (b.at - a.at) || (order[a.type] - order[b.type]));
  return items;
}

// ---- Money: cash on hand, bank & apps, the show drawer, the running total ------------------
//
// Money is never stored as a balance. Every dollar is derived from the records:
//   cash buys and sales, trade cash, money added / taken out / spent, and cash counts.
// So correcting a price or undoing a sale fixes every balance at once.
//
// Accounts: 'cash' (physical cash) and 'digital' (bank, Venmo, PayPal, card).
// A card marked 'owned' was already in the shop's inventory: no money moved.
// A trade card moves no money except the trade's cash difference.

export const ACCOUNT_LABEL = { cash: 'Cash', digital: 'Bank & apps' };
export const PAYMENT_LABEL = { cash: 'Cash', digital: 'Digital', owned: 'Already owned', trade: 'Trade' };

/** Cash received from a sale after fees and shipping. */
export function saleNet(sale) {
  return sale.priceCents - sellingCosts(sale);
}

function showDateOf(state, showId) {
  const s = showId && state.shows.get(showId);
  return s ? s.date : null;
}

/**
 * Every money movement except cash-count adjustments:
 * { account, cents (+ in / − out), showId, date (YYYY-MM-DD), at, kind, ref }
 */
export function baseMovements(state) {
  const out = [];
  for (const c of state.cards.values()) {
    if (c.payment === 'cash' || c.payment === 'digital') {
      out.push({ account: c.payment, cents: -c.costCents, showId: c.buyShowId, date: showDateOf(state, c.buyShowId) || dayKey(c.buyAt), at: c.buyAt, kind: 'buy', ref: c.id });
    }
    if (c.sale && (c.sale.payment === 'cash' || c.sale.payment === 'digital')) {
      out.push({ account: c.sale.payment, cents: saleNet(c.sale), showId: c.sale.showId, date: showDateOf(state, c.sale.showId) || dayKey(c.sale.at), at: c.sale.at, kind: 'sale', ref: c.id });
    }
  }
  for (const t of state.trades.values()) {
    if (!t.undone && t.cashCents !== 0) {
      out.push({ account: t.payment, cents: -t.cashCents, showId: t.showId, date: showDateOf(state, t.showId) || dayKey(t.at), at: t.at, kind: 'trade', ref: t.id });
    }
  }
  for (const e of state.cash.values()) {
    const base = { showId: e.showId, date: e.date, at: e.createdAt, ref: e.id };
    if (e.kind === 'in') out.push({ ...base, account: e.account, cents: e.amountCents, kind: 'in' });
    else if (e.kind === 'out') out.push({ ...base, account: e.account, cents: -e.amountCents, kind: 'out' });
    else if (e.kind === 'expense') out.push({ ...base, account: e.account, cents: -e.amountCents, kind: 'expense' });
    else if (e.kind === 'move') {
      out.push({ ...base, account: e.account, cents: -e.amountCents, kind: 'move' });
      out.push({ ...base, account: e.toAccount, cents: e.amountCents, kind: 'move' });
    }
  }
  return out;
}

/**
 * The cash drawer at one show.
 * expected = cash brought + cash taken in at this show − cash paid out at this show.
 * If the drawer was counted, over/short = counted − expected. That difference is a
 * real gain or loss of cash, and it recalculates itself if a deal is corrected later.
 * `late` counts cash entries logged after the count: the count may be stale, so the
 * app asks for a recount (corrections keep their original time and don't count).
 */
export function drawerFor(state, showId, movements = baseMovements(state)) {
  const show = state.shows.get(showId);
  const countedAt = show && show.countedCents !== null && show.countedCents !== undefined && Number.isFinite(show.countedAt) ? show.countedAt : null;
  let cashIn = 0, cashOut = 0, digitalNet = 0, late = 0;
  for (const m of movements) {
    if (m.showId !== showId) continue;
    if (m.account === 'cash') {
      if (m.cents > 0) cashIn += m.cents; else cashOut -= m.cents;
      if (countedAt !== null && Number.isFinite(m.at) && m.at > countedAt) late++;
    } else digitalNet += m.cents;
  }
  const brought = show ? show.cashBroughtCents : null;
  const expected = brought === null || brought === undefined ? null : brought + cashIn - cashOut;
  const counted = show && show.countedCents !== null && show.countedCents !== undefined ? show.countedCents : null;
  const diff = counted !== null && expected !== null ? counted - expected : null;
  return { brought: brought ?? null, cashIn, cashOut, net: cashIn - cashOut, expected, counted, diff, digitalNet, late: counted === null ? 0 : late };
}

/** All movements including over/short from counted drawers. */
export function allMovements(state) {
  const base = baseMovements(state);
  const out = [...base];
  for (const s of state.shows.values()) {
    const d = drawerFor(state, s.id, base);
    if (d.diff) out.push({ account: 'cash', cents: d.diff, showId: s.id, date: s.date, at: s.countedAt || 0, kind: 'count', ref: s.id });
  }
  return out;
}

/**
 * The whole shop right now.
 * total = cash + bank & apps + inventory at cost.
 * It must also equal: money added − money taken out − expenses + realized profit
 *   + inventory brought in (already owned) + cash over/short. `balanced` checks that.
 */
export function businessSummary(state) {
  const moves = allMovements(state);
  let cash = 0, digital = 0, moneyIn = 0, moneyOut = 0, expenses = 0, overShort = 0;
  for (const m of moves) {
    if (m.account === 'cash') cash += m.cents; else digital += m.cents;
    if (m.kind === 'in') moneyIn += m.cents;
    if (m.kind === 'out') moneyOut -= m.cents;
    if (m.kind === 'expense') expenses -= m.cents;
    if (m.kind === 'count') overShort += m.cents;
  }
  let inventoryCost = 0, inventoryCount = 0, compEstimate = 0, compCount = 0, profit = 0, ownedIn = 0, sales = 0, soldCount = 0;
  for (const c of state.cards.values()) {
    if (c.payment === 'owned') ownedIn += c.costCents;
    if (c.sale) { profit += profitOf(c); sales += c.sale.priceCents; soldCount++; }
    else {
      inventoryCost += c.costCents; inventoryCount++;
      const comp = compValueOf(c);
      if (comp !== null) { compEstimate += comp; compCount++; }
    }
  }
  const total = cash + digital + inventoryCost;
  const fromHistory = moneyIn - moneyOut - expenses + profit + ownedIn + overShort;
  return {
    cash, digital, inventoryCost, inventoryCount, compEstimate, compCount, total,
    moneyIn, moneyOut, expenses, overShort, profit, ownedIn, sales, soldCount,
    net: profit - expenses + overShort,
    fromHistory, balanced: fromHistory === total,
  };
}

/** Expenses tagged to one show (table fee, travel…). */
export function showExpenses(state, showId) {
  let total = 0;
  for (const e of state.cash.values()) if (e.kind === 'expense' && e.showId === showId) total += e.amountCents;
  return total;
}

/**
 * Show by show, oldest first: what the shop looked like after each show.
 * Deals count at their show's date; money entries not tied to a show count on
 * their own date (on or before a show's date = included in that show's row).
 */
export function runningByShow(state) {
  const shows = [...state.shows.values()].sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt - b.createdAt));
  const ord = new Map(shows.map((s, i) => [s.id, i]));
  const base = baseMovements(state);
  const moves = allMovements(state);
  // Deltas: [position, cash, digital, inventory]; position = show index, or a date for untagged entries.
  const tagged = shows.map(() => ({ cash: 0, digital: 0, inv: 0 }));
  const untagged = [];
  const add = (showId, date, account, cents) => {
    const i = showId !== null && showId !== undefined && ord.has(showId) ? ord.get(showId) : null;
    if (i !== null) tagged[i][account === 'cash' ? 'cash' : 'digital'] += cents;
    else untagged.push({ date, account, cents });
  };
  for (const m of moves) add(m.showId, m.date, m.account, m.cents);
  for (const c of state.cards.values()) {
    const bi = ord.get(c.buyShowId);
    if (bi !== undefined) tagged[bi].inv += c.costCents;
    if (c.sale) {
      const si = ord.get(c.sale.showId);
      if (si !== undefined) tagged[si].inv -= c.costCents;
    }
  }
  const rows = [];
  let cash = 0, digital = 0, inv = 0, profitSoFar = 0;
  let u = 0;
  untagged.sort((a, b) => a.date.localeCompare(b.date));
  const cardsArr = [...state.cards.values()];
  shows.forEach((s, i) => {
    while (u < untagged.length && untagged[u].date <= s.date) {
      if (untagged[u].account === 'cash') cash += untagged[u].cents; else digital += untagged[u].cents;
      u++;
    }
    cash += tagged[i].cash; digital += tagged[i].digital; inv += tagged[i].inv;
    const t = showTotals(cardsArr, s.id);
    profitSoFar += t.profit;
    rows.push({
      show: s, ...t, expenses: showExpenses(state, s.id), drawer: drawerFor(state, s.id, base),
      cashAfter: cash, digitalAfter: digital, inventoryAfter: inv, totalAfter: cash + digital + inv, profitSoFar,
    });
  });
  return rows;
}

/** Totals per person (who bought / sold / added money). Key '' = nobody chosen. */
export function personTotals(state) {
  const map = new Map();
  const get = (id) => {
    const k = id || '';
    if (!map.has(k)) map.set(k, { personId: k, boughtCount: 0, boughtCents: 0, soldCount: 0, salesCents: 0, profitCents: 0, moneyIn: 0, moneyOut: 0, expenses: 0 });
    return map.get(k);
  };
  for (const c of state.cards.values()) {
    if (c.payment !== 'owned') { const b = get(c.boughtBy); b.boughtCount++; b.boughtCents += c.costCents; }
    if (c.sale) { const s = get(c.sale.soldBy); s.soldCount++; s.salesCents += c.sale.priceCents; s.profitCents += profitOf(c); }
  }
  for (const e of state.cash.values()) {
    const p = get(e.personId);
    if (e.kind === 'in') p.moneyIn += e.amountCents;
    if (e.kind === 'out') p.moneyOut += e.amountCents;
    if (e.kind === 'expense') p.expenses += e.amountCents;
  }
  return map;
}

/** Group activity items by local calendar day, preserving order. */
export function groupByDay(items) {
  const groups = [];
  let current = null;
  for (const it of items) {
    const key = dayKey(it.at);
    if (!current || current.key !== key) {
      current = { key, at: it.at, items: [] };
      groups.push(current);
    }
    current.items.push(it);
  }
  return groups;
}

export function dayKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * Card history, oldest first: the purchase, corrections, earlier sales that were
 * undone (as notes), and the current sale. `by` = who logged it.
 */
export function cardHistory(card) {
  const log = card.log || [];
  const buyEntry = log.find((l) => l.type === 'buy');
  const events = [{ type: 'buy', at: card.buyAt, by: buyEntry ? buyEntry.by : null }];
  for (const entry of log) {
    if (entry.type === 'buy') continue;
    if (entry.type === 'sell') {
      const current = card.sale && (entry.eventId === card.sale.eventId || entry.at === card.sale.at);
      if (!current) events.push({ type: 'past-sale', at: entry.at, text: entry.text, by: entry.by || null });
      continue;
    }
    events.push({ type: entry.type, at: entry.at, text: entry.text, by: entry.by || null });
  }
  if (card.sale) {
    const saleEntry = log.find((l) => l.type === 'sell' && (l.eventId === card.sale.eventId || l.at === card.sale.at));
    events.push({ type: 'sell', at: card.sale.at, by: saleEntry ? saleEntry.by : null });
  }
  events.sort((a, b) => (a.at - b.at) || (rank(a.type) - rank(b.type)));
  return events;
}
function rank(t) { return t === 'buy' ? 0 : t === 'sell' ? 2 : 1; }

// ---- Search ----------------------------------------------------------------

export function normalize(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9#/.]+/g, ' ')
    .trim();
}

/** Every word typed must appear somewhere in the card name or notes, in any order. */
export function matchesQuery(card, query) {
  const q = normalize(query);
  if (!q) return true;
  const hay = normalize(card.name + ' ' + (card.notes || ''));
  return q.split(' ').every((w) => hay.includes(w));
}

// ---- Placeholder initials -----------------------------------------------------

const NOISE = new Set([
  'psa', 'bgs', 'cgc', 'sgc', 'tag', 'bvg', 'hga', 'isa', 'csg', 'gma', 'beckett', 'raw', 'gem', 'mint', 'mt', 'nm', 'ex', 'vg', 'pristine', 'black', 'label',
  'pokemon', 'panini', 'topps', 'prizm', 'select', 'optic', 'donruss', 'mosaic', 'bowman', 'chrome', 'upper', 'deck', 'fleer', 'score', 'hoops',
  'contenders', 'national', 'treasures', 'flawless', 'immaculate', 'spectra', 'obsidian', 'origins', 'phoenix', 'certified', 'chronicles', 'absolute',
  'stadium', 'club', 'heritage', 'finest', 'sapphire', 'update', 'series', 'base', 'set', 'holo', 'reverse', 'refractor', 'silver', 'gold', 'green',
  'red', 'blue', 'orange', 'purple', 'pink', 'black', 'white', 'rc', 'rookie', 'auto', 'autograph', 'patch', 'rpa', 'sp', 'ssp', 'parallel', 'wave',
  'shimmer', 'cracked', 'ice', 'disco', 'hyper', 'scope', 'tie', 'dye', 'velocity', 'first', 'edition', '1st', 'shadowless', 'unlimited', 'promo',
  'full', 'art', 'alt', 'alternate', 'secret', 'rare', 'sir', 'ir', 'ar', 'illustration', 'special', 'ultra', 'card', 'the', 'of', 'and', 'jp', 'japanese', 'english',
  'nfl', 'nba', 'wnba', 'mlb', 'nhl', 'ufc', 'wwe', 'mls', 'ncaa', 'fifa', 'sports', 'football', 'basketball', 'baseball', 'hockey', 'soccer', 'slab', 'graded', 'insert',
]);

export function initials(name) {
  const words = String(name || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .split(/[\s\-–—_,()|]+/)
    .map((w) => w.replace(/[^A-Za-z0-9'.]/g, ''))
    .filter(Boolean);
  const meaningful = words.filter((w) => /[A-Za-z]/.test(w) && !/\d/.test(w) && !NOISE.has(w.toLowerCase().replace(/[.']/g, '')));
  const pick = meaningful.length ? meaningful : words.filter((w) => /[A-Za-z]/.test(w));
  if (!pick.length) return '#';
  if (pick.length === 1) return pick[0][0].toUpperCase();
  return (pick[0][0] + pick[1][0]).toUpperCase();
}

// ---- CSV -------------------------------------------------------------------

function csvCell(value, { text = false } = {}) {
  let s = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formulas in free-text fields (card names, notes, show names).
  if (text && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function isoDate(ms) {
  return ms ? dayKey(ms) : '';
}

export const CSV_HEADERS = [
  'Card', 'Status', 'Purchase show', 'Purchase show date', 'Purchase date', 'Cost', 'Bought by', 'Paid with',
  'Est. comp', 'Paid % of comp', 'Sale show', 'Sale show date', 'Sale date', 'Sale price',
  'Fees', 'Shipping', 'Selling costs', 'Profit', 'Sold by', 'Sale paid with', 'Notes',
];

export function toCSV(cards, showsById, peopleById = new Map()) {
  const who = (id) => { const p = id && peopleById.get(id); return p ? p.name : ''; };
  const rows = [CSV_HEADERS.map((h) => csvCell(h))];
  const sorted = [...cards].sort((a, b) => a.buyAt - b.buyAt);
  for (const c of sorted) {
    const buyShow = showsById.get(c.buyShowId);
    const saleShow = c.sale ? showsById.get(c.sale.showId) : null;
    const comp = compValueOf(c);
    const pct = compPctOf(c);
    rows.push([
      csvCell(c.name, { text: true }),
      c.sale ? 'Sold' : 'Available',
      csvCell(buyShow ? buyShow.name : '', { text: true }),
      buyShow ? buyShow.date : '',
      isoDate(c.buyAt),
      centsToDecimal(c.costCents),
      csvCell(who(c.boughtBy), { text: true }),
      PAYMENT_LABEL[c.payment || 'cash'] || '',
      comp === null ? '' : centsToDecimal(comp),
      pct === null ? '' : (Math.round(pct * 10) / 10).toString(),
      csvCell(saleShow ? saleShow.name : '', { text: true }),
      saleShow ? saleShow.date : '',
      c.sale ? isoDate(c.sale.at) : '',
      c.sale ? centsToDecimal(c.sale.priceCents) : '',
      c.sale ? centsToDecimal(c.sale.feesCents || 0) : '',
      c.sale ? centsToDecimal(c.sale.shippingCents || 0) : '',
      c.sale ? centsToDecimal(sellingCosts(c.sale)) : '',
      c.sale ? centsToDecimal(profitOf(c)) : '',
      csvCell(c.sale ? who(c.sale.soldBy) : '', { text: true }),
      c.sale ? PAYMENT_LABEL[c.sale.payment || 'cash'] || '' : '',
      csvCell(c.notes || '', { text: true }),
    ]);
  }
  return rows.map((r) => r.join(',')).join('\r\n') + '\r\n';
}

export const MONEY_CSV_HEADERS = ['Date', 'Type', 'Account', 'Amount', 'Show', 'Person', 'Note'];
const MONEY_KIND_LABEL = { in: 'Money added', out: 'Money taken out', expense: 'Expense', move: 'Moved' };

/** Money entries (added, taken out, expenses, moves) and cash-count differences. */
export function toMoneyCSV(state) {
  const showName = (id) => { const s = id && state.shows.get(id); return s ? s.name : ''; };
  const who = (id) => { const p = id && state.people.get(id); return p ? p.name : ''; };
  const rows = [MONEY_CSV_HEADERS.map((h) => csvCell(h))];
  const items = [];
  for (const e of state.cash.values()) {
    const sign = e.kind === 'in' ? 1 : e.kind === 'move' ? 1 : -1;
    items.push([e.date, MONEY_KIND_LABEL[e.kind], e.kind === 'move' ? `${ACCOUNT_LABEL[e.account]} → ${ACCOUNT_LABEL[e.toAccount]}` : ACCOUNT_LABEL[e.account],
      centsToDecimal(sign * e.amountCents), showName(e.showId), who(e.personId), e.note]);
  }
  for (const m of allMovements(state)) {
    if (m.kind === 'count') items.push([m.date, m.cents > 0 ? 'Cash count over' : 'Cash count short', ACCOUNT_LABEL.cash, centsToDecimal(m.cents), showName(m.showId), '', '']);
  }
  items.sort((a, b) => a[0].localeCompare(b[0]));
  for (const it of items) {
    rows.push([it[0], it[1], it[2], it[3], csvCell(it[4], { text: true }), csvCell(it[5], { text: true }), csvCell(it[6] || '', { text: true })]);
  }
  return rows.map((r) => r.join(',')).join('\r\n') + '\r\n';
}

// ---- Image search query ---------------------------------------------------------

/** Turn "1999 Pokémon Base Set Charizard Holo #4 PSA 7" into something an image search understands. */
export function guessPokemonQuery(name) {
  let s = String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
  s = s.replace(/\b(PSA|BGS|CGC|SGC|TAG|BVG|HGA|ISA|CSG|Beckett)\s*\d+(\.\d)?\b/gi, ' ');
  s = s.replace(/#\s*\w+(\/\w+)?/g, ' ');
  s = s.replace(/\b\d{1,3}\/\d{1,3}\b/g, ' ');
  s = s.replace(/\b(19|20)\d{2}\b/g, ' ');
  const drop = /^(pokemon|base|set|holo|reverse|1st|first|edition|shadowless|unlimited|promo|full|art|alt|alternate|secret|rare|sir|ir|illustration|special|ultra|gem|mint|raw|jp|japanese|english|graded|slab|card|psa|bgs|cgc|sgc|tag|nm|lp|mp)$/i;
  const words = s.split(/\s+/).filter((w) => w && !drop.test(w));
  return words.join(' ').trim();
}

/** Pull a set total out of a name: "4/102" -> "102". */
export function guessCardTotal(name) {
  const m = String(name || '').match(/\b\d{1,3}\s*\/\s*(\d{1,3})\b/);
  return m ? m[1].replace(/^0+(?=\d)/, '') : null;
}

/** Pull a card number out of a name: "#4", "4/102", "#199/165" -> "4" / "199". */
export function guessCardNumber(name) {
  const s = String(name || '');
  let m = s.match(/#\s*([A-Za-z]*\d+[A-Za-z]*)/);
  if (m) return m[1].replace(/^0+(?=\d)/, '');
  m = s.match(/\b(\d{1,3})\/\d{1,3}\b/);
  if (m) return m[1].replace(/^0+(?=\d)/, '');
  return null;
}

export function describeSale(card, showName) {
  if (!card.sale) return '';
  return `Sold at ${showName} for ${fmtMoney(card.sale.priceCents)}`;
}
