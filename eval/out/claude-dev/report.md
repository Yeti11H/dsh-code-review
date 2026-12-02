# AACR-Bench 评测报告 — claude-dev

> 本文件由 `eval/report.mjs` 从 `eval/out/` 下的产物生成，所有数字均可复现。

## 1. 元信息

| 项 | 值 |
| --- | --- |
| 切分 | claude-dev |
| PR 数（已产出结果） | 19 |
| 有发现的 PR 数 | 6 |
| 匹配容差（行） | 3 |
| 后端 | claude |
| 模型 | claude-opus-5-5 |
| provider | eval |
| 生成时间 | 2026-12-02T08:00:59.145Z |

## 2. 主指标

| 指标 | 值 | 分母口径 |
| --- | --- | --- |
| Precision（全量普查） | 0.714 | TP / (TP + Known_FP + Conflict) = 5 / 7 |
| Recall | 0.039 | 覆盖正样本 / (正样本总数 − 未覆盖文件中的正样本 − 不可达行区间中的正样本) = 6 / 153 |
| F1 | 0.074 | Precision 与 Recall 的调和平均 |
| Recall（仅审查完成的 PR） | 0.062 | 只把中止的 PR 从分母剔除 = 14 个 PR。**这是幸存者偏差口径**，不作为主指标 |
| Precision（含已裁定误报） | 0.714 | 在普查分母上追加 0 条经裁定为误报的未匹配发现 |
| 降级率 | 86.9% | (needs_check + false_positive) / 原始发现总数 = 73 / 84 |
| 重复报告率 | 0.0% | duplicate / (TP + duplicate) = 0 / 5 |

**口径说明**

- `Known_FP` 来自 AACR-Bench 的负样本：专家判定为**错误**的评论。插件在同位置报出问题即为可证伪的误报，因此这部分是**全量普查**，不依赖抽样。
- `Unmatched`（真值中没有的发现）**暂不进 Precision 分母**。它们可能是真值未收录的真实缺陷，需人工裁定后再决定归类。
- 本报告采用**位置匹配**口径（AACR-Bench 官方现行口径为文件级语义覆盖，见 §7）。

**未跑完的 PR 如何计入**

本次有 **5 / 19 个 PR 的审查中止**：Prompt budget exceeded（5 个）。
这些 PR 没有产生任何发现，但它们的正样本**仍然留在 Recall 的分母里**，即算作漏报。
这是刻意的：中止的审查确实什么也没查出来，把它排除在外等于给插件免掉它没做完的活。

| 口径 | 正样本数 | 含义 |
| --- | --- | --- |
| 全部 19 个 PR | 154 | 标注总数。其中 1 条落在插件读不到的行区间里，不进分母 |
| 其中审查完成的 PR | 97 | 只看跑完的 PR 时 Recall 会更高，但那是幸存者偏差 |
| 其中中止的 PR | 57 | 全部算作漏报 |

逐个列出：

| PR | 正样本 | 原因 |
| --- | --- | --- |
| cline/cline#5524 | 9 | Prompt budget exceeded; reduce batch size or business context |
| gofr-dev/gofr#1395 | 8 | Prompt budget exceeded; reduce batch size or business context |
| keycloak/keycloak#37465 | 7 | Prompt budget exceeded; reduce batch size or business context |
| keycloak/keycloak#37504 | 21 | Prompt budget exceeded; reduce batch size or business context |
| ollama/ollama#12185 | 12 | Prompt budget exceeded; reduce batch size or business context |

### 2.1 Recall 按标注上下文层级拆分

Ground Truth 分三个上下文层级标注。只有 `Diff Level` 指向具体改动行，
`File Level` / `Repo Level` 指向整个文件或整个改动——**行级工具在原理上无法命中**。
把三者混在一个分母里，等于用工具够不着的标注去扣它的召回。

| 上下文层级 | 正样本数 | 已命中 | 插件读不到 | 分母 | Recall |
| --- | --- | --- | --- | --- | --- |
| Diff Level | 65 | 1 | 0 | 64 | 0.016 |
| File Level | 61 | 3 | 0 | 61 | 0.049 |
| Repo Level | 28 | 2 | 0 | 28 | 0.071 |

