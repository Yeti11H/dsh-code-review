/**
 * Metric computation over matched review results.
 *
 * Every number produced here is derived from the per-PR `match.json` and
 * `findings.json` files on disk. Nothing is edited by hand.
 *
 * ## Definitions
 *
 * ```
 * TP        = findings matching a positive ground-truth comment
 * Known_FP  = findings matching a negative ground-truth comment
 *             (expert-judged incorrect -> a demonstrable false positive)
 * Conflict  = findings matching a positive AND a negative at one location
 * Duplicate = extra findings pointing at ground truth already covered
 * Unmatched = findings matching no ground truth (awaiting adjudication)
 *
 * Precision (censused) = TP / (TP + Known_FP + Conflict)
 * Recall               = matched positives / (positives - positives in
 *                         uncovered files)
 * ```
 *
 * `Unmatched` findings are excluded from the Precision denominator: a
 * finding the benchmark never recorded may still be a real defect. Until an
 * adjudicator rules on them, including them would systematically understate
 * Precision. `stats.mjs` reports the count of unmatched findings so the
 * size of that gap is always visible.
 *
 * When adjudications are available the unmatched findings are split into
 * `novel` (real defects) and `fp` (false positives) and folded into the
 * Precision denominator. That yields a second, wider Precision number which
 * is labelled as such.
 */

