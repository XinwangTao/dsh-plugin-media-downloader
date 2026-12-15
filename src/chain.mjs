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
// What happens when *every* provider fails is §3.3's other half: the whole chain
// is re-run once, after the shared request gap, for the extraction-class codes
// only (see CHAIN_RETRY_CODES for which, and why the network codes are excluded).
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
 * @property {(ms: number) => Promise<void>} [sleep]  retry backoff; injected so a
 *   test can assert the requested delay without spending it
 */

/** Platforms the two P1 site APIs actually cover. Everything else is "other". */
export const P1_PLATFORMS = Object.freeze(['x', 'douyin', 'tiktok']);

/**
 * CONTRACT §3.3 asks for "back off and retry, **or** move to the next provider".
 * Only the second half used to be implemented, and for douyin it is a dead end:
 * the next provider (yt-dlp, then the native page scrape) cannot reach
 * v.douyin.com from this host at all, so "move on" is a guaranteed second
 * failure. P1 therefore gets one backed-off retry before the chain gives up.
 *
 * 1100 ms is not a new number: it is `MIN_GAP_MS` from the shared HTTP layer
 * (`tools/probe/lib/http.mjs:17`), i.e. CONTRACT §7's "≤ 1 request/second".
 * Writing any other value here would put two contradictory numbers in the
 * contract's territory, and one of them would always be a lie.
 *
 * It is load-bearing rather than a duplicate of that throttle: `probe()` spawns a
 * fresh `node resolve.mjs` process per attempt (probe-bridge.mjs), so the
 * throttle's module-level `lastRequestAt` starts at 0 every time and cannot see
 * the previous attempt. Across the retry boundary this explicit delay is the only
 * thing enforcing the gap.
 *
 * RATE_LIMITED gets 3000 ms because the tikvideo gateway's nginx layer answers a
 * bare 429 and §3.3 asks for a backoff of "≥ 数秒" there — 1.1 s is the spacing of
 * a well-behaved client, not a cooldown.
 */
export const P1_RETRY_BACKOFF_MS = Object.freeze({ NETWORK_UNREACHABLE: 1100, RATE_LIMITED: 3000 });

/**
 * One retry, i.e. at most two P1 attempts. Unbounded retrying against a site that
 * is already throttling is how a soft 429 becomes a hard ban.
 */
export const P1_MAX_RETRIES = 1;

/**
 * CONTRACT §3.3, row `EXTRACTION_FAILED`: "换下一个 provider；全链失败则重试一次".
 * The first half has always been the `for (const stage of order)` loop below; the
 * second half was never implemented — the matrix promised a retry nobody ran.
 *
 * What runs again is the **chain**, not one provider: an extraction failure is a
 * statement about the shape of what a site answered, so a fresh pass asks every
 * provider again, in order, and a page that had not settled can still be read.
 *
 * The set is deliberately narrower than "every code with `retryable: true`":
 *
 *  - `EXTRACTION_FAILED` is the row this behaviour comes from;
 *  - `URL_EXPIRED` because §3.3 names "重新解析" as its *only* legal action, and a
 *    fresh pass is exactly that.
 *
 * `NETWORK_UNREACHABLE` / `RATE_LIMITED` are excluded on purpose. §3.3.1 already
 * gives P1 its mandatory backed-off retry for exactly those two; its rule 4 then
 * says "降级后不再对该 provider 重试", and its rule 1 calls a P2/P3 retry "把必然失败
 * 乘以 2". A chain-level rerun for them would be a provider's third ask, not a
 * recovery — so the exclusion is a decision, not an omission.
 *
 * @type {ReadonlyArray<ErrorCode>}
 */
export const CHAIN_RETRY_CODES = Object.freeze(['EXTRACTION_FAILED', 'URL_EXPIRED']);

/**
 * One retry of the whole chain, i.e. at most two passes. Never a loop: a chain
 * that has failed twice has said everything it has to say.
 */
export const CHAIN_MAX_RETRIES = 1;

/**
 * The wait before the second pass. 1100 ms is `MIN_GAP_MS` from the shared HTTP
 * layer (`tools/probe/lib/http.mjs:17`), i.e. CONTRACT §7's "≤ 1 request/second".
 * Derived from the existing constant rather than written a second time, so the
 * plugin cannot grow a third spacing number that would contradict §3.3.1.
 */
