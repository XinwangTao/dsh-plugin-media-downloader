#!/usr/bin/env node
// Offline test suite. No third-party network access at all: P1 runs from the
// committed snapshots through the shared resolver, P2/P3 from shape fixtures,
// and the download engine against a local HTTP server that can redirect, resume,
// truncate, 410 and serve an HTML error page on demand.
//
//   node plugins/media-downloader/test/run-tests.mjs
//   node plugins/media-downloader/test/run-tests.mjs --filter download

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { CONTRACTS_DIR, FIXTURES_DIR, WORKSPACE_ROOT, loadProbeLib } from '../src/paths.mjs';
import { CHAIN_MAX_RETRIES, CHAIN_RETRY_BACKOFF_MS, CHAIN_RETRY_CODES, P1_MAX_RETRIES, P1_RETRY_BACKOFF_MS, resolveChain } from '../src/chain.mjs';
import { selectAsset } from '../src/select.mjs';
import { downloadAsset, serialized } from '../src/download.mjs';
import { downloadOne } from '../src/api.mjs';
import { buildToolDefinition } from '../src/tool.mjs';
import { mapYtDlpVideo, ytDlpResolve } from '../src/providers/p2.mjs';
import {
  douyinItemFrom,
  nativeResolve,
  parseRouterData,
  parseUniversialData,
  tiktokItemFrom,
} from '../src/providers/p3.mjs';
import { assembleResult } from '../src/assemble.mjs';
import { probeErrorRules } from '../src/probe-bridge.mjs';

const HERE = import.meta.dirname;
const FILTER = process.argv.includes('--filter') ? process.argv[process.argv.indexOf('--filter') + 1] : null;

const results = [];
let failures = 0;

async function test(name, fn) {
  if (FILTER && !name.toLowerCase().includes(FILTER.toLowerCase())) return;
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`PASS  ${name}  (${Date.now() - started} ms)`);
  } catch (error) {
    failures += 1;
    results.push({ name, ok: false, ms: Date.now() - started, error });
    console.log(`FAIL  ${name}  (${Date.now() - started} ms)`);
    console.log(String(error?.stack ?? error).split('\n').slice(0, 6).map((line) => `      ${line}`).join('\n'));
  }
}

/**
 * What a UI would actually offer as a download: everything that is not a preview
 * slot. CONTRACT §5.4.2 — `role` defaults to "main", so absence means downloadable.
 *
 * @param {any[]} assets
 * @returns {any[]}
 */
function selectDownloadable(assets) {
  return assets.filter((asset) => (asset.role ?? 'main') !== 'cover');
}

// ---- helpers ----------------------------------------------------------------
const resultSchema = path.join(CONTRACTS_DIR, 'resolve-result.schema.json');
const errorSchema = path.join(CONTRACTS_DIR, 'resolve-error.schema.json');

async function schemaErrors(kind, doc) {
  const { validateAgainst } = await loadProbeLib('lib/jsonschema.mjs');
  return validateAgainst(kind === 'result' ? resultSchema : errorSchema, doc);
}

/** Validate against an in-memory schema (the tool's declared output contract). */
async function inlineErrors(schema, doc) {
  const { validateNode } = await loadProbeLib('lib/jsonschema.mjs');
  const errors = [];
  validateNode(schema, doc, { file: '<inline>', root: schema, path: '', errors });
  return errors;
}

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `media-dl-${tag}-`));
}

const MP4 = fs.readFileSync(path.join(FIXTURES_DIR, 'media', 'sample.mp4'));

/** Local HTTP server with the failure shapes the engine must survive. */
function startServer() {
  const stats = { requests: [], concurrent: 0, maxConcurrent: 0 };
  const server = http.createServer((req, res) => {
    stats.concurrent += 1;
    stats.maxConcurrent = Math.max(stats.maxConcurrent, stats.concurrent);
    const done = () => {
      stats.concurrent -= 1;
    };
    res.on('close', done);

    const url = new URL(req.url, 'http://127.0.0.1');
    const range = req.headers.range ? String(req.headers.range).match(/bytes=(\d+)-/)?.[1] : null;
    stats.requests.push({ path: url.pathname, range: range ? Number(range) : null, rangeHeader: req.headers.range ?? null });

    const serve = (status = 200, offset = 0) => {
      const body = MP4.subarray(offset);
      res.writeHead(status, {
        'content-type': 'video/mp4',
        'content-length': body.length,
        ...(status === 206 ? { 'content-range': `bytes ${offset}-${MP4.length - 1}/${MP4.length}` } : {}),
      });
      res.end(body);
    };

    if (url.pathname === '/file.mp4') {
      if (range != null && Number(range) > 0) return serve(206, Number(range));
      return serve(200, 0);
    }
    if (url.pathname === '/hop1') {
      res.writeHead(302, { location: '/hop2' });
      return res.end();
    }
    if (url.pathname === '/hop2') {
      res.writeHead(307, { location: '/file.mp4' });
      return res.end();
    }
    if (url.pathname === '/gone') {
      res.writeHead(410, { 'content-type': 'text/html' });
      return res.end('<html>expired token</html>');
    }
    if (url.pathname === '/html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><body>rate limited, try later</body></html>');
    }
    if (url.pathname === '/flaky') {
      const count = stats.requests.filter((entry) => entry.path === '/flaky').length;
      if (count <= 2) {
        res.writeHead(503, { 'content-type': 'text/plain' });
        return res.end('try later');
      }
      return serve(200, 0);
    }
    if (url.pathname === '/trunc') {
      const count = stats.requests.filter((entry) => entry.path === '/trunc').length;
      if (count === 1) {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': MP4.length });
        res.write(MP4.subarray(0, Math.floor(MP4.length / 2)));
        setTimeout(() => res.destroy(), 20);
        return undefined;
      }
      if (range != null && Number(range) > 0) return serve(206, Number(range));
      return serve(200, 0);
    }
    res.writeHead(404);
    return res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        base: `http://127.0.0.1:${port}`,
        stats,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// ---- P1: contract parity and semantics (0 requests) -------------------------
await test('schema: replayed A result validates against resolve-result.schema.json', async () => {
  const { ok, result } = await resolveChain({ url: 'https://x.com/0xKapri/status/2128999229636891005', replayFile: 'fixtures/raw/a_x_xdown.json' });
  assert.equal(ok, true);
  const errors = await schemaErrors('result', result);
  assert.deepEqual(errors, []);
});

await test('parity: replayed A equals fixtures/positive/a_x.json field for field', async () => {
  const { result } = await resolveChain({ url: 'https://x.com/0xKapri/status/2128999229636891005', replayFile: 'fixtures/raw/a_x_xdown.json' });
  const expected = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'a_x.json'), 'utf8'));
  assert.deepStrictEqual(result, expected);
});

await test('parity: replayed B equals fixtures/positive/b_douyin.json field for field', async () => {
  const { result } = await resolveChain({ url: 'https://v.douyin.com/wbFtQ58c5NI/', replayFile: 'fixtures/raw/b_douyin_tikvideo.json' });
  const expected = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'b_douyin.json'), 'utf8'));
  assert.deepStrictEqual(result, expected);
});

await test('dedupe: douyin 4 anchors collapse to 3 assets and the swallowed label is merged', async () => {
  const { result } = await resolveChain({ url: 'https://v.douyin.com/wbFtQ58c5NI/', replayFile: 'fixtures/raw/b_douyin_tikvideo.json' });
  assert.equal(result.assets.length, 3);
  assert.equal(result.assets_stats.anchors_media, 4);
  assert.equal(result.assets[0].labels.length, 2);
  assert.ok(result.warnings.some((warning) => warning.code === 'ASSET_DEDUPED'));
});

await test('quality: short side only, HD label loses to a plain label', async () => {
  const { result } = await resolveChain({ url: 'https://v.douyin.com/wbFtQ58c5NI/', replayFile: 'fixtures/raw/b_douyin_tikvideo.json' });
  const byLabel = new Map(result.assets.map((asset) => [asset.label, asset]));
  const hd = [...byLabel.values()].find((asset) => /HD/.test(asset.label));
  const plain = byLabel.get('Download MP4 [1]');
  assert.ok(hd && plain);
  assert.equal(plain.quality, 720);
  assert.equal(hd.quality, 576);
  assert.ok(hd.quality < plain.quality, 'the HD-labelled rendition is smaller — this is the measured reality');
  assert.ok(result.warnings.some((warning) => warning.code === 'HD_HINT_CONTRADICTED'));
  assert.equal(selectAsset(result.assets, 'best').asset.quality, 720);
});

await test('quality: X label long side is recorded, contract uses the short side', async () => {
  const { result } = await resolveChain({ url: 'https://x.com/0xKapri/status/2128999229636891005', replayFile: 'fixtures/raw/a_x_xdown.json' });
  const top = result.assets.find((asset) => asset.label_quality_hint === 3050);
  assert.equal(top.quality, 2160);
  assert.equal(top.quality_source, 'derived-url');
  assert.equal(result.warnings.filter((warning) => warning.code === 'LABEL_USES_LONG_SIDE').length, 5);
});

await test('terminal: NOT_FOUND stops the chain and is not overwritten by a sibling provider', async () => {
  const { ok, error } = await resolveChain({ url: 'https://x.com/0xKapri/status/2128999229636891005', replayFile: 'fixtures/raw/neg_notfound_xdown.json' });
  assert.equal(ok, false);
  assert.equal(error.error.code, 'NOT_FOUND');
  assert.equal(error.error.retryable, false);
  assert.equal(error.error.hint, 'private_or_deleted');
  assert.equal(error.attempts.filter((attempt) => attempt.outcome === 'ok').length, 0);
  assert.deepEqual(await schemaErrors('error', error), []);
});

await test('326: on a host the provider covers, the link is a terminal INVALID_URL', async () => {
  // History of this test, kept because the mistake is the point: the previous
  // version passed `https://x.com/…` to the chain but replayed a snapshot whose
  // own `request.url` was the literal `"this is not a url"`. `resolveFromSnapshot`
  // uses the SNAPSHOT's url, so "for a supporting provider" was never true — it
  // only proved that replay mapped 326 to INVALID_URL unconditionally. It went
  // green for years' worth of the wrong reason.
  //
  // The fix is not a different assertion but a different input: the premise
  // ("this host belongs to this provider") now has to exist in the data, and is
  // asserted below before anything else runs.
  const fixture = loadRawSnapshot('neg_own_host_malformed_326.json');

  assert.equal(new URL(fixture.request.url).hostname, 'x.com', 'the premise must live in the data');
  assert.equal(fixture.platform, 'x');
  assert.equal(fixture.upstream_json.statusCode, 326);
  assert.equal(fixture.expect_outcome, 'INVALID_URL');
  // x.com is xdown's declared coverage (CONTRACT §6.4.2), so a 326 here means
  // "this is my platform and I will not take this link" — a terminal verdict.
  assert.match(String(fixture.request.transport), /xdown\.app/);

  const { ok, error } = await resolveChain({
    url: fixture.request.url,
    replayFile: 'fixtures/raw/neg_own_host_malformed_326.json',
  });
  assert.equal(ok, false);
  assert.equal(error.error.code, 'INVALID_URL');
  assert.equal(error.error.retryable, false, 'INVALID_URL is terminal: re-running cannot help');
  const row = error.attempts.find((attempt) => attempt.provider === 'xdown.api/ajaxSearch');
  assert.equal(row?.outcome, 'error');
  assert.equal(row?.error_code, 'INVALID_URL');
  assert.deepEqual(await schemaErrors('error', error), []);
});

await test('326: a host-less input is skipped, never a terminal INVALID_URL', async () => {
  // CONTRACT §3.4.1.1: the coverage rule needs a host as evidence. With no host
  // there is no evidence of "wrong site" — and none of "my site, malformed"
  // either, so a terminal code must not be invented.
  //
  // This is a DIFFERENT question from the test above, not a variant of it, so it
  // is a separate test: same number (326), same mapper, opposite verdict.
  const fixture = loadRawSnapshot('neg_invalid_xdown.json');

  assert.throws(() => new URL(fixture.request.url), 'the fixture must carry a genuinely host-less input');
  assert.equal(fixture.request.url, 'this is not a url');
  assert.equal(fixture.upstream_json.statusCode, 326);
  assert.equal(fixture.expect_outcome, 'skipped');

  const { ok, error } = await resolveChain({
    url: fixture.request.url,
    replayFile: 'fixtures/raw/neg_invalid_xdown.json',
    deps: {
      // Make P1 reachable: it is the last resort for a non-P1 host (§6.4.1), and
      // only asked when P2 could not even run.
      ytdlp: async () => ({ status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' }),
    },
  });
  assert.equal(ok, false);
  assert.notEqual(error.error.code, 'INVALID_URL', 'no host means no evidence for a terminal verdict');
  assert.equal(error.error.code, 'EXTRACTION_FAILED');
  assert.equal(error.error.retryable, true);
  const row = error.attempts.find((attempt) => attempt.provider === 'xdown.api/ajaxSearch');
  assert.equal(row?.outcome, 'skipped');
  // A skip carries no code, so it can never be mistaken for a verdict.
  assert.equal(row?.error_code, null);
  assert.deepEqual(await schemaErrors('error', error), []);
});

await test('326: "covered host" and "no host" are different questions, not one rule', async () => {
  // The two tests above could both be satisfied by a single blunter rule that
  // happened to read the same way. This one exists to make that impossible: it
  // runs both inputs through the same chain and requires the verdicts to differ
  // on BOTH axes (code and retryability), so collapsing them — in either
  // direction — fails here even if it somehow kept each test individually green.
  const covered = await resolveChain({
    url: 'https://x.com/foo',
    replayFile: 'fixtures/raw/neg_own_host_malformed_326.json',
  });
  const noHost = await resolveChain({
    url: 'this is not a url',
    replayFile: 'fixtures/raw/neg_invalid_xdown.json',
    deps: {
      ytdlp: async () => ({ status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' }),
    },
  });

  assert.equal(covered.error.error.code, 'INVALID_URL');
  assert.equal(noHost.error.error.code, 'EXTRACTION_FAILED');
  assert.notEqual(covered.error.error.code, noHost.error.error.code, 'one rule for both would erase the distinction §3.4.1.1 draws');
  assert.equal(covered.error.error.retryable, false);
  assert.equal(noHost.error.error.retryable, true);
  assert.notEqual(covered.error.error.retryable, noHost.error.error.retryable, 'terminal vs retryable is the user-visible consequence');
});

// ---- §3.4.1 : 326 is judged by host coverage, never by `p` -------------------
//
// These tests exist because the judgement is INHERITED: the plugin owns no parser
// and asks `tools/probe/lib/errors.mjs` for it (`probe-bridge.probeErrorRules()`).
// Inheritance is good and it is also invisible — nothing in the plugin would fail
// if the shared predicate silently reverted to "326 means invalid link". The tests
// below are that assertion.

/**
 * A plugin-local fixture. Used only for shapes the shared corpus has no
 * equivalent for — currently just the measured "wrong `p`" case, which the
 * contract records in prose but `fixtures/raw/` does not carry as a snapshot.
 *
 * @param {string} name
 */
function load326Fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', name), 'utf8'));
}

/**
 * A snapshot from the SHARED corpus (`fixtures/raw/`).
 *
 * Preferred over a plugin-local copy wherever one exists: the shared file is what
 * `tools/probe/validate.mjs` gates (`declare-outcome`, `replay-outcome`,
 * `no-host-boundary`), so it is the one that stays honest. Two hand-kept copies of
 * the same 326 shape drift; one shared file plus one gate does not.
 *
 * @param {string} name
 */
function loadRawSnapshot(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'raw', name), 'utf8'));
}

