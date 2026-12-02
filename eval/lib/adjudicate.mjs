/**
 * Adjudication of the findings that the ground truth does not cover.
 *
 * ## Why this exists
 *
 * AACR-Bench publishes, per PR, a set of *negative* comments: expert-judged
 * **incorrect** review comments. A plugin finding that lands on one of those
 * locations is a demonstrable false positive. That gives a **complete census**
 * of the false positives the benchmark can prove, and it is the reason the
 * Precision denominator in `stats.mjs` does not depend on sampling.
 *
 * What the benchmark cannot certify is the opposite direction: a plugin
 * finding on a location the benchmark never annotated might still be a real
 * defect the annotation missed. Those findings are the `Unmatched` bucket.
 *
 * ## What this module does
 *
 * It does **not** run a full manual hard review of every unmatched finding —
 * that does not scale and would bias the result. Instead it builds a
 * *review queue* for a human, with a stratified sample:
 *
 * - `security` findings: **full census** (every one is reviewed), because
 *   security claims are the ones most worth being right about.
 * - everything else: at most `perPrLimit` findings per PR, drawn
 *   deterministically (by issue id, so the queue is reproducible).
 *
 * The human fills in a `decision` column with one of:
 *
 *   `novel`  the finding is a real defect the benchmark did not record
 *   `fp`     the finding is a false positive
 *   `dup`    the finding restates another finding (not a new defect)
 *
 * `novel` and `fp` are then folded into a *second*, explicitly wider Precision
 * number (`precisionWithAdjudicatedUnmatched` in `stats.mjs`). `dup` is
 * excluded from both numerators and denominators: it is not a false
 * positive, and it is not a new true positive either.
 *
 * ## Sampling error
 *
 * When the queue is a sample rather than a census, the ratio of `fp` to
 * adjudicated findings is an *estimate*, not a census. `estimateAdjudicated`
 * returns a Wilson score interval so the report can state the uncertainty
 * instead of implying a precision it has not earned.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { wilsonInterval, round } from './stats.mjs';

/** Categories whose findings are always put in the queue (full census). */
export const FULL_CENSUS_CATEGORIES = ['security'];

export const DECISIONS = ['novel', 'fp', 'dup'];

/** CSV field separator, escaped per RFC 4180. */
function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Build the review queue from the per-PR match results.
 *
 * @param {object[]} results   loaded match results (see report.mjs)
 * @param {object}   options
 * @param {number}   options.perPrLimit  max non-security findings queued per PR
 */
export function buildReviewQueue(results, { perPrLimit = 5, fullCensusCategories = FULL_CENSUS_CATEGORIES } = {}) {
  const rows = [];
  const coverage = { total: 0, queued: 0, perPr: {} };

  for (const result of results) {
    const unmatched = result.unmatchedFindings ?? [];
    coverage.total += unmatched.length;
    coverage.perPr[result.prId] = { total: unmatched.length, queued: 0, fullCensus: 0, sampled: 0 };

    if (!unmatched.length) continue;

    const census = unmatched.filter(f => fullCensusCategories.includes(f.category));
    // Deterministic order so a re-run produces the same queue.
    const rest = unmatched
      .filter(f => !fullCensusCategories.includes(f.category))
      .sort((a, b) => String(a.issueId).localeCompare(String(b.issueId)));

    const sampled = rest.slice(0, perPrLimit);
    const selected = [...census, ...sampled];

    coverage.perPr[result.prId].queued += selected.length;
    coverage.perPr[result.prId].fullCensus += census.length;
    coverage.perPr[result.prId].sampled += sampled.length;
    coverage.queued += selected.length;

    for (const finding of selected) {
      rows.push({
        prId: result.prId,
        issueId: finding.issueId,
        file: finding.file,
        startLine: finding.startLine,
        endLine: finding.endLine,
        category: finding.category,
        verdict: finding.verdict ?? '',
        matchReason: finding.reason ?? '',
        title: finding.title ?? '',
        triggerCondition: finding.triggerCondition ?? '',
        errorProcess: finding.errorProcess ?? '',
        actualImpact: finding.actualImpact ?? '',
        rationale: finding.rationale ?? '',
        suggestedFix: finding.suggestedFix ?? '',
        decision: '',
      });
    }
  }

  rows.sort((a, b) => `${a.prId}|${a.issueId}`.localeCompare(`${b.prId}|${b.issueId}`));
  return { rows, coverage };
}

