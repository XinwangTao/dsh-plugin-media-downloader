#!/usr/bin/env node
// selftest.mjs — mutation testing for the fixture gate.
//
// A validator that passes everything is indistinguishable from one that checks
// nothing. This script deliberately corrupts copies of the positive fixtures in
// the exact ways the contract exists to prevent, and asserts that validate.mjs
// rejects each one with the expected message.
//
//   node tools/probe/selftest.mjs           # all mutations must be caught
//
// Exit 0 = every planted defect was caught.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const OUT = path.join(ROOT, 'tools', 'probe', '.cache', 'selftest');
const VALIDATOR = path.join(ROOT, 'tools/probe/validate.mjs');

const clone = (v) => JSON.parse(JSON.stringify(v));
const bDouyin = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/positive/b_douyin.json'), 'utf8'));
const aX = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/positive/a_x.json'), 'utf8'));
const negInvalid = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/negative/neg_001_invalid_url.json'), 'utf8'));
const syntheticP2 = () =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/positive/c_p2_provider_metadata.synthetic.json'), 'utf8'));

/** Each case: a name, a mutation, and the substring that must appear in the failure output. */
const CASES = [
  {
    name: 'quality-inflated-past-measurement',
    fixture: 'b_douyin',
    expect: 'measures.quality',
    mutate(d) {
      d.assets[0].quality = 999; // measured 720
    },
  },
  {
    name: 'quality-taken-from-hd-label',
    fixture: 'b_douyin',
    expect: 'min(',
    mutate(d) {
      const hd = d.assets.find((a) => a.is_hd_hint);
      hd.quality = 1080; // the label lies; measurement says 576
      hd.quality_source = 'measured';
    },
  },
  {
    name: 'entity-residue-in-label',
    fixture: 'b_douyin',
    expect: 'entity residue',
    mutate(d) {
      d.assets[2].label = 'Download MP3 &nbsp;';
      d.assets[2].labels[0] = 'Download MP3 &nbsp;';
    },
  },
  {
    name: 'windows-reserved-filename',
    fixture: 'b_douyin',
    expect: 'reserved',
    mutate(d) {
      d.assets[0].suggested_filename = 'CON.mp4';
    },
  },
  {
    name: 'path-separator-in-filename',
    fixture: 'b_douyin',
    expect: 'pattern mismatch',
    mutate(d) {
      d.assets[0].suggested_filename = '../../etc/passwd.mp4';
    },
  },
  {
    name: 'hd-contradiction-warning-removed',
    fixture: 'b_douyin',
    expect: 'HD_HINT_CONTRADICTED',
    mutate(d) {
      d.warnings = d.warnings.filter((w) => w.code !== 'HD_HINT_CONTRADICTED');
    },
  },
  {
    name: 'duplicate-asset-not-deduped',
    fixture: 'b_douyin',
    expect: 'deduped by origin',
    mutate(d) {
      const dup = clone(d.assets[0]);
      dup.label = 'Download MP4 [2]';
      dup.labels = ['Download MP4 [2]'];
      d.assets.push(dup);
      d.assets_stats.assets_distinct = d.assets.length;
    },
  },
  {
    name: 'ttl-must-be-3600',
    fixture: 'b_douyin',
    expect: '3600',
    mutate(d) {
      d.ttl_s = 60;
      for (const a of d.assets) if (a.ttl_s != null) a.ttl_s = 60;
    },
  },
  {
    name: 'bytes-without-verification',
    fixture: 'b_douyin',
    expect: 'bytes must be null',
    mutate(d) {
      d.assets[1].verified = null;
    },
  },
  {
    name: 'expiry-not-earliest-asset',
    fixture: 'a_x',
    expect: 'earliest asset expiry',
    mutate(d) {
      d.expires_at = '2027-01-01T00:00:00Z';
    },
  },
  {
    name: 'platform-mismatch',
    fixture: 'a_x',
    expect: 'platform',
    mutate(d) {
      d.platform = 'tiktok';
    },
  },
  {
    name: 'missing-required-field',
    fixture: 'a_x',
    expect: 'missing required property "title"',
    mutate(d) {
      delete d.title;
    },
  },
  {
    name: 'replay-drift-detected',
    fixture: 'a_x',
    expect: 'fixture=',
    mutate(d) {
      d.title = 'a completely different caption';
    },
  },
  {
    name: 'error-retryable-lie',
    fixture: 'neg_invalid',
    expect: 'retryable',
    mutate(d) {
      d.error.retryable = true;
    },
  },

  // --- provider-metadata tier (CONTRACT.md §4.1) -----------------------------
  // The defect this task existed to kill: P2/P3 declare a frame geometry, the
  // schema had no tier for it, so implementations reported "derived-url" and the
  // claim inherited the credibility of a URL-derived fact. These mutations pin
  // every way that lie could come back.
  {
    name: 'provider-metadata-laundered-as-measured',
    fixture: 'synthetic_p2',
    expect: 'requires measures',
    mutate(d) {
      const a = d.assets[0];
      a.quality_source = 'measured';
      // measures stays null: nothing was ever probed.
    },
  },
  {
    name: 'provider-metadata-laundered-as-derived-url',
    fixture: 'synthetic_p2',
    expect: 'derived-url requires a WxH segment',
    mutate(d) {
      d.assets[0].quality_source = 'derived-url';
    },
  },
  {
    name: 'provider-metadata-warning-removed',
    fixture: 'synthetic_p2',
    expect: 'QUALITY_FROM_PROVIDER_METADATA',
    mutate(d) {
      d.warnings = d.warnings.filter((w) => w.code !== 'QUALITY_FROM_PROVIDER_METADATA');
    },
  },
  {
    name: 'provider-metadata-given-url-geometry-downgrade',
    fixture: 'synthetic_p2',
    expect: 'derived-url is mandatory',
    mutate(d) {
      // URL now carries 1280x720, so tier 2 is available; staying on tier 3 is a downgrade.
      const a = d.assets[0];
      a.source_url = 'https://video.twimg.com/amplify_video/2128998860131299328/vid/avc1/1280x720/kY3Zzvhg3huy9D-y.mp4?tag=29';
      a.url = a.source_url;
    },
  },
  {
    name: 'synthetic-fixture-claims-measurements',
    fixture: 'synthetic_p2',
    expect: 'must not claim measurements',
    mutate(d) {
      d.assets[0].measures = {
        width: 1280,
        height: 720,
        quality: 720,
        video_codec: 'h264',
        audio_codec: 'aac',
        container: 'mov,mp4,m4a,3gp,3g2,mj2',
        duration_s: 25,
        bit_rate: 524431,
        has_audio: true,
      };
    },
  },
  {
    name: 'input-raw-contradicts-source-url',
    fixture: 'a_x',
    expect: '§11 says input_raw extracts to',
    mutate(d) {
      // 声称用户粘的是抖音分享原文，却把 X 的链接填进 source_url。
      d.input_raw = '5.89 复制打开抖音 https://v.douyin.com/wbFtQ58c5NI/ 结束';
      d.source_url = 'https://x.com/0xKapri/status/2128999229636891005';
      d.platform = 'x';
    },
  },
  {
    name: 'synthetic-fixture-without-provenance',
    fixture: 'synthetic_p2',
    expect: 'provenance',
    mutate(d) {
      delete d.provenance;
    },
  },
];

