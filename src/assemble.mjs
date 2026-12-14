// Result assembly for the providers the shared probe layer does NOT implement
// (P2 yt-dlp, P3 native scrape).
//
// The probe owns assembly for P1 and is imported verbatim for it. P2/P3 have no
// reference implementation to import, so their output is shaped here — but the
// rules are copied from CONTRACT.md, not invented:
//   * dedupe by exact source_url, merge the swallowed labels (§5.1)
//   * expires_at = earliest asset expiry, ttl_s = min ttl (§2.1)
//   * quality is only ever measured/derived/unknown, never read off a label (§4.1)
//   * every schema-required asset field is present, even when null (§2.2)
// Anything this file gets wrong shows up as a schema failure in the test suite,
// which validates P2/P3 output against contracts/resolve-result.schema.json with
// the same validator the P1 gate uses.

import crypto from 'node:crypto';
import { loadProbeLib } from './paths.mjs';

/** @typedef {import('./types.mjs').Asset} Asset */
/** @typedef {import('./types.mjs').Attempt} Attempt */
/** @typedef {import('./types.mjs').ResolveResult} ResolveResult */
/** @typedef {import('./types.mjs').Warning} Warning */
/** @typedef {import('./types.mjs').QualitySource} QualitySource */
/** @typedef {import('./types.mjs').Platform} Platform */

const VIDEO_EXTS = new Set(['mp4', 'webm']);

// ---- §5.4 resource boundaries ------------------------------------------------
//
// `group` answers "how many separate things will the user think this is"; `role`
// answers "where does it sit in the UI". They are orthogonal: a cover shares its
// resource's group and is not a resource of its own (CONTRACT §5.4.2).
//
// Both fields have defaults (`0` / `"main"`), so a single-resource result does not
// write them at all — that keeps every existing fixture and serialised result
// byte-identical.

/** §5.4.2: the picture family. Only these can ever be a preview slot. */
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);
/** §5.4.2: "non-picture subject" — the precondition for a cover to exist at all. */
const NON_PICTURE_EXTS = new Set(['mp4', 'webm', 'm4a', 'mp3']);

/**
 * A provider-side rendition descriptor, before it becomes a contract Asset.
 * Extra keys (`quality_from`, `id`, `delivery`, `_origin`, `_matchesCover`, …)
 * are consumed here and not copied into the asset.
 *
 * @typedef {object} AssetInput
 * @property {string} url
 * @property {string|undefined} [source_url]
 * @property {string|undefined} [ext]
 * @property {number|null|undefined} [quality]
 * @property {QualitySource|undefined} [quality_source]
 * @property {string|null|undefined} [quality_from]
 * @property {string|undefined} [label]
 * @property {string[]|undefined} [labels]
 * @property {string|null|undefined} [filename]
 * @property {string|null|undefined} [id]
 * @property {Record<string,string>|undefined} [headers]
 * @property {string|undefined} [user_agent]
 * @property {'direct'|'gateway'|undefined} [via]
 * @property {import('./types.mjs').Delivery|undefined} [delivery]
 * @property {string|null|undefined} [expires_at]
 * @property {number|null|undefined} [ttl_s]
 * @property {number|null|undefined} [bytes]
 * @property {string|null|undefined} [gateway_url]
 * @property {boolean|undefined} [is_hd_hint]
 * @property {number|null|undefined} [label_quality_hint]
 * @property {number|undefined} [group]  CONTRACT 5.4 resource boundary; omit for the default 0
 * @property {'main'|'cover'|undefined} [role]  CONTRACT 5.4.2 UI slot; omit for "main"
 * @property {'rendition'|'photo'|'audio'|undefined} [_origin] provider-side
 *   provenance: WHICH loop produced this descriptor. The §5.4 post-pass groups on
 *   this rather than on URL similarity — "同一份资源的档位" is a fact the producing
 *   loop already knows, and inferring it back from URLs is what §5.4.1 measured to
 *   fail (three unrelated id encodings for one Douyin post).
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
function hash8(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

/**
 * Fallback filename when the provider exposes none: never a synthetic `id`.
 *
 * @param {{id?: string|null, quality?: number|null, ext: string}} input
 * @returns {string}
 */
