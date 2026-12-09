#!/usr/bin/env node
// validate.mjs — the acceptance gate for the contract layer.
//
//   node tools/probe/validate.mjs                  # everything under fixtures/
//   node tools/probe/validate.mjs fixtures/*.json   # explicit paths / globs
//   node tools/probe/validate.mjs --no-parity --no-log
//
// Four independent checks, all offline:
//   1. schema      every fixture validates against its schema
//   2. invariants  the rules a schema cannot express (quality coherence,
//                  entity hygiene, dedupe, TTL arithmetic, filename safety)
//   3. parity      every positive fixture is re-derived from its raw snapshot
//                  and must match exactly -> the parser is a pure function and
//                  a second implementation can be held to the same fixtures
//   4. log         the upstream request log proves <= 1 request/second
//   5. selfcheck   a non-URL returns INVALID_URL without spending a request
//
// Exit 0 = all green, 1 = at least one failure.

import fs from 'node:fs';
import path from 'node:path';
import { validateAgainst } from './lib/jsonschema.mjs';
import { checkResult, checkError } from './lib/invariants.mjs';
import { readRequestLog, REQUEST_LOG } from './lib/http.mjs';
import { resolveFromSnapshot, loadMeasurements } from './resolve.mjs';
import * as inputLib from './lib/input.mjs';
import { isUnsupportedPlatform } from './lib/errors.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const RESULT_SCHEMA = path.join(ROOT, 'contracts/resolve-result.schema.json');
const ERROR_SCHEMA = path.join(ROOT, 'contracts/resolve-error.schema.json');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const only = (name) => has(name);

const results = [];
function record(file, check, ok, messages = []) {
  results.push({ file, check, ok, messages });
}

// ---- fixture discovery -----------------------------------------------------
function toRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i++;
        if (pattern[i + 1] === '/') i++;
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.^$+{}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + out + '$', process.platform === 'win32' ? 'i' : '');
}

function walk(dir, acc = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, acc);
    else if (ent.name.endsWith('.json')) acc.push(p);
  }
  return acc;
}

function resolveInputs(args) {
  const files = new Set();
  for (const arg of args) {
    const abs = path.isAbsolute(arg) ? arg : path.join(ROOT, arg);
    if (fs.existsSync(abs)) {
      const st = fs.statSync(abs);
      if (st.isDirectory()) walk(abs).forEach((f) => files.add(f));
      else files.add(abs);
      continue;
    }
    // Windows shells do not expand globs for native programs; do it ourselves.
    if (/[*?]/.test(arg)) {
      const norm = arg.replaceAll('\\', '/');
      // Anchor the walk at the deepest literal directory before the first wildcard.
      const firstWild = norm.search(/[*?]/);
      const literal = norm.slice(0, firstWild);
      const slash = literal.lastIndexOf('/');
      const baseDir = path.join(ROOT, slash >= 0 ? literal.slice(0, slash) : '');
      const re = toRegex(norm);
      let matched = 0;
      if (fs.existsSync(baseDir)) {
        for (const f of walk(baseDir)) {
          if (re.test(path.relative(ROOT, f).replaceAll('\\', '/'))) {
            files.add(f);
            matched++;
          }
        }
      }
      if (!matched) record(arg, 'discover', false, [`glob matched no files under ${path.relative(ROOT, baseDir) || '.'}`]);
      continue;
    }
    record(arg, 'discover', false, ['path does not exist and matched no files']);
  }
  return [...files].sort();
}

const args = argv.filter((a) => !a.startsWith('--'));
const files = resolveInputs(args.length ? args : ['fixtures']);
if (files.length === 0) {
  console.error('FAIL: no fixture files resolved from ' + JSON.stringify(args.length ? args : ['fixtures']));
  // An empty run must never look green: silence is the failure mode that lets a
  // broken glob hide a broken contract.
  for (const r of results) if (!r.ok) console.error(`  ${r.file}: ${r.messages.join('; ')}`);
  process.exit(1);
}

