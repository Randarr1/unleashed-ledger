// More bottom sheets: trades, money entries, the show's cash drawer, partners,
// sync between phones, and sync issues.

import { store } from './store.js';
import { newId } from './db.js';
import { sync, formatCode, normalizeCode } from './sync.js';
import { SYNC_DEFAULTS, SHOP } from './config.js';
import { baseMovements, drawerFor, businessSummary, profitOf, compValueOf, matchesQuery, ACCOUNT_LABEL } from './ledger.js';
import { parseMoney, fmtMoney, centsToInput, gainClass } from './money.js';
import { esc, icon, openSheet, toast, confirmDialog, fmtShowDate, fmtDateTime, fmtTime, todayISO, $ } from './ui.js';
import {
  thumbHTML, hydrateImages, profitHTML, showPicker, showOptions, personPickHTML, paymentPickHTML, pickGroupHTML, initialOf,
} from './components.js';
import { moneyInput, setErr, readMoneyField, refreshPersonPick, openCardSheet } from './sheets.js';

// ---- Trade ----------------------------------------------------------------------------
//
// Cards out at agreed values, cards in at agreed values, cash for the difference.
// Each card given counts as sold at its trade value (so its profit is counted once);
// each card received enters inventory with its trade value as its cost.

export function openTradeSheet() {
  const active = store.activeShow;
  if (!active) return;
  const tradeId = newId(); // made once: a double tap or a retry can never record the trade twice
  const newGet = () => ({ id: newId(), name: '', value: '' });
  const t = { showId: active.id, by: store.myPersonId || '', payment: 'cash', note: '', gives: [], gets: [newGet()] };
  let step = 'main';
  let query = '';
  let busy = false;
  let done = false;
  let focusAfter = null;
  let giveSig = '';

  const sheet = openSheet({ title: 'Trade', className: 'sheet-trade', render() {} });

  const draw = () => (step === 'pick' ? drawPick() : drawMain());
  const giveStatus = () => t.gives.map((g) => { const c = store.cardsById.get(g.cardId); return !c ? 'x' : c.sale ? 's' : 'a'; }).join('');

  function giveRow(g, i) {
    const c = store.cardsById.get(g.cardId);
    if (!c) {
      return `<li class="trade-item is-gone"><div class="ti-main"><div class="ti-name">This card was deleted on another phone.</div></div>
        <button type="button" class="icon-btn ti-x" data-rm-give="${i}" aria-label="Remove">${icon('close')}</button></li>`;
    }
    const comp = compValueOf(c);
    return `<li class="trade-item">
      ${thumbHTML(c)}
      <div class="ti-main">
        <div class="ti-name">${esc(c.name)}</div>
        <div class="ti-meta">Paid ${fmtMoney(c.costCents)}${comp !== null ? ` · est. comp ${fmtMoney(comp)}` : ''}</div>
        ${c.sale ? `<div class="ti-warn">Already sold at ${esc(store.showName(c.sale.showId))} — remove it</div>` : ''}
      </div>
      <div class="ti-value"><span class="ti-vlabel">Trade value</span>${moneyInput('give-' + i, { value: g.value, label: 'Trade value of ' + c.name })}<span class="field-err" data-err="give-${i}"></span></div>
      <button type="button" class="icon-btn ti-x" data-rm-give="${i}" aria-label="Remove ${esc(c.name)}">${icon('close')}</button>
    </li>`;
  }

  function getRow(g, i) {
    return `<li class="trade-item is-get">
      <div class="ti-main">
        <textarea name="getname-${i}" rows="2" maxlength="200" autocapitalize="words" spellcheck="false" aria-label="Card you’re getting"
          placeholder="Card you’re getting — year, set, player, grade">${esc(g.name)}</textarea>
      </div>
      <div class="ti-value"><span class="ti-vlabel">Trade value</span>${moneyInput('get-' + i, { value: g.value, label: 'Trade value of the card you’re getting' })}<span class="field-err" data-err="get-${i}"></span></div>
      ${t.gets.length > 1 ? `<button type="button" class="icon-btn ti-x" data-rm-get="${i}" aria-label="Remove this card">${icon('close')}</button>` : '<span class="ti-x-spacer"></span>'}
    </li>`;
  }

  function drawMain() {
    sheet.setTitle('Trade', 'Cards out, cards in, cash for the difference');
    giveSig = giveStatus();
    sheet.body.innerHTML = `
      <form class="form" id="trade-form" novalidate autocomplete="off">
        ${showPicker('show', t.showId, 'Traded at')}
        ${personPickHTML('by', t.by, { label: 'Traded by' })}
        <section class="trade-side">
          <div class="trade-side-head"><h3 class="trade-side-title">${icon('trade')} You give</h3><span class="trade-side-total num" data-total="give"></span></div>
          ${t.gives.length ? `<ul class="trade-list">${t.gives.map(giveRow).join('')}</ul>` : '<p class="fine trade-empty">Cards leaving your inventory, at the value you agreed on.</p>'}
          <button type="button" class="btn btn-soft btn-block" data-act="add-give">${icon('plus')}<span>Add a card you’re giving</span></button>
        </section>
        <section class="trade-side">
          <div class="trade-side-head"><h3 class="trade-side-title">${icon('trade')} You get</h3><span class="trade-side-total num" data-total="get"></span></div>
          <ul class="trade-list">${t.gets.map(getRow).join('')}</ul>
          <button type="button" class="btn btn-soft btn-block" data-act="add-get">${icon('plus')}<span>Add another card you’re getting</span></button>
          <p class="fine">Add photos from each card’s page after saving.</p>
        </section>
        <div class="trade-sum" aria-live="polite"></div>
        <div class="trade-pay" hidden>${paymentPickHTML('payment', t.payment, { label: 'Paid in' })}</div>
        <label class="field"><span class="field-label">Note <span class="opt">optional</span></span>
          <input name="note" maxlength="300" value="${esc(t.note)}" placeholder="Who you traded with, anything to remember"></label>
      </form>`;
    sheet.foot.hidden = false;
    sheet.foot.innerHTML = '<button type="button" class="btn btn-primary btn-block" data-act="confirm">Pick a card you’re giving</button>';
    hydrateImages(sheet.body);
    const form = $('#trade-form', sheet.el);
    form.addEventListener('submit', (e) => e.preventDefault());
    form.addEventListener('input', onInput);
    form.addEventListener('change', onInput);
    update();
    if (focusAfter && form.elements[focusAfter]) form.elements[focusAfter].focus();
    focusAfter = null;
  }

  function onInput(e) {
    const n = e.target.name;
    if (!n) return;
    const v = e.target.value;
    if (n === 'show') t.showId = v;
    else if (n === 'by') t.by = v;
    else if (n === 'payment') t.payment = v;
    else if (n === 'note') t.note = v;
    else if (n.startsWith('give-')) { const g = t.gives[Number(n.slice(5))]; if (g) g.value = v; }
    else if (n.startsWith('get-')) { const g = t.gets[Number(n.slice(4))]; if (g) g.value = v; }
    else if (n.startsWith('getname-')) { const g = t.gets[Number(n.slice(8))]; if (g) g.name = v; }
    update();
  }

  function compute() {
    const errs = {};
    let giveTotal = 0, getTotal = 0, profit = 0, ok = true, incomplete = !t.gives.length || !t.gets.length;
    t.gives.forEach((g, i) => {
      const c = store.cardsById.get(g.cardId);
      if (!c || c.sale) ok = false;
      const v = parseMoney(g.value);
      if (v === null) incomplete = true;
      else if (Number.isNaN(v)) { errs['give-' + i] = 'Use a dollar amount.'; ok = false; }
      else { giveTotal += v; if (c) profit += v - c.costCents; }
    });
    t.gets.forEach((g, i) => {
      if (!g.name.trim()) incomplete = true;
      const v = parseMoney(g.value);
      if (v === null) incomplete = true;
      else if (Number.isNaN(v)) { errs['get-' + i] = 'Use a dollar amount.'; ok = false; }
      else getTotal += v;
    });
    return { errs, giveTotal, getTotal, profit, diff: getTotal - giveTotal, ok, incomplete };
  }

  function update() {
    const form = $('#trade-form', sheet.el);
    if (!form) return;
    const r = compute();
    t.gives.forEach((g, i) => setErr(form, 'give-' + i, r.errs['give-' + i] || ''));
    t.gets.forEach((g, i) => setErr(form, 'get-' + i, r.errs['get-' + i] || ''));
    form.querySelector('[data-total="give"]').textContent = t.gives.length ? fmtMoney(r.giveTotal) : '';
    form.querySelector('[data-total="get"]').textContent = fmtMoney(r.getTotal);
    const cashLine = r.diff > 0 ? `You pay <b class="num">${fmtMoney(r.diff)}</b>`
      : r.diff < 0 ? `You receive <b class="num">${fmtMoney(-r.diff)}</b>` : 'Even trade — no cash changes hands';
    form.querySelector('.trade-sum').innerHTML = `
      <div class="ts-cash">${cashLine}</div>
      <div class="ts-math">Value in ${fmtMoney(r.getTotal)} − value out ${fmtMoney(r.giveTotal)}</div>
      ${t.gives.length ? `<div class="ts-profit">Profit on the cards you give: ${profitHTML(r.profit)}</div>` : ''}`;
    const pay = form.querySelector('.trade-pay');
    pay.hidden = r.diff === 0;
    const lbl = pay.querySelector('.pick-label');
    if (lbl) lbl.textContent = r.diff > 0 ? 'You pay in' : 'You receive it in';
    const btn = sheet.foot.querySelector('[data-act="confirm"]');
    if (!btn) return;
    if (!t.gives.length) { btn.disabled = busy; btn.textContent = 'Pick a card you’re giving'; }
    else if (!r.ok) { btn.disabled = true; btn.textContent = 'Check the trade'; }
    else if (r.incomplete) { btn.disabled = true; btn.textContent = 'Fill in each card and its value'; }
    else {
      btn.disabled = busy;
      btn.innerHTML = `Record trade${r.diff ? ` · ${r.diff > 0 ? 'you pay' : 'you get'} <span class="num">${fmtMoney(Math.abs(r.diff))}</span>` : ''}`;
    }
  }

  function drawPick() {
    sheet.setTitle('Trade', 'Pick a card you’re giving');
    sheet.body.innerHTML = `
      <label class="search sticky-search">
        ${icon('search')}
        <input type="search" id="trade-search" placeholder="Search your inventory" autocomplete="off" enterkeyhint="search" value="${esc(query)}" aria-label="Search unsold cards">
      </label>
      <ul class="rows pick-list" id="trade-pick"></ul>`;
    sheet.foot.hidden = false;
    sheet.foot.innerHTML = `<button type="button" class="btn btn-ghost-strong btn-block" data-act="back">${icon('back')}<span>Back to the trade</span></button>`;
    const input = $('#trade-search', sheet.el);
    input.addEventListener('input', () => { query = input.value; drawPickList(); });
    drawPickList();
    input.focus();
  }

  function drawPickList() {
    const el = $('#trade-pick', sheet.el);
    if (!el) return;
    const chosen = new Set(t.gives.map((g) => g.cardId));
    const unsold = store.cards.filter((c) => !c.sale && !chosen.has(c.id)).sort((a, b) => b.buyAt - a.buyAt);
    const list = unsold.filter((c) => matchesQuery(c, query));
    if (!unsold.length) { el.innerHTML = '<li class="empty"><p><b>No unsold cards to trade.</b></p></li>'; return; }
    if (!list.length) { el.innerHTML = `<li class="empty"><p>No unsold cards match “${esc(query)}”.</p></li>`; return; }
    el.innerHTML = list.map((c) => {
      const comp = compValueOf(c);
      return `<li><button type="button" class="row" data-pick="${esc(c.id)}">
        ${thumbHTML(c, 'thumb-lg')}
        <span class="row-main">
          <span class="row-name">${esc(c.name)}</span>
          <span class="row-meta">Paid <b class="num">${fmtMoney(c.costCents)}</b>${comp !== null ? ` · est. comp ${fmtMoney(comp)}` : ''}</span>
          <span class="row-meta subtle">Bought at ${esc(store.showName(c.buyShowId))}</span>
        </span>
        <span class="row-end">${icon('plus', 'muted')}</span>
      </button></li>`;
    }).join('');
    hydrateImages(el);
  }

  async function confirm() {
    if (busy || done) return;
    // With nothing picked yet, the main button opens the card picker.
    if (!t.gives.length) { step = 'pick'; query = ''; draw(); return; }
    const r = compute();
    if (r.incomplete || !r.ok) { update(); return; }
    busy = true;
    const btn = sheet.foot.querySelector('[data-act="confirm"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try {
      const gives = t.gives.map((g) => ({ cardId: g.cardId, valueCents: parseMoney(g.value) }));
      const gets = t.gets.map((g) => ({ valueCents: parseMoney(g.value), draft: { id: g.id, name: g.name.trim().replace(/\s+/g, ' '), notes: '' } }));
      const res = await store.makeTrade({ id: tradeId, showId: t.showId, by: t.by || null, payment: r.diff ? t.payment : 'cash', note: t.note.trim(), gives, gets });
      done = true;
      sheet.close();
      if (res.duplicate) { toast('Already recorded — this trade was only counted once.'); return; }
      toast(`Trade saved · ${gives.length} out, ${gets.length} in${r.diff ? ` · ${r.diff > 0 ? 'you paid' : 'you got'} ${fmtMoney(Math.abs(r.diff))}` : ''}`, {
        action: { label: 'Undo', run: async () => { try { await store.undoTrade(tradeId); toast('Trade undone'); } catch (err) { toast(esc(err.message)); } } },
      });
    } catch (e) {
      console.error(e);
      busy = false;
      toast(esc(e.message || 'Could not save the trade.'), { duration: 9000 });
      if (step === 'main') drawMain();
    }
  }

  sheet.el.addEventListener('click', (e) => {
    if (step === 'pick') {
      const pick = e.target.closest('[data-pick]');
      if (pick) { t.gives.push({ cardId: pick.dataset.pick, value: '' }); step = 'main'; focusAfter = 'give-' + (t.gives.length - 1); draw(); return; }
      if (e.target.closest('[data-act="back"]')) { step = 'main'; draw(); }
      return;
    }
    const rmGive = e.target.closest('[data-rm-give]');
    if (rmGive) { t.gives.splice(Number(rmGive.dataset.rmGive), 1); draw(); return; }
    const rmGet = e.target.closest('[data-rm-get]');
    if (rmGet) { t.gets.splice(Number(rmGet.dataset.rmGet), 1); draw(); return; }
    const a = e.target.closest('[data-act]');
    if (!a) return;
    if (a.dataset.act === 'add-give') { step = 'pick'; query = ''; draw(); }
    else if (a.dataset.act === 'add-get') { t.gets.push(newGet()); focusAfter = 'getname-' + (t.gets.length - 1); draw(); }
    else if (a.dataset.act === 'confirm') confirm();
  });

  sheet.onStoreChange = () => {
    if (done) return;
    if (step === 'pick') { drawPickList(); return; }
    // A card given here was sold or deleted on another phone: redraw so it shows.
    if (giveStatus() !== giveSig && !busy) { drawMain(); return; }
    const form = $('#trade-form', sheet.el);
    if (form) refreshPersonPick(form, 'by', 'Traded by');
    update();
  };

  draw();
}

