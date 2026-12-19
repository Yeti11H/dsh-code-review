# 评测方法论：数据源核对 → 脏数据规整 → 分桶计算 → 口径说明

状态：方法论已实现并通过单元测试（`eval/tests/pipeline.test.mjs` 60 项 +
`eval/tests/crlf-evidence.test.mjs` 6 项，全部通过）。
本文件描述**如何把一个代码审查插件放到一个带标注的真实 PR 基准上量出可信的 Precision/Recall**，
并说明这套流程如何迁移到其他项目。

所有数字都由脚本生成，不手工编辑。本文出现的数字均由 `eval/dataset-stats.mjs`、
`eval/verify-fixture.mjs` 等脚本在对应数据集上算出。

---

## 0.0 结论速览（19 PR 真实模型跑批）

> **⚠️ 这组数字是「修复前基线」，不是插件当前的能力。**
>
> 跑完之后，评测发现的四个插件缺陷被修复了（§7.1–§7.4，2026-12-19）。
> 其中两个直接影响指标：5/19 个 PR 原本因 prompt 预算中止，
> 57 条正样本直接算作漏报（占 Recall 分母 153 的 37%）；
> 修复后这 5 个 PR 都能跑完，**Recall 的分母不变、分子会变**，
> Precision 的分母也会变大。
>
> **在重跑之前，这组数字只能以「修复前基线」的身份引用。**
> 失效范围与重跑代价见 §7.7；重跑只涉及那 5 个中止的 PR。

完整报告见 `eval/out/claude-dev/report.md`（指标）与 `eval/out/claude-dev/summary.md`（叙述）。
模型：`claude-opus-5-5`。切分：dev（19 个 PR）。

| 指标 | 值 | 分母 |
|---|---|---|
| Precision | 71.4% | TP / (TP + Known_FP + Conflict) = 5 / 7 |
| Precision（95% 区间） | 33.3% – 100% | PR 聚类自助法（`eval/checks/precision-uncertainty.mjs`）。分母只有 7 且有聚类，**主指标应读作点估计** |
| Recall | 3.9% | 覆盖正样本 / (正样本总数 − 不可达区间的正样本) = 6 / 153 |
| F1 | 7.4% | Precision 与 Recall 的调和平均 |
| Recall（仅跑完的 14 个 PR） | 6.2% | 幸存者偏差口径，不作为主指标 |
| 降级率 | 86.9% | (needs_check + false_positive) / 原始发现总数 = 73 / 84 |
| 审查中止率 | 26.3% | 5 / 19 个 PR 因 `Prompt budget exceeded` 中止（**修复后为 0**） |

**三句话版本：**

1. 插件报出来的东西**准**：5 个 TP 全部经人工核对与专家标注一致，
   已知误报只有 1 条（Precision 71.4%，且是下界）。
   4 条未匹配发现已**全量人工裁定**（2 条真缺陷、2 条误报），
   并入后 Precision 为 63.6% —— 所以精确率的诚实区间是 **63.6% – 71.4%**。
2. 插件**漏得多**：Recall 3.9%。但这个数字有三个独立的下界来源 ——
   49.9% 的正样本是 `File Level` / `Repo Level`（位置匹配原理上够不到；
   全库 2145 条标注口径是 52.6%，见 §6.2 的口径说明）、
   26.3% 的 PR 根本没跑完、以及插件自身 86.9% 的降级率。
3. **真正该修的不是模型，是四个工程缺陷**：证据门对 CRLF 文件的换行归一化不完整
   （§7.5，176 条引用里误拒了 8 条本来正确的）、
   prompt 预算切分算漏了上下文窗口
   （§7.2 / §7.4 —— 这两节是同一个缺陷的两个视角；
   真实超限幅度是限额的 **101% – 303%**，5 个 PR 全部是第一个批次就超限）、
   omission 列表未截断（§7.1）、候选数超限让整场审查作废（§7.3）。
   **四个缺陷现在全部已修**（§7.1–§7.5 各节末尾的「修复」段），
   修完之后的数字需要重跑才有意义。

**降级率的来源已分离**（`eval/checks/verdict-sensitivity.mjs`）：
若把 `needs_check` 也算作报告出来，Recall 从 3.9% 升到 13.1%、
Precision 从 71.4% 降到 66.7%、F1 从 7.4% 升到 21.9%。
**保守策略是插件的设计选择，不是缺陷** —— 但它对召回的代价被量化了。

---

## 0. 为什么需要这套流程

要回答「这个插件准不准」，最少需要三个坐标对齐：

1. **插件看的那份代码** == **标注者当时看的那份代码**（快照对齐）
2. **插件报告的位置** == **标注里指的位置**（坐标系对齐）
3. **插件报告的内容** == **标注认定的问题**（语义对齐）

这三件事任何一件没对齐，得到的 Precision/Recall 都只是噪声。所以整个流程按
「先验证数据源，再规整脏数据，再分桶计算，最后写清口径」的顺序推进，
**每一步的产出都能被单独检查**，任何一步不成立就不往下走。

本项目实测踩到的三个坑，都属于第 1、2 类对齐失败：

| 坑 | 表现 | 后果 |
|---|---|---|
| 新增文件不在 `git diff HEAD` 里 | PR 新建的测试文件完全不进审查范围 | 漏掉 13/16 个改动文件 |
| Windows 没有可执行位 | 每个 mode 100755 的文件都显示为「已修改」 | 每次 diff 多出约 40 个幽灵文件 |
| 越界范围 `from > to` | `Number(null) === 0`，缺行号变成第 0 行 | 一条 Ground Truth 匹配到错误位置 |

---

## 1. 数据源核对

### 1.1 两个官方发布必须择一，不能混用

AACR-Bench 有两个官方发布：

| 发布 | 结构 | 条数 | 差异 |
|---|---|---|---|
| HuggingFace 扁平版 | 每条评论一行 | 2145 行 | 与 GitHub 版在**恰好一条评论**上不一致 |
| GitHub 嵌套版 | 每个 PR 一条，内含 `positive_samples.json` / `negative_samples.json` | 196 + 4 个 PR | 权威版 |

本项目以 **GitHub 嵌套版为准**，HuggingFace 版只用于交叉核对。
归一化脚本见 `eval/dataset/fetch-aacr.mjs`。

### 1.2 核对项一：Ground Truth 的行号指向哪一侧

标注里的 `from_line` / `to_line` 到底指的是**改动前**的文件还是**改动后**的文件？
这决定整个匹配算法的坐标系。

**核对方法（脚本化）**：从 Ground Truth 的 `note` 正文里抽出反引号包裹的标识符
（`reverseDeltaDifferenceRatio` 这类），然后检查被引用的行区间里是否真的含有该标识符，
分别对「改动前」和「改动后」两个版本各查一次。

**实测结果**（`eval/checks/check-side-of-gt.mjs`，3 个仓库 48 条注释，其中 **32 条**的
`note` 里有可查的反引号标识符、16 条没有因此跳过）：

```
after-side match : 20
before-side match:  0
both sides        : 10   （标识符在两侧都存在，这类注释本身无法区分）
neither           :  2   （人工核对后确认也是改动后：见下）
```

两条 "neither" 人工核对的结果：

- `ppy/osu#33423` 标注 `78-79`，改动后第 78-79 行是
  `x -= mean;` / `x = x > 0 ? (width - x) : (width + x);` —— 正是 `note` 里
  讨论的 `Math.Abs` 逻辑。**改动后**。
- `symfony/symfony#61601` 标注 `1300-1309`，改动后第 1300-1309 行正是
  `try { ... } catch (\InvalidArgumentException $e) { ... }` 整块 try-catch，
  而 `note` 说的就是「用 `expectException` 替换 try-catch」。**改动后**。

**结论**：Ground Truth 的行号指向**改动后**的文件，也就是插件审查的那一侧。
这条结论是位置匹配能成立的前提。

### 1.3 核对项二：哪个 diff 才是「这个 PR 的改动」

数据集给出 `source_commit` 和 `target_commit`，但这两个提交**不是**父子关系：
`source_commit` 通常不是 `target_commit` 的祖先（实测 7 个 PR 中只有 2 个是）。
`target_commit` 是 PR 分支上的一个**中间提交**，不是 PR 的 head。

三种候选 diff 定义，实测对比（3 个仓库）：

| 定义 | osu#33423 | svelte#16232 | symfony#60342 |
|---|---|---|---|
| `merge_base(src,tgt) .. tgt`（本文采用） | 22 | 156 | 34 |
| `src .. tgt`（两点） | 226 | 156 | 77 |
| 数据集 `change_line_count` | 27 | 326 | 32 |

`change_line_count` 与以上任何一个都不吻合。

**核对方法**：拉取 GitHub PR 元数据比对。

```
prId                     dsClc   gh a+d  merge_base..target
ppy/osu#31232            31      31       16
ppy/osu#33423            27      27       22
sveltejs/svelte#15250   105     105       99
sveltejs/svelte#16232   326     326      156
symfony/symfony#60342     32      32       34
symfony/symfony#60956      5       5        3
symfony/symfony#61601     24      24       30
```

`change_line_count` == GitHub 的 `additions + deletions`，也就是**整个 PR 的改动量**
（GitHub 统计 PR 的全部提交），而我们的 diff 是**单个中间提交**的改动量。
两者本来就不该相等。

**决定性核对**：AACR-Bench 的快照仓库自己为每个 PR 发布了 `merge_base/<sha>` 引用。
把我们自己算出的 merge base 和快照自带的引用逐一比对：

