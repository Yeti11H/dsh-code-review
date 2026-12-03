# 面试材料总清单

> 这份文件回答一个问题：**面试前我到底要看哪些东西、按什么顺序看、每份解决什么问题。**
>
> 仓库：`dsh-code-review`　|　切分：dev（19 个 PR）　|　模型：`claude-opus-5-5`
>　|　种子：`20260101`　|　基线时间：2026-12-03
>
> **所有数字都是脚本生成的。** 想确认它们没变，跑：
> ```bash
> node eval/report.mjs --split claude-dev && node eval/summary.mjs --split claude-dev
> ```

---

## 一、必看（按顺序，约 90 分钟）

### 1. `eval/out/claude-dev/TALK_TRACK.md` — 讲稿本体（**先看这个**）

**为什么先看**：这是唯一一份「照着念就能讲」的文档。前面所有的数字都是为了支撑它。

| 节 | 讲什么 | 什么时候用 |
|---|---|---|
| §0 开场 | 30 秒版本：直接报数字 | 面试官刚坐下时 |
| §1 | 三十秒版本表格 | 时间只够讲一句时 |
| §2 两分钟版本 | **主菜** | 主力讲述 |
| §3 追问 | 6 个高频问题的准备答案 | 面试官往深里问 |
| §4 | 三个必须记住的点 | 讲完自己复盘 |
| §5 | 别踩的坑（别说 / 说） | 讲之前最后扫一眼 |
| §6 | 数字速查表 | 临场被问数字时低头看 |
| §7 | 被问「下一步做什么」 | 结尾 |

**读法**：先通读一遍，然后**把 §0 和 §6 背下来**，其余的理解就行。

---

### 2. `eval/out/claude-dev/report.md` — 正式报告（10 节）

面试官说「给我看看你的报告」时翻这份。

| 节 | 内容 | 值得看的点 |
|---|---|---|
| §1 元信息 | 模型、切分、种子、口径 | 证明是一次有记录的跑批，不是手挑的 |
| §2 **主指标** | Precision / Recall / F1 + 分母 | **必看**——每个数字后面都有公式 |
| §2 | 未跑完的 PR 怎么计入 | 中止的 PR 正样本**留在分母**里（不给插件免债） |
| §2.1 | Recall 按标注层级拆分 | `Diff Level` 才是与行级工具对齐的那一层 |
| §3 匹配分桶 | TP / Known_FP / Conflict / Dup / Unmatched | 每桶的判据 |
| §4 成本 | token、每 PR 秒数 | 说明这是可复现的，不是手工的 |
| §5–6 | 按语言 / 按 PR 类别拆分 | 被问「哪些场景表现好」时用 |
| §7 与官方口径的差异 | AACR-Bench 官方是文件级语义覆盖 | **主动说明**你在用更严的位置匹配 |
| §8 逐 PR 明细 | 19 个 PR 逐条 | 被要求举例时翻 |
| §9 裁定 | 4 条未匹配发现的人工裁定 + 全量/抽样的区别 | 讲「我为什么敢给这个区间」 |
| §10 已知局限 | **诚实清单** | **必看**——主动讲局限比被问出来强 |

---

### 3. `docs/EVALUATION_METHODOLOGY.md` — 方法论（12 节，约 1200 行）

面试官问「你这套方法怎么设计的」时翻这份。**不用通读**，按需查。

| 节 | 内容 | 面试价值 |
|---|---|---|
| §0.0 | 结论速览 | 5 分钟版本 |
| §0 | 为什么需要这套流程 | 动机 |
| §1 | **数据源核对** | ★ 三个数据坑，§2.1 讲稿的底稿 |
| §2 | 快照与 Fixture 构造 | ★ 逐字节验证，19/19 IDENTICAL |
| §3 | 脏数据规整 | `from > to` 的行号、`Number(null) === 0` |
| §4 | 匹配规则与分桶 | 口径的确切定义 |
| §5 | 指标计算 | 不可达扣减、Wilson 区间、裁定并入 |
| §6 | 已知局限 | 基准本身的局限（不是插件的） |
| §7 | **插件缺陷** | ★ 4 个缺陷，每个都有可复现的证据 |
| §8 | 迁移到其他项目 | 「这方法能复用吗」的标准答案 |
| §9 | 脚本索引 | 「代码在哪」 |
| §10 | 人工关卡：亲眼核对夹具 | 你亲手验证过，不是全信脚本 |

