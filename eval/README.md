# AACR-Bench 评测流水线

用 **AACR-Bench**（Alibaba Aone，arXiv 2601.19494）这个带专家标注的真实 PR 基准，
给 `dsh-code-review` 插件量出可信的 Precision / Recall。

方法论、已知局限、以及「这套流程怎么迁移到别的项目」写在
[`docs/EVALUATION_METHODOLOGY.md`](../docs/EVALUATION_METHODOLOGY.md)。
本文件只讲**怎么跑**。

---

## 前置

```bash
npm install          # 插件自身的依赖
npm run build        # 评测脚本 import 的是 dist/ 里的产物
```

需要 Node ≥ 24.9，以及 `git`、`curl`、`tar` 在 PATH 上。

## 环境变量

```bash
export ANTHROPIC_AUTH_TOKEN=...       # `--backend claude` 需要
export ANTHROPIC_BASE_URL=...         # 可选，默认 https://api.anthropic.com
export DEEPSEEK_API_KEY=sk-...        # `--backend deepseek` 需要
export DEEPSEEK_BASE_URL=https://api.deepseek.com   # 可选，默认即此值
```

未设置 API key 时，`--backend claude` / `--backend deepseek` 会失败；
`--backend oracle` 和 `--backend deterministic` 不需要。

> **本仓库实际跑的数字用的是 `--backend claude --model claude-opus-5-5`。**
> token 从 `~/.claude/settings.json` 的 `env.ANTHROPIC_AUTH_TOKEN` 读取后
> 显式传入环境 —— Claude Code 会把 token 注入自己的进程，但**不会**导出到
> 子进程的 `process.env`，而 `eval/run.mjs` 读的是 `process.env`。

---

## 一次完整运行的顺序

```bash
# 1. 抓取并归一化数据集（两个官方发布），产出 eval/dataset/aacr.jsonl
node eval/dataset/fetch-aacr.mjs

# 2. 看一眼全量 Ground Truth 的分布，以及四类脏数据各有多少条
node eval/dataset-stats.mjs

# 3. 数据源核对：三个检查，确认坐标系对齐
node eval/checks/check-side-of-gt.mjs      # 行号指向改动后？
node eval/checks/check-gt-coverage.mjs     # 行号落在改动行上？
node eval/checks/check-gt-anchor.mjs       # 标注锚在哪个 diff 定义上？

# 4. 逐字节验证 fixture 不变量：git diff HEAD == PR 的真实改动
node eval/verify-fixture.mjs --split all \
  --repos "ppy/osu,sveltejs/svelte,symfony/symfony"

# 5. 跑评测
node eval/run.mjs --split dev --backend claude --model claude-opus-5-5

# 6. 未匹配发现的裁定（分层抽样 + Wilson 区间）
node eval/adjudicate.mjs --split dev           # 生成 review-queue.csv
node eval/adjudicate.mjs --split dev --score   # 读回裁定并给出区间

# 7. 出报告（所有数字从磁盘产物重新计算）
node eval/report.mjs --split dev
```

---

## 后端

| `--backend` | 说明 | 用途 |
|---|---|---|
| `oracle` | 从 Ground Truth 反推答案的确定性适配器 | **流水线自检**。跑通必须 Precision=1.0、Recall=1.0；不达标说明缺陷在匹配/夹具/抽取，不在插件 |
| `deterministic` | 脚本化适配器，不返回任何发现 | 走通管道形状，不产生质量信号 |
| `claude` | Anthropic Messages API（`claude-opus-5-5`） | **本仓库已发布数字用的就是它** |
| `deepseek` | DeepSeek 兼容端点 | 备选真实模型后端 |

`oracle` 的输出目录必须和正式评测分开（`--out oracle`）。

## 常用参数

```
--split <dev|test|all>   跑哪个切分
--limit <n>              最多跑 n 个 PR
--prs <id,id>            只跑这几个 PR
--repos <a,b>            只跑这几个仓库
--tolerance <n>          行匹配容差，默认 3
--out <name>             输出到 eval/out/<name>
--scoped / --unscoped    夹具是否裁剪到 import 闭包（默认 scoped）
--backend <oracle|deterministic|deepseek|claude>
--model <name>           模型 id
--keep-fixtures          跑完保留 git worktree
--force                  重跑已完成的 PR
```

