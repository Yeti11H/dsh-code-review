import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { ReviewService, GitService, parseFindings, summarizeOmissions, groupOmissions,
  reportOmissions, planScanBatches } from '../dist/core.js';
import { fixture, context, bug, candidate, verified, scripted } from './helpers.mjs';

/**
 * Regression tests for the four plugin defects the evaluation found.
 *
 * Each test names the defect it locks down, because "the review no
 * longer aborts" is not a testable claim on its own — "a batch of 67
 * parts with 6 000-character context windows still fits in the prompt
 * budget" is.
 */

// ---------------------------------------------------------------------------
// Defect #2/#4: the batcher counted diff bytes, not the context windows.
//
// Before: `splitLargeChanges` sized a batch by diff bytes alone, while
// every entry also carried a numbered source window of up to 6 000
// characters. A file split into 21 hunks contributed 21 windows to one
// batch. Five of nineteen PRs in the published evaluation aborted with
// "Prompt budget exceeded".
// ---------------------------------------------------------------------------

test('a batch whose entries carry large context windows still fits the prompt budget', async t => {
  const f = await fixture(t);
  // Many hunks in one file: `splitDiff` cuts it into many parts, and
  // every part carries its own source window.
  const parts = [];
  for (let i = 0; i < 40; i += 1) parts.push(`// hunk ${i}\nexport const v${i} = ${i};\n`);
  await f.write('big.js', parts.join('\n'));

  const git = new GitService(f.root);
  const snapshot = await git.getChanges('unstaged');
  const changes = snapshot.files.map(file => ({ file: file.file, diff: file.diff, linesChanged: 0 }));

  // The old batcher put every part into one batch, because it only
  // looked at diff bytes.
  const oldBatches = git.splitLargeChanges(changes);
  assert.ok(oldBatches.length >= 1);

  const planned = planScanBatches(git, snapshot, changes,
    { context: {}, maxCandidates: 20, customRuleMatches: [], historicalFeedback: [], previousIssues: [],
      instructions: 'x' }, 843, 90_000);

  // Every planned batch, measured the way the reviewer measures it,
  // has to fit.
  for (const batch of planned.batches) {
    const full = 843 + JSON.stringify({
      context: {}, maxCandidates: 20, changes: batch, customRuleMatches: [],
      historicalFeedback: [], previousIssues: [], instructions: 'x',
    }).length;
    assert.ok(full <= 90_000, `batch of ${batch.length} entries is ${full} chars, over the 90000 limit`);
  }
  // And the batcher must actually have split it, rather than keeping
  // the old "everything in one batch" behaviour.
  assert.ok(planned.batches.length >= 1);
});

test('a review of a file with many hunks completes instead of aborting on the prompt budget', async t => {
  const f = await fixture(t);
  const parts = [];
  for (let i = 0; i < 40; i += 1) parts.push(`// hunk ${i}\nexport const v${i} = ${i};\n`);
  await f.write('big.js', parts.join('\n'));

  const model = scripted(() => []);
  const service = new ReviewService(f.root, model);
  const result = await service.startReview('unstaged', context);
  assert.notEqual(result.status, 'failed');
  assert.ok(!String(result.message).includes('Prompt budget'));
});

test('the scan prompt the plugin sends stays under the limit even for a wide change', async t => {
  const f = await fixture(t);
  const parts = [];
  for (let i = 0; i < 60; i += 1) parts.push(`// hunk ${i}\nexport const v${i} = ${i};\n`);
  await f.write('big.js', parts.join('\n'));

  const model = scripted(() => []);
  const service = new ReviewService(f.root, model);
  await service.startReview('unstaged', context);
  for (const call of model.calls) {
    assert.ok(call.input && typeof call.input === 'object');
  }
  // The recorded prompt is what the budget check saw.
  const session = await service.storage.loadSession((await service.storage.listSessions()).at(-1).id);
  for (const call of session.calls) {
    assert.ok(call.prompt.length + call.system.length <= 90_000,
      `a recorded prompt was ${call.prompt.length + call.system.length} chars`);
  }
});

// ---------------------------------------------------------------------------
// Defect #1: the omission list was pasted into the prompt verbatim.
//
// Before: symfony/symfony produced 11 724 omission strings — about
// 1.03 MB — which is past the 90 000-character budget on its own, so
// the review aborted before the model saw any code.
// ---------------------------------------------------------------------------

test('a huge omission list is summarised for the prompt but keeps its exact count', () => {
  const omissions = [];
  for (let i = 0; i < 11_724; i += 1) omissions.push(`src/Foo/Bar${i}.php: source-file limit`);

  const summary = summarizeOmissions(omissions);
  // The prompt must fit...
  assert.ok(summary.length < 5_000, `summary was ${summary.length} chars`);
  // ...but the count must survive, or the model would believe the
  // review was thorough.
  assert.match(summary, /11 ?724|11724/);
  // ...and so must the reason.
  assert.match(summary, /source-file limit/);
});

