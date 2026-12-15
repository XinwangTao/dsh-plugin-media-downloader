#!/usr/bin/env node
// resolve.mjs — the reference implementation of the ResolveResult v1 contract.
//
//   node tools/probe/resolve.mjs <url>                       # live, provider chain
//   node tools/probe/resolve.mjs <url> --out result.json
//   node tools/probe/resolve.mjs --replay fixtures/raw/a_x_xdown.json
//   node tools/probe/resolve.mjs --replay <snapshot> --resolved-at 2026-12-09T04:06:27Z
//
// Exit codes
//   0  a ResolveResult was produced
//   2  a ResolveError was produced (well-formed, documented code — NOT a crash)
//   1  internal failure (bug; must never happen for a normal input)
//
// Guarantees
//   * <= 1 upstream request/second (lib/http.mjs), no retries, no parallelism
//   * never downloads media — resolving and transferring are separate stages
//   * never caches a signed URL; only metadata (bytes/sha256/measures) is reused
//   * output validates against contracts/resolve-result.schema.json

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { postForm, ProbeError, CHROME_UA, MIN_GAP_MS } from './lib/http.mjs';
import { parseAjaxSearch } from './lib/parse-ajaxsearch.mjs';
import { detectPlatform, idFromUrl, idFromAssets } from './lib/derive.mjs';
import { extractFirstUrl } from './lib/input.mjs';
import { fromUpstreamBody, fromTransport, buildError, isUnsupportedPlatform, TERMINAL_CODES } from './lib/errors.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);

const PROVIDERS = {
  'xdown.api/ajaxSearch': { id: 'xdown.api/ajaxSearch', host: 'xdown.app', endpoint: '/api/ajaxSearch' },
  'tikvideo.api/ajaxSearch': { id: 'tikvideo.api/ajaxSearch', host: 'tikvideo.app', endpoint: '/api/ajaxSearch' },
};

// Ordering encodes measured capability, not preference:
//   douyin/tiktok -> tikvideo is the one that produced a working result
//   x             -> xdown is the one that produced a working result
// Both hosts serve the same contract, so each is a real fallback for the other.
const CHAINS = {
  x: ['xdown.api/ajaxSearch', 'tikvideo.api/ajaxSearch'],
  douyin: ['tikvideo.api/ajaxSearch', 'xdown.api/ajaxSearch'],
  tiktok: ['tikvideo.api/ajaxSearch', 'xdown.api/ajaxSearch'],
  unknown: ['xdown.api/ajaxSearch', 'tikvideo.api/ajaxSearch'],
};

export function loadMeasurements(file) {
  if (!file || file === 'none') return null;
  const p = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!fs.existsSync(p)) {
    console.error(`[warn] measurements file not found: ${file} (quality stays derived/unknown)`);
    return null;
  }
  const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
  return { path: path.relative(ROOT, p).replaceAll('\\', '/'), entries: doc.entries || [] };
}

function lookupMeasurement(asset, measurements) {
  if (!measurements) return null;
  if (asset.filename) {
    const byName = measurements.entries.find((e) => e.filename && e.filename === asset.filename);
    if (byName) return byName;
  }
  const byUrl = measurements.entries.find((e) => e.source_url && e.source_url === asset.source_url);
  return byUrl || null;
}

const VIDEO_EXTS = new Set(['mp4', 'webm']);

/**
 * Attach cached measurement evidence. This is the ONLY place quality may become
 * "measured", and the only place `bytes`/`verified` get filled.
 */
function applyMeasurement(asset, entry) {
  if (!entry?.verified) return asset;
  const v = entry.verified;
  const measures = v.measures ?? null;
  const quality = measures?.quality ?? null;
  const isVideo = VIDEO_EXTS.has(asset.ext);

  const verified = {
    at: v.at ?? null,
    http_status: v.http_status ?? null,
    content_type: v.content_type ?? null,
    declared_length: v.declared_length ?? null,
    bytes: v.bytes,
    sha256: v.sha256,
    magic: v.magic,
    playable: v.playable ?? null,
    measures,
  };

  const magicExts = (v.magic || []).map((m) => m.ext).filter(Boolean);
  const out = { ...asset, bytes: v.bytes, measures, verified };
  if (quality != null) {
    out.quality = quality;
    out.quality_source = 'measured';
  } else if (!isVideo) {
    out.quality = null;
    out.quality_source = 'not_applicable';
  }
  return { ...out, __magic_exts: magicExts };
}

