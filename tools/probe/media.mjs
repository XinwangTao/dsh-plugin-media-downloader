#!/usr/bin/env node
// Asset measurement: one GET + magic-byte check + ffprobe, emitting the exact
// `verified` / `measures` block that ResolveResult.assets[] carries.
//
// This is the ONLY sanctioned way to turn quality:"unknown" into a number, and
// it is deliberately a separate step: resolving never downloads, downloading
// never re-resolves. The signed URL is used once, immediately (CONTRACT.md
// §expiry), and the measurement it yields is cached as metadata only.
//
//   node tools/probe/media.mjs --url <gateway-or-cdn-url> --out _probe_dl/x.mp4
//   node tools/probe/media.mjs --url <url> --emit-only
//
// Rate limited by lib/http.mjs like every other tool here.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { getUrl, ProbeError, CHROME_UA } from './lib/http.mjs';
import { detectMagic, looksLikeMedia } from './lib/magic.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);

const url = val('--url');
const out = val('--out');
const localFile = val('--file'); // measure an already-downloaded file, no network
const maxBytes = Number(val('--max-bytes') || 64 * 1024 * 1024);
if (!url && !localFile) {
  console.error('usage: node tools/probe/media.mjs --url <url> [--out <file>] [--max-bytes N]');
  console.error('       node tools/probe/media.mjs --file <local>   # offline measurement');
  process.exit(2);
}

function ffprobe(file) {
  const bin = process.env.FFPROBE || 'ffprobe';
  const args = [
    '-v', 'error',
    '-show_entries', 'format=format_name,duration,size,bit_rate',
    '-show_entries', 'stream=index,codec_type,codec_name,width,height,duration,sample_rate,channels',
    '-of', 'json',
    file,
  ];
  const stdout = execFileSync(bin, args, { encoding: 'utf8', timeout: 60000 });
  return JSON.parse(stdout);
}

let buf;
let res = null;
if (localFile) {
  buf = fs.readFileSync(path.isAbsolute(localFile) ? localFile : path.join(ROOT, localFile));
  console.log(`OFFLINE ${localFile} (${buf.length} bytes)`);
} else {
  console.log(`GET ${url}`);
  try {
    res = await getUrl(url, { method: 'GET', headers: { 'User-Agent': CHROME_UA }, timeoutMs: 120000 });
  } catch (err) {
    const code = err instanceof ProbeError ? err.code : 'NETWORK_UNREACHABLE';
    console.log(JSON.stringify({ ok: false, error: { code, message: err.message } }, null, 2));
    process.exit(3);
  }
  buf = res.body ?? Buffer.alloc(0);
}

const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
const magic = detectMagic(buf);
const declaredLen = Number(res?.headers.get('content-length') || 0);

if (buf.length > maxBytes) {
  console.log(JSON.stringify({ ok: false, error: { code: 'TOO_LARGE', message: `${buf.length} > ${maxBytes}` } }, null, 2));
  process.exit(3);
}

// A 200 OK carrying an error page is the failure mode we care about most.
// Refuse to keep it and refuse to treat it as a verified asset.
if (!looksLikeMedia(magic)) {
  console.log(
    JSON.stringify(
      { ok: false, error: { code: 'EXTRACTION_FAILED', message: 'body has no media magic bytes', magic }, bytes: buf.length },
      null,
      2,
    ),
  );
  process.exit(3);
}

const verified = {
  at: new Date().toISOString(),
  http_status: res?.status ?? null,
  content_type: res?.headers.get('content-type') ?? null,
  declared_length: declaredLen || null,
  bytes: buf.length,
  sha256,
  magic: magic,
  ffprobe: null,
  playable: false,
};

let filePath = null;
if (out || localFile) {
  filePath = out
    ? path.isAbsolute(out)
      ? out
      : path.join(ROOT, out)
    : path.isAbsolute(localFile)
      ? localFile
      : path.join(ROOT, localFile);
  if (out) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // Atomic-ish write: .part then rename, same rule the download engine uses.
    const tmp = `${filePath}.part`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, filePath);
  }
  try {
    const probe = ffprobe(filePath);
    verified.ffprobe = probe;
    const v = (probe.streams || []).find((s) => s.codec_type === 'video');
    const a = (probe.streams || []).find((s) => s.codec_type === 'audio');
    const container = probe.format?.format_name ?? null;
    const duration = Number(probe.format?.duration ?? v?.duration ?? a?.duration ?? NaN);
    verified.playable = Boolean((v || a) && container);
    verified.measures = {
      width: v?.width ?? null,
      height: v?.height ?? null,
      // Contract §quality: quality is the SHORT side, so 720x1280 -> 720.
      quality: v?.width && v?.height ? Math.min(v.width, v.height) : null,
      video_codec: v?.codec_name ?? null,
      audio_codec: a?.codec_name ?? null,
      container,
      duration_s: Number.isFinite(duration) ? Number(duration.toFixed(3)) : null,
      bit_rate: probe.format?.bit_rate ? Number(probe.format.bit_rate) : null,
      has_audio: Boolean(a),
    };
  } catch (err) {
    verified.ffprobe_error = String(err.message || err).slice(0, 400);
  }
}

console.log(JSON.stringify({ ok: true, file: filePath ? path.relative(ROOT, filePath) : null, verified }, null, 2));
