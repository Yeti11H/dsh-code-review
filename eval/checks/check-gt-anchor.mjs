#!/usr/bin/env node
/**
 * Which diff definition is the ground truth anchored to?
 *
 * ```
 * node eval/checks/check-gt-anchor.mjs [--repos a/b,c/d]
 * ```
 *
 * The dataset gives each PR a `source_commit` and a `target_commit`, and the
 * snapshot repository ships a `merge_base/<sha>` ref for it. But the two
 * commits are usually *not* parent and child: `target_commit` is an
 * intermediate commit on the PR branch, not the PR's head.
 *
 * That leaves two candidate definitions of "the PR's change":
 *
 *   A. `merge_base(source, target) .. target`
 *      — the diff the benchmark itself materialised, and the one the
 *      snapshot ships a ref for.
 *   B. `source .. <PR head>`
 *      — the whole pull request, which is what GitHub's `additions +
 *      deletions` counts, and what the dataset's `change_line_count`
 *      matches exactly.
 *
 * This script measures, for every ground-truth comment, whether its cited
 * line range overlaps a changed line under A, under B, or under both.
 *
 * A comment that is covered by A but not by B is evidence for A. A comment
 * covered by B but not A is evidence for B. Comments covered by neither are
 * annotations that point at unchanged lines.
 *
 * The full-PR diff is read from `eval/scratch/gh/<owner>__<repo>_<n>.diff`,
 * which is downloaded from GitHub with:
 *
 * ```
 * curl -sSL "https://github.com/<owner>/<repo>/pull/<n>.diff" -o <file>
 * ```
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { changedLinesByFile, rangeTouches } from './check-gt-coverage.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

const repos = {
  'ppy/osu': 'eval/repos/worktrees/ppy__osu',
  'sveltejs/svelte': 'eval/repos/worktrees/sveltejs__svelte',
  'symfony/symfony': 'eval/repos/worktrees/symfony__symfony',
};

const g = (repo, a) => execFileSync('git', ['-C', repo, ...a], { maxBuffer: 256 * 1024 * 1024 }).toString();

/** Download the pull request's diff from GitHub, once. */
async function fetchPrDiff(pr, cacheDir) {
  const file = path.join(cacheDir, `${pr.repo.replace('/', '__')}_${pr.prNumber}.diff`);
  if (existsSync(file)) return readFileSync(file, 'utf8');
  const url = `https://github.com/${pr.repo}/pull/${pr.prNumber}.diff`;
  const out = execFileSync('curl', ['-sSL', '--fail', '--max-time', '120', url], {
    maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  }).toString();
  await writeFile(file, out);
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const prs = readFileSync(path.join(here, '..', 'dataset', 'aacr.jsonl'), 'utf8')
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

  let corpus = prs.filter(p => repos[p.repo]);
  const repoArg = argv.indexOf('--repos');
  if (repoArg >= 0) {
    const wanted = argv[repoArg + 1].split(',').map(s => s.trim());
    corpus = corpus.filter(p => wanted.includes(p.repo));
  }

  let both = 0, onlyA = 0, onlyB = 0, neither = 0, skipped = 0;
  const onlyAList = [];
  const onlyBList = [];
  const neitherList = [];

  for (const pr of corpus) {
    const repo = repos[pr.repo];
    const mb = g(repo, ['merge-base', pr.sourceCommit, pr.targetCommit]).trim();

    // A: the benchmark's own diff, merge_base..target.
    const a = changedLinesByFile(g(repo, [
      'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=0', mb, pr.targetCommit,
    ]));

    // B: the whole pull request, from GitHub.
    const diffFile = path.join(repoRoot, 'eval', 'scratch', 'gh',
      `${pr.repo.replace('/', '__')}_${pr.prNumber}.diff`);
    if (!existsSync(diffFile)) {
      try {
        await fetchPrDiff(pr, path.dirname(diffFile));
      } catch {
        skipped += 1;
        continue;
      }
    }
    const b = changedLinesByFile(readFileSync(diffFile, 'utf8'));
    for (const c of [...pr.positives, ...pr.negatives]) {
      const inA = rangeTouches(a.get(c.path), c.fromLine, c.toLine);
      const inB = rangeTouches(b.get(c.path), c.fromLine, c.toLine);
      const label = `${pr.prId} ${c.path}:${c.fromLine}-${c.toLine}`;
      if (inA && inB) both += 1;
      else if (inA) { onlyA += 1; onlyAList.push(label); }
      else if (inB) { onlyB += 1; onlyBList.push(label); }
      else { neither += 1; neitherList.push(label); }
    }
  }

  console.log('== ground-truth anchor check ==');
  console.log(`   A = merge_base(source,target) .. target   (the benchmark's own diff)`);
  console.log(`   B = source .. PR head                     (the whole pull request)`);
  console.log(`\n   comments checked : ${both + onlyA + onlyB + neither}`);
  console.log(`   covered by both  : ${both}`);
  console.log(`   only by A        : ${onlyA}`);
  console.log(`   only by B        : ${onlyB}`);
  console.log(`   by neither       : ${neither}`);
  console.log(`   skipped (no PR diff downloaded): ${skipped}`);
  for (const l of onlyAList) console.log(`   ONLY A  ${l}`);
  for (const l of onlyBList) console.log(`   ONLY B  ${l}`);
  for (const l of neitherList) console.log(`   NEITHER ${l}`);
  console.log('\n   If "only by B" is 0, definition A is the one the annotation');
  console.log('   is anchored to, and the fixture must use A.');
}

main();
