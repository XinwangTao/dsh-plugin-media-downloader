# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.3] — 2026-12-15

Correction: v1.1.1 and v1.1.2 said the root cause was a disabled client flag.
Measured against a socket-level server, that was wrong.

### Corrected in CONTRACT §3.3.1

`retryOnConnectionFailure` is named for what it does — it covers a connection that
dies before it can be used. It does **not** cover the shape this project actually
hit:

| Situation | Retried by the flag? |
|---|---|
| Pooled socket the peer already closed, detected before use | yes |
| Route / proxy selection failure, transient connect failure | yes |
| **Request written, peer accepts and never sends a byte** | **no** |
| **Request written, peer closes before responding** | **no** |

The last two are what the device saw: `elapsed_ms = 30022` with
`hint = SocketTimeoutException` — a read timeout, not an instant EOF. No client
flag turns that into a retry.

**So the fix was never the flag.** The resolve path recovered because
`P1RetryPolicy` issues a second *request*. The download path had no request-level
retry at all, which is why one post's mp4 finished while its 471 KB mp3 failed: it
picked the silent connection and never got another chance.

### Added to the contract

Three review checks, all of them paying for the same mistake:

- **Ask every call site whether there is a second call.** "The client retries
  automatically" is an unverified assumption, not evidence.
- **Verify by behaviour, not by a flag.** Construct a server that accepts and never
  answers, then check a second request appears. Asserting `flag == true` cannot
  detect the regression: forcing the retry count from 2 to 1 here left the
  flag-only tests green.
- **Retry the request, not the connection.** A second request always gets a fresh
  connection; a second connection attempt only happens when the first was judged
  broken.

Non-retryable failures must be excluded at the request level: a broken redirect
chain (the next attempt gets the same dead Location) and terminal error codes (the
link itself is the problem).

Documentation only; no behaviour changes in this package.

## [1.1.2] — 2026-12-15

Documentation only: the pool-pollution pitfall is not confined to one client.

### Changed

- CONTRACT §3.3.1 now records that the same `retryOnConnectionFailure(false)`
  defect can exist **independently in every HTTP client**, with the second
  occurrence measured on device: resolving was fixed while *downloading* stayed
  broken, because the downloader builds its own client. Symptom, from one douyin
  post downloading two resources through a shared pool:

  ```
  mp4  720x1280  2.4 MB  → completed
  mp3  纯音频     471 KB  → failed: 网络不可达 (timeout)
  ```

  A 471 KB file timing out is not bandwidth. Both downloads shared one pool: the
  first took a fresh socket, the second reused one the peer had already closed and
  waited out the full 30 s read timeout.

### Added

- Four review checks for this class of bug: audit every client instance
  separately; treat "some succeed, some time out" within one batch as a
  shared-pool signal rather than a dead network; a small file that times out
  points at the connection, not the size; and the transport-level retry cannot
  duplicate bytes into the file being written, so there is no safety argument for
  leaving it off.

## [1.1.1] — 2026-12-15

The contract already promised two retries. Neither was implemented, and a
rate-limited response was being reported as a bug in extraction. A douyin link
that failed with "network unreachable" was the visible symptom.

### Fixed

- **`HTTP 429` is `RATE_LIMITED` again** (CONTRACT §3.2). A non-JSON body was
  classified before the transport status was consulted, so it became a flat
  `EXTRACTION_FAILED`. That is precisely the shape a rate limit arrives in —
  nginx answers with an HTML page (`<h1>429 Too Many Requests</h1>`) — measured
  at 2 of 5 back-to-back requests to `tikvideo.app`. The status is now
  authoritative when the body is unusable, which also restores the terminal
  mappings the flat code could never produce (403 → `PRIVATE`, 404 → `NOT_FOUND`).
- **P1 retries `NETWORK_UNREACHABLE` / `RATE_LIMITED` once before escalating**
  (CONTRACT §3.3.1). The matrix said "back off and retry, **or** move to the next
  provider"; only the second half existed. On the douyin chain the next provider
  is yt-dlp or the native scraper, both of which fail on these networks, so
  escalating alone was not a remedy at all.
- **A failed chain is swept once more** (CONTRACT §3.3.2). The matrix's
  "全链失败则重试一次" had the same fate: written down, never implemented.
  Scoped to the two codes the matrix actually promises (`EXTRACTION_FAILED`,
  `URL_EXPIRED`) and to chains where a provider really tried — a chain that only
  produced skips would reproduce the same skips for the same cost.

### Notes

- Backoff is `MIN_GAP_MS` (1100 ms), not a new number: §7 already forbids two
  requests closer together, so a smaller value would contradict the rate limit
  while measuring the same thing. `RATE_LIMITED` waits 3000 ms.
- The per-attempt retry must be *explicit* on the Node side: `probe()` spawns a
  fresh interpreter per attempt, so the module-level throttle in
  `tools/probe/lib/http.mjs` cannot see the previous attempt and resets to zero.
- Retries are auditable: every attempt stays in `attempts[]`, with
  `details.chain_attempts` and a `chain attempt 2` note prefix when a second
  sweep ran. A run that never retried is byte-identical to before.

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
