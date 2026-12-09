// Photos the user takes, and reference-image lookup from real sources.
// Pokémon: TCGdex (primary), Pokémon TCG API (fallback).
// Sports/other: no keyless image database exists, so the user searches the web and pastes an image link.

import { guessPokemonQuery, guessCardNumber, guessCardTotal, normalize } from './ledger.js';

/**
 * Compare what the user typed with how the reference card was printed.
 * Returns warnings when the image could be a different version than theirs.
 */
export function parallelWarnings(candidate, cardName) {
  const name = normalize(cardName);
  const v = candidate.variants || [];
  const warnings = [];
  const saysFirst = /\b(1st|first)\b/.test(name);
  const saysReverse = /\breverse\b/.test(name);
  const saysShadowless = /\bshadowless\b/.test(name);
  if (v.includes('1st Edition') && !saysFirst) {
    warnings.push('This card was also printed as 1st Edition, and reference images sometimes show the 1st Edition stamp. Your card name doesn’t say 1st Edition — check the stamp before using this image.');
  }
  if (saysFirst && v.length && !v.includes('1st Edition')) {
    warnings.push('Your card name says 1st Edition, but this card isn’t listed with a 1st Edition printing. It may be a different set.');
  }
  if (saysReverse && v.length && !v.includes('Reverse holo')) {
    warnings.push('Your card name says reverse holo, but this card isn’t listed with a reverse holo printing.');
  }
  if (saysShadowless) {
    warnings.push('Shadowless isn’t tracked by the image source, so this image may show the unlimited (shadowed) version.');
  }
  const number = guessCardNumber(cardName);
  if (number && candidate.numberOnly && number.toLowerCase() !== candidate.numberOnly.toLowerCase()) {
    warnings.push(`Your card name says #${number}, but this card is #${candidate.numberOnly}.`);
  }
  const total = guessCardTotal(cardName);
  const cTotal = (candidate.number || '').split('/')[1];
  if (total && cTotal && number && candidate.numberOnly === number && total !== cTotal.replace(/^0+(?=\d)/, '')) {
    warnings.push(`Your card name says /${total}, but this set has ${cTotal} cards — it may be a reprint in a different set.`);
  }
  return warnings;
}

// ---- Photos ----------------------------------------------------------------

async function decode(blob) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch { /* fall through */ }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { resolve(img); setTimeout(() => URL.revokeObjectURL(url), 1000); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file could not be read as an image.')); };
    img.src = url;
  });
}

function scaleTo(src, maxEdge, quality) {
  const w = src.width, h = src.height;
  const k = Math.min(1, maxEdge / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * k)), ch = Math.max(1, Math.round(h * k));
  const canvas = document.createElement('canvas');
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, cw, ch);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not process the image.'))), 'image/jpeg', quality));
}

/** Resize a photo for storage: full (for the card page) + thumb (for lists). Never crops. */
export async function processPhoto(file) {
  const src = await decode(file);
  const full = await scaleTo(src, 1600, 0.86);
  const thumb = await scaleTo(src, 480, 0.8);
  if (src.close) src.close();
  return { full, thumb };
}

// ---- Lookup helpers --------------------------------------------------------------

function withTimeout(ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, done: () => clearTimeout(t) };
}

