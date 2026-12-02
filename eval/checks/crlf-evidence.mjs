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

/** The plugin's own comparison, reproduced byte for byte. */
function pluginMatches(evidence, source) {
  if (!source) return false;
  const text = source;
  if (text === undefined || !evidence.quote.trim()) return false;
  const lines = text.split('\n');
  if (evidence.lineRange[1] > lines.length) return false;
  return lines.slice(evidence.lineRange[0] - 1, evidence.lineRange[1]).join('\n').replace(/\r\n/g, '\n')
    === evidence.quote.replace(/\r\n/g, '\n');
}

/**
 * The correct comparison: split on the line separator, so no line
 * keeps a stray carriage return.
 */
function correctMatches(evidence, source) {
  if (!source) return false;
  const text = source;
  if (text === undefined || !evidence.quote.trim()) return false;
  const lines = text.split(/\r?\n/);
  if (evidence.lineRange[1] > lines.length) return false;
  const slice = lines.slice(evidence.lineRange[0] - 1, evidence.lineRange[1]).join('\n');
  return slice === evidence.quote.replace(/\r\n/g, '\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.join(root, 'eval', 'out', args.split);
  if (!existsSync(outDir)) throw new Error(`no output for split "${args.split}" at ${outDir}`);
  const entries = await readdir(outDir, { withFileTypes: true });

  let totalEvidence = 0;
  let pluginPass = 0;
  let correctPass = 0;
  let lostToCrlf = 0;
  let genuinelyWrong = 0;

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

    let prLost = 0; let prTotal = 0; let prPass = 0;
    for (const finding of findings) {
      const rationale = String(finding.rationale ?? '');
      if (!rationale.includes('代码引用缺失')) continue;

      // Re-run the model's evidence against the snapshot, both ways.
      const raw = session.calls ?? [];
      const evidences = [];
      for (const call of raw) {
        const text = call.response ?? '';
        if (!text.includes('code_evidence')) continue;
        let parsed;
        try { parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
        catch { continue; }
        for (const e of parsed.code_evidence ?? []) evidences.push(e);
      }
      for (const e of evidences) {
        const source = e.side === 'before' ? before?.[e.file] : sources?.[e.file];
        if (source === undefined) continue;
        prTotal += 1;
        const plugin = pluginMatches(e, source);
        const correct = correctMatches(e, source);
        totalEvidence += 1;
        if (plugin) pluginPass += 1; else { prPass += 0; }
        if (correct) correctPass += 1;
        if (!plugin && correct) { lostToCrlf += 1; prLost += 1; }
        else if (!plugin && !correct) genuinelyWrong += 1;
      }
    }
    perPr.push({ prId: entry.name, hasCrlf, total: prTotal, lost: prLost, pluginPass: prPass });
  }

  console.log(`== CRLF evidence defect: ${args.split} ==`);
  console.log('');
  console.log(`   PRs whose snapshot contains CRLF: ${crlfRepos.size}`);
  for (const name of crlfRepos) console.log(`     ${name}`);
  console.log('');
  console.log('   re-running the model\'s own evidence against the snapshot, two ways');
  console.log(`     evidence items examined     ${totalEvidence}`);
  console.log(`     pass the plugin's comparison ${pluginPass}`);
  console.log(`     pass a correct comparison   ${correctPass}`);
  console.log('');
  console.log(`   rejected by the plugin but correct: ${lostToCrlf}`);
  console.log(`   rejected by the plugin and wrong: ${genuinelyWrong}`);
  console.log('');
  if (lostToCrlf > 0) {
    console.log('   => the plugin\'s CRLF normalisation is incomplete:');
    console.log('      the last line of every cited range keeps a stray \\r, so any');
    console.log('      quote that does not carry that \\r is rejected as "代码引用缺失"');
    console.log('      even though the code is present, in the right file, on the');
    console.log('      right lines.');
  }
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
