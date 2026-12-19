# 交付汇总：`dsh-code-review` 评测工程

> 生成时间：2026-12-15　|　分支：`feat/evaluation-precision-uncertainty`　|　PR：[#2](https://github.com/Yeti11H/dsh-code-review/pull/2)
> 仓库：https://github.com/Yeti11H/dsh-code-review

---

## 一、一句话

在一个 200 个真实 PR 的带专家标注基准上，为一个代码审查插件建了可复现的评测工程，
量出 **精确率 71.4%（5/7，PR 聚类 95% 区间 33%–100%）** 和 **召回率 3.9%（6/153）**，
找到 **4 个插件缺陷**，并**修好了自己的评测工具** —— 其中一次让已发布的数字本身是错的。

---

## 二、按用途选文件

### 上场前 30 分钟（只读这两份）

| 文件 | 行数 | 用途 |
|---|---|---|
| [`docs/INTERVIEW_GUIDE.md`](INTERVIEW_GUIDE.md) | 599 | **面试准备手册**：12 个备好的答案、数字速查、报告导读、代码导读、复现命令、「别踩的坑」表 |
| [`eval/out/claude-dev/TALK_TRACK.md`](../eval/out/claude-dev/TALK_TRACK.md) | 333 | 逐字讲稿，照着念 |

### 面试官要看「数字从哪来」

| 文件 | 行数 | 用途 |
|---|---|---|
| [`eval/out/claude-dev/report.md`](../eval/out/claude-dev/report.md) | 224 | **主报告**，10 节；每节都标了哪节必看 |
| [`docs/EVALUATION_METHODOLOGY.md`](EVALUATION_METHODOLOGY.md) | 1245 | **方法论**；§7 逐个讲 4 个缺陷，§9 脚本索引 |
| [`eval/out/claude-dev/summary.md`](../eval/out/claude-dev/summary.md) | 184 | 简历 / 邮件附言版 |

### 面试官要看「我懂不懂这个项目」

| 文件 | 行数 | 用途 |
|---|---|---|
| [`docs/PROJECT_STORY.md`](PROJECT_STORY.md) | 653 | **项目叙事**：12 节，从头串一遍整个弧线 |
| [`docs/INTERVIEW_INDEX.md`](INTERVIEW_INDEX.md) | 296 | 导读：该看什么、按什么顺序、几分钟 |

### 证据链（可复核）

| 文件 | 用途 |
|---|---|
| [`eval/out/claude-dev/review-queue.csv`](../eval/out/claude-dev/review-queue.csv) | 4 条 Unmatched 的人工裁定队列 |
| [`eval/out/claude-dev/adjudication.json`](../eval/out/claude-dev/adjudication.json) | 同上，机器可读版 |

### 别人能不能跑起来

| 文件 | 用途 |
|---|---|
| [`eval/README.md`](../eval/README.md) | 环境变量、命令、后端说明、已知缺陷清单 |

---

## 三、数字速查

```
模型              claude-opus-5-5
切分              dev 19 个 PR（跑完 14，中止 5），种子 20260101
数据集            AACR-Bench 200 PR / 50 仓库 / 10 语言 / 2145 条标注（1506 正 + 639 负）

精确率            71.4%  = 5 / 7           ← 下界
精确率（含裁定）   63.6%  = 7 / 11
精确率 95% 区间   33.3% – 100%             ← PR 聚类自助法 ★
召回率             3.9%  = 6 / 153
F1                 7.4%
降级率            86.9%  = 73 / 84
审查中止          5 / 19 = 26.3%
Recall(仅跑完)     6.2%   ← 幸存者偏差，非主指标

分桶              TP 5 | Known_FP 1 | Conflict 1 | Dup 0 | Unmatched 4
未匹配裁定        4 条全量：2 novel（真缺陷）+ 2 fp（误报）

降级归因（58 条 needs_check）
  27  模型自己认为证据不足      ← 插件正确地保守
  24  业务预期未确认            ← 基准没给业务规则
   7  引用与快照不匹配          ← 其中 8 条引用其实是对的（CRLF 缺陷）

口径敏感性
  只算 confirmed    P 71.4%  R  3.9%  F1  7.4%   ← 主指标
  所有判定都算      P 68.8%  R 16.3%  F1 26.4%

成本              2,350,302 计费 token | 单 PR 均 123,700 token / 92.7s

管道自证
  夹具逐字节        19/19 IDENTICAL（scoped + unscoped）
  不变量审计        12 条全过
  oracle 召回       95.4%（146/153）— 7 条漏检：3 条 maxCandidates 截断 + 4 条同位置正例对
  单元测试          73 项 | 插件自有 80 项（79 过 1 跳过）

缺陷（已量化）
  1  omission 未截断         symfony 产生 11,724 条（约 1.03 MB）
  2  批次切分没约束真实成本   5/19 中止，超限幅度 101%–303%   ← 最值钱
  3  候选超 maxCandidates     整场作废
  4  CRLF 归一化不完整        176 条引用里误拒 8 条（全在 FreeCAD）  ← 已修
```

---

## 四、代码规模

```
eval/       35 个 .mjs / 8,985 行   （git 跟踪的评测代码，不含 kit 自审脚本）
  lib/      7 个文件  3,113 行    核心：fixture / match / stats / harness / oracle / adjudicate / repo-cache
  checks/  17 个文件  2,290 行    17 个检查脚本
  tests/    3 个文件  1,091 行    73 项测试
  dataset/  1 个文件    577 行
  根级      7 个文件  1,861 行    run / report / summary / adjudicate / verify-fixture / manual-fixture / dataset-stats

src/        1,664 行              插件本体（本次只改了 evidence.ts 的 15 行）
```

**评测工程全部可复现**：夹具构造、匹配、分桶都是脚本，没有手工填的数字。

---

## 五、验证状态

| 项 | 结果 |
|---|---|
| `npm run build` | ✅ |
| `npm run typecheck` | ✅ |
| `npm test` | ✅ 80 项：79 通过 / 1 跳过 / 0 失败 |
| `node --test eval/tests/*.test.mjs` | ✅ 73 / 73 |
| `audit-invariants claude-dev` | ✅ 19 个 PR，12 条不变量全过 |
| `crlf-evidence` | ✅ 172 通过 / 8 恢复 / 4 真错 / **0 回归** |
| `report.mjs` 幂等 | ✅ 重新生成与已提交版本逐字节一致 |
| GitHub CI | ✅ ubuntu-latest / windows-latest |

**每个文档里的数字都重新从产物推导过**，不是照抄散文。
`git show 54b8be8 -- src/` 为空 —— 本次改动**没有碰插件逻辑**。

---

## 六、已知局限（主动讲，别等被问）

1. **⚠️ 这组数字是「修复前基线」** —— 评测跑完后发现的 4 个插件缺陷
   （§7.1–§7.4）已经修了。5/19 个 PR 原本因 prompt 预算中止、
   57 条正样本直接算作漏报（占 Recall 分母 153 的 37%）；
   修复后这 5 个 PR 都能跑完，**Recall 分母不变、分子会变**，
   Precision 的分母也会变大。**重跑之前只能以「修复前基线」引用。**
   失效范围与重跑代价见方法论 §7.7。
2. **test 切分（179 个 PR）一次没跑过** —— 所有数字来自 dev，
   而 dev 是调管道时反复看过的集合，**带人工痕迹**。
3. **精确率的分母只有 7，且有聚类** —— 5 个真阳只来自 4 个 PR，
   PR 聚类 95% 区间 **33.3% – 100%**。
4. **未匹配发现的裁定是我本人做的**，不是独立第三方。
5. **CRLF 修复后没有端到端重跑** —— 报告数字全部来自修复前那版
   （离线重放已证明影响范围：只改变 3 条发现的判定，**没有一条变成 confirmed**）。
6. **用位置匹配，比官方文件级语义覆盖更严** —— 45 组同位置多条标注无法全部命中。
7. **19 个 PR 里 57.8% 的标注是 `File Level` / `Repo Level`**，行级工具原理上够不到。
8. **token 是字符数 ÷ 4 的估算**，不是计费读数。

---

## 七、下一步（按优先级）

1. **重跑那 5 个中止的 PR** —— 唯一能改变召回率的杠杆。
   5 个中止 PR 占召回率分母的 37%。**先写死判据再跑**
   （比如「精确率不低于 55%，召回率高于 10%」），跑完照报。
   注意：**精确率可能变差**，因为新增的发现会进分母。
   代价约是原跑批的三分之一（见方法论 §7.7）。
2. **跑 test 切分的 20–25 个 PR** —— 防守性质，只换来**一句话**。
3. **全量 179 个 PR** —— 约 2200 万 token、4.6–8.9 小时。
4. **CRLF 修复后端到端重跑** —— 离线已证明影响小，但为了口径干净。

---

## 八、复现

```bash
npm install && npm run build

# 管道自证（不需要 API key）
node eval/run.mjs --split dev --backend oracle --out oracle

# 真实模型跑批
export ANTHROPIC_AUTH_TOKEN=...     # 从 ~/.claude/settings.json 的 env 拿
node eval/run.mjs --split dev --backend claude --model claude-opus-5-5

# 出报告 + 审计
node eval/report.mjs --split claude-dev
node eval/checks/audit-invariants.mjs claude-dev
node eval/checks/precision-uncertainty.mjs --split claude-dev
```

> `ANTHROPIC_AUTH_TOKEN` 必须**显式**传进环境 —— Claude Code 注入自己的进程，
> 但不会导出到子进程的 `process.env`，而 `eval/run.mjs` 读的是 `process.env`。
