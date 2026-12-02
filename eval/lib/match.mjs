/**
 * Match a review session's findings against AACR-Bench ground truth.
 *
 * ## Buckets
 *
 * | bucket        | meaning                                                    | in Precision denominator |
 * |---------------|------------------------------------------------------------|--------------------------|
 * | `TP`          | matches a positive ground-truth comment, and no negative at that location | yes |
 * | `Known_FP`    | matches a negative ground-truth comment (expert-judged incorrect)        | yes |
 * | `Conflict`    | matches a positive AND a negative at the same location                   | yes (counted as FP: the location holds a known-bad comment) |
 * | `Unmatched`   | matches no ground truth at all                                            | pending adjudication     |
 * | `Duplicate`   | an extra finding pointing at ground truth already covered by another finding | no |
 *
 * `Known_FP` is the important one: AACR-Bench publishes 639 comments that
 * experts judged *incorrect*. A finding that lands on one of those locations
 * is a demonstrable false positive. It turns false-positive detection from a
 * sampling estimate into a complete census, so the Precision denominator is
 * auditable without human adjudication.
 *
 * `Unmatched` findings are the ones that need adjudication: they may be real
 * defects the benchmark never recorded. They are kept out of the Precision
 * denominator until a human (or a sampled review) decides.
 *
 * ## Data-quality handling
 *
 * The dataset contains four irregularities that this module normalises:
 *
 * 1. **Inverted line ranges.** One comment has `from_line > to_line`. Ranges
 *    are normalised to `[min, max]`.
 * 2. **Positive and negative comments at the same location.** 43 locations
 *    carry both. These produce the `Conflict` bucket instead of being
 *    silently resolved one way.
 * 3. **Several positives at the same location.** 140 comments share a
 *    location with another positive. Ground truth is *not* deduplicated by
 *    location: each comment is its own recall unit.
 * 4. **PRs with no positive ground truth.** 4 PRs have only negatives. Their
 *    recall denominator is zero and is excluded from the recall rate.
 *
 * ## Matching rule
 *
 * A finding matches a ground-truth comment when the file path is equal after
 * normalisation AND the line ranges overlap within a tolerance. The
 * tolerance is applied to the *distance* between the ranges, not to each
 * range separately, so a finding that covers a whole function still matches
 * a comment on one line inside it.
 *
 * Category compatibility follows the dataset's own taxonomy: the plugin's
 * `correctness` / `performance` / `maintainability` map onto the ground
 * truth's `Code Defect` / `Performance` / `Maintainability and Readability`.
 * The ground truth's `Security Vulnerability` is a separate category and is
 * *not* folded into `Code Defect`, so a plugin `security` finding does not
 * automatically satisfy a `Code Defect` ground-truth comment.
 */

import { normalizePath } from './fixture.mjs';

/** Ground-truth category -> compatible plugin categories. */
export const CATEGORY_COMPATIBILITY = {
  'Code Defect': ['correctness'],
  'Performance': ['performance'],
  'Maintainability and Readability': ['maintainability'],
  'Security Vulnerability': ['security'],
};

/** Plugin category -> the ground-truth categories it can satisfy. */
export const PLUGIN_TO_GT = {
  correctness: ['Code Defect'],
  performance: ['Performance'],
  maintainability: ['Maintainability and Readability'],
  security: ['Security Vulnerability'],
};

/** Normalise a ground-truth comment's line range to `[min, max]`. */
export function normalizeRange(fromLine, toLine) {
  // `Number(null)` is 0 and `Number('')` is 0, so the missing-value check has
  // to happen before the numeric one — otherwise a comment without line
  // numbers would silently become the range [0, 0].
  if (fromLine === null || fromLine === undefined || fromLine === '') return null;
  if (toLine === null || toLine === undefined || toLine === '') return null;
  const from = Number(fromLine);
  const to = Number(toLine);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return from <= to ? [from, to] : [to, from];
}

