// The download engine (stage ② transfer + ③ land of the five-stage pipeline).
//
// Requirements this file exists to satisfy, each with the failure it prevents:
//   * assertFresh before the first byte — the caller does it; a cached URL that
//     aged out must become a re-resolve, never a silent 403 loop;
//   * Range resume through `<file>.part` — a dropped connection at 90% must not
//     restart the transfer;
//   * manual redirects, max 5 — `fetch`'s automatic policy hides how many hops a
//     signed gateway used, and a redirect loop must end in an error, not a hang;
//   * exponential backoff, max 3 — third-party CDNs fail transiently;
//   * single concurrency — the contract forbids parallel scraping;
//   * a byte ceiling — a provider that streams forever must not fill the disk;
//   * magic-number verification — HTTP 200 + non-zero length is not proof that
//     the bytes are media (the gateways answer errors with HTML);
//   * `.part` + atomic rename — a half-written file must never look finished;
//   * filename sanitisation — upstream names carry `[]`, `&nbsp;`, `../`.
//
// What it deliberately does NOT do: retry a dead signed URL. 403/410 means the
// token expired; the only correct action is a fresh resolve (CONTRACT §4.3).
//
// Streaming, not buffering: the body goes web-stream → Transform → file stream,
// so peak memory is one chunk regardless of file size. Nothing here ever calls
// `Buffer.concat` on the body.

import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { detectMagic, ffprobeFile, readHead, sha256File } from './verify.mjs';

/** @typedef {import('./types.mjs').Asset} Asset */
/** @typedef {import('./types.mjs').TransferResult} TransferResult */
/** @typedef {import('./types.mjs').TransferSuccess} TransferSuccess */
/** @typedef {import('./types.mjs').TransferFailure} TransferFailure */
/** @typedef {import('./types.mjs').ProgressEvent} ProgressEvent */
/** @typedef {import('./types.mjs').HttpRequestRecord} HttpRequestRecord */
/** @typedef {import('./types.mjs').TransferAttempt} TransferAttempt */
/** @typedef {import('./types.mjs').ErrorCode} ErrorCode */

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/** 2 GiB. Above every real short-video rendition, below "a redirect into a disk-filler". */
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;

// ---- single-concurrency gate ------------------------------------------------
// Module-level so *every* caller (tool, CLI, tests) shares one queue. The
// contract's <=1 request/second rule is about the third-party sites; this gate
// is about not running two 2 GB transfers against them at once.
/** @type {Promise<unknown>} */
let tail = Promise.resolve();

/**
 * Run `task` after every previously queued task settles, and return its value.
 * Generic so a caller keeps its own result type instead of collapsing to void.
 *
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export function serialized(task) {
  const run = tail.then(task, task);
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * @param {number} ms
 * @param {AbortSignal|undefined} [signal]
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * @param {AbortSignal|undefined} signal
 * @param {number} timeoutMs
 * @returns {AbortSignal}
 */
function composedSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * @param {string} file
 * @returns {number}
 */
function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * @param {string|null} value
 * @returns {{start: number, end: number, total: number|null}|null}
 */
function parseContentRange(value) {
  const match = String(value ?? '').match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  };
}

/**
 * @typedef {object} OpenStreamOptions
 * @property {Record<string,string>} [headers]
 * @property {number} [rangeFrom]
 * @property {number} [timeoutMs]
 * @property {AbortSignal} [signal]
 */

/**
 * @typedef {{response: Response, finalUrl: string, redirects: number}
 *          |{tooManyRedirects: true, redirects: number, finalUrl: string}} OpenedStream
 */

/**
 * One GET, following redirects manually so the hop count is provable.
 *
 * @param {string} url
 * @param {OpenStreamOptions} options
 * @returns {Promise<OpenedStream>}
 */