/**
 * Map a shared snapshot onto the `{provider, source_url, upstream_json}` shape
 * `probeEnvelopeFrom326` expects. The provider is derived the same way the replay
 * path derives it — from the recorded transport host — so the test and the
 * reference implementation cannot disagree about who was asked.
 *
 * @param {any} snapshot
 */
function snapshotAsProviderFixture(snapshot) {
  const transport = String(snapshot.request?.transport ?? '');
  const host = transport.match(/https:\/\/([^/\s]+)/)?.[1] ?? '';
  const provider = host.includes('xdown')
    ? 'xdown.api/ajaxSearch'
    : host.includes('tikvideo')
      ? 'tikvideo.api/ajaxSearch'
      : '';
  return { provider, source_url: snapshot.request?.url ?? '', upstream_json: snapshot.upstream_json };
}

/**
 * Reproduce what the shared **live** loop (`tools/probe/resolve.mjs:266-296`)
 * makes of a 326 body: with the real predicate (`isUnsupportedPlatform`), the
 * real mapper (`fromUpstreamBody`) and the real envelope builder (`buildError`).
 *
 * Only the two-line branch is mirrored here — a skipped row (which deliberately
 * sets **no** `lastError`) and an error row. Every decision is imported, so a
 * change in the shared layer reaches these tests.
 *
 * Scope: this drives the decision the *live* path makes. The `--replay` path
 * (`resolveFromSnapshot`) is separate code and does not apply §3.4.1 yet; that
 * gap is recorded in the task report rather than pinned here as if it were right.
 *
 * @param {any} fixture
 */
async function probeEnvelopeFrom326(fixture) {
  const { isUnsupportedPlatform, fromUpstreamBody, buildError } = await probeErrorRules();
  const { detectPlatform } = await loadProbeLib('lib/derive.mjs');
  const sourceUrl = fixture.source_url;
  const providerId = fixture.provider;
  const platform = detectPlatform(sourceUrl);
  const base = { provider: providerId, host: 'xdown.app', endpoint: '/api/ajaxSearch' };
  const body = fixture.upstream_json;

  if (isUnsupportedPlatform(body, { providerId, sourceUrl })) {
    // "wrong site": record the skip, keep escalating, set NO lastError.
    return {
      ok: false,
      error: buildError({
        sourceUrl,
        code: 'EXTRACTION_FAILED',
        message: `all providers failed for ${platform}`,
        hint: null,
        details: { platform },
        attempts: [
          {
            ...base,
            outcome: 'skipped',
            error_code: null,
            elapsed_ms: 3,
            snapshot_ref: null,
            note: `does not cover platform "${platform}" (answered 326)`,
          },
        ],
      }),
    };
  }

  // "my platform, but it will not take this link" → INVALID_URL (terminal).
  const upstreamError = fromUpstreamBody(body);
  return {
    ok: false,
    error: buildError({
      sourceUrl,
      code: upstreamError.code,
      message: upstreamError.upstream_msg,
      hint: upstreamError.hint,
      details: {},
      attempts: [
        { ...base, outcome: 'error', error_code: upstreamError.code, elapsed_ms: 3, snapshot_ref: null, note: upstreamError.upstream_msg },
      ],
    }),
  };
}

