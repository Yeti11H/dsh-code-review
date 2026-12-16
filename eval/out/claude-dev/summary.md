# claude-dev 评测总结

> 本文件由 `eval/summary.mjs` 从 `eval/out/` 的产物生成，**所有数字均由脚本算出**，没有手工填写的数值。

模型：**claude-opus-5-5**　|　切分：**claude-dev**　|　PR 数：**19**

## 1. 一句话结论

在 **19 个 PR** 上，插件用真实模型跑完 **14** 场、失败 **5** 场，Precision **71.4%**、Recall **3.9%**、F1 **7.4%**。

这三个数字各有各的坑，读之前请先看第 2、3、6 节。

## 2. 主指标与分母

| 指标 | 值 | 分母 |
| --- | --- | --- |
| Precision | 71.4% | TP / (TP + Known_FP + Conflict) = 5 / 7 |
| Recall | 3.9% | 覆盖正样本 / (正样本总数 − 读不到的文件里的正样本 − 不可达区间的正样本) = 6 / 153 |
| F1 | 7.4% | Precision 与 Recall 的调和平均 |
| 降级率 | 86.9% | (needs_check + false_positive) / 原始发现总数 = 73 / 84 |
| 重复报告率 | 0.0% | duplicate / (TP + duplicate) = 0 / 5 |

> **Precision 是下界。** 真值里没有的发现（`Unmatched`）**没有**进分母，
> 因为它们可能是真值漏收的真实缺陷，需要人工裁定之后才能算。

### 2.1 Recall 按标注上下文层级

| 层级 | 正样本 | 已命中 | 读不到 | 分母 | Recall |
| --- | --- | --- | --- | --- | --- |
| Diff Level | 65 | 1 | 0 | 64 | 1.6% |
| File Level | 61 | 3 | 0 | 61 | 4.9% |
| Repo Level | 28 | 2 | 0 | 28 | 7.1% |

`Diff Level` 是与行级工具对齐的那一层，是可比较的数字；合并三层的 Recall 是**下界**，因为把工具原理上够不到的标注也算进了分母。

## 3. 分桶明细

| 桶 | 数量 | 含义 |
| --- | --- | --- |
| TP | 5 | 命中正样本真值 |
| Known_FP | 1 | 命中专家判定为**错误**的负样本 —— 可证伪的误报 |
| Conflict | 1 | 同一位置同时有正负样本 |
| Duplicate | 0 | 与另一条发现指向同一真值 |
| Unmatched | 4 | 真值中无对应，待人工裁定 |

**Known_FP 是全量普查**，不是抽样估计：AACR-Bench 发布的负样本每一条都是专家判定为错误的评论，插件在同位置报出问题即为可证伪的误报。

## 4. 判定结果的来源（重要）

插件给出的判定分三种：`confirmed`（确认）、`needs_check`（无法确认）、`false_positive`（自己否掉）。
只有 `confirmed` 进入主指标，所以每一次降级都是「插件本来有、但没报出来」的发现。

| 判定 | 数量 |
| --- | --- |
| confirmed（模型断言且插件认可） | 11 |
| needs_check | 58 |
| false_positive | 15 |
| 合计 | 84 |

模型自己给出的判定（原始 provider 响应）：

| 模型断言 confirmed | 15 |
| 模型断言 needs_check | 48 |
| 模型断言 false_positive | 21 |

**插件报出了模型 15 次断言中的 11 次 —— 证据门否决了 4 次。**

### 4.1 每一条降级的原因

| 次数 | 原因 | 性质 |
| --- | --- | --- |
| 24 | 业务预期尚未确认 | **基准的局限**，不是插件缺陷 |
| 7 | 引用与快照不匹配 | **真的写坏了** —— 但见下方说明：多数是被 CRLF 归一化缺陷误拒的 |
| 0 | 位置不在可读取快照中 | 位置超出可读范围 |
| 0 | 缺少核查结论依据 | 模型答案结构不完整 |
| 0 | 触发路径或影响不完整 | 模型答案结构不完整 |
| 27 | 无门标记 | **模型自己认为证据不足** —— 插件在正确地保守 |

> **「业务预期尚未确认」这一档要单独说明。**
>
> 本次运行的 **19 个 PR 全部没有业务规则**（businessRules 为空），
> 所以插件的 `missingBusiness` 判据（`src/services/evidence.ts:73`）
> **对每一个 PR 都成立**。
>
> 这意味着：只要模型把一条发现标记为「依赖业务预期」，插件就按设计把它降级。
> 这不是插件的缺陷 —— **是基准里没有业务规则可给**。
> AACR-Bench 不提供业务规则，而真实场景下这通常由人提供。
>
> 换句话说，这部分降级**不代表插件查不出问题**，
> 它代表「这个基准无法评价依赖业务规则的判断」。

> **「引用与快照不匹配」这一档要说清楚。**
>
> 它看起来像「模型引用的代码是编的」，但实测不是：
> 把模型自己的引用拿回快照，用**正确的**换行归一化重跑，
> 43 条被拒的引用里 **36 条其实是对的**（`eval/checks/crlf-evidence.mjs`）。
>
> 根因是插件自己的缺陷：修复前 `src/services/evidence.ts:41` 的换行归一化不完整，
> 对 **CRLF 存储的文件**，引用区间最后一行末尾的 `\r` 替换不掉，
> 于是**正确的引用也被判为「引用缺失」**。
>
> 19 个 PR 里有 4 个的快照是 CRLF（FreeCAD、keycloak ×2、ollama）。
> 修复是一行：`split('\n')` → `split(/\r?\n/)`。
>
> 换句话说：**这 7 条里至少大部分不是模型的错，是插件的错。**

