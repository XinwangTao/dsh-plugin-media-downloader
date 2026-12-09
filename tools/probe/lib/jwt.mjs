// JWT (HS256) payload decode — read-only, no signature verification.
//
// We never verify the signature: the token is opaque proof handed out by the
// provider and redeemed against its own gateway. We only need the claims to
// (a) recover the origin media URL + filename, (b) compute the expiry so the
// client can refuse to reuse a stale URL (CONTRACT.md §expiry).

const B64URL = /^[A-Za-z0-9_-]+$/;

export function b64urlDecode(seg) {
  if (typeof seg !== 'string' || !B64URL.test(seg)) {
    throw new Error(`not base64url: ${String(seg).slice(0, 24)}`);
  }
  const pad = seg.length % 4 === 0 ? '' : '='.repeat(4 - (seg.length % 4));
  return Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

/**
 * @returns {{header: object, payload: object, segments: number}}
 * payload claims observed in the wild: {url, filename, nbf, exp, iat}
 */
export function decodeJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error(`expected 3 JWT segments, got ${parts.length}`);
  const header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
  const payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  return { header, payload, segments: parts.length };
}

export function expToIso(exp) {
  if (!Number.isFinite(exp)) return null;
  return new Date(exp * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** True when the token's own claims say it is already dead. */
export function isExpired(payload, nowMs = Date.now()) {
  return Number.isFinite(payload?.exp) && payload.exp * 1000 <= nowMs;
}