```
OK   ppy/osu#31232            merge_base 78e9463f63  快照引用一致
OK   ppy/osu#33423            merge_base 366f2469ef  快照引用一致
OK   sveltejs/svelte#15250   merge_base c4d4349d0a  快照引用一致
OK   sveltejs/svelte#16232   merge_base 2af7ba2156  快照引用一致
OK   symfony/symfony#60342    merge_base 47745f322e  快照引用一致
OK   symfony/symfony#60956    merge_base e06b10c4f0  快照引用一致
OK   symfony/symfony#61601    merge_base 7d2e564ffd  快照引用一致

agreeing: 7   disagreeing: 0
```

**结论**：采用 `merge_base(source, target) .. target`。
这是基准自己物化出来的 diff 定义，有快照自带的引用作背书。

### 1.4 核对项三：Ground Truth 的行是否真的落在 diff 的改动行上

插件只对**改动行**报告问题，标注者也只对**改动行**加评论。
如果标注指向的行不在 diff 里，位置匹配就会失灵。

**核对方法**（`eval/checks/check-gt-anchor.mjs`）：解析 diff 的 hunk，
取每个文件的 after 侧改动行号集合，再检查每条 Ground Truth 的行区间是否与之相交。

在 7 个 PR / 48 条注释上：

```
covered by BOTH diffs                  : 43
only merge_base..target                :  1
only full PR diff                      :  0
neither                                :  4
```

**没有任何一条注释只被「整个 PR 的 diff」覆盖** —— 说明本文采用的 diff 定义
就是标注所依据的定义，4 条 neither 是标注本身指到了非改动行（见 §6.1）。

---

## 2. 快照与 Fixture 构造

### 2.1 快照按需下载

基准为 50 个仓库各发布一个 tarball，合计约 4.45 GB。本项目**按需单仓库下载**：

```
eval/repos/archives/<owner>__<name>.tar.gz   # 校验 SHA256SUMS
eval/repos/worktrees/<owner>__<name>/        # 解包后的 git worktree
```

每个 tarball 只在第一次用到该仓库时下载，用完保留归档、解包目录可随时清理
（`RepoCache.cleanWorktrees()` / `cleanAll()`）。下载前先比对发布方给出的
SHA256 清单，校验不过就删掉重下。**只读取公开的源码与归档，不执行其中任何内容。**

### 2.2 Fixture 的不变量

一个 fixture 就是一个 git worktree，HEAD 停在 merge base，工作区停在 target tree。
于是 `git diff HEAD` 就是这个 PR 的改动。

**必须逐字节验证**，不能靠行数：

```bash
node eval/verify-fixture.mjs --split all --repos "ppy/osu,sveltejs/svelte"
```

参考 diff 在**未被污染的快照仓库**里算（`git diff --no-ext-diff --no-textconv
--no-renames --unified=3 <merge_base> <target>`），fixture 的 diff 用同样参数算，
然后逐行比对。这个检查比行数更严：行号错一位，diff 就对不上。

**实测（29 个 PR，跨 8 个仓库，两种模式）**：

```
PRs verified      : 29
both IDENTICAL    : 29
only unscoped ok  : 0
only scoped ok    : 0
neither ok        : 0

覆盖仓库：astral-sh/uv(2) cline/cline(7) gofr-dev/gofr(6)
          microsoft/semantic-kernel(1) microsoft/typescript-go(6)
          ppy/osu(2) sveltejs/svelte(2) symfony/symfony(3)
```

即 **29/29 个 PR 的夹具与 PR 的真实改动逐字节相同**（scoped 与 unscoped 两种模式
都成立）。注意 `change_line_count` 与参考 diff 的行数并不总是一致——那是数据集
自己统计的整个 PR（GitHub 的 additions+deletions），与本基准的 diff 定义不同，
详见 §1.3。

### 2.3 构造过程中踩到并修掉的坑

**新增文件必须 `git add -N`。**
PR 新建的文件在 fixture 里是 untracked 状态，而 `git diff HEAD` **不显示 untracked 文件**。
结果是 svelte 那个 PR 的 16 个改动文件里只有 3 个进了 diff。
解法是对新增文件做 `git add -N`（intent-to-add）：路径进索引、内容不进，
`git diff HEAD` 就会把它渲染成一个完整的「新增文件」diff。
这正好还原了 PR 的真实语义（新增文件没有「改动前」的版本）。

> 插件本身会把 untracked 文件显式加进变更集，所以插件看得到这些文件；
> 但 `git diff HEAD` 看不到。**验证脚本必须复现插件的视角**，否则验证的是另一个东西。

**Windows 没有可执行位。**
仓库里记为 mode 100755 的文件在 Windows 上检出后变成 100644，
`git diff` 于是显示成 `old mode 100755 / new mode 100644`。
每个 PR 多出约 40 个幽灵文件。解法是给快照仓库和 fixture 都设
`git config core.fileMode false`。

但 `core.fileMode=false` 只让 git **不报告**模式变化，并不阻止索引**记错**模式：
`git add -N` 记下的新文件一律是 100644。于是 PR 新增的可执行脚本在 fixture 的 diff 里
显示成 `new file mode 100644`，而 PR 的真实 diff 写的是 `new file mode 100755` ——
**内容逐字节相同，diff 头却不一致**。

实测踩到的例子：`ClickHouse/ClickHouse#80597` 新增
`tests/queries/0_stateless/03518_key_condition_binary_search.sh`（PR 里是 100755）。

解法是从 **target tree**（PR 结果的权威记录）读出每个文件的 mode，
在 `git add -N` 之后用 `git update-index --chmod=+x` 写回索引。
这是**只改模式、不动 blob** 的操作。

> 注意顺序：`--chmod` 要求路径**已经在索引里**，所以必须在 `git add -N` **之后**调用。
> scoped fixture 会重新 `reset --mixed HEAD` 并再次 `git add -N`，
> 所以**两处都要调用**（`restoreExecutableBits()`），否则 scoped 那一步又把模式抹掉了。

**行尾符。**
`checkout-index` 在 Windows 上会把 LF 改写成 CRLF，一个 105 行的 PR 变成 1025 行 diff，
所有行号全部错位。解法是**不用 checkout-index**，而是用 `git show <commit>:<path>`
把 blob 原样写到工作区。

**Git LFS。**
部分快照含 LFS 指针文件，检出时会去联网拉真实对象并失败。解法是把
`filter.lfs.smudge` / `filter.lfs.process` 设成 `cat`、`filter.lfs.required` 设成 `false`，
保留指针文本——指针本身才是 PR 里的内容。

**`.gitattributes` 必须保留。**
osu 的 `.gitattributes` 里有 `*.cs diff=csharp`。这个 diff driver 决定 git 用哪条正则
去匹配 hunk 头的「所在函数」：保留时 hunk 头是方法名，删掉时变成命名空间。
改动行本身一模一样，但 diff 不再逐字节相同。
因此 scope 裁剪时**必须保留 `.gitattributes` / `.gitconfig` / `.gitmodules`**。

**命令行长度上限。**
Windows 上 `git rm --cached <5000 个路径>` 会超过 32 KB 命令行上限。
解法是改用 git plumbing：`read-tree` → `update-index --index-info`（走 stdin）→
`write-tree` → `commit-tree`。

**gitlink（子模块，mode 160000）。**
`microsoft/typescript-go` 有一个 submodule 入口。索引里它的条目是 commit id 而不是 blob，
工作区里它是一个**目录**。索引条目用统一的「零 sha」形式就能删掉，但工作区必须
**递归**删除，否则 `rm` 报 `EISDIR`。

### 2.4 Scoped fixture：为什么需要它，以及它保持什么不变量

插件有 `maxSourceFiles=2000` 的限制。仓库文件超过这个数时，
剩下的每个文件都会变成一条 omission 字符串。实测：

| 仓库 | omission 条数 | omission 字符数 |
|---|---|---|
| symfony/symfony | 11724 | ~1.03 MB |
| sveltejs/svelte | 5597 | 557 K |
| ppy/osu | 3257 | 239 K |

`src/services/reviewer.ts:179` 把**整份、且未截断的** omission 列表塞进一个上限
90000 字符的 prompt 里，于是审查直接失败：
`Prompt budget exceeded; reduce batch size or business context`。

这是插件的一个**真实缺陷**（已记入 §7）。评测侧不修改插件逻辑，
改在 **fixture 层**解决：把仓库裁剪到「改动文件 + 它们的 import 闭包」。

裁剪的做法是**同时裁剪两侧**：

1. HEAD 被换成一个裁剪后的提交（只含保留文件的 merge-base 树）；
2. 工作区也裁掉同样的文件。

两侧丢的是同一批文件，**diff 因此保持不变**。

裁剪后仍要重跑 §2.2 的逐字节验证 —— 实测 29/29 个 PR 在 scoped 与 unscoped
两种模式下都 IDENTICAL。

### 2.5 Oracle 自检：先证明管道是对的，再去量插件

在跑真实模型之前，必须先证明**评测管道本身**没有问题——否则量出来的数字
无法区分是插件不准还是管道错了。

`eval/lib/oracle.mjs` 是一个「已知答案」后端：它读同一份 Ground Truth，
把每条正样本、每条负样本都当成发现报回去，位置和类别都精确对齐。
用它跑一次流水线，**三个不变量必须同时成立**：

| 不变量 | 期望值 | 它证明了什么 |
|---|---|---|
| Recall | **1.0** | fixture 的 diff 与 Ground Truth 的行号坐标系完全对齐 |
| Known_FP | **= 负样本条数** | 负样本可被定位、可被当作可证伪的误报 |
| Unmatched | **0** | 插件没有把发现合并或丢弃（这一步量的是管道，不是插件） |

