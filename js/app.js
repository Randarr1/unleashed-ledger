// Unleashed Show Ledger — boot, main views (Shows, Inventory, Money), navigation.

import { store } from './store.js';
import { sync } from './sync.js';
import {
  showTotals, showActivity, groupByDay, matchesQuery, profitOf, compValueOf, drawerFor, showExpenses,
  businessSummary, runningByShow, personTotals, ACCOUNT_LABEL, PAYMENT_LABEL, normalize,
} from './ledger.js';
import { fmtMoney, gainClass } from './money.js';
import { esc, icon, fmtShowDate, fmtTime, fmtDay, notifySheets, toast, todayISO, $ } from './ui.js';
import { thumbHTML, hydrateImages, profitHTML, showStackHTML, whoHTML } from './components.js';
import { SHOP } from './config.js';
import {
  openBuySheet, openSellSheet, openCardSheet, openNewShowSheet, openMenuSheet, exportCSV, exportMoneyCSV,
} from './sheets.js';
import {
  openTradeSheet, openTradeView, openCashSheet, openDrawerSheet, openPeopleSheet, openSyncSheet, openIssuesSheet,
} from './sheets-more.js';
import { parseMoney } from './money.js';

const ui = {
  tab: 'shows',
  invFilter: 'available',
  invQuery: '',
  invPerson: '',
  lastActiveShowId: null,
};

const view = () => document.getElementById('view');

// ---- Rendering ----------------------------------------------------------------

function render() {
  renderBanner();
  document.body.dataset.tab = ui.tab;
  for (const b of document.querySelectorAll('.tabbar [data-tab]')) {
    b.classList.toggle('active', b.dataset.tab === ui.tab);
    b.setAttribute('aria-current', b.dataset.tab === ui.tab ? 'page' : 'false');
  }
  const noShows = !store.shows.length;
  document.getElementById('actionbar').hidden = noShows;
  if (ui.tab === 'inventory') renderInventory();
  else if (ui.tab === 'money') renderMoney();
  else if (noShows) renderWelcome();
  else renderShows();
  paintSync(sync.status);
}

function brandbarHTML() {
  return `<div class="brandbar">
    <img class="brand-logo" src="icons/logo.png" alt="" width="44" height="41">
    <div class="brand-text">
      <div class="brand-name">${esc(SHOP.name)}</div>
      <div class="brand-sub">${esc(SHOP.place)}</div>
    </div>
    ${store.mode === 'real' ? '<button type="button" class="sync-pill" data-act="sync" aria-live="polite"></button>' : ''}
    <button type="button" class="icon-btn" data-act="menu" aria-label="Menu">${icon('more')}</button>
  </div>`;
}

/** The small sync status pill in the header. Updated in place, without a full re-render. */
function paintSync(st) {
  for (const el of document.querySelectorAll('.sync-pill')) {
    let cls = 'sync-pill', html;
    if (store.mode !== 'real') { el.hidden = true; continue; }
    el.hidden = false;
    if (!store.syncEnabled) { cls += ' is-off'; html = `${icon('cloudOff')}<span>Sync off</span>`; }
    else if (st.state === 'syncing') { cls += ' is-busy'; html = `<span class="spinner"></span><span>Syncing</span>`; }
    else if (st.state === 'offline') { cls += ' is-wait'; html = `${icon('offline')}<span>${st.pending ? st.pending + ' waiting' : 'Offline'}</span>`; }
    else if (st.state === 'error') { cls += ' is-err'; html = `${icon('alert')}<span>Sync problem</span>`; }
    else if (st.pending) { cls += ' is-wait'; html = `${icon('sync')}<span>${st.pending} to send</span>`; }
    else { cls += ' is-ok'; html = `${icon('check')}<span>Synced</span>`; }
    el.className = cls;
    el.innerHTML = html;
    el.setAttribute('aria-label', 'Sync: ' + el.textContent);
  }
}

function renderBanner() {
  const el = document.getElementById('banner');
  const offline = !navigator.onLine;
  let html = '';
  if (store.mode === 'demo') {
    html += `<div class="demo-banner" role="note">
      <span class="demo-badge">${icon('flask')} Demo</span>
      <span class="demo-text">Sample data — kept apart from your real ledger</span>
      <button type="button" class="demo-exit" data-act="exit-demo">Exit demo</button>
    </div>`;
  }
  if (offline) {
    html += `<div class="offline-banner">${icon('offline')} Offline — everything still saves on this phone${store.syncEnabled ? ' and syncs later' : ''}</div>`;
  }
  if (store.issues.length) {
    html += `<button type="button" class="issues-banner" data-act="issues">${icon('alert')}
      <span><b>${store.issues.length} ${store.issues.length === 1 ? 'entry' : 'entries'} didn’t apply</b> — usually the same card sold on two phones. Tap to review.</span></button>`;
  }
  if (store.mode === 'real' && store.people.length && !store.myPersonId) {
    html += `<button type="button" class="who-banner" data-act="who">${icon('user')}
      <span><b>Who’s using this phone?</b> Tap to pick your name — deals you log are marked with it.</span></button>`;
  }
  if (needsInstallTip()) {
    html += `<div class="install-banner" role="note">
      <span><b>Install before you log deals.</b> Tap <b>Share → Add to Home Screen</b>. Safari can clear website data, and the Home Screen app keeps its own records.${store.cards.length && store.mode === 'real' ? (store.syncEnabled ? ' Your synced records will download in the installed app.' : ' To move what’s here: Menu → Download backup, then Restore in the installed app.') : ''}</span>
      <button type="button" class="icon-btn" data-act="dismiss-install" aria-label="Dismiss">${icon('close')}</button>
    </div>`;
  }
  el.innerHTML = html;
}

