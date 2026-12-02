/**
 * On-demand repository snapshot cache.
 *
 * AACR-Bench ships one tarball per source repository on HuggingFace
 * (`Alibaba-Aone/aacr-bench-repos`). Each archive holds a single top-level
 * directory that is a git worktree containing `.git`, so the PR's source and
 * target commits can be checked out locally without any network access to
 * GitHub.
 *
 * Archives are fetched one at a time, verified against the published
 * SHA256SUMS, and extracted into a cache directory. Nothing else is
 * downloaded: the full set is ~4.45 GB across 50 archives.
 *
 * Only the sources and the archive are public data; this module never
 * executes anything from them.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const REPOS_BASE = 'https://huggingface.co/datasets/Alibaba-Aone/aacr-bench-repos/resolve/main/repos';

export class RepoError extends Error {
  constructor(message, { url = null, cause = undefined } = {}) {
    super(message);
    this.name = 'RepoError';
    this.url = url;
    if (cause) this.cause = cause;
  }
}

function run(cmd, args, { cwd, timeoutMs = 1_800_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new RepoError(`${cmd} ${args.join(' ')} failed: ${error.message}${stderr ? ` :: ${stderr.trim()}` : ''}`, { cause: error }));
          return;
        }
        resolve({ stdout, stderr });
      });
  });
}

/**
 * Run `tar` and tolerate dangling-symlink failures.
 *
 * Some snapshot archives contain symlinks whose target does not exist in
 * the archive — `docker/server/Dockerfile -> Dockerfile.ubuntu`, and
 * similar. Creating such a link requires creating the target first, so
 * tar reports "Cannot create symlink" and exits non-zero, even though
 * every other file extracted correctly.
 *
 * Windows cannot create a symlink to a non-existent path without
 * developer mode, so there is no way to reproduce those links here. They
 * are build-time conveniences, not reviewable source, and the plugin
 * never reads them. The extraction therefore accepts a failure as long as
 * *every* error line is a symlink error; any other failure is real and
 * is reported.
 */
function runTar(args, options) {
  return new Promise((resolve, reject) => {
    execFile('tar', args, { ...options, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr });
          return;
        }
        const lines = String(stderr).split('\n').map(l => l.trim()).filter(Boolean);
        const other = lines.filter(l => !/^tar: .*Cannot create symlink to /.test(l)
          && !/^tar: Exiting with failure status due to previous errors$/.test(l)
          && !/^tar: .*Cannot create hard link/.test(l));
        if (other.length === 0 && lines.length > 0) {
          // Only dangling-symlink failures: the archive extracted.
          resolve({ stdout, stderr, toleratedSymlinkErrors: lines.length });
          return;
        }
        reject(new RepoError(`tar ${args.join(' ')} failed: ${error.message}${stderr ? ` :: ${stderr.trim()}` : ''}`, { cause: error }));
      });
  });
}

async function sha256File(file) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

/**
 * Parse a `sha256sum`-style manifest.
 * Lines look like `<hex>  repos/<owner>__<name>.tar.gz`.
 */
export function parseSha256Sums(text) {
  const out = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    let name = m[2].replace(/\\/g, '/');
    if (name.startsWith('./')) name = name.slice(2);
    if (name.startsWith('repos/')) name = name.slice('repos/'.length);
    out.set(name, m[1].toLowerCase());
  }
  return out;
}

export function archiveName(repo) {
  if (!repo || repo.split('/').length !== 2 || repo.includes('..')) throw new RepoError(`invalid repository name: ${repo}`);
  return `${repo.replace('/', '__')}.tar.gz`;
}

/**
 * Extract a gzip tar archive with `tar` (present on every platform we target
 * and far faster than a JS implementation for multi-hundred-MB archives).
 * `--strip-components=1` removes the single top-level directory the archive
 * is required to contain.
 */
