import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const OUTPUT_LIMIT = 8 * 1024 * 1024;
const FIX_BRANCH_PREFIX = 'night-watchman/fix-';

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
}

export interface ExecOptions {
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export type RunCommand = (command: string, args: readonly string[], options: ExecOptions) => Promise<CommandResult>;

export async function runExecFile(command: string, args: readonly string[], options: ExecOptions): Promise<CommandResult> {
  try {
    const result = await execFileAsync(command, [...args], {
      cwd: options.cwd,
      ...(options.env ? { env: options.env } : {}),
      ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
      maxBuffer: OUTPUT_LIMIT,
      encoding: 'utf8',
    });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0, timedOut: false };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean };
    return {
      stdout: typeof failure.stdout === 'string' ? failure.stdout : '',
      stderr: typeof failure.stderr === 'string' ? failure.stderr : '',
      exitCode: typeof failure.code === 'number' ? failure.code : failure.killed ? 124 : 1,
      timedOut: failure.killed === true,
    };
  }
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const result = await runExecFile('git', args, { cwd: root });
  if (result.exitCode !== 0) throw new Error(`git ${args[0] ?? 'command'} failed (exit ${result.exitCode}).`);
  return result.stdout.trimEnd();
}

async function lineCount(file: string): Promise<number> {
  let count = 0;
  let lastByte = -1;
  for await (const chunk of createReadStream(file)) {
    const bytes = chunk as Buffer;
    for (const byte of bytes) if (byte === 10) count += 1;
    if (bytes.length > 0) lastByte = bytes[bytes.length - 1];
  }
  return count + (lastByte >= 0 && lastByte !== 10 ? 1 : 0);
}

export interface GitDiffStat {
  readonly linesChanged: number;
  readonly filesChanged: number;
  readonly summary: string;
}

export interface GitOperations {
  currentBranch(root: string): Promise<string>;
  isCleanTree(root: string): Promise<boolean>;
  branchExists(root: string, branch: string): Promise<boolean>;
  createBranch(root: string, branch: string, base: string): Promise<void>;
  checkout(root: string, branch: string): Promise<void>;
  deleteBranch(root: string, branch: string, remote?: boolean): Promise<void>;
  pushBranch(root: string, branch: string): Promise<void>;
  commit(root: string, message: string, files?: readonly string[]): Promise<void>;
  diffStat(root: string, base: string): Promise<GitDiffStat>;
  changedFiles(root: string, base: string): Promise<string[]>;
  trackedChangedFiles(root: string, base: string): Promise<string[]>;
  restoreFiles(root: string, base: string, files: readonly string[]): Promise<void>;
  untrackedFiles(root: string): Promise<string[]>;
  preserveUntracked(root: string, files: readonly string[], evidenceDir: string): Promise<void>;
  fileAtRef(root: string, ref: string, path: string): Promise<string>;
}

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: string;
}

export interface GitHubOperations {
  existingPrForBranch(root: string, branch: string): Promise<PullRequest | undefined>;
  createPr(root: string, branch: string, title: string, body: string): Promise<string>;
  editPr(root: string, number: number, body: string): Promise<void>;
  closePr(root: string, number: number, comment: string): Promise<void>;
}