export function openTradeView(tradeId) {
  const sheet = openSheet({ title: 'Trade', className: 'sheet-trade-view', render() {} });
  let busy = false;

  function draw() {
    const t = store.state.trades.get(tradeId);
    if (!t || t.undone) { sheet.close(); return; }
    const who = store.personName(t.by);
    const gave = t.gives.map((g) => ({ g, c: store.cardsById.get(g.cardId) }));
    const got = t.gets.map((g) => ({ g, c: store.cardsById.get(g.cardId) }));
    const profit = gave.reduce((s, { c }) => s + (c && c.sale && c.sale.tradeId === t.id ? profitOf(c) : 0), 0);
    const cash = t.cashCents > 0 ? `You paid <b class="num">${fmtMoney(t.cashCents)}</b> · ${esc(ACCOUNT_LABEL[t.payment] || t.payment)}`
      : t.cashCents < 0 ? `You received <b class="num">${fmtMoney(-t.cashCents)}</b> · ${esc(ACCOUNT_LABEL[t.payment] || t.payment)}`
      : 'Even trade — no cash';
    sheet.setTitle('Trade', `${store.showName(t.showId)} · ${fmtDateTime(t.at)}${who ? ' · ' + who : ''}`);
    const line = ({ g, c }, side) => !c ? '' : `<li><button type="button" class="row" data-open-card="${esc(c.id)}">
        ${thumbHTML(c)}
        <span class="row-main">
          <span class="row-name">${esc(c.name)}</span>
          <span class="row-meta">${side === 'gave' ? `Paid ${fmtMoney(c.costCents)} → traded at <b class="num">${fmtMoney(g.valueCents)}</b>` : `Valued at <b class="num">${fmtMoney(g.valueCents)}</b>${c.sale ? ` · since ${c.sale.tradeId ? 'traded' : 'sold'}` : ' · in inventory'}`}</span>
        </span>
        <span class="row-end">${side === 'gave' ? profitHTML(g.valueCents - c.costCents) : ''}</span>
      </button></li>`;
    sheet.body.innerHTML = `
      <h3 class="trade-side-title">${icon('trade')} You gave <span class="num muted">${fmtMoney(t.giveTotal)}</span></h3>
      <ul class="rows">${gave.map((x) => line(x, 'gave')).join('')}</ul>
      <h3 class="trade-side-title">${icon('trade')} You got <span class="num muted">${fmtMoney(t.getTotal)}</span></h3>
      <ul class="rows">${got.map((x) => line(x, 'got')).join('')}</ul>
      <div class="trade-sum">
        <div class="ts-cash">${cash}</div>
        <div class="ts-profit">Profit on the cards you gave: ${profitHTML(profit)}</div>
      </div>
      ${t.note ? `<p class="notes-text">${esc(t.note)}</p>` : ''}`;
    sheet.foot.hidden = false;
    sheet.foot.innerHTML = `<button type="button" class="btn btn-ghost-strong" data-act="undo">${icon('undo')}<span>Undo trade</span></button>
      <button type="button" class="btn btn-primary" data-close>Done</button>`;
    hydrateImages(sheet.body);
  }

  sheet.el.addEventListener('click', async (e) => {
    const open = e.target.closest('[data-open-card]');
    if (open) { openCardSheet(open.dataset.openCard); return; }
    if (!e.target.closest('[data-act="undo"]') || busy) return;
    const t = store.state.trades.get(tradeId);
    if (!t) return;
    // Say up front when a card you got has been sold since (the ledger refuses the undo anyway).
    const soldSince = t.gets.map((g) => store.state.cards.get(g.cardId)).find((c) => c && c.sale);
    if (soldSince) { toast(`${esc(soldSince.name)} from this trade has since been sold. Undo that sale first.`, { duration: 8000 }); return; }
    const ok = await confirmDialog({
      title: 'Undo this trade?',
      message: 'The cards you gave go back to inventory, the cards you got are removed, and the cash difference is reversed.',
      confirmText: 'Undo trade', danger: true,
    });
    if (!ok) return;
    busy = true;
    try { await store.undoTrade(tradeId); toast('Trade undone — your cards are back in inventory'); }
    catch (err) { toast(esc(err.message), { duration: 8000 }); }
    finally { busy = false; }
  });

  sheet.onStoreChange = draw;
  draw();
}