// ---- 1 + 2: schema and invariants -----------------------------------------
/**
 * 语料文件的"字节卫生"——2026-12-09 真实事故的门禁化。
 *
 * 事故：某次反证实验直接改了共享语料 `fixtures/input/21-*.json`，写成 CRLF。
 * 语义没变、门禁仍全绿，但字节级 SHA 变了。后续所有人基于一份"看起来一样、
 * 实际不同"的事实基准工作，而且当时 `fixtures/` 未被 git 跟踪，没有纯净副本可还原。
 *
 * 教训不是"小心点"，而是：**能被静默破坏的东西，必须有检查**。
 * 因此这里强制三条只关乎"文件形态"、不关乎内容的规则：
 *   1. 不得含 CR（统一 LF）—— 跨平台 clone 最容易漂移的一项
 *   2. 不得有 UTF-8 BOM
 *   3. 必须以换行结尾
 *
 * 对 `fixtures/input/` 再额外强制**规范序列化**（2 空格 + 末尾换行）：
 * 这批语料由脚本生成，规范形态是确定的，因此任何外部手改都会被立刻发现。
 * 其它 fixtures 允许手写排版（例如单行数组），只查上面三条。
 */
function checkByteHygiene(rel, bytes, doc) {
  const msgs = [];
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    msgs.push('file starts with a UTF-8 BOM; fixtures must be BOM-free');
  }
  const hasCR = bytes.includes(13);
  if (hasCR) {
    msgs.push('file contains CR (CRLF line endings); fixtures must use LF only (see .gitattributes: eol=lf)');
  }
  if (bytes.length && bytes[bytes.length - 1] !== 10) {
    msgs.push('file does not end with a newline');
  }
  if (rel.startsWith('fixtures/input/') && doc) {
    const canonical = Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8');
    if (!canonical.equals(bytes)) {
      msgs.push(
        'not in canonical serialisation (JSON.stringify(doc,null,2)+"\\n"). '
        + 'fixtures/input/ is machine-generated: regenerate it instead of hand-editing. '
        + 'A byte-level edit here silently changes the baseline everyone else reads.',
      );
    }
  }
  return msgs;
}

/**
 * JWT 脱敏门禁——2026-12-09 公开发布前的阻塞项。
 *
 * 背景：`fixtures/` 曾有 27 个**真实签名 JWT**（`dl.snapcdn.app/get?token=<JWT>` 里的凭据），
 * 而 `fixtures/` 会整包 vendor 进 **PUBLIC** 仓库。推出去就收不回来。
 *
 * 判据为什么不是 `eyJ[A-Za-z0-9_-]{20,}`：
 *   JWT 的 header 与 payload 都是 JSON 对象，而**任何** JSON 对象的 base64url 都以 `eyJ` 开头
 *   （`{"` → `ey` + `J`）。所以只要保留三段结构，那个正则会同时命中 header 和 payload，
 *   每个 token 被数成 2 处、且**永远不可能归零**。
 *   要真正判"有没有凭据泄漏"，必须看**签名段**——那才是秘密本身。
 *
 * 因此：三段结构必须保留（可审计），**签名段必须是固定占位**。
 * 任何签名段不等于占位的 JWT 都视为凭据泄漏，判失败。
 */
const JWT_SENTINEL = 'A'.repeat(43); // HS256 签名 = 32 字节 → base64url 43 字符
/** k_token：64 hex（32 字节 HMAC），与 k_exp 配对，属同类凭据。 */
const K_TOKEN_SENTINEL = 'A'.repeat(64);
const JWT_SHAPE = /(eyJ[A-Za-z0-9_-]*)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]*)/g;

function checkJwtRedaction(text) {
  const msgs = [];
  let n = 0;
  for (const m of text.matchAll(JWT_SHAPE)) {
    n++;
    const sig = m[3];
    if (sig === JWT_SENTINEL) continue;
    if (sig === '') continue; // alg:none 无签名，不构成凭据
    msgs.push(
      `JWT #${n} carries a real signature (segment 3 = ${JSON.stringify(sig.slice(0, 12))}…, ${sig.length} chars). `
      + `Public repo: replace it with the sentinel "${JWT_SENTINEL}" and keep header+payload for auditability. `
      + 'Never commit a live token — see fixtures/README.md §脱敏.',
    );
  }
  // k_token：与 JWT 同类的凭据——64 hex 签名 + k_exp 过期时间戳，出现在上游 HTML 的
  // <script> 里（`k_token = "…";`）。release-engineer 在 t9 独立发现了它。
  // 它不是 JWT，所以上面的形状匹配抓不到；必须单独判。
  const KTOK = /k_token\s*=\s*\\*"([0-9a-fA-F]{64})\\*"/g;
  let k = 0;
  for (const m of text.matchAll(KTOK)) {
    k++;
    if (m[1] === K_TOKEN_SENTINEL) continue;
    msgs.push(
      `k_token carries a real signature (${m[1].slice(0, 12)}…, 64 hex). `
      + `Replace with "${K_TOKEN_SENTINEL}" and keep k_exp next to it for auditability.`,
    );
  }
  return { count: n + k, msgs };
}

