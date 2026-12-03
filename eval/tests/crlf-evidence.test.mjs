/**
 * The CRLF defect in the evidence gate, and its fix.
 *
 * `evidenceMatches` used to normalise line endings like this:
 *
 * ```ts
 * lines.slice(from - 1, to).join('\n').replace(/\r\n/g, '\n')
 * ```
 *
 * For a file stored with CRLF endings, `split('\n')` leaves a trailing
 * `\r` on every element. Joining the range with `'\n'` produces
 * `...\r\n...\r`, and the `/\r\n/g` replacement strips the `\r` from
 * every line **except the last one of the range** — that `\r` is not
 * followed by a `\n`, so the pattern never matches it.
 *
 * The left-hand side therefore kept a stray `\r` and the comparison
 * failed against any quote that does not carry it. The code is present,
 * in the right file, on the right lines — it is still rejected, and the
 * finding is downgraded with `代码引用缺失`.
 *
 * The fix splits on `/\r?\n/` so no line keeps a carriage return, and
 * compares both sides with `\r` removed.
 *
 * These tests pin the behaviour of the plugin's own exported function.
 * The first block describes the defect as it was measured; the second
 * block pins the fixed behaviour.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evidenceMatches } from '../../dist/services/evidence.js';

const CRLF_FILE = 'file.cpp';
const LF_FILE = 'file-lf.cpp';

function snapshotOf(text) {
  return { sources: { [CRLF_FILE]: text, [LF_FILE]: text }, before: {} };
}

function evidence(quote, lineRange, file = CRLF_FILE) {
  return { file, lineRange, side: 'after', quote };
}

// ---------------------------------------------------------------------------
// The defect, as it was measured on the dev split
//
// These are the behaviour before the fix. They are kept as documentation
// of what the defect was; the "fixed behaviour" block below is what the
// plugin does now.
// ---------------------------------------------------------------------------

test('the old normalisation left a stray \\r on the last line of a range', () => {
  // Reproduces the old code path exactly, to show where the \\r came from.
  const text = 'line1\r\nline2\r\nline3';
  const lines = text.split('\n');
  const slice = lines.slice(0, 2).join('\n').replace(/\r\n/g, '\n');
  assert.equal(slice, 'line1\nline2\r');
  assert.notEqual(slice, 'line1\nline2');
});

// ---------------------------------------------------------------------------
// The fixed behaviour
// ---------------------------------------------------------------------------

test('a CRLF file accepts an LF quote of a range that does not end the file', () => {
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line1\nline2', [1, 2]), snapshot), true);
});

test('a CRLF file accepts a single line quote', () => {
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line2', [2, 2]), snapshot), true);
});

test('a CRLF file accepts a quote of the whole file', () => {
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line1\nline2\nline3', [1, 3]), snapshot), true);
});

test('a CRLF quote of the same range is accepted too', () => {
  // The quote carries the carriage returns; the comparison ignores them on
  // both sides, so it matches.
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line1\r\nline2', [1, 2]), snapshot), true);
});

test('the same quotes pass against an LF file', () => {
  // This is the control: the defect was about line endings, not about
  // the quote being wrong.
  const snapshot = snapshotOf('line1\nline2\nline3');
  assert.equal(evidenceMatches(evidence('line1\nline2', [1, 2], LF_FILE), snapshot), true);
  assert.equal(evidenceMatches(evidence('line2', [2, 2], LF_FILE), snapshot), true);
  assert.equal(evidenceMatches(evidence('line1\nline2\nline3', [1, 3], LF_FILE), snapshot), true);
});

test('a CRLF file and an LF quote of the same range agree', () => {
  // The cross case that the old code got wrong: the snapshot is CRLF and
  // the model quoted it with LF endings (which is what a model does).
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line1\nline2', [1, 2]), snapshot), true);
});

test('the fix does not accept a quote of the wrong code', () => {
  // The repair must not turn the gate off. A quote that is not in the
  // file, or that names the wrong lines, is still rejected.
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line1\nwrong', [1, 2]), snapshot), false);
  assert.equal(evidenceMatches(evidence('line2', [1, 1]), snapshot), false);
  assert.equal(evidenceMatches(evidence('line1\nline2', [1, 3]), snapshot), false);
});

test('a quote that runs past the end of the file is rejected', () => {
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line1\nline2', [1, 9]), snapshot), false);
});
