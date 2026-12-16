# 大厂怎么做 AI Code Review —— 以及你的项目在哪

> 用于回答「你和 OpenAI / Anthropic / 阿里 / 腾讯 / 字节的做法有什么区别」
>
> **本文的每条大厂数字都有来源**。来源链接在文末。
> **你自己项目的数字全部来自 `eval/` 的产物**，不是散文。
>
> 整理时间：2026-12-16

---

## 0. 先说结论

**大厂做的是「产品」，你做的是「量尺」。**

这不是抬杠 —— 是一次真实的分工：

- 大厂要的是**上线一个能用的审查器**：接住 PR、压低噪音、给出可执行的评论、有人愿意点「采纳」。
- 你做的是**回答「它到底准不准」**：要有真值、要匹配口径、要知道分母、要能说清哪些是真阳性、哪些是数据集够不着。

**没有任何一个大厂公开过一份带完整口径的精确率/召回率评测。**
他们的公开数字全是 F1、采纳率、准确率、覆盖率 —— **没有一个说清了分母是什么**。

这正是你的切入点。

---

## 1. 逐个看：大厂的做法

### 1.1 Anthropic —— 托管 Code Review + GitHub Action

**两种部署，同一套能力：**

| | 托管 Code Review | GitHub Action (`anthropics/claude-code-action@v1`) |
|---|---|---|
| 跑在哪 | Anthropic 的基础设施 | **你自己的 CI runner** |
| 怎么配 | Claude 账号里开开关、装 GitHub app、选仓库 | 自己写 workflow YAML，存 API key |
| 触发 | 每次 push（默认，最贵）/ PR 打开时 / `@claude review` | `pull_request` 事件 + prompt，或等 `@claude` 提及 |
| 权限 | 团队版或企业版 | 自己的 key，API 计费 |

**托管版的架构**（据 Anthropic 官方文档）：

- 一组 **review agent**，对着**整个代码库**检查每个 diff
- 发现**去重 + 排序**
- 每条发一个 inline comment，带 severity、解释、建议修法
- 一个 check run 用表格汇总
- **comment-only：永不 approve、永不 block、永不 push 修复** —— 合并权永远在分支保护和人类手里

**本地**：`/code-review` 单独审查当前 diff，`--fix` 直接把发现应用到你工作区。

**安全审查**（另一个产品线）：`/security-review`，检测 SQL 注入、XSS、鉴权缺陷、依赖漏洞。

> **可借鉴的点**：去重 + 排序 + comment-only。
> **你的项目没有的**：没有排序逻辑（你的发现是按扫描顺序出来的）。

---

### 1.2 GitHub —— Copilot code review

**从「只看 diff」到「agentic」（2025 年 10 月公开预览）**

以前只看改动行；现在 reviewer 会：

- 探索仓库
- 读关联的 issue 和 PR
- 追依赖链
- 看目录结构
- **然后才写反馈**

覆盖的是架构影响、模式违反、跨切面问题，不只是行级语法。

**三层混合：**

```
LLM 层        语义理解、模式识别、架构判断
确定性层      CodeQL（语义/安全分析）、ESLint（风格与规则）
规划层        复杂 PR 先规划审查策略，再动手
```

「先规划」的目的是**避免长 PR 里漏掉前面的发现** —— 这是他们踩过坑之后的补丁。

**报告说开发者正面反馈提升约 8.1%**，代价是审查更慢。

**永远只提交 Comment 类型的 review** —— 不能满足分支保护，不能挡合并。

---

### 1.3 OpenAI —— Codex

**四个入口，一套 reviewer**：CLI、Desktop、GitHub、CI/CD。

**GitHub 上：**

- `@codex review` 手动触发，可以指定焦点：`@codex review for security regressions`
- 仓库级自动审查（Codex Settings → Code Review）
- `@codex fix the P1 issue` → **推修复到分支**，然后再审一遍
- 本地 `/review` 审分支 vs base

**噪音控制（这点做得最狠）：**

> GitHub 上 Codex **默认只标 P0 和 P1**。更低严重度的只在本地 `/review` 输出里出现，或者通过 AGENTS.md 规则提级。

**AGENTS.md 的 `## Code Review Rules` 段**：根目录 + 任何覆盖改动代码的嵌套目录（`payments/AGENTS.md` 只作用于计费相关改动）。OpenAI 建议只写 2–3 条精炼规则，每条说清**要标什么行为、为什么重要、什么是安全的做法**。

