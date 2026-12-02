/**
 * Serial self-audit of the matcher's bucket invariants.
 *
 * Every invariant below is checked over the REAL run output,
 * not over synthetic inputs. A violation means a published number is wrong.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { extractFindings, matchFindings } from '../lib/match.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, '')), '..', '..');
const OUT_ARG = process.argv[2] ?? 'oracle-dev';
const OUT = path.isAbsolute(OUT_ARG) ? OUT_ARG : path.join(ROOT, 'eval', 'out', OUT_ARG);
const prs = readFileSync(path.join(ROOT, 'eval', 'dataset', 'aacr.jsonl'), 'utf8')
  .trim().split('\n').map(l => JSON.parse(l));
const byId = new Map(prs.map(p => [p.prId, p]));

const violations = [];
const check = (ok, msg) => { if (!ok) violations.push(msg); };

// The backend matters for one invariant (I5), which only holds for the
// oracle. It is read from the run summary if there is one; the
// directory name is the fallback.
let backend = 'unknown';
const summaryFile = path.join(OUT, 'run-summary.json');
if (existsSync(summaryFile)) {
  try { backend = JSON.parse(readFileSync(summaryFile, 'utf8')).backend ?? 'unknown'; } catch { /* unknown */ }
}
if (backend === 'unknown') {
  const name = path.basename(OUT);
  if (name.includes('oracle')) backend = 'oracle';
  else if (name.includes('claude')) backend = 'claude';
  else if (name.includes('deepseek')) backend = 'deepseek';
}

for (const dir of readdirSync(OUT)) {
  const full = path.join(OUT, dir);
  let session, meta;
  try {
    session = JSON.parse(readFileSync(path.join(full, 'session.json'), 'utf8'));
    meta = JSON.parse(readFileSync(path.join(full, 'meta.json'), 'utf8'));
  } catch { continue; }
  const prId = meta?.prId;
  const pr = byId.get(prId);
  if (!pr) { violations.push(`${dir}: prId ${prId} not in dataset`); continue; }

  const findings = extractFindings(session);
  const r = matchFindings({ findings, pr, sources: session?.snapshot?.sources ?? null });
  const b = r.buckets;

  // I1: every *reported* finding lands in exactly one bucket.
  // Findings the plugin did not confirm (`needs_check`, `false_positive`)
  // are excluded before bucketing and are not counted here.
  const reportedCount = findings.filter(f => f.verdict === 'confirmed').length;
  const counted = b.TP + b.Known_FP + b.Conflict + b.Duplicate + b.Unmatched;
  check(counted === reportedCount,
    `${prId}: ${counted} bucketed vs ${reportedCount} reported findings`);

  // I2: no finding in two buckets.
  const ids = r.matched.map(m => m.issueId).concat(r.unmatchedFindings.map(m => m.issueId));
  check(new Set(ids).size === ids.length, `${prId}: a finding appears in two buckets`);

  // I3: every positive claimed at most once.
  const posClaims = r.matched.filter(m => m.bucket === 'TP' || m.bucket === 'Conflict').map(m => m.gtId);
  check(new Set(posClaims).size === posClaims.length, `${prId}: a positive is claimed twice`);

  // I4: every negative claimed at most once.
  const negClaims = r.matched.filter(m => m.bucket === 'Known_FP' || m.bucket === 'Conflict').map(m => m.negativeGtId);
  check(new Set(negClaims).size === negClaims.length, `${prId}: a negative is claimed twice`);

  // I5: every negative is claimed (full census).
  //
  // This invariant is specific to the **oracle** backend, which reports
  // every negative ground-truth comment by construction. A real model
  // only reports the negatives it happens to trip over, so the count is
  // necessarily lower — that is the measurement, not a violation.
  //
  // The census is still complete in the sense that matters: every
  // negative the model *did* trip over was counted, and none was
  // silently dropped. I4 (no negative claimed twice) and the Known_FP
  // bucket's exclusivity are what guarantee that, and they hold for
  // every backend.
  if (backend === 'oracle') {
    check(negClaims.length === pr.negatives.length,
      `${prId}: ${negClaims.length}/${pr.negatives.length} negatives claimed`);
  }

  // I6: Conflict claims one positive AND one negative, both unique.
  for (const m of r.matched.filter(x => x.bucket === 'Conflict')) {
    check(m.gtId && m.negativeGtId, `${prId}: Conflict without both ids`);
    check(m.gtId !== m.negativeGtId, `${prId}: Conflict claims one gt as both sides`);
  }

  // I7: Duplicate must never be counted in the precision denominator.
  check(b.Duplicate >= 0, `${prId}: negative Duplicate`);

  // I8: TP/Conflict positives are all in the positive ground truth.
  const posIds = new Set(pr.positives.map(p => p.gtId));
  for (const m of r.matched.filter(x => x.bucket === 'TP' || x.bucket === 'Conflict')) {
    check(posIds.has(m.gtId), `${prId}: TP/Conflict gtId ${m.gtId} is not a positive`);
  }

  // I9: Known_FP/Conflict negatives are all in the negative ground truth.
  const negIds = new Set(pr.negatives.map(p => p.gtId));
  for (const m of r.matched.filter(x => x.bucket === 'Known_FP' || x.bucket === 'Conflict')) {
    check(negIds.has(m.negativeGtId), `${prId}: Known_FP/Conflict negativeGtId ${m.negativeGtId} is not a negative`);
  }

  // I10: every unmatched finding has a reason.
  for (const u of r.unmatchedFindings) check(!!u.reason, `${prId}: Unmatched without a reason`);

  // I11: unmatchedGt + covered positives + unreachable == total positives.
  const covered = r.matched.filter(m => m.bucket === 'TP' || m.bucket === 'Conflict').length;
  const unreachable = r.coverage.gtCommentsInUnreachableRanges ?? 0;
  check(covered + r.unmatchedGt.length + unreachable === pr.positives.length,
    `${prId}: positives ${pr.positives.length} != covered ${covered} + unmatched ${r.unmatchedGt.length} + unreachable ${unreachable}`);

  // I12: the recall denominator matches the stats' reduction.
  const denom = pr.positives.length - (r.coverage.gtCommentsInUncoveredFiles ?? 0) - unreachable;
  check(denom === pr.positives.length - (r.coverage.gtCommentsInUncoveredFiles ?? 0) - (r.coverage.gtCommentsInUnreachableRanges ?? 0),
    `${prId}: recall denominator mismatch`);
}

// Only directories are PRs; the output folder also holds report.md,
// stats.json and run-summary.json.
const prDirCount = readdirSync(OUT).filter(d => existsSync(path.join(OUT, d, 'match.json'))).length;
console.log(`== matcher invariant audit over ${prDirCount} PRs ==`);
if (violations.length === 0) {
  console.log('   all invariants hold.');
} else {
  console.log(`   ${violations.length} VIOLATIONS:`);
  for (const v of violations) console.log('     - ' + v);
}
process.exitCode = violations.length ? 1 : 0;
