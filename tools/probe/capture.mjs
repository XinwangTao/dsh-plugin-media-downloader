#!/usr/bin/env node
// Snapshot recorder: stores the *verbatim* upstream bytes plus a metadata
// envelope, so every downstream claim can be re-derived offline.
//
//   node tools/probe/capture.mjs                 # all API cases, 1 req/s
//   node tools/probe/capture.mjs --case a_x_xdown
//   node tools/probe/capture.mjs --direct        # reachability cases (P2/P3 path)
//   node tools/probe/capture.mjs --list
//
// A snapshot is never hand-edited. Regenerating it is the only way to change it.

import fs from 'node:fs';
import path from 'node:path';
import { postForm, getUrl, ProbeError, REQUEST_LOG, MIN_GAP_MS } from './lib/http.mjs';
import { API_CASES, DIRECT_CASES } from './cases.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);

if (has('--list')) {
  for (const c of [...API_CASES, ...DIRECT_CASES]) console.log(`${c.id}\t${c.kind}\t${c.host || new URL(c.url).host}\t${c.url}`);
  process.exit(0);
}

const only = val('--case');
const direct = has('--direct');
const list = (direct ? DIRECT_CASES : API_CASES).filter((c) => !only || c.id === only);
if (!list.length) {
  console.error(`no case matched${only ? ` --case ${only}` : ''}`);
  process.exit(2);
}

function envelope(c, extra) {
  return {
    kind: 'raw_snapshot',
    snapshot_version: 'raw-snapshot/v1',
    case_id: c.id,
    case_kind: c.kind,
    platform: c.platform ?? null,
    expect_error: c.expect ?? null,
    request: {
      url: c.url,
      transport: c.host ? `POST https://${c.host}/api/ajaxSearch` : `GET ${c.url}`,
      headers_required: c.host
        ? ['User-Agent', 'X-Requested-With: XMLHttpRequest', 'Referer', 'Origin', 'Content-Type']
        : ['User-Agent'],
    },
    captured_at: new Date().toISOString(),
    rate_limit_ms: MIN_GAP_MS,
    note: c.note,
    ...extra,
  };
}

fs.mkdirSync(path.join(ROOT, 'fixtures/raw'), { recursive: true });

for (const c of list) {
  process.stdout.write(`\n=== ${c.id} :: ${c.kind} :: ${c.url}\n`);
  try {
    if (c.host) {
      const r = await postForm(c.host, '/api/ajaxSearch', { q: c.url }, { timeoutMs: 30000 });
      let parsed = null;
      try {
        parsed = JSON.parse(r.text);
      } catch {
        /* keep raw text */
      }
      const doc = envelope(c, {
        http_status: r.status,
        content_type: r.headers.get('content-type'),
        latency_ms: r.ms,
        upstream_json: parsed,
        upstream_text_if_not_json: parsed ? undefined : r.text,
      });
      fs.writeFileSync(path.join(ROOT, c.out), JSON.stringify(doc, null, 2) + '\n', 'utf8');
      const status = parsed?.status ?? parsed?.statusCode ?? '?';
      console.log(`    http=${r.status} status=${status} json=${!!parsed} bytes=${Buffer.byteLength(r.text)} ms=${r.ms}`);
      if (parsed?.data) console.log(`    html_len=${parsed.data.length}`);
    } else {
      // direct fetch: we only need the failure mode, so do not keep a body
      try {
        const r = await getUrl(c.url, { method: 'GET', timeoutMs: c.timeoutMs ?? 8000 });
        console.log(`    UNEXPECTED success http=${r.status}`);
        fs.writeFileSync(
          path.join(ROOT, c.out),
          JSON.stringify(envelope(c, { unexpected_success: true, http_status: r.status, latency_ms: r.ms }), null, 2) + '\n',
          'utf8',
        );
      } catch (err) {
        const code = err.code || 'NETWORK_UNREACHABLE';
        const cause = err.details?.cause ?? null;
        console.log(`    error=${code} cause=${cause}`);
        fs.writeFileSync(
          path.join(ROOT, c.out),
          JSON.stringify(
            envelope(c, {
              observed_error: code,
              observed_cause: cause,
              observed_message: err.message,
              elapsed_budget_ms: c.timeoutMs ?? 8000,
            }),
            null,
            2,
          ) + '\n',
          'utf8',
        );
      }
    }
  } catch (err) {
    const code = err instanceof ProbeError ? err.code : err.code || 'EXTRACTION_FAILED';
    console.log(`    FAILED ${code}: ${err.message}`);
    fs.writeFileSync(
      path.join(ROOT, c.out),
      JSON.stringify(envelope(c, { observed_error: code, observed_message: err.message }), null, 2) + '\n',
      'utf8',
    );
  }
}

console.log(`\nrequest log: ${path.relative(ROOT, REQUEST_LOG)}`);