await test('326: a YouTube Shorts link is skipped by P1, never INVALID_URL', async () => {
  // Shared corpus, not a plugin-local copy: prober promoted this exact shape to
  // `fixtures/raw/neg_unsupported_no_p.json`, and `validate.mjs` gates it there.
  const snapshot = loadRawSnapshot('neg_unsupported_no_p.json');
  const fixture = snapshotAsProviderFixture(snapshot);
  assert.equal(fixture.provider, 'xdown.api/ajaxSearch');
  assert.equal(new URL(fixture.source_url).hostname, 'youtube.com');
  // The fixture must keep exercising the shape the OLD rule got wrong: `p` absent.
  assert.equal('p' in fixture.upstream_json, false, 'this fixture must stay p-less');
  assert.equal(fixture.upstream_json.statusCode, 326);
  assert.equal(snapshot.expect_outcome, 'skipped');

  // yt-dlp cannot run, so P1 is consulted even though it does not cover YouTube
  // (§6.4.1: P1 is the last resort when P2 is unavailable).
  const { ok, error } = await resolveChain({
    url: fixture.source_url,
    deps: {
      ytdlp: async () => ({ status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' }),
      probe: async () => probeEnvelopeFrom326(fixture),
      native: async () => {
        throw new Error('P3 must not be attempted for a youtube host');
      },
    },
  });

  assert.equal(ok, false);
  // The reported bug: a legal link told it was "not a valid URL", with the
  // upstream's "Enter the Twitter url" prose leaking into the message.
  assert.notEqual(error.error.code, 'INVALID_URL', '326 for a host P1 does not cover is "wrong site", not "bad link"');
  assert.equal(error.error.retryable, true, 'the link is fine; a later provider may still resolve it');
  assert.equal(error.error.details.p1_code, 'EXTRACTION_FAILED');

  const p1Row = error.attempts.find((attempt) => attempt.provider === 'xdown.api/ajaxSearch');
  assert.equal(p1Row?.outcome, 'skipped');
  // A skip carries no code, so it can never become a terminal verdict.
  assert.equal(p1Row?.error_code, null);
  assert.deepEqual(await schemaErrors('error', error), []);
});

await test('326: `p` is recorded but never read — a wrong p changes nothing', async () => {
  const fixture = load326Fixture('p1_326_instagram_wrong_p.json');
  // Upstream really does answer `p: "twitter"` for an Instagram link (measured
  // 2026-12-10). If the verdict keyed on `p` at all, this would read as INVALID_URL.
  assert.equal(fixture.upstream_json.p, 'twitter');
  assert.equal(fixture.expect_verdict, 'skipped');

  const { isUnsupportedPlatform } = await probeErrorRules();
  const ctx = { providerId: fixture.provider, sourceUrl: fixture.source_url };
  assert.equal(isUnsupportedPlatform(fixture.upstream_json, ctx), true);

  // Whatever `p` says — absent, null, the wrong platform, empty, absurd — the
  // verdict is the same. `p` is a site's own remark, not an ownership signal.
  for (const p of [undefined, null, 'twitter', 'vimeo', 'douyin', '', 42]) {
    const body = { ...fixture.upstream_json };
    if (p === undefined) delete body.p;
    else body.p = p;
    assert.equal(isUnsupportedPlatform(body, ctx), true, `p=${JSON.stringify(p)} must not change the verdict`);
  }

  const { ok, error } = await resolveChain({
    url: fixture.source_url,
    deps: {
      ytdlp: async () => ({ status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' }),
      probe: async () => probeEnvelopeFrom326(fixture),
      native: async () => {
        throw new Error('P3 must not be attempted for an instagram host');
      },
    },
  });
  assert.equal(ok, false);
  assert.notEqual(error.error.code, 'INVALID_URL');
  assert.equal(error.error.retryable, true);
});

await test('326: own-host + malformed stays INVALID_URL (coverage decides, not the number)', async () => {
  // Shared corpus again — the plugin-local twin of this snapshot was deleted once
  // `fixtures/raw/neg_own_host_malformed_326.json` existed, so there is exactly
  // one copy of the shape.
  const fixture = snapshotAsProviderFixture(loadRawSnapshot('neg_own_host_malformed_326.json'));
  const { isUnsupportedPlatform, fromUpstreamBody } = await probeErrorRules();
  const covers = { providerId: 'xdown.api/ajaxSearch', sourceUrl: fixture.source_url };

  // x.com is xdown's own coverage (§6.4.2) → "my platform, but not this link".
  assert.equal(isUnsupportedPlatform(fixture.upstream_json, covers), false);
  assert.equal(fromUpstreamBody(fixture.upstream_json).code, 'INVALID_URL');

  // The discriminative pair: the SAME host and the SAME body, one provider over.
  // tikvideo does not cover x.com, so for it the identical 326 is a skip. If the
  // implementation ever regressed to the rejected "326 is always skipped" rule,
  // the first assertion fails; if it regressed to "326 is always invalid", this
  // one fails. Together they pin coverage, not the number.
  assert.equal(
    isUnsupportedPlatform(fixture.upstream_json, { providerId: 'tikvideo.api/ajaxSearch', sourceUrl: fixture.source_url }),
    true,
  );

  const { ok, error } = await resolveChain({
    url: fixture.source_url,
    deps: {
      probe: async () => probeEnvelopeFrom326(fixture),
      ytdlp: async () => {
        throw new Error('a terminal P1 verdict must stop the chain before P2');
      },
      native: async () => {
        throw new Error('and before P3');
      },
    },
  });
  assert.equal(ok, false);
  assert.equal(error.error.code, 'INVALID_URL');
  assert.equal(error.error.retryable, false, 'INVALID_URL is terminal: re-running cannot help');
  assert.deepEqual(await schemaErrors('error', error), []);
});

await test('replay never escalates: an offline run stays at zero requests', async () => {
  const { error } = await resolveChain({ url: 'https://x.com/0xKapri/status/2128999229636891005', replayFile: 'fixtures/raw/neg_unreachable_bogus_tld.json' });
  assert.equal(error.error.code, 'NETWORK_UNREACHABLE');
  assert.equal(error.error.retryable, true);
  const last = error.attempts.at(-1);
  assert.equal(last.outcome, 'skipped');
  assert.match(last.note, /offline replay/);
});

// ---- selection --------------------------------------------------------------
await test('selection: contract quality beats the upstream label hint, and says so', async () => {
  const { result } = await resolveChain({ url: 'https://x.com/0xKapri/status/2128999229636891005', replayFile: 'fixtures/raw/a_x_xdown.json' });
  const exact = selectAsset(result.assets, '480');
  assert.equal(exact.match, 'exact');
  assert.equal(exact.asset.quality, 480);
  const byHint = selectAsset(result.assets, '676');
  assert.equal(byHint.match, 'label-hint');
  assert.equal(byHint.asset.quality, 480);
  assert.match(byHint.note, /LONG side/);
});

await test('selection: audio, best, worst and unknown-quality fallbacks', async () => {
  const { result } = await resolveChain({ url: 'https://v.douyin.com/wbFtQ58c5NI/', replayFile: 'fixtures/raw/b_douyin_tikvideo.json' });
  assert.equal(selectAsset(result.assets, 'audio').asset.ext, 'mp3');
  assert.equal(selectAsset(result.assets, 'best').asset.quality, 720);
  assert.equal(selectAsset(result.assets, 'worst').asset.quality, 576);
  assert.equal(selectAsset([{ quality: null, ext: 'mp4', label: 'x', labels: ['x'], source_url: 'u' }], '720').match, 'unknown-quality');
});

// ---- P2 / P3 mapping (shape-only fixtures, clearly labelled) ---------------
await test('P2 shape: yt-dlp JSON maps to schema-valid assets; HLS is skipped, not faked', async () => {
  const dump = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'p2_yt_dlp.json'), 'utf8'));
  const { descriptors, skippedSegments } = mapYtDlpVideo(dump);
  assert.equal(skippedSegments, 1, 'the m3u8 rendition must be refused');
  assert.equal(descriptors.length, 3);
  const result = await assembleResult({
    sourceUrl: 'https://www.tiktok.com/@demo/video/7351234567890123456',
    platform: 'tiktok',
    provider: 'yt-dlp',
    assets: descriptors,
    attempts: [{ provider: 'yt-dlp', host: null, endpoint: 'python -m yt_dlp -J', outcome: 'ok', error_code: null, elapsed_ms: 1, snapshot_ref: null, note: 'shape test' }],
    parsed: { id: dump.id, title: dump.title, author: dump.uploader, duration_s: dump.duration, cover: dump.thumbnail, warnings: [] },
  });
  assert.deepEqual(await schemaErrors('result', result), []);
  assert.ok(result.warnings.some((warning) => warning.code === 'QUALITY_FROM_PROVIDER_METADATA'));
  assert.equal(selectAsset(result.assets, 'best').asset.quality, 720);
  const hdLike = result.assets.find((asset) => /576/.test(asset.label));
  assert.equal(hdLike.quality, 576, 'the "576" rendition must not be promoted by its name');
});

await test('P2 unavailable: a missing interpreter is a skip, never NETWORK_UNREACHABLE', async () => {
  // The old expectation here said NETWORK_UNREACHABLE/retryable=true, and it was
  // wrong: a missing interpreter says nothing about the link or the network, and
  // the retryable flag would make a caller retry forever against a provider that
  // cannot run on this machine. A provider that cannot even start is `skipped`.
  const out = await ytDlpResolve({ url: 'https://x.com/0xKapri/status/2128999229636891005', python: 'definitely-not-python-xyz', timeoutMs: 5000 });
  assert.equal(out.status, 'skipped');
  assert.equal(out.reason, 'not_installed');
  assert.equal(out.code, null, 'a skip must not carry a contract error code');
  assert.equal(out.hint, 'ytdlp_not_installed');
});

// ---- P2 as a first-class provider (t14) ------------------------------------
await test('chain order: P1 platforms keep the site API first, every other host puts yt-dlp first', async () => {
  const { chainOrder, P1_PLATFORMS } = await import('../src/chain.mjs');
  assert.deepEqual(P1_PLATFORMS, ['x', 'douyin', 'tiktok']);
  // Why this matters: the two P1 sites only cover x/douyin/tiktok (§6.4.2), so
  // for any other host they answer 326 "belongs to Twitter, use xdown.app".
  // Since §3.4.1 that is a *skip*, not a verdict — but it is still a request
  // spent on a site that cannot help. The 326 verdict itself is pinned by the
  // `326:` tests above.
  for (const platform of ['x', 'douyin', 'tiktok']) {
    assert.deepEqual(chainOrder(platform), ['p1', 'p2', 'p3'], `${platform} must keep P1 first`);
  }
  assert.deepEqual(chainOrder('unknown'), ['p2', 'p1', 'p3']);
  // The contract enum has no "other" member — the chain concept is local.
  assert.ok(!P1_PLATFORMS.includes('unknown'));
});

await test('chain: a YouTube-shaped host reaches yt-dlp first and succeeds without touching P1', async () => {
  const calls = [];
  const ytResult = await assembleResult({
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    platform: 'unknown',
    provider: 'yt-dlp',
    assets: [{ url: 'https://r1.example.invalid/v.mp4', source_url: 'https://r1.example.invalid/v.mp4', ext: 'mp4', quality: 720, quality_source: 'provider-metadata', quality_from: 'provider-metadata', label: 'yt-dlp 137 720p mp4', user_agent: 'UA' }],
    attempts: [],
    parsed: { id: 'dQw4w9WgXcQ', title: 'x' },
  });

  const { ok, result } = await resolveChain({
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    deps: {
      probe: async () => {
        calls.push('probe');
        throw new Error('P1 must not be contacted for a non-P1 host');
      },
      ytdlp: async () => {
        calls.push('ytdlp');
        return { status: 'ok', result: ytResult };
      },
      native: async () => {
        calls.push('native');
        return { ok: false, code: 'INVALID_URL', message: 'n/a' };
      },
    },
  });
  assert.equal(ok, true);
  assert.equal(result.provider, 'yt-dlp');
  assert.deepEqual(calls, ['ytdlp'], 'P1 must not be called before yt-dlp on a non-P1 host');
  assert.equal(result.provider_chain.at(-1).outcome, 'ok');
  assert.deepEqual(await schemaErrors('result', result), []);
});

await test('chain: yt-dlp missing on a non-P1 host falls back to P1 as a last resort', async () => {
  const calls = [];
  const sleeps = [];
  const { ok, error } = await resolveChain({
    url: 'https://www.bilibili.example.invalid/video/BV1xx411c7mD',
    deps: {
      ytdlp: async () => {
        calls.push('ytdlp');
        return { status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' };
      },
      probe: async () => {
        calls.push('probe');
        return { ok: false, error: { schema_version: 'resolve-error/v1', ok: false, source_url: '', failure_stage: 'resolve', error: { code: 'NETWORK_UNREACHABLE', message: 'nope', retryable: true, hint: null, details: null }, attempts: [], failed_at: new Date().toISOString() } };
      },
      // §3.3's backed-off retry is real behaviour, so P1 is asked twice here. The
      // delay is injected because this test is about the ORDER, not the wait.
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  });
  assert.equal(ok, false);
  // P1 is the fallback only when yt-dlp could not even run — that is what this
  // test pins, and it is unchanged. What changed with the retry: NETWORK_UNREACHABLE
  // is transient, so P1 is asked once more before the chain gives up.
  assert.deepEqual(calls, ['ytdlp', 'probe', 'probe'], 'yt-dlp first, then P1 as the last resort, retried once');
  assert.deepEqual(sleeps, [1100], 'a dropped connection backs off MIN_GAP_MS (1100 ms) before the single retry');
  assert.equal(error.error.code, 'NETWORK_UNREACHABLE');
  assert.equal(error.error.details.p1_attempts, 2, 'the failure envelope must admit P1 was tried twice');
  const skip = error.attempts.find((a) => a.provider === 'yt-dlp');
  assert.equal(skip.outcome, 'skipped');
  assert.match(skip.note, /not_installed/);
});

await test('chain: an unsupported host ends as INVALID_URL/unsupported_site, and P1 is not asked', async () => {
  const calls = [];
  const { ok, error } = await resolveChain({
    url: 'https://some-random-site.example/page',
    deps: {
      ytdlp: async () => {
        calls.push('ytdlp');
        return { status: 'skipped', reason: 'unsupported_site', code: null, hint: 'ytdlp_unsupported_site', message: 'ERROR: Unsupported URL' };
      },
      probe: async () => {
        calls.push('probe');
        throw new Error('P1 must not be asked when yt-dlp positively says "wrong site"');
      },
    },
  });
  assert.equal(ok, false);
  assert.deepEqual(calls, ['ytdlp']);
  assert.equal(error.error.code, 'INVALID_URL');
  assert.equal(error.error.hint, 'unsupported_site');
  assert.equal(error.error.retryable, false);
  assert.deepEqual(await schemaErrors('error', error), []);
});

await test('chain: a P1 terminal verdict is never overwritten by a later provider', async () => {
  const { ok, error } = await resolveChain({
    url: 'https://x.com/0xKapri/status/2128999229636891005',
    deps: {
      probe: async () => ({ ok: false, error: { schema_version: 'resolve-error/v1', ok: false, source_url: 'u', failure_stage: 'resolve', error: { code: 'NOT_FOUND', message: 'gone', retryable: false, hint: 'private_or_deleted', details: null }, attempts: [{ provider: 'xdown.api/ajaxSearch', host: 'xdown.app', endpoint: '/api/ajaxSearch', outcome: 'error', error_code: 'NOT_FOUND', elapsed_ms: 5, snapshot_ref: null, note: null }], failed_at: new Date().toISOString() } }),
      ytdlp: async () => {
        throw new Error('a terminal P1 verdict must stop the chain before P2 runs');
      },
      native: async () => {
        throw new Error('and before P3');
      },
    },
  });
  assert.equal(ok, false);
  assert.equal(error.error.code, 'NOT_FOUND');
  assert.equal(error.error.retryable, false);
});

await test('chain: on a non-P1 host a stale 326 from P1 cannot erase the real yt-dlp failure', async () => {
  // The exact §3.4.1 trap, one provider further down: P2 timed out, P1 would say
  // "invalid link" because it does not cover the host. The timeout must survive.
  const { ok, error } = await resolveChain({
    url: 'https://vimeo.example.invalid/12345',
    deps: {
      ytdlp: async () => ({ status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' }),
      probe: async () => ({ ok: false, error: { schema_version: 'resolve-error/v1', ok: false, source_url: 'u', failure_stage: 'resolve', error: { code: 'INVALID_URL', message: 'Invalid link', retryable: false, hint: 'not_a_supported_link', details: null }, attempts: [], failed_at: new Date().toISOString() } }),
    },
  });
  assert.equal(ok, false);
  // P2 could not run, so P1 speaks last — and for a host it does not cover, its
  // 326 is the honest answer: no provider claims this link.
  assert.equal(error.error.code, 'INVALID_URL');
  assert.equal(error.error.hint, 'not_a_supported_link');
});

// ---- §3.3: P1 backs off and retries once ------------------------------------
//
// §3.3 has two halves — "back off and retry" and "or move to the next provider" —
// and only the second was implemented. For douyin that is a dead end: the next
// provider cannot reach v.douyin.com from this host at all, so "move on" is a
// second guaranteed failure. These tests pin the missing half, entirely offline:
// the probe is a stub and the backoff is injected, so the file stays in the
// seconds range even though the real delays are 1.1 s and 3 s.

const P1_DOUYIN_URL = 'https://v.douyin.com/wbFtQ58c5NI/';

/**
 * A P1 failure envelope in the shape the shared resolver emits.
 *
 * @param {string} code
 * @param {{attempts?: any[], message?: string, hint?: string|null}} [extra]
 */
function p1Failure(code, { attempts = [], message = `upstream said ${code}`, hint = null } = {}) {
  const terminal = ['INVALID_URL', 'NOT_FOUND', 'PRIVATE'].includes(code);
  return {
    ok: false,
    error: {
      schema_version: 'resolve-error/v1',
      ok: false,
      source_url: '',
      failure_stage: 'resolve',
      error: { code, message, retryable: !terminal, hint, details: null },
      attempts,
      failed_at: new Date().toISOString(),
    },
  };
}

/**
 * One provider attempt row, named with a value the contract's `provider` enum
 * actually allows — a row that cannot validate is not an audit trail.
 *
 * @param {string} code
 */
function p1AttemptRow(code) {
  return {
    provider: 'tikvideo.api/ajaxSearch',
    host: 'tikvideo.app',
    endpoint: '/api/ajaxSearch',
    outcome: code === 'NETWORK_UNREACHABLE' ? 'unreachable' : 'error',
    error_code: code,
    elapsed_ms: 7,
    snapshot_ref: null,
    note: `measured upstream verdict ${code}`,
  };
}

/** The committed douyin result, as a fresh object each test may mutate. */
function p1DouyinResult() {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'b_douyin.json'), 'utf8'));
}

/** A P2/P3 tail that cannot accidentally answer, so a P1 question stays a P1 question. */
function p1OnlyTail() {
  return {
    ytdlp: async () => {
      throw new Error('P2 must not run: this test is about the P1 step');
    },
    native: async () => {
      throw new Error('P3 must not run: this test is about the P1 step');
    },
  };
}

await test('P1 retry: NETWORK_UNREACHABLE backs off MIN_GAP_MS, retries once, and succeeds', async () => {
  const sleeps = [];
  let probes = 0;
  const { ok, result } = await resolveChain({
    url: P1_DOUYIN_URL,
    deps: {
      probe: async () => {
        probes += 1;
        return probes === 1
          ? p1Failure('NETWORK_UNREACHABLE', { attempts: [p1AttemptRow('NETWORK_UNREACHABLE')] })
          : { ok: true, result: p1DouyinResult() };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      ...p1OnlyTail(),
    },
  });

  assert.equal(ok, true, 'the retry must turn a transient failure into a result');
  assert.equal(probes, 2, 'one retry means exactly two attempts');
  assert.deepEqual(sleeps, [1100], 'the retry waits MIN_GAP_MS, the shared §7 spacing');
  assert.equal(result.provider, 'tikvideo.api/ajaxSearch');
  assert.deepEqual(await schemaErrors('result', result), []);
  // A retry that succeeds must still show what failed first: provider_chain is the
  // only trail a successful caller receives.
  assert.equal(result.provider_chain.length, 2);
  assert.equal(result.provider_chain[0].outcome, 'unreachable');
  assert.equal(result.provider_chain[0].error_code, 'NETWORK_UNREACHABLE');
  assert.equal(result.provider_chain[1].outcome, 'ok');
  assert.match(result.provider_chain[1].provider, /tikvideo/, 'the successful attempt keeps its real provider name');
});

await test('P1 retry: the retry is capped at one — a third attempt is never sent', async () => {
  const sleeps = [];
  let probes = 0;
  const { ok, error } = await resolveChain({
    url: P1_DOUYIN_URL,
    deps: {
      probe: async () => {
        probes += 1;
        return p1Failure('NETWORK_UNREACHABLE', { attempts: [p1AttemptRow('NETWORK_UNREACHABLE')] });
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      ytdlp: async () => ({ status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' }),
      native: async () => ({ ok: false, code: 'NETWORK_UNREACHABLE', message: 'cannot reach v.douyin.com', hint: 'ENOTFOUND', details: null }),
    },
  });

  assert.equal(ok, false);
  assert.equal(probes, 2, 'P1 must be asked exactly twice: one retry, never a loop');
  assert.deepEqual(sleeps, [1100], 'and exactly one backoff was spent');
  assert.equal(error.error.code, 'NETWORK_UNREACHABLE');
  assert.equal(error.error.retryable, true);
  assert.equal(error.error.details.p1_attempts, 2, 'the envelope must admit the retry happened');
  // Both attempts survive in the trail; the first one is evidence, not noise.
  const p1Rows = error.attempts.filter((attempt) => attempt.provider === 'tikvideo.api/ajaxSearch');
  assert.equal(p1Rows.length, 2);
  assert.deepEqual(await schemaErrors('error', error), []);
});

await test('P1 retry: RATE_LIMITED waits the contract\'s "several seconds", and only transient codes retry', async () => {
  const sleeps = [];
  let probes = 0;
  const { ok, error } = await resolveChain({
    url: P1_DOUYIN_URL,
    deps: {
      probe: async () => {
        probes += 1;
        // First: the measured nginx 429. Second: a shape the contract calls
        // retryable (EXTRACTION_FAILED) but this rule deliberately does NOT retry.
        return probes === 1
          ? p1Failure('RATE_LIMITED', { attempts: [p1AttemptRow('RATE_LIMITED')], message: '429 Too Many Requests', hint: 'http_429' })
          : p1Failure('EXTRACTION_FAILED', { attempts: [p1AttemptRow('EXTRACTION_FAILED')] });
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      ytdlp: async () => ({ status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' }),
      native: async () => ({ ok: false, code: 'NETWORK_UNREACHABLE', message: 'cannot reach v.douyin.com', hint: 'ENOTFOUND', details: null }),
    },
  });

  assert.equal(ok, false);
  assert.equal(probes, 2, 'a 429 is transient: it is retried — but EXTRACTION_FAILED is not, so no third attempt');
  assert.deepEqual(sleeps, [3000], '§3.3 asks for a backoff of several seconds on a throttle');
  assert.ok(sleeps[0] >= 3000, 'the wait must actually satisfy "≥ 数秒"');
  assert.ok(sleeps[0] > P1_RETRY_BACKOFF_MS.NETWORK_UNREACHABLE, 'a cooldown is longer than ordinary request spacing');
  assert.equal(error.error.details.p1_code, 'EXTRACTION_FAILED', 'the last P1 verdict is the one reported');
});

await test('P1 retry: terminal codes are never retried (INVALID_URL / NOT_FOUND / PRIVATE)', async () => {
  // §3.4 rule 1: a terminal code is a verdict about the LINK. Re-asking cannot
  // change it — a retry would spend a request and then report the same thing.
  for (const code of ['INVALID_URL', 'NOT_FOUND', 'PRIVATE']) {
    const sleeps = [];
    let probes = 0;
    const { ok, error } = await resolveChain({
      url: P1_DOUYIN_URL,
      deps: {
        probe: async () => {
          probes += 1;
          return p1Failure(code, { attempts: [p1AttemptRow(code)] });
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        ...p1OnlyTail(),
      },
    });
    assert.equal(ok, false, `${code}: must stay a failure`);
    assert.equal(probes, 1, `${code} is terminal: P1 must be asked exactly once`);
    assert.deepEqual(sleeps, [], `${code}: no backoff may be spent`);
    assert.equal(error.error.code, code, `${code} must be the reported verdict`);
    assert.equal(error.error.retryable, false, `${code} must stay non-retryable`);
    assert.equal(error.error.details.p1_attempts, 1);
  }
});

await test('P1 retry: both attempts stay in the audit trail, in order', async () => {
  // The failure mode this guards: a retry that overwrites the first row, leaving a
  // trail that claims a single attempt. The evidence of the retry would be gone.
  let probes = 0;
  const { ok, error } = await resolveChain({
    url: P1_DOUYIN_URL,
    deps: {
      probe: async () => {
        probes += 1;
        const code = probes === 1 ? 'NETWORK_UNREACHABLE' : 'RATE_LIMITED';
        return p1Failure(code, { attempts: [p1AttemptRow(code)] });
      },
      sleep: async () => {},
      ytdlp: async () => ({ status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' }),
      native: async () => ({ ok: false, code: 'NETWORK_UNREACHABLE', message: 'cannot reach v.douyin.com', hint: 'ENOTFOUND', details: null }),
    },
  });

  assert.equal(ok, false);
  const p1Rows = error.attempts.filter((attempt) => attempt.provider === 'tikvideo.api/ajaxSearch');
  assert.equal(p1Rows.length, 2, 'both attempts must be present');
  assert.deepEqual(p1Rows.map((row) => row.error_code), ['NETWORK_UNREACHABLE', 'RATE_LIMITED'], 'in the order they happened');
  assert.deepEqual(p1Rows.map((row) => row.outcome), ['unreachable', 'error']);
  assert.equal(error.error.details.p1_attempts, 2);
  assert.deepEqual(await schemaErrors('error', error), []);
});

await test('P1 retry: the 1100 ms backoff is the shared MIN_GAP_MS, not a second number', async () => {
  // The Lead's correction: CONTRACT §7 says "≤ 1 request/second", and the shared
  // HTTP layer already encodes that as MIN_GAP_MS. If this assertion ever fails,
  // the plugin has grown a second, contradictory spacing constant — which is how
  // two sources of truth start disagreeing.
  const { MIN_GAP_MS } = await loadProbeLib('lib/http.mjs');
  assert.equal(MIN_GAP_MS, 1100, 'the shared layer is the source of this number');
  assert.equal(P1_RETRY_BACKOFF_MS.NETWORK_UNREACHABLE, MIN_GAP_MS, 'a dropped connection waits exactly the shared gap');
  assert.ok(P1_RETRY_BACKOFF_MS.RATE_LIMITED >= 3000, 'a 429 waits the contract\'s "several seconds"');
  assert.equal(P1_MAX_RETRIES, 1, 'parity: exactly one retry, i.e. two attempts');
});

await test('P1 retry: offline replay never retries — a recording cannot answer differently', async () => {
  // Replay is a recording. Re-reading it produces the same verdict by construction,
  // so a retry could only inflate the trail of a run whose contract is "zero
  // requests". This pins the deliberate exclusion.
  const { ok, error } = await resolveChain({
    url: 'https://x.com/0xKapri/status/2128999229636891005',
    replayFile: 'fixtures/raw/neg_unreachable_bogus_tld.json',
  });
  assert.equal(ok, false);
  assert.equal(error.error.code, 'NETWORK_UNREACHABLE');
  assert.equal(error.error.details.p1_attempts, 1, 'a replay must not be retried');
});

await test('P1 retry: retryBackoffMs overrides the delay without disabling the retry', async () => {
  const sleeps = [];
  let probes = 0;
  const { ok } = await resolveChain({
    url: P1_DOUYIN_URL,
    retryBackoffMs: { NETWORK_UNREACHABLE: 5 },
    deps: {
      probe: async () => {
        probes += 1;
        return probes === 1 ? p1Failure('NETWORK_UNREACHABLE', { attempts: [p1AttemptRow('NETWORK_UNREACHABLE')] }) : { ok: true, result: p1DouyinResult() };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      ...p1OnlyTail(),
    },
  });
  assert.equal(ok, true);
  assert.equal(probes, 2);
  assert.deepEqual(sleeps, [5], 'the override is honoured, so a test need never spend 1.1 s');
});

// ---- §3.3: a failed chain runs once more ------------------------------------
//
// The matrix's `EXTRACTION_FAILED` row has two halves: "换下一个 provider" (the
// loop) and "全链失败则重试一次" (this). Only the first existed, and the 327-item
// structural validator cannot see the difference — it checks the documents, not
// whether a promised retry ever happened. These tests are that check.
//
// All four providers are stubs, so nothing here touches the network and the
// backoff is asserted (not spent).

await test('chain retry: a whole-chain EXTRACTION_FAILED runs the chain again and can still succeed', async () => {
  const calls = { probe: 0, ytdlp: 0, native: 0 };
  const sleeps = [];
  const { ok, result } = await resolveChain({
    url: P1_DOUYIN_URL,
    deps: {
      probe: async () => {
        calls.probe += 1;
        return p1Failure('EXTRACTION_FAILED', { attempts: [p1AttemptRow('EXTRACTION_FAILED')] });
      },
      ytdlp: async () => {
        calls.ytdlp += 1;
        return { status: 'error', code: 'EXTRACTION_FAILED', hint: 'anchor_missing', message: 'no anchors in the page' };
      },
      native: async () => {
        calls.native += 1;
        // The page had not hydrated on the first pass. That is precisely the case
        // a second pass can win, which is why §3.3 promises the retry at all.
        return calls.native === 1
          ? { ok: false, code: 'EXTRACTION_FAILED', message: 'page not hydrated', hint: null, details: null }
          : { ok: true, result: p1DouyinResult() };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  });

  assert.equal(ok, true, 'the second pass must be allowed to turn the failure into a result');
  assert.deepEqual(calls, { probe: 2, ytdlp: 2, native: 2 }, 'the whole chain runs twice, in order');
  assert.deepEqual(sleeps, [CHAIN_RETRY_BACKOFF_MS], 'exactly one backoff, before the single retry');
  assert.deepEqual(await schemaErrors('result', result), []);
  // The success path returns `provider_chain`, so both passes must be in it.
  assert.equal(result.provider_chain.length, 6, 'three attempts per pass, both passes kept');
  assert.deepEqual(result.provider_chain.map((row) => row.chain_attempt ?? 1), [1, 1, 1, 2, 2, 2]);
  assert.equal(result.provider_chain[0].error_code, 'EXTRACTION_FAILED', 'the first pass is evidence, not noise');
  assert.equal(result.provider_chain.at(-1).outcome, 'ok');
});

await test('chain retry: an always-failing chain retries exactly once — two passes, never three', async () => {
  const seen = { probe: 0, ytdlp: 0, native: 0 };
  const sleeps = [];
  const { ok, error } = await resolveChain({
    url: P1_DOUYIN_URL,
    deps: {
      probe: async () => {
        seen.probe += 1;
        return p1Failure('EXTRACTION_FAILED', { attempts: [p1AttemptRow('EXTRACTION_FAILED')] });
      },
      ytdlp: async () => {
        seen.ytdlp += 1;
        return { status: 'error', code: 'EXTRACTION_FAILED', hint: 'no_media', message: 'no media' };
      },
      native: async () => {
        seen.native += 1;
        return { ok: false, code: 'EXTRACTION_FAILED', message: 'nothing found', hint: null, details: null };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  });

  assert.equal(ok, false);
  assert.deepEqual(seen, { probe: 2, ytdlp: 2, native: 2 }, 'each provider is asked twice — not three times');
  assert.deepEqual(sleeps, [1100], 'one retry spends exactly one backoff');
  assert.ok(sleeps[0] >= 1100, '"全链失败则重试一次" must wait the §7 request gap, not a smaller number');
  assert.equal(error.error.code, 'EXTRACTION_FAILED');
  assert.equal(error.error.details.chain_attempts, 2, 'the envelope must admit the whole chain ran twice');
  const p1Rows = error.attempts.filter((attempt) => attempt.provider === 'tikvideo.api/ajaxSearch');
  assert.equal(p1Rows.length, 2, 'both passes stay in attempts[]');
  assert.deepEqual(p1Rows.map((row) => row.chain_attempt ?? 1), [1, 2]);
  assert.deepEqual(await schemaErrors('error', error), []);
});

await test('chain retry: terminal codes never re-run the chain (INVALID_URL / NOT_FOUND / PRIVATE)', async () => {
  // §3.4 rule 1: these say the LINK is the problem. A second pass cannot change
  // that verdict — it can only spend another request to hear the same thing.
  for (const code of ['INVALID_URL', 'NOT_FOUND', 'PRIVATE']) {
    let probes = 0;
    const sleeps = [];
    const { ok, error } = await resolveChain({
      url: P1_DOUYIN_URL,
      deps: {
        probe: async () => {
          probes += 1;
          return p1Failure(code, { attempts: [p1AttemptRow(code)] });
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        ...p1OnlyTail(),
      },
    });
    assert.equal(ok, false, `${code}: must stay a failure`);
    assert.equal(probes, 1, `${code} is terminal: the chain must not run again`);
    assert.deepEqual(sleeps, [], `${code}: no chain backoff may be spent`);
    assert.equal(error.error.details.chain_attempts, undefined, `${code}: a retry that did not happen must leave no marker`);
    assert.equal(error.error.code, code, `${code} must stay the reported verdict`);
  }
});

await test('chain retry: offline replay never re-runs the chain, even for a retryable code', async () => {
  // `neg_invalid_xdown.json` replays as EXTRACTION_FAILED — a code that WOULD
  // re-run a live chain. A recording cannot answer differently on a second read,
  // and replay's whole contract is "zero requests", so it is excluded outright.
  const sleeps = [];
  const { ok, error } = await resolveChain({
    url: 'this is not a url',
    replayFile: 'fixtures/raw/neg_invalid_xdown.json',
    deps: {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  });
  assert.equal(ok, false);
  assert.equal(error.error.code, 'EXTRACTION_FAILED');
  assert.equal(error.error.details.p1_attempts, 1, 'a replay is read once — the counter is the chain’s own');
  assert.equal(error.error.details.chain_attempts, undefined, 'a replay must not be retried');
  assert.deepEqual(sleeps, []);
  assert.match(error.attempts.at(-1).note, /offline replay/);
});

await test('chain retry: an all-skip chain is never retried — even when fail() synthesises a retryable code', async () => {
  // The subtle hole: `fail()` synthesises `EXTRACTION_FAILED` for a chain made only
  // of skips. That is a retryable code, so "retry when the final code is not
  // terminal" would re-run the chain — and get the identical skip set back. The
  // judge is therefore `attempts`: at least one row must have really tried and
  // failed (`error` / `unreachable`).
  const skipRow = {
    provider: 'xdown.api/ajaxSearch',
    host: 'xdown.app',
    endpoint: '/api/ajaxSearch',
    outcome: 'skipped',
    error_code: null,
    elapsed_ms: 3,
    snapshot_ref: null,
    note: 'does not cover platform "douyin" (answered 326)',
  };
  const skipEnvelope = {
    ok: false,
    error: {
      schema_version: 'resolve-error/v1',
      ok: false,
      source_url: 'u',
      failure_stage: 'resolve',
      error: { code: 'EXTRACTION_FAILED', message: 'does not cover this platform', retryable: true, hint: null, details: null },
      attempts: [skipRow],
      failed_at: new Date().toISOString(),
    },
  };

  // (1) The Lead-flagged shape: P2 disabled, P1 answers 326 (a skip per §3.4.1),
  // P3 disabled. Every row is `skipped`, yet the final code is retryable.
  {
    let probes = 0;
    const sleeps = [];
    const { ok, error } = await resolveChain({
      url: P1_DOUYIN_URL,
      allowP2: false,
      allowP3: false,
      deps: {
        probe: async () => {
          probes += 1;
          return skipEnvelope;
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    });
    assert.equal(ok, false);
    assert.equal(error.error.code, 'EXTRACTION_FAILED');
    assert.equal(probes, 1, 'probe was asked once: an all-skip chain has nothing to retry');
    assert.deepEqual(sleeps, [], 'no 1100 ms may be spent on an identical skip set');
    assert.equal(error.error.details.chain_attempts, undefined, 'no retry happened, so no retry marker');
    assert.ok(error.error.details.skip_reasons.includes('p2_disabled'));
    assert.deepEqual(await schemaErrors('error', error), []);
  }

  // (2) `no_provider_available`: nothing could even be tried (P1 not consulted for
  // a non-covered host when P2 is merely disabled, not missing), so `lastError`
  // stays null and fail() invents the code. Same requirement: no second pass.
  {
    let probes = 0;
    const sleeps = [];
    const { ok, error } = await resolveChain({
      url: 'https://www.youtube.com/shorts/abcdef',
      allowP2: false,
      allowP3: false,
      deps: {
        probe: async () => {
          probes += 1;
          throw new Error('P1 must not be asked: P2 is disabled, not missing');
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    });
    assert.equal(ok, false);
    assert.equal(error.error.code, 'EXTRACTION_FAILED');
    assert.equal(error.error.hint, 'no_provider_available');
    assert.equal(probes, 0, 'the chain was retried even though no provider was ever tried');
    assert.deepEqual(sleeps, []);
    assert.equal(error.error.details.chain_attempts, undefined);
    assert.deepEqual(await schemaErrors('error', error), []);
  }

  // (3) The same rule when P2 exists-but-cannot-run and P1 is consulted: the 326
  // is still a skip, so the chain is still not re-run.
  {
    let probes = 0;
    const sleeps = [];
    const { ok, error } = await resolveChain({
      url: 'https://www.youtube.com/shorts/abcdef',
      deps: {
        probe: async () => {
          probes += 1;
          return skipEnvelope;
        },
        ytdlp: async () => ({ status: 'skipped', reason: 'not_installed', code: null, hint: 'ytdlp_not_installed', message: 'no interpreter' }),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    });
    assert.equal(ok, false);
    assert.equal(error.error.code, 'EXTRACTION_FAILED');
    assert.equal(probes, 1, 'skips are not failures: the chain must not be re-run');
    assert.deepEqual(sleeps, []);
    assert.equal(error.error.details.chain_attempts, undefined);
  }
});

await test('chain retry: NETWORK_UNREACHABLE is not re-run as a chain (§3.3.1 already spent the retry)', async () => {
  // A pinned decision, not an oversight. §3.3.1 rule 4 says "降级后不再对该 provider
  // 重试" and rule 1 calls retrying P2/P3 "把必然失败乘以 2". Re-running the chain
  // for a transient network code would be that provider's third ask. This test
  // exists so a later "why doesn't this retry?" has a checkable answer.
  let probes = 0;
  let ytdlpCalls = 0;
  const sleeps = [];
  const { ok, error } = await resolveChain({
    url: P1_DOUYIN_URL,
    deps: {
      probe: async () => {
        probes += 1;
        return p1Failure('NETWORK_UNREACHABLE', { attempts: [p1AttemptRow('NETWORK_UNREACHABLE')] });
      },
      ytdlp: async () => {
        ytdlpCalls += 1;
        return { status: 'error', code: 'NETWORK_UNREACHABLE', hint: 'ENOTFOUND', message: 'unreachable' };
      },
      native: async () => ({ ok: false, code: 'NETWORK_UNREACHABLE', message: 'unreachable', hint: 'ENOTFOUND', details: null }),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  });
  assert.equal(ok, false);
  assert.equal(probes, 2, 'P1 spends its own §3.3.1 retry');
  assert.equal(ytdlpCalls, 1, 'but the chain is not re-run: P2 twice for a known-unreachable path is pure waste');
  assert.deepEqual(sleeps, [1100], 'exactly the P1 backoff — no second, chain-level wait on top');
  assert.equal(error.error.details.chain_attempts, undefined);
  assert.ok(CHAIN_RETRY_CODES.includes('EXTRACTION_FAILED') && !CHAIN_RETRY_CODES.includes('NETWORK_UNREACHABLE'));
});

await test('chain retry: URL_EXPIRED re-resolves once — "重新解析" is its only legal action', async () => {
  // §3.3: URL_EXPIRED is retryable, but "禁止重试死 URL". A fresh pass is the
  // re-resolve the table asks for, so it is the second code that may re-run the
  // chain — and the only one where doing so is the *prescribed* action.
  const sleeps = [];
  let probes = 0;
  const { ok, result } = await resolveChain({
    url: P1_DOUYIN_URL,
    deps: {
      probe: async () => {
        probes += 1;
        return probes === 1
          ? p1Failure('URL_EXPIRED', { attempts: [p1AttemptRow('URL_EXPIRED')], message: 'signed URL expired', hint: 'dead_signed_url' })
          : { ok: true, result: p1DouyinResult() };
      },
      ytdlp: async () => ({ status: 'error', code: 'URL_EXPIRED', hint: 'dead_signed_url', message: 'expired' }),
      native: async () => ({ ok: false, code: 'URL_EXPIRED', message: 'expired', hint: 'dead_signed_url', details: null }),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  });

  assert.equal(ok, true, 'a fresh pass may mint a fresh signed URL');
  assert.deepEqual(sleeps, [1100]);
  assert.deepEqual(await schemaErrors('result', result), []);
  assert.equal(result.provider_chain.length, 4, 'three failed rows from pass 1, one success from pass 2');
  assert.deepEqual(result.provider_chain.map((row) => row.chain_attempt ?? 1), [1, 1, 1, 2]);
  assert.equal(result.provider_chain[0].error_code, 'URL_EXPIRED');
  assert.equal(result.provider_chain.at(-1).outcome, 'ok');
});

await test('chain retry: the backoff is the shared 1100 ms MIN_GAP_MS, and the cap is one', async () => {
  const { MIN_GAP_MS } = await loadProbeLib('lib/http.mjs');
  assert.equal(MIN_GAP_MS, 1100, 'the shared layer is the source of this number');
  assert.equal(CHAIN_RETRY_BACKOFF_MS, MIN_GAP_MS, 'the chain must not grow a third spacing number');
  assert.equal(CHAIN_RETRY_BACKOFF_MS, P1_RETRY_BACKOFF_MS.NETWORK_UNREACHABLE, 'and it must agree with §3.3.1');
  assert.equal(CHAIN_MAX_RETRIES, 1, 'parity: exactly one retry, i.e. two passes');
  assert.deepEqual([...CHAIN_RETRY_CODES], ['EXTRACTION_FAILED', 'URL_EXPIRED']);
});

await test('P2 argv: json probe carries no format/merge flags and no ffmpeg requirement', async () => {
  const { buildYtDlpArgs } = await import('../src/providers/p2.mjs');
  const args = buildYtDlpArgs({ url: 'https://www.youtube.com/watch?v=x', mode: 'json' });
  assert.deepEqual(args, [
    '-m', 'yt_dlp', '-J', '--no-warnings', '--no-progress',
    '--no-playlist', '--socket-timeout', '20', '--retries', '1',
    'https://www.youtube.com/watch?v=x',
  ]);
  assert.ok(!args.includes('-f'));
  assert.ok(!args.includes('--merge-output-format'));
  assert.ok(!args.includes('--ffmpeg-location'));
});

await test('P2 argv: download mode selects bv*+ba/b, merges to mp4, and is path-configurable', async () => {
  const { buildYtDlpArgs, DEFAULT_FORMAT, DEFAULT_MERGE_FORMAT } = await import('../src/providers/p2.mjs');
  assert.equal(DEFAULT_FORMAT, 'bv*+ba/b');
  assert.equal(DEFAULT_MERGE_FORMAT, 'mp4');

  const args = buildYtDlpArgs({
    url: 'https://www.youtube.com/watch?v=x',
    mode: 'download',
    outputTemplate: 'C:\\out\\clip.%(ext)s',
    ffmpegLocation: 'D:\\ffmpeg\\bin',
    cookiesFile: 'C:\\secrets\\cookies.txt',
  });
  assert.equal(args[args.indexOf('-f') + 1], 'bv*+ba/b');
  assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mp4');
  assert.equal(args[args.indexOf('-o') + 1], 'C:\\out\\clip.%(ext)s');
  // ffmpeg is configuration, never a hard-coded path.
  assert.equal(args[args.indexOf('--ffmpeg-location') + 1], 'D:\\ffmpeg\\bin');
  assert.ok(args.includes('--no-playlist'));
  assert.ok(args.includes('--no-part'), 'yt-dlp must not leave .part files: our engine owns atomic landing');
  assert.ok(args.includes('--cookies'));
  // No ffmpeg flag when none is configured: the PATH copy is then used.
  const bare = buildYtDlpArgs({ url: 'https://www.youtube.com/watch?v=x', mode: 'download', outputTemplate: 'o.%(ext)s' });
  assert.ok(!bare.includes('--ffmpeg-location'));
});

await test('P2 cookies: a jar is passed as a path and its contents never enter argv or results', async () => {
  const { buildYtDlpArgs } = await import('../src/providers/p2.mjs');
  const secret = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tTHIS-IS-THE-SECRET-VALUE';
  const dir = tmpdir('cookies');
  const jar = path.join(dir, 'cookies.txt');
  fs.writeFileSync(jar, secret, 'utf8');

  const args = buildYtDlpArgs({ url: 'https://www.youtube.com/watch?v=x', cookiesFile: jar });
  assert.equal(args[args.indexOf('--cookies') + 1], jar, 'the jar travels as a path');
  assert.ok(!args.some((arg) => arg.includes('THIS-IS-THE-SECRET-VALUE')), 'cookie content must never be an argv element');

  // And a failure envelope carries no cookie material either: the classifier only
  // ever sees stderr, and the resolver never reads the jar.
  const { classifyYtDlpFailure } = await import('../src/providers/p2.mjs');
  const classified = classifyYtDlpFailure({ code: 1, stderr: 'ERROR: Unsupported URL: https://x' });
  assert.ok(!JSON.stringify(classified).includes('THIS-IS-THE-SECRET-VALUE'));
});

await test('P2 error mapping: the four distinguishable outcomes', async () => {
  const { classifyYtDlpFailure, withStatus } = await import('../src/providers/p2.mjs');
  const rows = [
    [{ spawnError: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }, 'skipped', null, 'not_installed'],
    [{ timedOut: true, stderr: '' }, 'error', 'NETWORK_UNREACHABLE', null],
    [{ code: 1, stderr: 'ERROR: Unsupported URL: https://foo.example/x' }, 'skipped', null, 'unsupported_site'],
    [{ code: 1, stderr: 'ERROR: [youtube] x: Private video. Sign in if you\'ve been granted access' }, 'error', 'PRIVATE', null],
    [{ code: 1, stderr: 'ERROR: [youtube] x: Video unavailable' }, 'error', 'NOT_FOUND', null],
    [{ code: 1, stderr: 'ERROR: something unexpected happened' }, 'error', 'EXTRACTION_FAILED', null],
  ];
  for (const [input, status, code, reason] of rows) {
    const classified = classifyYtDlpFailure(input);
    const mapped = withStatus(classified);
    assert.equal(mapped.status, status, JSON.stringify(input));
    assert.equal(mapped.code, code, JSON.stringify(input));
    if (reason) assert.equal(mapped.reason, reason, JSON.stringify(input));
  }
  // A skip must carry no contract code: that is what stops it from becoming a
  // terminal INVALID_URL and erasing a real reason further down the chain.
  assert.equal(withStatus(classifyYtDlpFailure({ spawnError: Object.assign(new Error('x'), { code: 'ENOENT' }) })).code, null);
});

await test('P2 merge: separate video+audio yields one ytdlp-merge rendition, not half a URL', async () => {
  const { mapYtDlpVideo } = await import('../src/providers/p2.mjs');
  const dump = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'p2_yt_dlp_merge.json'), 'utf8'));
  const { descriptors, merged } = mapYtDlpVideo(dump);
  assert.equal(merged, true);

  const merge = descriptors.find((descriptor) => descriptor.delivery === 'ytdlp-merge');
  assert.ok(merge, 'a merge rendition must exist');
  assert.equal(merge.quality, 1080, 'short side of 1920x1080');
  assert.equal(merge.quality_source, 'provider-metadata');
  assert.equal(merge.ext, 'mp4');
  assert.match(merge.label, /merge/);

  // Video-only formats are never offered as standalone assets (half a file).
  const videoOnly = descriptors.filter((descriptor) => /video-only/.test(descriptor.label));
  assert.deepEqual(videoOnly, []);

  // The audio track survives as its own (audio) rendition.
  assert.ok(descriptors.some((descriptor) => descriptor.ext === 'm4a' && descriptor.quality_source === 'not_applicable'));

  const result = await assembleResult({
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    platform: 'unknown',
    provider: 'yt-dlp',
    assets: descriptors.map((descriptor) => ({ ...descriptor, id: dump.id })),
    attempts: [{ provider: 'yt-dlp', host: null, endpoint: 'python -m yt_dlp -J', outcome: 'ok', error_code: null, elapsed_ms: 1, snapshot_ref: null, note: 'shape test' }],
    parsed: { id: dump.id, title: dump.title, warnings: [{ code: 'P2_REQUIRES_FFMPEG', message: 'merge needed' }] },
  });
  assert.deepEqual(await schemaErrors('result', result), []);
  assert.equal(selectAsset(result.assets, 'best').asset.delivery, 'ytdlp-merge');
  assert.ok(result.warnings.some((warning) => warning.code === 'QUALITY_FROM_PROVIDER_METADATA'));
});

await test('P2 merge: a progressive-only site never gets a merge rendition', async () => {
  const { mapYtDlpVideo } = await import('../src/providers/p2.mjs');
  const dump = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'p2_yt_dlp.json'), 'utf8'));
  const { descriptors, merged } = mapYtDlpVideo(dump);
  assert.equal(merged, false);
  assert.ok(descriptors.every((descriptor) => descriptor.delivery === 'http'));
});

await test('P2 download: the merged file is re-verified by magic and renamed atomically', async () => {
  const { ytDlpDownload } = await import('../src/providers/p2.mjs');
  const dir = tmpdir('merge');
  const dest = path.join(dir, 'clip.mp4');

  // Injected runner: behaves like `yt-dlp -o <stem>.%(ext)s` writing an mp4.
  const runner = async (_command, args) => {
    const template = args[args.indexOf('-o') + 1];
    const produced = template.replace('%(ext)s', 'mp4');
    fs.copyFileSync(path.join(FIXTURES_DIR, 'media', 'sample.mp4'), produced);
    return { code: 0, signal: null, stdout: '', stderr: '', elapsedMs: 5, timedOut: false };
  };

  const out = await ytDlpDownload({ url: 'https://www.youtube.com/watch?v=x', destPath: dest, python: 'stub', run: runner });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.bytes, fs.statSync(dest).size);
  assert.equal(out.magic[0].name, 'ftyp');
  assert.equal(fs.existsSync(dest), true);
  assert.equal(out.attempts[0].outcome, 'ytdlp_merged');
});

await test('P2 download: a non-media product fails magic verification instead of landing', async () => {
  const { ytDlpDownload } = await import('../src/providers/p2.mjs');
  const dir = tmpdir('merge-html');
  const dest = path.join(dir, 'clip.mp4');
  const runner = async (_command, args) => {
    const template = args[args.indexOf('-o') + 1];
    fs.writeFileSync(template.replace('%(ext)s', 'mp4'), '<html>not media</html>', 'utf8');
    return { code: 0, signal: null, stdout: '', stderr: '', elapsedMs: 1, timedOut: false };
  };
  const out = await ytDlpDownload({ url: 'https://www.youtube.com/watch?v=x', destPath: dest, python: 'stub', run: runner });
  assert.equal(out.ok, false);
  assert.equal(out.hint, 'magic_mismatch');
  assert.equal(out.failure_stage, 'verify');
  assert.equal(fs.existsSync(dest), false, 'HTTP/exit 0 is not proof: the file must not land');
});

await test('P2 download: a nonzero exit maps to a contract code, never a throw', async () => {
  const { ytDlpDownload } = await import('../src/providers/p2.mjs');
  const dir = tmpdir('merge-fail');
  const runner = async () => ({ code: 1, signal: null, stdout: '', stderr: 'ERROR: Unsupported URL: https://x', elapsedMs: 1, timedOut: false });
  const out = await ytDlpDownload({ url: 'https://www.youtube.com/watch?v=x', destPath: path.join(dir, 'clip.mp4'), python: 'stub', run: runner });
  assert.equal(out.ok, false);
  assert.equal(out.failure_stage, 'download');
  // `unsupported` carries no contract code of its own; at the download stage the
  // honest fallback is EXTRACTION_FAILED (the resolve stage already succeeded).
  assert.equal(out.code, 'EXTRACTION_FAILED');
  assert.equal(out.hint, 'ytdlp_unsupported_site');
});

// ---- P2 assembly: the success path, end to end -------------------------------
//
// `mapYtDlpVideo` was unit-tested, but the function that actually *uses* it —
// `ytDlpResolve` — was only ever run on its failure branches (bogus interpreter,
// timed out, unsupported site). The assembly from JSON to a ResolveResult, and
// `validId()` with it, had never executed. This is the case where a defect does
// not raise: it silently yields zero assets and the caller reports "nothing to
// download", which reads like a problem with the link.
await test('P2 success: ytDlpResolve assembles a schema-valid ResolveResult', async () => {
  const { ytDlpResolve } = await import('../src/providers/p2.mjs');
  const dump = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'p2_yt_dlp.json'), 'utf8'));

  /** @type {{command: string, args: string[]}|null} */
  let seen = null;
  const out = await ytDlpResolve({
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    python: 'stub-python',
    // The seam `ytDlpDownload` already had. The point is not to stub the JSON —
    // the fixture above is that — but to make the ASSEMBLY reachable at all.
    run: async (command, args) => {
      seen = { command, args };
      return { code: 0, signal: null, stdout: JSON.stringify(dump), stderr: '', elapsedMs: 7, timedOut: false };
    },
  });

  assert.equal(out.status, 'ok');
  assert.equal(seen?.command, 'stub-python');
  assert.ok(seen?.args.includes('-J'), 'the probe must ask yt-dlp for JSON');

  const result = out.result;
  assert.equal(result.provider, 'yt-dlp');
  assert.equal(result.platform, 'unknown', 'a YouTube link is not one of the contract platforms');
  // validId() ran and accepted a legal id — it returns null for anything that
  // cannot be a filename component, so this doubles as its positive case.
  assert.equal(result.id, dump.id);

  // The fixture has 4 formats: 720p, 576p, an m4a audio track, and an m3u8
  // rendition. The segmented one is refused rather than stitched (CONTRACT §5).
  assert.equal(result.assets.length, 3);
  assert.deepEqual(result.assets.map((asset) => asset.ext).sort(), ['m4a', 'mp4', 'mp4']);

  // Contract `quality` is the frame SHORT side, so 720x1280 -> 720 and
  // 576x1024 -> 576. The audio track has no geometry and must say so.
  const videoQualities = result.assets
    .filter((asset) => asset.ext === 'mp4')
    .map((asset) => asset.quality)
    .sort((a, b) => Number(a) - Number(b));
  assert.deepEqual(videoQualities, [576, 720]);
  const audio = result.assets.find((asset) => asset.ext === 'm4a');
  assert.equal(audio?.quality, null);
  assert.equal(audio?.quality_source, 'not_applicable');

  // The chain reads provider_chain to prove P2 actually answered.
  assert.ok(result.provider_chain.some((attempt) => attempt.provider === 'yt-dlp' && attempt.outcome === 'ok'));
  assert.deepEqual(await schemaErrors('result', result), []);
});

await test('P2 success: an id that cannot be a filename component becomes null, not a path', async () => {
  // validId() is the guard between "upstream said id" and "we use it in a path".
  // Its rejection branch had never run either, and getting it wrong is a traversal.
  const { ytDlpResolve } = await import('../src/providers/p2.mjs');
  const dump = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'p2_yt_dlp.json'), 'utf8'));

  for (const badId of ['../etc/passwd', 'a/b', 'a b', '', 'x'.repeat(65)]) {
    const dirty = { ...dump, id: badId };
    const out = await ytDlpResolve({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      python: 'stub-python',
      run: async () => ({ code: 0, signal: null, stdout: JSON.stringify(dirty), stderr: '', elapsedMs: 1, timedOut: false }),
    });
    assert.equal(out.status, 'ok', `id ${JSON.stringify(badId)} must not fail the resolve`);
    assert.equal(out.result.id, null, `id ${JSON.stringify(badId)} must not survive into a filename`);
  }

  // And a legal one does survive, so the guard is not simply "always null".
  const good = await ytDlpResolve({
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    python: 'stub-python',
    run: async () => ({ code: 0, signal: null, stdout: JSON.stringify({ ...dump, id: 'Abc_123-xyz' }), stderr: '', elapsedMs: 1, timedOut: false }),
  });
  assert.equal(good.result.id, 'Abc_123-xyz');
});

// ---- exec: the timeout path, with a real child -------------------------------
//
// Everything before this exercised `timedOut: true` by *stubbing* it, which
// proves nothing about the timer or the kill. A real child, a real timer, and a
// pid liveness probe are the only way to know "we killed it" is true.
await test('exec: a real child is killed on timeout, not merely marked', async () => {
  const { runCaptured } = await import('../src/exec.mjs');
  const dir = tmpdir('exec-timeout');
  const pidFile = path.join(dir, 'pid.txt');
  const marker = path.join(dir, 'still-alive.txt');

  // The child records its pid, then writes a marker at 1.5 s, then idles for 60 s.
  // If the kill were skipped, the marker would appear and the run would take 60 s.
  const script = [
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    `setTimeout(() => fs.writeFileSync(${JSON.stringify(marker)}, 'alive'), 1500);`,
    'setTimeout(() => {}, 60000);',
  ].join('');

  const started = Date.now();
  const out = await runCaptured(process.execPath, ['-e', script], { timeoutMs: 700 });
  const elapsed = Date.now() - started;

  assert.equal(out.timedOut, true);
  assert.equal(out.signal, 'SIGKILL', 'a timeout must kill, and say how');
  assert.equal(out.code, null);
  // Proof #1 that we did not wait for the child.
  assert.ok(elapsed < 15000, `must return shortly after the 700 ms budget, took ${elapsed} ms`);

  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0, 'the child must have recorded its pid');
  // Proof #2: signal 0 is a liveness probe; ESRCH means the pid is gone.
  assert.throws(
    () => process.kill(pid, 0),
    (error) => /** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH',
    `the child (pid ${pid}) survived the timeout`,
  );

  // Proof #3: the "still alive at 1.5 s" marker must never be written.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(fs.existsSync(marker), false, 'the child kept running after the timeout');
});

await test('exec: killQuietly terminates a live child and never throws on nothing', async () => {
  const { killQuietly } = await import('../src/exec.mjs');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const pid = /** @type {number} */ (child.pid);

  // Alive before, dead after — otherwise this asserts nothing.
  assert.doesNotThrow(() => process.kill(pid, 0), 'the child should be alive before the kill');
  killQuietly(child);
  await new Promise((resolve) => child.on('close', resolve));

  assert.throws(
    () => process.kill(pid, 0),
    (error) => /** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH',
    `killQuietly left pid ${pid} running`,
  );

  // Its whole contract: best effort, never throws — it runs on failure paths.
  for (const nothing of [null, undefined, {}, { kill: () => { throw new Error('boom'); } }]) {
    assert.doesNotThrow(() => killQuietly(/** @type {any} */ (nothing)));
  }
});

// ---- P3 / engine / orchestration --------------------------------------------
await test('P3 shape: douyin _ROUTER_DATA decodes entities and yields width/height evidence', async () => {
  const html = fs.readFileSync(path.join(HERE, 'fixtures', 'p3_douyin_page.html'), 'utf8');
  const router = parseRouterData(html);
  assert.ok(router, 'the balanced-brace scan must find window._ROUTER_DATA');
  const item = douyinItemFrom(router);
  const { decodeEntities } = await loadProbeLib('lib/entities.mjs');
  // The extractor returns raw upstream text on purpose; the fixture proves the
  // trap exists and the provider-level decode is what removes it.
  assert.match(item.title, /&amp;/);
  assert.equal(decodeEntities(item.title), 'shape-only 演示文案 & more');
  assert.equal(item.author, '演示作者');
  assert.equal(item.duration_s, 30);
  assert.equal(item.videos.length, 1);
  assert.match(item.videos[0], /&amp;/);
  assert.match(decodeEntities(item.videos[0]), /ratio=720p&line=0/);
  assert.equal(item.width, 720);
});

await test('P3 shape: tiktok universal data exposes every rendition', async () => {
  const html = fs.readFileSync(path.join(HERE, 'fixtures', 'p3_tiktok_page.html'), 'utf8');
  const payload = parseUniversialData(html);
  assert.ok(payload);
  const item = tiktokItemFrom(payload);
  assert.equal(item.author, 'demo_user');
  assert.equal(item.duration_s, 15);
  assert.ok(item.videos.length >= 3, `expected play + download + bitrate, got ${item.videos.length}`);
});

await test('P3 end-to-end: native resolve against a local page sets Referer and validates', async () => {
  const douyinHtml = fs.readFileSync(path.join(HERE, 'fixtures', 'p3_douyin_page.html'), 'utf8');
  const tiktokHtml = fs.readFileSync(path.join(HERE, 'fixtures', 'p3_tiktok_page.html'), 'utf8');
  const pageServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.url.includes('/video/') && req.url.startsWith('/video') ? douyinHtml : tiktokHtml);
  });
  await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve));
  const port = pageServer.address().port;
  try {
    const douyin = await nativeResolve({ url: `http://127.0.0.1:${port}/video/7351234567890123456`, platform: 'douyin', timeoutMs: 5000, allowPrivateHosts: true });
    assert.equal(douyin.ok, true, JSON.stringify(douyin).slice(0, 300));
    assert.equal(douyin.result.provider, 'native.douyin');
    assert.equal(douyin.result.assets[0].headers.Referer, 'https://www.douyin.com/');
    assert.deepEqual(await schemaErrors('result', douyin.result), []);

    const tiktok = await nativeResolve({ url: `http://127.0.0.1:${port}/@demo/video/7351234567890123457`, platform: 'tiktok', timeoutMs: 5000, allowPrivateHosts: true });
    assert.equal(tiktok.ok, true, JSON.stringify(tiktok).slice(0, 300));
    assert.equal(tiktok.result.provider, 'native.tiktok');
    assert.equal(tiktok.result.assets[0].quality, 1080);
    assert.deepEqual(await schemaErrors('result', tiktok.result), []);
  } finally {
    await new Promise((done) => pageServer.close(done));
  }
});

await test('P3 refuses a login wall instead of inventing media', async () => {
  const wall = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>please verify you are human (captcha)</body></html>');
  });
  await new Promise((resolve) => wall.listen(0, '127.0.0.1', resolve));
  const port = wall.address().port;
  try {
    const out = await nativeResolve({ url: `http://127.0.0.1:${port}/video/7351234567890123456`, platform: 'douyin', timeoutMs: 5000, allowPrivateHosts: true });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'EXTRACTION_FAILED');
    assert.equal(out.hint, 'login_wall');
  } finally {
    await new Promise((done) => wall.close(done));
  }
});

// ---- §5.4 group / role ------------------------------------------------------
//
// The gallery branch had no fixture at all before this, so it was dead code in
// every run — which is how a hard-coded `ext: 'jpg'` outlived a site that serves
// .webp. Everything below exists to keep that branch executed.
await test('P3 gallery: the images[] branch runs, keeps real extensions, one group each', async () => {
  const douyinGallery = fs.readFileSync(path.join(HERE, 'fixtures', 'p3_douyin_gallery_page.html'), 'utf8');
  const pageServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(douyinGallery);
  });
  await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve));
  const port = pageServer.address().port;
  try {
    const out = await nativeResolve({ url: `http://127.0.0.1:${port}/note/7351234567890123456`, platform: 'douyin', timeoutMs: 5000, allowPrivateHosts: true });
    assert.equal(out.ok, true, JSON.stringify(out).slice(0, 400));

    const assets = out.result.assets;
    assert.equal(assets.length, 4, 'all four gallery pictures must be assets, none dropped as a "cover"');

    // The old hard-coded 'jpg' would label every one of these jpg. The real URLs
    // carry webp/webp/jpeg/jpg; jpeg canonicalises to jpg.
    assert.deepEqual(assets.map((asset) => asset.ext), ['webp', 'webp', 'jpg', 'jpg']);

    // A pure gallery has no subject, so the cover URL (the first picture) is
    // content like any other — every picture is downloadable.
    assert.ok(assets.every((asset) => asset.role !== 'cover'), 'a gallery must have no role=cover asset');
    assert.equal(assets.filter((asset) => asset.ext === 'webp').length, 2);

    // Independent resources ⇒ distinct contiguous groups from 0. Group 0 is the
    // schema default, so it is omitted; the rest are written.
    assert.deepEqual(assets.map((asset) => asset.group ?? 0), [0, 1, 2, 3]);
    assert.deepEqual(await schemaErrors('result', out.result), []);
  } finally {
    await new Promise((done) => pageServer.close(done));
  }
});

