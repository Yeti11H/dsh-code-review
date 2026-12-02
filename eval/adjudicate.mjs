#!/usr/bin/env node
/**
 * Build (and score) the human review queue for the unmatched findings.
 *
 * ```
 * node eval/adjudicate.mjs --split dev            # write review-queue.csv
 * node eval/adjudicate.mjs --split dev --score    # read the filled queue back
 * ```
 *
 * The queue is a CSV with a `decision` column. The human fills it with
 * `novel`, `fp` or `dup`; `--score` reads it back and reports the estimated
 * false-positive rate among the unmatched findings, with a Wilson interval
 * so the report can state the uncertainty honestly.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildReviewQueue, writeReviewQueue, loadAdjudications,
  estimateAdjudicated, loadResults,
} from './lib/adjudicate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outRoot = path.join(here, 'out');

function parseArgs(argv) {
  const args = { split: 'dev', perPrLimit: 5, score: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--split') args.split = argv[++i];
    else if (a === '--per-pr') args.perPrLimit = Number(argv[++i]);
    else if (a === '--score') args.score = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const splitDir = path.join(outRoot, args.split);
  await mkdir(splitDir, { recursive: true });

  const results = await loadResults(args.split, outRoot);
  if (!results.length) {
    console.error(`no results found for split "${args.split}"`);
    process.exitCode = 1;
    return;
  }

  const { rows, coverage } = buildReviewQueue(results, { perPrLimit: args.perPrLimit });
  const queueFile = path.join(splitDir, 'review-queue.csv');
  await writeReviewQueue(rows, queueFile);

  console.log(`== review queue: ${splitDir} ==`);
  console.log(`   unmatched findings : ${coverage.total}`);
  console.log(`   queued for review  : ${coverage.queued}`);
  console.log(`   security (census)  : ${Object.values(coverage.perPr).reduce((s, p) => s + p.fullCensus, 0)}`);
  console.log(`   sampled (others)   : ${Object.values(coverage.perPr).reduce((s, p) => s + p.sampled, 0)}`);
  console.log(`   queue file         : ${path.relative(process.cwd(), queueFile)}`);

  if (!args.score) {
    console.log('\n   Fill the "decision" column with novel / fp / dup, then run');
    console.log(`   node eval/adjudicate.mjs --split ${args.split} --score`);
    return;
  }

  const adjudications = await loadAdjudications(queueFile);
  const estimate = estimateAdjudicated(adjudications, results);

  if (!estimate) {
    console.log('\n   no decisions recorded yet.');
    return;
  }

  const summary = {
    split: args.split,
    adjudicated: estimate.adjudicated,
    fp: estimate.fp,
    novel: estimate.novel,
    dup: estimate.dup,
    fpRate: estimate.fpRate,
    novelRate: estimate.novelRate,
    projectedFp: estimate.projectedFp,
    unmatchedTotal: coverage.total,
    coverage,
  };
  const summaryFile = path.join(splitDir, 'adjudication.json');
  await writeFile(summaryFile, JSON.stringify(summary, null, 2) + '\n');

  console.log(`\n== adjudication ==`);
  console.log(`   adjudicated        : ${estimate.adjudicated}`);
  console.log(`   false positives    : ${estimate.fp}`);
  console.log(`   novel (real)       : ${estimate.novel}`);
  console.log(`   duplicates         : ${estimate.dup}`);
  const r = estimate.fpRate;
  console.log(`   fp rate            : ${(r.point * 100).toFixed(1)}%  (95% CI ${(r.lower * 100).toFixed(1)}% – ${(r.upper * 100).toFixed(1)}%, n=${r.sampleSize})`);
  console.log(`   projected fp total : ~${estimate.projectedFp} of ${coverage.total} unmatched findings`);
  console.log(`   written            : ${path.relative(process.cwd(), summaryFile)}`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
