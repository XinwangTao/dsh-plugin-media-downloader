// Parser for the `{status, data}` HTML fragment returned by
// POST /api/ajaxSearch on xdown.app and tikvideo.app.
//
// Pure function: (JSON body) -> neutral extraction. No network, no clock.
// Kotlin must reproduce this from the same fixtures (tools/probe/validate.mjs
// --parity re-derives every positive fixture from its snapshot and diffs).

import { decodeEntities, normLabel, sanitizeFilename, dedupeKey } from './entities.mjs';
import { decodeJwt, expToIso } from './jwt.mjs';
import { qualityFromUrl, labelQualityHint, HD_HINT_SOURCE, VIDEO_EXTS } from './derive.mjs';

export { qualityFromUrl, labelQualityHint };

export const GATEWAY_HOSTS = new Set(['dl.snapcdn.app']);

const EXT_BY_MIME = [
  [/video\/mp4/i, 'mp4'],
  [/video\/webm/i, 'webm'],
  [/audio\/mpeg|audio\/mp3/i, 'mp3'],
  [/audio\/aac|audio\/mp4/i, 'm4a'],
  [/image\/jpe?g/i, 'jpg'],
];

const EXT_BY_PATH = [
  [/\.mp4$/i, 'mp4'],
  [/\.mp3$/i, 'mp3'],
  [/\.m4a$/i, 'm4a'],
  [/\.webm$/i, 'webm'],
  [/\.jpe?g$/i, 'jpg'],
  [/\.png$/i, 'png'],
  [/\.webp$/i, 'webp'],
];

function extFromUrl(u) {
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    return null;
  }
  const mime = parsed.searchParams.get('mime_type') || '';
  for (const [re, ext] of EXT_BY_MIME) if (re.test(mime)) return ext;
  for (const [re, ext] of EXT_BY_PATH) if (re.test(parsed.pathname)) return ext;
  // Douyin CDN paths are extensionless; mime_type is the only hint there.
  if (/\/video\/tos\//.test(parsed.pathname)) return 'mp4';
  if (/ies-music|\/music\//.test(parsed.pathname)) return 'mp3';
  return null;
}

function extFromFilename(name) {
  const m = String(name || '').match(/\.([A-Za-z0-9]{1,8})$/);
  if (!m) return null;
  const e = m[1].toLowerCase();
  return e === 'jpeg' ? 'jpg' : e;
}



function safeHost(u) {
  try {
    return new URL(u).host;
  } catch {
    return '';
  }
}

/** Thrown for shapes the parser refuses; `.reason` feeds the error mapper. */
class ParseError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'ParseError';
    this.reason = reason;
  }
}

/**
 * @param {object} body parsed JSON from the provider (`{status, data}`)
 * @param {object} ctx  {sourceUrl, provider}
 */