function assemble({ sourceUrl, platform, parsed, providerId, attempts, resolvedAt, measurements, id }) {
  const warnings = [...parsed.warnings];
  let assets = parsed.assets.map((a) => applyMeasurement(a, lookupMeasurement(a, measurements)));

  for (const a of assets) {
    // Magic mismatch is a hard signal the provider handed us something else.
    if (a.__magic_exts && a.__magic_exts.length && a.ext && !a.__magic_exts.includes(a.ext)) {
      const mp4Family = a.__magic_exts.includes('mp4') && a.__magic_exts.includes('m4a');
      if (!mp4Family && !(a.ext === 'm4a' && a.__magic_exts.includes('mp4'))) {
        warnings.push({
          code: 'EXT_MAGIC_MISMATCH',
          message: `asset "${a.label}" claims .${a.ext} but magic bytes say ${a.__magic_exts.join('/')}`,
          asset_label: a.label,
        });
      }
    }
    delete a.__magic_exts;

    // Pitfall #1, encoded as a warning: the HD-ish label must never beat a
    // plain label on measured quality.
    if (a.is_hd_hint && a.quality != null) {
      const best = Math.max(...assets.filter((x) => VIDEO_EXTS.has(x.ext) && x.quality != null).map((x) => x.quality), 0);
      if (best > a.quality) {
        warnings.push({
          code: 'HD_HINT_CONTRADICTED',
          message: `"${a.label}" is flagged HD but measures ${a.quality}p, below the ${best}p maximum; label must not drive selection`,
          asset_label: a.label,
        });
      }
    }

    // Pitfall #1a: upstream labels use the long side, the contract uses the short side.
    if (a.label_quality_hint != null && a.quality != null && a.label_quality_hint !== a.quality) {
      warnings.push({
        code: 'LABEL_USES_LONG_SIDE',
        message: `"${a.label}" advertises ${a.label_quality_hint} but the frame short side is ${a.quality}`,
        asset_label: a.label,
      });
    }
    if (VIDEO_EXTS.has(a.ext) && a.quality == null) {
      warnings.push({
        code: 'QUALITY_UNKNOWN',
        message: `asset "${a.label}" has no measured resolution and no WxH in its URL; quality is null by contract`,
        asset_label: a.label,
      });
    }
  }

  const expiries = assets.map((a) => a.expires_at).filter(Boolean).sort();
  const expiresAt = expiries.length ? expiries[0] : null;
  const ttlCandidates = assets.map((a) => a.ttl_s).filter((v) => Number.isFinite(v));
  const ttl = ttlCandidates.length ? Math.min(...ttlCandidates) : null;

  if (ttl != null && ttl <= 0) {
    warnings.push({ code: 'TTL_NON_POSITIVE', message: `token ttl=${ttl}s; result is already expired` });
  }

  assets = assets.map((a) => {
    const { __magic_exts, ...rest } = a;
    return rest;
  });

  return {
    schema_version: 'resolve-result/v1',
    ok: true,
    source_url: sourceUrl,
    platform,
    id: id ?? idFromUrl(sourceUrl, platform) ?? idFromAssets(assets),
    title: parsed.title,
    author: parsed.author ?? null,
    duration_s: parsed.duration_s ?? null,
    cover: parsed.cover ?? null,
    assets,
    provider: providerId,
    provider_chain: attempts,
    resolved_at: resolvedAt,
    expires_at: expiresAt,
    ttl_s: ttl,
    assets_stats: parsed.stats,
    warnings,
  };
}

function snapshotProviderId(host, platform) {
  // Match on the brand segment, not the full host: the negative fixture
  // deliberately targets an unresolvable `xdown.app.invalid`.
  if (host.includes('xdown')) return 'xdown.api/ajaxSearch';
  if (host.includes('tikvideo')) return 'tikvideo.api/ajaxSearch';
  if (platform === 'tiktok') return 'native.tiktok';
  return platform === 'douyin' ? 'native.douyin' : 'native.tiktok';
}

export /**
 * Write the raw response to tools/probe/.cache/snapshots/<sha16>.json.
 * Cache, not corpus: fixtures/raw is curated and never written by a live run.
 */
