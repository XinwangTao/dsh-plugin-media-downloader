// 输入归一化：权威参考实现（CONTRACT.md §11）。
//
// 用户粘贴的不是链接，是分享原文：
//   5.89 复制打开抖音，看看【…】… https://v.douyin.com/wbFtQ58c5NI/ :6pm 05/26 …
// 预检锚定 `^https?://` 会把这条最高频的路径直接判 INVALID_URL（0 请求）。
// 修法不是把预检放宽，而是**先把链接从文本里取出来**，再对取出的候选人跑严格校验。
//
// 这份实现是两侧（Node / Kotlin）对齐的基准：同一份 fixtures/input/ 语料必须让它通过。
// 算法逐字符写死，不留给"实现者自行理解"的空间。

import { decodeEntities } from './entities.mjs';
import { detectPlatform } from './derive.mjs';

const SCHEME = /https?:\/\//i;

/**
 * URL body 只允许 **可打印 ASCII**（0x21–0x7E）去掉这些包围/转义字符。
 *
 * 为什么用「ASCII 白名单」而不是「空白分隔符清单」——这是本任务最重要的一条：
 * Java/Kotlin 的 `\s` 是 **ASCII-only**，JavaScript 的 `\s` **含 Unicode 空白**。
 * 两侧都写 `\s`，行为就不同：同一段 `…/abc　后面的话`，JS 截断正确，
 * Kotlin 会把 `　后面的话` 一起吃进 URL —— 等于把用户中文发给第三方站点。
 * 而且 JS 的 `\s` 又不含 U+200B（零宽空格），照抄清单仍会漏。
 *
 * 用 ASCII 白名单就**不存在这个问题**：`\s` 一词不再出现，任何非 ASCII 字符
 * （CJK、emoji、U+3000、U+00A0、U+2000–U+200A、U+202F、U+205F、U+FEFF、U+200B…）
 * 一律终止。CONTRACT.md §11.2 给出等价的分隔符清单，但规范正文以本规则为准：
 * 涉及的语言里没有一种会把它写偏。
 *
 * 代价（明确接受）：百分号编码前的非 ASCII 路径（`…/wiki/中文`）会被截断。
 * 本工具只面向短视频平台，其 URL 全为 ASCII；在这里选择"宁可截断"更安全。
 */
const BODY_EXCLUDED = new Set(['"', "'", '<', '>', '`', '\\']);

function isUrlBodyChar(ch) {
  const cp = ch.codePointAt(0);
  if (cp < 0x21 || cp > 0x7e) return false; // 空格、控制符、所有非 ASCII
  return !BODY_EXCLUDED.has(ch);
}

/** 句末标点 + 收尾括号：出现在 URL 末尾时属于句子，不属于链接。 */
// `)` `]` `}` 按 captain 裁决**无条件剥离**。取舍写在 CONTRACT.md §11.3：
// `https://en.wikipedia.org/wiki/Foo_(bar)` 会被剥成 `...Foo_(bar`，即丢失结尾括号。
// 理由：本工具只面向短视频平台，其 URL 不以右括号结尾；而这套规则在 Kotlin 里
// 只需一行字符集，不会写偏。"两个实现绝不会分歧"优先于"覆盖一个到不了的边界"。
const TRAILING_PUNCT = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', '>', '"', "'"]);

/**
 * 剥离尾部噪音，直到稳定。
 * 注意：因为 body 字符集不含非 ASCII，中文标点（`。，、；：！？）」』】》〉…·`）
 * 在这里根本不会出现——它们已是终止符。本函数只处理 ASCII 句末标点与右括号。
 */
function stripTrailingNoise(s) {
  let out = s;
  for (;;) {
    const last = out[out.length - 1];
    if (!last) return out;
    if (!TRAILING_PUNCT.has(last)) return out;
    out = out.slice(0, -1);
  }
}

/**
 * URL 上下文专用的实体解码器——**白名单，单层**。
 *
 * 它与 `entities.mjs` 的 `decodeEntities()`（HTML 文本上下文，宽表 + 递归）**规则相反**，
 * 而且必须相反：
 *
 * | 上下文 | 递归 | 命名实体 | 目标 |
 * |---|---|---|---|
 * | URL 提取（本函数） | 单层 | 只认 amp/nbsp + 数字 38/160 | 精确还原**资源地址** |
 * | 标签归一化（decodeEntities） | 可递归 | 宽表 | 读懂**人类文案** |
 *
 * 为什么 URL 侧不能猜实体：用户贴的 `?t=&copy;x` 里 `&copy;` 可能是字面量。
 * 把它猜成 `©`（非 ASCII）会让提取在这里截断成 `?t=`，**等于替用户改写链接**
 * 并把它指向另一个资源。未知实体一律原样保留。
 *
 * 为什么单层：`&amp;amp;` 必须得到 `&amp;`。再解一层会把用户字面写的 `&amp;`
 * 改写成 `&`，改变语义并制造新的等价类（同一地址因转义层数不同而变成多个串）。
 *
 * ⚠️ **禁止把两个解码器合并。** 看起来是重复代码，实际是两种语义：
 * 一个在还原资源的地址，一个在还原人类的文字。
 */
