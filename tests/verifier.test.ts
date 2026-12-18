import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { verifyFix } from '../src/agents/verifier.js';
import { gitOperations, type CommandResult, type GitHubOperations, type GitOperations, type RunCommand } from '../src/lib/git.js';
import type { SonarIssue } from '../src/lib/sonar.js';

const execFileAsync = promisify(execFile);
const issue: SonarIssue = {
  key: 'FIXTURE-TYPESCRIPT-S1481-0002',
  rule: 'typescript:S1481',
  severity: 'MAJOR',
  type: 'CODE_SMELL',
  component: 'project:src/sample.ts',
  line: 2,
  message: 'FIXTURE verifier test',
  status: 'OPEN',
  creationDate: '2025-01-01T00:00:00Z',
};

async function makeBranch(changedFile = 'src/sample.ts', content = 'export const sample = 2;\n') {
  const root = await mkdtemp(join(tmpdir(), 'night-watchman-verifier-'));
  await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: root });
  await execFileAsync('git', ['config', 'user.name', 'Night Watchman Test'], { cwd: root });
  await execFileAsync('git', ['config', 'user.email', 'night-watchman-test@example.invalid'], { cwd: root });
  await writeFile(join(root, '.gitignore'), 'runs/evidence/\nruns/*.log\n');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src/sample.ts'), 'export const sample = 1;\n');
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: root });
  const branch = 'night-watchman/fix-fixture-verifier';
  await gitOperations.createBranch(root, branch, 'main');
  const target = join(root, changedFile);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, content);
  const evidenceDir = join(root, 'runs/evidence/fixture-verifier');
  await mkdir(evidenceDir, { recursive: true });
  const ownedUntracked = changedFile.startsWith('tests/') ? [changedFile] : [];
  await writeFile(join(evidenceDir, 'untracked-files.json'), JSON.stringify(ownedUntracked), 'utf8');
  return { root, branch, evidenceDir };
}

function successCommand(): RunCommand {
  return async (_command, args): Promise<CommandResult> => ({
    stdout: `${args.join(' ')} passed\n`,
    stderr: '',
    exitCode: 0,
    timedOut: false,
  });
}

function noPr(creates: { count: number }): GitHubOperations {
  return {
    async existingPrForBranch() { return undefined; },
    async createPr(_root, _branch, _title, body) {
      creates.count += 1;
      assert.match(body, /SonarQube PR quality gate: in progress/);
      assert.match(body, /A human merges after review; nothing auto-merges\./);
      return 'https://example.invalid/night-watchman/pull/2';
    },
    async editPr() {},
    async closePr() {},
  };
}