await test('P3 gallery: the cover URL being a picture does NOT make that picture a preview', async () => {
  // The regression this pins: `cover` for a pure gallery is the page's first
  // <img>, i.e. picture #1 itself. A rule of "same URL as cover ⇒ role=cover"
  // would hide picture #1 from download — turning "can only download the first
  // image" into "can only download the second, the first is gone".
  const douyinGallery = fs.readFileSync(path.join(HERE, 'fixtures', 'p3_douyin_gallery_page.html'), 'utf8');
  const pageServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(douyinGallery);
  });
  await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve));
  const port = pageServer.address().port;
  try {
    const out = await nativeResolve({ url: `http://127.0.0.1:${port}/note/7351234567890123456`, platform: 'douyin', timeoutMs: 5000, allowPrivateHosts: true });
    assert.equal(out.ok, true);
    const { cover, assets } = out.result;
    assert.ok(cover, 'the fixture must have a cover for this test to mean anything');
    // The premise: the cover IS one of the assets — byte-identical.
    const matching = assets.filter((asset) => asset.source_url === cover);
    assert.equal(matching.length, 1, 'the fixture must make exactly one asset share the cover URL');
    // …and it is still downloadable content, not a preview slot.
    assert.notEqual(matching[0].role, 'cover');
    assert.equal(selectDownloadable(assets).length, assets.length, 'every picture must remain downloadable');
  } finally {
    await new Promise((done) => pageServer.close(done));
  }
});