function persistSnapshot({ provider, url, body, text, capturedAt }) {
  const sha = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
  const rel = path.join('tools', 'probe', '.cache', 'snapshots', `${sha}.json`).replaceAll('\\', '/');
  const abs = path.join(ROOT, rel);
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (!fs.existsSync(abs)) {
      const doc = {
        kind: 'raw_snapshot',
        snapshot_version: 'raw-snapshot/v1',
        case_id: `live_${provider.host}_${sha}`,
        case_kind: 'positive',
        platform: detectPlatform(url),
        request: { url, transport: `POST https://${provider.host}${provider.endpoint}`, headers_required: ['User-Agent', 'X-Requested-With: XMLHttpRequest', 'Referer', 'Origin', 'Content-Type'] },
        captured_at: capturedAt,
        rate_limit_ms: MIN_GAP_MS,
        note: 'written by a live resolve run',
        http_status: 200,
        upstream_json: body,
      };
      fs.writeFileSync(abs, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    }
    return rel;
  } catch {
    return null; // a cache write failure must never fail the resolve
  }
}

async function resolveLive(url, opts) {
  const platform = detectPlatform(url);
  const attempts = [];
  const chain = CHAINS[platform] ?? CHAINS.unknown;
  let lastError = null;
  let stoppedAt = null;

  for (const providerId of chain) {
    const p = PROVIDERS[providerId];
    const started = Date.now();
    try {
      const r = await postForm(p.host, p.endpoint, { q: url }, { timeoutMs: opts.timeoutMs });
      let body = null;
      try {
        body = JSON.parse(r.text);
      } catch {
        body = null;
      }
      if (body == null) {
        // CONTRACT.md §3.2: when the body is unusable, the *transport status* is
        // what identifies the failure. This used to be a flat
        // `EXTRACTION_FAILED`, which reported a plain rate limit as an extraction
        // bug: nginx answers 429 with an HTML page (`<h1>429 Too Many
        // Requests</h1>`), so the body can never be JSON and a body-shape-first
        // rule never sees the 429 at all. Measured on tikvideo.app: 2 of 5 back
        // to back requests come back as that HTML page.
        const mapped = fromTransport(r.status, 'not_json');
        attempts.push({
          provider: p.id, host: p.host, endpoint: p.endpoint, outcome: 'error',
          error_code: mapped.code, elapsed_ms: Date.now() - started,
          snapshot_ref: null,
          note: `response was not JSON; classified by HTTP status ${r.status} (${mapped.hint})`,
        });
        lastError = {
          code: mapped.code,
          hint: mapped.hint,
          upstream_msg: r.text.slice(0, 120),
          details: { body_head: r.text.slice(0, 512), http_status: r.status },
        };
        // §3.4: a status that maps to a terminal code is a verdict about the link
        // (e.g. 403 → PRIVATE). The chain must stop, not keep escalating — the
        // flat mapping this replaced could never produce a terminal code here.
        if (TERMINAL_CODES.has(mapped.code)) {
          stoppedAt = p.id;
          break;
        }
        continue;
      }

      // Persist before classification: a *negative* response is just as much
      // evidence as a positive one, and "upstream changed its answer" is only
      // provable if the old answer was kept.
      const snapshotRef =
        opts.persistSnapshots === false
          ? null
          : persistSnapshot({ provider: p, url, body, text: r.text, capturedAt: new Date().toISOString() });

      // CONTRACT.md §3.4.1: 326 means "this provider cannot handle the link".
      // Whether that is "wrong site" or "my site but malformed" is decided by the
      // input host vs the provider's declared coverage (§6.4.2) — never by `p`.
      if (isUnsupportedPlatform(body, { providerId: p.id, sourceUrl: url })) {
        // "wrong provider", not "bad link": record a skip and keep escalating.
        const pNote = typeof body.p === 'string' && body.p ? `, p="${body.p}"` : '';
        const msgNote = typeof body.msg === 'string' && body.msg ? `, msg="${body.msg.replace(/<[^>]+>/g, '').slice(0, 80)}"` : '';
        attempts.push({
          provider: p.id, host: p.host, endpoint: p.endpoint, outcome: 'skipped',
          error_code: null, elapsed_ms: Date.now() - started, snapshot_ref: snapshotRef,
          note: `does not cover platform "${detectPlatform(url)}" (answered 326)${pNote}${msgNote}`,
        });
        continue;
      }

      const upstreamError = fromUpstreamBody(body);
      if (upstreamError) {
        attempts.push({
          provider: p.id, host: p.host, endpoint: p.endpoint, outcome: 'error',
          error_code: upstreamError.code, elapsed_ms: Date.now() - started,
          snapshot_ref: snapshotRef, note: upstreamError.upstream_msg,
        });
        lastError = upstreamError;
        // CONTRACT.md §3.4: terminal codes stop the chain. A later provider must
        // never overwrite them — its 326 usually means "not my platform", and
        // that would hide the real reason.
        if (TERMINAL_CODES.has(upstreamError.code)) {
          stoppedAt = p.id;
          break;
        }
        continue;
      }

      let parsed;

      try {
        parsed = parseAjaxSearch(body, { sourceUrl: url, userAgent: CHROME_UA, id: idFromUrl(url, platform) });
      } catch (err) {
        const mapped = fromTransport(r.status, err.reason);
        attempts.push({
          provider: p.id, host: p.host, endpoint: p.endpoint, outcome: 'error',
          error_code: mapped.code, elapsed_ms: Date.now() - started, note: err.message,
        });
        lastError = mapped;
        continue;
      }

      attempts.push({
        provider: p.id, host: p.host, endpoint: p.endpoint, outcome: 'ok',
        elapsed_ms: Date.now() - started, snapshot_ref: snapshotRef,
        note: attemptNote(parsed),
      });
      return assemble({
        sourceUrl: url, platform, parsed, providerId: p.id, attempts,
        resolvedAt: new Date().toISOString(), measurements: opts.measurements,
      });
    } catch (err) {
      const code = err instanceof ProbeError ? err.code : 'EXTRACTION_FAILED';
      attempts.push({
        provider: p.id, host: p.host, endpoint: p.endpoint, outcome: 'unreachable',
        error_code: code, elapsed_ms: Date.now() - started, note: err.message,
      });
      lastError = { code, hint: err.details?.cause ?? null, upstream_msg: err.message };
    }
  }

  // Be explicit about providers the terminal stop skipped, so the audit trail
  // explains the absence instead of leaving a silent gap.
  if (stoppedAt) {
    for (const providerId of chain.slice(chain.indexOf(stoppedAt) + 1)) {
      const p = PROVIDERS[providerId];
      attempts.push({
        provider: p.id, host: p.host, endpoint: p.endpoint, outcome: 'skipped', error_code: null, elapsed_ms: null,
        note: `not attempted: terminal ${lastError.code} from ${stoppedAt} means the link, not the provider, is the problem`,
      });
    }
  }

  // CONTRACT.md §3.4: INVALID_URL / NOT_FOUND / PRIVATE are terminal — the link
  // itself is wrong, so claiming "we would have tried P2/P3" would be a lie.
  const terminal = lastError != null && TERMINAL_CODES.has(lastError.code);
  if (!terminal) {
    // P2 / P3 are declared, and declared unavailable on this host (CONTRACT.md §8).
    attempts.push({
      provider: 'yt-dlp', host: null, endpoint: null, outcome: 'skipped', error_code: null,
      elapsed_ms: null,
      note: 'P2 disabled by default: yt-dlp 2026.12.06 fails on both samples here (douyin read timeout, x.com 10054)',
    });
    attempts.push({
      provider: platform === 'douyin' ? 'native.douyin' : 'native.tiktok', host: null, endpoint: null,
      outcome: 'skipped', error_code: null, elapsed_ms: null,
      note: `P3 disabled by default: direct ${platform === 'douyin' ? 'v.douyin.com' : 'target'} fetch times out from this host`,
    });
  }

  const code = lastError?.code ?? 'EXTRACTION_FAILED';
  return buildError({
    sourceUrl: url, code,
    message: lastError?.upstream_msg || `all providers failed for ${platform}`,
    hint: lastError?.hint ?? null,
    details: { platform, chain, ...(lastError?.details || {}) },
    attempts,
  });
}