// ---- Money entries -----------------------------------------------------------------------

const KIND_INFO = {
  in: { title: 'Add money', help: 'Money put into the shop — starting cash, a partner’s investment, money from outside the shows.', note: 'Starting cash, partner investment…', acct: 'Into' },
  out: { title: 'Take money out', help: 'Money taken out of the shop, like a partner’s payout. It isn’t an expense, so profit doesn’t change.', note: 'Payout to…', acct: 'From' },
  expense: { title: 'Expense', help: 'A cost of doing business — table fee, gas, supplies, food, grading. It lowers net profit.', note: 'Table fee, gas, supplies…', acct: 'Paid from' },
  move: { title: 'Move money', help: 'Cash deposited in the bank, or cash taken out of the bank or an ATM. The shop total doesn’t change.', note: 'Bank deposit, ATM…', acct: 'Move' },
};

function acctHTML(kind, account) {
  if (kind === 'move') {
    return pickGroupHTML('account', account, [
      { val: 'cash', label: 'Cash → Bank' }, { val: 'digital', label: 'Bank → Cash' },
    ], { label: KIND_INFO.move.acct, cls: 'acct-pick' });
  }
  return pickGroupHTML('account', account, [
    { val: 'cash', label: 'Cash' }, { val: 'digital', label: 'Bank & apps' },
  ], { label: KIND_INFO[kind].acct, cls: 'acct-pick' });
}