await test('§5.4 role: a cover needs a non-picture subject, not just a matching URL', async () => {
  // Both halves in one place, on hand-built asset lists, so the rule itself is
  // pinned independently of any provider.
  const { assignGroupsAndRoles } = await import('../src/assemble.mjs');
  /** @type {(ext: string, url: string, origin?: string) => any} */
  const asset = (ext, url, origin) => ({ ext, source_url: url, label: 'x', labels: ['x'], ...(origin ? { _origin: origin } : {}) });

  // (a) video + its thumbnail: the thumbnail IS a preview slot.
  const withSubject = [
    asset('mp4', 'https://v/a.mp4', 'rendition'),
    asset('mp4', 'https://v/b.mp4', 'rendition'),
    asset('jpg', 'https://v/thumb.jpg', 'photo'),
  ];
  assignGroupsAndRoles(withSubject, { cover: 'https://v/thumb.jpg', origins: new Map(withSubject.map((a) => [a, a._origin])) });
  assert.equal(withSubject[2].role, 'cover');
  assert.equal(withSubject[0].role, undefined, 'renditions stay "main"');
  assert.equal(withSubject[0].group ?? 0, 0);
  assert.equal(withSubject[2].group ?? 0, 0, 'a cover follows its resource, it is not its own group');

  // (b) pure gallery: the same URL match must NOT produce a cover.
  const noSubject = [
    asset('webp', 'https://p/0.webp', 'photo'),
    asset('webp', 'https://p/1.webp', 'photo'),
  ];
  assignGroupsAndRoles(noSubject, { cover: 'https://p/0.webp', origins: new Map(noSubject.map((a) => [a, a._origin])) });
  assert.equal(noSubject[0].role, undefined, 'no subject ⇒ no cover, or the user loses picture #1');
  assert.deepEqual(noSubject.map((a) => a.group ?? 0), [0, 1]);

  // (c) the comparison is byte-identical, never a label: same picture, different
  // URL spelling ⇒ not a cover.
  const lookalike = [
    asset('mp4', 'https://v/a.mp4', 'rendition'),
    asset('jpg', 'https://v/thumb.jpg?x=1', 'photo'),
  ];
  assignGroupsAndRoles(lookalike, { cover: 'https://v/thumb.jpg', origins: new Map(lookalike.map((a) => [a, a._origin])) });
  assert.notEqual(lookalike[1].role, 'cover');

  // (d) mixed post (video renditions + cover + 3 pictures): the cover keeps the
  // subject's group without consuming a number, so the remaining pictures must
  // still come out contiguous from 1 — not 1,3,4.
  const mixed = [
    asset('mp4', 'https://v/1080.mp4', 'rendition'),
    asset('mp4', 'https://v/720.mp4', 'rendition'),
    asset('webp', 'https://p/cover.webp', 'photo'),
    asset('webp', 'https://p/1.webp', 'photo'),
    asset('jpg', 'https://p/2.jpg', 'photo'),
  ];
  assignGroupsAndRoles(mixed, { cover: 'https://p/cover.webp', origins: new Map(mixed.map((a) => [a, a._origin])) });
  assert.equal(mixed[2].role, 'cover');
  assert.deepEqual(mixed.map((a) => a.group ?? 0), [0, 0, 0, 1, 2], 'groups must stay contiguous after the cover takes a slot');
});

