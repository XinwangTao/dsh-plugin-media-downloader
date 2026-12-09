// Input normalisation: a paste is not a URL.
//
// The user-facing path that broke: a Douyin share blob from the share sheet,
//
//   5.89 复制打开抖音，看看【…】… https://v.douyin.com/wbFtQ58c5NI/ :6pm 05/26 …
//
// was rejected by a pre-flight that anchored `^https?://` at the start of the
// string, so it never reached a provider (0 requests, INVALID_URL). The fix is a
// pure function, not a looser check: extract the first http(s) URL, then keep the
// existing strict validation on that candidate. Loosening the pre-flight instead
// would let arbitrary Chinese text through to a third-party site.
//
// Deliberately narrow:
//   * only http/https — `ftp:`, `magnet:`, bare hostnames and scheme-less
//     `v.douyin.com/xyz` stay invalid (no third party is contacted for them);
//   * no guessing of a host, no "repair", no search;
//   * the extracted candidate must still parse as a URL with a host.
//
// The pattern matches the Android side's `ResponseText.firstUrl` so both shells
// extract the same span from the same paste.

/**
 * The URL body: printable ASCII, minus the characters that only ever *wrap* a
 * URL in prose (quotes, angle brackets, a backtick from a Markdown code span, a
 * Windows path separator).
 *
 * A whitelist, not a blacklist of "characters that look like Chinese". The
 * earlier version enumerated CJK ranges and therefore swallowed emoji (U+1F600)
 * and Cyrillic (U+0430), sending them to the provider as if they were part of the
 * URL. Any character-observer list needs a new range every time, and the gap is
 * always silent; with a whitelist every non-ASCII character terminates by
 * construction, so there is nothing left to maintain.
 *
 * The Kotlin twin cannot share this regex syntax, but it can share the *rule*:
 * accept U+0021..U+007E except `" ' < > \` \`, stop at anything else.
 */
const URL_BODY = /https?:\/\/[\u0021-\u007e]+/i;

/** The scheme, un-anchored so `search()` can find the first occurrence anywhere. */
const SCHEME = /https?:\/\//i;

/**
 * ASCII whitelist minus the wrapping delimiters — the per-character rule N3.
 *
 * @param {string} ch
 * @returns {boolean}
 */
function isUrlBodyChar(ch) {
  const code = ch.codePointAt(0) ?? 0;
  if (code < 0x21 || code > 0x7e) return false;
  return !URL_EXCLUDED.has(ch);
}

/** Inside the ASCII whitelist but still delimiters: truncate at the first one. */
const URL_EXCLUDED = new Set(['"', "'", '<', '>', '`', '\\']);

/**
 * @param {string} text
 * @returns {string}
 */
function truncateAtExcluded(text) {
  for (let i = 0; i < text.length; i += 1) {
    // `text[i]` is typed as possibly undefined under noUncheckedIndexedAccess;
    // inside the loop bound it cannot be, so the assertion is sound.
    if (URL_EXCLUDED.has(/** @type {string} */ (text[i]))) return text.slice(0, i);
  }
  return text;
}

/**
 * Trailing punctuation to drop. A paste often ends a sentence right after the
 * link (`…/video.` , `…/video。`), and a trailing dot is a *different* resource.
 * Non-ASCII never reaches this step any more — the whitelist already stopped the
 * match before it — so only ASCII remains here, and `>` `"` `'` cannot appear at
 * all because they are excluded delimiters.
 *
 * `/` is deliberately absent: `https://v.douyin.com/wbFtQ58c5NI/` is a complete
 * URL, and stripping the slash changes the resource. A test pins this.
 */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}\]]+$/;

/**
 * HTML entities that survive a copy from a rendered page or a share sheet.
 *
 * `&amp;` MUST decode to `&`, not to a space: `?a=1&amp;b=2` is one resource and
 * `?a=1&amp;b=2` taken literally is another (the parameter name becomes `amp;b`).
 * A silently different resource is worse than a failure, so this is decoding,
 * not sanitising.
 *
 * Exactly one level is decoded — a single `replace` pass never rescans its own
 * output, so `&amp;amp;` becomes `&amp;` and stays there. Decoding repeatedly
 * would create new equivalences between inputs that the user wrote differently.
 */
