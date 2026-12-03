#!/usr/bin/env node
/**
 * The CRLF normalisation defect in the evidence gate.
 *
 * `src/services/evidence.ts` compares a model's quoted code against the
 * snapshot. The comparison normalises line endings like this:
 *
 * ```ts
 * return lines.slice(e.lineRange[0] - 1, e.lineRange[1])
 *   .join('\n')
 *   .replace(/\r\n/g, '\n')     // <- the defect
 *   === e.quote.replace(/\r\n/g, '\n');
 * ```
 *
 * For a file stored with CRLF endings, `text.split('\n')` leaves a
 * trailing `\r` on **every** element. Joining a range with `'\n'` and
 * then replacing `/\r\n/g` therefore strips the `\r` from every line
 * **except the last one of the range** — that `\r` is not followed by a
 * `\n`, so the pattern never matches it.
 *
 * The result: the left side ends with a stray `\r`, and the comparison
 * fails unless the model's quote happens to keep that trailing `\r`
 * too. Any quote that the model re-rendered without the carriage
 * return is rejected as "代码引用缺失" — even though the code is
 * present, in the right file, on the right lines.
 *
 * This script measures how much of the run's evidence loss this
 * accounts for. It reproduces the plugin's comparison exactly and
 * compares it against a correct normalisation.
 *
 * ```
 * node eval/checks/crlf-evidence.mjs --split claude-dev
 * ```
 */

import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { evidenceMatches } from '../../dist/services/evidence.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

function parseArgs(argv) {
  const args = { split: 'claude-dev' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--split') { args.split = argv[i + 1]; i += 1; }
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

/**
 * The plugin's comparison *as it was before the fix*, reproduced byte for
 * byte from the original source.
 */
function legacyMatches(evidence, source) {
  if (!source) return false;
  const text = source;
  if (text === undefined || !evidence.quote.trim()) return false;
  const lines = text.split('\n');
  if (evidence.lineRange[1] > lines.length) return false;
  return lines.slice(evidence.lineRange[0] - 1, evidence.lineRange[1]).join('\n').replace(/\r\n/g, '\n')
    === evidence.quote.replace(/\r\n/g, '\n');
}

/**
 * The plugin's comparison as it is *now*: the shipped function, imported
 * from the build. This is the authoritative measurement — it is the code
 * that actually runs.
 *
 * The whole snapshot has to be handed over, not just the one file: the
 * evidence may cite the `before` side of the diff, and the function looks
 * the file up in `snapshot.before` or `snapshot.sources` accordingly.
 */
function currentMatches(evidence, sources, before) {
  return evidenceMatches(
    { file: evidence.file, lineRange: evidence.lineRange, side: evidence.side ?? 'after', quote: evidence.quote },
    { sources, before },
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.join(root, 'eval', 'out', args.split);
  if (!existsSync(outDir)) throw new Error(`no output for split "${args.split}" at ${outDir}`);
  const entries = await readdir(outDir, { withFileTypes: true });

  let totalEvidence = 0;
  let legacyPass = 0;
  let currentPass = 0;
  let lostToCrlf = 0;
  let genuinelyWrong = 0;
  let newlyAccepted = 0;

  const crlfRepos = new Set();
  const perPr = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const prDir = path.join(outDir, entry.name);
    const sessionFile = path.join(prDir, 'session.json');
    const findingsFile = path.join(prDir, 'findings.json');
    if (!existsSync(sessionFile)) continue;
    const session = JSON.parse(await readFile(sessionFile, 'utf8'));
    const sources = session.snapshot?.sources ?? {};
    const before = session.snapshot?.before ?? {};

    // Does this PR's snapshot use CRLF anywhere?
    let hasCrlf = false;
    for (const text of Object.values(sources)) {
      if (typeof text === 'string' && text.includes('\r\n')) { hasCrlf = true; break; }
    }
    if (hasCrlf) crlfRepos.add(entry.name);

    let findings = [];
    if (existsSync(findingsFile)) {
      const raw = JSON.parse(await readFile(findingsFile, 'utf8'));
      findings = Array.isArray(raw) ? raw : (raw.findings ?? []);
    }

    // Did this PR have a finding downgraded for missing evidence?
    const downgradedForEvidence = findings.some(f => String(f.rationale ?? '').includes('代码引用缺失'));

    // Collect the model's evidence, each item once. The same evidence
    // appears in more than one call (a verification round re-quotes it),
    // and it used to be counted again for every downgraded finding in
    // the PR, which inflated every number in the report.
    const evidences = [];
    const seen = new Set();
    for (const call of session.calls ?? []) {
      const text = call.response ?? '';
      if (!text.includes('code_evidence')) continue;
      let parsed;
      try { parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
      catch { continue; }
      for (const e of parsed.code_evidence ?? []) {
        const key = `${e.file}|${e.lineRange?.[0]}-${e.lineRange?.[1]}|${e.quote}`;
        if (seen.has(key)) continue;
        seen.add(key);
        evidences.push(e);
      }
    }

    let prLost = 0; let prTotal = 0;
    for (const e of evidences) {
      const source = e.side === 'before' ? before?.[e.file] : sources?.[e.file];
      if (source === undefined) continue;
      prTotal += 1;
      const legacy = legacyMatches(e, source);
      const current = currentMatches(e, sources, before);
      totalEvidence += 1;
      if (legacy) legacyPass += 1;
      if (current) currentPass += 1;
      if (!legacy && current) { lostToCrlf += 1; newlyAccepted += 1; prLost += 1; }
      else if (!current) genuinelyWrong += 1;
    }
    perPr.push({ prId: entry.name, hasCrlf, total: prTotal, lost: prLost, downgradedForEvidence });
  }

  console.log(`== CRLF evidence defect: ${args.split} ==`);
  console.log('');
  console.log(`   PRs whose snapshot contains CRLF: ${crlfRepos.size}`);
  for (const name of crlfRepos) console.log(`     ${name}`);
  console.log('');
  console.log('   re-running the model\'s own evidence against the snapshot, two ways');
  console.log(`     evidence items examined      ${totalEvidence}`);
  console.log(`     pass the pre-fix comparison  ${legacyPass}`);
  console.log(`     pass the shipped comparison  ${currentPass}`);
  console.log('');
  console.log(`   rejected before the fix but correct now: ${newlyAccepted}`);
  console.log(`   rejected now and wrong:                 ${genuinelyWrong}`);
  console.log('');
  if (newlyAccepted > 0) {
    console.log('   => the fix recovers every quote the old normalisation rejected');
    console.log('      for its own sake. The remaining rejections are quotes that');
    console.log('      really do not match the snapshot.');
  } else if (genuinelyWrong === 0 && totalEvidence > 0) {
    console.log('   => no quote is lost to line endings any more.');
  }
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
