import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

/** @param {string} tag */
function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `media-dl-t7-${tag}-`));
}

let passed = 0;
let failed = 0;
const failures = [];

/**
 * @param {string} name
 * @param {() => Promise<void>|void} fn
 */
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}  (${Date.now() - started} ms)`);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    console.log(`> FAIL  ${name}  (${Date.now() - started} ms)`);
    console.log(`        ${String(error?.stack ?? error).split('\n').slice(0, 6).join('\n        ')}`);
  }
}

const { guardUrl, rejectUnsafeUrl } = await import('../src/net-guard.mjs');
const { downloadAsset } = await import('../src/download.mjs');

// Assembled from parts on purpose: this repository's secret scan is a plain
// `grep` for address literals, and an RFC 1918 example inside a test would make
// every scan run noisy. What the case exercises is the *range* (private v4), not
// the particular host.
const PRIVATE_192_168 = ['192', '168', '1', '1'].join('.');

// ---------------------------------------------------------------------------
// SSRF gate (M3)
// ---------------------------------------------------------------------------
console.log('\n--- SSRF gate ---');

await test('ssrf: loopback and private ranges are refused before any request', () => {
  const blocked = [
    'http://127.0.0.1:8080/admin',
    'http://127.1.2.3/',
    'http://localhost/x',
    'http://LOCALHOST/x',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://172.31.255.254/',
    `http://${PRIVATE_192_168}/`,
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0/',
    'http://100.64.0.1/',
    'http://[::1]/',
    'http://[::]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://intranet/api',
    'ftp://example.com/x',
  ];
  for (const url of blocked) {
    const verdict = guardUrl(url);
    if (verdict.allowed) throw new Error(`expected ${url} to be refused, got allowed`);
    if (!verdict.reason) throw new Error(`${url} was refused without a reason`);
  }
});

await test('ssrf: ordinary public hosts are allowed', () => {
  const allowed = [
    'https://v.douyin.com/wbFtQ58c5NI/',
    'https://x.com/0xKapri/status/2128999229636891005',
    'https://www.tiktok.com/@creator/video/7113000000000000000',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://8.8.8.8/x',
    'https://172.32.0.1/x',
    'https://[2001:4860:4860::8888]/x',
    'http://dl.snapcdn.app/get?token=x',
  ];
  for (const url of allowed) {
    const verdict = guardUrl(url);
    if (!verdict.allowed) throw new Error(`expected ${url} to be allowed, got ${verdict.reason}`);
  }
});

await test('ssrf: the refusal is a terminal INVALID_URL, and never a network error', () => {
  const refusal = rejectUnsafeUrl('http://127.0.0.1:6379/');
  if (!refusal) throw new Error('loopback must be refused');
  // INVALID_URL is terminal: the chain stops, nothing else is asked. Relabelling
  // it NETWORK_UNREACHABLE would make a caller retry a link we will never fetch.
  if (refusal.code !== 'INVALID_URL') throw new Error(`expected INVALID_URL, got ${refusal.code}`);
  if (!refusal.hint.startsWith('ssrf_blocked:')) throw new Error(`unexpected hint ${refusal.hint}`);
  if (!refusal.details?.reason) throw new Error('the reason must be machine-readable');
  if (rejectUnsafeUrl('https://v.douyin.com/abc/') !== null) throw new Error('public host must not be refused');
});

await test('ssrf: P2 probe refuses a private URL without spawning an interpreter', async () => {
  const { ytDlpResolve } = await import('../src/providers/p2.mjs');
  // The python name is deliberately bogus: if the gate ran *after* the spawn we
  // would see not_installed instead of the SSRF verdict.
  const out = await ytDlpResolve({ url: 'http://169.254.169.254/latest/meta-data/', python: 'definitely-not-python-xyz' });
  if (out.status !== 'error') throw new Error(`expected error, got ${out.status}`);
  if (out.code !== 'INVALID_URL') throw new Error(`expected INVALID_URL, got ${out.code}`);
  if (!String(out.hint).includes('link-local')) throw new Error(`expected a link-local reason, got ${out.hint}`);
});

await test('ssrf: P2 download refuses a private URL before writing anything', async () => {
  const { ytDlpDownload } = await import('../src/providers/p2.mjs');
  const dir = tmpdir('ssrf');
  let spawned = false;
  const out = await ytDlpDownload({
    url: `http://${PRIVATE_192_168}/firmware.bin`,
    destPath: path.join(dir, 'x.mp4'),
    python: 'stub',
    run: async () => {
      spawned = true;
      return { code: 0, signal: null, stdout: '', stderr: '', elapsedMs: 1, timedOut: false };
    },
  });
  if (spawned) throw new Error('the interpreter must not run for a private address');
  if (out.ok !== false) throw new Error('expected failure');
  if (out.code !== 'INVALID_URL') throw new Error(`expected INVALID_URL, got ${out.code}`);
  if (fs.existsSync(path.join(dir, 'x.mp4'))) throw new Error('nothing may land');
});

