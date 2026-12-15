#!/usr/bin/env node
/**
 * How uncertain is the Precision estimate?
 *
 * The report publishes `Precision = 5 / 7 = 71.4%`. Seven is a small
 * denominator, and the five true positives come from only four of the
 * nineteen PRs — so the point estimate is not resting on nineteen
 * independent observations.
 *
 * This script quantifies that, three ways:
 *
 * 1. **Wilson interval** — the textbook binomial interval, which assumes
 *    the seven judgements are independent draws. It does not hold here:
 *    findings cluster inside PRs.
 * 2. **PR-level bootstrap** — resample the nineteen PRs with replacement
 *    and recompute the pooled precision each time. This respects the
 *    clustering, and is the interval to quote.
 * 3. **Per-PR precision** — the precision of each PR that produced at
 *    least one reportable finding, and their macro-average. This shows
 *    how much of the headline number depends on a handful of PRs.
 *
 * The bootstrap is seeded, so the numbers are reproducible.
 *
 * ```
 * node eval/checks/precision-uncertainty.mjs --split claude-dev
 * ```
 */

import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { wilsonInterval } from '../lib/stats.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

const BOOTSTRAP_SEED = 20260101;
const RESAMPLES = 20_000;

function parseArgs(argv) {
  const args = { split: 'claude-dev' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--split') { args.split = argv[i + 1]; i += 1; }
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

/** A small seeded PRNG, so the bootstrap is reproducible. */
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state / 4294967296;
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.join(root, 'eval', 'out', args.split);
  if (!existsSync(outDir)) throw new Error(`no output for split "${args.split}" at ${outDir}`);

  const entries = await readdir(outDir, { withFileTypes: true });
  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const matchFile = path.join(outDir, entry.name, 'match.json');
    if (!existsSync(matchFile)) continue;
    const match = JSON.parse(await readFile(matchFile, 'utf8'));
    const b = match.buckets ?? {};
    rows.push({
      prId: match.prId,
      tp: b.TP ?? 0,
      knownFp: b.Known_FP ?? 0,
      conflict: b.Conflict ?? 0,
    });
  }

  const tp = rows.reduce((n, r) => n + r.tp, 0);
  const denominator = rows.reduce((n, r) => n + r.tp + r.knownFp + r.conflict, 0);
  const pooled = denominator > 0 ? tp / denominator : null;

  console.log(`== precision uncertainty: ${args.split} ==`);
  console.log('');
  console.log(`   PRs measured                          ${rows.length}`);
  console.log(`   reportable findings (TP+KFP+Conflict) ${denominator}`);
  console.log(`   true positives                       ${tp}`);
  console.log(`   pooled precision (the headline)       ${(pooled * 100).toFixed(1)}%  = ${tp} / ${denominator}`);

  // How concentrated is the numerator?
  const contributing = rows.filter(r => r.tp > 0);
  console.log('');
  console.log(`   PRs that contributed a true positive: ${contributing.length} / ${rows.length}`);
  for (const r of contributing) console.log(`     ${r.prId.padEnd(38)} ${r.tp}`);

  // 1. Wilson — treats the findings as independent.
  const w = wilsonInterval(tp, denominator);
  console.log('');
  console.log('   1. Wilson 95% (assumes findings are independent — they are not):');
  console.log(`      ${(w.lower * 100).toFixed(1)}%  -  ${(w.upper * 100).toFixed(1)}%`);

  // 2. PR-level bootstrap — respects the clustering.
  const random = makeRandom(BOOTSTRAP_SEED);
  const samples = [];
  for (let i = 0; i < RESAMPLES; i += 1) {
    let s = 0; let d = 0;
    for (let j = 0; j < rows.length; j += 1) {
      const r = rows[Math.floor(random() * rows.length)];
      s += r.tp; d += r.tp + r.knownFp + r.conflict;
    }
    if (d > 0) samples.push(s / d);
  }
  samples.sort((a, b) => a - b);
  const quantile = p => samples[Math.floor(p * (samples.length - 1))];
  console.log('');
  console.log(`   2. PR-level bootstrap 95% (${RESAMPLES} resamples, seed ${BOOTSTRAP_SEED}):`);
  console.log(`      ${(quantile(0.025) * 100).toFixed(1)}%  -  ${(quantile(0.975) * 100).toFixed(1)}%`);
  console.log(`      median ${(quantile(0.5) * 100).toFixed(1)}%`);

  // 3. Per-PR precision.
  const withFindings = rows.filter(r => r.tp + r.knownFp + r.conflict > 0);
  console.log('');
  console.log(`   3. per-PR precision (${withFindings.length} PRs produced a reportable finding):`);
  for (const r of withFindings) {
    const d = r.tp + r.knownFp + r.conflict;
    console.log(`      ${r.prId.padEnd(38)} ${r.tp}/${d} = ${((r.tp / d) * 100).toFixed(1)}%`);
  }
  const macro = withFindings.reduce((s, r) => s + r.tp / (r.tp + r.knownFp + r.conflict), 0) / withFindings.length;
  console.log(`      macro-average ${(macro * 100).toFixed(1)}%  vs  pooled ${(pooled * 100).toFixed(1)}%`);

  console.log('');
  console.log('   => the headline is a point estimate on a small, clustered sample.');
  console.log('      Quote the interval, not just the number.');
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
