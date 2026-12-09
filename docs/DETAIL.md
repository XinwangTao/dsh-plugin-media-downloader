# Media downloader

Resolve a public short-video link and land the media file in one transaction.

## What the tool does

`media_download` takes a link, resolves it, downloads the signed media URL
immediately, verifies the bytes and renames them into place. It returns the full
`ResolveResult` (`resolve-result/v1`), the landed path, magic-number evidence and
container probe data.

```
url ──▶ ① resolve ──▶ ② assertFresh ──▶ ③ transfer ──▶ ④ verify ──▶ ⑤ land
         P1 site API     exp ≈ now+1h     Range/resume    magic + ffprobe   .part → rename
         P2 yt-dlp
         P3 page scrape
```

## Parameters

| Parameter | Meaning |
|---|---|
| `url` (required) | `x.com` / `twitter.com` / `douyin.com` / `v.douyin.com` / `tiktok.com` link |
| `quality` | omit for the best rendition; a number or `<n>p` picks the contract quality (frame **short side**); `audio` picks mp3/m4a |
| `outDir` | landing directory, default `<workspace>/dl`; files go to `<outDir>/<platform>/<id>_<quality>.<ext>` |
| `force` | transfer again even when the target exists (default: reuse the verified file, zero requests) |

`quality` follows the contract, not the upstream label: the X label `(676p)` is
a 480×676 frame, i.e. quality **480**. Passing `676` still finds that asset by
its label hint, and `selection.note` says so — labels are never trusted as
measurements.

## Provider chain

The order depends on the host, not on a fixed list:

| Host | Order |
|---|---|
| `x.com` / `douyin.com` / `tiktok.com` | site API → yt-dlp → page scrape |
| anything else | **yt-dlp first** → site API (last resort) → page scrape |

The site APIs answer 326 ("this link belongs to Twitter, use xdown.app") for
every host they do not cover, and that maps to a terminal `INVALID_URL`. Asking
them first for a YouTube link would spend a request and produce a verdict about
the wrong thing — the same trap that once let a sibling site's 326 erase a real
`NOT_FOUND`.

`platform` stays `x | douyin | tiktok | unknown`: adding an "other" member would
break the Kotlin reader, so "other" is a chain concept only and a YouTube result
carries `platform: "unknown"` (legal per the contract).

| Stage | Implementation | This host |
|---|---|---|
| P1 | shared `tools/probe/resolve.mjs` (xdown → tikvideo `api/ajaxSearch`) | works |
| P2 | `python -m yt_dlp -J`, plus `-f bv*+ba/b --merge-output-format mp4` when the best rendition is separate video+audio | declared; unreachable for x/douyin here, first choice elsewhere |
| P3 | Douyin `_ROUTER_DATA` / TikTok `__UNIVERSAL_DATA_FOR_REHYDRATION__` | declared, unreachable |

Escalation follows `contracts/CONTRACT.md` §3.4: `INVALID_URL`, `NOT_FOUND`,
`PRIVATE` are terminal and stop the chain — a later provider's 326 never
overwrites the real reason. Providers that were not attempted are recorded as
`skipped`, with the reason.

### yt-dlp error semantics

| outcome | recorded as | contract code |
|---|---|---|
| interpreter missing | `skipped` | — |
| timeout | `error` | `NETWORK_UNREACHABLE` |
| `Unsupported URL` / no extractor | `skipped` | — |
| private / login wall | `error` | `PRIVATE` |
| unavailable / 404 | `error` | `NOT_FOUND` |
| other non-zero exit | `error` | `EXTRACTION_FAILED` |

A merged product is magic-checked and ffprobe'd before landing, because
`--merge-output-format mp4` is a request rather than a guarantee. `ffmpeg` is
located through configuration or `PATH`, never a hard-coded path. `--cookies`
takes a path only: the jar's contents are never read, logged or returned.

## Guarantees, and the failure each one prevents

- **Freshness gate before the first byte.** A cached signed URL is a guaranteed
  failure one hour later; `403`/`410` is answered with exactly one re-resolve,
  never a retry of the dead URL.
- **No URL caching.** Only content metadata (`bytes`, `sha256`, `measures`) is
  durable; URLs live for the length of one call.
- **Range resume** through `<file>.part`, so a dropped connection at 90% does not
  restart a multi-megabyte transfer.
- **Manual redirects, at most 5**, so the hop count is provable instead of hidden
  inside the HTTP client.
- **Backoff, at most 3 attempts**, and always single-concurrency.
- **Magic-number verification** (`ftyp` for MP4, `ID3`/frame sync for MP3,
  `FFD8FF` for JPEG, EBML for WebM). HTTP 200 with a non-zero body is not proof:
  the gateways answer errors with HTML.
- **`.part` + atomic rename**, so a half-written file never looks finished.
- **Filename whitelisting** from the shared probe layer: upstream names carry
  `[]`, `&nbsp;` and `../`.

## Failures are values

The tool never throws for a domain failure. It returns the contract's
`ResolveError` envelope, so `error.code` and `error.retryable` can be acted on:

| code | retryable | what to do |
|---|---|---|
| `INVALID_URL`, `NOT_FOUND`, `PRIVATE` | no | the link is the problem |
| `NETWORK_UNREACHABLE`, `RATE_LIMITED`, `EXTRACTION_FAILED` | yes | retry later; the chain already tried every provider |
| `URL_EXPIRED` | yes | re-resolve; the tool already does this once automatically |

## Limits

- One asset per call. A post with several renditions is resolved once and the
  best (or requested) rendition is downloaded.
- HLS/DASH segmented manifests are not stitched; yt-dlp renditions that are
  segment lists are recorded as skipped instead of faked.
- `ffprobe` is optional: without it the file still lands, `playable` is `null`,
  and `download.ffprobe_error` says why.
- No login, no cookies, no DRM, no bulk scraping. Public content only.
