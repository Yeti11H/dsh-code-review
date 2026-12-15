/**
 * An "oracle" model backend for pipeline validation.
 *
 * This is **not** a model and it produces no quality signal. It answers the
 * plugin's prompts with findings that are derived from the ground truth, so
 * that the *pipeline* can be validated with known answers:
 *
 * - every positive ground-truth comment becomes a confirmed finding at
 *   exactly the right line and category, and
 * - every negative ground-truth comment becomes a confirmed finding at
 *   exactly the right line and category.
 *
 * A run with this backend must satisfy these invariants — and they are the
 * point of the whole exercise, because each one pins down a different
 * coordinate system:
 *
 * - **Recall = 1.0.** Every positive ground-truth comment must be hit
 *   exactly once. If one is missed, the fixture's diff and the ground
 *   truth's line numbers do not agree, and the defect is in the
 *   fixture — not in the plugin.
 * - **Known_FP = the number of negative ground-truth comments.** The
 *   oracle reports each negative too, so each one must land in the
 *   Known_FP bucket. This proves the negative samples are usable: a
 *   finding on a negative comment is a demonstrable false positive.
 * - **Unmatched = 0.** Every finding the plugin produced must correspond
 *   to some ground-truth comment. A non-zero count means the plugin
 *   merged or dropped findings — which is the plugin's own behaviour,
 *   but the oracle is meant to make that visible rather than hide it.
 *
 * Precision is deliberately **not** 1.0: the oracle reports the negative
 * comments as findings, so the Known_FP bucket is non-empty by
 * construction. The oracle measures the *pipeline*, not the plugin.
 *
 * The oracle needs the ground truth, so it is only ever used in a separate
 * "pipeline check" run whose output directory is kept apart from the real
 * evaluation.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { INITIAL_SCAN_PROMPT } from '../../dist/prompts/initial-scan.js';
import { VERIFY_FINDING_PROMPT } from '../../dist/prompts/verify-findings.js';

const PLUGIN_CATEGORY_TO_GT = {
  correctness: 'Code Defect',
  performance: 'Performance',
  maintainability: 'Maintainability and Readability',
  security: 'Security Vulnerability',
};

/** Map a ground-truth category onto a plugin category. */
export function gtToPluginCategory(gtCategory) {
  for (const [plugin, gt] of Object.entries(PLUGIN_CATEGORY_TO_GT)) {
    if (gt === gtCategory) return plugin;
  }
  return 'correctness';
}

/**
 * Quote the exact source lines a ground-truth comment refers to.
 *
 * The plugin's evidence gate compares the quote against the snapshot
 * byte-for-byte, so the oracle must quote the real text of the file. When
 * the file or the line range is unavailable the quote is left empty and the
 * plugin will downgrade the finding to `needs_check` — which is itself an
 * honest signal that the fixture could not supply that evidence.
 */
export function quoteLines(sources, file, from, to) {
  const text = sources[file];
  if (text === undefined) return '';
  const lines = text.split('\n');
  if (from < 1 || to > lines.length) return '';
  return lines.slice(from - 1, to).join('\n');
}

/**
 * Interleave two lists so that truncating the result drops the labels
 * evenly.
 *
 * `buildFindings` produces all positives first and all negatives last. If
 * the candidate cap is then applied with a plain `slice`, every negative
 * is dropped before any positive — the oracle would systematically
 * under-report the plugin's false positives, which is the one quantity
 * the self-check exists to verify. A real model cannot know which
 * candidates are positives and which are negatives, so it never truncates
 * along that line; the oracle should not either.
 *
 * The order within each label is preserved, so the result stays
 * deterministic.
 */
export function interleaveByLabel(items) {
  const positives = items.filter(i => i.kind === 'positive');
  const negatives = items.filter(i => i.kind !== 'positive');
  const out = [];
  for (let i = 0; i < Math.max(positives.length, negatives.length); i += 1) {
    if (i < positives.length) out.push(positives[i]);
    if (i < negatives.length) out.push(negatives[i]);
  }
  return out;
}

