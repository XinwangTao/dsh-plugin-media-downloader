// P3 — native scrape of the public page, as a last-resort provider.
//
// Two page shapes are supported, both chosen because they are the ones the
// platforms actually ship to an anonymous browser:
//   * Douyin  — `window._ROUTER_DATA = {...}` (also seen inline as RENDER_DATA)
//   * TikTok  — `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">`
//
// Extraction is deliberately shape-tolerant: a bounded depth-first search for
// the object that carries the play address, rather than a chain of literal
// key paths that breaks the day they rename a field. Nothing here logs in,
// solves a captcha, or pretends an empty page is a success.
//
// Measured status on this host (CONTRACT.md §8): v.douyin.com and x.com both
// time out / reset, so P3 is declared-but-unreachable here. Its extractors are
// covered by shape-only fixtures in test/fixtures/ (clearly labelled synthetic).

import { assembleResult, qualityFromGeometry } from '../assemble.mjs';
import { loadProbeLib } from '../paths.mjs';
import { rejectUnsafeUrl } from '../net-guard.mjs';

const MAX_PAGE_BYTES = 4 * 1024 * 1024;

/**
 * @param {unknown} url
 * @returns {string|null}
 */
function safeHost(url) {
  try {
    return new URL(String(url)).host;
  } catch {
    return null;
  }
}

/** Walk `{...}` (or `[...]`) starting at `start`, respecting strings/escapes. */
/**
 * @param {string} text
 * @param {number} start
 * @returns {string|null}
 */
export function sliceBalanced(text, start) {
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Bounded DFS: first node (object/array) matching `predicate`. */
/**
 * @typedef {(node: any) => boolean} Predicate
 */

/**
 * @param {any} root
 * @param {Predicate} predicate
 * @param {{maxDepth?: number}} [options]
 * @returns {any|null}
 */
export function findByPredicate(root, predicate, { maxDepth = 14 } = {}) {
  const seen = new Set();
  /** @type {Array<{node: any, depth: number}>} */
  const stack = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const next = stack.pop();
    if (!next) break;
    const { node, depth } = next;
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (depth > maxDepth) continue;
    try {
      if (predicate(node)) return node;
    } catch {}
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push({ node: node[i], depth: depth + 1 });
    } else {
      for (const value of Object.values(node)) stack.push({ node: value, depth: depth + 1 });
    }
  }
  return null;
}

/**
 * @param {string} html
 * @returns {any|null}
 */