async function openStream(url, options) {
  const { headers = {}, rangeFrom = 0, timeoutMs = 90000, signal } = options;
  let current = url;
  let redirects = 0;
  for (;;) {
    /** @type {Record<string,string>} */
    const requestHeaders = { ...headers };
    if (rangeFrom > 0) requestHeaders.Range = `bytes=${rangeFrom}-`;
    const response = await fetch(current, {
      method: 'GET',
      headers: requestHeaders,
      redirect: 'manual',
      signal: composedSignal(signal, timeoutMs),
    });
    if (!REDIRECT_STATUS.has(response.status)) return { response, finalUrl: current, redirects };
    const location = response.headers.get('location');
    try {
      await response.body?.cancel();
    } catch {}
    if (!location) return { response, finalUrl: current, redirects };
    if (redirects >= MAX_REDIRECTS) return { tooManyRedirects: true, redirects, finalUrl: current };
    redirects += 1;
    current = new URL(location, current).toString();
  }
}

/**
 * @typedef {object} DownloadOptions
 * @property {Asset} [asset]
 * @property {string} [destPath]
 * @property {boolean} [force]
 * @property {number} [maxRetries]
 * @property {number} [timeoutMs]
 * @property {number} [maxBytes]
 * @property {AbortSignal} [signal]
 * @property {((event: ProgressEvent) => void)|null} [onProgress]
 * @property {boolean} [allowResume]
 * @property {boolean} [probeWithFfprobe]
 */

/**
 * A failure raised before any byte is written.
 *
 * @param {{code: ErrorCode, hint: string, message: string, stage: string, [key: string]: unknown}} input
 * @returns {TransferFailure}
 */
function fail(input) {
  const { code, hint, message, stage, ...rest } = input;
  return {
    ok: false,
    code,
    hint,
    message,
    failure_stage: stage,
    requests: /** @type {HttpRequestRecord[]} */ (rest.requests ?? []),
    attempts: /** @type {TransferAttempt[]} */ (rest.attempts ?? []),
    ...rest,
  };
}

/**
 * Transfer one asset to `destPath`.
 *
 * @param {DownloadOptions} [options]
 * @returns {Promise<TransferResult>}
 */