function kindOf(doc) {
  if (doc?.kind === 'raw_snapshot') return 'raw';
  if (doc?.measurement_version === 'measurements/v1') return 'measurements';
  if (doc?.input_case_version === 'input-case/v1') return 'input';
  if (doc?.ok === true) return 'result';
  if (doc?.ok === false) return 'error';
  return 'unknown';
}

const INPUT_CATEGORIES = new Set([
  'share_blob',
  'bare_url',
  'whitespace',
  'no_url',
  'multi_url',
  'trailing_punctuation',
  'entity',
  'long_text',
  // 字符集分歧带：既不在白名单也不在常见黑名单里的字符。
  // 这一类的存在意义就是钉住「白名单 vs 黑名单」这条结构性差异。
  'charset',
]);

/** CONTRACT.md §11.3 N3：extracted_url 的每个字符都必须落在白名单内。 */
const URL_BODY_EXCLUDED = new Set(['"', "'", '<', '>', '`', '\\']);
function charsetViolations(url) {
  const bad = [];
  for (const ch of String(url ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp < 0x21 || cp > 0x7e || URL_BODY_EXCLUDED.has(ch)) bad.push(ch);
  }
  return bad;
}

/**
 * input-case/v1 — the corpus that pins CONTRACT.md §11 (input normalisation).
 *
 * This class exists because 44 green checks still missed the most common user
 * path: copy a share blob, paste the whole thing. Every fixture back then was a
 * bare URL, so no test could have caught a `^https?://` pre-flight.
 *
 * The check is bidirectional on purpose:
 *   - the reference extractor must agree with every case (below), and
 *   - selftest.mjs must show that broken extractors are caught by these cases.
 * A corpus that only demonstrates correct behaviour is decoration.
 */