const sources = { b_douyin: bDouyin, a_x: aX, neg_invalid: negInvalid, synthetic_p2: syntheticP2 };

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

let caught = 0;
const missed = [];

for (const c of CASES) {
  const doc = sources[c.fixture]();
  c.mutate(doc);
  const file = path.join(OUT, `${c.name}.json`);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', 'utf8');

  const r = spawnSync(process.execPath, [VALIDATOR, file, '--no-log', '--no-selfcheck'], { encoding: 'utf8' });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const rejected = r.status === 1;
  const explains = out.includes(c.expect);
  const ok = rejected && explains;
  if (ok) caught++;
  else missed.push({ name: c.name, rejected, explains, expect: c.expect, tail: out.split('\n').filter(Boolean).slice(-6).join(' | ') });
  console.log(`${ok ? 'caught ' : 'MISSED '} ${c.name}${ok ? '' : `  (exit=${r.status}, expected substring ${JSON.stringify(c.expect)})`}`);
}

console.log(`\n${caught}/${CASES.length} planted defects caught`);
if (missed.length) {
  console.log('\nMissed cases:');
  for (const m of missed) console.log(`  ${m.name}: ${m.tail}`);
}

// ---- input normalisation: prove the corpus has teeth ----------------------
// A corpus that only demonstrates correct behaviour is decoration. Each mutant
// below is a plausible way to write the extractor wrong — including the ones the
// two shells actually shipped — and the corpus must reject every one of them.
// This is mutation testing on the *fixture set*: it answers "would these cases
// have caught the share-blob bug?" instead of assuming it.
const { MUTANTS } = await import('./lib/input-mutants.mjs');
const inputDir = path.join(ROOT, 'fixtures/input');
const inputCases = fs.existsSync(inputDir)
  ? fs
      .readdirSync(inputDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => JSON.parse(fs.readFileSync(path.join(inputDir, f), 'utf8')))
  : [];

let mutantsCaught = 0;
const missedMutants = [];
console.log('');
for (const [name, extract] of Object.entries(MUTANTS)) {
  const caughtBy = [];
  for (const [i, c] of inputCases.entries()) {
    let got;
    try {
      got = extract(c.input);
    } catch (err) {
      got = { extracted_url: `<threw ${err.message}>`, platform: null };
    }
    if (got.extracted_url !== c.expected_extracted_url || got.platform !== c.expected_platform) {
      caughtBy.push(`input[${i}] ${c.id}`);
    }
  }
  const ok = caughtBy.length > 0;
  if (ok) mutantsCaught++;
  else missedMutants.push(name);
  console.log(
    `${ok ? 'caught ' : 'MISSED '} mutant ${name}${ok ? `  (${caughtBy.length} case(s), first: ${caughtBy[0]})` : '  <-- corpus has a hole here'}`,
  );
}

console.log(`\n${mutantsCaught}/${Object.keys(MUTANTS).length} extractor mutants caught by fixtures/input/`);
if (missedMutants.length) {
  console.log('\nUncaught mutants:');
  for (const m of missedMutants) console.log(`  ${m}`);
}
process.exit(missed.length === 0 && missedMutants.length === 0 ? 0 : 1);