/** Aggregate per-PR match results into corpus-level metrics. */
export function computeStats(results, { adjudications = new Map(), tolerance = 3 } = {}) {
  const perPr = [];
  let tp = 0;
  let knownFp = 0;
  let conflict = 0;
  let duplicate = 0;
  let unmatched = 0;
  let unmatchedNovel = 0;
  let unmatchedFp = 0;
  let unmatchedUndecided = 0;

  let positivesTotal = 0;
  let positivesCovered = 0;
  let positivesUncovered = 0;
  let positivesInUncoveredFiles = 0;
  let positivesInUnreachableRanges = 0;

  const failedPrs = [];
  let needsCheck = 0;
  let falsePositiveVerdict = 0;
  let confirmed = 0;
  let rawFindings = 0;

  // Recall split by the ground truth's context level.
  //
  // Only `Diff Level` annotations are aligned with a line-level instrument.
  // `File Level` and `Repo Level` annotations point at a whole file or a
  // whole change, so a plugin that reports defects at changed lines has no
  // way to hit them. Reporting one pooled Recall over all three would
  // charge the plugin for annotations that are not addressable by the
  // instrument, so the split is reported and the pooled number is labelled
  // as covering all levels.
  const byContextLevel = new Map();
  const contextLevelOf = level => {
    if (!byContextLevel.has(level)) {
      byContextLevel.set(level, { total: 0, covered: 0, inUncoveredFiles: 0, inUnreachableRanges: 0 });
    }
    return byContextLevel.get(level);
  };

  for (const result of results) {
    const buckets = result.buckets ?? {};
    tp += buckets.TP ?? 0;
    knownFp += buckets.Known_FP ?? 0;
    conflict += buckets.Conflict ?? 0;
    duplicate += buckets.Duplicate ?? 0;
    unmatched += buckets.Unmatched ?? 0;

    // A review that aborted produced no findings. Its positives stay in
    // the recall denominator — an aborted review missed everything — but
    // the reader has to be able to see how much of the miss is due to
    // the abort rather than to the reviewer's judgement. So they are
    // recorded here, per PR, with the reason.
    const status = result.sessionStatus ?? result.status ?? 'completed';
    if (status !== 'completed') {
      failedPrs.push({
        prId: result.prId,
        status,
        error: result.sessionError ?? result.error ?? result.skipReason ?? 'unknown',
        positives: result.groundTruthCount ?? 0,
        findings: (result.buckets?.TP ?? 0) + (result.buckets?.Known_FP ?? 0)
          + (result.buckets?.Conflict ?? 0) + (result.buckets?.Duplicate ?? 0)
          + (result.buckets?.Unmatched ?? 0),
      });
    }

    for (const finding of result.unmatchedFindings ?? []) {
      const decision = adjudications.get(`${result.prId}|${finding.issueId}`);
      if (decision === 'novel') unmatchedNovel += 1;
      else if (decision === 'fp') unmatchedFp += 1;
      else unmatchedUndecided += 1;
    }

    positivesTotal += result.groundTruthCount ?? 0;
    positivesCovered += (result.buckets?.TP ?? 0) + (result.buckets?.Conflict ?? 0);
    positivesUncovered += (result.unmatchedGt ?? []).length;
    // Older artefacts only recorded the *files*; fall back to that count.
    const uncoveredComments = result.coverage?.gtCommentsInUncoveredFiles
      ?? (result.coverage?.gtInExcludedFiles ?? []).length;
    positivesInUncoveredFiles += uncoveredComments;
    // Comments whose cited range holds no code. Unreachable for any review,
    // for a different reason than an unreadable file.
    positivesInUnreachableRanges += result.coverage?.gtCommentsInUnreachableRanges ?? 0;

    // Per context level: the same three numbers the corpus-level Recall is
    // built from, kept apart so the split can be reported.
    for (const [level, bucket] of Object.entries(result.gtByContextLevel ?? {})) {
      const entry = contextLevelOf(level);
      entry.total += bucket.total ?? 0;
      entry.covered += bucket.covered ?? 0;
    }
    for (const [level, count] of Object.entries(result.uncoveredByContextLevel ?? {})) {
      contextLevelOf(level).inUncoveredFiles += count;
    }
    for (const [level, count] of Object.entries(result.unreachableByContextLevel ?? {})) {
      contextLevelOf(level).inUnreachableRanges += count;
    }

    for (const finding of result.findings ?? []) {
      rawFindings += 1;
      if (finding.verdict === 'confirmed') confirmed += 1;
      else if (finding.verdict === 'needs_check') needsCheck += 1;
      else if (finding.verdict === 'false_positive') falsePositiveVerdict += 1;
    }

    perPr.push({
      prId: result.prId,
      language: result.language ?? null,
      positiveCount: result.groundTruthCount ?? 0,
      negativeCount: result.negativeGroundTruthCount ?? 0,
      ...buckets,
      unmatchedFindings: (result.unmatchedFindings ?? []).length,
      unmatchedGt: (result.unmatchedGt ?? []).length,
      rounds: result.rounds ?? null,
      elapsedMs: result.elapsedMs ?? null,
      estimatedTokens: result.estimatedTokens ?? null,
      // The provider's own counters, when the backend reported them.
      // `match.json` carries them for runs made with the newer runner;
      // `meta.json` carries them for every run, so it is the fallback.
      billedTokens: result.billedTokens ?? result.meta?.billedTokens ?? null,
      jsonRetries: result.jsonRetries ?? result.meta?.usage?.jsonRetries ?? null,
      evidenceRepairs: result.evidenceRepairs ?? result.meta?.usage?.evidenceRepairs ?? null,
    });
  }

  const recallDenominator = positivesTotal - positivesInUncoveredFiles - positivesInUnreachableRanges;
  const precisionNumerator = tp;
  const precisionDenominator = tp + knownFp + conflict;

  const precision = precisionDenominator > 0 ? precisionNumerator / precisionDenominator : null;
  const recall = recallDenominator > 0 ? positivesCovered / recallDenominator : null;

  // A wider Precision that folds the adjudicated unmatched findings in.
  //
  // `novel` findings are real defects the benchmark never recorded, so they
  // are true positives: they belong in the numerator *and* the denominator.
  // `fp` findings belong in the denominator only. `dup` findings are in
  // neither — a restatement of another finding is neither a new true
  // positive nor a false positive.
  //
  // Charging `fp` without crediting `novel` would penalise the plugin for
  // the very findings that survived adjudication, so both are folded in.
  const wideNumerator = precisionNumerator + unmatchedNovel;
  const wideDenominator = precisionDenominator + unmatchedNovel + unmatchedFp;
  const widePrecision = wideDenominator > 0 ? wideNumerator / wideDenominator : null;

  const f1 = precision !== null && recall !== null && (precision + recall) > 0
    ? (2 * precision * recall) / (precision + recall)
    : null;

  const rounds = perPr.map(r => r.rounds).filter(n => typeof n === 'number');
  const tokens = perPr.map(r => r.estimatedTokens).filter(n => typeof n === 'number');
  const times = perPr.map(r => r.elapsedMs).filter(n => typeof n === 'number');

  // The provider's own counters, when the backend reported them. The
  // character-based estimate above cannot be compared with a billing
  // figure, so the two are kept apart and both are reported.
  const billed = perPr.map(r => r.billedTokens).filter(n => typeof n === 'number');
  const jsonRetries = perPr.map(r => r.jsonRetries).filter(n => typeof n === 'number');
  const evidenceRepairs = perPr.map(r => r.evidenceRepairs).filter(n => typeof n === 'number');

  // Recall per context level, with the same denominator reduction as the
  // headline number. `Diff Level` is the instrument-aligned slice.
  const recallByContextLevel = {};
  for (const [level, entry] of [...byContextLevel.entries()].sort()) {
    const denominator = entry.total - entry.inUncoveredFiles - entry.inUnreachableRanges;
    recallByContextLevel[level] = {
      total: entry.total,
      covered: entry.covered,
      inUncoveredFiles: entry.inUncoveredFiles,
      inUnreachableRanges: entry.inUnreachableRanges,
      denominator,
      recall: denominator > 0 ? round(entry.covered / denominator) : null,
    };
  }

  // Recall over the PRs whose review actually ran, for comparison with
  // the headline number. The headline keeps aborted PRs in the
  // denominator (an aborted review missed everything), but a reader
  // needs to see both to judge the plugin's reviewing ability as
  // opposed to its budgeting behaviour.
  const completedResults = results.filter(
    r => (r.sessionStatus ?? r.status ?? 'completed') === 'completed',
  );
  const completedCovered = completedResults.reduce(
    (sum, r) => sum + (r.buckets?.TP ?? 0) + (r.buckets?.Conflict ?? 0), 0,
  );
  const completedDenominator = completedResults.reduce(
    (sum, r) => sum + (r.groundTruthCount ?? 0)
      - (r.coverage?.gtCommentsInUncoveredFiles ?? 0)
      - (r.coverage?.gtCommentsInUnreachableRanges ?? 0), 0,
  );
  const completedRecall = completedDenominator > 0
    ? round(completedCovered / completedDenominator) : null;

  return {
    tolerance,
    scope: {
      prs: results.length,
      prsWithFindings: perPr.filter(p => p.TP + p.Known_FP + p.Conflict + p.Duplicate + p.Unmatched > 0).length,
      prsCompleted: completedResults.length,
      prsAborted: results.length - completedResults.length,
    },
    counts: {
      tp,
      knownFp,
      conflict,
      duplicate,
      unmatched,
      unmatchedNovel,
      unmatchedFp,
      unmatchedUndecided,
      positivesTotal,
      positivesCovered,
      positivesUncovered,
      positivesInUncoveredFiles,
      positivesInUnreachableRanges,
      rawFindings,
      failedPrs,
      confirmed,
      needsCheck,
      falsePositiveVerdict,
    },
    metrics: {
      precision: precision === null ? null : round(precision),
      recall: recall === null ? null : round(recall),
      f1: f1 === null ? null : round(f1),
      recallCompletedOnly: completedRecall,
      precisionWithAdjudicatedUnmatched: widePrecision === null ? null : round(widePrecision),
      downgradeRate: rawFindings > 0 ? round((needsCheck + falsePositiveVerdict) / rawFindings) : null,
      duplicateRate: (tp + duplicate) > 0 ? round(duplicate / (tp + duplicate)) : null,
    },
    // Recall broken down by the ground truth's context level. The pooled
    // `recall` above mixes levels; `Diff Level` is the only slice a
    // line-level instrument can be held to.
    recallByContextLevel,
    cost: {
      avgRounds: average(rounds),
      avgEstimatedTokens: average(tokens),
      totalEstimatedTokens: tokens.length ? tokens.reduce((a, b) => a + b, 0) : null,
      avgElapsedMs: average(times),
      medianElapsedMs: median(times),
      // The provider's own counters. `null` when the backend did not
      // report them (the deterministic and oracle backends do not).
      totalBilledTokens: billed.length ? billed.reduce((a, b) => a + b, 0) : null,
      avgBilledTokens: average(billed),
      totalJsonRetries: jsonRetries.length ? jsonRetries.reduce((a, b) => a + b, 0) : null,
      totalEvidenceRepairs: evidenceRepairs.length ? evidenceRepairs.reduce((a, b) => a + b, 0) : null,
    },
    perPr,
  };
}

/** Group per-PR results by a dimension and recompute the metrics for each group. */
export function computeBy(results, keyFn, { adjudications = new Map(), tolerance = 3 } = {}) {
  const groups = new Map();
  for (const result of results) {
    const key = String(keyFn(result) ?? 'unknown');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(result);
  }
  const out = {};
  for (const [key, group] of [...groups.entries()].sort()) {
    out[key] = computeStats(group, { adjudications, tolerance });
  }
  return out;
}

export function round(value, digits = 4) {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function average(values) {
  if (!values.length) return null;
  return round(values.reduce((a, b) => a + b, 0) / values.length, 2);
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2, 2);
}

/**
 * Wilson score interval for a binomial proportion.
 * Used for the sampled adjudication estimate.
 */
export function wilsonInterval(successes, total, z = 1.96) {
  if (!total) return null;
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return {
    point: round(p),
    lower: round(Math.max(0, (centre - margin) / denominator)),
    upper: round(Math.min(1, (centre + margin) / denominator)),
    sampleSize: total,
  };
}
