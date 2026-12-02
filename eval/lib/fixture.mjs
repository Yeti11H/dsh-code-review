/**
 * Build a review fixture for one AACR-Bench pull request.
 *
 * The plugin reviews the *working tree* against `HEAD` (target "unstaged").
 * AACR-Bench ground truth is expressed on the "right" side of the diff, i.e.
 * the post-change state, with `side` = "right" for every comment. To make the
 * plugin's `location.file` / `location.lineRange` land in the same coordinate
 * system as the ground truth, the fixture must satisfy:
 *
 *   - HEAD          = the merge base of (source commit, target commit)
 *   - working tree  = the file contents of the target commit
 *
 * so that `git diff HEAD` reproduces exactly the change GitHub showed for the
 * pull request.
 *
 * Why the merge base and not `pr_source_commit`:
 *
 *   `pr_source_commit` is the PR's base branch tip at the time the benchmark
 *   was built, which is NOT always an ancestor of `pr_target_commit`. In the
 *   snapshots the three commits are exposed as separate refs (`base/*`,
 *   `merge_base/*`, `target/*`), and the authoritative change is the
 *   three-dot diff `merge_base...target`:
 *
 *     git diff <source>...<target>   -> the PR change   (matches change_line_count)
 *     git diff <source>  <target>    -> also folds in unrelated base-branch commits
 *
 * The fixture therefore checks out `merge_base` as HEAD and materialises the
 * `target` tree into the working tree.
 *
 * The fixture is a detached git worktree of the cached snapshot repository, so
 * the cache stays pristine and several fixtures can exist at once.
 */

import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

export class FixtureError extends Error {
  constructor(message, { prId = null, cause = undefined } = {}) {
    super(message);
    this.name = 'FixtureError';
    this.prId = prId;
    if (cause) this.cause = cause;
  }
}

/**
 * Run a git command in `cwd`.
 *
 * Exported so the checks and the manual-review helper can read the same
 * diff the fixture was built from, without re-implementing the spawn and
 * the Windows-specific flags (long paths, no CRLF rewrite).
 */