export const gitOperations: GitOperations = {
  async currentBranch(root) {
    return git(root, ['branch', '--show-current']);
  },
  async isCleanTree(root) {
    const result = await runExecFile('git', ['status', '--porcelain', '--untracked-files=all', '-z'], { cwd: root });
    if (result.exitCode !== 0) throw new Error(`git status failed (exit ${result.exitCode}).`);
    const entries = result.stdout.split('\0').filter(Boolean);
    return entries.every(entry => {
      const status = entry.slice(0, 2);
      const path = entry.slice(3);
      return status === '??' && (path.startsWith('runs/') || path.startsWith('reports/'));
    });
  },
  async branchExists(root, branch) {
    const result = await runExecFile('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root });
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    throw new Error(`git show-ref failed (exit ${result.exitCode}).`);
  },
  async createBranch(root, branch, base) {
    await git(root, ['switch', '--create', branch, base]);
  },
  async checkout(root, branch) {
    await git(root, ['switch', branch]);
  },
  async deleteBranch(root, branch, remote = false) {
    if (!branch.startsWith(FIX_BRANCH_PREFIX)) throw new Error('Refusing to delete a non Night Watchman fix branch.');
    if (await this.branchExists(root, branch)) await git(root, ['branch', '--delete', '--force', branch]);
    if (remote) await git(root, ['push', 'origin', '--delete', branch]);
  },
  async pushBranch(root, branch) {
    if (!branch.startsWith(FIX_BRANCH_PREFIX)) throw new Error('Refusing to push a non Night Watchman fix branch.');
    await git(root, ['push', '--set-upstream', 'origin', branch]);
  },
  async commit(root, message, files) {
    const branch = await this.currentBranch(root);
    if (!branch.startsWith(FIX_BRANCH_PREFIX)) throw new Error('Refusing to commit outside a Night Watchman fix branch.');
    const paths = files ?? await this.changedFiles(root, 'HEAD');
    if (paths.length === 0) throw new Error('No fix changes are available to commit.');
    await git(root, ['add', '--', ...paths.map(path => `:(literal)${path}`)]);
    await git(root, ['commit', '--message', message]);
  },
  async diffStat(root, base) {
    const numstat = await git(root, ['diff', '--numstat', base]);
    const trackedPaths = (await git(root, ['diff', '--name-only', '-z', base])).split('\0').filter(Boolean);
    let linesChanged = numstat.split('\n').filter(Boolean).reduce((sum, row) => {
      const [added, removed] = row.split('\t');
      return sum + (Number(added) || 0) + (Number(removed) || 0);
    }, 0);
    const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)
      .filter(file => !file.startsWith('runs/evidence/'));
    for (const file of untracked) linesChanged += await lineCount(`${root}/${file}`);
    const paths = new Set([...trackedPaths, ...untracked]);
    const summary = await git(root, ['diff', '--stat', base]);
    return { linesChanged, filesChanged: paths.size, summary };
  },
  async changedFiles(root, base) {
    const tracked = (await git(root, ['diff', '--name-only', '-z', base])).split('\0').filter(Boolean);
    const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    return [...new Set([...tracked, ...untracked])].sort((a, b) => a.localeCompare(b));
  },
  async trackedChangedFiles(root, base) {
    return (await git(root, ['diff', '--name-only', '-z', base])).split('\0').filter(Boolean);
  },
  async restoreFiles(root, base, files) {
    if (files.length === 0) return;
    await git(root, ['restore', `--source=${base}`, '--staged', '--worktree', '--', ...files.map(file => `:(literal)${file}`)]);
  },
  async untrackedFiles(root) {
    return (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  },
  async preserveUntracked(root, files, evidenceDir) {
    const absoluteRoot = resolve(root);
    for (const file of files) {
      const source = resolve(absoluteRoot, file);
      const sourceRelative = relative(absoluteRoot, source);
      if (!sourceRelative || sourceRelative.startsWith('..') || isAbsolute(sourceRelative)) {
        throw new Error('Refusing unsafe untracked evidence path.');
      }
      const destination = resolve(evidenceDir, new Date().toISOString().replaceAll(':', '-'), sourceRelative);
      const destinationRelative = relative(absoluteRoot, destination);
      if (!destinationRelative || destinationRelative.startsWith('..') || isAbsolute(destinationRelative)) {
        throw new Error('Refusing evidence path outside the repository.');
      }
      await mkdir(dirname(destination), { recursive: true });
      await rename(source, destination);
    }
  },
  async fileAtRef(root, ref, path) {
    return git(root, ['show', `${ref}:${path}`]);
  },
};

export const githubOperations: GitHubOperations = {
  async existingPrForBranch(root, branch) {
    const result = await runExecFile('gh', ['pr', 'list', '--head', branch, '--json', 'number,url,state'], { cwd: root });
    if (result.exitCode !== 0) throw new Error(`gh pr list failed (exit ${result.exitCode}).`);
    const prs = JSON.parse(result.stdout) as PullRequest[];
    return prs.find(pr => pr.state.toUpperCase() === 'OPEN');
  },
  async createPr(root, branch, title, body) {
    const result = await runExecFile('gh', ['pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body', body], { cwd: root });
    if (result.exitCode !== 0) throw new Error(`gh pr create failed (exit ${result.exitCode}).`);
    return result.stdout.trim();
  },
  async editPr(root, number, body) {
    const directory = await mkdtemp(join(tmpdir(), 'night-watchman-pr-body-'));
    const bodyFile = join(directory, 'body.md');
    try {
      await writeFile(bodyFile, body, 'utf8');
      const result = await runExecFile('gh', ['pr', 'edit', String(number), '--body-file', bodyFile], { cwd: root });
      if (result.exitCode !== 0) throw new Error(`gh pr edit failed (exit ${result.exitCode}).`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  async closePr(root, number, comment) {
    const result = await runExecFile('gh', ['pr', 'close', String(number), '--comment', comment], { cwd: root });
    if (result.exitCode !== 0) throw new Error(`gh pr close failed (exit ${result.exitCode}).`);
  },
};

export const FIX_BRANCH_PREFIX_FOR_GUARD = FIX_BRANCH_PREFIX;
