// Orchestration: one transaction = resolve → freshness gate → select → transfer
// → land. This is the only place that knows the transaction boundary, and the
// boundary is the whole point of the design:
//
//   resolve → assertFresh → download → land        (allowed)
//   resolve → store URL → download an hour later   (forbidden: exp is 3600 s)
//   403/410 → retry the same URL                   (forbidden: re-resolve instead)
//
// A re-resolve is allowed exactly once per call. More than that is hammering a
// third-party site with a link that is broken for another reason.

import crypto from 'node:crypto';
import path from 'node:path';
import { DEFAULT_OUT_DIR, WORKSPACE_ROOT, loadProbeLib, relToWorkspace } from './paths.mjs';
import { probeAssertFresh, probeBuildError } from './probe-bridge.mjs';
import { resolveChain } from './chain.mjs';
import { selectAsset } from './select.mjs';
import { downloadAsset, serialized } from './download.mjs';
import { ytDlpDownload } from './providers/p2.mjs';
import { extractFirstUrl, describeInput } from './input.mjs';

/** @typedef {import('./types.mjs').ResolveResult} ResolveResult */
/** @typedef {import('./types.mjs').ResolveErrorEnvelope} ResolveErrorEnvelope */
/** @typedef {import('./types.mjs').Asset} Asset */
/** @typedef {import('./types.mjs').DownloadInput} DownloadInput */
/** @typedef {import('./types.mjs').ResolvedOptions} ResolvedOptions */

const MAX_RE_RESOLVE = 1;

/** 2 GiB: above every real short-video rendition, below a redirect into a disk-filler. */
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * @param {unknown} value
 * @returns {string}
 */

