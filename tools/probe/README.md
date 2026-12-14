# tools/probe/ — 解析探针与契约检查器（Node，零依赖）

契约本体见 [`../../contracts/CONTRACT.md`](../../contracts/CONTRACT.md)。
这里只说明怎么跑、每个工具负责什么、以及为什么这样切分。

```bash
node tools/probe/validate.mjs      # 全量门禁：schema + 不变式 + 离线复放 + 限流审计 + 预检
node tools/probe/selftest.mjs      # 变异自检：注入 14 种违规，检查器必须全部拒绝
node tools/probe/resolve.mjs <url> # 线上解析（1 次请求），输出 ResolveResult JSON
```

## 工具矩阵

| 工具 | 联网 | 职责 |
|---|---|---|
| `resolve.mjs` | 可选 | **契约参考实现**。链接 → `ResolveResult` / `ResolveError` |
| `validate.mjs` | 否 | 门禁。schema、不变式、离线复放一致性、限流审计、预检自检 |
| `selftest.mjs` | 否 | 变异测试。证明 `validate.mjs` 不是"永远绿"的摆设 |
| `capture.mjs` | 是 | 采集上游原始字节，写 `fixtures/raw/` |
| `measure-fixtures.mjs` | 否 | 用 ffprobe 实测已下载文件，写 `fixtures/measurements.json` |
| `media.mjs` | 可选 | 单资源下载 + 魔数 + ffprobe，产出 `verified`/`measures` |
| `cases.mjs` | — | 探针用例清单（请求预算的唯一来源） |
| `crosscheck.mjs` | 否 | **交叉验证**：拿契约语料去跑各 shell 的**实际**实现，发现两套实现漂移 |

## 目录

```
tools/probe/
├── resolve.mjs            参考实现（CLI + 可 import）
├── validate.mjs           门禁
├── crosscheck.mjs         契约语料 × 实际实现 的一致性门禁
├── selftest.mjs           变异测试
├── capture.mjs            原始字节采集
├── measure-fixtures.mjs   ffprobe 证据生成
├── media.mjs              单资源测量
├── cases.mjs              用例清单
├── lib/
│   ├── http.mjs           请求（≤1 req/s 单例）+ 请求日志
│   ├── derive.mjs         平台/id/quality/HD 提示的唯一定义
│   ├── entities.mjs       HTML 实体解码 + 文件名白名单净化
│   ├── jwt.mjs            JWT payload 解码（不验签）
│   ├── parse-ajaxsearch.mjs  ajaxSearch HTML 解析（纯函数）
│   ├── errors.mjs         上游 → 契约错误码映射
│   ├── invariants.mjs     契约不变式
│   ├── jsonschema.mjs     最小 JSON Schema 校验器（2020-12 子集）
│   ├── magic.mjs          魔数检测
│   ├── input.mjs          §11 输入归一化参考实现（URL 上下文实体解码：白名单+单层）
│   └── input-mutants.mjs  14 个故意写错的提取器，用来反证语料有牙（仅 selftest 用）
├── artifacts/
│   ├── media/x_676p_gateway.mp4   实测过的媒体文件
│   └── live/live_{a_x,b_douyin}.json  线上运行留档（含 snapshot_ref）
├── .cache/                可丢弃：snapshots/ 与 selftest/ 都是运行产物（删掉不影响门禁）
└── logs/requests.jsonl    请求日志（append-only，限流审计依据）
```

## 设计取舍

**为什么零依赖**：安卓侧要用同一套语料自证一致。如果 Node 用 `ajv`、Kotlin 用别的校验器，
两边对"合法"的定义就会漂。所以 schema 校验器只有 ~200 行，实现的是 schema 用到的那个子集，
两侧都可以照着实现或直接照抄检查清单。

**为什么解析与测量分离**：`resolve.mjs` 只解析、绝不下载；`media.mjs` 只测量、绝不重解析。
两者之间靠 `fixtures/measurements.json` 传递元数据。这样「解析」永远不需要等下载，
「过期」也只有一个固定事务边界（见 CONTRACT.md §4.3）。

