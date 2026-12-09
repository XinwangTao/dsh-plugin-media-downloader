#!/usr/bin/env node
// check-fixture-jwts.mjs — semantic credential gate for the published tree.
//
//   node tools/check-fixture-jwts.mjs            # whole repo
//   node tools/check-fixture-jwts.mjs --root fixtures
//   node tools/check-fixture-jwts.mjs --json
//
// The fixtures are real captured provider responses, so they carried live signed
// URLs (`https://<gateway>/get?token=<JWT>`). Before publication every token was
// reduced to a **placeholder**: the three-part structure and the claims are kept
// (the expiry assertions derive from them), and only the signature segment is
// replaced by 43 × 'A' — the HS256 signature length.
//
// Why this is not a `grep eyJ`:
//
//   A JWT's header/payload are base64url of `{"…"}`, so *every* JWT — real or
//   placeholder — starts with `eyJ`. A textual scan for `eyJ` therefore cannot
//   distinguish a credential from a placeholder, and "make the placeholder not
//   look like a JWT" is security theatre: it teaches the scanner to look away.
//   The property that actually matters is **"no token is usable"**, so the check
//   decodes each token and requires the placeholder signature. A real token fails
//   this check no matter how it is encoded or truncated.
//
// Exit codes:
//   0  every JWT found is a placeholder (and there was at least one, i.e. the
//      gate really ran over token-bearing fixtures)
//   1  a JWT with a non-placeholder signature (a credential leak), or a token
//      whose claims no longer parse (structure was damaged by sanitisation)
//   2  layout error: no files scanned at all

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLACEHOLDER_SIGNATURE = 'A'.repeat(43);

// Three dot-separated base64url segments. Decoding is the discriminator: a
// candidate only counts as a JWT when the first segment parses as a JSON object
// that declares an algorithm, so ordinary dotted identifiers are ignored.
const TOKEN_LIKE = /[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const TEXT_EXT = new Set(['.json', '.md', '.mjs', '.js', '.html', '.yml', '.yaml', '.txt', '.svg']);

/**
 * @param {string} text
 * @returns {Array<{token: string, header: object, claims: object, placeholder: boolean, claimsParseable: boolean}>}
 */
export function findJwts(text) {
  const found = [];
  for (const match of String(text ?? '').matchAll(TOKEN_LIKE)) {
    const token = match[0];
    const [head, payload, sig] = token.split('.');
    let header;
    try {
      header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    } catch {
      continue;
    }
    if (!header || typeof header !== 'object' || !('alg' in header)) continue;
    let claims = null;
    let claimsParseable = true;
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      claimsParseable = false;
    }
    found.push({ token, index: match.index ?? 0, header, claims: claims ?? {}, placeholder: sig === PLACEHOLDER_SIGNATURE, claimsParseable });
  }
  return found;
}

export function walk(dir, skip = new Set(['node_modules', '.git', '.vitest', 'coverage', 'dist', 'dl'])) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, skip));
    else if (TEXT_EXT.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

/**
 * @param {string} root
 * @returns {{files: number, tokens: number, violations: Array<{file: string, line: number, token: string, reason: string}>}}
 */
export function checkTree(root) {
  const violations = [];
  let tokens = 0;
  const files = walk(root);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const jwt of findJwts(text)) {
      tokens += 1;
      if (!jwt.placeholder) {
        const line = text.slice(0, jwt.index).split('\n').length;
        violations.push({
          file: path.relative(root, file).replaceAll('\\', '/'),
          line,
          token: jwt.token.slice(0, 48),
          reason: 'signature is not the all-A placeholder — this looks like a real credential',
        });
      } else if (!jwt.claimsParseable) {
        const line = text.slice(0, jwt.index).split('\n').length;
        violations.push({
          file: path.relative(root, file).replaceAll('\\', '/'),
          line,
          token: jwt.token.slice(0, 48),
          reason: 'placeholder signature but the claims payload does not decode — sanitisation damaged the structure',
        });
      }
    }
  }
  return { files: files.length, tokens, violations };
}

// ---- CLI -------------------------------------------------------------------
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const rootArg = argv.includes('--root') ? argv[argv.indexOf('--root') + 1] : null;
  const root = path.resolve(import.meta.dirname, '..', rootArg ?? '.');
  const asJson = argv.includes('--json');

  if (!fs.existsSync(root)) {
    console.error(`check-fixture-jwts: ${root} does not exist (exit 2, layout error)`);
    process.exit(2);
  }
  const { files, tokens, violations } = checkTree(root);
  if (files === 0) {
    console.error('check-fixture-jwts: no text files scanned (exit 2, layout error)');
    process.exit(2);
  }
  if (tokens === 0) {
    console.error('check-fixture-jwts: no JWT found at all — the fixtures that are supposed to carry');
    console.error('token URLs are missing, so this gate would pass without checking anything (exit 2).');
    process.exit(2);
  }

  if (asJson) {
    console.log(JSON.stringify({ root, files, tokens, violations }, null, 2));
  } else {
    console.log(`check-fixture-jwts: ${files} file(s), ${tokens} JWT(s), ${violations.length} violation(s)`);
    for (const v of violations) console.log(`  ${v.file}:${v.line}  ${v.reason}\n    ${v.token}…`);
    if (violations.length) {
      console.log('\nEvery JWT in this repository must be a placeholder: three segments, claims intact,');
      console.log(`signature = ${PLACEHOLDER_SIGNATURE.length} × 'A'. A non-placeholder signature is a real credential — remove it.`);
    } else {
      console.log('all JWT signatures are the all-A placeholder');
    }
  }
  process.exit(violations.length ? 1 : 0);
}
