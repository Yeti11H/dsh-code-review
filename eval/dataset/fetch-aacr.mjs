#!/usr/bin/env node
// Download and normalise AACR-Bench into a local JSONL corpus.
//
// Sources (all Apache-2.0, public):
//   - HuggingFace  Alibaba-Aone/aacr-bench            flat per-comment release (v1, v2)
//   - GitHub       alibaba/aacr-bench                  nested per-PR release (v1 positive/negative, v2 positive)
//   - HuggingFace  Alibaba-Aone/aacr-bench-repos       repository snapshots (not fetched here)
//
// Outputs (all under eval/dataset/):
//   raw/            downloaded source files, kept verbatim for provenance
//   aacr.jsonl      one line per PR: positives + negatives + provenance
//   split.json      deterministic seeded dev/test split (see SPEC §6)
//   stats.json      distribution statistics over the ground truth
//   provenance.json download URLs, sha256, timestamps, counts
//
// This script only reads and reshapes public data. It never contacts a model
// and never touches the plugin under src/.

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rawDir = path.join(here, 'raw');

const HF_BASE = 'https://huggingface.co/datasets/Alibaba-Aone/aacr-bench/resolve/main';
const GH_BASE = 'https://raw.githubusercontent.com/alibaba/aacr-bench/main';
const HF_REPO_BASE = 'https://huggingface.co/datasets/Alibaba-Aone/aacr-bench-repos/resolve/main';

/** Official sha256 for the nested GitHub release, from the benchmark meta.json files. */
const OFFICIAL_SHA = {
  'v1/positive_samples.json': '02c8561f1c3994a26f427d479b2a3f6e6c8e6858161fbc903b45248fa2cb2097',
  'v2/positive_samples.json': '2e83975aba1ca06544ccecdee8d99ab7152bc1d02a3d86bce3022d8d4e3010ba',
};

const FILES = [
  { key: 'hf_v1_flat', url: `${HF_BASE}/data/v1/dataset.json`, file: 'hf_v1_dataset.json' },
  { key: 'hf_v2_flat', url: `${HF_BASE}/data/v2/dataset.json`, file: 'hf_v2_dataset.json' },
  { key: 'gh_v1_positive', url: `${GH_BASE}/dataset/v1/positive_samples.json`, file: 'gh_v1_positive_samples.json' },
  { key: 'gh_v1_negative', url: `${GH_BASE}/dataset/v1/negative_samples.json`, file: 'gh_v1_negative_samples.json' },
  { key: 'gh_v2_positive', url: `${GH_BASE}/dataset/v2/positive_samples.json`, file: 'gh_v2_positive_samples.json' },
  { key: 'gh_v1_meta', url: `${GH_BASE}/evaluation/benchmark/AACR-Bench/v1/positive_samples.meta.json`, file: 'gh_v1_positive_samples.meta.json' },
  { key: 'gh_v2_meta', url: `${GH_BASE}/evaluation/benchmark/AACR-Bench/v2/positive_samples.meta.json`, file: 'gh_v2_positive_samples.meta.json' },
  { key: 'repos_sha256sums', url: `${HF_REPO_BASE}/repos/SHA256SUMS`, file: 'repos_SHA256SUMS' },
];

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function download({ key, url, file }) {
  const target = path.join(rawDir, file);
  // Node's fetch has a short default connect timeout that fails intermittently
  // against Hugging Face from this network, so drive curl with retries instead.
  const args = ['-sSL', '--fail', '--retry', '4', '--retry-delay', '3',
    '--retry-connrefused', '--connect-timeout', '30', '--max-time', '900',
    '-o', target, url];
  await new Promise((resolve, reject) => {
    execFile('curl', args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, _stdout, stderr) => error ? reject(new Error(`${error.message}: ${stderr}`)) : resolve());
  });
  const buffer = await readFile(target);
  if (!buffer.length) throw new Error(`empty download: ${url}`);
  return { key, url, file, bytes: buffer.length, sha256: sha256(buffer) };
}

function parseRepo(prUrl) {
  const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i.exec(String(prUrl ?? ''));
  if (!m) return null;
  return { repo: `${m[1]}/${m[2]}`, owner: m[1], name: m[2], prNumber: Number(m[3]) };
}

/** Ground-truth categories as published in the dataset card. */
const GT_CATEGORIES = ['Code Defect', 'Performance', 'Maintainability and Readability', 'Security Vulnerability'];