async function extractTarGz(archivePath, destination) {
  await mkdir(destination, { recursive: true });
  const staging = await mkdtemp(path.join(os.tmpdir(), 'dsh-eval-extract-'));
  let extractedSymlinkErrors = 0;
  try {
    // Windows bsdtar reads a leading `C:` as a remote-host spec, so the
    // archive is referenced by file name with cwd set to its directory.
    const { toleratedSymlinkErrors } = await runTar(
      ['--force-local', '-xzf', path.basename(archivePath), '-C', staging],
      { cwd: path.dirname(archivePath), timeoutMs: 1_800_000 },
    );
    if (toleratedSymlinkErrors) {
      // Recorded, not hidden: the archive was extracted, but some dangling
      // symlinks could not be created on this platform.
      extractedSymlinkErrors = toleratedSymlinkErrors;
    }    const entries = await readdir(staging, { withFileTypes: true });
    const dirs = entries.filter(e => e.isDirectory());
    const roots = dirs.length === 1 && entries.length === 1 ? dirs : entries.filter(e => e.isDirectory());
    if (roots.length !== 1) {
      throw new RepoError(`archive must contain exactly one top-level directory, found ${entries.length} entries`);
    }
    const extracted = path.join(staging, roots[0].name);
    if (!existsSync(path.join(extracted, '.git'))) {
      throw new RepoError('archive does not contain a git worktree (no .git directory)');
    }
    await rm(destination, { recursive: true, force: true });
    await rename(extracted, destination);
    return { toleratedSymlinkErrors: extractedSymlinkErrors };
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

export class RepoCache {
  /**
   * @param {object} options
   * @param {string} options.cacheDir       where archives and worktrees live
   * @param {string} options.checksumsFile  path to a SHA256SUMS manifest
   */
  constructor({ cacheDir, checksumsFile }) {
    this.cacheDir = path.resolve(cacheDir);
    this.archiveDir = path.join(this.cacheDir, 'archives');
    this.worktreeDir = path.join(this.cacheDir, 'worktrees');
    this.checksumsFile = checksumsFile;
    this.checksums = null;
  }

  async init() {
    await mkdir(this.archiveDir, { recursive: true });
    await mkdir(this.worktreeDir, { recursive: true });
    if (!this.checksums) {
      const text = await readFile(this.checksumsFile, 'utf8');
      this.checksums = parseSha256Sums(text);
    }
    return this;
  }

  /** Does the snapshot set include this repository? */
  hasArchive(repo) {
    return this.checksums?.has(archiveName(repo)) ?? false;
  }

  archivePath(repo) {
    return path.join(this.archiveDir, archiveName(repo));
  }

  worktreePath(repo) {
    return path.join(this.worktreeDir, repo.replace('/', '__'));
  }

  /** True when the worktree is already extracted and looks usable. */
  isExtracted(repo) {
    return existsSync(path.join(this.worktreePath(repo), '.git', 'HEAD'));
  }

  /**
   * Download and verify one repository archive, then extract it.
   * Returns the worktree path.
   */
  async prepare(repo) {
    await this.init();
    const name = archiveName(repo);
    const expected = this.checksums.get(name);
    if (!expected) throw new RepoError(`no snapshot archive published for ${repo}`, { url: `${REPOS_BASE}/${name}` });

    const archive = this.archivePath(repo);
    let needExtract = true;

    if (!existsSync(archive)) {
      const url = `${REPOS_BASE}/${name}`;
      const tmp = `${archive}.part`;
      await new Promise((resolve, reject) => {
        execFile('curl', ['-sSL', '--fail', '--retry', '4', '--retry-delay', '3',
          '--retry-connrefused', '--connect-timeout', '30', '--max-time', '1800',
          '-o', tmp, url],
        { windowsHide: true, maxBuffer: 1024 * 1024 },
        (error, _stdout, stderr) => error
          ? reject(new RepoError(`download failed for ${url}: ${error.message} ${stderr}`, { url }))
          : resolve());
      });
      const actual = await sha256File(tmp);
      if (actual !== expected) {
        await rm(tmp, { force: true });
        throw new RepoError(`sha256 mismatch for ${name}: expected ${expected}, got ${actual}`, { url });
      }
      await rename(tmp, archive);
    }

    if (!this.isExtracted(repo)) {
      const { toleratedSymlinkErrors } = await extractTarGz(archive, this.worktreePath(repo));
      if (toleratedSymlinkErrors) {
        console.warn(`   note: ${repo}: ${toleratedSymlinkErrors} dangling symlink(s) could not be created on this platform`);
      }
      needExtract = false;
    }
    // Long paths are needed on Windows: several snapshots exceed MAX_PATH
    // once the repository's own directory depth is added.
    await run('git', ['-C', this.worktreePath(repo), 'config', 'core.longpaths', 'true']);
    // Windows has no executable bit. Without this, every file the repository
    // records as mode 100755 shows up as modified in a worktree, which would
    // put hundreds of phantom entries into the review diff.
    await run('git', ['-C', this.worktreePath(repo), 'config', 'core.fileMode', 'false']);
    return { repo, worktree: this.worktreePath(repo), archive, freshlyExtracted: needExtract };
  }

  /** Does this worktree contain the given commit? */
  async hasCommit(repo, commit) {
    const { stdout } = await run('git', ['-C', this.worktreePath(repo), 'cat-file', '-e', `${commit}^{commit}`]);
    return stdout !== undefined;
  }

  /** Remove every extracted worktree, keeping the downloaded archives. */
  async cleanWorktrees() {
    await rm(this.worktreeDir, { recursive: true, force: true, maxRetries: 3 });
    await mkdir(this.worktreeDir, { recursive: true });
  }

  /** Remove downloaded archives too. */
  async cleanAll() {
    await rm(this.cacheDir, { recursive: true, force: true, maxRetries: 3 });
  }

  /** Disk usage of the cache in bytes. */
  async usage() {
    let total = 0;
    for (const dir of [this.archiveDir, this.worktreeDir]) {
      if (!existsSync(dir)) continue;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        try {
          if (entry.isDirectory()) {
            const { stdout } = await run('du', ['-sb', p]).catch(() => ({ stdout: '0' }));
            total += Number(stdout.trim().split(/\s+/)[0] ?? 0);
          } else {
            total += (await stat(p)).size;
          }
        } catch { /* ignore */ }
      }
    }
    return total;
  }
}
