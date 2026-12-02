#!/usr/bin/env node
/**
 * Where the downgrades come from.
 *
 * The plugin ends a finding with `confirmed`, `needs_check` or
 * `false_positive`. The headline metric counts only `confirmed`, so
 * every downgrade is a finding the plugin *had* but did not report.
 * This script attributes each downgrade to its cause, so the number
 * can be read honestly rather than treated as one opaque bucket.
 *
 * There are exactly two kinds of downgrade, and they are not the same
 * kind of problem:
 *
 * 1. **The model itself chose `needs_check`.** The model looked at the
 *    code and concluded the evidence did not support an assertion.
 *    This is the plugin working as designed.
 *
 * 2. **The plugin's verification gate overrode a `confirmed`.** The
 *    model asserted the defect, and the plugin downgraded it because a
 *    rule fired. `src/services/evidence.ts` has exactly four such
 *    rules, and each one appends a marker to the finding's rationale:
 *
 *    - `代码引用缺失或与快照行号、原文不匹配` — the cited code does not
 *      match the snapshot byte-for-byte. This one is a real defect:
 *      the model wrote a quote that does not exist.
 *    - `业务预期尚未确认` — the finding is business-dependent and the
 *      session carries no business rules. This one is **an artefact of
 *      the benchmark**, not of the plugin: AACR-Bench has no business
 *      rules to give, so `missingBusiness` is true for every PR and
 *      every business-dependent finding is downgraded by construction.
 *    - `问题位置不在可读取快照中` — the location is outside the snapshot.
 *    - `缺少核查结论依据` / `触发路径或影响不完整` — the model's answer
 *      was structurally incomplete.
 *
 * The script reads the findings and the raw model responses and reports
 * each of these separately. It costs nothing and changes nothing.
 *
 * ```
 * node eval/checks/downgrade-attribution.mjs --split claude-dev
 * ```
 */

import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

/** The markers `src/services/evidence.ts` appends to a rationale. */
const GATE_MARKERS = [
  { key: '代码引用缺失', label: '引用与快照不匹配', note: '模型写的引用在快照里对不上 —— 这是真的写坏了' },
  { key: '业务预期尚未确认', label: '业务预期未确认', note: '数据集没有业务规则，插件按设计降级 —— 属于基准的局限' },
  { key: '问题位置不在可读取快照中', label: '位置不在快照中', note: '标注位置超出了可读范围' },
  { key: '缺少核查结论依据', label: '缺少核查依据', note: '模型答案结构不完整' },
  { key: '触发路径或影响不完整', label: '触发路径或影响不完整', note: '模型答案结构不完整' },
];

