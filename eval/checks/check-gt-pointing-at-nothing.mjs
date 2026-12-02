#!/usr/bin/env node
/**
 * Which ground-truth comments point at nothing?
 *
 * A comment is only checkable by the plugin's evidence gate if the lines it
 * cites actually contain code. Three shapes make a comment unverifiable:
 *
 * - the cited line range is empty (it points at a blank line),
 * - the cited file is not in the snapshot at all, and
 * - the cited range is past the end of the file.
 *
 * The plugin's evidence gate compares the quoted code against the snapshot
 * byte-for-byte. A comment pointing at a blank line has no code to quote,
 * so the plugin *cannot* confirm it — no matter how good the review is. The
 * finding therefore comes out as `needs_check` and, under the reported
 * verdicts, counts as neither a hit nor a miss.
 *
 * These have to be excluded from the recall denominator, like the
 * comments in files the plugin could not read: they are not reachable by
 * any review.
 *
 * ```
 * node eval/checks/check-gt-pointing-at-nothing.mjs [runDir]
 * ```
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

const runDir = process.argv[2] ?? path.join(repoRoot, 'eval', 'out', 'oracle-dev');
const prs = readFileSync(path.join(repoRoot, 'eval', 'dataset', 'aacr.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

const norm = (a, b) => (a <= b ? [a, b] : [b, a]);

let checked = 0;
let empty = 0;
let pastEnd = 0;
let fileMissing = 0;
const emptyList = [];

for (const dir of readdirSync(runDir)) {
  const sessionFile = path.join(runDir, dir, 'session.json');
  if (!existsSync(sessionFile)) continue;
  const session = JSON.parse(readFileSync(sessionFile, 'utf8'));
  const sources = session?.snapshot?.sources ?? {};
  const prId = session.repository ? null : null;
  const matchFile = path.join(runDir, dir, 'match.json');
  if (!existsSync(matchFile)) continue;
  const match = JSON.parse(readFileSync(matchFile, 'utf8'));
  const pr = prs.find(p => p.prId === match.prId);
  if (!pr) continue;

  for (const c of pr.positives) {
    const [from, to] = norm(Number(c.fromLine), Number(c.toLine));
    const text = sources[c.path];
    checked += 1;
    if (text === undefined) { fileMissing += 1; continue; }
    const lines = text.split('\n');
    if (from > lines.length) { pastEnd += 1; continue; }
    const slice = lines.slice(from - 1, to);
    if (slice.every(l => l.trim() === '')) {
      empty += 1;
      if (emptyList.length < 12) {
        emptyList.push({ prId: pr.prId, path: c.path, from, to, gtId: c.gtId, note: String(c.note).replace(/\s+/g, ' ').slice(0, 90) });
      }
    }
  }
}

console.log('== ground truth pointing at nothing ==');
console.log(`   positives checked        : ${checked}`);
console.log(`   range is blank           : ${empty}`);
console.log(`   range past end of file   : ${pastEnd}`);
console.log(`   file not in snapshot     : ${fileMissing}`);
console.log('');
for (const e of emptyList) {
  console.log(`   ${e.prId}  ${e.path}:${e.from}-${e.to}`);
  console.log(`      ${e.note}`);
}
console.log('');
console.log('   A blank range has no code to quote, so the plugin\'s evidence');
console.log('   gate cannot confirm it. It is unreachable by any review and');
console.log('   must not sit in the recall denominator.');
