// P2 — yt-dlp as a first-class provider, not a leftover fallback.
//
// Two jobs, deliberately separated so both are testable without a network:
//
//   buildYtDlpArgs()      pure: the exact argv for a mode (JSON probe / download)
//   classifyYtDlpFailure() pure: process outcome -> contract meaning
//   mapYtDlpVideo()       pure: yt-dlp's -J object -> ResolveResult renditions
//   ytDlpResolve()        runs the probe and wraps the above
//   ytDlpDownload()       runs the transfer, including ffmpeg muxing
//
// Why yt-dlp is a *provider* and not just an extractor: for a YouTube/Instagram/
// Bilibili link the two P1 sites answer 326 ("this belongs to Twitter, use
// xdown.app") — a skip under CONTRACT.md §3.4.1, but still a request spent on a
// site that cannot help. The chain therefore orders providers by platform
// (§6.4.1), not by preference.
//
// Measured on this PC (2026-12-09, CONTRACT.md §8): yt-dlp 2026.12.06 times out
// on v.douyin.com and gets ConnectionReset (10054) on x.com — the same domains
// the P1 sites proxy for. So on this host yt-dlp is *not* a fallback that works
// for the P1 platforms, and nothing here claims otherwise. Its value is the other
// direction: a reachable network (a phone with a working tunnel, a desktop with a
// proxy) unlocks the sites P1 never covered.

import { runCaptured } from '../exec.mjs';
import { rejectUnsafeUrl } from '../net-guard.mjs';
import { assembleResult, qualityFromGeometry } from '../assemble.mjs';
import { loadProbeLib } from '../paths.mjs';

const ALLOWED_FORMATS = new Set(['mp4', 'webm', 'm4a', 'mp3']);
const SEGMENTED = /m3u8|dash|ism|frag/i;
const SAFE_HEADERS = new Set(['user-agent', 'referer', 'origin', 'accept', 'accept-language']);

/** Default selector: best video + best audio, falling back to best combined. */
export const DEFAULT_FORMAT = 'bv*+ba/b';
export const DEFAULT_MERGE_FORMAT = 'mp4';

/**
 * Build the argv passed to the Python interpreter. Pure: no I/O, no clock, no
 * environment reads — the caller injects every value that could vary.
 *
 * `--cookies` receives a PATH. The file's contents are never read by this module,
 * never passed on a command line in any other form, and never recorded in a
 * result — a cookie jar is a credential.
 */
/**
 * @typedef {object} YtDlpArgsOptions
 * @property {string} [url]
 * @property {'json'|'download'} [mode]
 * @property {string} [format]
 * @property {string} [mergeFormat]
 * @property {string|null} [outputTemplate]
 * @property {boolean} [noPlaylist]
 * @property {number} [socketTimeout]
 * @property {number} [retries]
 * @property {string|null} [cookiesFile]
 * @property {string|null} [ffmpegLocation]
 * @property {string[]} [extraArgs]
 */

/**
 * @param {YtDlpArgsOptions} [options]
 * @returns {string[]}
 */
export function buildYtDlpArgs({
  url,
  mode = 'json',
  format = DEFAULT_FORMAT,
  mergeFormat = DEFAULT_MERGE_FORMAT,
  outputTemplate = null,
  noPlaylist = true,
  socketTimeout = 20,
  retries = 1,
  cookiesFile = null,
  ffmpegLocation = null,
  extraArgs = [],
} = {}) {
  if (!url) throw new Error('buildYtDlpArgs needs a url');
  const args = ['-m', 'yt_dlp'];

  if (mode === 'json') {
    args.push('-J', '--no-warnings', '--no-progress');
  } else if (mode === 'download') {
    args.push(
      '-f',
      format,
      '--merge-output-format',
      mergeFormat,
      '--no-warnings',
      '--no-progress',
      '--no-part', // no leftover .part from yt-dlp: our engine owns atomic landing
    );
    if (outputTemplate) args.push('-o', outputTemplate);
  } else {
    throw new Error(`unknown yt-dlp mode: ${mode}`);
  }

  if (noPlaylist) args.push('--no-playlist');
  args.push('--socket-timeout', String(socketTimeout), '--retries', String(retries));
  if (mode === 'download' && ffmpegLocation) args.push('--ffmpeg-location', ffmpegLocation);
  // A path, not a payload. See the note above.
  if (cookiesFile) args.push('--cookies', cookiesFile);
  for (const extra of extraArgs) args.push(String(extra));

  args.push(url);
  return args;
}

