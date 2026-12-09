// Bottom sheets: buy, sell, card history, edit, shows, menu, image finder.

import { store } from './store.js';
import { newId, AlreadySoldError } from './db.js';
import {
  compFromPct, pctFromComp, compValueOf, compPctOf, profitOf, previewProfit, sellingCosts, showTotals,
  matchesQuery, cardHistory, toCSV, toMoneyCSV, PAYMENT_LABEL,
} from './ledger.js';
import { parseMoney, parsePercent, fmtMoney, fmtPct, centsToInput, gainClass } from './money.js';
import { esc, icon, openSheet, toast, confirmDialog, fmtShowDate, fmtDateTime, todayISO, $, debounce } from './ui.js';
import { thumbHTML, heroHTML, hydrateImages, profitHTML, showPicker, displayImage, personPickHTML, paymentPickHTML } from './components.js';
import { openTradeView, openPeopleSheet, openSyncSheet, openIssuesSheet, openDrawerSheet } from './sheets-more.js';
import { SHOP } from './config.js';
import { sync } from './sync.js';
import {
  processPhoto, searchPokemon, fetchImageBlob, thumbFromBlob, probeImage, webSearchLinks, hostOf,
  looksLikePokemon, pokemonQueryFor, OfflineError, parallelWarnings,
} from './images.js';

// ---- Shared form helpers ----------------------------------------------------------

function moneyInput(name, { value = '', placeholder = '0', big = false, label = '', enter = 'next' } = {}) {
  return `<span class="money${big ? ' big' : ''}"><span class="cur">$</span><input name="${name}" inputmode="decimal" autocomplete="off" enterkeyhint="${enter}" placeholder="${esc(placeholder)}" value="${esc(value)}"${label ? ` aria-label="${esc(label)}"` : ''}></span>`;
}

function setErr(root, key, msg) {
  const el = root.querySelector(`[data-err="${key}"]`);
  if (el) el.textContent = msg || '';
  const field = el && el.closest('.field');
  if (field) field.classList.toggle('has-err', !!msg);
}

/** Enter moves to the next field instead of submitting/adding a newline. */
function wireEnterNext(form, order) {
  order.forEach((name, i) => {
    const el = form.elements[name];
    if (!el) return;
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      const next = order.slice(i + 1).map((n) => form.elements[n]).find((x) => x && x.offsetParent !== null);
      if (next) next.focus(); else el.blur();
    });
  });
}

/** Comp value <-> % of comp. Whichever was typed last is the source; the other is calculated. */
function wireComp(form, out, { initialSource = null } = {}) {
  let source = initialSource;
  const update = () => {
    const paid = parseMoney(form.paid.value);
    const comp = parseMoney(form.comp.value);
    const pct = parsePercent(form.pct.value);
    form.comp.placeholder = 'Comp value';
    form.pct.placeholder = '% of comp';
    let html = '';
    let error = '';
    if (source === 'pct' && pct !== null) {
      if (Number.isNaN(pct) || pct <= 0) error = 'Enter a percentage above 0.';
      else if (paid === null || Number.isNaN(paid)) html = 'Enter what you paid to see the implied comp.';
      else if (paid === 0) html = 'Implied comp needs a price above $0 — enter a comp value instead.';
      else {
        const c = compFromPct(paid, pct);
        html = `Implied comp: <b class="num">${fmtMoney(c)}</b>`;
        form.comp.placeholder = fmtMoney(c).replace('$', '');
      }
    } else if (source === 'comp' && comp !== null) {
      if (Number.isNaN(comp) || comp <= 0) error = 'Enter a comp value above $0.';
      else if (paid === null || Number.isNaN(paid)) html = 'Enter what you paid to see the percentage.';
      else {
        const p = pctFromComp(paid, comp);
        html = `Paid <b class="num">${fmtPct(p)}</b> of comp.`;
        form.pct.placeholder = fmtPct(p).replace('%', '');
      }
    }
    out.innerHTML = html;
    setErr(form, 'comp', error);
  };
  form.comp.addEventListener('input', () => {
    if (form.comp.value.trim()) { source = 'comp'; form.pct.value = ''; }
    else source = form.pct.value.trim() ? 'pct' : null;
    update();
  });
  form.pct.addEventListener('input', () => {
    if (form.pct.value.trim()) { source = 'pct'; form.comp.value = ''; }
    else source = form.comp.value.trim() ? 'comp' : null;
    update();
  });
  form.paid.addEventListener('input', update);
  update();
  return {
    get source() { return source; },
    reset() { source = null; update(); },
    update,
    /** Validated comp fields, or { error } */
    read() {
      const comp = parseMoney(form.comp.value);
      const pct = parsePercent(form.pct.value);
      if (source === 'comp' && comp !== null) {
        if (Number.isNaN(comp) || comp <= 0) return { error: 'Enter a comp value above $0, or leave it blank.' };
        return { compSource: 'comp', compCents: comp, compPct: null };
      }
      if (source === 'pct' && pct !== null) {
        if (Number.isNaN(pct) || pct <= 0) return { error: 'Enter a percentage above 0, or leave it blank.' };
        return { compSource: 'pct', compCents: null, compPct: pct };
      }
      return { compSource: null, compCents: null, compPct: null };
    },
  };
}

function compFieldHTML({ comp = '', pct = '' } = {}) {
  return `<div class="field comp-field">
    <span class="field-label">Comp <span class="opt">optional — enter either one</span></span>
    <div class="comp-row">
      <span class="money"><span class="cur">$</span><input name="comp" inputmode="decimal" autocomplete="off" enterkeyhint="done" placeholder="Comp value" value="${esc(comp)}" aria-label="Estimated comp value in dollars"></span>
      <span class="or">or</span>
      <span class="money pct"><input name="pct" inputmode="decimal" autocomplete="off" enterkeyhint="done" placeholder="% of comp" value="${esc(pct)}" aria-label="Percent of comp you paid"><span class="cur">%</span></span>
    </div>
    <div class="comp-out" aria-live="polite"></div>
    <span class="field-err" data-err="comp"></span>
  </div>`;
}

function readMoneyField(form, name, { required = false, label = 'an amount' } = {}) {
  const v = parseMoney(form.elements[name].value);
  if (v === null) return required ? { error: `Enter ${label}.` } : { value: 0 };
  if (Number.isNaN(v)) return { error: 'Use a dollar amount like 800 or 1,050.50.' };
  return { value: v };
}

/** Re-draw a person picker in place (after partners are added), keeping the choice. */
function refreshPersonPick(root, name, label) {
  const group = [...root.querySelectorAll('.person-pick')].find((g) => g.querySelector(`input[name="${name}"]`));
  if (!group) return;
  const current = group.querySelector(`input[name="${name}"]`).value || store.myPersonId;
  const tmp = document.createElement('div');
  tmp.innerHTML = personPickHTML(name, current, { label });
  group.replaceWith(tmp.firstElementChild);
}

export { moneyInput, setErr, wireEnterNext, wireComp, compFieldHTML, readMoneyField, refreshPersonPick };

// ---- Buy ---------------------------------------------------------------------------