export function git(cwd, args, { timeoutMs = 600_000, binary = false, input = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new FixtureError(`git ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new FixtureError(`git ${args.join(' ')} failed: ${error.message}`, { cause: error }));
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) {
        reject(new FixtureError(`git ${args.join(' ')} failed (exit ${code}): ${stderr.trim() || stdout.toString('utf8').trim()}`));
        return;
      }
      resolve({
        stdout: binary ? stdout : stdout.toString('utf8'),
        stderr,
      });
    });

    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function gitText(cwd, args, { binary = false, input = null } = {}) {
  const { stdout } = await git(cwd, args, { binary, input });
  return binary ? stdout : stdout.trim();
}

/**
 * Restore the executable bit on files the PR adds as mode 100755.
 *
 * Windows has no executable bit, so `git add -N` records a new file as
 * 100644. The *contents* are identical either way, but the diff header
 * then reads "new file mode 100644" where the PR's real diff reads
 * "new file mode 100755" — so the fixture's diff no longer matches the
 * PR's diff byte for byte.
 *
 * The mode is read from the target tree — the authoritative record of what
 * the PR produced — and applied with `--chmod=+x`. This is a *mode* edit:
 * the blob is not touched.
 *
 * It must run *after* `git add -N`, because `--chmod` needs the path to be
 * in the index already. Every place that re-marks the new files has to call
 * it again afterwards.
 */
async function restoreExecutableBits(destDir, addedFiles, targetModes) {
  const executableAdds = addedFiles.filter(f => targetModes.get(f) === '100755');
  for (const file of executableAdds) {
    await git(destDir, ['update-index', '--chmod=+x', '--', file]);
  }
  return executableAdds.length;
}

/**
 * Unlock and remove the worktree registered at `destDir`, if any.
 *
 * `git worktree prune` refuses to clear a *locked* registration, and
 * `git worktree add` refuses to reuse the path while one exists. A lock is
 * set while git creates the worktree and is left behind when that creation
 * is interrupted — which is exactly what happens when a run is killed
 * mid-flight, and it makes every later run of the same PR fail.
 *
 * The removal is deliberately scoped to this one path. It never touches
 * the repository's other worktrees, and it never touches the repository
 * itself.
 */
async function unlockAndRemoveWorktree(repoPath, destDir) {
  const absolute = path.resolve(destDir);
  const listed = await gitText(repoPath, ['worktree', 'list', '--porcelain']).catch(() => '');
  // Only act on a registration that names exactly this directory.
  const registered = listed.split('\n').some(line => {
    const m = /^worktree (.+)$/.exec(line);
    if (!m) return false;
    return path.resolve(m[1].trim()) === absolute;
  });
  if (!registered) return;
  await git(repoPath, ['worktree', 'unlock', absolute]).catch(() => {});
  await git(repoPath, ['worktree', 'remove', '--force', absolute]).catch(() => {});
  await git(repoPath, ['worktree', 'prune']).catch(() => {});
}

/** Name-status entries between two commits, with the status letter per file. */
async function readDiffStatBetween(cwd, from, to) {  const out = await gitText(cwd, ['diff', '--name-status', '-z', '--no-renames', from, to]);
  const fields = out.split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < fields.length; i += 2) {
    const status = fields[i][0];
    const file = fields[i + 1];
    entries.push({ status, file: normalizePath(file) });
  }
  return entries;
}

/**
 * Normalise a path the way both the dataset and the plugin spell it:
 * forward slashes, no leading "./", no leading slash.
 */
export function normalizePath(file) {
  return String(file ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * The review requirement handed to the plugin.
 *
 * The dataset carries no PR title or body, only a coarse `pr_category`, so
 * the requirement is built from that field with one fixed template for every
 * PR. It never contains a ground-truth path, category or comment text.
 */
export function buildRequirement(pr) {
  const category = String(pr.prCategory ?? '').trim();
  return category
    ? `对以下改动做代码审查。改动类别：${category}。`
    : '对以下改动做代码审查。';
}

/**
 * Compute the set of files to keep in a scoped fixture.
 *
 * ## Why scoping exists
 *
 * The plugin reads the **whole repository** into its snapshot, not just the
 * changed files. Its own `maxSourceFiles` default (2000) then drops the
 * remainder, and every dropped file becomes one omission string. The verify
 * phase puts the complete, uncapped omission list into the prompt
 * (`scopeLimitations`), so a repository with more than roughly 500 skipped
 * files produces a prompt larger than `maxPromptChars` (90000) and the
 * review aborts with "Prompt budget exceeded".
 *
 * Measured on the AACR-Bench corpus: symfony/symfony produced 11724 omission
 * strings (~1.03 MB of prompt text) and failed; ppy/osu produced 3257 and
 * failed. This is a genuine plugin limitation, not a harness artefact.
 *
 * ## What scoping preserves
 *
 * The fixture must satisfy one hard invariant: `git diff HEAD` must equal
 * the PR's real change, byte for byte. Scoping therefore keeps:
 *
 *   - every file the PR touches (the diff must be identical), and
 *   - the import closure of those files, so the plugin can still follow a
 *     call into a dependency and judge whether a defect is real.
 *
 * Everything else — tests, docs, CI config, unrelated modules — is removed.
 * A PR reviewer sees the change plus the code it calls; this fixture gives
 * the plugin the same view. What it gives up is any ability to detect a
 * defect that only exists in an unrelated part of the repository, which is
 * out of scope for a review of this PR anyway.
 *
 * @param {object[]} options.changedFiles  files the PR touches
 * @param {object}   options.allFiles       every file in the target tree
 * @param {object}   options.contents       file -> content, for import scanning
 * @param {number}   options.maxFiles       hard cap on the kept file count
 */
/**
 * Repository files that change how `git diff` renders a change.
 *
 * `.gitattributes` is the important one: it can assign a *diff driver* to a
 * path pattern (`*.cs diff=csharp`), which decides the regular expression
 * git uses to find the enclosing function for a hunk header. Pruning it
 * away does not change the changed lines, but it changes the `@@` context
 * line — the diff is then no longer byte-identical to the PR's diff.
 *
 * `.gitconfig` and `.gitmodules` are kept for the same reason: they are
 * small, and a fixture that differs from the real repository in how it
 * renders the diff is not the PR.
 */
const DIFF_AFFECTING_FILES = ['.gitattributes', '.gitconfig', '.gitmodules'];

export function computeScopedFiles({ changedFiles, allFiles, contents, maxFiles = 1500 }) {
  const changed = new Set(changedFiles.map(normalizePath));
  const kept = new Set(changed);

  // The diff-rendering configuration must survive the pruning, or the
  // fixture's diff stops being byte-identical to the PR's diff.
  for (const file of DIFF_AFFECTING_FILES) {
    if (allFiles.has(file)) kept.add(file);
  }

  // Resolve an import-ish specifier to a file in the repository.
  const resolve = (fromFile, spec) => {
    if (!spec || typeof spec !== 'string') return null;
    if (!spec.startsWith('.') && !spec.startsWith('/')) return null;
    const base = spec.startsWith('/')
      ? spec.slice(1)
      : path.posix.join(path.posix.dirname(fromFile), spec);
    const candidates = [
      base,
      `${base}.ts`, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.tsx`, `${base}.jsx`,
      `${base}.py`, `${base}.go`, `${base}.rs`, `${base}.java`, `${base}.cs`, `${base}.php`,
      `${base}.rb`, `${base}.cpp`, `${base}.c`, `${base}.h`, `${base}.hpp`, `${base}.kt`,
      path.posix.join(base, 'index.ts'), path.posix.join(base, 'index.js'),
      path.posix.join(base, '__init__.py'),
    ];
    for (const candidate of candidates) {
      if (allFiles.has(candidate)) return candidate;
    }
    return null;
  };

  // The import patterns cover the languages in the corpus. They are
  // deliberately broad: a missed import only costs context, while a wrong
  // import costs nothing but a slightly larger fixture.
  const IMPORT_PATTERNS = [
    /(?:from\s+|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g,
    /^\s*import\s+['"]([^'"]+)['"]/gm,
    /^\s*using\s+([\w.]+)\s*;/gm,
  ];

  const all = [...allFiles];
  const queue = [...changed];
  const seen = new Set(changed);

  while (queue.length && kept.size < maxFiles) {
    const current = queue.shift();
    const text = contents[current];
    if (text === undefined) continue;
    for (const pattern of IMPORT_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        const target = resolve(current, match[1]);
        if (!target || seen.has(target)) continue;
        seen.add(target);
        kept.add(target);
        queue.push(target);
        if (kept.size >= maxFiles) break;
      }
    }
  }

  return { kept: [...kept], truncated: kept.size >= maxFiles };
}

