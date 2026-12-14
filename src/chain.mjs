// The provider chain, ordered by *platform capability* rather than by taste.
//
//   x / douyin / tiktok  →  P1 (site API) first, because it is the one measured
//                           to work on this host; P2 is a fallback that, on this
//                           PC's network, cannot reach those two sites anyway
//                           (CONTRACT.md §8).
//   anything else        →  P2 (yt-dlp) first (CONTRACT.md §6.4.1): the two P1
//                           sites only cover x/douyin/tiktok, so for every other
//                           host they answer 326 "this link belongs to Twitter,
//                           use xdown.app". Under §3.4.1 that is a skipped
//                           outcome, not a verdict — but it is still a request
//                           spent on a site that was never going to help.
//
// P1 is not reimplemented: `tools/probe/resolve.mjs` owns the xdown→tikvideo
// order, the §3.4.1 "wrong site is a skip, not an invalid link" rule and the
// terminal-error break. This module only adds what happens around it.
//
// Every provider is injected so the ordering can be asserted with zero requests
// (`deps`), and every attempt — including the ones that never ran — is recorded.
// An audit trail that lies is worse than no audit trail.

import { runProbeResolve, probeBuildError, probeErrorRules, probeAssertFresh } from './probe-bridge.mjs';
import { loadProbeLib } from './paths.mjs';
import { ytDlpResolve } from './providers/p2.mjs';
import { nativeResolve } from './providers/p3.mjs';

export { probeAssertFresh };

/** @typedef {import('./types.mjs').ResolveResult} ResolveResult */
/** @typedef {import('./types.mjs').ResolveErrorEnvelope} ResolveErrorEnvelope */
/** @typedef {import('./types.mjs').Attempt} Attempt */
/** @typedef {import('./types.mjs').ErrorCode} ErrorCode */

/**
 * What one provider returned, in the chain's own vocabulary.
 *
 * skipped is not an error: a provider that cannot run, or that positively says
 * "no extractor for this host", has made no statement about the link.
 *
 * @typedef {{ok: true, result: ResolveResult}
 *          |{ok: false, terminal?: boolean, skipped?: boolean, reason?: string}} StepOutcome
 */

/**
 * Test seams. Each defaults to the real provider, so production calls pass none.
 *
 * @typedef {object} ChainDeps
 * @property {(options: {url: string, replayFile?: string|null}) => Promise<any>} [probe]
 * @property {(options: {url: string}) => Promise<any>} [ytdlp]
 * @property {(options: {url: string, platform: string, timeoutMs?: number}) => Promise<any>} [native]
 */

/** Platforms the two P1 site APIs actually cover. Everything else is "other". */
export const P1_PLATFORMS = Object.freeze(['x', 'douyin', 'tiktok']);

/**
 * The contract's `platform` enum is x|douyin|tiktok|unknown and stays that way —
 * a new enum member would break the Kotlin reader. "Other" is therefore a *chain*
 * concept, not a contract value: any host outside P1_PLATFORMS keeps
 * `platform: "unknown"` in the result (a legal terminal value per CONTRACT §2.1)
 * while the chain treats it as "yt-dlp territory".
 */
/**
 * @param {string} platform
 * @returns {('p1'|'p2'|'p3')[]}
 */
export function chainOrder(platform) {
  return P1_PLATFORMS.includes(platform) ? ['p1', 'p2', 'p3'] : ['p2', 'p1', 'p3'];
}

const PLACEHOLDER_PROVIDERS = new Set(['yt-dlp', 'native.douyin', 'native.tiktok']);

/**
 * @param {Attempt} attempt
 * @returns {boolean}
 */
function isPlaceholder(attempt) {
  return PLACEHOLDER_PROVIDERS.has(attempt.provider) && attempt.outcome === 'skipped' && attempt.elapsed_ms == null;
}

/**
 * @param {Attempt[]|unknown} attempts
 * @returns {Attempt[]}
 */
function stripPlaceholders(attempts) {
  return (Array.isArray(attempts) ? attempts : []).filter((attempt) => !isPlaceholder(attempt));
}

