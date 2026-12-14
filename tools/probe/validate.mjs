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

    // §3.4.1 判据：326 的归属由「输入 host 是否在 provider 覆盖内」决定（§6.4.2），
    // **不看 p，也不看 msg**。带 expect_outcome 的 raw 快照就是这个判据的语料。
    const caseUrl = doc.request?.url;
    const transport = String(doc.request?.transport ?? '');
    const providerId = transport.includes('xdown') ? 'xdown.api/ajaxSearch'
      : transport.includes('tikvideo') ? 'tikvideo.api/ajaxSearch' : null;
    if (doc.expect_outcome && caseUrl && providerId) {
      const body = doc.upstream_json || {};
      const skipped = isUnsupportedPlatform(body, { providerId, sourceUrl: caseUrl });
      const msgs2 = [];
      const wantSkipped = doc.expect_outcome === 'skipped';
      if (skipped !== wantSkipped) {
        msgs2.push(
          `expected outcome ${JSON.stringify(doc.expect_outcome)} but isUnsupportedPlatform()=${skipped} `
          + `(url=${caseUrl}, provider=${providerId}, statusCode=${body.statusCode}, p=${JSON.stringify(body.p ?? null)}). `
          + 'The rule is host-coverage based: 326 + host NOT covered ⇒ skipped; 326 + host covered ⇒ INVALID_URL.',
        );
      }
      // 反证：判定结果不得因 p / msg 而改变。把两者都抹掉再判一次。
      const noExtras = { statusCode: body.statusCode };
      if (isUnsupportedPlatform(noExtras, { providerId, sourceUrl: caseUrl }) !== skipped) {
        msgs2.push('classification changed when p/msg were removed — the criterion is still reading them');
      }
      record(rel, 'unsupported-platform', msgs2.length === 0, msgs2);
    }

    // ── replay 路径断言（t31）───────────────────────────────────────────────
    //
    // 上面两条检查都是**直接调 isUnsupportedPlatform**，从不经过 resolveFromSnapshot。
    // 于是曾出现：live 路径已按新契约判 skipped，而 --replay 仍把 326 判成
    // INVALID_URL，292 条全绿却有一条真实路径是错的。
    //
    // 这条检查是**真的回放快照**，让 live 与 replay 走同一套判据：
    //   1. 回放实际使用的判定结果必须与语料声明的 expect_outcome 一致；
    //   2. 回放的 outcome 必须与 live 判据（isUnsupportedPlatform）推导出的 outcome 一致。
    // 只要有人把 replay 路径的 326 判定改回去，第 2 条立刻变红。
    if (doc.expect_outcome && caseUrl) {
      const replayMsgs = [];
      let replayed = null;
      try {
        replayed = resolveFromSnapshot(rel, {});
      } catch (err) {
        replayMsgs.push(`replay threw: ${err.message}`);
      }
      if (replayed) {
        const skippedAttempt = (replayed.attempts || []).some((a) => a.outcome === 'skipped');
        const got = replayed.ok ? 'ok' : skippedAttempt ? 'skipped' : replayed.error?.code;
        if (got !== doc.expect_outcome) {
          replayMsgs.push(
            `replay outcome ${JSON.stringify(got)} != declared expect_outcome ${JSON.stringify(doc.expect_outcome)} `
            + `(replay_of=${rel}). The snapshot's own declaration and the replay path disagree.`,
          );
        }
        // 跨路径一致性：replay 的结论必须与 live 判据推导的结论同源。
        const body2 = doc.upstream_json || {};
        const liveSkipped = isUnsupportedPlatform(body2, { providerId, sourceUrl: caseUrl });
        if (liveSkipped !== skippedAttempt) {
          replayMsgs.push(
            `cross-path mismatch: live criterion says skipped=${liveSkipped} but replay recorded `
            + `skipped=${skippedAttempt}. Both paths must use CONTRACT.md §3.4.1 identically.`,
          );
        }
      }
      record(rel, 'replay-outcome', replayMsgs.length === 0, replayMsgs);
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

  // ---- 派生快照 ↔ 上游快照 一致性（t31）-------------------------------------
  //
  // `fixtures/negative/*.json` 是**手写的期望输出**，其 `details.replay_of` 指向
  // 一条 raw 快照。此前两者的一致性**只靠人记得同步**：改了 raw 快照的期望，
  // 派生文件不会跟着变，也没有任何检查会发现。
  //
  // 真实案例：neg_001_invalid_url 曾指向 neg_invalid_xdown（"this is not a url"）。
  // 那条快照在 §3.4.1 下判 skipped，派生文件却仍声明 INVALID_URL —— 两者矛盾
  // 却一直是绿的，因为没有任何检查把它们放在一起比。
  //
  // 这里把「记得同步」变成「必须同步」：真的回放那条快照，逐字段比对。
  if (kind === 'error' && isFixture) {
    const ref = doc.error?.details?.replay_of;
    if (ref && typeof ref === 'string' && ref.startsWith('fixtures/')) {
      const dmsgs = [];
      let actual = null;
      try {
        actual = resolveFromSnapshot(ref, {});
      } catch (err) {
        dmsgs.push(`cannot replay ${ref}: ${err.message}`);
      }
      if (actual) {
        const fields = [
          ['ok', actual.ok, doc.ok],
          ['source_url', actual.source_url, doc.source_url],
          ['error.code', actual.error?.code, doc.error?.code],
          ['error.retryable', actual.error?.retryable, doc.error?.retryable],
          ['error.hint', actual.error?.hint, doc.error?.hint],
          ['attempts[0].outcome', actual.attempts?.[0]?.outcome, doc.attempts?.[0]?.outcome],
          ['attempts[0].error_code', actual.attempts?.[0]?.error_code, doc.attempts?.[0]?.error_code],
        ];
        for (const [name, got, want] of fields) {
          if (JSON.stringify(got) !== JSON.stringify(want)) {
            dmsgs.push(
              `${name}: declared ${JSON.stringify(want)} but replaying ${ref} yields ${JSON.stringify(got)}. `
              + 'The derived fixture and the snapshot it claims to replay disagree.',
            );
          }
        }
      }
      record(rel, 'derived-consistency', dmsgs.length === 0, dmsgs);
    }
  }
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

// ---- §3.4.1.1 「无 host」边界（t32）----------------------------------------
//
// 这一段的来历：输入解析不出 host 时，Node 判 326 为 skipped，而 Kotlin 判 INVALID_URL。
// 两边都"按自己理解的契约"实现 —— 因为**契约没写这个边界**。这是契约空白，不是实现分歧。
//
// 语料层抓不到它，因为 neg_invalid_xdown.json 当时没有 expect_outcome，
// replay-outcome 检查直接跳过 —— 295 条全绿而结论是错的。
// 所以这里同时做两件事：①钉死边界的判定表；②强制 326 快照必须声明期望。
{
  const msgs = [];
  const b = { statusCode: 326 };
  const PID = 'xdown.api/ajaxSearch';
  const table = [
    // [输入, 期望 skipped?, 说明]
    ['this is not a url', true, '无 host：无覆盖证据 ⇒ 不得伪造终止性错误'],
    ['', true, '空串：同上'],
    ['   ', true, '纯空白：同上'],
    ['https://', true, '只有 scheme：同上（此形态在 live 里被 preflight 拦下）'],
    ['https://unknown-site.com/video', true, '有 host 但认不出 ⇒ 必须继续升级'],
    ['https://youtube.com/shorts/abc', true, '有 host 但不覆盖'],
    ['https://x.com/foo', false, '有 host 且覆盖，但畸形'],
  ];
  for (const [url, want, why] of table) {
    const got = isUnsupportedPlatform(b, { providerId: PID, sourceUrl: url });
    if (got !== want) {
      msgs.push(
        `${JSON.stringify(url)}: expected skipped=${want} but got ${got} (${why}). `
        + '§3.4.1.1: no host and unknown host BOTH stay skipped; only a covered host may '
        + 'justify a terminal INVALID_URL.',
      );
    }
  }
  // 反证：把无 host 分支改成 return false 会让头四条立刻变红 —— 这就是这条断言存在的意义。
  // 也顺带钉住「无 host」与「unknown 平台」同结论（skipped）但理由不同（见 §3.4.1.1）。
  record('§3.4.1.1:no-host-boundary', 'no-host-boundary', msgs.length === 0, msgs);
}

// ---- 凡 326 快照必须声明 expect_outcome（t32）-------------------------------
//
// 这堵的是「门禁只校验已经声明期望的语料」这个洞：
// 一条快照漏写 expect_outcome，replay-outcome 就直接跳过它，看起来全绿。
// neg_invalid_xdown.json 就是这么藏了两天的。
{
  const msgs = [];
  let checked = 0;
  for (const file of files) {
    const rel = path.relative(ROOT, file).replaceAll('\\', '/');
    if (!rel.startsWith('fixtures/') || !rel.endsWith('.json')) continue;
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const st = doc?.upstream_json?.statusCode;
    if (Number(st) !== 326) continue;
    checked++;
    if (!Object.prototype.hasOwnProperty.call(doc, 'expect_outcome')) {
      msgs.push(
        `${rel}: carries statusCode 326 but declares no expect_outcome. `
        + 'Without a declaration the replay-outcome check silently skips it, so a wrong '
        + 'classification stays green forever. Declare "skipped" or "INVALID_URL".',
      );
    }
  }
  record(`§3.4.1:all-326-declare-outcome (${checked} snapshot(s))`, 'declare-outcome', msgs.length === 0, msgs);

// ---- 无 host 的快照必须标 reachability（t32 附加）---------------------------
//
// 防一次可预见的误读：看到 neg_invalid_xdown.json 写着「326 → skipped」，
// 就推断「用户粘垃圾文本会得到 skipped」—— 实际得到的是 preflight 的 INVALID_URL（0 请求）。
// 两张码不同、层次不同，唯一相同的是输入字符串。
//
// 与 declare-outcome 同一手法：让「该标而没标」本身成为失败。
{
  const msgs = [];
  let checked = 0;
  for (const file of files) {
    const rel = path.relative(ROOT, file).replaceAll('\\', '/');
    if (!rel.startsWith('fixtures/') || !rel.endsWith('.json')) continue;
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (Number(doc?.upstream_json?.statusCode) !== 326) continue;
    const u = doc?.request?.url;
    let host = null;
    try { host = new URL(String(u)).host || null; } catch { host = null; }
    if (host) continue; // 有 host：普通用例，不强制标记
    checked++;
    if (doc.reachability !== 'replay-only') {
      msgs.push(
        `${rel}: 326 with a host-less request.url (${JSON.stringify(u)}) but reachability=`
        + `${JSON.stringify(doc.reachability ?? null)}. Such a snapshot can never be produced by the `
        + 'live path (extractFirstUrl rejects host-less input), so it must be marked '
        + '"reachability": "replay-only" — otherwise readers will mistake it for a user-visible outcome.',
      );
    }
  }
  record(`§3.4.1.1:host-less-326-marked (${checked} snapshot(s))`, 'replay-only-marker', msgs.length === 0, msgs);

// ---- §5.4 group / role（t36）-----------------------------------------------
//
// 这堵的是「多资源分支从无覆盖」：在补语料之前，fixtures 里没有一条多资源用例，
// 图集/多视频分支是死代码。本检查对所有 positive fixture 跑，synthetic 也算数
// （它正是为了让该分支被执行而存在的）。
{
  const msgs = [];
  const seen = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file).replaceAll('\\', '/');
    if (!rel.startsWith('fixtures/')) continue;
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (doc?.ok !== true || !Array.isArray(doc.assets)) continue;
    seen.push(rel);
    const tag = rel;

    const groups = new Map();
    for (const [i, a] of doc.assets.entries()) {
      const g = a.group ?? 0;
      const role = a.role ?? 'main';
      if (!Number.isInteger(g) || g < 0) {
        msgs.push(`${tag}: assets[${i}].group must be an integer >= 0, got ${JSON.stringify(a.group)}`);
      }
      if (role !== 'main' && role !== 'cover') {
        msgs.push(`${tag}: assets[${i}].role must be "main" | "cover", got ${JSON.stringify(a.role)}`);
      }
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push({ i, a, role });
    }

    // (1) 每个 group 至少有一个可下载的主体（只有封面的组没有意义）
    for (const [g, list] of groups) {
      if (!list.some((x) => x.role === 'main')) {
        msgs.push(`${tag}: group ${g} has no role="main" asset — a group of only covers is not a resource`);
      }
    }

    // (2) group 编号必须从 0 连续；UI 要按 N 个资源渲染，空洞会让它显示不存在的资源
    const keys = [...groups.keys()].sort((x, y) => x - y);
    keys.forEach((g, idx) => {
      if (g !== idx) msgs.push(`${tag}: group ids must be contiguous from 0; found ${JSON.stringify(keys)}`);
    });

    // (3) 同组内「档位」不得重复。
    //     判据用 (quality, ext) 而不是 quality 单独：音频档位 quality 恒为 null
    //     （not_applicable），若站点同时提供 mp3 与 m4a，只用 quality 会误判成重复档位。
    for (const [g, list] of groups) {
      const seenKey = new Map();
      for (const { i, a, role } of list) {
        if (role !== 'main') continue;
        const k = `${a.quality ?? 'null'}|${a.ext}`;
        if (seenKey.has(k)) {
          msgs.push(
            `${tag}: group ${g} has two role="main" assets with the same (quality, ext) = ${k} `
            + `(assets[${seenKey.get(k)}] and assets[${i}]). Same group means "mutually exclusive renditions", `
            + 'so two identical renditions mean they are actually different resources and need different groups.',
          );
        } else seenKey.set(k, i);
      }
    }

    // (4) 封面（双向），带「非画面主体」前提 —— 这是真实图集抓取暴露的缺陷修正。
    //
    // 纯图集没有视频缩略图，cover 取的是页面第一个 <img>，也就是第 1 张内容图本身。
    // 若照「与 cover 同源 ⇒ cover」一刀切，第 1 张图会被移出下载列表：
    // 用户本来「只能下第 1 张」，修复后变成「只能下第 2 张，第 1 张消失」—— 更糟。
    // 所以 role=cover 只在**该 group 内存在非画面主体**时才合法。
    const coverSrc = typeof doc.cover === 'string' ? doc.cover : null;
    const NON_PICTURE = new Set(['mp4', 'webm', 'm4a', 'mp3']);
    for (const [i, a] of doc.assets.entries()) {
      if ((a.role ?? 'main') !== 'cover') continue;
      if (!coverSrc) {
        msgs.push(`${tag}: assets[${i}] is role="cover" but the result has no cover field to point at`);
        continue;
      }
      if (a.source_url !== coverSrc) {
        msgs.push(
          `${tag}: assets[${i}] is role="cover" but its source_url differs from the cover field. `
          + '§5.4.2: role=cover is defined by byte-identical source_url, never by label.',
        );
      }
      const g = a.group ?? 0;
      const siblings = doc.assets.filter((x) => (x.group ?? 0) === g);
      if (!siblings.some((x) => NON_PICTURE.has(x.ext))) {
        msgs.push(
          `${tag}: assets[${i}] is role="cover" but its group ${g} has no non-picture asset (video/audio). `
          + '§5.4.2: in a picture-only group the "cover" IS the first content image, so marking it '
          + 'role="cover" removes it from the download list and the user gets one image fewer. '
          + 'Keep it role="main".',
        );
      }
    }
    if (coverSrc) {
      // 反向：cover 同源项必须标 cover，**但仅当该组确有非画面主体**（纯图集时它本就是内容）。
      const matches = doc.assets.filter((a) => a.source_url === coverSrc);
      for (const a of matches) {
        const g = a.group ?? 0;
        const siblings = doc.assets.filter((x) => (x.group ?? 0) === g);
        const groupHasSubject = siblings.some((x) => NON_PICTURE.has(x.ext));
        if (groupHasSubject && (a.role ?? 'main') !== 'cover') {
          msgs.push(
            `${tag}: assets entry ${JSON.stringify(a.label)} has source_url identical to the cover field, `
            + `and its group ${g} contains a video/audio asset, but role="main" — the thumbnail is being `
            + 'offered as a download rendition. §5.4.2: mark it role="cover".',
          );
        }
      }
    }
  }
  record(`§5.4:group-role (${seen.length} positive fixture(s))`, 'asset-grouping', msgs.length === 0, msgs);
}

}

}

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
