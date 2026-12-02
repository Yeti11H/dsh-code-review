# AACR-Bench 数据集：下载、归一化与语义调查

本文件记录 `eval/dataset/fetch-aacr.mjs` 的产物，以及 §2.3 要求的两项调查结论。

## 1. 数据来源与产物

脚本从两个官方发布地址下载原始文件，并逐份记录 sha256：

| 来源 | 文件 | 说明 |
|---|---|---|
| HuggingFace `Alibaba-Aone/aacr-bench` | `data/v1/dataset.json` | 扁平版，每行一条评论（2145 行） |
| HuggingFace `Alibaba-Aone/aacr-bench` | `data/v2/dataset.json` | 扁平版 v2（944 行） |
| GitHub `alibaba/aacr-bench` | `dataset/v1/positive_samples.json` | 嵌套版，按 PR 组织；**官方 evaluator 消费的就是这一份** |
| GitHub `alibaba/aacr-bench` | `dataset/v1/negative_samples.json` | 嵌套版负样本（官方 evaluator 不使用） |
| GitHub `alibaba/aacr-bench` | `dataset/v2/positive_samples.json` | 嵌套版 v2 |
| HuggingFace `Alibaba-Aone/aacr-bench-repos` | `repos/SHA256SUMS` | 50 个仓库快照的校验和清单 |

**完整性校验**：v1/v2 嵌套版的 sha256 与官方 `evaluation/benchmark/*/positive_samples.meta.json`
公布的值一致（`02c8561f…` / `2e83975a…`）。负样本没有官方校验和，脚本记录实际收到的值
`d4e9f5b610033914e5e36b066ee4c6177f037642a011949f68dd4e20bfa77e2b`。

产物：

| 文件 | 内容 |
|---|---|
| `eval/dataset/aacr.jsonl` | 每行一个 PR：`prId`、`repoUrl`、语言、两个 commit、改动行数、PR 类别、`positives[]`、`negatives[]` |
| `eval/dataset/stats.json` | 分布统计 + 位置冲突清单 |
| `eval/dataset/split.json` | 固定种子（20260101）的 dev/test 切分 |
| `eval/dataset/provenance.json` | 下载 URL、sha256、时间戳、各口径计数 |
| `eval/dataset/raw/` | 原始下载文件（已 gitignore） |

## 2. 归一化后的语料规模

| 口径 | 值 |
|---|---:|
| PR 数 | 200 |
| 仓库数 | 50 |
| 正样本（label=1）评论 | 1506 |
| 负样本（label=0）评论 | 639 |
| 正样本 PR 数 | 196（4 个 PR 只有负样本） |
| v2 子集 | 151 个 PR / 944 条评论，全部是 v1 正样本的子集（逐条 verbatim 校验通过） |

### 2.1 两个官方发布之间存在 1 条不一致

扁平 HF 发布与嵌套 GitHub 发布在 **2145 行中有 2144 行完全一致**，唯一分歧是：

```
dbeaver/dbeaver#37564
plugins/org.jkiss.dbeaver.model.rcp/src/org/jkiss/dbeaver/model/navigator/DBNResource.java:428
注释原文完全相同，但 HF flat label=0（incorrect），GitHub nested label=1（correct）
```

因此计数是 1505/640（HF）vs 1506/639（GitHub）。HF dataset card 本身说明 GitHub 嵌套版
"may differ slightly"。**本工程以 GitHub 嵌套版为 canonical**：官方 evaluator 消费它，且它的
sha256 是官方公布的。分歧记录在 `provenance.json` 的 `counts.flatRowsUnmatched` 里，没有静默取舍。

## 3. `note` 与 `is_ai_comment` 的确切语义

### 3.1 `note` —— 评论正文，不含任何标注元数据

数据集 card 描述里 `note` 被列为 "Content of the review comment"。实测确认：

- 2145 条评论的 `note` **全部非空**，去重后 2133 条（少数评论在多个 PR 上重复出现）。
- 全文扫描标注性关键词，`note` 中出现均为**业务正文里的普通词汇**，不是元数据：

  | 关键词 | 出现次数 | 实际语境 |
  |---|---:|---|
  | `correct` | 258 | "correctly handles…" |
  | `incorrect` | 154 | "incorrectly assumes…" |
  | `duplicate` | 61 | "duplicate code…" |
  | `invalid` | 91 | "invalid input…" |
  | `verif` | 91 | "verification…" |
  | `annotat` | 27 | "@JsonProperty annotation" |
  | `latent` | 1 | "accept latent inputs"（扩散模型术语） |
  | `false positive` | 1 | 讨论字符串匹配的缺陷 |
  | `expert` | 1 | "non-expert users" |
  | `pipeline` | 4 | 无关语境 |