function checkInputCase(doc, rel) {
  const msgs = [];
  const c = doc;
  if (typeof c.id !== 'string' || !c.id) msgs.push('id is required');
  else if (path.basename(rel, '.json') !== c.id) msgs.push(`id "${c.id}" must equal the file name "${path.basename(rel, '.json')}"`);
  if (!INPUT_CATEGORIES.has(c.category)) msgs.push(`category "${c.category}" is not one of ${[...INPUT_CATEGORIES].join('|')}`);
  if (typeof c.input !== 'string') msgs.push('input must be a string');
  if (!('expected_extracted_url' in c)) msgs.push('expected_extracted_url is required (null is a valid expectation)');
  if (!('expected_platform' in c)) msgs.push('expected_platform is required (null is valid)');
  if (!['captured', 'synthetic'].includes(c.provenance)) msgs.push('provenance must be "captured" or "synthetic"');
  if (c.provenance === 'synthetic' && !c.provenance_note) {
    msgs.push('a synthetic input case must say what was constructed in provenance_note');
  }
  if (!c.must_cover) msgs.push('must_cover must state which rule this case pins');

  // Coherence between the two expectations.
  if (c.expected_extracted_url === null && c.expected_platform !== null) {
    msgs.push('platform must be null when no url is extracted');
  }
  if (typeof c.expected_extracted_url === 'string') {
    if (!/^https?:\/\//i.test(c.expected_extracted_url)) msgs.push('expected_extracted_url must start with http(s)://');
    const bad = charsetViolations(c.expected_extracted_url);
    if (bad.length) {
      // N3 的可判定形式：不只看"是不是 ASCII"，还要排除 `" ' < > ` \` 六个字符。
      msgs.push(
        `expected_extracted_url contains characters outside the §11.3 N3 whitelist: ${JSON.stringify(bad.join(''))}`,
      );
    }
    if (typeof c.input === 'string' && !c.input.includes(c.expected_extracted_url)) {
      // Entity decoding means the extracted url need not be a literal substring;
      // only allow that when the case is explicitly about entities.
      if (c.category !== 'entity') {
        msgs.push('expected_extracted_url must appear literally in input (non-entity cases)');
      }
    }
  }
  return msgs;
}

/**
 * Run the reference extractor over one corpus entry and diff against expected.
 * Reported in the shape the reader needs: got vs expected, on the same line.
 */
function compareInputCase(doc) {
  const { extractFirstUrl } = inputLib;
  const got = extractFirstUrl(doc.input);
  const msgs = [];
  if (got.extracted_url !== doc.expected_extracted_url) {
    msgs.push(`extracted_url: got ${JSON.stringify(got.extracted_url)} expected ${JSON.stringify(doc.expected_extracted_url)}`);
  }
  if (got.platform !== doc.expected_platform) {
    msgs.push(`platform: got ${JSON.stringify(got.platform)} expected ${JSON.stringify(doc.expected_platform)}`);
  }
  if (!got.extracted_url && got.reason == null) {
    msgs.push('a null extraction must carry a reason');
  }
  return msgs;
}

/**
 * measurements/v1 is evidence, not a resolve result: it is the ffprobe record
 * that licenses quality:"measured". Validate it so a corrupted measurements
 * file can never silently promote a wrong quality.
 */
function checkMeasurements(doc) {
  const msgs = [];
  if (!Array.isArray(doc.entries) || doc.entries.length === 0) msgs.push('entries must be a non-empty array');
  const seen = new Set();
  for (const [i, e] of (doc.entries || []).entries()) {
    const p = `entries[${i}]`;
    if (!e.filename) msgs.push(`${p}: filename is the primary match key`);
    else if (seen.has(e.filename)) msgs.push(`${p}: duplicate filename ${e.filename}`);
    else seen.add(e.filename);
    if (!e.verified) {
      msgs.push(`${p}: missing verified block`);
      continue;
    }
    if (!(e.verified.bytes > 0)) msgs.push(`${p}: verified.bytes must be > 0`);
    if (!/^[0-9a-f]{64}$/.test(e.verified.sha256 || '')) msgs.push(`${p}: verified.sha256 malformed`);
    if (!e.verified.at || Number.isNaN(Date.parse(e.verified.at))) msgs.push(`${p}: verified.at must be a timestamp`);
    if (!e.verified.measures) msgs.push(`${p}: verified.measures missing`);
    const m = e.verified.measures;
    if (m && m.quality != null && m.width && m.height && m.quality !== Math.min(m.width, m.height)) {
      msgs.push(`${p}: measures.quality ${m.quality} != min(${m.width},${m.height})`);
    }
    if (m && m.quality == null && m.width != null) msgs.push(`${p}: video measures without quality`);
  }
  if (!Array.isArray(doc.match_order) || doc.match_order[0] !== 'filename') msgs.push('match_order must start with "filename"');
  return msgs;
}

function checkSnapshot(doc, rel) {
  const msgs = [];
  if (!doc.request?.url) msgs.push('raw snapshot must record request.url');
  if (!doc.captured_at) msgs.push('raw snapshot must record captured_at');
  if (!doc.upstream_json && !doc.observed_error && !doc.unexpected_success) {
    msgs.push('raw snapshot must carry upstream_json, observed_error or unexpected_success');
  }
  if (doc.upstream_json && typeof doc.upstream_json === 'object') {
    const hasData = typeof doc.upstream_json.data === 'string';
    const hasCode = doc.upstream_json.statusCode != null;
    if (!hasData && !hasCode) msgs.push('upstream_json has neither data nor statusCode');
  }
  if (doc.case_kind === 'negative' && doc.expect_error) {
    const observed = doc.observed_error || (doc.upstream_json?.statusCode != null ? 'statusCode=' + doc.upstream_json.statusCode : null);
    if (!observed) msgs.push(`negative case expects ${doc.expect_error} but records no error signal`);
  }
  return msgs;
}

let jwtTokensSeen = 0;

/**
 * 收集 fixtures 里带签名参数的 URL（报告型，见文件末尾的打印块）。
 * 走**解析后的 JSON 字符串**而不是正则扫原文：原文里 URL 可能被转义、也可能同一串
 * 在 HTML 片段里重复出现，直接扫文本会重复计数。
 */
const signedUrls = new Map();
/** 认作"签名参数"的键名（精确匹配键，不做子串匹配——否则 `x-signature=` 会连带命中 `signature=`）。 */
const SIGNED_PARAMS = new Set(['x-expires', 'x-signature', 'sig', 'signature', 'auth_key', 'x-oss-signature']);
const URL_IN_TEXT = /https?:\/\/[^\s"'\\<>]+/g;
const PARAM_RE = /[?&]([A-Za-z0-9_-]+)=/g;

function collectSignedUrls(value, rel) {
  if (typeof value === 'string') {
    if (!value.includes('http')) return;
    // 原始快照里的 HTML 用 `&amp;` 转义，而派生结果里是 `&`。不先归一，
    // 同一个 URL 会被当成两条（b_douyin.json 与 raw/b_douyin_tikvideo.json 各一条）。
    // 归一**只用于本报告**，不改动文件。
    const text = value.replace(/&amp;/gi, '&');
    for (const m of text.matchAll(URL_IN_TEXT)) {
      const u = m[0];
      const params = [...new Set([...u.matchAll(PARAM_RE)].map((x) => x[1].toLowerCase()))]
        .filter((k) => SIGNED_PARAMS.has(k))
        .sort();
      if (!params.length) continue;
      const rec = signedUrls.get(u) ?? { url: u, params, files: new Set(), host: '?', expiresAt: null, expiresIso: null };
      rec.files.add(rel);
      // x-expires 是 Unix 秒；没有它时保持 null（报告里显示 UNKNOWN EXPIRY）
      const exp = /[?&]x-expires=(\d{9,})/i.exec(u);
      if (exp) {
        rec.expiresAt = Number(exp[1]) * 1000;
        rec.expiresIso = new Date(rec.expiresAt).toISOString().replace(/\.\d{3}Z$/, 'Z');
      }
      try { rec.host = new URL(u).host; } catch { /* 保持 ? */ }
      signedUrls.set(u, rec);
    }
    return;
  }
  if (Array.isArray(value)) { for (const v of value) collectSignedUrls(v, rel); return; }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectSignedUrls(v, rel);
  }
}

for (const file of files) {
  const rel = path.relative(ROOT, file).replaceAll('\\', '/');
  // Read bytes BEFORE parsing: a BOM or CRLF must be reported as a byte-hygiene
  // problem, not as a mysterious "unparseable" error from JSON.parse.
  const rawBytes = fs.readFileSync(file);
  let doc;
  try {
    // Strip a leading BOM for parsing only — hygiene has already been recorded
    // below, and a BOM'd file should still get its content checked.
    const text = rawBytes.toString('utf8').replace(/^\uFEFF/, '');
    doc = JSON.parse(text);
  } catch (err) {
    record(rel, 'json', false, [`unparseable: ${err.message}`]);
    if (rel.startsWith('fixtures/') && rel.endsWith('.json')) {
      record(rel, 'byte-hygiene', false, checkByteHygiene(rel, rawBytes, null));
    }
    continue;
  }
  record(rel, 'json', true);
  if (rel.startsWith('fixtures/') && rel.endsWith('.json')) {
    const msgs = checkByteHygiene(rel, rawBytes, doc);
    record(rel, 'byte-hygiene', msgs.length === 0, msgs);
  }
  if (rel.startsWith('fixtures/') && rel.endsWith('.json')) collectSignedUrls(doc, rel);

  if (rel.startsWith('fixtures/') && rel.endsWith('.json')) {
    // JWT 脱敏：只有签名段是秘密，判签名段（见 checkJwtRedaction 的注释）。
    // 位置很关键：必须在这里、即 `kind === 'raw'` 等分支 continue **之前**。
    // 否则 fixtures/raw/*.json 会被跳过——而原始快照正是 token 最集中的地方。
    const { count, msgs } = checkJwtRedaction(rawBytes.toString('utf8'));
    record(rel, 'jwt-redaction', msgs.length === 0, msgs);
    if (count > 0) jwtTokensSeen += count;
  }

  const kind = kindOf(doc);
  if (kind === 'raw') {
    const msgs = checkSnapshot(doc, rel);
    record(rel, 'snapshot', msgs.length === 0, msgs);

    // §3.4.1 / L2：「不支持的平台」判据必须是结构性的（statusCode==326 && p 非空），
    // 不得依赖 msg 的散文。带 expect_outcome:"skipped" 的快照就是为此存在——
    // 它们的 msg 是本地化的，p 不是。
    if (doc.expect_outcome === 'skipped') {
      const body = doc.upstream_json || {};
      const skipped = isUnsupportedPlatform(body);
      const msgs2 = [];
      if (!skipped) {
        msgs2.push(
          `expected outcome "skipped" but isUnsupportedPlatform()=false (statusCode=${body.statusCode}, p=${JSON.stringify(body.p)}) — the criterion is reading prose instead of structure`,
        );
      }
      // 注意：fromUpstreamBody() 对 326 恒映射 INVALID_URL 是**设计如此**——
      // 「不归我管」的跳过判定发生在它之前（resolveLive 先调 isUnsupportedPlatform）。
      // 所以这里不再断言两者互斥，那会把一个恒等映射误判成 bug。
      record(rel, 'unsupported-platform', msgs2.length === 0, msgs2);
    }
    continue;
  }
  if (kind === 'measurements') {
    const msgs = checkMeasurements(doc);
    record(rel, 'measurements', msgs.length === 0, msgs);
    continue;
  }



  if (kind === 'input') {
    const structure = checkInputCase(doc, rel);
    record(rel, 'input-case', structure.length === 0, structure);
    const diff = compareInputCase(doc);
    record(rel, 'input-normalization', diff.length === 0, diff);
    continue;
  }
  if (kind === 'unknown') {
    record(rel, 'kind', false, ['not a ResolveResult (ok:true), ResolveError (ok:false) or raw_snapshot']);
    continue;
  }

  const schema = kind === 'result' ? RESULT_SCHEMA : ERROR_SCHEMA;
  const schemaErrors = validateAgainst(schema, doc).map((e) => `${e.path || '<root>'}: ${e.message}`);
  record(rel, 'schema', schemaErrors.length === 0, schemaErrors);

  // snapshot_ref is schema-optional (a live run may have no cache) but a stored
  // positive fixture is useless without it: parity could not re-derive it.
  const isFixture = rel.startsWith('fixtures/');
  const invariantErrors = (kind === 'result' ? checkResult(doc, { requireSnapshotRef: isFixture }) : checkError(doc)).map(
    (e) => `${e.path}: ${e.message}`,
  );
  record(rel, 'invariants', invariantErrors.length === 0, invariantErrors);
}

// ---- 3: replay parity ------------------------------------------------------
if (!only('--no-parity')) {
  const measurements = loadMeasurements('fixtures/measurements.json');
  for (const file of files) {
    const rel = path.relative(ROOT, file).replaceAll('\\', '/');
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (doc?.ok !== true) continue;
    // A synthetic fixture has no upstream bytes to replay by construction
    // (see provenance.not_real). Say so out loud instead of silently passing:
    // the invariants check separately forbids it from claiming any evidence.
    if (doc.synthetic === true) {
      record(rel, 'parity', true, ['skipped: synthetic fixture, nothing to replay (enforced by the invariants check)']);
      continue;
    }
    const okAttempt = doc.provider_chain?.find((a) => a.outcome === 'ok');
    if (!okAttempt?.snapshot_ref) {
      if (rel.startsWith('fixtures/')) {
        record(rel, 'parity', false, ['no snapshot_ref on the ok attempt; cannot replay']);
      } else {
        record(rel, 'parity', true, ['skipped: not a fixture and no snapshot_ref (nothing was captured for this run)']);
      }
      continue;
    }
    // 快照文件可能被清理：`tools/probe/.cache/` 是**可丢弃**的缓存（见 README）。
    // 对 fixtures/ 而言快照必须在（那是语料的一部分，缺失就是契约资产损坏）；
    // 对 fixtures/ 之外的历史留档（artifacts/live/），缓存被清只是"这条留档不再可复放"，
    // 不该让门禁变红——否则一次 `rm -rf .cache` 就会把 168/168 变成红色，制造假信号。
    const snapshotAbs = path.isAbsolute(okAttempt.snapshot_ref)
      ? okAttempt.snapshot_ref
      : path.join(ROOT, okAttempt.snapshot_ref);
    if (!fs.existsSync(snapshotAbs)) {
      const isFixtureDoc = rel.startsWith('fixtures/');
      record(
        rel,
        'parity',
        !isFixtureDoc,
        [
          isFixtureDoc
            ? `snapshot missing: ${okAttempt.snapshot_ref} — a fixture's snapshot is part of the contract asset set`
            : `stale: snapshot ${okAttempt.snapshot_ref} no longer exists (cache is disposable); this artifact is no longer replayable — re-run resolve to refresh it`,
        ],
      );
      continue;
    }

    let replayed;
    try {
      replayed = resolveFromSnapshot(okAttempt.snapshot_ref, { resolvedAt: doc.resolved_at, measurements });
    } catch (err) {
      record(rel, 'parity', false, [`replay threw: ${err.message}`]);
      continue;
    }
    // Timing is not contract: elapsed_ms is wall-clock noise that must not make
    // a replay look divergent. Everything else (including verified.at, which
    // comes from the measurements file) must match exactly.
    // elapsed_ms is wall-clock noise; input_raw is the caller's own paste and is
    // not derivable from the upstream snapshot, so a replay cannot reproduce it.
    const diffs = deepDiff(doc, replayed, '', [], (p) => /elapsed_ms$/.test(p) || /input_raw$/.test(p));
    record(
      rel,
      'parity',
      diffs.length === 0,
      diffs.length ? diffs.slice(0, 12).map((d) => `${d.path}: fixture=${short(d.a)} replayed=${short(d.b)}`) : [],
    );
  }
}

function short(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s === undefined ? 'undefined' : s.length > 70 ? s.slice(0, 70) + '…' : s;
}

/** Structured, order-insensitive object compare with a readable path. */
function deepDiff(a, b, prefix, acc = [], ignore = () => false) {
  if (acc.length > 40) return acc;
  if (prefix && ignore(prefix)) return acc;
  if (a === b) return acc;
  const ta = a === null ? 'null' : Array.isArray(a) ? 'array' : typeof a;
  const tb = b === null ? 'null' : Array.isArray(b) ? 'array' : typeof b;
  if (ta !== tb) {
    acc.push({ path: prefix || '<root>', a: `<${ta}>`, b: `<${tb}>` });
    return acc;
  }
  if (ta === 'array') {
    if (a.length !== b.length) acc.push({ path: prefix, a: `len ${a.length}`, b: `len ${b.length}` });
    for (let i = 0; i < Math.min(a.length, b.length); i++) deepDiff(a[i], b[i], `${prefix}[${i}]`, acc, ignore);
    return acc;
  }
  if (ta === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      if (!(k in a)) acc.push({ path: `${prefix}.${k}`, a: '<missing>', b: short(b[k]) });
      else if (!(k in b)) acc.push({ path: `${prefix}.${k}`, a: short(a[k]), b: '<missing>' });
      else deepDiff(a[k], b[k], `${prefix}.${k}`, acc, ignore);
    }
    return acc;
  }
  acc.push({ path: prefix || '<root>', a: short(a), b: short(b) });
  return acc;
}

