#!/usr/bin/env node
/**
 * How many ground-truth comments are duplicated annotations?
 *
 * Two comments can describe the same underlying defect at the same place:
 * two annotators, or two passes of the annotation pipeline, both writing
 * about one line range. The plugin reports one issue per location, so one
 * of the two can never be matched — and the recall denominator still
 * counts both.
 *
 * That gap is not a plugin defect: the plugin is right to report one issue
 * for one problem. It is a property of the ground truth, and it has to be
 * quantified and reported, because otherwise the Recall number is
 * understated by an amount the plugin cannot control.
 *
 * ```
 * node eval/checks/check-annotation-duplication.mjs
 * ```
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

const prs = readFileSync(path.join(repoRoot, 'eval', 'dataset', 'aacr.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

const norm = (a, b) => (a <= b ? [a, b] : [b, a]);
const key = c => `${c.path}|${norm(Number(c.fromLine), Number(c.toLine)).join('-')}|${c.category}`;
let totalComments = 0;
let totalPositive = 0;
let totalNegative = 0;
let duplicatedGroups = 0;
let duplicatedComments = 0;   // comments in a duplicated group
let redundantComments = 0;    // comments beyond the first in each group

// The two kinds of collision are not the same thing, and they mean
// different things for the report:
//
// - `verbatim`  the two comments say the same thing. The ground truth
//   counted one defect twice. The plugin reporting one issue is right,
//   and the recall denominator is simply too large.
//
// - `distinct`  the two comments say different things about the same
//   location. The plugin reported one issue and merged them, so a real
//   second finding was lost. That is a plugin behaviour (its de-duplication
//   rule merges findings that quote the same code), and it has to be
//   reported as such rather than as a ground-truth artefact.
let verbatimGroups = 0;
let verbatimRedundant = 0;
let distinctGroups = 0;
let distinctRedundant = 0;

const examples = [];

const normaliseNote = n => String(n ?? '').replace(/\s+/g, ' ').trim();

for (const pr of prs) {
  for (const [side, list] of [['positive', pr.positives], ['negative', pr.negatives]]) {
    const groups = new Map();
    for (const c of list) {
      totalComments += 1;
      if (side === 'positive') totalPositive += 1; else totalNegative += 1;
      const k = key(c);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(c);
    }
    for (const [k, group] of groups) {
      if (group.length < 2) continue;
      duplicatedGroups += 1;
      duplicatedComments += group.length;
      redundantComments += group.length - 1;
      const notes = group.map(g => normaliseNote(g.note));
      const distinct = new Set(notes).size > 1;
      if (distinct) { distinctGroups += 1; distinctRedundant += group.length - 1; }
      else { verbatimGroups += 1; verbatimRedundant += group.length - 1; }
      if (examples.length < 8) {
        examples.push({
          prId: pr.prId, side, key: k, count: group.length, distinct,
          notes: notes.map(n => n.slice(0, 110)),
        });
      }
    }
  }
}

console.log('== annotation duplication ==');
console.log(`   comments in total            : ${totalComments}  (pos ${totalPositive} / neg ${totalNegative})`);
console.log(`   duplicated groups            : ${duplicatedGroups}`);
console.log(`   comments inside those groups : ${duplicatedComments}`);
console.log(`   redundant comments           : ${redundantComments}`);
console.log(`   share of all comments        : ${(redundantComments / totalComments * 100).toFixed(2)}%`);
console.log('');
console.log('   split by kind:');
console.log(`   verbatim (same note)  : ${verbatimGroups} groups, ${verbatimRedundant} redundant comments`);
console.log(`     -> the ground truth counted one defect twice; the plugin was right to report one issue`);
console.log(`   distinct (other notes) : ${distinctGroups} groups, ${distinctRedundant} redundant comments`);
console.log(`     -> different defects at one location; the plugin's de-duplication merged them`);
console.log('');
for (const e of examples) {
  console.log(`   ${e.prId}  [${e.side}]  ${e.distinct ? 'DISTINCT' : 'verbatim'}  ${e.key}  x${e.count}`);
  for (const n of e.notes) console.log(`      - ${n}`);
}
console.log('');
console.log('   A "redundant comment" is a second annotation at the same range');
console.log('   and category. The plugin reports one issue per location, so at');
console.log('   most one of them can be matched, while the recall denominator');
console.log('   counts both.');

