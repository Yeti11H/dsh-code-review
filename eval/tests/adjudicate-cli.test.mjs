/**
 * The adjudication CLI end to end.
 *
 * These cover the review queue's own lifecycle: it is written once for a
 * human to fill in, and read back afterwards. The bug these pin is the
 * order of operations — `--score` used to rebuild and rewrite the queue
 * *before* reading it, so every decision the reviewer had made was
 * silently erased and the script always reported "no decisions recorded".
 *
 * Run with:
 *   node --test eval/tests/adjudicate-cli.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

/** Build a throwaway split holding one PR with two unmatched findings. */
async function makeSplit() {
  const dir = await mkdtemp(path.join(tmpdir(), 'adjudicate-cli-'));
  const outRoot = path.join(dir, 'out');
  const prDir = path.join(outRoot, 'claude-dev', 'owner__repo#1');
  await mkdir(prDir, { recursive: true });

  const unmatchedFindings = [
    { issueId: 'i0', category: 'correctness', file: 'a.ts', startLine: 1, endLine: 2, title: 'first' },
    { issueId: 'i1', category: 'correctness', file: 'b.ts', startLine: 3, endLine: 4, title: 'second' },
  ];

  await writeFile(path.join(prDir, 'match.json'), JSON.stringify({
    prId: 'owner/repo#1',
    language: 'TypeScript',
    groundTruthCount: 0,
    negativeGroundTruthCount: 0,
    buckets: { TP: 0, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 2 },
    unmatchedFindings,
    unmatchedGt: [],
    coverage: { gtInExcludedFiles: [] },
    findings: [],
  }, null, 2));

  await writeFile(path.join(prDir, 'meta.json'), JSON.stringify({
    prId: 'owner/repo#1',
    status: 'ok',
    elapsedMs: 1000,
  }, null, 2));

  return { dir, outRoot };
}

function runCli(args) {
  return execFileAsync(
    process.execPath,
    [path.join(root, 'eval', 'adjudicate.mjs'), ...args],
    { encoding: 'utf8' },
  );
}

test('the queue survives --score, and the decisions are read back', async t => {
  const fixture = await makeSplit();
  t.after(() => rm(fixture.dir, { recursive: true, force: true }));

  const outRoot = fixture.outRoot;
  const queueFile = path.join(outRoot, 'claude-dev', 'review-queue.csv');

  // 1. Build the queue.
  await runCli(['--split', 'claude-dev', '--out-root', outRoot]);
  const built = await readFile(queueFile, 'utf8');
  assert.ok(built.includes('owner/repo#1'));
  assert.ok(built.includes('i0'));
  assert.ok(built.includes('i1'));

  // 2. Fill in the decisions, the way a reviewer would. The rows are
  //    sorted by `${prId}|${issueId}`, so i0 comes before i1.
  const lines = built.split('\n').map((line, index) => {
    if (index === 0 || !line.trim()) return line;
    return line.includes('i0') ? line.replace(/,?$/, ',novel') : line.replace(/,?$/, ',fp');
  });
  await writeFile(queueFile, lines.join('\n'));

  // 3. Score it. The decisions must survive this run.
  const { stdout } = await runCli(['--split', 'claude-dev', '--score', '--out-root', outRoot]);
  assert.match(stdout, /adjudicated\s+:\s+2/);
  assert.match(stdout, /false positives\s+:\s+1/);
  assert.match(stdout, /novel \(real\)\s+:\s+1/);

  // 4. The decisions are still in the file afterwards.
  const after = await readFile(queueFile, 'utf8');
  assert.match(after, /i0.*,novel/);
  assert.match(after, /i1.*,fp/);

  // 5. Scoring twice must not change anything.
  await runCli(['--split', 'claude-dev', '--score', '--out-root', outRoot]);
  const afterTwice = await readFile(queueFile, 'utf8');
  assert.equal(afterTwice, after);
});
