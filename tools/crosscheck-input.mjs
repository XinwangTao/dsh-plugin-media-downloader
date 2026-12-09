#!/usr/bin/env node
// crosscheck-input.mjs — the contract corpus × this repository's extractor.
//
//   node tools/crosscheck-input.mjs                 # every runnable implementation
//   node tools/crosscheck-input.mjs --json          # machine readable
//   node tools/crosscheck-input.mjs --impl package  # one implementation
//   node tools/crosscheck-input.mjs --informational # report only, always exit 0
//
// Why this gate exists *in addition to* `pnpm test`:
//
//   The unit tests assert what this repository's extractor does. This gate asks
//   the opposite question — does it still agree with the published contract
//   corpus, case by case, including the characters nobody thought to unit-test?
//   CONTRACT.md §11.2 defines input normalisation char by char, and the two
//   implementations that existed while this plugin was built (Node + Kotlin)
//   both looked reasonable and disagreed. Corpus-vs-implementation is the only
//   check that catches that class of drift.
//
// Exit codes (CI depends on the distinction — do not change the semantics):
//
//   0  every runnable implementation agrees with the corpus
//   1  DIVERGENCE: an implementation disagrees (a real bug — fix the code, or
//      change CONTRACT.md §11 first and regenerate the corpus)
//   2  LAYOUT/VENDORING ERROR: corpus missing, empty or unparseable
//
//   Exit 2 exists because a missing `fixtures/input` used to surface as exit 1,
//   which made CI report "the implementation violates the contract" when the
//   real problem was a file that never got vendored. Two different problems,
//   two different exit codes, two different fixes.

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);

/**
 * Implementations under test. `required: true` means "a missing file is an
 * ERROR, not a SKIP": both of these ship in this repository, so neither may
 * silently disappear.
 */
const IMPLS = [
  {
    id: 'package',
    kind: 'node',
    path: 'src/input.mjs',
    note: 'the shipped extractor (src/input.mjs) — the thing users actually run',
    required: true,
  },
  {
    id: 'contract-reference',
    kind: 'node',
    path: 'tools/probe/lib/input.mjs',
    note: 'the reference implementation of CONTRACT.md §11 (vendored, read-only)',
    required: true,
  },
];

const only = val('--impl');

/**
 * Structural assertion (CONTRACT.md §11.3 N3), independent of the corpus:
 * every character of `extracted_url` must be printable ASCII minus the
 * quote/bracket/backslash set. The corpus can only cover the characters someone
 * wrote down; a blacklist implementation passes any corpus that never mentions a
 * backtick, an emoji or a Cyrillic letter. This check does not look at the
 * corpus, so that failure mode cannot come back.
 */
const URL_BODY_EXCLUDED = new Set(['"', "'", '<', '>', '`', '\\']);
function charsetViolations(url) {
  const bad = new Set();
  for (const ch of String(url ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp < 0x21 || cp > 0x7e || URL_BODY_EXCLUDED.has(ch)) bad.add(ch);
  }
  return [...bad];
}

const dir = path.join(ROOT, 'fixtures/input');
if (!fs.existsSync(dir)) {
  console.error(`crosscheck: fixtures/input not found at ${dir}`);
  console.error('this is a vendoring/layout error, not an implementation divergence (exit 2, not 1).');
  process.exit(2);
}

let cases;
try {
  cases = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }));
} catch (err) {
  console.error(`crosscheck: cannot read the input corpus at ${dir}: ${err.message}`);
  console.error('this is a vendoring/layout error, not an implementation divergence (exit 2, not 1).');
  process.exit(2);
}

if (!cases.length) {
  console.error('crosscheck: no input cases under fixtures/input — nothing to cross-check (exit 2)');
  process.exit(2);
}

