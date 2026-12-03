/**
 * Unit tests for the evaluation pipeline's pure logic.
 *
 * These cover the four data-quality irregularities of the AACR-Bench corpus,
 * the matching tolerance, the category compatibility rule and the metric
 * edge cases (a zero recall denominator, a zero precision denominator).
 *
 * Run with:
 *   node --test eval/tests/*.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeRange,
  rangeDistance,
  categoryCompatible,
  matchFindings,
  extractFindings,
} from '../lib/match.mjs';
import { computeStats, computeBy, wilsonInterval } from '../lib/stats.mjs';
import { buildRequirement, normalizePath, totalChangedLines } from '../lib/fixture.mjs';
import { parseCsv, buildReviewQueue, estimateAdjudicated } from '../lib/adjudicate.mjs';

// ---------------------------------------------------------------------------
// Range normalisation
// ---------------------------------------------------------------------------

test('normalizeRange keeps an ordered range as is', () => {
  assert.deepEqual(normalizeRange(10, 20), [10, 20]);
});

test('normalizeRange swaps an inverted range (data quality case 1)', () => {
  assert.deepEqual(normalizeRange(20, 10), [10, 20]);
});

test('normalizeRange returns null for non-numeric input', () => {
  assert.equal(normalizeRange('x', 3), null);
  assert.equal(normalizeRange(null, null), null);
});

test('rangeDistance is 0 for overlapping ranges', () => {
  assert.equal(rangeDistance([10, 20], [15, 25]), 0);
  assert.equal(rangeDistance([10, 20], [10, 20]), 0);
});

test('rangeDistance is the gap for disjoint ranges', () => {
  assert.equal(rangeDistance([10, 20], [23, 30]), 3);
  assert.equal(rangeDistance([23, 30], [10, 20]), 3);
});

// ---------------------------------------------------------------------------
// Category compatibility
// ---------------------------------------------------------------------------

test('categoryCompatible maps the plugin categories onto the ground truth', () => {
  assert.ok(categoryCompatible('correctness', 'Code Defect'));
  assert.ok(categoryCompatible('performance', 'Performance'));
  assert.ok(categoryCompatible('maintainability', 'Maintainability and Readability'));
  assert.ok(categoryCompatible('security', 'Security Vulnerability'));
});

test('a security finding does not satisfy a Code Defect ground truth', () => {
  assert.ok(!categoryCompatible('security', 'Code Defect'));
  assert.ok(!categoryCompatible('correctness', 'Security Vulnerability'));
});

test('an unknown plugin category is never compatible', () => {
  assert.ok(!categoryCompatible('style', 'Code Defect'));
  assert.ok(!categoryCompatible(undefined, 'Code Defect'));
});

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function pr(overrides = {}) {
  return {
    prId: 'owner/repo#1',
    positives: [],
    negatives: [],
    ...overrides,
  };
}

function finding(overrides = {}) {
  return {
    issueId: 'i1',
    file: 'src/a.ts',
    startLine: 10,
    endLine: 12,
    category: 'correctness',
    verdict: 'confirmed',
    title: 'null deref',
    triggerCondition: '',
    ...overrides,
  };
}

test('a finding inside a positive comment is a TP', () => {
  const result = matchFindings({
    findings: [finding()],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }] }),
  });
  assert.equal(result.buckets.TP, 1);
  assert.equal(result.buckets.Known_FP, 0);
  assert.equal(result.unmatchedGt.length, 0);
});

test('a finding inside a negative comment is a Known_FP', () => {
  const result = matchFindings({
    findings: [finding()],
    pr: pr({ negatives: [{ gtId: 'n1', path: 'src/a.ts', fromLine: 11, toLine: 11, category: 'Code Defect' }] }),
  });
  assert.equal(result.buckets.Known_FP, 1);
  assert.equal(result.buckets.TP, 0);
});

test('a location holding both a positive and a negative is a Conflict', () => {
  const result = matchFindings({
    findings: [finding()],
    pr: pr({
      positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }],
      negatives: [{ gtId: 'n1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }],
    }),
  });
  assert.equal(result.buckets.Conflict, 1);
  assert.equal(result.buckets.TP, 0);
  assert.equal(result.buckets.Known_FP, 0);
});

test('two findings at one positive: the first is a TP, the second a Duplicate', () => {
  const result = matchFindings({
    findings: [finding({ issueId: 'i1' }), finding({ issueId: 'i2' })],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }] }),
  });
  assert.equal(result.buckets.TP, 1);
  assert.equal(result.buckets.Duplicate, 1);
});

test('two positives at the same location are separate recall units (data quality case 3)', () => {
  const result = matchFindings({
    findings: [finding()],
    pr: pr({
      positives: [
        { gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' },
        { gtId: 'g2', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' },
      ],
    }),
  });
  assert.equal(result.buckets.TP, 1);
  // The second positive is still unmatched: it is a distinct ground-truth
  // comment, not a duplicate of the first.
  assert.equal(result.unmatchedGt.length, 1);
  assert.equal(result.unmatchedGt[0].gtId, 'g2');
});

test('a finding beyond the tolerance does not match', () => {
  const result = matchFindings({
    findings: [finding({ startLine: 100, endLine: 100 })],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }] }),
    tolerance: 3,
  });
  assert.equal(result.buckets.TP, 0);
  assert.equal(result.unmatchedFindings.length, 1);
  assert.equal(result.unmatchedFindings[0].reason, 'no ground truth at this location');
});

test('a finding within the tolerance does match', () => {
  const result = matchFindings({
    findings: [finding({ startLine: 15, endLine: 15 })],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }] }),
    tolerance: 3,
  });
  assert.equal(result.buckets.TP, 1);
});

test('a location match with an incompatible category is a near miss, not a TP', () => {
  const result = matchFindings({
    findings: [finding({ category: 'security' })],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }] }),
  });
  assert.equal(result.buckets.TP, 0);
  assert.equal(result.securityAmbiguous.length, 1);
  assert.equal(result.unmatchedFindings[0].reason, 'category mismatch');
});

test('a path mismatch never matches, even on the same line', () => {
  const result = matchFindings({
    findings: [finding({ file: 'src/b.ts' })],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }] }),
  });
  assert.equal(result.buckets.TP, 0);
});

test('a finding with an invalid line range is unmatched, not a crash', () => {
  const result = matchFindings({
    findings: [finding({ startLine: null, endLine: null })],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }] }),
  });
  assert.equal(result.unmatchedFindings.length, 1);
  assert.equal(result.unmatchedFindings[0].reason, 'invalid line range');
});

test('ground truth in a file the plugin could not read is excluded from the recall denominator', () => {
  const result = matchFindings({
    findings: [],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/secret.ts', fromLine: 1, toLine: 2, category: 'Code Defect' }] }),
    omissions: ['src/secret.ts: excluded by source policy'],
  });
  assert.deepEqual(result.coverage.gtInExcludedFiles, ['src/secret.ts']);
  // One uncovered file holding one positive comment leaves the denominator
  // by one comment, not by one file.
  assert.equal(result.coverage.gtCommentsInUncoveredFiles, 1);
});

test('a file the plugin read but found nothing in is not "uncovered"', () => {
  const result = matchFindings({
    findings: [],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 1, toLine: 2, category: 'Code Defect' }] }),
    omissions: [],
  });
  assert.deepEqual(result.coverage.gtInExcludedFiles, []);
  assert.deepEqual(result.coverage.excludedFiles, ['src/a.ts']);
});

// ---------------------------------------------------------------------------
// Findings extraction
// ---------------------------------------------------------------------------

test('extractFindings normalises a session round into findings', () => {
  const session = {
    rounds: [{
      issues: [{
        id: 'x1',
        category: 'correctness',
        verdict: 'confirmed',
        title: 'boom',
        location: { file: './src/a.ts', lineRange: [3, 4], side: 'after' },
        code_evidence: [{ file: 'src/a.ts', lineRange: [3, 3], quote: 'q' }],
      }],
    }],
  };
  const findings = extractFindings(session);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].file, 'src/a.ts');
  assert.deepEqual(findings[0].codeEvidence[0].lineRange, [3, 3]);
});

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

function result(overrides = {}) {
  return {
    prId: 'owner/repo#1',
    language: 'TypeScript',
    groundTruthCount: 0,
    negativeGroundTruthCount: 0,
    buckets: { TP: 0, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 },
    unmatchedFindings: [],
    unmatchedGt: [],
    coverage: { gtInExcludedFiles: [] },
    findings: [],
    ...overrides,
  };
}

test('precision uses the censused denominator', () => {
  const stats = computeStats([
    result({ buckets: { TP: 3, Known_FP: 1, Conflict: 0, Duplicate: 0, Unmatched: 0 } }),
  ]);
  assert.equal(stats.metrics.precision, 0.75);
});

test('recall is split by the ground truth context level', () => {
  const stats = computeStats([
    result({
      buckets: { TP: 2, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 },
      gtByContextLevel: {
        'Diff Level': { total: 4, covered: 4, gtIds: ['a', 'b', 'c', 'd'] },
        'File Level': { total: 2, covered: 1, gtIds: ['e', 'f'] },
        'Repo Level': { total: 1, covered: 0, gtIds: ['g'] },
      },
    }),
  ]);
  assert.equal(stats.recallByContextLevel['Diff Level'].total, 4);
  assert.equal(stats.recallByContextLevel['Diff Level'].covered, 4);
  assert.equal(stats.recallByContextLevel['Diff Level'].recall, 1);
  assert.equal(stats.recallByContextLevel['File Level'].recall, 0.5);
  assert.equal(stats.recallByContextLevel['Repo Level'].recall, 0);
  // The pooled number mixes levels; the split is what makes it readable.
  // The pooled denominator comes from the PR's own positive count, which
  // is independent of the per-level breakdown.
  assert.equal(stats.counts.positivesTotal, 0);
  assert.equal(stats.metrics.recall, null);
});

test('the per-level recall denominator drops uncovered files', () => {
  const stats = computeStats([
    result({
      buckets: { TP: 1, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 },
      gtByContextLevel: { 'Diff Level': { total: 3, covered: 1, gtIds: ['a', 'b', 'c'] } },
      uncoveredByContextLevel: { 'Diff Level': 1 },
    }),
  ]);
  assert.equal(stats.recallByContextLevel['Diff Level'].inUncoveredFiles, 1);
  assert.equal(stats.recallByContextLevel['Diff Level'].denominator, 2);
  assert.equal(stats.recallByContextLevel['Diff Level'].recall, 0.5);
});

test('a level with no positives yields a null recall, not a division by zero', () => {
  const stats = computeStats([
    result({
      buckets: { TP: 0, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 },
      gtByContextLevel: { 'Diff Level': { total: 0, covered: 0, gtIds: [] } },
    }),
  ]);
  assert.equal(stats.recallByContextLevel['Diff Level'].denominator, 0);
  assert.equal(stats.recallByContextLevel['Diff Level'].recall, null);
});

test('a Conflict counts against precision', () => {
  const stats = computeStats([
    result({ buckets: { TP: 1, Known_FP: 0, Conflict: 1, Duplicate: 0, Unmatched: 0 } }),
  ]);
  assert.equal(stats.metrics.precision, 0.5);
});

test('unmatched findings stay out of the precision denominator', () => {
  const stats = computeStats([
    result({
      buckets: { TP: 1, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 5 },
      unmatchedFindings: Array.from({ length: 5 }, (_, i) => ({ issueId: `i${i}` })),
    }),
  ]);
  assert.equal(stats.metrics.precision, 1);
  assert.equal(stats.counts.unmatched, 5);
  assert.equal(stats.counts.unmatchedUndecided, 5);
});

test('adjudicated false positives widen the precision denominator', () => {
  const adjudications = new Map([['owner/repo#1|i0', 'fp']]);
  const stats = computeStats([
    result({
      buckets: { TP: 1, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 1 },
      unmatchedFindings: [{ issueId: 'i0' }],
    }),
  ], { adjudications });
  assert.equal(stats.metrics.precision, 1);
  assert.equal(stats.metrics.precisionWithAdjudicatedUnmatched, 0.5);
  assert.equal(stats.counts.unmatchedFp, 1);
});

test('adjudicated novel findings count as true positives, not just sit in the denominator', () => {
  // A `novel` finding is a real defect the benchmark never recorded, so it
  // belongs in the numerator as well as the denominator. Charging it to the
  // denominator without crediting the numerator would penalise the plugin
  // for the findings that survived adjudication.
  const adjudications = new Map([['owner/repo#1|i0', 'novel']]);
  const stats = computeStats([
    result({
      buckets: { TP: 1, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 1 },
      unmatchedFindings: [{ issueId: 'i0' }],
    }),
  ], { adjudications });
  assert.equal(stats.metrics.precision, 1);
  // (1 TP + 1 novel) / (1 TP + 1 novel) = 1
  assert.equal(stats.metrics.precisionWithAdjudicatedUnmatched, 1);
  assert.equal(stats.counts.unmatchedNovel, 1);
  assert.equal(stats.counts.unmatchedFp, 0);
});

test('novel and fp together give the same denominator but the novel ones raise the numerator', () => {
  const adjudications = new Map([
    ['owner/repo#1|i0', 'novel'],
    ['owner/repo#1|i1', 'fp'],
  ]);
  const stats = computeStats([
    result({
      buckets: { TP: 1, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 2 },
      unmatchedFindings: [{ issueId: 'i0' }, { issueId: 'i1' }],
    }),
  ], { adjudications });
  // (1 + 1 novel) / (1 + 1 novel + 1 fp) = 2/3, rounded to 4 decimals
  assert.equal(stats.metrics.precisionWithAdjudicatedUnmatched, 0.6667);
  assert.equal(stats.counts.unmatchedNovel, 1);
  assert.equal(stats.counts.unmatchedFp, 1);
});

test('adjudicated duplicates stay out of both the numerator and the denominator', () => {
  const adjudications = new Map([['owner/repo#1|i0', 'dup']]);
  const stats = computeStats([
    result({
      buckets: { TP: 1, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 1 },
      unmatchedFindings: [{ issueId: 'i0' }],
    }),
  ], { adjudications });
  // A duplicate is neither a new true positive nor a false positive.
  assert.equal(stats.metrics.precisionWithAdjudicatedUnmatched, 1);
  assert.equal(stats.counts.unmatchedNovel, 0);
  assert.equal(stats.counts.unmatchedFp, 0);
});

test('recall is null when there are no positives at all (data quality case 4)', () => {
  const stats = computeStats([
    result({ groundTruthCount: 0, buckets: { TP: 0, Known_FP: 2, Conflict: 0, Duplicate: 0, Unmatched: 0 } }),
  ]);
  assert.equal(stats.metrics.recall, null);
  assert.equal(stats.metrics.precision, 0);
  assert.equal(stats.metrics.f1, null);
});

test('recall excludes positives in files the plugin could not read', () => {
  const stats = computeStats([
    result({
      groundTruthCount: 10,
      buckets: { TP: 5, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 },
      unmatchedGt: Array.from({ length: 5 }, (_, i) => ({ gtId: `g${i}` })),
      coverage: { gtInExcludedFiles: ['a.ts'], gtCommentsInUncoveredFiles: 1 },
    }),
  ]);
  assert.equal(stats.counts.positivesTotal, 10);
  assert.equal(stats.counts.positivesInUncoveredFiles, 1);
  // 5 covered out of 9 reachable positives.
  assert.equal(stats.metrics.recall, 0.5556);
});

test('an empty result set yields null metrics instead of NaN', () => {
  const stats = computeStats([]);
  assert.equal(stats.metrics.precision, null);
  assert.equal(stats.metrics.recall, null);
  assert.equal(stats.metrics.f1, null);
  assert.equal(stats.scope.prs, 0);
});

test('the downgrade rate counts needs_check and false_positive verdicts', () => {
  const stats = computeStats([
    result({
      findings: [
        { verdict: 'confirmed' }, { verdict: 'needs_check' },
        { verdict: 'false_positive' }, { verdict: 'needs_check' },
      ],
    }),
  ]);
  assert.equal(stats.counts.rawFindings, 4);
  assert.equal(stats.counts.confirmed, 1);
  assert.equal(stats.metrics.downgradeRate, 0.75);
});

test('computeBy groups results and recomputes the metrics per group', () => {
  const by = computeBy([
    result({ prId: 'a#1', language: 'Go', buckets: { TP: 1, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 } }),
    result({ prId: 'a#2', language: 'Go', buckets: { TP: 0, Known_FP: 1, Conflict: 0, Duplicate: 0, Unmatched: 0 } }),
    result({ prId: 'b#1', language: 'Rust', buckets: { TP: 2, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 } }),
  ], r => r.language);
  assert.equal(by.Go.scope.prs, 2);
  assert.equal(by.Go.metrics.precision, 0.5);
  assert.equal(by.Rust.metrics.precision, 1);
});

test('the wilson interval brackets the point estimate', () => {
  const interval = wilsonInterval(3, 10);
  assert.ok(interval.lower < interval.point);
  assert.ok(interval.point < interval.upper);
  assert.equal(interval.sampleSize, 10);
  assert.equal(wilsonInterval(0, 0), null);
});

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

test('normalizePath strips separators, "./" and a leading slash', () => {
  assert.equal(normalizePath('src\\a.ts'), 'src/a.ts');
  assert.equal(normalizePath('./src/a.ts'), 'src/a.ts');
  assert.equal(normalizePath('/src/a.ts'), 'src/a.ts');
  assert.equal(normalizePath(undefined), '');
});

test('buildRequirement never leaks ground truth into the prompt', () => {
  const requirement = buildRequirement({ prCategory: 'Bug Fix' });
  assert.ok(requirement.includes('Bug Fix'));
  assert.ok(!requirement.includes('/'));
});

test('totalChangedLines sums added and removed lines', () => {
  assert.equal(totalChangedLines([
    { added: 3, removed: 2, changed: 5 },
    { added: 1, removed: 0, changed: 1 },
  ]), 6);
});

// ---------------------------------------------------------------------------
// Adjudication
// ---------------------------------------------------------------------------

test('parseCsv handles quoted fields, escaped quotes and CRLF', () => {
  const rows = parseCsv('a,b\r\n1,"x, y"\r\n2,"say ""hi"""\r\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].a, '1');
  assert.equal(rows[0].b, 'x, y');
  assert.equal(rows[1].b, 'say "hi"');
});

test('the review queue censuses security findings and samples the rest', () => {
  const results = [result({
    prId: 'owner/repo#1',
    unmatchedFindings: [
      { issueId: 's1', category: 'security' },
      { issueId: 'c1', category: 'correctness' },
      { issueId: 'c2', category: 'correctness' },
      { issueId: 'c3', category: 'correctness' },
    ],
  })];
  const { rows, coverage } = buildReviewQueue(results, { perPrLimit: 2 });
  assert.equal(coverage.total, 4);
  assert.equal(coverage.queued, 3);
  assert.equal(coverage.perPr['owner/repo#1'].fullCensus, 1);
  assert.equal(coverage.perPr['owner/repo#1'].sampled, 2);
  assert.ok(rows.some(r => r.issueId === 's1'));
  assert.ok(!rows.some(r => r.issueId === 'c3'));
});

test('the review queue is deterministic', () => {
  const results = [result({
    unmatchedFindings: [
      { issueId: 'b', category: 'correctness' },
      { issueId: 'a', category: 'correctness' },
    ],
  })];
  const first = buildReviewQueue(results, { perPrLimit: 1 }).rows.map(r => r.issueId);
  const second = buildReviewQueue(results, { perPrLimit: 1 }).rows.map(r => r.issueId);
  assert.deepEqual(first, second);
  assert.equal(first[0], 'a');
});

test('estimateAdjudicated reports counts and an interval', () => {
  const results = [result({
    prId: 'owner/repo#1',
    unmatchedFindings: [{ issueId: 'i0' }, { issueId: 'i1' }, { issueId: 'i2' }],
  })];
  const adjudications = new Map([
    ['owner/repo#1|i0', 'fp'],
    ['owner/repo#1|i1', 'novel'],
  ]);
  const estimate = estimateAdjudicated(adjudications, results);
  assert.equal(estimate.adjudicated, 2);
  assert.equal(estimate.fp, 1);
  assert.equal(estimate.novel, 1);
  assert.ok(estimate.fpRate.lower < estimate.fpRate.point);
  assert.ok(estimate.fpRate.point < estimate.fpRate.upper);
});

test('estimateAdjudicated is null when nothing was adjudicated', () => {
  assert.equal(estimateAdjudicated(new Map(), [result()]), null);
});

// ---------------------------------------------------------------------------
// One ground truth, one claim
//
// These cover the rule that each ground-truth comment can be claimed by at
// most one finding. It is what makes `Known_FP` a census rather than an
// over-count: without it, two findings on one negative comment would
// charge the same known-wrong comment to Precision twice.
// ---------------------------------------------------------------------------

test('two findings on one negative: the second does not claim it again', () => {
  const result = matchFindings({
    findings: [finding({ issueId: 'i1' }), finding({ issueId: 'i2' })],
    pr: pr({ negatives: [{ gtId: 'n1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }] }),
  });
  // The false positive is counted once. The second finding is a duplicate
  // report of the same false positive, so it is not `Unmatched` either —
  // the ground truth it points at is already covered.
  assert.equal(result.buckets.Known_FP, 1);
  assert.equal(result.buckets.Duplicate, 1);
  assert.equal(result.buckets.Unmatched, 0);
  const negativeClaims = result.matched
    .filter(m => m.bucket === 'Known_FP' || m.bucket === 'Conflict')
    .map(m => m.negativeGtId);
  assert.equal(new Set(negativeClaims).size, negativeClaims.length);
});

test('a second finding on a conflicted positive is a Duplicate, not a second Conflict', () => {
  const result = matchFindings({
    findings: [finding({ issueId: 'i1' }), finding({ issueId: 'i2' })],
    pr: pr({
      positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }],
      negatives: [{ gtId: 'n1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }],
    }),
  });
  assert.equal(result.buckets.Conflict, 1);
  assert.equal(result.buckets.Duplicate, 1);
  const negativeClaims = result.matched
    .filter(m => m.bucket === 'Known_FP' || m.bucket === 'Conflict')
    .map(m => m.negativeGtId);
  assert.equal(new Set(negativeClaims).size, negativeClaims.length);
});

test('a conflict claims the positive for recall purposes', () => {
  const result = matchFindings({
    findings: [finding({ issueId: 'i1' })],
    pr: pr({
      positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }],
      negatives: [{ gtId: 'n1', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' }],
    }),
  });
  // The positive is covered even though the finding is a conflict.
  assert.equal(result.buckets.Conflict, 1);
  assert.equal(result.unmatchedGt.length, 0);
});

test('an exact match wins over a nearer-but-different ground truth', () => {
  // Two positives: a wide one and a narrow one inside it. The finding
  // names the narrow range exactly, so it is the narrow comment.
  const result = matchFindings({
    findings: [finding({ startLine: 11, endLine: 11 })],
    pr: pr({
      positives: [
        { gtId: 'g-wide', path: 'src/a.ts', fromLine: 10, toLine: 12, category: 'Code Defect' },
        { gtId: 'g-narrow', path: 'src/a.ts', fromLine: 11, toLine: 11, category: 'Code Defect' },
      ],
    }),
  });
  assert.equal(result.buckets.TP, 1);
  const tp = result.matched.find(m => m.bucket === 'TP');
  assert.equal(tp.gtId, 'g-narrow');
});

// ---------------------------------------------------------------------------
// A claimed positive must not swallow a better-matched negative
//
// Regression: keycloak/keycloak#37504. The plugin reported the negative
// ground truth Picocli.java:398-402 exactly, but a *different* finding
// had already claimed the positive 396-396. The finding on 398-402 was
// within tolerance of that claimed positive, and the matcher gave the
// positive side priority — so a demonstrable false positive was silently
// dropped and the negative's claim count came up short.
//
// The rule: when the positive is only a tolerance-window candidate and the
// negative matches at least as precisely, the negative wins.
// ---------------------------------------------------------------------------

test('a claimed positive does not swallow a better-matched negative', () => {
  // i1 claims the positive 395-395 (and is too far from the negative to
  // see it). i2 points exactly at the negative 398-400, but the claimed
  // positive 395-395 is only two lines away and is also a candidate.
  //
  // Before the fix, the claimed positive took i2 and the demonstrable
  // false positive was never counted.
  const result = matchFindings({
    findings: [
      finding({ issueId: 'i1', startLine: 394, endLine: 394 }),
      finding({ issueId: 'i2', startLine: 397, endLine: 397 }),
    ],
    pr: pr({
      positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 395, toLine: 395, category: 'Code Defect' }],
      negatives: [{ gtId: 'n1', path: 'src/a.ts', fromLine: 398, toLine: 400, category: 'Code Defect' }],
    }),
  });
  assert.equal(result.buckets.Known_FP, 1);
  assert.equal(result.buckets.Unmatched, 0);
  const fp = result.matched.find(m => m.bucket === 'Known_FP');
  assert.equal(fp.negativeGtId, 'n1');
  assert.equal(result.buckets.TP, 1);
  assert.equal(result.unmatchedGt.length, 0);
});

test('a claimed positive still wins when the negative matches worse', () => {
  // Same shape, but the negative is further away than the positive. The
  // positive side keeps the finding, and the negative stays unclaimed.
  const result = matchFindings({
    findings: [
      finding({ issueId: 'i1', startLine: 394, endLine: 394 }),
      finding({ issueId: 'i2', startLine: 397, endLine: 397 }),
    ],
    pr: pr({
      positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 395, toLine: 395, category: 'Code Defect' }],
      negatives: [{ gtId: 'n1', path: 'src/a.ts', fromLine: 401, toLine: 401, category: 'Code Defect' }],
    }),
  });
  assert.equal(result.buckets.Known_FP, 0);
  assert.equal(result.buckets.TP, 1);
  assert.equal(result.buckets.Duplicate, 1);
});

// ---------------------------------------------------------------------------
// Unreachable ground truth
//
// A comment whose cited range holds no code cannot be confirmed by the
// plugin's evidence gate. It must leave the recall denominator — but it
// must be counted separately from a file the plugin could not read.
// ---------------------------------------------------------------------------

test('a positive pointing at a blank line is unreachable, not a miss', () => {
  const sources = { 'src/a.ts': 'line1\nline2\n\nline4\n' };
  const result = matchFindings({
    findings: [],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 3, toLine: 3, category: 'Code Defect' }] }),
    sources,
  });
  assert.equal(result.unmatchedGt.length, 0);
  assert.equal(result.coverage.gtCommentsInUnreachableRanges, 1);
  assert.equal(result.coverage.unreachableRanges.length, 1);
  assert.equal(result.coverage.unreachableRanges[0].reason, 'range is blank');
});

test('a positive pointing past the end of the file is unreachable', () => {
  const sources = { 'src/a.ts': 'line1\nline2\n' };
  const result = matchFindings({
    findings: [],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 99, toLine: 99, category: 'Code Defect' }] }),
    sources,
  });
  assert.equal(result.coverage.gtCommentsInUnreachableRanges, 1);
  assert.equal(result.coverage.unreachableRanges[0].reason, 'range past end of file');
});

test('a reachable positive is not counted as unreachable', () => {
  const sources = { 'src/a.ts': 'line1\nline2\n' };
  const result = matchFindings({
    findings: [finding({ startLine: 1, endLine: 1 })],
    pr: pr({ positives: [{ gtId: 'g1', path: 'src/a.ts', fromLine: 1, toLine: 1, category: 'Code Defect' }] }),
    sources,
  });
  assert.equal(result.coverage.gtCommentsInUnreachableRanges, 0);
  assert.equal(result.buckets.TP, 1);
});

test('the recall denominator drops unreachable ranges', () => {
  const sources = { 'src/a.ts': 'line1\nline2\n\nline4\n' };
  const results = [{
    prId: 'owner/repo#1',
    buckets: { TP: 1, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 },
    groundTruthCount: 2,
    negativeGroundTruthCount: 0,
    unmatchedGt: [],
    unmatchedFindings: [],
    findings: [],
    gtByContextLevel: { 'Diff Level': { total: 2, covered: 1 } },
    uncoveredByContextLevel: {},
    unreachableByContextLevel: { 'Diff Level': 1 },
    coverage: { gtCommentsInUncoveredFiles: 0, gtCommentsInUnreachableRanges: 1 },
  }];
  const stats = computeStats(results);
  // 2 positives, one unreachable -> denominator 1, one covered -> Recall 1.0
  assert.equal(stats.counts.positivesTotal, 2);
  assert.equal(stats.counts.positivesInUnreachableRanges, 1);
  assert.equal(stats.metrics.recall, 1);
});

test('the per-level recall drops unreachable ranges too', () => {
  const results = [{
    prId: 'owner/repo#1',
    buckets: { TP: 1, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 },
    groundTruthCount: 2,
    negativeGroundTruthCount: 0,
    unmatchedGt: [],
    unmatchedFindings: [],
    findings: [],
    gtByContextLevel: { 'Diff Level': { total: 2, covered: 1 } },
    uncoveredByContextLevel: {},
    unreachableByContextLevel: { 'Diff Level': 1 },
    coverage: { gtCommentsInUncoveredFiles: 0, gtCommentsInUnreachableRanges: 1 },
  }];
  const stats = computeStats(results);
  assert.equal(stats.recallByContextLevel['Diff Level'].denominator, 1);
  assert.equal(stats.recallByContextLevel['Diff Level'].recall, 1);
});

// ---------------------------------------------------------------------------
// The Claude adapter's response handling
//
// The adapter has to cope with two things a general model does and a
// purpose-built one does not: it answers in prose around the JSON, and
// it re-renders the code it quotes instead of copying the bytes. Both
// would otherwise be measured as plugin defects.
// ---------------------------------------------------------------------------

import { ClaudeAdapter } from '../lib/harness.mjs';

const REPO_CONTEXT = [
  '        public static double SmoothstepBellCurve(double x, double mean = 0.5, double width = 0.5)',
  '        {',
  '            x -= mean;',
  '            x = x > 0 ? (width - x) : (width + x);',
  '            return Smoothstep(x, 0, width);',
  '        }',
];

/** A context map in the shape `parseCodeContext` produces. */
function contextFor(lines, from = 76) {
  const file = new Map();
  lines.forEach((text, i) => file.set(from + i, text));
  return { before: new Map(), after: new Map([['F.cs', file]]) };
}