/** Distance between two ranges: 0 when they overlap, else the gap. */
export function rangeDistance(a, b) {
  const [aStart, aEnd] = a;
  const [bStart, bEnd] = b;
  if (aStart <= bEnd && bStart <= aEnd) return 0;
  return aStart > bEnd ? aStart - bEnd : bStart - aEnd;
}

/**
 * Tie-break between two ground-truth ranges that are equally close.
 *
 * Distance alone cannot decide when several annotations sit on the same
 * or overlapping lines: a finding covering `74-77` is at distance 0 from
 * both a `74-77` and a `75-75` comment. Picking by distance alone would
 * let the order of the annotations decide which one gets matched, and the
 * other would be charged to the plugin as a miss.
 *
 * The narrower range is the more specific claim: a finding on `75-75`
 * says something about line 75, and the comment that is *about* line 75 is
 * the one it should be matched to, not a comment that happens to span
 * `74-77`. So the narrower range wins.
 *
 * Ties that are still exact (two comments on the identical range) are
 * broken by the annotation order, which is stable in the dataset.
 */
export function specificity(a, b) {
  const spanA = a[1] - a[0];
  const spanB = b[1] - b[0];
  if (spanA !== spanB) return spanA - spanB;
  return 0;
}

/** Is the plugin's category compatible with the ground-truth category? */
export function categoryCompatible(pluginCategory, gtCategory) {
  const allowed = PLUGIN_TO_GT[pluginCategory];
  if (!allowed) return false;
  return allowed.includes(gtCategory);
}

/**
 * Extract the plugin's findings from a review session in a stable shape.
 *
 * Only findings the plugin itself marked `confirmed` count as reported
 * defects; `needs_check` and `false_positive` are the plugin's own
 * downgrades and are counted separately.
 */
export function extractFindings(session) {
  const lastRound = session?.rounds?.at(-1);
  const issues = lastRound?.issues ?? [];
  return issues.map(issue => ({
    issueId: issue.id,
    file: normalizePath(issue.location?.file),
    startLine: issue.location?.lineRange?.[0] ?? null,
    endLine: issue.location?.lineRange?.[1] ?? null,
    side: issue.location?.side ?? 'after',
    category: issue.category,
    verdict: issue.verdict,
    verificationStatus: issue.verification_status,
    priority: issue.priority,
    title: issue.title,
    triggerCondition: issue.trigger_condition ?? '',
    errorProcess: issue.error_process ?? '',
    actualImpact: issue.actual_impact ?? '',
    rationale: issue.rationale ?? '',
    suggestedFix: issue.suggested_fix ?? '',
    businessDependent: issue.business_dependent === true,
    codeEvidence: (issue.code_evidence ?? []).map(e => ({
      file: normalizePath(e.file),
      lineRange: [e.lineRange?.[0] ?? null, e.lineRange?.[1] ?? null],
      side: e.side ?? 'after',
      quote: e.quote ?? '',
    })),
  }));
}

/** Ground truth entries of one PR, split into positives and negatives. */
export function groundTruthFor(pr) {
  const toEntries = list => list.map(item => ({
    gtId: item.gtId,
    path: normalizePath(item.path),
    range: normalizeRange(item.fromLine, item.toLine),
    category: item.category,
    contextLevel: item.contextLevel,
    origin: item.origin,
    note: item.note,
  }));
  return { positives: toEntries(pr.positives ?? []), negatives: toEntries(pr.negatives ?? []) };
}

/**
 * Which verdicts count as reported defects.
 *
 * The plugin ends each finding with one of three verdicts:
 *
 * - `confirmed`      the plugin asserts the defect, with evidence that
 *                    matches the snapshot byte-for-byte.
 * - `needs_check`    the plugin could not confirm it: the evidence did not
 *                    verify, the location is outside the readable snapshot,
 *                    or the trigger/impact chain is incomplete. The plugin
 *                    itself marks these as *not* a reported defect.
 * - `false_positive` the plugin rejected its own candidate.
 *
 * Only `confirmed` findings are reported defects, so only they may enter the
 * Precision numerator or the Recall numerator. Counting the downgrades would
 * let the plugin look precise by refusing to answer: a `needs_check` on a
 * true-positive location would become a miss instead of a hit.
 *
 * The downgrade counts are reported separately (`downgradeRate`) so the effect
 * of the plugin's own evidence gate stays visible.
 */
