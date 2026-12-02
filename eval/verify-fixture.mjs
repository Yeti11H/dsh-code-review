#!/usr/bin/env node
/**
 * Verify the fixture invariant: `git diff HEAD` in the fixture must equal the
 * PR's real change, byte for byte.
 *
 * ```
 * node eval/verify-fixture.mjs --prs ppy/osu#33423,sveltejs/svelte#16232
 * ```
 *
 * The reference diff is the three-dot diff `merge_base...target` computed in
 * the pristine snapshot repository — the same definition the benchmark uses.
 * The fixture is built twice, scoped and unscoped, and both diffs are
 * compared against the reference.
 *
 * The check is byte-level on the diff text, which is stricter than comparing
 * line counts: a changed line number would shift the diff and fail.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RepoCache } from './lib/repo-cache.mjs';
import { buildFixture, removeFixture, totalChangedLines, normalizePath } from './lib/fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

function parseArgs(argv) {
  const args = { prs: null, repos: null, split: 'dev' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--prs') args.prs = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (argv[i] === '--repos') args.repos = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (argv[i] === '--split') args.split = argv[++i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

/**
 * The reference diff: the three-dot diff of the PR, in the snapshot repo.
 *
 * Files the PR *adds* are not part of `git diff HEAD` in the fixture — they
 * are untracked there. The plugin includes them explicitly (it adds every
 * untracked file to the change set), so the reference does the same: the
 * three-dot diff for the tracked changes, plus the added files as
 * new-file diffs.
 */
async function referenceDiff(repoPath, pr) {
  const { execFile } = await import('node:child_process');
  const run = (args) => new Promise((resolve, reject) => {
    execFile('git', ['-C', repoPath, ...args], { maxBuffer: 256 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout));
  });
  const mergeBase = (await run(['merge-base', pr.sourceCommit, pr.targetCommit])).trim();
  const diff = await run(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', mergeBase, pr.targetCommit]);
  const numstat = await run(['diff', '--numstat', '--no-renames', mergeBase, pr.targetCommit]);
  const files = numstat.trim().split('\n').filter(Boolean).map(line => {
    const [added, removed, file] = line.split('\t');
    return { file: normalizePath(file), added: Number(added) || 0, removed: Number(removed) || 0 };
  });
  return { mergeBase, diff, files, changedLines: files.reduce((s, f) => s + f.added + f.removed, 0) };
}

/**
 * Compare two diffs by content, ignoring only the file ordering that git
 * may vary between two runs of the same repository.
 */
function compareDiffs(a, b) {
  if (a === b) return { equal: true, reason: 'identical' };
  const la = a.split('\n');
  const lb = b.split('\n');
  if (la.length !== lb.length) {
    return { equal: false, reason: `line count differs: ${la.length} vs ${lb.length}` };
  }
  for (let i = 0; i < la.length; i++) {
    if (la[i] !== lb[i]) {
      return { equal: false, reason: `line ${i + 1} differs:\n  ref: ${JSON.stringify(la[i])}\n  got: ${JSON.stringify(lb[i])}` };
    }
  }
  return { equal: false, reason: 'diffs differ' };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const prs = (await readFile(path.join(here, 'dataset', 'aacr.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const split = JSON.parse(await readFile(path.join(here, 'dataset', 'split.json'), 'utf8'));

  // `--split all` verifies every PR in the dataset, not just the ones in a
  // split. The fixture invariant is a property of the corpus, not of a
  // split, so it has to be checked over a wide sample.
  let corpus = args.split === 'all' ? prs : prs.filter(p => new Set(split[args.split]).has(p.prId));
  if (args.repos) corpus = corpus.filter(p => args.repos.includes(p.repo));
  if (args.prs) corpus = corpus.filter(p => args.prs.includes(p.prId));

  const cache = new RepoCache({
    cacheDir: path.join(repoRoot, 'eval', 'repos'),
    checksumsFile: path.join(here, 'dataset', 'raw', 'repos_SHA256SUMS'),
  });
  await cache.init();

  const report = [];
  for (const pr of corpus) {
    if (!cache.hasArchive(pr.repo)) {
      report.push({ prId: pr.prId, status: 'skipped', reason: 'no snapshot archive' });
      continue;
    }
    await cache.prepare(pr.repo);
    const repoPath = cache.worktreePath(pr.repo);
    const reference = await referenceDiff(repoPath, pr);

    const row = {
      prId: pr.prId,
      repo: pr.repo,
      datasetChangeLineCount: pr.changeLineCount,
      referenceChangedLines: reference.changedLines,
      referenceFiles: reference.files.length,
      scoped: null,
      unscoped: null,
    };

    for (const scoped of [false, true]) {
      const destDir = path.join(repoRoot, 'eval', 'repos', 'fixtures',
        pr.repo.replace('/', '__'), `verify-pr-${pr.prNumber}${scoped ? '-scoped' : ''}`);
      try {
        const fixture = await buildFixture({ pr, repoPath, destDir, scoped });
        const comparison = compareDiffs(reference.diff, fixture.diff);
        const diffFiles = fixture.diffStat.map(f => f.file).sort();
        const refFiles = reference.files.map(f => f.file).sort();
        row[scoped ? 'scoped' : 'unscoped'] = {
          equal: comparison.equal,
          reason: comparison.reason,
          fixtureChangedLines: totalChangedLines(fixture.diffStat),
          sameFileSet: JSON.stringify(diffFiles) === JSON.stringify(refFiles),
          fixtureFiles: diffFiles,
          referenceFiles: refFiles,
        };
        await removeFixture(fixture, repoPath);
      } catch (error) {
        row[scoped ? 'scoped' : 'unscoped'] = { equal: false, reason: `build failed: ${error.message}` };
      }
    }
    report.push(row);
  }

  const outFile = path.join(here, 'out', 'fixture-verification.json');
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, JSON.stringify(report, null, 2) + '\n');

  console.log('== fixture verification ==');
  for (const row of report) {
    console.log(`\n${row.prId}`);
    if (row.status) { console.log(`  skipped: ${row.reason}`); continue; }
    console.log(`  dataset change_line_count: ${row.datasetChangeLineCount}`);
    console.log(`  reference (merge_base..target): ${row.referenceChangedLines} changed lines in ${row.referenceFiles} files`);
    for (const mode of ['unscoped', 'scoped']) {
      const r = row[mode];
      console.log(`  ${mode.padEnd(9)}: ${r.equal ? 'IDENTICAL' : 'DIFFERENT'} (${r.fixtureChangedLines} lines, same file set: ${r.sameFileSet})`);
      if (!r.equal) console.log(`      ${r.reason}`);
    }
  }
  console.log(`\n== written: ${path.relative(repoRoot, outFile)} ==`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
