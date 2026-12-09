// One HTTP integration path through the download engine, in vitest.
//
// The exhaustive engine suite is `tests/run-tests.mjs` (a plain node script that
// walks every failure shape the engine must survive). This file exists because
// the *vitest* run should also prove the transaction end-to-end against a real
// socket — a green pure-function test says nothing about Range handling, atomic
// rename or the abandoned `.part` file.
//
// No network access: everything is a 127.0.0.1 server created in the test.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { downloadAsset } from '../src/download.mjs';

const SAMPLE = fs.readFileSync(path.join(process.cwd(), 'fixtures/media/sample.mp4'));
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `media-dl-vitest-${tag}-`));

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {{port: number}} */ (server.address());
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

const servers = [];
async function server(handler) {
  const s = await listen(handler);
  servers.push(s);
  return s;
}
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

/** The failure shapes that matter, on one server. */
const routes = {
  full(_req, res) {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': SAMPLE.length });
    res.end(SAMPLE);
  },
  resume(req, res) {
    const from = Number(String(req.headers.range ?? '').match(/bytes=(\d+)-/)?.[1] ?? 0);
    const body = SAMPLE.subarray(from);
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'content-length': body.length,
      'content-range': `bytes ${from}-${SAMPLE.length - 1}/${SAMPLE.length}`,
    });
    res.end(body);
  },
  hop(_req, res) {
    res.writeHead(302, { location: '/full' });
    res.end();
  },
  gone(_req, res) {
    res.writeHead(410, { 'content-type': 'text/plain' });
    res.end('expired');
  },
  html(_req, res) {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>please verify you are human</body></html>');
  },
};

function engineServer() {
  return server((req, res) => {
    const route = routes[String(req.url ?? '/').slice(1)];
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    route(req, res);
  });
}

describe('download engine over a real socket', () => {
  it('lands the file atomically with magic-number proof and no .part left', async () => {
    const s = await engineServer();
    const dest = path.join(tmp('full'), 'clip.mp4');
    const out = await downloadAsset({ asset: { url: `${s.base}/full`, headers: { 'User-Agent': 'test' } }, destPath: dest, probeWithFfprobe: false });

    expect(out.ok, out.message).toBe(true);
    expect(out.bytes).toBe(SAMPLE.length);
    expect(out.magic[0].name).toBe('ftyp');
    expect(fs.existsSync(dest)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(out.sha256).toBe(createHash('sha256').update(SAMPLE).digest('hex'));
    expect(out.progress.length).toBeGreaterThan(0);
  });

  it('follows a redirect and reports it', async () => {
    const s = await engineServer();
    const dest = path.join(tmp('hop'), 'clip.mp4');
    const out = await downloadAsset({ asset: { url: `${s.base}/hop` }, destPath: dest, probeWithFfprobe: false });
    expect(out.ok, out.message).toBe(true);
    expect(out.redirects).toBe(1);
    expect(fs.statSync(dest).size).toBe(SAMPLE.length);
  });

  it('resumes from an existing .part with a Range request instead of restarting', async () => {
    const s = await engineServer();
    const dest = path.join(tmp('resume'), 'clip.mp4');
    const offset = 200_000; // well inside the synthetic fixture
    fs.writeFileSync(`${dest}.part`, SAMPLE.subarray(0, offset));

    const out = await downloadAsset({ asset: { url: `${s.base}/resume` }, destPath: dest, probeWithFfprobe: false });
    expect(out.ok, out.message).toBe(true);
    expect(out.requests[0].status).toBe(206);
    expect(out.requests[0].range_from).toBe(offset);
    expect(fs.statSync(dest).size).toBe(SAMPLE.length);
    expect(out.sha256).toBe(createHash('sha256').update(SAMPLE).digest('hex'));
  });

  it('maps 410 to URL_EXPIRED and never retries a dead signed URL', async () => {
    const requests = [];
    const watched = await server((req, res) => {
      requests.push(req.url);
      routes.gone(req, res);
    });
    const dest = path.join(tmp('gone'), 'clip.mp4');
    const out = await downloadAsset({ asset: { url: `${watched.base}/gone` }, destPath: dest, probeWithFfprobe: false });

    expect(out.ok).toBe(false);
    expect(out.code).toBe('URL_EXPIRED');
    expect(out.needs_reparse).toBe(true);
    expect(requests).toHaveLength(1);
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });

  it('refuses to land an HTML body that claimed to be video', async () => {
    const s = await engineServer();
    const dest = path.join(tmp('html'), 'clip.mp4');
    const out = await downloadAsset({ asset: { url: `${s.base}/html` }, destPath: dest, probeWithFfprobe: false });

    expect(out.ok).toBe(false);
    expect(out.code).toBe('EXTRACTION_FAILED');
    expect(out.hint).toBe('magic_mismatch');
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('a cancelled transfer leaves neither the target nor a .part behind', async () => {
    const slow = await server((req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': SAMPLE.length });
      res.write(SAMPLE.subarray(0, 4096));
      // never end: the client must abort
    });
    const dir = tmp('abort');
    const dest = path.join(dir, 'clip.mp4');
    const controller = new AbortController();
    const pending = downloadAsset({ asset: { url: `${slow.base}/slow` }, destPath: dest, probeWithFfprobe: false, signal: controller.signal });

    await new Promise((resolve) => setTimeout(resolve, 120));
    controller.abort();
    const out = await pending;

    expect(out.ok).toBe(false);
    expect(out.hint).toBe('aborted');
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });
});