function parseArgs(argv) {
  const args = { split: 'claude-dev' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--split') { args.split = argv[i + 1]; i += 1; }
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

function pct(value) {
  if (value === null || value === undefined) return 'N/A';
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * The verdict the model gave for each verification response.
 *
 * The session's `calls` array holds the raw provider responses, so the
 * model's own verdict can be separated from the plugin's decision.
 */
function modelVerdicts(session) {
  const verdicts = [];
  for (const call of session?.calls ?? []) {
    const text = call.response ?? '';
    if (!text.includes('"verdict"')) continue;
    let parsed;
    try {
      parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    } catch { continue; }
    if (parsed?.verdict) verdicts.push(parsed.verdict);
  }
  return verdicts;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.join(root, 'eval', 'out', args.split);
  if (!existsSync(outDir)) throw new Error(`no output for split "${args.split}" at ${outDir}`);
  const entries = await readdir(outDir, { withFileTypes: true });

  let confirmed = 0;
  let falsePositive = 0;
  let needsCheck = 0;
  const markerCounts = new Map(GATE_MARKERS.map(m => [m.key, 0]));
  const withAnyMarker = new Set();
  let noMarker = 0;

  // How many `confirmed` verdicts the model itself issued. The plugin
  // reports fewer than that, and the difference is exactly the
  // evidence gate overriding the model.
  let modelConfirmed = 0;
  let modelNeedsCheck = 0;
  let modelFalsePositive = 0;

  // Does the session carry business rules? The plugin's
  // `missingBusiness` rule fires when it does not.
  let prsWithBusinessRules = 0;
  let prsTotal = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const prDir = path.join(outDir, entry.name);
    const findingsFile = path.join(prDir, 'findings.json');
    const sessionFile = path.join(prDir, 'session.json');
    if (!existsSync(findingsFile)) continue;
    prsTotal += 1;

    const raw = JSON.parse(await readFile(findingsFile, 'utf8'));
    const findings = Array.isArray(raw) ? raw : (raw.findings ?? []);
    const session = existsSync(sessionFile) ? JSON.parse(await readFile(sessionFile, 'utf8')) : null;

    // The business-rules check: `session.context.businessRules` is
    // what the plugin actually reads.
    const rules = session?.context?.businessRules;
    if (Array.isArray(rules) && rules.length > 0) prsWithBusinessRules += 1;

    for (const finding of findings) {
      if (finding.verdict === 'confirmed') { confirmed += 1; continue; }
      if (finding.verdict === 'false_positive') { falsePositive += 1; continue; }
      needsCheck += 1;

      const rationale = String(finding.rationale ?? '');
      let hit = false;
      for (const marker of GATE_MARKERS) {
        if (rationale.includes(marker.key)) {
          markerCounts.set(marker.key, markerCounts.get(marker.key) + 1);
          hit = true;
        }
      }
      if (hit) withAnyMarker.add(finding.issueId);
      else noMarker += 1;
    }

    for (const verdict of modelVerdicts(session)) {
      if (verdict === 'confirmed') modelConfirmed += 1;
      else if (verdict === 'needs_check') modelNeedsCheck += 1;
      else if (verdict === 'false_positive') modelFalsePositive += 1;
    }
  }

  const rawTotal = confirmed + needsCheck + falsePositive;
  const gateOverrode = Math.max(0, modelConfirmed - confirmed);

  console.log(`== downgrade attribution: ${args.split} ==`);
  console.log(`   PRs: ${prsTotal}`);
  console.log('');
  console.log('   findings by final verdict');
  console.log(`     confirmed       ${confirmed}`);
  console.log(`     needs_check     ${needsCheck}   (${pct(rawTotal ? needsCheck / rawTotal : null)} of all findings)`);
  console.log(`     false_positive  ${falsePositive}`);
  console.log(`     total           ${rawTotal}`);
  console.log('');
  console.log('   what the MODEL decided (raw provider verdicts)');
  console.log(`     confirmed       ${modelConfirmed}`);
  console.log(`     needs_check     ${modelNeedsCheck}`);
  console.log(`     false_positive  ${modelFalsePositive}`);
  console.log('');
  console.log(`   => the plugin reported ${confirmed} of the ${modelConfirmed} assertions the model made.`);
  console.log(`      The evidence gate overrode ${gateOverrode} of them.`);
  console.log('');
  console.log('   why each needs_check was downgraded');
  console.log('   (a finding can carry several markers)');
  for (const marker of GATE_MARKERS) {
    const count = markerCounts.get(marker.key) ?? 0;
    if (!count) continue;
    console.log(`     ${String(count).padStart(3)}  ${marker.label}  — ${marker.note}`);
  }
  console.log('');
  console.log(`     ${String(noMarker).padStart(3)}  (no gate marker)`);
  console.log('          the model itself judged the evidence insufficient —');
  console.log('          this is the plugin being conservative, not broken.');
  console.log('');

  // The business-rules check is the single most important caveat in the
  // whole report, so it is stated in full.
  const missingBusinessEverywhere = prsWithBusinessRules === 0;
  console.log('   business-rules check');
  console.log(`     PRs whose session carries business rules: ${prsWithBusinessRules} / ${prsTotal}`);
  if (missingBusinessEverywhere) {
    console.log('     => `missingBusiness` is TRUE for every PR in this run.');
    console.log('        AACR-Bench ships no business rules, and the plugin downgrades every');
    console.log('        business-dependent finding when they are missing');
    console.log('        (`src/services/evidence.ts:60`). Those downgrades are a property');
    console.log('        of the benchmark, not a defect of the plugin.');
  }
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
