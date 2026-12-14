# dsh-plugin-media-downloader

[![ci](https://github.com/XinwangTao/dsh-plugin-media-downloader/actions/workflows/ci.yml/badge.svg)](https://github.com/XinwangTao/dsh-plugin-media-downloader/actions/workflows/ci.yml)

一个 [DeepSeek Harness](https://github.com/deepseek-ai) 插件：把一条**公开**短视频链接，在一次事务里解析并下载到本地。
A DeepSeek Harness plugin that resolves a **public** short-video link and downloads it in one transaction.

- 中文说明见 [中文](#中文)
- English documentation: [English](#english)

---

## 中文

### 一句话定位

用户粘贴的是分享文本，不是链接；拿到的是一条**一小时后就会失效的签名 URL**。这个插件把「提取 → 解析 → 传输 → 落地 → 呈现」做成一次事务：签名 URL 拿到就立刻用、绝不缓存，落盘前必须通过魔数校验与容器探测。同一个核心同时供 DSH 工具和命令行使用，App 版本共享同一份契约与语料。

### 架构

```
              5 个动作：input ──▶ resolve ──▶ transfer ──▶ land ──▶ present
                          │          │            │          │
L4 契约层（定义全部）       └──────────┴────────────┴──────────┘
             contracts/CONTRACT.md · resolve-{result,error}.schema.json
             fixtures/（39 条输入语料 + 正负样本）· crosscheck / jwt 门禁
L3 薄壳层（入口）          DSH 工具 media_download · CLI media-dl · 可编程 API
L2 引擎层（中间两个动作）   transfer：Range 续传 · 重定向 ≤5 · 退避 ≤3 · 单并发
                          land：    魔数校验 · ffprobe 容器探测 · .part 原子改名
L1 解析层（最下）          P1 站点 API ─▶ P2 本地 yt-dlp ─▶ P3 原生页面抓取
                          （xdown.app / tikvideo.app /api/ajaxSearch；可用性 326 为结构性判定）
```

四层之间只共享**契约与语料**，不共享代码：Node 与 Kotlin 各写一份实现，靠 `fixtures/input/` 的同一套语料 + `crosscheck` 抓漂移。

### 安装

**作为 DSH 插件（本地链接）**

```bash
git clone https://github.com/XinwangTao/dsh-plugin-media-downloader.git
cd dsh-plugin-media-downloader
pnpm install
```

然后把它链接进 DSH profile（`plugin_manager` 接受一个目录/包名），或在 profile 的 bundle 配置里加入
`cordis.patch.yml` 中声明的那一行：

```yaml
- insert:
    - id: media-downloader
      name: dsh-plugin-media-downloader
      config: {}
```

插件只声明一个服务依赖（`inject = ['tools']`），注册一个工具：`media_download`。
不需要构建步骤：DSH 直接加载 `index.js`，`pnpm build` 只做严格类型检查。

**作为命令行工具**

```bash
pnpm install
node bin/media-dl.mjs --help      # 或 pnpm exec media-dl
```

**运行时外部依赖（都可选）**

| 依赖 | 用途 | 缺失时 |
|---|---|---|
| `ffprobe` | 实测容器/分辨率（`quality_source=measured`） | 仍可落盘（魔数校验不依赖它），质量降级为 URL 推导值 |
| `yt-dlp` + `python` | P2：任意站点、以及音视频分离的 DASH 流 | P2 跳过，链继续到 P3 |
| `ffmpeg` | P2 合并音视频 | 分离流会明确报 `P2_REQUIRES_FFMPEG`，不会悄悄给一个无声文件 |

### 用法

**1) 直接粘贴整段分享文本（真实用户路径）**

抖音/TikTok/X 的分享产物是整段文本，`5.89 复制打开抖音…` 开头。插件先提取链接，再做严格校验：

```bash
node bin/media-dl.mjs '5.89 复制打开抖音，看看【The wang的作品】大肥鱼AI助力，一张图就能画PCB✨ 我用大肥鱼A... https://v.douyin.com/wbFtQ58c5NI/ :6pm 05/26 Q@K.Ji kcN:/'
```

**2) 裸链接 + 指定档位**

```bash
node bin/media-dl.mjs 'https://x.com/0xKapri/status/2128999229636891005' --quality 480
```

`--quality` 接受 `best`（默认）、数字或 `'<n>p'`、以及 `audio`。
注意：**契约里的 quality 是画面短边**（480×676 的片子是 480），而上游标签写的是长边（`Download MP4 (676p)`）。
传 `676p` 也能命中同一个文件，结果里的 `selection.note` 会说明这次匹配。

**3) 作为 DSH 工具**

在 DSH 会话里直接说「下载这个：<粘贴分享文本>」，模型会调用：

```json
{
  "url": "5.89 复制打开抖音…https://v.douyin.com/wbFtQ58c5NI/ :6pm…",
  "quality": "best"
}
```

返回值是契约里的 `ResolveResult`，失败时是 `ResolveError` 信封（`INVALID_URL` / `NOT_FOUND` / `PRIVATE` /
`NETWORK_UNREACHABLE` / `RATE_LIMITED` / `EXTRACTION_FAILED` / `URL_EXPIRED`），模型按 `error.code` 与
`error.retryable` 决定下一步，而不是解析散文。

**4) 离线复放（不联网、不花请求）**

```bash
node bin/media-dl.mjs --replay fixtures/raw/a_x_xdown.json --quality 480
node examples/offline-resolve.mjs            # 只看解析结果，不下载
node examples/offline-resolve.mjs --json     # 完整 ResolveResult
```

**5) 作为库**