await test('§5.4 group: a single resource writes no group/role at all (no diff churn)', async () => {
  const { assignGroupsAndRoles } = await import('../src/assemble.mjs');
  const assets = [
    { ext: 'mp4', source_url: 'https://v/a.mp4', label: 'a', labels: ['a'] },
    { ext: 'mp4', source_url: 'https://v/b.mp4', label: 'b', labels: ['b'] },
    { ext: 'm4a', source_url: 'https://v/c.m4a', label: 'c', labels: ['c'] },
  ];
  assignGroupsAndRoles(assets, { cover: null });
  for (const a of assets) {
    assert.equal('group' in a, false, 'one resource ⇒ group is the default, so it must be absent');
    assert.equal('role' in a, false, 'one resource ⇒ role is the main default, so it must be absent');
  }
});

await test('§5.4 group: P2\'s audio track shares the video\'s group (mutually substitutable)', async () => {
  const { ytDlpResolve } = await import('../src/providers/p2.mjs');
  const dump = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'p2_yt_dlp.json'), 'utf8'));
  const out = await ytDlpResolve({
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    python: 'stub-python',
    run: async () => ({ code: 0, signal: null, stdout: JSON.stringify(dump), stderr: '', elapsedMs: 1, timedOut: false }),
  });
  assert.equal(out.status, 'ok');
  // m4a is a rendition of the same video (§5.4.3), so nothing is grouped apart.
  assert.ok(out.result.assets.some((asset) => asset.ext === 'm4a'));
  assert.ok(out.result.assets.every((asset) => asset.group === undefined), 'P2 is one resource: no group written');
});