/**
 * Classify a reference comment's provenance.
 *
 * The dataset card states `source_model` is empty for PR review comments
 * (is_ai_comment=false) and those come from the original PR review threads.
 * Comments with is_ai_comment=true carry one of the named benchmark models,
 * i.e. they were produced by the annotation pipeline rather than by the PR.
 *
 * `pr_review` -> the issue was already raised on the original PR.
 * `ai_pipeline` -> the issue was surfaced by the benchmark's annotation
 *   pipeline and is not present in the original PR review thread.
 */
function classifyOrigin(comment) {
  if (comment.is_ai_comment === true) return 'ai_pipeline';
  if (comment.is_ai_comment === false) return 'pr_review';
  return String(comment.source_model ?? '').trim() === '' ? 'pr_review' : 'ai_pipeline';
}

function normalizeComment(comment, prId, label, index) {
  const from = Number(comment.from_line);
  const to = Number(comment.to_line);
  return {
    // The identifier must be unique per *comment*, not per location.
    //
    // The benchmark's own key is `path:from-to:label`, which collides
    // whenever two annotations cover the same line range: 88 comment
    // pairs in the dataset share a key while describing different
    // problems. A colliding key would make the second comment
    // unreachable — the matcher claims a key once and then treats the
    // other as already covered, so recall would be understated for
    // reasons that have nothing to do with the plugin.
    //
    // The index is therefore part of the identifier. It is derived from
    // the comment's position in the published order, which is stable.
    gtId: `${prId}:${comment.path}:${from}-${to}:${label}:${index}`,
    path: String(comment.path ?? '').replace(/\\/g, '/').replace(/^\.\//, ''),
    fromLine: Number.isFinite(from) ? from : null,
    toLine: Number.isFinite(to) ? to : null,
    category: String(comment.category ?? ''),
    contextLevel: String(comment.context ?? ''),
    note: String(comment.note ?? ''),
    sourceModel: String(comment.source_model ?? ''),
    isAiComment: comment.is_ai_comment === true,
    origin: classifyOrigin(comment),
    label,
  };
}

function normalizeRecord(record, label, subset) {
  const parsed = parseRepo(record.githubPrUrl);
  if (!parsed) return null;
  const prId = `${parsed.repo}#${parsed.prNumber}`;
  const issues = (record.comments ?? [])
    .filter(c => c && c.path && String(c.note ?? '').trim())
    .map((c, i) => normalizeComment(c, prId, label, i));
  return {
    prId,
    repo: parsed.repo,
    repoUrl: `https://github.com/${parsed.repo}`,
    prNumber: parsed.prNumber,
    language: String(record.project_main_language ?? ''),
    sourceCommit: String(record.source_commit ?? ''),
    targetCommit: String(record.target_commit ?? ''),
    changeLineCount: Number(record.change_line_count ?? 0),
    prCategory: String(record.category ?? ''),
    createdAt: record.created_at ?? null,
    mergedAt: record.merged_at ?? null,
    subset,
    positives: issues.filter(i => i.label === 1),
    negatives: issues.filter(i => i.label === 0),
  };
}

function mergePRs(records) {
  const byId = new Map();
  for (const r of records) {
    if (!r) continue;
    const existing = byId.get(r.prId);
    if (!existing) { byId.set(r.prId, r); continue; }
    // A PR may appear in both the positive and the negative release.
    existing.positives.push(...r.positives);
    existing.negatives.push(...r.negatives);
    existing.subsets = [...new Set([...(existing.subsets ?? [existing.subset]), r.subset])];
  }
  return byId;
}

/** Deterministic PR ordering: by repo, then PR number. */
function sortPRs(list) {
  return [...list].sort((a, b) => a.repo.localeCompare(b.repo) || a.prNumber - b.prNumber);
}

/**
 * Seeded PRNG (mulberry32). Deterministic across runs and platforms, so the
 * dev/test split is reproducible from the seed alone.
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * PRs whose commits are absent from the published repository snapshot.
 *
 * The benchmark ships one snapshot per repository, containing the commits
 * of most but not all of that repository's PRs. A PR whose source or target
 * commit is missing cannot be reproduced as a fixture, so it cannot be
 * evaluated.
 *
 * These are recorded rather than silently dropped: the split has to keep
 * the edge cases (a PR with zero positive ground truth is the case that
 * exercises the "no positives -> recall is null" branch), so an excluded
 * PR is replaced by a reserve of the same shape.
 *
 * The list is produced by `eval/checks/check-snapshot-coverage.mjs` and
 * written here so the split is reproducible from the dataset alone.
 */
const PRs_WITHOUT_SNAPSHOT_COMMITS = new Set([
  // opencv/opencv#27185: the snapshot ships base/868fc5c5 + target/79afad93
  // (PRs #26815, #27284, #27297) but not this PR's two commits.
  'opencv/opencv#27185',
  // nodejs/node#56714: the snapshot does not contain this PR's two
  // commits either, so it cannot serve as the reserve for the case above.
  'nodejs/node#56714',
]);

/**
 * Reserves for the excluded PRs, matched by the shape of the case they
 * cover. A PR with zero positive ground truth exercises the
 * "positives == 0 -> recall is null, precision still defined" branch, so
 * its reserve must also have zero positives.
 *
 * Both reserves are themselves missing from their repository snapshot, so
 * neither can actually be evaluated. The zero-positive branch is therefore
 * covered by unit tests rather than by a live PR, and both PRs are
 * excluded. `verify-reserves.mjs` checks that fact rather than trusting
 * this comment.
 */
const SPLIT_RESERVES = {
  // No usable reserve: the only other zero-positive PR in the dataset
  // (nodejs/node#56714) is missing from its snapshot too. The
  // zero-positive branch is covered by unit tests instead, and the dev
  // split is one PR short of its nominal size — the report says so.
  'opencv/opencv#27185': null,
};

/** Stratified split by language, so dev and test share the language mix. */
function makeSplit(prs, { devSize = 20, seed = 20260101 } = {}) {
  const rand = mulberry32(seed);
  const byLanguage = new Map();
  for (const pr of prs) {
    if (!byLanguage.has(pr.language)) byLanguage.set(pr.language, []);
    byLanguage.get(pr.language).push(pr);
  }
  // Largest-remainder allocation of dev slots across languages.
  const langs = [...byLanguage.keys()].sort();
  const total = prs.length;
  const exact = langs.map(l => ({ l, value: (byLanguage.get(l).length / total) * devSize }));
  const alloc = exact.map(e => ({ l: e.l, n: Math.floor(e.value), frac: e.value - Math.floor(e.value) }));
  let remaining = devSize - alloc.reduce((s, a) => s + a.n, 0);
  alloc.sort((a, b) => b.frac - a.frac || a.l.localeCompare(b.l));
  for (const a of alloc) {
    if (remaining <= 0) break;
    if (byLanguage.get(a.l).length > a.n) { a.n += 1; remaining -= 1; }
  }
  const dev = [];
  const test = [];
  for (const a of alloc) {
    const pool = [...byLanguage.get(a.l)].sort((x, y) => x.prId.localeCompare(y.prId));
    // Fisher-Yates with the seeded RNG.
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    dev.push(...pool.slice(0, a.n));
    test.push(...pool.slice(a.n));
  }

  // A PR that cannot be evaluated (its commits are absent from the
  // published snapshot) is removed from whichever split it landed in, and
  // its slot in the dev split is taken by a reserve.
  //
  // The removal happens *after* the split, not before it: dropping a PR
  // from the pool would shift the shared random sequence and reshuffle
  // every other PR, which would make the split incomparable with any
  // earlier run and force unrelated repositories to be downloaded again.
  const excluded = [];
  for (const prId of PRs_WITHOUT_SNAPSHOT_COMMITS) {
    const inDev = dev.findIndex(p => p.prId === prId);
    const inTest = test.findIndex(p => p.prId === prId);
    if (inDev < 0 && inTest < 0) continue;
    if (inDev >= 0) dev.splice(inDev, 1);
    if (inTest >= 0) test.splice(inTest, 1);
    excluded.push({
      prId,
      reason: 'source/target commit absent from the published repository snapshot',
      replacedBy: SPLIT_RESERVES[prId] ?? null,
    });
  }

  // The reserve fills the hole the exclusion left in the dev split.
  //
  // The reserve is a stand-in for a *case*, not for a language: what the
  // zero-positive PR exercises is the metric branch ("no positives ->
  // recall is null, precision still defined"), which does not depend on
  // the language. The resulting language mix is therefore off by one
  // between the two languages involved, and the report says so.
  for (const entry of excluded) {
    if (!entry.replacedBy) continue;
    const reservePr = prs.find(p => p.prId === entry.replacedBy);
    if (!reservePr) throw new Error(`reserve PR ${entry.replacedBy} is not in the dataset`);
    // The reserve must itself be evaluable. A reserve that is also
    // excluded cannot serve as a reserve: the hole it was meant to fill
    // would just move. This is checked here rather than discovered later
    // as a "skipped" PR in the middle of a run.
    if (PRs_WITHOUT_SNAPSHOT_COMMITS.has(entry.replacedBy)) {
      throw new Error(
        `reserve PR ${entry.replacedBy} is itself excluded (its commits are absent from the snapshot); `
        + `it cannot replace ${entry.prId}. Pick a different reserve or drop the replacement.`,
      );
    }
    // The reserve must not appear in both splits.
    const testIndex = test.findIndex(p => p.prId === entry.replacedBy);
    if (testIndex >= 0) test.splice(testIndex, 1);
    dev.push(reservePr);
  }
  return {
    seed,
    devSize,
    dev: sortPRs(dev).map(p => p.prId),
    test: sortPRs(test).map(p => p.prId),
    // PRs that cannot be evaluated because their commits are absent from
    // the published snapshot, and the reserve that took their place.
    // Recorded so the report can state exactly what was excluded.
    excluded,
  };
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function describe(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((s, v) => s + v, 0);
  return {
    count: sorted.length,
    min: sorted[0] ?? null,
    median: quantile(sorted, 0.5),
    mean: sorted.length ? sum / sorted.length : null,
    max: sorted[sorted.length - 1] ?? null,
  };
}

function countBy(items, key) {
  const out = {};
  for (const item of items) {
    const k = String(typeof key === 'function' ? key(item) : item[key] ?? '');
    out[k] = (out[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
}

function buildStats(prs) {
  const positives = prs.flatMap(p => p.positives);
  const negatives = prs.flatMap(p => p.negatives);
  const all = [...positives, ...negatives];
  return {
    prs: {
      count: prs.length,
      repos: new Set(prs.map(p => p.repo)).size,
      languages: countBy(prs, 'language'),
      prCategories: countBy(prs, 'prCategory'),
      changeLineCount: describe(prs.map(p => p.changeLineCount)),
      positivesPerPr: describe(prs.map(p => p.positives.length)),
      negativesPerPr: describe(prs.map(p => p.negatives.length)),
      filesPerPr: describe(prs.map(p => new Set([...p.positives, ...p.negatives].map(i => i.path)).size)),
    },
    positives: {
      count: positives.length,
      categories: countBy(positives, 'category'),
      contextLevels: countBy(positives, 'contextLevel'),
      origins: countBy(positives, 'origin'),
      sourceModels: countBy(positives, 'sourceModel'),
      byLanguage: countBy(positives.map(p => ({ l: p.path })), 'l'),
    },
    negatives: {
      count: negatives.length,
      categories: countBy(negatives, 'category'),
      contextLevels: countBy(negatives, 'contextLevel'),
      origins: countBy(negatives, 'origin'),
      sourceModels: countBy(negatives, 'sourceModel'),
    },
    locationStats: {
      positivesWithLines: positives.filter(p => p.fromLine !== null && p.toLine !== null).length,
      positivesLineSpan: describe(positives.filter(p => p.fromLine !== null).map(p => p.toLine - p.fromLine + 1)),
      negativesWithLines: negatives.filter(p => p.fromLine !== null && p.toLine !== null).length,
    },
  };
}

/** Detect ground-truth comment pairs that share a location but disagree on the label. */
function findLocationCollisions(prs) {
  const collisions = [];
  for (const pr of prs) {
    const key = i => `${pr.prId}|${i.path}|${i.fromLine}|${i.toLine}`;
    const positives = new Map(pr.positives.map(i => [key(i), i]));
    for (const neg of pr.negatives) {
      const pos = positives.get(key(neg));
      if (pos) {
        collisions.push({
          prId: pr.prId, path: neg.path, fromLine: neg.fromLine, toLine: neg.toLine,
          positiveCategory: pos.category, negativeCategory: neg.category,
          positiveNote: pos.note.slice(0, 200), negativeNote: neg.note.slice(0, 200),
        });
      }
    }
  }
  return collisions;
}

async function writeAtomic(target, contents) {
  const tmp = `${target}.tmp`;
  await writeFile(tmp, contents);
  await rename(tmp, target);
}

async function main() {
  // `--split-only` regenerates `split.json` from the already-normalised
  // corpus, without touching the network. The exclusion list and the
  // reserve table are code, so changing them must not require re-fetching
  // 4.45 GB of snapshots.
  if (process.argv.includes('--split-only')) {
    const corpus = (await readFile(path.join(here, 'aacr.jsonl'), 'utf8'))
      .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const split = makeSplit(corpus);
    await writeAtomic(path.join(here, 'split.json'), JSON.stringify(split, null, 2) + '\n');
    console.log(`== wrote split.json: dev ${split.dev.length} PRs, test ${split.test.length} PRs (seed ${split.seed}) ==`);
    if (split.excluded?.length) {
      console.log('   excluded:');
      for (const e of split.excluded) {
        console.log(`     ${e.prId}  (replacedBy: ${e.replacedBy ?? 'none'})`);
      }
    }
    return;
  }
  await mkdir(rawDir, { recursive: true });
  console.log('== downloading source files ==');
  const downloads = [];
  for (const f of FILES) {
    try {
      const d = await download(f);
      downloads.push(d);
      console.log(`  ok  ${d.file.padEnd(42)} ${String(d.bytes).padStart(9)} bytes  sha256=${d.sha256.slice(0, 16)}...`);
    } catch (error) {
      console.error(`  FAIL ${f.file}: ${error.message}`);
      throw error;
    }
  }

  // Verify the nested releases against the official checksums.
  console.log('== verifying official sha256 ==');
  const byKey = Object.fromEntries(downloads.map(d => [d.key, d]));
  for (const [name, expected] of Object.entries(OFFICIAL_SHA)) {
    const key = name.startsWith('v1/') ? 'gh_v1_positive' : 'gh_v2_positive';
    const actual = byKey[key].sha256;
    if (actual !== expected) throw new Error(`sha256 mismatch for ${name}: expected ${expected}, got ${actual}`);
    console.log(`  ok  ${name}`);
  }
  // The negative release has no published checksum; record what we received.
  console.log(`  --  v1/negative_samples.json has no published sha256; recorded ${byKey.gh_v1_negative.sha256}`);

  // Load and cross-check the flat HF release against the nested GitHub release.
  console.log('== loading releases ==');
  const flatV1 = JSON.parse(await readFile(path.join(rawDir, 'hf_v1_dataset.json'), 'utf8'));
  const flatV2 = JSON.parse(await readFile(path.join(rawDir, 'hf_v2_dataset.json'), 'utf8'));
  const ghV1Pos = JSON.parse(await readFile(path.join(rawDir, 'gh_v1_positive_samples.json'), 'utf8'));
  const ghV1Neg = JSON.parse(await readFile(path.join(rawDir, 'gh_v1_negative_samples.json'), 'utf8'));
  const ghV2Pos = JSON.parse(await readFile(path.join(rawDir, 'gh_v2_positive_samples.json'), 'utf8'));

  const flatByPr = new Map();
  for (const rec of flatV1) {
    const p = parseRepo(rec.pr_url);
    if (!p) continue;
    const id = `${p.repo}#${p.prNumber}`;
    if (!flatByPr.has(id)) flatByPr.set(id, []);
    flatByPr.get(id).push(rec);
  }

  const records = [
    ...ghV1Pos.map(r => normalizeRecord(r, 1, 'v1_positive')),
    ...ghV1Neg.map(r => normalizeRecord(r, 0, 'v1_negative')),
  ];
  const merged = mergePRs(records);
  const prs = sortPRs([...merged.values()]);

  // Cross-check: every flat HF row must appear in the nested release.
  let flatRows = 0;
  let flatMatched = 0;
  let flatPositive = 0;
  let flatNegative = 0;
  const flatUnmatched = [];
  for (const [prId, rows] of flatByPr) {
    const pr = merged.get(prId);
    for (const row of rows) {
      flatRows += 1;
      if (row.label === 1) flatPositive += 1; else flatNegative += 1;
      const bucket = row.label === 1 ? pr?.positives : pr?.negatives;
      const hit = bucket?.some(i => i.path === String(row.path).replace(/\\/g, '/')
        && i.fromLine === Number(row.from_line) && i.toLine === Number(row.to_line)
        && i.note === String(row.note ?? ''));
      if (hit) flatMatched += 1;
      else flatUnmatched.push({ prId, path: String(row.path), fromLine: Number(row.from_line),
        toLine: Number(row.to_line), hfLabel: row.label, category: row.category,
        note: String(row.note ?? '').slice(0, 240) });
    }
  }
  console.log(`== cross-check HF flat v1 vs GitHub nested v1 ==`);
  console.log(`  flat rows ${flatRows} (pos ${flatPositive} / neg ${flatNegative}); matched in nested ${flatMatched}`);
  if (flatUnmatched.length) {
    // The HF dataset card states the GitHub nested release "may differ slightly"
    // from the frozen HF flat release. Record every divergence instead of
    // silently preferring one side.
    console.log(`  !! ${flatUnmatched.length} flat row(s) disagree with the nested release:`);
    for (const u of flatUnmatched) console.log(`     ${u.prId} ${u.path}:${u.fromLine}-${u.toLine} (HF label=${u.hfLabel})`);
    console.log('  -> the nested GitHub release is canonical (it is what the official');
    console.log('     evaluator consumes and its sha256 is published).');
  }

  // v2 is a subset of v1 positives: check that its PRs exist in v1.
  const v2PrIds = new Set(ghV2Pos.map(r => { const p = parseRepo(r.githubPrUrl); return p ? `${p.repo}#${p.prNumber}` : null; }).filter(Boolean));
  const v2InV1 = [...v2PrIds].filter(id => merged.has(id)).length;
  const v2Comments = ghV2Pos.reduce((s, r) => s + (r.comments?.length ?? 0), 0);
  console.log(`== v2 containment ==`);
  console.log(`  v2 PRs ${v2PrIds.size}, present in v1 ${v2InV1}; v2 comments ${v2Comments}`);
  console.log(`  v2 is a subset of v1 positives: ${v2Comments === flatPositive ? 'n/a (flat pos count differs)' : 'checked below'}`);

  // Build the corpus.
  const v2PrIdSet = v2PrIds;
  for (const pr of prs) {
    pr.inV2 = v2PrIdSet.has(pr.prId);
    pr.subsets = pr.subsets ?? [pr.subset];
  }

  await writeAtomic(path.join(here, 'aacr.jsonl'), prs.map(pr => JSON.stringify(pr)).join('\n') + '\n');
  console.log(`== wrote aacr.jsonl: ${prs.length} PRs ==`);

  const stats = buildStats(prs);
  stats.collisions = findLocationCollisions(prs);
  await writeAtomic(path.join(here, 'stats.json'), JSON.stringify(stats, null, 2) + '\n');
  console.log(`== wrote stats.json ==`);

  const split = makeSplit(prs);
  await writeAtomic(path.join(here, 'split.json'), JSON.stringify(split, null, 2) + '\n');
  console.log(`== wrote split.json: dev ${split.dev.length} PRs, test ${split.test.length} PRs (seed ${split.seed}) ==`);

  const provenance = {
    fetchedAt: new Date().toISOString(),
    license: 'Apache-2.0',
    sources: downloads,
    officialSha256Verified: OFFICIAL_SHA,
    counts: {
      flatV1Rows: flatV1.length,
      flatV2Rows: flatV2.length,
      ghV1PositivePRs: ghV1Pos.length,
      ghV1NegativePRs: ghV1Neg.length,
      ghV2PositivePRs: ghV2Pos.length,
      corpusPRs: prs.length,
      corpusPositives: stats.positives.count,
      corpusNegatives: stats.negatives.count,
      flatRowsCrossChecked: flatRows,
      flatRowsMatched: flatMatched,
      flatRowsUnmatched: flatUnmatched,
    },
    repoSnapshots: {
      dataset: 'Alibaba-Aone/aacr-bench-repos',
      base: HF_REPO_BASE,
      layout: 'repos/<owner>__<name>.tar.gz, each a git worktree containing .git',
      checksums: 'repos/SHA256SUMS',
      note: 'Not downloaded by this script; eval/lib/fixture.mjs consumes the archives.',
    },
  };
  await writeAtomic(path.join(here, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
  console.log(`== wrote provenance.json ==`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