export function openBuySheet() {
  const active = store.activeShow;
  if (!active) { openNewShowSheet(); return; }

  // Each card being entered is its own draft (id + its photo/reference image).
  const newDraft = () => ({ id: newId(), photo: null, photoPending: null, ref: null });
  const revokeDraft = (d) => {
    if (d.photo) URL.revokeObjectURL(d.photo.previewUrl);
    if (d.ref && d.ref.previewUrl) URL.revokeObjectURL(d.ref.previewUrl);
  };
  let draft = newDraft();
  let busy = false;
  let saved = 0;
  let comp;

  const sheet = openSheet({
    title: 'Buy a card',
    className: 'sheet-buy',
    onClose() { revokeDraft(draft); },
    render(sheet) {
      sheet.body.innerHTML = `
        <form class="form" id="buy-form" novalidate autocomplete="off">
          ${showPicker('show', active.id, 'Bought at')}
          ${personPickHTML('boughtBy', store.myPersonId, { label: 'Bought by' })}
          <label class="field">
            <span class="field-label">Card</span>
            <textarea name="name" rows="2" maxlength="200" autocapitalize="words" autocomplete="off" spellcheck="false" enterkeyhint="next"
              placeholder="e.g. 2021 Prizm Josh Allen Silver PSA 10"></textarea>
            <span class="field-hint">Year · set · player or Pokémon · parallel · grade</span>
            <span class="field-err" data-err="name"></span>
          </label>
          <label class="field">
            <span class="field-label">Paid</span>
            ${moneyInput('paid', { big: true, label: 'What you paid in dollars' })}
            <span class="field-err" data-err="paid"></span>
          </label>
          ${paymentPickHTML('payment', 'cash', { label: 'Paid with', owned: true })}
          <p class="field-hint owned-hint" hidden>Already owned: adds the card to inventory without taking money from cash or bank — for cards the shop had before using the app.</p>
          ${compFieldHTML()}
          <div class="media">
            <div class="media-preview" id="buy-media"></div>
            <div class="media-actions">
              <label class="btn btn-soft">${icon('camera')}<span>Add photo</span><input type="file" name="photo" accept="image/*" class="visually-hidden"></label>
              <button type="button" class="btn btn-soft" data-act="find">${icon('search')}<span>Find card image</span></button>
            </div>
          </div>
          <details class="notes">
            <summary>Notes <span class="opt">optional</span></summary>
            <textarea name="notes" rows="3" maxlength="1000" placeholder="Cert #, condition, who you bought from…"></textarea>
          </details>
        </form>`;
      sheet.foot.innerHTML = `
        <button type="button" class="btn btn-ghost-strong" data-act="save-next">Save + next card</button>
        <button type="button" class="btn btn-primary" data-act="save">Save</button>`;
    },
  });

  const form = $('#buy-form', sheet.el);
  comp = wireComp(form, form.querySelector('.comp-out'));
  wireEnterNext(form, ['name', 'paid', 'comp']);
  form.addEventListener('submit', (e) => e.preventDefault());

  const media = $('#buy-media', sheet.el);
  const drawMedia = () => {
    const d = draft;
    const parts = [];
    if (d.photo) parts.push(`<figure class="media-item"><span class="media-img"><img src="${d.photo.previewUrl}" alt="Your photo"></span><figcaption>Your photo</figcaption><button type="button" class="media-x" data-act="rm-photo" aria-label="Remove photo">${icon('close')}</button></figure>`);
    if (d.ref) parts.push(`<figure class="media-item is-ref"><span class="media-img"><img src="${esc(d.ref.previewUrl || d.ref.thumbUrl)}" alt="Reference image" referrerpolicy="no-referrer"></span><figcaption>Reference · ${esc(d.ref.source)}</figcaption><button type="button" class="media-x" data-act="rm-ref" aria-label="Remove reference image">${icon('close')}</button></figure>`);
    if (d.photoPending) parts.push('<div class="media-item pending"><span class="media-img"><span class="spinner"></span></span><figcaption>Processing…</figcaption></div>');
    media.innerHTML = parts.join('');
    media.hidden = !parts.length;
  };
  drawMedia();

  form.photo.addEventListener('change', () => {
    const file = form.photo.files && form.photo.files[0];
    form.photo.value = '';
    if (!file) return;
    const d = draft; // the photo belongs to the card being entered right now
    const job = processPhoto(file).then((p) => {
      if (d.photo) URL.revokeObjectURL(d.photo.previewUrl);
      d.photo = { ...p, previewUrl: URL.createObjectURL(p.thumb) };
    }).catch((e) => toast(esc(e.message || 'That photo could not be used.')))
      .finally(() => { if (d.photoPending === job) d.photoPending = null; if (d === draft) drawMedia(); });
    d.photoPending = job;
    drawMedia();
  });

  const clearForm = () => {
    form.name.value = '';
    form.paid.value = '';
    form.comp.value = '';
    form.pct.value = '';
    form.notes.value = '';
    form.querySelector('details.notes').open = false;
    comp.reset();
    ['name', 'paid', 'comp'].forEach((k) => setErr(form, k, ''));
  };

  const formIsEmpty = () => !form.name.value.trim() && !form.paid.value.trim() && !form.comp.value.trim() &&
    !form.pct.value.trim() && !form.notes.value.trim() && !draft.photo && !draft.photoPending && !draft.ref;

  const restoreForm = (v) => {
    form.name.value = v.name;
    form.paid.value = centsToInput(v.costCents);
    form.notes.value = v.notes || '';
    if (v.notes) form.querySelector('details.notes').open = true;
    if (form.show.querySelector(`option[value="${CSS.escape(v.buyShowId)}"]`)) form.show.value = v.buyShowId;
    if (v.compSource === 'comp') { form.comp.value = centsToInput(v.compCents); form.comp.dispatchEvent(new Event('input')); }
    if (v.compSource === 'pct') { form.pct.value = String(v.compPct); form.pct.dispatchEvent(new Event('input')); }
    comp.update();
  };

  const validate = () => {
    const name = form.name.value.trim().replace(/\s+/g, ' ');
    const paid = readMoneyField(form, 'paid', { required: true, label: 'what you paid' });
    const c = comp.read();
    setErr(form, 'name', name ? '' : 'Enter the card.');
    setErr(form, 'paid', paid.error || '');
    setErr(form, 'comp', c.error || '');
    if (!name) { form.name.focus(); return null; }
    if (paid.error) { form.paid.focus(); return null; }
    if (c.error) { (comp.source === 'pct' ? form.pct : form.comp).focus(); return null; }
    return {
      name, costCents: paid.value, ...c, notes: form.notes.value, buyShowId: form.show.value,
      boughtBy: form.boughtBy.value || null, payment: form.payment.value || 'cash',
    };
  };

  const ownedHint = sheet.body.querySelector('.owned-hint');
  form.payment.addEventListener('change', () => { ownedHint.hidden = form.payment.value !== 'owned'; });
  sheet.onStoreChange = () => refreshPersonPick(form, 'boughtBy', 'Bought by');

  const setBusy = (b) => sheet.foot.querySelectorAll('button').forEach((x) => { x.disabled = b; });
  let lastNextAt = -1e9;

  async function save(next) {
    if (busy || sheet.closing || sheet.closed) return;
    // The second tap of a double tap on "Save + next" lands on the fresh, empty form: ignore it.
    if (performance.now() - lastNextAt < 700) return;
    const v = validate();
    if (!v) return;
    const d = draft;
    if (next) {
      // Hand the form to the next card right away, inside the tap (keeps the keyboard up),
      // so nothing typed for the next card can be wiped when this save finishes.
      lastNextAt = performance.now();
      draft = newDraft();
      clearForm();
      drawMedia();
      form.name.focus();
    } else {
      busy = true;
      setBusy(true);
    }
    try {
      if (d.photoPending) await d.photoPending;
      const result = await store.buyCard({ id: d.id, ...v, photo: d.photo, ref: d.ref });
      revokeDraft(d); // the saved card shows its images from storage
      const showName = store.showName(v.buyShowId);
      const imgWarn = result.photoFailed || result.refFailed
        ? ' — <b>image not saved</b> (phone storage may be full)' : '';
      if (next) {
        saved++;
        if (!sheet.closed) sheet.setTitle('Buy a card', `${saved} saved · next card at ${showName}`);
        toast(`Saved <b>${esc(v.name)}</b> · ${fmtMoney(v.costCents)}${imgWarn}`, { duration: imgWarn ? 7000 : 3800 });
      } else {
        sheet.close();
        toast(`Bought <b>${esc(v.name)}</b> · ${fmtMoney(v.costCents)} at ${esc(showName)}${imgWarn}`, { duration: imgWarn ? 7000 : 3800 });
      }
    } catch (e) {
      console.error(e);
      const msg = esc(e.message || 'storage error');
      if (!next) {
        toast(`Could not save — ${msg}. Your entry is still here.`);
      } else if (!sheet.closed && formIsEmpty()) {
        revokeDraft(draft);
        draft = d;
        restoreForm(v);
        drawMedia();
        toast(`Could not save <b>${esc(v.name)}</b> — ${msg}. It’s back in the form.`, { duration: 7000 });
      } else {
        toast(`Could not save <b>${esc(v.name)}</b> — ${msg}. Please enter it again.`, { duration: 9000 });
      }
    } finally {
      if (!next) { busy = false; setBusy(false); }
    }
  }

  sheet.el.addEventListener('click', (e) => {
    const a = e.target.closest('[data-act]');
    if (!a) return;
    switch (a.dataset.act) {
      case 'save': save(false); break;
      case 'save-next': save(true); break;
      case 'rm-photo': if (draft.photo) URL.revokeObjectURL(draft.photo.previewUrl); draft.photo = null; drawMedia(); break;
      case 'rm-ref': if (draft.ref && draft.ref.previewUrl) URL.revokeObjectURL(draft.ref.previewUrl); draft.ref = null; drawMedia(); break;
      case 'find': {
        const d = draft;
        openImageFinder({
          cardName: form.name.value.trim(),
          onPick(r) {
            if (d.ref && d.ref.previewUrl) URL.revokeObjectURL(d.ref.previewUrl);
            d.ref = { ...r, previewUrl: r.thumb ? URL.createObjectURL(r.thumb) : null };
            if (d === draft) drawMedia();
          },
        });
        break;
      }
    }
  });

  // Keyboard comes up right away for the card name.
  form.name.focus();
}