export const CHAIN_RETRY_BACKOFF_MS = P1_RETRY_BACKOFF_MS.NETWORK_UNREACHABLE;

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
 * @param {{NETWORK_UNREACHABLE?: number, RATE_LIMITED?: number}} [options.retryBackoffMs]
 *   overrides for the P1 retry delays; production passes none and gets
 *   P1_RETRY_BACKOFF_MS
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
    retryBackoffMs = {},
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

  /** @type {Record<string, number>} */
  const backoffMs = { ...P1_RETRY_BACKOFF_MS, ...retryBackoffMs };
  /** @type {NonNullable<ChainDeps['sleep']>} */
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));

  /** @type {Attempt[]} */
  const attempts = [];
  /** @type {({code: ErrorCode, message: string, hint: string|null, details: any} & {p1_terminal_ignored?: string})|null} */
  let lastError = null;
  /** @type {ErrorCode|null} */
  let p1Code = null;
  /** @type {string[]} */
  const skipReasons = [];
  /** How many times the chain as a whole has been run (1, or 2 after §3.3's retry). */
  let chainAttempts = 0;
  /** `attempts.length` when pass 2 began, i.e. where pass 1 ends. */
  let pass1Count = 0;

  /**
   * Rows written during a second pass say so. Without the marker the trail shows
   * two identical failures and no way to tell "the chain was retried" from "the
   * provider happened to be asked twice" — §3.3.1 rule 6's point, one level up.
   *
   * Pass 1 is returned untouched, so no committed fixture changes shape.
   *
   * @param {Attempt} attempt
   * @returns {Attempt}
   */
  const tagPass = (attempt) => {
    if (chainAttempts <= 1 || attempt.chain_attempt === chainAttempts) return attempt;
    const prefix = `chain attempt ${chainAttempts}`;
    const note = attempt.note ? `${prefix} · ${attempt.note}` : prefix;
    // `note` is capped at 512 by the contract; the marker is a prefix so the cut
    // always lands on the prose it decorates, never on the marker itself.
    return { ...attempt, chain_attempt: chainAttempts, note: note.slice(0, 512) };
  };

  /** @param {Attempt} attempt */
  const record = (attempt) => {
    attempts.push(tagPass(attempt));
    return attempt;
  };

  /**
   * A skip reason is a fact about this run, not about how many passes it took:
   * the second pass must not turn `skip_reasons: ["p2_disabled"]` into a
   * duplicate that reads like two different reasons.
   *
   * @param {string} reason
   */
  const noteSkip = (reason) => {
    if (!skipReasons.includes(reason)) skipReasons.push(reason);
  };

  // ---- P1 ------------------------------------------------------------------
  // At most two attempts per pass (§3.3 "退避后重试"). `p1Tries` is the number that
  // really happened **across the whole resolution** — it keeps counting through a
  // chain-level second pass — and is reported in the failure details, so a retry
  // stays visible even when the probe died before it could name a provider
  // (timeout / no JSON), where there is no honest `provider` enum value to put in
  // an attempt row.
  let p1Tries = 0;

  async function attemptP1() {
    /** @type {Attempt[]} */
    const failedRows = [];
    for (let attemptNo = 0; ; attemptNo += 1) {
      p1Tries += 1;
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
          note:
            attemptNo === 0
              ? `P1 produced the result (provider ${p1.result?.provider})`
              : `P1 produced the result on attempt ${attemptNo + 1}, after a backed-off retry (provider ${p1.result?.provider})`,
        });
        // A retry that succeeds must not erase what failed first. On the success
        // path `provider_chain` is the only audit trail the caller ever receives,
        // and an audit trail that hides a failed attempt is the one thing worse
        // than no audit trail (file header). Replay never retries, so this cannot
        // fire for the offline paths the committed snapshots pin.
        if (attemptNo > 0 && Array.isArray(p1.result?.provider_chain)) {
          p1.result.provider_chain = [...failedRows, ...p1.result.provider_chain];
        }
        return { ok: true, result: p1.result };
      }

      let error = p1.error;
      if (!error) {
        error = await probeBuildError({
          sourceUrl: url,
          code: p1.failure?.code ?? 'EXTRACTION_FAILED',
          message: p1.failure?.message ?? 'reference resolver produced no artifact',
          hint: 'probe_no_json',
          details: { exit_code: p1.exitCode, stderr_tail: p1.stderr?.slice(-400) ?? null, p1_attempt: attemptNo + 1 },
          attempts: [],
        });
      }

      const incoming = stripPlaceholders(error.attempts).map(tagPass);
      // Both attempts land in the trail, in order: the first attempt's
      // `unreachable`/`rate_limited` row is evidence, not noise to be replaced.
      for (const attempt of incoming) attempts.push(attempt);
      for (const attempt of incoming) failedRows.push(attempt);
      // A provider error *is* an ErrorCode by construction; the envelope type
      // allows null for the success case only.
      const code = /** @type {ErrorCode} */ (error.error?.code ?? 'EXTRACTION_FAILED');
      p1Code = code;
      lastError = { code, message: String(error.error?.message ?? code), hint: error.error?.hint ?? null, details: error.error?.details ?? null };

      if (TERMINAL_CODES.has(code)) {
        // §3.4 rule 1: terminal means the link is the problem. Nothing later may
        // replace it — and nothing may retry it: re-asking cannot change a verdict
        // about the link itself, it only spends another request.
        return { ok: false, terminal: true };
      }

      // §3.3: back off and retry — but only for the two transient codes, and only
      // once. `replayFile` is excluded because a recording cannot answer
      // differently on a second read; retrying it would only inflate the trail of
      // a run whose whole contract is "zero requests".
      const backoff = backoffMs[code];
      const mayRetry = backoff != null && attemptNo < P1_MAX_RETRIES && !replayFile;
      if (!mayRetry) return { ok: false, terminal: false };

      await sleep(backoff);
    }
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
      noteSkip('p2_disabled');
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
      noteSkip(reason === 'not_installed' ? 'p2_unavailable' : `p2_${reason}`);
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

  /**
   * One pass over `order`.
   *
   * Returns the settled envelope when a stage produced a verdict — success, or a
   * terminal failure that ends the chain right there — and `null` when every
   * stage ran out of things to say, which is the only case §3.3's whole-chain
   * retry may pick up.
   *
   * @returns {Promise<{ok: true, result: ResolveResult}|{ok: false, error: ResolveErrorEnvelope}|null>}
   */
  async function runChainOnce() {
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

    return null;
  }

  // ---- §3.3: a failed chain may run once more -------------------------------
  // The `for (const stage of order)` loop is the matrix's "换下一个 provider"; this
  // loop is its "全链失败则重试一次". One retry maximum, no recursion: the second
  // failure is the answer (see CHAIN_MAX_RETRIES / CHAIN_RETRY_CODES for why the
  // set of codes is narrower than `retryable: true`).
  for (;;) {
    chainAttempts += 1;
    const settled = await runChainOnce();
    if (settled) {
      // A retry that succeeds must not erase what failed first: on the success
      // path `provider_chain` is the only trail the caller ever receives. P2/P3
      // hand over `attempts` itself (so both passes are already in it); a P1
      // result carries a snapshot-derived chain and needs the first pass spliced
      // in front of it.
      if (settled.ok && chainAttempts > 1 && settled.result.provider_chain !== attempts) {
        settled.result.provider_chain = [...attempts.slice(0, pass1Count), ...settled.result.provider_chain.map(tagPass)];
      }
      return settled;
    }
    if (!mayRetryChain()) break;
    pass1Count = attempts.length;
    await sleep(CHAIN_RETRY_BACKOFF_MS);
  }

  return await fail();

  /**
   * May the exhausted chain run one more pass?
   *
   * "Exhausted" is not enough: a chain where every provider merely *declined* has
   * no failure to retry. That distinction is load-bearing because `fail()` above
   * synthesises `EXTRACTION_FAILED` for an all-skip chain — `no_provider_available`
   * when nothing could even run, `no_provider_covered` when every provider refused
   * the host. Both are retryable codes, but a second pass would reproduce the very
   * same skip set: zero information for one full round of requests plus 1100 ms.
   *
   * @returns {boolean}
   */
  function mayRetryChain() {
    // A recording cannot answer differently on a second read, and replay's whole
    // contract is "zero requests" (§3.3.1 rule 6 / the offline path above).
    if (replayFile) return false;
    if (chainAttempts > CHAIN_MAX_RETRIES) return false;
    if (!lastError) return false;
    if (TERMINAL_CODES.has(lastError.code)) return false;
    if (!CHAIN_RETRY_CODES.includes(lastError.code)) return false;
    // At least one provider must have *tried and failed*. Skips are not failures:
    // re-asking a provider that already said "cannot run" or "not my host" is the
    // same answer for the same cost.
    return attempts.some((attempt) => attempt.outcome === 'error' || attempt.outcome === 'unreachable');
  }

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
          // How many times P1 was actually asked, across the whole resolution —
          // so a §3.3.1 backed-off retry and a chain-level second pass both show
          // up here rather than being averaged away. Kept in `details` rather than
          // in an attempt row because a probe that never named a provider has no
          // legal value for the contract's `provider` enum.
          p1_attempts: p1Tries,
          // Present only when §3.3's whole-chain retry actually ran, so a
          // single-pass failure keeps the exact byte shape the committed
          // snapshots pin. The per-row `chain_attempt` markers say which pass
          // each attempt belongs to; this says how many passes there were.
          ...(chainAttempts > 1 ? { chain_attempts: chainAttempts } : {}),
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
