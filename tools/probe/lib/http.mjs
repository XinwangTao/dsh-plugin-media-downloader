// ResolveResult v1 — shared contract layer.
// Dependency-free HTTP client with a hard global rate limit (<= 1 request/second)
// and an append-only request log so runs are auditable.
//
// Why a hard limit: the providers are third-party sites we do not own. The
// contract forbids bulk scraping, so every tool under tools/probe/ funnels
// through this module. MIN_GAP_MS is enforced globally (module singleton),
// which also covers bursts from a provider fallback chain.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const MIN_GAP_MS = 1100; // 1 req/s with margin

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LOG_DIR = path.resolve(HERE, '..', 'logs');
export const REQUEST_LOG = path.join(LOG_DIR, 'requests.jsonl');

let lastRequestAt = 0;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function throttle() {
  const now = Date.now();
  const wait = lastRequestAt + MIN_GAP_MS - now;
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
}

function logRequest(entry) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(REQUEST_LOG, JSON.stringify(entry) + '\n', 'utf8');
}

/**
 * Log shape (raw-snapshot/v1 sibling):
 *   started_at  — ISO instant the request was *issued* (this is what the
 *                 <=1 req/s proof is computed from: gaps between starts)
 *   finished_at — ISO instant the response/error settled
 *   epoch_ms_start — same instant as started_at, integer, for arithmetic
 * Mixing "logged at finish" with "started at" is what makes naive logs look
 * like they violate the limit (an 8 s timeout followed by a fast failure looks
 * like a 77 ms gap). Keep both, always compute gaps on epoch_ms_start.
 */
function logEntry(base) {
  const startedMs = base.epoch_ms;
  logRequest({
    started_at: new Date(startedMs).toISOString(),
    finished_at: new Date().toISOString(),
    epoch_ms: startedMs,
    ...base,
  });
}

/** Provider error carrying a contract error code. */
export class ProbeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ProbeError';
    this.code = code;
    this.details = details;
  }
}

/**
 * POST application/x-www-form-urlencoded, exactly as the sites expect:
 * UA + X-Requested-With + Referer + Origin are all mandatory (without
 * X-Requested-With the endpoint answers with an HTML page, not JSON).
 */
export async function postForm(host, formPath, form, opts = {}) {
  await throttle();
  const url = `https://${host}${formPath}`;
  const body = new URLSearchParams(form).toString();
  const t0 = Date.now();
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'User-Agent': CHROME_UA,
    'X-Requested-With': 'XMLHttpRequest',
    Referer: `https://${host}/en`,
    Origin: `https://${host}`,
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Accept-Language': 'en-US,en;q=0.9',
  };
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'follow',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),
    });
  } catch (err) {
    logEntry({
      epoch_ms: t0,
      method: 'POST',
      url,
      outcome: 'network_error',
      error: err.cause?.code || err.name || String(err),
      ms: Date.now() - t0,
    });
    throw new ProbeError('NETWORK_UNREACHABLE', `cannot reach ${host}: ${err.cause?.code || err.message}`, {
      host,
      cause: err.cause?.code ?? null,
    });
  }
  const text = await res.text();
  logEntry({
    epoch_ms: t0,
    method: 'POST',
    url,
    status: res.status,
    bytes: Buffer.byteLength(text),
    ms: Date.now() - t0,
  });
  return { status: res.status, headers: res.headers, text, url, ms: Date.now() - t0 };
}

/** Plain GET, used only for media probes (HEAD first) — still rate limited. */
export async function getUrl(url, opts = {}) {
  await throttle();
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method: opts.method || 'GET',
      headers: { 'User-Agent': CHROME_UA, ...(opts.headers || {}) },
      redirect: 'follow',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
    });
  } catch (err) {
    logEntry({
      epoch_ms: t0,
      method: opts.method || 'GET',
      url,
      outcome: 'network_error',
      error: err.cause?.code || err.name || String(err),
      ms: Date.now() - t0,
    });
    throw new ProbeError('NETWORK_UNREACHABLE', `cannot reach ${new URL(url).host}: ${err.cause?.code || err.message}`, {
      host: new URL(url).host,
      cause: err.cause?.code ?? null,
    });
  }
  const buf = opts.method === 'HEAD' ? null : Buffer.from(await res.arrayBuffer());
  logEntry({
    epoch_ms: t0,
    method: opts.method || 'GET',
    url,
    status: res.status,
    bytes: buf ? buf.length : Number(res.headers.get('content-length') || 0),
    ms: Date.now() - t0,
  });
  return { status: res.status, headers: res.headers, body: buf, ms: Date.now() - t0 };
}

/** Read the request log back for the <=1 req/s proof. */
export function readRequestLog() {
  if (!fs.existsSync(REQUEST_LOG)) return [];
  return fs
    .readFileSync(REQUEST_LOG, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
