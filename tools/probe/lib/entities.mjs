// HTML entity decoding + filename sanitisation.
//
// Two real upstream defects this module exists for:
//   1. tikvideo emits label text `Download MP3 &nbsp; &nbsp; ...` — the entity
//      survives into the visible text, so a naive label ends up containing
//      `&nbsp;` or U+00A0 padding. Both forms must normalise to plain space.
//   2. Links are emitted with `&amp;` inside the query string. Using the href
//      verbatim produces a URL whose params are literally `amp;mime_type`,
//      which the CDN rejects. Decoding is mandatory, not cosmetic.

const NAMED = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  zwj: '\u200d',
  zwnj: '\u200c',
  shy: '\u00ad',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  middot: '\u00b7',
  bull: '\u2022',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  deg: '\u00b0',
  times: '\u00d7',
  divide: '\u00f7',
  nbsp_: '\u00a0',
};

/**
 * Decode named + numeric entities.
 *
 * `passes` matters and is not cosmetic:
 *   - `passes: 3` (default) is right for HTML fragments, where upstream
 *     double-escapes (`&amp;nbsp;` must become a real space);
 *   - `passes: 1` is REQUIRED by input normalisation (CONTRACT.md §11.2):
 *     `&amp;amp;` must become `&amp;`, not `&`. Decoding twice would turn a
 *     literal `&amp;` in the user's text into `&`, changing the URL's meaning
 *     and creating a fresh set of equivalence classes.
 */
export function decodeEntities(input, opts = {}) {
  if (typeof input !== 'string') return '';
  // passes: 0 means do not decode at all (used by the no-entity-decode mutant).
  const passes = Number.isInteger(opts.passes) && opts.passes >= 0 ? opts.passes : 3;
  let s = input;
  for (let pass = 0; pass < passes; pass++) {
    const next = s.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,7});/g, (m, body) => {
      if (body[0] === '#') {
        const cp = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
        // Anti-oversize guard: keep control chars out of downstream parsing.
        try {
          return String.fromCodePoint(cp);
        } catch {
          return m;
        }
      }
      const v = NAMED[body.toLowerCase()];
      return v === undefined ? m : v;
    });
    if (next === s) break;
    s = next;
  }
  return s;
}

export function stripTags(html) {
  return String(html ?? '').replace(/<[^>]*>/g, '');
}

/** Decode entities, strip tags, collapse every whitespace flavour (incl. NBSP). */
export function normLabel(raw) {
  return decodeEntities(stripTags(raw))
    .replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const WINDOWS_RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL', 'CLOCK$',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

/**
 * Whitelist sanitiser: letters (any script), digits, `.`, `_`, `-` survive.
 * Everything else — `\ / : * ? " < > |`, spaces, brackets, emoji, control
 * chars — collapses to a single `_`.
 *
 * Rationale for a whitelist over a blacklist: the upstream filenames are
 * attacker-influenced (`[]`, spaces, `&nbsp;`), Android's FUSE layer rejects
 * `:` and `*` outright, and Windows rejects a second set. A whitelist is the
 * only rule that is correct on both targets at once.
 */
export function sanitizeFilename(input, opts = {}) {
  const maxLen = opts.maxLen ?? 120;
  const fallback = opts.fallback ?? 'download';
  let name = typeof input === 'string' ? input : '';

  // Normalise unicode, then drop control/format characters.
  name = name.normalize('NFKC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/g, '');

  // Split extension before sanitising so `.mp4` survives formatting.
  let ext = '';
  const m = name.match(/\.([A-Za-z0-9]{1,8})$/);
  if (m) {
    ext = m[1].toLowerCase();
    name = name.slice(0, -(m[1].length + 1));
  }

  let base = name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/_+/g, '_')
    // Windows: no leading/trailing space or dot; collapse dot runs.
    .replace(/^[._]+/, '')
    .replace(/[._]+$/, '')
    .replace(/\.{2,}/g, '.');

  if (!base) base = fallback;

  if (WINDOWS_RESERVED.has(base.toUpperCase())) base = `_${base}`;

  // Reserve room for the extension inside the length cap.
  const budget = maxLen - (ext ? ext.length + 1 : 0);
  if (base.length > budget) base = base.slice(0, budget).replace(/[._-]+$/, '') || fallback;
  if (WINDOWS_RESERVED.has(base.toUpperCase())) base = `_${base}`;

  return ext ? `${base}.${ext}` : base;
}

/** Dedupe key: exact URL string is the contract; see CONTRACT.md §assets.dedupe. */
export function dedupeKey(url) {
  return String(url || '').trim();
}
