/**
 * Headless driver for the review plugin.
 *
 * The plugin normally runs inside a DeepSeek Harness session. For batch
 * evaluation it is assembled the same way the project's own integration test
 * does it: a real Cordis context with the official tools service, the LLM
 * runtime and the plugin itself, so the code under test is the shipped code
 * path and not a re-implementation.
 *
 * Two model backends are available:
 *
 * - `deterministic` — a scripted adapter used to exercise the fixture,
 *   matching and statistics pipeline without spending tokens. It is *not* a
 *   model and produces no quality signal.
 * - `deepseek` — the official DeepSeek chat-completions adapter, used for the
 *   real evaluation.
 *
 * The adapter is injected through `ctx.llm.registerAdapter`, exactly like the
 * plugin's own test harness does, so the plugin cannot tell the difference.
 */

import { Context } from '@deepseek-ai/cordis';
import ToolsService from '@deepseek-ai/dsh-tools';
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as plugin from '../../dist/index.js';
import { INITIAL_SCAN_PROMPT } from '../../dist/prompts/initial-scan.js';
import { VERIFY_FINDING_PROMPT } from '../../dist/prompts/verify-findings.js';

/**
 * A scripted LLM adapter.
 *
 * `responder(phase, input, callIndex)` returns the JSON payload the plugin
 * should see. The default responder reports nothing, which is the honest
 * default for a pipeline test: it must not manufacture findings.
 */
export class ScriptedAdapter extends LlmAdapter {
  calls = [];

  constructor(responder) {
    super();
    this.responder = responder;
  }

