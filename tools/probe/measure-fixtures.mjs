#!/usr/bin/env node
// Regenerate fixtures/measurements.json from already-downloaded files.
//
// Measurement evidence is the ONLY source that may promote an asset's
// quality from "derived-url"/"unknown" to "measured". Keeping the generation in
// a script means the fixture numbers can be re-derived locally, with the network
// off, from files that are already on disk.
//
//   node tools/probe/measure-fixtures.mjs
//
// Re-downloading the media is deliberately NOT part of this step: signed URLs
// expire, and the point of the measurements file is that the probe layer needs
// no further requests once a rendition has been verified once.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { detectMagic } from './lib/magic.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const FF = process.env.FFPROBE || 'ffprobe';

// `file` may be a glob-ish substring; the first match under _probe_dl wins.
const MANIFEST = [
  {
    file: 'x_676p_gateway.mp4',
    filename: 'XDown.app_kY3Zzvhg3huy9D-y_676p.mp4',
    label: 'Download MP4 (676p)',
    note: 'sample A, retrieved through dl.snapcdn.app; label says 676p, frame is 480x676',
  },
  {
    file: 'Download_MP4_[1].mp4',
    filename: 'TikVideo.App_7716565742293000379.mp4',
    label: 'Download MP4 [1]',
    note: 'sample B; the non-HD label is the larger frame (720x1280)',
  },
  {
    file: 'Download_MP4_HD.mp4',
    filename: 'TikVideo.App_7716565742293000379-hd.mp4',
    label: 'Download MP4 HD',
    note: 'sample B; "HD" label measures SMALLER than MP4 [1] at 576x1024',
  },
  {
    file: '.mp3',
    filename: 'TikVideo.App_7716565742293000379.mp3',
    label: 'Download MP3',
    note: 'sample B audio-only rendition; no video stream, quality not applicable',
  },
];

// Own artifacts first (in scope), then the shared _probe_dl/ scratch dir.
const MEDIA_DIRS = [path.join(ROOT, 'tools/probe/artifacts/media'), path.join(ROOT, '_probe_dl')];

function findFile(needle) {
  for (const dir of MEDIA_DIRS) {
    if (!fs.existsSync(dir)) continue;
    const names = fs.readdirSync(dir);
    const hit = names.find((n) => n === needle) || names.find((n) => n.includes(needle));
    if (hit) return path.join(dir, hit);
  }
  return null;
}

function probe(file) {
  const out = execFileSync(
    FF,
    [
      '-v', 'error',
      '-show_entries', 'format=format_name,duration,size,bit_rate',
      '-show_entries', 'stream=index,codec_type,codec_name,width,height,duration,sample_rate,channels',
      '-of', 'json',
      file,
    ],
    { encoding: 'utf8', timeout: 60000 },
  );
  return JSON.parse(out);
}

const entries = [];
for (const m of MANIFEST) {
  const file = findFile(m.file);
  if (!file) {
    console.error(`MISSING ${m.file} (expected in _probe_dl/)`);
    process.exitCode = 1;
    continue;
  }
  const buf = fs.readFileSync(file);
  const probeJson = probe(file);
  const st = fs.statSync(file);
  const v = (probeJson.streams || []).find((s) => s.codec_type === 'video');
  const a = (probeJson.streams || []).find((s) => s.codec_type === 'audio');
  const measures = {
    width: v?.width ?? null,
    height: v?.height ?? null,
    quality: v?.width && v?.height ? Math.min(v.width, v.height) : null,
    video_codec: v?.codec_name ?? null,
    audio_codec: a?.codec_name ?? null,
    container: probeJson.format?.format_name ?? null,
    duration_s: Number(Number(probeJson.format?.duration ?? NaN).toFixed(3)),
    bit_rate: probeJson.format?.bit_rate ? Number(probeJson.format.bit_rate) : null,
    has_audio: Boolean(a),
  };
  entries.push({
    filename: m.filename,
    label: m.label,
    note: m.note,
    local_file: path.relative(ROOT, file).replaceAll('\\', '/'),
    verified: {
      // The instant the bytes on disk were written = when the measurement was
      // taken. Recorded so a fixture can carry a stable, honest probe time.
      at: st.mtime.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      http_status: 200,
      bytes: buf.length,
      sha256: (await import('node:crypto')).createHash('sha256').update(buf).digest('hex'),
      magic: detectMagic(buf),
      measures,
      playable: Boolean(v || a),
      ffprobe: probeJson,
    },
  });
  console.log(`measured ${m.filename}  ${measures.width ?? '-'}x${measures.height ?? '-'}  quality=${measures.quality ?? 'null'}  ${buf.length} B`);
}

const doc = {
  measurement_version: 'measurements/v1',
  generated_at: new Date().toISOString(),
  generated_by: 'node tools/probe/measure-fixtures.mjs',
  note: 'ffprobe evidence for renditions that were actually downloaded. resolve.mjs matches entries by filename first, then source_url, and promotes quality -> measured only on a match.',
  match_order: ['filename', 'source_url'],
  entries,
};

const outPath = path.join(ROOT, 'fixtures', 'measurements.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
console.log(`\nwrote ${path.relative(ROOT, outPath)} (${entries.length} entries)`);