test('PR is created before PR-gate polling and retained with a final PASS checks table', async () => {
  const { root, branch, evidenceDir } = await makeBranch();
  const creates = { count: 0 };
  const pushes = { count: 0 };
  const events: string[] = [];
  let finalBody = '';
  const git: GitOperations = { ...gitOperations, async pushBranch() { pushes.count += 1; } };
  const gh: GitHubOperations = {
    async existingPrForBranch() { return undefined; },
    async createPr(_root, _branch, _title, body) {
      events.push('create');
      creates.count += 1;
      assert.match(body, /quality gate: in progress/);
      return 'https://example.invalid/night-watchman/pull/2';
    },
    async editPr(_root, number, body) {
      events.push('edit');
      assert.equal(number, 2);
      finalBody = body;
    },
    async closePr() { assert.fail('passing gate must not close the PR'); },
  };
  try {
    const result = await verifyFix(issue, { issueKey: issue.key, branch, status: 'fixed', evidenceDir }, {
      repoRoot: root, git, gh, runCommand: successCommand(),
      fetchGate: async number => { events.push('gate'); assert.equal(number, '2'); return { status: 'OK', conditions: [] }; },
      gatePollTimeoutMs: 0, runLogFile: join(root, 'runs/latest.log'),
    });
    assert.equal(result.verdict, 'pass');
    assert.equal(result.prUrl, 'https://example.invalid/night-watchman/pull/2');
    assert.equal(creates.count, 1);
    assert.equal(pushes.count, 1);
    assert.ok(events.indexOf('create') < events.indexOf('gate'));
    assert.ok(events.indexOf('gate') < events.lastIndexOf('edit'));
    assert.match(finalBody, /SonarQube PR quality gate: PASS/);
    assert.match(finalBody, /\| Check \| Result \| Evidence \|/);
    assert.ok(finalBody.includes('\n| Diff cap | PASS |'));
    assert.equal(await gitOperations.currentBranch(root), branch);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('failed gh pr edit is logged but cannot close or roll back a passing PR', async () => {
  const { root, branch, evidenceDir } = await makeBranch();
  const events: string[] = [];
  const git: GitOperations = { ...gitOperations, async pushBranch() {} };
  const gh: GitHubOperations = {
    async existingPrForBranch() { return undefined; },
    async createPr(_root, _branch, _title, body) {
      events.push('create');
      assert.match(body, /quality gate: in progress/);
      return 'https://example.invalid/night-watchman/pull/8';
    },
    async editPr() { events.push('edit-failed'); throw new Error('gh pr edit failed (exit 1)'); },
    async closePr() { events.push('close'); assert.fail('a passing gate must leave the PR open'); },
  };
  const runLogFile = join(root, 'runs/latest.log');
  try {
    const result = await verifyFix(issue, { issueKey: issue.key, branch, status: 'fixed', evidenceDir }, {
      repoRoot: root, git, gh, runCommand: successCommand(),
      fetchGate: async number => { events.push('gate'); assert.equal(number, '8'); return { status: 'OK', conditions: [] }; },
      gatePollTimeoutMs: 0, runLogFile,
    });
    assert.equal(result.verdict, 'pass');
    assert.equal(result.prUrl, 'https://example.invalid/night-watchman/pull/8');
    assert.ok(events.indexOf('create') < events.indexOf('gate'));
    assert.ok(events.indexOf('gate') < events.indexOf('edit-failed'));
    assert.ok(!events.includes('close'));
    assert.equal(await gitOperations.currentBranch(root), branch);
    assert.equal(await gitOperations.branchExists(root, branch), true);
    const log = await readFile(runLogFile, 'utf8');
    assert.ok(log.includes('gate.body_update_failed'));
    assert.match(log, /gh pr edit failed \(exit 1\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('diff cap failure rolls back the local branch and never publishes', async () => {
  const bigText = `${Array.from({ length: 130 }, (_, index) => `export const line_${index} = ${index};`).join('\n')}\n`;
  const { root, branch, evidenceDir } = await makeBranch('src/sample.ts', bigText);
  const creates = { count: 0 };
  const pushes = { count: 0 };
  const git: GitOperations = { ...gitOperations, async pushBranch() { pushes.count += 1; } };
  try {
    const result = await verifyFix(issue, { issueKey: issue.key, branch, status: 'fixed', evidenceDir }, {
      repoRoot: root, git, gh: noPr(creates), runCommand: successCommand(),
      fetchGate: async () => ({ status: 'OK', conditions: [] }), runLogFile: join(root, 'runs/latest.log'),
    });
    assert.equal(result.verdict, 'fail');
    assert.match(result.reason ?? '', /Diff cap/);
    assert.equal(creates.count, 0);
    assert.equal(pushes.count, 0);
    assert.equal(await gitOperations.currentBranch(root), 'main');
    assert.equal(await gitOperations.branchExists(root, branch), false);
    assert.equal(await gitOperations.isCleanTree(root), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('protected test-path changes fail verification without publishing', async () => {
  const { root, branch, evidenceDir } = await makeBranch('tests/unsafe.test.ts', 'test("changed", () => {});\n');
  const creates = { count: 0 };
  const git: GitOperations = { ...gitOperations, async pushBranch() { assert.fail('must not push'); } };
  try {
    const result = await verifyFix(issue, { issueKey: issue.key, branch, status: 'fixed', evidenceDir }, {
      repoRoot: root, git, gh: noPr(creates), runCommand: successCommand(),
      fetchGate: async () => ({ status: 'OK', conditions: [] }), runLogFile: join(root, 'runs/latest.log'),
    });
    assert.equal(result.verdict, 'fail');
    assert.match(result.reason ?? '', /Protected paths/);
    assert.equal(creates.count, 0);
    assert.equal(await gitOperations.currentBranch(root), 'main');
    assert.equal(await gitOperations.isCleanTree(root), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('failing npm test is recorded and blocks publication', async () => {
  const { root, branch, evidenceDir } = await makeBranch();
  const creates = { count: 0 };
  const commands: string[] = [];
  const failingTest: RunCommand = async (_command, args) => {
    commands.push(args.join(' '));
    return args[0] === 'test'
      ? { stdout: 'test failure tail', stderr: '', exitCode: 1, timedOut: false }
      : { stdout: 'typecheck passed', stderr: '', exitCode: 0, timedOut: false };
  };
  const git: GitOperations = { ...gitOperations, async pushBranch() { assert.fail('must not push'); } };
  try {
    const result = await verifyFix(issue, { issueKey: issue.key, branch, status: 'fixed', evidenceDir }, {
      repoRoot: root, git, gh: noPr(creates), runCommand: failingTest,
      fetchGate: async () => ({ status: 'OK', conditions: [] }), runLogFile: join(root, 'runs/latest.log'),
    });
    assert.equal(result.verdict, 'fail');
    assert.ok(commands.includes('run typecheck'));
    assert.ok(commands.includes('test'));
    assert.match(result.reason ?? '', /npm test/);
    assert.equal(creates.count, 0);
    assert.equal(await gitOperations.currentBranch(root), 'main');
    assert.equal(await gitOperations.isCleanTree(root), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PR gate ERROR closes the created PR and rolls back local and remote fix branch', async () => {
  const { root, branch, evidenceDir } = await makeBranch();
  const creates = { count: 0 };
  const deletedRemote = { value: false };
  const closed = { value: false };
  const events: string[] = [];
  const git: GitOperations = {
    ...gitOperations,
    async pushBranch() {},
    async deleteBranch(repo, name, remote) {
      deletedRemote.value = remote === true;
      await gitOperations.deleteBranch(repo, name, false);
    },
  };
  try {
    const gh: GitHubOperations = {
      async existingPrForBranch() { events.push('existing'); return undefined; },
      async createPr(_root, _branch, _title, body) {
        events.push('create');
        creates.count += 1;
        assert.match(body, /quality gate: in progress/);
        return 'https://example.invalid/night-watchman/pull/2';
      },
      async editPr(_root, number, body) { events.push('edit'); assert.equal(number, 2); assert.match(body, /quality gate: ERROR/); },
      async closePr(_root, number, comment) { events.push('close'); assert.equal(number, 2); assert.match(comment, /reported ERROR/); closed.value = true; },
    };
    const result = await verifyFix(issue, { issueKey: issue.key, branch, status: 'fixed', evidenceDir }, {
      repoRoot: root, git, gh, runCommand: successCommand(),
      fetchGate: async number => { events.push('gate'); assert.equal(number, '2'); return { status: 'ERROR', conditions: [] }; }, gatePollTimeoutMs: 0,
      runLogFile: join(root, 'runs/latest.log'),
    });
    assert.equal(result.verdict, 'fail');
    assert.equal(result.prUrl, 'https://example.invalid/night-watchman/pull/2');
    assert.match(result.reason ?? '', /PR #2 was closed/);
    assert.equal(closed.value, true);
    assert.ok(events.indexOf('create') < events.indexOf('gate'));
    assert.ok(events.indexOf('gate') < events.indexOf('close'));
    assert.equal(deletedRemote.value, true);
    assert.equal(creates.count, 1);
    assert.equal(await gitOperations.currentBranch(root), 'main');
    assert.equal(await gitOperations.branchExists(root, branch), false);
    assert.equal(await gitOperations.isCleanTree(root), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PR gate timeout keeps the PR open and returns a pending verdict', async () => {
  const { root, branch, evidenceDir } = await makeBranch();
  const events: string[] = [];
  let bodyAfterGate = '';
  let closed = false;
  const gh: GitHubOperations = {
    async existingPrForBranch() {
      events.push('existing');
      return { number: 2, url: 'https://example.invalid/night-watchman/pull/2', state: 'OPEN' };
    },
    async createPr() { assert.fail('must reuse existing PR'); },
    async editPr(_root, number, body) { assert.equal(number, 2); events.push('edit'); bodyAfterGate = body; },
    async closePr() { closed = true; },
  };
  const git: GitOperations = { ...gitOperations, async pushBranch() {} };
  try {
    const result = await verifyFix(issue, { issueKey: issue.key, branch, status: 'fixed', evidenceDir }, {
      repoRoot: root, git, gh, runCommand: successCommand(),
      fetchGate: async number => { events.push('gate'); assert.equal(number, '2'); return { status: 'PENDING', conditions: [] }; },
      gatePollTimeoutMs: 0, runLogFile: join(root, 'runs/latest.log'),
    });
    assert.equal(result.verdict, 'pending');
    assert.equal(result.prUrl, 'https://example.invalid/night-watchman/pull/2');
    assert.match(result.reason ?? '', /PR #2 is open and gate analysis has not reported yet/);
    assert.match(bodyAfterGate, /SonarQube PR quality gate: PENDING/);
    assert.ok(events.indexOf('edit') < events.indexOf('gate'));
    assert.ok(events.lastIndexOf('gate') < events.lastIndexOf('edit'));
    assert.equal(closed, false);
    assert.equal(await gitOperations.branchExists(root, branch), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