// ---- Sell ---------------------------------------------------------------------------

export function openSellSheet({ cardId = null } = {}) {
  const active = store.activeShow;
  if (!active) { openNewShowSheet(); return; }
  let step = cardId ? 'price' : 'pick';
  let selected = cardId;
  const cameFromPick = !cardId;
  let query = '';
  let busy = false;
  let finished = false;
  // One id per sale attempt, made when the price form opens: a double tap or a retry
  // after a slow save is recognised as the same sale, never counted twice.
  let sellEventId = newId();

  const sheet = openSheet({ title: 'Sell a card', className: 'sheet-sell', render() {} });

  function draw() {
    if (step === 'pick') drawPick(); else drawPrice();
  }

  function drawPick() {
    sheet.setTitle('Sell a card', 'Search everything you haven’t sold, from any show');
    sheet.body.innerHTML = `
      <label class="search sticky-search">
        ${icon('search')}
        <input type="search" id="sell-search" placeholder="Search your inventory" autocomplete="off" enterkeyhint="search" value="${esc(query)}" aria-label="Search unsold cards">
      </label>
      <ul class="rows pick-list" id="sell-list"></ul>`;
    sheet.foot.innerHTML = '';
    sheet.foot.hidden = true;
    const input = $('#sell-search', sheet.el);
    input.addEventListener('input', () => { query = input.value; drawList(); });
    drawList();
    input.focus();
  }

  function drawList() {
    const el = $('#sell-list', sheet.el);
    if (!el) return;
    const unsold = store.cards.filter((c) => !c.sale).sort((a, b) => b.buyAt - a.buyAt);
    const list = unsold.filter((c) => matchesQuery(c, query));
    if (!unsold.length) {
      el.innerHTML = `<li class="empty"><p><b>Nothing to sell yet.</b></p><p>Every card you buy shows up here until it’s sold.</p></li>`;
      return;
    }
    if (!list.length) {
      el.innerHTML = `<li class="empty"><p>No unsold cards match “${esc(query)}”.</p></li>`;
      return;
    }
    el.innerHTML = list.map((c) => {
      const comp = compValueOf(c);
      const buyShow = store.showsById.get(c.buyShowId);
      return `<li><button type="button" class="row" data-pick="${esc(c.id)}">
        ${thumbHTML(c, 'thumb-lg')}
        <span class="row-main">
          <span class="row-name">${esc(c.name)}</span>
          <span class="row-meta">Paid <b class="num">${fmtMoney(c.costCents)}</b>${comp !== null ? ` · est. comp ${fmtMoney(comp)}` : ''}</span>
          <span class="row-meta subtle">Bought at ${esc(buyShow ? buyShow.name : 'Unknown show')}${buyShow ? ' · ' + esc(fmtShowDate(buyShow.date, 'medium')) : ''}${store.personName(c.boughtBy) ? ' · ' + esc(store.personName(c.boughtBy)) : ''}</span>
          ${c.notes ? `<span class="row-meta subtle clamp1">${esc(c.notes)}</span>` : ''}
        </span>
        <span class="row-end">${icon('chevron', 'muted')}</span>
      </button></li>`;
    }).join('');
    hydrateImages(el);
  }

  function drawPrice() {
    const card = store.cardsById.get(selected);
    if (!card) { sheet.close(); return; }
    if (card.sale && !finished) {
      sheet.setTitle('Sell a card');
      sheet.body.innerHTML = `<div class="empty"><p><b>This card is already sold</b> at ${esc(store.showName(card.sale.showId))}.</p><p>Undo that sale from the card’s page first if it was a mistake.</p></div>`;
      sheet.foot.hidden = true;
      return;
    }
    sheet.setTitle('Sell a card', '');
    const buyShow = store.showsById.get(card.buyShowId);
    sheet.body.innerHTML = `
      ${cameFromPick ? `<button type="button" class="back-link" data-act="back">${icon('back')} All unsold cards</button>` : ''}
      <div class="sell-card">
        ${thumbHTML(card, 'thumb-xl')}
        <div class="sell-card-info">
          <div class="sell-card-name">${esc(card.name)}</div>
          <div class="row-meta">Paid <b class="num">${fmtMoney(card.costCents)}</b></div>
          <div class="row-meta subtle">Bought at ${esc(buyShow ? buyShow.name : 'Unknown show')}${buyShow ? ' · ' + esc(fmtShowDate(buyShow.date, 'medium')) : ''}</div>
        </div>
      </div>
      <form class="form" id="sell-form" novalidate autocomplete="off">
        <label class="field">
          <span class="field-label">Sale price</span>
          ${moneyInput('price', { big: true, label: 'Sale price in dollars', enter: 'done' })}
          <span class="field-err" data-err="price"></span>
        </label>
        ${paymentPickHTML('payment', 'cash', { label: 'Paid with' })}
        ${showPicker('show', active.id, 'Sold at')}
        ${personPickHTML('soldBy', store.myPersonId, { label: 'Sold by' })}
        <div class="costs">
          <button type="button" class="costs-toggle" data-act="costs" aria-expanded="false">
            <span>Costs <span class="opt">fees, shipping</span></span>
            <span class="costs-sum num"></span>
            ${icon('chevronDown', 'chev')}
          </button>
          <div class="costs-body" hidden>
            <label class="field"><span class="field-label">Selling fees</span>${moneyInput('fees', { label: 'Selling fees in dollars' })}<span class="field-err" data-err="fees"></span></label>
            <label class="field"><span class="field-label">Shipping</span>${moneyInput('shipping', { label: 'Shipping cost in dollars', enter: 'done' })}<span class="field-err" data-err="shipping"></span></label>
          </div>
        </div>
      </form>
      <div class="preview" aria-live="polite">
        <div class="preview-label">You make</div>
        <div class="preview-num num flat">—</div>
        <div class="preview-math"></div>
      </div>`;
    sheet.foot.hidden = false;
    sheet.foot.innerHTML = `<button type="button" class="btn btn-primary btn-block btn-confirm" data-act="confirm" disabled>Enter a sale price</button>`;
    hydrateImages(sheet.body);

    const form = $('#sell-form', sheet.el);
    form.addEventListener('submit', (e) => e.preventDefault());
    const out = sheet.body.querySelector('.preview');
    const btn = sheet.foot.querySelector('[data-act="confirm"]');
    const update = () => {
      const price = parseMoney(form.price.value);
      const fees = parseMoney(form.fees.value);
      const ship = parseMoney(form.shipping.value);
      const bad = (v) => v !== null && Number.isNaN(v);
      setErr(form, 'price', bad(price) ? 'Use a dollar amount like 1050 or 1,050.50.' : '');
      setErr(form, 'fees', bad(fees) ? 'Use a dollar amount.' : '');
      setErr(form, 'shipping', bad(ship) ? 'Use a dollar amount.' : '');
      const costs = (fees && !Number.isNaN(fees) ? fees : 0) + (ship && !Number.isNaN(ship) ? ship : 0);
      sheet.body.querySelector('.costs-sum').textContent = costs ? '−' + fmtMoney(costs) : '';
      const ok = price !== null && !Number.isNaN(price) && !bad(fees) && !bad(ship);
      const num = out.querySelector('.preview-num');
      if (!ok) {
        num.className = 'preview-num num flat';
        num.textContent = '—';
        out.querySelector('.preview-math').textContent = `Sale price − ${fmtMoney(card.costCents)} paid${costs ? ' − ' + fmtMoney(costs) + ' costs' : ''}`;
        btn.disabled = true;
        btn.textContent = price === null ? 'Enter a sale price' : 'Check the amounts';
        return;
      }
      const p = previewProfit(price, card.costCents, costs, 0);
      num.className = 'preview-num num ' + gainClass(p);
      num.textContent = fmtMoney(p, { sign: true });
      out.querySelector('.preview-math').textContent = `${fmtMoney(price)} sale − ${fmtMoney(card.costCents)} paid${costs ? ' − ' + fmtMoney(costs) + ' costs' : ''}`;
      btn.disabled = busy;
      btn.innerHTML = `Confirm sale · <span class="num">${fmtMoney(p, { sign: true })}</span>`;
    };
    ['price', 'fees', 'shipping'].forEach((n) => form.elements[n].addEventListener('input', update));
    wireEnterNext(form, ['price', 'fees', 'shipping']);
    update();
    form.price.focus();
  }

  async function confirm() {
    if (busy || finished) return;
    const form = $('#sell-form', sheet.el);
    const card = store.cardsById.get(selected);
    if (!form || !card) return;
    const price = readMoneyField(form, 'price', { required: true, label: 'the sale price' });
    const fees = readMoneyField(form, 'fees');
    const ship = readMoneyField(form, 'shipping');
    setErr(form, 'price', price.error || '');
    setErr(form, 'fees', fees.error || '');
    setErr(form, 'shipping', ship.error || '');
    if (price.error || fees.error || ship.error) return;
    busy = true;
    const btn = sheet.foot.querySelector('[data-act="confirm"]');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      const sold = await store.sellCard(card.id, {
        showId: form.show.value, priceCents: price.value, feesCents: fees.value, shippingCents: ship.value,
        soldBy: form.soldBy.value || null, payment: form.payment.value || 'cash',
      }, { eventId: sellEventId });
      finished = true;
      const p = profitOf(sold);
      sheet.close();
      toast(`Sold <b>${esc(card.name)}</b> · <span class="num ${gainClass(p)}">${fmtMoney(p, { sign: true })}</span>`, {
        action: { label: 'Undo', run: async () => { await store.undoSale(card.id); toast('Sale undone — card is back in inventory'); } },
      });
    } catch (e) {
      if (e instanceof AlreadySoldError) {
        finished = true;
        sheet.close();
        const now = store.cardsById.get(card.id);
        if (now && now.sale && now.sale.eventId === sellEventId) toast('Already recorded — this sale was only counted once.');
        else toast(esc(e.message || 'This card is already sold.'), { duration: 9000 });
      } else {
        console.error(e);
        toast('Could not save the sale — ' + esc(e.message || 'storage error'));
        busy = false;
        btn.disabled = false;
        btn.textContent = 'Confirm sale';
      }
    }
  }

  sheet.el.addEventListener('click', (e) => {
    const pick = e.target.closest('[data-pick]');
    if (pick) { selected = pick.dataset.pick; sellEventId = newId(); step = 'price'; draw(); return; }
    const a = e.target.closest('[data-act]');
    if (!a) return;
    if (a.dataset.act === 'back') { step = 'pick'; selected = null; draw(); }
    if (a.dataset.act === 'confirm') confirm();
    if (a.dataset.act === 'costs') {
      const body = sheet.body.querySelector('.costs-body');
      body.hidden = !body.hidden;
      a.setAttribute('aria-expanded', String(!body.hidden));
      if (!body.hidden) sheet.body.querySelector('[name="fees"]').focus();
    }
  });

  sheet.onStoreChange = () => {
    if (finished) return;
    if (step === 'pick') { drawList(); return; }
    const form = $('#sell-form', sheet.el);
    const card = store.cardsById.get(selected);
    // Sold on another phone while this form was open: say so instead of letting it be sold twice.
    if (!card || (card.sale && card.sale.eventId !== sellEventId && !busy)) { drawPrice(); return; }
    if (form) refreshPersonPick(form, 'soldBy', 'Sold by');
  };

  draw();
}