/**
 * @param {object} [options]
 * @param {string} [options.url]
 * @param {string|null} [options.replayFile]  offline snapshot: only P1 runs (0 requests)
 * @param {string} [options.probeDir]
 * @param {number} [options.timeoutMs]
 * @param {boolean} [options.allowP2]
 * @param {boolean} [options.allowP3]
 * @param {boolean} [options.persistSnapshots]
 * @param {import('./types.mjs').YtDlpOptions} [options.ytdlp]
 * @param {ChainDeps} [options.deps]
 * @returns {Promise<{ok:true, result:ResolveResult} | {ok:false, error:ResolveErrorEnvelope}>}
 */
export async function resolveChain(options = {}) {
  const {
    url,
    replayFile,
    probeDir,
    timeoutMs = 120000,
    allowP2 = true,
    allowP3 = true,
    persistSnapshots = true,
    ytdlp = {},
    deps = {},
  } = options;
  const sourceUrl = url ?? '';
  const { detectPlatform } = await loadProbeLib('lib/derive.mjs');
  const { TERMINAL_CODES } = await probeErrorRules();
  const platform = /** @type {import('./types.mjs').Platform} */ (detectPlatform(sourceUrl));
  const order = chainOrder(platform);
  const isP1Platform = P1_PLATFORMS.includes(platform);

  const probe =
    deps.probe ??
    (/** @param {{url: string, replayFile?: string}} opts */ (opts) =>
      runProbeResolve({
        url: opts.url,
        ...(opts.replayFile ? { replayFile: opts.replayFile } : {}),
        ...(probeDir ? { probeDir } : {}),
        timeoutMs,
        persistSnapshots,
      }));
  const runYtDlp =
    deps.ytdlp ??
    (/** @param {{url: string}} opts */ (opts) =>
      ytDlpResolve({
        url: opts.url,
        timeoutMs: ytdlp.timeoutMs ?? timeoutMs,
        cookiesFile: ytdlp.cookiesFile ?? null,
        ffmpegLocation: ytdlp.ffmpegLocation ?? null,
        allowMerge: ytdlp.allowMerge ?? true,
      }));
  /** @type {NonNullable<ChainDeps['native']>} */
  const runNative = deps.native ?? ((/** @type {{url: string, platform: string, timeoutMs?: number}} */ opts) => nativeResolve(opts));

  /** @type {Attempt[]} */
  const attempts = [];
  /** @type {({code: ErrorCode, message: string, hint: string|null, details: any} & {p1_terminal_ignored?: string})|null} */
  let lastError = null;
  /** @type {ErrorCode|null} */
  let p1Code = null;
  /** @type {string[]} */
  const skipReasons = [];

  /** @param {Attempt} attempt */
  const record = (attempt) => {
    attempts.push(attempt);
    return attempt;
  };

  // ---- P1 ------------------------------------------------------------------
  async function attemptP1() {
    const p1 = await probe({ url: sourceUrl, ...(replayFile ? { replayFile } : {}) });
    if (p1.ok) {
      record({
        provider: 'shared-probe',
        host: null,
        endpoint: null,
        outcome: 'ok',
        error_code: null,
        elapsed_ms: null,
        snapshot_ref: p1.result?.provider_chain?.[0]?.snapshot_ref ?? null,
        note: `P1 produced the result (provider ${p1.result?.provider})`,
      });
      return { ok: true, result: p1.result };
    }

    let error = p1.error;
    if (!error) {
      error = await probeBuildError({
        sourceUrl: url,
        code: p1.failure?.code ?? 'EXTRACTION_FAILED',
        message: p1.failure?.message ?? 'reference resolver produced no artifact',
        hint: 'probe_no_json',
        details: { exit_code: p1.exitCode, stderr_tail: p1.stderr?.slice(-400) ?? null },
        attempts: [],
      });
    }

    const incoming = stripPlaceholders(error.attempts);
    for (const attempt of incoming) attempts.push(attempt);
    // A provider error *is* an ErrorCode by construction; the envelope type
    // allows null for the success case only.
    const code = /** @type {ErrorCode} */ (error.error?.code ?? 'EXTRACTION_FAILED');
    p1Code = code;

    if (TERMINAL_CODES.has(code)) {
      // §3.4 rule 1: terminal means the link is the problem. Nothing later may
      // replace it — that is exactly how a sibling site's 326 once ate a 404.
      lastError = { code, message: String(error.error?.message ?? code), hint: error.error?.hint ?? null, details: error.error?.details ?? null };
      return { ok: false, terminal: true };
    }
    lastError = { code, message: String(error.error?.message ?? code), hint: error.error?.hint ?? null, details: error.error?.details ?? null };
    return { ok: false, terminal: false };
  }

  // ---- P2 ------------------------------------------------------------------
  async function attemptP2() {
    if (!allowP2) {
      record({
        provider: 'yt-dlp',
        host: null,
        endpoint: null,
        outcome: 'skipped',
        error_code: null,
        elapsed_ms: null,
        snapshot_ref: null,
        note: 'P2 disabled by configuration; recorded so the gap is explicit',
      });
      skipReasons.push('p2_disabled');
      return { ok: false, skipped: true };
    }

    const started = Date.now();
    const p2 = await runYtDlp({ url: sourceUrl });
    const elapsed = Date.now() - started;

    if (p2.status === 'ok') {
      record({
        provider: 'yt-dlp',
        host: null,
        endpoint: 'python -m yt_dlp -J',
        outcome: 'ok',
        error_code: null,
        elapsed_ms: elapsed,
        snapshot_ref: null,
        note: `assets=${p2.result.assets.length} from yt-dlp JSON (no snapshot_ref: this provider is not a byte-captured HTTP response)`,
      });
      p2.result.provider_chain = attempts;
      return { ok: true, result: p2.result };
    }

    if (p2.status === 'skipped') {
      const reason = p2.reason ?? 'unknown';
      skipReasons.push(reason === 'not_installed' ? 'p2_unavailable' : `p2_${reason}`);
      record({
        provider: 'yt-dlp',
        host: null,
        endpoint: 'python -m yt_dlp -J',
        outcome: 'skipped',
        error_code: null,
        elapsed_ms: elapsed,
        snapshot_ref: null,
        note: `${reason}: ${String(p2.message ?? '').slice(0, 360)}`,
      });
      return { ok: false, skipped: true, reason };
    }

    record({
      provider: 'yt-dlp',
      host: null,
      endpoint: 'python -m yt_dlp -J',
      outcome: p2.code === 'NETWORK_UNREACHABLE' ? 'unreachable' : 'error',
      error_code: p2.code,
      elapsed_ms: elapsed,
      snapshot_ref: null,
      note: String(p2.message ?? '').slice(0, 400),
    });
    lastError = { code: /** @type {ErrorCode} */ (p2.code), message: String(p2.message ?? p2.hint ?? p2.code), hint: String(p2.hint ?? p2.code), details: p2.details ?? null };
    if (TERMINAL_CODES.has(p2.code)) return { ok: false, terminal: true };
    return { ok: false, terminal: false };
  }

  // ---- P3 ------------------------------------------------------------------
  async function attemptP3() {
    const provider = platform === 'douyin' ? 'native.douyin' : 'native.tiktok';
    if (!allowP3) {
      record({ provider, host: null, endpoint: null, outcome: 'skipped', error_code: null, elapsed_ms: null, snapshot_ref: null, note: 'P3 disabled by configuration' });
      return { ok: false, skipped: true };
    }
    if (platform !== 'douyin' && platform !== 'tiktok') {
      // Not an attempt and not an error: recording INVALID_URL here would
      // overwrite a genuine failure — the §3.4.1 trap in a different disguise.
      record({
        provider,
        host: null,
        endpoint: null,
        outcome: 'skipped',
        error_code: null,
        elapsed_ms: null,
        snapshot_ref: null,
        note: `P3 has no page parser for platform "${platform}"; not attempted (recorded so the gap is explicit)`,
      });
      return { ok: false, skipped: true };
    }

    const started = Date.now();
    const p3 = await runNative({ url: sourceUrl, platform, timeoutMs });
    const elapsed = Date.now() - started;
    if (p3.ok) {
      record({ provider, host: null, endpoint: 'GET page HTML', outcome: 'ok', error_code: null, elapsed_ms: elapsed, snapshot_ref: null, note: `assets=${p3.result.assets.length} from native page scrape` });
      p3.result.provider_chain = attempts;
      return { ok: true, result: p3.result };
    }
    record({
      provider,
      host: null,
      endpoint: 'GET page HTML',
      outcome: p3.code === 'NETWORK_UNREACHABLE' ? 'unreachable' : 'error',
      error_code: p3.code,
      elapsed_ms: elapsed,
      snapshot_ref: null,
      note: String(p3.message ?? '').slice(0, 400),
    });
    lastError = { code: /** @type {ErrorCode} */ (p3.code), message: String(p3.message ?? p3.hint ?? p3.code), hint: String(p3.hint ?? p3.code), details: p3.details ?? null };
    return { ok: false, terminal: TERMINAL_CODES.has(p3.code) };
  }

  // ---- run -----------------------------------------------------------------
  // Offline replay is a *replay*: attempting live providers would spend network
  // requests and make a "0-request" claim false.
  if (replayFile) {
    const stepped = await attemptP1();
    if (stepped.ok) return { ok: true, result: stepped.result };
    attempts.push({
      provider: platform === 'douyin' ? 'native.douyin' : 'native.tiktok',
      host: null,
      endpoint: null,
      outcome: 'skipped',
      error_code: null,
      elapsed_ms: null,
      snapshot_ref: null,
      note: 'offline replay: P2/P3 not attempted, this run must stay at zero requests',
    });
    return await fail({ replayed: true });
  }

  for (const stage of order) {
    if (stage === 'p1') {
      // For a non-P1 platform, P1 is a last resort: only worth asking when P2
      // could not even run. If P2 gave a real answer (even a failure), a site
      // that does not cover the host can only answer 326 — a skipped outcome
      // under §3.4.1, so the only thing it adds is a request spent.
      if (!isP1Platform && !skipReasons.includes('p2_unavailable')) continue;
      const stepped = await attemptP1();
      if (stepped.ok) return { ok: true, result: stepped.result };
      if (stepped.terminal) {
        // A terminal verdict is adopted only when no earlier provider already
        // produced one. On the P1-first path there is nothing earlier, so this
        // branch is the plain §3.4 rule; on the P2-first path it is the guard
        // that keeps a 326 from erasing, say, a timeout.
        //
        // `lastError` is only assigned inside the attempt closures, so control
        // flow sees the initial `null` here and would narrow this to `never`.
        // `attemptP1` always sets it before returning `terminal: true`, so the
        // cast states a fact rather than suppressing one.
        const pending = /** @type {{code: ErrorCode, hint: string|null, p1_terminal_ignored?: string}} */ (
          /** @type {unknown} */ (lastError)
        );
        if (isP1Platform || pending.code === p1Code) return await fail();
        pending.p1_terminal_ignored = String(p1Code);
        continue;
      }
      continue;
    }

    if (stage === 'p2') {
      const stepped = await attemptP2();
      if (stepped.ok) return { ok: true, result: stepped.result };
      if (stepped.terminal) return await fail();
      continue;
    }

    if (stage === 'p3') {
      const stepped = await attemptP3();
      if (stepped.ok) return { ok: true, result: stepped.result };
      if (stepped.terminal) return await fail();
    }
  }

  return await fail();

  /**
   * @param {Record<string, unknown>} [extraDetails]
   * @returns {Promise<{ok: false, error: ResolveErrorEnvelope}>}
   */
  async function fail(extraDetails = {}) {
    // No provider produced a verdict, only skips: say which kind of nothing
    // happened instead of borrowing an error code that would be a lie.
    if (!lastError) {
      const unsupported = skipReasons.includes('p2_unsupported_site');
      lastError = unsupported
        ? {
            code: 'INVALID_URL',
            message: 'no provider claims this host: the P1 sites cover x/douyin/tiktok only, and yt-dlp has no extractor for it',
            hint: 'unsupported_site',
            details: { skip_reasons: skipReasons },
          }
        : {
            code: 'EXTRACTION_FAILED',
            message: 'no provider could be tried for this link',
            hint: 'no_provider_available',
            details: { skip_reasons: skipReasons },
          };
    }
    return {
      ok: false,
      error: await probeBuildError({
        sourceUrl: url,
        code: lastError.code,
        message: lastError.message,
        hint: lastError.hint,
        details: {
          platform,
          chain_order: order,
          p1_code: p1Code,
          skip_reasons: skipReasons,
          escalated: attempts.filter((a) => PLACEHOLDER_PROVIDERS.has(a.provider) && a.outcome !== 'skipped').map((a) => a.provider),
          ...(lastError.details ?? {}),
          ...extraDetails,
        },
        attempts,
      }),
    };
  }
}
