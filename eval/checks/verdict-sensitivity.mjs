#!/usr/bin/env node
/**
 * What the verdicts cost.
 *
 * The plugin ends every finding with one of three verdicts:
 *
 * - `confirmed`      the plugin asserts the defect, with evidence that
 *                    matches the snapshot byte-for-byte.
 * - `needs_check`    the plugin could not confirm it. The plugin itself
 *                    does *not* count these as reported defects, and
 *                    neither does the headline metric.
 * - `false_positive` the plugin rejected its own candidate.
 *
 * The headline Precision counts only `confirmed`. That is the right
 * default — a plugin must not look precise by refusing to answer — but
 * it leaves a question open: **how much does the plugin's own
 * conservatism cost, and what would the numbers be if it were more
 * confident?**
 *
 * This script answers that by re-matching the same findings under
 * different verdict policies. It re-reads the artefacts on disk, so it
 * costs nothing and cannot change the headline numbers.
 *
 * ```
 * node eval/checks/verdict-sensitivity.mjs --split claude-dev
 * ```
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractFindings, matchFindings } from '../lib/match.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

const POLICIES = [
  { name: 'confirmed only (headline)', verdicts: ['confirmed'] },
  { name: 'confirmed + needs_check', verdicts: ['confirmed', 'needs_check'] },
  { name: 'confirmed + false_positive', verdicts: ['confirmed', 'false_positive'] },
  { name: 'every verdict', verdicts: ['confirmed', 'needs_check', 'false_positive'] },
];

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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const corpus = (await readFile(path.join(root, 'eval', 'dataset', 'aacr.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const byId = new Map(corpus.map(p => [p.prId, p]));

  const outDir = path.join(root, 'eval', 'out', args.split);
  if (!existsSync(outDir)) throw new Error(`no output for split "${args.split}" at ${outDir}`);
  const { readdir } = await import('node:fs/promises');
  const entries = await readdir(outDir, { withFileTypes: true });

  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const prDir = path.join(outDir, entry.name);
    const metaFile = path.join(prDir, 'meta.json');
    const findingsFile = path.join(prDir, 'findings.json');
    const sessionFile = path.join(prDir, 'session.json');
    if (!existsSync(metaFile) || !existsSync(findingsFile) || !existsSync(sessionFile)) continue;

    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    const pr = byId.get(meta.prId);
    if (!pr) continue;
    const findings = JSON.parse(await readFile(findingsFile, 'utf8'));
    const session = JSON.parse(await readFile(sessionFile, 'utf8'));

    const row = { prId: meta.prId, status: meta.status, policies: {} };
    for (const policy of POLICIES) {
      const match = matchFindings({
        findings,
        pr,
        tolerance: args.tolerance,
        omissions: session?.snapshot?.omissions ?? [],
        sources: session?.snapshot?.sources ?? null,
        verdicts: policy.verdicts,
      });
      const b = match.buckets;
      const denominator = b.TP + b.Known_FP + b.Conflict;
      const coverage = match.coverage ?? {};
      // The recall denominator is the positives the plugin could have
      // reached: the total, minus those in files the plugin could not
      // read, minus those pointing at an unreachable range.
      const recallDenominator = match.groundTruthCount
        - (coverage.gtCommentsInUncoveredFiles ?? 0)
        - (coverage.gtCommentsInUnreachableRanges ?? 0);
      // A positive is covered when some finding claimed it.
      const covered = (match.matched ?? [])
        .filter(x => x.bucket === 'TP' || x.bucket === 'Conflict').length;
      row.policies[policy.name] = {
        buckets: b,
        precision: denominator > 0 ? b.TP / denominator : null,
        recall: recallDenominator > 0 ? covered / recallDenominator : null,
        covered,
        recallDenominator,
      };
    }
    rows.push(row);
  }

  console.log(`== verdict sensitivity: ${args.split} ==`);
  console.log(`   PRs: ${rows.length}`);
  console.log('');

  for (const policy of POLICIES) {
    let tp = 0; let fp = 0; let conflict = 0; let dup = 0; let unmatched = 0;
    let covered = 0; let recallDenominator = 0;
    for (const row of rows) {
      const p = row.policies[policy.name];
      tp += p.buckets.TP; fp += p.buckets.Known_FP; conflict += p.buckets.Conflict;
      dup += p.buckets.Duplicate; unmatched += p.buckets.Unmatched;
      covered += p.covered ?? 0;
      recallDenominator += p.recallDenominator ?? 0;
    }
    const denominator = tp + fp + conflict;
    const precision = denominator > 0 ? tp / denominator : null;
    const recall = recallDenominator > 0 ? covered / recallDenominator : null;
    const f1 = precision !== null && recall !== null ? (2 * precision * recall) / (precision + recall) : null;
    console.log(`  ${policy.name}`);
    console.log(`     TP ${tp} | Known_FP ${fp} | Conflict ${conflict} | Dup ${dup} | Unmatched ${unmatched}`);
    console.log(`     Precision ${pct(precision)}   Recall ${pct(recall)}   F1 ${f1 === null ? 'N/A' : pct(f1)}`);
    console.log('');
  }
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
