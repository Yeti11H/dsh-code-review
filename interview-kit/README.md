# 面试包：`dsh-code-review` 评测工程

> **从 `00-从这里开始/总纲.md` 开始读** —— 一份文档涵盖全部，别的文件是它的展开。
> 其余是备查。
> 仓库：https://github.com/Yeti11H/dsh-code-review　|　PR：#2

---

## 这个文件夹是什么

一套**代码审查插件的量化评测工程**的完整面试材料。

在 AACR-Bench（200 个真实 PR / 50 仓库 / 10 语言 / 2145 条专家标注）上，
为一个 TypeScript 代码审查插件量出了实际的精确率和召回率，
找到了 4 个插件缺陷，并**修好了自己的评测工具**（其中一次让已发布的数字本身是错的）。

---

## 三十秒版本

```
精确率 71.4% = 5/7        （下界；PR 聚类 95% 区间 33%–100%）
召回率  3.9% = 6/153
F1       7.4%
降级率 86.9% = 73/84
中止率 26.3% = 5/19 个 PR 整个没审完

分桶  TP 5 | Known_FP 1 | Conflict 1 | Dup 0 | Unmatched 4
      4 条 Unmatched 全量人工裁定：2 novel（真缺陷）+ 2 fp（误报）

成本  2,350,302 计费 token | 单 PR 均 123,700 token / 92.7s

自证  夹具逐字节 19/19 IDENTICAL | 不变量 12 条全过
      oracle 召回 95.4%（不是 100% —— 匹配器没给自己放水）
```

---

## 按时间选怎么读

### 只剩 30 分钟

1. `00-从这里开始/总纲.md` —— **一份涵盖全部**，11 节
2. `00-从这里开始/面试准备手册.md` —— **§1 数字速查** + **§2 核心问答（12 个）** + **§9 别踩的坑**
3. `00-从这里开始/讲稿-TALK_TRACK.md` —— 照着念

### 还有 3 小时

全部，按 `00-从这里开始/导读-该看什么按什么顺序.md` 的顺序读。

### 面试官要看报告

`02-报告与证据/主报告-report.md` —— 10 节，每节都标了哪节必看。

### 面试官要看代码

`04-代码导读/` —— 6 个文件，每个都有说明为什么值得看。
`05-大厂对比/` —— OpenAI / Anthropic / GitHub / 阿里 / 腾讯 / 字节各自怎么做的，带来源。

---

## 目录

```
00-从这里开始/
  总纲.md                        ★★★ 一份涵盖全部：数字、缺陷、对比、局限、下一步
  面试准备手册.md                ★★★ 12 个备好的答案、报告导读、代码导读、别踩的坑
  讲稿-TALK_TRACK.md             ★★★ 逐字讲稿
  交付汇总.md                    全部产物清单 + 代码规模 + 验证状态
  导读-该看什么按什么顺序.md      ★★  按用途排的阅读路线

01-核心材料/
  项目叙事-PROJECT_STORY.md      ★★  12 节，从头串一遍整个项目弧线

02-报告与证据/
  主报告-report.md               ★★  数字从哪来
  摘要-summary.md                ★   简历 / 邮件附言版
  裁定队列-review-queue.csv      ★   4 条人工裁定的证据链
  裁定结果-adjudication.json     ★   同上，机器可读

03-方法论/
  评测方法论-EVALUATION_METHODOLOGY.md  ★★  §7 逐个讲 4 个缺陷
  评测工程说明-README.md         ★   别人能跑起来吗

04-代码导读/
  评测源码-oracle.mjs            ★   匹配器没放水的证据
  评测源码-match.mjs             ★   口径定义都在这
  评测源码-stats.mjs             ★   指标计算
  精度不确定性分析-precision-uncertainty.mjs  ★  本轮新增：区间怎么算的
  插件源码-evidence.ts-CRLF修复现场.md  ☆  缺陷 #4 的现场
  插件源码-git.ts-缺陷2现场.md    ☆  缺陷 #2 的现场

05-大厂对比/
  大厂怎么做AI-Code-Review-对比.md  ★★  被问「你和大厂有什么区别」时看这个
                                    逐个讲 OpenAI/Anthropic/GitHub/阿里/腾讯/字节
                                    + 关键对比表 + 60–90 秒逐字稿 + 4 个追问应答
                                    每条大厂数字都带来源链接
```

---

## 三个最容易讲错的点

| 别说 | 说 |
|---|---|
| 「我的插件准确率 71.4%」 | 「在 19 个 PR 的特定切分上，精确率 71.4%，PR 聚类 95% 区间 33%–100%」 |
| 「我没改过插件代码」 | ❌ CRLF 那一行改了（`git show 941c496 -- src/`，+15/-2 行）。基线数字全部来自修复前那版 |
| 「我的评测工具没问题」 | ❌ 出过三次错，其中一次让已发布的数字是错的。修的是机制不是数字 |

---

## 想自己复现

仓库里跑（需 API key）：

```bash
npm install && npm run build
export ANTHROPIC_AUTH_TOKEN=...      # 从 ~/.claude/settings.json 的 env 拿
node eval/run.mjs --split dev --backend claude --model claude-opus-5-5
node eval/report.mjs --split claude-dev
node eval/checks/precision-uncertainty.mjs --split claude-dev
```

不需要 API key 的部分（管道自证）：

```bash
node eval/run.mjs --split dev --backend oracle --out oracle
node eval/checks/audit-invariants.mjs claude-dev
node eval/checks/crlf-evidence.mjs
```

> `ANTHROPIC_AUTH_TOKEN` 必须**显式**传进环境 —— Claude Code 注入自己的进程，
> 但不会导出到子进程的 `process.env`，而 `eval/run.mjs` 读的是 `process.env`。