**CI 方案**（`openai/codex-action`）：跑 `codex exec`，`contents: read` 权限，**单独的 job** 用 `pull_requests: write` 发评论。

安全提示写得很实在：**只有有写权限的用户能触发；把 PR 标题/正文当不可信输入**（prompt injection 风险 —— 隐藏的 HTML 注释、commit message、PR 里的 AGENTS.md）；fork 的 PR 默认读不到 secret。

**结论里最值得抄的一句**（官方文档原话大意）：

> 把 Codex 当**便宜的first filter，不是判决**。它会漏掉需要产品上下文的业务逻辑 bug；人会漏掉约定漂移。校准方法是：**在一个已经合过的 PR 上跑 Codex，对比人工 reviewer 当时写了什么。**

---

### 1.4 阿里巴巴 —— Open Code Review + AACR-Bench（和你同一个数据集）

**Open Code Review**（Go，Apache-2.0，源自阿里内部 AI 审查助手）

**架构是双层的，这是它最核心的设计：**

```
确定性层（"engineering logic — not the language model — guarantees correctness"）
  ├─ 选文件与过滤      保证重要改动不被漏掉
  ├─ 打包成隔离单元    支持分治 + 并发
  ├─ 按文件特征匹规则  减少无关的模型输入
  └─ 定位与反思独立成模块  提高位置与内容准确性

Agent 层（"动态决策与动态上下文获取"）
  ├─ 审查专用 prompt 模板
  ├─ 从生产环境的工具调用分析反推出的专用工具集
  ├─ 仓库探索 / 全文读取 / 代码搜索
  └─ 行级结构化输出
```

**它明确针对纯 agent 审查的三个失效模式**：文件覆盖不全、评论位置漂移、prompt 敏感导致质量不稳定。

**AACR-Bench**（arXiv 2601.19494，阿里 TRE 领衔 + 南京大学 + 南方科技大学，2026 年 1 月）

- 200 个 PR / 50 个开源仓库 / 10 种语言（每语言 5 仓库）
- 标注经 80+ 资深工程师交叉验证
- 相比原始 PR 评论，缺陷覆盖提升 285%
- **三种上下文层级**：`Diff Level` / `File Level` / `Repo Level`
- 数据集在 HuggingFace（`Alibaba-Aone/aacr-bench`），代码在 `github.com/alibaba/aacr-bench`

**官方自测成绩（同模型 Claude 4.6 Opus）：**

| | F1 | Precision | Recall | token/次 | 耗时 |
|---|---|---|---|---|---|
| **Open Code Review** | **25.10%** | **33.90%** | 20.00% | ~385K | ~1m23s |
| **Claude Code** | 11.57–14.13% | 7.23% | **28.90%** | ~5,664K（≈9×） | ~5–13min |

其他模型在 Open Code Review 上：GPT-5.5 F1 21.0%，DeepSeek-V4-Pro F1 17.9%。AACR-Bench 论文里 Claude Sonnet 4.5（agent 模式）领先，F1 16.1%。

**这张表里最值得讲的三件事：**

1. **绝对数字很低。** 最好的 F1 才 25% —— 约 80% 的专家标注问题没被发现。
2. **Open Code Review 用 1/9 的 token 换到 5 倍精确率** —— 这是**故意**的 trade-off：确定性层过滤噪音，牺牲召回换精确。
3. **Claude Code 精确率只有 7.2%** —— 它报得多且杂（435 条 vs 301 条），换来更高召回。

**必须诚实说的一点**：这是**厂商自测**。阿里参与制定了它拿分最高的基准，没有第三方复现。

---

### 1.5 腾讯 —— CodeBuddy Security（架构上和你的插件最像）

2026 年 6 月 5 日发布。**Hybrid Code Security**：

```
AI 深度审计引擎（云鼎实验室）   专攻 SAST 够不着的：跨模块内存安全、协议状态机、业务逻辑漏洞
Xcheck 静态分析引擎（TCA）      已知特征漏洞筛查快、结果确定、可私有化、源码不出网
```

**四大工作流闭环 —— 这套设计很值得你学：**