// ---- Card page (history) ---------------------------------------------------------------

export function openCardSheet(cardId) {
  let prefer = null; // 'ref' to view the reference image when a photo also exists
  const sheet = openSheet({ title: 'Card', className: 'sheet-card', render() {} });

  function draw() {
    const card = store.cardsById.get(cardId);
    if (!card) { sheet.close(); return; }
    const buyShow = store.showsById.get(card.buyShowId);
    const saleShow = card.sale ? store.showsById.get(card.sale.showId) : null;
    const comp = compValueOf(card);
    const pct = compPctOf(card);
    const p = profitOf(card);
    const img = displayImage(card, prefer);
    const hasBoth = card.photoId && card.refImage;
    const tradedAway = !!(card.sale && card.sale.tradeId);
    const inTrade = !!card.tradeId || tradedAway;
    sheet.setTitle(card.sale ? (tradedAway ? 'Traded card' : 'Sold card') : 'Available card',
      card.sale ? `${tradedAway ? 'Traded' : 'Sold'} at ${store.showName(card.sale.showId)}` : `${card.tradeId ? 'Traded for' : 'Bought'} at ${store.showName(card.buyShowId)}`);
    const boughtBy = store.personName(card.boughtBy);
    const soldBy = card.sale ? store.personName(card.sale.soldBy) : null;
    const payWord = (pm) => esc(PAYMENT_LABEL[pm] || pm || 'Cash');

    let label = '';
    if (img && img.kind === 'photo') label = `<div class="img-label is-photo">${icon('camera')} Your photo</div>`;
    if (img && img.kind === 'ref') {
      label = `<div class="img-label is-ref">${icon('image')} Reference image · ${esc(card.refImage.source)}<span class="img-label-sub">${esc(card.refImage.label || '')} — shows the card design, not your copy</span></div>`;
    }

    sheet.body.innerHTML = `
      <div class="card-hero">
        ${heroHTML(card, prefer)}
        ${hasBoth ? `<div class="hero-switch segmented small">
            <button type="button" data-act="view-photo" class="${img.kind === 'photo' ? 'active' : ''}">Your photo</button>
            <button type="button" data-act="view-ref" class="${img.kind === 'ref' ? 'active' : ''}">Reference</button>
          </div>` : ''}
        ${label}
        <div class="hero-actions">
          <label class="btn btn-soft">${icon('camera')}<span>${card.photoId ? 'Replace photo' : 'Add photo'}</span><input type="file" accept="image/*" class="visually-hidden" data-photo-input></label>
          <button type="button" class="btn btn-soft" data-act="find">${icon('search')}<span>${card.refImage ? 'Change reference' : 'Find card image'}</span></button>
        </div>
        ${card.photoId || card.refImage ? `<div class="hero-remove">
          ${card.photoId ? '<button type="button" class="text-btn" data-act="rm-photo">Remove photo</button>' : ''}
          ${card.refImage ? '<button type="button" class="text-btn" data-act="rm-ref">Remove reference image</button>' : ''}
        </div>` : ''}
      </div>

      <h3 class="card-title">${esc(card.name)}</h3>
      <div class="status-line">
        <span class="tag ${tradedAway ? 'tag-trade' : card.sale ? 'tag-sold' : 'tag-available'}">${tradedAway ? 'Traded' : card.sale ? 'Sold' : 'Available'}</span>
        ${card.tradeId ? `<button type="button" class="link-chip" data-trade-open="${esc(card.tradeId)}">${icon('trade')} From a trade</button>` : ''}
        ${tradedAway ? `<button type="button" class="link-chip" data-trade-open="${esc(card.sale.tradeId)}">${icon('trade')} See the trade</button>` : ''}
      </div>
      <dl class="who-line">
        <div><dt>${card.tradeId ? 'Traded for by' : 'Bought by'}</dt><dd>${boughtBy ? esc(boughtBy) : '<span class="muted">not marked</span>'}${card.tradeId ? '' : ` · ${payWord(card.payment)}`}</dd></div>
        ${card.sale ? `<div><dt>${tradedAway ? 'Traded by' : 'Sold by'}</dt><dd>${soldBy ? esc(soldBy) : '<span class="muted">not marked</span>'}${tradedAway ? '' : ` · ${payWord(card.sale.payment)}`}</dd></div>` : ''}
      </dl>

      <dl class="figures">
        <div><dt>${card.tradeId ? 'Trade value' : 'Paid'}</dt><dd class="num">${fmtMoney(card.costCents)}</dd></div>
        <div><dt>Est. comp</dt><dd>${comp !== null ? `<span class="num">${fmtMoney(comp)}</span><small>paid ${fmtPct(pct)}</small>` : pct !== null ? `<span class="muted">—</span><small>paid ${fmtPct(pct)}</small>` : '<span class="muted">—</span>'}</dd></div>
        ${card.sale ? `
          <div><dt>${tradedAway ? 'Traded at' : 'Sale price'}</dt><dd class="num">${fmtMoney(card.sale.priceCents)}</dd></div>
          <div><dt>Selling costs</dt><dd class="num">${fmtMoney(sellingCosts(card.sale))}${card.sale.feesCents || card.sale.shippingCents ? `<small>${card.sale.feesCents ? 'fees ' + fmtMoney(card.sale.feesCents) : ''}${card.sale.feesCents && card.sale.shippingCents ? ' · ' : ''}${card.sale.shippingCents ? 'ship ' + fmtMoney(card.sale.shippingCents) : ''}</small>` : ''}</dd></div>
          <div class="span2 profit-cell"><dt>Realized profit</dt><dd>${profitHTML(p)}<small>${fmtMoney(card.sale.priceCents)} − ${fmtMoney(card.costCents)} paid${sellingCosts(card.sale) ? ' − ' + fmtMoney(sellingCosts(card.sale)) + ' costs' : ''}</small></dd></div>
        ` : `<div class="span2"><dt>Status</dt><dd class="muted small">In inventory — counts toward inventory cost. Comp is an estimate, not profit.</dd></div>`}
      </dl>

      <h4 class="section-label">History</h4>
      <ol class="timeline">
        ${cardHistory(card).map((ev) => {
          const by = store.personName(ev.by);
          const byTxt = by ? ' · ' + esc(by) : '';
          if (ev.type === 'buy') return `<li class="ev ev-buy"><span class="dot"></span>
            <div class="ev-body"><div class="ev-title">${card.tradeId ? 'Traded for' : 'Bought'} at <b>${esc(buyShow ? buyShow.name : 'Unknown show')}</b></div>
            <div class="ev-meta">${esc(fmtDateTime(card.buyAt))}${buyShow ? ` · show ${esc(fmtShowDate(buyShow.date, 'medium'))}` : ''}${byTxt}</div></div>
            <div class="ev-amt num">${fmtMoney(card.costCents)}</div></li>`;
          if (ev.type === 'sell') return `<li class="ev ev-sell"><span class="dot"></span>
            <div class="ev-body"><div class="ev-title">${tradedAway ? 'Traded away' : 'Sold'} at <b>${esc(saleShow ? saleShow.name : 'Unknown show')}</b></div>
            <div class="ev-meta">${esc(fmtDateTime(card.sale.at))}${sellingCosts(card.sale) ? ` · costs ${fmtMoney(sellingCosts(card.sale))}` : ''}${byTxt}</div></div>
            <div class="ev-amt"><span class="num">${fmtMoney(card.sale.priceCents)}</span>${profitHTML(p)}</div></li>`;
          return `<li class="ev ev-note"><span class="dot"></span>
            <div class="ev-body"><div class="ev-title">${esc(ev.type === 'past-sale' ? (ev.text || 'Sold') + ' (later undone)' : ev.text)}</div><div class="ev-meta">${esc(fmtDateTime(ev.at))}${byTxt}</div></div></li>`;
        }).join('')}
      </ol>

      ${card.notes ? `<h4 class="section-label">Notes</h4><p class="notes-text">${esc(card.notes)}</p>` : ''}

      <div class="danger-zone">${inTrade
        ? '<p class="fine">Part of a trade — undo the trade to remove it.</p>'
        : `<button type="button" class="text-btn danger" data-act="delete">${icon('trash')} Delete this card</button>`}</div>`;

    sheet.foot.hidden = false;
    sheet.foot.innerHTML = tradedAway
      ? `<button type="button" class="btn btn-ghost-strong" data-trade-open="${esc(card.sale.tradeId)}">${icon('trade')}<span>See the trade</span></button>
         <button type="button" class="btn btn-ink" data-act="edit">${icon('edit')}<span>Correct</span></button>`
      : card.sale
      ? `<button type="button" class="btn btn-ghost-strong" data-act="undo">${icon('undo')}<span>Undo sale</span></button>
         <button type="button" class="btn btn-ink" data-act="edit">${icon('edit')}<span>Correct</span></button>`
      : `<button type="button" class="btn btn-ghost-strong" data-act="edit">${icon('edit')}<span>Correct</span></button>
         <button type="button" class="btn btn-sell" data-act="sell">${icon('tag')}<span>Sell this card</span></button>`;
    hydrateImages(sheet.body);

    const fileInput = sheet.body.querySelector('[data-photo-input]');
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      try {
        const ph = await processPhoto(file);
        prefer = null;
        await store.setPhoto(cardId, ph);
        toast('Photo saved');
      } catch (e) { toast(esc(e.message || 'That photo could not be used.')); }
    });
  }

  sheet.el.addEventListener('click', async (e) => {
    const tr = e.target.closest('[data-trade-open]');
    if (tr) { openTradeView(tr.dataset.tradeOpen); return; }
    const a = e.target.closest('[data-act]');
    if (!a) return;
    const card = store.cardsById.get(cardId);
    if (!card) return;
    switch (a.dataset.act) {
      case 'sell': openSellSheet({ cardId }); break;
      case 'edit': openEditCardSheet(cardId); break;
      case 'view-photo': prefer = null; draw(); break;
      case 'view-ref': prefer = 'ref'; draw(); break;
      case 'find':
        openImageFinder({
          cardName: card.name,
          async onPick(r) {
            try { await store.setRefImage(cardId, r); prefer = card.photoId ? 'ref' : null; draw(); toast('Reference image saved'); }
            catch (err) { toast('Could not save the image — ' + esc(err.message)); }
          },
        });
        break;
      case 'rm-photo':
        if (await confirmDialog({ title: 'Remove your photo?', message: 'The card stays in your ledger.', confirmText: 'Remove photo', danger: true })) {
          await store.removePhoto(cardId); prefer = null;
        }
        break;
      case 'rm-ref':
        if (await confirmDialog({ title: 'Remove the reference image?', confirmText: 'Remove', danger: true })) {
          await store.removeRefImage(cardId); prefer = null;
        }
        break;
      case 'undo': {
        const s = card.sale;
        const before = showTotals(store.cards, s.showId);
        const after = showTotals(store.cards.filter((c) => c.id !== card.id).concat({ ...card, sale: null }), s.showId);
        const pf = (v) => `<span class="num ${gainClass(v)}">${fmtMoney(v, { sign: true })}</span>`;
        const ok = await confirmDialog({
          title: 'Undo this sale?',
          message: `The card goes back to <b>Available</b>.<br>${esc(store.showName(s.showId))} sales: <span class="num">${fmtMoney(before.sales)} → ${fmtMoney(after.sales)}</span><br>Realized profit: ${pf(before.profit)} → ${pf(after.profit)}`,
          confirmText: 'Undo sale',
          danger: true,
        });
        if (ok) {
          try { await store.undoSale(cardId); toast('Sale undone — card is back in inventory'); }
          catch (err) { toast(esc(err.message)); }
        }
        break;
      }
      case 'delete': {
        const ok = await confirmDialog({
          title: 'Delete this card?',
          message: `<b>${esc(card.name)}</b> and its ${card.sale ? 'purchase and sale are' : 'purchase is'} removed from every total. This can’t be undone.`,
          confirmText: 'Delete card',
          danger: true,
        });
        if (ok) {
          try { await store.deleteCard(cardId); toast('Card deleted'); }
          catch (err) { toast(esc(err.message)); }
        }
        break;
      }
    }
  });

  sheet.onStoreChange = draw;
  draw();
}

