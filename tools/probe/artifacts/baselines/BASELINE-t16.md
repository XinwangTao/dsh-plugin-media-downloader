# crosscheck 基线（t16 定稿后）

```json
{
  "baseline_version": "crosscheck-baseline/v1",
  "captured_at": "2026-12-09T08:25:00Z",
  "captured_by": "prober (t16)",
  "purpose": "t17 修复前后的对照基线。契约已按 t16 定稿，实现尚未跟进的部分在此登记。",
  "runnable_now": {
    "command": "node tools/probe/crosscheck.mjs",
    "contract_reference": "39/39 AGREE",
    "plugin": "DIVERGE on 38-empty-scheme-then-url (got https://x.com/a, expected null)",
    "android": "SKIP — Kotlin 无法由本脚本执行"
  },
  "android_baseline_not_reproducible_here": {
    "why": "crosscheck.mjs 只能 import Node 模块；Kotlin 需要 JVM 测试跑同一套 fixtures/input。",
    "authoritative_reference": "review/REVIEW.md §B2 的表：由 reviewer 用 kotlin-compiler-embeddable 编译真实 ResponseText.kt + Text.kt 后跑语料得到，属执行结果而非阅读印象。",
    "expected_divergences_before_t17": [
      {
        "input": "https://localhost:8080/x",
        "contract": "extract",
        "android_actual": "null",
        "reason": "ResponseText.kt:139 host.contains('.')"
      },
      {
        "input": "https://intranet/api",
        "contract": "extract",
        "android_actual": "null",
        "reason": "同上"
      },
      {
        "input": "https:///x.com",
        "contract": "https:///x.com",
        "android_actual": "null",
        "reason": "Text.kt:182 authority.isEmpty() → null，与 WHATWG 不等价"
      },
      {
        "input": "https://x.com/a(",
        "contract": "https://x.com/a(",
        "android_actual": "https://x.com/a",
        "reason": "M8：剥离集多含 '('"
      }
    ],
    "how_t17_proves_it": "新增 InputFixtureTest.kt 读 fixtures/input/*.json 全 39 条；修复后 39/39，且上述 4 条转绿。"
  },
  "post_t16_plugin_todo": {
    "case": "38-empty-scheme-then-url",
    "contract_ruling": "P05：保持 null（契约内部理由见 CONTRACT.md 已知限制 #3）",
    "owner": "t7",
    "action": "插件不要为「首个 scheme 无 body」做回溯搜索；保持 null。"
  }
}
```

---

## 后续更新（2026-12-09T09:15Z，缓存审计时复核）

**t16 记录的 plugin DIVERGE 已消失，且经确认为实时违约而非缓存滞后。**

| 时刻 | plugin 在 `38-empty-scheme-then-url` 上的输出 | crosscheck |
|---|---|---|
| t16 完成时 | `"https://x.com/a"`（违约） | DIVERGE |
| 缓存审计时（plugin-dev 修复后） | `null`（符合契约） | **AGREE 39/39** |

复核方法：直接 import `plugins/media-downloader/src/input.mjs` 跑该条语料，
与 `fixtures/input/38-*.json` 的期望值当场比对，输出 `null` ⇒ 一致。
**不是读旧结果**：同一时刻把语料的期望值改坏，plugin 立刻重新判 DIVERGE（见下）。