1. **威胁建模** —— 扫描前先识别关键攻击面，避免算力浪费在低风险区域
2. **对抗性 AI 审查** —— **「先假设误报，再证伪」**，多 Agent 独立论证，过滤 AI 幻觉；引入**独立二次校验**
3. **AI 规则反哺** —— 确认的真实漏洞自动沉淀为 Xcheck 静态规则，形成自我增强飞轮
4. **自动化 PoC 验证** —— 隔离沙箱里由 AI 写并**实际执行** PoC，交付「**确证漏洞**」而非「疑似发现」

**策略细节**：从代码库与历史 Commit 定位高风险模块，AI 引擎**每次只处理一个模块**及其关联热点，多轮渐进覆盖，**避免注意力稀释**。

**官方实测指标**：已知漏洞召回率提升 80%+；真实业务代码漏洞准确率提升 70%+；缓存命中率 70%+；平均仓库 token 压降至 13M。

**它自己承认的局限（这段值得你引用）：**

> 纯大模型扫描企业级代码效果不佳：全量喂代码会**稀释注意力**、成本高且漏报飙升；同仓库跑 10 次结果**波动大**，难以进入稳定性要求高的发布流水线。
>
> 「AI 找洞 3 分钟，安全人员确认 3 天」—— 人工复核负担并未自动下降。

**IDE 级「智能评审」**：支持 `#Diff`、选区、文件三种预评审模式；输出结构化报告（✅ 优秀实践 / ⚠️ 待修复问题 / 💡 优化建议）；触发方式 5 种；支持 200+ 语言。

---

### 1.6 字节 —— Trae / SOLO

**没有独立的 PR 审查产品。**

Trae 是 AI 原生 IDE，SOLO Code 模式是完整 agentic 循环（理解需求 → 生成计划 → 写代码 → 跑命令 → 跑测试 → 迭代修复）。审查体现在**「生成即自检」**：捕获植入的 bug、生成并通过单元测试。

**短板**（第三方评测共识）：

- repair loop 有时把本来能跑的代码**改坏**；复杂任务上有 15–20% 概率陷入错误循环需人工干预
- **没有 GitHub/GitLab 深度集成的 PR 审查** —— 更偏 IDE/独立工作区，不是 CI 里的审查机器人
- 遥测与数据驻留是企业级的主要顾虑

**一个技术点值得注意**：Trae 的 MCP 集成让 agent 按需接入代码规范库、文档、CI 系统 —— 这是**扩展审查维度**的路子。

---

### 1.7 唯一的第三方横评（重要）

有第三方把 8 款工具放一起测。**这是目前唯一能看到各家 P/R 的公开对比。**

**方法**：两个项目（Java Spring Boot 约 2.3 万行、Python FastAPI 约 1.5 万行），植入 **30 个已知问题**（8 安全 + 12 逻辑 + 6 性能 + 4 风格），每款**跑三遍取平均**。

| 工具 | 召回率 | 精确度 | 噪音率 |
|---|---:|---:|---:|
| SonarQube AI | 48% | **72%** | **0.8×** |
| Augment Code Review | **55%** | 65% | 1.5× |
| CodeRabbit | 52% | 58% | 2.1× |
| 通义灵码 | 53% | 48% | 2.5× |
| Cursor Bugbot | 41% | 55% | 2.4× |
| 文心快码 | 50% | 45% | 2.8× |
| GitHub Copilot Review | 38% | 42% | 3.2× |
| 豆包 MarsCode | 35% | 40% | 3.5× |

**这张表的两个读法：**

**① 全行业的精确度都在 40%–72% 这个区间。** 你的 71.4% **落在这个区间的上沿** —— 但**不能这么说**，因为分母只有 7。

**② 这篇文章自己承认的局限，正好是你项目的对照组：**

> 测试规模有限：仅两个项目、30 个植入问题、三轮重复扫描。
> 默认配置会大量报告风格问题，作者建议关闭这类评论交给 linter。
> **首次使用前两周需人工校验误报。**
> 「AI 审查不能替代人工 Review」，尤其架构决策、业务逻辑、代码设计。

---

## 2. 关键对比表