test('the adapter strips the invisible characters a model sometimes emits', () => {
  const dirty = 'a‌‎b';
  assert.equal(ClaudeAdapter.stripInvisible(dirty), 'ab');
});

test('the adapter recognises a fenced JSON answer as JSON', () => {
  assert.equal(ClaudeAdapter.looksLikeJSON('```json\n{"a":1}\n```'), true);
  assert.equal(ClaudeAdapter.looksLikeJSON('{"a":1}'), true);
});

test('the adapter does not mistake prose for JSON', () => {
  assert.equal(ClaudeAdapter.looksLikeJSON('Sure, here is the answer: {"a":1}'), false);
});

test('the evidence repair fixes a quote that re-indented the code', () => {
  const ctx = contextFor(REPO_CONTEXT);
  const quote = REPO_CONTEXT.map(l => l.replace(/^ {8}/, '\t')).join('\n');
  const input = JSON.stringify({
    code_evidence: [{ file: 'F.cs', lineRange: [76, 81], side: 'after', quote }],
  });
  const result = ClaudeAdapter.prototype.repairEvidence.call({ usage: {} }, input, ctx);
  assert.equal(result.repaired, 1);
  const parsed = JSON.parse(result.text);
  assert.equal(parsed.code_evidence[0].quote, REPO_CONTEXT.join('\n'));
});