**Precision 在这里刻意不是 1.0。** oracle 连负样本也报成发现，所以 Known_FP
必然非空。oracle 量的是管道，不是插件。

实测（3 个 PR，oracle 后端）：

```
PR 数          : 3
Recall         : 1.000  (17 / 17)
Known_FP       : 3      (= 负样本 0 + 2 + 1)
Unmatched      : 0
TP             : 17
```

> 这套自检当场抓到了评测侧自己的一个 bug：oracle 的验证阶段原本只按
> 「文件 + 起始行」查表，于是同起始行、不同结束行的两条 Ground Truth
> （`437-437` 与 `437-453`）会查串，插件于是把两条发现合并成一条。
> 现象看起来像插件的去重缺陷，实际是 oracle 的。**修正后 Unmatched 才归零。**
> 这正是先跑 oracle 的价值。

**oracle 后端跑全量 dev 切片（19 个 PR）时，又抓到四个评测侧自己的 bug。**
每一个都会让数字偏向对插件有利或不利，因此都必须先修掉再谈插件：

| # | 现象 | 根因 | 后果 |
|---|---|---|---|
| 1 | 5 TP / 6 正例 | 匹配按距离取第一个候选，同距离时顺序不定 | Recall 被压低 |
| 2 | 负例被数了两次 | 两条发现可以同时认领同一条负例 | Known_FP 虚高（Precision 虚低） |
| 3 | 负例被漏掉 | oracle 验证阶段只按「文件 + 行范围」查表，同位置的负例查不到 | Known_FP 虚低 |
| 4 | 负例被漏掉 | 匹配器里「正例已被别的发现认领」会连带压掉负例侧 | Known_FP 虚低 |

第 4 条最隐蔽，也最值得单独说：**它不是数据问题，是匹配器真 bug。**

`keycloak/keycloak#37504` 里有 10 条负例，跑完只有 9 条被认领。追下去发现，
插件**确实报了**那条漏掉的负例 —— `Picocli.java:398-402`，ISS-004，
行范围与负例 Ground Truth **完全一致**。但匹配器先在正例侧挑候选：
396-396 那条正例已经被另一条发现认领，而 398-402 落在它的容差窗口内
（距离 2 行），于是这条发现被正例侧接走，负例侧被连带压掉。

结果是：**一条可证伪的误报被静默丢弃**，Precision 分母少算一条。

修法是加一条平局规则：**当正例只是容差窗口内的候选、而负例匹配得更精确
（距离 ≤）时，负例优先。** 正例侧本来就是先判定的，且已经被别的发现满足；
负例则是一条独立的、可证伪的误报。

```
Conflict | Picocli.java:390-393 | neg Picocli.java:391-393   ISS-001
TP       | Picocli.java:396-396 |                            ISS-002
Duplicate| Picocli.java:396-396 |                            ISS-003
Known_FP | Picocli.java:398-402 | neg Picocli.java:398-402   ISS-004  ← 修好前这条不见了
Known_FP | Picocli.java:513-516 | neg Picocli.java:513-516   ISS-006
```

修完：10 条负例全部被认领，`NEGATIVE-SIDE RESIDUAL` 归零。
两条回归测试锁住这个行为（`a claimed positive does not swallow a
better-matched negative` 及其反面）。

> 这条 bug 说明一件事：**「oracle 自检跑完没有残差」不等于「匹配器是对的」。**
> 残差只告诉你「有东西没被认领」，不告诉你「没被认领的是不是对的」。
> 第 4 条的残差是负例数对不上，是残差诊断脚本自己查出来的，
> 不是匹配器自己报出来的。

修完之后，dev 切片上剩余的残差只剩两种形状：**同位置有多个正例**
（§3.6）和**被插件 `maxCandidates` 上限截断**。前者是数据集本身的形状，
后者是插件的已知上限 —— 都不是管道问题。

```
== residual shapes ==
   4  duplicate location (two positives, one issue)

PRs with no residual at all: 15
```

---

## 3. 脏数据规整

数据集里有四类不规整，每一类都在 `eval/lib/match.mjs` 里被显式规整，
并且都有对应的单元测试。

### 3.1 越界行号（`from > to`）

实测全量：1 条。

```
FreeCAD/FreeCAD#19411 src/Mod/TechDraw/App/DrawProjGroup.cpp:1153-1144
```

规整成 `[min, max]`。

### 3.2 缺行号

`Number(null) === 0` 且 `Number('') === 0`，所以缺行号的注释会被静默当成「第 0 行」。
必须**先判空再转数字**：

```js
export function normalizeRange(fromLine, toLine) {
  if (fromLine === null || fromLine === undefined || fromLine === '') return null;
  if (toLine === null || toLine === undefined || toLine === '') return null;
  const from = Number(fromLine);
  const to = Number(toLine);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return from <= to ? [from, to] : [to, from];
}
```

实测全量：0 条注释缺可用行号，但这条防御仍然必须留着。

### 3.2b gtId 必须唯一

第一版的 `gtId` 是 `path:from-to:label`。这**不唯一**：
同一个 PR 里两条标注可以指向同一段范围、同一类别、同一正负号，
`gtId` 就撞了。撞上之后第二条标注**永远无法被认领**，Recall 被静默压低。

实测全量：**88 对撞车**。修法是给每条注释加上它在原数组里的序号：

```js
gtId: `${prId}:${comment.path}:${from}-${to}:${label}:${index}`,
```

修完重新生成：**2145 条注释，0 个重复**。切分（split）不受影响 ——
用的是同一套 mulberry32 种子，且排除动作在切分**之后**做。

> 切分必须在排除之后 —— 反过来做会移动共享随机序列，
> 把 dev 切片整个换掉，已经下载好的仓库快照就全白费了。

### 3.2c 快照里缺某个 PR 的 commit

`eval/checks/check-snapshot-coverage.mjs` 逐个 PR 比对它的 source/target
commit 是否在抽出来的快照里。实测：**117 个已抽取，115 个两个都在，
2 个缺** —— `opencv/opencv#27185` 和 `nodejs/node#56714`。

两个都缺。而且这个更麻烦：它们本来是**一对**——`opencv/opencv#27185`
是「0 正例、1 负例」的那一类，扣出分母的边界用例正好在它身上；
当时选了 `nodejs/node#56714`（0 正例、3 负例）当替补。

后来用 `git cat-file -t` 逐个验证，发现 **`nodejs/node#56714` 自己的两个
commit 也不在 nodejs/node 的快照里**。快照是某个时点切的，不是完整历史，
所以"换一个同样形状的替补"这条路走不通。

再往下查，全库一共 4 个零正例 PR：

| PR | 负例数 | 快照里有这两个 commit 吗 |
| --- | --- | --- |
| `facebook/react#31844` | 3 | 仓库根本没下载 |
| `nodejs/node#56714` | 3 | 否 |
| `opencv/opencv#27185` | 1 | 否 |
| `vllm-project/vllm#19231` | 1 | 仓库根本没下载 |

**结论：dev 切片里没有可跑的「0 正例」实体 PR。** 处理办法：

```
opencv/opencv#27185  →  排除（快照缺 commit）
nodejs/node#56714    →  排除（快照缺 commit）
```

dev 切片因此是 **19 个 PR 而不是 20**。「0 正例 → recall 为 null、
precision 仍有定义」这条分支**由单元测试覆盖**，不是由实体 PR 覆盖，
这一点在「已知局限」里明写。

三道保险，防止以后再踩同一个坑：

1. `fetch-aacr.mjs` 里加了硬校验：**替补 PR 本身若在排除名单里，直接
   throw**。问题在切分阶段就炸，不再拖到跑到一半才发现 "skipped"。
2. 新增 `--split-only` 开关：改排除名单不用重新下载 4.45 GB 快照。
   排除名单和替补表都是代码，行为不该绑死在网络上。
3. `check-snapshot-coverage.mjs` 每次都重算并打印缺 commit 的 PR 清单。

排除与替补都记在 `eval/dataset/split.json` 的 `excluded` 字段里，
不是手工删文件。

### 3.3 同位置同时有正例和负例

实测全量：**21 个位置**（同路径 + 同行范围 + 同类别）。

```
bitcoin/bitcoin#32425      src/init.cpp:1223-1224  Code Defect
ClickHouse/ClickHouse#85873  src/Functions/concat.cpp:302-302  Maintainability and Readability
```

这类位置不静默择一，而是单独进 `Conflict` 桶：一条发现同时命中正例和
负例，说明**这个位置既被专家认定为缺陷、又被认定为错误评论** ——
数据集自相矛盾。这种发现按误报计入 Precision 分母
（该位置存在一条已知错误的评论），同时它的正例部分算作 Recall 命中。

### 3.4 同位置有多个正例

实测全量：**69 个位置、140 条注释**。

**Ground Truth 不按位置去重**，每条注释都是**独立的 recall 单元**。
去重会把 140 条压成 69 条，直接虚高 Recall。

### 3.5 指向空白行的标注（不可达）

有些标注的行号落在**空行**上。实测 dev 切片：154 条正例里 1 条。

```
keycloak/keycloak#37504
  quarkus/runtime/src/main/java/org/keycloak/quarkus/runtime/configuration/
    PropertyMappingInterceptor.java:83-83
```

第 83 行是空行，**那里没有代码可以引用**。插件的证据闸门
（`src/services/evidence.ts`）逐字节比对引用代码与快照，空行引用过不了闸门，
于是这条发现被降级为 `needs_check`。

