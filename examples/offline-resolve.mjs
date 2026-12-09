#!/usr/bin/env node
// A complete resolve transaction with **no network access at all**.
//
//   node examples/offline-resolve.mjs
//   node examples/offline-resolve.mjs --json
//
// It shows the three things a caller actually does:
//
//   1. take whatever the user pasted (a share sheet blob, not a bare URL) and
//      extract the link;
//   2. resolve it into the contract's ResolveResult — here replayed from a
//      committed provider snapshot instead of a live request, so the example is
//      deterministic and spends no request;
//   3. read the result: per-rendition quality, expiry, and the warning list.
//
// The live version is the same call without `replayFile`; see README.md.

import { describeInput, extractFirstUrl } from '../src/input.mjs';
import { detectPlatform } from '../tools/probe/lib/derive.mjs';
import { resolveChain } from '../src/chain.mjs';

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');

// The real user path: people paste the whole share text, not the URL.
const shareText =
  '5.89 复制打开抖音，看看【The wang的作品】大肥鱼AI助力，一张图就能画PCB✨ 我用大肥鱼A... https://v.douyin.com/wbFtQ58c5NI/ :6pm 05/26 Q@K.Ji kcN:/';

const extracted = describeInput(extractFirstUrl(shareText));
const extractedPlatform = detectPlatform(extracted.extracted_url);

// Replay snapshot: a captured xdown.app /api/ajaxSearch response for this post.
// It carries 5 renditions + a cover, so the output exercises selection, labels,
// derived quality and the expiry rule without touching the network.
const { ok, result, error } = await resolveChain({
  url: 'https://x.com/0xKapri/status/2128999229636891005',
  replayFile: 'fixtures/raw/a_x_xdown.json',
});

if (!ok) {
  console.error(`resolve failed: ${error?.error?.code ?? 'UNKNOWN'} ${error?.error?.message ?? ''}`);
  process.exit(2);
}

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

console.log('input normalisation');
console.log(`  raw              ${extracted.input_raw.slice(0, 48)}…`);
console.log(`  extracted_url    ${extracted.extracted_url}`);
console.log(`  platform         ${extractedPlatform}  (how it was found: ${extracted.extraction})`);
console.log('');
console.log(`resolve (offline replay: fixtures/raw/a_x_xdown.json)`);
console.log(`  source_url       ${result.source_url}`);
console.log(`  platform / id    ${result.platform} / ${result.id}`);
console.log(`  title            ${String(result.title ?? '').slice(0, 60)}…`);
console.log(`  expires_at       ${result.expires_at}  (ttl ${result.ttl_s}s — use it now, never cache it)`);
console.log('');
console.log('renditions (quality is the SHORT side; labels are display-only)');
for (const asset of result.assets) {
  const size = asset.bytes == null ? 'unknown' : `${asset.bytes} B`;
  console.log(
    `  ${String(asset.quality ?? '-').padStart(4)}p  ${asset.ext.padEnd(4)} ${size.padStart(10)}  ${asset.quality_source.padEnd(16)}  ${asset.label}`,
  );
}
if (result.warnings?.length) {
  console.log('');
  console.log('warnings');
  for (const warning of result.warnings) console.log(`  ${warning.code}: ${warning.message}`);
}
console.log('');
console.log('to download for real, drop `replayFile` (see README) or run:');
console.log("  node bin/media-dl.mjs '<paste the share text here>' --quality best");
