// Input normalisation: the shipped extractor × the published contract corpus.
//
// Everything here is offline. The extractor is a pure function over a string, so
// a test can never accidentally spend a provider request.
//
// Two implementations run the same corpus:
//   src/input.mjs            — what users actually execute
//   tools/probe/lib/input.mjs — the reference implementation of CONTRACT.md §11
// If they disagree, the corpus is the arbiter, never the code.

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { extractFirstUrl } from '../src/input.mjs';
import * as reference from '../tools/probe/lib/input.mjs';
import { detectPlatform } from '../tools/probe/lib/derive.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CORPUS = path.join(ROOT, 'fixtures/input');

/**
 * The shipped extractor returns `{raw, url, extraction, reason}` — it does not
 * decide the platform (that is the provider chain's job, and it must look at the
 * same URL, §11.3 N2). The reference implementation returns `{raw, extracted_url,
 * platform, reason}`. Normalise both to one shape so the corpus comparison is
 * about the URL, not about a field name.
 */
function extractWith(impl, input) {
  const got = impl(input);
  const url = got.url ?? got.extracted_url ?? null;
  // No URL means no platform: the corpus records `null` (not "unknown") for a
  // failed extraction, because "unknown" is a *platform decision*, not a parse.
  const platform = got.platform ?? (url == null ? null : detectPlatform(url));
  return { raw: got.raw, url, platform, extraction: got.extraction ?? null, reason: got.reason };
}

// CONTRACT.md §11.3 N3: an extracted URL is printable ASCII minus this set.
const URL_BODY_EXCLUDED = new Set(['"', "'", '<', '>', '`', '\\']);
function charsetViolations(url) {
  const bad = [];
  for (const ch of String(url ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp < 0x21 || cp > 0x7e || URL_BODY_EXCLUDED.has(ch)) bad.push(ch);
  }
  return bad;
}

const files = fs.existsSync(CORPUS) ? fs.readdirSync(CORPUS).filter((f) => f.endsWith('.json')).sort() : [];
const cases = files.map((file) => ({ file, ...JSON.parse(fs.readFileSync(path.join(CORPUS, file), 'utf8')) }));

describe('contract corpus', () => {
  it('is vendored, non-empty and structurally complete', () => {
    // Guard against a green run over an empty directory: "0 cases, 0 failures"
    // is the classic false green.
    expect(files.length).toBeGreaterThan(0);
    const seen = new Set();
    for (const c of cases) {
      expect(typeof c.input, c.file).toBe('string');
      expect(Object.hasOwn(c, 'expected_extracted_url'), c.file).toBe(true);
      expect(c.expected_extracted_url === null || typeof c.expected_extracted_url === 'string', c.file).toBe(true);
      expect(['x', 'douyin', 'tiktok', 'unknown', null], c.file).toContain(c.expected_platform);
      expect(seen.has(c.id), `${c.file}: duplicate id ${c.id}`).toBe(false);
      seen.add(c.id);
    }
  });

  it('every case is unique and traceable to a provenance note', () => {
    for (const c of cases) {
      expect(['captured', 'synthetic'], c.file).toContain(c.provenance);
      expect(typeof c.provenance_note, c.file).toBe('string');
      expect(c.provenance_note.length, c.file).toBeGreaterThan(10);
    }
  });

  for (const c of cases) {
    it(`${c.id}: shipped extractor agrees with the corpus`, () => {
      const got = extractWith(extractFirstUrl, c.input);
      expect(got.url, `${c.file} (${c.category})`).toBe(c.expected_extracted_url);
      expect(got.platform, `${c.file} platform`).toBe(c.expected_platform);
      expect(charsetViolations(got.url), `${c.file} N3 charset`).toEqual([]);
      // `raw` is echoed byte-for-byte: it is what error details show the user.
      expect(got.raw).toBe(c.input);
    });

    it(`${c.id}: reference implementation agrees with the corpus`, () => {
      const got = extractWith(reference.extractFirstUrl, c.input);
      expect(got.url, `${c.file} (reference)`).toBe(c.expected_extracted_url);
      expect(charsetViolations(got.url), `${c.file} N3 charset (reference)`).toEqual([]);
    });
  }
});

describe('share-sheet paste (the real user path)', () => {
  it('extracts the link out of a pasted Douyin share blob', () => {
    const blob =
      '5.89 复制打开抖音，看看【The wang的作品】大肥鱼AI助力，一张图就能画PCB✨ 我用大肥鱼A... https://v.douyin.com/wbFtQ58c5NI/ :6pm 05/26 Q@K.Ji kcN:/';
    const got = extractWith(extractFirstUrl, blob);
    expect(got.url).toBe('https://v.douyin.com/wbFtQ58c5NI/');
    expect(got.platform).toBe('douyin');
    expect(got.extraction).toBe('embedded');
    expect(got.raw).toBe(blob);
  });

  it('returns null for text with no link (and says why)', () => {
    const got = extractWith(extractFirstUrl, '这个视频太好看了，帮我下载一下');
    expect(got.url).toBeNull();
    expect(got.platform).toBeNull();
    expect(got.reason).toMatch(/no http\(s\)/);
  });

  it('strips sentence punctuation but keeps the trailing slash', () => {
    expect(extractWith(extractFirstUrl, '看这个 https://v.douyin.com/abc/ 转').url).toBe('https://v.douyin.com/abc/');
    expect(extractWith(extractFirstUrl, 'see https://x.com/a/status/1.').url).toBe('https://x.com/a/status/1');
  });

  it('treats non-ASCII characters as terminators rather than URL body', () => {
    expect(extractWith(extractFirstUrl, 'https://x.com/a`后面的话').url).toBe('https://x.com/a');
    expect(extractWith(extractFirstUrl, 'https://x.com/a。').url).toBe('https://x.com/a');
  });

  it('decodes URL-context entities exactly once and never guesses unknown ones', () => {
    // `&amp;amp;` -> `&amp;` (single layer), `&amp;` -> `&`.
    expect(extractWith(extractFirstUrl, 'https://x.com/a?b=1&amp;c=2').url).toBe('https://x.com/a?b=1&c=2');
    expect(extractWith(extractFirstUrl, 'https://x.com/a?b=1&amp;amp;c=2').url).toBe('https://x.com/a?b=1&amp;c=2');
    // `&copy;` is a literal here; decoding it would silently rewrite the link.
    expect(extractWith(extractFirstUrl, 'https://x.com/a?t=&copy;x').url).toBe('https://x.com/a?t=&copy;x');
  });

  it('does not treat a bare scheme as a link', () => {
    expect(extractWith(extractFirstUrl, 'https://').url).toBeNull();
    expect(extractWith(extractFirstUrl, '').url).toBeNull();
    expect(extractWith(extractFirstUrl, null).url).toBeNull();
  });
});
