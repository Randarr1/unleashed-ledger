// Small UI toolkit: escaping, icons, bottom sheets, dialogs, toasts, dates.

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---- Dates ----------------------------------------------------------------
/** "2026-12-06" -> Date at local midnight (never UTC, which would shift the day). */
export function parseLocalDate(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}
export function todayISO() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
export function fmtShowDate(iso, style = 'long') {
  const d = parseLocalDate(iso);
  if (!d) return '';
  if (style === 'short') return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  if (style === 'medium') return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}
export function fmtTime(ms) {
  return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}
export function fmtDay(ms) {
  const d = new Date(ms);
  const t = new Date();
  const y = new Date(); y.setDate(y.getDate() - 1);
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(d, t)) return 'Today';
  if (same(d, y)) return 'Yesterday';
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === t.getFullYear() ? undefined : 'numeric' });
}
export function fmtDateTime(ms) {
  const d = new Date(ms);
  const t = new Date();
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: d.getFullYear() === t.getFullYear() ? undefined : 'numeric' }) + ' · ' + fmtTime(ms);
}

// ---- Icons (inline SVG, stroke = currentColor) ----------------------------------
const P = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  tag: '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  camera: '<path d="M4 8h3l1.6-2.4h6.8L17 8h3v11H4z"/><circle cx="12" cy="13.2" r="3.6"/>',
  image: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="m4 16 4.5-4.5 4 4 2.5-2.5L20 18"/><circle cx="15.5" cy="8.5" r="1.5"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  back: '<path d="m15 6-6 6 6 6"/>',
  shows: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  stack: '<rect x="6" y="3" width="12" height="16" rx="1.6"/><path d="M3.5 7v12.5A1.5 1.5 0 0 0 5 21h10.5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  upload: '<path d="M12 20V9M7 14l5-5 5 5M5 4h14"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  flask: '<path d="M9 3h6M10 3v6l-5.5 9.5A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.5-2.5L14 9V3"/><path d="M7.5 15h9"/>',
  trade: '<path d="M4 8h13l-3.5-3.5M20 16H7l3.5 3.5"/>',
  cash: '<rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.6"/><path d="M6 9.5v5M18 9.5v5"/>',
  bank: '<path d="M3 9.5 12 4l9 5.5M5 10v7M9.5 10v7M14.5 10v7M19 10v7M3.5 20h17"/>',
  users: '<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19.5a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="9.5" r="2.6"/><path d="M15.5 14.2a4.6 4.6 0 0 1 5.5 4.8"/>',
  user: '<circle cx="12" cy="8.5" r="3.6"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  sync: '<path d="M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4"/>',
  cloudOff: '<path d="M3 3l18 18M8.5 8.4A5 5 0 0 0 7 18h10.5M17.7 13.5A3.5 3.5 0 0 0 16.5 7a5.5 5.5 0 0 0-5.6-2"/>',
  alert: '<path d="M12 4 2.8 19.5h18.4L12 4Z"/><path d="M12 10v4.2M12 17h.01"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M21 20H3"/>',
  minus: '<path d="M5 12h14"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  share: '<path d="M12 3v12M7.5 7.5 12 3l4.5 4.5M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/>',
  offline: '<path d="M2 8.5a15 15 0 0 1 5-3M22 8.5A15 15 0 0 0 12 5c-.7 0-1.4 0-2 .1M5 12.5a10 10 0 0 1 3.5-2.2M19 12.5a10 10 0 0 0-3-2M8.5 16a5 5 0 0 1 7 0M12 20h.01M3 3l18 18"/>',
};
export function icon(name, cls = '') {
  return `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${P[name] || ''}</svg>`;
}

// ---- Bottom sheets (with back-button support) --------------------------------------
const stack = [];
const host = () => document.getElementById('sheets');

if (history.state && history.state.sheet) history.replaceState(null, '');

window.addEventListener('popstate', () => {
  const depth = (history.state && history.state.sheet) || 0;
  while (stack.length > depth) destroy(stack.pop());
});

// After a sheet or dialog closes, swallow taps briefly so the second tap of a
// double tap can't land on whatever was underneath (e.g. "Undo sale").
let shieldUntil = 0;
export function shieldTaps(ms = 450) { shieldUntil = Math.max(shieldUntil, performance.now() + ms); }
for (const type of ['click', 'dblclick']) {
  document.addEventListener(type, (e) => {
    if (performance.now() < shieldUntil) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); }
  }, true);
}

function destroy(sheet) {
  shieldTaps();
  sheet.closed = true;
  try { sheet.onClose && sheet.onClose(); } catch (e) { console.error(e); }
  const el = sheet.el;
  el.classList.remove('open');
  el.classList.add('closing');
  const remove = () => el.remove();
  el.addEventListener('transitionend', remove, { once: true });
  setTimeout(remove, 320);
  if (!stack.length) document.documentElement.classList.remove('sheet-open');
}

/**
 * openSheet({ title, subtitle, className, render(sheet) })
 * sheet.body / sheet.foot are elements to fill; sheet.close() closes it.
 */