test('the evidence repair refuses to rescue code that is not in the file', () => {
  const ctx = contextFor(REPO_CONTEXT);
  const input = JSON.stringify({
    code_evidence: [{
      file: 'F.cs',
      lineRange: [76, 81],
      side: 'after',
      quote: 'public static int hallucinated() { return 42; }',
    }],
  });
  const result = ClaudeAdapter.prototype.repairEvidence.call({ usage: {} }, input, ctx);
  assert.equal(result.repaired, 0);
});

test('the evidence repair refuses to move a citation to another file', () => {
  const ctx = contextFor(REPO_CONTEXT);
  const input = JSON.stringify({
    code_evidence: [{
      file: 'other.cs',
      lineRange: [76, 81],
      side: 'after',
      quote: REPO_CONTEXT.map(l => l.trim()).join('\n'),
    }],
  });
  const result = ClaudeAdapter.prototype.repairEvidence.call({ usage: {} }, input, ctx);
  assert.equal(result.repaired, 0);
});

test('the evidence repair narrows the range to the lines actually quoted', () => {
  const ctx = contextFor(REPO_CONTEXT);
  const input = JSON.stringify({
    code_evidence: [{
      file: 'F.cs',
      lineRange: [76, 90],
      side: 'after',
      quote: REPO_CONTEXT.map(l => l.trim()).join('\n'),
    }],
  });
  const result = ClaudeAdapter.prototype.repairEvidence.call({ usage: {} }, input, ctx);
  assert.equal(result.repaired, 1);
  const parsed = JSON.parse(result.text);
  assert.deepEqual(parsed.code_evidence[0].lineRange, [76, 81]);
});
