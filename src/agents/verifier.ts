import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { appendRunLog } from '../lib/run-log.js';
import { sanitizeKey } from '../lib/safe-key.js';
import { fetchGateStatusForPullRequest, SONAR_DEFAULTS, type SonarGateStatus, type SonarIssue } from '../lib/sonar.js';
import {
  githubOperations,
  gitOperations,
  runExecFile,
  type GitDiffStat,
  type GitHubOperations,
  type GitOperations,
  type RunCommand,
} from '../lib/git.js';
import type { FixResult } from './fixer.js';


export const MAX_DIFF_LINES = 120;
export const MAX_DIFF_FILES = 5;
const CHECK_TIMEOUT_MS = 5 * 60 * 1000;
const GATE_POLL_TIMEOUT_MS = 5 * 60 * 1000;
const GATE_POLL_INTERVAL_MS = 10 * 1000;

export interface VerificationCheck {
  readonly name: string;
  readonly ok: boolean | null;
  readonly detail: string;
}

export interface VerifyResult {
  readonly verdict: 'pass' | 'fail' | 'pending';
  readonly checks: VerificationCheck[];
  readonly branch: string;
  readonly prUrl?: string;
  readonly evidenceDir?: string;
  readonly reason?: string;
}

export interface VerifierOptions {
  readonly repoRoot?: string;
  readonly runLogFile?: string;
  readonly git?: GitOperations;
  readonly gh?: GitHubOperations;
  readonly runCommand?: RunCommand;
  readonly fetchGate?: (pullRequest: string) => Promise<SonarGateStatus>;
  readonly gatePollTimeoutMs?: number;
  readonly gatePollIntervalMs?: number;
}

const PROTECTED_PATHS = ['tests/', '.github/', 'sonar-project.properties', 'package.json', 'package-lock.json'] as const;

function tail(text: string, length = 2000): string {
  return text.slice(-length);
}

function protectedPaths(files: readonly string[]): string[] {
  return files.filter(file => {
    const normalized = file.replaceAll('\\', '/');
    return PROTECTED_PATHS.some(path => path.endsWith('/') ? normalized.startsWith(path) : normalized === path);
  });
}

function inMemoryIssueKey(key: string): string {
  return sanitizeKey(key, 80) || 'unknown-issue';
}

function issueFile(issue: SonarIssue): string {
  const separator = issue.component.lastIndexOf(':');
  return separator >= 0 ? issue.component.slice(separator + 1) : issue.component;
}

function formatDiffStat(stat: GitDiffStat): string {
  return `${stat.linesChanged} changed lines across ${stat.filesChanged} files`;
}

function pullRequestNumberFromUrl(url: string): number {
  let segments: string[];
  try {
    segments = new URL(url).pathname.split('/').filter(Boolean);
  } catch {
    throw new Error('GitHub returned an invalid pull request URL.');
  }
  const pullIndex = segments.lastIndexOf('pull');
  const numberText = segments[pullIndex + 1];
  const number = Number(numberText);
  if (pullIndex < 0 || !Number.isSafeInteger(number) || number <= 0) {
    throw new Error('GitHub returned a pull request URL without a valid pull number.');
  }
  return number;
}

async function updatePullRequestBodyBestEffort(gh: GitHubOperations, root: string, pullRequest: number, body: string, issue: SonarIssue, branch: string, log: string, phase: 'in-progress' | 'final'): Promise<void> {
  try {
    await gh.editPr(root, pullRequest, body);
  } catch (error) {
    await appendRunLog(log, 'gate.body_update_failed', {
      issueKey: issue.key,
      branch,
      pullRequest,
      phase,
      error: error instanceof Error ? error.message.slice(0, 500) : 'PR body update failed.',
    }).catch(() => undefined);
  }
}