**为什么测量可以缓存、URL 不行**：`bytes`/`sha256`/`measures` 描述的是内容，内容不会一小时就变；
`url` 带签名，一小时就死。缓存前者是省流量，缓存后者是必然失败。

**为什么 `quality_source` 有 `provider-metadata` 独一档**：三档的可信度不是线性递减而是**不同种类**——
`measured` 是观测，`derived-url` 是可复核的推导，`provider-metadata` 只是转述。
把转述塞进 `derived-url` 会让消费方误以为证据在自己手里，所以契约单列该档、强制配套
`QUALITY_FROM_PROVIDER_METADATA` 警告，并由 `validate.mjs` 强制"能得到高档就不许用低档"。

**为什么输入归一化要单独一个 crosscheck**：`validate.mjs` 测的是"语料 vs 契约参考实现"，
结构上发现不了"两套实现各自漂移"。而 share-blob bug 的根因正是插件与安卓各写一份、行为不同。
`crosscheck.mjs` 拿**实际发布的实现**去跑契约语料，才补上这个缺口。

### `crosscheck.mjs` 的退出码（CI 依赖，不要改语义）

| 退出码 | 含义 | CI 该怎么做 |
|---|---|---|
| `0` | 所有**可运行**实现都与契约语料一致 | 通过 |
| `1` | 有实现**分歧** | 失败——实现该改；若要改契约，先改 `CONTRACT.md` 再改实现 |
| `2` | **配置/vendor 错误**（语料目录缺失、为空、无法解析） | 失败，但报「打包问题」而非「实现违约」 |

`SKIP`（`unavailable` / `not-runnable`）**不算失败**：开源仓库里没有插件，Kotlin 也无法
由本脚本执行，这两种情况必须让 CI 通过。用 `--informational` 可让分歧也不阻断（仅报告）。

**1 与 2 必须分开**：否则 CI 会把「忘了 vendor `fixtures/`」报成「实现违约」，
让人去改根本没错的代码。

### 单独 vendor `crosscheck.mjs` 时的最小清单

`crosscheck.mjs` 自身**零静态 import**（全部走运行时 `import()`），所以可以直接拷走。但它默认
把 `tools/probe/lib/input.mjs` 当作 `contract-reference`（`required: true`），因此最小集是：

```text
contracts/                      # 契约正文 + 两个 schema（只被当文档，不被代码读）
fixtures/                       # 语料。**不要**带 .cache/演出的 artifacts/media/*.mp4（1.6MB，仅溯源用）
tools/probe/crosscheck.mjs
tools/probe/lib/input.mjs       # ← 下面 3 个是 contract-reference 的最小依赖闭包
tools/probe/lib/derive.mjs
tools/probe/lib/entities.mjs
```

实测（2026-12-09）：只有上述 7 项、无 `.cache`、无 `plugins/`、无 `android-app/` 时，
`crosscheck` 输出 `contract-reference 39/39 AGREE` + `plugin SKIP` + `android SKIP`，**exit 0**。

### 语料文件的字节卫生（`byte-hygiene` 检查）

**来历是一件真实事故**：某次反证实验**直接改了共享语料** `fixtures/input/21-*.json`，
写成 CRLF。语义没变、所有门禁仍全绿，但字节级 SHA 变了
（`B6F8D8C6…` → `92C3117A…`）。而当时 `fixtures/` **未被 git 跟踪**，没有纯净副本可还原。

教训不是"小心点"，而是：**能被静默破坏的东西，必须有检查。**
所以 `validate.mjs` 新增 `byte-hygiene` 类，对 `fixtures/**/*.json` 强制：

| 规则 | 为什么 |
|---|---|
| 不得含 CR（统一 LF） | 跨平台 clone/编辑最容易漂移的一项 |
| 不得有 UTF-8 BOM | Windows 工具默认加，且会让 `JSON.parse` 报莫名的 `unparseable` |
| 必须以换行结尾 | 编辑器差异，`diff` 噪音来源 |