function fallbackFilename({ id, quality, ext }) {
  const stem = id ? String(id) : `media_${hash8(quality ?? ext)}`;
  const tag = quality != null ? `${quality}p` : 'raw';
  return `${stem}_${tag}.${ext}`;
}

/**
 * Normalise one provider rendition into a schema-complete Asset.
 * `sanitizeFilename` comes from the shared probe lib so both shells agree on
 * what a safe name is (§4.2).
 *
 * @param {AssetInput} input
 * @returns {Promise<Asset>}
 */
export async function buildAsset(input) {
  const { sanitizeFilename } = await loadProbeLib('lib/entities.mjs');
  const { CHROME_UA } = await loadProbeLib('lib/http.mjs');
  const label = String(input.label ?? '').trim() || 'media';
  const labels = Array.isArray(input.labels) && input.labels.length ? [...new Set(input.labels.map(String))] : [label];
  if (labels[0] !== label) labels.unshift(label);

  const ext = String(input.ext ?? '').toLowerCase();
  const filename = input.filename ? String(input.filename) : null;
  const suggested = sanitizeFilename(filename ?? fallbackFilename({ id: input.id ?? null, quality: input.quality ?? null, ext }), {
    maxLen: 120,
    fallback: 'media',
  });

  return {
    quality: input.quality ?? null,
    // Explicit, never inferred. A provider that knows why it has a size says so;
    // guessing `derived-url` here would silently claim evidence we do not have
    // (CONTRACT §4.1: "降级使用判失败").
    quality_source: input.quality_source ?? (input.quality == null ? 'unknown' : 'provider-metadata'),
    label,
    labels,
    ext,
    bytes: input.bytes ?? null,
    url: String(input.url),
    source_url: String(input.source_url ?? input.url),
    gateway_url: input.gateway_url ?? null,
    via: input.via ?? 'direct',
    // How the bytes are obtained: a plain GET of `url`, or a yt-dlp + ffmpeg mux
    // whose output exists at no URL at all. Extra field (the contract allows
    // them); the schema-required fields are all present either way.
    delivery: input.delivery ?? 'http',
    filename,
    suggested_filename: suggested,
    headers: { 'User-Agent': input.user_agent ?? CHROME_UA, ...(input.headers ?? {}) },
    is_hd_hint: Boolean(input.is_hd_hint),
    label_quality_hint: input.label_quality_hint ?? null,
    expires_at: input.expires_at ?? null,
    ttl_s: input.ttl_s ?? null,
    measures: null,
    verified: null,
    // §5.4: written only when the provider supplied a non-default value. The
    // defaults (`0` / `"main"`) are omitted on purpose — writing them everywhere
    // would churn every existing fixture and bury the real change in noise.
    ...(input.group !== undefined ? { group: input.group } : {}),
    ...(input.role !== undefined ? { role: input.role } : {}),
  };
}

/**
 * Assign §5.4 `group` and §5.4.2 `role` across a completed asset list.
 *
 * Two passes, because `role`'s precondition is a fact about the WHOLE result:
 * a cover only exists when the result has a non-picture subject. In a pure
 * gallery there is no video thumbnail, so the page's first `<img>` — which is
 * what `cover` holds — **is the first content picture**. Deciding `role` inside
 * the loop would move that picture out of the download list and hand the user
 * one image instead of two (measured on `x.com/.../photo/2`).
 *
 * Grouping uses the provenance the provider loop recorded, never URL similarity:
 * §5.4.1 measured that one Douyin post encodes its three assets in three
 * unrelated ways, so URL-based grouping splits a single resource into three.
 *
 * Mutates the assets in place and returns them.
 *
 * @param {Asset[]} assets
 * @param {{cover?: string|null, origins?: Map<Asset, string>}} [context]
 * @returns {Asset[]}
 */
