// Single source of truth for upstream -> contract error mapping.
//
// Observed upstream behaviour (verified 2026-12-09, snapshots in fixtures/raw/):
//   {"status":"ok","statusCode":326,"msg":"Invalid link. Enter the Twitter url and try again!"}
//   {"status":"ok","statusCode":404,"msg":"Video not found. Maybe the video is private or blocked."}
//
// Note the trap: status is "ok" in BOTH failures. A client that keys on
// status=="ok" treats an invalid link as success. statusCode is the only
// reliable discriminator.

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
export function isUnsupportedPlatform(body) {
  // 结构性判据，不看 msg（CONTRACT.md §3.4.1 / 审查单 L2）：
  //   statusCode == 326  且  p 是非空 string
  // msg 只作佐证写进 note。依赖英文散文的判据会在站点本地化时失效，
  // 把 skipped 误判成 INVALID_URL（终止性），断掉 P2 路径。
  if (!body || typeof body !== 'object') return false;
  if (Number(body.statusCode) !== 326) return false;
  return typeof body.p === 'string' && body.p.length > 0;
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