```js
import { downloadOne } from 'dsh-plugin-media-downloader';

const outcome = await downloadOne({ url: shareText, quality: 'best', outDir: 'dl' });
```

结果形状（节选）：

```json
{
  "schema_version": "resolve-result/v1",
  "ok": true,
  "source_url": "https://x.com/0xKapri/status/2128999229636891005",
  "platform": "x",
  "id": "2128999229636891005",
  "expires_at": "2026-12-09T05:06:47Z",
  "ttl_s": 3600,
  "assets": [
    { "quality": 2160, "quality_source": "derived-url", "label": "Download MP4 (3050p)", "ext": "mp4", "bytes": null },
    { "quality": 480,  "quality_source": "derived-url", "label": "Download MP4 (676p)",  "ext": "mp4", "bytes": null }
  ],
  "download": { "path": "dl/x/2128999229636891005_480p.mp4", "bytes": 1638847, "magic": [{ "name": "ftyp" }], "ffprobe": { "video_codec": "h264", "width": 480, "height": 676 } }
}
```

多资源帖子（图集 / 视频+背景音乐）用 `group` 与 `role` 表达：

```json
"assets": [
  { "quality": 720, "label": "Download MP4 [1]", "ext": "mp4", "source_url": "…" },
  { "quality": 576, "label": "Download MP4 HD",  "ext": "mp4", "source_url": "…" },
  { "label": "Download MP3", "ext": "mp3", "group": 1, "source_url": "…" }
]
```

- **`group`**（默认 `0`，为 0 时**不写出**）：同一 `group` = 同一份内容的可选档位（挑一个），
  不同 `group` = 彼此独立的资源（图集的每张图、独立背景音乐），各自都要给用户。
- **`role`**（默认 `"main"`，为 `"main"` 时**不写出**）：`"cover"` 表示这是海报/缩略图，
  不是可下载的档位。

判定 `"cover"` 需要**两个**条件同时成立：`source_url` 与结果的 `cover` 完全相同，
**且**该 `group` 内存在非画面主体（`mp4`/`webm`/`m4a`/`mp3`）。第二个条件不能省：
纯图集没有视频缩略图，它的 `cover` 就是**第一张图本身**，只按「与 cover 同源」判定
会把这张图移出下载列表，让两图帖子只剩一张——比原 bug 更糟。

因为两者都有默认值且缺省即省略，单资源结果与 1.0.0 **逐字节相同**。

### 支持的平台与已知限制

**平台**：X/Twitter、抖音（含 `v.douyin.com` 短链）、TikTok；其余站点由 P2 覆盖（取决于本机 yt-dlp 是否支持）。

**已知限制（如实列出，不粉饰）**

