// 故意做错的提取器——只给 selftest 用。
//
// 存在的理由：`fixtures/input/` 这一类的价值全在"能不能抓住实现偏差"。
// 如果语料只是抄一遍正确答案，它永远绿；必须先证明**错误的实现会被它抓住**。
//
// 纪律：每个 mutant 只允许在**它名字所声明的那个维度**上偏离 §11。
// 所有 mutant 共用下面的 base()，避免"顺手把公共逻辑写错"导致
// 它被某条用例抓住、而抓住的原因与名字无关（那是假阳性，会掩盖语料的真空洞）。
//
// 这些函数永远不进生产路径。

import { decodeEntities } from './entities.mjs';
import { decodeUrlEntities } from './input.mjs';
import { detectPlatform } from './derive.mjs';

const SCHEME = /https?:\/\//i;

/** §11.2 第 3 步：URL 主体字符集（可打印 ASCII 去掉包围/转义符）。 */
const EXCLUDED = new Set(['"', "'", '<', '>', '`', '\\']);
const isBody = (ch) => {
  const cp = ch.codePointAt(0);
  return cp >= 0x21 && cp <= 0x7e && !EXCLUDED.has(ch);
};

/** §11.2 第 4 步：尾部剥离集（含右括号——captain 裁决无条件剥离）。 */
const TRAILING_FULL = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', '>', '"', "'"]);
/** 仅句末标点，不含括号——只给 no-closer-strip 用。 */
const TRAILING_PUNCT_ONLY = new Set(['.', ',', ';', ':', '!', '?']);

function stripAll(c, set) {
  while (c && set.has(c[c.length - 1])) c = c.slice(0, -1);
  return c;
}

function finish(candidate, raw) {
  if (!candidate || candidate.length <= 'https://'.length) return { raw, extracted_url: null, platform: null };
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { raw, extracted_url: null, platform: null };
  }
  if (!parsed.host) return { raw, extracted_url: null, platform: null };
  return { raw, extracted_url: candidate, platform: detectPlatform(candidate) };
}

/** 与契约实现等价的基线，供各 mutant 只改自己那一处。 */
function base(input, { decode = 'url', body = isBody, trailing = TRAILING_FULL, first = true } = {}) {
  const raw = String(input ?? '');
  // 'url'  = 契约解码器（白名单单层）—— 除被考察的那一维外，一律与契���一致
  // 'x2'   = 解两遍（= 递归）
  // 'html' = 宽表 + 递归（HTML 上下文的解码器）
  // 'none' = 不解码
  const text =
    decode === 'none' ? raw
    : decode === 'html' ? decodeEntities(raw)
    : decode === 'x2' ? decodeUrlEntities(decodeUrlEntities(raw))
    : decodeUrlEntities(raw);
  // matchAll 要求 global 旗标，否则抛 TypeError；这里恒用 gi 再按需取首个/末个。
  const matches = [...text.matchAll(new RegExp(SCHEME.source, 'gi'))];
  if (!matches.length) return null;
  const m = first ? matches[0] : matches[matches.length - 1];
  let end = m.index;
  while (end < text.length && body(text[end])) end++;
  const candidate = stripAll(text.slice(m.index, end), trailing);
  return { candidate, raw };
}

const run = (input, opts) => {
  const b = base(input, opts);
  if (!b || b.candidate == null) return { raw: String(input ?? ''), extracted_url: null, platform: null };
  return finish(b.candidate, b.raw);
};

/** M1：不剥尾部标点。 */
export const noTrailingStrip = (input) => run(input, { trailing: new Set() });

