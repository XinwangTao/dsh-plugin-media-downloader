// Single source of truth for upstream -> contract error mapping.
//
// Observed upstream behaviour (verified 2026-12-09, snapshots in fixtures/raw/):
//   {"status":"ok","statusCode":326,"msg":"Invalid link. Enter the Twitter url and try again!"}
//   {"status":"ok","statusCode":404,"msg":"Video not found. Maybe the video is private or blocked."}
//
// Note the trap: status is "ok" in BOTH failures. A client that keys on
// status=="ok" treats an invalid link as success. statusCode is the only
// reliable discriminator.

import { detectPlatform } from './derive.mjs';

export const ERROR_CODES = Object.freeze([
  'INVALID_URL',
  'NOT_FOUND',
  'PRIVATE',
  'NETWORK_UNREACHABLE',
  'RATE_LIMITED',
  'EXTRACTION_FAILED',
  'URL_EXPIRED',
]);

/** Codes for which retrying the same request can never help. */
export const TERMINAL_CODES = Object.freeze(new Set(['INVALID_URL', 'NOT_FOUND', 'PRIVATE']));

export function isRetryable(code) {
  return !TERMINAL_CODES.has(code);
}

/**
 * A provider that does not handle this platform answers 326 with a pointer to a
 * sibling site:
 *   {"status":"ok","statusCode":326,"p":"twitter",
 *    "msg":"The link you want to download belongs to Twitter (X). Use ... xdown.app ..."}
 *
 * That is NOT "the link is invalid" — it is "wrong provider". Collapsing the two
 * lets a fallback provider overwrite the real reason the primary one failed
 * (observed: xdown.app said 404 NOT_FOUND, tikvideo.app then said 326, and the
 * caller was told INVALID_URL). Keep the 326 -> INVALID_URL mapping for the
 * primary provider and treat this shape as a skip instead.
 */
/**
 * 输入的 host，**解析不出来时返回 null**。§3.4.1.1 专用。
 *
 * 存在的理由：detectPlatform() 把「无法解析」与「host 认不出」都收敛成 'unknown'，
 * 但后者（有 host）与前者（无 host）在 326 判定里是两条不同的推理路径 ——
 * 虽然结论都是 skipped，理由不同，且将来若有人想改动必须能分开。
 *
 * 与 Kotlin 侧 Text.parseUrl(url)?.host 对齐（可达域内等价，见 §3.4.1.1）。
 */
