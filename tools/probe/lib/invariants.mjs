// Contract invariants: the rules a JSON Schema cannot express.
//
// Every check here exists because breaking it caused (or would cause) a real
// failure in one of the two shells. They are the executable form of
// CONTRACT.md, and the Kotlin side is expected to run the same fixture suite.

import { detectPlatform, HD_HINT_SOURCE } from './derive.mjs';
import { WINDOWS_RESERVED } from './entities.mjs';
import { TERMINAL_CODES } from './errors.mjs';
import { extractFirstUrl } from './input.mjs';

const ENTITY_RESIDUE = /&(?:amp|nbsp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-f]{1,6});/i;
const VIDEO_EXTS = new Set(['mp4', 'webm']);

const MEDIA_MAGIC_BY_EXT = {
  mp4: ['mp4', 'm4a'],
  m4a: ['m4a', 'mp4'],
  webm: ['webm'],
  mp3: ['mp3'],
  jpg: ['jpg'],
  png: ['png'],
};

function days(x) {
  return Number.isFinite(x) ? x : null;
}

/**
 * @param {object} r      a ResolveResult document
 * @param {object} [opts] {requireSnapshotRef:boolean}
 *   requireSnapshotRef (default true) marks the rule that a POSITIVE FIXTURE
 *   must carry `snapshot_ref` on its ok attempt so parity can re-derive it.
 *   That is a fixture-integrity rule, NOT a schema rule: `snapshot_ref` is an
 *   optional property of ProviderAttempt (type string|null) because a live run
 *   legitimately has none when the snapshot cache write fails or is disabled.
 *   validate.mjs sets it to true only for files under fixtures/.
 * @returns {Array<{path: string, message: string}>}
 */