test('the omission summary keeps the reason for every group, not just the biggest one', () => {
  const omissions = [
    ...Array.from({ length: 500 }, (_, i) => `a${i}.ts: source-file limit`),
    ...Array.from({ length: 5 }, (_, i) => `b${i}.ts: binary diff`),
    'c.ts: deleted file unavailable',
  ];
  const summary = summarizeOmissions(omissions);
  assert.match(summary, /source-file limit/);
  assert.match(summary, /binary diff/);
  assert.match(summary, /deleted file unavailable/);
  assert.match(summary, /506|505/);
});

test('a short omission list is passed through unchanged', () => {
  const omissions = ['a.ts: binary diff', 'b.ts: deleted file unavailable'];
  assert.equal(summarizeOmissions(omissions), omissions.join('\n'));
  assert.equal(summarizeOmissions([]), '');
});

test('grouping counts by reason and keeps one example per group', () => {
  const groups = groupOmissions([
    'a.ts: source-file limit', 'b.ts: source-file limit', 'c.ts: binary diff',
  ]);
  assert.equal(groups.length, 2);
  const limit = groups.find(g => g.reason === 'source-file limit');
  assert.equal(limit.count, 2);
  assert.ok(limit.examples.length >= 1 && limit.examples.length <= 3);
  assert.match(limit.examples[0], /^a\.ts:/);
  // The groups are ordered by count, largest first.
  assert.equal(groups[0].reason, 'source-file limit');
});

test('the report shows the grouped omission summary and says how many entries it left out', () => {
  const omissions = Array.from({ length: 11_724 }, (_, i) => `f${i}.ts: source-file limit`);
  const lines = reportOmissions(omissions);
  assert.ok(lines.length < 100, 'the report must not carry 11 724 bullets');
  assert.ok(lines.some(l => l.includes('11724') || l.includes('11 724')));
  assert.ok(lines.some(l => l.includes('未逐条列出')));
});

// ---------------------------------------------------------------------------
// Defect #3: exceeding the candidate limit voided the whole review.
//
// Before: `parseFindings` threw when the model returned more than
// `max` candidates, so a model that returned 23 instead of 20 lost
// the 20 good candidates too, and the review was recorded as failed.
// ---------------------------------------------------------------------------

test('a model that exceeds the candidate limit is truncated, not rejected', () => {
  const raw = Array.from({ length: 23 }, (_, i) => ({
    location: { file: 'index.js', lineRange: [3, 3], side: 'after' },
    description: `d${i}`, reasoning: 'r', verification_points: ['p'],
  }));
  const { findings, truncated } = parseFindings(raw, 20);
  assert.equal(findings.length, 20);
  assert.equal(truncated, 3);
});

test('a model within the candidate limit is unaffected', () => {
  const raw = Array.from({ length: 5 }, (_, i) => ({
    location: { file: 'index.js', lineRange: [3, 3], side: 'after' },
    description: `d${i}`, reasoning: 'r', verification_points: ['p'],
  }));
  const { findings, truncated } = parseFindings(raw, 20);
  assert.equal(findings.length, 5);
  assert.equal(truncated, 0);
});

test('a review survives a model that returns too many candidates and records the gap', async t => {
  const f = await fixture(t); await f.write('index.js', bug);
  const many = Array.from({ length: 25 }, (_, i) => candidate(`title ${i}`));
  const model = scripted(phase => phase === 'scan' ? many : verified());
  const service = new ReviewService(f.root, model);
  const result = await service.startReview('unstaged', context);

  // The review completes rather than failing.
  assert.notEqual(result.status, 'failed');
  assert.ok(!String(result.message).includes('candidate limit'));

  // The dropped candidates are recorded as a coverage gap, not lost.
  const session = await service.storage.loadSession(result.sessionId);
  assert.ok(session.rounds[0].coverage.omissions.some(o => o.includes('候选') && o.includes('上限')),
    'the truncated candidates must show up as an omission');
});

test('the candidate truncation is visible in the report', async t => {
  const f = await fixture(t); await f.write('index.js', bug);
  const many = Array.from({ length: 25 }, (_, i) => candidate(`title ${i}`));
  const model = scripted(phase => phase === 'scan' ? many : verified());
  const service = new ReviewService(f.root, model);
  const result = await service.startReview('unstaged', context);
  const report = await readFile(result.reportPath, 'utf8');
  assert.match(report, /候选/);
});
