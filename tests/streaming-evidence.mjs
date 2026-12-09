// Streaming evidence: a >100 MB transfer must not grow the heap with file size.
//
// The naive implementation buffers the whole body (`Buffer.concat(chunks)`) and
// then writes it, so peak memory tracks the file. The engine pipes
// web-stream -> Transform -> fs.WriteStream instead, so peak memory tracks the
// *chunk*. This test proves it by streaming 1.2 GB through a local server and
// sampling `process.memoryUsage().rss` throughout.
//
// 1.2 GB is deliberately above the ">100 MB must not OOM" requirement and below
// the 2 GiB default ceiling, so the transfer is expected to succeed.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { downloadAsset } from '../src/download.mjs';

const MB = 1024 * 1024;
const TOTAL_BYTES = Math.round(1.2 * 1024 * MB); // 1.2 GiB
const CHUNK = 64 * 1024;
const MP4_PREFIX = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-dl-1gb-'));
const dest = path.join(dir, 'big.mp4');

let peakRss = 0;
let baselineRss = 0;
const rssSamples = [];
const sampler = setInterval(() => {
  const rss = process.memoryUsage().rss;
  rssSamples.push(rss);
  if (rss > peakRss) peakRss = rss;
}, 50);

const block = Buffer.alloc(CHUNK, 0x41);
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(TOTAL_BYTES) });
  res.write(MP4_PREFIX);
  let sent = MP4_PREFIX.length;
  const pump = () => {
    while (sent < TOTAL_BYTES) {
      sent += block.length;
      if (!res.write(block)) {
        res.once('drain', pump);
        return;
      }
    }
    res.end();
  };
  pump();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());

baselineRss = process.memoryUsage().rss;
const started = Date.now();
const out = await downloadAsset({
  asset: { url: `http://127.0.0.1:${port}/big.mp4`, ext: 'mp4', headers: {} },
  destPath: dest,
  maxBytes: 2 * 1024 * MB,
  probeWithFfprobe: false,
});
clearInterval(sampler);
await new Promise((resolve) => server.close(resolve));

const landed = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
const growth = peakRss - baselineRss;
const seconds = (Date.now() - started) / 1000;

console.log('--- 1.2 GB streaming transfer ---');
console.log(`ok                : ${out.ok}${out.ok ? '' : ` (${out.code}: ${out.message})`}`);
console.log(`bytes on disk     : ${landed.toLocaleString()} (${(landed / MB).toFixed(1)} MiB)`);
console.log(`declared length   : ${out.ok ? out.declared_length?.toLocaleString() : 'n/a'}`);
console.log(`elapsed           : ${seconds.toFixed(1)} s`);
console.log(`baseline RSS      : ${(baselineRss / MB).toFixed(1)} MiB`);
console.log(`peak RSS          : ${(peakRss / MB).toFixed(1)} MiB`);
console.log(`growth            : ${(growth / MB).toFixed(1)} MiB  (${((growth / landed) * 100).toFixed(3)}% of the file)`);
console.log(`samples           : ${rssSamples.length}`);

// The whole point: memory must not track file size. A buffering implementation
// would need >= 1.2 GiB; we allow a generous 200 MiB for V8 noise and still
// prove the transfer is streamed.
const LIMIT = 200 * MB;
if (!out.ok) {
  console.log(`\nFAIL: transfer did not succeed (${out.code})`);
  process.exit(1);
}
if (landed !== TOTAL_BYTES) {
  console.log(`\nFAIL: expected ${TOTAL_BYTES} bytes on disk, saw ${landed}`);
  process.exit(1);
}
if (growth > LIMIT) {
  console.log(`\nFAIL: peak RSS grew ${(growth / MB).toFixed(1)} MiB for a ${(landed / MB).toFixed(0)} MiB file — that is buffering, not streaming`);
  process.exit(1);
}

console.log(`\nPASS: ${(landed / MB).toFixed(0)} MiB transferred with ${(growth / MB).toFixed(1)} MiB RSS growth (limit ${LIMIT / MB} MiB) — streamed, not buffered`);
fs.rmSync(dir, { recursive: true, force: true });