// ---- Correct a card ----------------------------------------------------------------------

export function openEditCardSheet(cardId) {
  const card = store.cardsById.get(cardId);
  if (!card) return;
  let busy = false;
  const fromTrade = !!card.tradeId;
  const saleEditable = !!(card.sale && !card.sale.tradeId);
  const sheet = openSheet({
    title: 'Correct card',
    subtitle: 'Totals update everywhere when you save',
    className: 'sheet-edit',
    render(sheet) {
      sheet.body.innerHTML = `
        <form class="form" id="edit-form" novalidate autocomplete="off">
          <label class="field"><span class="field-label">Card</span>
            <textarea name="name" rows="2" maxlength="200" autocapitalize="words" spellcheck="false">${esc(card.name)}</textarea>
            <span class="field-err" data-err="name"></span></label>
          ${fromTrade ? `<p class="notice">${icon('trade')}<span>From a trade at ${esc(store.showName(card.buyShowId))}, valued at <b class="num">${fmtMoney(card.costCents)}</b>. To change its value, undo the trade and enter it again.</span></p>
            <input type="hidden" name="paid" value="${esc(centsToInput(card.costCents))}"><input type="hidden" name="buyShow" value="${esc(card.buyShowId)}">` : `
          <label class="field"><span class="field-label">Paid</span>
            ${moneyInput('paid', { value: centsToInput(card.costCents), big: true, label: 'What you paid' })}
            <span class="field-err" data-err="paid"></span></label>
          ${paymentPickHTML('payment', card.payment || 'cash', { label: 'Paid with', owned: true })}
          ${showPicker('buyShow', card.buyShowId, 'Bought at')}`}
          ${personPickHTML('boughtBy', card.boughtBy, { label: fromTrade ? 'Traded by' : 'Bought by' })}
          ${compFieldHTML({ comp: card.compSource === 'comp' ? centsToInput(card.compCents) : '', pct: card.compSource === 'pct' ? String(card.compPct) : '' })}
          ${card.sale && !saleEditable ? `<p class="notice">${icon('trade')}<span>Traded away at <b class="num">${fmtMoney(card.sale.priceCents)}</b>. Undo the trade to change that.</span></p>` : ''}
          ${saleEditable ? `
            <div class="form-section">Sale</div>
            <label class="field"><span class="field-label">Sale price</span>
              ${moneyInput('price', { value: centsToInput(card.sale.priceCents), big: true, label: 'Sale price' })}
              <span class="field-err" data-err="price"></span></label>
            ${paymentPickHTML('salePayment', card.sale.payment || 'cash', { label: 'Paid with' })}
            ${showPicker('saleShow', card.sale.showId, 'Sold at')}
            ${personPickHTML('soldBy', card.sale.soldBy, { label: 'Sold by' })}
            <div class="two-col">
              <label class="field"><span class="field-label">Selling fees</span>${moneyInput('fees', { value: card.sale.feesCents ? centsToInput(card.sale.feesCents) : '' })}<span class="field-err" data-err="fees"></span></label>
              <label class="field"><span class="field-label">Shipping</span>${moneyInput('shipping', { value: card.sale.shippingCents ? centsToInput(card.sale.shippingCents) : '' })}<span class="field-err" data-err="shipping"></span></label>
            </div>
            <div class="edit-profit" id="edit-profit" aria-live="polite"></div>` : ''}
          <label class="field"><span class="field-label">Notes</span>
            <textarea name="notes" rows="3" maxlength="1000">${esc(card.notes || '')}</textarea></label>
        </form>`;
      sheet.foot.innerHTML = `<button type="button" class="btn btn-ghost-strong" data-close>Cancel</button><button type="button" class="btn btn-primary" data-act="save">Save correction</button>`;
    },
  });
  const form = $('#edit-form', sheet.el);
  form.addEventListener('submit', (e) => e.preventDefault());
  sheet.onStoreChange = () => {
    refreshPersonPick(form, 'boughtBy', fromTrade ? 'Traded by' : 'Bought by');
    if (saleEditable) refreshPersonPick(form, 'soldBy', 'Sold by');
  };
  const comp = wireComp(form, form.querySelector('.comp-out'), { initialSource: card.compSource });
  if (saleEditable) {
    const out = $('#edit-profit', sheet.el);
    const updateProfit = () => {
      const vals = ['paid', 'price', 'fees', 'shipping'].map((n) => parseMoney(form.elements[n].value));
      const [paid, price, fees, ship] = vals;
      if (vals.some((v) => Number.isNaN(v)) || paid === null || price === null) { out.textContent = ''; return; }
      const p = previewProfit(price, paid, fees || 0, ship || 0);
      out.innerHTML = `Realized profit after this correction: <span class="num ${gainClass(p)}">${fmtMoney(p, { sign: true })}</span>`;
    };
    ['paid', 'price', 'fees', 'shipping'].forEach((n) => form.elements[n].addEventListener('input', updateProfit));
    updateProfit();
  }

  sheet.el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-act="save"]');
    if (!a || busy) return;
    const name = form.name.value.trim().replace(/\s+/g, ' ');
    const paid = readMoneyField(form, 'paid', { required: true, label: 'what you paid' });
    const c = comp.read();
    setErr(form, 'name', name ? '' : 'Enter the card.');
    setErr(form, 'paid', paid.error || '');
    setErr(form, 'comp', c.error || '');
    let sale;
    let saleErr = false;
    if (saleEditable) {
      const price = readMoneyField(form, 'price', { required: true, label: 'the sale price' });
      const fees = readMoneyField(form, 'fees');
      const ship = readMoneyField(form, 'shipping');
      setErr(form, 'price', price.error || '');
      setErr(form, 'fees', fees.error || '');
      setErr(form, 'shipping', ship.error || '');
      saleErr = !!(price.error || fees.error || ship.error);
      sale = {
        priceCents: price.value, feesCents: fees.value, shippingCents: ship.value, showId: form.saleShow.value,
        soldBy: form.soldBy.value || null, payment: form.salePayment.value || 'cash',
      };
    }
    if (!name || paid.error || c.error || saleErr) return;
    busy = true;
    a.disabled = true;
    try {
      const current = store.cardsById.get(cardId);
      if (!current) { sheet.close(); return; }
      const changes = {
        name, notes: form.notes.value,
        compSource: c.compSource, compCents: c.compCents, compPct: c.compPct,
        boughtBy: form.boughtBy.value || null,
        sale: saleEditable && current.sale && !current.sale.tradeId ? sale : undefined,
      };
      if (!fromTrade) Object.assign(changes, { costCents: paid.value, buyShowId: form.buyShow.value, payment: form.payment.value || 'cash' });
      const changed = await store.editCard(cardId, changes);
      sheet.close();
      toast(changed ? 'Correction saved — totals updated' : 'Nothing changed');
    } catch (err) {
      toast('Could not save — ' + esc(err.message));
      busy = false;
      a.disabled = false;
    }
  });
}

