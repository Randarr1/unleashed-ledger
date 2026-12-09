// Shared bits of markup: card thumbnails, placeholders, money cells, show picker.

import { store } from './store.js';
import { initials } from './ledger.js';
import { fmtMoney, gainClass } from './money.js';
import { esc, fmtShowDate } from './ui.js';

/** Which image to show for a card. A photo of the user's copy always wins. */
export function displayImage(card, prefer = null) {
  const photo = card.photoId ? { kind: 'photo', imageId: card.photoId } : null;
  const ref = card.refImage
    ? { kind: 'ref', imageId: card.refImage.imageId || null, url: card.refImage.thumbUrl || card.refImage.url, fullUrl: card.refImage.url || card.refImage.thumbUrl }
    : null;
  if (prefer === 'ref' && ref) return ref;
  return photo || ref;
}

export function placeholderHTML(card, { big = false } = {}) {
  return `<span class="ph${big ? ' ph-big' : ''}" aria-hidden="true">
    <span class="ph-frame"></span>
    <span class="ph-i">${esc(initials(card.name))}</span>
    ${big ? `<span class="ph-name">${esc(card.name)}</span>` : ''}
  </span>`;
}

function imgTag(img, size) {
  if (img.imageId) return `<img data-img="${esc(img.imageId)}" data-size="${size}" alt="" decoding="async">`;
  const url = size === 'full' ? img.fullUrl : img.url;
  return `<img src="${esc(url)}" alt="" decoding="async" referrerpolicy="no-referrer">`;
}

/** Small portrait thumbnail. Whole card/slab is always visible (contain, never crop). */
export function thumbHTML(card, cls = '') {
  const img = displayImage(card);
  if (!img) return `<span class="thumb is-ph ${cls}">${placeholderHTML(card)}</span>`;
  return `<span class="thumb ${img.kind === 'ref' ? 'is-ref' : 'is-photo'} ${cls}">${placeholderHTML(card)}${imgTag(img, 'thumb')}${img.kind === 'ref' ? '<span class="ref-tag">Ref</span>' : ''}</span>`;
}

/** Large hero image for the card page. */
export function heroHTML(card, prefer) {
  const img = displayImage(card, prefer);
  if (!img) return `<div class="hero is-ph">${placeholderHTML(card, { big: true })}</div>`;
  return `<div class="hero ${img.kind === 'ref' ? 'is-ref' : 'is-photo'}">${imgTag(img, 'full')}${placeholderHTML(card, { big: true })}</div>`;
}

/** Fill in <img data-img> elements from IndexedDB. */
export function hydrateImages(root) {
  for (const el of root.querySelectorAll('img[data-img]:not([src])')) {
    const id = el.dataset.img;
    const size = el.dataset.size || 'thumb';
    const cached = store.cachedImageUrl(id, size);
    if (cached) { el.src = cached; continue; }
    store.imageUrl(id, size).then((url) => {
      if (url) el.src = url;
      else el.closest('.thumb, .hero')?.classList.add('broken');
    }).catch(() => el.closest('.thumb, .hero')?.classList.add('broken'));
  }
}

// Mark thumbnails loaded/broken so the placeholder hides or shows. (load/error don't bubble; capture them.)
document.addEventListener('load', (e) => {
  if (e.target.tagName === 'IMG') e.target.closest('.thumb, .hero, .stack-card, .pick-img')?.classList.add('loaded');
}, true);
document.addEventListener('error', (e) => {
  if (e.target.tagName === 'IMG') e.target.closest('.thumb, .hero, .stack-card, .pick-img')?.classList.add('broken');
}, true);

export function profitHTML(cents) {
  return `<span class="num ${gainClass(cents)}">${fmtMoney(cents, { sign: true })}</span>`;
}

export function showOptions(selectedId) {
  return store.shows.map((s) =>
    `<option value="${esc(s.id)}"${s.id === selectedId ? ' selected' : ''}>${esc(s.name)} · ${esc(fmtShowDate(s.date, 'short'))}</option>`).join('');
}

/** "at [Show ▾]" picker. */
export function showPicker(name, selectedId, label) {
  return `<label class="show-picker">
    <span class="show-picker-label">${esc(label)}</span>
    <span class="select-wrap"><select name="${esc(name)}">${showOptions(selectedId)}</select></span>
  </label>`;
}