/** iPhone/iPad Safari (not the installed Home Screen app) keeps data separately and may clear it. */
function needsInstallTip() {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  let dismissed = false;
  try { dismissed = localStorage.getItem('show-ledger.installTipDismissed') === '1'; } catch {}
  return ios && !standalone && !dismissed;
}

function renderWelcome() {
  const needName = store.mode === 'real' && !store.people.length;
  view().innerHTML = `
    <section class="welcome">
      <img class="welcome-logo" src="icons/logo.png" alt="${esc(SHOP.name)}" width="222" height="207">
      <div class="wordmark">Show <span>Ledger</span></div>
      <p class="welcome-lede">Every buy, sell and trade at every show — and the cash in the drawer — for ${esc(SHOP.name)}.</p>
      <form class="welcome-form" id="welcome-form" novalidate>
        <h2 class="section-label">Start your first show</h2>
        ${needName ? `<label class="field">
          <span class="field-label">Your name</span>
          <input name="who" maxlength="40" autocapitalize="words" autocomplete="given-name" placeholder="First name" required>
          <span class="field-hint">Marks the deals you log. Add partners later in Menu → Partners.</span>
          <span class="field-err" data-err="who"></span>
        </label>` : ''}
        <label class="field">
          <span class="field-label">Show name</span>
          <input name="name" maxlength="80" autocapitalize="words" placeholder="Philly Card Show" required>
          <span class="field-err" data-err="name"></span>
        </label>
        <label class="field">
          <span class="field-label">Date</span>
          <input name="date" type="date" value="${todayISO()}" required>
          <span class="field-err" data-err="date"></span>
        </label>
        <label class="field">
          <span class="field-label">Cash brought <span class="opt">optional — for the end-of-show count</span></span>
          <span class="money"><span class="cur">$</span><input name="cash" inputmode="decimal" autocomplete="off" placeholder="0" aria-label="Cash brought to the show"></span>
          <span class="field-err" data-err="cash"></span>
        </label>
        <button class="btn btn-primary btn-block" type="submit">Start show</button>
      </form>
      ${store.mode === 'real' ? `<div class="welcome-or"><span>or</span></div>
        <button type="button" class="btn btn-ghost-strong btn-block" data-act="sync">${icon('sync')} Join your shop’s synced ledger</button>
        <p class="fine">A partner already set it up? Join with the shop’s code and everything downloads to this phone.</p>
        <button type="button" class="btn btn-ghost btn-block welcome-demo" data-act="enter-demo">${icon('flask')} Explore the demo ledger</button>
        <p class="fine">Two sample shows, two partners, a cross-show sale and cash counts. Stored separately — it never touches your records.</p>` : ''}
    </section>`;
  const form = $('#welcome-form');
  let busy = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return; // a double tap must not create two shows
    const who = form.who ? form.who.value.trim() : '';
    const name = form.name.value.trim();
    const date = form.date.value;
    const cash = parseMoney(form.cash.value);
    const err = (k, m) => { const el = form.querySelector(`[data-err="${k}"]`); if (el) el.textContent = m; };
    err('who', form.who && !who ? 'Enter your name.' : '');
    err('name', name ? '' : 'Give the show a name.');
    err('date', date ? '' : 'Pick a date.');
    err('cash', Number.isNaN(cash) ? 'Use a dollar amount like 4000.' : '');
    if ((form.who && !who) || !name || !date || Number.isNaN(cash)) return;
    busy = true;
    form.querySelector('button[type="submit"]').disabled = true;
    try {
      if (form.who) {
        const id = await store.addPerson(who);
        await store.setMyPerson(id);
      }
      await store.createShow({ name, date, cashBroughtCents: cash });
      toast(`Started <b>${esc(name)}</b>`);
    } catch (err2) {
      busy = false;
      form.querySelector('button[type="submit"]').disabled = false;
      toast('Could not create the show — ' + esc(err2.message));
    }
  });
}