> **读这张表的规矩**：`Diff Level` 是与本工具对齐的那一层，是可比较的数字。
> 合并三层得到的 Recall 是**下界**，因为它把工具无法定位的标注也算进了分母。

## 3. 匹配分桶

| 桶 | 数量 | 含义 |
| --- | --- | --- |
| TP | 5 | 匹配到正样本真值 |
| Known_FP | 1 | 匹配到专家判定为错误的负样本（已知误报） |
| Conflict | 1 | 同一位置同时存在正负样本 |
| Duplicate | 0 | 与另一条发现指向同一真值（重复报告） |
| Unmatched | 4 | 真值中无对应，待人工裁定 |

| 真值侧 | 数量 |
| --- | --- |
| 正样本总数 | 154 |
| 其中被命中 | 6 |
| 其中未被命中 | 147 |
| 落在插件读不到的文件里（不计漏报） | 0 |
| 落在插件读不到的行区间里（不计漏报） | 1 |
| **实际 Recall 分母** | 153 |

## 4. 成本

| 指标 | 值 |
| --- | --- |
| 平均审查轮次 | 0.74 |
| 平均估算 token（字符数 / 4） | 26689 |
| 估算 token 合计 | 507090 |
| 单 PR 平均耗时（秒） | 92.74 |
| 单 PR 耗时中位数（秒） | 87.74 |

> token 为**估算值**（模型请求与响应的总字符数除以 4），不是计费系统的读数。

### 4.1 Provider 读数

| 指标 | 值 |
| --- | --- |
| 计费 token 合计（provider 读数） | 2350302 |
| 单 PR 平均计费 token | 123700 |
| JSON 重试次数 | 3 |
| 证据引用修复次数 | 47 |

> 「JSON 重试」是模型第一次没给出合法 JSON、评测侧重问一次的次数；「证据引用修复」是引用内容与快照一致、但缩进或行号区间不一致而被修正的次数。两者都是**评测侧适配**的计数，不是插件的行为。

## 5. 按语言拆分

| 语言 | PR | TP | Known_FP | Conflict | Unmatched | Precision | Recall |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C# | 1 | 0 | 0 | 0 | 0 | N/A | 0.000 |
| C++ | 3 | 0 | 0 | 0 | 0 | N/A | 0.000 |
| C | 2 | 1 | 0 | 1 | 1 | 0.500 | 0.154 |
| Go | 2 | 0 | 0 | 0 | 0 | N/A | 0.000 |
| Java | 3 | 0 | 0 | 0 | 0 | N/A | 0.000 |
| JavaScript | 1 | 0 | 1 | 0 | 0 | 0.000 | 0.000 |
| PHP | 1 | 0 | 0 | 0 | 0 | N/A | 0.000 |
| Python | 2 | 1 | 0 | 0 | 3 | 1.000 | 0.043 |
| Rust | 1 | 2 | 0 | 0 | 0 | 1.000 | 0.333 |
| TypeScript | 3 | 1 | 0 | 0 | 0 | 1.000 | 0.032 |

## 6. 按 PR 类别拆分

| PR 类别 | PR | TP | Known_FP | Unmatched | Precision | Recall |
| --- | --- | --- | --- | --- | --- | --- |
| Bug Fix | 3 | 2 | 1 | 0 | 0.667 | 0.143 |
| Code Refactoring / Architectural Improvement | 5 | 0 | 0 | 1 | N/A | 0.000 |
| Documentation Update | 1 | 0 | 0 | 0 | N/A | 0.000 |
| New Feature Additions | 5 | 3 | 0 | 3 | 0.750 | 0.082 |
| Performance Optimizations | 2 | 0 | 0 | 0 | N/A | 0.000 |
| Security Patches / Vulnerability Fixes | 2 | 0 | 0 | 0 | N/A | 0.000 |
| Test Suite / CI Enhancements | 1 | 0 | 0 | 0 | N/A | 0.000 |

## 7. 与官方口径的差异

AACR-Bench 官方现行评测口径（`alibaba/aacr-bench` 的 `docs/metrics.md`）是**文件级语义覆盖**：