export function assignGroupsAndRoles(assets, context = {}) {
  const cover = typeof context.cover === 'string' && context.cover ? context.cover : null;
  const origins = context.origins ?? new Map();
  const hasNonPicture = assets.some((asset) => NON_PICTURE_EXTS.has(String(asset.ext).toLowerCase()));

  // Group 0 is the main resource and is the schema default, so numbering starts
  // at 1 whenever a subject exists; a gallery without one numbers from 0.
  let nextGroup = hasNonPicture ? 1 : 0;

  for (const asset of assets) {
    const origin = origins.get(asset);
    // §5.4.2: byte-identical to the cover field. Never a label comparison.
    const matchesCover = Boolean(cover) && asset.source_url === cover;
    const isPicture = IMAGE_EXTS.has(String(asset.ext).toLowerCase());

    // §5.4.2: a cover needs BOTH a byte-identical source_url and a non-picture
    // subject. It keeps the main resource's group (0, the default) — a cover is
    // not a separate thing the user downloads, it is a slot in the UI.
    if (hasNonPicture && isPicture && matchesCover) {
      asset.role = 'cover';
      continue;
    }

    // Pure gallery: every picture is independent content, including the one that
    // happens to sit at the cover URL.
    if (!hasNonPicture) {
      if (origin === 'photo' || isPicture) asset.group = nextGroup++;
      continue;
    }

    // With a subject present, list elements are independent resources.
    if (origin === 'photo') {
      asset.group = nextGroup++;
      continue;
    }
    // Everything else — the video's renditions, and P2's `ba` audio track — is
    // mutually substitutable with the main resource ⇒ group 0, left implicit.
  }

  return renumber(assets);
}

/**
 * §5.4 requires group ids to be contiguous from 0. A cover keeps group 0 without
 * consuming a number, so a naive counter can skip (e.g. 0,0,2). Renumber the
 * distinct ids in first-seen order and leave every default-0 asset unmarked.
 *
 * @param {Asset[]} assets
 * @returns {Asset[]}
 */
function renumber(assets) {
  /** @type {Map<number, number>} */
  const remap = new Map();
  let next = 0;
  for (const asset of assets) {
    const group = typeof asset.group === 'number' ? asset.group : 0;
    if (!remap.has(group)) remap.set(group, next++);
  }
  if (next <= 1) {
    // One resource: every group is the default 0, so nothing needs writing.
    for (const asset of assets) delete asset.group;
    return assets;
  }
  for (const asset of assets) {
    const mapped = /** @type {number} */ (remap.get(typeof asset.group === 'number' ? asset.group : 0));
    if (mapped === 0) delete asset.group;
    else asset.group = mapped;
  }
  return assets;
}

/**
 * @typedef {object} ParsedMeta
 * @property {string|null} [id]
 * @property {string|null} [title]
 * @property {string|null} [author]
 * @property {number|null} [duration_s]
 * @property {string|null} [cover]
 * @property {string} [resolved_at]
 * @property {Warning[]} [warnings]
 * @property {object} [stats]
 */

/**
 * Assemble a full ResolveResult from provider-declared renditions.
 *
 * @param {object} input
 * @param {string} input.sourceUrl
 * @param {Platform} input.platform
 * @param {string} input.provider
 * @param {AssetInput[]} input.assets  raw rendition descriptors (see buildAsset)
 * @param {Attempt[]} input.attempts   provider_chain so far
 * @param {ParsedMeta} [input.parsed]  {title, author, duration_s, cover, id, warnings, stats}
 * @param {object} [input.parsed]   {title, author, duration_s, cover, id, warnings, stats}
 */