**结论：`note` 里没有任何字段可以用来区分"原始 PR 已提出"与"标注管线挖出"的缺陷。**
标注管线的信息只保留在 `is_ai_comment` 和 `source_model` 两个字段里。

### 3.2 `is_ai_comment` —— 标注管线产出 vs 原始 PR 评论

这是唯一可靠的切分依据。数据集 card 明确写：`source_model` 为空表示评论来自 PR review thread。

| | `is_ai_comment=true` | `is_ai_comment=false` |
|---|---|---:|
| 正样本 | 1114 | 392 |
| 负样本 | 483 | 156 |
| 合计 | 1597 | 548 |

- `is_ai_comment == false` **恒等于** `source_model == ""`（实测零例外）。
- `source_model` 取值：`GPT-5.2` / `Claude-Code/Claude-4.5-Sonnet` / `GLM-4.7` /
  `Qwen-Coder-480B` / `Gemini-3-Pro` / `Deepseek-V3.2`（正样本计数），
  负样本里 `GPT-5.2` 占比明显更高（196/639）。

**切分结论**：

- `origin = "pr_review"`（392 正 + 156 负 = 548）：原始 PR 审查线程里已经提出的问题。
- `origin = "ai_pipeline"`（1114 正 + 483 负 = 1597）：标注管线在原始 PR 上**没有**提出的问题。

即 §2.3 要求的 `humanReported` / `latent` 切分**可以干净地做出来**，字段就是 `is_ai_comment`。
规范里担心的"`note` 不足以干净切分"这一风险不存在。

### 3.3 复核：论文的 "+285%" 缺陷覆盖

用上面的切分可以精确复现论文的说法：

```
1506（全部正样本） / 392（原始 PR 已有的正样本） = 3.842  →  +284.2%
```

即论文的"缺陷覆盖比原始 PR 评论多 285%"，分母是**原始 PR 审查线程中被判为正确的评论数（392）**，
不是全部 548 条 PR 评论（用 548 算只有 +174.8%）。这个数字与 MASTER 文档里的说法吻合。

## 4. 真值分布统计

### 4.1 按语言（PR 口径）

| 语言 | PR 数 | 正样本评论 | 负样本评论 |
|---|---:|---:|---:|
| C++ | 34 | 304 | 204 |
| Java | 30 | 213 | 59 |
| TypeScript | 29 | 305 | 117 |
| Python | 22 | 114 | 37 |
| Go | 22 | 174 | 71 |
| C | 19 | 139 | 67 |
| JavaScript | 13 | 112 | 29 |
| PHP | 11 | 41 | 15 |
| Rust | 10 | 59 | 33 |
| C# | 10 | 45 | 7 |
| **合计** | **200** | **1506** | **639** |

C++ 的负样本占比异常高（204/508 = 40%），Rust 次之（36%），C# 最低（13%）。
报告需要按语言拆分，不能只看总体数字（总体负样本占比 29.8%）。

### 4.2 按评论类别

| 类别 | 正样本 | 负样本 |
|---|---:|---:|
| Code Defect | 710 | 312 |
| Maintainability and Readability | 626 | 279 |
| Performance | 117 | 27 |
| Security Vulnerability | 53 | 21 |

注意：AACR-Bench 的 `Security Vulnerability` 是**独立类别**，不是 `Code Defect` 的子类。
规格 §2.4 的映射表把 `Code Defect` 拆成 correctness / security 两支，与数据集的实际结构不一致
——数据集本身已经把安全单列，本工程按上表直接对齐，**无需**"Code Defect 是否为安全问题"的人工判定。

### 4.3 按上下文层级

| 层级 | 正样本 | 负样本 |
|---|---:|---:|
| Diff Level | 754 | 263 |
| File Level | 518 | 226 |
| Repo Level | 234 | 150 |

`Repo Level` 的 234 条正样本是**插件结构上难以命中的部分**：插件审的是工作区改动加相关文件，
不提供跨仓库的调用图。这部分应单独看召回率。