function renderShows() {
  const show = store.activeShow;
  const totals = showTotals(store.cards, show.id);
  const activity = showActivity(store.state, show.id);
  const groups = groupByDay(activity);
  const drawer = drawerFor(store.state, show.id);
  const expenses = showExpenses(store.state, show.id);
  const boughtHere = store.cards.filter((c) => c.buyShowId === show.id);
  const tradeValueIn = boughtHere.filter((c) => c.tradeId).reduce((s, c) => s + c.costCents, 0);
  const ownedIn = boughtHere.filter((c) => c.payment === 'owned').reduce((s, c) => s + c.costCents, 0);
  const changedShow = ui.lastActiveShowId !== show.id;
  ui.lastActiveShowId = show.id;

  view().innerHTML = `
    ${brandbarHTML()}
    <header class="show-head">
      <div class="show-title-row">
        <div class="show-title-col">
          <span class="eyebrow">${esc(fmtShowDate(show.date))}</span>
          <h1 class="show-name">${esc(show.name)}</h1>
        </div>
        ${showStackHTML(show.id)}
      </div>
    </header>

    <nav class="show-tabs" aria-label="Your shows">
      <div class="show-tabs-scroll" role="tablist">
        ${store.shows.map((s) => `
          <button type="button" role="tab" class="chip${s.id === show.id ? ' active' : ''}" data-show="${esc(s.id)}" aria-selected="${s.id === show.id}">
            <span class="chip-name">${esc(s.name)}</span><span class="chip-date">${esc(fmtShowDate(s.date, 'short'))}</span>
          </button>`).join('')}
      </div>
      <button type="button" class="chip chip-add" data-act="new-show">${icon('plus')} Show</button>
    </nav>

    <section class="stats" aria-label="Show totals">
      <div class="stat">
        <div class="stat-label">Spent</div>
        <div class="stat-num num">${fmtMoney(totals.spent)}</div>
        <div class="stat-sub">${totals.bought} ${totals.bought === 1 ? 'card' : 'cards'}${ownedIn ? ` · ${fmtMoney(ownedIn)} owned` : tradeValueIn ? ' · incl. trades' : ' bought'}</div>
      </div>
      <div class="stat">
        <div class="stat-label">Sales</div>
        <div class="stat-num num">${fmtMoney(totals.sales)}</div>
        <div class="stat-sub">${totals.sold} ${totals.sold === 1 ? 'card' : 'cards'} sold</div>
      </div>
      <div class="stat">
        <div class="stat-label">Realized profit</div>
        <div class="stat-num num ${gainClass(totals.profit)}">${fmtMoney(totals.profit, { sign: true })}</div>
        <div class="stat-sub">on sales here</div>
      </div>
    </section>
    ${expenses ? `<div class="after-exp">Expenses here <span class="num">${fmtMoney(expenses)}</span> · after expenses <span class="num ${gainClass(totals.profit - expenses)}">${fmtMoney(totals.profit - expenses, { sign: true })}</span></div>` : ''}

    ${drawerHTML(show, drawer)}

    <section class="activity">
      <div class="section-head">
        <h2 class="section-label">Activity</h2>
        <span class="section-count">${activity.length ? activity.length + (activity.length === 1 ? ' entry' : ' entries') : ''}</span>
      </div>
      ${groups.length ? groups.map((g) => `
        <h3 class="day-label">${esc(fmtDay(g.at))}</h3>
        <ul class="rows">
          ${g.items.map((it) => activityRow(it, show.id)).join('')}
        </ul>`).join('') : `
        <div class="empty">
          <p><b>No deals logged at this show yet.</b></p>
          <p>Tap <b>Buy</b> when you pick something up, <b>Sell</b> to sell from any show’s inventory, or <b>Trade</b> for a swap.</p>
        </div>`}
    </section>`;

  hydrateImages(view());
  if (changedShow) {
    const active = view().querySelector('.chip.active');
    if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

/** True once any cash has been added with Money → Add money. */
function startCashEntered() {
  for (const e of store.state.cash.values()) if (e.kind === 'in' && e.account === 'cash') return true;
  return false;
}

/**
 * Cash at the newest show is part of the shop's cash, so the drawer can't hold more
 * than the shop has on record — unless the starting cash was never entered. Only
 * asked before any cash was added: afterwards, a deposit after the show can
 * legitimately leave the shop's cash below the last drawer.
 */
function startCashGap() {
  if (startCashEntered()) return null;
  const latest = store.shows[0];
  if (!latest) return null;
  const d = drawerFor(store.state, latest.id);
  if (d.brought === null) return null;
  const inDrawer = d.counted !== null ? d.counted : d.expected;
  const cash = businessSummary(store.state).cash;
  return inDrawer > cash ? { showId: latest.id, gap: inDrawer - cash, cash, inDrawer } : null;
}

/** Starting balances are dated on the first show's date so every show's running total includes them. */
function firstShowDate() {
  const last = store.shows[store.shows.length - 1];
  const t = todayISO();
  return last && last.date < t ? last.date : t;
}

function startCashButton(gap, label = 'Add starting cash') {
  return `<button type="button" class="btn btn-soft" data-cash-new="in" data-cash-amount="${gap}" data-cash-note="Starting cash" data-cash-date="${firstShowDate()}">${icon('plus')}<span>${label}</span></button>`;
}

function drawerHTML(show, d) {
  const flow = `<span class="num gain">+${fmtMoney(d.cashIn)}</span> in · <span class="num">−${fmtMoney(d.cashOut)}</span> out`;
  if (d.brought === null) {
    return `<section class="drawer">
      <div class="drawer-top">
        <span class="drawer-title">${icon('cash')} Cash drawer</span>
        <button type="button" class="text-btn" data-act="expense">+ Expense</button>
      </div>
      <button type="button" class="drawer-set" data-act="drawer"><span>Set the cash you brought</span><small>Cash here so far: ${flow}${d.digitalNet ? ` · digital ${fmtMoney(d.digitalNet, { sign: true })}` : ''}</small></button>
    </section>`;
  }
  let countLine;
  if (d.counted === null) countLine = `<button type="button" class="btn btn-soft drawer-count" data-act="drawer">Count the drawer</button>`;
  else if (d.diff === 0) countLine = `<span class="count-ok">${icon('check')} Counted <span class="num">${fmtMoney(d.counted)}</span> — exact</span>`;
  else countLine = `<span class="count-off ${d.diff > 0 ? 'gain' : 'loss'}">Counted <span class="num">${fmtMoney(d.counted)}</span> · ${d.diff > 0 ? 'over' : 'short'} <span class="num">${fmtMoney(Math.abs(d.diff))}</span></span>`;
  const g = startCashGap();
  const gapNote = g && g.showId === show.id
    ? `<div class="gap-note"><p>The shop’s cash on record is only <b class="num">${fmtMoney(g.cash)}</b>, but this drawer holds <b class="num">${fmtMoney(g.inDrawer)}</b>. Record the shop’s starting cash (all of it, including what you brought) so the running totals are right.</p>${startCashButton(g.gap)}</div>` : '';
  return `<section class="drawer">
    <div class="drawer-top">
      <span class="drawer-title">${icon('cash')} Cash drawer</span>
      <span class="drawer-links"><button type="button" class="text-btn" data-act="expense">+ Expense</button><button type="button" class="text-btn" data-act="drawer">Edit</button></span>
    </div>
    <div class="drawer-grid">
      <div><span class="dl">Brought</span><span class="dv num">${fmtMoney(d.brought)}</span></div>
      <div><span class="dl">Cash in / out</span><span class="dv small">${flow}</span></div>
      <div><span class="dl">Should have</span><span class="dv num strong">${fmtMoney(d.expected)}</span></div>
    </div>
    <div class="drawer-foot">${countLine}${d.digitalNet ? `<span class="muted small">Digital here: <span class="num">${fmtMoney(d.digitalNet, { sign: true })}</span> (not in the drawer)</span>` : ''}</div>
    ${d.late ? `<div class="gap-note"><p><b>${d.late === 1 ? '1 cash entry was' : `${d.late} cash entries were`} logged after this count.</b> If ${d.late === 1 ? 'it' : 'they'} happened before you counted, the ${d.diff > 0 ? 'over' : d.diff < 0 ? 'short' : 'count'} is right. If not, count the drawer again.</p><button type="button" class="btn btn-soft" data-act="drawer">${icon('cash')}<span>Count again</span></button></div>` : ''}
    ${gapNote}
  </section>`;
}

function payNote(p) {
  return p && p !== 'cash' ? ` · <span class="paytag">${esc(PAYMENT_LABEL[p] || p)}</span>` : '';
}

function activityRow(it, showId) {
  if (it.type === 'trade') return tradeRow(it.trade);
  if (it.type === 'cash') return cashRow(it.entry);
  const c = it.card;
  let meta, amount, tag, extra = '';
  if (it.type === 'buy') {
    amount = `<span class="num amt">${fmtMoney(c.costCents)}</span>`;
    tag = '<span class="tag tag-bought">Bought</span>';
    if (c.sale) {
      const verb = c.sale.tradeId ? 'Traded' : 'Sold';
      meta = c.sale.showId === showId ? `${verb} here later` : `${verb} at ${esc(store.showName(c.sale.showId))}`;
      meta = `<span class="meta-link">${meta}</span>`;
    } else {
      meta = `In inventory <button type="button" class="sell-inline" data-sell="${esc(c.id)}" aria-label="Sell ${esc(c.name)}">Sell</button>`;
    }
    const who = store.personName(c.boughtBy);
    meta = `${fmtTime(it.at)}${who ? ' · ' + esc(who) : ''}${payNote(c.payment)} · ${meta}`;
  } else {
    amount = `<span class="num amt">${fmtMoney(c.sale.priceCents)}</span>`;
    tag = '<span class="tag tag-sold">Sold</span>';
    const where = c.buyShowId === showId ? 'Bought here' : `Bought at ${esc(store.showName(c.buyShowId))}`;
    const who = store.personName(c.sale.soldBy);
    meta = `${fmtTime(it.at)}${who ? ' · ' + esc(who) : ''}${payNote(c.sale.payment)} · <span class="meta-link">${where}</span>`;
    extra = profitHTML(profitOf(c));
  }
  return `<li>
    <div class="row" data-card="${esc(c.id)}" role="button" tabindex="0">
      ${thumbHTML(c)}
      <span class="row-main">
        <span class="row-name">${esc(c.name)}</span>
        <span class="row-meta">${meta}</span>
      </span>
      <span class="row-end">
        <span class="row-amt">${amount}${extra ? `<span class="row-profit">${extra}</span>` : ''}</span>
        ${tag}
      </span>
    </div>
  </li>`;
}

function tradeRow(t) {
  const got = t.gets.map((g) => store.cardsById.get(g.cardId)).filter(Boolean);
  const gave = t.gives.map((g) => store.cardsById.get(g.cardId)).filter(Boolean);
  const profit = gave.reduce((s, c) => s + (c.sale && c.sale.tradeId === t.id ? profitOf(c) : 0), 0);
  const who = store.personName(t.by);
  const cash = t.cashCents > 0 ? `you paid ${fmtMoney(t.cashCents)}` : t.cashCents < 0 ? `you got ${fmtMoney(-t.cashCents)}` : 'even';
  const first = got[0];
  return `<li>
    <div class="row" data-trade="${esc(t.id)}" role="button" tabindex="0">
      ${first ? thumbHTML(first) : `<span class="thumb is-ph"></span>`}
      <span class="row-main">
        <span class="row-name">Trade: ${gave.length} out · ${got.length} in</span>
        <span class="row-meta">${fmtTime(t.at)}${who ? ' · ' + esc(who) : ''} · ${cash}${t.cashCents ? payNote(t.payment) : ''}</span>
        <span class="row-meta subtle clamp1">Got ${esc(got.map((c) => c.name).join(', '))}</span>
      </span>
      <span class="row-end">
        <span class="row-amt"><span class="num amt">${fmtMoney(t.getTotal)}</span><span class="row-profit">${profitHTML(profit)}</span></span>
        <span class="tag tag-trade">Trade</span>
      </span>
    </div>
  </li>`;
}

const CASH_KIND = { in: 'Money in', out: 'Money out', expense: 'Expense', move: 'Moved' };

function cashRow(e) {
  const who = store.personName(e.personId);
  const sign = e.kind === 'in' ? '+' : e.kind === 'move' ? '' : '−';
  const acct = e.kind === 'move' ? `${ACCOUNT_LABEL[e.account]} → ${ACCOUNT_LABEL[e.toAccount]}` : ACCOUNT_LABEL[e.account];
  return `<li>
    <div class="row cash-row" data-cash="${esc(e.id)}" role="button" tabindex="0">
      <span class="cash-ic kind-${e.kind}">${icon(e.kind === 'move' ? 'trade' : 'cash')}</span>
      <span class="row-main">
        <span class="row-name">${esc(e.note || CASH_KIND[e.kind])}</span>
        <span class="row-meta">${fmtTime(e.createdAt)}${who ? ' · ' + esc(who) : ''} · ${esc(acct)}</span>
      </span>
      <span class="row-end">
        <span class="row-amt"><span class="num amt">${sign}${fmtMoney(e.amountCents)}</span></span>
        <span class="tag tag-cash">${CASH_KIND[e.kind]}</span>
      </span>
    </div>
  </li>`;
}

// ---- Inventory ----------------------------------------------------------------

function renderInventory() {
  if (!view().querySelector('.inventory')) {
    view().innerHTML = `
      ${brandbarHTML()}
      <section class="inventory">
        <header class="page-head"><h1 class="page-title">Inventory</h1></header>
        <div class="overall" id="overall"></div>
        <div class="inv-controls">
          <label class="search">
            ${icon('search')}
            <input id="inv-search" type="search" placeholder="Search cards" autocomplete="off" enterkeyhint="search" value="${esc(ui.invQuery)}" aria-label="Search cards by name">
          </label>
          <div class="segmented" role="tablist" id="inv-filter"></div>
          <div class="inv-people" id="inv-people"></div>
        </div>
        <ul class="rows inv-list" id="inv-list"></ul>
      </section>`;
    const input = $('#inv-search');
    input.addEventListener('input', () => { ui.invQuery = input.value; renderInventoryParts(); });
  }
  renderInventoryParts();
}

function renderInventoryParts() {
  const t = businessSummary(store.state);
  $('#overall').innerHTML = `
    <div class="overall-label">All shows</div>
    <div class="overall-grid">
      <div class="o-cell">
        <div class="stat-label">Inventory cost</div>
        <div class="o-num num">${fmtMoney(t.inventoryCost)}</div>
        <div class="stat-sub">${t.inventoryCount} unsold ${t.inventoryCount === 1 ? 'card' : 'cards'}</div>
      </div>
      <div class="o-cell">
        <div class="stat-label">Realized profit</div>
        <div class="o-num num ${gainClass(t.profit)}">${fmtMoney(t.profit, { sign: true })}</div>
        <div class="stat-sub">${t.soldCount} sold · ${fmtMoney(t.sales)} sales</div>
      </div>
    </div>
    ${t.compCount ? `<div class="overall-est">Est. comp of unsold cards: <span class="num">${fmtMoney(t.compEstimate)}</span> <span class="muted">(${t.compCount} with comps · an estimate, never counted as profit)</span></div>` : ''}`;

  // Partner filter: who bought it (available) / who sold it (sold).
  const people = store.people;
  if (people.length < 2 || !store.peopleById.has(ui.invPerson)) ui.invPerson = '';
  $('#inv-people').innerHTML = people.length > 1 ? `<div class="pchips" role="tablist" aria-label="Filter by partner">
      <button type="button" class="pchip${ui.invPerson === '' ? ' active' : ''}" data-inv-person="">Everyone</button>
      ${people.map((p) => `<button type="button" class="pchip${ui.invPerson === p.id ? ' active' : ''}" data-inv-person="${esc(p.id)}">${esc(p.name)}</button>`).join('')}
    </div>` : '';
  const personOf = (c) => (ui.invFilter === 'sold' ? (c.sale && c.sale.soldBy) : c.boughtBy) || '';
  const byPerson = (c) => !ui.invPerson || personOf(c) === ui.invPerson || (ui.invFilter === 'all' && c.sale && c.sale.soldBy === ui.invPerson);

  const available = store.cards.filter((c) => !c.sale);
  const sold = store.cards.filter((c) => c.sale);
  const counts = { available: available.length, sold: sold.length, all: store.cards.length };
  $('#inv-filter').innerHTML = ['available', 'sold', 'all'].map((f) => `
    <button type="button" role="tab" data-filter="${f}" class="${ui.invFilter === f ? 'active' : ''}" aria-selected="${ui.invFilter === f}">
      ${f === 'available' ? 'Available' : f === 'sold' ? 'Sold' : 'All'} <span class="seg-count">${counts[f]}</span>
    </button>`).join('');

  let list = ui.invFilter === 'available' ? available : ui.invFilter === 'sold' ? sold : store.cards.slice();
  const q = normalize(ui.invQuery);
  list = list.filter((c) => byPerson(c) && (matchesQuery(c, ui.invQuery) || (q && normalize(store.personName(c.boughtBy) || '').startsWith(q))));
  const lastEvent = (c) => (c.sale ? c.sale.at : c.buyAt);
  list.sort((a, b) => (ui.invFilter === 'available' ? b.buyAt - a.buyAt : lastEvent(b) - lastEvent(a)));

  const el = $('#inv-list');
  const personName = ui.invPerson ? store.personName(ui.invPerson) : '';
  if (!store.cards.length) {
    el.innerHTML = `<li class="empty"><p><b>No cards yet.</b></p><p>Cards you buy at any show land here.</p></li>`;
  } else if (!list.length && ui.invQuery.trim()) {
    el.innerHTML = `<li class="empty"><p>No ${ui.invFilter === 'all' ? '' : ui.invFilter + ' '}cards match “${esc(ui.invQuery)}”${personName ? ' for ' + esc(personName) : ''}.</p></li>`;
  } else if (!list.length && personName) {
    el.innerHTML = `<li class="empty"><p>No ${ui.invFilter === 'all' ? '' : ui.invFilter + ' '}cards for ${esc(personName)}.</p></li>`;
  } else if (!list.length) {
    el.innerHTML = ui.invFilter === 'available'
      ? '<li class="empty"><p><b>Everything’s sold.</b></p><p>Cards you buy show up here until they sell.</p></li>'
      : '<li class="empty"><p>No sold cards yet.</p></li>';
  } else {
    el.innerHTML = list.map(inventoryRow).join('');
  }
  hydrateImages(el);
}

function inventoryRow(c) {
  if (c.sale) {
    const p = profitOf(c);
    const who = store.personName(c.sale.soldBy);
    return `<li>
      <div class="row inv-row" data-card="${esc(c.id)}" role="button" tabindex="0">
        ${thumbHTML(c)}
        <span class="row-main">
          <span class="row-name">${esc(c.name)}</span>
          <span class="row-meta">${c.sale.tradeId ? 'Traded' : 'Sold'} <b class="num">${fmtMoney(c.sale.priceCents)}</b> at ${esc(store.showName(c.sale.showId))}${who ? ' · ' + esc(who) : ''}</span>
          <span class="row-meta subtle">Paid ${fmtMoney(c.costCents)} at ${esc(store.showName(c.buyShowId))}</span>
        </span>
        <span class="row-end">
          <span class="row-amt">${profitHTML(p)}</span>
          <span class="tag ${c.sale.tradeId ? 'tag-trade' : 'tag-sold'}">${c.sale.tradeId ? 'Traded' : 'Sold'}</span>
        </span>
      </div>
    </li>`;
  }
  const comp = compValueOf(c);
  const who = store.personName(c.boughtBy);
  return `<li>
    <div class="row inv-row" data-card="${esc(c.id)}" role="button" tabindex="0">
      ${thumbHTML(c)}
      <span class="row-main">
        <span class="row-name">${esc(c.name)}</span>
        <span class="row-meta">${c.tradeId ? 'Traded for' : 'Paid'} <b class="num">${fmtMoney(c.costCents)}</b> at ${esc(store.showName(c.buyShowId))}${who ? ' · ' + esc(who) : ''}</span>
        ${comp !== null ? `<span class="row-meta subtle">Est. comp ${fmtMoney(comp)}</span>` : ''}
      </span>
      <span class="row-end">
        <button type="button" class="btn btn-sell-sm" data-sell="${esc(c.id)}">Sell</button>
      </span>
    </div>
  </li>`;
}

// ---- Money ------------------------------------------------------------------------

function renderMoney() {
  const s = businessSummary(store.state);
  const rows = runningByShow(store.state).reverse();
  const people = personTotals(store.state);
  const entries = [...store.state.cash.values()].sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
  view().innerHTML = `
    ${brandbarHTML()}
    <section class="money-page">
      <header class="page-head"><h1 class="page-title">Money</h1></header>

      <div class="worth">
        <div class="worth-label">Shop total <span class="opt">cash + bank + inventory at cost</span></div>
        <div class="worth-num num">${fmtMoney(s.total)}</div>
        <div class="worth-grid">
          <div><span class="dl">${icon('cash')} Cash</span><span class="dv num ${s.cash < 0 ? 'loss' : ''}">${fmtMoney(s.cash)}</span></div>
          <div><span class="dl">${icon('bank')} Bank &amp; apps</span><span class="dv num ${s.digital < 0 ? 'loss' : ''}">${fmtMoney(s.digital)}</span></div>
          <div><span class="dl">${icon('stack')} Inventory</span><span class="dv num">${fmtMoney(s.inventoryCost)}</span><small>${s.inventoryCount} ${s.inventoryCount === 1 ? 'card' : 'cards'}</small></div>
        </div>
        <div class="balance-check ${s.balanced ? 'ok' : 'bad'}">${s.balanced
          ? `${icon('check')} Books balance: money in ${fmtMoney(s.moneyIn)} − taken out ${fmtMoney(s.moneyOut)} − expenses ${fmtMoney(s.expenses)} + profit ${fmtMoney(s.profit, { sign: true })}${s.ownedIn ? ` + cards already owned ${fmtMoney(s.ownedIn)}` : ''}${s.overShort ? ` ${s.overShort > 0 ? '+' : '−'} cash ${s.overShort > 0 ? 'over' : 'short'} ${fmtMoney(Math.abs(s.overShort))}` : ''} = ${fmtMoney(s.total)}`
          : `${icon('alert')} The totals don’t reconcile (${fmtMoney(s.fromHistory)} vs ${fmtMoney(s.total)}). Export a backup and contact support.`}</div>
        ${moneyWarnings(s)}
      </div>

      <div class="money-actions">
        <button type="button" class="btn btn-soft" data-cash-new="in">${icon('plus')}<span>Add money</span></button>
        <button type="button" class="btn btn-soft" data-cash-new="out">${icon('minus')}<span>Take out</span></button>
        <button type="button" class="btn btn-soft" data-cash-new="expense">${icon('tag')}<span>Expense</span></button>
        <button type="button" class="btn btn-soft" data-cash-new="move">${icon('trade')}<span>Move</span></button>
      </div>

      <div class="pl">
        <div><span class="dl">Realized profit</span><span class="dv num ${gainClass(s.profit)}">${fmtMoney(s.profit, { sign: true })}</span></div>
        <div><span class="dl">Expenses</span><span class="dv num">${s.expenses ? '−' + fmtMoney(s.expenses) : '$0'}</span></div>
        ${s.overShort ? `<div><span class="dl">Cash over/short</span><span class="dv num ${gainClass(s.overShort)}">${fmtMoney(s.overShort, { sign: true })}</span></div>` : ''}
        <div class="pl-net"><span class="dl">Net</span><span class="dv num ${gainClass(s.net)}">${fmtMoney(s.net, { sign: true })}</span></div>
      </div>
      ${s.compCount ? `<p class="overall-est">Est. comp of unsold cards: <span class="num">${fmtMoney(s.compEstimate)}</span> <span class="muted">— an estimate, never counted in these totals.</span></p>` : ''}

      <h2 class="section-label section-gap">Show by show</h2>
      <p class="fine">The shop after each show. Each show uses its own cash brought, so a $10,000 show and a $4,000 show never mix.</p>
      ${rows.length ? `<ul class="run-list">${rows.map((r) => runRow(r)).join('')}</ul>` : '<p class="empty">No shows yet.</p>'}

      ${people.size && store.people.length ? `<h2 class="section-label section-gap">By partner</h2>
      <ul class="people-list">${[...store.people.map((p) => p.id), ''].filter((id) => people.has(id)).map((id) => personRow(id, people.get(id))).join('')}</ul>` : ''}

      <div class="section-head"><h2 class="section-label">Money log</h2><button type="button" class="text-btn" data-act="money-csv">${icon('download')} CSV</button></div>
      ${entries.length ? `<ul class="rows">${entries.map((e) => cashRow(e)).join('')}</ul>` : `<div class="empty"><p><b>No money entries yet.</b></p><p>Use <b>Add money</b> for the shop’s starting cash and bank balance, so every total starts from the right place.</p></div>`}
    </section>`;
}

function moneyWarnings(s) {
  const out = [];
  const g = startCashGap();
  if (g) {
    out.push(`<div class="notice warn gap-note"><p>The drawer at ${esc(store.showName(g.showId))} holds <b class="num">${fmtMoney(g.inDrawer)}</b>, but the shop’s cash on record is only <b class="num">${fmtMoney(g.cash)}</b>. Add the shop’s starting cash so every total is right.</p>${startCashButton(g.gap)}</div>`);
  } else if (s.cash < 0) {
    out.push(startCashEntered()
      ? `<div class="notice warn gap-note"><p>Cash is below $0 — more cash went out than the ledger shows coming in. Check for a missing <b>Add money</b> entry, or a deal marked Cash that was paid digitally.</p></div>`
      : `<div class="notice warn gap-note"><p>Cash is below $0 — the shop’s starting cash hasn’t been entered yet.</p>${startCashButton(-s.cash)}</div>`);
  }
  if (s.digital < 0) {
    out.push(`<div class="notice warn gap-note"><p>Bank &amp; apps is below $0 — enter the starting bank / app balance so it’s right.</p>
      <button type="button" class="btn btn-soft" data-cash-new="in" data-cash-account="digital" data-cash-amount="${-s.digital}" data-cash-note="Starting bank balance" data-cash-date="${firstShowDate()}">${icon('plus')}<span>Add bank balance</span></button></div>`);
  }
  return out.join('');
}

function runRow(r) {
  const d = r.drawer;
  let drawer = '';
  if (d.brought !== null) {
    drawer = d.counted === null
      ? `Brought ${fmtMoney(d.brought)} · should end with ${fmtMoney(d.expected)}`
      : `Brought ${fmtMoney(d.brought)} · counted ${fmtMoney(d.counted)}${d.diff ? ` (${d.diff > 0 ? 'over' : 'short'} ${fmtMoney(Math.abs(d.diff))})` : ' ✓'}${d.late ? ' · entries logged after the count — recount' : ''}`;
  }
  return `<li class="run" data-show-open="${esc(r.show.id)}">
    <div class="run-top"><b>${esc(r.show.name)}</b><span class="muted">${esc(fmtShowDate(r.show.date, 'medium'))}</span></div>
    <div class="run-grid">
      <span>Profit <span class="num ${gainClass(r.profit)}">${fmtMoney(r.profit, { sign: true })}</span>${r.expenses ? ` · exp. <span class="num">−${fmtMoney(r.expenses)}</span>` : ''}</span>
      <span class="run-total">Shop after <b class="num">${fmtMoney(r.totalAfter)}</b></span>
    </div>
    <div class="run-sub muted">Cash ${fmtMoney(r.cashAfter)} · bank ${fmtMoney(r.digitalAfter)} · inventory ${fmtMoney(r.inventoryAfter)}${drawer ? ' · ' + esc(drawer) : ''}</div>
  </li>`;
}

function personRow(id, t) {
  const name = id ? store.personName(id) || 'Unknown' : 'Not marked';
  return `<li class="person-line">
    <div class="pl-name"><span class="avatar">${esc(name[0] || '?')}</span><b>${esc(name)}</b>${id && id === store.myPersonId ? '<span class="muted small"> · this phone</span>' : ''}</div>
    <div class="pl-stats">
      <span>Bought <b class="num">${fmtMoney(t.boughtCents)}</b> <span class="muted">(${t.boughtCount})</span></span>
      <span>Sold <b class="num">${fmtMoney(t.salesCents)}</b> <span class="muted">(${t.soldCount})</span></span>
      <span>Profit <b class="num ${gainClass(t.profitCents)}">${fmtMoney(t.profitCents, { sign: true })}</b></span>
      ${t.moneyIn || t.moneyOut ? `<span>Put in <b class="num">${fmtMoney(t.moneyIn)}</b> · took out <b class="num">${fmtMoney(t.moneyOut)}</b></span>` : ''}
    </div>
  </li>`;
}

// ---- Events ------------------------------------------------------------------------

document.addEventListener('click', async (e) => {
  const t = e.target;
  if (t.closest('.sheet-wrap, .dialog-wrap')) return;
  const sellBtn = t.closest('[data-sell]');
  if (sellBtn) { e.stopPropagation(); openSellSheet({ cardId: sellBtn.dataset.sell }); return; }

  const cardRow = t.closest('#view [data-card]');
  if (cardRow) { openCardSheet(cardRow.dataset.card); return; }
  const tradeRowEl = t.closest('#view [data-trade]');
  if (tradeRowEl) { openTradeView(tradeRowEl.dataset.trade); return; }
  const cashRowEl = t.closest('#view [data-cash]');
  if (cashRowEl) { openCashSheet({ entryId: cashRowEl.dataset.cash }); return; }
  const cashNew = t.closest('[data-cash-new]');
  if (cashNew) {
    const ds = cashNew.dataset;
    openCashSheet({
      kind: ds.cashNew, amountCents: ds.cashAmount ? Number(ds.cashAmount) : null,
      note: ds.cashNote || '', account: ds.cashAccount || 'cash', date: ds.cashDate || null,
    });
    return;
  }

  const showChip = t.closest('[data-show]');
  if (showChip) { await store.setActiveShow(showChip.dataset.show); window.scrollTo({ top: 0 }); return; }
  const runRowEl = t.closest('[data-show-open]');
  if (runRowEl) { await store.setActiveShow(runRowEl.dataset.showOpen); switchTab('shows'); return; }

  const filter = t.closest('[data-filter]');
  if (filter) { ui.invFilter = filter.dataset.filter; renderInventoryParts(); return; }
  const invPerson = t.closest('[data-inv-person]');
  if (invPerson) { ui.invPerson = invPerson.dataset.invPerson; renderInventoryParts(); return; }

  const tab = t.closest('.tabbar [data-tab]');
  if (tab) { switchTab(tab.dataset.tab); return; }

  const act = t.closest('[data-act]');
  if (!act) return;
  switch (act.dataset.act) {
    case 'buy': openBuySheet(); break;
    case 'sell': openSellSheet(); break;
    case 'trade': openTradeSheet(); break;
    case 'new-show': openNewShowSheet(); break;
    case 'menu': openMenuSheet(); break;
    case 'export': exportCSV(); break;
    case 'drawer': if (store.activeShow) openDrawerSheet(store.activeShow.id); break;
    case 'expense': openCashSheet({ kind: 'expense', showId: store.activeShow && store.activeShow.id }); break;
    case 'sync': openSyncSheet(); break;
    case 'issues': openIssuesSheet(); break;
    case 'who': openPeopleSheet({ pickForPhone: true }); break;
    case 'people': openPeopleSheet(); break;
    case 'money-csv': exportMoneyCSV(); break;
    case 'enter-demo': await store.switchMode('demo'); sync.refresh(); toast('Demo ledger open — sample data only'); break;
    case 'exit-demo': await store.switchMode('real'); sync.refresh(); toast('Back to your ledger'); break;
    case 'dismiss-install':
      try { localStorage.setItem('show-ledger.installTipDismissed', '1'); } catch {}
      renderBanner();
      break;
  }
});

function switchTab(name) {
  const same = ui.tab === name;
  ui.tab = name;
  if (!same) { view().innerHTML = ''; window.scrollTo({ top: 0 }); }
  render();
}

document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('#view .row[role="button"]')) {
    e.preventDefault();
    e.target.click();
  }
});