async function fetchJSON(url, opts = {}, timeoutMs = 9000) {
  const t = withTimeout(timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: t.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { t.done(); }
}

export function looksLikePokemon(name) {
  return /pok[eé]mon|\b(vmax|vstar|gx|ex|sir|tcg|base set|jungle|fossil|team rocket|neo|holo)\b/i.test(String(name || ''));
}

export function pokemonQueryFor(name) {
  return guessPokemonQuery(name).replace(/\b\d+\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function cleanName(s) {
  return String(s || '').replace(/[^\p{L}\p{N}\s'’.\-:&]/gu, ' ').replace(/\s+/g, ' ').trim();
}

const POCKET_SET = /^(A\d|B\d|P-A)/i;

function stripZeros(n) { return String(n || '').replace(/^0+(?=\w)/, ''); }

// ---- TCGdex (GraphQL: one request returns set, rarity and variants) ----------------

async function tcgdexSearch(name) {
  const q = cleanName(name);
  if (!q) return [];
  const query = `{ cards(filters:{name:${JSON.stringify(q)}}, pagination:{page:1, itemsPerPage:80}) { id localId name image rarity set { id name cardCount { official } } variants { normal reverse holo firstEdition } } }`;
  const data = await fetchJSON('https://api.tcgdex.net/v2/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const cards = (data && data.data && data.data.cards) || [];
  return cards
    .filter((c) => c.image && !(c.set && POCKET_SET.test(c.set.id)) && !/\/tcgp\//.test(c.image))
    .map((c) => {
      const variants = c.variants ? Object.entries(c.variants).filter(([, v]) => v).map(([k]) => VARIANT_LABEL[k] || k) : [];
      const total = c.set && c.set.cardCount && c.set.cardCount.official;
      return {
        key: 'tcgdex:' + c.id,
        source: 'TCGdex',
        name: c.name,
        setName: c.set ? c.set.name : '',
        number: stripZeros(c.localId) + (total ? '/' + total : ''),
        numberOnly: stripZeros(c.localId),
        rarity: c.rarity || '',
        variants,
        thumbUrl: c.image + '/low.webp',
        fullUrl: c.image + '/high.webp',
      };
    });
}
const VARIANT_LABEL = { normal: 'Normal', reverse: 'Reverse holo', holo: 'Holo', firstEdition: '1st Edition' };

// ---- Pokémon TCG API (fallback; often slow or failing) ------------------------------

async function ptcgSearch(name) {
  const q = cleanName(name).replace(/"/g, '');
  if (!q) return [];
  const url = 'https://api.pokemontcg.io/v2/cards?q=' + encodeURIComponent(`name:"${q}"`) +
    '&orderBy=-set.releaseDate&page=1&pageSize=60&select=id,name,number,rarity,set,images';
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const data = await fetchJSON(url, {}, 8000);
      return (data.data || []).filter((c) => c.images && c.images.small).map((c) => ({
        key: 'ptcg:' + c.id,
        source: 'Pokémon TCG API',
        name: c.name,
        setName: c.set ? c.set.name : '',
        number: stripZeros(c.number) + (c.set && c.set.printedTotal ? '/' + c.set.printedTotal : ''),
        numberOnly: stripZeros(c.number),
        rarity: c.rarity || '',
        variants: [],
        thumbUrl: c.images.small,
        fullUrl: c.images.large || c.images.small,
      }));
    } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 400 * (i + 1))); }
  }
  throw lastErr || new Error('Lookup failed');
}

/**
 * Search Pokémon reference images. Tries the full query, then drops leading words
 * (often set names like "Evolving Skies") until something matches.
 * Results matching the card number / set words in the card name are ranked first.
 */
export async function searchPokemon(query, cardName) {
  if (!navigator.onLine) throw new OfflineError();
  const words = cleanName(query).split(' ').filter(Boolean);
  const attempts = [];
  for (let i = 0; i < words.length && attempts.length < 4; i++) attempts.push(words.slice(i).join(' '));
  let results = [];
  let usedQuery = '';
  let tcgdexFailed = false;
  for (const q of attempts) {
    try {
      results = await tcgdexSearch(q);
    } catch (e) {
      tcgdexFailed = true;
      break;
    }
    if (results.length) { usedQuery = q; break; }
  }
  if (!results.length) {
    for (const q of attempts.slice(0, tcgdexFailed ? 3 : 1)) {
      try { results = await ptcgSearch(q); } catch (e) { if (tcgdexFailed) throw new Error('Image sources are not responding right now. Try again in a moment.'); }
      if (results.length) { usedQuery = q; break; }
    }
  }
  const number = guessCardNumber(cardName || query);
  const total = guessCardTotal(cardName || query);
  const nameNorm = normalize(cardName || query);
  const scored = results.map((r, i) => {
    let score = 0;
    if (number && r.numberOnly && r.numberOnly.toLowerCase() === number.toLowerCase()) {
      score += 20;
      const rTotal = (r.number.split('/')[1] || '').replace(/^0+(?=\d)/, '');
      if (total && rTotal === total) score += 12;
    }
    const setWords = normalize(r.setName).split(' ').filter((w) => w.length > 2 && !['and', 'the'].includes(w));
    if (setWords.length && setWords.every((w) => nameNorm.includes(w))) score += 8;
    else score += setWords.filter((w) => nameNorm.includes(w)).length;
    if (normalize(r.name) === normalize(usedQuery)) score += 1;
    return { r, score, i };
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return { results: scored.map((s) => ({ ...s.r, strong: s.score >= 20 })), usedQuery };
}

export class OfflineError extends Error {
  constructor() { super('Image lookup needs a connection. Your deal saves fine without it.'); this.name = 'OfflineError'; }
}

// ---- Downloading a chosen image ----------------------------------------------------

/** Try to download an image as a Blob so it shows offline. Returns null if the host won't allow it. */
export async function fetchImageBlob(url) {
  try {
    const t = withTimeout(12000);
    const r = await fetch(url, { mode: 'cors', signal: t.signal, referrerPolicy: 'no-referrer' });
    t.done();
    if (!r.ok) return null;
    const blob = await r.blob();
    if (!/^image\//.test(blob.type) && blob.size < 200) return null;
    return blob.type ? blob : new Blob([blob], { type: 'image/jpeg' });
  } catch { return null; }
}

/** Make a small JPEG thumb from an image blob (no cropping). */
export async function thumbFromBlob(blob) {
  try {
    const src = await decode(blob);
    const thumb = await scaleTo(src, 480, 0.8);
    if (src.close) src.close();
    return thumb;
  } catch { return null; }
}

/** Shrink an image for upload (longest edge ≤ maxEdge, JPEG). Returns the original if it can't be decoded. */
export async function shrinkForUpload(blob, maxEdge = 1200, quality = 0.82) {
  try {
    const src = await decode(blob);
    if (Math.max(src.width, src.height) <= maxEdge && blob.type === 'image/jpeg' && blob.size < 600 * 1024) {
      if (src.close) src.close();
      return blob;
    }
    const out = await scaleTo(src, maxEdge, quality);
    if (src.close) src.close();
    return out;
  } catch { return blob; }
}

/** Check that a URL loads as an image in an <img> (works even without CORS). */
export function probeImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    const t = setTimeout(() => resolve(null), 12000);
    img.onload = () => { clearTimeout(t); resolve({ width: img.naturalWidth, height: img.naturalHeight }); };
    img.onerror = () => { clearTimeout(t); resolve(null); };
    img.src = url;
  });
}

export function webSearchLinks(name) {
  const q = String(name || '').trim();
  return {
    google: 'https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(q),
    ebay: 'https://www.ebay.com/sch/i.html?_nkw=' + encodeURIComponent(q) + '&LH_Sold=1&LH_Complete=1',
  };
}

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}
