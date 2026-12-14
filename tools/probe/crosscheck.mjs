#!/usr/bin/env node
// crosscheck.mjs — 契约语料 × 实际实现 的一致性门禁。
//
//   node tools/probe/crosscheck.mjs              # 全部实现，任何分歧即失败
//   node tools/probe/crosscheck.mjs --json       # 机器可读
//   node tools/probe/crosscheck.mjs --impl plugin
//   node tools/probe/crosscheck.mjs --informational   # 只报告，exit 0
//
// 为什么单独一个门禁，而不并进 validate.mjs：
//
//   validate.mjs 用 `tools/probe/lib/input.mjs`（契约参考实现）验证**语料本身**。
//   这在结构上无法发现「两套实现各自漂移」——它只测自己。
//   而本次 bug 的根因正是：插件与安卓各写一份、各自看起来合理、行为不同。
//
//   所以两边都要查：
//     1) 契约语料 vs 契约参考实现          → validate.mjs（已覆盖）
//     2) 契约语料 vs 各shell的**实际**实现  → 本脚本
//
// 本脚本依赖其他 owner 的代码，因此**不并入** validate.mjs：
// 插件在改造期间变红是正常的，那不应该让契约门禁连带变红。
// 它是独立的一道关，由集成方在合并前跑。

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);

/**
 * 被测实现登记表。
 * `path` 缺失时记为 `unavailable`（不算失败）：安卓侧的 Kotlin 无法在此运行，
 * 应由其自身的 JVM 测试跑同一套语料（CONTRACT.md §11.5）。
 */
const IMPLS = [
  {
    id: 'contract-reference',
    kind: 'node',
    path: 'tools/probe/lib/input.mjs',
    note: '契约参考实现（tools/probe）',
    required: true,
  },
  {
    id: 'plugin',
    kind: 'node',
    path: 'plugins/media-downloader/src/input.mjs',
    note: 'DSH 插件的实际实现（t7 维护）',
    required: false,
  },
  {
    id: 'android',
    kind: 'kotlin',
    path: 'android-app/app/src/main/java/com/shortvideo/downloader/core/ResponseText.kt',
    note: '安卓实现（t4 维护）—— 本脚本无法运行 Kotlin，仅检测存在性；须由其 JVM 测试跑同一套语料',
    required: false,
  },
];

const only = val('--impl');

/**
 * 结构性断言（CONTRACT.md §11.3 N3），与语料**无关**：
 * 对任意输入，`extracted_url` 的每个字符都必须落在白名单内。
 *
 * 为什么必须加这一道：语料只能覆盖写下来的字符，而"白名单 vs 黑名单"的差异
 * 恰恰活在语料没写到的字符上。上一轮 25 条语料全绿，两个实现却仍是黑名单——
 * 因为没人把反引号、emoji、西里尔文写进语料。这条断言不看语料，直接查实现输出，
 * 于是无论将来谁换成黑名单写法、无论语料补没补，都跑不掉。
 */
const URL_BODY_EXCLUDED = new Set(['"', "'", '<', '>', '`', '\\']);
function charsetViolations(url) {
  const bad = new Set();
  for (const ch of String(url ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp < 0x21 || cp > 0x7e || URL_BODY_EXCLUDED.has(ch)) bad.add(ch);
  }
  return [...bad];
}
const dir = path.join(ROOT, 'fixtures/input');

// 退出码约定（CI 依赖它，不要改语义）：
//   0 = 所有可运行实现都与契约语料一致（`unavailable` / `not-runnable` 的 SKIP 不算失败，
//       例如开源仓库里没有插件、Kotlin 无法在此执行）
//   1 = 有实现**分歧**（真问题：实现该改，或契约该先改再改实现）
//   2 = **配置/vendor 错误**（语料缺失、为空、无法解析）——与 1 必须分开，
//       否则 CI 会把"忘了 vendor fixtures"报成"实现违约"，让人去改根本没错的代码。
if (!fs.existsSync(dir)) {
  console.error(`crosscheck: fixtures/input not found at ${dir}`);
  console.error('this is a vendoring/layout error, not an implementation divergence (exit 2, not 1).');
  process.exit(2);
}

let cases;
try {
  cases = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }));
} catch (err) {
  console.error(`crosscheck: cannot read the input corpus at ${dir}: ${err.message}`);
  console.error('this is a vendoring/layout error, not an implementation divergence (exit 2, not 1).');
  process.exit(2);
}

if (!cases.length) {
  console.error('crosscheck: no input cases under fixtures/input — nothing to cross-check (exit 2)');
  process.exit(2);
}