export function openCashSheet({ kind = 'in', entryId = null, showId = null, amountCents = null, note = '', account = 'cash', date = null } = {}) {
  const existing = entryId ? store.state.cash.get(entryId) : null;
  if (entryId && !existing) return;
  let k = existing ? existing.kind : (KIND_INFO[kind] ? kind : 'in');
  const saveId = existing ? existing.id : newId();
  const startShow = existing ? existing.showId || '' : (showId && store.showsById.has(showId) ? showId : '');
  const startDate = existing ? existing.date : (startShow ? store.showsById.get(startShow).date : (date || todayISO()));
  const startAmount = existing ? centsToInput(existing.amountCents) : (Number.isSafeInteger(amountCents) && amountCents > 0 ? centsToInput(amountCents) : '');
  let busy = false;

  const sheet = openSheet({
    title: existing ? 'Money entry' : KIND_INFO[k].title,
    subtitle: existing ? `Logged ${fmtDateTime(existing.createdAt)}${store.personName(existing.createdBy) ? ' by ' + store.personName(existing.createdBy) : ''}` : '',
    className: 'sheet-cash',
    render(sheet) {
      sheet.body.innerHTML = `
        <form class="form" id="cash-form" novalidate autocomplete="off">
          ${pickGroupHTML('kind', k, [
            { val: 'in', label: 'Add' }, { val: 'out', label: 'Take out' }, { val: 'expense', label: 'Expense' }, { val: 'move', label: 'Move' },
          ], { cls: 'kind-pick' })}
          <p class="fine kind-help"></p>
          <label class="field"><span class="field-label">Amount</span>
            ${moneyInput('amount', { value: startAmount, big: true, label: 'Amount in dollars', enter: 'done' })}
            <span class="field-err" data-err="amount"></span></label>
          <div class="acct-slot">${acctHTML(k, existing ? existing.account : (account === 'digital' ? 'digital' : 'cash'))}</div>
          ${personPickHTML('personId', existing ? existing.personId : store.myPersonId, { label: 'Who' })}
          <label class="field"><span class="field-label">Note <span class="opt">optional</span></span>
            <input name="note" maxlength="300" value="${esc(existing ? existing.note : note)}"></label>
          <div class="two-col">
            <label class="field"><span class="field-label">Date</span>
              <input type="date" name="date" value="${esc(startDate)}"><span class="field-err" data-err="date"></span></label>
            <label class="field"><span class="field-label">Show <span class="opt">optional</span></span>
              <span class="select-wrap"><select name="showId"><option value="">Not at a show</option>${showOptions(startShow)}</select></span></label>
          </div>
          <p class="fine drawer-hint"></p>
        </form>`;
      sheet.foot.innerHTML = existing
        ? `<button type="button" class="btn btn-ghost-strong" data-act="delete">${icon('trash')}<span>Delete</span></button><button type="button" class="btn btn-primary" data-act="save">Save</button>`
        : '<button type="button" class="btn btn-primary btn-block" data-act="save">Save</button>';
    },
  });
  const form = $('#cash-form', sheet.el);
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });

  const refresh = () => {
    sheet.el.querySelector('.kind-help').textContent = KIND_INFO[k].help;
    form.note.placeholder = KIND_INFO[k].note;
    if (!existing) sheet.setTitle(KIND_INFO[k].title, '');
    const sid = form.showId.value;
    const show = sid && store.showsById.get(sid);
    const touchesCash = form.account.value === 'cash' || k === 'move';
    sheet.el.querySelector('.drawer-hint').textContent = show && touchesCash
      ? `Counts in the cash drawer at ${show.name}${show.cashBroughtCents !== null ? ' (changes what it should hold)' : ''}.` : '';
  };
  form.addEventListener('change', (e) => {
    if (e.target.name === 'kind') {
      k = e.target.value || k;
      const acct = form.account.value || 'cash';
      sheet.el.querySelector('.acct-slot').innerHTML = acctHTML(k, acct);
    }
    if (e.target.name === 'showId' && e.target.value) {
      const s = store.showsById.get(e.target.value);
      if (s) form.date.value = s.date;
    }
    refresh();
  });
  refresh();

  async function save() {
    if (busy) return;
    const amt = readMoneyField(form, 'amount', { required: true, label: 'the amount' });
    let amountErr = amt.error || '';
    if (!amountErr && amt.value <= 0) amountErr = 'Enter more than $0.';
    setErr(form, 'amount', amountErr);
    setErr(form, 'date', form.date.value ? '' : 'Pick a date.');
    if (amountErr) { form.amount.focus(); return; }
    if (!form.date.value) return;
    const account = form.account.value === 'digital' ? 'digital' : 'cash';
    const entry = {
      kind: k, amountCents: amt.value, account,
      toAccount: k === 'move' ? (account === 'cash' ? 'digital' : 'cash') : null,
      date: form.date.value, note: form.note.value.trim(),
      personId: form.personId.value || null, showId: form.showId.value || null,
    };
    busy = true;
    try {
      if (existing) await store.editCash(existing.id, entry);
      else await store.addCash(entry, { id: saveId });
      sheet.close();
      toast(existing ? 'Money entry updated' : `${KIND_INFO[k].title} · ${fmtMoney(amt.value)} saved`);
    } catch (e) {
      busy = false;
      toast('Could not save — ' + esc(e.message));
    }
  }

  sheet.el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-act]');
    if (!a) return;
    if (a.dataset.act === 'save') save();
    if (a.dataset.act === 'delete' && existing && !busy) {
      if (!await confirmDialog({ title: 'Delete this money entry?', message: `${esc(KIND_INFO[existing.kind].title)} · ${fmtMoney(existing.amountCents)}. Balances update everywhere.`, confirmText: 'Delete', danger: true })) return;
      busy = true;
      try { await store.deleteCash(existing.id); sheet.close(); toast('Money entry deleted'); }
      catch (err) { busy = false; toast(esc(err.message)); }
    }
  });
  sheet.onStoreChange = () => {
    if (existing && !store.state.cash.has(existing.id)) { sheet.close(); return; }
    refreshPersonPick(form, 'personId', 'Who');
  };
  if (!existing) form.amount.focus();
}

// ---- Cash drawer for one show ---------------------------------------------------------------

const LINE_LABEL = {
  sale: 'Cash sales', buy: 'Cash buys', trade: 'Trade cash', in: 'Money added',
  out: 'Money taken out', expense: 'Expenses', move: 'Moved to / from the bank',
};

/** Reads a join link (or the part from "join=" on) into { code, url, key }; null if it isn't one. */
export function parseJoinText(text) {
  const s = String(text || '');
  const i = s.indexOf('join=');
  if (i < 0) return null;
  const p = new URLSearchParams(s.slice(i).split(/\s/)[0]);
  const code = normalizeCode(p.get('join'));
  if (code.length < 20) return null;
  return { code, url: (p.get('u') || '').trim(), key: (p.get('k') || '').trim() };
}

