/**
 * Why did this PR fail with "Prompt budget exceeded"?
 *
 * The plugin's scan phase sends **one prompt per batch**, not one per PR.
 * `GitService.splitLargeChanges` decides the batches, capping them by
 * *diff* bytes (45 000) and *changed lines* (500). It does **not** count the
 * `numberedContext` window that every batch entry also carries (up to
 * 6 000 characters), so the real prompt can be far larger than the cap the
 * batching logic enforces — and the plugin aborts the whole review.
 *
 * This script reports the payload size of each batch for one PR.
 *
 * It deliberately calls the plugin's own `splitLargeChanges` and
 * `getContext` instead of re-implementing them: an earlier version of
 * this file mirrored both, and the mirror drifted away from the plugin
 * (it also measured the whole PR as a single prompt, which the plugin
 * never sends). The measurement now lives in one place —
 * `eval/checks/prompt-budget.mjs`, which sweeps every PR in a split —
 * and this file is the single-PR view of the same numbers.
 *
 * ```
 * node eval/checks/measure-scan-prompt.mjs eval/out/claude-dev/<pr>/session.json
 * ```
 */

import { readFileSync } from 'node:fs';

import { GitService } from '../../dist/services/git.js';
import { INITIAL_SCAN_PROMPT, REVIEW_SYSTEM } from '../../dist/prompts/initial-scan.js';

const MAX_PROMPT_CHARS = 90_000;
const CONTEXT_LIMIT = 6000;

const sessionPath = process.argv[2];
if (!sessionPath) {
  console.error('usage: node eval/checks/measure-scan-prompt.mjs <session.json>');
  process.exit(1);
}

const session = JSON.parse(readFileSync(sessionPath, 'utf8'));
const snapshot = session.snapshot ?? {};
const sources = snapshot.sources ?? {};
const before = snapshot.before ?? {};

const git = new GitService(process.cwd());
const changes = (snapshot.files ?? []).map(file => ({
  file: file.file,
  diff: file.diff ?? '',
  linesChanged: (file.diff ?? '').split('\n').filter(l => /^[+-]/.test(l) && !/^(---|\+\+\+)/.test(l)).length,
}));
const batches = git.splitLargeChanges(changes);

/** The first line of the first hunk — where the context window starts. */
function hunkStart(diff) {
  const hunk = /@@ -\d+(?:,\d+)? \+(\d+)/.exec(diff ?? '');
  return Math.max(1, Number(hunk?.[1] ?? 1));
}

console.log(`file: ${sessionPath}`);
console.log(`changed files: ${changes.length}   batches: ${batches.length}`);
console.log(`budget: maxPromptChars=${MAX_PROMPT_CHARS}`);
console.log('');

let overflow = 0;
for (const [i, batch] of batches.entries()) {
  let ctxChars = 0;
  let diffChars = 0;
  const batchCode = batch.map(part => {
    const line = hunkStart(part.diff);
    let context = git.getContext({ sources, before }, part.file, [line, line], 'after');
    if (context.length > CONTEXT_LIMIT) context = context.slice(0, CONTEXT_LIMIT);
    ctxChars += context.length;
    diffChars += part.diff.length;
    return { file: part.file, diff: part.diff, numberedContext: context };
  });

  // The prompt the plugin actually sends for this batch.
  const payload = {
    context: session.context ?? {},
    maxCandidates: 20,
    changes: batchCode,
    customRuleMatches: [],
    historicalFeedback: [],
    previousIssues: [],
    instructions: '不要重复已有问题。原问题的修复验证由独立流程处理。',
  };
  const full = INITIAL_SCAN_PROMPT.length + REVIEW_SYSTEM.length + JSON.stringify(payload).length;

  const over = full > MAX_PROMPT_CHARS;
  if (over) overflow += 1;
  console.log(
    `batch ${i}: parts=${batch.length}  files=${new Set(batch.map(p => p.file)).size}  `
    + `diff=${diffChars}  context=${ctxChars}  prompt=${full}`
    + (over ? `  ** OVER by ${full - MAX_PROMPT_CHARS} (${((full / MAX_PROMPT_CHARS) * 100).toFixed(0)}%) **` : ''),
  );
}

console.log('');
console.log(overflow
  ? `RESULT: ${overflow} batch(es) exceed the prompt budget -> the plugin aborts with "Prompt budget exceeded".`
  : 'RESULT: no batch exceeds the prompt budget.');
