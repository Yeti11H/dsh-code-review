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
 * The size of the scan prompt the plugin would build for one PR.
 *
 * The plugin's own `buildContext` gives each changed file a window of
 * up to 6 000 characters of numbered source, and `splitLargeChanges`
 * batches by diff bytes. Reproducing that here keeps the number honest:
 * it is the plugin's own budget rule applied to the plugin's own inputs.
 */
function scanPromptSize(session) {
  const snapshot = session?.snapshot ?? {};
  const sources = snapshot.sources ?? {};
  const files = snapshot.files ?? [];
  const base = INITIAL_SCAN_PROMPT.length + REVIEW_SYSTEM.length;

  const entries = files.map(file => {
    const lines = (sources[file.file] ?? '').split('\n');
    const hunk = /@@ -\d+(?:,\d+)? \+(\d+)/.exec(file.diff ?? '');
    const line = Math.max(1, Number(hunk?.[1] ?? 1));
    const start = Math.max(1, line - 35);
    const end = Math.min(lines.length, line + 35, start + 179);
    const numbered = `${file.file} (after)\n${lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n')}`;
    const context = numbered.length > 6000 ? numbered.slice(0, 6000) : numbered;
    return { file: file.file, diff: file.diff ?? '', context };
  });

  const payload = {
    context: session?.context ?? {},
    maxCandidates: 20,
    changes: entries.map(e => ({ file: e.file, diff: e.diff, numberedContext: e.context })),
    customRuleMatches: [],
    historicalFeedback: [],
    previousIssues: [],
    instructions: '不要重复已有问题。原问题的修复验证由独立流程处理。',
  };

  const full = base + JSON.stringify(payload).length;
  return { full, base, payloadChars: JSON.stringify(payload).length, fileCount: files.length };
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
      promptChars: size.full,
      over: size.full > MAX_PROMPT_CHARS,
      ratio: size.full / MAX_PROMPT_CHARS,
    });
  }

  rows.sort((a, b) => b.promptChars - a.promptChars);
  console.log(`== prompt budget: ${args.split} ==`);
  console.log(`   limit: ${MAX_PROMPT_CHARS} chars`);
  console.log('');
  console.log('   PR                                    status      files    prompt chars   over?');
  for (const row of rows) {
    console.log(
      `   ${row.prId.padEnd(36)} ${String(row.status).padEnd(10)} ${String(row.files).padStart(5)} `
      + `${String(row.promptChars).padStart(13)}   ${row.over ? `YES (${(row.ratio * 100).toFixed(0)}%)` : 'no'}`,
    );
  }
  const over = rows.filter(r => r.over);
  console.log('');
  console.log(`   over budget: ${over.length} / ${rows.length}`);
  const failedButUnder = rows.filter(r => r.status === 'failed' && !r.over);
  if (failedButUnder.length) {
    console.log('');
    console.log('   failed but under the single-batch budget (so the failure is the *batching* defect):');
    for (const row of failedButUnder) {
      console.log(`     ${row.prId.padEnd(36)} ${row.error.slice(0, 60)}`);
    }
  }
}

function argvSafe() {
  return process.argv.slice(2);
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
