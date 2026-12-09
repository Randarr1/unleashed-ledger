// Money is always stored as integer cents. Never floats.

const MINUS = '−'; // typographic minus sign

/**
 * Parse a dollar amount typed by a person.
 * Returns integer cents, null when empty, or NaN when it isn't a valid amount.
 * Accepts "800", "$800", "1,050", "1050.5", "1050.50", " $ 1,050.00 ".
 */
export function parseMoney(input) {
  if (input === null || input === undefined) return null;
  let s = String(input).trim();
  if (s === '') return null;
  s = s.replace(/[$,\s]/g, '');
  if (s === '' || s === '.') return NaN;
  if (!/^\d*(\.\d{0,2})?$/.test(s)) return NaN;
  const [whole, frac = ''] = s.split('.');
  const cents = parseInt(whole || '0', 10) * 100 + parseInt((frac + '00').slice(0, 2), 10);
  if (!Number.isSafeInteger(cents)) return NaN;
  return cents;
}

/** Parse a percentage like "80", "80%", "82.5". Returns a number, null when empty, NaN when invalid. */
export function parsePercent(input) {
  if (input === null || input === undefined) return null;
  let s = String(input).trim();
  if (s === '') return null;
  s = s.replace(/[%\s]/g, '');
  if (s === '' || s === '.') return NaN;
  if (!/^\d*(\.\d{0,2})?$/.test(s)) return NaN;
  return parseFloat(s);
}

/** "$1,050", "$1,050.50", "−$50"; with sign:true also "+$230". Zero never gets a sign. */
export function fmtMoney(cents, { sign = false } = {}) {
  if (cents === null || cents === undefined || Number.isNaN(cents)) return '—';
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const rem = abs % 100;
  const body = '$' + dollars.toLocaleString('en-US') + (rem ? '.' + String(rem).padStart(2, '0') : '');
  if (neg) return MINUS + body;
  if (sign && cents > 0) return '+' + body;
  return body;
}

/** Plain decimal for CSV: 800 -> "8.00", -5000 -> "-50.00" */
export function centsToDecimal(cents) {
  if (cents === null || cents === undefined) return '';
  const neg = cents < 0;
  const abs = Math.abs(cents);
  return (neg ? '-' : '') + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0');
}

/** Value to prefill an input with: 80000 -> "800", 105050 -> "1050.50" */
export function centsToInput(cents) {
  if (cents === null || cents === undefined) return '';
  const abs = Math.abs(cents);
  const rem = abs % 100;
  return (cents < 0 ? '-' : '') + Math.floor(abs / 100) + (rem ? '.' + String(rem).padStart(2, '0') : '');
}

/** 80 -> "80%", 82.5 -> "82.5%", 66.6667 -> "66.7%" */
export function fmtPct(p) {
  if (p === null || p === undefined || !Number.isFinite(p)) return '—';
  const r = Math.round(p * 10) / 10;
  return (Number.isInteger(r) ? String(r) : r.toFixed(1)) + '%';
}

/** CSS class for a profit number */
export function gainClass(cents) {
  if (cents > 0) return 'gain';
  if (cents < 0) return 'loss';
  return 'flat';
}