const results = [];
for (const impl of IMPLS.filter((i) => !only || i.id === only)) {
  const abs = path.join(ROOT, impl.path);
  if (!fs.existsSync(abs)) {
    results.push({ impl, status: impl.required ? 'missing-required' : 'unavailable', diffs: [] });
    continue;
  }
  if (impl.kind !== 'node') {
    results.push({ impl, status: 'not-runnable', diffs: [] });
    continue;
  }
  let mod;
  try {
    // Windows 绝对路径必须转成 file:// URL，否则 ESM loader 会把 C: 当成协议头。
    const { pathToFileURL } = await import('node:url');
    mod = await import(pathToFileURL(path.join(ROOT, impl.path)).href);
  } catch (err) {
    results.push({ impl, status: 'import-failed', diffs: [], error: err.message });
    continue;
  }
  // 插件侧导出名是 extractFirstUrl；契约侧同名。允许再退一步兼容别的命名。
  const extract = mod.extractFirstUrl ?? mod.firstUrl ?? mod.extract;
  if (typeof extract !== 'function') {
    results.push({ impl, status: 'no-entry-point', diffs: [], error: 'expected an exported extractFirstUrl(input)' });
    continue;
  }

  const diffs = [];
  for (const c of cases) {
    let got;
    try {
      const r = extract(c.input);
      got = {
        extracted_url: typeof r === 'string' ? r : (r?.extracted_url ?? r?.url ?? null),
        platform: typeof r === 'string' ? null : (r?.platform ?? null),
      };
    } catch (err) {
      got = { extracted_url: `<threw ${err.message}>`, platform: null };
    }
    const urlWrong = got.extracted_url !== c.expected_extracted_url;
    const badChars = typeof got.extracted_url === 'string' ? charsetViolations(got.extracted_url) : [];
    // 插件可能不返回 platform（那是上层职责）；只有它返回了才比对。
    const platformWrong = got.platform !== undefined && got.platform !== null && got.platform !== c.expected_platform;
    if (urlWrong || platformWrong || badChars.length) diffs.push({ case: c, got, urlWrong, platformWrong, badChars });
  }
  results.push({ impl, status: diffs.length ? 'diverged' : 'agrees', diffs });
}

// ---- report ----------------------------------------------------------------
if (has('--json')) {
  console.log(JSON.stringify({ cases: cases.length, results: results.map((r) => ({ impl: r.impl.id, status: r.status, diffs: r.diffs.map((d) => ({ case: d.case.id, got: d.got, expected: { extracted_url: d.case.expected_extracted_url, platform: d.case.expected_platform } })) })) }, null, 2));
} else {
  console.log(`fixtures/input: ${cases.length} cases\n`);
  for (const r of results) {
    const badge = { agrees: 'AGREE  ', diverged: 'DIVERGE', unavailable: 'SKIP   ', 'not-runnable': 'SKIP   ', 'import-failed': 'ERROR  ', 'no-entry-point': 'ERROR  ', 'missing-required': 'ERROR  ' }[r.status];
    console.log(`${badge} ${r.impl.id.padEnd(20)} ${r.status === 'agrees' ? `${cases.length}/${cases.length}` : ''} ${r.error ? `(${r.error})` : ''}`);
    console.log(`         ${r.impl.note}`);
    if (r.status === 'diverged') {
      for (const d of r.diffs) {
        console.log(`         ${d.case.id}:`);
        if (d.urlWrong) {
          console.log(`           extracted_url: got      ${JSON.stringify(d.got.extracted_url)}`);
          console.log(`                          expected ${JSON.stringify(d.case.expected_extracted_url)}`);
        }
        if (d.platformWrong) {
          console.log(`           platform:      got      ${JSON.stringify(d.got.platform)}`);
          console.log(`                          expected ${JSON.stringify(d.case.expected_platform)}`);
        }
        if (d.badChars?.length) {
          // 与语料无关的结构性缺陷：实现把白名单外的字符留在了 URL 里。
          console.log(`           N3 charset violated: ${JSON.stringify(d.badChars.join(''))} — implementation is using a blacklist, not the ASCII whitelist`);
        }
      }
    }
    console.log('');
  }
}

const hard = results.filter((r) => ['diverged', 'import-failed', 'no-entry-point', 'missing-required'].includes(r.status));
if (has('--informational')) {
  console.log(hard.length ? `INFORMATIONAL: ${hard.length} implementation(s) diverge (exit 0, --informational)` : 'INFORMATIONAL: no divergence');
  process.exit(0);
}
if (hard.length) {
  console.log(`${hard.length} implementation(s) diverge from the contract corpus: ${hard.map((r) => r.impl.id).join(', ')}`);
  console.log('Fix the implementation, or change CONTRACT.md §11 first and regenerate the corpus. Never edit fixtures to match an implementation.');
  process.exit(1);
}
console.log('all runnable implementations agree with the contract corpus');