/**
 * Materialise one PR as a review fixture.
 *
 * @param {object} options
 * @param {object} options.pr         normalised PR record from aacr.jsonl
 * @param {string} options.repoPath   extracted snapshot worktree of the repo
 * @param {string} options.destDir    directory to create the fixture in
 * @param {boolean} options.scoped    drop files outside the import closure
 */
export async function buildFixture({ pr, repoPath, destDir, scoped = false, maxScopedFiles = 1500 }) {
  const { prId, repoUrl, sourceCommit, targetCommit } = pr;

  // Absolute paths throughout: `git worktree add` resolves its destination
  // relative to the source repository, not the process working directory.
  repoPath = path.resolve(repoPath);
  destDir = path.resolve(destDir);

  if (!existsSync(path.join(repoPath, '.git'))) {
    throw new FixtureError(`snapshot for ${pr.repo} is not a git worktree: ${repoPath}`, { prId });
  }

  // The mode of every file in the target tree. The target tree is the
  // authoritative record of what the PR produced, executable bit included.
  // It is needed both when the fixture is materialised and when it is
  // scoped, because scoping re-marks the PR's new files.
  const targetModes = new Map();
  for (const entry of (await gitText(repoPath, ['ls-tree', '-r', '-z', targetCommit])).split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode] = entry.slice(0, tab).split(' ');
    targetModes.set(normalizePath(entry.slice(tab + 1)), mode);
  }

  // The commits must be present before any worktree is created.
  for (const [label, commit] of [['source', sourceCommit], ['target', targetCommit]]) {
    try {
      await git(repoPath, ['cat-file', '-e', `${commit}^{commit}`]);
    } catch (error) {
      throw new FixtureError(`${label} commit ${commit} is missing from the snapshot for ${pr.repo}`, { prId, cause: error });
    }
  }

  let mergeBase = await gitText(repoPath, ['merge-base', sourceCommit, targetCommit]);
  if (!mergeBase) {
    throw new FixtureError(`no merge base between ${sourceCommit} and ${targetCommit}`, { prId });
  }

  // Reuse an existing fixture directory when it is already correct.
  await rm(destDir, { recursive: true, force: true, maxRetries: 3 });
  await mkdir(path.dirname(destDir), { recursive: true });

  // Git LFS must not run in the fixture.
  //
  // Some snapshots contain LFS pointers. Checking them out would try to
  // download the real objects from the network — which fails (the snapshot
  // has no LFS server) and aborts the checkout with a smudge error. The
  // pointer files are what the PR actually contains, so keeping the
  // pointers is both correct and offline-safe.
  await git(repoPath, ['config', 'filter.lfs.smudge', 'cat'], { timeoutMs: 60_000 }).catch(() => {});
  await git(repoPath, ['config', 'filter.lfs.process', 'cat'], { timeoutMs: 60_000 }).catch(() => {});
  await git(repoPath, ['config', 'filter.lfs.required', 'false'], { timeoutMs: 60_000 }).catch(() => {});

  try {
    await git(repoPath, ['worktree', 'add', '--detach', '--force', destDir, mergeBase]);
  } catch (error) {
    // `git worktree add` refuses to reuse a registered path. Two cases:
    //
    // - a *stale* registration (the directory is gone), which `worktree
    //   prune` clears;
    // - a *locked* registration, which prune refuses to touch. A lock is
    //   set while git is creating the worktree and is left behind when
    //   that creation is interrupted. The registration belongs to this
    //   exact path, so it is safe to unlock and remove it — but only for
    //   this path, never for the whole repository.
    await git(repoPath, ['worktree', 'prune']).catch(() => {});
    await unlockAndRemoveWorktree(repoPath, destDir);
    await rm(destDir, { recursive: true, force: true, maxRetries: 3 });
    await git(repoPath, ['worktree', 'add', '--detach', '--force', destDir, mergeBase]);
  }

  try {
    // Materialise the target tree into the working tree without touching HEAD.
    //
    // The files are written byte-for-byte from the git objects rather than
    // through `checkout-index`: on Windows the checkout filter rewrites LF to
    // CRLF, which inflates the diff (a 105-line PR became a 1025-line diff)
    // and would make every changed line look different from the ground
    // truth's line numbers.
    const changed = await readDiffStatBetween(destDir, mergeBase, targetCommit);
    for (const entry of changed) {
      const absolute = path.join(destDir, entry.file);
      if (entry.status === 'D') {
        await rm(absolute, { force: true });
        continue;
      }
      const blob = await gitText(destDir, ['show', `${targetCommit}:${entry.file}`], { binary: true });
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, blob, 'binary');
    }

    // Files added by the PR are not in the diff against HEAD yet, but they
    // must exist in the working tree, otherwise the plugin would never see
    // them.
    const targetFiles = (await gitText(destDir, ['ls-tree', '-r', '--name-only', '-z', targetCommit])).split('\0').filter(Boolean);
    const headFiles = new Set((await gitText(destDir, ['ls-tree', '-r', '--name-only', '-z', mergeBase])).split('\0').filter(Boolean));
    const addedFiles = [];
    for (const file of targetFiles) {
      if (headFiles.has(file)) continue;
      addedFiles.push(file);
      const absolute = path.join(destDir, file);
      if (existsSync(absolute)) continue;
      const blob = await gitText(destDir, ['show', `${targetCommit}:${file}`], { binary: true });
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, blob, 'binary');
    }

    // Reset the index back to HEAD: the change must appear as *unstaged*
    // working-tree modifications, which is what the plugin reviews.
    await git(destDir, ['reset', '--mixed', 'HEAD']);

    // Mark the PR's new files as "intent to add".
    // A file the PR creates is untracked in the fixture, and `git diff HEAD`
    // does not show untracked files at all — so the plugin would review the
    // PR *without* the new files, which is not the PR. `git add -N` records
    // the path in the index with no content, which makes `git diff HEAD`
    // render it as a new file with its full contents, exactly as the PR's
    // diff does.
    //
    // The index entry carries no content, so the file still counts as an
    // unstaged change and the plugin still treats it as new.
    if (addedFiles.length) {
      // The path list goes through a file: a PR that adds thousands of
      // files would overflow the command-line length limit on Windows.
      const listFile = await gitPath(destDir, 'eval-added-files.txt');
      await writeFile(listFile, addedFiles.join('\0') + '\0', 'utf8');
      await git(destDir, ['add', '-N', '--pathspec-from-file', listFile, '--pathspec-file-nul']);
    }

    // Keep the fixture hermetic and reproducible.
    await git(destDir, ['config', 'user.email', 'eval@dsh-code-review.invalid']);
    await git(destDir, ['config', 'user.name', 'dsh-code-review evaluation']);
    await git(destDir, ['config', 'core.autocrlf', 'false']);
    await git(destDir, ['config', 'core.safecrlf', 'false']);
    // Windows has no executable bit, so every file that is mode 100755 in the
    // repository would show up as modified (old mode 100755 / new mode 100644)
    // and pollute the diff. The file *contents* are identical; only the mode
    // differs, and the mode is not part of the PR's change.
    await git(destDir, ['config', 'core.fileMode', 'false']);

    // Restore the executable bit on files the PR adds as mode 100755.
    // (See `restoreExecutableBits` for why this is needed at all.)
    await restoreExecutableBits(destDir, addedFiles, targetModes);
  } catch (error) {
    await rm(destDir, { recursive: true, force: true, maxRetries: 3 });
    await git(repoPath, ['worktree', 'prune']).catch(() => {});
    throw new FixtureError(`failed to materialise fixture for ${prId}: ${error.message}`, { prId, cause: error });
  }

  // Optional scoping: prune the repository down to the changed files and
  // their import closure.
  //
  // This happens *after* the target tree is materialised and *before* the
  // diff is read, and it rewrites HEAD as a pruned commit so that
  // `git diff HEAD` still equals the PR's real change byte for byte.
  let scopedInfo = null;
  if (scoped) {
    scopedInfo = await scopeFixture({ destDir, prId, maxFiles: maxScopedFiles, targetModes });
    mergeBase = scopedInfo.headCommit;
  }

  const fixture = {
    prId,
    repo: pr.repo,
    repoUrl,
    path: destDir,
    headCommit: mergeBase,
    sourceCommit,
    targetCommit,
    requirement: buildRequirement(pr),
    language: pr.language,
    prCategory: pr.prCategory,
    changeLineCount: pr.changeLineCount,
    positives: pr.positives ?? [],
    negatives: pr.negatives ?? [],
    scoped: scopedInfo,
  };

  fixture.diff = await readDiff(fixture);
  fixture.diffStat = await readDiffStat(fixture);
  fixture.groundTruthPaths = [...new Set([
    ...fixture.positives.map(i => normalizePath(i.path)),
    ...fixture.negatives.map(i => normalizePath(i.path)),
  ])];
  return fixture;
}