function hostOf(u) {
  try {
    const h = new URL(String(u)).host;
    return h ? h.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * CONTRACT.md §6.4.2：provider → 覆盖平台。判 326 的唯一数据源。
 * 不在表里的平台视为「不覆盖」。
 */
export const PROVIDER_COVERS = {
  'xdown.api/ajaxSearch': ['x'],
  'tikvideo.api/ajaxSearch': ['douyin', 'tiktok'],
};

/**
 * CONTRACT.md §3.4.1 的判定：给定一个 326 响应，决定它是 skipped 还是 INVALID_URL。
 *
 * 判据只用三样东西：数字 statusCode、输入 URL 的 host（经 detectPlatform）、
 * 以及 provider 的覆盖平台表。**不看 msg，也不看 p。**
 *
 * 为什么不能用 p（实测 2026-12-10，18 条）：
 *   - p 经常缺失：youtube / vimeo 链接在两个站点上都返回 326 且无 p 字段；
 *   - p 存在时也可能是错的：instagram 链接在两个站点上都返回 p="twitter"。
 * 用 p 做判据会把「走错站」误判成 INVALID_URL（终止性），断掉 P2 路径（§6.4.1）。
 *
 * 为什么先处理「无 host」：覆盖表判定需要 host 作证据，没有 host 就没有证据，见下面的边界分支。
 * 为什么必须看 host 覆盖：xdown 对**自己平台**的畸形链接（https://x.com/foo）也返回 326，
 * 且与「走错站」的响应逐字相同。不看 host 就分不出这两类。
 *
 * @returns {boolean} true = 按 skipped 处理（不是本 provider 的平台）
 */
export function isUnsupportedPlatform(body, ctx = {}) {
  if (!body || typeof body !== 'object') return false;
  if (Number(body.statusCode) !== 326) return false;

  // 没有 context 时退化为「无法证明是我的平台」→ 按 skipped 处理。
  // 契约的选择：宁可多试一个 provider，也不要伪造一个终止性错误。
  const { providerId, sourceUrl, platform } = ctx;
  // 区分「没传 context」与「传了空串」：
  //   sourceUrl == null  → 调用方没给信息，无法证明归属 ⇒ 按 skipped（保守，不伪造终止性错误）
  //   sourceUrl === ""   → 明确给了一个解析不出 host 的输入 ⇒ 走下面的无 host 分支
  if (!providerId || sourceUrl == null) return true;

  // §3.4.1.1「无 host」边界：判 **skipped**，与「unknown 平台」同结论、不同理由。
  //
  //   https://unknown-site.com/v → 有 host，但没人认领它  ⇒ skipped
  //   "this is not a url"        → 没有 host 可供比对      ⇒ skipped（同样，因为无从谈起覆盖）
  //
  // 为什么不是 INVALID_URL：覆盖表判定需要 host 作为证据。没有 host 就没有任何证据
  // 说"你走错站了"，也就没有证据说"这是我的站但链接畸形"。**证据不足时不得伪造
  // 终止性错误** —— 这正是 §3.4.1 整节存在的理由（一个错误的 terminal 会吃掉真实原因）。
  //
  // 为什么"误导性可重试"在这里不成立：这类输入在 live 里**根本到不了 P1**。
  //   · 参考实现 preflight：extractFirstUrl() 对 "this is not a url" 返回 null
  //     （reason: "no http(s) scheme in the input"）⇒ 0 请求，INVALID_URL(preflight)
  //   · 更硬的一条：extractFirstUrl() 对 "https://" 也返回 null（"the scheme is not
  //     followed by a host"）⇒ **凡能过 preflight 的 URL 结构上必然有 host**
  // 所以本分支只可能在 replay 里被走到，是一条"如何解释离线快照"的规则，不是用户路径。
  // 用户看到的「这不是链接」由 preflight 负责，那是**另一个层次**的 INVALID_URL。
  if (hostOf(sourceUrl) === null) return true;

  const covers = PROVIDER_COVERS[providerId];
  if (!covers) return true; // 未登记的 provider：一律不认领

  const plat = platform ?? detectPlatform(String(sourceUrl));
  return !covers.includes(plat);
}

/**
 * Derive a contract error from an upstream ajaxSearch body.
 * @returns {{code: string, hint: string|null, upstream_msg: string|null}|null}
 *          null when the body carries no error signal.
 */
export function fromUpstreamBody(body) {
  if (!body || typeof body !== 'object') return null;
  const msg = typeof body.msg === 'string' ? body.msg : null;
  const code = Number(body.statusCode ?? NaN);

  // 注意：调用方必须先判 isUnsupportedPlatform()。走到这里的 326 表示
  // 「本平台负责，但链接不合法」（p 缺失或为空）——此时 INVALID_URL 是正确的终止性映射。
  if (code === 326) return { code: 'INVALID_URL', hint: 'not_a_supported_link', upstream_msg: msg };
  if (code === 404) {
    // Upstream conflates deleted with private; keep the coarse code and record
    // the ambiguity instead of inventing a distinction it cannot make.
    const hint = /private|blocked|protect/i.test(msg || '') ? 'private_or_deleted' : 'deleted';
    return { code: 'NOT_FOUND', hint, upstream_msg: msg };
  }
  if (code === 403) return { code: 'PRIVATE', hint: 'forbidden', upstream_msg: msg };
  if (code === 429) return { code: 'RATE_LIMITED', hint: 'throttled', upstream_msg: msg };
  if (body.status === 'error' || body.status === 'fail') {
    return { code: 'EXTRACTION_FAILED', hint: 'upstream_error_status', upstream_msg: msg };
  }
  return null;
}

/** Map an HTTP status + thrown parser error to a contract error. */
export function fromTransport(httpStatus, parserReason) {
  if (httpStatus === 429) return { code: 'RATE_LIMITED', hint: 'http_429', upstream_msg: null };
  if (httpStatus === 403) return { code: 'PRIVATE', hint: 'http_403', upstream_msg: null };
  if (httpStatus === 404) return { code: 'NOT_FOUND', hint: 'http_404', upstream_msg: null };
  if (httpStatus >= 400) return { code: 'EXTRACTION_FAILED', hint: `http_${httpStatus}`, upstream_msg: null };
  return { code: 'EXTRACTION_FAILED', hint: parserReason || 'parser_rejected', upstream_msg: null };
}

/** Build the ResolveError payload (see contracts/resolve-error.schema.json). */
export function buildError({ sourceUrl, code, message, hint = null, details = null, attempts, stage = 'resolve' }) {
  return {
    schema_version: 'resolve-error/v1',
    ok: false,
    source_url: sourceUrl,
    failure_stage: stage,
    error: {
      code,
      message,
      retryable: isRetryable(code),
      hint,
      details,
    },
    attempts,
    failed_at: new Date().toISOString(),
  };
}