/**
 * Map a process outcome onto the contract's vocabulary. Pure, so every branch is
 * testable from a fake stderr string — no interpreter, no network.
 *
 * Shapes:
 *   unavailable -> provider recorded as `skipped` (we could not even run it)
 *   unsupported -> provider recorded as `skipped` (wrong-site, NOT a bad link)
 *   error       -> a real contract code (see below)
 *
 * `unsupported` and `unavailable` must never become INVALID_URL: on the P1 side
 * that exact mistake let a sibling site's 326 overwrite a genuine NOT_FOUND
 * (CONTRACT.md §3.4.1), and the same trap exists here.
 */
/**
 * @typedef {object} FailureInput
 * @property {unknown} [spawnError]
 * @property {boolean} [timedOut]
 * @property {number|null} [code]
 * @property {string} [stderr]
 */

/**
 * @typedef {object} ClassifiedFailure
 * @property {'unavailable'|'unsupported'|'error'} kind
 * @property {string|null} code
 * @property {string} hint
 * @property {string} message
 * @property {Record<string, unknown>} details
 */

/**
 * @param {FailureInput} [input]
 * @returns {ClassifiedFailure}
 */
export function classifyYtDlpFailure({ spawnError, timedOut, code, stderr } = {}) {
  if (spawnError) {
    const failure = /** @type {{code?: string, message?: string}} */ (spawnError);
    const errno = failure.code ?? null;
    if (errno === 'ENOENT' || errno === 'EACCES' || errno === 'EPERM' || errno === 'SPAWN_DENIED') {
      return {
        kind: 'unavailable',
        code: null,
        hint: 'ytdlp_not_installed',
        message: `yt-dlp could not be started (${errno}); this provider is declared but not installed here`,
        details: { errno },
      };
    }
    return {
      kind: 'error',
      code: 'NETWORK_UNREACHABLE',
      hint: errno ?? 'spawn_failed',
      message: `cannot start yt-dlp: ${failure.message ?? errno}`,
      details: { errno },
    };
  }

  if (timedOut) {
    return {
      kind: 'error',
      code: 'NETWORK_UNREACHABLE',
      hint: 'timeout',
      message: 'yt-dlp timed out before producing a result',
      details: {},
    };
  }

  const text = String(stderr ?? '');
  const tail = text.trim().split('\n').filter(Boolean).slice(-1)[0] ?? '';

  // Wrong site, not a bad link. yt-dlp says this for every host it has no
  // extractor for, including the two P1 platforms' own pages behind a proxy.
  if (/Unsupported URL|no suitable InfoExtractor|is not a valid URL|Unsupported site/i.test(text)) {
    return {
      kind: 'unsupported',
      code: null,
      hint: 'ytdlp_unsupported_site',
      message: tail || 'yt-dlp has no extractor for this site',
      details: {},
    };
  }

  // Explicit upstream verdicts. Kept narrow on purpose: a loose match here would
  // invent a terminal code (which stops the chain) out of ordinary noise.
  if (/Private video|This video is private|login required|Sign in to confirm|age-restricted|members-only|requires authentication/i.test(text)) {
    return { kind: 'error', code: 'PRIVATE', hint: 'ytdlp_login_required', message: tail || 'yt-dlp reported a login wall', details: {} };
  }
  if (/Video unavailable|This video is not available|has been removed|HTTP Error 404|not found|no longer available/i.test(text)) {
    return { kind: 'error', code: 'NOT_FOUND', hint: 'ytdlp_not_found', message: tail || 'yt-dlp reported the media is gone', details: {} };
  }

  return {
    kind: 'error',
    code: 'EXTRACTION_FAILED',
    hint: code === 0 ? 'ytdlp_no_output' : 'ytdlp_failed',
    message: tail || `yt-dlp exited with ${code}`,
    details: { exit: code ?? null },
  };
}