const URL_ENTITY = /&(amp|nbsp|#0*38|#0*160|#x0*26|#x0*a0);/gi;

const URL_ENTITY_MAP = {
  amp: '&',
  nbsp: '\u00a0',
  '#38': '&',
  '#160': '\u00a0',
  '#x26': '&',
  '#xa0': '\u00a0',
};

export function decodeUrlEntities(text) {
  // String.replace 是单趟扫描：替换结果不会被再次扫描，因此天然"只解一层"。
  return text.replace(URL_ENTITY, (match, body) => {
    const key = body.toLowerCase().replace(/^#0+/, '#');
    return URL_ENTITY_MAP[key] ?? match;
  });
}

/**
 * @param {unknown} input 用户原文（可能含前后空格、中文、表情、多行、实体残留）
 * @returns {{raw: string, extracted_url: string|null, platform: string|null, reason: string|null}}
 *   `raw` 永远原样回显（不 trim、不解码），便于上层把用户输入记进错误详情。
 */
export function extractFirstUrl(input) {
  const raw = typeof input === 'string' ? input : '';
  // 注：解码轮次固定为 1（见下方步骤 1），不得改成多轮。

  // 1) 实体先解码：白名单 + 单层（见 decodeUrlEntities）。
  //    - `&nbsp;` / `&#160;` / `&#xa0;` → U+00A0（非 ASCII ⇒ 天然终止符）
  //    - `&amp;` / `&#38;` / `&#x26;` → `&`（否则查询串会变成 `amp;c=2`，是另一个资源）
  //    - `&amp;amp;` → `&amp;`（**不是** `&`）
  //    - `&copy;` / `&lt;` 等**不认识的一律原样保留**，绝不猜
  //    只对"匹配用的副本"解码，`raw` 保持原样。
  const text = decodeUrlEntities(raw);
  if (text.trim() === '') return { raw, extracted_url: null, platform: null, reason: 'input is empty' };

  // 2) 取**第一个** http(s) 起点的出现位置。不取最后一个：URL 自身可能带
  //    `?`/`&` 或 `%2F` 编码的链接，越靠后的"链接"越可能是噪音。
  const m = SCHEME.exec(text);
  if (!m) return { raw, extracted_url: null, platform: null, reason: 'no http(s) scheme in the input' };

  // 3) 从 scheme 起点按字符集向后消费。
  let end = m.index;
  while (end < text.length && isUrlBodyChar(text[end])) end++;
  let candidate = text.slice(m.index, end);

  // 4) 尾部净化。
  candidate = stripTrailingNoise(candidate);

  // 5) 长度与可解析性：`https://` 本身不是链接。
  if (candidate.length <= 'https://'.length) {
    return { raw, extracted_url: null, platform: null, reason: 'the scheme is not followed by a host' };
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { raw, extracted_url: null, platform: null, reason: 'the matched text is not a parseable url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { raw, extracted_url: null, platform: null, reason: `unsupported scheme ${parsed.protocol}` };
  }
  // 6) host 必须非空。这里**不**要求 host 含 `.`：那会多出一条两侧都要记的规则，
  //    而且未知域名本来就该落 UNKNOWN 链由 provider 判定（§11.4 红线）。
  if (!parsed.host) {
    return { raw, extracted_url: null, platform: null, reason: 'the url has no host' };
  }

  // 7) platform **只**由提取出的 URL 的 host 判定，绝不看原文。
  //    注意：这不等于放行任意域名——未知平台仍然落到 UNKNOWN 链（§11.4）。
  return { raw, extracted_url: candidate, platform: detectPlatform(candidate), reason: null };
}

/** 上层记录用的三元组（成功值/错误信封都带这三个字段）。 */
export function describeInput(extracted) {
  return {
    input_raw: extracted.raw,
    extracted_url: extracted.extracted_url,
    input_platform: extracted.platform,
  };
}
