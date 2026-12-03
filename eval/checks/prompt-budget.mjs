#!/usr/bin/env node
/**
 * Which PRs exceed the plugin's prompt budget, and by how much.
 *
 * The plugin aborts a review with `Prompt budget exceeded` when the scan
 * prompt does not fit in `maxPromptChars` (default 90 000). The check is
 * `request.prompt.length + request.system.length`, so it can be computed
 * from the session artefacts without running the model.
 *
 * The scan prompt is built from:
 *
 * - `INITIAL_SCAN_PROMPT` + `REVIEW_SYSTEM` (constants), and
 * - one entry per changed file in the batch, each holding the file's
 *   diff and a numbered context window of up to 6 000 characters.
 *
 * The plugin batches by diff bytes (`splitLargeChanges`), and the batch
 * size check does not account for the context windows — that is the
 * second plugin defect (defect #2 in the methodology).
 *
 * ```
 * node eval/checks/prompt-budget.mjs --split claude-dev
 * ```
 */

import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { INITIAL_SCAN_PROMPT } from '../../dist/prompts/initial-scan.js';
import { REVIEW_SYSTEM } from '../../dist/prompts/initial-scan.js';
import { GitService } from '../../dist/services/git.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

const MAX_PROMPT_CHARS = 90_000;

