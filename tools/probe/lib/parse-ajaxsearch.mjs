// Parser for the `{status, data}` HTML fragment returned by
// POST /api/ajaxSearch on xdown.app and tikvideo.app.
//
// Pure function: (JSON body) -> neutral extraction. No network, no clock.
// Kotlin must reproduce this from the same fixtures (tools/probe/validate.mjs
// --parity re-derives every positive fixture from its snapshot and diffs).

import { decodeEntities, normLabel, sanitizeFilename, dedupeKey } from './entities.mjs';
import { decodeJwt, expToIso } from './jwt.mjs';
import { qualityFromUrl, labelQualityHint, HD_HINT_SOURCE, VIDEO_EXTS } from './derive.mjs';

/** §5.4.3：站点单独提供的音乐文件（不是"这个视频的音轨"）。路径特征与 §5.2 一致。 */
const STANDALONE_MUSIC = /ies-music|\/music\//i;
/** §5.4.2/5.4.3：图片族。与 cover 同源的图片是预览位，其它图片各成一组。 */
const IMAGE_EXTS = new Set(['jpg', 'png', 'webp']);
/** §5.4.2：「非画面主体」—— 只有它们存在时，与 cover 同源的图片才是预览位而非内容。 */
const NON_PICTURE_EXTS = new Set(['mp4', 'webm', 'm4a', 'mp3']);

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
  // CONTRACT.md §5.4 的资源边界在循环之后统一分配（需要先知道全量 asset 的类型构成）。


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
    // 只打标记，不在这里定 role —— 封面是否成立取决于**整个结果**有没有非画面主体，
    // 那是循环结束才知道的事（纯图集里"封面"其实就是第 1 张内容图）。见下方 post-pass。
    asset._matchesCover = Boolean(cover && originUrl === cover);

    byOrigin.set(key, asset);
    assets.push(asset);
  }

  // ---- §5.4 group / role ----------------------------------------------------
  //
  // 两趟的理由：role 的前提是「这个结果里有没有非画面主体」，而纯图集**没有** ——
  // 此时 cover 取的是页面第一个 <img>，也就是第 1 张内容图本身。
  // 若在循环里就按「与 cover 同源 ⇒ cover」，会把用户唯一能看到的第 1 张图移出下载列表
  // （实测真实图集 https://x.com/.../photo/2 正是如此，2 张图只剩 1 张可下）。
  const hasNonPicture = assets.some((a) => NON_PICTURE_EXTS.has(a.ext));
  let nextGroup = hasNonPicture ? 1 : 0;
  for (const a of assets) {
    const matchesCover = a._matchesCover;
    delete a._matchesCover;
    const isPicture = IMAGE_EXTS.has(a.ext);

    // 封面：**只在有非画面主体时成立**，且必须与 cover 逐字节同源。
    // 它跟随主资源的 group（缺省 0），不单独成组 —— group 与 role 正交。
    if (hasNonPicture && isPicture && matchesCover) {
      a.role = 'cover';
      continue;
    }
    if (!hasNonPicture) {
      // 纯图集：每张图都是独立内容，各自一组（包括与 cover 同源的那张）
      a.group = nextGroup++;
      continue;
    }
    // 有主体时：图片是不可互替的独立资源；站点自带独立 id 的音轨同理。
    if (isPicture) { a.group = nextGroup++; continue; }
    if (STANDALONE_MUSIC.test(a.source_url)) { a.group = nextGroup++; continue; }
    // 其余（视频各档位、P2 的 ba 音轨）互相可替 ⇒ 同组 0，字段缺省不写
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