function fileHash8(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

/**
 * @param {string} url
 * @returns {string|null}
 */
function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * Quality token used in the landed filename: contract quality, never a label.
 *
 * @param {Asset} asset
 * @returns {string}
 */
function qualityToken(asset) {
  if (asset.quality != null) return `${asset.quality}p`;
  if (asset.ext === 'mp3' || asset.ext === 'm4a') return 'audio';
  if (['jpg', 'png', 'webp'].includes(asset.ext)) return 'image';
  return 'raw';
}

/**
 * Destination: <outDir>/<platform>/<id>_<quality>.<ext>
 *
 * The id is the platform-native id. When the platform genuinely has none (a
 * douyin short link), the filename uses a short hash — that hash is a *filename*
 * helper and never becomes the contract's `id`, which stays null (CONTRACT §2.1).
 */
/**
 * @param {ResolveResult} result
 * @param {Asset} asset
 * @param {string} outDir
 * @returns {Promise<{dir: string, path: string, name: string}>}
 */
async function planDestination(result, asset, outDir) {
  const { sanitizeFilename } = await loadProbeLib('lib/entities.mjs');
  const platform = result.platform ?? 'unknown';
  const stem = result.id ?? `media_${fileHash8(result.source_url)}`;
  const name = sanitizeFilename(`${stem}_${qualityToken(asset)}.${asset.ext}`, { maxLen: 120, fallback: 'media' });
  return { dir: path.join(outDir, platform), path: path.join(outDir, platform, name), name };
}

/**
 * @param {DownloadInput} [input]
 * @returns {ResolvedOptions}
 */
function normalizeInput(input = {}) {
  const config = input.config ?? {};
  const workspaceRoot = path.resolve(
    input.workspaceRoot ?? config.workspaceRoot ?? process.env.MEDIA_DL_WORKSPACE ?? WORKSPACE_ROOT,
  );
  const outDir = path.resolve(
    input.outDir ?? config.outDir ?? process.env.MEDIA_DL_OUTDIR ?? path.join(workspaceRoot, 'dl'),
  );
  return {
    // Not trimmed: `details.input_raw` must be the paste exactly as supplied, and
    // the extractor already ignores surrounding whitespace when it compares the
    // candidate with the trimmed text to decide direct vs embedded.
    url: typeof input.url === 'string' ? input.url : '',
    quality: input.quality,
    outDir,
    workspaceRoot,
    force: Boolean(input.force),
    replayFile: input.replayFile ?? null,
    probeDir: input.probeDir ?? path.join(workspaceRoot, 'tools', 'probe'),
    timeoutMs: Number(input.timeoutMs ?? config.timeoutMs ?? 120000),
    downloadTimeoutMs: Number(input.downloadTimeoutMs ?? config.downloadTimeoutMs ?? 90000),
    maxRetries: Number(input.maxRetries ?? config.maxRetries ?? 3),
    // Size ceiling (M2): a provider that streams forever must not fill the disk.
    // Checked twice - once against Content-Length, once against bytes actually
    // received - because the header is a claim and the stream is evidence.
    maxBytes: Number(input.maxBytes ?? config.maxBytes ?? DEFAULT_MAX_BYTES),
    allowP2: input.allowP2 ?? config.allowP2 ?? true,
    allowP3: input.allowP3 ?? config.allowP3 ?? true,
    persistSnapshots: input.persistSnapshots !== false,
    // yt-dlp knobs. Paths are configuration, never constants: ffmpeg lives on
    // PATH here, on another path elsewhere, and a cookie jar is a credential the
    // user points at — its contents are never read, logged or returned.
    ytdlp: {
      python: input.ytdlp?.python ?? config.ytdlp?.python,
      ffmpegLocation: input.ytdlp?.ffmpegLocation ?? config.ytdlp?.ffmpegLocation ?? process.env.MEDIA_DL_FFMPEG_DIR ?? null,
      cookiesFile: input.ytdlp?.cookiesFile ?? config.ytdlp?.cookiesFile ?? process.env.MEDIA_DL_COOKIES ?? null,
      format: input.ytdlp?.format ?? config.ytdlp?.format,
      allowMerge: input.ytdlp?.allowMerge ?? config.ytdlp?.allowMerge ?? true,
      timeoutMs: Number(input.ytdlp?.timeoutMs ?? config.ytdlp?.timeoutMs ?? input.timeoutMs ?? config.timeoutMs ?? 120000),
    },
    onProgress: typeof input.onProgress === 'function' ? input.onProgress : null,
    signal: input.signal,
  };
}

/** Build the URL_EXPIRED envelope for a result whose tokens already aged out. */
/**
 * @param {ResolveResult} result
 * @param {{message?: string}} fresh
 * @returns {Promise<ResolveErrorEnvelope>}
 */
async function expiredError(result, fresh) {
  return probeBuildError({
    sourceUrl: result.source_url,
    code: 'URL_EXPIRED',
    message: fresh.message ?? `expired at ${result.expires_at}`,
    hint: 'expired_token',
    details: {
      expires_at: result.expires_at,
      resolved_at: result.resolved_at,
      ttl_s: result.ttl_s,
      detected_by: 'assertFresh(pre-flight, before the first byte)',
    },
    attempts: (result.provider_chain ?? []).map((/** @type {any} */ attempt, /** @type {number} */ index, /** @type {any[]} */ all) =>
      index === all.length - 1 ? { ...attempt, note: 'resolution succeeded, but the signed URLs had already expired' } : attempt,
    ),
  });
}

/** Wrap a download-stage failure in the contract error envelope. */
/**
 * @param {any} dl
 * @param {ResolveResult} result
 * @param {number} reResolves
 * @param {Record<string, any>} [inputMeta]
 * @returns {Promise<ResolveErrorEnvelope>}
 */
async function downloadError(dl, result, reResolves, inputMeta = {}) {
  /** @type {import('./types.mjs').Attempt|undefined} */
  const lastAttempt = (result.provider_chain ?? []).at(-1);
  const attempt = {
    provider: result.provider,
    host: safeHost(dl.url ?? ''),
    endpoint: null,
    outcome: dl.code === 'NETWORK_UNREACHABLE' ? 'unreachable' : 'error',
    error_code: dl.code,
    elapsed_ms: null,
    snapshot_ref: lastAttempt?.snapshot_ref ?? null,
    note: (dl.message ?? '').slice(0, 500),
  };
  return probeBuildError({
    sourceUrl: result.source_url,
    code: dl.code,
    message: dl.message,
    hint: dl.hint ?? null,
    details: {
      ...inputMeta,
      stage: dl.failure_stage ?? 'download',
      http_status: dl.http_status ?? null,
      needs_reparse: Boolean(dl.needs_reparse),
      kept_part: dl.kept_part ? relToWorkspace(dl.kept_part) : null,
      requests: dl.requests ?? [],
      download_attempts: dl.attempts ?? [],
      re_resolves: reResolves,
    },
    attempts: [...(result.provider_chain ?? []), attempt],
    stage: dl.failure_stage ?? 'download',
  });
}

/**
 * @param {ResolveErrorEnvelope} error
 * @param {{details?: any, resolve?: ResolveResult|null, asset?: any, reResolves?: number, download?: any}} [extra]
 * @returns {any}
 */
function failure(error, extra = {}) {
  return {
    ok: false,
    status: 'failed',
    error,
    details: extra.details ?? { input_raw: null, extracted_url: null, extraction: null },
    file: null,
    resolve: extra.resolve ?? null,
    asset: extra.asset ?? null,
    download: { re_resolves: extra.reResolves ?? 0, ...(extra.download ?? {}) },
    warnings: extra.resolve?.warnings?.map((warning) => warning.code) ?? [],
  };
}

/**
 * One complete transaction.
 *
 * @param {object} input
 * @param {string} input.url                  user-supplied link
 * @param {string|number} [input.quality]     'best' | number | '<n>p' | 'audio'
 * @param {string} [input.outDir]             defaults to <workspace>/dl
 * @param {boolean} [input.force]             re-download even if the file exists
 * @param {string} [input.replayFile]         offline snapshot instead of a live resolve
 * @param {object} [deps]                     test seams (resolveOnce / transfer / assertFresh)
 */
/**
 * @param {DownloadInput} [input]
 * @param {{resolveOnce?: any, transfer?: any, mergeTransfer?: any, assertFresh?: any}} [deps]
 * @returns {Promise<any>}
 */
export async function downloadOne(input = {}, deps = {}) {
  const opts = normalizeInput(input);

  // ---- input normalisation (pure, before any network decision) --------------
  // A share-sheet paste is prose with a URL inside it. Carving the URL out is not
  // the same as relaxing validation: the candidate still has to parse as an
  // http(s) URL with a host, and text without one stays INVALID_URL with zero
  // requests. `source_url` is the extracted URL — that is what actually gets
  // resolved — while the untouched paste is preserved as details.input_raw.
  const extracted = opts.replayFile
    ? { raw: opts.url, url: null, extraction: 'replay', reason: null }
    : extractFirstUrl(opts.url);
  const inputMeta = { ...describeInput(extracted), reason: extracted.reason };
  const targetUrl = extracted.url;

  const resolveOnce = deps.resolveOnce ?? (() => resolveChain({
    url: targetUrl ?? opts.url,
    replayFile: opts.replayFile,
    probeDir: opts.probeDir,
    timeoutMs: opts.timeoutMs,
    allowP2: opts.allowP2,
    allowP3: opts.allowP3,
    persistSnapshots: opts.persistSnapshots,
    ytdlp: opts.ytdlp,
  }));
  const transfer = deps.transfer ?? downloadAsset;
  const mergeTransfer = deps.mergeTransfer ?? ytDlpDownload;
  const assertFresh = deps.assertFresh ?? probeAssertFresh;

  /**
   * A rendition whose bytes only exist after yt-dlp muxes two streams cannot go
   * through the HTTP engine — it would fetch half a video. Everything after the
   * transfer (magic, ffprobe, atomic rename) stays shared.
   */
  /**
   * @param {Asset} asset
   * @param {string} destPath
   * @returns {Promise<import('./types.mjs').TransferResult>}
   */
  const fetchAsset = (asset, destPath) =>
    serialized(() => {
      if (asset.delivery === 'ytdlp-merge') {
        return mergeTransfer({
          url: targetUrl ?? opts.url,
          destPath,
          format: opts.ytdlp.format,
          ffmpegLocation: opts.ytdlp.ffmpegLocation,
          cookiesFile: opts.ytdlp.cookiesFile,
          python: opts.ytdlp.python,
          timeoutMs: opts.ytdlp.timeoutMs,
          onProgress: opts.onProgress,
        });
      }
      return transfer({
        asset,
        destPath,
        force: opts.force,
        maxRetries: opts.maxRetries,
        timeoutMs: opts.downloadTimeoutMs,
        maxBytes: opts.maxBytes,
        signal: opts.signal,
        onProgress: opts.onProgress,
      });
    });

  // ---- pre-flight: no URL in the input means no request may be spent.
  // An offline replay is exempt: the source link lives in the snapshot itself.
  if (!opts.replayFile && targetUrl === null) {
    // The contract's source_url is `minLength: 1`, and an empty paste has no link
    // to echo; a visible sentinel beats an invalid document. The untouched input
    // stays in details.input_raw, which is the field that carries the truth.
    const echo = extracted.raw === '' ? '(empty input)' : extracted.raw;
    const error = await probeBuildError({
      sourceUrl: echo,
      code: 'INVALID_URL',
      message: `input is not an http(s) URL: ${extracted.reason}`,
      hint: 'preflight',
      details: { input: extracted.raw, ...inputMeta },
      attempts: [
        {
          provider: 'xdown.api/ajaxSearch',
          host: null,
          endpoint: null,
          outcome: 'skipped',
          error_code: 'INVALID_URL',
          elapsed_ms: null,
          snapshot_ref: null,
          note: 'rejected before any network call',
        },
      ],
    });
    return failure(error, { details: inputMeta });
  }

  let reResolves = 0;

  // ---- ① resolve -----------------------------------------------------------
  let resolved = await resolveOnce({ url: targetUrl ?? opts.url });
  if (!resolved.ok) return failure(resolved.error, { details: inputMeta });

  let result = resolved.result;
  let fresh = await assertFresh(result);
  while (!fresh.ok && reResolves < MAX_RE_RESOLVE) {
    reResolves += 1;
    resolved = await resolveOnce({ url: targetUrl ?? opts.url });
    if (!resolved.ok) return failure(resolved.error, { reResolves, details: inputMeta });
    result = resolved.result;
    fresh = await assertFresh(result);
  }
  if (!fresh.ok) return failure(await expiredError(result, fresh), { reResolves, resolve: result, details: inputMeta });

  // ---- selection -----------------------------------------------------------
  let selection = selectAsset(result.assets, opts.quality);
  if (!selection.asset) {
    const error = await probeBuildError({
      sourceUrl: result.source_url,
      code: 'EXTRACTION_FAILED',
      message: selection.note ?? 'no suitable asset',
      hint: 'no_asset',
      details: { ...inputMeta, requested: selection.requested, assets: result.assets.length },
      attempts: result.provider_chain,
    });
    return failure(error, { reResolves, resolve: result, details: inputMeta });
  }

  // ---- ②③ transfer + land (single concurrency, freshness re-checked inside) --
  // chosen is assigned only after the guard above, so its non-nullness is a
  // fact the compiler can carry through the retry branch below.
  let chosen = /** @type {Asset} */ (selection.asset);
  let plan = await planDestination(result, chosen, opts.outDir);
  let dl = await fetchAsset(chosen, plan.path);

  // 403/410 or a magic mismatch: the *URL* is the suspect, so resolve again and
  // retry once with a freshly signed URL. The dead URL itself is never retried.
  if (!dl.ok && dl.needs_reparse && reResolves < MAX_RE_RESOLVE) {
    reResolves += 1;
    resolved = await resolveOnce({ url: targetUrl ?? opts.url });
    if (resolved.ok) {
      // Only adopt the fresh result once it is proven usable; otherwise the
      // failure must be reported against the result that produced the transfer.
      const freshAgain = await assertFresh(resolved.result);
      if (freshAgain.ok) {
        result = resolved.result;
        selection = selectAsset(result.assets, opts.quality);
        if (selection.asset) {
          chosen = selection.asset;
          plan = await planDestination(result, chosen, opts.outDir);
          dl = await fetchAsset(chosen, plan.path);
        }
      }
    }
  }

  if (!dl.ok) {
    return failure(await downloadError(dl, result, reResolves, inputMeta), {
      reResolves,
      details: inputMeta,
      resolve: result,
      asset: {
        label: chosen.label,
        quality: chosen.quality,
        quality_source: chosen.quality_source,
        ext: chosen.ext,
      },
      download: { attempts: dl.attempts ?? [], requests: dl.requests ?? [], selection },
    });
  }

  const verified = {
    at: new Date().toISOString(),
    http_status: dl.http_status ?? null,
    content_type: dl.content_type ?? null,
    declared_length: dl.declared_length ?? null,
    bytes: dl.bytes,
    sha256: dl.sha256,
    magic: dl.magic.map((hit) => ({ ext: hit.ext, name: hit.name, at: hit.at })),
    playable: dl.ffprobe ? true : null,
    measures: dl.ffprobe ?? null,
  };

  return {
    ok: true,
    status: dl.reused ? 'reused' : 'downloaded',
    // The extracted URL is what was resolved, so it is the honest source_url;
    // the untouched paste (and whether it had to be carved out) travels beside it
    // in `details`. A 'direct' extraction means the caller passed the URL itself.
    source_url: result.source_url,
    details: inputMeta,
    provider: result.provider,
    platform: result.platform,
    id: result.id,
    title: result.title,
    quality: chosen.quality,
    quality_source: chosen.quality_source,
    file: {
      path: dl.path,
      rel_path: relToWorkspace(dl.path, opts.workspaceRoot),
      name: plan.name,
      ext: chosen.ext,
      bytes: dl.bytes,
      sha256: dl.sha256,
      magic: verified.magic,
      playable: verified.playable,
      measures: dl.ffprobe ?? null,
      verified,
    },
    asset: {
      label: chosen.label,
      labels: chosen.labels,
      quality: chosen.quality,
      quality_source: chosen.quality_source,
      ext: chosen.ext,
      url: chosen.url,
      source_url: chosen.source_url,
      expires_at: chosen.expires_at,
      suggested_filename: chosen.suggested_filename,
    },
    selection: {
      requested: selection.requested,
      match: selection.match,
      note: selection.note,
      assets_considered: result.assets.length,
    },
    resolve: result,
    download: {
      reused: dl.reused,
      redirects: dl.redirects ?? 0,
      re_resolves: reResolves,
      requests: dl.requests ?? [],
      attempts: dl.attempts ?? [],
      progress_events: dl.progress ?? [],
      ffprobe_available: dl.ffprobe_available ?? false,
      ffprobe_error: dl.ffprobe_error ?? null,
    },
    warnings: result.warnings.map((/** @type {import('./types.mjs').Warning} */ warning) => warning.code),
  };
}

export { DEFAULT_OUT_DIR };
