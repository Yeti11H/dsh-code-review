#!/usr/bin/env node
/**
 * Project the cost of the full test split from a measured run.
 *
 * The interview write-up quotes a token figure and a wall-clock estimate
 * for the 179-PR test split. This script derives both from the run that
 * actually happened, so the estimate stays tied to measurements instead of
 * a remembered guess.
 *
 * ```
 * node eval/checks/project-full-run.mjs --split claude-dev
 * ```
 */

import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

const TEST_SIZE = 179;

function parseArgs(argv) {
  const args = { split: 'claude-dev' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--split') { args.split = argv[i + 1]; i += 1; }
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.join(root, 'eval', 'out', args.split);
  if (!existsSync(outDir)) throw new Error(`no output for split "${args.split}" at ${outDir}`);

  const stats = JSON.parse(await readFile(path.join(outDir, 'stats.json'), 'utf8'));
  const entries = await readdir(outDir, { withFileTypes: true });

  const times = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const metaFile = path.join(outDir, entry.name, 'meta.json');
    if (!existsSync(metaFile)) continue;
    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    if (meta.elapsedMs) times.push(meta.elapsedMs / 1000);
  }
  times.sort((a, b) => a - b);
  if (!times.length) throw new Error('no timed PRs in this split');

  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  const median = times[Math.floor(times.length / 2)];
  const p90 = times[Math.floor(times.length * 0.9)];

  console.log(`== projection for the full test split (${TEST_SIZE} PRs) ==`);
  console.log(`   measured on ${times.length} PRs of "${args.split}"`);
  console.log(`   wall clock per PR: mean ${mean.toFixed(1)}s, median ${median.toFixed(1)}s, p90 ${p90.toFixed(1)}s`);
  console.log(`   projected: ${(mean * TEST_SIZE / 3600).toFixed(1)}h at the mean, `
    + `${(p90 * TEST_SIZE / 3600).toFixed(1)}h at p90`);

  // Only a backend that calls a provider reports billed tokens. The oracle
  // backend makes no API calls and has no billed figure to project.
  const billed = stats.cost?.totalBilledTokens ?? null;
  if (billed === null) {
    console.log('   tokens: not applicable (this backend makes no provider calls)');
  } else {
    const perPr = billed / times.length;
    console.log(`   tokens: ${Math.round(perPr).toLocaleString('en-US')} per PR `
      + `-> ${(perPr * TEST_SIZE / 1e6).toFixed(1)}M for ${TEST_SIZE} PRs`);
  }
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
