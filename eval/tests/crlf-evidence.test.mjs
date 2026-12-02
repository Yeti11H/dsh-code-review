/**
 * The CRLF defect in the evidence gate.
 *
 * `evidenceMatches` normalises line endings like this:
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
 * The left-hand side therefore keeps a stray `\r` and the comparison
 * fails against any quote that does not carry it. The code is present,
 * in the right file, on the right lines — it is still rejected, and the
 * finding is downgraded with `代码引用缺失`.
 *
 * These tests pin the behaviour of the plugin's own exported function.
 * They do not change it.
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

test('a CRLF file rejects an LF quote of a range that does not end the file', () => {
  // The last line of the range keeps its stray \r after normalisation.
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line1\nline2', [1, 2]), snapshot), false);
});

test('a CRLF file rejects a single line quote, because the line keeps its \\r', () => {
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line2', [2, 2]), snapshot), false);
});

test('a CRLF file accepts a quote only when the range ends at the file end', () => {
  // The final \r of the whole file is followed by nothing, so it also
  // survives — the quote has to end exactly where the file ends.
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line1\nline2\nline3', [1, 3]), snapshot), true);
});

test('a CRLF quote of the same range is also rejected', () => {
  // Even a quote that keeps the carriage returns fails, because the
  // left side has a stray \r and the right side has two.
  const snapshot = snapshotOf('line1\r\nline2\r\nline3');
  assert.equal(evidenceMatches(evidence('line1\r\nline2', [1, 2]), snapshot), false);
});

test('the same quotes pass against an LF file', () => {
  // This is the control: the defect is about line endings, not about
  // the quote being wrong.
  const snapshot = snapshotOf('line1\nline2\nline3');
  assert.equal(evidenceMatches(evidence('line1\nline2', [1, 2], LF_FILE), snapshot), true);
  assert.equal(evidenceMatches(evidence('line2', [2, 2], LF_FILE), snapshot), true);
  assert.equal(evidenceMatches(evidence('line1\nline2\nline3', [1, 3], LF_FILE), snapshot), true);
});

test('a correct normalisation would accept the CRLF quotes', () => {
  // The fix, for the record: split on the line separator so that no
  // line keeps a stray carriage return.
  const text = 'line1\r\nline2\r\nline3';
  const lines = text.split(/\r?\n/);
  const slice = lines.slice(0, 2).join('\n');
  assert.equal(slice, 'line1\nline2');
  assert.equal(slice === 'line1\nline2', true);
});