// ---- 4: request log audit --------------------------------------------------
if (!only('--no-log')) {
  const entries = readRequestLog().filter((e) => e && e.epoch_ms);
  const gaps = [];
  for (let i = 1; i < entries.length; i++) {
    gaps.push({ gap: entries[i].epoch_ms - entries[i - 1].epoch_ms, from: entries[i - 1], to: entries[i] });
  }
  const violations = gaps.filter((g) => g.gap < 1000);
  const msgs = [];
  msgs.push(`${entries.length} logged requests, min gap ${gaps.length ? Math.min(...gaps.map((g) => g.gap)) : 'n/a'} ms, limit 1000 ms`);
  for (const v of violations) msgs.push(`VIOLATION ${v.gap}ms: ${v.from.method} ${v.from.url} -> ${v.to.method} ${v.to.url}`);
  record(path.relative(ROOT, REQUEST_LOG).replaceAll('\\', '/'), 'rate-limit', violations.length === 0 && entries.length > 0, msgs);
  for (const g of gaps) {
    const t = (e) => `${e.method} ${new URL(e.url).host}${e.status ? ' ' + e.status : ' ' + (e.error || e.outcome || '')}`;
    console.log(`  ${String(g.gap).padStart(7)} ms  ${t(g.from)}  ->  ${t(g.to)}`);
  }
}

