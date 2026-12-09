// Pure derivations shared by the parser, the resolver and the test suite.
//
// These live in one file so that "how do we decide the platform / the id / the
// HD hint" has exactly one definition. When Node and Kotlin disagree about a
// fixture, the diff traces back here.

/** Label text is the ONLY thing an HD hint may look at — never used for ranking. */
export const HD_HINT_SOURCE = /(?:\b(?:HD|FHD|UHD|4K|2K|1080p?|720p?|1440p?|2160p?)\b|高清|超清|蓝光)/i;

export function detectPlatform(u) {
  let host;
  try {
    host = new URL(u).host.toLowerCase();
  } catch {
    return 'unknown';
  }
  if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) return 'x';
  if (/(^|\.)tiktok\.com$/.test(host)) return 'tiktok';
  if (/(^|\.)(douyin\.com|iesdouyin\.com)$/.test(host)) return 'douyin';
  return 'unknown';
}

/**
 * Content id from the URL path when the platform puts it there.
 * Douyin short links (v.douyin.com/<code>) do NOT — idFromAssets covers them.
 */
export function idFromUrl(u, platform) {
  let p;
  try {
    p = new URL(u).pathname;
  } catch {
    return null;
  }
  let m = null;
  if (platform === 'x') m = p.match(/\/status(?:es)?\/(\d{5,25})/);
  else if (platform === 'douyin') m = p.match(/\/(?:video|note|slides|share\/video)\/(\d{5,25})/);
  else if (platform === 'tiktok') m = p.match(/\/video\/(\d{5,25})/);
  if (!m) m = p.match(/\/(\d{15,25})(?:\/|$)/);
  return m ? m[1] : null;
}

/** Provider filenames embed the content id: TikVideo.App_<awemeId>[-hd].mp4 */
export function idFromAssets(assets) {
  for (const a of assets || []) {
    const m = String(a.filename || '').match(/_(\d{15,25})(?:-hd)?\.(?:mp4|mp3|m4a|jpg)$/);
    if (m) return m[1];
  }
  return null;
}

/** Integer advertised in a label, e.g. "Download MP4 (3050p)" -> 3050. */
export function labelQualityHint(label) {
  const m = String(label || '').match(/\((\d{2,4})p\)/i) || String(label || '').match(/\b(\d{3,4})p\b/i);
  return m ? Number(m[1]) : null;
}

/**
 * Quality from the origin URL path only.
 *
 * X/Twitter encodes real frame geometry in the path:
 *   /vid/avc1/2160x3050/<hash>.mp4   -> min(2160,3050) = 2160
 * Douyin CDN paths carry no geometry -> null; measure it, never guess.
 *
 * min(w,h) because a 720x1280 portrait clip is a "720p" clip. Upstream labels
 * use the LONG side ("(3050p)" for 2160x3050), which is why labels are
 * display-only and can never be used for ranking.
 */
export function qualityFromUrl(u) {
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    return null;
  }
  const m = parsed.pathname.match(/\/(\d{2,4})x(\d{2,4})(?:\/|$)/);
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!(w > 0 && h > 0) || w > 16384 || h > 16384) return null;
  return Math.min(w, h);
}

export const VIDEO_EXTS = new Set(['mp4', 'webm']);
export const AUDIO_EXTS = new Set(['mp3', 'm4a']);