// ---- One-of-a-few pickers (who / paid with) ----------------------------------------
// Markup: a [data-pick-group] holding buttons [data-pick-name][data-pick-val] and a hidden
// input with the same name, so forms read it like any field. Changes fire 'change'.

export function pickGroupHTML(name, value, options, { label = '', cls = '', allowNone = false } = {}) {
  return `<div class="pick-group ${cls}" data-pick-group="${esc(name)}"${allowNone ? ' data-allow-none="1"' : ''} role="radiogroup"${label ? ` aria-label="${esc(label)}"` : ''}>
    ${label ? `<span class="pick-label">${esc(label)}</span>` : ''}
    <span class="pick-opts">${options.map((o) => `<button type="button" class="pick-opt${o.val === value ? ' active' : ''}" data-pick-name="${esc(name)}" data-pick-val="${esc(o.val)}" role="radio" aria-checked="${o.val === value}">${o.html || esc(o.label)}</button>`).join('')}</span>
    <input type="hidden" name="${esc(name)}" value="${esc(value || '')}">
  </div>`;
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-pick-name]');
  if (!b) return;
  const group = b.closest('[data-pick-group]');
  if (!group) return;
  const input = group.querySelector(`input[type="hidden"][name="${CSS.escape(b.dataset.pickName)}"]`);
  if (!input) return;
  const turningOff = group.dataset.allowNone && b.classList.contains('active');
  const val = turningOff ? '' : b.dataset.pickVal;
  input.value = val;
  for (const o of group.querySelectorAll('[data-pick-name]')) {
    const on = !turningOff && o === b;
    o.classList.toggle('active', on);
    o.setAttribute('aria-checked', String(on));
  }
  input.dispatchEvent(new Event('change', { bubbles: true }));
});

// "+ Add partners" inside any form opens the partners sheet on top of it.
document.addEventListener('click', (e) => {
  if (!e.target.closest('.pick-add')) return;
  import('./sheets-more.js').then((m) => m.openPeopleSheet()).catch((err) => console.error(err));
});

const PAY_OPTS = {
  cash: { val: 'cash', label: 'Cash' },
  digital: { val: 'digital', label: 'Digital' },
  owned: { val: 'owned', label: 'Already owned' },
};

/** "Paid with: Cash | Digital (| Already owned)" */
export function paymentPickHTML(name, value, { label = 'Paid with', owned = false } = {}) {
  const opts = [PAY_OPTS.cash, PAY_OPTS.digital].concat(owned ? [PAY_OPTS.owned] : []);
  return pickGroupHTML(name, value || 'cash', opts, { label, cls: 'pay-pick' });
}

/** "Bought by: Alex | Jordan" — tapping the chosen person again clears it. */
export function personPickHTML(name, value, { label = 'Bought by' } = {}) {
  const people = store.people.filter((p) => !p.archived || p.id === value);
  if (!people.length) {
    return `<div class="pick-group person-pick is-empty"><span class="pick-label">${esc(label)}</span>
      <button type="button" class="pick-add">+ Add partners</button>
      <input type="hidden" name="${esc(name)}" value=""></div>`;
  }
  return pickGroupHTML(name, value && people.some((p) => p.id === value) ? value : '', people.map((p) => ({
    val: p.id, html: `<span class="avatar">${esc(initialOf(p.name))}</span>${esc(p.name)}`,
  })), { label, cls: 'person-pick', allowNone: true });
}

export function initialOf(name) {
  const s = String(name || '').trim();
  return s ? s[0].toUpperCase() : '?';
}

/** Small "who" label for lists. */
export function whoHTML(personId) {
  const name = store.personName(personId);
  return name ? `<span class="who">${esc(name)}</span>` : '';
}

/** Up to three of the user's own photos from a show, fanned like a small stack of cards. */
export function showStackHTML(showId) {
  const picks = [];
  for (const c of store.cards) {
    if (!c.photoId) continue; // only real photos of the user's copies, never reference images
    const at = Math.max(c.buyShowId === showId ? c.buyAt : 0, c.sale && c.sale.showId === showId ? c.sale.at : 0);
    if (at) picks.push({ photoId: c.photoId, at });
  }
  picks.sort((a, b) => b.at - a.at); // newest first
  const top = picks.slice(0, 3);
  if (!top.length) return '';
  return `<div class="stack stack-${top.length}" aria-hidden="true">${top.reverse().map((p, i) =>
    `<span class="stack-card s${i}"><img data-img="${esc(p.photoId)}" data-size="thumb" alt=""></span>`).join('')}</div>`;
}