function parseArgs(argv) {
  const args = { split: 'claude-dev', limit: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--split') { args.split = argv[i + 1]; i += 1; }
    else if (argv[i] === '--limit') { args.limit = Number(argv[i + 1]); i += 1; }
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

/**
 * The size of the scan prompt the plugin would actually send, per batch.
 *
 * The plugin does not send one prompt per PR. It splits the changes into
 * batches (`GitService.splitLargeChanges`) and sends one scan prompt per
 * batch. The budget check therefore has to be applied **per batch** —
 * measuring the whole PR as one prompt understates the real payload and
 * misclassifies which kind of failure occurred.
 *
 * Everything here is the plugin's own code:
 *
 * - `GitService.splitLargeChanges` decides the batches,
 * - `GitService.getContext` builds the numbered source window,
 * - the payload shape is the one `reviewer.ts` sends.
 *
 * Nothing is re-implemented here, so the plugin cannot drift away from
 * this measurement without the numbers moving.
 *
 * One detail matters and is easy to miss: `splitDiff` splits a *single*
 * file into several `parts`, and the plugin builds one `numberedContext`
 * per **part**, not per file. A file with 21 hunks therefore contributes
 * 21 context windows to the same batch. That multiplication is the
 * deeper reason the batch cap fails to bound the prompt.
 */
function scanPromptSize(session) {
  const snapshot = session?.snapshot ?? {};
  const sources = snapshot.sources ?? {};
  const files = snapshot.files ?? [];
  const base = INITIAL_SCAN_PROMPT.length + REVIEW_SYSTEM.length;

  const git = new GitService(process.cwd());
  const changes = files.map(file => ({
    file: file.file,
    diff: file.diff ?? '',
    linesChanged: (file.diff ?? '').split('\n').filter(l => /^[+-]/.test(l) && !/^(---|\+\+\+)/.test(l)).length,
  }));
  const batches = git.splitLargeChanges(changes);

  const perBatch = batches.map(batch => {
    const batchCode = batch.map(part => {
      // `getContext` needs the snapshot; the plugin passes the whole
      // snapshot and picks `sources` or `before` by side. The scan phase
      // always looks at the "after" side.
      const context = git.getContext({ sources, before: snapshot.before ?? {} }, part.file, [hunkStart(part.diff), hunkStart(part.diff)], 'after');
      const numbered = context.length > 6000 ? context.slice(0, 6000) : context;
      return { file: part.file, diff: part.diff, numberedContext: numbered };
    });
    const payload = {
      context: session?.context ?? {},
      maxCandidates: 20,
      changes: batchCode,
      customRuleMatches: [],
      historicalFeedback: [],
      previousIssues: [],
      instructions: '不要重复已有问题。原问题的修复验证由独立流程处理。',
    };
    const full = base + JSON.stringify(payload).length;
    return {
      parts: batch.length,
      distinctFiles: new Set(batch.map(p => p.file)).size,
      diffBytes: batch.reduce((n, p) => n + p.diff.length, 0),
      full,
    };
  });

  // The plugin aborts on the *first* batch that does not fit, so the
  // batch that actually ends the review is the first oversized one.
  const firstOver = perBatch.find(b => b.full > MAX_PROMPT_CHARS);

  return {
    batches: perBatch,
    batchCount: perBatch.length,
    fileCount: files.length,
    // The number that matters for "does this PR get reviewed at all".
    worst: firstOver ?? perBatch.reduce((a, b) => (b.full > a.full ? b : a), perBatch[0] ?? { full: base }),
    firstOverIndex: perBatch.findIndex(b => b.full > MAX_PROMPT_CHARS),
  };
}

/** The first line of the first hunk in a diff — where the context window starts. */
function hunkStart(diff) {
  const hunk = /@@ -\d+(?:,\d+)? \+(\d+)/.exec(diff ?? '');
  return Math.max(1, Number(hunk?.[1] ?? 1));
}

async function main() {
  const args = parseArgs(argvSafe());
  const outDir = path.join(root, 'eval', 'out', args.split);
  if (!existsSync(outDir)) throw new Error(`no output for split "${args.split}" at ${outDir}`);
  const entries = await readdir(outDir, { withFileTypes: true });

  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionFile = path.join(outDir, entry.name, 'session.json');
    const metaFile = path.join(outDir, entry.name, 'meta.json');
    if (!existsSync(sessionFile) || !existsSync(metaFile)) continue;
    const session = JSON.parse(await readFile(sessionFile, 'utf8'));
    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    const size = scanPromptSize(session);
    rows.push({
      prId: meta.prId,
      status: session.status ?? meta.status,
      error: session.error ?? '',
      files: size.fileCount,
      batches: size.batchCount,
      worst: size.worst,
      firstOverIndex: size.firstOverIndex,
      // The PR is rejected if *any* batch is oversized, because the
      // plugin aborts the whole review on the first one that does not fit.
      over: size.batches.some(b => b.full > MAX_PROMPT_CHARS),
      ratio: size.worst.full / MAX_PROMPT_CHARS,
    });
  }

  rows.sort((a, b) => b.worst.full - a.worst.full);
  console.log(`== prompt budget: ${args.split} ==`);
  console.log(`   limit: ${MAX_PROMPT_CHARS} chars`);
  console.log('   measured per batch, using the plugin\'s own splitLargeChanges + getContext');
  console.log('');
  console.log('   PR                                    status      files  batches   worst batch   over?');
  for (const row of rows) {
    const worst = row.worst;
    console.log(
      `   ${row.prId.padEnd(36)} ${String(row.status).padEnd(10)} ${String(row.files).padStart(5)} `
      + `${String(row.batches).padStart(7)} ${String(worst.full).padStart(13)}`
      + `   ${row.over ? `YES (${(row.ratio * 100).toFixed(0)}%)` : 'no'}`,
    );
    if (row.over) {
      console.log(
        `   ${''.padEnd(36)} ${''.padEnd(10)} ${''.padStart(5)} ${''.padStart(7)} `
        + `batch#${row.firstOverIndex}: ${worst.parts} parts / ${worst.distinctFiles} files, `
        + `diff ${worst.diffBytes} B + context ${worst.full - worst.diffBytes - baseChars()} B`,
      );
    }
  }
  const over = rows.filter(r => r.over);
  console.log('');
  console.log(`   PRs with at least one oversized batch: ${over.length} / ${rows.length}`);
  const failedButUnder = rows.filter(r => r.status === 'failed' && !r.over);
  if (failedButUnder.length) {
    console.log('');
    console.log('   failed but no batch exceeds the limit — the failure has another cause:');
    for (const row of failedButUnder) {
      console.log(`     ${row.prId.padEnd(36)} ${row.error.slice(0, 60)}`);
    }
  }
}

function baseChars() {
  return INITIAL_SCAN_PROMPT.length + REVIEW_SYSTEM.length;
}

function argvSafe() {
  return process.argv.slice(2);
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