| 维度 | 大厂（Copilot / Claude Code / Codex / OCR / CodeBuddy） | 你的项目 |
|---|---|---|
| **触发方式** | PR bot、CI action、IDE 预评审 | **命令行手动跑**，无部署形态 |
| **上下文策略** | 全仓库探索、依赖追踪、检索（BM25/embedding） | **冻结快照 + 确定性文件选择**，Diff/File/Repo 三级可区分 |
| **确定性层** | CodeQL / ESLint / 文件选择 / 定位模块 / 静态分析引擎 | **证据门**（逐字节引用比对）、业务规则门、候选上限、批次切分、verdict 校验 |
| **输出形态** | inline comment + summary check run | 结构化 issue + verdict（confirmed / needs_check / false_positive） |
| **怎么压误报** | 严重度过滤（Codex 只报 P0/P1）、去重排序、Agent 自证伪、PoC 验证、阈值调节 | **降级机制**（58/84 降级）+ 27/24/7 归因 |
| **有人工介入吗** | 有，但目标是**减少**人工复核 | **有，且目标是**量出**人工介入的量**（24 条「业务预期未确认」= 基准的局限） |
| **是否公开精确率/召回率** | Copilot：无。Claude Code：有（7.23%）。OCR：有（33.90%，厂商自测） | **有，且给了完整口径**：分子分母、不可达扣减、聚类区间（33%–100%） |
| **评测数据集归属** | 各自的私有/内部集 | AACR-Bench（**阿里做的**）—— 你和别人用同一把尺子 |
| **能不能说清「为什么漏」** | 不能（产品不需要） | **能**：57.8% 够不着 / 26.3% 没跑完 / 86.9% 降级，三档全量了 |
| **工具链本身被验证过吗** | 不公开 | **被验证过**：oracle 后端召回 95.4%（不是 100%）、夹具 19/19 逐字节一致、12 条不变量、0 回归 |

---

## 3. 你的不同在哪（三条，按含金量排序）

### 3.1 你的数字有口径，大厂的数字没有

**你的**：71.4% = 5/7；召回分母 153 = 154 − 0（不可达文件）− 1（不可达区间）；
PR 聚类 95% 区间 33.3%–100%；`Unmatched` 进不进分母各有算式。

**大厂的**：F1 25.10%。分母是什么？匹配口径是什么？不可达的正样本算不算漏？
—— **没说**。

**这条最有说服力，因为它不是「我做得多」，而是「我做的这件事他们没做，而且正是他们必须做才敢用」。**

阿里 25.1% 的 F1 背后是一个 F1 25.1% 的系统，**80% 的真问题没被发现**。这不是他们做得差 —— 是**没有人告诉他们该怎么量**。

### 3.2 你把「漏了」拆成了三个可量化的下界

大厂的公开材料不会说「我们的召回率低是因为 57.8% 的真值本来就够不着」。

**你说了**：

- **57.8%** 的标注是 `File Level` / `Repo Level` —— 行级工具**原理上**够不到（这是数据集的形状）
- **26.3%** 的 PR 根本没跑完 —— 5 个 PR 因为 prompt 预算超限中止，它们的 57 条正样本全算漏报，**没有从分母里剔掉**
- **86.9%** 的发现被降级 —— 27 条模型自己觉得证据不足（**插件在正确地保守**）、24 条业务预期未确认（**基准没给业务规则**）、7 条引用不匹配

**这就是把一个难看的「3.9% 召回率」变成一份可执行的工程待办清单。**

### 3.3 你验证的是「量尺」，不是「被量的东西」

这是你项目里**最独特、也最少人做**的部分。

| 验证对象 | 手段 | 结果 |
|---|---|---|
| 夹具是不是真的 PR 改动 | 逐字节比对 scoped + unscoped 两种构造 | **19/19 IDENTICAL** |
| 匹配器有没有放水 | **oracle 后端**（直接读标准答案） | **95.4%，不是 100%** —— 7 条漏检（3 条 maxCandidates 截断 + 4 条同位置正例对），且漏检原因逐条可查 |
| 指标算得对不对 | 12 条不变量（每条发现只进一个桶、正负例各被认领一次、分母守恒） | 全过 |
| 测量脚本本身对不对 | **让脚本调用被测对象自己的代码** | 发现了 prompt 预算测量错误（报 116%，实际 303%）、裁定脚本清空人工决定、精确率公式惩罚 `novel` —— **三个评测工具自己的 bug** |

**oracle 那个设计是全文最漂亮的一处**：如果匹配器偏松，oracle 的召回应该异常地高。它**没到 100%**，反而证明了匹配器在诚实报告失败，不是在给自己放水。

---

## 4. 诚实的差距（同样重要）

