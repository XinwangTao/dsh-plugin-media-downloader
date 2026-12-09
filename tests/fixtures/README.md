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