---

## 二、面试官要看「代码」时

### 4. `eval/` 目录 —— 评测工程本体（约 11,800 行）

```
eval/
  dataset/
    fetch-aacr.mjs      抓数据集（两个官方发布）
    aacr.jsonl          归一化后：200 个 PR / 2145 条标注
    split.json          dev 19 / test 179，种子 20260101
  lib/                  核心逻辑（3,113 行）
    fixture.mjs         构造夹具（scoped / unscoped）
    match.mjs           分桶 + 脏数据规整
    stats.mjs           指标计算（含 Wilson 区间、裁定并入）
    harness.mjs         挂载插件、驱动一次审查
    oracle.mjs          已知答案后端（管道自证）
    adjudicate.mjs      裁定队列
    repo-cache.mjs      按需下载仓库快照
  checks/               16 个检查脚本
  tests/                3 个测试文件，73 项
  run.mjs / report.mjs / summary.mjs / adjudicate.mjs
  verify-fixture.mjs / manual-fixture.mjs / dataset-stats.mjs
```

**最有说服力的三个文件**（被要求「展示一下」时挑这三个）：

| 文件 | 为什么 |
|---|---|
| `eval/lib/oracle.mjs` | oracle 后端 —— 直接读标准答案，跑出 95.4% 而非 100%。**匹配器没给自己放水**的证据 |
| `eval/lib/match.mjs` | 分桶逻辑 —— 口径在这里，不在报告里手写 |
| `eval/lib/stats.mjs` | 指标计算 —— Wilson 区间、不可达扣减 |

### 5. `src/services/` —— 插件本体（约 1,664 行）

只有一处因评测而改（见下），其余是原样。

| 文件 | 行数 | 作用 |
|---|---|---|
| `reviewer.ts` | 341 | 审查主流程（`runRound` 是核心） |
| `codex/review.ts` | 234 | Codex skill 适配 |
| `git.ts` | 201 | 快照、diff 切分（**缺陷 #2 在 `splitLargeChanges`**） |
| `evidence.ts` | 88 | 证据门（**CRLF 缺陷在这里**） |
| `types.ts` | 183 | 类型定义 |

**主动交代**：`git diff --stat -- src/` 只有 `evidence.ts` 一个文件、约 15 行。
基线数字**全部来自修复前那一版**。

---

## 三、支撑材料（不主动拿出去，但会被问到）

### 6. `eval/out/claude-dev/review-queue.csv` + `adjudication.json`

4 条未匹配发现的人工裁定记录。**这是已发布数字的证据链** ——
被问「那 4 条你怎么分的」时打开。

- `review-queue.csv` —— 每个发现一行，含 `decision` 列（`novel` / `fp` / `dup`）
- `adjudication.json` —— 汇总：2 条 novel（真缺陷）、2 条 fp（误报）

### 7. `eval/out/claude-dev/summary.md` —— 叙述版总结

report.md 的散文版。适合发邮件或写在简历附言里。

### 8. `eval/out/claude-dev/` 下 19 个 PR 目录（13 MB，未入库）

每个 PR 5 个文件：`session.json`（完整快照 + 模型原始调用）、`findings.json`、
`match.json`（分桶结果）、`meta.json`、`fixture.json`。

**被质疑「数字是不是挑的」时**，可以当场打开任意一个 PR 的原始调用记录。
不在 git 里（`.gitignore`），但目录在，跑一次就能重建。

### 9. `eval/README.md` —— 评测工程怎么跑

环境变量、命令顺序、参数、成本。**被问「别人能跑吗」时看这个。**

---

## 四、复现命令

面试官说「你能现场跑一遍吗」：

```bash
npm install && npm run build

# 管道自证（不需要 API key）
node eval/run.mjs --split dev --backend oracle --out oracle

# 真实模型跑批
export ANTHROPIC_AUTH_TOKEN=...     # 从 ~/.claude/settings.json 的 env 拿
node eval/run.mjs --split dev --backend claude --model claude-opus-5-5

# 出报告
node eval/report.mjs --split claude-dev

# 不变量审计（跑在真实产物上）
node eval/checks/audit-invariants.mjs claude-dev
```