/** M2：用"非空白"当字符集 → 中文/emoji 被吞进 URL。 */
export function cjkGluedIntoUrl(input) {
  const raw = String(input ?? '');
  const text = decodeEntities(raw, { passes: 1 });
  const m = /https?:\/\/[^\s"'<>]+/i.exec(text);
  if (!m) return { raw, extracted_url: null, platform: null };
  return finish(stripAll(m[0], TRAILING_FULL), raw);
}

/** M3：没有链接就把整段文本当链接。 */
export function anyTextIsLink(input) {
  const got = run(input);
  if (got.extracted_url) return got;
  const trimmed = String(input ?? '').trim();
  return trimmed ? { raw: String(input ?? ''), extracted_url: trimmed, platform: detectPlatform(trimmed) } : got;
}

/** M4：多个 URL 取最后一个。 */
export const lastUrlWins = (input) => run(input, { first: false });

/** M5：只把 ASCII 空白当分隔符（U+3000/nbsp/零宽失效）。 */
export function asciiWhitespaceOnly(input) {
  const raw = String(input ?? '');
  const text = decodeEntities(raw, { passes: 1 });
  const m = SCHEME.exec(text);
  if (!m) return { raw, extracted_url: null, platform: null };
  let end = m.index;
  while (end < text.length && !' \t\n\r"\'\u003c\u003e`\\'.includes(text[end])) end++;
  return finish(stripAll(text.slice(m.index, end), TRAILING_FULL), raw);
}

/** M6：不解 HTML 实体（`&nbsp;` 残留、`&amp;` 未转义）。 */
export const noEntityDecode = (input) => run(input, { decode: 'none' });

/** M7：只剥句末标点，不剥右括号。 */
export const noCloserStrip = (input) => run(input, { trailing: TRAILING_PUNCT_ONLY });

/** M8："清理过度"：连 `/` `=` `&` `%` `#` `_` `~` `-` 都剥（破坏真实短链）。 */
export const stripsTrailingSlash = (input) => run(input, { trailing: new Set([...TRAILING_FULL, '/', '=', '&', '%', '#', '_', '~', '-']) });

/** M9：把 `?s=20`、`_t=…` 当追踪参数删掉。 */
export function dropsTrackingParams(input) {
  const got = run(input);
  if (!got.extracted_url) return got;
  const cut = got.extracted_url.search(/[?#]/);
  return cut > 0 ? { ...got, extracted_url: got.extracted_url.slice(0, cut) } : got;
}

/** M10：从原文关键词猜平台（违反不变量 N2）。 */
export function platformFromRawText(input) {
  const got = run(input);
  if (!got.extracted_url) return got;
  const raw = String(input ?? '');
  let platform = got.platform;
  if (/抖音|douyin/i.test(raw)) platform = 'douyin';
  else if (/tiktok/i.test(raw)) platform = 'tiktok';
  return { ...got, platform };
}

/** M11：递归解码实体（`&amp;amp;` → `&`，改变语义）。 */
export const recursiveEntityDecode = (input) => run(input, { decode: 'x2' });

/** M12：只解命名实体，忽略数字引用 `&#38;` / `&#160;`。 */
export function namedEntitiesOnly(input) {
  const raw = String(input ?? '');
  const text = raw.replace(/&(nbsp|amp|lt|gt|quot|apos);/gi, (_, n) =>
    ({ nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[n.toLowerCase()],
  );
  const m = SCHEME.exec(text);
  if (!m) return { raw, extracted_url: null, platform: null };
  let end = m.index;
  while (end < text.length && isBody(text[end])) end++;
  return finish(stripAll(text.slice(m.index, end), TRAILING_FULL), raw);
}

/**
 * M13：直接复用 HTML 上下文的宽表解码器（`decodeEntities`，宽表 + 3 轮）。
 * 这是 captain 在审安卓实现时发现的真实陷阱：两处解码器"看起来重复"，
 * 合并后 `&copy;` 会被猜成 ©、`&amp;amp;` 会被解到底 —— URL 语义随即改变。
 */
export function reuseHtmlDecoder(input) {
  const raw = String(input ?? '');
  const text = decodeEntities(raw); // 宽表 + 递归 = URL 上下文的错误规则
  const m = SCHEME.exec(text);
  if (!m) return { raw, extracted_url: null, platform: null };
  let end = m.index;
  while (end < text.length && isBody(text[end])) end++;
  return finish(stripAll(text.slice(m.index, end), TRAILING_FULL), raw);
}

/**
 * M14：用**黑名单**判定 URL 主体（`[^\s"'<>]` + 去零宽 + CJK 截断），
 * 与契约的 ASCII **白名单**只差一个"两边都没显式提到"的字符集：
 * 反引号、反斜杠、§、©、emoji、西里尔文、DEL……
 * 这些字符会被整段吞进 URL 并发给第三方站点。
 *
 * 这正是本任务最后一轮发现的真实分歧：契约写白名单，实现写黑名单，
 * 而语料当时一条都没覆盖这个差集，于是 25/25 全绿却是假的。
 */
const ZERO_WIDTH = /[\u200b-\u200f\ufeff]/g;
const CJK_ONLY = /[\u2e80-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/u;
export function blacklistNotWhitelist(input) {
  const raw = String(input ?? '');
  const text = decodeUrlEntities(raw).replace(ZERO_WIDTH, '');
  const m = /https?:\/\/[^\s"'<>]+/i.exec(text);
  if (!m) return { raw, extracted_url: null, platform: null };
  let c = m[0];
  const cut = c.search(CJK_ONLY);
  if (cut >= 0) c = c.slice(0, cut);
  return finish(stripAll(c, TRAILING_FULL), raw);
}

/**
 * M15：白名单写**过头**——只认 `[A-Za-z0-9/:._?=&%#-]`，把 `~` `|` 等合法 URL 字符也拒了。
 * 这是"黑名单吞字符"的镜像缺陷：两个方向都会改变链接，只是这次丢的是合法内容。
 * `~` 在 RFC 3986 里属 unreserved，`|` 常见于真实分享链接，二者都必须保留。
 */
const OVERSTRICT = /^[A-Za-z0-9/:._?=&%#-]$/;
export function overstrictCharset(input) {
  const b = base(input, { body: (ch) => OVERSTRICT.test(ch) });
  if (!b || b.candidate == null) return { raw: String(input ?? ''), extracted_url: null, platform: null };
  return finish(b.candidate, b.raw);
}

/**
 * M16：要求 host 含点（审查单 B2 的违约写法，安卓侧曾如此）。
 * 契约 §11.2 第5步**明文只要求 host 非空**，并点名 localhost 必须被提取。
 * 这是一种"看起来更严谨"的加严——它把一个契约允许的输入判成 null，
 * 于是同一段粘贴在 Node 侧会走到 provider 并留下 attempts，安卓侧在预检就判死。
 */
export function hostMustContainDot(input) {
  const raw = String(input ?? '');
  const text = decodeUrlEntities(raw);
  const m = SCHEME.exec(text);
  if (!m) return { raw, extracted_url: null, platform: null };
  let end = m.index;
  while (end < text.length && isBody(text[end])) end++;
  const c = stripAll(text.slice(m.index, end), TRAILING_FULL);
  if (!c || c.length <= 'https://'.length) return { raw, extracted_url: null, platform: null };
  let parsed;
  try { parsed = new URL(c); } catch { return { raw, extracted_url: null, platform: null }; }
  if (!parsed.host || !parsed.host.includes('.')) return { raw, extracted_url: null, platform: null };
  return { raw, extracted_url: c, platform: detectPlatform(c) };
}

/**
 * M17：剥左括号（审查单 M8 的违约写法）。表 A 只含右括号，`(` 不在其中。
 */
export const stripLeftParen = (input) =>
  run(input, { trailing: new Set([...TRAILING_FULL, '(']) });

/**
 * M18：模拟**自写解析器**在 authority 为空时直接判 null（审查单 B2 第3个形状）。
 * 对应安卓 `Text.kt:182` `if (authority.isEmpty()) return null`。
 * WHATWG 会把 `https:///x.com` 的前导斜杠折叠后得到 host=`x.com`，
 * 而文本式解析器看到 `https://` 后紧跟 `/` 就认为 authority 为空。
 * 这不是"更严格"，是**与 URL 标准不等价**。
 */
export function rejectEmptyAuthority(input) {
  const got = run(input);
  if (!got.extracted_url) return got;
  // 文本式取 authority：scheme 之后到下一个 / ? # 之前
  const afterScheme = got.extracted_url.replace(/^https?:\/\//i, '');
  const authority = afterScheme.split(/[/?#]/)[0];
  if (authority.length === 0) return { ...got, extracted_url: null, platform: null };
  return got;
}

export const MUTANTS = {
  'no-trailing-strip': noTrailingStrip,
  'cjk-glued-into-url': cjkGluedIntoUrl,
  'any-text-is-link': anyTextIsLink,
  'last-url-wins': lastUrlWins,
  'ascii-whitespace-only': asciiWhitespaceOnly,
  'no-entity-decode': noEntityDecode,
  'no-closer-strip': noCloserStrip,
  'strips-trailing-slash': stripsTrailingSlash,
  'drops-tracking-params': dropsTrackingParams,
  'platform-from-raw-text': platformFromRawText,
  'recursive-entity-decode': recursiveEntityDecode,
  'named-entities-only': namedEntitiesOnly,
  'reuse-html-decoder': reuseHtmlDecoder,
  'blacklist-not-whitelist': blacklistNotWhitelist,
  'overstrict-charset': overstrictCharset,
  'host-must-contain-dot': hostMustContainDot,
  'strip-left-paren': stripLeftParen,
  'reject-empty-authority': rejectEmptyAuthority,
};