// ---- 5: preflight selfcheck (no network) ----------------------------------
if (!only('--no-selfcheck')) {
  const { spawnSync } = await import('node:child_process');
  const before = readRequestLog().length;
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/probe/resolve.mjs'), 'not a url'], { encoding: 'utf8' });
  const after = readRequestLog().length;
  const msgs = [];
  let env = null;
  try {
    env = JSON.parse(r.stdout);
  } catch {
    msgs.push('stdout was not JSON');
  }
  if (r.status !== 2) msgs.push(`expected exit 2, got ${r.status}`);
  if (env && env.error?.code !== 'INVALID_URL') msgs.push(`expected INVALID_URL, got ${env?.error?.code}`);
  if (after !== before) msgs.push(`preflight spent ${after - before} request(s); it must spend 0`);
  record('selfcheck:preflight-invalid', 'selfcheck', msgs.length === 0, msgs);
}

// ---- report ----------------------------------------------------------------
const byCheck = new Map();
for (const r of results) {
  const cur = byCheck.get(r.check) || { pass: 0, fail: 0 };
  r.ok ? cur.pass++ : cur.fail++;
  byCheck.set(r.check, cur);
}

let failures = 0;
console.log('');
for (const r of results) {
  if (r.ok) continue;
  failures++;
  console.log(`FAIL  [${r.check}] ${r.file}`);
  for (const m of r.messages) console.log(`        - ${m}`);
}