export function openDrawerSheet(showId) {
  const show = store.showsById.get(showId);
  if (!show) return;
  let busy = false;
  const sheet = openSheet({
    title: 'Cash drawer',
    subtitle: `${show.name} · ${fmtShowDate(show.date, 'medium')}`,
    className: 'sheet-drawer',
    render(sheet) {
      sheet.body.innerHTML = `
        <form class="form" id="drawer-form" novalidate autocomplete="off">
          <label class="field"><span class="field-label">Cash brought</span>
            ${moneyInput('brought', { value: show.cashBroughtCents !== null ? centsToInput(show.cashBroughtCents) : '', big: true, label: 'Cash brought to the show' })}
            <span class="field-hint shop-cash"></span>
            <span class="field-err" data-err="brought"></span></label>
          <div class="drawer-lines" aria-live="polite"></div>
          <label class="field"><span class="field-label">Counted at the end <span class="opt">optional</span></span>
            ${moneyInput('counted', { value: show.countedCents !== null ? centsToInput(show.countedCents) : '', big: true, label: 'Cash counted at the end of the show', enter: 'done' })}
            <span class="field-err" data-err="counted"></span></label>
          <div class="count-result" aria-live="polite"></div>
          <label class="field"><span class="field-label">Count note <span class="opt">optional</span></span>
            <input name="note" maxlength="300" value="${esc(show.countNote || '')}" placeholder="e.g. paid lunch from the drawer"></label>
          <p class="fine">An over or short is added to (or taken from) the shop’s cash so the balance matches what’s really there. It fixes itself if a deal is corrected later.</p>
        </form>`;
      sheet.foot.innerHTML = '<button type="button" class="btn btn-ghost-strong" data-close>Cancel</button><button type="button" class="btn btn-primary" data-act="save">Save</button>';
    },
  });
  const form = $('#drawer-form', sheet.el);
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });

  function update() {
    const cur = store.showsById.get(showId);
    if (!cur) { sheet.close(); return; }
    const all = businessSummary(store.state);
    sheet.el.querySelector('.shop-cash').textContent = `All shop cash per the ledger right now: ${fmtMoney(all.cash)}.`;
    const sums = {};
    for (const m of baseMovements(store.state)) {
      if (m.showId !== showId || m.account !== 'cash') continue;
      sums[m.kind] = (sums[m.kind] || 0) + m.cents;
    }
    const brought = parseMoney(form.brought.value);
    const counted = parseMoney(form.counted.value);
    const net = Object.values(sums).reduce((s, v) => s + v, 0);
    const okB = brought !== null && !Number.isNaN(brought);
    setErr(form, 'brought', brought !== null && Number.isNaN(brought) ? 'Use a dollar amount like 4000.' : '');
    setErr(form, 'counted', counted !== null && Number.isNaN(counted) ? 'Use a dollar amount.' : (counted !== null && brought === null ? 'Enter the cash brought first.' : ''));
    const lines = Object.keys(LINE_LABEL).filter((kk) => sums[kk]).map((kk) =>
      `<div class="dline"><span>${LINE_LABEL[kk]}</span><span class="num">${sums[kk] > 0 ? '+' : '−'}${fmtMoney(Math.abs(sums[kk]))}</span></div>`).join('');
    const expected = okB ? brought + net : null;
    sheet.el.querySelector('.drawer-lines').innerHTML = `
      ${lines || '<div class="dline muted"><span>No cash in or out at this show yet</span><span></span></div>'}
      <div class="dline total"><span>Should have</span><span class="num">${expected !== null ? fmtMoney(expected) : '—'}</span></div>`;
    const res = sheet.el.querySelector('.count-result');
    if (expected !== null && counted !== null && !Number.isNaN(counted)) {
      const diff = counted - expected;
      res.innerHTML = diff === 0 ? `<span class="count-ok">${icon('check')} Exact — the drawer matches</span>`
        : `<span class="count-off ${diff > 0 ? 'gain' : 'loss'}">${diff > 0 ? 'Over' : 'Short'} <span class="num">${fmtMoney(Math.abs(diff))}</span></span>`;
    } else res.innerHTML = '';
    const late = drawerFor(store.state, showId).late;
    if (late) res.innerHTML += `<p class="fine late-note">${late === 1 ? '1 cash entry was' : `${late} cash entries were`} logged after the last count. Enter what’s in the drawer now and save to update the count.</p>`;
  }
  form.addEventListener('input', update);
  update();

  async function save() {
    if (busy) return;
    const cur = store.showsById.get(showId);
    if (!cur) { sheet.close(); return; }
    const b = readMoneyField(form, 'brought');
    const c = readMoneyField(form, 'counted');
    const brought = form.brought.value.trim() ? b.value : null;
    const counted = form.counted.value.trim() ? c.value : null;
    setErr(form, 'brought', b.error || '');
    setErr(form, 'counted', c.error || (counted !== null && brought === null ? 'Enter the cash brought first.' : ''));
    if (b.error || c.error || (counted !== null && brought === null)) return;
    const note = form.note.value.trim();
    busy = true;
    try {
      if (brought !== cur.cashBroughtCents) await store.setShowCash(showId, brought);
      const now = store.showsById.get(showId);
      // Saving a count again also confirms it against entries logged after the old count.
      const stale = counted !== null && drawerFor(store.state, showId).late > 0;
      if (now && (stale || counted !== now.countedCents || (counted !== null && note !== (now.countNote || '')))) {
        await store.countDrawer(showId, counted, counted === null ? '' : note);
      }
      sheet.close();
      toast('Cash drawer saved');
    } catch (e) {
      busy = false;
      toast('Could not save — ' + esc(e.message));
    }
  }
  sheet.el.addEventListener('click', (e) => { if (e.target.closest('[data-act="save"]')) save(); });
  sheet.onStoreChange = update;
  if (show.cashBroughtCents === null) form.brought.focus();
}

// ---- Partners ---------------------------------------------------------------------------------

export function openPeopleSheet({ pickForPhone = false } = {}) {
  let editing = null;
  let busy = false;
  const sheet = openSheet({
    title: pickForPhone ? 'Who’s using this phone?' : 'Partners',
    className: 'sheet-people',
    render() {},
  });

  function draw() {
    const me = store.myPersonId;
    const people = store.people.filter((p) => !pickForPhone || !p.archived);
    sheet.body.innerHTML = `
      <p class="fine people-intro">${pickForPhone
        ? 'Pick your name. Deals logged on this phone are marked with it. Change it anytime in Menu → Partners.'
        : 'Everyone who buys and sells for the shop. Each deal shows who made it, and Money shows totals per partner. Tap a name to mark it as <b>this phone</b>.'}</p>
      ${people.length ? `<ul class="people-edit">${people.map((p) => editing === p.id ? `
        <li class="pe-row editing">
          <form class="pe-rename" data-rename-form="${esc(p.id)}">
            <input name="rename" maxlength="40" value="${esc(p.name)}" aria-label="New name" autocapitalize="words">
            <button type="submit" class="btn btn-primary">Save</button>
            <button type="button" class="btn btn-ghost" data-cancel>Cancel</button>
          </form>
          <span class="field-err" data-err="rename"></span>
        </li>` : `
        <li class="pe-row${p.archived ? ' is-archived' : ''}">
          <button type="button" class="pe-me${p.id === me ? ' active' : ''}" data-me="${esc(p.id)}" aria-pressed="${p.id === me}">
            <span class="avatar">${esc(initialOf(p.name))}</span>
            <span class="pe-name">${esc(p.name)}</span>
            ${p.id === me ? '<span class="pe-tag">This phone</span>' : ''}
            ${p.archived ? '<span class="pe-tag muted">Hidden</span>' : ''}
          </button>
          ${pickForPhone ? '' : `<span class="pe-actions">
            <button type="button" class="text-btn" data-rename="${esc(p.id)}">Rename</button>
            <button type="button" class="text-btn" data-archive="${esc(p.id)}">${p.archived ? 'Show' : 'Hide'}</button>
          </span>`}
        </li>`).join('')}</ul>` : '<p class="empty">No partners yet.</p>'}
      <form class="add-person" id="add-person" novalidate>
        <input name="pname" maxlength="40" autocapitalize="words" autocomplete="off" placeholder="${people.length ? 'Add a partner’s name' : 'Your first name'}" aria-label="Partner’s name">
        <button type="submit" class="btn btn-primary">Add</button>
      </form>
      <span class="field-err" data-err="pname"></span>
      ${pickForPhone ? '' : '<p class="fine">Partners can’t be deleted (past deals keep their names) — hide them instead.</p>'}`;
    sheet.foot.hidden = true;
    const rf = sheet.body.querySelector('[data-rename-form] input');
    if (rf) { rf.focus(); rf.select(); }
  }

  const nameTaken = (name, exceptId) => store.people.some((p) => p.id !== exceptId && p.name.trim().toLowerCase() === name.toLowerCase());

  sheet.el.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const f = e.target;
    if (f.id === 'add-person') {
      const name = f.pname.value.trim().replace(/\s+/g, ' ');
      if (!name) { setErr(sheet.body, 'pname', 'Enter a name.'); return; }
      if (nameTaken(name)) { setErr(sheet.body, 'pname', `${name} is already on the list.`); return; }
      busy = true;
      try {
        const id = await store.addPerson(name);
        if (!store.myPersonId && (pickForPhone || store.people.length === 1)) {
          await store.setMyPerson(id);
          toast(`Added ${esc(name)} — this phone is marked as ${esc(name)}`);
          if (pickForPhone) { sheet.close(); return; }
        } else toast(`Added ${esc(name)}`);
      } catch (err) { toast('Could not add — ' + esc(err.message)); }
      finally { busy = false; }
      draw();
      const input = sheet.body.querySelector('[name="pname"]');
      if (input) input.focus();
      return;
    }
    if (f.dataset.renameForm) {
      const id = f.dataset.renameForm;
      const name = f.rename.value.trim().replace(/\s+/g, ' ');
      if (!name) { setErr(sheet.body, 'rename', 'Enter a name.'); return; }
      if (nameTaken(name, id)) { setErr(sheet.body, 'rename', `${name} is already on the list.`); return; }
      busy = true;
      try { if (name !== store.personName(id)) await store.editPerson(id, { name }); editing = null; }
      catch (err) { toast('Could not rename — ' + esc(err.message)); }
      finally { busy = false; }
      draw();
    }
  });

  sheet.el.addEventListener('click', async (e) => {
    if (busy) return;
    const me = e.target.closest('[data-me]');
    if (me) {
      const id = me.dataset.me;
      if (store.myPersonId === id && !pickForPhone) return;
      await store.setMyPerson(id);
      toast(`This phone is marked as <b>${esc(store.personName(id))}</b>`);
      if (pickForPhone) sheet.close(); else draw();
      return;
    }
    const rn = e.target.closest('[data-rename]');
    if (rn) { editing = rn.dataset.rename; draw(); return; }
    if (e.target.closest('[data-cancel]')) { editing = null; draw(); return; }
    const ar = e.target.closest('[data-archive]');
    if (ar) {
      const p = store.peopleById.get(ar.dataset.archive);
      if (!p) return;
      busy = true;
      try { await store.editPerson(p.id, { archived: !p.archived }); }
      catch (err) { toast(esc(err.message)); }
      finally { busy = false; }
      draw();
    }
  });

  sheet.onStoreChange = () => { if (!editing && !busy && !sheet.body.contains(document.activeElement)) draw(); };
  draw();
  if (!store.people.length) sheet.body.querySelector('[name="pname"]').focus();
}

