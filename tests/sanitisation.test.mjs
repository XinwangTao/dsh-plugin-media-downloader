// Sanitisation gate: no usable credential may ship with the fixtures.
//
// The fixtures are real captured provider responses — that is what makes them
// worth shipping — so they originally carried live `dl.snapcdn.app/get?token=<JWT>`
// URLs. Before publication the signature segment of every token was replaced by
// 43 × 'A' (the HS256 signature length); header, payload and claims are kept
// byte-for-byte because the expiry assertions derive from them.
//
// The gate is semantic, not textual. A `grep eyJ` can never reach zero — every
// JWT's header/payload is base64url of a JSON object, which starts with `eyJ` —
// so a textual scan measures shape, not safety, and would push a future editor
// to disguise placeholders instead of keeping them auditable. The property that
// matters is "the signature is not a real credential", and that is what
// tools/check-fixture-jwts.mjs decodes and asserts.

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { PLACEHOLDER_SIGNATURE, checkTree, findJwts } from '../tools/check-fixture-jwts.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

describe('fixture sanitisation', () => {
  it('the semantic gate runs over token-bearing fixtures and finds no credential', () => {
    const { files, tokens, violations } = checkTree(ROOT);
    expect(files).toBeGreaterThan(50);
    // A drop to zero means the token-bearing fixtures disappeared and the gate
    // would be passing vacuously. 27 tokens today (6+6+6+3 across four files).
    expect(tokens).toBeGreaterThanOrEqual(20);
    expect(violations).toEqual([]);
  });

  it('every JWT keeps a parseable claims payload (structure, not just a placeholder)', () => {
    const positiveFiles = ['fixtures/positive/a_x.json', 'fixtures/positive/b_douyin.json'];
    let checked = 0;
    for (const rel of positiveFiles) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const jwt of findJwts(text)) {
        expect(jwt.placeholder, `${rel}: signature must be the placeholder`).toBe(true);
        expect(typeof jwt.claims.url, `${rel}: claims.url`).toBe('string');
        expect(typeof jwt.claims.filename, `${rel}: claims.filename`).toBe('string');
        for (const claim of ['nbf', 'iat', 'exp']) expect(typeof jwt.claims[claim], `${rel}: claims.${claim}`).toBe('number');
        // The upstream gateway issues 3600 s tokens; the contract's ttl rule and
        // the fixtures' expires_at values depend on this surviving intact.
        expect(jwt.claims.exp - jwt.claims.iat, `${rel}: upstream TTL`).toBe(3600);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('the gate actually rejects a non-placeholder signature (dead-code guard)', () => {
    // Built at runtime on purpose: a JWT-shaped literal in the source would show
    // up in any `grep eyJ` run and make a reviewer wonder whether it is a
    // credential. The encoder is the same one the real tokens use.
    const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    const header = b64({ alg: 'HS256', typ: 'JWT' });
    const payload = b64({ url: 'https://example.invalid/x.mp4', filename: 'x.mp4', nbf: 0, iat: 0, exp: 3600 });

    // If this ever passes, the gate above is not testing anything.
    const realLooking = `${header}.${payload}.${'B'.repeat(43)}`;
    const [jwt] = findJwts(`token=${realLooking}`);
    expect(jwt).toBeDefined();
    expect(jwt.placeholder).toBe(false);

    const placeholder = `${header}.${payload}.${PLACEHOLDER_SIGNATURE}`;
    expect(findJwts(`token=${placeholder}`)[0].placeholder).toBe(true);
  });

  it('ignores dotted strings that are not JWTs', () => {
    expect(findJwts('version 1.2.3 and foo.bar.baz')).toEqual([]);
  });

  it('no fixture references a media file that is not distributed', () => {
    const measurements = readJson('fixtures/measurements.json');
    const entries = Array.isArray(measurements.entries) ? measurements.entries : [];
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry.local_file, entry.filename).toBeNull();
  });

  it('the only media file in the tree is the synthetic h264 clip', () => {
    const media = fs.readFileSync(path.join(ROOT, 'fixtures/media/sample.mp4'));
    expect(media.subarray(4, 8).toString('latin1')).toBe('ftyp');
    // Generated locally from ffmpeg's lavfi `testsrc2`; it must stay small enough
    // that nobody mistakes it for an upstream download.
    expect(media.length).toBeLessThan(2 * 1024 * 1024);
  });
});