1. **P2 依赖网络可达性**：yt-dlp 需要能连到目标站点。受限网络下它可能解析不出来，此时链条会降级到 P3。
2. **X / Instagram / YouTube 在受限网络需要第三方网关**：这些平台的 CDN 域在本机可能被重置（`TLS reset` / `WinError 10054`）。
   解析层因此是可插拔的 provider 链——站点 API 只是其中一环，不是唯一路径。
3. **尾部 `)` 会被剥离**：`https://en.wikipedia.org/wiki/Foo_(bar)` 会被提取成 `…/Foo_(bar`。
   这是刻意取舍：短视频平台的 URL 不以右括号结尾，而「右括号无条件剥离」是两侧实现唯一不会写偏的规则
   （见 `contracts/CONTRACT.md` §11.3）。
4. **非 ASCII 路径会截断**：URL 主体按可打印 ASCII 白名单判定，`…/wiki/中文` 会在中文处终止。短视频平台 URL 全为 ASCII。
5. **SSRF 门控只看 host 字面量**，不做 DNS 解析：`http://evil.example/` 若解析到 `127.0.0.1` 仍会通过。
6. **签名 URL 一小时过期**：失败后必须**重新解析**，禁止重试死 URL（`URL_EXPIRED` + `retryable: true` 的含义是「重跑整个事务」）。
7. **不缓存 URL**：只缓存元数据（文件名/字节数/sha256/分辨率），缓存键里不出现 URL。

### 验证

```bash
pnpm build        # tsc 严格类型检查（0 error）
pnpm test         # vitest 单测 + 引擎/硬化/加载套件，全部离线
pnpm crosscheck   # 契约语料 × 本仓库提取器
pnpm check:jwt    # fixtures 里的 JWT 必须全是占位符（语义断言，不是 grep）
pnpm validate:probe  # 契约校验器：schema / invariants / byte-hygiene / jwt-redaction
pnpm verify       # 以上五项
node examples/offline-resolve.mjs
```

`crosscheck` 的退出码是三种含义，CI 分开处理（不要合并）：

| 退出码 | 含义 | 该改什么 |
|---|---|---|
| `0` | 所有可运行实现都与契约语料一致 | — |
| `1` | **实现分歧**：实现真的违约 | 改 `src/input.mjs`，或先改 `CONTRACT.md` §11 再重新生成语料 |
| `2` | **打包/目录错误**：语料缺失、为空、无法解析 | 检查 `fixtures/input/` 是否被完整 vendor 进来 |

把 `2` 当成 `1` 报，会让人去改一份根本没错的代码——所以它单独一个码。

`check:jwt` 是语义断言而不是 `grep eyJ`：JWT 的 header/payload 是 JSON 的 base64url，
**任何** JWT（真的或占位的）都以 `eyJ` 开头，所以那个正则永远不可能归零。真正的判据是
「签名段是不是占位符」——每个 token 的签名必须正好是 43 个 `A`，否则视为凭据泄漏。

### 仓库结构

```
index.js                     DSH 插件入口（apply + inject）
src/                         解析、下载、校验、错误映射（JSDoc 类型，tsc strict 校验）
bin/media-dl.mjs             CLI
contracts/                   CONTRACT.md + resolve-result / resolve-error schema（vendored，只读）
fixtures/input/              39 条输入归一化语料（每条带 provenance）
fixtures/{positive,negative,raw}/  解析结果基线 + 可复放的 provider 快照
fixtures/media/sample.mp4    本地 ffmpeg 生成的合成 h264 片段（唯一媒体文件）
tools/probe/                 契约参考实现 + 回放解析器（vendored）
tools/crosscheck-input.mjs   语料 × 实现的一致性门禁（三种退出码）
tests/                       vitest 单测 + 引擎/硬化/加载套件 + 合成媒体 fixture
examples/offline-resolve.mjs 不联网的最小示例
docs/DETAIL.md               实现细节与取舍
```

### 合规与免责声明（重要）

本项目的定位是**下载用户本来就有权观看的公开内容**：