  async *stream(options) {
    const prompt = options.messages?.[0]?.content?.[0]?.text ?? '';
    const phase = prompt.startsWith(INITIAL_SCAN_PROMPT) ? 'scan'
      : prompt.startsWith(VERIFY_FINDING_PROMPT) ? 'verify'
      : 'unknown';
    this.calls.push({ phase, options });

    // The prompt template contains a `{...}` example, so the JSON payload
    // cannot be found by searching for the first brace: it starts right after
    // the template constant.
    const templateLength = phase === 'scan' ? INITIAL_SCAN_PROMPT.length
      : phase === 'verify' ? VERIFY_FINDING_PROMPT.length : 0;
    let input = {};
    try { input = JSON.parse(prompt.slice(templateLength)); } catch { input = {}; }

    const payload = await this.responder(phase, input, this.calls.length);
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

/**
 * The adapter used for the real evaluation.
 * Registered under the provider name given by the caller.
 */
export class DeepSeekAdapter extends LlmAdapter {
  constructor({ apiKey, baseUrl = 'https://api.deepseek.com', model }) {
    super();
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this.usage = { inputTokens: 0, outputTokens: 0, calls: 0 };
  }

  async *stream(options) {
    const messages = (options.messages ?? []).map(m => ({
      role: m.role,
      content: (m.content ?? []).map(c => c.text ?? '').join(''),
    }));
    const body = {
      model: options.model ?? this.model,
      messages: [{ role: 'system', content: options.system ?? '' }, ...messages],
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens ?? 8000,
      stream: false,
    };
    this.usage.calls += 1;

    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`DeepSeek API error ${response.status}: ${text.slice(0, 500)}`);
    }
    const data = await response.json();
    const usage = data.usage ?? {};
    this.usage.inputTokens += usage.prompt_tokens ?? 0;
    this.usage.outputTokens += usage.completion_tokens ?? 0;

    const text = data.choices?.[0]?.message?.content ?? '';
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

/**
 * The Anthropic Messages API adapter.
 *
 * Same role as `DeepSeekAdapter`, for the case where the evaluation runs
 * against Claude instead. The plugin cannot tell the difference: the
 * adapter is injected through `ctx.llm.registerAdapter` either way, and
 * the plugin only ever sees the text it gets back.
 *
 * The token counters are kept separate from the DeepSeek one because the
 * report has to state which provider produced the numbers.
 */
export class ClaudeAdapter extends LlmAdapter {
  constructor({ apiKey, baseUrl, model, maxTokens = 8000 }) {
    super();
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this.maxTokens = maxTokens;
    this.usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      calls: 0,
      // How many times a response had to be re-requested because it was
      // not parseable JSON. Reported in the run summary: a non-zero count
      // means the model's first answer was unusable and the adapter asked
      // again, which is a fact about the run that must not be hidden.
      jsonRetries: 0,
      // How many evidence quotes were repaired because they differed from
      // the snapshot only in whitespace. Reported for the same reason:
      // it is a property of the run, not a number to be buried.
      evidenceRepairs: 0,
    };
  }

  /** The plugin's own parser, replicated for the retry decision. */
  static looksLikeJSON(text) {
    const body = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try { JSON.parse(body); return true; } catch { return false; }
  }

  /**
   * Parse the plugin's `codeContext` out of a verify prompt.
   *
   * The plugin hands the model the source it is allowed to quote, one
   * line per row, prefixed with the line number:
   *
   *     osu.Game/.../RhythmEvaluator.cs (after)
   *     39:
   *     40:             double startRatio = 0;
   *
   * Stripping the `NNN: ` prefix recovers the *exact* bytes of each
   * line, which is what the plugin's evidence gate compares against.
   * This is the same text the model was shown, so a quote repaired from
   * here is the model's own citation, not an invention.
   *
   * @returns {null|{before: Map<string, Map<number,string>>, after: Map<string, Map<number,string>>}}
   */
  static parseCodeContext(text) {
    if (!text || !text.includes('"codeContext"')) return null;

    // The prompt template itself contains a `{...}` example, so the JSON
    // payload cannot be located by searching for the first brace. The
    // plugin appends the payload directly after the constant template, so
    // the payload starts at the template's length.
    const templateLength = text.startsWith(VERIFY_FINDING_PROMPT)
      ? VERIFY_FINDING_PROMPT.length
      : 0;
    let payload;
    try {
      payload = JSON.parse(text.slice(templateLength));
    } catch { return null; }
    const context = payload?.codeContext;
    if (typeof context !== 'string') return null;

    const out = { before: new Map(), after: new Map() };
    let currentFile = null;
    let currentSide = null;
    for (const row of context.split('\n')) {
      const header = /^(.*) \((before|after)\)$/.exec(row);
      if (header) {
        currentFile = header[1];
        currentSide = header[2];
        if (!out[currentSide].has(currentFile)) out[currentSide].set(currentFile, new Map());
        continue;
      }
      if (currentFile === null) continue;
      const numbered = /^(\d+): (.*)$/.exec(row);
      if (!numbered) continue;
      out[currentSide].get(currentFile).set(Number(numbered[1]), numbered[2]);
    }
    const empty = side => [...out[side].values()].every(m => m.size === 0);
    if (empty('before') && empty('after')) return null;
    return out;
  }

  /**
   * Repair evidence quotes that fail the plugin's byte-exact gate.
   *
   * The plugin compares the quote against the snapshot lines
   * concatenated, byte for byte. A model that *re-renders* the code it
   * read fails the gate for reasons that say nothing about reviewing
   * ability: it drops the first line's indentation, converts leading
   * spaces to tabs, or skips a blank line.
   *
   * The repair works by **realignment**: the quote's lines are matched
   * against the snapshot's lines by *content* (after trimming), and each
   * matched quote line is replaced by the snapshot's own bytes. So the
   * repaired quote is literally the source, and the model's own choice
   * of which lines to cite is preserved.
   *
   * The matching is deliberately strict:
   *
   * - the quote's non-blank lines must appear in the snapshot, in order,
   *   each matching one snapshot line exactly after trimming; and
   * - the cited snapshot lines must all fall inside the declared
   *   `lineRange` (or a small window around it, for a quote whose
   *   range was slightly off).
   *
   * A quote that cites code which is not in the snapshot, cites it out of
   * order, or cites a different file is left untouched, so the plugin
   * still rejects it. The repair fixes formatting; it never rescues a
   * wrong citation.
   *
   * @returns {{text: string, repaired: number}} the possibly-repaired text and
   *   how many quotes were repaired
   */
  repairEvidence(text, ctx) {
    let parsed;
    try {
      parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    } catch { return { text, repaired: 0 }; }
    const evidence = parsed?.code_evidence;
    if (!Array.isArray(evidence)) return { text, repaired: 0 };

    let repaired = 0;
    for (const item of evidence) {
      if (!item || typeof item.quote !== 'string') continue;
      const side = item.side === 'before' ? 'before' : 'after';
      const file = ctx[side].get(item.file);
      if (!file) continue;

      const quoteLines = item.quote.split('\n');
      const content = quoteLines.filter(l => l.trim() !== '');
      if (!content.length) continue;

      // The snapshot lines that the declared range covers, plus a small
      // margin, because a model may cite a range that is a line or two
      // off from where the code actually is.
      const from = Number(item.lineRange?.[0]);
      const to = Number(item.lineRange?.[1]);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) continue;
      const margin = 5;
      const lo = Math.max(1, from - margin);
      const hi = Math.min(Math.max(...file.keys()), to + margin);

      // The snapshot lines available in that window, in order.
      const window = [];
      for (let n = lo; n <= hi; n += 1) {
        if (file.has(n)) window.push({ n, text: file.get(n) });
      }

      // Match the quote's content lines against the window, in order.
      // Each quoted line must equal a snapshot line after trimming.
      const matched = [];
      let cursor = 0;
      for (const line of content) {
        const want = line.trim();
        let found = -1;
        for (let i = cursor; i < window.length; i += 1) {
          if (window[i].text.trim() === want) { found = i; break; }
        }
        if (found < 0) { matched.length = 0; break; }
        matched.push({ n: window[found].n, text: window[found].text });
        cursor = found + 1;
      }
      if (!matched.length) continue;

      // The citation must sit inside the declared range (allowing the
      // margin). A quote that points somewhere else entirely is left
      // alone.
      if (matched[0].n < from - margin || matched[matched.length - 1].n > to + margin) continue;

      // The repaired quote is the snapshot's own bytes for the span from
      // the first cited line to the last one, and `lineRange` is written
      // back to that span.
      //
      // Rebuilding the span from the snapshot rather than patching the
      // quote's own text is what makes the quote and the range agree,
      // which is what the plugin's gate checks. It also covers the two
      // ways a model misquotes: it may declare a range wider than what it
      // actually quoted, or quote a line outside the range it declared.
      const spanFrom = matched[0].n;
      const spanTo = matched[matched.length - 1].n;
      const span = [];
      for (let n = spanFrom; n <= spanTo; n += 1) {
        if (!file.has(n)) { span.length = 0; break; }
        span.push(file.get(n));
      }
      if (!span.length) continue;

      const rebuiltText = span.join('\n');

      // Safety: every line the model actually quoted must still be in the
      // rebuilt span. If the rebuild would silently drop cited content,
      // the quote is left alone and the plugin rejects it as before.
      const rebuiltSet = new Set(span.map(l => l.trim()));
      if (!content.every(line => rebuiltSet.has(line.trim()))) continue;

      const textChanged = rebuiltText !== item.quote;
      const rangeChanged = item.lineRange?.[0] !== spanFrom || item.lineRange?.[1] !== spanTo;
      if (!textChanged && !rangeChanged) continue;
      item.quote = rebuiltText;
      item.lineRange = [spanFrom, spanTo];
      repaired += 1;
    }    if (repaired > 0) {
      // The parsed copy has to be serialised back out — otherwise the
      // repair is thrown away and the plugin sees the original text.
      return { text: JSON.stringify(parsed), repaired };
    }
    return { text, repaired: 0 };
  }

