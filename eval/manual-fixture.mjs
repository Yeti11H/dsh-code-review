#!/usr/bin/env node
/**
 * Build one PR's fixture and leave it on disk so a human can read the diff.
 *
 * The step-4 gate of the evaluation protocol is a *manual* check: a human
 * has to confirm that `git diff HEAD` inside the fixture is exactly the PR's
 * real change. This script produces the material for that check and prints
 * where it is:
 *
 *   - the fixture directory
 *   - the command to run to read the diff
 *   - the reference diff, for comparison
 *
 * Nothing is verified by this script — that is the point. `verify-fixture.mjs`
 * does the byte-level check; this one exists so the check can also be
 * *eyeballed*.
 *
 * ```
 * node eval/manual-fixture.mjs --pr ppy/osu#33423
 * node eval/manual-fixture.mjs --pr ppy/osu#33423 --keep
 * ```
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RepoCache } from './lib/repo-cache.mjs';
import { buildFixture, removeFixture } from './lib/fixture.mjs';
import { git } from './lib/fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

function parseArgs(argv) {
  const args = { pr: null, keep: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--pr') args.pr = argv[++i];
    else if (argv[i] === '--keep') args.keep = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!args.pr) throw new Error('--pr <owner/repo#number> is required');
  return args;
}

/**
 * The reference diff: the merge-base to target diff of the PR, in the
 * snapshot repo. This is the same computation `verify-fixture.mjs` uses,
 * so the two agree on what "the PR's real change" means.
 */
async function referenceDiff(repoPath, pr) {
  const { stdout: baseOut } = await git(repoPath, ['merge-base', pr.sourceCommit, pr.targetCommit]);
  const mergeBase = baseOut.trim();
  const { stdout } = await git(repoPath, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', mergeBase, pr.targetCommit,
  ]);
  return { mergeBase, diff: stdout };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const prs = (await readFile(path.join(repoRoot, 'eval', 'dataset', 'aacr.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const pr = prs.find(p => p.prId === args.pr);
  if (!pr) throw new Error(`${args.pr} is not in the dataset`);

  const cache = new RepoCache({
    cacheDir: path.join(repoRoot, 'eval', 'repos'),
    checksumsFile: path.join(repoRoot, 'eval', 'dataset', 'raw', 'repos_SHA256SUMS'),
  });
  await cache.init();
  const repoPath = cache.worktreePath(pr.repo);
  if (!existsSync(repoPath)) {
    await cache.prepare(pr.repo);
  }

  const destDir = path.join(repoRoot, 'eval', 'repos', 'fixtures', pr.repo.replace('/', '__'), `manual-${pr.prId.split('#')[1]}`);
  if (existsSync(destDir)) await removeFixture({ path: destDir }, repoPath);

  await buildFixture({ pr, repoPath, destDir, scoped: true });

  const { stdout: fixtureDiff } = await git(destDir, ['diff', 'HEAD']);
  const reference = await referenceDiff(repoPath, pr);

  console.log('== manual fixture check ==');
  console.log(`   PR            : ${pr.prId}`);
  console.log(`   repo          : ${pr.repo}`);
  console.log(`   fixture dir   : ${destDir}`);
  console.log('');
  console.log('   Read the diff with:');
  console.log(`     git -C "${destDir}" diff HEAD`);
  console.log('');
  console.log('   Reference diff (the PR\'s real change, merge-base to target, in the snapshot repo):');
  console.log(`     git -C "${repoPath}" diff --no-ext-diff --no-textconv --no-renames --unified=3 ${reference.mergeBase} ${pr.targetCommit}`);
  console.log('');

  const fixtureLines = fixtureDiff.split('\n').filter(l => l.startsWith('+') || l.startsWith('-'));
  const referenceLines = reference.diff.split('\n').filter(l => l.startsWith('+') || l.startsWith('-'));
  console.log(`   changed lines in the fixture diff : ${fixtureLines.length}`);
  console.log(`   changed lines in the reference diff: ${referenceLines.length}`);
  console.log('');
  console.log('   --- fixture diff ---');
  console.log(fixtureDiff);
  console.log('   --- end fixture diff ---');

  if (!args.keep) {
    console.log('');
    console.log('   (fixture left on disk for inspection; remove it with:');
    console.log(`     git -C "${repoPath}" worktree remove --force "${destDir}")`);
  }
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
