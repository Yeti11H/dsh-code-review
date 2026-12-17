#!/usr/bin/env node
/**
 * Ground-truth distribution statistics over the whole dataset.
 *
 * ```
 * node eval/dataset-stats.mjs
 * ```
 *
 * Everything printed here is computed from `eval/dataset/aacr.jsonl`, which
 * is the normalised merge of the two official AACR-Bench releases. No number
 * in this file is written by hand.
 *
 * The statistics that matter for the evaluation design are:
 *
 * - **language** — the corpus is spread over ten languages, so a metric
 *   computed over the whole corpus hides which languages the plugin handles.
 * - **file type / extension** — the plugin's source policy excludes some
 *   kinds of files, and the ground truth's own distribution tells us how
 *   much of the corpus is affected.
 * - **change size** — the plugin's `maxChangedLines` limit (500) and the
 *   benchmark's `change_line_count` are both compared against it.
 * - **context level** — the benchmark labels each comment `Diff Level` or
 *   `File Level`. A `File Level` comment is about the file as a whole, not
 *   about the changed lines, so position matching is a weaker instrument
 *   for it. This is the single most important column for interpreting the
 *   headline recall.
 * - **category** — the four categories, and how the negative samples are
 *   distributed over them.
 * - **data quality** — the four irregularities the matcher normalises.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeRange } from './lib/match.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The file extension of a path, or '(none)'. */
function extension(file) {
  const base = path.posix.basename(file);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '(none)';
  return base.slice(dot + 1).toLowerCase();
}

/** A coarse file-type bucket, for the report. */
function fileType(file) {
  const ext = extension(file);
  if (ext === '(none)') return 'no extension';
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte'].includes(ext)) return 'javascript/typescript';
  if (['py'].includes(ext)) return 'python';
  if (['go'].includes(ext)) return 'go';
  if (['rs'].includes(ext)) return 'rust';
  if (['java', 'kt', 'scala'].includes(ext)) return 'jvm';
  if (['cs'].includes(ext)) return 'c#';
  if (['php'].includes(ext)) return 'php';
  if (['rb'].includes(ext)) return 'ruby';
  if (['c', 'cc', 'cpp', 'h', 'hpp'].includes(ext)) return 'c/c++';
  if (['md', 'markdown', 'txt'].includes(ext)) return 'documentation';
  if (['json', 'yml', 'yaml', 'toml', 'xml'].includes(ext)) return 'configuration';
  return 'other';
}

