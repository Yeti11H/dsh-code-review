#!/usr/bin/env node
/**
 * Re-run the matching over an existing run directory.
 *
 * The plugin's findings do not change when the matching rules change, so
 * the matcher can be re-applied to the artefacts already on disk. That
 * makes a change to the matching rules cheap to evaluate: no model calls,
 * no fixture rebuilding, and the before/after comparison is exact.
 *
 * ```
 * node eval/checks/rematch.mjs [runDir]
 * ```
 *
 * It rewrites `match.json` in place for every PR in the run directory and
 * prints the bucket counts before and after.
 */

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractFindings, matchFindings } from '../lib/match.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

const runDir = process.argv[2] ?? path.join(repoRoot, 'eval', 'out', 'oracle-dev');
const prs = readFileSync(path.join(repoRoot, 'eval', 'dataset', 'aacr.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const byId = new Map(prs.map(p => [p.prId, p]));

const empty = { TP: 0, Known_FP: 0, Conflict: 0, Duplicate: 0, Unmatched: 0 };
const add = (a, b) => {
  for (const k of Object.keys(empty)) a[k] = (a[k] ?? 0) + (b[k] ?? 0);
  return a;
};

console.log(`run: ${runDir}`);
console.log('');

let totalsBefore = { ...empty };
let totalsAfter = { ...empty };

for (const dir of readdirSync(runDir)) {
  const dirPath = path.join(runDir, dir);
  const matchFile = path.join(dirPath, 'match.json');
  const sessionFile = path.join(dirPath, 'session.json');
  if (!existsSync(matchFile) || !existsSync(sessionFile)) continue;

  const old = JSON.parse(readFileSync(matchFile, 'utf8'));
  const session = JSON.parse(readFileSync(sessionFile, 'utf8'));
  const pr = byId.get(old.prId);
  if (!pr) continue;

  const findings = extractFindings(session);
  const match = matchFindings({
    findings,
    pr,
    tolerance: old.tolerance ?? 3,
    omissions: session?.snapshot?.omissions ?? [],
    sources: session?.snapshot?.sources ?? null,
  });

  const before = { ...empty, ...(old.buckets ?? {}) };
  const after = { ...empty, ...(match.buckets ?? {}) };
  add(totalsBefore, before);
  add(totalsAfter, after);

  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (changed) {
    console.log(`${old.prId}`);
    console.log(`   before ${JSON.stringify(before)}`);
    console.log(`   after  ${JSON.stringify(after)}`);
  }

  writeFileSync(matchFile, JSON.stringify({
    ...match,
    language: pr.language,
    rounds: old.rounds ?? null,
    elapsedMs: old.elapsedMs ?? null,
    estimatedTokens: old.estimatedTokens ?? null,
    sessionStatus: old.sessionStatus ?? null,
    sessionError: old.sessionError ?? null,
    configNonDefault: old.configNonDefault ?? null,
    oracleDroppedCandidates: old.oracleDroppedCandidates ?? null,
  }, null, 2) + '\n');
}

console.log('');
console.log('== totals ==');
console.log(`   before: ${JSON.stringify(totalsBefore)}`);
console.log(`   after : ${JSON.stringify(totalsAfter)}`);
