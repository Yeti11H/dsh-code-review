#!/usr/bin/env node
/**
 * Why does an oracle run not satisfy its invariants?
 *
 * The oracle answers from the ground truth, so every positive comment must
 * be hit and every negative comment must land in the Known_FP bucket. When
 * that does not happen, the cause is one of a small number of *ground-truth
 * shapes* — not a pipeline defect. This script classifies each residual.
 *
 * ```
 * node eval/checks/diagnose-oracle-residuals.mjs [runDir]
 * ```
 *
 * The shapes it recognises:
 *
 * - `same-location pair`  the dataset has a positive and a negative at the
 *   same place, so one finding legitimately matches both. The plugin then
 *   merges the two findings (same file, same category, same evidence), and
 *   the surviving finding is bucketed `Conflict`. This is the ground truth
 *   being contradictory, and it is §3.3 of the methodology.
 * - `duplicate location` two *positives* cover the same range. The plugin
 *   merges them into one issue, so the second positive cannot be claimed:
 *   one finding, one TP, and the other positive has no finding at all.
 * - `overlapping pair` a positive and a negative overlap without being
 *   identical; the finding matches both.
 * - `unreported` the ground truth comment has no corresponding finding at
 *   all — the one case that *is* a pipeline problem.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

const runDir = process.argv[2] ?? path.join(repoRoot, 'eval', 'out', 'oracle-dev');
const prs = readFileSync(path.join(repoRoot, 'eval', 'dataset', 'aacr.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const byId = new Map(prs.map(p => [p.prId, p]));

/** Normalise a range so `from > to` does not create false differences. */
const norm = (a, b) => (a <= b ? [a, b] : [b, a]);
const overlaps = (a, b) => a[0] <= b[1] && b[0] <= a[1];

console.log(`run: ${runDir}`);
console.log('');

let clean = 0;
const shapes = new Map();

for (const dir of readdirSync(runDir)) {
  const matchFile = path.join(runDir, dir, 'match.json');
  if (!existsSync(matchFile)) continue;
  const m = JSON.parse(readFileSync(matchFile, 'utf8'));
  const pr = byId.get(m.prId);
  if (!pr) continue;

  const b = m.buckets;
  const positives = pr.positives.map(c => ({
    gtId: c.gtId, path: c.path, range: norm(Number(c.fromLine), Number(c.toLine)),
    category: c.category, contextLevel: c.contextLevel,
  }));
  const negatives = pr.negatives.map(c => ({
    gtId: c.gtId, path: c.path, range: norm(Number(c.fromLine), Number(c.toLine)),
    category: c.category, contextLevel: c.contextLevel,
  }));

  const claimed = new Set(m.matched.filter(x => x.bucket === 'TP' || x.bucket === 'Conflict').map(x => x.gtId));
  // A ground-truth comment whose cited range holds no code cannot be
  // confirmed by the plugin's evidence gate, so it is excluded from the
  // recall denominator rather than counted as a miss.
  const unreachable = new Set((m.coverage?.unreachableRanges ?? []).map(r => r.gtId));
  // The plugin's own `maxCandidates` cap stopped the oracle from offering
  // these comments to the plugin. A real model faces the same cap, so
  // they stay in the recall denominator — but the shortfall is the
  // plugin's limit, not the pipeline's, and it is reported as such.
  const capped = new Set(m.oracleDroppedCandidates?.gtIds ?? []);
  const missed = positives.filter(p => !claimed.has(p.gtId) && !unreachable.has(p.gtId));

  const exact = (a, c) => a.path === c.path && a.range[0] === c.range[0] && a.range[1] === c.range[1];
  const sameLoc = (a, c) => a.path === c.path && a.range[0] === c.range[0] && a.range[1] === c.range[1];

  const findings = JSON.parse(readFileSync(path.join(runDir, dir, 'findings.json'), 'utf8'));

  for (const p of missed) {
    // Is there another positive at exactly the same location?
    const twin = positives.find(o => o.gtId !== p.gtId && sameLoc(o, p));
    // Is there a negative at the same location?
    const opposite = negatives.find(o => sameLoc(o, p));
    const overlapping = negatives.find(o => o.path === p.path && overlaps(o.range, p.range));

    let shape;
    if (twin) shape = 'duplicate location (two positives, one issue)';
    else if (opposite) shape = 'same-location pair (positive + negative)';
    else if (overlapping) shape = 'overlapping pair (positive + negative)';
    else if (capped.has(p.gtId)) shape = 'capped by maxCandidates (plugin limit)';
    else shape = 'UNREPORTED - needs investigation';

    shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
    console.log(`${m.prId}`);
    console.log(`   ${shape}`);
    console.log(`   positive ${p.path}:${p.range.join('-')} (${p.category})`);
    if (twin) console.log(`   twin     ${twin.path}:${twin.range.join('-')} (${twin.category})`);
    if (opposite) console.log(`   negative ${opposite.path}:${opposite.range.join('-')} (${opposite.category})`);
    else if (overlapping) console.log(`   negative ${overlapping.path}:${overlapping.range.join('-')} (${overlapping.category})`);
    console.log(`   findings produced: ${findings.length}; buckets ${JSON.stringify(b)}`);
    console.log('');
  }

  if (!missed.length) {
    clean += 1;
    const negOk = b.Known_FP + b.Conflict === pr.negatives.length && b.Unmatched === 0;
    if (!negOk) {
      console.log(`${m.prId}`);
      console.log(`   NEGATIVE-SIDE RESIDUAL: Known_FP=${b.Known_FP} + Conflict=${b.Conflict} of ${pr.negatives.length} negatives claimed, Unmatched=${b.Unmatched}`);
      const negClaimed = new Set(m.matched.filter(x => x.bucket === 'Known_FP' || x.bucket === 'Conflict').map(x => x.negativeGtId ?? x.gtId));
      for (const n of pr.negatives) {
        const g = negClaimed.has(n.gtId);
        if (!g) console.log(`   unreported negative ${n.path}:${n.fromLine}-${n.toLine}`);
      }
      console.log('');
    }
  }
}

console.log('== residual shapes ==');
for (const [shape, count] of [...shapes.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`   ${count}  ${shape}`);
}
console.log('');
console.log(`PRs with no residual at all: ${clean}`);
