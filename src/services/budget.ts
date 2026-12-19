import type { ChangeSnapshot, FileChange } from '../types.js';

/**
 * Prompt budget arithmetic, shared by the batcher and the review loop.
 *
 * The plugin sends one scan prompt per batch, and the budget check in
 * `ReviewService.call` is
 *
 * ```
 * request.prompt.length + request.system.length > maxPromptChars
 * ```
 *
 * so everything that ends up in the prompt must be counted **before**
 * the batch is sent.
 *
 * ## The defect this fixes
 *
 * `splitLargeChanges` used to size a batch by **diff bytes only**. But
 * every batch entry also carries a `numberedContext` — a numbered
 * source window of up to 6 000 characters — and the batcher never
 * counted it. Two things went wrong at once:
 *
 * 1. The real prompt was far larger than the batch cap implied.
 * 2. `splitDiff` splits one *file* into several *parts*, and the
 *    reviewer builds one `numberedContext` **per part**. A file cut into
 *    21 hunks contributed 21 context windows to the same batch.
 *
 * The result: a batch could be "legal" by the batcher's own accounting
 * and still be three times over the prompt limit, which aborted the
 * whole review with `Prompt budget exceeded`. Five of the nineteen PRs
 * in the published evaluation died that way.
 *
 * ## How the accounting works now
 *
 * The batcher no longer estimates the cost of an entry — it is *given*
 * the cost, by the same code that builds the entry. The reviewer
 * therefore cannot disagree with the batcher about what a batch weighs,
 * so the two cannot drift apart.
 */

/** The per-entry context window cap, in characters. */
export const CONTEXT_WINDOW_LIMIT = 6000;

/**
 * The JSON cost of one entry in the scan payload.
 *
 * `JSON.stringify` escapes newlines, quotes and backslashes, so the
 * escaped form is longer than the raw text. The batcher has to count
 * the escaped form, because that is what actually lands in the prompt.
 *
 * The key order matches the payload the reviewer builds, so the number
 * is exact rather than an approximation.
 */
export function entryCost(entry: { file: string; diff: string; numberedContext: string }): number {
  return JSON.stringify(entry).length;
}

/**
 * The cost of the `changes` array holding the given entries.
 *
 * An array costs `[` + `]` plus a comma between entries. The entries
 * themselves are measured by `entryCost`.
 */
export function arrayCost(entryCosts: number[]): number {
  if (!entryCosts.length) return 2;
  return 2 + entryCosts.reduce((n, c) => n + c, 0) + (entryCosts.length - 1);
}

/**
 * The first line of the first hunk in a diff — where the context window
 * for that entry starts.
 */
export function hunkStart(diff: string): number {
  const hunk = /@@ -\d+(?:,\d+)? \+(\d+)/.exec(diff ?? '');
  return Math.max(1, Number(hunk?.[1] ?? 1));
}

/**
 * The numbered source window for one batch entry.
 *
 * `getContext` returns the source around the entry's first hunk; the
 * window is capped at `CONTEXT_WINDOW_LIMIT` characters, and the caller
 * is told whether the cap bit so it can record the truncation as an
 * omission rather than letting it pass unnoticed.
 */
export function contextWindow(
  git: { getContext(snapshot: ChangeSnapshot, file: string, lineRange: [number, number], side?: string): string },
  snapshot: ChangeSnapshot,
  part: FileChange,
): { text: string; truncated: boolean } {
  const line = hunkStart(part.diff);
  const full = git.getContext(snapshot, part.file, [line, line]);
  return { text: full.length > CONTEXT_WINDOW_LIMIT ? full.slice(0, CONTEXT_WINDOW_LIMIT) : full,
    truncated: full.length > CONTEXT_WINDOW_LIMIT };
}

/** One entry of the scan payload, as it is sent to the model. */
export interface ScanEntry {
  file: string;
  diff: string;
  numberedContext: string;
}

/**
 * A safety reserve, in characters, kept free in every prompt.
 *
 * The accounting below is exact for the payload the planner is given,
 * but the reviewer sends a payload whose `customRuleMatches` and
 * `previousIssues` depend on the batch. The planner is given the
 * *largest* possible values for those fields, so every batch it plans
 * fits — and this reserve covers the remaining difference between the
 * planning estimate and the request actually sent.
 */
export const PROMPT_RESERVE = 512;

/**
 * Plan the scan batches, and build the payload entries for each.
 *
 * This is the single place that decides how the changes are cut into
 * batches and what each entry weighs. The reviewer sends what this
 * returns, and the evaluation harness measures what this returns — so
 * the two cannot disagree about whether a PR fits in the budget.
 *
 * ## How the budget is derived
 *
 * `otherFields` is the scan payload *without* the `changes` array, with
 * every field at its largest possible value for the round. The fixed
 * cost is then measured exactly, by stringifying the payload with an
 * empty `changes` array — which accounts for the array's own brackets
 * and for every other field, including the ones that vary per batch.
 *
 * `baseChars` is the length of the constant prompt text
 * (`INITIAL_SCAN_PROMPT + REVIEW_SYSTEM`), which is prepended to the
 * JSON payload and is part of the request the budget check sees.
 *
 * An entry's cost is its JSON form plus one separator, because that is
 * what lands in the prompt.
 */
export function planScanBatches(
  git: {
    splitLargeChanges(files: FileChange[], costOf?: (part: FileChange) => number, costBudget?: number): FileChange[][];
    getContext(snapshot: ChangeSnapshot, file: string, lineRange: [number, number], side?: string): string;
  },
  snapshot: ChangeSnapshot,
  files: FileChange[],
  otherFields: Record<string, unknown>,
  baseChars: number,
  promptLimit: number,
): { batches: ScanEntry[][]; entryBudget: number; truncatedWindows: string[] } {
  // The prompt is the constant text plus the JSON payload. Measuring the
  // payload with an empty `changes` array gives the exact fixed cost.
  const fixedCost = baseChars + JSON.stringify({ ...otherFields, changes: [] }).length;
  const entryBudget = Math.max(1_000, promptLimit - fixedCost - PROMPT_RESERVE);
  const batches = git.splitLargeChanges(files, part => {
    const { text } = contextWindow(git, snapshot, part);
    // +1 for the comma that separates this entry from the next one.
    return entryCost({ file: part.file, diff: part.diff, numberedContext: text }) + 1;
  }, entryBudget);
  return {
    batches: batches.map(batch => batch.map(part => {
      const { text } = contextWindow(git, snapshot, part);
      return { file: part.file, diff: part.diff, numberedContext: text };
    })),
    entryBudget,
    /** The entries whose source window hit the cap, so the caller can record it. */
    truncatedWindows: batches.flatMap(batch => batch
      .filter(part => contextWindow(git, snapshot, part).truncated)
      .map(part => part.file)),
  };
}
