// Local verification of a downloaded file: magic bytes, sha256, container probe.
//
// Magic is imported from the shared probe layer, not retyped: the plugin and the
// contract gate must agree on what "this really is an MP4" means.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { loadProbeLib } from './paths.mjs';
import { runCaptured } from './exec.mjs';

/** @typedef {import('./types.mjs').Measures} Measures */

/**
 * @typedef {object} MagicHit
 * @property {string|null} ext
 * @property {string} name
 * @property {number} at
 */

/**
 * @typedef {object} ProbeOutcome
 * @property {boolean} ok
 * @property {boolean} available
 * @property {string|null} error
 * @property {Measures|null} measures
 */

/**
 * First `n` bytes, or fewer when the file is shorter.
 *
 * @param {string} file
 * @param {number} [n]
 * @returns {Buffer}
 */
export function readHead(file, n = 16) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(n);
    const read = fs.readSync(fd, buffer, 0, n, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {Buffer} buffer
 * @returns {Promise<{hits: MagicHit[], media: boolean}>}
 */
export async function detectMagic(buffer) {
  const probeLib = await loadProbeLib('lib/magic.mjs');
  const detect = /** @type {(buf: Buffer) => MagicHit[]} */ (probeLib.detectMagic);
  const looksLikeMedia = /** @type {(hits: MagicHit[]) => boolean} */ (probeLib.looksLikeMedia);
  const hits = detect(buffer);
  return { hits, media: looksLikeMedia(hits) };
}

/**
 * @param {string} file
 * @returns {Promise<string>}
 */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * ffprobe is optional on purpose: it is an external program, and a plugin that
 * refuses to land a verified-magic file because ffprobe is missing would be
 * worse than one that says "playable: unverified".
 *
 * @param {string} file
 * @param {{ffprobe?: string, timeoutMs?: number}} [options]
 * @returns {Promise<ProbeOutcome>}
 */
export async function ffprobeFile(file, options = {}) {
  const { ffprobe = process.env.MEDIA_DL_FFPROBE || 'ffprobe', timeoutMs = 30000 } = options;

  /** @type {import('./exec.mjs').CapturedRun} */
  let run;
  try {
    run = await runCaptured(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-i', file], { timeoutMs });
  } catch (error) {
    const errno = /** @type {{code?: string}} */ (error)?.code;
    return { ok: false, available: false, error: `ffprobe unavailable: ${errno ?? String(error)}`, measures: null };
  }
  if (run.code !== 0) {
    const tail = run.stderr.trim().split('\n').pop();
    return { ok: false, available: true, error: (tail ?? `ffprobe exit ${String(run.code)}`).slice(0, 500), measures: null };
  }

  /** @type {{streams?: Array<Record<string, unknown>>, format?: Record<string, unknown>}} */
  let parsed;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return { ok: false, available: true, error: 'ffprobe produced non-JSON output', measures: null };
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const width = Number(video?.width ?? 0) || null;
  const height = Number(video?.height ?? 0) || null;
  const format = parsed.format ?? {};
  const duration = Number(format.duration);

  /** @type {Measures} */
  const measures = {
    width,
    height,
    quality: width && height ? Math.min(width, height) : null,
    video_codec: typeof video?.codec_name === 'string' ? video.codec_name : null,
    audio_codec: typeof audio?.codec_name === 'string' ? audio.codec_name : null,
    container: String(format.format_name ?? 'unknown').slice(0, 128),
    duration_s: Number.isFinite(duration) ? Number(duration.toFixed(3)) : null,
    bit_rate: Number.isFinite(Number(format.bit_rate)) ? Number(format.bit_rate) : null,
    has_audio: Boolean(audio),
  };
  return { ok: true, available: true, error: null, measures };
}
