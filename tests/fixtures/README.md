# test/fixtures — shape-only inputs for P2/P3

Nothing here is upstream evidence, and none of it may be presented as such.

`contracts/` + `fixtures/` (owned by the contract task) hold the real captured
responses for P1. P2 (yt-dlp) and P3 (native page scrape) are *unreachable from
this host* — CONTRACT.md §8 records the measurement — so there is no honest way
to capture their live output here. Instead these files reproduce the **shape**
the providers document, so the mapping code can be exercised for:

- asset construction and schema validity,
- the label-vs-measurement contradiction (the HD-labelled rendition is smaller),
- segmented-stream skipping,
- Referer propagation for a CDN that requires it.

They are deliberately small, hand-written and deterministic. If P2/P3 later
become reachable, replace these with recorded responses and keep the tests —
the inputs are the only thing that should change.

## `p1_326_*.json` — the §3.4.1 judgement

**Prefer `fixtures/raw/` whenever the shape exists there.** The shared corpus is
what `tools/probe/validate.mjs` gates (`declare-outcome`, `replay-outcome`,
`no-host-boundary`), so it is the copy that stays honest. Two hand-kept copies of
the same 326 shape drift; one shared file plus one gate does not.

Two plugin-local files were deleted for exactly that reason once prober promoted
the shapes into the shared corpus:

| was here | now read from |
|---|---|
| `p1_326_youtube_no_p.json` | `fixtures/raw/neg_unsupported_no_p.json` |
| `p1_326_own_host_malformed.json` | `fixtures/raw/neg_own_host_malformed_326.json` |

What remains is the one shape the shared corpus does **not** carry: the measured
"`p` present but wrong".

| file | host | provider | `p` | verdict |
|---|---|---|---|---|
| `p1_326_instagram_wrong_p.json` | `instagram.com/reel/…` | xdown | `"twitter"` (**wrong**) | `skipped` |

Grounded in measurement, not invention: `tools/probe/artifacts/baselines/statuscode-326-matrix.json`
records `instagram.com → xdown.app` and `→ tikvideo.app` both answering `326`
with `p: "twitter"` — a value that cannot be right, since the link is not a
Twitter link. CONTRACT §3.4.1 states the same fact in prose.

It is kept locally because it is the only *executable* record of that measurement;
if the contract owner later adds an `instagram` snapshot to `fixtures/raw/`, delete
this file and point the test at the shared one.

## `p3_douyin_gallery_page.html` — the §5.4 gallery branch

A **shape-only** Douyin gallery page (`_ROUTER_DATA` with `images[]` and an empty
`play_addr`), built by a serialiser rather than typed by hand so the braces are
balanced by construction. Not captured HTML.

It exists because the gallery branch had **no fixture at all**: `images[]` was
dead code in every test run, and that is how a hard-coded `ext: 'jpg'` survived
against a site that serves `.webp`. The page carries the two shapes CONTRACT
§5.4.2 turns on:

- four pictures with mixed extensions — `webp`, `webp`, `jpeg`, `jpg`
- `video.cover` pointing at the **first picture**, byte-identical

That second one is the whole point: a pure gallery has no video thumbnail, so the
page's first `<img>` is content. A rule of "same URL as cover ⇒ preview slot"
would hide picture #1 and hand the user one image instead of two.

**Provenance, stated plainly.** The cover-equals-picture-#1 shape is taken from
the *real* X gallery capture (`fixtures/positive/f_xgallery.real.json`), not from
a Douyin one. Douyin's own cover spelling is unverified — no real gallery capture
exists yet — so this file does not claim to know it. When one arrives, replace
this file with the capture and keep the tests; the inputs are the only thing that
should change.

The grouping/role rules themselves are pinned by `run-tests.mjs` against
`f_xgallery.real.json` (replayed through the real chain) and
`d_gallery.synthetic.json` (its 4-picture shape), as well as directly against
`assignGroupsAndRoles()`.

`expect_verdict` is the file's own claim, asserted by the test; it is not read by
production code.