export function parseAjaxSearch(body, ctx = {}) {
  const html = typeof body?.data === 'string' ? body.data : '';
  if (!html.trim()) throw new ParseError('empty_data', 'provider returned no data field');

  const warnings = [];

  const titleMatch = html.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
  const title = titleMatch ? normLabel(titleMatch[1]) || null : null;
  if (!title) warnings.push({ code: 'TITLE_MISSING', message: 'no <h3> title found' });

  let durationS = null;
  const durMatch = html.match(/<p[^>]*>\s*((?:\d{1,2}:)?\d{1,2}:\d{2})\s*<\/p>/i);
  if (durMatch) {
    const parts = durMatch[1].split(':').map(Number);
    durationS = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
  }

  const imgMatch = html.match(/<img[^>]*\bsrc\s*=\s*"([^"]+)"/i);
  const cover = imgMatch ? decodeEntities(imgMatch[1]) : null;

  // ---- anchors -------------------------------------------------------------
  const anchors = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let anchorsTotal = 0;
  for (const m of html.matchAll(anchorRe)) {
    anchorsTotal++;
    const attrs = m[1];
    const hrefRaw = (attrs.match(/\bhref\s*=\s*"([^"]*)"/i) || attrs.match(/\bhref\s*=\s*'([^']*)'/i) || [])[1];
    if (!hrefRaw) continue;
    const href = decodeEntities(hrefRaw);
    const label = normLabel(m[2]);
    const isGateway = GATEWAY_HOSTS.has(safeHost(href)) && /[?&]token=/.test(href);
    const looksMedia = /mime_type=|\.mp3(?:$|\?)|\.mp4(?:$|\?)|\.m4a|ies-music|zjcdn|douyinstatic|twimg/i.test(href);
    if (!isGateway && !looksMedia) continue;
    anchors.push({ hrefRaw, href, label, isGateway });
  }

  if (!anchors.length) throw new ParseError('no_media_anchors', 'no downloadable anchors in data');

  const assets = [];
  const byOrigin = new Map();
  let entityDecodedHrefs = 0;
  const ttls = [];

  for (const a of anchors) {
    if (a.hrefRaw !== a.href) entityDecodedHrefs++;
    let originUrl = a.href;
    let filename = null;
    let gatewayUrl = null;
    let via = 'direct';
    let expiresAt = null;
    let ttlS = null;

    if (a.isGateway) {
      const token = a.href.split(/[?&]token=/)[1]?.split('&')[0];
      let payload;
      try {
        payload = decodeJwt(token).payload;
      } catch (err) {
        // A single unreadable token must not kill the whole result.
        warnings.push({ code: 'JWT_DECODE_FAILED', message: `${err.message} (label="${a.label}")`, asset_label: a.label });
        continue;
      }
      if (!payload?.url) {
        warnings.push({ code: 'JWT_NO_URL_CLAIM', message: `label="${a.label}"`, asset_label: a.label });
        continue;
      }
      originUrl = payload.url;
      filename = payload.filename ?? null;
      expiresAt = expToIso(payload.exp);
      if (Number.isFinite(payload.exp) && Number.isFinite(payload.iat)) ttlS = payload.exp - payload.iat;
      via = 'gateway';
      gatewayUrl = a.href;
      if (ttlS != null) ttls.push(ttlS);
    }

    const key = dedupeKey(originUrl);
    if (byOrigin.has(key)) {
      // Same bytes reachable twice: douyin exposes both the signed gateway and
      // the raw CDN href for one rendition. Emitting both would double the
      // download and make asset counts disagree between implementations.
      const prev = byOrigin.get(key);
      if (a.label && !prev.labels.includes(a.label)) prev.labels.push(a.label);
      warnings.push({
        code: 'ASSET_DEDUPED',
        message: `"${a.label}" resolves to the same origin as "${prev.label}"; merged`,
        asset_label: a.label,
      });
      continue;
    }

    const ext = extFromFilename(filename) || extFromUrl(originUrl) || extFromUrl(a.href) || null;
    if (!ext) {
      warnings.push({ code: 'EXT_UNKNOWN', message: `label="${a.label}"`, asset_label: a.label });
    }

    const isVideo = VIDEO_EXTS.has(ext);
    const q = isVideo ? qualityFromUrl(originUrl) : null;
    const qualitySource = isVideo ? (q === null ? 'unknown' : 'derived-url') : 'not_applicable';

    const asset = {
      quality: q,
      quality_source: qualitySource,
      label: a.label || `asset_${assets.length + 1}`,
      labels: a.label ? [a.label] : [],
      ext: ext || 'unknown',
      bytes: null,
      url: via === 'gateway' ? gatewayUrl : originUrl,
      source_url: originUrl,
      gateway_url: gatewayUrl,
      via,
      filename,
      suggested_filename: sanitizeFilename(filename, { fallback: `${ctx.id || 'media'}_${assets.length + 1}` }),
      headers: { 'User-Agent': ctx.userAgent },
      is_hd_hint: HD_HINT_SOURCE.test(a.label || ''),
      label_quality_hint: labelQualityHint(a.label),
      expires_at: expiresAt,
      ttl_s: ttlS,
      measures: null,
      verified: null,
    };
    byOrigin.set(key, asset);
    assets.push(asset);
  }

  if (!assets.length) throw new ParseError('all_anchors_unusable', 'anchors present but none yielded a usable asset');

  return {
    title,
    author: null, // neither P1 provider exposes an author node; see CONTRACT.md par. metadata
    duration_s: durationS,
    cover,
    assets,
    warnings,
    ttl_s: ttls.length ? Math.min(...ttls) : null,
    stats: {
      anchors_total: anchorsTotal,
      anchors_media: anchors.length,
      assets_distinct: assets.length,
      deduped: anchors.length - assets.length,
      entity_decoded_hrefs: entityDecodedHrefs,
      gateway_assets: assets.filter((x) => x.via === 'gateway').length,
      direct_assets: assets.filter((x) => x.via === 'direct').length,
    },
  };
}