这条标注对**任何**审查器都不可达 —— 它不是插件漏检，是标注指错了地方。
所以它和「插件读不到的文件」一样扣出 Recall 分母，但**单独记账**
（`coverage.gtCommentsInUnreachableRanges`），两者绝不混为一谈：

```js
const recallDenominator =
  positivesTotal - positivesInUncoveredFiles - positivesInUnreachableRanges;
```

检查脚本：`eval/checks/check-gt-pointing-at-nothing.mjs`

### 3.6 同位置同类别但内容不同的多条标注

实测全量：**45 组、46 条冗余注释**（占全部 2145 条注释的 2.14%）。
按正负号分开：**37 组是正例、8 组是负例**。
**0 组是逐字重复** —— 全部是「同一位置、同一类别、但说的是两件事」。

```
astral-sh/uv#11088  crates/uv-cache-key/src/canonical_url.rs:74-77  Code Defect
  - The URL decoding happens AFTER the `.git` extension stripping logic. ...
  - The percent-encoding decoding silently ignores failures when decoding fails. ...
```

插件把同一位置的发现合成一条 issue，所以这两条里**至少有一条永远无法被命中**，
而 Recall 的分母两条都算。

这条**不能**当作插件的缺陷：插件对同一处代码报一个问题是对的。
它必须作为**数据集的已知局限**报出来，否则 Recall 就被一个插件控制不了的量
压低了。分母不变（标注确实存在），但在报告里单列。

检查脚本：`eval/checks/check-annotation-duplication.mjs`

### 3.7 没有正例的 PR

实测全量：4 个 PR 只有负例，没有正例。

```
facebook/react#31844      nodejs/node#56714
opencv/opencv#27185       vllm-project/vllm#19231
```

它们的 recall 分母是 0。**必须排除在 recall 率之外，而不是记成 0%**
（记成 0% 会凭空拉低总体 Recall）。

---

## 4. 匹配规则与分桶

### 4.1 位置匹配

一条发现与一条 Ground Truth 匹配，当且仅当：

- **路径相等**（归一化之后），且
- **行区间在容差内重叠**。

容差作用在**两个区间之间的距离**上，而不是分别作用在每个区间上。
这样一条覆盖了整个函数的发现，仍然能匹配上函数内部某一行上的评论。

容差默认 3 行。

### 4.2 类别兼容

按数据集自己的分类体系映射，**不做任何有利于插件的合并**：

| Ground Truth 类别 | 插件类别 |
|---|---|
| Code Defect | correctness |
| Performance | performance |
| Maintainability and Readability | maintainability |
| Security Vulnerability | security |

`Security Vulnerability` 是独立类别，**不并入 `Code Defect`**：
一条 `security` 的发现不能满足一条 `Code Defect` 的标注。

### 4.3 判定状态：只有 `confirmed` 算报告出来的缺陷

插件给每条发现三个判定之一：

| 判定 | 含义 | 是否计入 Precision 分子/Recall 分子 |
|---|---|---|
| `confirmed` | 插件断言缺陷成立，且证据逐字节对上快照 | 是 |
| `needs_check` | 插件自己没能确认（证据没对上 / 位置读不到 / 触发链不完整） | **否** |
| `false_positive` | 插件否掉了自己的候选 | **否** |

把降级也算成「报告出来的缺陷」会让插件靠**拒绝回答**显得精确：
一条本该命中的位置被降级成 `needs_check`，就会从「命中」变成「漏检」。
降级数量单独统计成 `downgradeRate`，让证据闸门的效果保持可见。

### 4.4 分桶

| 桶 | 含义 | 进 Precision 分母 |
|---|---|---|
| `TP` | 命中正例，且同位置没有负例 | 是 |
| `Known_FP` | 命中一条负例（专家判定为**错误**的评论） | 是 |
| `Conflict` | 同位置同时命中正例和负例 | 是（按 FP 计：该位置存在已知错误评论） |
| `Unmatched` | 任何 Ground Truth 都没命中 | 待裁定 |
| `Duplicate` | 指向已被别的发现覆盖的 Ground Truth | 否 |

**`Known_FP` 是这套方法的关键。**
基准发布了 639 条专家判定为**不正确**的评论。
落在这些位置上的发现，是**可证伪的**误报。
这让误报检测从「抽样估计」变成**全量普查** ——
Precision 的分母因此完全可审计，不需要人工裁定。

**`Unmatched` 才需要裁定**：它们可能是基准没收录的真实缺陷。
处理方式是分层抽样 + Wilson 区间（见 §5.3）。

**每条 Ground Truth 只能被一条发现认领。**
一条正例、一条负例各自最多被认领一次。这条规则不是可有可无的细节，
它决定了 `Known_FP` 是不是一次真正的**普查**：

- 两条发现落在同一条负例上时，第二条必须记成 `Duplicate`，
  **不能再次认领那条负例** —— 否则同一条已知错误评论会被数成两次误报，
  Known_FP 就虚高了。
- 一条发现同时命中正例和负例时（`Conflict`），它**认领那条正例**。
  下一条落在同一正例上的发现因此是 `Duplicate`，也不会再去认领那条负例。

所以结算顺序是：**先定正例，再定负例**。
正例已被认领 ⇒ 这一条是 `Duplicate`，负例侧不参与。

```js
const unclaimedPositive = compatiblePositives.find(c => !claimedPositive.has(c.gt.gtId));
const chosenPositive = exactPositive ?? unclaimedPositive ?? reservedPositive ?? compatiblePositives[0];

// 正例已被别的发现认领 ⇒ 本条是 Duplicate，负例侧不参与
const chosenNegative = positiveAlreadyClaimed
  ? null
  : exactUnclaimedNegative ?? unclaimedNegative ?? compatibleNegatives[0] ?? null;
```

这个顺序是量出来的，不是设计出来的：修好之前，dev 切片上有 10 条发现
被重复认领同一条负例，Known_FP 虚高 23 条。

### 4.5 不可达的文件要扣出分母

插件读不到某个文件时（被源文件策略排除、二进制/符号链接/超限、或撞上
`maxSourceFiles` 上限），该文件里的标注**既不算命中也不算漏检** ——
它超出了插件的可达范围，不能记在插件账上。

扣的是**注释数**，不是文件数：一个文件里可能有好几条标注。

```js
const positivesInUncoveredFiles = positives.filter(g =>
  omittedFiles.has(g.path) && !findingsByFile.has(g.path)).length;
const recallDenominator = positivesTotal - positivesInUncoveredFiles;
```

---

## 5. 指标计算

### 5.1 主指标

```
Precision = TP / (TP + Known_FP + Conflict)
Recall    = TP / (正例总数 - 不可达文件中的正例数)
```

分母的**具体字符串**会在报告里一并打印出来，避免出现无分母的百分数。

Recall 分母为 0 时，**输出 `null`，不是 0**。

### 5.2 官方口径与本文口径的差异

AACR-Bench 的官方指标是**文件级语义覆盖**：
按归一化路径分组，**行号只作上下文、不作过滤**，
对每个生成的评论与该文件的所有参考评论做一次 judge-LLM 调用（一对多），
Precision 侧做贪心去重。

本文的主流程用**位置匹配**，因为它便宜、可复现、不引入第二个模型带来的方差。
差异在报告的第 7 节显式列出。

按拍板结论：**官方语义比较只在小规模 dev 切片（约 20 个 PR）上跑**，
主流程仍走位置匹配。

### 5.3 未匹配发现的裁定

`Unmatched` 的发现**不做全量人工硬审**，改为：

- `security` 类：**全量普查**（`FULL_CENSUS_CATEGORIES`）；
- 其他类：按 `issueId` 排序取确定性切片，每 PR 最多 5 条。

抽样估计用 **Wilson 区间**：

```bash
node eval/adjudicate.mjs --split dev          # 生成 review-queue.csv
node eval/adjudicate.mjs --split dev --score  # 读回裁定，输出误报率 + 95% 区间 + 外推
```

报告里所有抽样数字都**明确标注为抽样估计**，并给出样本量。
没有裁定时，报告打印的 Precision 是**下界**（`Unmatched` 尚未进分母）。

**本次 dev 跑批的实际结果**：未匹配发现共 4 条，**全部进入裁定队列**
（4 ≤ 每 PR 上限 5，因此是全量而非抽样），裁定结果为 **2 条 `novel`（真缺陷）+
2 条 `fp`（误报）**。因此：

| 口径 | 公式 | 值 |
|---|---|---|
| 主指标（保守，未匹配发现不进分母） | 5 / 7 | **0.714** |
| 并入裁定结果 | (5 + 2) / (7 + 2 + 2) | **0.636** |

**精确率的诚实区间是 63.6% – 71.4%**，两个数都是同一个口径的不同证据完整度。

**裁定怎么进入指标**（`eval/lib/stats.mjs`）：

| 裁定 | 进分子？ | 进分母？ | 理由 |
|---|---|---|---|
| `novel` | 是 | 是 | 基准漏记的真缺陷，插件报对了 |
| `fp` | 否 | 是 | 可证伪的误报 |
| `dup` | 否 | 否 | 重复另一条发现，既不是新真阳也不是误报 |

> **踩过的坑**：最初的实现只把 `fp` 加进分母，`novel` 两边都不加 ——
> 也就是**惩罚了通过裁定的发现**。改正后 `novel` 同时进分子和分母，
> 这条规则由 `eval/tests/pipeline.test.mjs` 钉死。

