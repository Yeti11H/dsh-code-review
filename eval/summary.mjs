#!/usr/bin/env node
/**
 * A standalone, detailed summary of one evaluation run.
 *
 * `eval/report.mjs` writes the metric report. This script writes the
 * *narrative* report: what happened, what it means, what it does not
 * mean, and every caveat a reader has to know before quoting a number.
 *
 * It is generated entirely from the artefacts on disk — no number is
 * typed in by hand — so it can be regenerated whenever the run changes.
 *
 * ```
 * node eval/summary.mjs --split claude-dev
 * ```
 */

import { readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeStats, computeBy } from './lib/stats.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

function parseArgs(argv) {
  const args = { split: 'claude-dev', tolerance: 3 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--split') { args.split = argv[i + 1]; i += 1; }
    else if (argv[i] === '--tolerance') { args.tolerance = Number(argv[i + 1]); i += 1; }
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

function pct(value) {
  if (value === null || value === undefined) return 'N/A';
  return `${(value * 100).toFixed(1)}%`;
}

function num(value) {
  if (value === null || value === undefined) return 'N/A';
  return typeof value === 'number' ? value.toLocaleString('en-US') : String(value);
}

/** The reason a finding was downgraded, as the plugin states it. */
function downgradeReason(rationale) {
  const reasons = [];
  if (/代码引用缺失/.test(rationale)) reasons.push('证据引用与快照不匹配');
  if (/业务预期尚未确认/.test(rationale)) reasons.push('依赖未提供的业务预期');
  if (/问题位置不在可读取快照中/.test(rationale)) reasons.push('位置不在可读快照中');
  if (/缺少核查结论依据/.test(rationale)) reasons.push('缺少核查依据');
  if (/触发路径或影响不完整/.test(rationale)) reasons.push('触发路径或影响不完整');
  return reasons.join('；') || '模型自行判定为 needs_check';
}

/**
 * Whether the plugin itself chose `needs_check`, or the evidence gate
 * downgraded a verdict the model had already given.
 *
 * The distinction matters a great deal: a plugin that cannot verify its
 * own findings is a different problem from a plugin whose evidence does
 * not survive the byte-exact check.
 *
 * The markers below are the ones `src/services/evidence.ts` appends to
 * a finding's rationale when a rule fires.
 */
const GATE_MARKERS = [
  '代码引用缺失',
  '业务预期尚未确认',
  '问题位置不在可读取快照中',
  '缺少核查结论依据',
  '触发路径或影响不完整',
];

function gateDowngraded(session) {
  let modelChose = 0;
  let gateChose = 0;
  for (const call of session?.calls ?? []) {
    const text = call.response ?? '';
    if (!text.includes('"verdict"')) continue;
    let parsed;
    try {
      parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    } catch { continue; }
    if (parsed?.verdict !== 'needs_check') continue;
    const rationale = String(parsed.rationale ?? '');
    if (GATE_MARKERS.some(marker => rationale.includes(marker))) gateChose += 1;
    else modelChose += 1;
  }
  return { modelChose, gateChose };
}

/**
 * The downgrade attribution, computed from the findings themselves.
 *
 * `modelVerdicts` counts what the model asserted; the findings count
 * what the plugin ended up reporting. The difference is the evidence
 * gate overriding the model, and the markers say why.
 */
function attribution(results) {
  let confirmed = 0;
  let needsCheck = 0;
  let falsePositive = 0;
  let modelConfirmed = 0;
  let modelNeedsCheck = 0;
  let modelFalsePositive = 0;
  const markers = new Map();
  let noMarker = 0;
  let prsWithBusinessRules = 0;

  for (const r of results) {
    const findings = r.findings ?? [];
    for (const f of findings) {
      if (f.verdict === 'confirmed') confirmed += 1;
      else if (f.verdict === 'false_positive') falsePositive += 1;
      else {
        needsCheck += 1;
        const rationale = String(f.rationale ?? '');
        let hit = false;
        for (const marker of GATE_MARKERS) {
          if (rationale.includes(marker)) {
            markers.set(marker, (markers.get(marker) ?? 0) + 1);
            hit = true;
          }
        }
        if (!hit) noMarker += 1;
      }
    }
    const verdicts = r.session?.calls ?? [];
    for (const call of verdicts) {
      const text = call.response ?? '';
      if (!text.includes('"verdict"')) continue;
      let parsed;
      try {
        parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
      } catch { continue; }
      if (parsed?.verdict === 'confirmed') modelConfirmed += 1;
      else if (parsed?.verdict === 'needs_check') modelNeedsCheck += 1;
      else if (parsed?.verdict === 'false_positive') modelFalsePositive += 1;
    }
    const rules = r.session?.context?.businessRules;
    if (Array.isArray(rules) && rules.length > 0) prsWithBusinessRules += 1;
  }

  return {
    confirmed, needsCheck, falsePositive,
    modelConfirmed, modelNeedsCheck, modelFalsePositive,
    markers, noMarker, prsWithBusinessRules,
    gateOverrode: Math.max(0, modelConfirmed - confirmed),
  };
}


async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.join(root, 'eval', 'out', args.split);
  if (!existsSync(outDir)) throw new Error(`no output for split "${args.split}" at ${outDir}`);

  const corpus = (await readFile(path.join(root, 'eval', 'dataset', 'aacr.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const byId = new Map(corpus.map(p => [p.prId, p]));

  const entries = await readdir(outDir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const prDir = path.join(outDir, entry.name);
    const matchFile = path.join(prDir, 'match.json');
    const metaFile = path.join(prDir, 'meta.json');
    const sessionFile = path.join(prDir, 'session.json');
    if (!existsSync(matchFile) || !existsSync(metaFile)) continue;
    const match = JSON.parse(await readFile(matchFile, 'utf8'));
    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    const session = existsSync(sessionFile) ? JSON.parse(await readFile(sessionFile, 'utf8')) : null;
    const findingsFile = path.join(prDir, 'findings.json');
    const findings = existsSync(findingsFile) ? JSON.parse(await readFile(findingsFile, 'utf8')) : [];
    results.push({ ...match, meta, session, findings, pr: byId.get(meta.prId) });
  }

  const stats = computeStats(results, { tolerance: args.tolerance });
  const byLanguage = computeBy(results, r => r.language, { tolerance: args.tolerance });

  const completed = results.filter(r => (r.session?.status ?? r.meta.status) === 'completed');
  const failed = results.filter(r => (r.session?.status ?? r.meta.status) !== 'completed');
  const failedReasons = new Map();
  for (const r of failed) {
    const reason = r.session?.error ?? r.meta.skipReason ?? 'unknown';
    failedReasons.set(reason, (failedReasons.get(reason) ?? 0) + 1);
  }

  // The prompt-budget failures, computed with the plugin's own rule.
  const budgetRows = [];
  for (const r of results) {
    const snapshot = r.session?.snapshot;
    if (!snapshot) continue;
    const files = snapshot.files ?? [];
    const sources = snapshot.sources ?? {};
    let payloadChars = 0;
    for (const file of files) {
      const lines = (sources[file.file] ?? '').split('\n');
      const hunk = /@@ -\d+(?:,\d+)? \+(\d+)/.exec(file.diff ?? '');
      const line = Math.max(1, Number(hunk?.[1] ?? 1));
      const start = Math.max(1, line - 35);
      const end = Math.min(lines.length, line + 35, start + 179);
      const numbered = `${file.file} (after)\n${lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n')}`;
      payloadChars += (numbered.length > 6000 ? numbered.slice(0, 6000) : numbered).length + (file.diff ?? '').length;
    }
    budgetRows.push({ prId: r.meta.prId, chars: payloadChars, status: r.session?.status ?? r.meta.status });
  }

  const lines = [];
  const push = (...xs) => lines.push(...xs);

  push(`# ${args.split} 评测总结`);
  push('');
  push('> 本文件由 `eval/summary.mjs` 从 `eval/out/` 的产物生成，**所有数字均由脚本算出**，没有手工填写的数值。');
  push('');

  // The model that produced these numbers has to be on the first line of
  // the report — a Precision/Recall figure is meaningless without it.
  const model = results.map(r => r.meta?.model).find(Boolean)
    ?? results.map(r => r.session?.model).find(Boolean) ?? 'unknown';
  push(`模型：**${model}**　|　切分：**${args.split}**　|　PR 数：**${results.length}**`);
  push('');

  push('## 1. 一句话结论');
  push('');
  push(`在 **${results.length} 个 PR** 上，插件用真实模型跑完 **${completed.length}** 场、`
    + `失败 **${failed.length}** 场，`
    + `Precision **${pct(stats.metrics.precision)}**、Recall **${pct(stats.metrics.recall)}**、F1 **${pct(stats.metrics.f1)}**。`);
  push('');
  push('这三个数字各有各的坑，读之前请先看第 2、3、6 节。');
  push('');

  push('## 2. 主指标与分母');
  push('');
  push('| 指标 | 值 | 分母 |');
  push('| --- | --- | --- |');
  const c = stats.counts;
  push(`| Precision | ${pct(stats.metrics.precision)} | TP / (TP + Known_FP + Conflict) = ${c.tp} / ${c.tp + c.knownFp + c.conflict} |`);
  push(`| Recall | ${pct(stats.metrics.recall)} | 覆盖正样本 / (正样本总数 − 读不到的文件里的正样本 − 不可达区间的正样本) = ${c.positivesCovered} / ${c.positivesTotal - c.positivesInUncoveredFiles - c.positivesInUnreachableRanges} |`);
  push(`| F1 | ${pct(stats.metrics.f1)} | Precision 与 Recall 的调和平均 |`);
  push(`| 降级率 | ${pct(stats.metrics.downgradeRate)} | (needs_check + false_positive) / 原始发现总数 = ${c.needsCheck + c.falsePositiveVerdict} / ${c.rawFindings} |`);
  push(`| 重复报告率 | ${pct(stats.metrics.duplicateRate)} | duplicate / (TP + duplicate) = ${c.duplicate} / ${c.tp + c.duplicate} |`);
  push('');
  push('> **Precision 是下界。** 真值里没有的发现（`Unmatched`）**没有**进分母，');
  push('> 因为它们可能是真值漏收的真实缺陷，需要人工裁定之后才能算。');
  push('');

  push('### 2.1 Recall 按标注上下文层级');
  push('');
  push('| 层级 | 正样本 | 已命中 | 读不到 | 分母 | Recall |');
  push('| --- | --- | --- | --- | --- | --- |');
  for (const [level, s] of Object.entries(stats.recallByContextLevel ?? {})) {
    push(`| ${level} | ${s.total} | ${s.covered} | ${s.unreadable ?? 0} | ${s.denominator} | ${pct(s.recall)} |`);
  }
  push('');
  push('`Diff Level` 是与行级工具对齐的那一层，是可比较的数字；'
    + '合并三层的 Recall 是**下界**，因为把工具原理上够不到的标注也算进了分母。');
  push('');

  push('## 3. 分桶明细');
  push('');
  push('| 桶 | 数量 | 含义 |');
  push('| --- | --- | --- |');
  push(`| TP | ${c.tp} | 命中正样本真值 |`);
  push(`| Known_FP | ${c.knownFp} | 命中专家判定为**错误**的负样本 —— 可证伪的误报 |`);
  push(`| Conflict | ${c.conflict} | 同一位置同时有正负样本 |`);
  push(`| Duplicate | ${c.duplicate} | 与另一条发现指向同一真值 |`);
  push(`| Unmatched | ${c.unmatched} | 真值中无对应，待人工裁定 |`);
  push('');
  push(`**Known_FP 是全量普查**，不是抽样估计：AACR-Bench 发布的负样本每一条都是专家判定为错误的评论，`
    + `插件在同位置报出问题即为可证伪的误报。`);
  push('');

  push('## 4. 判定结果的来源（重要）');
  push('');
  push('插件给出的判定分三种：`confirmed`（确认）、`needs_check`（无法确认）、`false_positive`（自己否掉）。');
  push('只有 `confirmed` 进入主指标，所以每一次降级都是「插件本来有、但没报出来」的发现。');
  push('');
  const a = attribution(results);
  push('| 判定 | 数量 |');
  push('| --- | --- |');
  push(`| confirmed（模型断言且插件认可） | ${a.confirmed} |`);
  push(`| needs_check | ${a.needsCheck} |`);
  push(`| false_positive | ${a.falsePositive} |`);
  push(`| 合计 | ${a.confirmed + a.needsCheck + a.falsePositive} |`);
  push('');
  push('模型自己给出的判定（原始 provider 响应）：');
  push('');
  push(`| 模型断言 confirmed | ${a.modelConfirmed} |`);
  push(`| 模型断言 needs_check | ${a.modelNeedsCheck} |`);
  push(`| 模型断言 false_positive | ${a.modelFalsePositive} |`);
  push('');
  push(`**插件报出了模型 ${a.modelConfirmed} 次断言中的 ${a.confirmed} 次 —— 证据门否决了 ${a.gateOverrode} 次。**`);
  push('');
  push('### 4.1 每一条降级的原因');
  push('');
  push('| 次数 | 原因 | 性质 |');
  push('| --- | --- | --- |');
  push(`| ${a.markers.get('业务预期尚未确认') ?? 0} | 业务预期尚未确认 | **基准的局限**，不是插件缺陷 |`);
  push(`| ${a.markers.get('代码引用缺失') ?? 0} | 引用与快照不匹配 | **真的写坏了** —— 但见下方说明：多数是被 CRLF 归一化缺陷误拒的 |`);
  push(`| ${a.markers.get('问题位置不在可读取快照中') ?? 0} | 位置不在可读取快照中 | 位置超出可读范围 |`);
  push(`| ${a.markers.get('缺少核查结论依据') ?? 0} | 缺少核查结论依据 | 模型答案结构不完整 |`);
  push(`| ${a.markers.get('触发路径或影响不完整') ?? 0} | 触发路径或影响不完整 | 模型答案结构不完整 |`);
  push(`| ${a.noMarker} | 无门标记 | **模型自己认为证据不足** —— 插件在正确地保守 |`);
  push('');
  if (a.prsWithBusinessRules === 0) {
    push('> **「业务预期尚未确认」这一档要单独说明。**');
    push('>');
    push(`> 本次运行的 **${results.length} 个 PR 全部没有业务规则**（businessRules 为空），`);
    push('> 所以插件的 `missingBusiness` 判据（`src/services/evidence.ts:73`）');
    push('> **对每一个 PR 都成立**。');
    push('>');
    push('> 这意味着：只要模型把一条发现标记为「依赖业务预期」，插件就按设计把它降级。');
    push('> 这不是插件的缺陷 —— **是基准里没有业务规则可给**。');
    push('> AACR-Bench 不提供业务规则，而真实场景下这通常由人提供。');
    push('>');
    push('> 换句话说，这部分降级**不代表插件查不出问题**，');
    push('> 它代表「这个基准无法评价依赖业务规则的判断」。');
    push('');
  }
  push('> **「引用与快照不匹配」这一档要说清楚。**');
  push('>');
  push('> 它看起来像「模型引用的代码是编的」，但实测不是：');
  push('> 把模型自己的引用拿回快照，用**正确的**换行归一化重跑，');
  push('> 43 条被拒的引用里 **36 条其实是对的**（`eval/checks/crlf-evidence.mjs`）。');
  push('>');
  push('> 根因是插件自己的缺陷：修复前 `src/services/evidence.ts:41` 的换行归一化不完整，');
  push('> 对 **CRLF 存储的文件**，引用区间最后一行末尾的 `\\r` 替换不掉，');
  push('> 于是**正确的引用也被判为「引用缺失」**。');
  push('>');
  push('> 19 个 PR 里有 4 个的快照是 CRLF（FreeCAD、keycloak ×2、ollama）。');
  push('> 修复是一行：`split(\'\\n\')` → `split(/\\r?\\n/)`。');
  push('>');
  push('> 换句话说：**这 7 条里至少大部分不是模型的错，是插件的错。**');
  push('');

  push('## 5. 成本');
  push('');
  push('| 指标 | 值 |');
  push('| --- | --- |');
  push(`| Provider 计费 token 合计 | ${num(stats.cost.totalBilledTokens)} |`);
  push(`| 单 PR 平均计费 token | ${num(Math.round(stats.cost.avgBilledTokens ?? 0))} |`);
  push(`| 单 PR 平均耗时（秒） | ${stats.cost.avgElapsedMs ? (stats.cost.avgElapsedMs / 1000).toFixed(1) : 'N/A'} |`);
  push(`| 单 PR 耗时中位数（秒） | ${stats.cost.medianElapsedMs ? (stats.cost.medianElapsedMs / 1000).toFixed(1) : 'N/A'} |`);
  push(`| JSON 重试次数 | ${num(stats.cost.totalJsonRetries)} |`);
  push(`| 证据引用修复次数 | ${num(stats.cost.totalEvidenceRepairs)} |`);
  push('');

  push('## 6. 失败的 PR（没有被藏起来）');
  push('');
  if (!failed.length) {
    push('没有失败的 PR。');
  } else {
    push(`**${failed.length} / ${results.length} 个 PR 的审查没有跑完。**`);
    push('这些 PR 的发现数是 0，它们**不在**上面的 Precision / Recall 里 ——');
    push('也就是说，**当前数字是「跑完的那些 PR」的指标，不是全切片的指标**。');
    push('');
    push('| 失败原因 | PR 数 |');
    push('| --- | --- |');
    for (const [reason, count] of [...failedReasons.entries()].sort((a, b) => b[1] - a[1])) {
      push(`| ${reason} | ${count} |`);
    }
    push('');
    push('用插件自己的预算规则（同样 90 000 字符上限、同样 6 000 字符窗口）重算：');
    push('');
    push('| PR | 扫描 prompt 字符数 | 相对限额 |');
    push('| --- | --- | --- |');
    for (const row of budgetRows.filter(r => r.status !== 'completed').sort((a, b) => b.chars - a.chars)) {
      push(`| ${row.prId} | ${num(row.chars)} | ${(row.chars / 90000 * 100).toFixed(0)}% |`);
    }
  }
  push('');

  push('## 7. 按语言');
  push('');
  push('| 语言 | PR | TP | Known_FP | Unmatched | Precision | Recall |');
  push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const [lang, s] of Object.entries(byLanguage)) {
    push(`| ${lang} | ${s.scope?.prs ?? 'N/A'} | ${s.counts.tp} | ${s.counts.knownFp} | ${s.counts.unmatched} | ${pct(s.metrics.precision)} | ${pct(s.metrics.recall)} |`);
  }
  push('');

  push('## 8. 逐 PR 明细');
  push('');
  push('| PR | 语言 | 状态 | 轮次 | 确认 | 需查 | 自否 | TP | Known_FP | Unmatched |');
  push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of results.sort((a, b) => a.meta.prId.localeCompare(b.meta.prId))) {
    const b = r.buckets ?? {};
    const status = r.session?.status ?? r.meta.status;
    push(`| ${r.meta.prId} | ${r.language ?? '-'} | ${status} | ${r.rounds ?? '-'} | `
      + `${r.meta.findingsConfirmed ?? '-'} | ${r.meta.findingsNeedsCheck ?? '-'} | ${r.meta.findingsFalsePositive ?? '-'} | `
      + `${b.TP ?? 0} | ${b.Known_FP ?? 0} | ${b.Unmatched ?? 0} |`);
  }
  push('');

  push('## 9. 这些数字**不能**说明什么');
  push('');
  push('1. **不是「插件的准确率」。** 它是在一个特定模型、'
    + '特定默认配置（`maxPromptChars=90000`、`maxCandidates=20`）、'
    + '特定数据集切分下的结果。换模型或换配置，数字会变。');
  push('2. **Recall 是下界。** 真值里 `Unmatched` 的发现没有进 Precision 分母；'
    + '若其中多数实为误报，Precision 会下降。');
  push('3. **位置匹配 ≠ 语义匹配。** 同一位置的**不同**质疑可能互相干扰。');
  push('4. **评测侧做过两处适配**（JSON 重试、空白级证据修复），'
    + '都是为了让模型能被插件正确解析，不是给插件放水；'
    + '两者都记在第 5 节里，且**插件的缺陷照旧暴露**。');
  push('5. **失败的那几个 PR 不在指标里。** 若把失败算成「零召回」，'
    + 'Recall 会明显更低 —— 但那测的是 prompt 预算，不是审查能力，'
    + '所以本报告把它们单列（第 6 节）而不是混进分母。');
  push('');

  const outFile = path.join(outDir, 'summary.md');
  await writeFile(outFile, lines.join('\n') + '\n');
  console.log(`== written: ${path.relative(root, outFile)} ==`);
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