export function openSheet({ title, subtitle = '', className = '', render, onClose }) {
  // A message already showing moves to the top so it never covers the sheet.
  document.getElementById('toast')?.classList.add('top');
  const el = document.createElement('div');
  el.className = 'sheet-wrap ' + className;
  el.innerHTML = `
    <div class="scrim" data-close></div>
    <section class="sheet" role="dialog" aria-modal="true" aria-labelledby="">
      <header class="sheet-head">
        <span class="grabber" aria-hidden="true"></span>
        <div class="sheet-titles"><h2 class="sheet-title"></h2><div class="sheet-sub"></div></div>
        <button class="icon-btn sheet-close" type="button" data-close aria-label="Close">${icon('close')}</button>
      </header>
      <div class="sheet-body"></div>
      <footer class="sheet-foot"></footer>
    </section>`;
  const sheet = {
    el,
    body: el.querySelector('.sheet-body'),
    foot: el.querySelector('.sheet-foot'),
    closed: false,
    onClose,
    onStoreChange: null,
    setTitle(t, sub) {
      el.querySelector('.sheet-title').textContent = t;
      el.querySelector('.sheet-sub').textContent = sub || '';
      el.querySelector('.sheet-sub').hidden = !sub;
    },
    close() {
      if (sheet.closed || sheet.closing) return;
      const idx = stack.indexOf(sheet);
      if (idx === -1) return;
      // Mark this sheet and the ones above it so a second tap can't step back twice.
      for (const s of stack.slice(idx)) s.closing = true;
      shieldTaps();
      // Close this sheet and anything above it by stepping back in history.
      const steps = stack.length - idx;
      history.go(-steps);
    },
  };
  sheet.setTitle(title, subtitle);
  const titleId = 'sheet-title-' + Math.random().toString(36).slice(2);
  el.querySelector('.sheet-title').id = titleId;
  el.querySelector('.sheet').setAttribute('aria-labelledby', titleId);
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) { e.preventDefault(); sheet.close(); }
  });
  host().appendChild(el);
  stack.push(sheet);
  history.pushState({ sheet: stack.length }, '');
  document.documentElement.classList.add('sheet-open');
  render(sheet);
  // Force layout so the slide-in transition runs.
  void el.offsetWidth;
  el.classList.add('open');
  return sheet;
}

export function openSheets() { return stack.slice(); }

// Escape closes the top sheet (desktop/keyboard use). Dialogs handle their own.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !stack.length || document.querySelector('.dialog-wrap')) return;
  e.preventDefault();
  stack[stack.length - 1].close();
});

export function notifySheets(state) {
  for (const s of stack) {
    if (!s.closed && s.onStoreChange) {
      try { s.onStoreChange(state); } catch (e) { console.error(e); }
    }
  }
}

// Keep sheets inside the visible area when the on-screen keyboard opens (iOS).
if (window.visualViewport) {
  const vv = window.visualViewport;
  const sync = () => {
    document.documentElement.style.setProperty('--vvh', vv.height + 'px');
    document.documentElement.style.setProperty('--vvtop', vv.offsetTop + 'px');
  };
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  sync();
}

// ---- Confirm dialog ----------------------------------------------------------
export function confirmDialog({ title, message = '', confirmText = 'Confirm', cancelText = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'dialog-wrap';
    el.innerHTML = `
      <div class="scrim"></div>
      <div class="dialog" role="alertdialog" aria-modal="true">
        <h3 class="dialog-title">${esc(title)}</h3>
        ${message ? `<p class="dialog-msg">${message}</p>` : ''}
        <div class="dialog-actions">
          <button type="button" class="btn btn-ghost" data-r="0">${esc(cancelText)}</button>
          <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-r="1">${esc(confirmText)}</button>
        </div>
      </div>`;
    document.body.appendChild(el);
    void el.offsetWidth;
    el.classList.add('open');
    let done = false;
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); finish(false); } };
    document.addEventListener('keydown', onKey);
    const finish = (v) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey);
      shieldTaps();
      el.classList.remove('open');
      setTimeout(() => el.remove(), 200);
      resolve(v);
    };
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-r]');
      if (b) finish(b.dataset.r === '1');
      else if (e.target.classList.contains('scrim')) finish(false);
    });
    el.querySelector('[data-r="1"]').focus();
  });
}

// ---- Toast -------------------------------------------------------------------
let toastTimer = null;
export function toast(html, { action, duration = 3800 } = {}) {
  const el = document.getElementById('toast');
  clearTimeout(toastTimer);
  el.classList.toggle('top', stack.some((s) => !s.closing && !s.closed));
  el.innerHTML = `<div class="toast-inner"><span class="toast-msg">${html}</span>${action ? `<button type="button" class="toast-action">${esc(action.label)}</button>` : ''}</div>`;
  el.classList.add('show');
  if (action) {
    el.querySelector('.toast-action').addEventListener('click', () => {
      el.classList.remove('show');
      shieldTaps();
      action.run();
    }, { once: true });
  }
  toastTimer = setTimeout(() => el.classList.remove('show'), action ? duration + 2200 : duration);
}

/** Debounce helper */
export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}
