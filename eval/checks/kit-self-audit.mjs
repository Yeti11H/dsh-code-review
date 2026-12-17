#!/usr/bin/env node
/**
 * Self-audit of the interview kit's own self-reported counts.
 *
 * The kit's summary documents quote their own size: how many files it has,
 * how big it is, how many lines the methodology is, how many .mjs files the
 * evaluation engine has. Those numbers drift every time anything is added,
 * and a stale count is exactly the kind of small inaccuracy an interviewer
 * can catch by counting files.
 *
 * This script recomputes each of them from the repository and prints them
 * next to what the documents currently claim, so a mismatch is visible
 * rather than silent.
 *
 * ```
 * node eval/checks/kit-self-audit.mjs
 * ```
 *
 * Exit code is 0 when everything matches, 1 when a document's claim has
 * drifted from reality.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

/** Every file under `dir`, recursively, relative to the repo root. */
function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return out;
}

/** Total size of every file under `dir`, in KiB. */
function sizeKiB(dir) {
  let bytes = 0;
  for (const rel of walk(dir)) bytes += statSync(path.join(root, rel)).size;
  return Math.round(bytes / 1024);
}

/** Line count of a repo-relative file. */
function lines(rel) {
  return readFileSync(path.join(root, rel), 'utf8').split('\n').length - 1;
}

/** git-tracked .mjs files under eval/, and their total line count. */
function evalCode() {
  const tracked = execFileSync('git', ['ls-files', 'eval'], { cwd: root, encoding: 'utf8' })
    .split('\n').filter(Boolean).filter(f => f.endsWith('.mjs'));
  const total = tracked.reduce((n, f) => n + lines(f), 0);
  return { count: tracked.length, total };
}

/**
 * A claim: where it is written, the regex that finds it, and what the
 * number should be. `group` picks the capture to compare.
 */
const kitFiles = walk(path.join(root, 'interview-kit'));
const kitKiB = sizeKiB(path.join(root, 'interview-kit'));
const ev = evalCode();
const methodologyLines = lines('docs/EVALUATION_METHODOLOGY.md');

const DOCS = [
  'interview-kit/00-从这里开始/总纲.md',
  'interview-kit/00-从这里开始/交付汇总.md',
  'docs/DELIVERY_SUMMARY.md',
];

const CLAIMS = [
  {
    label: 'interview-kit 文件数',
    actual: kitFiles.length,
    pattern: /interview-kit\/`?[，,]\s*(\d+)\s*个文件/,
    where: '总纲',
  },
  {
    label: 'interview-kit 体积 (KiB)',
    actual: kitKiB,
    pattern: /(\d+)\s*KiB\b/,
    where: '总纲',
  },
  {
    label: '方法论行数',
    actual: methodologyLines,
    pattern: /方法论[（(](\d[\d,]*)\s*行[）)]/,
    where: '总纲',
  },
  {
    label: 'eval/ .mjs 文件数',
    actual: ev.count,
    pattern: /`eval\/`\s*\|\s*(\d+)\s*个\s*\.mjs/,
    where: '总纲',
  },
  {
    label: 'eval/ .mjs 行数',
    actual: ev.total,
    pattern: /(\d[\d,]*)\s*行\s*[（(]\s*git\s*跟踪/,
    where: '交付汇总',
  },
  {
    label: '方法论行数（交付汇总表）',
    actual: methodologyLines,
    pattern: /EVALUATION_METHODOLOGY\.md`\]\(EVALUATION_METHODOLOGY\.md\)\s*\|\s*(\d[\d,]*)\s*\|/,
    where: '交付汇总',
  },
];

console.log('== interview kit self-audit ==');
console.log(`   kit files          : ${kitFiles.length}`);
console.log(`   kit size           : ${kitKiB} KiB`);
console.log(`   methodology lines  : ${methodologyLines}`);
console.log(`   eval .mjs          : ${ev.count} files / ${ev.total} lines`);
console.log('');

let drift = 0;
for (const claim of CLAIMS) {
  const doc = DOCS.find(d => d.includes(claim.where === '总纲' ? '总纲' : '交付汇总'))
    ?? DOCS[0];
  const text = readFileSync(path.join(root, doc), 'utf8');
  const m = claim.pattern.exec(text);
  if (!m) {
    console.log(`   ?  ${claim.label}: claim not found in ${doc} (pattern did not match)`);
    drift++;
    continue;
  }
  const claimed = Number(m[1].replace(/,/g, ''));
  const ok = claimed === claim.actual;
  if (!ok) drift++;
  console.log(`   ${ok ? 'OK  ' : 'DRIFT'} ${claim.label}: doc says ${claimed}, actual ${claim.actual}`);
}

console.log('');
if (drift === 0) {
  console.log('   every self-reported count matches the repository.');
} else {
  console.log(`   ${drift} count(s) have drifted from reality.`);
}
process.exit(drift === 0 ? 0 : 1);