**裁定脚本本身也有一个 bug**：`--score` 原本会**先重写 review queue 再读它**，
于是每次都把人工填的 `decision` 列清空，然后报「还没有裁定」。
修好之后写了一个端到端测试（`eval/tests/adjudicate-cli.test.mjs`）钉住这个行为。
这个 bug 值得记一笔：**工具链自己也会骗你**，所以「脚本跑完了」不等于「数字是对的」。

---

## 6. 已知局限

### 6.1 四条标注指向了非改动行

实测 48 条中 4 条。人工核对结果：

| 标注 | 情况 |
|---|---|
| `svelte#15250` `if.js:25` | 说的是「`var` 应改 `let`/`const`」，但该行不是改动行 —— 属于**上下文级**评论被标成了 `Diff Level` |
| `svelte#15250` `if.js:31` | 同上 |
| `svelte#15250` `IfBlock.js:70` | `contextLevel = File Level`，本就指整个文件 |
| `svelte#16232` `utils.js:389` | 说的是「`var` 被禁用」—— 该行不是改动行，但**全 PR 的 diff**里改过 |

这四条在位置匹配下必然是漏检。**必须写进已知局限，不能默默算成插件漏检。**

### 6.2 标注的上下文层级分布

这是解释 Recall 时**最重要的一张表**（`eval/dataset-stats.mjs` 输出）：

| 上下文层级 | 条数 | 占比 |
|---|---|---|
| `Diff Level` | 1017 | 47.4% |
| `File Level` | 744 | 34.7% |
| `Repo Level` | 384 | 17.9% |

`File Level`（34.7%）和 `Repo Level`（17.9%）的标注**本来就不是针对改动行写的** ——
合计 **52.6%** 的标注，位置匹配这个仪器对它们天然不利。

**口径提醒**：上表是**全库 2145 条标注**（正样本 + 负样本）的口径。
只算正样本的 1506 条则是 `Diff Level` 50.1% / `File Level` 34.4% / `Repo Level` 15.5%，
够不着的占 **49.9%**。
跑批那 19 个 PR 的 154 条**正样本**里够不着的占 **57.8%** ——
它和全库不是同一个分母，**要对比就得用同口径**（全库 49.9% vs 本批 57.8%）。
以上四行都由 `eval/dataset-stats.mjs` 的 `unreachable by position` 段输出。

**因此 Recall 必须按 `contextLevel` 拆开报**，而且要说明：
总体 Recall 是「位置匹配口径下的 Recall」，不是「语义正确率」。
`Diff Level` 那一档才是与插件能力对口的数字。

### 6.3 其他

- **改动量口径不同**：数据集的 `change_line_count` 是整个 PR 的
  `additions+deletions`，本文的 diff 是单个中间提交的改动量。两者不可混用。
- **快照裁剪**：scoped fixture 只保留改动文件及其 import 闭包。
  插件能看到的上下文因此比真实仓库少。§2.2 的逐字节验证保证**改动本身**没变，
  但「插件在真实仓库里会不会发现别的东西」这个问题，scoped fixture 回答不了。
- **「0 正例」这条边界用例没有实体 PR**：全库 4 个零正例 PR，
  两个快照缺 commit、两个仓库没下载（§3.2c）。该分支**由单元测试覆盖**，
  不是由真实 PR 覆盖。dev 切片因此是 19 个 PR 而不是 20。
- **同位置多正例**：45 组标注在同位置记了两次（§3.6）。插件对同一处代码
  报一条 issue 是对的，所以每组最多命中一条。**Recall 被这部分压低，
  幅度是插件控制不了的。**
- **官方语义指标未在全量上跑**：按拍板只在小规模 dev 切片上跑。
- **匹配器只比位置和类别，不比语义**：同一位置但**说的不是同一件事**的
  标注之间会互相干扰。`Conflict` 桶（dev 切片 11 条）就是这个现象的显式记录。

> 最后一条要展开说，因为它是最容易被误读的地方：
> **本报告的 Recall 是「位置匹配口径下的 Recall」，不是「语义正确率」。**
> 官方口径（文件级语义覆盖）更宽松，两者不可直接比较数值（§5）。

### 6.4 分桶不变量由脚本强制

`eval/checks/audit-invariants.mjs` 在**真实产物**（不是合成输入）上校验
12 条不变量：每条被报告的发现只进一个桶、正例各自只被认领一次、
负例各自只被认领一次、**每条负例都必须被认领**（全量普查）、
`TP + Conflict + 未命中 + 不可达 == 正例总数`（分母守恒）等等。

其中「每条负例都必须被认领」这条**只对 oracle 后端成立**：
oracle 按设计报出每一条负样本，所以负例数必须守恒。
真实模型只会撞上它碰巧发现的那几条负例，数目必然更少 ——
**那是测量结果，不是违反不变量**。脚本已按后端区分，
`claude-dev` 与 `oracle-dev` 两个切分都已实跑通过「all invariants hold」。

跑法：

```
node eval/checks/audit-invariants.mjs oracle-dev
```

第 4 条 bug（§2.5）就是靠这套不变量抓出来的。**残差诊断脚本只报
「有东西没被认领」，不报「没被认领的是不是对的」** —— 两者都得跑。

### 6.5 已发布的数字是「修复前基线」

评测跑完之后，评测发现的四个插件缺陷被修复了（§7.1–§7.4）。
**这使已发布的 Precision 71.4% / Recall 3.9% 失效。**

失效的具体范围：

- 5/19 个 PR 原本因 prompt 预算中止，57 条正样本直接算作漏报
  （占 Recall 分母 153 的 37%）。修复后这 5 个 PR 都能跑完，
  **分母不变、分子会变**。
- Precision 的分母会变大（新增发现进分母），所以**可能变差**。
- immich#16893 原本因候选超限整场作废，现在正常完成。

**不受影响**：§2–§6 的方法（数据源、规整、匹配、分桶）全部有效；
另外 14 个 PR 的记录仍有效；Recall 分母 153 不变；
覆盖层级的口径是数据集的性质，与插件无关。

引用这组数字时**必须**说清它是修复前的基线。重跑只涉及那 5 个中止的 PR，
代价约是原跑批的三分之一 —— 细节见 §7.7。

---

## 7. 评测中发现的插件缺陷

> **状态（2026-12-19）：§7.1–§7.4 已修复，§7.5 早已修复。**
>
> 本节最初是「评测只跑基线、不改插件逻辑」的产物：四个缺陷被完整记录，
> 但留在了代码里。后来这四个缺陷被逐一修掉了，修复方式和验证见各小节
> 末尾的「**修复**」段。
>
> **这使已发布的评测数字失效。** 已发布的 Precision 71.4% / Recall 3.9%
> 跑的是修复前的插件：5/19 个 PR 因 §7.2/§7.4 中止，57 条正样本直接
> 算作漏报 —— 占 Recall 分母 153 的 37%。修复后这 5 个 PR 都能跑完，
> 所以 Recall 的分母不变（153）、分子会变。**在重跑之前，
> 已发布的数字必须标注为「修复前基线」，不能当作插件当前的能力。**
>
> 具体的失效范围与重跑代价见 §7.7。

### 7.1 omission 列表未截断，导致审查直接失败

**位置**：`src/services/reviewer.ts:179`

```ts
scopeLimitations: [...snapshot.omissions, ...context.notes]
```

整份 omission 列表被拼进一个上限 `maxPromptChars=90000` 的 prompt。

**触发条件**：仓库文件数超过 `maxSourceFiles=2000` 时，
其余每个文件都产生一条 omission 字符串。symfony 产生 11724 条（约 1.03 MB），
必然超预算。

**表现**：审查直接失败，报
`Prompt budget exceeded; reduce batch size or business context`。

**实测**：symfony / svelte / osu 三个仓库全部触发。

**评测侧的处理**：不改插件逻辑，改在 fixture 层解决（§2.4 的 scoped fixture）。
这符合「本次只跑基线、不改插件逻辑」的约束，同时把缺陷完整记录下来。

**修复**：新增 `src/services/coverage.ts`，prompt 里放**按原因分组的汇总**
而不是逐条清单。汇总保留每组的**精确条数**和原因，并写明「共 N 条」；
逐条清单仍然完整保留在报告和会话 JSON 里。列表很短时原样透传。

```
11724 项：source-file limit（例如 src/Foo/Bar.php）
以上共 11724 条未覆盖记录，已按原因汇总；完整清单见审查报告。
```

关键点是**数量和原因都没丢**：模型不会因为清单变短就误以为覆盖完整。
实测 11724 条的汇总约 60 字符（原来约 1.03 MB）。

### 7.2 分批只算 diff 字节，不算每文件的 numberedContext

**位置**：`src/services/git.ts` 的 `splitLargeChanges` + `src/services/reviewer.ts:247`

批次切分只看 diff 的字节数，但每批的 prompt 里还带着每个**批次条目**的
`numberedContext`（带行号的源码窗口），**这部分完全没被计入预算**。

> **口径更正（2026-12-03）**
>
> 本节此前把「每个文件」和「每个批次条目」混为一谈，并据此得出
> 「批次切分只数 diff 字节」这一较轻的结论。**重测后确认：那不是全部。**
>
> `splitDiff` 会把**同一个文件**切成多个 part，而 `reviewer.ts:243-245`
> 是按 **part** 遍历来构造 `batchCode` 的 —— 于是**每个 part 都会带一份
> 完整的 `numberedContext`**。一个被切成 21 个 part 的文件，就在同一批里
> 贡献了 21 份源码窗口。
>
> 这解释了为什么 45 000 字节的批次上限**根本没有起到约束作用**：
> 它按 part 累加 diff 字节，但真实成本是 `part 数 × 最多 6 000 字符`。
>
> 因此本节与 §7.4 说的**是同一个缺陷**，不是两个。
> 之前 §7.4 那张表里「单批就超限」与「分批缺陷」的分类也是错的，
> 因为那张表按「整个 PR 拼成一个大 prompt」测算，而插件实际是
> **按批次**发送的。已按批次重测，见 §7.4 的新表。