window.addEventListener('online', renderBanner);
window.addEventListener('offline', renderBanner);

// ---- Boot ----------------------------------------------------------------------------

async function boot() {
  store.subscribe(() => { render(); notifySheets(store); });
  sync.onStatus(paintSync);
  let mode = 'real';
  try { if (sessionStorage.getItem('show-ledger.mode') === 'demo') mode = 'demo'; } catch {}
  try {
    await store.open(mode);
  } catch (err) {
    console.error(err);
    view().innerHTML = `<div class="empty fatal"><p><b>Storage isn’t available.</b></p><p>${esc(err.message || String(err))}</p><p>Private browsing can block on-device storage. Open the app in a normal tab.</p></div>`;
    return;
  }
  sync.init();
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persisted().then((p) => { if (!p) navigator.storage.persist().catch(() => {}); }).catch(() => {});
  }
  registerServiceWorker();
  // A partner's join link: …/#join=CODE (plus &u=URL&k=KEY when this copy of the app has no server set).
  const h = new URLSearchParams(location.hash.slice(1));
  const code = h.get('join');
  if (code) {
    history.replaceState(null, '', location.pathname + location.search);
    if (store.mode !== 'real') { await store.switchMode('real'); sync.refresh(); }
    openSyncSheet({ joinCode: code, joinUrl: h.get('u'), joinKey: h.get('k') });
  }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (new URLSearchParams(location.search).has('nosw')) return;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker not registered', e));
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // Never reload in the middle of a deal; just offer it.
    if (hadController) toast('App updated', { action: { label: 'Reload', run: () => location.reload() }, duration: 8000 });
  });
}

boot();