export const REPORTED_VERDICTS = ['confirmed'];

/**
 * Match findings against ground truth.
 *
 * @param {object} options
 * @param {object[]} options.findings   extracted plugin findings
 * @param {object}   options.pr         normalised PR record (positives/negatives)
 * @param {number}   options.tolerance  line tolerance in lines (default 3)
 * @param {string[]} options.verdicts   verdicts that count as reported defects
 */
export function matchFindings({ findings, pr, tolerance = 3, omissions = [], verdicts = REPORTED_VERDICTS, sources = null }) {
  const gt = groundTruthFor(pr);
  const positives = gt.positives.filter(g => g.range);
  const negatives = gt.negatives.filter(g => g.range);

  // Findings the plugin did not confirm are not reported defects.
  const excludedByVerdict = findings.filter(f => !verdicts.includes(f.verdict));
  const reported = findings.filter(f => verdicts.includes(f.verdict));

  const matched = [];
  const unmatchedFindings = [];
  const securityAmbiguous = [];
  const claimedPositive = new Map(); // gtId -> issueId
  const claimedNegative = new Map(); // gtId -> issueId

  // ---------------------------------------------------------------------
  // Pass 1: exact-range claims.
  //
  // A finding whose range is *identical* to a ground-truth range is the
  // most precise statement possible, and it must win over a finding that
  // merely happens to fall inside the tolerance window.
  //
  // Without this pass the matching is order-dependent: a finding on
  // `272-272` processed before one on `272-274` would claim the
  // `272-274` comment, and the exact finding would then be reported as a
  // conflict — a loss that has nothing to do with the plugin.
  //
  // The pass only records claims; the bucketing itself still happens in
  // the main loop, so there is exactly one code path that decides a
  // bucket.
  // ---------------------------------------------------------------------
  const exactClaims = new Map(); // gtId -> issueId
  const exactNegativeClaims = new Map(); // gtId -> issueId
  {
    // Ground truth claimed by an exactly-matching finding, in finding
    // order, so the result is deterministic.
    const claimed = new Set();
    for (const finding of reported) {
      const range = normalizeRange(finding.startLine, finding.endLine);
      if (!range) continue;
      const sameRange = gt => gt.path === finding.file
        && gt.range[0] === range[0] && gt.range[1] === range[1]
        && categoryCompatible(finding.category, gt.category);
      const positive = positives.find(g => sameRange(g) && !claimed.has(g.gtId));
      if (positive) {
        claimed.add(positive.gtId);
        exactClaims.set(positive.gtId, finding.issueId);
        continue;
      }
      const negative = negatives.find(g => sameRange(g) && !claimed.has(g.gtId));
      if (negative) {
        claimed.add(negative.gtId);
        exactNegativeClaims.set(negative.gtId, finding.issueId);
      }
    }
  }

  for (const finding of reported) {
    const range = normalizeRange(finding.startLine, finding.endLine);
    if (!range) { unmatchedFindings.push({ ...finding, bucket: 'Unmatched', reason: 'invalid line range' }); continue; }

    const candidatePositives = positives
      .filter(g => g.path === finding.file)
      .map(g => ({ gt: g, distance: rangeDistance(range, g.range) }))
      .filter(c => c.distance <= tolerance)
      .sort((a, b) => a.distance - b.distance || specificity(a.gt.range, b.gt.range));

    const candidateNegatives = negatives
      .filter(g => g.path === finding.file)
      .map(g => ({ gt: g, distance: rangeDistance(range, g.range) }))
      .filter(c => c.distance <= tolerance)
      .sort((a, b) => a.distance - b.distance || specificity(a.gt.range, b.gt.range));

    // Category-compatible candidates only.
    const compatiblePositives = candidatePositives.filter(c => categoryCompatible(finding.category, c.gt.category));
    const compatibleNegatives = candidateNegatives.filter(c => categoryCompatible(finding.category, c.gt.category));

    // A ground truth comment that this very finding matched exactly is
    // stronger evidence than any tolerance-window candidate.
    const exactPositive = compatiblePositives.find(c => exactClaims.get(c.gt.gtId) === finding.issueId);
    const exactNegative = compatibleNegatives.find(c => exactNegativeClaims.get(c.gt.gtId) === finding.issueId);

    if (!compatiblePositives.length && !compatibleNegatives.length) {
      // A location match with an incompatible category is reported separately:
      // it is a near miss, not a clean unmatched finding.
      if (candidatePositives.length || candidateNegatives.length) {
        const near = (candidatePositives[0] ?? candidateNegatives[0]);
        securityAmbiguous.push({
          issueId: finding.issueId, file: finding.file, startLine: finding.startLine, endLine: finding.endLine,
          category: finding.category, gtId: near.gt.gtId, gtCategory: near.gt.category,
          lineDistance: near.distance, reason: 'location matched but category incompatible',
        });
        unmatchedFindings.push({ ...finding, bucket: 'Unmatched', reason: 'category mismatch', gtId: near.gt.gtId });
      } else {
        unmatchedFindings.push({ ...finding, bucket: 'Unmatched', reason: 'no ground truth at this location' });
      }
      continue;
    }

    // ---------------------------------------------------------------------
    // Resolve the positive side.
    //
    // A ground truth can be claimed by at most one finding. When several
    // findings sit on the same ground truth, the first is the TP and the
    // rest are duplicates of it — and the duplicate must NOT also claim a
    // negative, or one negative would be counted as a false positive
    // several times over.
    //
    // The exact claim wins: a finding that states the comment's range
    // verbatim is the comment it refers to. Then an unclaimed candidate
    // (several ground-truth comments can share one location, and each is
    // its own recall unit). Only then does a reserved candidate win, which
    // makes the finding a Duplicate.
    // ---------------------------------------------------------------------
    const unclaimedPositive = compatiblePositives.find(c => !claimedPositive.has(c.gt.gtId));
    const reservedPositive = compatiblePositives.find(c => c.gt.gtId !== exactPositive?.gt.gtId);
    const chosenPositive = exactPositive ?? unclaimedPositive ?? reservedPositive ?? compatiblePositives[0] ?? null;

    // The positive side is settled before the negative side, so a duplicate
    // finding is bucketed as a Duplicate and leaves the negative's claim
    // count alone.
    const positiveAlreadyClaimed = chosenPositive
      ? claimedPositive.has(chosenPositive.gt.gtId)
      : false;

    // The negative side: every negative ground-truth comment is its own
    // known-false-positive unit, and a finding that lands on one is a
    // demonstrable false positive. An *unclaimed* negative is preferred, so
    // two findings on one negative comment do not both claim it.
    const unclaimedNegative = compatibleNegatives.find(c => !claimedNegative.has(c.gt.gtId));
    const exactUnclaimedNegative = compatibleNegatives.find(c =>
      exactNegativeClaims.get(c.gt.gtId) === finding.issueId && !claimedNegative.has(c.gt.gtId));
    const bestUnclaimedNegative = exactUnclaimedNegative ?? unclaimedNegative ?? null;

    // A positive that another finding already claimed must not swallow a
    // negative this finding matches at least as precisely.
    //
    // The positive here is only a *tolerance-window* candidate — the
    // finding itself points elsewhere — so counting the negative is the
    // honest reading: the plugin flagged a spot the benchmark says is
    // clean, and that is a false positive regardless of what a different
    // finding did with the same ground truth.
    //
    // (keycloak/keycloak#37504: the finding on Picocli.java:398-402 was
    // the negative ground truth exactly, but the already-claimed positive
    // 396-396 was two lines away and took the finding, so the false
    // positive was never counted. The tie goes to the negative because the
    // positive side is settled first and has already been satisfied.)
    const negativeWins = positiveAlreadyClaimed
      && bestUnclaimedNegative !== null
      && (chosenPositive === null || bestUnclaimedNegative.distance <= chosenPositive.distance);

    const chosenNegative = positiveAlreadyClaimed && !negativeWins
      ? null
      : bestUnclaimedNegative;

    // A second finding on an already-claimed negative is a duplicate
    // report of the same false positive, not a second false positive. It
    // must not be counted again, and it must not be left as `Unmatched`
    // either — the ground truth *is* there, it is simply already covered.
    const claimedNegativeCandidate = (positiveAlreadyClaimed && !negativeWins)
      ? null
      : compatibleNegatives.find(c => claimedNegative.has(c.gt.gtId)) ?? null;

    const hitPositive = negativeWins ? null : (chosenPositive?.gt ?? null);
    const hitNegative = chosenNegative?.gt ?? null;
    const hitPositiveDistance = chosenPositive?.distance ?? null;
    const hitNegativeDistance = chosenNegative?.distance ?? null;

    if (hitPositive && hitNegative) {
      // A conflict is its own bucket: the finding matched a positive *and*
      // a negative at the same place. It is counted once, here — pushing it
      // into `unmatchedFindings` as well would charge the same finding to
      // two buckets.
      //
      // The positive is claimed: it *is* covered for recall purposes (the
      // stats count `TP + Conflict` as covered). A second finding on the
      // same positive is then a Duplicate, and must not claim the negative
      // a second time.
      claimedPositive.set(hitPositive.gtId, finding.issueId);
      claimedNegative.set(hitNegative.gtId, finding.issueId);
      matched.push({
        issueId: finding.issueId, gtId: hitPositive.gtId, negativeGtId: hitNegative.gtId,
        file: finding.file, lineDistance: hitPositiveDistance,
        categoryOk: true, bucket: 'Conflict',
      });
      continue;
    }

    if (hitNegative) {
      claimedNegative.set(hitNegative.gtId, finding.issueId);
      matched.push({
        issueId: finding.issueId, gtId: hitNegative.gtId, negativeGtId: hitNegative.gtId,
        file: finding.file, lineDistance: hitNegativeDistance,
        categoryOk: true, bucket: 'Known_FP',
      });
      continue;
    }

    // A second finding on a negative that is already claimed. The false
    // positive is already counted, so this one is a duplicate report of it
    // — bucketed as `Duplicate`, which stays out of the Precision
    // denominator. Calling it `Unmatched` would put it into the
    // adjudication queue for a comment the plugin has already hit.
    if (claimedNegativeCandidate && !hitPositive) {
      matched.push({
        issueId: finding.issueId, gtId: claimedNegativeCandidate.gt.gtId,
        negativeGtId: claimedNegativeCandidate.gt.gtId,
        file: finding.file, lineDistance: claimedNegativeCandidate.distance,
        categoryOk: true, bucket: 'Duplicate',
        duplicateOf: claimedNegative.get(claimedNegativeCandidate.gt.gtId),
      });
      continue;
    }

    // A positive was hit. If another finding already claimed it, this one is a
    // duplicate report of the same root cause.
    //
    // Before declaring a duplicate, look for another compatible positive at
    // the same location that no finding has claimed yet: several distinct
    // ground-truth comments can sit on one line, and each is its own recall
    // unit. A finding that covers such a location is better explained as
    // hitting the unclaimed comment than as a duplicate.
    //
    // `chosenPositive` already applied that order: exact claim, then
    // unclaimed, then reserved.
    //
    // The negative may have won the tie (see `negativeWins` above), in
    // which case there is no positive to record for this finding.
    const chosen = chosenPositive;

    if (chosen && claimedPositive.has(chosen.gt.gtId)) {
      matched.push({
        issueId: finding.issueId, gtId: chosen.gt.gtId,
        file: finding.file, lineDistance: chosen.distance,
        categoryOk: true, bucket: 'Duplicate', duplicateOf: claimedPositive.get(chosen.gt.gtId),
      });
      continue;
    }

    if (!chosen) {
      unmatchedFindings.push({ ...finding, bucket: 'Unmatched', reason: 'no ground truth at this location' });
      continue;
    }

    claimedPositive.set(chosen.gt.gtId, finding.issueId);
    matched.push({
      issueId: finding.issueId, gtId: chosen.gt.gtId,
      file: finding.file, lineDistance: chosen.distance,
      categoryOk: true, bucket: 'TP',
    });
  }

  const matchedGtIds = new Set(matched.filter(m => m.bucket === 'TP' || m.bucket === 'Conflict').map(m => m.gtId));

  // The ground truth is annotated at three context levels, and only one of
  // them is aligned with this instrument: a `Diff Level` comment points at
  // a specific changed line, while a `File Level` or `Repo Level` comment
  // points at a whole file or the whole change. A plugin that reports
  // defects at changed lines can only be expected to hit the `Diff Level`
  // ones.
  //
  // Recording the split per PR lets the corpus-level Recall be reported
  // per context level, which is the only way the headline number can be
  // read honestly. Mixing all three levels into one denominator would
  // charge the plugin for annotations it has no way to hit.
  const matchedGtById = new Map(matched
    .filter(m => m.bucket === 'TP' || m.bucket === 'Conflict')
    .map(m => [m.gtId, m]));
  const gtByContextLevel = {};
  for (const g of positives) {
    const level = g.contextLevel ?? 'unknown';
    if (!gtByContextLevel[level]) {
      gtByContextLevel[level] = { total: 0, covered: 0, gtIds: [] };
    }
    gtByContextLevel[level].total += 1;
    gtByContextLevel[level].gtIds.push(g.gtId);
    if (matchedGtById.has(g.gtId)) gtByContextLevel[level].covered += 1;
  }

  // ---------------------------------------------------------------------
  // Ground truth that points at nothing.
  //
  // Some annotations cite a line range that is blank in the file — the
  // line number lands on an empty line. There is no code there to quote,
  // and the plugin's evidence gate compares the quoted code against the
  // snapshot byte-for-byte, so such a finding can never be confirmed.
  //
  // That makes the comment unreachable for *any* review: it is not a miss
  // of the plugin, it is a miss of the annotation. It therefore leaves the
  // recall denominator, exactly like a comment in a file the plugin could
  // not read — but for a different reason, and it is counted separately so
  // the two are never confused.
  // ---------------------------------------------------------------------
  const unreachableRanges = [];
  if (sources) {
    for (const g of positives) {
      const text = sources[g.path];
      if (text === undefined) continue;
      const lines = text.split('\n');
      const [from, to] = g.range;
      if (from > lines.length) {
        unreachableRanges.push({ gtId: g.gtId, path: g.path, range: g.range, reason: 'range past end of file' });
        continue;
      }
      const slice = lines.slice(from - 1, to);
      if (slice.every(l => l.trim() === '')) {
        unreachableRanges.push({ gtId: g.gtId, path: g.path, range: g.range, reason: 'range is blank' });
      }
    }
  }
  const unreachableGtIds = new Set(unreachableRanges.map(r => r.gtId));
  const positivesInUnreachableRanges = positives.filter(g => unreachableGtIds.has(g.gtId)).length;

  const unmatchedGt = positives
    .filter(g => !matchedGtIds.has(g.gtId) && !unreachableGtIds.has(g.gtId))
    .map(g => ({ gtId: g.gtId, path: g.path, fromLine: g.range[0], toLine: g.range[1],
      category: g.category, contextLevel: g.contextLevel, origin: g.origin,
      note: String(g.note ?? '').slice(0, 240) }));

  const findingsByFile = new Set(findings.map(f => f.file));
  const coveredFiles = [...findingsByFile];
  const gtPaths = new Set([...positives, ...negatives].map(g => g.path));

  // A ground-truth location is "uncovered" when the plugin could not read the
  // file at all. That happens when the file was excluded by the plugin's
  // source policy, was binary/symlink/oversized, or hit the source-file
  // limit. Such a comment is neither a hit nor a miss: it is out of reach,
  // and it must not be charged to the plugin.
  const omittedFiles = new Set();
  for (const entry of omissions) {
    const file = String(entry).split(':')[0];
    if (file) omittedFiles.add(normalizePath(file));
  }
  const gtInUncoveredFiles = [...gtPaths].filter(p => omittedFiles.has(p) && !findingsByFile.has(p));

  // The recall denominator is reduced by the number of positive *comments*
  // that live in an uncovered file, not by the number of such files: one
  // file can carry several ground-truth comments.
  const positivesInUncoveredFiles = positives.filter(g =>
    omittedFiles.has(g.path) && !findingsByFile.has(g.path)).length;


  // The same count per context level, so the corpus-level Recall can be
  // reported per level with the same denominator reduction.
  const uncoveredByContextLevel = {};
  for (const g of positives) {
    if (!(omittedFiles.has(g.path) && !findingsByFile.has(g.path))) continue;
    const level = g.contextLevel ?? 'unknown';
    uncoveredByContextLevel[level] = (uncoveredByContextLevel[level] ?? 0) + 1;
  }

  // Unreachable ranges reduce the per-level denominator as well.
  const unreachableByContextLevel = {};
  for (const g of positives) {
    if (!unreachableGtIds.has(g.gtId)) continue;
    const level = g.contextLevel ?? 'unknown';
    unreachableByContextLevel[level] = (unreachableByContextLevel[level] ?? 0) + 1;
  }

  // Files the plugin read but produced no finding for are simply "reviewed
  // without a hit"; they are not uncovered.
  const excludedFiles = [...gtPaths].filter(p => !findingsByFile.has(p) && !omittedFiles.has(p));

  return {
    prId: pr.prId,
    tolerance,
    groundTruthCount: positives.length,
    negativeGroundTruthCount: negatives.length,
    matched,
    unmatchedGt,
    gtByContextLevel,
    uncoveredByContextLevel,
    unreachableByContextLevel,
    unmatchedFindings,
    securityAmbiguous,
    // Findings the plugin downgraded itself: `needs_check` / `false_positive`.
    // They are recorded but never counted as reported defects.
    excludedByVerdict: excludedByVerdict.map(f => ({
      issueId: f.issueId, file: f.file, startLine: f.startLine, endLine: f.endLine,
      category: f.category, verdict: f.verdict,
    })),
    buckets: {
      TP: matched.filter(m => m.bucket === 'TP').length,
      Known_FP: matched.filter(m => m.bucket === 'Known_FP').length,
      Conflict: matched.filter(m => m.bucket === 'Conflict').length,
      Duplicate: matched.filter(m => m.bucket === 'Duplicate').length,
      Unmatched: unmatchedFindings.length,
    },
    coverage: {
      reviewedFiles: coveredFiles,
      excludedFiles,
      gtInExcludedFiles: gtInUncoveredFiles,
      // How many positive ground-truth comments sit in those uncovered files.
      // This is what leaves the recall denominator.
      gtCommentsInUncoveredFiles: positivesInUncoveredFiles,
      omittedFiles: [...omittedFiles],
      // Positive comments whose cited range holds no code at all. The
      // plugin's evidence gate cannot confirm them, so they leave the
      // recall denominator for a different reason than an uncovered file:
      // the annotation points at nothing, not the plugin.
      gtCommentsInUnreachableRanges: positivesInUnreachableRanges,
      unreachableRanges,
    },
  };
}

/**
 * Do two findings plausibly describe the same defect? Used to collapse
 * duplicates that do not share a ground-truth anchor.
 */
export function sameRootCause(a, b) {
  if (a.file !== b.file) return false;
  const ra = normalizeRange(a.startLine, a.endLine);
  const rb = normalizeRange(b.startLine, b.endLine);
  if (!ra || !rb) return false;
  if (rangeDistance(ra, rb) > 3) return false;
  const ta = `${a.title} ${a.triggerCondition}`.toLowerCase();
  const tb = `${b.title} ${b.triggerCondition}`.toLowerCase();
  const words = s => new Set(s.split(/[^a-z0-9]+/).filter(w => w.length > 3));
  const wa = words(ta);
  const wb = words(tb);
  if (!wa.size || !wb.size) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  return shared / Math.min(wa.size, wb.size) >= 0.5;
}
