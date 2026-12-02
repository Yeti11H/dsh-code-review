#!/usr/bin/env node
/**
 * Do the ground-truth line numbers land on lines the PR actually changed?
 *
 * ```
 * node eval/checks/check-gt-coverage.mjs [--repos a/b,c/d]
 * ```
 *
 * The plugin only reports findings on **changed** lines, and the benchmark
 * only comments on **changed** lines. If a ground-truth comment cites a line
 * the diff does not touch, position matching cannot possibly hit it — it
 * would be scored as a miss caused by the *annotation*, not by the plugin.
 *
 * ## Method
 *
 * Parse the diff with `--unified=0` to get the exact set of changed lines on
 * the after side for each file, then check whether every ground-truth
 * comment's line range intersects that set.
 *
 * ## Interpreting the result
 *
 * - `covered` — the comment points at a changed line. Position matching is
 *   a fair instrument for it.
 * - `not covered` — the comment points at an unchanged line. It is either a
 *   mis-labelled `contextLevel`, or a comment about the file as a whole.
 *   These have to be reported as a **known limitation**, never silently
 *   charged to the plugin's recall.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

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
  try { text = g(repo, ['show', `${rev}:${file}`]); } catch { /* absent */ }
  blobCache.set(key, text);
  return text;
}

/**
 * The set of after-side line numbers the diff changes, per file.
 *
 * A unified diff with `--unified=0` has one hunk per contiguous change, so
 * the hunk headers alone give the changed lines: the hunk covers
 * `+start,count` lines, of which the added ones are the changed ones. The
 * function walks the patch instead, so it also handles the case where a hunk
 * mixes added and removed lines.
 */
export function changedLinesByFile(patch) {
  const out = new Map();
  let file = null;
  let newLine = 0;
  for (const l of patch.split('\n')) {
    const h = /^diff --git a\/(.*) b\/(.*)$/.exec(l);
    if (h) { file = h[2]; out.set(file, new Set()); continue; }
    if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('index ')) continue;
    const hh = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (hh) { newLine = Number(hh[1]); continue; }
    if (!file) continue;
    if (l.startsWith('+')) { out.get(file).add(newLine); newLine += 1; }
    else if (l.startsWith('-')) { /* a removed line has no after-side number */ }
    else if (l.startsWith(' ') || l === '') newLine += 1;
  }
  return out;
}

export function rangeTouches(changed, fromLine, toLine) {
  if (!changed) return false;
  const from = Math.min(fromLine, toLine);
  const to = Math.max(fromLine, toLine);
  for (let n = from; n <= to; n++) if (changed.has(n)) return true;
  return false;
}

function main() {
  const argv = process.argv.slice(2);
  const prs = readFileSync(path.join(here, '..', 'dataset', 'aacr.jsonl'), 'utf8')
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

  let corpus = prs.filter(p => repos[p.repo]);
  const repoArg = argv.indexOf('--repos');
  if (repoArg >= 0) {
    const wanted = argv[repoArg + 1].split(',').map(s => s.trim());
    corpus = corpus.filter(p => wanted.includes(p.repo));
  }

  let comments = 0, covered = 0, notCovered = 0, fileMissing = 0;
  const notCoveredList = [];

  for (const pr of corpus) {
    const repo = repos[pr.repo];
    const mb = g(repo, ['merge-base', pr.sourceCommit, pr.targetCommit]).trim();
    const byFile = changedLinesByFile(g(repo, [
      'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=0', mb, pr.targetCommit,
    ]));

    for (const c of [...pr.positives, ...pr.negatives]) {
      comments += 1;
      if (blob(repo, pr.targetCommit, c.path) === null) { fileMissing += 1; continue; }
      if (rangeTouches(byFile.get(c.path), c.fromLine, c.toLine)) covered += 1;
      else {
        notCovered += 1;
        notCoveredList.push(`${pr.prId} ${c.path}:${c.fromLine}-${c.toLine} ctx=${c.contextLevel} cat=${c.category}`);
      }
    }
  }

  console.log('== ground-truth changed-line coverage ==');
  console.log(`   comments checked        : ${comments}`);
  console.log(`   on a changed line       : ${covered}`);
  console.log(`   not on a changed line    : ${notCovered}`);
  console.log(`   file absent from target : ${fileMissing}`);
  for (const l of notCoveredList) console.log(`   NOT COVERED ${l}`);
  if (notCovered) {
    console.log('\n   These comments cannot be hit by position matching. They are a');
    console.log('   limitation of the ANNOTATION, not evidence about the plugin, and');
    console.log('   must be reported as such rather than counted as misses.');
  }
}

main();