export async function assembleResult(input) {
  const { sourceUrl, platform, provider, assets, attempts } = input;
  /** @type {ParsedMeta} */
  const parsed = input.parsed ?? {};
  const { detectPlatform, idFromUrl, idFromAssets } = await loadProbeLib('lib/derive.mjs');
  const warnings = [...(parsed.warnings ?? [])];

  /** @type {Asset[]} */
  const built = [];
  /** @type {Map<string, Asset>} */
  const bySource = new Map();
  /** @type {Map<Asset, string>} */
  const origins = new Map();
  /** @type {Set<string>} */
  const declaredOnly = new Set();
  let deduped = 0;
  for (const descriptor of assets) {
    const asset = await buildAsset(descriptor);
    const key = asset.source_url;
    const existing = bySource.get(key);
    if (existing) {
      deduped += 1;
      for (const label of asset.labels) if (!existing.labels.includes(label)) existing.labels.push(label);
      continue;
    }
    if (descriptor.quality_from === 'provider-metadata') declaredOnly.add(key);
    if (descriptor._origin !== undefined) origins.set(asset, descriptor._origin);
    bySource.set(key, asset);
    built.push(asset);
  }

  if (deduped > 0) {
    warnings.push({
      code: 'ASSET_DEDUPED',
      message: `${deduped} rendition(s) collapsed onto an already-seen source_url; dedupe is exact-string, per CONTRACT §5.1`,
    });
  }

  // ---- §5.4 resource boundaries ---------------------------------------------
  //
  // `parsed.cover` is the authoritative cover value, so the byte-equality test
  // lives here: one implementation, so "identical to the cover field" cannot
  // drift between providers. Providers still declare WHERE each asset came from
  // (`_origin`, set at their production point); nothing is inferred afterwards.
  assignGroupsAndRoles(built, { cover: parsed.cover ?? null, origins });

  for (const asset of built) {
    if (VIDEO_EXTS.has(asset.ext) && asset.quality == null) {
      warnings.push({
        code: 'QUALITY_UNKNOWN',
        message: `asset "${asset.label}" has no measured resolution and no WxH evidence; quality is null by contract`,
        asset_label: asset.label,
      });
    }
    if (asset.quality != null && declaredOnly.has(asset.source_url)) {
      warnings.push({
        code: 'QUALITY_FROM_PROVIDER_METADATA',
        message: `quality ${asset.quality} comes from the provider's declared frame geometry, not a container probe and not the URL path — see CONTRACT §4.1`,
        asset_label: asset.label,
      });
    }
  }

  const expiries = built
    .map((a) => a.expires_at)
    .filter((value) => typeof value === 'string')
    .sort();
  const ttls = built
    .map((a) => a.ttl_s)
    .filter((value) => typeof value === 'number' && Number.isFinite(value))
    .map((value) => /** @type {number} */ (value));
  const ttl = ttls.length ? Math.min(...ttls) : null;
  if (ttl != null && ttl <= 0) {
    warnings.push({ code: 'TTL_NON_POSITIVE', message: `token ttl=${ttl}s; result is already expired` });
  }

  const resolvedAt = parsed.resolved_at ?? new Date().toISOString();
  const derivedPlatform = platform && platform !== 'unknown' ? platform : detectPlatform(sourceUrl);

  return {
    schema_version: 'resolve-result/v1',
    ok: true,
    source_url: sourceUrl,
    platform: derivedPlatform,
    id: parsed.id ?? idFromUrl(sourceUrl, derivedPlatform) ?? idFromAssets(built),
    title: parsed.title ?? null,
    author: parsed.author ?? null,
    duration_s: parsed.duration_s ?? null,
    cover: parsed.cover ?? null,
    assets: built,
    provider,
    provider_chain: attempts,
    resolved_at: resolvedAt,
    expires_at: expiries.length ? expiries[0] : null,
    ttl_s: ttl,
    assets_stats: parsed.stats ?? { provider, renditions: assets.length, distinct: built.length, deduped },
    warnings,
  };
}

/**
 * Quality from a provider's declared frame size.
 *
 * CONTRACT §4.1 tier 3: the provider *says* it is this size. Distinct from
 * `derived-url` (which we read out of the URL ourselves) and therefore always
 * paired with the QUALITY_FROM_PROVIDER_METADATA warning. Short side, exactly
 * like every other quality in the contract.
 *
 * @param {unknown} width
 * @param {unknown} height
 * @returns {{quality: number|null, source: QualitySource}}
 */
export function qualityFromGeometry(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!(w > 0 && h > 0) || w > 16384 || h > 16384) return { quality: null, source: 'unknown' };
  // CONTRACT §4.1 tier 3: the provider *says* it is this size. Distinct from
  // `derived-url` (which we read out of the URL ourselves) and always paired with
  // the QUALITY_FROM_PROVIDER_METADATA warning.
  return { quality: Math.min(w, h), source: 'provider-metadata' };
}