const results = [];
for (const impl of IMPLS.filter((i) => !only || i.id === only)) {
  const abs = path.join(ROOT, impl.path);
  if (!fs.existsSync(abs)) {
    results.push({ impl, status: impl.required ? 'missing-required' : 'unavailable', diffs: [] });
    continue;
  }
  if (impl.kind !== 'node') {
    results.push({ impl, status: 'not-runnable', diffs: [] });
    continue;
  }
  let mod;
  try {
    // Windows absolute paths must become file:// URLs, otherwise the ESM loader
    // reads `C:` as a protocol.
    const { pathToFileURL } = await import('node:url');
    mod = await import(pathToFileURL(abs).href);
  } catch (err) {
    results.push({ impl, status: 'import-failed', diffs: [], error: err.message });
    continue;
  }
  const extract = mod.extractFirstUrl ?? mod.firstUrl ?? mod.extract;
  if (typeof extract !== 'function') {
    results.push({ impl, status: 'no-entry-point', diffs: [], error: 'expected an exported extractFirstUrl(input)' });
    continue;
  }

  const diffs = [];
  for (const c of cases) {
    let got;
    try {
      const r = extract(c.input);
      got = {
        extracted_url: typeof r === 'string' ? r : (r?.extracted_url ?? r?.url ?? null),
        platform: typeof r === 'string' ? null : (r?.platform ?? null),
      };
    } catch (err) {
      got = { extracted_url: `<threw ${err.message}>`, platform: null };
    }
    const urlWrong = got.extracted_url !== c.expected_extracted_url;
    const badChars = typeof got.extracted_url === 'string' ? charsetViolations(got.extracted_url) : [];
    // An implementation may leave `platform` to its caller; compare only when it
    // returns one.
    const platformWrong = got.platform !== undefined && got.platform !== null && got.platform !== c.expected_platform;
    if (urlWrong || platformWrong || badChars.length) diffs.push({ case: c, got, urlWrong, platformWrong, badChars });
  }
  results.push({ impl, status: diffs.length ? 'diverged' : 'agrees', diffs });
}

// ---- report ----------------------------------------------------------------
if (has('--json')) {
  console.log(
    JSON.stringify({
      cases: cases.length,
      results: results.map((r) => ({
        impl: r.impl.id,
        status: r.status,
        diffs: r.diffs.map((d) => ({
          case: d.case.id,
          got: d.got,
          expected: { extracted_url: d.case.expected_extracted_url, platform: d.case.expected_platform },
        })),
      })),
    }, null, 2),
  );
} else {
  console.log(`fixtures/input: ${cases.length} cases\n`);
  for (const r of results) {
    const badge = {
      agrees: 'AGREE  ',
      diverged: 'DIVERGE',
      unavailable: 'SKIP   ',
      'not-runnable': 'SKIP   ',
      'import-failed': 'ERROR  ',
      'no-entry-point': 'ERROR  ',
      'missing-required': 'ERROR  ',
    }[r.status];
    console.log(`${badge} ${r.impl.id.padEnd(20)} ${r.status === 'agrees' ? `${cases.length}/${cases.length}` : ''} ${r.error ? `(${r.error})` : ''}`);
    console.log(`         ${r.impl.note}`);
    if (r.status === 'diverged') {
      for (const d of r.diffs) {
        console.log(`         ${d.case.id}:`);
        if (d.urlWrong) {
          console.log(`           extracted_url: got      ${JSON.stringify(d.got.extracted_url)}`);
          console.log(`                          expected ${JSON.stringify(d.case.expected_extracted_url)}`);
        }
        if (d.platformWrong) {
          console.log(`           platform:      got      ${JSON.stringify(d.got.platform)}`);
          console.log(`                          expected ${JSON.stringify(d.case.expected_platform)}`);
        }
        if (d.badChars?.length) {
          console.log(`           N3 charset violated: ${JSON.stringify(d.badChars.join(''))} — implementation is using a blacklist, not the ASCII whitelist`);
        }
      }
    }
    console.log('');
  }
}

const hard = results.filter((r) => ['diverged', 'import-failed', 'no-entry-point', 'missing-required'].includes(r.status));
if (has('--informational')) {
  console.log(hard.length ? `INFORMATIONAL: ${hard.length} implementation(s) diverge (exit 0, --informational)` : 'INFORMATIONAL: no divergence');
  process.exit(0);
}
if (hard.length) {
  console.log(`${hard.length} implementation(s) diverge from the contract corpus: ${hard.map((r) => r.impl.id).join(', ')}`);
  console.log('Fix the implementation, or change CONTRACT.md §11 first and regenerate the corpus. Never edit fixtures to match an implementation.');
  process.exit(1);
}
console.log('all runnable implementations agree with the contract corpus');