/** Identical wording on both paths so offline parity can be exact. */
function attemptNote(parsed) {
  return `assets=${parsed.assets.length} distinct, deduped=${parsed.stats.deduped}`;
}

export function resolveFromSnapshot(snapshotPath, opts) {
  const abs = path.isAbsolute(snapshotPath) ? snapshotPath : path.join(ROOT, snapshotPath);
  const snap = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const rel = path.relative(ROOT, abs).replaceAll('\\', '/');
  const sourceUrl = snap.request?.url ?? '';
  const platform = snap.platform || detectPlatform(sourceUrl);
  const transport = String(snap.request?.transport || '');
  const hostMatch = transport.match(/https:\/\/([^/\s]+)/);
  const host = hostMatch ? hostMatch[1] : null;
  const providerId = host ? snapshotProviderId(host, platform) : 'native.douyin';
  const resolvedAt = opts.resolvedAt || snap.captured_at || new Date().toISOString();

  const attemptBase = { provider: providerId, host, endpoint: host ? '/api/ajaxSearch' : null };

  if (snap.observed_error) {
    return buildError({
      sourceUrl,
      code: snap.observed_error,
      message: snap.observed_message || snap.observed_error,
      hint: snap.observed_cause || null,
      details: { replay_of: rel, elapsed_budget_ms: snap.elapsed_budget_ms ?? null },
      attempts: [{ ...attemptBase, outcome: 'unreachable', error_code: snap.observed_error, elapsed_ms: snap.elapsed_budget_ms ?? null, snapshot_ref: rel }],
    });
  }

  const body = snap.upstream_json ?? {};

  // CONTRACT.md §3.4.1 —— 与 live 路径（上方 `isUnsupportedPlatform(body, {…})`）**必须一致**。
  //
  // 历史上这里缺了这一段：replay 直接把 326 交给 fromUpstreamBody() 映射成
  // INVALID_URL（终止性），于是 `--replay` 复放 326 快照得到的是修复前的结论，
  // 与语料自己声明的 `expect_outcome: "skipped"` 自相矛盾。
  //
  // 修复的关键不在这一行，而在门禁：原先 validate.mjs 是**直接调**
  // isUnsupportedPlatform 去验 expect_outcome 的，从不经过本函数，所以
  // 292 条全绿而这条路径仍然错。现在 validate.mjs 会真的回放快照（见
  // 'replay-outcome' 检查），live 与 replay 用同一套判据。
  if (isUnsupportedPlatform(body, { providerId, sourceUrl })) {
    const pNote = typeof body.p === 'string' && body.p ? `, p="${body.p}"` : '';
    const msgNote = typeof body.msg === 'string' && body.msg
      ? `, msg="${body.msg.replace(/<[^>]+>/g, '').slice(0, 80)}"`
      : '';
    return buildError({
      sourceUrl,
      // 整条链在 replay 里只有这一跳，它 skipped ⇒ 没有 provider 能处理 ⇒
      // 与 live 走完链条后的结论同一形态：非终止性失败，允许重试/换链。
      code: 'EXTRACTION_FAILED',
      message: `replayed snapshot shows the provider does not cover platform "${platform}" (answered 326)`,
      hint: 'no_provider_covered',
      details: {
        replay_of: rel,
        upstream_status_code: body.statusCode ?? null,
        outcome: 'skipped',
        p: body.p ?? null,
      },
      attempts: [{
        ...attemptBase, outcome: 'skipped', error_code: null, elapsed_ms: null, snapshot_ref: rel,
        note: `does not cover platform "${platform}" (answered 326)${pNote}${msgNote}`,
      }],
    });
  }

  const upstreamError = fromUpstreamBody(body);
  if (upstreamError) {
    return buildError({
      sourceUrl, code: upstreamError.code, message: upstreamError.upstream_msg || upstreamError.code,
      hint: upstreamError.hint, details: { replay_of: rel, upstream_status_code: body.statusCode ?? null },
      attempts: [{ ...attemptBase, outcome: 'error', error_code: upstreamError.code, elapsed_ms: null, snapshot_ref: rel }],
    });
  }

  let parsed;
  try {
    parsed = parseAjaxSearch(body, { sourceUrl, userAgent: CHROME_UA, id: idFromUrl(sourceUrl, platform) });
  } catch (err) {
    const mapped = fromTransport(snap.http_status, err.reason);
    return buildError({
      sourceUrl, code: mapped.code, message: err.message, hint: mapped.hint,
      details: { replay_of: rel }, attempts: [{ ...attemptBase, outcome: 'error', error_code: mapped.code, snapshot_ref: rel }],
    });
  }

  return assemble({
    sourceUrl, platform, parsed, providerId,
    attempts: [{ ...attemptBase, outcome: 'ok', elapsed_ms: null, snapshot_ref: rel, note: attemptNote(parsed) }],
    resolvedAt, measurements: opts.measurements,
  });
}