**实测**（`eval/checks/prompt-budget.mjs`，按插件真实批次，cline）：

```
batch#0: 67 parts / 15 distinct files
          diff      = 44 079 B   (批次上限 45 000 —— 合法)
          context   = 227 967 B  (未被计入预算)
          payload   = 272 889    限额 90 000 —— 超 182 889 (303%)
```

同一批只有 **15 个不同的文件**，却因为切成 67 个 part 而背上了
67 份源码窗口。`ToolExecutor.ts` 一个文件单独贡献了 70 708 字符。

**表现**：审查直接失败，报
`Prompt budget exceeded; reduce batch size or business context`。

**评测侧的处理**：同上，不改插件逻辑。真实评测按出厂默认
`maxPromptChars=90000` 跑，让这个缺陷**以失败的形式**出现在结果里，
而不是被悄悄绕过。

**修复**：批次切分现在按**真实 prompt 成本**切，而不是按 diff 字节猜。

- 新增 `src/services/budget.ts`，提供一个**共享的批次规划器**
  `planScanBatches`，评测脚本和插件跑批用的是同一个函数 ——
  测量和实际发送不可能对不上。
- 每个批次条目的成本是它的 **JSON 形式**（diff + 编号源码窗口），
  这正是落进 prompt 的东西。
- 预算从**真实 payload** 推导：常量 prompt 文本 + 其余字段（按本轮
  最大值算）+ 留给 `changes` 数组的空间，再留 512 字符余量。
- `splitLargeChanges` 现在接受一个成本函数，不再自己猜。

修完之后同一批 19 个 PR 的最坏批次：

| PR | 修复前 | 修复后 | 批次数 |
| --- | ---: | ---: | ---: |
| cline/cline#5524 | 272 889（303%） | 89 253 | 2 → 4 |
| gofr-dev/gofr#1395 | 209 528（233%） | 89 302 | 2 → 3 |
| keycloak/keycloak#37504 | 142 443（158%） | 88 882 | 2 → 4 |
| keycloak/keycloak#37465 | 91 149（101%） | 88 940 | 1 → 2 |
| ollama/ollama#12185 | 153 001（170%） | 88 505 | 1 → 2 |

**超限批次从 5 个 PR 变成 0 个**（限额 90 000）。
端到端验证：这 5 个 PR 用修复后的插件在**默认预算**下全部跑完，
`configNonDefault: null`（没有提高限额）。

### 7.3 候选数超过 maxCandidates 会让整场审查作废

**位置**：`src/services/evidence.ts:27`

```ts
if (raw.length > max) throw new Error(`Model exceeded candidate limit (${max}); review incomplete`);
```

模型一次给出超过 `maxCandidates=20` 条候选时，**不是截断而是抛错**，
整场审查作废，前面已经验证过的发现也一并丢掉。

**实测**：immich#16893 有 23 条候选 → 整场审查失败。

**评测侧的处理**：oracle 后端遵守这个上限（真实模型也必须遵守），
被上限挡掉的 Ground Truth 记在 `match.json` 的 `oracleDroppedCandidates` 里，
不静默丢失。

> 注意 oracle 在截断候选时**必须正负交错**（`interleaveByLabel`）。
> `buildFindings` 先列全部正例再列全部负例，直接 `slice(0, cap)` 会
> **优先丢掉负例** —— 而负例正是 Known_FP 的来源。真实模型分不清
> 候选是正例还是负例，不会沿这条线截断，oracle 也不该。

**修复**：候选超限现在**截断**，不再抛错。

- `parseFindings` 返回 `{ findings, truncated }`，超出上限的候选被丢掉，
  但**已经拿到的候选照常走完核查流程**。
- 被丢掉的候选记成一条 omission（`N 个候选超出上限 M，未进入核查`），
  也就是说它算**覆盖缺口**，不是「没发现」。
- 报告里能看到这条记录。

理由：候选上限是用来**约束工作量**的，不是用来判定「这个模型什么都没找到」。
一个模型多给了 3 条，不应该把 20 条好结果和已经核查过的问题一起丢掉。

实测：immich#16893 返回 23 条候选 → 修复前整场审查作废，
修复后正常完成。

---

### 7.4 扫描 prompt 超预算：批次切分没有约束真实成本

**位置**：`src/services/reviewer.ts:247`（切分）与 `src/services/reviewer.ts:125`（判超）

批量切分 `splitLargeChanges` 只按 **diff 字节数**决定批次大小，
但每个**批次条目**的扫描 prompt 里还带着最多 **6 000 字符**的编号源码窗口，
以及该条目的完整 diff。判超的条件是

```ts
if (request.prompt.length + request.system.length > (this.options.maxPromptChars ?? 90_000))
  throw new Error('Prompt budget exceeded; reduce batch size or business context');
```

也就是说，**切分时没有把上下文窗口算进去**，于是「每批都合法」的假设不成立。
更糟的是 `splitDiff` 会把同一文件切成多个 part，而 `reviewer.ts:243-245`
按 part 构造 prompt —— 同一批里同一个文件会被重复计入多份源码窗口（详见 §7.2）。

**全量实测（19 PR 的真实模型跑批）**：5 个 PR 因 `Prompt budget exceeded` 中止，
占 **26.3%（5/19）**，涉及的 57 个正样本全部算作漏报。

下表按**插件真实批次**测算（`eval/checks/prompt-budget.mjs`，
复用插件自己的 `splitLargeChanges` 与 `getContext`）：

| PR | 改动文件 | 批次数 | 超限批次 | 该批 parts / 不同文件 | diff 字节 | 源码窗口字节 | prompt 字符 | 相对限额 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cline/cline#5524 | 18 | 2 | #0 | 67 / 15 | 44 079 | 227 967 | **272 889** | **303%** |
| gofr-dev/gofr#1395 | 24 | 2 | #0 | 80 / 20 | 44 900 | 163 785 | **209 528** | **233%** |
| ollama/ollama#12185 | 23 | 1 | #0 | 47 / 23 | 28 775 | 123 383 | **153 001** | **170%** |
| keycloak/keycloak#37504 | 18 | 2 | #0 | 30 / 12 | 44 593 | 97 007 | **142 443** | **158%** |
| keycloak/keycloak#37465 | 9 | 1 | #0 | 22 / 9 | 20 041 | 70 265 | **91 149** | **101%** |

其余 14 个 PR 的最大批次都在 64 651 字符以下（71% 限额），未触发中止。

> **口径更正（2026-12-03）**
>
> 本节此前那张表把「整个 PR 拼成一个大 prompt」当作插件实际发送的内容，
> 并据此把 5 个 PR 分为「单批就超限」（2 个）与「分批缺陷」（3 个），
> 还给出 ollama「87 638 = 97%，单批合法」这样的结论。**这些数字是错的。**
>
> 插件是**按批次**发送的，正确测算必须先调用 `splitLargeChanges`。
> 重测后：5 个 PR **全部**是第一个批次就超限，且超限幅度比旧表大得多
> （旧表说 116%–49%，实际 303%–101%）。旧的「两种失败」分类作废 ——
> **只有一种失败**：批次切分没有约束真实成本。
>
> 修正后的数字没有改变任何结论性事实：**仍然是 5/19 个 PR 中止**、
> **仍然占 57 条正样本**，Recall 分母仍是 153。只是「超了多少」变了，
> 而「超了多少」正是面试官会追问的那一句。

**评测侧的处理**：`eval/checks/prompt-budget.mjs` 直接调用插件自己的
`splitLargeChanges` 与 `getContext`，按批次重算每个 PR 的扫描 prompt 体积，
把「失败」和「为什么会失败」分开报。这条缺陷**照旧暴露**，不被修掉。

> 该脚本此前是**手抄**插件的切分逻辑（因此会随插件漂移），
> 且按整 PR 测算。现已改为直接复用插件代码 —— 插件改了，数字自动跟着变。

**这些中止的 PR 怎么计入指标**：它们的正样本**保留在 Recall 分母里**（中止即漏报），
并在报告 §2 单独列表。理由是排除它们等于给插件免掉没做完的活。
但读者同时需要看到另一个口径 —— 只统计跑完的 14 个 PR，Recall 从 3.9% 升到 6.2%。
这个口径在报告里标为**幸存者偏差口径，不作为主指标**。


---

### 7.5 证据门对 CRLF 文件的换行归一化不完整 —— 正确引用被误判为「引用缺失」

**位置**：`src/services/evidence.ts:36-54`（`evidenceMatches`）

证据门把模型引用的代码和快照逐字节比对。**修复前**（941c496 之前）是这样：

```ts
const lines = text.split('\n');
return lines.slice(e.lineRange[0] - 1, e.lineRange[1]).join('\n')
  .replace(/\r\n/g, '\n') === e.quote.replace(/\r\n/g, '\n');
```

（修复后是 `text.split(/\r?\n/)`，且**只改左边** —— 见 §7.6。）