/**
 * @param {unknown} raw
 * @returns {Record<string,string>}
 */
export function filterHeaders(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, value] of Object.entries(/** @type {Record<string, unknown>} */ (raw ?? {}))) {
    if (SAFE_HEADERS.has(name.toLowerCase()) && typeof value === 'string') out[name] = value.slice(0, 1024);
  }
  return out;
}

/**
 * @param {unknown} url
 * @returns {string|null}
 */
export function expiryFromUrl(url) {
  try {
    const parsed = new URL(String(url));
    for (const key of ['expire', 'expires', 'exp', 'Expires']) {
      const raw = parsed.searchParams.get(key);
      if (!raw || !/^\d{9,13}$/.test(raw)) continue;
      const ms = raw.length <= 10 ? Number(raw) * 1000 : Number(raw);
      return new Date(ms).toISOString();
    }
  } catch {}
  return null;
}

/**
 * @param {unknown} w
 * @param {unknown} h
 * @returns {number|null}
 */
const shortSide = (w, h) => {
  const width = Number(w);
  const height = Number(h);
  return width > 0 && height > 0 && width <= 16384 && height <= 16384 ? Math.min(width, height) : null;
};

/**
 * One yt-dlp video object → ResolveResult rendition descriptors. Pure.
 *
 * Renditions are kept flat and honest:
 *   * progressive (video+audio in one file)  -> delivery 'http', our engine fetches it
 *   * audio-only                             -> delivery 'http', quality not_applicable
 *   * video-only + audio-only needed         -> ONE synthetic 'ytdlp-merge' rendition
 *
 * The merge descriptor exists because those bytes do not exist at any URL: only
 * yt-dlp + ffmpeg can produce them. Pretending otherwise would hand the download
 * engine a URL that streams half a video.
 */
/**
 * @typedef {object} MappedVideo
 * @property {any[]} descriptors
 * @property {number} skippedSegments
 * @property {number} rejectedExt
 * @property {number} formatCount
 * @property {boolean} merged
 */

/**
 * @param {any} video
 * @param {{allowMerge?: boolean}} [options]
 * @returns {MappedVideo}
 */