function renderPullRequestBody(issue: SonarIssue, checks: readonly VerificationCheck[], evidenceDir: string | undefined, gate: 'in progress' | 'PASS' | 'ERROR' | 'PENDING'): string {
  const projectUrl = `https://sonarcloud.io/project/issues?id=${encodeURIComponent(SONAR_DEFAULTS.projectKey)}&issues=${encodeURIComponent(issue.key)}`;
  const table = checks.map(check => `| ${check.name} | ${check.ok === null ? 'PENDING' : check.ok ? 'PASS' : 'FAIL'} | ${check.detail.replaceAll('|', '\\|')} |`).join('\n');
  return [
    `Issue: ${issue.key} (${issue.rule}, ${issue.severity})`,
    `SonarQube: ${projectUrl}`,
    `SonarQube PR quality gate: ${gate}${gate === 'in progress' ? ' — Automatic Analysis is checking this pull request.' : '.'}`,
    '', '| Check | Result | Evidence |', '|---|---|---|', table, '',
    `Evidence captured at ${evidenceDir ?? 'runs/evidence'}.`, '',
    'Opened by Night Watchman. A human merges after review; nothing auto-merges.',
  ].join('\n');
}

async function checkProtectedPackageScripts(root: string, git: GitOperations, files: readonly string[]): Promise<string[]> {
  if (!files.includes('package.json')) return [];
  try {
    const base = JSON.parse(await git.fileAtRef(root, 'main', 'package.json')) as { scripts?: unknown };
    const current = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { scripts?: unknown };
    return JSON.stringify(base.scripts) === JSON.stringify(current.scripts) ? [] : ['package.json scripts'];
  } catch {
    return ['package.json scripts'];
  }
}

async function saveCheckEvidence(directory: string | undefined, name: string, result: Awaited<ReturnType<RunCommand>>): Promise<void> {
  if (!directory) return;
  await writeFile(join(directory, `${name}.stdout`), tail(result.stdout), 'utf8');
  await writeFile(join(directory, `${name}.stderr`), tail(result.stderr), 'utf8');
}

async function rollback(issue: SonarIssue, branch: string, pushed: boolean, options: VerifierOptions, git: GitOperations, evidenceDir?: string): Promise<void> {
  const root = options.repoRoot ?? process.cwd();
  const evidence = evidenceDir ?? join(root, 'runs/evidence', inMemoryIssueKey(issue.key));
  let ownedFiles: string[] = [];
  try {
    const parsed: unknown = JSON.parse(await readFile(join(evidence, 'untracked-files.json'), 'utf8'));
    if (Array.isArray(parsed)) ownedFiles = parsed.filter((file): file is string => typeof file === 'string');
  } catch {
    ownedFiles = [];
  }
  await git.checkout(root, 'main');
  const remainingUntracked = new Set(await git.untrackedFiles(root));
  await git.preserveUntracked(root, ownedFiles.filter(file => remainingUntracked.has(file)), evidence);
  const trackedChanges = await git.trackedChangedFiles(root, 'main');
  await git.restoreFiles(root, 'main', trackedChanges);
  await git.deleteBranch(root, branch, pushed);
  await appendRunLog(options.runLogFile ?? 'runs/latest.log', 'verifier.rejected', {
    issueKey: issue.key,
    branch,
    remoteDeleted: pushed,
  });
}