export function checkResult(r, opts = {}) {
  const e = [];
  const push = (p, m) => e.push({ path: p, message: m });
  const requireSnapshotRef = opts.requireSnapshotRef !== false;

  // --- synthetic fixtures ----------------------------------------------------
  // A synthetic fixture exists so a code path with no reachable upstream (P2/P3
  // are unreachable from this host) can still be pinned by the gate. The marker
  // is deliberately restrictive: a synthetic document may not carry measurement
  // evidence, because that is exactly the thing that cannot be synthesised
  // honestly. Anything claiming otherwise is forgery, not a fixture.
  if ('synthetic' in r) {
    if (r.synthetic !== true) push('synthetic', 'when present it must be the boolean true');
    else {
      if (!r.provenance || typeof r.provenance !== 'object') {
        push('provenance', 'a synthetic fixture must carry a provenance block');
      } else {
        for (const key of ['why', 'not_real']) {
          if (typeof r.provenance[key] !== 'string' || !r.provenance[key].trim()) {
            push(`provenance.${key}`, 'required non-empty string explaining the synthesis');
          }
        }
      }
      for (const [i, a] of r.assets.entries()) {
        if (a.bytes !== null) push(`assets[${i}].bytes`, 'synthetic fixture must not claim a byte count');
        if (a.measures !== null) push(`assets[${i}].measures`, 'synthetic fixture must not claim measurements');
        if (a.verified !== null) push(`assets[${i}].verified`, 'synthetic fixture must not claim verification evidence');
        if (a.quality_source === 'measured') push(`assets[${i}].quality_source`, 'synthetic fixture cannot be measured');
      }
      for (const [i, at] of r.provider_chain.entries()) {
        // Absent and explicit null are equivalent here (nothing was captured),
        // so this is a truthiness test, not an existence test.
        if (at.snapshot_ref) push(`provider_chain[${i}].snapshot_ref`, 'synthetic fixture must not claim an upstream snapshot');
      }
    }
  }

  // --- identity / provenance -------------------------------------------------
  if (detectPlatform(r.source_url) !== r.platform) {
    push('platform', `source_url host says "${detectPlatform(r.source_url)}", platform says "${r.platform}"`);
  }
  if ((r.platform === 'x' || r.platform === 'douyin') && !r.id) {
    push('id', `platform ${r.platform} must resolve an id`);
  }
  if (!Array.isArray(r.provider_chain) || !r.provider_chain.length) {
    push('provider_chain', 'must record the chain');
  } else {
    const oks = r.provider_chain.filter((a) => a.outcome === 'ok');
    if (oks.length !== 1) push('provider_chain', `expected exactly 1 ok attempt, got ${oks.length}`);
    else if (oks[0].provider !== r.provider) push('provider', `provider "${r.provider}" != ok attempt "${oks[0].provider}"`);
    if (!oks.length || (requireSnapshotRef && !oks[0].snapshot_ref && r.synthetic !== true)) {
      push(
        'provider_chain',
        'a positive fixture must carry snapshot_ref on the ok attempt so parity can re-derive it (schema-optional, fixture-required; absent and null are equivalent)',
      );
    }
  }

  // --- input normalisation provenance (CONTRACT.md §11) ----------------------
  // When the caller echoes the raw paste, source_url must be exactly what §11
  // extracts from it. This is what stops a result from claiming "the user pasted
  // this URL" when it actually resolved something else.
  if (r.input_raw != null) {
    if (typeof r.input_raw !== 'string') push('input_raw', 'must be a string when present');
    else {
      const { extracted_url } = extractFirstUrl(r.input_raw);
      if (extracted_url !== r.source_url) {
        push(
          'source_url',
          `§11 says input_raw extracts to ${JSON.stringify(extracted_url)}, but source_url is ${JSON.stringify(r.source_url)}`,
        );
      }
      if (r.input_raw === r.source_url) push('input_raw', 'omit it when the user supplied a bare url (it would just duplicate source_url)');
    }
  }

  // --- entity hygiene --------------------------------------------------------
  for (const [field, value] of [
    ['title', r.title],
    ['cover', r.cover],
    ['source_url', r.source_url],
  ]) {
    if (typeof value === 'string' && ENTITY_RESIDUE.test(value)) push(field, `HTML entity residue survived decoding: ${value.slice(0, 100)}`);
  }

  // --- assets ---------------------------------------------------------------
  const seen = new Map();
  r.assets.forEach((a, i) => {
    const p = `assets[${i}] ("${a.label}")`;
    if (a.labels[0] !== a.label) push(`${p}.labels`, 'labels[0] must equal label');
    if (new Set(a.labels).size !== a.labels.length) push(`${p}.labels`, 'duplicate labels');
    if (seen.has(a.source_url)) push(`${p}.source_url`, `duplicates assets[${seen.get(a.source_url)}]; assets must be deduped by origin`);
    else seen.set(a.source_url, i);

    for (const [field, value] of [
      ['label', a.label],
      ['url', a.url],
      ['source_url', a.source_url],
      ['suggested_filename', a.suggested_filename],
    ]) {
      if (typeof value === 'string' && ENTITY_RESIDUE.test(value)) push(`${p}.${field}`, `HTML entity residue: ${value.slice(0, 100)}`);
    }

    if (a.ext && a.ext !== 'unknown' && /\.([a-z0-9]{2,5})$/i.test(a.suggested_filename)) {
      const ext = a.suggested_filename.split('.').pop().toLowerCase();
      if (ext !== a.ext) push(`${p}.suggested_filename`, `extension .${ext} != asset ext ${a.ext}`);
    }
    const stem = a.suggested_filename.replace(/\.[^.]+$/, '').toUpperCase();
    if (WINDOWS_RESERVED.has(stem)) push(`${p}.suggested_filename`, `Windows reserved device name "${stem}"`);

    // quality coherence
    if (a.quality === null && !['unknown', 'not_applicable'].includes(a.quality_source)) {
      push(`${p}.quality_source`, `quality null requires unknown|not_applicable, got ${a.quality_source}`);
    }
    if (a.quality !== null && !['measured', 'derived-url', 'provider-metadata'].includes(a.quality_source)) {
      push(`${p}.quality_source`, `quality ${a.quality} requires measured|derived-url|provider-metadata, got ${a.quality_source}`);
    }
    if (a.quality_source === 'not_applicable' && VIDEO_EXTS.has(a.ext)) {
      push(`${p}.quality_source`, `not_applicable is illegal for a video asset`);
    }
    if (a.quality_source === 'measured') {
      if (!a.measures) push(`${p}.measures`, 'measured quality requires measures');
      else {
        if (a.measures.quality !== a.quality) push(`${p}.measures.quality`, `${a.measures.quality} != quality ${a.quality}`);
        if (a.measures.width && a.measures.height && a.quality !== Math.min(a.measures.width, a.measures.height)) {
          push(`${p}.quality`, `quality ${a.quality} != min(${a.measures.width},${a.measures.height})`);
        }
      }
    }
    if (a.quality_source === 'derived-url' && !/\/(\d{2,4})x(\d{2,4})(?:\/|$)/.test(a.source_url)) {
      push(`${p}.quality_source`, 'derived-url requires a WxH segment in source_url');
    }
    // Precedence is mandatory (CONTRACT.md §4.1): measured > derived-url >
    // provider-metadata. Declaring a lower tier while a higher tier is
    // available is a downgrade, and a downgrade launders confidence.
    if (a.quality_source === 'provider-metadata') {
      if (a.measures) {
        push(`${p}.quality_source`, 'provider-metadata with measures present: a container probe was available, so measured is mandatory');
      }
      if (/\/(\d{2,4})x(\d{2,4})(?:\/|$)/.test(a.source_url)) {
        push(`${p}.quality_source`, 'provider-metadata although source_url carries a WxH segment: derived-url is mandatory');
      }
    }

    // label-derived fields must be reproducible from the label text
    const hint = (a.label.match(/\((\d{2,4})p\)/i) || a.label.match(/\b(\d{3,4})p\b/i))?.[1];
    const expectHint = hint ? Number(hint) : null;
    if (a.label_quality_hint !== expectHint) push(`${p}.label_quality_hint`, `expected ${expectHint}, got ${a.label_quality_hint}`);
    if (a.is_hd_hint !== HD_HINT_SOURCE.test(a.label)) push(`${p}.is_hd_hint`, 'flag must be recomputable from the label');

    // provider-metadata is a claim, not an observation: it is only honest when
    // the claim is visible to the consumer (CONTRACT.md §4.1).
    if (a.quality_source === 'provider-metadata') {
      const flagged = r.warnings.some(
        (w) => w.code === 'QUALITY_FROM_PROVIDER_METADATA' && (w.asset_label == null || w.asset_label === a.label),
      );
      if (!flagged) {
        push(`${p}.warnings`, 'provider-metadata requires a QUALITY_FROM_PROVIDER_METADATA warning for this asset');
      }
    }

    // verification coherence
    if (a.verified) {
      if (a.bytes !== a.verified.bytes) push(`${p}.bytes`, `${a.bytes} != verified.bytes ${a.verified.bytes}`);
      if (a.verified.bytes <= 0) push(`${p}.verified.bytes`, 'a verified asset must have bytes > 0');
      const magics = (a.verified.magic || []).map((m) => m.ext).filter(Boolean);
      const allowed = MEDIA_MAGIC_BY_EXT[a.ext] || [];
      if (allowed.length && !magics.some((m) => allowed.includes(m))) {
        push(`${p}.verified.magic`, `magic ${JSON.stringify(magics)} does not match ext ${a.ext}`);
      }
      if (a.verified.playable !== true) push(`${p}.verified.playable`, 'verified asset must be playable (ffprobe ok)');
    } else if (a.bytes !== null) {
      push(`${p}.bytes`, 'bytes must be null when nothing was downloaded');
    }

    // signed URL hygiene
    if (a.via === 'gateway') {
      if (!a.gateway_url) push(`${p}.gateway_url`, 'via=gateway requires gateway_url');
      if (a.url !== a.gateway_url) push(`${p}.url`, 'via=gateway means url is the gateway URL');
      if (a.ttl_s != null && !(a.ttl_s > 0 && a.ttl_s <= 86400)) push(`${p}.ttl_s`, `implausible ttl ${a.ttl_s}`);
      if (!a.expires_at) push(`${p}.expires_at`, 'gateway asset must carry an expiry from exp');
    } else {
      if (a.gateway_url !== null) push(`${p}.gateway_url`, 'via=direct requires gateway_url null');
    }
    if (!a.headers || !a.headers['User-Agent']) push(`${p}.headers`, 'User-Agent is mandatory for every asset');

    // a signed URL that is already dead when the result is produced is a bug
    if (a.expires_at && r.resolved_at) {
      if (Date.parse(a.expires_at) <= Date.parse(r.resolved_at)) {
        push(`${p}.expires_at`, `already expired at resolve time (${a.expires_at} <= ${r.resolved_at})`);
      }
    }
  });

  // --- result level ---------------------------------------------------------
  const expiries = r.assets.map((a) => a.expires_at).filter(Boolean).sort();
  const expectedExpiry = expiries.length ? expiries[0] : null;
  if ((r.expires_at ?? null) !== expectedExpiry) push('expires_at', `expected earliest asset expiry ${expectedExpiry}, got ${r.expires_at}`);

  const ttls = r.assets.map((a) => a.ttl_s).filter((v) => Number.isFinite(v));
  const expectedTtl = ttls.length ? Math.min(...ttls) : null;
  if ((r.ttl_s ?? null) !== expectedTtl) push('ttl_s', `expected min asset ttl ${expectedTtl}, got ${r.ttl_s}`);

  // The measured constant: exp - iat == 3600 on every observed token.
  if (r.ttl_s != null && r.ttl_s !== 3600) push('ttl_s', `observed constant is 3600s, fixture says ${r.ttl_s}`);
  if (r.expires_at && r.resolved_at && r.ttl_s != null) {
    const delta = Math.round((Date.parse(r.expires_at) - Date.parse(r.resolved_at)) / 1000);
    if (Math.abs(delta - r.ttl_s) > 600) {
      push('expires_at', `expires_at - resolved_at = ${delta}s, expected ~${r.ttl_s}s (token iat is the resolve instant)`);
    }
  }

  // Warnings that MUST accompany the two documented traps.
  const videoQs = r.assets.filter((a) => VIDEO_EXTS.has(a.ext) && a.quality != null).map((a) => a.quality);
  const maxQ = videoQs.length ? Math.max(...videoQs) : null;
  const codes = new Set(r.warnings.map((w) => w.code));
  if (maxQ != null && r.assets.some((a) => a.is_hd_hint && a.quality != null && a.quality < maxQ) && !codes.has('HD_HINT_CONTRADICTED')) {
    push('warnings', 'an HD-flagged asset is below the max quality but HD_HINT_CONTRADICTED is missing');
  }
  if (r.assets.some((a) => VIDEO_EXTS.has(a.ext) && a.quality == null) && !codes.has('QUALITY_UNKNOWN')) {
    push('warnings', 'a video asset has null quality but QUALITY_UNKNOWN is missing');
  }
  if (r.assets.length !== r.assets_stats?.assets_distinct) {
    push('assets_stats.assets_distinct', `assets_stats says ${r.assets_stats?.assets_distinct}, assets has ${r.assets.length}`);
  }

  return e;
}

/** @returns {Array<{path: string, message: string}>} */
export function checkError(r) {
  const e = [];
  const push = (p, m) => e.push({ path: p, message: m });
  if (r.failure_stage !== 'resolve') push('failure_stage', `expected "resolve", got ${r.failure_stage}`);
  const expectedRetryable = !TERMINAL_CODES.has(r.error.code);
  if (r.error.retryable !== expectedRetryable) {
    push('error.retryable', `${r.error.code} requires retryable=${expectedRetryable}, got ${r.error.retryable}`);
  }
  if (!r.attempts?.length) push('attempts', 'must record at least one attempt');
  const last = r.attempts?.[r.attempts.length - 1];
  if (last && last.outcome !== 'ok' && last.error_code && last.error_code !== r.error.code) {
    push('attempts', `last attempt code ${last.error_code} != error.code ${r.error.code}`);
  }
  if (r.error.code === 'URL_EXPIRED' && !r.error.message.includes('re-resolve')) {
    push('error.message', 'URL_EXPIRED must instruct re-resolve');
  }
  return e;
}