function counter(values) {
  const map = new Map();
  for (const v of values) map.set(v, (map.get(v) ?? 0) + 1);
  return [...map.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
}

function printTable(title, rows, { total, note } = {}) {
  console.log(`\n## ${title}`);
  console.log(`   ${rows.length} distinct values`);
  for (const [value, count] of rows) {
    const pct = total ? ` (${(count / total * 100).toFixed(1)}%)` : '';
    console.log(`   ${String(value).padEnd(34)} ${String(count).padStart(6)}${pct}`);
  }
  if (note) console.log(`   note: ${note}`);
}

async function main() {
  const prs = (await readFile(path.join(here, 'dataset', 'aacr.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

  const all = [];
  for (const pr of prs) {
    for (const kind of ['positives', 'negatives']) {
      for (const c of pr[kind] ?? []) all.push({ pr, kind, c });
    }
  }

  console.log('== AACR-Bench ground truth ==');
  console.log(`   PRs in the normalised dataset: ${prs.length}`);
  console.log(`   ground-truth comments       : ${all.length}`);
  console.log(`     positives                 : ${all.filter(x => x.kind === 'positives').length}`);
  console.log(`     negatives                 : ${all.filter(x => x.kind === 'negatives').length}`);

  // ---- PR-level distribution -------------------------------------------
  printTable('PRs by language', counter(prs.map(p => p.language)), { total: prs.length });
  printTable('PRs by repository', counter(prs.map(p => p.repo)), { total: prs.length });
  printTable('PRs by benchmark subset', counter(prs.map(p => p.subset ?? '(none)')), { total: prs.length });
  printTable('PRs by PR category', counter(prs.map(p => p.prCategory ?? '(none)')), { total: prs.length });

  // ---- comment-level distribution --------------------------------------
  printTable('comments by category', counter(all.map(x => x.c.category)), { total: all.length });
  printTable('comments by context level', counter(all.map(x => x.c.contextLevel ?? '(none)')), { total: all.length });
  printTable('comments by origin', counter(all.map(x => x.c.origin ?? '(none)')), { total: all.length });
  printTable('comments by file type', counter(all.map(x => fileType(x.c.path))), { total: all.length });
  printTable('comments by extension (top 20)', counter(all.map(x => extension(x.c.path))).slice(0, 20), { total: all.length });

  // ---- context level x kind --------------------------------------------
  console.log('\n## context level x kind');
  const cross = new Map();
  for (const x of all) {
    const key = `${x.kind}`;
    const inner = cross.get(key) ?? new Map();
    inner.set(x.c.contextLevel ?? '(none)', (inner.get(x.c.contextLevel ?? '(none)') ?? 0) + 1);
    cross.set(key, inner);
  }
  for (const [kind, inner] of cross) {
    console.log(`   ${kind}: ${[...inner.entries()].map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }

  // ---- unreachable by position ------------------------------------------
  // `File Level` and `Repo Level` comments are not written against changed
  // lines, so a line-anchored tool cannot hit them in principle. The share
  // depends on the denominator, and the two denominators in use give
  // different numbers -- so print both, each with its denominator spelled
  // out, rather than leaving a single figure to be quoted out of context.
  const LEVELS = ['Diff Level', 'File Level', 'Repo Level'];
  const levelCounts = kind => {
    const inner = cross.get(kind) ?? new Map();
    return LEVELS.map(l => inner.get(l) ?? 0);
  };
  const pct = (part, whole) => (whole === 0 ? 0 : (part / whole) * 100);
  console.log('\n## unreachable by position (File Level + Repo Level)');
  const rows = [
    ['all annotations', levelCounts('positives').map((v, i) => v), levelCounts('negatives').map((v, i) => v)],
  ];
  for (const [label, pos, neg] of rows) {
    const allL = pos.map((v, i) => v + neg[i]);
    const allTotal = allL.reduce((a, b) => a + b, 0);
    const posTotal = pos.reduce((a, b) => a + b, 0);
    console.log(`   ${label}, positives only (n=${posTotal}):`
      + ` Diff=${pos[0]} (${pct(pos[0], posTotal).toFixed(1)}%)`
      + ` File=${pos[1]} (${pct(pos[1], posTotal).toFixed(1)}%)`
      + ` Repo=${pos[2]} (${pct(pos[2], posTotal).toFixed(1)}%)`
      + ` | unreachable=${pct(pos[1] + pos[2], posTotal).toFixed(1)}%`);
    console.log(`   ${label}, positives + negatives (n=${allTotal}):`
      + ` Diff=${allL[0]} (${pct(allL[0], allTotal).toFixed(1)}%)`
      + ` File=${allL[1]} (${pct(allL[1], allTotal).toFixed(1)}%)`
      + ` Repo=${allL[2]} (${pct(allL[2], allTotal).toFixed(1)}%)`
      + ` | unreachable=${pct(allL[1] + allL[2], allTotal).toFixed(1)}%`);
  }

  // The evaluated split, on the same two denominators, so the "corpus vs my
  // batch" comparison can be made like-for-like instead of mixing them.
  const split = JSON.parse(await readFile(path.join(here, 'dataset', 'split.json'), 'utf8'));
  const devIds = new Set((split.dev ?? []).map(d => d.prId ?? d));
  const devPos = [0, 0, 0];
  const devNeg = [0, 0, 0];
  for (const pr of prs) {
    if (!devIds.has(pr.prId)) continue;
    for (const c of pr.positives ?? []) devPos[LEVELS.indexOf(c.contextLevel)]++;
    for (const c of pr.negatives ?? []) devNeg[LEVELS.indexOf(c.contextLevel)]++;
  }
  const devPosTotal = devPos.reduce((a, b) => a + b, 0);
  const devAllTotal = devPosTotal + devNeg.reduce((a, b) => a + b, 0);
  console.log(`   dev split (${devIds.size} PRs), positives only (n=${devPosTotal}):`
    + ` Diff=${devPos[0]} (${pct(devPos[0], devPosTotal).toFixed(1)}%)`
    + ` File=${devPos[1]} (${pct(devPos[1], devPosTotal).toFixed(1)}%)`
    + ` Repo=${devPos[2]} (${pct(devPos[2], devPosTotal).toFixed(1)}%)`
    + ` | unreachable=${pct(devPos[1] + devPos[2], devPosTotal).toFixed(1)}%`);
  console.log(`   dev split (${devIds.size} PRs), positives + negatives (n=${devAllTotal}):`
    + ` | unreachable=${pct(devNeg[1] + devNeg[2] + devPos[1] + devPos[2], devAllTotal).toFixed(1)}%`);

  // ---- change size ------------------------------------------------------
  const clc = prs.map(p => p.changeLineCount).filter(n => typeof n === 'number').sort((a, b) => a - b);
  const quantile = q => clc[Math.min(clc.length - 1, Math.floor(q * clc.length))];
  console.log('\n## PR change size (dataset `change_line_count`)');
  console.log(`   PRs with a value: ${clc.length}`);
  console.log(`   min=${clc[0]}  p25=${quantile(0.25)}  median=${quantile(0.5)}  p75=${quantile(0.75)}  p95=${quantile(0.95)}  max=${clc.at(-1)}`);
  console.log(`   over the plugin's maxChangedLines (500): ${clc.filter(n => n > 500).length}`);
  const spread = [0, 50, 100, 200, 500, 1000].map(limit => [`<=${limit}`, clc.filter(n => n <= limit).length]);
  for (const [label, count] of spread) console.log(`   ${label.padEnd(8)} ${String(count).padStart(4)} (${(count / clc.length * 100).toFixed(1)}%)`);

  // ---- data quality -----------------------------------------------------
  console.log('\n## data quality');

  const inverted = all.filter(x => {
    const f = Number(x.c.fromLine); const t = Number(x.c.toLine);
    return Number.isFinite(f) && Number.isFinite(t) && f > t;
  });
  console.log(`   inverted line ranges (from > to)     : ${inverted.length}`);
  for (const x of inverted) console.log(`     ${x.pr.prId} ${x.c.path}:${x.c.fromLine}-${x.c.toLine}`);

  const missingRange = all.filter(x => !normalizeRange(x.c.fromLine, x.c.toLine));
  console.log(`   comments without a usable line range : ${missingRange.length}`);

  // Same-location positive/negative pairs.
  const locKey = (c) => `${c.path}:${Math.min(c.fromLine, c.toLine)}-${Math.max(c.fromLine, c.toLine)}`;
  const posLocs = new Map();
  for (const x of all.filter(x => x.kind === 'positives')) {
    const k = locKey(x.c);
    posLocs.set(k, (posLocs.get(k) ?? 0) + 1);
  }
  const negLocs = new Set(all.filter(x => x.kind === 'negatives').map(x => locKey(x.c)));
  const conflictLocs = [...posLocs.keys()].filter(k => negLocs.has(k));
  console.log(`   locations holding a positive AND a negative : ${conflictLocs.length}`);

  const sharedPosLocs = [...posLocs.entries()].filter(([, n]) => n > 1);
  const sharedPosComments = sharedPosLocs.reduce((s, [, n]) => s + n, 0);
  console.log(`   locations holding more than one positive    : ${sharedPosLocs.length} (${sharedPosComments} comments)`);
  console.log(`   ... ground truth is NOT deduplicated by location: each comment is its own recall unit.`);

  // The conflict count above ignores the category. A positive and a
  // negative only *collide* for the matcher when the plugin's category can
  // map onto the ground truth's category, so the category-aware count is
  // the one that decides how many `Conflict` buckets can appear.
  const catLocKey = (c) => `${locKey(c)}|${c.category}`;
  const posCatLocs = new Set(all.filter(x => x.kind === 'positives').map(x => catLocKey(x.c)));
  const negCatLocs = new Set(all.filter(x => x.kind === 'negatives').map(x => catLocKey(x.c)));
  const conflictCatLocs = [...posCatLocs].filter(k => negCatLocs.has(k));
  console.log(`   locations holding a positive AND a negative, same category : ${conflictCatLocs.length}`);

  // Duplicate annotations: several ground-truth comments of the *same sign*
  // at the same path + range + category. Each is its own recall unit, but
  // the plugin reports one issue per location, so at most one of them can
  // be hit.
  //
  // Positives and negatives are counted separately: a positive and a
  // negative at one place is a *contradiction* (see the conflict count
  // above), not a duplicated annotation.
  const dupGroups = new Map();
  for (const x of all) {
    const k = `${x.kind}|${x.c.path}:${Math.min(x.c.fromLine, x.c.toLine)}-${Math.max(x.c.fromLine, x.c.toLine)}|${x.c.category}`;
    if (!dupGroups.has(k)) dupGroups.set(k, []);
    dupGroups.get(k).push(x);
  }
  const dupSizes = [...dupGroups.values()].filter(g => g.length > 1);
  const dupRedundant = dupSizes.reduce((s, g) => s + g.length - 1, 0);
  const dupVerbatim = dupSizes.filter(g => new Set(g.map(x => String(x.c.note ?? '').replace(/\s+/g, ' ').trim())).size === 1);
  const dupPosGroups = dupSizes.filter(g => g[0].kind === 'positives');
  const dupNegGroups = dupSizes.filter(g => g[0].kind === 'negatives');
  console.log(`   locations holding several comments of the same sign     : ${dupSizes.length}`);
  console.log(`     of which positives                                  : ${dupPosGroups.length}`);
  console.log(`     of which negatives                                  : ${dupNegGroups.length}`);
  console.log(`     redundant comments beyond the first                 : ${dupRedundant}`);
  console.log(`     of which the notes are word-for-word identical      : ${dupVerbatim.length}`);
  console.log(`   ... the plugin reports one issue per location, so at most one comment per`);
  console.log(`       group can be matched. This lowers Recall by an amount the plugin`);
  console.log(`       does not control, so it is reported as a known limitation.`);

  // `gtId` must be unique: two comments with the same id make the second
  // one permanently unreachable.
  const gtIds = all.map(x => x.c.gtId);
  const gtIdDupes = gtIds.length - new Set(gtIds).size;
  console.log(`   duplicate gtId values                                   : ${gtIdDupes}`);

  const prsNoPos = prs.filter(p => !(p.positives ?? []).length);
  console.log(`   PRs with no positive ground truth          : ${prsNoPos.length}`);
  for (const p of prsNoPos) console.log(`     ${p.prId}`);

  const negOnly = prs.filter(p => (p.negatives ?? []).length && !(p.positives ?? []).length);
  console.log(`   PRs with negatives only                    : ${negOnly.length}`);

  // ---- notes ------------------------------------------------------------
  console.log('\n## `note` and `is_ai_comment` semantics');
  console.log('   `note` is the free-text body of the review comment that the');
  console.log('   benchmark\'s pipeline collected. It is the human-readable content of');
  console.log('   the comment, not a label: it names the identifier at fault, states the');
  console.log('   trigger, and often suggests a fix. It is used here only to explain a');
  console.log('   match to a reader; the matching itself is purely positional.');
  console.log('   `is_ai_comment` marks whether the comment was produced by a model');
  console.log('   rather than by a human reviewer.');
  const ai = counter(all.map(x => (x.c.isAiComment === true ? 'true' : x.c.isAiComment === false ? 'false' : '(absent)')));
  printTable('comments by is_ai_comment', ai, { total: all.length });

  console.log('\n== written to stdout only; no file is produced ==');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