async function pollGate(issue: SonarIssue, branch: string, pullRequest: string, options: VerifierOptions): Promise<{ status: 'OK' | 'ERROR' | 'PENDING'; detail: string }> {
  const log = options.runLogFile ?? 'runs/latest.log';
  const timeout = options.gatePollTimeoutMs ?? GATE_POLL_TIMEOUT_MS;
  const interval = options.gatePollIntervalMs ?? GATE_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeout;
  let detail = 'analysis has not reported a terminal quality-gate status';
  do {
    try {
      const gate = await (options.fetchGate ?? (number => fetchGateStatusForPullRequest(number)))(pullRequest);
      const status = gate.status.toUpperCase();
      if (status === 'OK') {
        await appendRunLog(log, 'gate.ok', { issueKey: issue.key, branch, pullRequest, status });
        return { status: 'OK', detail: 'SonarQube quality gate passed.' };
      }
      if (status === 'ERROR') {
        await appendRunLog(log, 'gate.error', { issueKey: issue.key, branch, pullRequest, status });
        return { status: 'ERROR', detail: 'SonarQube quality gate failed.' };
      }
      detail = `SonarQube quality gate status is ${status || 'unknown'}.`;
    } catch {
      detail = 'SonarQube quality-gate status is temporarily unavailable.';
    }
    await appendRunLog(log, 'gate.pending', { issueKey: issue.key, branch, pullRequest, detail });
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(interval, Math.max(0, deadline - Date.now()))));
  } while (Date.now() <= deadline);
  return { status: 'PENDING', detail: `${detail} Poll timeout elapsed.` };
}

export async function publishFix(issue: SonarIssue, branch: string, checks: readonly VerificationCheck[], evidenceDir: string | undefined, options: VerifierOptions = {}): Promise<VerifyResult> {
  const root = options.repoRoot ?? process.cwd();
  const git = options.git ?? gitOperations;
  const gh = options.gh ?? githubOperations;
  const log = options.runLogFile ?? 'runs/latest.log';
  let pushed = false;
  let prNumber: number | undefined;
  let prUrl: string | undefined;
  let gateReportedError = false;
  try {
    const file = issueFile(issue) || 'source';
    const title = `fix: ${issue.rule} in ${basename(file)} (Night Watchman, issue ${issue.key})`;
    const changed = (await git.changedFiles(root, 'main')).filter(path => !path.startsWith('runs/evidence/'));
    await git.commit(root, title, changed);
    await git.pushBranch(root, branch);
    pushed = true;

    const localChecks = checks.filter(check => check.name !== 'SonarQube quality gate');
    const inProgressChecks: VerificationCheck[] = [
      ...localChecks,
      { name: 'SonarQube quality gate', ok: null, detail: 'Automatic Analysis is checking this pull request.' },
    ];
    const initialBody = renderPullRequestBody(issue, inProgressChecks, evidenceDir, 'in progress');
    const existing = await gh.existingPrForBranch(root, branch);
    if (existing) {
      prUrl = existing.url;
      prNumber = pullRequestNumberFromUrl(prUrl);
      await updatePullRequestBodyBestEffort(gh, root, prNumber, initialBody, issue, branch, log, 'in-progress');
    } else {
      prUrl = await gh.createPr(root, branch, title, initialBody);
      prNumber = pullRequestNumberFromUrl(prUrl);
    }

    const gate = await pollGate(issue, branch, String(prNumber), options);
    const finalChecks: VerificationCheck[] = [
      ...localChecks,
      { name: 'SonarQube quality gate', ok: gate.status === 'OK' ? true : gate.status === 'ERROR' ? false : null, detail: gate.detail },
    ];
    const gateLabel = gate.status === 'OK' ? 'PASS' : gate.status;
    await updatePullRequestBodyBestEffort(gh, root, prNumber, renderPullRequestBody(issue, finalChecks, evidenceDir, gateLabel), issue, branch, log, 'final');

    if (gate.status === 'ERROR') {
      gateReportedError = true;
      const reason = `SonarQube quality gate reported ERROR; PR #${prNumber} was closed and the fix branch rolled back. ${gate.detail}`;
      await gh.closePr(root, prNumber, reason);
      await rollback(issue, branch, pushed, options, git, evidenceDir);
      return { verdict: 'fail', checks: finalChecks, branch, prUrl, ...(evidenceDir ? { evidenceDir } : {}), reason };
    }
    if (gate.status === 'PENDING') {
      const reason = `PR #${prNumber} is open and gate analysis has not reported yet. ${gate.detail}`;
      await appendRunLog(log, 'verifier.pending', { issueKey: issue.key, branch, prUrl, pullRequest: prNumber });
      return { verdict: 'pending', checks: finalChecks, branch, prUrl, ...(evidenceDir ? { evidenceDir } : {}), reason };
    }
    await appendRunLog(log, 'verifier.published', { issueKey: issue.key, branch, prUrl, pullRequest: prNumber });
    return { verdict: 'pass', checks: finalChecks, branch, prUrl, ...(evidenceDir ? { evidenceDir } : {}) };
  } catch (error) {
    if (pushed && (prUrl === undefined || gateReportedError)) {
      if (gateReportedError && prNumber !== undefined) {
        try {
          await gh.closePr(root, prNumber, 'SonarQube PR gate reported ERROR; closed without merge.');
        } catch {
          await appendRunLog(log, 'verifier.pr-close-failed', { issueKey: issue.key, branch, pullRequest: prNumber });
        }
      }
      try {
        await rollback(issue, branch, true, options, git, evidenceDir);
      } catch {
        await appendRunLog(log, 'verifier.rollback-failed', { issueKey: issue.key, branch });
      }
    }
    throw error;
  }
}