// ---- Sync -------------------------------------------------------------------------------------

function joinLink(code) {
  const cfg = sync.cfg();
  const p = new URLSearchParams({ join: normalizeCode(code) });
  // Server address and key go in the link only if this copy of the app doesn't already have them.
  if (cfg.url !== SYNC_DEFAULTS.url || cfg.key !== SYNC_DEFAULTS.key) { p.set('u', cfg.url); p.set('k', cfg.key); }
  return location.origin + location.pathname + '#' + p.toString();
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

function validUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || ((x.hostname === 'localhost' || x.hostname === '127.0.0.1') && x.protocol === 'http:');
  } catch { return false; }
}

export function openSyncSheet({ joinCode = null, joinUrl = null, joinKey = null } = {}) {
  let view = joinCode ? 'join' : 'auto';
  let busy = false;
  let justCreated = false;
  const sheet = openSheet({ title: 'Sync between phones', className: 'sheet-sync', render() {} });
  const unsub = sync.onStatus(() => { if (!busy && currentView() === 'status') drawStatusLine(); });
  sheet.onClose = () => unsub();

  function currentView() {
    if (store.mode !== 'real') return 'demo';
    if (store.syncEnabled) return 'status';
    if (view === 'setup' || view === 'join') return view;
    if (store.meta.sync && store.meta.sync.code) return 'off';
    return 'choose';
  }

  let shown = null;
  function draw() {
    const v = currentView();
    shown = v;
    sheet.foot.hidden = true;
    if (v === 'demo') {
      sheet.body.innerHTML = `<p class="notice warn">Sync is for your real ledger. Exit the demo to set it up — demo data never syncs.</p>
        <button type="button" class="btn btn-primary btn-block" data-act="exit-demo">Exit demo</button>`;
    } else if (v === 'status') drawStatus();
    else if (v === 'off') drawOff();
    else if (v === 'choose') drawChoose();
    else drawForm(v);
  }

  function drawChoose() {
    sheet.setTitle('Sync between phones', 'One shared ledger for every partner');
    sheet.body.innerHTML = `
      <p class="sync-lede">Every phone keeps working offline. When there’s signal, deals sync through the shop’s own free Supabase project, so everyone sees the same shows, inventory and cash.</p>
      <button type="button" class="choice" data-view="join">${icon('users')}<span><b>Join the shop’s ledger</b><small>A partner already set it up and sent you the code or link</small></span></button>
      <button type="button" class="choice" data-view="setup">${icon('sync')}<span><b>Set up sync for the shop</b><small>First phone only. Needs the Supabase project from the setup guide (SETUP.md)</small></span></button>`;
  }

  function serverFields(url, key, open) {
    return `<details class="server-fields"${open ? ' open' : ''}>
      <summary>Server settings ${sync.hasDefaults() && !open ? '<span class="opt">filled in by the app</span>' : ''}</summary>
      <label class="field"><span class="field-label">Supabase project URL</span>
        <input name="url" inputmode="url" autocapitalize="off" spellcheck="false" placeholder="https://xxxx.supabase.co" value="${esc(url)}">
        <span class="field-err" data-err="url"></span></label>
      <label class="field"><span class="field-label">Publishable (anon) key</span>
        <input name="key" autocapitalize="off" spellcheck="false" placeholder="sb_publishable_… or eyJ…" value="${esc(key)}">
        <span class="field-hint">Supabase → Project Settings → API keys. Never use the secret / service_role key.</span>
        <span class="field-err" data-err="key"></span></label>
    </details>`;
  }

  function drawForm(v) {
    const cfg = sync.cfg();
    const url = (v === 'join' && joinUrl) || cfg.url || '';
    const key = (v === 'join' && joinKey) || cfg.key || '';
    const needServer = !url || !key;
    const localCount = store.events.length;
    if (v === 'setup') {
      sheet.setTitle('Set up sync', 'First phone only');
      sheet.body.innerHTML = `
        <form class="form" id="sync-form" novalidate autocomplete="off">
          <p class="fine">Before this: create the free Supabase project and run <b>supabase/setup.sql</b> once (SETUP.md walks through it).</p>
          ${serverFields(url, key, needServer || !sync.hasDefaults())}
          <label class="field"><span class="field-label">Shop ledger name</span>
            <input name="name" maxlength="60" value="${esc(SHOP.name)}"><span class="field-err" data-err="name"></span></label>
          ${localCount ? `<p class="notice">${icon('check')}<span>The ${localCount} ${localCount === 1 ? 'entry' : 'entries'} already on this phone become the start of the shared ledger.</span></p>` : ''}
          <p class="sync-error notice alert" hidden></p>
        </form>`;
      sheet.foot.hidden = false;
      sheet.foot.innerHTML = `<button type="button" class="btn btn-ghost-strong" data-act="test">Test connection</button><button type="button" class="btn btn-primary" data-act="create">Create shop ledger</button>`;
    } else {
      sheet.setTitle('Join the shop’s ledger', 'Use the code from the phone that set up sync');
      sheet.body.innerHTML = `
        <form class="form" id="sync-form" novalidate autocomplete="off">
          <label class="field"><span class="field-label">Join code</span>
            <input name="code" autocapitalize="characters" autocomplete="off" spellcheck="false" class="code-input" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" value="${esc(joinCode ? formatCode(joinCode) : '')}">
            <span class="field-hint">Paste the code or the whole join link. Dashes and spaces don’t matter. Keep this code private — anyone with it can see and change the shop’s ledger.</span>
            <span class="field-err" data-err="code"></span></label>
          ${serverFields(url, key, needServer)}
          ${localCount ? `<div class="field"><span class="field-label">This phone already has ${localCount} ${localCount === 1 ? 'entry' : 'entries'}</span>
            ${pickGroupHTML('keep', '', [{ val: 'keep', label: 'Add them to the shop' }, { val: 'erase', label: 'Erase from this phone' }], { cls: 'keep-pick' })}
            <span class="field-hint">Pick “Erase” if they were just practice. A backup is a good idea first (Menu → Download backup).</span>
            <span class="field-err" data-err="keep"></span></div>` : ''}
          <p class="sync-error notice alert" hidden></p>
        </form>`;
      sheet.foot.hidden = false;
      sheet.foot.innerHTML = `<button type="button" class="btn btn-ghost-strong" data-view="choose">Back</button><button type="button" class="btn btn-primary" data-act="join">Join</button>`;
    }
    const f = $('#sync-form', sheet.el);
    f.addEventListener('submit', (e) => e.preventDefault());
    // A whole join link pasted into the code box (the usual way on iPhone, where a
    // texted link opens Safari instead of the installed app) fills in everything.
    if (v === 'join') f.code.addEventListener('input', () => applyPastedLink(f));
    const first = v === 'join' && !joinCode ? f.code : null;
    if (first) first.focus();
  }

  function applyPastedLink(f) {
    const parsed = parseJoinText(f.code.value);
    if (!parsed) return;
    f.code.value = formatCode(parsed.code);
    if (parsed.url && f.url) f.url.value = parsed.url;
    if (parsed.key && f.key) f.key.value = parsed.key;
    setErr(f, 'code', '');
  }

  function readServer(f) {
    const url = f.url.value.trim().replace(/\/+$/, '');
    const key = f.key.value.trim();
    setErr(f, 'url', validUrl(url) ? '' : 'Enter the project URL, like https://xxxx.supabase.co');
    setErr(f, 'key', key ? '' : 'Enter the publishable key.');
    if (!validUrl(url) || !key) { f.querySelector('.server-fields').open = true; return null; }
    return { url, key };
  }

  function showError(msg) {
    const el = sheet.body.querySelector('.sync-error');
    if (!el) { toast(esc(msg), { duration: 8000 }); return; }
    el.textContent = msg;
    el.hidden = !msg;
  }

  function setBusy(b, label) {
    busy = b;
    for (const x of sheet.foot.querySelectorAll('button')) x.disabled = b;
    if (b && label) { const p = sheet.foot.querySelector('.btn-primary'); if (p) p.innerHTML = `<span class="spinner"></span> ${esc(label)}`; }
  }

  function drawOff() {
    const s = store.meta.sync || {};
    sheet.setTitle('Sync is off', s.name || '');
    sheet.body.innerHTML = `
      <p class="sync-lede">This phone is connected to <b>${esc(s.name || 'the shop ledger')}</b> but not syncing. Everything you log stays on this phone and catches up when you turn sync back on.</p>
      <button type="button" class="btn btn-primary btn-block" data-act="turn-on">${icon('sync')} Turn sync back on</button>
      <div class="danger-zone"><button type="button" class="text-btn danger" data-act="forget">Disconnect from this shop ledger</button>
      <p class="fine">Disconnecting keeps everything on this phone; you can then set up or join a different ledger.</p></div>`;
  }

  function drawStatus() {
    const s = store.meta.sync || {};
    let host = '';
    try { host = new URL(sync.cfg().url).host; } catch { /* ignore */ }
    sheet.setTitle(s.name || 'Shop ledger', host ? 'Synced through ' + host : '');
    const link = joinLink(s.code || '');
    sheet.body.innerHTML = `
      ${justCreated ? `<p class="notice">${icon('check')}<span><b>Shop ledger created.</b> Now add your partners’ phones with the code or link below.</span></p>` : ''}
      ${joinCode && normalizeCode(joinCode) !== normalizeCode(s.code) ? `<p class="notice warn">This phone is already syncing with ${esc(s.name || 'a shop ledger')}. To join a different one, turn sync off and disconnect first.</p>` : ''}
      <div class="sync-state" id="sync-state"></div>
      <button type="button" class="btn btn-soft btn-block" data-act="sync-now">${icon('sync')}<span>Sync now</span></button>

      <h3 class="section-label section-gap">Add a partner’s phone</h3>
      <ol class="steps">
        <li>They install the app first: open it in the browser, then iPhone — <b>Share → Add to Home Screen</b>; Android — <b>Install app</b>.</li>
        <li>Send them the link below (text it, AirDrop it…).</li>
        <li>In the <b>installed</b> app they tap <b>Join your shop’s synced ledger</b> (or Menu → Sync → Join) and paste the link — everything fills in. On iPhone a tapped link opens Safari, which keeps separate records, so copy and paste it.</li>
      </ol>
      <div class="code-box"><span class="code-label">Join code</span><code class="join-code">${esc(formatCode(s.code || ''))}</code></div>
      <div class="link-row">
        <button type="button" class="btn btn-soft" data-act="copy-code">${icon('copy')}<span>Copy code</span></button>
        <button type="button" class="btn btn-soft" data-act="share-link">${icon('share')}<span>Share link</span></button>
      </div>
      <input class="link-field" readonly value="${esc(link)}" aria-label="Join link">
      <p class="fine">Keep the code private: anyone with it can see and change the shop’s ledger.</p>

      <div class="danger-zone"><button type="button" class="text-btn danger" data-act="turn-off">Turn off sync on this phone</button></div>`;
    drawStatusLine();
  }

  function drawStatusLine() {
    const el = $('#sync-state', sheet.el);
    if (!el) return;
    const st = sync.status;
    let html;
    if (st.state === 'syncing') html = '<span class="spinner"></span> Syncing…';
    else if (st.state === 'offline') html = `${icon('offline')} Offline — ${st.pending ? `${st.pending} ${st.pending === 1 ? 'change' : 'changes'} will send when you’re back online` : 'will catch up when you’re back online'}`;
    else if (st.state === 'error') html = `${icon('alert')} ${esc(st.message || 'Sync problem')}`;
    else if (st.pending) html = `${icon('sync')} ${st.pending} ${st.pending === 1 ? 'change' : 'changes'} waiting to send`;
    else html = `${icon('check')} Up to date${st.lastSyncAt ? ' · ' + esc(fmtTime(st.lastSyncAt)) : ''}`;
    el.className = 'sync-state is-' + st.state + (st.pending ? ' has-pending' : '');
    el.innerHTML = html;
  }

  sheet.el.addEventListener('click', async (e) => {
    const goto = e.target.closest('[data-view]');
    if (goto && !busy) { view = goto.dataset.view; if (view === 'choose') { joinCode = null; view = 'auto'; } draw(); return; }
    const a = e.target.closest('[data-act]');
    if (!a || busy) return;
    const f = $('#sync-form', sheet.el);
    switch (a.dataset.act) {
      case 'exit-demo':
        await store.switchMode('real'); sync.refresh(); draw(); break;
      case 'test': {
        const srv = readServer(f);
        if (!srv) return;
        setBusy(true, 'Testing…');
        const r = await sync.testConnection(srv.url, srv.key);
        setBusy(false);
        sheet.foot.querySelector('.btn-primary').textContent = 'Create shop ledger';
        if (r.ok) { showError(''); toast('Connected — the sync server is ready'); } else showError(r.message);
        break;
      }
      case 'create': {
        const srv = readServer(f);
        const name = f.name.value.trim();
        setErr(f, 'name', name ? '' : 'Give the ledger a name.');
        if (!srv || !name) return;
        setBusy(true, 'Creating…');
        try {
          await sync.createLedger({ ...srv, name });
          justCreated = true;
          view = 'auto';
          busy = false;
          store.emit();
          draw();
        } catch (err) {
          setBusy(false);
          sheet.foot.querySelector('.btn-primary').textContent = 'Create shop ledger';
          showError(err.message || 'Could not create the shop ledger.');
        }
        break;
      }
      case 'join': {
        applyPastedLink(f);
        const code = normalizeCode(f.code.value);
        setErr(f, 'code', code.length >= 20 ? '' : 'Enter the full join code.');
        const srv = readServer(f);
        const keepEl = f.elements.keep;
        const keepVal = keepEl ? keepEl.value : 'keep';
        if (keepEl) setErr(f, 'keep', keepVal ? '' : 'Choose what to do with them.');
        if (code.length < 20 || !srv || !keepVal) return;
        setBusy(true, 'Joining…');
        try {
          const info = await sync.joinLedger({ ...srv, code, keepLocal: keepVal === 'keep' });
          view = 'auto';
          joinCode = null;
          busy = false;
          store.emit();
          draw();
          toast(`Joined <b>${esc((info && info.name) || 'the shop ledger')}</b> — downloading everything`);
        } catch (err) {
          setBusy(false);
          sheet.foot.querySelector('.btn-primary').textContent = 'Join';
          showError(err.message || 'Could not join.');
        }
        break;
      }
      case 'sync-now':
        a.disabled = true;
        try { await sync.syncNow(); } finally { a.disabled = false; }
        drawStatusLine();
        if (sync.status.state === 'idle' && !sync.status.pending) toast('Up to date');
        break;
      case 'copy-code':
        toast(await copyText(formatCode(store.meta.sync.code)) ? 'Join code copied' : 'Couldn’t copy — select the code and copy it');
        break;
      case 'share-link': {
        const link = joinLink(store.meta.sync.code);
        const data = { title: `${SHOP.name} — Show Ledger`, text: `Join ${(store.meta.sync && store.meta.sync.name) || SHOP.name} in the Show Ledger app:`, url: link };
        if (navigator.share) {
          try { await navigator.share(data); break; } catch (err) { if (err && err.name === 'AbortError') break; }
        }
        toast(await copyText(link) ? 'Join link copied — paste it in a text to your partner' : 'Couldn’t copy — press and hold the link to copy it');
        break;
      }
      case 'turn-off':
        if (!await confirmDialog({ title: 'Turn off sync on this phone?', message: 'Everything stays on this phone. Changes you make while it’s off are sent when you turn it back on.', confirmText: 'Turn off' })) return;
        await sync.turnOff();
        draw();
        break;
      case 'turn-on':
        await sync.turnOn();
        draw();
        break;
      case 'forget':
        if (!await confirmDialog({ title: 'Disconnect from this ledger?', message: 'Everything stays on this phone, but it stops syncing with the shop. You can then set up or join a ledger again.', confirmText: 'Disconnect', danger: true })) return;
        await store.setMeta('sync', null);
        sync.refresh();
        store.emit();
        view = 'auto';
        draw();
        break;
    }
  });

  sheet.onStoreChange = () => {
    if (busy) return;
    // Re-draw only when the kind of screen changes, so typing is never interrupted.
    if (currentView() !== shown) draw();
  };
  draw();
}