---

## 三个阶段与成本

| 阶段 | 规模 | 用途 |
|---|---|---|
| P0 | 3 个 PR | 冒烟，人工核对 `match.json` |
| P1 | dev 切分（19 个 PR） | 跑通全流程 + 小规模真实模型 —— **本仓库已发布数字用的就是这一档** |
| P2 | test 切分（179 个 PR） | 正式数字。**未跑**；按实测外推约 2200 万 token、4.6–8.9 小时 |

每次运行结束都会打印：

```
== done: N completed, M skipped, K failed ==
   estimated tokens: <累计> | total elapsed: <秒>
   avg per PR: ~<每 PR token> tok, <每 PR 秒>s
```

token 估算为 `session.json` 里全部请求/响应的字符数 ÷ 4（英文的常用近似；
中文更密，所以这是**上界**）。

---

## 目录结构

```
eval/
  dataset/
    fetch-aacr.mjs      抓取并归一化两个官方发布
    aacr.jsonl          归一化后的数据集（200 个 PR / 2145 条标注）
    split.json          dev / test 切分
    raw/                原始下载（.gitignore）
  lib/
    repo-cache.mjs      按需下载并校验仓库快照
    fixture.mjs         构造夹具（scoped / unscoped）
    match.mjs           分桶计算 + 脏数据规整
    stats.mjs           指标计算（含不可达扣减、Wilson 区间、裁定结果并入）
    harness.mjs         挂载插件并驱动一次审查
    oracle.mjs          已知答案后端
    adjudicate.mjs      裁定队列 + 区间估计
  checks/               17 个检查脚本（数据源核对 / 不变量审计 / 缺陷量化 / 精度不确定性 / 成本外推）
  tests/
    pipeline.test.mjs       指标与分桶的单元测试
    crlf-evidence.test.mjs  CRLF 证据门的行为固定（含反向用例）
    adjudicate-cli.test.mjs 裁定 CLI 端到端（裁定必须活过一次 --score）
  run.mjs                批量执行器
  report.mjs             指标报告生成
  summary.mjs            叙述总结生成
  adjudicate.mjs         裁定 CLI
  verify-fixture.mjs     夹具不变量逐字节验证
  manual-fixture.mjs     人工核对夹具（把一个 PR 的夹具解出来给人看）
  dataset-stats.mjs      全量分布统计
  out/                   运行产物（.gitignore）
  repos/                 快照与夹具（.gitignore）
```

## 单元测试

```bash
node --test eval/tests/pipeline.test.mjs
node --test eval/tests/crlf-evidence.test.mjs
node --test eval/tests/adjudicate-cli.test.mjs
```

覆盖：行号规整（含越界与缺值）、类别兼容、每个分桶、容差内外、
同位置多正例、不可达文件扣减、Precision 分母行为、
Recall 为 null 的情形、Wilson 区间、CSV 往返、裁定队列的确定性与分层、
CRLF 证据门的正反用例、裁定 CLI 的端到端行为。

仓库自身的测试：

```bash
npm test
```

**关于 `src/`：** 评测工程本身不改插件逻辑，但为了让缺陷以**可复现的形式**
暴露出来，评测期间修过一处：`src/services/evidence.ts` 的 CRLF 归一化
（一行，`split(/\r?\n/)`，见方法论 §7.5）。

```bash
git show 741d839 --stat -- src/   # 应该只有 evidence.ts 一个文件、+15/-2 行
```

（这处修复**已经提交**，所以 `git diff -- src/` 现在是空的 ——
要看改动用上面的 `git show`。）

**已发布的基线数字全部来自修复前的那一版**，这一点在方法论和讲稿里都写明了。
其余三个已知缺陷（§7.1 / §7.2 / §7.3 / §7.4）**故意不修** ——
让它们以失败的形式出现在结果里，比悄悄绕过更有信息量。