// ---- 报告型检查：签名 CDN URL 的状态（**永不判失败**）----------------------
//
// 背景：JWT 签名置空保护不到 **payload 里的 CDN 直连 URL**。实测 fixtures 里有 1 条
// 带 `x-expires` + `x-signature` 的缩略图直链（公开抖音视频的封面）。
//
// 为什么**保持原样不脱敏**（captain 裁决，2026-12-09）：
//   1. 内容是公开的——泄漏"公开内容的直连地址"不构成凭据泄漏；而 JWT 签名能兑换**完整媒体文件**，量级不同。
//   2. 部分脱敏更危险：只脱 JWT 却留着 CDN URL 还说"已脱敏"，会让人以为没有可用 URL 而放弃审计。
//   3. 改它会破坏语料证明力：parse-ajaxsearch 从 payload 解出 url/filename/exp 产出 ResolveResult，
//      改 URL 就改了测试基准（违反「fixtures 不能因为实现改而改」）。
//
// 为什么是**报告**而不是**失败**：该 URL 指向公开内容，不阻塞发布；判失败会逼人去改语料，
// 而改语料又会破坏证明力。报告把"凭据状态"从"靠人记得查"变成"每次跑门禁都可见"，
// 于是下次 capture.mjs 重新抓取产生新签名 URL 时，这里会立刻显示。
const signedUrlList = [...signedUrls.values()];
if (signedUrlList.length) {
  const now = Date.now();
  const unexpired = signedUrlList.filter((s) => s.expiresAt == null || s.expiresAt > now);
  console.log('\n---- signed urls in fixtures (report only, never fails) ----');
  for (const s of signedUrlList) {
    let state;
    if (s.expiresAt == null) state = 'UNKNOWN EXPIRY';
    else if (s.expiresAt > now) state = `UNEXPIRED  (${((s.expiresAt - now) / 86400000).toFixed(1)}d left)`;
    else state = `expired ${(((now - s.expiresAt)) / 86400000).toFixed(1)}d ago`;
    console.log(`  ${s.host.padEnd(38)} x-expires=${s.expiresIso ?? '—'}  [${state}]`);
    console.log(`    ${s.params.join(', ')}`);
    console.log(`    in: ${[...s.files].sort().join(', ')}`);
  }
  console.log(
    `\n  ${unexpired.length} unexpired signed URL(s) of ${signedUrlList.length}. `
    + 'These point at PUBLIC content (not a credential). Kept on purpose — see the comment above.',
  );
} else {
  console.log('\n---- signed urls in fixtures (report only, never fails) ----\n  0 signed URLs');
}

console.log('\n---- summary ----');
for (const [check, c] of byCheck) {
  console.log(`${c.fail ? 'FAIL' : ' ok '}  ${check.padEnd(12)} pass=${c.pass} fail=${c.fail}`);
}
const totalPass = [...byCheck.values()].reduce((n, c) => n + c.pass, 0);
const totalFail = [...byCheck.values()].reduce((n, c) => n + c.fail, 0);
console.log(`\n${totalFail === 0 ? 'ALL GREEN' : 'FAILURES'}  (${totalPass} passed, ${totalFail} failed)`);
process.exit(totalFail === 0 ? 0 : 1);
