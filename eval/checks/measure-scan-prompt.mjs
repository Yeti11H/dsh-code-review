/**
 * Why did this PR fail with "Prompt budget exceeded"?
 *
 * The plugin's scan-phase prompt is built from two parts:
 *
 *   - the diff of every file in the batch, and
 *   - a `numberedContext` window per file (up to 6000 characters).
 *
 * `GitService.splitLargeChanges` caps the batch by *diff* bytes (45 000) and
 * by *changed lines* (500). It does **not** count the context windows, so
 * the real prompt can be far larger than the cap the batching logic
 * enforces. This script reconstructs the batching and reports the payload
 * size of each batch, so the overflow is measured rather than guessed.
 */

import { readFileSync } from 'node:fs';

const MAX_CHANGED_LINES = 500;
const MAX_PROMPT_CHARS = 90_000;
const CONTEXT_LIMIT = 6000;
const BATCH_DIFF_BYTES = 45_000;

const sessionPath = process.argv[2];
if (!sessionPath) {
  console.error('usage: node eval/checks/measure-scan-prompt.mjs <session.json>');
  process.exit(1);
}

const session = JSON.parse(readFileSync(sessionPath, 'utf8'));
const snapshot = session.snapshot;

/** Mirror of `GitService.getContext`. */
function getContext(file, lineRange, side = 'after') {
  const text = (side === 'before' ? snapshot.before : snapshot.sources)[file];
  if (text === undefined) return `[unavailable: ${file} (${side})]`;
  const lines = text.split('\n');
  const start = Math.max(1, lineRange[0] - 35);
  const end = Math.min(lines.length, lineRange[1] + 35, start + 179);
  return `${file} (${side})\n${lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n')}`;
}

/** Mirror of `splitDiff` in `src/services/git.ts`. */
function splitDiff(file, limit, chars) {
  const lines = file.diff.split('\n');
  const firstHunk = lines.findIndex(l => l.startsWith('@@'));
  if (firstHunk < 0) return [file];
  const header = lines.slice(0, firstHunk).join('\n');
  const parts = [];
  let chunk = [];
  let changed = 0;
  let bytes = 0;
  let old = 1;
  let current = 1;
  let startOld = 1;
  let startNew = 1;
  let oldCount = 0;
  let newCount = 0;
  const flush = () => {
    if (!chunk.length) return;
    parts.push({
      ...file,
      diff: `${header}\n@@ -${startOld},${oldCount} +${startNew},${newCount} @@\n${chunk.join('\n')}\n`,
      linesChanged: changed,
    });
    chunk = [];
    changed = 0;
    bytes = 0;
    oldCount = 0;
    newCount = 0;
  };
  for (const line of lines.slice(firstHunk)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { flush(); old = Number(hunk[1]); current = Number(hunk[2]); continue; }
    if (!/^[ +\-\\]/.test(line)) continue;
    if (chunk.length && ((/^[+-]/.test(line) && changed >= limit) || bytes + line.length > chars)) flush();
    if (!chunk.length) { startOld = old; startNew = current; }
    chunk.push(line);
    bytes += line.length;
    if (line[0] === '+' || line[0] === '-') changed++;
    if (line[0] === ' ' || line[0] === '-') { old++; oldCount++; }
    if (line[0] === ' ' || line[0] === '+') { current++; newCount++; }
  }
  flush();
  return parts;
}

const batches = [];
let batch = [];
let count = 0;
for (const file of snapshot.files) {
  for (const part of splitDiff(file, MAX_CHANGED_LINES, Math.floor(MAX_PROMPT_CHARS / 2))) {
    const diffBytes = batch.reduce((n, f) => n + f.diff.length, 0);
    if (batch.length && (count + part.linesChanged > MAX_CHANGED_LINES || diffBytes + part.diff.length > BATCH_DIFF_BYTES)) {
      batches.push(batch);
      batch = [];
      count = 0;
    }
    batch.push(part);
    count += part.linesChanged;
  }
}
if (batch.length) batches.push(batch);

console.log(`file: ${sessionPath}`);
console.log(`changed files: ${snapshot.files.length}   batches: ${batches.length}`);
console.log(`budget: maxPromptChars=${MAX_PROMPT_CHARS} (batching enforces only diff bytes <= ${BATCH_DIFF_BYTES})`);
console.log('');

let overflow = 0;
for (const [i, b] of batches.entries()) {
  let ctxChars = 0;
  let diffChars = 0;
  for (const f of b) {
    const hunk = /@@ -\d+(?:,\d+)? \+(\d+)/.exec(f.diff);
    const line = Math.max(1, Number(hunk?.[1] ?? 1));
    let context = getContext(f.file, [line, line]);
    if (context.length > CONTEXT_LIMIT) context = context.slice(0, CONTEXT_LIMIT);
    ctxChars += context.length;
    diffChars += f.diff.length;
  }
  const payload = diffChars + ctxChars;
  const over = payload > MAX_PROMPT_CHARS;
  if (over) overflow += 1;
  console.log(
    `batch ${i}: files=${b.length}  diff=${diffChars}  context=${ctxChars}  payload=${payload}` +
    (over ? `  ** OVER by ${payload - MAX_PROMPT_CHARS} **` : ''),
  );
}

console.log('');
console.log(overflow
  ? `RESULT: ${overflow} batch(es) exceed the prompt budget -> the plugin aborts with "Prompt budget exceeded".`
  : 'RESULT: no batch exceeds the prompt budget.');