| 差距 | 事实 |
|---|---|
| **样本量** | 你的精确率分母是 **7**，大厂跑的是 200 个 PR。你的区间 33%–100% —— **上界到 100%**。这是最硬的差距。 |
| **不是产品** | 你的东西没有用户、没有 PR 集成、没有 IDE、没有 CI。大厂那两个数字是**真实部署**出来的。 |
| **模型/能力不可比** | 大厂能做全仓库探索、多 agent 并行、工具调用；你的插件是**确定性文件选择 + 有限上下文**。 |
| **没有生产反馈** | 没有任何真实团队用过它，所以没有「采纳率」「噪音率」这类来自实践的数。腾讯说的「AI 找洞 3 分钟，人确认 3 天」—— 你连这个痛点都没触及。 |
| **数据集是别人的** | AACR-Bench 是阿里做的。你在上面跑，某种程度上是在**用别人的尺子量自己** —— 尺子的偏向你控制不了。 |
| **dev 带人工痕迹** | 你反复看过 dev 的 19 个 PR。所有数字都来自这个集合。 |

---

## 5. 面试怎么说（逐字稿）

### 5.1 主答案（60–90 秒）

> 「大厂的做法我研究过，形态上分三种：GitHub Copilot 和 Anthropic 的托管 Code Review 是 **PR bot**，装了 GitHub app 就自动跑，发现去重排序后发 inline comment；OpenAI Codex 是四个入口一套 reviewer，而且**默认只报 P0/P1**，噪音控制比谁都狠；阿里 Open Code Review 是**双层架构** —— 确定性层负责选文件、打包、定位，agent 层只做动态判断，它自己的原则是『工程逻辑而不是语言模型保证正确性』。
>
> 但有个问题：**这些家公开的数字，没有一个说清了分母是什么。** 阿里在 AACR-Bench 上自测 F1 25.1%、精确率 33.9%，Claude Code 精确率 7.2% —— 但都是厂商自测，而且基准也是阿里参与做的。
>
> 我做的事正好相反：**我用同一套 AACR-Bench，19 个 PR，精确率 71.4%、召回率 3.9%。** 但我给的是**带口径的数**：精确率 5/7，召回分母 153 是从 154 扣掉不可达区间算出来的，而且我量了这个点估计的不确定性 —— 按 PR 聚类的自助法区间是 33% 到 100%。
>
> **所以我不会说我比他们准** —— 分母 7 和 200 个 PR 没法比。
>
> 我认为我做的事和他们互补：**他们要的是上线一个能用的审查器，我要的是回答『它到底准不准』。** 我把召回率低拆成了三个可量化的下界 —— 57.8% 的真值是 file/repo 级、行级工具原理上够不着；26.3% 的 PR 根本没跑完；86.9% 的发现被降级，其中 24 条是**基准没给业务规则**而不是插件漏报。
>
> 而且我验证的是**量尺本身**：我写了个 oracle 后端直接读标准答案，召回是 **95.4% 而不是 100%** —— 匹配器没给自己放水，因为它连标准答案都对不齐。」

### 5.2 追问应答

**Q：你的 71.4% 比阿里的 33.9% 高，是不是说明你插件更好？**

> 「不能这么说，三个原因。
>
> 第一，**样本量差两个数量级** —— 我 19 个 PR、精确率分母 7 条，阿里 200 个 PR。而且我的点估计区间是 33% 到 100%，上界到 100%。我说这句话的时候一定会带区间。
>
> 第二，**口径不一样**。我的匹配是位置匹配，比官方的文件级语义覆盖更严，而且我扣掉了不可达区间的正样本 —— 分母更小，精确率天然更高。这是我占便宜，不是插件更强。
>
> 第三，**数据集是阿里的，基准偏向他们**。
>
> 能公平说的是：**我们在同一套基准上，各自报了数。我的数带完整口径，他们的没带。**」

**Q：大厂有 CodeQL、静态分析引擎，你有什么？**

> 「我的确定性层更窄但更硬：证据门做**逐字节引用比对** —— 模型引用的代码必须和冻结快照里那几行**完全一致**，否则这条发现降级。我还查过这个门：**176 条引用里它拒了 12 条，其中 8 条其实是对的**，全在一个 CRLF 快照的 PR 上。
>
> 这跟 CodeQL 不一样 —— CodeQL 是**扩大**检测面，我是**收缩**可信度。我不做 SAST，我做的是『不让模型编造代码位置』。」

**Q：腾讯那个『先假设误报再证伪』的多 agent 论证，你为什么不做？**