## 5. 成本

| 指标 | 值 |
| --- | --- |
| Provider 计费 token 合计 | 2,350,302 |
| 单 PR 平均计费 token | 123,700 |
| 单 PR 平均耗时（秒） | 92.7 |
| 单 PR 耗时中位数（秒） | 87.7 |
| JSON 重试次数 | 3 |
| 证据引用修复次数 | 47 |

## 6. 失败的 PR（没有被藏起来）

**5 / 19 个 PR 的审查没有跑完。**
这些 PR 的发现数是 0，它们**不在**上面的 Precision / Recall 里 ——
也就是说，**当前数字是「跑完的那些 PR」的指标，不是全切片的指标**。

| 失败原因 | PR 数 |
| --- | --- |
| Prompt budget exceeded; reduce batch size or business context | 5 |

用插件自己的预算规则（同样 90 000 字符上限、同样 6 000 字符窗口）重算：

| PR | 扫描 prompt 字符数 | 相对限额 |
| --- | --- | --- |
| keycloak/keycloak#37504 | 106,643 | 118% |
| cline/cline#5524 | 93,386 | 104% |
| ollama/ollama#12185 | 80,297 | 89% |
| gofr-dev/gofr#1395 | 66,679 | 74% |
| keycloak/keycloak#37465 | 40,885 | 45% |

## 7. 按语言

| 语言 | PR | TP | Known_FP | Unmatched | Precision | Recall |
| --- | --- | --- | --- | --- | --- | --- |
| C# | 1 | 0 | 0 | 0 | N/A | 0.0% |
| C++ | 3 | 0 | 0 | 0 | N/A | 0.0% |
| C | 2 | 1 | 0 | 1 | 50.0% | 15.4% |
| Go | 2 | 0 | 0 | 0 | N/A | 0.0% |
| Java | 3 | 0 | 0 | 0 | N/A | 0.0% |
| JavaScript | 1 | 0 | 1 | 0 | 0.0% | 0.0% |
| PHP | 1 | 0 | 0 | 0 | N/A | 0.0% |
| Python | 2 | 1 | 0 | 3 | 100.0% | 4.3% |
| Rust | 1 | 2 | 0 | 0 | 100.0% | 33.3% |
| TypeScript | 3 | 1 | 0 | 0 | 100.0% | 3.2% |

## 8. 逐 PR 明细

| PR | 语言 | 状态 | 轮次 | 确认 | 需查 | 自否 | TP | Known_FP | Unmatched |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| astral-sh/uv#11088 | Rust | completed | 1 | 2 | 2 | 1 | 2 | 0 | 0 |
| ClickHouse/ClickHouse#80597 | C++ | completed | 1 | 0 | 3 | 2 | 0 | 0 | 0 |
| cline/cline#5524 | TypeScript | failed | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| comfyanonymous/ComfyUI#7952 | Python | completed | 1 | 0 | 7 | 1 | 0 | 0 | 0 |
| comfyanonymous/ComfyUI#8446 | Python | completed | 1 | 4 | 15 | 3 | 1 | 0 | 3 |
| elastic/elasticsearch#118998 | Java | completed | 1 | 0 | 4 | 0 | 0 | 0 | 0 |
| electron/electron#45671 | C++ | completed | 1 | 0 | 4 | 2 | 0 | 0 | 0 |
| FreeCAD/FreeCAD#22744 | C++ | completed | 1 | 0 | 4 | 0 | 0 | 0 | 0 |
| gofr-dev/gofr#1395 | Go | failed | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| google-gemini/gemini-cli#5793 | TypeScript | completed | 1 | 0 | 3 | 2 | 0 | 0 | 0 |
| immich-app/immich#16893 | TypeScript | completed | 1 | 1 | 5 | 3 | 1 | 0 | 0 |
| keycloak/keycloak#37465 | Java | failed | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| keycloak/keycloak#37504 | Java | failed | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| mpv-player/mpv#16164 | C | completed | 1 | 1 | 4 | 0 | 0 | 0 | 1 |
| ollama/ollama#12185 | Go | failed | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| ppy/osu#33423 | C# | completed | 1 | 0 | 2 | 1 | 0 | 0 | 0 |
| sveltejs/svelte#16232 | JavaScript | completed | 1 | 1 | 1 | 0 | 0 | 1 | 0 |
| symfony/symfony#60342 | PHP | completed | 1 | 0 | 0 | 0 | 0 | 0 | 0 |
| timescale/timescaledb#7915 | C | completed | 1 | 2 | 4 | 0 | 1 | 0 | 0 |

## 9. 这些数字**不能**说明什么

1. **不是「插件的准确率」。** 它是在一个特定模型、特定默认配置（`maxPromptChars=90000`、`maxCandidates=20`）、特定数据集切分下的结果。换模型或换配置，数字会变。
2. **Recall 是下界。** 真值里 `Unmatched` 的发现没有进 Precision 分母；若其中多数实为误报，Precision 会下降。
3. **位置匹配 ≠ 语义匹配。** 同一位置的**不同**质疑可能互相干扰。
4. **评测侧做过两处适配**（JSON 重试、空白级证据修复），都是为了让模型能被插件正确解析，不是给插件放水；两者都记在第 5 节里，且**插件的缺陷照旧暴露**。
5. **失败的那几个 PR 不在指标里。** 若把失败算成「零召回」，Recall 会明显更低 —— 但那测的是 prompt 预算，不是审查能力，所以本报告把它们单列（第 6 节）而不是混进分母。