// ---- Sync issues ------------------------------------------------------------------------------

function describeEvent(ev) {
  const d = ev.data || {};
  const cardName = (id) => { const c = id && store.cardsById.get(id); return c ? `“${c.name}”` : 'a card'; };
  const money = (v) => (Number.isSafeInteger(v) ? fmtMoney(v) : '');
  switch (ev.type) {
    case 'card.sell': return `Sale of ${cardName(d.cardId)}${d.sale ? ' for ' + money(d.sale.priceCents) : ''}`;
    case 'card.buy': return `Purchase of “${(d.card && d.card.name) || 'a card'}”${d.card ? ' for ' + money(d.card.costCents) : ''}`;
    case 'card.undoSale': return `Undo sale of ${cardName(d.cardId)}`;
    case 'card.edit': return `Correction to ${cardName(d.cardId)}`;
    case 'card.delete': return `Delete ${cardName(d.cardId)}`;
    case 'card.photo': case 'card.ref': return `Image change on ${cardName(d.cardId)}`;
    case 'trade.make': return `Trade${d.trade ? ` (${(d.trade.gives || []).length} out, ${(d.trade.gets || []).length} in)` : ''}`;
    case 'trade.undo': return 'Undo a trade';
    case 'cash.add': return `Money entry${d.entry ? ' · ' + money(d.entry.amountCents) : ''}`;
    case 'cash.edit': case 'cash.delete': return 'Change to a money entry';
    case 'show.create': return `New show “${d.name || ''}”`;
    case 'show.edit': case 'show.delete': return 'Change to a show';
    case 'show.cash': case 'show.count': return 'Cash drawer change';
    case 'person.add': case 'person.edit': return 'Partner change';
    default: return 'An entry';
  }
}

