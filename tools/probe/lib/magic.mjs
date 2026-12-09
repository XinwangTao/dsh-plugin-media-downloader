// Magic-number detection, shared by the download verifier and the fixture
// generator so both agree on what "this file is really an MP4" means.
//
// The failure this guards against: a provider/gateway returns HTTP 200 with an
// HTML error page or a JSON error body. Size>0 and 200 OK are not proof.

const MAGIC = [
  { ext: 'mp4', offset: 4, hex: '66747970', name: 'ftyp' },
  { ext: 'mp3', offset: 0, hex: '494433', name: 'ID3' },
  { ext: 'jpg', offset: 0, hex: 'ffd8ff', name: 'JPEG SOI' },
  { ext: 'png', offset: 0, hex: '89504e47', name: 'PNG' },
  { ext: 'webm', offset: 0, hex: '1a45dfa3', name: 'EBML' },
];

/**
 * @returns {Array<{ext: string|null, name: string, at: number, hex?: string}>}
 *          One entry per recognised signature. An HTML/text body yields
 *          `{ext:null, name:'HTML/text error body'}` — a hard failure signal.
 */
export function detectMagic(buf) {
  const hits = [];
  if (!buf || buf.length < 12) {
    return [{ ext: null, name: 'too_short', at: 0, hex: buf ? buf.subarray(0, 12).toString('hex') : '' }];
  }
  for (const m of MAGIC) {
    const slice = buf.subarray(m.offset, m.offset + m.hex.length / 2).toString('hex');
    if (slice === m.hex) hits.push({ ext: m.ext, name: m.name, at: m.offset });
  }
  // MPEG audio frame sync, for mp3 without an ID3 tag.
  if (!hits.length && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    hits.push({ ext: 'mp3', name: 'MPEG frame sync', at: 0 });
  }
  const head = buf.subarray(0, 64).toString('utf8').trimStart();
  if (head.startsWith('<') || head.startsWith('{')) {
    hits.push({ ext: null, name: head.startsWith('<') ? 'HTML/text error body' : 'JSON error body', at: 0 });
  }
  return hits;
}

/** True when at least one signature positively identifies real media. */
export function looksLikeMedia(hits) {
  return hits.some((h) => h.ext != null && ['mp4', 'mp3', 'jpg', 'png', 'webm'].includes(h.ext));
}
