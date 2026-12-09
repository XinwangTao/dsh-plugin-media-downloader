#!/usr/bin/env node
// media-dl — the same transaction the `media_download` tool runs, for a terminal.
//
//   node plugins/media-downloader/bin/media-dl.mjs <url>
//   node plugins/media-downloader/bin/media-dl.mjs <url> --quality 480 --out dl
//   node plugins/media-downloader/bin/media-dl.mjs <url> --force --json out/result.json
//   node plugins/media-downloader/bin/media-dl.mjs --replay fixtures/raw/a_x_xdown.json --quality 480
//
// Exit codes: 0 landed · 2 contract-level failure (ResolveError, expected) · 1 bug.
// Progress goes to stderr so stdout stays pipeable JSON.

import fs from 'node:fs';
import path from 'node:path';
import { downloadOne } from '../src/api.mjs';

const argv = process.argv.slice(2);
/** @param {string} flag */
const has = (flag) => argv.includes(flag);
/** @param {string} flag */
const valueOf = (flag) => (argv.includes(flag) ? (argv[argv.indexOf(flag) + 1] ?? null) : null);

const replayFile = valueOf('--replay');
const outFile = valueOf('--json');
const skipFlags = new Set(['--replay', '--quality', '--out', '--json', '--timeout-ms']);
/** @type {string[]} */
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
  const token = argv[i] ?? '';
  if (token.startsWith('--')) {
    if (skipFlags.has(token)) i += 1;
    continue;
  }
  positional.push(token);
}
const url = positional[0] ?? null;

if (!url && !replayFile) {
  console.error('usage: media-dl <url> [--quality <best|N|Np|audio>] [--out <dir>] [--force] [--replay <snapshot>] [--json <file>] [--timeout-ms N]');
  process.exit(1);
}

const quality = valueOf('--quality') ?? undefined;
const quiet = has('--quiet');
let lastPercent = -10;

const result = await downloadOne({
  url: url ?? '',
  quality,
  outDir: valueOf('--out') ?? undefined,
  force: has('--force'),
  replayFile,
  timeoutMs: Number(valueOf('--timeout-ms') ?? 120000),
  /** @param {import('../src/types.mjs').ProgressEvent} event */
  onProgress: (event) => {
    if (quiet) return;
    if (event.phase === 'download' && event.percent != null && event.percent - lastPercent >= 5) {
      lastPercent = event.percent;
      const bps = event.bps ?? 0;
      process.stderr.write(`\r  ${event.percent.toFixed(0).padStart(3)}%  ${event.received}/${event.total ?? '?'} bytes  ${(bps / 1024).toFixed(0)} KiB/s   `);
    }
    if (event.phase === 'attempt' && event.outcome !== 'complete') {
      process.stderr.write(`\n  attempt ${event.attempt}: ${event.outcome}\n`);
    }
    if (event.phase === 'complete' && !quiet) process.stderr.write('\n');
  },
});

if (!quiet) process.stderr.write('\n');

const text = JSON.stringify(result, null, 2) + '\n';
if (outFile) {
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(path.resolve(outFile), text, 'utf8');
  process.stderr.write(`wrote ${outFile}\n`);
}
process.stdout.write(text);
process.exit(result.ok ? 0 : 2);