const HTML_ENTITY = /&(?:(amp|nbsp)|#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6}));/g;

/**
 * @param {string} match
 * @param {string|undefined} named
 * @param {string|undefined} decimal
 * @param {string|undefined} hex
 * @returns {string}
 */
function decodeEntity(match, named, decimal, hex) {
  if (named !== undefined) {
    const key = named.toLowerCase();
    if (key === 'amp') return '&';
    if (key === 'nbsp') return ' ';
    return match;
  }
  const codePoint = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(/** @type {string} */ (hex), 16);
  if (codePoint === 38) return '&'; // &#38; / &#x26;
  if (codePoint === 160) return ' '; // &#160; / &#xa0;
  return match; // any other entity is left alone on purpose
}

/**
 * One decoding pass over the whole input.
 *
 * @param {string} text
 * @returns {string}
 */
function decodeHtmlEntities(text) {
  return text.replace(HTML_ENTITY, decodeEntity);
}

/**
 * Pasted text carries zero-width characters that no `\s` class catches:
 * U+200B ZWSP, U+200C/D ZWNJ/ZWJ, U+200E/F marks, U+2060 word joiner, U+FEFF BOM.
 * They are replaced with a space rather than deleted: deleting would glue the URL
 * to the prose after it (`…/abc` + `tail` → `…/abctail`), which is worse than
 * ending the URL there. (They would terminate the match anyway — none of them is
 * in the ASCII whitelist — but folding them to a space keeps the intent explicit
 * and makes the `direct` vs `embedded` comparison below behave.)
 */
const ZERO_WIDTH = /[\u200b-\u200f\u2060\ufeff]+/g;

/**
 * @param {unknown} input model/tool/CLI supplied value
 * @returns {{raw: string, url: string|null, extraction: 'direct'|'embedded'|'none', reason: string|null}}
 *          `raw` is always the untouched input so callers can echo it back.
 */
export function extractFirstUrl(input) {
  const raw = typeof input === 'string' ? input : '';
  if (raw.trim() === '') {
    return { raw, url: null, extraction: 'none', reason: 'input is empty' };
  }

  // Order matters and is fixed by CONTRACT §11.2:
  //   ① entity decode (one level) → ② first scheme, no backtracking → ③ ASCII body
  //   → ④ excluded-char truncation → ⑤ trailing punctuation strip → ⑥ accept check.
  // Decoding and folding happen on a COPY: `details.input_raw` must stay
  // byte-identical to what the user pasted, entity text included.
  const normalised = decodeHtmlEntities(raw).replace(ZERO_WIDTH, ' ');

  // ② "Take the first scheme" is deterministic and finite: scan once, and never
  // continue past a candidate that fails. `https:// https://x.com/a` therefore
  // yields null, not the second link (CONTRACT §11.2 known limitation #3, corpus
  // case 38). A global regex would silently implement the backtracking the
  // contract rejects — the regex engine resumes scanning where the match failed.
  const schemeIndex = normalised.search(SCHEME);
  if (schemeIndex < 0) {
    return { raw, url: null, extraction: 'none', reason: 'no http(s) url in the input' };
  }
  const schemeText = /** @type {RegExpExecArray} */ (SCHEME.exec(normalised.slice(schemeIndex)))[0];

  // ③ the body is the run of whitelisted ASCII characters that starts right
  // after the scheme. Anything else — a space, CJK, an emoji, a zero-width mark —
  // terminates by construction. An empty body is a failure, not a reason to look
  // for another scheme.
  const bodyStart = schemeIndex + schemeText.length;
  let bodyEnd = bodyStart;
  while (bodyEnd < normalised.length && isUrlBodyChar(/** @type {string} */ (normalised[bodyEnd]))) bodyEnd += 1;
  if (bodyEnd === bodyStart) {
    return { raw, url: null, extraction: 'none', reason: 'the first scheme has an empty URL body (no backtracking scan)' };
  }

  // ④⑤ wrap-then-tidy. `(` is deliberately NOT stripped (CONTRACT §11.2 table A).
  const candidate = truncateAtExcluded(normalised.slice(schemeIndex, bodyEnd)).replace(TRAILING_PUNCTUATION, '');

  // ⑥ accept: parseable, http(s), non-empty host. Deliberately no "host must
  // contain a dot": `https://localhost:8080/x` and `https://intranet/api` are
  // extracted and then judged by the provider chain (§11.2 step 5, §11.4).
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { raw, url: null, extraction: 'none', reason: 'the matched text is not a parseable url' };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.host === '') {
    return { raw, url: null, extraction: 'none', reason: `unsupported scheme or empty host: ${parsed.protocol}` };
  }

  // 'direct' means the caller already handed us exactly the URL (after trimming
  // surrounding whitespace); 'embedded' means it was carved out of prose — the
  // distinction is reported so a user can see what was actually followed.
  const trimmed = raw.trim();
  return {
    raw,
    url: candidate,
    extraction: trimmed === candidate ? 'direct' : 'embedded',
    reason: null,
  };
}

/** The three fields both the success value and the error envelope carry. */
/**
 * @param {{raw: string, url: string|null, extraction: string, reason: string|null}} extracted
 * @returns {{input_raw: string, extracted_url: string|null, extraction: string}}
 */
export function describeInput(extracted) {
  return {
    input_raw: extracted.raw,
    extracted_url: extracted.url,
    extraction: extracted.extraction,
  };
}
