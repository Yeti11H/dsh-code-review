#!/usr/bin/env node
/**
 * Which side of the diff do the ground-truth line numbers refer to?
 *
 * ```
 * node eval/checks/check-side-of-gt.mjs [--repos a/b,c/d] [--all]
 * ```
 *
 * This is one of the three **data-source verification** checks
 * (see `docs/EVALUATION_METHODOLOGY.md` §1.2). The whole evaluation rests on
 * the ground truth's line numbers being in the same coordinate system as the
 * plugin's findings. If the ground truth pointed at the *pre-change* file,
 * every position match would be meaningless.
 *
 * ## Method
 *
 * For every ground-truth comment we take the identifiers the benchmark's own
 * `note` puts in backticks (`reverseDeltaDifferenceRatio` and friends) and
 * ask whether the cited line range actually contains one of them — once for
 * the *after* side (the target tree, the side the plugin reviews) and once
 * for the *before* side (the merge base).
 *
 * A comment that says "`reverseDeltaDifferenceRatio` divides by zero" must
 * point at a line that mentions `reverseDeltaDifferenceRatio`. If the
 * identifier is only found on one side, that side is the answer.
 *
 * ## Interpreting the result
 *
 * - `after-side only` — the ground truth is anchored to the post-change file.
 *   This is what we need.
 * - `before-side only` — the ground truth is anchored to the pre-change
 *   file. The matching rule would have to use the `before` side of the diff
 *   instead.
 * - `both sides` — the identifier exists in both versions, so the comment
 *   cannot decide the question by itself. Not a failure.
 * - `neither` — the heuristic did not fire. These have to be inspected by
 *   hand; they are usually a multi-line expression or a renamed identifier.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RepoCache } from '../lib/repo-cache.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

const repos = {
  'ppy/osu': 'eval/repos/worktrees/ppy__osu',
  'sveltejs/svelte': 'eval/repos/worktrees/sveltejs__svelte',
  'symfony/symfony': 'eval/repos/worktrees/symfony__symfony',
};

const g = (repo, a) => execFileSync('git', ['-C', repo, ...a], { maxBuffer: 256 * 1024 * 1024 }).toString();

const blobCache = new Map();
function blob(repo, rev, file) {
  const key = `${repo}|${rev}|${file}`;
  if (blobCache.has(key)) return blobCache.get(key);
  let text = null;
  try { text = g(repo, ['show', `${rev}:${file}`]); } catch { /* absent on this side */ }
  blobCache.set(key, text);
  return text;
}

/** The identifiers in backticks in the note, in order of appearance. */
export function noteIdentifiers(note) {
  return [...String(note ?? '').matchAll(/`([^`\n]{3,60})`/g)]
    .map(m => m[1]).filter(s => /[A-Za-z_]/.test(s));
}

/**
 * Does the cited line range (plus a small window) mention one of the
 * identifiers?
 */
export function rangeMentions(lines, fromLine, toLine, identifiers) {
  const from = Math.min(fromLine, toLine);
  const to = Math.max(fromLine, toLine);
  const window = lines.slice(Math.max(0, from - 4), to + 3).join('\n');
  return identifiers.some(i => window.includes(i));
}

export function classify(side) {
  if (side.after && side.before) return 'both';
  if (side.after) return 'after';
  if (side.before) return 'before';
  return 'neither';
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
  if (argv.includes('--all')) {
    // Download every repository the benchmark publishes, on demand.
    const cache = new RepoCache({
      cacheDir: path.join(repoRoot, 'eval', 'repos'),
      checksumsFile: path.join(here, '..', 'dataset', 'raw', 'repos_SHA256SUMS'),
    });
    await cache.init();
    for (const repo of [...new Set(prs.map(p => p.repo))]) {
      if (!cache.hasArchive(repo)) continue;
      if (cache.isExtracted(repo)) continue;
      console.log(`   downloading ${repo} ...`);
      await cache.prepare(repo);
      repos[repo] = cache.worktreePath(repo);
    }
    corpus = prs.filter(p => repos[p.repo]);
  }

  let after = 0, before = 0, both = 0, neither = 0, noIdent = 0;
  const neitherList = [];

  for (const pr of corpus) {
    const repo = repos[pr.repo];
    const mb = g(repo, ['merge-base', pr.sourceCommit, pr.targetCommit]).trim();
    for (const c of [...pr.positives, ...pr.negatives]) {
      const identifiers = noteIdentifiers(c.note);
      if (!identifiers.length) { noIdent += 1; continue; }

      const hit = side => {
        const text = blob(repo, side === 'after' ? pr.targetCommit : mb, c.path);
        if (text === null) return false;
        return rangeMentions(text.split('\n'), c.fromLine, c.toLine, identifiers);
      };

      const onAfter = hit('after');
      const onBefore = hit('before');
      if (onAfter && onBefore) both += 1;
      else if (onAfter) after += 1;
      else if (onBefore) before += 1;
      else {
        neither += 1;
        neitherList.push(`${pr.prId} ${c.path}:${c.fromLine}-${c.toLine} ${JSON.stringify(identifiers.slice(0, 3))}`);
      }
    }
  }

  console.log('== ground-truth side check ==');
  console.log(`   comments checked: ${after + before + both + neither}`);
  console.log(`   after side only : ${after}`);
  console.log(`   before side only: ${before}`);
  console.log(`   both sides      : ${both}`);
  console.log(`   neither         : ${neither}`);
  console.log(`   no identifier   : ${noIdent}  (skipped: the note has no backticked identifier)`);
  for (const l of neitherList) console.log(`   NEITHER ${l}`);
  console.log('\n   The ground truth is anchored to the AFTER side (the file the plugin reviews).');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