export function mapYtDlpVideo(video, { allowMerge = true } = {}) {
  const formats = Array.isArray(video?.formats) ? video.formats : [];
  const descriptors = [];
  let skippedSegments = 0;
  let rejectedExt = 0;

  let bestProgressive = null;
  let bestVideoOnly = null;
  let bestAudio = null;

  for (const format of formats) {
    if (!format || typeof format.url !== 'string' || format.url === '') continue;
    const ext = String(format.ext ?? '').toLowerCase();
    if (!ALLOWED_FORMATS.has(ext)) {
      rejectedExt += 1;
      continue;
    }
    if (SEGMENTED.test(String(format.protocol ?? ''))) {
      skippedSegments += 1;
      continue;
    }

    // `vcodec`/`acodec` may be absent on some extractors; fall back to the fields
    // that imply the track exists rather than silently calling it audio.
    const hasVideo = format.vcodec !== 'none' && (format.vcodec != null || Number(format.width) > 0);
    const hasAudio =
      format.acodec !== 'none' && (format.acodec != null || Number(format.abr) > 0 || Number(format.audio_channels) > 0);
    const quality = hasVideo ? shortSide(format.width, format.height) : null;

    const descriptor = {
      id: video?.id ?? null,
      url: format.url,
      source_url: format.url,
      ext,
      quality,
      quality_source: hasVideo ? (quality != null ? 'provider-metadata' : 'unknown') : 'not_applicable',
      quality_from: quality != null ? 'provider-metadata' : null,
      label: `yt-dlp ${format.format_id ?? '?'}${hasVideo && quality != null ? ` ${quality}p` : ''}${hasVideo && !hasAudio ? ' video-only' : ''}${!hasVideo ? ' audio' : ''} ${ext}`,
      filename: null,
      headers: filterHeaders(format.http_headers),
      via: 'direct',
      delivery: 'http',
      expires_at: expiryFromUrl(format.url),
      ttl_s: null,
      is_hd_hint: false,
      label_quality_hint: null,
    };

    if (hasVideo && hasAudio) {
      if (!bestProgressive || (quality ?? 0) > (bestProgressive.quality ?? 0)) bestProgressive = descriptor;
    } else if (hasVideo && !hasAudio) {
      if (!bestVideoOnly || (quality ?? 0) > (bestVideoOnly.quality ?? 0)) bestVideoOnly = descriptor;
    } else if (!hasVideo && hasAudio) {
      if (!bestAudio) bestAudio = descriptor;
    }

    // Video-only renditions are not offered as standalone assets: half a file is
    // not a downloadable rendition for a user. They surface only via the merge.
    if (hasVideo && !hasAudio) continue;
    descriptors.push(descriptor);
  }

  let merge = null;
  if (allowMerge && bestVideoOnly && bestAudio) {
    const mergeQuality = bestVideoOnly.quality;
    // Only when merging actually buys something over the progressive file.
    if (mergeQuality != null && (!bestProgressive || mergeQuality > (bestProgressive.quality ?? 0))) {
      merge = {
        id: video?.id ?? null,
        url: bestVideoOnly.url,
        source_url: bestVideoOnly.url,
        ext: 'mp4',
        quality: mergeQuality,
        quality_source: 'provider-metadata',
        quality_from: 'provider-metadata',
        label: `yt-dlp ${mergeQuality}p mp4 (video+audio merge)`,
        filename: null,
        headers: bestVideoOnly.headers,
        via: 'direct',
        delivery: 'ytdlp-merge',
        expires_at: bestVideoOnly.expires_at ?? null,
        ttl_s: null,
        is_hd_hint: false,
        label_quality_hint: null,
      };
      descriptors.push(merge);
    }
  }

  if (descriptors.length === 0 && typeof video?.url === 'string' && video.url !== '') {
    const ext = String(video.ext ?? 'mp4').toLowerCase();
    const geometry = qualityFromGeometry(video.width, video.height);
    descriptors.push({
      id: video.id ?? null,
      url: video.url,
      source_url: video.url,
      ext: ALLOWED_FORMATS.has(ext) ? ext : 'mp4',
      quality: geometry.quality,
      quality_source: geometry.source,
      quality_from: geometry.quality != null ? 'provider-metadata' : null,
      label: `yt-dlp ${video.format_id ?? 'best'}`,
      via: 'direct',
      delivery: 'http',
      headers: {},
      expires_at: expiryFromUrl(video.url),
    });
  }

  return { descriptors, skippedSegments, rejectedExt, formatCount: formats.length, merged: Boolean(merge) };
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

const YTDLP_TIMEOUT_MS = 120000;

/**
 * One classification, one status. `unavailable` and `unsupported` are both
 * *skips* — neither is a verdict about the link — so the chain records them and
 * moves on instead of inventing INVALID_URL.
 */
/**
 * @typedef {object} YtDlpOutcome
 * @property {'ok'|'skipped'|'error'} status
 * @property {any} [result]
 * @property {any[]} [descriptors]
 * @property {string} [reason]
 * @property {string|null} [code]
 * @property {string} [hint]
 * @property {string} [message]
 * @property {any} [details]
 */

/**
 * @param {ClassifiedFailure} classified
 * @returns {YtDlpOutcome}
 */
export function withStatus(classified) {
  if (classified.kind === 'unavailable') return { ...classified, status: 'skipped', reason: 'not_installed' };
  if (classified.kind === 'unsupported') return { ...classified, status: 'skipped', reason: 'unsupported_site' };
  return { ...classified, status: 'error' };
}

/**
 * @typedef {object} YtDlpResolveOptions
 * @property {string} url
 * @property {string} [python]
 * @property {number} [timeoutMs]
 * @property {string|null} [cookiesFile]
 * @property {string|null} [ffmpegLocation]
 * @property {boolean} [allowMerge]
 * @property {typeof runCaptured} [run] injection seam — same one `ytDlpDownload`
 *   has always had. Without it the assembly below (descriptors -> ResolveResult,
 *   and `validId()`) was unreachable from a test, so only the failure paths of
 *   this function were ever executed.
 */


/**
 * Probe a URL. Returns a discriminated outcome instead of throwing or overloading
 * one error code with three different meanings:
 *   { status:'ok', result, descriptors }
 *   { status:'skipped', reason:'not_installed'|'unsupported_site'|'no_formats', message }
 *   { status:'error', code, message, hint, details }
 *
 * @param {YtDlpResolveOptions} options
 * @returns {Promise<YtDlpOutcome>}
 */
export async function ytDlpResolve({
  url,
  python = process.env.MEDIA_DL_PYTHON || 'python',
  timeoutMs = YTDLP_TIMEOUT_MS,
  cookiesFile = null,
  ffmpegLocation = null,
  allowMerge = true,
  run = runCaptured,
}) {
  // SSRF gate before the interpreter is even spawned: yt-dlp would happily fetch
  // `http://127.0.0.1:8080/admin` on our behalf.
  const unsafe = rejectUnsafeUrl(url);
  if (unsafe) return { status: 'error', code: unsafe.code, hint: unsafe.hint, message: unsafe.message, details: unsafe.details };

  const { detectPlatform } = await loadProbeLib('lib/derive.mjs');

  const args = buildYtDlpArgs({ url, mode: 'json', cookiesFile, ffmpegLocation, socketTimeout: 20, retries: 1 });

  let runOut;
  try {
    runOut = await run(python, args, { timeoutMs });
  } catch (error) {
    return withStatus(classifyYtDlpFailure({ spawnError: error }));
  }

  let json;
  try {
    json = JSON.parse(runOut.stdout);
  } catch {
    return withStatus(classifyYtDlpFailure({ code: runOut.code, timedOut: runOut.timedOut, stderr: runOut.stderr }));
  }

  // `JSON.parse('null')` is legal JSON and yields null; treat any non-object as a
  // provider that produced nothing rather than crashing on `.entries`.
  if (json === null || typeof json !== 'object') {
    return withStatus(classifyYtDlpFailure({ code: runOut.code ?? 0, stderr: runOut.stderr }));
  }

  // A playlist URL is not a single video; take the first entry and say so.
  let video = json;
  if (Array.isArray(json.entries) && json.entries.length > 0) video = json.entries.find(Boolean) ?? json;

  const { descriptors, skippedSegments, rejectedExt, formatCount, merged } = mapYtDlpVideo(video, { allowMerge });

  if (descriptors.length === 0) {
    return {
      status: 'skipped',
      reason: skippedSegments > 0 ? 'segmented_only' : 'no_formats',
      code: null,
      hint: skippedSegments > 0 ? 'segmented_streams_only' : 'no_downloadable_format',
      message:
        skippedSegments > 0
          ? `yt-dlp exposed only segmented streams (${skippedSegments}); this engine transfers whole files and will not fake progress over HLS/DASH`
          : 'yt-dlp reported no downloadable format',
      details: { formats: formatCount, skipped_segments: skippedSegments, rejected_ext: rejectedExt },
    };
  }

  const warnings = [];
  if (skippedSegments > 0) {
    warnings.push({
      code: 'P2_SEGMENTED_STREAMS_SKIPPED',
      message: `${skippedSegments} HLS/DASH rendition(s) ignored: this engine transfers whole files, it does not stitch segments`,
    });
  }
  if (merged) {
    warnings.push({
      code: 'P2_REQUIRES_FFMPEG',
      message: 'the highest rendition is video+audio separate streams; fetching it needs yt-dlp with ffmpeg, not a plain HTTP GET',
    });
  }

  const result = await assembleResult({
    sourceUrl: url,
    platform: detectPlatform(url),
    provider: 'yt-dlp',
    assets: descriptors.map((descriptor) => ({ ...descriptor, id: validId(video.id) })),
    attempts: [
      {
        provider: 'yt-dlp',
        host: null,
        endpoint: 'python -m yt_dlp -J',
        outcome: 'ok',
        error_code: null,
        elapsed_ms: null,
        snapshot_ref: null,
        note: `assets=${descriptors.length} from yt-dlp JSON (no snapshot: this provider is not a byte-captured HTTP response)`,
      },
    ],
    parsed: {
      title: typeof video.title === 'string' ? video.title : null,
      author: typeof video.uploader === 'string' ? video.uploader : typeof video.channel === 'string' ? video.channel : null,
      duration_s: Number.isFinite(video.duration) ? video.duration : null,
      cover: typeof video.thumbnail === 'string' ? video.thumbnail : null,
      id: validId(video.id),
      warnings,
      stats: { provider: 'yt-dlp', formats: formatCount, distinct: descriptors.length, skipped_segments: skippedSegments, merged },
    },
  });

  return { status: 'ok', result, descriptors };
}

/**
 * Fetch the rendition yt-dlp alone can produce (video+audio muxed by ffmpeg).
 *
 * Returns the same shape the HTTP engine returns, so the caller verifies and
 * lands it identically — the merged file is magic-checked like any other, because
 * `--merge-output-format mp4` is a request, not a guarantee.
 */
/**
 * @typedef {object} YtDlpDownloadOptions
 * @property {string} url
 * @property {string} destPath
 * @property {string} [python]
 * @property {string} [format]
 * @property {string} [mergeFormat]
 * @property {string|null} [ffmpegLocation]
 * @property {string|null} [cookiesFile]
 * @property {number} [timeoutMs]
 * @property {((event: import('../types.mjs').ProgressEvent) => void)|null} [onProgress]
 * @property {typeof runCaptured} [run]
 */

/**
 * @param {YtDlpDownloadOptions} options
 * @returns {Promise<any>}
 */
export async function ytDlpDownload({
  url,
  destPath,
  python = process.env.MEDIA_DL_PYTHON || 'python',
  format = DEFAULT_FORMAT,
  mergeFormat = DEFAULT_MERGE_FORMAT,
  ffmpegLocation = null,
  cookiesFile = null,
  timeoutMs = 600000,
  onProgress = null,
  run = runCaptured,
}) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { detectMagic, ffprobeFile, readHead, sha256File } = await import('../verify.mjs');

  // Same gate for the transfer: the merge path must not become the way around it.
  const unsafe = rejectUnsafeUrl(url);
  if (unsafe) {
    return {
      ok: false,
      code: unsafe.code,
      hint: unsafe.hint,
      message: unsafe.message,
      failure_stage: 'download',
      requests: [],
      attempts: [{ attempt: 0, outcome: 'ssrf_blocked' }],
    };
  }

  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const stem = path.basename(destPath).replace(/\.[^.]+$/, '');
  // yt-dlp decides the final container, so ask for a template and pick up
  // whatever it produced. The `.ytdlp` segment matters: it guarantees the
  // produced path is never the destination path, so a product that fails magic
  // verification can be rejected without ever having occupied the target name.
  const prefix = `${stem}.ytdlp.`;
  const template = path.join(dir, `${prefix}%(ext)s`);
  // Drop anything a previous attempt left behind, so a stale file cannot be
  // mistaken for this run's output.
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(prefix)) fs.rmSync(path.join(dir, name), { force: true });
  }
  const args = buildYtDlpArgs({
    url,
    mode: 'download',
    format,
    mergeFormat,
    outputTemplate: template,
    cookiesFile,
    ffmpegLocation,
  });

  if (onProgress) onProgress({ phase: 'ytdlp-start', format, merge_format: mergeFormat });

  let runOut;
  try {
    runOut = await run(python, args, { timeoutMs });
  } catch (error) {
    const classified = classifyYtDlpFailure({ spawnError: error });
    return {
      ok: false,
      code: classified.code ?? 'EXTRACTION_FAILED',
      hint: classified.hint,
      message: classified.message,
      failure_stage: 'download',
      requests: [],
      attempts: [{ attempt: 1, outcome: 'ytdlp_spawn_failed', error: classified.hint }],
    };
  }

  if (runOut.code !== 0 || runOut.timedOut) {
    const classified = classifyYtDlpFailure({ code: runOut.code, timedOut: runOut.timedOut, stderr: runOut.stderr });
    return {
      ok: false,
      code: classified.code ?? 'EXTRACTION_FAILED',
      hint: classified.hint,
      message: classified.message,
      failure_stage: 'download',
      requests: [],
      attempts: [{ attempt: 1, outcome: 'ytdlp_failed', exit: runOut.code, timed_out: Boolean(runOut.timedOut) }],
    };
  }

  // Whatever yt-dlp actually wrote: `<stem>.ytdlp.<ext>` (merged or single-file).
  const candidates = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && !name.endsWith('.part'))
    .map((name) => path.join(dir, name));
  if (candidates.length === 0) {
    return {
      ok: false,
      code: 'EXTRACTION_FAILED',
      hint: 'ytdlp_no_output_file',
      message: 'yt-dlp exited 0 but wrote no file matching the output template',
      failure_stage: 'download',
      requests: [],
      attempts: [{ attempt: 1, outcome: 'no_output' }],
    };
  }
  candidates.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
  const produced = /** @type {string} */ (candidates[0]);

  const head = readHead(produced, 16);
  const { hits, media } = await detectMagic(head);
  if (!media) {
    return {
      ok: false,
      code: 'EXTRACTION_FAILED',
      hint: 'magic_mismatch',
      message: `yt-dlp produced bytes that are not media: ${hits.map((hit) => hit.name).join(', ') || 'no known signature'}`,
      failure_stage: 'verify',
      requests: [],
      attempts: [{ attempt: 1, outcome: 'magic_mismatch', file: path.basename(produced) }],
      kept_part: produced,
      needs_reparse: false,
    };
  }

  const bytes = fs.statSync(produced).size;
  const sha256 = await sha256File(produced);
  const probe = await ffprobeFile(produced);

  // Atomic land: rename the produced file onto the requested path.
  fs.rmSync(destPath, { force: true });
  fs.renameSync(produced, destPath);

  return {
    ok: true,
    reused: false,
    path: destPath,
    part_path: `${destPath}.part`,
    bytes,
    sha256,
    magic: hits,
    media,
    http_status: null,
    content_type: null,
    declared_length: null,
    requests: [],
    attempts: [{ attempt: 1, outcome: 'ytdlp_merged', bytes, produced: path.basename(produced) }],
    progress: [],
    redirects: 0,
    ffprobe: probe.measures,
    ffprobe_available: probe.available,
    ffprobe_error: probe.error,
  };
}
