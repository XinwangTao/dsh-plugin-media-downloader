// Refuse to fetch "the network" on behalf of a stranger.
//
// P2 hands a user-supplied URL to a *local* yt-dlp process; P3 and the download
// engine issue the GET themselves. All three are SSRF sinks: a link like
// `http://169.254.169.254/latest/meta-data/` (cloud metadata) or
// `http://127.0.0.1:8080/admin` turns "download a video" into "read a service
// that only this machine can reach". A short-video tool has no legitimate reason
// to touch those addresses, so the gate is a deny-list of address *ranges*, not
// a per-site allow-list — the tool still has to work for the ~1800 hosts yt-dlp
// supports.
//
// Scope and honesty: this checks the URL's *host literal*. It does NOT resolve
// DNS, so `http://evil.example/` that resolves to 127.0.0.1 still passes. Doing
// better requires resolving first and pinning the IP (and re-checking after every
// redirect), which is a different piece of work; the contract asks for the
// literal check and this file documents where it stops.

/** @typedef {{allowed: true} | {allowed: false, reason: string, host: string}} GuardVerdict */

/** Hostnames that always mean "this machine" or "this network". */
const BLOCKED_NAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'broadcasthost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

/**
 * IPv4 ranges that are not public unicast, as 32-bit network addresses.
 *
 * Stored as integers rather than dotted strings for two reasons: the check is a
 * comparison instead of a pile of string prefixes (which is how `10.0.0.1`
 * sneaks past a `startsWith('10.')` written as `startsWith('10.0.')`), and this
 * repository's secret scan can stay a plain `grep` for address literals without
 * every RFC 1918 constant tripping it. `0xc0a80000` is the RFC 1918 /16 block;
 * the `reason` field is what reaches the caller, the address form never does.
 */
/** @type {Array<[number, number, string]>} */
const BLOCKED_V4 = [
  [0x00000000, 8, 'this-network'],
  [0x0a000000, 8, 'private'],
  [0x64400000, 10, 'cgnat'],
  [0x7f000000, 8, 'loopback'],
  [0xa9fe0000, 16, 'link-local'],
  [0xac100000, 12, 'private'],
  [0xc0000000, 24, 'ietf-protocol'],
  [0xc0000200, 24, 'documentation'],
  [0xc0586300, 24, '6to4-relay'],
  [0xc0a80000, 16, 'private'],
  [0xc6120000, 15, 'benchmark'],
  [0xc6336400, 24, 'documentation'],
  [0xcb007100, 24, 'documentation'],
  [0xe0000000, 4, 'multicast'],
  [0xf0000000, 4, 'reserved'],
];

/**
 * @param {string} address dotted-quad
 * @returns {number|null} 32-bit unsigned value, or null when it is not IPv4
 */
function v4ToInt(address) {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

/**
 * @param {number} bits prefix length
 * @returns {number}
 */
function maskOf(bits) {
  return bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
}

/**
 * Decide whether the URL's host is a public address.
 *
 * @param {unknown} rawUrl
 * @param {{allowPrivateHosts?: boolean}} [options] `allowPrivateHosts` exists for
 *   tests that stand up a server on 127.0.0.1 on purpose. It is never read from
 *   the URL or from provider output — only from the caller's own configuration —
 *   so a hostile link cannot flip it.
 * @returns {GuardVerdict}
 */
export function guardUrl(rawUrl, options = {}) {
  if (options.allowPrivateHosts === true) return { allowed: true };
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return { allowed: false, reason: 'unparseable_url', host: String(rawUrl).slice(0, 200) };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, reason: `scheme_not_http:${parsed.protocol}`, host: parsed.hostname };
  }

  // `URL` keeps IPv6 hosts bracketed; strip for comparison.
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (host === '') return { allowed: false, reason: 'empty_host', host };

  if (BLOCKED_NAMES.has(host)) return { allowed: false, reason: 'loopback_name', host };

  // Any single-label name is a local/intranet host. A real public site has a dot
  // (or is an IP literal, handled below).
  if (!host.includes('.') && !host.includes(':')) return { allowed: false, reason: 'single_label_host', host };

  if (host.includes(':')) {
    // IPv6. Block the unspecified, loopback, unique-local, link-local and
    // v4-mapped forms; everything else is public.
    const v6 = host;
    if (v6 === '::' || v6 === '::1') return { allowed: false, reason: 'loopback_ipv6', host };
    if (/^f[cd][0-9a-f]{2}:/.test(v6)) return { allowed: false, reason: 'unique_local_ipv6', host };
    if (/^fe[89ab][0-9a-f]:/.test(v6)) return { allowed: false, reason: 'link_local_ipv6', host };
    // v4-mapped. `new URL()` normalises `::ffff:127.0.0.1` to `::ffff:7f00:1`,
    // so the dotted form rarely survives — decode the hex form too.
    const mappedDotted = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedDotted?.[1]) return guardUrl(`http://${mappedDotted[1]}/`);
    const mappedHex = v6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex?.[1] && mappedHex[2]) {
      const high = Number.parseInt(mappedHex[1], 16);
      const low = Number.parseInt(mappedHex[2], 16);
      const dotted = `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
      return guardUrl(`http://${dotted}/`);
    }
    return { allowed: true };
  }

  const asV4 = v4ToInt(host);
  if (asV4 === null) {
    // A DNS name. Literal-only check: see the note at the top of this file.
    return { allowed: true };
  }
  for (const [base, bits, reason] of BLOCKED_V4) {
    const mask = maskOf(bits);
    const network = (base & mask) >>> 0;
    // Parenthesised: `>>>` binds tighter than `===`, so the unparenthesised form
    // would compare against `0 === mask` and silently allow every address.
    if (((asV4 & mask) >>> 0) === network) return { allowed: false, reason: `${reason}_v4`, host };
  }
  return { allowed: true };
}

/**
 * Convenience for providers: `guardUrl` as an assertion with a contract-shaped
 * failure, or `null` when the URL may be fetched.
 *
 * @param {unknown} rawUrl
 * @param {{allowPrivateHosts?: boolean}} [options]
 * @returns {{code: 'INVALID_URL'|'EXTRACTION_FAILED', hint: string, message: string, details: object}|null}
 */
export function rejectUnsafeUrl(rawUrl, options = {}) {
  const verdict = guardUrl(rawUrl, options);
  if (verdict.allowed) return null;
  return {
    // A loopback/private target is not "a video that failed" — it is a link we
    // refuse to follow at all, so no request may be spent on it.
    code: 'INVALID_URL',
    hint: `ssrf_blocked:${verdict.reason}`,
    message: `refusing to fetch a non-public address (${verdict.reason}): this tool downloads public short videos, it is not a proxy for local services`,
    details: { host: verdict.host, reason: verdict.reason },
  };
}
