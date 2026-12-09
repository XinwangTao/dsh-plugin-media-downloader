# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