对 `fixtures/input/` **再加一条**：必须等于规范序列化
`JSON.stringify(doc, null, 2) + "\n"`。这批语料是脚本生成的，规范形态确定，因此
**任何外部手改都会被立刻发现**——包括"语义没变、只是行尾不同"这种。

实测四种事故形态全部 `exit=1` 且给出精确原因：CRLF / 缺末尾换行 / BOM / 紧凑单行。

> 语料是**共享的事实基准**。做反证实验时先复制到临时目录再破坏；
> 用破坏证据的方式去验证证据，风险不对等——一次越界就会让下游基于被污染的事实做判断。

**给 t9 的 `.gitattributes`**（实测有效，见下）：

```gitattributes
* text=auto eol=lf
fixtures/** text eol=lf
contracts/** text eol=lf
*.json text eol=lf
```

**实测（2026-12-09，本机 Windows + git）—— 三组对照：**

| 场景 | 结果 |
|---|---|
| 有 `.gitattributes` + `core.autocrlf=true` 克隆 | **纯 LF（CR=0）** ✅ —— `.gitattributes` 压得住 `core.autocrlf` |
| **无** `.gitattributes` + `core.autocrlf=true` 克隆 | **CRLF（CR=3）** ❌ —— 这就是 `04` 那类事故的重现路径 |
| 提交时工作区是 CRLF（有 `.gitattributes`） | 索引 `i/lf`（仓库内正确），但**工作区仍 `w/crlf`** ⚠️ |

**结论：`.gitattributes` 是必需的，且对"克隆侧"充分。** 但有一个残余：

> **贡献者本地编辑并提交 CRLF 时，仓库内的形态是对的（`i/lf`），但他自己的工作区仍是 `w/crlf`。**
> 此时本地跑 `byte-hygiene` 会**变红**（假红——仓库没问题）。

实测的补救路径：

| 命令 | 是否有效 |
|---|---|
| `git reset --hard` | ✅ 有效 |
| 删除文件后 `git checkout -- <file>` | ✅ 有效 |
| `git checkout -- <file>`（单独，不先删） | ❌ **无效**，git 认为工作区已是最新，不重写 |
| `git add --renormalize .` + `git checkout -- .` | ❌ **无效** |

**在 CI 里跑 `byte-hygiene` 是安全的**：CI 每次都是全新 clone，实测克隆出来必为纯 LF。
所以假红只会发生在本地已提交 CRLF 的开发者身上，报错信息里已给出上面两条有效命令。

`fixtures/` 自包含：所有 `snapshot_ref` 都指向 `fixtures/raw/`，无绝对路径、无 `..` 越界。
`contracts/` 不引用 `plugins/` 或 `android-app/`。
`fixtures/measurements.json` 里的 `local_file` 指向一个 mp4，但**没有任何门禁读它**（只校验 JSON 结构），可安全排除。
它依赖其他 owner 的代码，所以**不并入** `validate.mjs`——那边改造期变红不该连累契约门禁。

**为什么有两套实体解码器且不许合并**：URL 上下文要精确还原**资源地址**（白名单、单层；
`&copy;` 不猜、`&amp;amp;` 只解一层），HTML 上下文要读懂**人类文案**（宽表、可递归）。
合并必然破坏一侧。详见 CONTRACT.md §11.2.1。

**为什么合成语料要单独标 `synthetic`**：P2/P3 在本机不可达，`provider-metadata` 档没有真实样本。
门禁允许合成**形状**，但通过 `synthetic: true` 一律禁止其声称证据
（`bytes`/`measures`/`verified` 必须为 null，`snapshot_ref` 必须缺省或为 null），避免"编出来的证据"混进回归基线。

**为什么 `snapshot_ref` 是契约字段**：任何一次线上解析都把上游原始字节落到
`.cache/snapshots/<sha16>.json` 并回填 `snapshot_ref`，于是"线上失败了"这件事可以被离线复放，
不需要再打一次第三方。`validate.mjs` 的 parity 检查就是靠它把 fixture 与解析器钉在一起。