/**
 * Prune a fixture down to the changed files and their import closure.
 *
 * The invariant this preserves is the one the whole evaluation rests on:
 * `git diff HEAD` must still equal the PR's real change, byte for byte.
 *
 * The way it is preserved is by rewriting **both** sides:
 *
 * 1. HEAD is replaced by a commit that holds the merge-base tree *pruned* to
 *    the kept files. The pruned files are simply absent from that commit.
 * 2. The working tree is pruned the same way.
 *
 * Because both sides lose exactly the same files, the diff between them is
 * unchanged: the PR's change, and nothing else.
 *
 * @param {object} options
 * @param {string} options.destDir  the fixture directory
 * @param {number} options.maxFiles hard cap on the number of kept files
 */
export async function scopeFixture({ destDir, prId, maxFiles = 1500, targetModes = new Map() }) {
  const head = (await gitText(destDir, ['rev-parse', 'HEAD'])).trim();

  // The changed files, as the plugin will see them.
  const changedNames = (await gitText(destDir, ['diff', '--name-status', '-z', '--no-renames', 'HEAD']))
    .split('\0').filter(Boolean);
  const changedFiles = [];
  for (let i = 0; i + 1 < changedNames.length; i += 2) {
    changedFiles.push(normalizePath(changedNames[i + 1]));
  }

  const headFiles = new Set(
    (await gitText(destDir, ['ls-tree', '-r', '--name-only', '-z', 'HEAD'])).split('\0').filter(Boolean).map(normalizePath));

  const allFiles = new Set(headFiles);

  // Files the PR adds are not in HEAD's tree — they exist only in the
  // working tree — so they have to be added to the file set explicitly.
  // Without this they would be pruned away and the PR's new files would
  // disappear from the diff.
  for (const file of changedFiles) allFiles.add(file);

  // Read the contents of the changed files to find their imports.
  const contents = {};
  for (const file of changedFiles) {
    try {
      contents[file] = (await gitText(destDir, ['show', `HEAD:${file}`])).toString();
    } catch { /* the file is new in the working tree; the target tree has it */ }
  }
  // For files the PR adds, use the working-tree content instead.
  for (const file of changedFiles) {
    if (contents[file] !== undefined) continue;
    try {
      const absolute = path.join(destDir, file);
      if (existsSync(absolute)) contents[file] = (await readFile(absolute, 'utf8'));
    } catch { /* unreadable; it simply contributes no imports */ }
  }

  const { kept, truncated } = computeScopedFiles({ changedFiles, allFiles, contents, maxFiles });
  const keptSet = new Set(kept.map(normalizePath));

  // The PR's new files are not in HEAD's tree. They must be in the *pruned*
  // HEAD too — otherwise the diff between the pruned HEAD and the working
  // tree would show them as added, which is what the PR does, but the
  // plugin's `before` side would be missing them and the review would be
  // about a file that has no "before" version.
  //
  // They are intentionally *not* in the pruned HEAD: a file the PR creates
  // has no version before the PR, and keeping it out of HEAD reproduces
  // exactly that. `git add -N` then makes the diff show it as a new file.

  // 1. Rewrite HEAD as a pruned commit.
  //
  // The pruning is done with git plumbing rather than `git rm`, because a
  // repository with thousands of files overflows the command-line length
  // limit on Windows. `git update-index --index-info` reads the new index
  // from stdin, so the path list is never a command-line argument.
  //
  // A *gitlink* (a submodule, mode 160000) is removed from the index with
  // the same zero-sha form: git drops the entry regardless of its mode.
  // What differs is the working tree — a gitlink is a directory on disk, so
  // it has to be removed recursively.
  const gitlinks = new Set(
    (await gitText(destDir, ['ls-tree', '-r', '-z', 'HEAD']))
      .split('\0').filter(Boolean)
      .filter(entry => entry.startsWith('160000 '))
      .map(entry => entry.slice(entry.indexOf('\t') + 1))
      .map(normalizePath),
  );
  const toRemove = [...allFiles].filter(f => !keptSet.has(f));
  const toRemoveFiles = toRemove.filter(f => !gitlinks.has(f));
  const toRemoveGitlinks = toRemove.filter(f => gitlinks.has(f));

  let newHead = head;
  if (toRemove.length) {
    await git(destDir, ['read-tree', 'HEAD']);
    const indexInfo = toRemove
      .map(f => `0 0000000000000000000000000000000000000000\t${f}`)
      .join('\n') + '\n';
    await git(destDir, ['update-index', '--index-info'], { input: indexInfo });
    const tree = (await gitText(destDir, ['write-tree'])).trim();
    newHead = (await gitText(destDir, ['commit-tree', tree, '-p', head, '-m', 'eval: prune repository to the PR scope'])).trim();
    await git(destDir, ['reset', '--soft', newHead]);
  }

  // 2. Prune the working tree the same way.
  for (const file of toRemoveFiles) {
    await rm(path.join(destDir, file), { force: true });
  }
  // A gitlink is a directory in the working tree; it has to be removed
  // recursively, and it may be read-only.
  for (const link of toRemoveGitlinks) {
    await rm(path.join(destDir, link), { recursive: true, force: true, maxRetries: 3 });
  }

  // 3. Reset the index against the pruned HEAD, then re-mark the PR's new
  //    files as "intent to add" — `reset` drops those index entries, and
  //    without them the new files would vanish from `git diff HEAD`.
  await git(destDir, ['reset', '--mixed', 'HEAD']);
  const addedFiles = changedFiles.filter(f => !headFiles.has(f));
  if (addedFiles.length) {
    const listFile = await gitPath(destDir, 'eval-added-files.txt');
    await writeFile(listFile, addedFiles.join('\0') + '\0', 'utf8');
    await git(destDir, ['add', '-N', '--pathspec-from-file', listFile, '--pathspec-file-nul']);
    // `git add -N` just re-recorded the new files as 100644, so the
    // executable bit has to be restored again.
    await restoreExecutableBits(destDir, addedFiles, targetModes);
  }

  // 4. Remove empty directories the deletions left behind.
  await pruneEmptyDirectories(destDir);

  return {
    headCommit: newHead,
    originalHead: head,
    keptFiles: kept.length,
    removedFiles: toRemove.length,
    changedFiles: changedFiles.length,
    truncated,
  };
}