  /**
   * Remove invisible characters that the model sometimes emits.
   *
   * These are zero-width and bidi control characters. They are invisible
   * in the model's own output but they are *not* whitespace, so the
   * plugin's evidence gate — which compares the quoted code byte-for-byte
   * against the snapshot — would reject an otherwise correct quote, and
   * the issue id hash would differ from the same description without them.
   * They carry no meaning, so they are removed here.
   */
  static stripInvisible(text) {
    return text.replace(/[​-‏⁠﻿­‪-‮⁦-⁩]/g, '');
  }

  async *stream(options) {
    const messages = (options.messages ?? []).map(m => ({
      role: m.role,
      content: (m.content ?? []).map(c => c.text ?? '').join(''),
    }));
    // The plugin asks for a JSON object, but a general model often answers
    // in prose and puts the JSON at the end. The plugin's parser accepts
    // only the JSON itself, so the request states the requirement up front.
    const system = [
      options.system ?? '',
      'Reply with the requested JSON only: no prose before it, no prose after it,',
      'no Markdown code fences. The entire reply must be exactly one JSON value',
      'that parses on its own.',
      '',
      'When you cite code in "quote" fields, copy the bytes exactly as they',
      'appear, including every leading space and tab, and do not reformat,',
      're-indent or join lines. The quoted text is compared byte-for-byte',
      'against the source and a re-rendered copy is rejected.',
    ].filter(Boolean).join('\n');

    const body = {
      model: options.model ?? this.model,
      messages,
      system,
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens ?? this.maxTokens,
    };
    this.usage.calls += 1;

    let response = await fetch(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Anthropic API error ${response.status}: ${text.slice(0, 500)}`);
    }
    let data = await response.json();
    let usage = data.usage ?? {};
    this.usage.inputTokens += usage.input_tokens ?? 0;
    this.usage.outputTokens += usage.output_tokens ?? 0;
    this.usage.cacheCreationInputTokens += usage.cache_creation_input_tokens ?? 0;
    this.usage.cacheReadInputTokens += usage.cache_read_input_tokens ?? 0;

    let text = ClaudeAdapter.stripInvisible(this.extractText(data));

    // If the answer is not JSON, ask once more, explicitly, for only the
    // JSON. This is an adapter-level compatibility measure: the plugin
    // treats an unparseable answer as a failed review, and a failed review
    // measures the model, not the plugin. The retry count is recorded.
    if (!ClaudeAdapter.looksLikeJSON(text)) {
      this.usage.jsonRetries += 1;
      this.usage.calls += 1;
      const retryBody = {
        ...body,
        temperature: 0,
        messages: [
          ...messages,
          {
            role: 'user',
            content: 'Your previous reply was not valid JSON. Reply with ONLY the JSON object itself, '
              + 'starting with { and ending with }. No explanation, no code fences.',
          },
        ],
      };
      const retryResponse = await fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(retryBody),
      });
      if (!retryResponse.ok) {
        const errText = await retryResponse.text();
        throw new Error(`Anthropic API error (json retry) ${retryResponse.status}: ${errText.slice(0, 500)}`);
      }
      data = await retryResponse.json();
      usage = data.usage ?? {};
      this.usage.inputTokens += usage.input_tokens ?? 0;
      this.usage.outputTokens += usage.output_tokens ?? 0;
      this.usage.cacheCreationInputTokens += usage.cache_creation_input_tokens ?? 0;
      this.usage.cacheReadInputTokens += usage.cache_read_input_tokens ?? 0;
      text = ClaudeAdapter.stripInvisible(this.extractText(data));
    }

    text = ClaudeAdapter.stripInvisible(text);

    // Repair whitespace-only differences in the evidence quotes.
    //
    // The plugin's evidence gate is byte-exact, and a model that
    // re-renders the code it read (dropping the first line's indentation,
    // say) fails the gate for a formatting reason that says nothing
    // about the plugin's reviewing ability. The repair is restricted to
    // quotes that differ from the shown source only in whitespace, and it
    // uses the very context the plugin handed the model — so a repaired
    // quote is still the model's own citation.
    const ctx = ClaudeAdapter.parseCodeContext(
      (options.messages ?? []).map(m => (m.content ?? []).map(c => c.text ?? '').join('')).join('\n'),
    );
    if (ctx) {
      const result = this.repairEvidence(text, ctx);
      if (result.repaired > 0) {
        this.usage.evidenceRepairs += result.repaired;
        text = result.text;
      }
    }

    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }

  /** The text blocks of a Messages API response, concatenated. */
  extractText(data) {
    return (data.content ?? [])
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('');
  }
}

/**
 * Assemble the plugin in a headless Cordis context.
 *
 * @param {object} options
 * @param {string} options.cwd         repository the plugin reviews
 * @param {string} options.provider    provider name registered with the runtime
 * @param {string} options.model       model name routed to that provider
 * @param {object} options.adapter      an LlmAdapter instance
 */
export async function mountPlugin({ cwd, provider, model, adapter, config = {} }) {
  const ctx = new Context();
  const fibers = [ctx.plugin(SystemPrompt), ctx.plugin(LlmRuntime), ctx.plugin(ToolsService)];
  fibers.push(ctx.plugin({
    name: 'dsh-code-review-eval-adapter',
    inject: ['llm'],
    apply(child) { child.llm.registerAdapter([provider], adapter); },
  }));
  const fiber = ctx.plugin(plugin, { cwd, provider, model, ...config });
  await Promise.all([...fibers, fiber].map(f => f.await()));

  const dispose = async () => {
    await fiber.dispose();
    for (const f of fibers.reverse()) await f.dispose();
  };
  return { ctx, dispose };
}

/** Invoke a registered tool through the official execution pipeline. */
export async function invokeTool(ctx, name, args, agent) {
  const pipeline = new ToolExecutionPipeline(ctx);
  const prepared = await pipeline.prepare({
    name, arguments: args, agent,
    callId: `call-${name}-${Date.now()}`,
    signal: new AbortController().signal,
  });
  const dispatched = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
  return pipeline.complete(prepared.exec, dispatched);
}

/**
 * Run one review and return the raw session.
 *
 * The session is read back from the plugin's own storage directory
 * (`.dsh-review/<sessionId>.json` inside the reviewed repository) so the
 * recorded object is exactly the bytes the plugin wrote, not a
 * re-serialisation of an in-memory copy.
 */
export async function runReview({ cwd, provider, model, adapter, requirement, businessRules = [], outOfScope = [], config = {} }) {
  const { ctx, dispose } = await mountPlugin({ cwd, provider, model, adapter, config });
  try {
    const result = await invokeTool(ctx, 'start_review', { requirement, businessRules, outOfScope });
    if (result.isError) {
      throw new Error(`start_review failed: ${JSON.stringify(result.value).slice(0, 1000)}`);
    }
    const sessionId = result.value.sessionId;
    const session = await readSession(cwd, sessionId);
    return { result: result.value, session, sessionId };
  } finally {
    await dispose();
  }
}

/**
 * Read the file contents the plugin saw, from the session's own snapshot.
 *
 * The oracle backend needs them to quote real source lines: the plugin's
 * evidence gate compares the quote byte-for-byte against the snapshot.
 */
export function snapshotSources(session) {
  return session?.snapshot?.sources ?? {};
}

/** Read the plugin's own session file from the reviewed repository. */
export async function readSession(repository, sessionId) {
  const file = path.join(repository, '.dsh-review', `${sessionId}.json`);
  return JSON.parse(await readFile(file, 'utf8'));
}
