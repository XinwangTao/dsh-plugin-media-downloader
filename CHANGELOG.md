# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] — 2026-12-14

Multi-resource posts: an asset list is now described as *resources* and *slots*,
so a gallery stops being rendered as "the first image only".

### Added

- **`group` on every asset** (`CONTRACT.md` §5.4.1): same `group` = alternative
  renditions of one thing, different `group` = independent resources. Assigned
  where the assets are produced — the provider loop already knows which list an
  entry came from — and never inferred from URL similarity. Url-based grouping
  was measured to split a single Douyin post into three, because its three
  assets share no id (`v5-dy-…zjcdn.com` path hash vs
  `aweme.snssdk.com?video_id=…` vs `lf9-music-east.douyinstatic.com/…mp3`).
- **`role` on every asset** (`CONTRACT.md` §5.4.2): `"cover"` marks a thumbnail
  slot, `"main"` marks content. A cover requires **two** conditions, not one:
  the asset's source equals the result's `cover` *and* its group contains a
  non-picture subject. The second condition exists because a pure gallery has no
  video thumbnail, so its `cover` is simply its first photo — marking that photo
  a cover removed it from the download list, which is a regression *worse* than
  the bug ("only the first image downloads") it was meant to fix.
- **Real gallery corpus**: `fixtures/positive/f_xgallery.real.json` and its
  replay snapshot, derived from a captured two-photo post, plus
  `d_gallery.synthetic.json` (four images) and `e_mixed.synthetic.json` (video
  renditions + cover + three images) for shapes the real capture does not cover.
- **`probe` tooling is now shippable**: `capture.mjs` (record a live response),
  `cases.mjs`, `crosscheck.mjs`, `selftest.mjs`, `media.mjs`,
  `measure-fixtures.mjs` and `lib/input-mutants.mjs`, with `validate.mjs`
  growing replay-outcome, no-host-boundary, declare-outcome, replay-only-marker
  and asset-grouping check classes (**327 checks**).

### Fixed

- **A gallery now offers every photo.** The UI previously expressed selection as
  one label, so a post with N independent resources could only ever download the
  first. Selection is a set, and every `group` contributes one default pick.
- **`ext` was hardcoded to `jpg`** for scraped gallery images, which mislabels
  the `.webp` files Douyin actually serves; it is now derived from the URL with
  a fallback.
- **A cover no longer appears as a "rendition".** It was listed next to the real
  qualities, so a one-video post looked like it had six downloadable things.
- **P2 error text is preserved**: a stale-326 answer from P1 can no longer erase
  a real yt-dlp failure on a host P1 does not cover.
- **`exec` timeout actually kills the child process.** `killQuietly` had zero
  call sites: the timeout path marked the child dead and left it running.

### Compatibility

`group` and `role` both have defaults (`0` / `"main"`) and are **omitted from
serialised output when they hold the default**, so every single-resource result
is byte-identical to 1.0.0. `schema_version` is unchanged; both keys are
optional in `resolve-result.schema.json`.

## [1.0.0] — 2026-12-09

First public release: the DSH plugin `media_download` plus the contract layer,
fixtures and offline test suites it is verified against.

### Added

- **One tool, one transaction.** `media_download` resolves a public short-video
  link and downloads it: input normalisation → provider chain → transfer →
  verification → landing. The signed media URL is used immediately and never
  cached; only metadata is reusable.
- **Provider chain** (first success wins, with per-platform ordering):
  1. site API (`xdown.app` / `tikvideo.app` `POST /api/ajaxSearch`) — 326
     "unsupported platform" is structural, not a prose match;
  2. local `yt-dlp` (any site it supports, separate video+audio streams merged
     through `ffmpeg`);
  3. native page scrape (Douyin `_ROUTER_DATA`, TikTok
     `__UNIVERSAL_DATA_FOR_REHYDRATION__`).
- **Download engine**: `Range` resume, redirect following (max 5), exponential
  backoff (≤3 attempts, single concurrency, ≥1 s politeness gap), streaming
  writes with no full-file buffering, `Content-Length` cross-check against bytes
  actually received, 2 GiB default ceiling, magic-number verification
  (MP4 `ftyp` / MP3 `ID3` / JPEG `FFD8`), `ffprobe` container measurement, and
  atomic `.part` → final rename.
- **Cancellation**: an `AbortSignal` stops the transfer, removes the `.part` and
  leaves no background writer; an already-aborted signal spends zero requests.
- **SSRF gate**: requests are refused for loopback, RFC 1918, CGNAT, link-local,
  cloud-metadata and single-label hosts, with a terminal `INVALID_URL` mapped
  before any provider is contacted.
- **Input normalisation** per `CONTRACT.md` §11: extracts the first `http(s)` URL
  from a pasted share-sheet blob using a printable-ASCII whitelist (not `\s`,
  which differs between JS and Kotlin), single-layer URL-context entity decoding
  (`&amp;` decodes, `&copy;` is left alone), and sentence-trailing punctuation
  stripping.
- **Errors are values**: the seven-code `resolve-error/v1` envelope
  (`INVALID_URL`, `NOT_FOUND`, `PRIVATE`, `NETWORK_UNREACHABLE`, `RATE_LIMITED`,
  `EXTRACTION_FAILED`, `URL_EXPIRED`) with `retryable` defined as "re-running the
  whole transaction may succeed", plus `failure_stage`, `hint` and `details`.
- **Contract layer**: `contracts/CONTRACT.md`, `resolve-result.schema.json`,
  `resolve-error.schema.json`, a 39-case input corpus under `fixtures/input/`
  with `provenance` on every case, positive/negative resolve fixtures, and the
  replay snapshots they are derived from.
- **Offline verification**: `pnpm test` (vitest units + the engine/hardening/load
  suites, all network-free) and `pnpm crosscheck`
  (`tools/crosscheck-input.mjs`, contract corpus × shipped extractor, with
  distinct exit codes for divergence (1) and vendoring/layout errors (2)).
- **CLI** `media-dl` and a `--replay <snapshot>` mode so a failure can be
  reproduced without spending a request.
- **Examples**: `node examples/offline-resolve.mjs` shows the whole resolve step
  from committed snapshots, with no network access.

### Security

- Fixtures are sanitised before publication: captured JWTs keep their three-part
  structure and claims but carry a placeholder signature and a non-`eyJ` prefix,
  so no usable signed URL is published; media bytes are not distributed;
  `tests/sanitisation.test.mjs` and the CI secret scan enforce this.

### Known limitations

- A trailing `)` in a URL is stripped as sentence punctuation
  (`…/Foo_(bar)` becomes `…/Foo_(bar`). Deliberate: it is the one rule that
  cannot drift between implementations (see `CONTRACT.md` §11.3).
- P2 (`yt-dlp`) and P3 (page scrape) depend on network reachability; where the
  platform CDN is blocked, a third-party gateway is the only path.
- The SSRF gate checks the URL's host literal only; it does not resolve DNS.
- Renditions whose video and audio arrive as separate streams require `yt-dlp`
  plus `ffmpeg`; the transfer engine alone reports `P2_REQUIRES_FFMPEG` rather
  than silently delivering a video-only file.