export async function downloadAsset(options = {}) {
  const {
    asset,
    destPath,
    force = false,
    maxRetries = 3,
    timeoutMs = 90000,
    maxBytes = DEFAULT_MAX_BYTES,
    signal,
    onProgress,
    allowResume = true,
    probeWithFfprobe = true,
  } = options;

  if (!asset || typeof asset.url !== 'string' || typeof destPath !== 'string' || destPath === '') {
    return fail({ code: 'EXTRACTION_FAILED', hint: 'no_asset_url', message: 'asset has no downloadable url', stage: 'download' });
  }
  // Narrowed once, into names the nested closure can rely on: TypeScript does not
  // carry a narrowing of destructured parameters into a later-declared function.
  const source = asset;
  const target = destPath;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const partPath = `${target}.part`;

  /** @type {ProgressEvent[]} */
  const progress = [];
  let lastEmit = 0;
  /** @param {ProgressEvent} event */
  const emit = (event) => {
    progress.push(event);
    if (progress.length > 128) progress.splice(1, 1);
    if (typeof onProgress === 'function') {
      try {
        onProgress(event);
      } catch {}
    }
  };

  // Cancellation must not leave a half file that looks resumable-but-poisoned.
  // The signal can fire at any await; the cleanup is idempotent and runs once.
  let cancelled = false;
  const onAbort = () => {
    if (cancelled) return;
    cancelled = true;
    fs.rmSync(partPath, { force: true });
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  try {
    return await transfer();
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
    if (signal?.aborted) onAbort();
  }

  /** @returns {Promise<TransferResult>} */
  async function transfer() {
    /** @type {HttpRequestRecord[]} */
    const requests = [];
    /** @type {TransferAttempt[]} */
    const attempts = [];
    let redirectsTotal = 0;

    // A finished file is a legitimate answer: reuse it, do not spend the transfer.
    if (!force && fs.existsSync(target) && sizeOf(target) > 0) {
      const bytes = sizeOf(target);
      const magic = await detectMagic(readHead(target, 16));
      const sha256 = await sha256File(target);
      const probe = probeWithFfprobe ? await ffprobeFile(target) : { ok: false, available: false, error: 'disabled', measures: null };
      return {
        ok: true,
        reused: true,
        path: target,
        part_path: partPath,
        bytes,
        sha256,
        magic: magic.hits,
        media: magic.media,
        http_status: null,
        content_type: null,
        declared_length: null,
        requests: [],
        attempts: [{ attempt: 0, outcome: 'reused existing file', bytes }],
        progress,
        redirects: 0,
        ffprobe: probe.measures,
        ffprobe_available: probe.available,
        ffprobe_error: probe.error,
      };
    }

    /** @type {{status: number|null, contentType: string|null, declaredLength: number|null}} */
    let http = { status: null, contentType: null, declaredLength: null };
    /** @type {{code: ErrorCode, hint: string, message: string, retryable: boolean, resume_from?: number}|null} */
    let lastFailure = null;

    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      if (signal?.aborted) break;
      const offset = allowResume ? sizeOf(partPath) : 0;
      if (!allowResume) fs.rmSync(partPath, { force: true });

      /** @type {OpenedStream} */
      let opened;
      try {
        /** @type {OpenStreamOptions} */
        const openOptions = { headers: source.headers ?? {}, rangeFrom: offset, timeoutMs };
        if (signal) openOptions.signal = signal;
        opened = await openStream(source.url, openOptions);
      } catch (error) {
        const cause = /** @type {{code?: string}} */ (/** @type {any} */ (error)?.cause);
        lastFailure = {
          code: 'NETWORK_UNREACHABLE',
          hint: cause?.code ?? /** @type {any} */ (error)?.name ?? 'fetch_failed',
          message: `transfer failed before headers: ${cause?.code || /** @type {Error} */ (error).message}`,
          retryable: true,
        };
        attempts.push({ attempt, range_from: offset, outcome: 'network_error', error: lastFailure.message });
        emit({ phase: 'attempt', attempt, range_from: offset, outcome: lastFailure.code });
        if (attempt < maxRetries) await sleep(Math.min(4000, 400 * 2 ** (attempt - 1)), signal);
        continue;
      }

      if ('tooManyRedirects' in opened) {
        return fail({
          code: 'EXTRACTION_FAILED',
          hint: 'redirect_limit',
          message: `more than ${MAX_REDIRECTS} redirects; refusing to chase further`,
          stage: 'download',
          requests,
          attempts,
        });
      }

      const { response, finalUrl, redirects } = opened;
      redirectsTotal += redirects;
      http = {
        status: response.status,
        contentType: response.headers.get('content-type'),
        declaredLength: Number(response.headers.get('content-length') ?? 0) || null,
      };
      requests.push({
        url: finalUrl,
        status: response.status,
        redirects,
        range_from: offset > 0 ? offset : null,
        content_range: response.headers.get('content-range'),
        content_length: http.declaredLength,
      });

      // 403/410 mean the signature died, not that the network hiccuped. Retrying
      // this exact URL can only produce the same answer. CONTRACT §3.3: a bare
      // 401 is *not* in this class — the two-stage table names 403/410 only, and
      // widening it would relabel "we are not allowed" as "the token expired".
      if (response.status === 403 || response.status === 410) {
        try {
          await response.body?.cancel();
        } catch {}
        return fail({
          code: 'URL_EXPIRED',
          hint: 'dead_signed_url',
          message: `signed URL rejected with HTTP ${response.status}; a fresh resolve is the only recovery (CONTRACT §4.3)`,
          stage: 'download',
          http_status: response.status,
          needs_reparse: true,
          requests,
          attempts,
          progress,
        });
      }
      if (response.status === 404) {
        try {
          await response.body?.cancel();
        } catch {}
        return fail({
          code: 'NOT_FOUND',
          hint: 'media_404',
          message: 'media URL answered 404; the rendition is gone, retrying cannot help',
          stage: 'download',
          http_status: 404,
          requests,
          attempts,
        });
      }
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get('retry-after') ?? 0);
        const wait = retryAfter > 0 ? retryAfter * 1000 : Math.min(8000, (response.status === 429 ? 2000 : 500) * 2 ** (attempt - 1));
        lastFailure = {
          code: response.status === 429 ? 'RATE_LIMITED' : 'NETWORK_UNREACHABLE',
          hint: `http_${response.status}`,
          message: `media host answered ${response.status}; backing off ${wait} ms`,
          retryable: true,
        };
        try {
          await response.body?.cancel();
        } catch {}
        attempts.push({ attempt, range_from: offset, outcome: lastFailure.code, status: response.status, wait_ms: wait });
        emit({ phase: 'attempt', attempt, outcome: lastFailure.code, status: response.status, wait_ms: wait });
        if (attempt < maxRetries) await sleep(wait, signal);
        continue;
      }
      if (response.status === 416) {
        // Our .part is not a valid prefix of the remote file (or the file shrank):
        // start over rather than splicing garbage.
        try {
          await response.body?.cancel();
        } catch {}
        fs.rmSync(partPath, { force: true });
        attempts.push({ attempt, range_from: offset, outcome: 'range_not_satisfiable', status: 416 });
        continue;
      }
      if (response.status !== 200 && response.status !== 206) {
        try {
          await response.body?.cancel();
        } catch {}
        return fail({
          code: 'EXTRACTION_FAILED',
          hint: `http_${response.status}`,
          message: `media host answered ${response.status}`,
          stage: 'download',
          http_status: response.status,
          requests,
          attempts,
        });
      }

      // ---- size ceiling, part 1: the declared length -------------------------
      // A claim, not proof — but a header large enough to be a disk-filler is
      // cheap to reject here, before a single byte is written.
      if (http.declaredLength != null && offset + http.declaredLength > maxBytes) {
        try {
          await response.body?.cancel();
        } catch {}
        return fail({
          code: 'EXTRACTION_FAILED',
          hint: 'size_exceeds_limit',
          message: `declared ${offset + http.declaredLength} bytes exceeds the ${maxBytes}-byte ceiling`,
          stage: 'download',
          http_status: response.status,
          requests,
          attempts,
        });
      }

      // Decide the real offset: 206 must resume exactly where the .part ends,
      // 200 means the server ignored Range and the transfer starts from zero.
      let start = 0;
      /** @type {'w'|'a'} */
      let flags = 'w';
      if (response.status === 206 && offset > 0) {
        const range = parseContentRange(response.headers.get('content-range'));
        if (range && range.start === offset) {
          start = offset;
          flags = 'a';
        } else {
          fs.rmSync(partPath, { force: true });
          try {
            await response.body?.cancel();
          } catch {}
          attempts.push({ attempt, range_from: offset, outcome: 'range_mismatch', content_range: response.headers.get('content-range') });
          continue;
        }
      }

      const expected = http.declaredLength != null ? start + http.declaredLength : null;
      let received = start;
      // A box, not a bare `let`: the assignment happens inside a stream callback,
      // which control-flow analysis does not follow — a bare `let` would narrow to
      // `null` at the read site and the ceiling check would look dead.
      /** @type {{value: {code: ErrorCode, hint: string, message: string, retryable: boolean, resume_from?: number}|null}} */
      const overflow = { value: null };
      const startedAt = Date.now();

      /** Streaming progress + ceiling. No chunk is ever retained: memory stays flat. */
      const counter = new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          // ---- size ceiling, part 2: the bytes that actually arrived ---------
          if (received > maxBytes) {
            overflow.value = {
              code: 'EXTRACTION_FAILED',
              hint: 'size_exceeds_limit',
              message: `stream passed the ${maxBytes}-byte ceiling at ${received} bytes`,
              retryable: false,
            };
            callback(new Error('size_exceeds_limit'));
            return;
          }
          const now = Date.now();
          const percent = expected ? Math.min(100, (received / expected) * 100) : null;
          if (now - lastEmit > 250 || percent === 100) {
            lastEmit = now;
            emit({
              phase: 'download',
              attempt,
              received,
              total: expected,
              percent: percent == null ? null : Number(percent.toFixed(1)),
              bps: Math.round((received - start) / Math.max(0.001, (now - startedAt) / 1000)),
            });
          }
          callback(null, chunk);
        },
      });

      try {
        await pipeline(Readable.fromWeb(/** @type {any} */ (response.body)), counter, fs.createWriteStream(partPath, { flags }), {
          signal: composedSignal(signal, timeoutMs * 4),
        });
      } catch (error) {
        if (overflow.value) {
          fs.rmSync(partPath, { force: true });
          return fail({
            code: overflow.value.code,
            hint: overflow.value.hint,
            message: overflow.value.message,
            stage: 'download',
            http_status: http.status,
            requests,
            attempts,
            progress,
          });
        }
        if (signal?.aborted) {
          // Cancelled: the abort handler already removed the partial file.
          return fail({
            code: 'NETWORK_UNREACHABLE',
            hint: 'aborted',
            message: 'transfer cancelled by the caller; the .part file was removed',
            stage: 'download',
            requests,
            attempts,
            progress,
          });
        }
        const cause = /** @type {{code?: string}} */ (/** @type {any} */ (error)?.cause);
        lastFailure = {
          code: 'NETWORK_UNREACHABLE',
          hint: cause?.code ?? /** @type {any} */ (error)?.name ?? 'stream_error',
          message: `stream interrupted: ${cause?.code || /** @type {Error} */ (error).message}`,
          retryable: true,
        };
        attempts.push({ attempt, range_from: start, outcome: 'stream_interrupted', bytes_kept: sizeOf(partPath), error: lastFailure.message });
        emit({ phase: 'attempt', attempt, outcome: 'stream_interrupted', bytes_kept: sizeOf(partPath) });
        lastFailure.resume_from = sizeOf(partPath);
        if (attempt < maxRetries) await sleep(Math.min(4000, 400 * 2 ** (attempt - 1)), signal);
        continue;
      }

      const got = sizeOf(partPath);
      if (expected != null && got !== expected) {
        lastFailure = {
          code: 'NETWORK_UNREACHABLE',
          hint: 'truncated',
          message: `transfer ended at ${got} of ${expected} bytes`,
          retryable: true,
          resume_from: got,
        };
        attempts.push({ attempt, range_from: start, outcome: 'truncated', expected, got });
        emit({ phase: 'attempt', attempt, outcome: 'truncated', expected, got });
        if (attempt < maxRetries) await sleep(Math.min(4000, 400 * 2 ** (attempt - 1)), signal);
        continue;
      }

      attempts.push({ attempt, range_from: start, outcome: 'complete', bytes: got });
      emit({ phase: 'complete', attempt, bytes: got });
      lastFailure = null;
      break;
    }

    if (signal?.aborted) {
      return fail({
        code: 'NETWORK_UNREACHABLE',
        hint: 'aborted',
        message: 'transfer cancelled by the caller; the .part file was removed',
        stage: 'download',
        requests,
        attempts,
        progress,
      });
    }

    if (lastFailure) {
      return fail({
        code: lastFailure.code,
        hint: lastFailure.hint,
        message: `${lastFailure.message} (after ${maxRetries} attempts)`,
        stage: 'download',
        http_status: http.status,
        needs_reparse: lastFailure.code === 'URL_EXPIRED',
        resume_from: lastFailure.resume_from ?? null,
        kept_part: fs.existsSync(partPath) ? partPath : null,
        requests,
        attempts,
        progress,
      });
    }

    // ---- verification before the file is allowed to exist -------------------
    const magic = await detectMagic(readHead(partPath, 16));
    if (!magic.media) {
      return fail({
        code: 'EXTRACTION_FAILED',
        hint: 'magic_mismatch',
        message: `downloaded bytes are not media: ${magic.hits.map((h) => h.name).join(', ') || 'no known signature'}; HTTP 200 is not proof`,
        stage: 'verify',
        http_status: http.status,
        content_type: http.contentType,
        bytes: sizeOf(partPath),
        magic: magic.hits,
        kept_part: partPath,
        needs_reparse: true,
        requests,
        attempts,
        progress,
      });
    }

    const bytes = sizeOf(partPath);
    const sha256 = await sha256File(partPath);
    const probe = probeWithFfprobe ? await ffprobeFile(partPath) : { ok: false, available: false, error: 'disabled', measures: null };

    // Atomic land: on Windows rename over an existing file fails, so unlink first.
    fs.rmSync(target, { force: true });
    fs.renameSync(partPath, target);

    return {
      ok: true,
      reused: false,
      path: target,
      part_path: partPath,
      bytes,
      sha256,
      magic: magic.hits,
      media: magic.media,
      http_status: http.status,
      content_type: http.contentType,
      declared_length: http.declaredLength,
      requests,
      attempts,
      progress,
      redirects: redirectsTotal,
      ffprobe: probe.measures,
      ffprobe_available: probe.available,
      ffprobe_error: probe.error,
    };
  }
}