// ---- Shows -------------------------------------------------------------------------------

export function openNewShowSheet() {
  let busy = false;
  const sheet = openSheet({
    title: 'New show',
    render(sheet) {
      sheet.body.innerHTML = `
        <form class="form" id="show-form" novalidate autocomplete="off">
          <label class="field"><span class="field-label">Show name</span>
            <input name="name" maxlength="80" autocapitalize="words" enterkeyhint="next" placeholder="Harrisburg Card Show">
            <span class="field-err" data-err="name"></span></label>
          <label class="field"><span class="field-label">Date</span>
            <input name="date" type="date" value="${todayISO()}">
            <span class="field-err" data-err="date"></span></label>
          <label class="field"><span class="field-label">Cash brought <span class="opt">optional — count it before the doors open</span></span>
            ${moneyInput('cash', { label: 'Cash brought to the show', enter: 'done' })}
            <span class="field-hint">Each show keeps its own starting cash, so bringing $10,000 to one show and $4,000 to the next never mixes up.</span>
            <span class="field-err" data-err="cash"></span></label>
        </form>`;
      sheet.foot.innerHTML = `<button type="button" class="btn btn-primary btn-block" data-act="create">Start show</button>`;
    },
  });
  const form = $('#show-form', sheet.el);
  form.addEventListener('submit', (e) => { e.preventDefault(); create(); });
  wireEnterNext(form, ['name', 'date', 'cash']);
  async function create() {
    if (busy) return;
    const name = form.name.value.trim();
    const date = form.date.value;
    const cash = readMoneyField(form, 'cash');
    setErr(form, 'name', name ? '' : 'Give the show a name.');
    setErr(form, 'date', date ? '' : 'Pick a date.');
    setErr(form, 'cash', cash.error || '');
    if (!name || !date || cash.error) return;
    busy = true;
    try {
      await store.createShow({ name, date, cashBroughtCents: form.cash.value.trim() ? cash.value : null });
      sheet.close();
      toast(`Started <b>${esc(name)}</b> — it’s your active show`);
    } catch (e) { toast('Could not create the show — ' + esc(e.message)); busy = false; }
  }
  sheet.el.addEventListener('click', (e) => { if (e.target.closest('[data-act="create"]')) create(); });
  form.name.focus();
}

export function openEditShowSheet(showId) {
  const show = store.showsById.get(showId);
  if (!show) return;
  let busy = false;
  const sheet = openSheet({
    title: 'Edit show',
    render(sheet) {
      sheet.body.innerHTML = `
        <form class="form" id="edit-show-form" novalidate autocomplete="off">
          <label class="field"><span class="field-label">Show name</span>
            <input name="name" maxlength="80" autocapitalize="words" value="${esc(show.name)}">
            <span class="field-err" data-err="name"></span></label>
          <label class="field"><span class="field-label">Date</span>
            <input name="date" type="date" value="${esc(show.date)}">
            <span class="field-err" data-err="date"></span></label>
        </form>
        <div class="danger-zone"><button type="button" class="text-btn danger" data-act="delete-show">${icon('trash')} Delete this show</button></div>`;
      sheet.foot.innerHTML = `<button type="button" class="btn btn-ghost-strong" data-close>Cancel</button><button type="button" class="btn btn-primary" data-act="save">Save</button>`;
    },
  });
  const form = $('#edit-show-form', sheet.el);
  form.addEventListener('submit', (e) => e.preventDefault());
  sheet.el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-act]');
    if (!a || busy) return;
    if (a.dataset.act === 'save') {
      const name = form.name.value.trim();
      const date = form.date.value;
      setErr(form, 'name', name ? '' : 'Give the show a name.');
      setErr(form, 'date', date ? '' : 'Pick a date.');
      if (!name || !date) return;
      busy = true;
      try { await store.updateShow(showId, { name, date }); sheet.close(); toast('Show updated'); }
      catch (err) { busy = false; toast('Could not save — ' + esc(err.message)); }
    }
    if (a.dataset.act === 'delete-show') {
      const st = store.state;
      const used = store.cards.some((c) => c.buyShowId === showId || (c.sale && c.sale.showId === showId)) ||
        [...st.cash.values()].some((x) => x.showId === showId) ||
        [...st.trades.values()].some((t) => !t.undone && t.showId === showId);
      if (used) {
        await confirmDialog({ title: 'This show has deals', message: 'Cards, trades or money entries are recorded here. Delete or move them first so no totals are lost.', confirmText: 'OK', cancelText: 'Close' });
        return;
      }
      if (await confirmDialog({ title: `Delete ${show.name}?`, message: 'It has no deals, so no totals change.', confirmText: 'Delete show', danger: true })) {
        busy = true;
        try { await store.deleteShow(showId); sheet.close(); toast('Show deleted'); }
        catch (err) { busy = false; toast(esc(err.message || 'Could not delete the show.')); }
      }
    }
  });
}