/** Downloaders MUST call this before using a result. Expiry is re-resolve, not retry. */
export function assertFresh(result, nowMs = Date.now()) {
  if (!result?.expires_at) return { ok: true };
  const exp = Date.parse(result.expires_at);
  if (Number.isNaN(exp)) return { ok: false, code: 'EXTRACTION_FAILED', message: 'unparseable expires_at' };
  if (exp <= nowMs) {
    return {
      ok: false,
      code: 'URL_EXPIRED',
      message: `result expired at ${result.expires_at}; re-resolve, do not retry the URLs`,
    };
  }
  return { ok: true, remaining_s: Math.round((exp - nowMs) / 1000) };
}

// ---- CLI -------------------------------------------------------------------
async function main() {
  const replay = val('--replay');
  const url = replay ? null : argv.find((a) => !a.startsWith('--') && a !== val('--out') && a !== val('--measures') && a !== val('--resolved-at') && a !== val('--timeout-ms'));

  if (!url && !replay) {
    console.error('usage: node tools/probe/resolve.mjs <url> [--out f] [--measures fixtures/measurements.json] [--no-measures] [--timeout-ms N]');
    console.error('       node tools/probe/resolve.mjs --replay <snapshot.json> [--resolved-at ISO]');
    process.exit(1);
  }
  // CONTRACT.md §11: a paste is not a URL. Normalise first, then keep the strict
  // check on the candidate. Anchoring `^https?://` on the raw input would reject
  // the most common user path (copy share blob -> paste whole thing) with zero
  // requests spent, which is exactly the bug this section exists to prevent.
  let effectiveUrl = url;
  let inputRaw = null;
  if (url) {
    const normalized = extractFirstUrl(String(url));
    effectiveUrl = normalized.extracted_url;
    if (normalized.extracted_url && normalized.url !== String(url)) {
      inputRaw = String(url);
    }
    if (inputRaw) {
      console.error(`[input] normalised: ${JSON.stringify(inputRaw.slice(0, 80))} -> ${effectiveUrl}`);
    }
    if (!effectiveUrl) {
      // No link in the text: worse than useless to forward it to a third party.
      // Zero requests, by contract (invariant N1).
      const err = buildError({
        sourceUrl: String(url),
        code: 'INVALID_URL',
        message: 'no http(s) url found in the input',
        hint: 'preflight',
        details: { input_raw: String(url), extracted_url: null, reason: normalized.reason },
      // Name the provider we *would* have used, so the audit trail is honest
      // about "nothing was called" without inventing a provider id.
        attempts: [{
          provider: (CHAINS[detectPlatform(String(url))] ?? CHAINS.unknown)[0],
          host: null, endpoint: null, outcome: 'skipped', error_code: 'INVALID_URL',
          note: 'rejected before any network call',
        }],
      });
      emit(err);
      process.exit(2);
    }
  }

  const measurements = has('--no-measures')
    ? null
    : loadMeasurements(val('--measures') ?? 'fixtures/measurements.json');

  const opts = {
    timeoutMs: Number(val('--timeout-ms') || 30000),
    resolvedAt: val('--resolved-at'),
    measurements,
    persistSnapshots: !has('--no-snapshot'),
  };

  const result = replay ? resolveFromSnapshot(replay, opts) : await resolveLive(effectiveUrl, opts);

  // --now exists so the expiry path is testable and its fixture deterministic.
  // Using the wall clock would make "URL_EXPIRED" either untestable or flaky.
  const nowMs = val('--now') ? Date.parse(val('--now')) : Date.now();

  if (result.ok && has('--assert-fresh')) {
    const fresh = assertFresh(result, nowMs);
    if (!fresh.ok) {
      // An expired result must be reported as a ResolveError, not as a
      // ResolveResult with ok flipped to false (that would violate the schema).
      const err = buildError({
        sourceUrl: result.source_url,
        code: fresh.code,
        message: fresh.message,
        hint: 'expired_token',
        details: { expires_at: result.expires_at, resolved_at: result.resolved_at, ttl_s: result.ttl_s, detected_by: 'assertFresh(pre-flight)' },
        // The resolution itself succeeded; only the signed URLs aged out. Keep the
        // chain so the caller can see which provider produced the dead URLs.
        attempts: result.provider_chain.map((a, i) =>
          i === result.provider_chain.length - 1
            ? { ...a, note: 'resolution succeeded, but the signed URLs had already expired' }
            : a,
        ),
      });
      err.failed_at = new Date(nowMs).toISOString();
      emit(err);
      process.exit(2);
    }
  }

  // CONTRACT.md §11.1: echo the untouched paste alongside the resolved link, so a
  // failure report can show what the user actually supplied.
  if (inputRaw) result.input_raw = inputRaw;

  emit(result);
  process.exit(result.ok ? 0 : 2);
}

function emit(obj) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  const out = val('--out');
  if (out) {
    const p = path.isAbsolute(out) ? out : path.join(ROOT, out);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
    console.error(`wrote ${path.relative(ROOT, p)}`);
  } else {
    process.stdout.write(text);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((err) => {
    console.error('internal error:', err?.stack || err);
    process.exit(1);
  });
}
