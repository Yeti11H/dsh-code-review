#!/usr/bin/env node
/**
 * Batch runner for the AACR-Bench evaluation.
 *
 * ```
 * node eval/run.mjs --split dev --limit 3 --backend deterministic
 * node eval/run.mjs --split dev --backend deepseek --model deepseek-chat
 * ```
 *
 * The runner is resumable: every PR writes its own directory under
 * `eval/out/<split>/<prId>/`, and a PR whose output is already complete is
 * skipped unless `--force` is given.
 *
 * Per PR the runner writes:
 *
 *   meta.json      prId, language, commits, timing, status, skip reason
 *   session.json   the plugin's own session file, byte-for-byte
 *   findings.json  the plugin's findings, normalised
 *   match.json     the match result against the ground truth
 *
 * All numbers in the report are computed from these files by `report.mjs`.
 */

import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RepoCache } from './lib/repo-cache.mjs';
import { buildFixture, removeFixture, writeFixtureMeta, totalChangedLines } from './lib/fixture.mjs';
import { extractFindings, matchFindings } from './lib/match.mjs';
import { ScriptedAdapter, DeepSeekAdapter, ClaudeAdapter, runReview } from './lib/harness.mjs';
import { OracleAdapter } from './lib/oracle.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const datasetPath = path.join(here, 'dataset', 'aacr.jsonl');
const splitPath = path.join(here, 'dataset', 'split.json');
const outRoot = path.join(here, 'out');
const fixtureRoot = path.join(here, '..', 'eval', 'repos', 'fixtures');