/** Remove directories that became empty after pruning, deepest first. */
async function pruneEmptyDirectories(root) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === '.git') continue;
    const child = path.join(root, entry.name);
    await pruneEmptyDirectories(child);
    try {
      const remaining = await readdir(child);
      if (!remaining.length) await rm(child, { recursive: true, force: true });
    } catch { /* already gone */ }
  }
}

/**
 * The absolute path of a file inside the repository's git directory.
 *
 * In a linked worktree `.git` is a *file* pointing at the real git
 * directory, so the path cannot be derived by joining `.git` onto the
 * worktree directory.
 */
async function gitPath(cwd, name) {
  const relative = (await gitText(cwd, ['rev-parse', '--git-path', name])).trim();
  return path.isAbsolute(relative) ? relative : path.resolve(cwd, relative);
}

/** The diff the plugin will see: `git diff HEAD` in the fixture. */
export async function readDiff(fixture) {
  return (await git(fixture.path, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', 'HEAD'])).stdout;
}

/** Per-file added/removed line counts of `git diff HEAD`. */
export async function readDiffStat(fixture) {
  const out = await gitText(fixture.path, ['diff', '--numstat', 'HEAD']);
  const files = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [added, removed, file] = line.split('\t');
    files.push({
      file: normalizePath(file),
      added: Number(added) || 0,
      removed: Number(removed) || 0,
      changed: (Number(added) || 0) + (Number(removed) || 0),
    });
  }
  return files;
}

/** Total changed lines (added + removed) of `git diff HEAD`. */
export function totalChangedLines(diffStat) {
  return diffStat.reduce((sum, f) => sum + f.changed, 0);
}

/**
 * Remove a fixture and its git worktree registration.
 */
export async function removeFixture(fixture, repoPath) {
  await rm(fixture.path, { recursive: true, force: true, maxRetries: 3 });
  if (repoPath) await git(repoPath, ['worktree', 'prune']).catch(() => {});
}

/** Write the fixture description next to the review output. */
export async function writeFixtureMeta(fixture, dir) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'fixture.json'), JSON.stringify({
    prId: fixture.prId,
    repo: fixture.repo,
    repoUrl: fixture.repoUrl,
    headCommit: fixture.headCommit,
    sourceCommit: fixture.sourceCommit,
    targetCommit: fixture.targetCommit,
    requirement: fixture.requirement,
    language: fixture.language,
    prCategory: fixture.prCategory,
    datasetChangeLineCount: fixture.changeLineCount,
    fixtureChangedLines: totalChangedLines(fixture.diffStat),
    diffStat: fixture.diffStat,
    groundTruthPaths: fixture.groundTruthPaths,
  }, null, 2) + '\n');
}