**注意**：`ANTHROPIC_AUTH_TOKEN` 必须**显式**传进环境。Claude Code 会把 token
注入自己的进程，但不会导出到子进程的 `process.env`，而 `eval/run.mjs` 读的是
`process.env`。

---

## 五、数字速查（背下来）

```
模型              claude-opus-5-5
切分              dev，19 个 PR（跑完 14，中止 5），种子 20260101

精确率            71.4%  = 5 / 7          ← 下界
精确率（含裁定）   63.6%  = 7 / 11         ← 4 条全量裁定后
召回率             3.9%  = 6 / 153
F1                 7.4%
降级率            86.9%  = 73 / 84
审查中止          5 / 19 = 26.3%

Recall(仅跑完)     6.2%  ← 幸存者偏差口径，非主指标

分桶              TP 5 | Known_FP 1 | Conflict 1 | Dup 0 | Unmatched 4
未匹配裁定        4 条全量：2 novel + 2 fp

降级归因（58 条 needs_check）
  27  模型自己认为证据不足      ← 插件正确地保守
  24  业务预期未确认            ← 基准没给业务规则
   7  引用与快照不匹配          ← 其中 8 条引用其实是对的（CRLF 缺陷）

判定口径敏感性
  只算 confirmed    P 71.4%  R  3.9%  F1  7.4%   ← 主指标
  所有判定都算      P 68.8%  R 16.3%  F1 26.4%

成本              2,350,302 计费 token | 单 PR 均 123,700 / 92.7s

管道自证
  夹具逐字节        19/19 IDENTICAL（scoped + unscoped）
  不变量审计        12 条全过
  oracle 召回       95.4%（非 100% —— 匹配器没放水）
                     7 条漏检：3 条 maxCandidates 截断 + 4 条同位置正例对
  单元测试          73 项 | 插件自有 80 项（79 过 1 跳过）

缺陷（已量化）
  1  omission 未截断         大仓库必然超预算
  2  批次切分没约束真实成本   5/19 中止，超限幅度 101%–303%  ← 最值钱
  3  候选超 maxCandidates     整场作废
  4  CRLF 归一化不完整        176 条引用里误拒 8 条（全在 FreeCAD）  ← 已修
```

---

## 六、缺陷「怎么修」—— 被追问时的答案

四个缺陷都**故意没修**（除 CRLF 那个），理由是：让它们以**可复现的失败形式**
出现在结果里，比悄悄绕过更有信息量。评测按出厂默认配置跑。

| 缺陷 | 根因 | 修法 | 值不值得现在修 |
|---|---|---|---|
| #2 批次切分 | `splitLargeChanges` 只数 diff 字节，不数每个批次条目的 6 000 字符源码窗口；且同一文件切成多个 part 后**每个 part 都带一份完整窗口** | 切分时把 `numberedContext` 计入预算；并按**文件**而非 part 去重窗口 | **值得**——它能让召回率从 3.9% 变成一个不难看的数。但重跑会换掉所有数字，精确率可能变差 |
| #3 候选超限 | `evidence.ts` 里超 `maxCandidates` 直接抛错 | 截断而非抛错 | 便宜，改动小 |
| #1 omission 未截断 | symfony 产生 11,724 条 omission 字符串（约 1.03 MB） | 加截断 | 便宜，改动小 |
| #4 CRLF | `split('\n')` 之后 `/\r\n/g` 换不掉区间**最后一行**的 `\r` | 一行：`split(/\r?\n/)` | **已修**。且验证了**零回归** |

---

## 七、如果被问「下一步做什么」

按优先级（`TALK_TRACK.md` §7 有可直接念的版本）：

1. **用修好的插件重跑 dev** —— CRLF 已改，端到端数字要重跑才知道。
   离线重放已证明它只改变 3 条发现的判定、**没有一条变成 confirmed**，
   所以 71.4% / 3.9% 这组数字**不会因它而变**。
