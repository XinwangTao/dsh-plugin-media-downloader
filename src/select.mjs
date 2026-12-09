// Asset selection — the one place that decides "which rendition do we fetch".
//
// CONTRACT.md §4.1: assets[].label and is_hd_hint are display-only. Observed
// counter-example: Douyin's "Download MP4 HD" measures 576x1024 while the plain
// "Download MP4 [1]" is 720x1280. Any implementation that sorts by label text
// picks the worse file while looking correct. Ordering here is by `quality`
// (short side in px) and nothing else.

/** @typedef {import('./types.mjs').Asset} Asset */

const VIDEO_EXTS = new Set(['mp4', 'webm']);
const AUDIO_EXTS = new Set(['mp3', 'm4a']);

/**
 * @typedef {object} QualityToken
 * @property {'best'|'worst'|'audio'|'exact'} kind
 * @property {number} [value]
 */

/**
 * @typedef {object} Selection
 * @property {Asset|null} asset
 * @property {'exact'|'label-hint'|'nearest-below'|'nearest-above'|'unknown-quality'|'best'|'worst'|'audio'|'none'|'unavailable'} match
 * @property {string|null} requested
 * @property {string|null} note
 */

/**
 * @param {Asset[]} assets
 * @param {string|number|null} [quality] 'best' | 'worst' | 'audio' | number | '<n>p'
 * @returns {Selection}
 */
export function selectAsset(assets, quality) {
  const list = Array.isArray(assets) ? assets : [];
  if (list.length === 0) return { asset: null, match: 'none', requested: null, note: 'result has no assets' };

  const requested = normalizeQualityToken(quality);

  if (requested.kind === 'audio') {
    const audio = list.filter((a) => AUDIO_EXTS.has(a.ext));
    const first = audio[0];
    if (!first) return { asset: null, match: 'unavailable', requested: String(quality), note: 'no audio asset in this result' };
    return { asset: first, match: 'audio', requested: String(quality), note: null };
  }

  const videos = list.filter((a) => VIDEO_EXTS.has(a.ext));
  const pool = videos.length > 0 ? videos : list;

  // Ranked view: known quality first (descending), unknown last. Ties keep
  // extraction order, which carries no meaning but is stable for tests.
  const ranked = [...pool].sort((a, b) => {
    const qa = a.quality ?? -1;
    const qb = b.quality ?? -1;
    if (qa !== qb) return qb - qa;
    return 0;
  });

  const best = ranked[0];
  if (requested.kind === 'best') {
    return best ? { asset: best, match: 'best', requested: null, note: null } : { asset: null, match: 'none', requested: null, note: 'no rendition' };
  }
  if (requested.kind === 'worst') {
    const known = ranked.filter((a) => a.quality != null);
    const target = known.length > 0 ? known[known.length - 1] : ranked[ranked.length - 1];
    return target ? { asset: target, match: 'worst', requested: null, note: null } : { asset: null, match: 'none', requested: null, note: 'no rendition' };
  }

  const wanted = requested.value ?? 0;
  const exact = pool.find((a) => a.quality === wanted);
  if (exact) return { asset: exact, match: 'exact', requested: `${wanted}p`, note: null };

  // Upstream labels advertise the LONG side: "(676p)" is 480x676, i.e. contract
  // quality 480. Accept the label number, but say so — the caller must not
  // believe 676 is what was measured.
  const byLabelHint = pool.find((a) => a.label_quality_hint === wanted);
  if (byLabelHint) {
    return {
      asset: byLabelHint,
      match: 'label-hint',
      requested: `${wanted}p`,
      note: `no asset measures ${wanted}p; matched the upstream label hint "${byLabelHint.label}" which is the LONG side of ${byLabelHint.quality ?? '?'}p (CONTRACT §4.1)`,
    };
  }

  const known = pool
    .filter((a) => a.quality != null)
    .sort((a, b) => /** @type {number} */ (b.quality) - /** @type {number} */ (a.quality));
  const under = known.find((a) => /** @type {number} */ (a.quality) < wanted);
  if (under) {
    return { asset: under, match: 'nearest-below', requested: `${wanted}p`, note: `no asset at ${wanted}p; falling back to the best lower rendition (${under.quality}p)` };
  }
  const smallest = known[known.length - 1];
  if (smallest) {
    return {
      asset: smallest,
      match: 'nearest-above',
      requested: `${wanted}p`,
      note: `no asset at ${wanted}p; every rendition is higher, taking the smallest (${smallest.quality}p)`,
    };
  }
  return best
    ? { asset: best, match: 'unknown-quality', requested: `${wanted}p`, note: 'no asset carries a quality value; taking the first' }
    : { asset: null, match: 'none', requested: `${wanted}p`, note: 'no rendition' };
}

/**
 * '480' | '480p' | 480 → {kind:'exact', value:480}; 'best' → {kind:'best'}; '' → best.
 *
 * @param {string|number|null|undefined} quality
 * @returns {QualityToken}
 */
export function normalizeQualityToken(quality) {
  if (quality === undefined || quality === null || quality === '') return { kind: 'best' };
  if (typeof quality === 'number' && Number.isFinite(quality)) {
    return quality > 0 ? { kind: 'exact', value: Math.round(quality) } : { kind: 'best' };
  }
  const text = String(quality).trim().toLowerCase();
  if (text === '' || text === 'best' || text === 'max' || text === 'highest') return { kind: 'best' };
  if (text === 'worst' || text === 'min' || text === 'lowest') return { kind: 'worst' };
  if (text === 'audio' || text === 'mp3' || text === 'music') return { kind: 'audio' };
  const match = text.match(/^(\d{2,4})p?$/);
  if (match?.[1]) return { kind: 'exact', value: Number(match[1]) };
  return { kind: 'best' };
}