function parseArgs(argv) {
  const args = {
    split: 'dev',
    limit: null,
    backend: 'deterministic',
    model: null,
    provider: 'eval',
    apiKey: process.env.DEEPSEEK_API_KEY ?? null,
    baseUrl: process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com',
    // The Claude backend reads its own credentials from the environment.
    // `ANTHROPIC_AUTH_TOKEN` is the variable the Claude Code CLI itself
    // uses; `ANTHROPIC_API_KEY` is accepted as an alternative.
    anthropicToken: process.env.ANTHROPIC_AUTH_TOKEN ?? process.env.ANTHROPIC_API_KEY ?? null,
    anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com',
    tolerance: 3,
    force: false,
    keepFixtures: false,
    out: null,
    scoped: true,
    repos: null,
    prs: null,
    // Raised `maxPromptChars`, for the oracle pipeline check only.
    //
    // The plugin aborts a review with "Prompt budget exceeded" when its
    // scan prompt does not fit. That is a genuine plugin limitation and
    // the real evaluation must run at the default limit to measure it.
    // The oracle check, though, is validating the *pipeline*, so it may
    // raise the limit to let the run finish. Any run that uses this is
    // recorded as non-default in `meta.json`.
    promptBudget: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--split') args.split = next();
    else if (a === '--limit') args.limit = Number(next());
    else if (a === '--backend') args.backend = next();
    else if (a === '--model') args.model = next();
    else if (a === '--provider') args.provider = next();
    else if (a === '--tolerance') args.tolerance = Number(next());
    else if (a === '--repos') args.repos = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--prs') args.prs = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--force') args.force = true;
    else if (a === '--keep-fixtures') args.keepFixtures = true;
    else if (a === '--out') args.out = next();
    else if (a === '--prompt-budget') args.promptBudget = Number(next());
    else if (a === '--scoped') args.scoped = true;
    else if (a === '--unscoped') args.scoped = false;
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

function printHelp() {
  console.log(`Usage: node eval/run.mjs [options]

  --split <dev|test>       which split to run (default dev)
  --limit <n>              run at most n PRs
  --backend <deterministic|deepseek|claude|oracle>
                         deterministic = scripted adapter, no quality signal;
                         oracle = answers from the ground truth, for pipeline
                         validation only (must score Precision/Recall 1.0);
                         deepseek = the real model via DeepSeek;
                         claude = the real model via the Anthropic API
                         (reads ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL)
  --model <name>           model id for the deepseek / claude backend
  --provider <name>        provider name registered with the runtime
  --tolerance <n>          line tolerance for matching (default 3)
  --repos <a,b>            only PRs from these repositories
  --prs <id,id>            only these PR ids
  --force                  re-run PRs that already have output
  --keep-fixtures          keep the git worktrees after the run
  --out <name>             write to eval/out/<name> instead of eval/out/<split>
`);
}

async function loadCorpus() {
  const prs = (await readFile(datasetPath, 'utf8'))
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const split = JSON.parse(await readFile(splitPath, 'utf8'));
  return { prs, split };
}

/** Approximate the token count of the model's requests and responses. */
export function estimateTokens(session) {
  let chars = 0;
  for (const call of session?.calls ?? []) {
    chars += (call.system?.length ?? 0) + (call.prompt?.length ?? 0) + (call.response?.length ?? 0);
  }
  // ~4 characters per token is the usual English approximation; CJK is
  // denser, so the estimate is an upper bound for Chinese text.
  return Math.round(chars / 4);
}

async function runOne(pr, { cache, args, outDir }) {
  const meta = {
    prId: pr.prId,
    repo: pr.repo,
    language: pr.language,
    prCategory: pr.prCategory,
    sourceCommit: pr.sourceCommit,
    targetCommit: pr.targetCommit,
    datasetChangeLineCount: pr.changeLineCount,
    // The model that produced this PR's findings. A Precision/Recall
    // figure is meaningless without it, so it is recorded per PR, not
    // only in the run summary.
    model: args.model ?? null,
    backend: args.backend ?? 'scripted',
    status: 'pending',
    startedAt: new Date().toISOString(),
  };

  try {
    if (!cache.hasArchive(pr.repo)) {
      meta.status = 'skipped';
      meta.skipReason = 'no snapshot archive published for this repository';
      return meta;
    }

    await cache.prepare(pr.repo);
    const repoPath = cache.worktreePath(pr.repo);
    const destDir = path.join(fixtureRoot, pr.repo.replace('/', '__'), `pr-${pr.prNumber}`);
    const fixture = await buildFixture({ pr, repoPath, destDir, scoped: args.scoped });

    meta.fixtureChangedLines = totalChangedLines(fixture.diffStat);
    meta.headCommit = fixture.headCommit;
    meta.requirement = fixture.requirement;
    meta.groundTruthPaths = fixture.groundTruthPaths;

    const adapter = args.backend === 'deepseek'
      ? new DeepSeekAdapter({ apiKey: args.apiKey, baseUrl: args.baseUrl, model: args.model })
      : args.backend === 'claude'
        ? new ClaudeAdapter({
          apiKey: args.anthropicToken,
          baseUrl: args.anthropicBaseUrl,
          model: args.model ?? 'claude-opus-5-5',
        })
        : args.backend === 'oracle'
          ? new OracleAdapter({ pr, cwd: fixture.path })
          : new ScriptedAdapter(async phase => (phase === 'scan' ? [] : null));

    const started = Date.now();
    let review;
    const reviewConfig = args.promptBudget ? { maxPromptChars: args.promptBudget } : {};
    try {
      review = await runReview({
        cwd: fixture.path,
        provider: args.provider,
        model: args.model ?? 'eval-model',
        adapter,
        requirement: fixture.requirement,
        config: reviewConfig,
      });
    } catch (error) {
      meta.status = 'failed';
      meta.error = error.message;
      meta.elapsedMs = Date.now() - started;
      return meta;
    }
    meta.elapsedMs = Date.now() - started;

    const session = review.session;
    const findings = extractFindings(session);
    const match = matchFindings({
      findings,
      pr,
      tolerance: args.tolerance,
      omissions: session?.snapshot?.omissions ?? [],
      sources: session?.snapshot?.sources ?? null,
    });

    meta.status = 'completed';
    meta.sessionId = review.session.id;
    meta.sessionStatus = session?.status ?? null;
    // The oracle records the ground-truth comments it could not offer the
    // plugin because the plugin's own `maxCandidates` cap was reached.
    // That is the plugin's behaviour, not a pipeline artefact, so it is
    // reported rather than hidden.
    meta.oracleDroppedCandidates = adapter instanceof OracleAdapter
      ? { count: adapter.droppedCandidates, gtIds: adapter.droppedCandidateIds }
      : null;
    // A session can end in `failed` without the tool call raising: the
    // plugin records the failure in its own session file. Both facts are
    // recorded, because "the review produced nothing" and "the review
    // ran and produced findings" are very different rows in a report.
    meta.sessionError = session?.error ?? null;
    meta.configNonDefault = args.promptBudget
      ? { maxPromptChars: args.promptBudget }
      : null;
    meta.rounds = session?.rounds?.length ?? 0;
    meta.modelCalls = session?.calls?.length ?? 0;
    meta.estimatedTokens = estimateTokens(session);
    // The provider's own counters, when the adapter has them. The
    // character-based estimate above is what the earlier stages reported,
    // so it is kept for comparability; the real numbers are what the
    // provider billed, and the two differ (the estimate ignores system
    // prompts the provider counts, and treats CJK as 4 chars/token when
    // the provider bills ~1.5).
    if (adapter.usage) {
      meta.usage = { ...adapter.usage };
      meta.billedTokens = (adapter.usage.inputTokens ?? 0)
        + (adapter.usage.outputTokens ?? 0)
        + (adapter.usage.cacheCreationInputTokens ?? 0)
        + (adapter.usage.cacheReadInputTokens ?? 0);
    }
    meta.findingsRaw = findings.length;
    meta.findingsConfirmed = findings.filter(f => f.verdict === 'confirmed').length;
    meta.findingsNeedsCheck = findings.filter(f => f.verdict === 'needs_check').length;
    meta.findingsFalsePositive = findings.filter(f => f.verdict === 'false_positive').length;
    meta.omissions = session?.snapshot?.omissions?.length ?? 0;

    await writeFile(path.join(outDir, 'session.json'), JSON.stringify(session, null, 2) + '\n');
    await writeFile(path.join(outDir, 'findings.json'), JSON.stringify(findings, null, 2) + '\n');
    await writeFile(path.join(outDir, 'match.json'), JSON.stringify({
      ...match,
      language: pr.language,
      rounds: meta.rounds,
      elapsedMs: meta.elapsedMs,
      estimatedTokens: meta.estimatedTokens,
      // The provider's own counters, so the report can state what was
      // actually billed rather than only the character-based estimate.
      billedTokens: meta.billedTokens ?? null,
      usage: meta.usage ?? null,
      jsonRetries: meta.usage?.jsonRetries ?? null,
      evidenceRepairs: meta.usage?.evidenceRepairs ?? null,
      // The session's own status and error travel with the match result so
      // the report can tell a PR that was reviewed and found nothing from
      // a PR whose review never completed.
      sessionStatus: meta.sessionStatus,
      sessionError: meta.sessionError,
      configNonDefault: meta.configNonDefault,
      oracleDroppedCandidates: meta.oracleDroppedCandidates,
    }, null, 2) + '\n');
    await writeFixtureMeta(fixture, outDir);

    if (!args.keepFixtures) await removeFixture(fixture, repoPath);
    return meta;
  } catch (error) {
    meta.status = 'skipped';
    meta.skipReason = error.message;
    return meta;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { prs, split } = await loadCorpus();

  let selected = split[args.split] ?? [];
  const ids = new Set(selected);
  let corpus = prs.filter(p => ids.has(p.prId));
  if (args.repos) corpus = corpus.filter(p => args.repos.includes(p.repo));
  if (args.prs) corpus = corpus.filter(p => args.prs.includes(p.prId));
  if (args.limit) corpus = corpus.slice(0, args.limit);

  console.log(`== run: split=${args.split} backend=${args.backend} tolerance=${args.tolerance} ==`);
  console.log(`   PRs selected: ${corpus.length}`);

  const cache = new RepoCache({
    cacheDir: path.join(repoRoot, 'eval', 'repos'),
    checksumsFile: path.join(here, 'dataset', 'raw', 'repos_SHA256SUMS'),
  });
  await cache.init();

  const splitOut = path.join(outRoot, args.out ?? args.split);
  await mkdir(splitOut, { recursive: true });

  const summary = [];
  let skipped = 0;
  let completed = 0;
  let failed = 0;
  let tokens = 0;
  let elapsed = 0;

  for (const pr of corpus) {
    const outDir = path.join(splitOut, pr.prId.replace('/', '__').replace('#', '__'));
    await mkdir(outDir, { recursive: true });

    const doneMarker = path.join(outDir, 'match.json');
    if (!args.force && existsSync(doneMarker)) {
      const meta = JSON.parse(await readFile(path.join(outDir, 'meta.json'), 'utf8').catch(() => '{}'));
      console.log(`   skip  ${pr.prId} (already done)`);
      summary.push(meta);
      skipped += 1;
      continue;
    }

    process.stdout.write(`   run   ${pr.prId} ... `);
    const meta = await runOne(pr, { cache, args, outDir });
    await writeFile(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
    summary.push(meta);

    if (meta.status === 'completed') {
      completed += 1;
      tokens += meta.estimatedTokens ?? 0;
      elapsed += meta.elapsedMs ?? 0;
      console.log(`ok (${(meta.elapsedMs / 1000).toFixed(1)}s, ${meta.rounds} rounds, ${meta.findingsConfirmed} confirmed, ~${meta.estimatedTokens} tok)`);
    } else if (meta.status === 'skipped') {
      skipped += 1;
      console.log(`skipped: ${meta.skipReason}`);
    } else {
      failed += 1;
      console.log(`FAILED: ${meta.error}`);
    }
  }

  await writeFile(path.join(splitOut, 'run-summary.json'), JSON.stringify({
    split: args.split,
    out: args.out ?? args.split,
    backend: args.backend,
    model: args.model ?? null,
    provider: args.provider,
    tolerance: args.tolerance,
    startedAt: new Date().toISOString(),
    prs: summary,
    totals: { completed, skipped, failed, estimatedTokens: tokens, elapsedMs: elapsed },
  }, null, 2) + '\n');

  console.log(`\n== done: ${completed} completed, ${skipped} skipped, ${failed} failed ==`);
  console.log(`   estimated tokens: ${tokens} | total elapsed: ${(elapsed / 1000).toFixed(1)}s`);
  if (completed) console.log(`   avg per PR: ~${Math.round(tokens / completed)} tok, ${(elapsed / completed / 1000).toFixed(1)}s`);
  console.log(`   output: ${path.relative(repoRoot, splitOut)}`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