2. **修缺陷 #2 并重跑** —— 唯一能改变召回率的杠杆。5 个中止 PR 占召回率分母的 37%。
   注意：**先写死判据再跑**（比如「精确率不低于 55%，召回率高于 10%」），跑完照报。
3. **跑 test 切分的 20–25 个 PR** —— 防守性质。dev 是我调管道时反复看过的，
   带人工痕迹；test 一次没看过，是干净的。这只换来**一句话**，不是更好的数字。
4. **全量 179 个 PR** —— 约 2,200 万 token、4.6–8.9 小时。**没跑。**

---

## 八、已知局限（主动讲，别等被问）

1. **test 切分一次没跑过** —— 所有数字来自 dev（19 个），而 dev 是调管道时反复看过的集合。
2. **Precision 只在 19 个 PR 上量的** —— 样本小，且是同一批。
3. **未匹配发现的裁定是我自己做的**，不是第三方。
4. **CRLF 修复后没有端到端重跑** —— 报告的数字全部来自修复前那一版（已用离线重放说明影响范围）。
5. **用位置匹配，比 AACR-Bench 官方的文件级语义覆盖更严**。
6. **19 个 PR 里 57.8% 的标注是 `File Level` / `Repo Level`**，行级工具原理上够不到。

---

## 九、别踩的坑（`TALK_TRACK.md` §5 的完整版）

| 别说 | 说 |
|---|---|
| 「我的插件准确率 71.4%」 | 「在 19 个 PR 的特定切分上，精确率 71.4%」——**永远带口径** |
| 「召回率只有 3.9%，因为数据集难」 | 「召回率 3.9%，我拆了三个下界：57.8% 够不着、26.3% 没跑完、86.9% 降级」 |
| 「我发现了一个 bug」（然后结束） | 「4 个缺陷，其中 CRLF 那个误拒了 8 条本来正确的引用，用插件自己导出的函数就能复现」 |
| 「P2 全量还没跑」 | 「这次只跑了 dev，19 个。test 切分 179 个我一次没看过结果，是干净的，约 2200 万 token、4.6–8.9 小时」 |
| 「精确率 71.4%」 | 「精确率 71.4%，**而且这是下界**——4 条没进标准答案的发现我没敢算进分母」 |
| 「我没改过插件代码」 | ❌ **别说** —— CRLF 那一行改了。正确说法：「改了一行，`git diff --stat -- src/` 只有那一处，基线数字全部来自修复前那一版」 |

---

## 十、文件清单速查（一张表看完）

| 优先级 | 文件 | 看多久 | 干什么用 |
|---|---|---|---|
| ★★★ | `eval/out/claude-dev/TALK_TRACK.md` | 30 min | **照着念** |
| ★★★ | `eval/out/claude-dev/report.md` | 20 min | 数字从哪来 |
| ★★☆ | `docs/EVALUATION_METHODOLOGY.md` | 40 min（按需） | 方法怎么设计的、4 个缺陷的证据 |
| ★★☆ | `eval/README.md` | 10 min | 别人能跑吗 |
| ★☆☆ | `eval/lib/oracle.mjs` | 10 min | 匹配器没放水的证据 |
| ★☆☆ | `eval/lib/match.mjs` | 10 min | 口径定义 |
| ★☆☆ | `eval/out/claude-dev/summary.md` | 5 min | 邮件/简历附言 |
| ★☆☆ | `eval/out/claude-dev/review-queue.csv` | 5 min | 4 条裁定的证据链 |
| ★☆☆ | `eval/out/claude-dev/adjudication.json` | 2 min | 同上，机器可读 |
| ☆☆☆ | `src/services/reviewer.ts` | 15 min | 插件主流程（被要看代码时） |
| ☆☆☆ | `src/services/git.ts` | 10 min | 缺陷 #2 的现场 |
| ☆☆☆ | `src/services/evidence.ts` | 5 min | CRLF 修复的现场 |
| ☆☆☆ | `eval/out/claude-dev/<pr>/session.json` | 按需 | 原始模型调用记录 |
| ☆☆☆ | `docs/` 其余 24 份 | 不必 | 插件自己的文档，与评测无关 |