export class OracleAdapter extends LlmAdapter {
  calls = [];
  /**
   * Ground-truth comments the oracle could not report because the plugin's
   * candidate cap was reached. Recorded rather than dropped silently: a
   * non-zero count means the self-check did not cover the whole ground
   * truth, and the report has to say so.
   */
  droppedCandidates = 0;
  droppedCandidateIds = [];

  /**
   * @param {object} options
   * @param {object} options.pr          the PR record (positives / negatives)
   * @param {string} options.cwd         the fixture directory to read sources from
   */
  constructor({ pr, cwd = null }) {
    super();
    this.pr = pr;
    this.cwd = cwd;
    this.sources = {};
    this.planned = [];
    this.built = false;
  }

  /**
   * Load the working-tree contents of the files the ground truth refers to.
   *
   * These are the same bytes the plugin's snapshot is built from, so a quote
   * taken from here passes the plugin's evidence gate. Files that cannot be
   * read are simply absent, and the oracle falls back to an empty quote.
   */
  async loadSources() {
    if (Object.keys(this.sources).length) return this.sources;
    const files = new Set([
      ...(this.pr.positives ?? []).map(i => i.path),
      ...(this.pr.negatives ?? []).map(i => i.path),
    ]);
    for (const file of files) {
      if (!this.cwd) break;
      try {
        this.sources[file] = await readFile(path.join(this.cwd, file), 'utf8');
      } catch {
        // A file the fixture could not supply is left out; the oracle then
        // produces an unverifiable finding, which the plugin downgrades.
      }
    }
    return this.sources;
  }

  /** The findings this oracle will report, in a stable order. */
  buildFindings() {
    if (this.built) return this.planned;
    this.built = true;
    const planned = [];
    let index = 0;

    const add = (item, kind) => {
      index += 1;
      const from = Number(item.fromLine);
      const to = Number(item.toLine);
      const file = String(item.path);
      const range = from <= to ? [from, to] : [to, from];
      const quote = quoteLines(this.sources, file, range[0], range[1]);
      planned.push({
        id: `FD-${String(index).padStart(3, '0')}`,
        kind,
        gtId: item.gtId,
        file,
        range,
        category: gtToPluginCategory(item.category),
        gtCategory: item.category,
        quote,
        // The description and the trigger condition must be unique per
        // finding: the plugin de-duplicates candidates by fingerprint
        // (file + normalised description) and by (file, category, trigger
        // condition). Identical descriptions would collapse several distinct
        // ground-truth comments into one issue.
        description: `oracle ${kind} ${item.gtId}`,
        triggerCondition: `oracle trigger ${item.gtId}`,
        reasoning: `Oracle ${kind} derived from ground truth ${item.gtId}.`,
      });
    };

    for (const item of this.pr.positives ?? []) add(item, 'positive');
    for (const item of this.pr.negatives ?? []) add(item, 'negative');
    this.planned = planned;
    return planned;
  }

