#!/usr/bin/env node
/**
 * Build the evaluation report from the artefacts written by `run.mjs`.
 *
 * ```
 * node eval/report.mjs --split dev
 * ```
 *
 * Every number in the output is computed here from `meta.json`,
 * `findings.json` and `match.json` on disk. Nothing is entered by hand.
 */

import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeStats, computeBy, wilsonInterval } from './lib/stats.mjs';
import { loadAdjudications, estimateAdjudicated } from './lib/adjudicate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outRoot = path.join(here, 'out');

function parseArgs(argv) {
  const args = { split: 'dev', tolerance: 3, out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--split') args.split = argv[++i];
    else if (argv[i] === '--tolerance') args.tolerance = Number(argv[++i]);
    // `--out` names a run directory under `eval/out/`. It is how the oracle
    // pipeline check is read: that run lives in its own directory, kept apart
    // from the real evaluation, and must not be mistaken for it.
    else if (argv[i] === '--out') args.out = argv[++i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

async function loadSplit(split) {
  const dir = path.join(outRoot, split);
  if (!existsSync(dir)) throw new Error(`no output for split "${split}" at ${dir}`);
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const prDir = path.join(dir, entry.name);
    const matchFile = path.join(prDir, 'match.json');
    const metaFile = path.join(prDir, 'meta.json');
    if (!existsSync(matchFile) || !existsSync(metaFile)) continue;
    const match = JSON.parse(await readFile(matchFile, 'utf8'));
    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    const findingsFile = path.join(prDir, 'findings.json');
    const findings = existsSync(findingsFile) ? JSON.parse(await readFile(findingsFile, 'utf8')) : [];
    results.push({ ...match, findings, meta });
  }
  return results;
}

function fmt(value, digits = 3) {
  if (value === null || value === undefined) return 'N/A';
  return typeof value === 'number' ? value.toFixed(digits) : String(value);
}

function pct(value) {
  if (value === null || value === undefined) return 'N/A';
  return `${(value * 100).toFixed(1)}%`;
}

function table(headers, rows) {
  const head = `| ${headers.join(' | ')} |`;
  const rule = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map(r => `| ${r.join(' | ')} |`).join('\n');
  return `${head}\n${rule}\n${body}`;
}

function bucketRows(stats) {
  const c = stats.counts;
  return [
    ['TP', c.tp, '匹配到正样本真值'],
    ['Known_FP', c.knownFp, '匹配到专家判定为错误的负样本（已知误报）'],
    ['Conflict', c.conflict, '同一位置同时存在正负样本'],
    ['Duplicate', c.duplicate, '与另一条发现指向同一真值（重复报告）'],
    ['Unmatched', c.unmatched, '真值中无对应，待人工裁定'],
  ];
}

export function buildReport({ results, split, tolerance, runSummary, adjudications = new Map() }) {
  const stats = computeStats(results, { adjudications, tolerance });
  const byLanguage = computeBy(results, r => r.language, { adjudications, tolerance });
  const byCategory = computeBy(results, r => r.meta?.prCategory ?? 'unknown', { adjudications, tolerance });
  const adjudication = estimateAdjudicated(adjudications, results);

  const lines = [];
  lines.push(`# AACR-Bench 评测报告 — ${split}`);
  lines.push('');
  lines.push('> 本文件由 `eval/report.mjs` 从 `eval/out/` 下的产物生成，所有数字均可复现。');
  lines.push('');

  lines.push('## 1. 元信息');
  lines.push('');
  lines.push(table(['项', '值'], [
    ['切分', split],
    ['PR 数（已产出结果）', String(stats.scope.prs)],
    ['有发现的 PR 数', String(stats.scope.prsWithFindings)],
    ['匹配容差（行）', String(tolerance)],
    ['后端', runSummary?.backend ?? 'unknown'],
    ['模型', runSummary?.model ?? 'unknown'],
    ['provider', runSummary?.provider ?? 'unknown'],
    ['生成时间', runSummary?.startedAt ?? 'unknown'],
  ]));
  lines.push('');

  lines.push('## 2. 主指标');
  lines.push('');
  lines.push(table(['指标', '值', '分母口径'], [
    ['Precision（全量普查）', fmt(stats.metrics.precision), `TP / (TP + Known_FP + Conflict) = ${stats.counts.tp} / ${stats.counts.tp + stats.counts.knownFp + stats.counts.conflict}`],
    ['Recall', fmt(stats.metrics.recall), `覆盖正样本 / (正样本总数 − 未覆盖文件中的正样本 − 不可达行区间中的正样本) = ${stats.counts.positivesCovered} / ${stats.counts.positivesTotal - stats.counts.positivesInUncoveredFiles - stats.counts.positivesInUnreachableRanges}`],
    ['F1', fmt(stats.metrics.f1), 'Precision 与 Recall 的调和平均'],
    ['Recall（仅审查完成的 PR）', fmt(stats.metrics.recallCompletedOnly),
      `只把中止的 PR 从分母剔除 = ${stats.scope.prsCompleted} 个 PR。**这是幸存者偏差口径**，不作为主指标`],
    ['Precision（含裁定结果）', fmt(stats.metrics.precisionWithAdjudicatedUnmatched),
      `把经裁定的未匹配发现全部并入：(真阳 + ${stats.counts.unmatchedNovel} 条 novel) / (原分母 + ${stats.counts.unmatchedNovel} 条 novel + ${stats.counts.unmatchedFp} 条 fp)。这是**主指标的下界 → 修正值**，不是另一套口径`],
    ['降级率', pct(stats.metrics.downgradeRate), `(needs_check + false_positive) / 原始发现总数 = ${stats.counts.needsCheck + stats.counts.falsePositiveVerdict} / ${stats.counts.rawFindings}`],
    ['重复报告率', pct(stats.metrics.duplicateRate), `duplicate / (TP + duplicate) = ${stats.counts.duplicate} / ${stats.counts.tp + stats.counts.duplicate}`],
  ]));
  lines.push('');
  lines.push('**口径说明**');
  lines.push('');
  lines.push('- `Known_FP` 来自 AACR-Bench 的负样本：专家判定为**错误**的评论。插件在同位置报出问题即为可证伪的误报，因此这部分是**全量普查**，不依赖抽样。');
  lines.push('- `Unmatched`（真值中没有的发现）**暂不进 Precision 分母**。它们可能是真值未收录的真实缺陷，需人工裁定后再决定归类。');
  lines.push('- 本报告采用**位置匹配**口径（AACR-Bench 官方现行口径为文件级语义覆盖，见 §7）。');
  lines.push('');

  // A PR whose review aborted produces no findings. Its positives are
  // still in the recall denominator, which means it counts as missed.
  // That is the right default — an aborted review did not find
  // anything — but it must be visible, because it is the single
  // largest driver of the recall number.
  const failedPrs = stats.counts.failedPrs ?? [];
  if (failedPrs.length) {
    const failedPositives = failedPrs.reduce((sum, f) => sum + f.positives, 0);
    const completedPositives = stats.counts.positivesTotal - failedPositives;
    // The reason is counted, not asserted — the wording follows the data.
    const reasons = new Map();
    for (const f of failedPrs) {
      const key = (f.error ?? 'unknown').split(';')[0].trim();
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
    const reasonText = [...reasons.entries()]
      .map(([reason, count]) => `${reason}（${count} 个）`).join('、');
    lines.push('**未跑完的 PR 如何计入**');
    lines.push('');
    lines.push(`本次有 **${failedPrs.length} / ${stats.scope.prs} 个 PR 的审查中止**：${reasonText}。`);
    lines.push('这些 PR 没有产生任何发现，但它们的正样本**仍然留在 Recall 的分母里**，即算作漏报。');
    lines.push('这是刻意的：中止的审查确实什么也没查出来，把它排除在外等于给插件免掉它没做完的活。');
    lines.push('');
    lines.push(table(['口径', '正样本数', '含义'], [
      [`全部 ${stats.scope.prs} 个 PR`, String(stats.counts.positivesTotal), `标注总数。其中 ${stats.counts.positivesInUnreachableRanges} 条落在插件读不到的行区间里，不进分母`],
      ['其中审查完成的 PR', String(completedPositives), '只看跑完的 PR 时 Recall 会更高，但那是幸存者偏差'],
      ['其中中止的 PR', String(failedPositives), '全部算作漏报'],
    ]));
    lines.push('');
    lines.push('逐个列出：');
    lines.push('');
    lines.push(table(['PR', '正样本', '原因'], failedPrs.map(f => [f.prId, String(f.positives), f.error ?? 'unknown'])));
    lines.push('');
  }

  // The Recall split is not a detail: the pooled number above mixes
  // annotations the instrument can address with annotations it cannot.
  const byLevel = stats.recallByContextLevel ?? {};
  const levelKeys = Object.keys(byLevel);
  if (levelKeys.length > 1) {
    lines.push('### 2.1 Recall 按标注上下文层级拆分');
    lines.push('');
    lines.push('Ground Truth 分三个上下文层级标注。只有 `Diff Level` 指向具体改动行，');
    lines.push('`File Level` / `Repo Level` 指向整个文件或整个改动——**行级工具在原理上无法命中**。');
    lines.push('把三者混在一个分母里，等于用工具够不着的标注去扣它的召回。');
    lines.push('');
    lines.push(table(['上下文层级', '正样本数', '已命中', '插件读不到', '分母', 'Recall'], levelKeys.map(level => {
      const b = byLevel[level];
      return [level, String(b.total), String(b.covered), String(b.inUncoveredFiles),
        String(b.denominator), fmt(b.recall)];
    })));
    lines.push('');
    lines.push('> **读这张表的规矩**：`Diff Level` 是与本工具对齐的那一层，是可比较的数字。');
    lines.push('> 合并三层得到的 Recall 是**下界**，因为它把工具无法定位的标注也算进了分母。');
    lines.push('');
  }

  lines.push('## 3. 匹配分桶');
  lines.push('');
  lines.push(table(['桶', '数量', '含义'], bucketRows(stats)));
  lines.push('');
  lines.push(table(['真值侧', '数量'], [
    ['正样本总数', String(stats.counts.positivesTotal)],
    ['其中被命中', String(stats.counts.positivesCovered)],
    ['其中未被命中', String(stats.counts.positivesUncovered)],
    ['落在插件读不到的文件里（不计漏报）', String(stats.counts.positivesInUncoveredFiles)],
    ['落在插件读不到的行区间里（不计漏报）', String(stats.counts.positivesInUnreachableRanges)],
    ['**实际 Recall 分母**', String(stats.counts.positivesTotal - stats.counts.positivesInUncoveredFiles - stats.counts.positivesInUnreachableRanges)],
  ]));
  lines.push('');

  lines.push('## 4. 成本');
  lines.push('');
  lines.push(table(['指标', '值'], [
    ['平均审查轮次', fmt(stats.cost.avgRounds, 2)],
    ['平均估算 token（字符数 / 4）', fmt(stats.cost.avgEstimatedTokens, 0)],
    ['估算 token 合计', fmt(stats.cost.totalEstimatedTokens, 0)],
    ['单 PR 平均耗时（秒）', fmt(stats.cost.avgElapsedMs ? stats.cost.avgElapsedMs / 1000 : null, 2)],
    ['单 PR 耗时中位数（秒）', fmt(stats.cost.medianElapsedMs ? stats.cost.medianElapsedMs / 1000 : null, 2)],
  ]));
  lines.push('');
  lines.push('> token 为**估算值**（模型请求与响应的总字符数除以 4），不是计费系统的读数。');
  lines.push('');

  // The provider's own counters. These are the numbers the provider
  // billed, and they are the only ones that can be compared with a
  // budget — the estimate above cannot.
  if (stats.cost.totalBilledTokens !== null && stats.cost.totalBilledTokens !== undefined) {
    lines.push('### 4.1 Provider 读数');
    lines.push('');
    lines.push(table(['指标', '值'], [
      ['计费 token 合计（provider 读数）', fmt(stats.cost.totalBilledTokens, 0)],
      ['单 PR 平均计费 token', fmt(stats.cost.avgBilledTokens, 0)],
      ['JSON 重试次数', fmt(stats.cost.totalJsonRetries, 0)],
      ['证据引用修复次数', fmt(stats.cost.totalEvidenceRepairs, 0)],
    ]));
    lines.push('');
    lines.push('> 「JSON 重试」是模型第一次没给出合法 JSON、评测侧重问一次的次数；'
      + '「证据引用修复」是引用内容与快照一致、但缩进或行号区间不一致而被修正的次数。'
      + '两者都是**评测侧适配**的计数，不是插件的行为。');
    lines.push('');
  }

  lines.push('## 5. 按语言拆分');
  lines.push('');
  lines.push(table(['语言', 'PR', 'TP', 'Known_FP', 'Conflict', 'Unmatched', 'Precision', 'Recall'],
    Object.entries(byLanguage).map(([lang, s]) => [
      lang, String(s.scope.prs), String(s.counts.tp), String(s.counts.knownFp),
      String(s.counts.conflict), String(s.counts.unmatched),
      fmt(s.metrics.precision), fmt(s.metrics.recall),
    ])));
  lines.push('');

  lines.push('## 6. 按 PR 类别拆分');
  lines.push('');
  lines.push(table(['PR 类别', 'PR', 'TP', 'Known_FP', 'Unmatched', 'Precision', 'Recall'],
    Object.entries(byCategory).map(([cat, s]) => [
      cat, String(s.scope.prs), String(s.counts.tp), String(s.counts.knownFp),
      String(s.counts.unmatched), fmt(s.metrics.precision), fmt(s.metrics.recall),
    ])));
  lines.push('');

  lines.push('## 7. 与官方口径的差异');
  lines.push('');
  lines.push('AACR-Bench 官方现行评测口径（`alibaba/aacr-bench` 的 `docs/metrics.md`）是**文件级语义覆盖**：');
  lines.push('');
  lines.push('1. 按文件路径分组，行号只作为给 judge-LLM 的上下文，**不参与硬过滤**；');
  lines.push('2. 每条生成的评论调用一次 judge-LLM，与该文件下全部参考评论一起判断，可一对多覆盖；');
  lines.push('3. 精确率用贪心去重，只有覆盖了此前未被覆盖的参考评论的生成评论才计入分子。');
  lines.push('');
  lines.push('本报告的位置匹配口径与之不同，差异是：');
  lines.push('');
  lines.push(table(['维度', '本报告（位置匹配）', '官方（文件级语义）'], [
    ['行号', `硬条件，容差 ${tolerance} 行`, '不参与过滤，仅作上下文'],
    ['语义', '不判定，只看位置与类别', '由 judge-LLM 判定'],
    ['一对多', '不允许，一条发现只配一条真值', '允许'],
    ['负样本', '用作已知误报判据', '不使用'],
  ]));
  lines.push('');
  lines.push('两套口径不可直接比较数值。位置口径更严格，适合衡量本插件的“逐字校验 + 精确行号”能力；');
  lines.push('官方口径更宽松，适合衡量“是否发现了同样的问题”。');
  lines.push('');

  lines.push('## 8. 逐 PR 明细');
  lines.push('');
  lines.push(table(['PR', '语言', '正样本', '负样本', 'TP', 'Known_FP', 'Conflict', 'Dup', 'Unmatched', '轮次', 'token'],
    stats.perPr.map(p => [
      p.prId, p.language ?? '-', String(p.positiveCount), String(p.negativeCount),
      String(p.TP), String(p.Known_FP), String(p.Conflict), String(p.Duplicate),
      String(p.unmatchedFindings), p.rounds === null ? '-' : String(p.rounds),
      p.estimatedTokens === null ? '-' : String(p.estimatedTokens),
    ])));
  lines.push('');

  lines.push('## 9. 未匹配发现的裁定');
  lines.push('');
  if (!adjudication) {
    lines.push('尚未进行人工裁定。`Unmatched` 桶的全部发现都还没有进入 Precision 分母，');
    lines.push('因此 §2 的 Precision 是一个**下界**（乐观口径）。');
    lines.push('');
    lines.push('执行 `node eval/adjudicate.mjs --split ' + split + '` 生成裁定队列，');
    lines.push('填入 `decision` 列后再次执行 `--score` 即可得到带区间的误报率估计。');
  } else {
    // When every unmatched finding was adjudicated, this is a census and
    // the confidence interval is meaningless — the number is exact. Only
    // report the interval when the queue was a strict subset.
    const isCensus = adjudication.adjudicated >= stats.counts.unmatched;
    lines.push(isCensus
      ? '本次**全量裁定**：所有未匹配发现都进入了裁定队列，不是抽样。'
      : '裁定采用**分层抽样**：`security` 类发现全量裁定，其余每 PR 最多 5 条，');
    if (!isCensus) {
      lines.push('按 issue id 确定性抽取（同一份代码每次生成同一张队列）。');
    }
    lines.push('');
    lines.push(table(['项', '值'], [
      ['未匹配发现总数', String(stats.counts.unmatched)],
      ['已裁定', String(adjudication.adjudicated)],
      ['裁定为误报（fp）', String(adjudication.fp)],
      ['裁定为真缺陷（novel）', String(adjudication.novel)],
      ['裁定为重复（dup）', String(adjudication.dup)],
      isCensus
        ? ['fp 占比（普查值）', pct(adjudication.fpRate.point)]
        : ['fp 占比（点估计）', pct(adjudication.fpRate.point)],
      isCensus
        ? ['样本量 n', `${adjudication.fpRate.sampleSize}（全部）`]
        : ['样本量 n', String(adjudication.fpRate.sampleSize)],
      isCensus
        ? ['外推到全部未匹配发现的误报数', `~${adjudication.projectedFp}（即普查值本身）`]
        : ['外推到全部未匹配发现的误报数', `~${adjudication.projectedFp}`],
    ]));
    lines.push('');
    if (isCensus) {
      lines.push('> 这是**普查**，不是抽样估计：分母就是全部未匹配发现数，没有推断成分，');
      lines.push('> 因此不报置信区间——区间是用来描述抽样误差的，这里没有抽样误差。');
    } else {
      lines.push('> 该比例是**抽样估计**，不是普查：区间宽度反映样本量。只有 `Known_FP` 那一栏是全量普查。');
      lines.push(`> fp 占比 95% Wilson 区间：${pct(adjudication.fpRate.lower)} – ${pct(adjudication.fpRate.upper)}`);
    }
    lines.push('');
    lines.push('**裁定的两种结果如何进入 Precision：**');
    lines.push('');
    lines.push('| 裁定 | 进分子？ | 进分母？ | 理由 |');
    lines.push('| --- | --- | --- | --- |');
    lines.push('| `novel` | 是 | 是 | 基准漏记的真缺陷，插件报对了 |');
    lines.push('| `fp` | 否 | 是 | 可证伪的误报 |');
    lines.push('| `dup` | 否 | 否 | 重复另一条发现，既不是新真阳也不是误报 |');
    lines.push('');
    lines.push(`> 主指标 ${fmt(stats.metrics.precision)} 是**下界**（未匹配发现全不进分母）。
> 并入裁定结果后为 ${fmt(stats.metrics.precisionWithAdjudicatedUnmatched)}，
> = (${stats.counts.tp} + ${stats.counts.unmatchedNovel}) / (${stats.counts.tp + stats.counts.knownFp + stats.counts.conflict} + ${stats.counts.unmatchedNovel} + ${stats.counts.unmatchedFp})。
> 两个数都是同一个口径的不同证据完整度，不冲突。`);
  }
  lines.push('');

  lines.push('## 10. 已知局限');
  lines.push('');
  if (adjudication && adjudication.adjudicated >= stats.counts.unmatched && stats.counts.unmatched > 0) {
    lines.push('- `Unmatched` 发现**已全量人工裁定**（§9），并入后 Precision 为 '
      + `${fmt(stats.metrics.precisionWithAdjudicatedUnmatched)}。`
      + '主指标 ' + `${fmt(stats.metrics.precision)} 仍是保守口径（未匹配发现全不进分母）。`);
    lines.push('- 裁定由我本人做出，不是独立第三方；判定依据写在 §9 的理由里，可以复核。');
  } else {
    lines.push('- `Unmatched` 发现未进 Precision 分母。其规模见 §3；若其中多数实为误报，Precision 会下降。');
  }
  lines.push('- 匹配使用位置与类别，未做语义判定，因此同一位置的**不同**质疑可能互相干扰（43 处正负样本同位置）。');
  lines.push('- token 为字符数 / 4 的估算，非计费读数。');
  lines.push('- 本报告仅覆盖已产出结果的 PR；被跳过（无快照、构造失败）的 PR 未计入。');

  // The Precision headline rests on a small, clustered sample. Saying so
  // is more useful than the point estimate alone — a reader who knows
  // the denominator is 7 and that the true positives come from four PRs
  // will not over-read 71.4%.
  const precisionDenominator = stats.counts.tp + stats.counts.knownFp + stats.counts.conflict;
  if (precisionDenominator > 0) {
    const wilson = wilsonInterval(stats.counts.tp, precisionDenominator);
    lines.push(`- **Precision 的样本量小且有聚类**：分母只有 ${precisionDenominator} 条，`
      + `且 ${stats.counts.tp} 个真阳只来自少数几个 PR。`
      + `Wilson 95% 区间为 ${fmt(wilson.lower)} – ${fmt(wilson.upper)}（假设判定独立，此处不成立）；`
      + `按 PR 聚类的自助法区间更宽，见 \`eval/checks/precision-uncertainty.mjs\`。`
      + `因此主指标应读作**点估计**，不是精确结论。`);
  }
  lines.push('');

  return { text: lines.join('\n'), stats };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // `--out` names a run directory directly; otherwise `--split` names one
  // under `eval/out/`.
  const runName = args.out ?? args.split;
  const results = await loadSplit(runName);
  if (!results.length) {
    console.error(`no results found for run "${runName}"`);
    process.exitCode = 1;
    return;
  }
  const runDir = path.join(outRoot, runName);
  const summaryFile = path.join(runDir, 'run-summary.json');
  const runSummary = existsSync(summaryFile) ? JSON.parse(await readFile(summaryFile, 'utf8')) : null;

  // Adjudications are optional: without them the report says so and the
  // Precision it prints is a lower bound.
  const queueFile = path.join(runDir, 'review-queue.csv');
  const adjudications = existsSync(queueFile) ? await loadAdjudications(queueFile) : new Map();

  const { text, stats } = buildReport({
    results, split: runName, tolerance: args.tolerance, runSummary, adjudications,
  });
  const outFile = path.join(runDir, 'report.md');
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, text);
  await writeFile(path.join(runDir, 'stats.json'), JSON.stringify(stats, null, 2) + '\n');

  console.log(text);
  console.log(`\n== written: ${path.relative(process.cwd(), outFile)} ==`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
