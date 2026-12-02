#!/usr/bin/env node
/**
 * How many positives could a diff-scoped tool even reach?
 *
 * The plugin reviews a *diff*. The ground truth annotates a *change*,
 * and each annotation carries a context level:
 *
 * - `Diff Level`  the annotation points at a changed line. A diff-scoped
 *                 tool can reach it.
 * - `File Level`  the annotation points at a file. The tool may or may
 *                 not flag something in that file.
 * - `Repo Level`  the annotation points at the change as a whole, often
 *                 in a file the diff does not touch. A diff-scoped tool
 *                 cannot reach it in principle.
 *
 * Mixing the three into one denominator charges the tool for
 * annotations it has no way of hitting. This script computes what
 * fraction of the positives fall in each level, and — more usefully —
 * checks whether a `Repo Level` annotation's file is even in the
 * changed set.
 *
 * The numbers are computed from the run's own artefacts, so they
 * describe the run that actually happened.
 *
 * ```
 * node eval/checks/recall-ceiling.mjs --split claude-dev
 * ```
 */

import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

function parseArgs(argv) {
  const args = { split: 'claude-dev' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--split') { args.split = argv[i + 1]; i += 1; }
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const corpus = (await readFile(path.join(root, 'eval', 'dataset', 'aacr.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const byId = new Map(corpus.map(p => [p.prId, p]));

  const outDir = path.join(root, 'eval', 'out', args.split);
  if (!existsSync(outDir)) throw new Error(`no output for split "${args.split}" at ${outDir}`);
  const entries = await readdir(outDir, { withFileTypes: true });

  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const prDir = path.join(outDir, entry.name);
    const metaFile = path.join(prDir, 'meta.json');
    const sessionFile = path.join(prDir, 'session.json');
    if (!existsSync(metaFile) || !existsSync(sessionFile)) continue;
    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    const session = JSON.parse(await readFile(sessionFile, 'utf8'));
    const pr = byId.get(meta.prId);
    if (!pr) continue;

    const changed = new Set((session.snapshot?.files ?? []).map(f => f.file));
    const row = {
      prId: meta.prId,
      status: session.status ?? meta.status,
      levels: {},
      repoLevelInChangedFile: 0,
      repoLevelTotal: 0,
      positivesInChangedFile: 0,
      positivesTotal: pr.positives.length,
    };
    for (const gt of pr.positives) {
      const level = gt.contextLevel ?? 'unknown';
      row.levels[level] = (row.levels[level] ?? 0) + 1;
      if (changed.has(gt.path)) row.positivesInChangedFile += 1;
      if (level === 'Repo Level') {
        row.repoLevelTotal += 1;
        if (changed.has(gt.path)) row.repoLevelInChangedFile += 1;
      }
    }
    rows.push(row);
  }

  const totals = { Diff: 0, File: 0, Repo: 0 };
  let repoTotal = 0; let repoInChanged = 0; let positivesTotal = 0; let positivesInChanged = 0;
  for (const row of rows) {
    totals.Diff += row.levels['Diff Level'] ?? 0;
    totals.File += row.levels['File Level'] ?? 0;
    totals.Repo += row.levels['Repo Level'] ?? 0;
    repoTotal += row.repoLevelTotal;
    repoInChanged += row.repoLevelInChangedFile;
    positivesTotal += row.positivesTotal;
    positivesInChanged += row.positivesInChangedFile;
  }

  const sum = totals.Diff + totals.File + totals.Repo;
  console.log(`== recall ceiling: ${args.split} ==`);
  console.log(`   PRs: ${rows.length}`);
  console.log('');
  console.log('   positives by context level');
  console.log(`     Diff Level  ${totals.Diff}  (${(totals.Diff / sum * 100).toFixed(1)}%)  — the level a diff tool is aligned with`);
  console.log(`     File Level  ${totals.File}  (${(totals.File / sum * 100).toFixed(1)}%)`);
  console.log(`     Repo Level  ${totals.Repo}  (${(totals.Repo / sum * 100).toFixed(1)}%)  — points at the change as a whole`);
  console.log('');
  console.log(`   positives in a changed file : ${positivesInChanged} / ${positivesTotal}`);
  console.log(`   Repo Level in a changed file: ${repoInChanged} / ${repoTotal}`);
  console.log('');
  console.log('   A Repo Level annotation whose file the diff never touches cannot be');
  console.log('   found by any diff-scoped tool. Those are the ones that make a pooled');
  console.log('   Recall a lower bound rather than a measurement.');
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