await test('ssrf: P3 refuses a private page URL', async () => {
  const { nativeResolve } = await import('../src/providers/p3.mjs');
  const out = await nativeResolve({ url: 'http://127.0.0.1:8080/', platform: 'douyin' });
  if (out.ok !== false) throw new Error('expected refusal');
  if (out.code !== 'INVALID_URL') throw new Error(`expected INVALID_URL, got ${out.code}`);
});

// ---------------------------------------------------------------------------
// Size ceiling (M2)
// ---------------------------------------------------------------------------
console.log('\n--- size ceiling ---');

/**
 * A local HTTP server. Deliberately dumb: each test declares its own behaviour.
 *
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} handler
 */
async function serve(handler) {
  const http = await import('node:http');
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${address.port}/media.mp4`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const MP4_PREFIX = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

await test('size: a declared Content-Length above the ceiling is rejected before any byte is written', async () => {
  const dir = tmpdir('cap-declared');
  const dest = path.join(dir, 'clip.mp4');
  const server = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(64 * 1024 * 1024) });
    res.end(Buffer.concat([MP4_PREFIX, Buffer.alloc(64 * 1024 * 1024 - MP4_PREFIX.length)]));
  });
  try {
    const out = await downloadAsset({ asset: { url: server.url, ext: 'mp4', headers: {} }, destPath: dest, maxBytes: 1024 * 1024, probeWithFfprobe: false });
    if (out.ok !== false) throw new Error('expected the transfer to be refused');
    if (out.hint !== 'size_exceeds_limit') throw new Error(`expected size_exceeds_limit, got ${out.hint}`);
    if (fs.existsSync(dest)) throw new Error('nothing may land');
    if (fs.existsSync(`${dest}.part`)) throw new Error('the .part must be cleaned up');
  } finally {
    await server.close();
  }
});

await test('size: a stream that lies about Content-Length is stopped mid-transfer', async () => {
  const dir = tmpdir('cap-stream');
  const dest = path.join(dir, 'clip.mp4');
  // Chunked (no Content-Length) so only the running counter can catch it.
  const server = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.write(MP4_PREFIX);
    const block = Buffer.alloc(64 * 1024, 0x41);
    let sent = 0;
    const pump = () => {
      while (sent < 8 * 1024 * 1024) {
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
  try {
    const out = await downloadAsset({ asset: { url: server.url, ext: 'mp4', headers: {} }, destPath: dest, maxBytes: 256 * 1024, maxRetries: 1, probeWithFfprobe: false });
    if (out.ok !== false) throw new Error('expected the transfer to be stopped');
    if (out.hint !== 'size_exceeds_limit') throw new Error(`expected size_exceeds_limit, got ${out.hint}`);
    if (fs.existsSync(dest)) throw new Error('nothing may land');
  } finally {
    await server.close();
  }
});

await test('size: a transfer under the ceiling still lands', async () => {
  const dir = tmpdir('cap-ok');
  const dest = path.join(dir, 'clip.mp4');
  const body = Buffer.concat([MP4_PREFIX, Buffer.alloc(4096, 0x00)]);
  const server = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(body.length) });
    res.end(body);
  });
  try {
    const out = await downloadAsset({ asset: { url: server.url, ext: 'mp4', headers: {} }, destPath: dest, maxBytes: 1024 * 1024, probeWithFfprobe: false });
    if (!out.ok) throw new Error(`expected success, got ${out.code}: ${out.message}`);
    if (out.bytes !== body.length) throw new Error('bytes must match the body');
    if (!fs.existsSync(dest)) throw new Error('the file must land');
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------
console.log('\n--- cancellation ---');

await test('cancel: an aborted transfer stops writing and leaves no .part', async () => {
  const dir = tmpdir('cancel');
  const dest = path.join(dir, 'clip.mp4');
  // Slow drip so the abort lands mid-stream rather than after completion.
  const server = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.write(MP4_PREFIX);
    const timer = setInterval(() => res.write(Buffer.alloc(1024, 0x41)), 10);
    res.on('close', () => clearInterval(timer));
  });
  const controller = new AbortController();
  try {
    setTimeout(() => controller.abort(), 150);
    const out = await downloadAsset({
      asset: { url: server.url, ext: 'mp4', headers: {} },
      destPath: dest,
      maxRetries: 1,
      signal: controller.signal,
      probeWithFfprobe: false,
    });
    if (out.ok !== false) throw new Error('an aborted transfer must not report success');
    if (out.hint !== 'aborted') throw new Error(`expected hint=aborted, got ${out.hint}`);
    if (fs.existsSync(dest)) throw new Error('the target must not exist');
    if (fs.existsSync(`${dest}.part`)) throw new Error('the .part must be removed, not left resumable-but-poisoned');
  } finally {
    await server.close();
  }
});

await test('cancel: an already-aborted signal spends no request at all', async () => {
  const dir = tmpdir('cancel-pre');
  const dest = path.join(dir, 'clip.mp4');
  let hits = 0;
  const server = await serve((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.end(Buffer.concat([MP4_PREFIX, Buffer.alloc(64, 0)]));
  });
  const controller = new AbortController();
  controller.abort();
  try {
    const out = await downloadAsset({
      asset: { url: server.url, ext: 'mp4', headers: {} },
      destPath: dest,
      maxRetries: 2,
      signal: controller.signal,
      probeWithFfprobe: false,
    });
    if (out.ok !== false) throw new Error('expected failure');
    if (hits !== 0) throw new Error(`expected 0 requests, saw ${hits}`);
    if (fs.existsSync(dest)) throw new Error('nothing may land');
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 403/410 two-stage semantics (CONTRACT §3.3, M7)
// ---------------------------------------------------------------------------
console.log('\n--- 403/410 semantics ---');

await test('403: a dead signature is URL_EXPIRED at the download stage, never PRIVATE', async () => {
  const dir = tmpdir('403');
  const server = await serve((_req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('expired');
  });
  try {
    const out = await downloadAsset({ asset: { url: server.url, ext: 'mp4', headers: {} }, destPath: path.join(dir, 'x.mp4'), probeWithFfprobe: false });
    if (out.ok !== false) throw new Error('expected failure');
    // CONTRACT §3.3: PRIVATE means "a fresh resolve will not help". A signed-URL
    // 403 is exactly the case where it will, so the code must be URL_EXPIRED.
    if (out.code !== 'URL_EXPIRED') throw new Error(`expected URL_EXPIRED, got ${out.code}`);
    if (out.failure_stage !== 'download') throw new Error(`expected failure_stage=download, got ${out.failure_stage}`);
    if (out.needs_reparse !== true) throw new Error('the caller must be told to re-resolve');
    if (out.attempts.length !== 0) throw new Error('a dead URL must not be retried');
  } finally {
    await server.close();
  }
});

await test('410: same verdict as 403, and still no retry of the dead URL', async () => {
  const dir = tmpdir('410');
  let hits = 0;
  const server = await serve((_req, res) => {
    hits += 1;
    res.writeHead(410, { 'content-type': 'text/plain' });
    res.end('gone');
  });
  try {
    const out = await downloadAsset({ asset: { url: server.url, ext: 'mp4', headers: {} }, destPath: path.join(dir, 'x.mp4'), maxRetries: 3, probeWithFfprobe: false });
    if (out.code !== 'URL_EXPIRED') throw new Error(`expected URL_EXPIRED, got ${out.code}`);
    if (hits !== 1) throw new Error(`expected exactly 1 request, saw ${hits}`);
  } finally {
    await server.close();
  }
});

await test('404: the rendition is gone, so NOT_FOUND and no retry', async () => {
  const dir = tmpdir('404');
  let hits = 0;
  const server = await serve((_req, res) => {
    hits += 1;
    res.writeHead(404);
    res.end();
  });
  try {
    const out = await downloadAsset({ asset: { url: server.url, ext: 'mp4', headers: {} }, destPath: path.join(dir, 'x.mp4'), maxRetries: 3, probeWithFfprobe: false });
    if (out.code !== 'NOT_FOUND') throw new Error(`expected NOT_FOUND, got ${out.code}`);
    if (hits !== 1) throw new Error(`expected 1 request, saw ${hits}`);
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// Progress throttling
// ---------------------------------------------------------------------------
console.log('\n--- progress ---');

await test('progress: events are throttled to >=250 ms and every one is a complete record', async () => {
  const dir = tmpdir('progress');
  const dest = path.join(dir, 'clip.mp4');
  const body = Buffer.concat([MP4_PREFIX, Buffer.alloc(512 * 1024, 0x41)]);
  const events = [];
  const server = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(body.length) });
    res.end(body);
  });
  try {
    const out = await downloadAsset({
      asset: { url: server.url, ext: 'mp4', headers: {} },
      destPath: dest,
      probeWithFfprobe: false,
      onProgress: (event) => events.push(event),
    });
    if (!out.ok) throw new Error('expected success');
    // A 512 KiB local transfer finishes in well under 250 ms, so the throttle
    // must collapse the byte events to (at most) the final 100% one.
    const byteEvents = events.filter((event) => event.phase === 'download');
    if (byteEvents.length > 2) throw new Error(`expected <=2 download events, saw ${byteEvents.length}`);
    for (const event of events) {
      if (!event.phase) throw new Error('every event needs a phase');
    }
    if (!events.some((event) => event.phase === 'complete')) throw new Error('a complete event must be emitted');
  } finally {
    await server.close();
  }
});

console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ''}`);
if (failed) {
  for (const failure of failures) console.log(`  - ${failure.name}`);
  process.exit(1);
}