- 仅解析**公开**内容；不处理私密/付费/登录墙后的内容（遇到登录墙会返回 `EXTRACTION_FAILED`，不伪造媒体）。
- **不托管任何媒体**：仓库里唯一的媒体文件是本地 ffmpeg 生成的合成测试片段，不含任何上游内容。
- **不含可用凭据**：`fixtures/` 来自真实抓取，但每个签名 URL 的签名段都被替换为 43 个 `A` 的占位符；
  三段结构与 claims（`url`/`filename`/`nbf`/`iat`/`exp`）保留以便审计，token 不可用。
  门禁是语义断言（`pnpm check:jwt`），不是 `grep eyJ`——后者对任何 JWT 都成立，永远无法归零。
- **不绕过 DRM**：不做密钥提取、不做解密、不破解任何访问控制。
- **不做批量抓取**：默认单并发、每次请求间隔 ≥1s、失败退避 ≤3 次；不要用它批量采集。
- **与 TikTok / 抖音 / X / Twitter 无任何关联**，未经其授权或背书；相关商标归各自所有者。
- 解析依赖第三方站点（如 xdown.app / tikvideo.app）的公开接口，这些接口可能随时改版或失效，本项目不保证可用性。
- 使用者自行确保其行为**符合当地法律与目标平台的服务条款（ToS）**；作者不对使用者的行为负责。

### 许可

MIT，见 [LICENSE](LICENSE)。按「现状」提供，不附带任何担保；使用风险由使用者自担。

---

## English

### What it is

People paste a share-sheet blob, not a URL, and what a provider hands back is a **signed media URL that dies in about an hour**. This plugin makes `input → resolve → transfer → land → present` a single transaction: the signed URL is used immediately and never cached, and nothing lands on disk without magic-number verification and a container probe. The same core powers the DSH tool and the CLI; the Android-shell sibling shares this contract and corpus, not code.

### Architecture

```
              5 actions: input ──▶ resolve ──▶ transfer ──▶ land ──▶ present
                         │          │            │          │
L4 contract (defines all) └──────────┴────────────┴──────────┘
             CONTRACT.md · resolve-{result,error}.schema.json
             fixtures/ (39-case input corpus + positive/negative samples) · crosscheck / jwt gates
L3 shells (entry)          DSH tool media_download · CLI media-dl · programmatic API
L2 engine (the middle two) transfer: Range resume · redirects ≤5 · backoff ≤3 · single concurrency
                           land:     magic-number check · ffprobe · atomic .part → final rename
L1 providers (bottom)      P1 site API ─▶ P2 local yt-dlp ─▶ P3 native page scrape
```

### Install

```bash
git clone https://github.com/XinwangTao/dsh-plugin-media-downloader.git
cd dsh-plugin-media-downloader
pnpm install
```

Register it in a DSH profile as a bundle (`cordis.patch.yml` declares the row), or link the
directory through `plugin_manager`. The plugin injects exactly one service (`tools`) and registers
exactly one tool, `media_download`.

There is no compile step: DSH loads `index.js` directly, and `pnpm build` runs `tsc` with
`checkJs`/`strict`/`noUncheckedIndexedAccess`/`exactOptionalPropertyTypes` over the JSDoc types.

External runtime dependencies are optional: `ffprobe` (container measurement), `yt-dlp` + `python`
(provider P2), `ffmpeg` (merging separate audio/video streams). Missing ones degrade the result,
they never produce a silently broken file.

### Usage

```bash
# The real user path: paste the whole share text
node bin/media-dl.mjs '5.89 复制打开抖音，看看【…】… https://v.douyin.com/wbFtQ58c5NI/ :6pm 05/26 Q@K.Ji kcN:/'

# A bare link, a specific rendition
node bin/media-dl.mjs 'https://x.com/0xKapri/status/2128999229636891005' --quality 480

# Offline replay: no network, no request spent
node bin/media-dl.mjs --replay fixtures/raw/a_x_xdown.json --quality 480
node examples/offline-resolve.mjs
```

As a DSH tool, the model calls `media_download` with `{ "url": "<whatever the user pasted>", "quality": "best" }`.
Success returns the contract's `ResolveResult`; failure returns the `ResolveError` envelope so the
model can branch on `error.code` / `error.retryable` instead of parsing prose.

`--quality` accepts `best` (default), a number, `'<n>p'`, or `audio`. Quality is the frame **short**
side (480×676 is 480), while upstream labels advertise the long side (`Download MP4 (676p)`); asking
for `676p` selects the same file and `selection.note` records why.