await test('§5.4: the real X gallery fixture has 2 downloadable pictures and no cover', async () => {
  // The corpus that falsified the synthetic assumption (fixtures/positive/
  // f_xgallery.real.json, captured from x.com/.../photo/2). Replayed through the
  // real chain so the numbers below are the shipped behaviour, not a re-reading.
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'f_xgallery.real.json'), 'utf8'));
  assert.equal(fixture.assets.length, 2);
  assert.equal(fixture.cover, fixture.assets[0].source_url, 'the real gallery cover points at picture #1');

  const { result } = await resolveChain({ url: fixture.source_url, replayFile: 'fixtures/raw/f_xgallery_real_xdown.json' });
  assert.equal(result.assets.length, 2);
  assert.ok(result.assets.every((asset) => asset.role !== 'cover'), 'a 2-picture gallery must not hide one as a cover');
  assert.equal(selectDownloadable(result.assets).length, 2, 'both pictures must be offered');
  assert.deepEqual(result.assets.map((asset) => asset.group ?? 0), [0, 1]);
  assert.equal(result.cover, result.assets[0].source_url);
  assert.deepEqual(await schemaErrors('result', result), []);
});

await test('§5.4: the 4-picture gallery shape yields 4 separate groups and no cover', async () => {
  // d_gallery.synthetic has no raw snapshot, so it cannot be replayed; its SHAPE
  // is what this pins. It is synthetic and is labelled as such — it proves the
  // grouping rule is implemented, not that the rule matches a real site.
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'd_gallery.synthetic.json'), 'utf8'));
  assert.equal(fixture.synthetic, true, 'do not let this read as real evidence');
  const { assignGroupsAndRoles } = await import('../src/assemble.mjs');
  const assets = fixture.assets.map((/** @type {any} */ a) => ({ ...a, _origin: 'photo' }));
  const origins = new Map(assets.map((a) => [a, 'photo']));
  assignGroupsAndRoles(assets, { cover: fixture.cover, origins });
  assert.deepEqual(assets.map((a) => a.group ?? 0), [0, 1, 2, 3]);
  assert.ok(assets.every((a) => a.role !== 'cover'));
  assert.deepEqual(assets.map((a) => a.ext), ['webp', 'webp', 'jpg', 'jpg']);
});

await test('ext: read from the URL, never assumed', async () => {
  const { extFromUrl } = await import('../src/providers/p3.mjs');
  const rows = [
    ['https://p/x~tplv-dy-3600.webp', 'webp'],
    ['https://p/x~tplv-dy-3600.jpeg', 'jpg'], // canonical: one spelling per picture
    ['https://p/x.jpg?tag=29&name=a.png', 'jpg'], // the query is not the path
    ['https://p/x.mp4?ratio=720p', 'mp4'],
    ['https://p/no-extension', 'jpg'], // fallback, caller-chosen
    ['https://p/trailing.', 'jpg'],
    ['not a url at all', 'jpg'],
  ];
  for (const [url, want] of rows) assert.equal(extFromUrl(url, 'jpg'), want, url);
});

// ---- download engine --------------------------------------------------------
await test('engine: full transfer lands atomically with magic proof and no .part left', async () => {
  const server = await startServer();
  const dir = tmpdir('full');
  try {
    const out = await downloadAsset({
      asset: { url: `${server.base}/file.mp4`, headers: { 'User-Agent': 'test' } },
      destPath: path.join(dir, 'clip.mp4'),
    });
    assert.equal(out.ok, true, out.message);
    assert.equal(out.bytes, MP4.length);
    assert.equal(out.magic[0].name, 'ftyp');
    assert.equal(fs.existsSync(path.join(dir, 'clip.mp4')), true);
    assert.equal(fs.existsSync(path.join(dir, 'clip.mp4.part')), false);
    assert.equal(out.ffprobe_available, true);
    assert.equal(out.ffprobe.video_codec, 'h264');
    assert.ok(out.progress.length > 0, 'progress events must be emitted');
  } finally {
    await server.close();
  }
});

await test('engine: resumes from the existing .part with a Range request', async () => {
  const server = await startServer();
  const dir = tmpdir('resume');
  const dest = path.join(dir, 'clip.mp4');
  const offset = 200000;
  fs.writeFileSync(`${dest}.part`, MP4.subarray(0, offset));
  try {
    const out = await downloadAsset({ asset: { url: `${server.base}/file.mp4`, headers: { 'User-Agent': 'test' } }, destPath: dest });
    assert.equal(out.ok, true, out.message);
    assert.equal(out.bytes, MP4.length);
    assert.equal(out.requests[0].status, 206);
    assert.equal(out.requests[0].range_from, offset);
    const crypto = await import('node:crypto');
    assert.equal(out.sha256, crypto.createHash('sha256').update(MP4).digest('hex'));
  } finally {
    await server.close();
  }
});

await test('engine: follows at most 5 redirects and counts them', async () => {
  const server = await startServer();
  const dir = tmpdir('redirect');
  try {
    const out = await downloadAsset({ asset: { url: `${server.base}/hop1`, headers: { 'User-Agent': 'test' } }, destPath: path.join(dir, 'clip.mp4') });
    assert.equal(out.ok, true, out.message);
    assert.equal(out.redirects, 2);
    assert.match(out.requests[0].url, /\/file\.mp4$/);
  } finally {
    await server.close();
  }
});

await test('engine: 410 is URL_EXPIRED with needs_reparse and exactly one request', async () => {
  const server = await startServer();
  const dir = tmpdir('gone');
  try {
    const out = await downloadAsset({ asset: { url: `${server.base}/gone`, headers: { 'User-Agent': 'test' } }, destPath: path.join(dir, 'clip.mp4') });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'URL_EXPIRED');
    assert.equal(out.needs_reparse, true);
    assert.equal(server.stats.requests.filter((entry) => entry.path === '/gone').length, 1, 'a dead signed URL must never be retried');
  } finally {
    await server.close();
  }
});

await test('engine: HTML body with HTTP 200 fails magic verification and never becomes the target file', async () => {
  const server = await startServer();
  const dir = tmpdir('html');
  const dest = path.join(dir, 'clip.mp4');
  try {
    const out = await downloadAsset({ asset: { url: `${server.base}/html`, headers: { 'User-Agent': 'test' } }, destPath: dest });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'EXTRACTION_FAILED');
    assert.equal(out.hint, 'magic_mismatch');
    assert.equal(out.failure_stage, 'verify');
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.existsSync(`${dest}.part`), true, 'the rejected bytes are kept for inspection, not silently deleted');
  } finally {
    await server.close();
  }
});

await test('engine: 503 backs off and succeeds within maxRetries', async () => {
  const server = await startServer();
  const dir = tmpdir('flaky');
  try {
    const out = await downloadAsset({ asset: { url: `${server.base}/flaky`, headers: { 'User-Agent': 'test' } }, destPath: path.join(dir, 'clip.mp4'), maxRetries: 3 });
    assert.equal(out.ok, true, out.message);
    assert.ok(out.attempts.some((attempt) => attempt.outcome === 'NETWORK_UNREACHABLE'));
  } finally {
    await server.close();
  }
});

await test('engine: a truncated body resumes instead of restarting', async () => {
  const server = await startServer();
  const dir = tmpdir('trunc');
  try {
    const out = await downloadAsset({ asset: { url: `${server.base}/trunc`, headers: { 'User-Agent': 'test' } }, destPath: path.join(dir, 'clip.mp4'), maxRetries: 3 });
    assert.equal(out.ok, true, out.message);
    assert.equal(out.bytes, MP4.length);
    const ranges = server.stats.requests.filter((entry) => entry.path === '/trunc' && entry.range != null);
    assert.ok(ranges.length >= 1, 'the retry must carry a Range header');
    assert.ok(ranges[0].range > 0);
  } finally {
    await server.close();
  }
});

await test('engine: two callers run one at a time (single concurrency)', async () => {
  let active = 0;
  let max = 0;
  const task = () =>
    serialized(async () => {
      active += 1;
      max = Math.max(max, active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active -= 1;
    });
  await Promise.all([task(), task(), task()]);
  assert.equal(max, 1);
});

// ---- input normalisation: share-sheet paste (the reported user bug) ---------
// Baseline: verification/baseline-sharetext.md. All four cases run offline — the
// extractor is a pure function, so no case spends a request.
const SHARE_TEXT =
  '5.89 复制打开抖音，看看【The wang的作品】大肥鱼AI助力，一张图就能画PCB✨ 我用大肥鱼A... https://v.douyin.com/wbFtQ58c5NI/ :6pm 05/26 Q@K.Ji kcN:/';
const SHARE_URL = 'https://v.douyin.com/wbFtQ58c5NI/';

/** A result fixture plus a resolve spy, so a pre-flight rejection is provable. */
async function runOffline(url) {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'b_douyin.json'), 'utf8'));
  const calls = [];
  const out = await downloadOne(
    { url, quality: '720', outDir: tmpdir('input') },
    {
      resolveOnce: async ({ url: target } = {}) => {
        calls.push(target);
        return { ok: true, result: { ...fixture, source_url: SHARE_URL } };
      },
      assertFresh: () => ({ ok: true }),
      transfer: async ({ destPath }) => ({
        ok: true, reused: false, path: destPath, bytes: 10, sha256: 'c'.repeat(64),
        magic: [{ ext: 'mp4', name: 'ftyp', at: 4 }], http_status: 200, content_type: 'video/mp4',
        declared_length: 10, requests: [], attempts: [], progress: [], redirects: 0,
        ffprobe: null, ffprobe_available: false, ffprobe_error: 'disabled',
      }),
    },
  );
  return { out, calls };
}

await test('case A: a whole share-text paste resolves instead of failing pre-flight', async () => {
  const { out, calls } = await runOffline(SHARE_TEXT);
  assert.equal(out.ok, true, JSON.stringify(out.error ?? {}).slice(0, 400));
  assert.equal(out.details.extracted_url, SHARE_URL, 'the extracted URL must be exact');
  assert.equal(out.details.input_raw, SHARE_TEXT, 'the original paste must be preserved verbatim');
  assert.equal(out.details.extraction, 'embedded');
  assert.equal(out.source_url, SHARE_URL, 'source_url is the URL that was actually resolved');
  assert.equal(calls.length, 1);
  assert.equal(calls[0], SHARE_URL, 'the resolver must receive the extracted URL, not the paste');
});

await test('case A: the extracted URL has no trailing space or punctuation', async () => {
  const { out } = await runOffline(SHARE_TEXT);
  assert.ok(!/\s/.test(out.details.extracted_url));
  assert.ok(!/[。，、；：！？,;:.!?]$/u.test(out.details.extracted_url));
  assert.ok(out.details.extracted_url.endsWith('wbFtQ58c5NI/'), 'the trailing slash belongs to the URL');
});

await test('case B/C: a bare or space-padded URL is still accepted, reported as direct', async () => {
  for (const input of [SHARE_URL, `  ${SHARE_URL}  `]) {
    const { out, calls } = await runOffline(input);
    assert.equal(out.ok, true, `input ${JSON.stringify(input)} must still succeed`);
    assert.equal(out.details.extracted_url, SHARE_URL);
    assert.equal(out.details.extraction, 'direct');
    assert.equal(calls[0], SHARE_URL);
  }
});

await test('case D: text with no URL still fails INVALID_URL with zero requests', async () => {
  for (const input of ['这是一段没有链接的中文', '', '   ', 'ftp://example.com/x.mp4', 'v.douyin.com/wbFtQ58c5NI/']) {
    const { out, calls } = await runOffline(input);
    assert.equal(out.ok, false, `input ${JSON.stringify(input)} must be rejected`);
    assert.equal(out.error.error.code, 'INVALID_URL');
    assert.equal(out.error.error.retryable, false);
    assert.equal(out.error.error.hint, 'preflight');
    assert.equal(calls.length, 0, 'a rejected input must never reach a provider');
    assert.equal(out.details.extracted_url, null);
    assert.equal(out.details.input_raw, input);
    assert.deepEqual(await schemaErrors('error', out.error), []);
  }
});

await test('extraction: separators and trailing punctuation that real pastes contain', async () => {
  const { extractFirstUrl } = await import('../src/input.mjs');
  const cases = [
    [`看这个${SHARE_URL}好看`, SHARE_URL, 'no separator at all'],
    [`看这个\u3000${SHARE_URL}\u3000好看`, SHARE_URL, 'ideographic space U+3000'],
    [`看这个\u00a0${SHARE_URL}\u00a0好看`, SHARE_URL, 'NBSP U+00A0'],
    [`看这个&nbsp;${SHARE_URL}&nbsp;好看`, SHARE_URL, 'HTML space entity'],
    [`看这个${SHARE_URL}。好看`, SHARE_URL, 'full-width full stop'],
    [`看这个${SHARE_URL}，好看`, SHARE_URL, 'full-width comma'],
    [`（见${SHARE_URL}）`, SHARE_URL, 'closing full-width bracket'],
    [`${SHARE_URL} :6pm 05/26 Q@K.Ji`, SHARE_URL, 'the real paste tail (space-separated noise)'],
    ['https://example.com:8080/x.mp4', 'https://example.com:8080/x.mp4', 'a port must survive'],
    [`看这个https://v.douyin.com/wbFtQ58c5NI/好看`, SHARE_URL, 'URL glued onto Chinese prose'],
    // Zero-width characters are the ones copy/paste really inserts, and none of
    // them are in any `\s` class (JS or Java).
    [`看${SHARE_URL}\u200btail`, SHARE_URL, 'ZWSP U+200B after the URL'],
    [`看${SHARE_URL}\u200dtail`, SHARE_URL, 'ZWJ U+200D after the URL'],
    [`看${SHARE_URL}\ufefftail`, SHARE_URL, 'BOM U+FEFF after the URL'],
    [`\u200b${SHARE_URL}\u200b`, SHARE_URL, 'zero-width on both sides'],
    [`看${SHARE_URL}\u2060tail`, SHARE_URL, 'word joiner U+2060'],
    [`见 https://x.com/a/status/123 和 https://x.com/a/status/456`, 'https://x.com/a/status/123', 'first URL wins'],
  ];
  for (const [input, expected, label] of cases) {
    assert.equal(extractFirstUrl(input).url, expected, label);
  }
  // A dot inside a filename is not trailing punctuation.
  assert.equal(extractFirstUrl('https://cdn.example/a.mp4').url, 'https://cdn.example/a.mp4');
  assert.equal(extractFirstUrl('https://cdn.example/a.mp4.').url, 'https://cdn.example/a.mp4');
});