> 「那是个好设计，我做不了 —— **成本**。多 agent 独立论证要跑好几倍 token，而我的评测一次跑 19 个 PR 已经 235 万 token 了。
>
> 但我在**便宜的层**上做了同样的事：证据门就是一次『证伪』—— 模型说这里有问题，我不信，你去快照里把那几行字节给我对上。对上了才留。
>
> 我缺的是腾讯的第四步 —— **PoC 实际执行**。我的插件只做静态分析，不跑测试，所以它**永远无法确认**一个问题是真可触发还是理论上的。这也是我 58 条降级里 27 条『模型自己觉得证据不足』的一部分来源。」

**Q：你这套方法能给别人用吗？**

> 「能，这是我特意设计的。四步：数据源核对 → 脏数据规整 → 分桶计算 → 口径说明。每步的产出都能单独检查，任何一步不成立就不往下走。换个插件、换个基准，改数据集适配和匹配规则就行。
>
> 而且方法论里记的都是**具体的坑**：Windows 的可执行位、`git worktree prune` 清不掉 locked registration、prompt 模板里带 `{...}` 示例所以 JSON 载荷必须按常量长度切片而不是找第一个 `{` —— 这些换项目时能省很多时间。」

---

## 6. 一句话总结（背这句）

> 「大厂做的是**产品**，我做的是**量尺**。他们上线了一个能用的审查器，但没公开过带完整口径的精确率 —— 而我量出来的是 71.4%，分母 5/7，区间 33% 到 100%。**我的价值不是那个数字，是我知道这个数字的边界在哪，而且我用 oracle 证明了我这把尺子没偏。**」

---

## 7. 来源

**Anthropic**
- [Claude Code GitHub Actions 文档](https://code.claude.com/docs/en/github-actions)
- [Automate security reviews with Claude Code](https://www.anthropic.com/news/automate-security-reviews-with-claude-code)
- [Automated security reviews in Claude Code](https://support.claude.com/en/articles/11932705-automated-security-reviews-in-claude-code)
- [Writing effective tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)
- [Introducing advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use)

**GitHub**
- [Code review in the age of AI](https://github.blog/ai-and-ml/generative-ai/code-review-in-the-age-of-ai-why-developers-will-always-own-the-merge-button)
- [Assigning and completing issues with coding agent](https://github.blog/ai-and-ml/github-copilot/assigning-and-completing-issues-with-coding-agent-in-github-copilot)
- [Agentic Code Review Architecture](https://agentpatterns.ai/code-review/agentic-code-review-architecture)

**OpenAI**
- [openai/codex-action](https://github.com/openai/codex-action)
- [Codex GitHub code reviews 用例](https://developers.openai.com/codex/use-cases/github-code-reviews)

**阿里**
- [alibaba/open-code-review](https://github.com/alibaba/open-code-review)
- [alibaba/aacr-bench](https://github.com/alibaba/aacr-bench)
- [AACR-Bench (arXiv 2601.19494)](https://arxiv.org/abs/2601.19494)
- [Alibaba's code-review agent trades recall for precision in its own test](https://groundtruth.day/news/alibaba-code-review-benchmark-precision-recall.html)
- [OpenCodeReview Claims Claude Code Precision at One-Ninth the Tokens](https://theterminal.space/software/alibaba-opencodereview-claude-code-one-ninth-tokens)

**腾讯**
- [CodeBuddy Security 官方页](https://www.codebuddy.cn/security)
- [腾讯发布 CodeBuddy Security](https://caijing.chinadaily.com.cn/a/202606/08/WS6a265f3fa310942cc49b07cc.html)
- [CodeBuddy 代码审查指南](https://www.cn486.com/news/4109500)

**字节**
- [Trae AI 编程工具深度评测](https://nav.useaiwriter.com/reviews/trae-ai-deep-review)
- [Trae SOLO 深度评测](https://freeaitool.com/en/ai-assistants/trae-solo-review-2026)

**第三方横评**
- [2026年8款AI代码审查工具硬核实测](https://www.aitoollab.cn/articles/ai-code-review-tools-test-2026)

**你自己的产物**（全部在 `eval/out/claude-dev/`）
- `report.md` / `stats.json` / `summary.md` / `TALK_TRACK.md`
- `adjudication.json` / `review-queue.csv`
- `eval/checks/precision-uncertainty.mjs` / `audit-invariants.mjs` / `downgrade-attribution.mjs` / `crlf-evidence.mjs`