// ---- Menu ---------------------------------------------------------------------------------

export function openMenuSheet() {
  const show = store.activeShow;
  const demo = store.mode === 'demo';
  const sheet = openSheet({
    title: demo ? 'Menu · Demo ledger' : 'Menu',
    render(sheet) {
      sheet.body.innerHTML = `
        <ul class="menu">
          ${show ? `<li><button type="button" data-act="edit-show">${icon('edit')}<span><b>Edit ${esc(show.name)}</b><small>Rename, change the date, or delete an empty show</small></span></button></li>` : ''}
          ${show ? `<li><button type="button" data-act="drawer">${icon('cash')}<span><b>Cash drawer for ${esc(show.name)}</b><small>Cash brought and the end-of-show count</small></span></button></li>` : ''}
          <li><button type="button" data-act="people">${icon('users')}<span><b>Partners</b><small>${store.people.length ? esc(store.people.map((p) => p.name).join(', ')) + ' · who uses this phone' : 'Add who buys and sells, so every deal shows who made it'}</small></span></button></li>
          ${demo ? '' : `<li><button type="button" data-act="sync">${icon('sync')}<span><b>Sync between phones</b><small>${store.syncEnabled ? 'On · ' + esc((store.meta.sync && store.meta.sync.name) || 'shop ledger') : 'Off — set up live sync so partners share one ledger'}</small></span></button></li>`}
          ${store.issues.length ? `<li><button type="button" data-act="issues">${icon('alert')}<span><b>Sync issues (${store.issues.length})</b><small>Entries that couldn’t apply — review them</small></span></button></li>` : ''}
          <li><button type="button" data-act="csv">${icon('download')}<span><b>Export cards CSV</b><small>Every card: shows, who bought and sold, payment, cost, sale, fees, profit${demo ? ' · demo data' : ''}</small></span></button></li>
          <li><button type="button" data-act="money-csv">${icon('download')}<span><b>Export money CSV</b><small>Money added and taken out, expenses, moves between cash and bank, and cash-count over/short</small></span></button></li>
          <li><button type="button" data-act="backup">${icon('download')}<span><b>Download backup</b><small>Everything, including photos, as one file</small></span></button></li>
          <li><label class="menu-file">${icon('upload')}<span><b>Restore from backup</b><small>Replaces ${demo ? 'the demo ledger' : 'this ledger'} with a backup file</small></span><input type="file" accept="application/json,.json" class="visually-hidden" data-restore></label></li>
          ${demo
            ? `<li><button type="button" data-act="reset-demo">${icon('undo')}<span><b>Reset demo</b><small>Put the sample data back the way it started</small></span></button></li>
               <li><button type="button" data-act="exit-demo" class="menu-strong">${icon('flask')}<span><b>Exit demo</b><small>Back to your real ledger</small></span></button></li>`
            : `<li><button type="button" data-act="demo">${icon('flask')}<span><b>Open the demo ledger</b><small>Two sample shows and a cross-show sale, stored separately from your records</small></span></button></li>`}
        </ul>
        <div class="about">
          <p><b>${esc(SHOP.name)}</b> · ${esc(SHOP.place)}</p>
          <p><b>Saved on this phone${store.syncEnabled ? ' and synced' : ''}.</b> Records stay after you close the app. Buying, selling, trades and your inventory work offline once the app has loaded${store.syncEnabled ? '; changes sync when you’re back online' : ''}. Image lookup waits for a connection.</p>
          <p><b>Install it:</b> iPhone — Share → Add to Home Screen. Android — ⋮ → Install app. On iPhone the Home Screen app keeps its own records, separate from Safari, and Safari can clear website data — so install before logging deals, or move records with Download backup → Restore.</p>
          <p class="muted small" id="sw-status"></p>
        </div>`;
      sheet.foot.hidden = true;
    },
  });
  const status = $('#sw-status', sheet.el);
  if (navigator.serviceWorker && navigator.serviceWorker.controller) status.textContent = 'Offline ready ✓';
  else status.textContent = 'Offline support activates after the first full load.';

  sheet.el.querySelector('[data-restore]').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      let data;
      try { data = JSON.parse(await file.text()); } catch { throw new Error('That file isn’t a Show Ledger backup. Nothing was changed.'); }
      const info = store.validateBackup(data); // throws before anything is touched
      const ok = await confirmDialog({
        title: 'Restore this backup?',
        message: `It has ${Number(info.cards)} cards, ${Number(info.shows)} shows and ${Number(info.images)} images. It <b>replaces</b> everything currently in ${demo ? 'the demo ledger' : 'your ledger'} (${store.cards.length} cards). If anything goes wrong, nothing is changed.`,
        confirmText: 'Replace and restore', danger: true,
      });
      if (!ok) return;
      await store.restoreBackup(data);
      sheet.close();
      toast('Backup restored');
    } catch (err) { toast(esc(err.message || 'That file could not be read.'), { duration: 7000 }); }
  });

  sheet.el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-act]');
    if (!a) return;
    switch (a.dataset.act) {
      case 'edit-show': openEditShowSheet(show.id); break;
      case 'drawer': openDrawerSheet(show.id); break;
      case 'people': openPeopleSheet(); break;
      case 'sync': openSyncSheet(); break;
      case 'issues': openIssuesSheet(); break;
      case 'csv': exportCSV(); break;
      case 'money-csv': exportMoneyCSV(); break;
      case 'backup': downloadBackup(); break;
      case 'demo': sheet.close(); await store.switchMode('demo'); sync.refresh(); toast('Demo ledger open — sample data only'); break;
      case 'exit-demo': sheet.close(); await store.switchMode('real'); sync.refresh(); toast('Back to your ledger'); break;
      case 'reset-demo':
        if (await confirmDialog({ title: 'Reset the demo?', message: 'Demo changes are cleared. Your real ledger is not affected.', confirmText: 'Reset demo' })) {
          await store.resetDemo(); sheet.close(); toast('Demo reset');
        }
        break;
    }
  });
}

// ---- Files --------------------------------------------------------------------------------

function stamp() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

async function deliverFile(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  const touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function exportCSV() {
  if (!store.cards.length) { toast('No cards to export yet.'); return; }
  const csv = toCSV(store.cards, store.showsById, store.peopleById);
  const name = `unleashed-cards${store.mode === 'demo' ? '-DEMO' : ''}-${stamp()}.csv`;
  await deliverFile(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }), name);
  toast(`Exported ${store.cards.length} ${store.cards.length === 1 ? 'card' : 'cards'}`);
}

export async function exportMoneyCSV() {
  const csv = toMoneyCSV(store.state);
  if (csv.split('\n').filter(Boolean).length < 2) { toast('No money movements to export yet.'); return; }
  const name = `unleashed-money${store.mode === 'demo' ? '-DEMO' : ''}-${stamp()}.csv`;
  await deliverFile(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }), name);
  toast('Money CSV exported');
}

async function downloadBackup() {
  const blob = await store.exportBackup();
  const name = `unleashed-ledger${store.mode === 'demo' ? '-DEMO' : ''}-backup-${stamp()}.json`;
  await deliverFile(blob, name);
}

// ---- Image finder -------------------------------------------------------------------------