export async function verifyFix(issue: SonarIssue, fix: FixResult, options: VerifierOptions = {}): Promise<VerifyResult> {
  const root = options.repoRoot ?? process.cwd();
  const git = options.git ?? gitOperations;
  const command = options.runCommand ?? runExecFile;
  const log = options.runLogFile ?? 'runs/latest.log';
  if (!fix.branch) throw new Error('Verifier requires a fix branch.');
  const branch = fix.branch;
  const evidenceDir = fix.evidenceDir;
  const checks: VerificationCheck[] = [];
  const stat = await git.diffStat(root, 'main');
  const files = await git.changedFiles(root, 'main');
  const tooLarge = stat.linesChanged > MAX_DIFF_LINES || stat.filesChanged > MAX_DIFF_FILES;
  checks.push({
    name: 'Diff cap',
    ok: !tooLarge,
    detail: `${formatDiffStat(stat)}; limits ${MAX_DIFF_LINES} lines and ${MAX_DIFF_FILES} files.`,
  });
  const protectedChanged = [...protectedPaths(files), ...await checkProtectedPackageScripts(root, git, files)];
  checks.push({
    name: 'Protected paths',
    ok: protectedChanged.length === 0,
    detail: protectedChanged.length ? `Protected changes: ${protectedChanged.join(', ')}.` : 'No protected path changed.',
  });
  if (fix.status === 'failed') checks.push({ name: 'Tirion result', ok: false, detail: fix.reason ?? 'Tirion did not complete successfully.' });

  for (const [name, args] of [['typecheck', ['run', 'typecheck']], ['test', ['test']]] as const) {
    const result = await command('npm', args, { cwd: root, timeoutMs: CHECK_TIMEOUT_MS });
    await saveCheckEvidence(evidenceDir, name, result);
    checks.push({
      name: `npm ${name}`,
      ok: result.exitCode === 0 && !result.timedOut,
      detail: result.timedOut ? 'Timed out after 5 minutes.' : `Exit ${result.exitCode}; stdout tail: ${tail(result.stdout, 500)}; stderr tail: ${tail(result.stderr, 500)}`,
    });
  }
  await appendRunLog(log, 'gate.pending', { issueKey: issue.key, branch, status: 'pending-push' });
  checks.push({ name: 'SonarQube quality gate', ok: null, detail: 'pending-push; branch analysis is unavailable until the verified commit is pushed.' });

  const localFailed = checks.some(check => check.ok === false);
  if (localFailed) {
    await rollback(issue, branch, false, options, git, evidenceDir);
    return {
      verdict: 'fail',
      checks,
      branch,
      ...(evidenceDir ? { evidenceDir } : {}),
      reason: checks.filter(check => check.ok === false).map(check => check.name).join(', '),
    };
  }
  return publishFix(issue, branch, checks, evidenceDir, options);
}