const QUEUE_COLUMNS = [
  'prId', 'issueId', 'file', 'startLine', 'endLine', 'category', 'verdict', 'matchReason',
  'title', 'triggerCondition', 'errorProcess', 'actualImpact', 'rationale', 'suggestedFix', 'decision',
];

/** Write the review queue as a CSV with a `decision` column to fill in. */
export async function writeReviewQueue(rows, file) {
  const lines = [QUEUE_COLUMNS.join(',')];
  for (const row of rows) {
    lines.push(QUEUE_COLUMNS.map(column => csvCell(row[column])).join(','));
  }
  await writeFile(file, lines.join('\n') + '\n');
  return file;
}

/**
 * Parse a filled-in review queue back into decisions.
 *
 * Returns a Map keyed `${prId}|${issueId}` whose values are `novel`, `fp` or
 * `dup`. Rows without a recognised decision are ignored (they count as
 * undecided, and `stats.mjs` reports them).
 */
export async function loadAdjudications(file) {
  const map = new Map();
  if (!existsSync(file)) return map;
  const text = await readFile(file, 'utf8');
  const rows = parseCsv(text);
  for (const row of rows) {
    const decision = String(row.decision ?? '').trim().toLowerCase();
    if (!DECISIONS.includes(decision)) continue;
    map.set(`${row.prId}|${row.issueId}`, decision);
  }
  return map;
}

/** Minimal RFC 4180 CSV parser (quotes, escaped quotes, CRLF). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); rows.push(row); row = []; };

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }
    if (ch === '"') { inQuotes = true; i += 1; continue; }
    if (ch === ',') { endField(); i += 1; continue; }
    if (ch === '\r') { i += 1; continue; }
    if (ch === '\n') { endRow(); i += 1; continue; }
    field += ch; i += 1;
  }
  if (field.length || row.length) endRow();

  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1)
    .filter(r => r.some(cell => cell.trim() !== ''))
    .map(r => Object.fromEntries(header.map((h, idx) => [h, r[idx] ?? ''])));
}

/**
 * Estimate the false-positive rate among the unmatched findings from the
 * adjudicated sample.
 *
 * @returns {object|null} the Wilson interval plus the raw counts
 */
export function estimateAdjudicated(adjMap, results) {
  let adjudicated = 0;
  let fp = 0;
  let novel = 0;
  let dup = 0;

  for (const result of results) {
    for (const finding of result.unmatchedFindings ?? []) {
      const decision = adjMap.get(`${result.prId}|${finding.issueId}`);
      if (!decision) continue;
      adjudicated += 1;
      if (decision === 'fp') fp += 1;
      else if (decision === 'novel') novel += 1;
      else if (decision === 'dup') dup += 1;
    }
  }

  if (!adjudicated) return null;

  return {
    adjudicated,
    fp,
    novel,
    dup,
    fpRate: wilsonInterval(fp, adjudicated),
    novelRate: wilsonInterval(novel, adjudicated),
    // Projected number of false positives across *all* unmatched findings.
    projectedFp: round((fp / adjudicated) * results.reduce(
      (sum, r) => sum + (r.unmatchedFindings ?? []).length, 0)),
    isCensus: false,
  };
}

/**
 * Load the match results for a split (same loader the report uses).
 */
export async function loadResults(split, outRoot) {
  const { readdir } = await import('node:fs/promises');
  const path = await import('node:path');
  const dir = path.join(outRoot, split);
  if (!existsSync(dir)) throw new Error(`no output for split "${split}" at ${dir}`);
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const prDir = path.join(dir, entry.name);
    const matchFile = path.join(prDir, 'match.json');
    const metaFile = path.join(prDir, 'meta.json');
    if (!existsSync(matchFile) || !existsSync(metaFile)) continue;
    const match = JSON.parse(await readFile(matchFile, 'utf8'));
    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    const findingsFile = path.join(prDir, 'findings.json');
    const findings = existsSync(findingsFile) ? JSON.parse(await readFile(findingsFile, 'utf8')) : [];
    results.push({ ...match, findings, meta });
  }
  return results;
}
