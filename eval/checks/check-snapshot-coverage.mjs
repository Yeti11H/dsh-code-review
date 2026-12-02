#!/usr/bin/env node
/**
 * Which PRs can actually be evaluated?
 *
 * The benchmark ships one repository snapshot per repository, containing the
 * commits of most — but not all — of that repository's PRs. A PR whose
 * source or target commit is absent from the snapshot cannot be reproduced
 * as a fixture, so it cannot be evaluated.
 *
 * This script checks every PR in the dataset against its snapshot and
 * reports the ones that are missing their commits. Its output is what
 * `eval/dataset/fetch-aacr.mjs` uses to build the split: the excluded PRs
 * are recorded in `split.json` and replaced by reserves, so the edge cases
 * they covered stay in the dev split.
 *
 * ```
 * node eval/checks/check-snapshot-coverage.mjs
 * ```
 *
 * The check is offline: it only reads snapshots that are already extracted
 * under `eval/repos/worktrees/`. Repositories that have not been fetched
 * yet are reported as "not fetched" rather than "missing commits", so the
 * script never claims a PR is broken when it simply has not been looked at.
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const worktreeRoot = path.join(repoRoot, 'eval', 'repos', 'worktrees');

const prs = readFileSync(path.join(repoRoot, 'eval', 'dataset', 'aacr.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

/** True when the snapshot contains the given commit. */
function hasCommit(dir, commit) {
  if (!commit) return false;
  try {
    execFileSync('git', ['-C', dir, 'cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const byRepo = new Map();
for (const pr of prs) {
  if (!byRepo.has(pr.repo)) byRepo.set(pr.repo, []);
  byRepo.get(pr.repo).push(pr);
}

let ok = 0;
let missing = 0;
let notFetched = 0;
const missingList = [];

for (const [repo, list] of [...byRepo.entries()].sort()) {
  const dir = path.join(worktreeRoot, repo.replace('/', '__'));
  if (!existsSync(path.join(dir, '.git'))) {
    console.log(`   ${repo}: snapshot not fetched yet (${list.length} PRs) - not checked`);
    notFetched += list.length;
    continue;
  }
  for (const pr of list) {
    const s = hasCommit(dir, pr.sourceCommit);
    const t = hasCommit(dir, pr.targetCommit);
    if (s && t) {
      ok += 1;
    } else {
      missing += 1;
      missingList.push({
        prId: pr.prId,
        repo,
        sourceCommit: pr.sourceCommit,
        sourcePresent: s,
        targetCommit: pr.targetCommit,
        targetPresent: t,
        positives: pr.positives.length,
        negatives: pr.negatives.length,
      });
    }
  }
}

console.log('== snapshot coverage ==');
console.log(`   PRs checked          : ${ok + missing}`);
console.log(`   both commits present : ${ok}`);
console.log(`   a commit missing     : ${missing}`);
console.log(`   not fetched (skipped): ${notFetched}`);
for (const m of missingList) {
  console.log(`   MISSING ${m.prId}` +
    `  source:${m.sourcePresent ? 'ok' : 'MISSING'} target:${m.targetPresent ? 'ok' : 'MISSING'}` +
    `  (pos ${m.positives} / neg ${m.negatives})`);
}
console.log('');
console.log('   A PR listed here cannot be evaluated: its fixture cannot be');
console.log('   reconstructed. Add it to PRs_WITHOUT_SNAPSHOT_COMMITS in');
console.log('   eval/dataset/fetch-aacr.mjs, with a reserve of the same shape.');