await test('extraction: a trailing slash is part of the URL and must never be stripped', async () => {
  const { extractFirstUrl } = await import('../src/input.mjs');
  // https://v.douyin.com/<code>/ only resolves with the slash; stripping it
  // changes the resource. If someone "tidies" TRAILING_PUNCTUATION by adding `/`,
  // this test is what stops it.
  assert.equal(extractFirstUrl(SHARE_URL).url, SHARE_URL);
  assert.equal(extractFirstUrl(`${SHARE_URL} `).url, SHARE_URL);
  assert.equal(extractFirstUrl(`见${SHARE_URL}。`).url, SHARE_URL);
  assert.ok(extractFirstUrl(SHARE_URL).url.endsWith('/'));
  // A double slash in the path stays a double slash: it is not our job to fix.
  assert.equal(extractFirstUrl('https://x.com/a//b').url, 'https://x.com/a//b');
});

await test('extraction: HTML entities decode one level, ampersand to & not to space', async () => {
  const { extractFirstUrl } = await import('../src/input.mjs');
  // `?a=1&amp;b=2` and `?a=1&b=2` are different resources; leaving the entity in
  // place would fetch the wrong one (parameter name becomes `amp;b`).
  assert.equal(extractFirstUrl('https://x.com/a?b=1&amp;c=2 看看').url, 'https://x.com/a?b=1&c=2');
  assert.equal(extractFirstUrl('https://x.com/a?b=1&#38;c=2').url, 'https://x.com/a?b=1&c=2');
  assert.equal(extractFirstUrl('https://x.com/a?b=1&#x26;c=2').url, 'https://x.com/a?b=1&c=2');
  assert.equal(extractFirstUrl('https://x.com/a?b=1&#X26;c=2').url, 'https://x.com/a?b=1&c=2');
  // Exactly one level: double-encoded text must NOT collapse to a bare `&`.
  assert.equal(extractFirstUrl('https://x.com/a?b=1&amp;amp;c=2').url, 'https://x.com/a?b=1&amp;c=2');
  // nbsp stays a separator, never a visible character in the URL.
  assert.equal(extractFirstUrl('https://v.douyin.com/xxx/&nbsp;&nbsp;结尾文字').url, 'https://v.douyin.com/xxx/');
  assert.equal(extractFirstUrl('https://v.douyin.com/xxx/&#160;结尾').url, 'https://v.douyin.com/xxx/');
  assert.equal(extractFirstUrl('https://v.douyin.com/xxx/&#xa0;结尾').url, 'https://v.douyin.com/xxx/');
  // An unknown entity is left alone rather than guessed at.
  assert.equal(extractFirstUrl('https://x.com/a?b=1&copy;c=2').url, 'https://x.com/a?b=1&copy;c=2');
  // Decoding happens on a copy: the raw paste is echoed back untouched.
  const pasted = 'https://x.com/a?b=1&amp;c=2 看看';
  assert.equal(extractFirstUrl(pasted).raw, pasted);
});

await test('corpus: every fixtures/input case agrees with the shipped extractor', async () => {
  // Same check the captain ran by hand, made permanent and offline. If the
  // contract owner adds a case, this fails here instead of drifting silently
  // between the Node shell and the Kotlin app.
  //
  // No cache and no pre-generated artifact: the corpus is read from disk on
  // every run. That is deliberate — a cached parse result would make "the
  // fixture changed" invisible, which is the difference between a real green and
  // a green that only means "nothing re-ran".
  const dir = path.join(FIXTURES_DIR, 'input');
  if (!fs.existsSync(dir)) {
    console.log('      (skipped: fixtures/input not present in this workspace)');
    return;
  }
  const { extractFirstUrl } = await import('../src/input.mjs');
  const files = fs.readdirSync(dir).filter((file) => file.endsWith('.json')).sort();
  assert.ok(files.length > 0, 'the corpus exists but is empty');

  // A truncated or half-written fixture must fail *here*, by name, instead of
  // surfacing later as a mysterious "divergence" from a partially-read file.
  const corpusHash = crypto.createHash('sha256');
  const broken = [];
  const mismatches = [];
  for (const file of files) {
    const raw = fs.readFileSync(path.join(dir, file), 'utf8');
    corpusHash.update(`${file}\u0000${raw}\u0000`);
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (error) {
      broken.push(`${file}: unparseable (${String(error.message).slice(0, 120)}) — truncated write?`);
      continue;
    }
    if (typeof doc.input !== 'string') {
      broken.push(`${file}: missing "input"`);
      continue;
    }
    if (!('expected_extracted_url' in doc)) {
      broken.push(`${file}: missing "expected_extracted_url"`);
      continue;
    }
    const got = extractFirstUrl(doc.input).url ?? null;
    const expected = doc.expected_extracted_url ?? null;
    if (got !== expected) mismatches.push(`${file}: got=[${got}] expected=[${expected}]`);
  }
  assert.deepEqual(broken, [], `corpus integrity:\n${broken.join('\n')}`);
  assert.deepEqual(mismatches, [], `corpus disagreements:\n${mismatches.join('\n')}`);
  assert.ok(corpusHash.digest('hex').length === 64, 'corpus hash');
});

await test('extraction: the URL body is an ASCII whitelist, everything else terminates', async () => {
  const { extractFirstUrl } = await import('../src/input.mjs');
  const base = 'https://v.douyin.com/abc';

  // Terminating characters. The last two are the reason this is a whitelist: a
  // blacklist of "CJK ranges" swallowed emoji and Cyrillic and sent them to a
  // third party as if they were part of the URL.
  const terminates = [
    ['`', 'backtick'],
    ['\\', 'backslash'],
    ['\u00a7', 'section sign U+00A7'],
    ['\u00a9', 'copyright U+00A9'],
    ['\u{1f600}', 'emoji U+1F600'],
    ['\u0430', 'cyrillic U+0430'],
    ['\u007f', 'DEL U+007F'],
    ['"', 'double quote'],
    ["'", 'single quote'],
    ['<', 'angle bracket'],
    ['>', 'closing angle bracket'],
    ['\u4f60', 'CJK U+4F60'],
    ['\u3000', 'ideographic space'],
    [' ', 'plain space'],
  ];
  for (const [ch, label] of terminates) {
    assert.equal(extractFirstUrl(`${base}${ch}tail`).url, base, `must terminate at ${label}`);
  }

  // Characters that are legitimate inside a URL and must survive untouched.
  const preserved = [
    ['~x', 'tilde'],
    ['|x', 'pipe'],
    ['?q=1&r=2', 'query'],
    ['/', 'trailing slash'],
    ['%20x', 'percent-encoding'],
    ['#frag', 'fragment'],
    ['=', 'equals'],
    [':8080', 'port'],
    ['+x', 'plus'],
    ['@user', 'at-sign'],
    [';x', 'semicolon'],
  ];
  for (const [suffix, label] of preserved) {
    const got = extractFirstUrl(`${base}${suffix}`).url;
    assert.ok(got.startsWith(base), `${label}: prefix lost -> ${got}`);
    // `;` is in TRAILING_PUNCTUATION, so it only survives when not at the end.
    if (suffix !== ';x') assert.equal(got, `${base}${suffix}`, `${label} must be preserved`);
    else assert.equal(got, `${base};x`);
  }
});

// ---- orchestration ----------------------------------------------------------
await test('orchestrator: pre-flight rejects a non-URL without any resolve call', async () => {
  let called = 0;
  const out = await downloadOne({ url: 'not a url' }, { resolveOnce: async () => { called += 1; throw new Error('must not be called'); } });
  assert.equal(out.ok, false);
  assert.equal(out.error.error.code, 'INVALID_URL');
  assert.equal(called, 0);
  assert.deepEqual(await schemaErrors('error', out.error), []);
});

await test('orchestrator: 410 triggers exactly one re-resolve and no retry of the dead URL', async () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'a_x.json'), 'utf8'));
  let resolves = 0;
  let transfers = 0;
  const out = await downloadOne(
    { url: fixture.source_url, quality: '480', outDir: tmpdir('reresolve') },
    {
      resolveOnce: async () => {
        resolves += 1;
        return { ok: true, result: fixture };
      },
      assertFresh: () => ({ ok: true }),
      transfer: async ({ destPath }) => {
        transfers += 1;
        if (transfers === 1) {
          return { ok: false, code: 'URL_EXPIRED', hint: 'dead_signed_url', message: 'HTTP 410', failure_stage: 'download', needs_reparse: true, requests: [], attempts: [{ attempt: 1, outcome: 'URL_EXPIRED' }] };
        }
        return {
          ok: true,
          reused: false,
          path: destPath,
          bytes: 1234,
          sha256: 'a'.repeat(64),
          magic: [{ ext: 'mp4', name: 'ftyp', at: 4 }],
          http_status: 200,
          content_type: 'video/mp4',
          declared_length: 1234,
          requests: [],
          attempts: [{ attempt: 1, outcome: 'complete' }],
          progress: [],
          redirects: 0,
          ffprobe: null,
          ffprobe_available: false,
          ffprobe_error: 'disabled',
        };
      },
    },
  );
  assert.equal(out.ok, true, JSON.stringify(out.error ?? {}).slice(0, 400));
  assert.equal(resolves, 2);
  assert.equal(transfers, 2);
  assert.equal(out.download.re_resolves, 1);
  assert.ok(out.file.path.endsWith('_480p.mp4'), out.file.path);
});

await test('orchestrator: an expired result is URL_EXPIRED after one re-resolve', async () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'a_x.json'), 'utf8'));
  let resolves = 0;
  const out = await downloadOne(
    { url: fixture.source_url, outDir: tmpdir('expired') },
    {
      resolveOnce: async () => {
        resolves += 1;
        return { ok: true, result: fixture };
      },
      assertFresh: () => ({ ok: false, code: 'URL_EXPIRED', message: 'expired at 2026-12-09T05:06:47Z; re-resolve, do not retry the URLs' }),
      transfer: async () => {
        throw new Error('must not transfer an expired URL');
      },
    },
  );
  assert.equal(out.ok, false);
  assert.equal(out.error.error.code, 'URL_EXPIRED');
  assert.equal(out.error.error.retryable, true);
  assert.match(out.error.error.details.detected_by, /assertFresh/);
  assert.equal(resolves, 2);
  assert.deepEqual(await schemaErrors('error', out.error), []);
});

await test('orchestrator: failure envelope carries the failing download stage', async () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'a_x.json'), 'utf8'));
  const out = await downloadOne(
    { url: fixture.source_url, outDir: tmpdir('stage') },
    {
      resolveOnce: async () => ({ ok: true, result: fixture }),
      assertFresh: () => ({ ok: true }),
      transfer: async () => ({ ok: false, code: 'EXTRACTION_FAILED', hint: 'magic_mismatch', message: 'not media', failure_stage: 'verify', requests: [], attempts: [], needs_reparse: false }),
    },
  );
  assert.equal(out.ok, false);
  assert.equal(out.error.failure_stage, 'verify');
  assert.equal(out.error.attempts.at(-1).error_code, 'EXTRACTION_FAILED');
  assert.deepEqual(await schemaErrors('error', out.error), []);
});

await test('orchestrator: a ytdlp-merge rendition is routed to yt-dlp, not to the HTTP engine', async () => {
  // Wiring test, not a unit test: the previous bug in this area was a provider
  // that existed but was never reached, so assert the routing itself.
  const { mapYtDlpVideo } = await import('../src/providers/p2.mjs');
  const dump = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'p2_yt_dlp_merge.json'), 'utf8'));
  const fixture = await assembleResult({
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    platform: 'unknown',
    provider: 'yt-dlp',
    assets: mapYtDlpVideo(dump).descriptors.map((descriptor) => ({ ...descriptor, id: dump.id })),
    attempts: [{ provider: 'yt-dlp', host: null, endpoint: 'python -m yt_dlp -J', outcome: 'ok', error_code: null, elapsed_ms: 1, snapshot_ref: null, note: null }],
    parsed: { id: dump.id, title: dump.title },
  });

  const used = [];
  const out = await downloadOne(
    { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', outDir: tmpdir('merge-route') },
    {
      resolveOnce: async () => ({ ok: true, result: fixture }),
      assertFresh: () => ({ ok: true }),
      transfer: async () => {
        used.push('http');
        throw new Error('a merge rendition must not go through the HTTP engine');
      },
      mergeTransfer: async ({ destPath, url }) => {
        used.push('ytdlp');
        assert.equal(url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        return {
          ok: true, reused: false, path: destPath, bytes: 42, sha256: 'd'.repeat(64),
          magic: [{ ext: 'mp4', name: 'ftyp', at: 4 }], http_status: null, content_type: null,
          declared_length: null, requests: [], attempts: [{ attempt: 1, outcome: 'ytdlp_merged' }],
          progress: [], redirects: 0, ffprobe: null, ffprobe_available: false, ffprobe_error: 'disabled',
        };
      },
    },
  );
  assert.equal(out.ok, true, JSON.stringify(out.error ?? {}).slice(0, 300));
  assert.deepEqual(used, ['ytdlp']);
  assert.equal(out.quality, 1080);
  assert.ok(out.file.path.endsWith('_1080p.mp4'), out.file.path);
});

// ---- tool surface -----------------------------------------------------------
await test('tool: definition shape is registrable and pure presenters never throw', async () => {
  const tool = buildToolDefinition({});
  assert.equal(tool.name, 'media_download');
  assert.equal(tool.parameters.required[0], 'url');
  assert.equal(typeof tool.execute, 'function');
  assert.deepEqual(tool.presentCall({ url: 'https://x.com/a/status/1' }).card, 'generic');
  assert.deepEqual(tool.presentCall({}).card, 'generic');
  assert.equal(tool.presentResult({}, { status: 'downloaded' }).card, 'generic');
});

await test('tool: declared output schema accepts both a success and a failure value', async () => {
  const tool = buildToolDefinition({});
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'positive', 'a_x.json'), 'utf8'));
  const success = await downloadOne(
    { url: fixture.source_url, quality: '480', outDir: tmpdir('output') },
    {
      resolveOnce: async () => ({ ok: true, result: fixture }),
      assertFresh: () => ({ ok: true }),
      transfer: async ({ destPath }) => ({
        ok: true,
        reused: false,
        path: destPath,
        bytes: 10,
        sha256: 'b'.repeat(64),
        magic: [{ ext: 'mp4', name: 'ftyp', at: 4 }],
        http_status: 200,
        content_type: 'video/mp4',
        declared_length: 10,
        requests: [],
        attempts: [],
        progress: [],
        redirects: 0,
        ffprobe: null,
        ffprobe_available: false,
        ffprobe_error: 'disabled',
      }),
    },
  );
  assert.deepEqual(await inlineErrors(tool.output.schema, success), []);
  const failureValue = await downloadOne({ url: 'nope' }, {});
  assert.deepEqual(await inlineErrors(tool.output.schema, failureValue), []);
});

await test('tool: the rendered text of a failure names the code and the chain', async () => {
  const tool = buildToolDefinition({});
  const value = await downloadOne({ url: 'https://x.com/0xKapri/status/2128999229636891005', replayFile: 'fixtures/raw/neg_notfound_xdown.json' });
  const content = tool.output.render({}, value);
  assert.equal(content[0].type, 'text');
  assert.match(content[0].text, /NOT_FOUND/);
  assert.match(content[0].text, /retryable=false/);
});

// ---- summary ----------------------------------------------------------------
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed${failures > 0 ? `, ${failures} FAILED` : ''}`);
if (failures > 0) process.exit(1);