**为什么日志记两个时间戳**：只记完成时刻，8 秒超时后紧接一次快速失败会显示成 77ms 间隔，
看起来像违规。间隔一律按**发起时刻**（`epoch_ms`）计算。

## 关于 `.cache/`：它是缓存，不是判据

`tools/probe/.cache/` 只放**运行产物**，任何门禁都不得依赖它：

| 目录 | 谁写 | 门禁是否读 |
|---|---|---|
| `.cache/snapshots/` | 线上 `resolve.mjs` 自动落盘 | **否**。语料的快照在 `fixtures/raw/`，是契约资产 |
| `.cache/selftest/` | `selftest.mjs`（每轮先 `rmSync`） | **否**。是临时变异体，跑完即弃 |

**反证（2026-12-09 实测）**：`rm -rf tools/probe/.cache`（64 个文件）之后，
`validate` 仍 `168/168` 全绿、`selftest` 仍 `21+18` 全抓 —— 证明门禁不读缓存。
**但** `artifacts/live/*.json` 的 `snapshot_ref` 指向 `.cache`，缓存清掉后它们不再可复放：
`validate` 对这类历史留档记 `stale`（不判红），对 `fixtures/` 缺快照仍**硬失败**。
两者必须区分——否则一次清缓存就会把门禁变红，制造假信号。

## 退出码

| 工具 | 0 | 1 | 2 | 3 |
|---|---|---|---|---|
| `resolve.mjs` | 产出 `ResolveResult` | 内部错误（bug） | 产出 `ResolveError`（契约级失败，不是崩溃） | — |
| `validate.mjs` | 全绿 | 有失败 | — | — |
| `selftest.mjs` | 全部缺陷被抓 | 有漏网 | — | — |
| `media.mjs` | 已测量 | — | 参数错误 | 下载/魔数/体积失败 |

`resolve.mjs` 的 `1` 与 `2` 分开是刻意的：`2` 是**预期内**的业务失败（非法链接、404、
不可达），CI 与调用方不该把它当崩溃；`1` 才代表实现有 bug。

## 常用命令

```bash
# 契约门禁（离线，默认扫 fixtures/ 全目录）
node tools/probe/validate.mjs
node tools/probe/validate.mjs 'fixtures/**/*.json'
node tools/probe/validate.mjs fixtures/positive/a_x.json --no-log --no-selfcheck

# 线上 + 离线各跑一遍，结果应逐字段一致
node tools/probe/resolve.mjs 'https://v.douyin.com/wbFtQ58c5NI/' --out /tmp/live.json
node tools/probe/resolve.mjs --replay fixtures/raw/b_douyin_tikvideo.json

# 断言签名仍然有效（下载引擎在发第一个字节前应调用同一逻辑）
# 预检过期：语料签名在采集后 1 小时内仍有效，所以用注入时钟跨过 exp
node tools/probe/resolve.mjs --replay fixtures/raw/a_x_xdown.json --assert-fresh --now 2026-12-09T07:00:00Z
# -> exit 2 / URL_EXPIRED / retryable=true（只能重解析，不能重试死 URL）

# 测量一个资源
node tools/probe/media.mjs --url '<gateway-url>' --out tools/probe/artifacts/media/x.mp4
node tools/probe/media.mjs --file tools/probe/artifacts/media/x.mp4      # 离线复测
```

## 已知边界

- 只支持 P1（xdown / tikvideo 的 `/api/ajaxSearch`）。P2（yt-dlp）与 P3（原生抓取）
  在本机不可用，链上以 `skipped` 记录，不做实现（CONTRACT.md §8）。
- `assertFresh()` 用的是本机时钟；设备时钟漂移会导致误判，安卓侧应先取网络时间。
- `logs/requests.jsonl` 是 append-only 证据，不随运行清理；换机器/换网络时重开一份更有意义。