1. 按文件路径分组，行号只作为给 judge-LLM 的上下文，**不参与硬过滤**；
2. 每条生成的评论调用一次 judge-LLM，与该文件下全部参考评论一起判断，可一对多覆盖；
3. 精确率用贪心去重，只有覆盖了此前未被覆盖的参考评论的生成评论才计入分子。

本报告的位置匹配口径与之不同，差异是：

| 维度 | 本报告（位置匹配） | 官方（文件级语义） |
| --- | --- | --- |
| 行号 | 硬条件，容差 3 行 | 不参与过滤，仅作上下文 |
| 语义 | 不判定，只看位置与类别 | 由 judge-LLM 判定 |
| 一对多 | 不允许，一条发现只配一条真值 | 允许 |
| 负样本 | 用作已知误报判据 | 不使用 |

两套口径不可直接比较数值。位置口径更严格，适合衡量本插件的“逐字校验 + 精确行号”能力；
官方口径更宽松，适合衡量“是否发现了同样的问题”。

## 8. 逐 PR 明细

| PR | 语言 | 正样本 | 负样本 | TP | Known_FP | Conflict | Dup | Unmatched | 轮次 | token |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| astral-sh/uv#11088 | Rust | 6 | 1 | 2 | 0 | 0 | 0 | 0 | 1 | 24053 |
| ClickHouse/ClickHouse#80597 | C++ | 5 | 3 | 0 | 0 | 0 | 0 | 0 | 1 | 23220 |
| cline/cline#5524 | TypeScript | 9 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| comfyanonymous/ComfyUI#7952 | Python | 5 | 2 | 0 | 0 | 0 | 0 | 0 | 1 | 25989 |
| comfyanonymous/ComfyUI#8446 | Python | 18 | 4 | 1 | 0 | 0 | 0 | 3 | 1 | 157425 |
| elastic/elasticsearch#118998 | Java | 1 | 2 | 0 | 0 | 0 | 0 | 0 | 1 | 27244 |
| electron/electron#45671 | C++ | 7 | 5 | 0 | 0 | 0 | 0 | 0 | 1 | 28580 |
| FreeCAD/FreeCAD#22744 | C++ | 3 | 2 | 0 | 0 | 0 | 0 | 0 | 1 | 18524 |
| gofr-dev/gofr#1395 | Go | 8 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| google-gemini/gemini-cli#5793 | TypeScript | 3 | 3 | 0 | 0 | 0 | 0 | 0 | 1 | 23971 |
| immich-app/immich#16893 | TypeScript | 19 | 4 | 1 | 0 | 0 | 0 | 0 | 1 | 59729 |
| keycloak/keycloak#37465 | Java | 7 | 3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| keycloak/keycloak#37504 | Java | 21 | 10 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| mpv-player/mpv#16164 | C | 7 | 3 | 0 | 0 | 0 | 0 | 1 | 1 | 30021 |
| ollama/ollama#12185 | Go | 12 | 4 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| ppy/osu#33423 | C# | 8 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 16588 |
| sveltejs/svelte#16232 | JavaScript | 5 | 2 | 0 | 1 | 0 | 0 | 0 | 1 | 19281 |
| symfony/symfony#60342 | PHP | 4 | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 1771 |
| timescale/timescaledb#7915 | C | 6 | 3 | 1 | 0 | 1 | 0 | 0 | 1 | 50694 |

## 9. 未匹配发现的裁定

尚未进行人工裁定。`Unmatched` 桶的全部发现都还没有进入 Precision 分母，
因此 §2 的 Precision 是一个**下界**（乐观口径）。

执行 `node eval/adjudicate.mjs --split claude-dev` 生成裁定队列，
填入 `decision` 列后再次执行 `--score` 即可得到带区间的误报率估计。

## 10. 已知局限

- `Unmatched` 发现未进 Precision 分母。其规模见 §3；若其中多数实为误报，Precision 会下降。
- 匹配使用位置与类别，未做语义判定，因此同一位置的**不同**质疑可能互相干扰（43 处正负样本同位置）。
- token 为字符数 / 4 的估算，非计费读数。
- 本报告仅覆盖已产出结果的 PR；被跳过（无快照、构造失败）的 PR 未计入。
