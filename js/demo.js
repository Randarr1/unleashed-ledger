// Sample data for the clearly labeled demo ledger. It lives in its own database
// and never syncs. Dates are relative to today so the demo always looks current.
//
// What it shows: two partners, two shows, a cross-show sale (Josh Allen: $800 at
// Harrisburg → $1,050 at Philly, $20 fees, +$230), unsold inventory, starting
// money, cash brought to each show, a table fee, and a counted cash drawer.

function localDate(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function at(dayOffset, hour, minute) {
  const d = new Date();
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
}

export const DEMO_PEOPLE = { alex: 'demo-person-alex', jordan: 'demo-person-jordan' };

export function buildDemo() {
  const now = Date.now();
  const minsAgo = (m) => now - m * 60 * 1000;
  const past = new Date(); past.setDate(past.getDate() - 14);
  const dayBefore = new Date(); dayBefore.setDate(dayBefore.getDate() - 15);
  const H = 'demo-show-harrisburg';
  const P = 'demo-show-philly';
  const { alex, jordan } = DEMO_PEOPLE;

  const events = [];
  let local = 0;
  const ev = (id, type, data, when, author = alex) => events.push({ id: 'demo-ev-' + id, type, data, at: when, device: 'demo', author, seq: null, local: ++local });
  const card = (o) => ({ notes: '', compSource: null, compCents: null, compPct: null, photoId: null, refImage: null, payment: 'cash', ...o });

  ev('p1', 'person.add', { id: alex, name: 'Alex' }, at(-15, 9, 0));
  ev('p2', 'person.add', { id: jordan, name: 'Jordan' }, at(-15, 9, 1));
  ev('m1', 'cash.add', { entry: { id: 'demo-cash-start', kind: 'in', amountCents: 1000000, account: 'cash', date: localDate(dayBefore), note: 'Starting cash', personId: alex, showId: null } }, at(-15, 9, 5));
  ev('m2', 'cash.add', { entry: { id: 'demo-bank-start', kind: 'in', amountCents: 200000, account: 'digital', date: localDate(dayBefore), note: 'Starting bank balance', personId: jordan, showId: null } }, at(-15, 9, 6), jordan);

  ev('s1', 'show.create', { id: H, name: 'Harrisburg Card Show', date: localDate(past), cashBroughtCents: 1000000 }, at(-14, 8, 30));
  ev('m3', 'cash.add', { entry: { id: 'demo-fee-h', kind: 'expense', amountCents: 10000, account: 'cash', date: localDate(past), note: 'Table fee', personId: alex, showId: H } }, at(-14, 8, 45));
  ev('b1', 'card.buy', { card: card({
    id: 'demo-card-allen', name: '2021 Panini Prizm Josh Allen Silver PSA 10', buyShowId: H, costCents: 80000,
    compSource: 'pct', compPct: 80, boughtBy: alex,
    notes: 'The cross-show example: bought at Harrisburg, sold at Philly.',
  }) }, at(-14, 11, 12));
  ev('b2', 'card.buy', { card: card({
    id: 'demo-card-elly', name: '2023 Topps Chrome Elly De La Cruz RC Refractor PSA 9', buyShowId: H, costCents: 14000,
    compSource: 'comp', compCents: 19000, boughtBy: jordan, payment: 'digital', notes: 'Centering is a touch left. Paid by Venmo.',
  }) }, at(-14, 12, 40), jordan);
  ev('b3', 'card.buy', { card: card({
    id: 'demo-card-charizard-base', name: '1999 Pokémon Base Set Charizard Holo #4/102 PSA 7', buyShowId: H, costCents: 62000,
    compSource: 'comp', compCents: 70000, boughtBy: alex,
  }) }, at(-14, 13, 55));
  // Drawer counted at the end of Harrisburg: $10,000 − $100 fee − $800 − $620 = $8,480 (Elly was paid by Venmo).
  ev('c1', 'show.count', { showId: H, countedCents: 848000, note: '' }, at(-14, 17, 30));

  ev('s2', 'show.create', { id: P, name: 'Philly Card Show', date: localDate(new Date()), cashBroughtCents: 400000 }, minsAgo(240));
  ev('m4', 'cash.add', { entry: { id: 'demo-fee-p', kind: 'expense', amountCents: 15000, account: 'cash', date: localDate(new Date()), note: 'Table fee', personId: jordan, showId: P } }, minsAgo(230), jordan);
  ev('b4', 'card.buy', { card: card({
    id: 'demo-card-clark', name: '2024 Panini Prizm WNBA Caitlin Clark RC Silver Raw', buyShowId: P, costCents: 15000,
    compSource: 'pct', compPct: 75, boughtBy: jordan,
  }) }, minsAgo(95), jordan);
  ev('b5', 'card.buy', { card: card({
    id: 'demo-card-charizard-151', name: 'Pokémon 151 Charizard ex #199/165 SIR PSA 10', buyShowId: P, costCents: 26000, boughtBy: alex,
  }) }, minsAgo(60));
  ev('x1', 'card.sell', { cardId: 'demo-card-allen', sale: { id: 'demo-sale-allen', showId: P, priceCents: 105000, feesCents: 2000, shippingCents: 0, soldBy: jordan, payment: 'cash' } }, minsAgo(25), jordan);

  return { events, images: [], meta: { activeShowId: P, myPersonId: alex, deviceId: 'demo' } };
}
