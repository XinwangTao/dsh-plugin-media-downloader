// Canonical probe cases. Every capture / verification run must go through this
// list so the request budget stays explicit and auditable.
//
// Budget: 6 upstream requests total, sequential, MIN_GAP_MS enforced in
// lib/http.mjs. No case is retried automatically.

export const API_CASES = [
  {
    id: 'a_x_xdown',
    kind: 'positive',
    platform: 'x',
    host: 'xdown.app',
    url: 'https://x.com/0xKapri/status/2128999229636891005',
    out: 'fixtures/raw/a_x_xdown.json',
    note: 'sample A — 5 renditions + cover, 676p measured at 1,638,847 bytes',
  },
  {
    id: 'b_douyin_tikvideo',
    kind: 'positive',
    platform: 'douyin',
    host: 'tikvideo.app',
    url: 'https://v.douyin.com/wbFtQ58c5NI/',
    out: 'fixtures/raw/b_douyin_tikvideo.json',
    note: 'sample B — 4 anchors / 3 distinct assets, all three downloaded + ffprobe ok',
  },
  {
    id: 'neg_invalid_xdown',
    kind: 'negative',
    expect: 'INVALID_URL',
    host: 'xdown.app',
    url: 'this is not a url',
    out: 'fixtures/raw/neg_invalid_xdown.json',
    note: 'non-URL text -> statusCode 326',
  },
  {
    id: 'neg_notfound_xdown',
    kind: 'negative',
    expect: 'NOT_FOUND',
    host: 'xdown.app',
    url: 'https://x.com/0xKapri/status/1000000000000000000',
    out: 'fixtures/raw/neg_notfound_xdown.json',
    note: 'well-formed but non-existent status id -> statusCode 404 "Maybe the video is private or blocked"',
  },
  {
    id: 'neg_api_unreachable',
    kind: 'negative',
    expect: 'NETWORK_UNREACHABLE',
    host: 'xdown.app.invalid',
    url: 'https://x.com/0xKapri/status/2128999229636891005',
    out: 'fixtures/raw/neg_api_unreachable.json',
    note: 'provider host does not resolve -> the chain must fall through, not throw',
  },
];

// Direct-fetch cases (P2/P3 path): these hit the target site, not the provider
// API, and exist to prove the reachability asymmetry recorded in CONTRACT.md.
export const DIRECT_CASES = [
  {
    id: 'neg_unreachable_douyin_direct',
    kind: 'negative',
    expect: 'NETWORK_UNREACHABLE',
    url: 'https://v.douyin.com/wbFtQ58c5NI/',
    timeoutMs: 8000,
    out: 'fixtures/raw/neg_unreachable_douyin_direct.json',
    note: 'v.douyin.com is not reachable from this host; P2/P3 unavailable here',
  },
  {
    id: 'neg_unreachable_bogus_tld',
    kind: 'negative',
    expect: 'NETWORK_UNREACHABLE',
    url: 'https://v.douyin.invalid/abc',
    timeoutMs: 8000,
    out: 'fixtures/raw/neg_unreachable_bogus_tld.json',
    note: 'DNS never resolves -> fails fast, no upstream load',
  },
];