  async *stream(options) {
    await this.loadSources();
    const prompt = options.messages?.[0]?.content?.[0]?.text ?? '';

    // The prompt template itself contains a `{...}` example, so the JSON
    // payload cannot be located by searching for the first brace. The plugin
    // appends the payload directly after the constant template, so the
    // payload starts at the template's length.
    const isScan = prompt.startsWith(INITIAL_SCAN_PROMPT);
    const templateLength = isScan ? INITIAL_SCAN_PROMPT.length : VERIFY_FINDING_PROMPT.length;
    let input = {};
    try { input = JSON.parse(prompt.slice(templateLength)); } catch { input = {}; }

    let body;

    if (isScan) {
      const batchFiles = new Set((input.changes ?? []).map(c => c.file));
      const wanted = this.buildFindings().filter(f => batchFiles.has(f.file));
      // The plugin caps the candidate list it accepts (`maxCandidates`,
      // default 20) and *aborts the whole review* when the model exceeds
      // it. A well-behaved model stays within the cap it was told about,
      // so the oracle does too — otherwise the oracle would be measuring
      // the plugin's abort behaviour instead of the pipeline.
      //
      // The cap is read from the scan prompt, which carries it as
      // `maxCandidates`. Anything beyond the cap is dropped and recorded
      // on the instance, so the run can report it rather than lose it
      // silently.
      //
      // The candidates are interleaved by label before truncation.
      // `buildFindings` lists all positives first and all negatives last,
      // so a plain `slice(0, cap)` would drop negatives preferentially
      // whenever a batch has more ground truth than the cap allows — the
      // oracle would then understate the plugin's false positives, which
      // is exactly the quantity the oracle exists to verify. A real model
      // has no idea which candidates are positives and which are
      // negatives, so it cannot and does not truncate along that line.
      const interleaved = interleaveByLabel(wanted);
      const cap = Number(input.maxCandidates) > 0 ? Number(input.maxCandidates) : 20;
      const emitted = interleaved.slice(0, cap);
      if (interleaved.length > emitted.length) {
        this.droppedCandidates += interleaved.length - emitted.length;
        this.droppedCandidateIds.push(...interleaved.slice(cap).map(f => f.gtId));
      }
      this.calls.push({ phase: 'scan', files: [...batchFiles] });
      body = emitted.map(f => ({
        id: f.id,
        location: { file: f.file, lineRange: f.range, side: 'after' },
        description: f.description,
        reasoning: f.reasoning,
        verification_points: [`confirm ${f.kind}`],
        business_dependent: false,
      }));
    } else {
      // Verification phase: the finding under review is named in the prompt.
      const finding = input.finding ?? {};
      // The lookup must match the *whole* line range, not just its start.
      //
      // Two ground-truth comments can share a start line and differ in their
      // end (one covers a single line, one covers a range). Matching on the
      // start alone would answer the wrong comment's question, and the
      // plugin would then see two identical issues and merge them — which
      // would look like a plugin defect but is the oracle's.
      //
      // Location alone is not enough either: a positive and a negative can
      // sit on the *same* range, and the oracle has to answer each of them
      // differently. The plugin's verify prompt carries the finding's
      // `description`, which the oracle makes unique per ground-truth
      // comment, so that is the discriminator.
      const range = finding?.location?.lineRange ?? [];
      const planned = this.buildFindings().find(f => {
        if (f.file !== finding?.location?.file) return false;
        if (f.range[0] !== range[0] || f.range[1] !== range[1]) return false;
        if (typeof finding?.description === 'string' && finding.description.includes(f.gtId)) return true;
        // Without a usable description, fall back to the first candidate
        // at this location.
        return !this.buildFindings().some(g => g !== f
          && g.file === f.file && g.range[0] === f.range[0] && g.range[1] === f.range[1]
          && typeof finding?.description === 'string' && finding.description.includes(g.gtId));
      });
      this.calls.push({ phase: 'verify', file: finding?.location?.file });
      if (!planned) {
        body = {
          verdict: 'false_positive',
          category: 'correctness',
          rationale: 'oracle: no matching ground truth',
          location: finding?.location,
          code_evidence: [],
        };
      } else {
        body = {
          verdict: 'confirmed',
          category: planned.category,
          title: planned.description,
          rationale: `oracle: matches ground truth ${planned.gtId}`,
          location: { file: planned.file, lineRange: planned.range, side: 'after' },
          trigger_condition: planned.triggerCondition,
          error_process: `oracle error process ${planned.gtId}`,
          actual_impact: `oracle actual impact ${planned.gtId}`,
          verification_method: 'oracle',
          suggested_fix: 'oracle suggested fix',
          priority: 'medium',
          business_dependent: false,
          code_evidence: planned.quote
            ? [{ file: planned.file, lineRange: planned.range, side: 'after', quote: planned.quote }]
            : [],
        };
      }
    }

    const text = JSON.stringify(body);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}