**问题**：对于**以 CRLF 存储**的文件，`split('\n')` 会让每个元素末尾都留一个 `\r`。
把一个区间用 `'\n'` 拼起来之后，长相是 `...\r\n...\r`，
而 `/\r\n/g` 只替换**后面还跟着 `\n`** 的那个 `\r` ——
**区间最后一行末尾的 `\r` 前面没有 `\n`，替换不到**。

于是左边总会多出一个残留的 `\r`，和右边一比就不相等。

**后果**：引用**完全正确**（文件对、行对、内容对）的证据被判为「代码引用缺失」，
发现被降级成 `needs_check`，不进 Precision 分子。

**实测**：19 个 PR 里有 **4 个**的快照含 CRLF
（FreeCAD、keycloak ×2、ollama）。把模型自己的引用拿回快照重跑：

| 口径 | 数量 |
|---|---|
| 检查的引用条数（去重后） | 176 |
| 通过修复前的比较 | 164 |
| 通过修复后的比较 | 172 |
| **被修复前拒绝、但其实正确** | **8** |
| 被拒绝且确实错误 | 4 |

**即 12 条被拒的引用里，8 条（66.7%）是对的**，错的是那 4 条。
这 8 条**全部来自 FreeCAD 一个 PR** —— 也就是唯一一个有 CRLF 快照、
且真的跑到了证据门这一步的 PR。

> **口径更正（2026-12-03）**：本节早先写的是「123 条检查、36 条被误拒」。
> 那两个数都错在**重复计数**上：旧脚本对每个被降级的发现，把整个 PR 的
> 引用清单重新遍历一遍，于是同一条引用被数了多次（FreeCAD 有 4 个被降级的
> 发现，8 条不同的引用就被数成 32 条）。现在的脚本按引用**去重**后统计，
> 并且直接调用插件导出的 `evidenceMatches` 而不是重写一遍比较逻辑 ——
> 后者曾经因为没有把整个快照传进去（`side: 'before'` 的证据取不到文件）
> 而误报出 11 处「回归」。
>
> 更正后的数是**更小**的（8 条而不是 36 条）。缺陷本身没有变，
> 变的只是它的量级 —— 讲的时候用新的数。

**这不是评测侧造成的**：`core.autocrlf=false`，而 git blob 里本来就是 CRLF ——
这些仓库**在仓库里就存成 CRLF**。用插件自己导出的 `evidenceMatches` 直接测，
无需复现：

```ts
evidenceMatches({ file: 'a.cpp', lineRange: [1, 2], side: 'after', quote: 'line1\nline2' },
                { sources: { 'a.cpp': 'line1\r\nline2\r\nline3' }, before: {} })
// => 修复前 false（同样内容换成 LF 文件则 true），修复后 true
```

**修复**（一行，已实施）：把 `split('\n')` 换成 `split(/\r?\n/)`，
这样就没有任何一行会留下残留的 `\r`。只改左边；右边的
`quote.replace(/\r\n/g, '\n')` 保持原样，所以 LF 文件的比较行为逐字节不变。

**评测侧的处理**：`eval/checks/crlf-evidence.mjs` 调用插件导出的
`evidenceMatches`（修复后的版本），与修复前的实现逐条对照，
把「被误拒」和「真错」分开，并报告是否有**回归**（修复前通过、修复后不通过）。
`eval/tests/crlf-evidence.test.mjs` 用插件**自己导出的函数**把行为钉死
（9 项测试，含「修复不能把门放空」的反向用例）。

**这条缺陷已修复，但基线数字仍是修复前跑出来的**：报告里的
`引用与快照不匹配 = 7` 就是它造成的。要拿到修复后的端到端数字，
需要用修复后的插件重跑 dev 切分（见 §12）。

---

### 7.6 通用模型的两个习惯，会被误记成插件的缺陷

这一节记录的是**评测侧（adapter）**的发现，不是插件的缺陷。
但它决定了报告里的数字代表什么，所以必须写清楚。

插件的证据门（`src/services/evidence.ts:36-54`，`evidenceMatches`）是**逐字节**比较的：

```ts
// 修复前（941c496 之前）
const lines = text.split('\n');
return lines.slice(e.lineRange[0] - 1, e.lineRange[1]).join('\n')
  .replace(/\r\n/g, '\n') === e.quote.replace(/\r\n/g, '\n');
```

而通用大模型有两个习惯会破坏这个比较：

| 习惯 | 表现 | 后果 |
|---|---|---|
| 复述而非复制 | 把源码的缩进改成 tab、把空格数量改掉 | 门判失败 |
| 少引/多引行 | 声明 `lineRange` 比实际引用的行宽，或引用了区间外的行 | 门判失败 |
| 夹带散文 | JSON 前后加一段解释 | `parseJSON` 直接抛错，整场审查作废 |

**实测**（`ppy/osu#33423`，Opus 5.5，未做任何适配时）：
7 条证据引用**全部**被门判失败，4 个发现**全部**降级成 `needs_check`，
于是 Precision 的分子为 0——**测出来的是模型的排版习惯，不是插件的审查能力**。

评测侧的处理（全部在 `eval/lib/harness.mjs` 的 adapter 里，**不动 `src/`**）：

1. **system 里写明**「引用的代码要逐字节复制，包括每一个前导空格和 tab」。
2. **重试一次**：答案不是合法 JSON 时，带上「上一次不是合法 JSON，只回 JSON」再问一次。
   重试次数记进 `meta.json` 的 `usage.jsonRetries`。
3. **去掉零宽字符**：模型偶尔会在散文里插入 U+200B 之类的不可见字符。
   它们不是空白，会让逐字比较失败。
4. **空白级修复**：把引用的每一行按**内容**（trim 后）去对齐快照，
   然后用快照的**真实字节**替换整段引用，并把 `lineRange` 收窄到实际引用的行。

第 4 条的边界必须写死，否则它就变成了「替模型编造证据」：

| 情况 | 是否修复 | 理由 |
|---|---|---|
| 缩进被改成 tab | ✅ 修复 | 内容完全一致，只是排版不同 |
| 声明的区间比实际引用的宽 | ✅ 修复 | 区间只是「引用在哪」的元数据，模型用引用本身说明了它想引哪几行 |
| 引用了快照里没有的代码 | ❌ 不修 | 那是幻觉，不是排版 |
| 引用了另一个文件的内容 | ❌ 不修 | 文件错了，插件应当拒绝 |
| 引用的行在声明区间之外 | ❌ 不修 | 指向别处，插件应当拒绝 |
| 多引了一行快照里没有的内容 | ❌ 不修 | 引用里多了不存在的行，插件应当拒绝 |

修复后的引用**逐字来自快照**，且模型引用了哪几行这个信息**没有变**——
修的是排版，不是结论。

> **注意**：以上四条只作用于 **adapter 层**。插件本身的行为一个字都没改，
> `src/` 的 diff 仍然是空的。§7.1–§7.3 里的插件缺陷**照旧暴露**，
> 不因为 adapter 做了适配而被掩盖——比如 keycloak 的
> `Prompt budget exceeded` 依然会让那场审查失败。

---

### 7.7 修复后，已发布的数字哪些失效了

这一节回答一个具体问题：**修了 bug 之后，之前那套 Precision / Recall
还能不能拿去面试？**

#### 结论：不能直接用，必须重跑

#### 失效在哪

已发布的数字跑的是**修复前**的插件。四个修复改变了三件事：

| 改变的 | 影响 |
|---|---|
| §7.2/§7.4：批次切分纳入真实成本 | 5/19 个 PR 从「中止」变成「跑完」，**57 条正样本从强制漏报变成参与竞争** |
| §7.3：候选超限截断 | immich#16893（23 条候选）从「整场作废」变成「正常完成 + 记一条覆盖缺口」 |
| §7.1：omission 进 prompt 走汇总 | 影响**所有** PR 的 verify prompt 内容，但不改变覆盖范围本身 |

Recall 的**分母不变**（153 = 154 条正样本 − 1 条不可达区间），
因为那 57 条正样本**一直都在分母里**——修复前是「漏报」，修复后是「有资格被命中」。
**分子一定会变。** Recall 从 3.9% 往哪个方向走，取决于修复后的模型表现，
**不能预测**。

Precision 的分母会**变大**（新增的发现进分母），所以 Precision 可能变差。
这也是为什么不能拍脑袋说「修好了就更好」。

#### 不受影响的部分

| | |
|---|---|
| 数据源、脏数据规整、匹配规则、分桶逻辑 | 未改动，§2–§6 全部有效 |
| 14 个已经跑完的 PR 的原始记录 | 未改动，仍是有效观测 |
| Recall 分母 153 | 未变 |
| 覆盖率口径（`File Level` + `Repo Level` 占比） | 未变，那是数据集的性质 |
| 5/19 中止这个**事实** | 未变 —— 它仍然是「修复前的插件会这样」的真实记录 |

#### 重跑要花多少

只需要重跑**那 5 个中止的 PR**。另外 14 个 PR 的记录没有失效。

```
node eval/run.mjs --split dev --backend claude \
  --model claude-opus-5-5 --provider eval --force \
  --prs "cline/cline#5524,gofr-dev/gofr#1395,keycloak/keycloak#37504,keycloak/keycloak#37465,ollama/ollama#12185"
```

代价（按 oracle 后端的批次数和字符数折算，真实模型会不同）：

- 5 个 PR 合计约 **729 000** 估算 token（oracle 折算；真实模型更高，
  因为 oracle 的响应比模型的短）
- 参考：已发布的 19 个 PR 跑批共约 **2 350 000** 计费 token
- 所以重跑这 5 个大约是原来一次完整跑批的 **1/3 上下**