export function openImageFinder({ cardName, onPick }) {
  let src = looksLikePokemon(cardName) ? 'pokemon' : 'sports';
  let results = [];
  let chosen = null; // candidate being confirmed
  let searching = false;
  let lastQuery = pokemonQueryFor(cardName);
  let searchSeq = 0;

  const sheet = openSheet({ title: 'Find card image', subtitle: cardName || '', className: 'sheet-finder', render() {} });

  function draw() {
    if (chosen) return drawConfirm();
    sheet.foot.hidden = true;
    sheet.body.innerHTML = `
      <div class="segmented src-switch" role="tablist">
        <button type="button" data-src="pokemon" class="${src === 'pokemon' ? 'active' : ''}">Pokémon</button>
        <button type="button" data-src="sports" class="${src === 'sports' ? 'active' : ''}">Sports &amp; other</button>
      </div>
      ${!navigator.onLine ? `<div class="notice">${icon('offline')} You’re offline. Image lookup needs a connection — save the deal now and add an image later from the card’s page.</div>` : ''}
      <div id="finder-body"></div>`;
    if (src === 'pokemon') drawPokemon(); else drawSports();
  }

  function drawPokemon() {
    const body = $('#finder-body', sheet.el);
    body.innerHTML = `
      <form class="finder-search" id="finder-form">
        <label class="search">${icon('search')}<input name="q" type="search" value="${esc(lastQuery)}" placeholder="Pokémon name, e.g. Charizard ex" enterkeyhint="search" autocomplete="off" aria-label="Pokémon card name"></label>
        <button type="submit" class="btn btn-primary">Search</button>
      </form>
      <p class="fine">Real card images from TCGdex (fallback: Pokémon TCG API). Matches on your card number are listed first. Confirm the set, number and version before using one.</p>
      <div id="finder-status" class="finder-status" aria-live="polite"></div>
      <div class="pick-grid" id="finder-grid"></div>`;
    const form = $('#finder-form', sheet.el);
    form.addEventListener('submit', (e) => { e.preventDefault(); runSearch(form.q.value); });
    if (results.length) drawResults();
    else if (lastQuery && navigator.onLine) runSearch(lastQuery);
  }

  async function runSearch(q) {
    q = String(q || '').trim();
    lastQuery = q;
    const status = $('#finder-status', sheet.el);
    if (!q) { status.textContent = 'Type a Pokémon name to search.'; return; }
    const seq = ++searchSeq;
    searching = true;
    status.innerHTML = '<span class="spinner"></span> Searching…';
    $('#finder-grid', sheet.el).innerHTML = '';
    try {
      const { results: r, usedQuery } = await searchPokemon(q, cardName);
      if (seq !== searchSeq || sheet.closed) return;
      results = r;
      const s = $('#finder-status', sheet.el);
      if (!s) return;
      if (!r.length) {
        s.innerHTML = `No reliable match for “${esc(q)}”. Try just the Pokémon’s name, or skip it — your card keeps a clean placeholder and you can add your own photo.`;
      } else {
        s.textContent = `${r.length} result${r.length === 1 ? '' : 's'}${usedQuery && usedQuery.toLowerCase() !== q.toLowerCase() ? ` for “${usedQuery}”` : ''}. Tap the exact card.`;
      }
      drawResults();
    } catch (e) {
      if (seq !== searchSeq || sheet.closed) return;
      const s = $('#finder-status', sheet.el);
      if (s) s.innerHTML = e instanceof OfflineError ? esc(e.message) : `Couldn’t reach the image source (${esc(e.message)}). Your deal is unaffected — try again later.`;
    } finally { if (seq === searchSeq) searching = false; }
  }

  function drawResults() {
    const grid = $('#finder-grid', sheet.el);
    if (!grid) return;
    grid.innerHTML = results.slice(0, 48).map((r, i) => `
      <button type="button" class="pick" data-cand="${i}">
        <span class="pick-img"><img src="${esc(r.thumbUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer"></span>
        <span class="pick-name">${esc(r.name)}${r.strong ? ' <span class="match">#' + esc(r.numberOnly) + ' match</span>' : ''}</span>
        <span class="pick-meta">${esc(r.setName)} · ${esc(r.number)}</span>
        ${r.rarity ? `<span class="pick-meta">${esc(r.rarity)}</span>` : ''}
      </button>`).join('');
  }

  function drawSports() {
    const body = $('#finder-body', sheet.el);
    const links = webSearchLinks(cardName);
    body.innerHTML = `
      <p class="fine">There’s no free sports-card image database this app can search directly, so nothing is guessed for you. Find the exact card (same parallel and grade), copy its image link, and paste it here.</p>
      <div class="link-row">
        <a class="btn btn-soft" href="${esc(links.google)}" target="_blank" rel="noopener noreferrer">${icon('external')}<span>Google Images</span></a>
        <a class="btn btn-soft" href="${esc(links.ebay)}" target="_blank" rel="noopener noreferrer">${icon('external')}<span>eBay sold</span></a>
      </div>
      <form class="finder-search" id="paste-form">
        <label class="search">${icon('link')}<input name="url" type="url" inputmode="url" placeholder="Paste image link (https://…)" autocomplete="off" aria-label="Image link"></label>
        <button type="submit" class="btn btn-primary">Preview</button>
      </form>
      <div id="finder-status" class="finder-status" aria-live="polite"></div>`;
    const form = $('#paste-form', sheet.el);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const url = form.url.value.trim();
      const s = $('#finder-status', sheet.el);
      if (!/^https:\/\/\S+$/i.test(url)) { s.textContent = 'Paste a full image link that starts with https://'; return; }
      s.innerHTML = '<span class="spinner"></span> Checking the image…';
      const ok = await probeImage(url);
      if (sheet.closed) return;
      if (!ok) { s.textContent = 'That link didn’t load as an image. Long-press the image and choose “Copy Image Address”, then paste it.'; return; }
      const host = hostOf(url);
      chosen = { key: 'web:' + url, source: host || 'Web', name: '', setName: '', number: '', rarity: '', variants: [], thumbUrl: url, fullUrl: url, web: true };
      draw();
    });
  }

  function drawConfirm() {
    const c = chosen;
    const warnings = c.web ? [] : parallelWarnings(c, cardName);
    sheet.body.innerHTML = `
      <button type="button" class="back-link" data-act="back">${icon('back')} Back to results</button>
      <div class="confirm-img"><img src="${esc(c.fullUrl)}" alt="Candidate reference image" referrerpolicy="no-referrer"></div>
      <div class="img-label is-ref">${icon('image')} Reference image · ${esc(c.source)}</div>
      <dl class="compare">
        ${c.web ? `<div><dt>Image from</dt><dd>${esc(c.source)}</dd></div>` : `
        <div><dt>Card</dt><dd><b>${esc(c.name)}</b></dd></div>
        <div><dt>Set</dt><dd>${esc(c.setName)} · #${esc(c.number)}</dd></div>
        ${c.rarity ? `<div><dt>Rarity</dt><dd>${esc(c.rarity)}</dd></div>` : ''}
        ${c.variants && c.variants.length ? `<div><dt>Printed as</dt><dd>${esc(c.variants.join(', '))}</dd></div>` : ''}`}
        <div><dt>Your card</dt><dd>${esc(cardName || '—')}</dd></div>
      </dl>
      ${warnings.map((w) => `<div class="notice alert">${esc(w)}</div>`).join('')}
      <div class="notice warn">
        ${c.web ? 'Make sure this picture is the same card, parallel and grade as yours.' : 'This image shows the card’s design only. It can’t show your parallel (1st Edition, reverse holo, shadowless…) or your grade and slab — check the set and number match.'}
        It will be labeled as a reference image, never as a photo of your copy.
      </div>
      <label class="check"><input type="checkbox" id="confirm-match"> <span>This is my exact card — same set, number and parallel</span></label>`;
    sheet.foot.hidden = false;
    sheet.foot.innerHTML = `<button type="button" class="btn btn-primary btn-block" data-act="use" disabled>Use as reference image</button>`;
    const box = $('#confirm-match', sheet.el);
    box.addEventListener('change', () => { sheet.foot.querySelector('[data-act="use"]').disabled = !box.checked; });
  }

  async function useChosen(btn) {
    const c = chosen;
    btn.disabled = true;
    btn.textContent = 'Saving image…';
    const label = c.web ? (c.source || 'Web image') : `${c.name} · ${c.setName} · #${c.number}${c.rarity ? ' · ' + c.rarity : ''}`;
    // Try to keep a copy on the phone so it shows offline; otherwise link to it.
    const full = await fetchImageBlob(c.fullUrl);
    const thumb = full ? await thumbFromBlob(full) : null;
    if (sheet.closed) return;
    const ref = { full: full || null, thumb: thumb || null, url: c.fullUrl, thumbUrl: c.thumbUrl, source: c.source, label };
    sheet.close();
    onPick(ref);
  }

  sheet.el.addEventListener('click', (e) => {
    const s = e.target.closest('[data-src]');
    if (s) { if (src !== s.dataset.src) { src = s.dataset.src; draw(); } return; }
    const cand = e.target.closest('[data-cand]');
    if (cand) { chosen = results[Number(cand.dataset.cand)]; draw(); sheet.body.scrollTop = 0; return; }
    const a = e.target.closest('[data-act]');
    if (!a) return;
    if (a.dataset.act === 'back') { chosen = null; draw(); }
    if (a.dataset.act === 'use' && !a.disabled) useChosen(a);
  });

  draw();
}