### 4.4 按改动规模（PR 口径）

| 指标 | min | median | mean | max |
|---|---:|---:|---:|---:|
| 改动行数 | 4 | 152.5 | 242.5 | 971 |
| 每 PR 正样本数 | 0 | 5 | 7.53 | 33 |
| 每 PR 涉及文件数 | 1 | 3 | 4.04 | 22 |

改动行数中位数 152.5、最大 971，超过插件 `maxChangedLines` 默认值 500 的 PR 会触发自动分批
（插件自带行为，非评测改动）。

## 5. 数据中已发现的数据质量问题

这些会影响匹配算法，必须在 §4 匹配阶段处理：

1. **43 处位置冲突**：同一 PR 内，`(path, from_line, to_line)` 完全相同的组合上，同时存在一条
   正样本和一条负样本（19 处两者类别还相同）。这些不是数据错误，而是**同一位置上的两种不同
   质疑**，一条被专家判为有效、一条被判为无效。位置匹配无法区分它们，必须靠语义匹配。
   → 匹配算法必须允许一条插件发现命中正样本、同时被负样本命中（记为"命中了一个已知错误"）。
2. **1 处行号倒置**：`FreeCAD/FreeCAD#19411` `src/Mod/TechDraw/App/DrawProjGroup.cpp`
   `from_line=1153 > to_line=1144`。原始数据如此，不是归一化引入的。
   → 行号区间匹配时需容忍倒置，按 `[min, max]` 规整。
3. **140 条正样本**与同 PR 的另一条正样本共享同一 `(path, from_line, to_line)`。
   → 一对一分配时，多条真值可能落在同一位置，不能按位置简单去重。
4. **4 个 PR 只有负样本没有正样本**：`facebook/react#31844`、`nodejs/node#56714`、
   `opencv/opencv#27185`、`vllm-project/vllm#19231`。这些 PR 的召回率分母为 0，
   不能计入整体召回率的分母，但它们的负样本仍然有效。

## 6. 切分

`split.json`，种子 20260101，按语言分层（每种语言按 PR 数比例分配 dev 名额）：

| | dev | test |
|---|---:|---:|
| PR 数 | 20 | 180 |
| 语言分布 | 各语言 8%–12% | 补足 |
| 改动行数 median | 160 | 154 |
| 改动行数 mean | 229 | 244 |
| 每 PR 正样本 mean | 7.7 | 7.5 |
| 属于 v2 子集 | 16 | 135 |

dev 集 PR 清单见 `split.json` 的 `dev` 数组（含语言、正负样本数、改动行数）。

## 7. 官方指标口径（与规格的差异）

读 `alibaba/aacr-bench` 的 `docs/metrics.md` 和 `evaluation/judge.py` 后的结论：

**官方现行口径是"文件级语义覆盖"，不是位置匹配**：

1. 按文件路径分组（规范化后），行号只作为给 judge 的上下文，**不是硬过滤条件**。
2. 每条生成的评论调用一次 judge-LLM，与该文件下**全部**参考评论一起判断，返回它覆盖的参考评论编号
   （一条生成评论可覆盖多条参考评论，one-to-many）。
3. 精确率用贪心去重：只有覆盖了"此前未被覆盖的参考评论"的生成评论计入分子。

即官方指标的 Precision 分母是**全部生成评论**（有效+无效都算），Recall 分母是**全部参考评论**。

被废弃的旧口径（`--use-deprecated-score`）才是规格 §4 描述的那套：`path → side → line(k) → semantic`
四级过滤，`k` 默认 1，行号是硬门。

**这带来两个必须记录的差异**：

- 规格 §4.1 要求位置严格匹配（tol=3 宽容版 + tol=0 严格版都报）。官方现行口径**不看行号**。
  本工程同时实现两套：`match.mjs` 产出位置匹配结果（规格口径，用于本插件的核心卖点——
  "逐字校验 + 精确行号"），报告中同时给出官方口径的对照，说明两者差异。
- 官方口径**不使用负样本**。这正是本工程要用负样本的地方：639 条已知错误的评论，
  提供了**不需要人工复核的误报判据**——插件若在负样本位置上报告了问题，那是一个已知的误报。

## 8. 复现

```bash
node eval/dataset/fetch-aacr.mjs
```

幂等：重新运行会覆盖 `raw/` 与四个产物文件，计数与切分不变（种子固定）。