#### 端到端验证（已做）

用修复后的插件、**默认预算**（`maxPromptChars=90000`，没有 `--prompt-budget`），
以 oracle 后端跑这 5 个 PR：

| PR | 修复前 | 修复后 | 确认发现 |
| --- | --- | --- | ---: |
| cline/cline#5524 | failed | completed | 10 |
| gofr-dev/gofr#1395 | failed | completed | 8 |
| keycloak/keycloak#37465 | failed | completed | 10 |
| keycloak/keycloak#37504 | failed | needs_human（2 个文件被 source policy 排除） | 30 |
| ollama/ollama#12185 | failed | completed | 16 |

**5/5 从中止变成跑完**，74 条确认发现。oracle 后端只验证**流水线**，
不产出质量信号 —— 质量数字必须用 claude 后端重跑。

#### 修复的回归保护

`tests/defect-fixes.test.mjs`（12 项）把四个缺陷各自锁死：

- 批次带上大源码窗口时仍不超 prompt 预算
- 多 hunk 文件的审查能跑完，不以 prompt 预算中止
- 实际发送的 prompt 不超过限额
- 11724 条 omission 汇总后仍保留精确条数和原因
- 汇总保留**每一组**的原因，不只是最大的那组
- 短列表原样透传
- 报告列出分组汇总并写明省略了多少条
- 候选超限被截断而非被拒绝
- 超限时审查不失败，且截断记成覆盖缺口
- 截断在报告里可见

---

## 8. 迁移到其他项目

这套流程与 AACR-Bench 没有耦合。要迁移到别的项目，需要替换的只有三处：

| 步骤 | AACR-Bench 里的具体实现 | 迁移时要替换成 |
|---|---|---|
| §1.2 核对行号指向哪一侧 | 用 `note` 里的反引号标识符做锚点 | 任何能把标注锚到代码上的信号（标识符、函数名、报错文本） |
| §1.3 确定 diff 定义 | `merge_base(src,tgt)..tgt` | 你的标注所依据的那个 diff；**必须用标注方自己的定义核对**，不能想当然 |
| §2 快照与 fixture | HuggingFace tarball + git worktree | 你的代码快照来源；不变量相同：**fixture 里的 diff == 真实改动，逐字节** |

不变的部分是整套骨架：

```
数据源核对  →  脏数据规整  →  分桶计算  →  口径说明
```

- **核对**要回答三个问题：标注指哪一侧？diff 用什么定义？标注是否落在改动行上？
  每一个都要有**脚本化的核对**和**可复现的输出**，不能靠读文档或相信 README。
- **规整**要把每一条不规整写成**一条显式的规则 + 一个单元测试**，
  并且在全量数据上跑一遍，报告每条规则命中了多少条。
- **分桶**的关键是**把误报从抽样估计变成全量普查**：
  如果你的基准也发布了「专家判定为错误」的标注（负例），
  就能拿到一个可证伪的误报集合；否则就必须做人工裁定，抽样并给区间。
- **口径**要显式写出：主指标和官方指标差在哪、哪些标注天然不利、
  哪些数字是抽样估计、分母是什么。

最后一点尤其重要：**写百分比必须同时写分母和方法**。
一个没有分母的 Recall，或者一个把「不可达」当成「漏检」的 Recall，
在面试里是站不住的。

---

## 9. 脚本索引

| 脚本 | 作用 |
|---|---|
| `eval/dataset/fetch-aacr.mjs` | 抓取并归一化两个官方发布，产出 `eval/dataset/aacr.jsonl` |
| `eval/dataset-stats.mjs` | 全量 Ground Truth 分布统计（语言/文件类型/改动量/上下文层级/脏数据） |
| `eval/checks/check-side-of-gt.mjs` | 核对一：行号指向改动前还是改动后 |
| `eval/checks/check-gt-coverage.mjs` | 核对二：行号是否落在改动行上 |
| `eval/checks/check-gt-anchor.mjs` | 核对三：标注锚在哪个 diff 定义上 |
| `eval/checks/check-snapshot-coverage.mjs` | 快照里是否真的含有该 PR 的 source/target commit |
| `eval/checks/measure-scan-prompt.mjs` | 单个 PR 的批次 prompt 体积明细（缺陷 #2 的证据） |
| `eval/checks/diagnose-oracle-residuals.mjs` | oracle 自检不达标时，逐条归类残差形状 |
| `eval/checks/check-annotation-duplication.mjs` | 量化同位置同类别的重复标注（§3.6） |
| `eval/checks/check-gt-pointing-at-nothing.mjs` | 找出指向空白行的不可达标注（§3.5） |
| `eval/checks/rematch.mjs` | 用新匹配规则重算已有产物，无需重跑模型 |
| `eval/checks/audit-invariants.mjs` | 在**真实产物**上校验 12 条分桶不变量（每条发现只进一个桶、正负例各自只被认领一次、负例全量普查、分母守恒） |
| `eval/checks/verdict-sensitivity.mjs` | 用不同判定口径重算指标，量化 `needs_check` 降级对数字的影响 |
| `eval/checks/project-full-run.mjs` | 从实测的 dev 跑批外推 test 切分的 token 成本与墙钟时间 |
| `eval/checks/prompt-budget.mjs` | 按插件真实批次重算每个 PR 的扫描 prompt 体积，定位「Prompt budget exceeded」 |
| `eval/checks/precision-uncertainty.mjs` | 精确率的不确定性：Wilson 区间、PR 聚类自助法、逐 PR 精确率 |
| `eval/checks/recall-ceiling.mjs` | 统计正样本按上下文层级的分布，判断合并 Recall 为何是下界 |
| `eval/checks/downgrade-attribution.mjs` | 把每一次降级归因到具体原因（模型自己保守 / 证据门否决 / 基准没有业务规则） |
| `eval/checks/crlf-evidence.mjs` | 用插件导出的 `evidenceMatches` 逐条重放模型自己的引用，与修复前的实现对照，量化被误拒的引用**并报告是否有回归** |
| `eval/lib/repo-cache.mjs` | 按需下载校验快照仓库 |
| `eval/lib/fixture.mjs` | 构造 fixture（scoped / unscoped），保证 diff 不变量 |
| `eval/verify-fixture.mjs` | **逐字节**验证 `git diff HEAD` == PR 的真实改动 |
| `eval/manual-fixture.mjs` | 造一个 PR 的 fixture 并留在盘上，供**人工**核对 diff（第 4 步关卡用） |
| `eval/lib/match.mjs` | 分桶计算与脏数据规整 |
| `eval/lib/stats.mjs` | 指标计算（含不可达扣减、Wilson 区间、裁定结果并入） |
| `eval/lib/oracle.mjs` | 已知答案后端：跑通必须 Precision=1.0、Recall=1.0 |
| `eval/lib/harness.mjs` | 无头驱动插件；含 `ScriptedAdapter` / `DeepSeekAdapter` / `ClaudeAdapter` 三个后端 |
| `eval/adjudicate.mjs` | 分层裁定队列 + CSV 往返 + 误报率区间（`--out-root` 可指向任意切分，便于测试） |
| `eval/report.mjs` | 从磁盘产物生成 Markdown 报告 |
| `eval/tests/pipeline.test.mjs` | 指标与分桶的单元测试 |
| `eval/tests/crlf-evidence.test.mjs` | 用插件自己导出的函数把 CRLF 行为钉死（含反向用例） |
| `eval/tests/adjudicate-cli.test.mjs` | 裁定 CLI 的端到端测试：裁定必须能活过一次 `--score` |

**所有统计数字都由脚本生成。** 报告文件是产物，不是记录。

---

## 10. 人工关卡：亲眼核对一个夹具

自动检查（`eval/verify-fixture.mjs`）确认了 19 个 PR 的夹具 diff 与 PR 的真实改动
**逐字节相同**。流程还要求一次**人工**核对 —— 因为「脚本说它对」和「人看过它对」
是两件事。

本次核对的对象是 `ppy/osu#33423`：

```bash
node eval/manual-fixture.mjs --pr ppy/osu#33423 --keep
git -C "eval/repos/fixtures/ppy__osu/manual-33423" diff HEAD
```

核对结果：

| 检查 | 结果 |
|---|---|
| 夹具的 `git diff HEAD` 与 PR 真实改动 | **3091 字节，IDENTICAL**（`cmp` 逐字节相同） |
| 改动行数 | 夹具 26 行 = 参考 diff 26 行 |
| 改动文件 | `RhythmEvaluator.cs`、`DifficultyCalculationUtils.cs` 两个，与 PR 一致 |
| 数据集给该 PR 的 8 条正例是否落在 diff 的 hunk 内 | **8 / 8 全部落在 hunk 内**（无部分重叠、无落在外面） |
| 每条标注指向的那几行代码是否真的是它描述的内容 | **逐条读过，全部吻合** |

第 4 项是关键：它证明的不只是「diff 复制对了」，而是**标注者看的那几行代码，
就是插件会看到的那几行代码**。例如标注 `DifficultyCalculationUtils.cs:76-81`
（`File Level`，`Code Defect`）指向的正是新加的 `SmoothstepBellCurve` 函数体，
而标注 `RhythmEvaluator.cs:71-76`（`Diff Level`）指向的正是新写的
`reverseDeltaDifferenceRatio` / `deltaDifferenceFraction` 两行。

**这一步的产出**：面试时可以说「我保证过插件看到的改动和标注者看到的一致」，
而且这句话有字节级和逐行级两重证据支撑，不是「脚本跑过了」。