### Supported platforms and known limitations

Platforms: X/Twitter, Douyin (including `v.douyin.com` short links), TikTok; anything else goes
through P2 (`yt-dlp`), subject to its own site support.

1. **P2 needs network reachability.** In restricted networks `yt-dlp` may fail to resolve; the chain
   then falls back to P3 (native page scrape).
2. **X / Instagram / YouTube may need a third-party gateway** where their CDNs are blocked. That is
   why parsing is a pluggable provider chain rather than one hard-coded API.
3. **A trailing `)` is stripped**: `…/Foo_(bar)` becomes `…/Foo_(bar`. Deliberate — short-video URLs
   never end in a closing bracket, and "always strip closing brackets" is the one rule that cannot
   drift between implementations (`CONTRACT.md` §11.3).
4. **Non-ASCII paths are truncated**: the URL body is a printable-ASCII whitelist, so `…/wiki/中文`
   stops at the first CJK character. Short-video URLs are ASCII.
5. **The SSRF gate checks the host literal only** and does not resolve DNS.
6. **Signed URLs expire in ~1 h.** After a failure, re-resolve; never retry a dead URL.
   `URL_EXPIRED` + `retryable: true` means "re-run the whole transaction".
7. **URLs are never cached.** Only metadata (filename, bytes, sha256, frame geometry) is reusable.

### Verify

```bash
pnpm build        # strict type check, 0 errors
pnpm test         # vitest units + engine/hardening/load suites, fully offline
pnpm crosscheck   # contract corpus × this repository's extractor
pnpm check:jwt    # every JWT in the tree must be a placeholder (semantic, not grep)
pnpm validate:probe  # contract validator: schema / invariants / byte hygiene / jwt-redaction
pnpm verify       # all five
```

`crosscheck` exit codes carry three different meanings and CI treats them separately:
`0` agree · `1` **implementation divergence** (fix the code, or change the contract first) ·
`2` **vendoring/layout error** (the corpus is missing, empty or unparseable — a packaging problem,
not a bug in the code). Collapsing `2` into `1` sends people to debug code that is fine.

`check:jwt` is semantic rather than `grep eyJ`: a JWT's header/payload are base64url of JSON, so
*every* JWT starts with `eyJ` and that pattern can never reach zero. The property that matters is
whether the signature is the 43 × `A` placeholder; anything else is treated as a leaked credential.

### Repository layout

See the Chinese section above; the short version: `src/` is the engine, `contracts/` + `fixtures/` are
the shared contract layer, `tools/probe/` is the vendored reference implementation and replay
resolver, `tests/` holds the offline suites, `examples/` shows the no-network resolve path.

### Compliance and disclaimer

This project is for **public content the user is already entitled to watch**:

- Only **public** content is resolved. Private / paid / login-walled content is not handled
  (a login wall yields `EXTRACTION_FAILED`; no media is invented).
- **No media is hosted.** The only media file in this repository is a synthetic clip generated
  locally with ffmpeg; no upstream content is distributed.
- **No usable credential ships.** The fixtures are real captured responses, but every signed URL's
  signature segment was replaced by 43 × `A`; the three-part structure and claims are kept for
  auditability, and the token no longer works. The gate is semantic (`pnpm check:jwt`), not
  `grep eyJ` — the latter matches every JWT, real or placeholder, and can never reach zero.
- **No DRM is circumvented.** No key extraction, no decryption, no access-control bypass.
- **No bulk scraping.** Single concurrency, ≥1 s between requests, ≤3 backoff attempts. Please do
  not use it to mass-collect content.
- **Not affiliated with TikTok, Douyin, X or Twitter**, and not endorsed by them. All trademarks
  belong to their owners.
- Resolution depends on third-party public endpoints (e.g. xdown.app / tikvideo.app) that may change
  or disappear at any time. No availability guarantee is made.
- **You are responsible for complying with local law and each platform's Terms of Service.** The
  authors are not responsible for what users do with this tool.

### License

MIT — see [LICENSE](LICENSE). Provided "as is", without warranty of any kind; use at your own risk.