export function openIssuesSheet() {
  const sheet = openSheet({ title: 'Sync issues', subtitle: 'Entries that couldn’t apply', className: 'sheet-issues', render() {} });
  function draw() {
    const list = store.issues;
    if (!list.length) {
      sheet.body.innerHTML = `<div class="empty"><p><b>All clear.</b></p><p>Nothing needs attention.</p></div>`;
      sheet.foot.hidden = true;
      return;
    }
    sheet.body.innerHTML = `
      <p class="fine">Usually the same card was sold or changed on two phones while they were offline. The first one to sync counts; the entry below changed nothing. Check the card, re-enter anything that’s really missing, then dismiss.</p>
      <ul class="issues">${list.map((r) => {
        const who = store.personName(r.event.author);
        return `<li class="issue">
          <div class="issue-what">${esc(describeEvent(r.event))}</div>
          <div class="issue-why">${esc(r.reason)}</div>
          <div class="issue-meta">${esc(fmtDateTime(r.event.at))}${who ? ' · ' + esc(who) : ''}</div>
          <button type="button" class="text-btn" data-dismiss="${esc(r.event.id)}">Dismiss</button>
        </li>`;
      }).join('')}</ul>`;
    sheet.foot.hidden = false;
    sheet.foot.innerHTML = '<button type="button" class="btn btn-ghost-strong" data-close>Close</button><button type="button" class="btn btn-primary" data-act="dismiss-all">Dismiss all</button>';
  }
  sheet.el.addEventListener('click', async (e) => {
    const one = e.target.closest('[data-dismiss]');
    if (one) { await store.dismissIssues([one.dataset.dismiss]); return; }
    if (e.target.closest('[data-act="dismiss-all"]')) {
      await store.dismissIssues(store.issues.map((r) => r.event.id));
      sheet.close();
    }
  });
  sheet.onStoreChange = draw;
  draw();
}