export function parseRouterData(html) {
  // Global scan, not firstIndexOf: the literal appears in prose (comments, docs)
  // as well as in the assignment, and a comment hit would slice the wrong span.
  const markers = [/window\._ROUTER_DATA\s*=\s*/g, /_ROUTER_DATA\s*=\s*/g];
  for (const pattern of markers) {
    for (const match of html.matchAll(pattern)) {
      const brace = html.indexOf('{', match.index + match[0].length);
      if (brace < 0) continue;
      const slice = sliceBalanced(html, brace);
      if (!slice) continue;
      try {
        const parsed = JSON.parse(slice);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {}
    }
  }
  // Older Douyin builds ship URI-encoded JSON in <script id="RENDER_DATA">.
  const render = /<script[^>]*id=["']RENDER_DATA["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  const renderBody = render?.[1];
  if (renderBody !== undefined) {
    for (const candidate of [() => JSON.parse(decodeURIComponent(renderBody.trim())), () => JSON.parse(renderBody.trim())]) {
      try {
        const parsed = candidate();
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {}
    }
  }
  return null;
}

/** Find the JSON payload of the id'd script element, ignoring prose mentions. */
/**
 * @param {string} html
 * @returns {any|null}
 */
export function parseUniversialData(html) {
  const script = /<script[^>]*id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  const body = script?.[1];
  if (body === undefined) return null;
  try {
    return JSON.parse(body.trim());
  } catch {
    return null;
  }
}

/**
 * @param {any} node
 * @returns {boolean}
 */
function isPlayAddrContainer(node) {
  if (Array.isArray(node) || node === null || typeof node !== 'object') return false;
  const record = /** @type {Record<string, any>} */ (node);
  const video = record.video ?? record.videoInfo ?? null;
  if (video && (video.play_addr || video.playAddr || video.download_addr || video.downloadAddr)) return true;
  return Boolean(record.playAddr || record.play_addr);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function urlList(value) {
  if (!value) return [];
  if (typeof value === 'string') return [value];
  // Both casing conventions exist in the wild: web payloads use url_list /
  // playAddr, the app-shaped payload uses UrlList / PlayAddr.
  const record = /** @type {Record<string, any>} */ (value);
  const list = record.url_list ?? record.urlList ?? record.UrlList ?? (Array.isArray(value) ? value : null);
  return Array.isArray(list) ? list.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)) : [];
}

/** Pick the first defined property among casing/language variants. */
/**
 * @param {any} node
 * @param {string[]} keys
 * @returns {any}
 */
function firstDefined(node, keys) {
  for (const key of keys) if (node && node[key] !== undefined && node[key] !== null) return node[key];
  return null;
}

/**
 * File extension carried by a media URL's path, or `fallback`.
 *
 * Deliberately does NOT guess: a URL with no extension, a query-only tail, or a
 * nonsense suffix returns the fallback so the caller can decide. The gallery
 * branch used to hard-code `'jpg'`, which mislabels the `.webp`/`.jpeg` files
 * Douyin actually serves — and since that branch never ran under test, nothing
 * noticed. A wrong `ext` is not cosmetic: it becomes the filename, and the magic
 * check then rejects a perfectly valid image.
 *
 * @param {unknown} url
 * @param {string} fallback
 * @returns {string}
 */
export function extFromUrl(url, fallback) {
  if (typeof url !== 'string') return fallback;
  // Path only: a query string may itself contain dots and slashes.
  const path = url.split(/[?#]/, 1)[0] ?? '';
  const last = path.slice(path.lastIndexOf('/') + 1);
  const match = /\.([A-Za-z0-9]{1,5})$/.exec(last);
  if (!match) return fallback;
  let ext = (match[1] ?? '').toLowerCase();
  // jpeg is jpg: one canonical spelling, or the same picture gets two exts.
  if (ext === 'jpeg') ext = 'jpg';
  return ext || fallback;
}

/** Douyin item shape → {title, author, cover, durationS, width, height, videos[], images[]} */
/**
 * @param {any} routerData
 * @returns {any|null}
 */
export function douyinItemFrom(routerData) {
  const item = findByPredicate(routerData, isPlayAddrContainer);
  if (!item) return null;
  /** @type {Record<string, any>} */
  const record = item;
  const video = record.video ?? record.videoInfo ?? {};
  /** @type {string[]} */
  const videos = [...urlList(video.play_addr ?? video.playAddr ?? video.download_addr ?? video.downloadAddr)];
  /** @type {string[]} */
  const images = Array.isArray(record.images)
    ? record.images.flatMap((/** @type {unknown} */ image) => urlList(image)).filter(Boolean)
    : [];
  const durationMs = Number(video.duration ?? record.duration ?? 0);
  return {
    title: typeof record.desc === 'string' ? record.desc : null,
    author: (record.author && (record.author.nickname || record.author.unique_id)) || null,
    cover: urlList(video.cover ?? video.origin_cover ?? record.cover)[0] ?? null,
    duration_s: durationMs > 0 ? (durationMs > 1000 ? durationMs / 1000 : durationMs) : null,
    width: Number(video.width ?? 0) || null,
    height: Number(video.height ?? 0) || null,
    videos,
    images,
  };
}

/** TikTok itemStruct → same neutral shape. */
/**
 * @param {any} payload
 * @returns {any|null}
 */
export function tiktokItemFrom(payload) {
  const scope = payload?.__DEFAULT_SCOPE__ ?? payload ?? {};
  const detailKeys = Object.keys(scope).filter((key) => /video-detail|reflow-video-detail/.test(key));
  let item = null;
  for (const key of detailKeys) item = item ?? scope[key]?.itemInfo?.itemStruct ?? scope[key]?.itemStruct ?? null;
  if (!item) item = findByPredicate(scope, (node) => typeof node?.video?.playAddr === 'string' || typeof node?.video?.playAddr === 'object');
  if (!item) return null;

  const video = item.video ?? {};
  // playAddr and downloadAddr are distinct renditions on TikTok (the download
  // one is the watermarked/HD variant), so both are kept; assembleResult dedupes
  // by exact source_url afterwards.
  /** @type {string[]} */
  const videos = [];
  for (const key of ['playAddr', 'play_addr', 'downloadAddr', 'download_addr']) {
    for (const url of urlList(video[key])) if (!videos.includes(url)) videos.push(url);
  }
  // bitrateInfo carries the higher renditions; keep them as separate assets.
  const bitrate = video.bitrateInfo ?? video.bitrate_info ?? [];
  for (const entry of Array.isArray(bitrate) ? bitrate : []) {
    for (const url of urlList(entry?.PlayAddr ?? entry?.play_addr ?? entry?.playAddr)) {
      if (!videos.includes(url)) videos.push(url);
    }
  }
  return {
    title: typeof item.desc === 'string' ? item.desc : null,
    author: (item.author && (item.author.uniqueId || item.author.nickname)) || null,
    cover: urlList(firstDefined(video, ['cover', 'originCover', 'origin_cover']))[0] ?? null,
    duration_s: Number(video.duration ?? 0) || null,
    width: Number(video.width ?? 0) || null,
    height: Number(video.height ?? 0) || null,
    videos,
    images: [],
  };
}

/** Page fetch with a hard byte cap; errors become provider-neutral outcomes. */
/**
 * @param {string} url
 * @param {{headers?: Record<string,string>, timeoutMs?: number}} [options]
 * @returns {Promise<{ok: true, html: string, status: number, finalUrl: string}|{ok: false, status?: number|null, message: string, code: string, hint: string, details?: any}>}
 */
async function fetchPage(url, { headers, timeoutMs = 30000 } = {}) {
  let response;
  try {
    /** @type {RequestInit} */
    const init = {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    };
    // exactOptionalPropertyTypes: an explicit `headers: undefined` is not the
    // same as omitting the key, and fetch rejects the former.
    if (headers) init.headers = headers;
    response = await fetch(url, init);
  } catch (error) {
    const cause = /** @type {{code?: string}} */ (/** @type {any} */ (error)?.cause);
    const detail = cause?.code ?? /** @type {Error} */ (error).message;
    return { ok: false, code: 'NETWORK_UNREACHABLE', hint: detail, message: `cannot reach ${new URL(url).host}: ${detail}` };
  }
  if (response.status === 403) return { ok: false, code: 'PRIVATE', hint: 'http_403', message: `page refused access (403)` };
  if (response.status === 404) return { ok: false, code: 'NOT_FOUND', hint: 'http_404', message: 'page not found (404)' };
  if (response.status === 429) return { ok: false, code: 'RATE_LIMITED', hint: 'http_429', message: 'page rate limited (429)' };
  if (response.status >= 400) return { ok: false, code: 'EXTRACTION_FAILED', hint: `http_${response.status}`, message: `page answered ${response.status}` };

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_PAGE_BYTES) {
    return { ok: false, code: 'EXTRACTION_FAILED', hint: 'page_too_large', message: `page exceeded ${MAX_PAGE_BYTES} bytes` };
  }
  return { ok: true, html: buffer.toString('utf8'), finalUrl: response.url || url, status: response.status };
}

/**
 * @returns {Promise<{ok:true, result:object} | {ok:false, code:string, message:string, hint?:string, details?:object}>}
 */
/**
 * @param {{url: string, platform: string, timeoutMs?: number, allowPrivateHosts?: boolean}} options
 * @returns {Promise<{ok: true, result: any, descriptors?: any[]}|{ok: false, code: string, message: string, hint: string, details?: any}>}
 */
export async function nativeResolve({ url, platform, timeoutMs = 30000, allowPrivateHosts = false }) {
  // SSRF gate before any request: the page GET must not be aimed at a local
  // service just because the caller supplied the URL.
  const unsafe = rejectUnsafeUrl(url, { allowPrivateHosts });
  if (unsafe) return { ok: false, ...unsafe };

  const { CHROME_UA } = await loadProbeLib('lib/http.mjs');
  const { decodeEntities } = await loadProbeLib('lib/entities.mjs');
  const { detectPlatform, idFromUrl } = await loadProbeLib('lib/derive.mjs');

  const kind = platform && platform !== 'unknown' ? platform : detectPlatform(url);
  if (kind !== 'douyin' && kind !== 'tiktok') {
    return { ok: false, code: 'INVALID_URL', hint: 'no_native_parser', message: `no native page parser for platform "${kind}"` };
  }

  const headers = {
    'User-Agent': CHROME_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: kind === 'douyin' ? 'https://www.douyin.com/' : 'https://www.tiktok.com/',
  };

  // Short links (v.douyin.com/<code>, vt.tiktok.com/...) carry no id: the page
  // URL after the redirect does.
  let pageUrl = url;
  let htmlResult = await fetchPage(pageUrl, { headers, timeoutMs });
  if (!htmlResult.ok) return htmlResult;
  pageUrl = htmlResult.finalUrl;

  const id = idFromUrl(pageUrl, kind) ?? idFromUrl(url, kind);
  if (!id) {
    return { ok: false, code: 'EXTRACTION_FAILED', hint: 'no_id_after_redirect', message: 'could not derive a content id from the final page url', details: { final_url: pageUrl } };
  }

  const canonical = kind === 'douyin' ? `https://www.douyin.com/video/${id}` : `https://www.tiktok.com/@/video/${id}`;
  if (!pageUrl.includes(id)) {
    htmlResult = await fetchPage(canonical, { headers, timeoutMs });
    if (!htmlResult.ok) return htmlResult;
  }

  const html = htmlResult.html;
  const items = kind === 'douyin' ? douyinItemFrom(parseRouterData(html)) : tiktokItemFrom(parseUniversialData(html));
  if (!items) {
    const wall = /captcha|verify|verify-bar|login|sign in|人机验证|验证码/i.test(html);
    return {
      ok: false,
      code: 'EXTRACTION_FAILED',
      hint: wall ? 'login_wall' : 'shape_not_recognised',
      message: wall
        ? 'page served a verification/login wall instead of media data; P3 cannot pass it and does not pretend to'
        : 'page loaded but no media payload matched a known shape',
      details: { platform: kind, bytes: html.length },
    };
  }

  if (items.videos.length === 0 && items.images.length === 0) {
    return { ok: false, code: 'EXTRACTION_FAILED', hint: 'no_media_urls', message: 'media payload contained no playable url' };
  }

  const geometry = qualityFromGeometry(items.width, items.height);
  /** @type {import('../assemble.mjs').AssetInput[]} */
  const descriptors = /** @type {string[]} */ (items.videos).map((/** @type {string} */ mediaUrl, /** @type {number} */ index) => ({
    url: decodeEntities(mediaUrl),
    source_url: decodeEntities(mediaUrl),
    ext: 'mp4',
    quality: index === 0 ? geometry.quality : null,
    quality_source: index === 0 ? geometry.source : 'unknown',
    quality_from: index === 0 && geometry.quality != null ? 'provider-metadata' : null,
    label: `${kind} play_addr${index === 0 && geometry.quality != null ? ` ${geometry.quality}p` : ` #${index + 1}`}`,
    filename: null,
    user_agent: CHROME_UA,
    headers: { Referer: headers.Referer },
    via: 'direct',
    expires_at: null,
    ttl_s: null,
    is_hd_hint: false,
    label_quality_hint: null,
    // §5.4: this loop emits the renditions OF ONE subject, so they are mutually
    // substitutable and share group 0 (the default). Recorded here, where the
    // relationship is a fact, instead of being inferred from URLs later.
    _origin: 'rendition',
  }));
  for (const [index, imageUrl] of items.images.entries()) {
    const sourceUrl = decodeEntities(imageUrl);
    descriptors.push({
      url: sourceUrl,
      source_url: sourceUrl,
      // Was hard-coded to 'jpg'. Douyin galleries serve .webp and .jpeg, and the
      // branch never ran under test, so nothing caught it — a `.webp` asset would
      // have been written to `….jpg` and then failed magic verification on a
      // perfectly good file. Read the extension the URL actually carries.
      ext: extFromUrl(sourceUrl, 'jpg'),
      quality: null,
      quality_source: 'not_applicable',
      label: `${kind} photo #${index + 1}`,
      user_agent: CHROME_UA,
      headers: { Referer: headers.Referer },
      via: 'direct',
      // §5.4: each gallery element is independent content — its own group.
      _origin: 'photo',
    });
  }

  // Extractors return raw upstream text; normalisation is the provider's job so
  // no `&amp;` survives into title/author/cover (CONTRACT §4.2).
  const clean = (/** @type {unknown} */ value) => (typeof value === 'string' ? decodeEntities(value) : null);

  const providerId = kind === 'douyin' ? 'native.douyin' : 'native.tiktok';
  const result = await assembleResult({
    sourceUrl: url,
    platform: kind,
    provider: providerId,
    assets: descriptors,
    attempts: [
      {
        provider: providerId,
        host: safeHost(pageUrl),
        endpoint: 'GET page HTML',
        outcome: 'ok',
        error_code: null,
        elapsed_ms: null,
        snapshot_ref: null,
        note: `assets=${descriptors.length} parsed from the public page`,
      },
    ],
    parsed: {
      id,
      title: clean(items.title),
      author: clean(items.author),
      duration_s: items.duration_s,
      cover: clean(items.cover),
      warnings: [],
      stats: { provider: `native.${kind}`, renditions: descriptors.length, page: canonical },
    },
  });

  return { ok: true, result, descriptors };
}
