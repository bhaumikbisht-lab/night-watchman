import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { fixIssue, branchNameFor } from '../src/agents/fixer.js';
import { gitOperations, runExecFile, type GitHubOperations } from '../src/lib/git.js';
import type { SonarIssue } from '../src/lib/sonar.js';

const execFileAsync = promisify(execFile);
const STUB = fileURLToPath(new URL('./fixtures/stub-tirion.mjs', import.meta.url));

const issue: SonarIssue = {
  key: 'FIXTURE-TYPESCRIPT-S1481-0001',
  rule: 'typescript:S1481',
  severity: 'MAJOR',
  type: 'CODE_SMELL',
  component: 'project:src/sample.ts',
  line: 2,
  message: 'FIXTURE test issue',
  status: 'OPEN',
  creationDate: '2025-01-01T00:00:00Z',
};

async function makeRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'night-watchman-fixer-'));
  await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: root });
  await execFileAsync('git', ['config', 'user.name', 'Night Watchman Test'], { cwd: root });
  await execFileAsync('git', ['config', 'user.email', 'night-watchman-test@example.invalid'], { cwd: root });
  await writeFile(join(root, '.gitignore'), 'runs/evidence/\nruns/*.log\nruns/archive/\nreports/*.html\ncounter.txt\n');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src/sample.ts'), 'export const sample = 1;\n');
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: root });
  return root;
}

function stubEnv(root: string, mode = ''): Record<string, string> {
  return {
    STUB_TIRION_FILE: join(root, 'src/sample.ts'),
    STUB_TIRION_COUNTER: join(root, 'counter.txt'),
    STUB_TIRION_EXPECTED_MODEL: process.env.NIGHT_WATCHMAN_TIRION_MODEL || 'gpt-6-luna',
    ...(mode ? { STUB_TIRION_MODE: mode } : {}),
  };
}

test('fixer uses a deterministic branch, records evidence, and skips Tirion when a PR already exists', async () => {
  const root = await makeRepo();
  let prChecks = 0;
  const gh: GitHubOperations = {
    async existingPrForBranch() {
      prChecks += 1;
      return prChecks === 1 ? undefined : { number: 7, url: 'https://example.invalid/pr/7', state: 'OPEN' };
    },
    async createPr() { throw new Error('unexpected PR creation from fixer'); },
    async editPr() {},
    async closePr() {},
  };
  try {
    const branch = branchNameFor(issue);
    assert.equal(branch, 'night-watchman/fix-fixture-type');
    const options = { repoRoot: root, gh, tirionCommand: process.execPath, tirionArgs: [STUB], tirionEnv: stubEnv(root) };
    const first = await fixIssue(issue, options);
    assert.equal(first.status, 'fixed');
    assert.equal(first.branch, branch);
    assert.ok(first.evidenceDir);
    assert.match(await readFile(join(root, 'src/sample.ts'), 'utf8'), /STUB deterministic edit/);
    assert.deepEqual((await readdir(first.evidenceDir!)).sort(), ['exit', 'result-json', 'stderr', 'stdout', 'untracked-files.json']);
    assert.equal((await readFile(join(root, 'counter.txt'), 'utf8')).trim().split('\n').length, 1);

    await gitOperations.commit(root, 'prepare clean tree for PR idempotency assertion');
    const second = await fixIssue(issue, options);
    assert.equal(second.status, 'already-open');
    assert.equal(second.prUrl, 'https://example.invalid/pr/7');
    assert.equal((await readFile(join(root, 'counter.txt'), 'utf8')).trim().split('\n').length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Fixer ignores untracked report and run artifacts', async () => {
  const root = await makeRepo();
  const reportFile = join(root, 'reports', 'agent-output.tmp');
  const stateFile = join(root, 'runs', 'night-state.json');
  const gh: GitHubOperations = {
    async existingPrForBranch() { return undefined; },
    async createPr() { throw new Error('fixer must not create a PR'); },
    async editPr() {},
    async closePr() {},
  };
  try {
    await mkdir(join(root, 'reports'), { recursive: true });
    await mkdir(join(root, 'runs'), { recursive: true });
    await writeFile(reportFile, 'generated report output\\n');
    await writeFile(stateFile, '{"cycles":1}\\n');
    assert.equal(await gitOperations.isCleanTree(root), true);
    const result = await fixIssue(issue, {
      repoRoot: root, gh, tirionCommand: process.execPath, tirionArgs: [STUB], tirionEnv: stubEnv(root),
    });
    assert.equal(result.status, 'fixed');
    assert.equal(await readFile(reportFile, 'utf8'), 'generated report output\\n');
    assert.equal(await readFile(stateFile, 'utf8'), '{"cycles":1}\\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Fixer still refuses a modified tracked file', async () => {
  const root = await makeRepo();
  const trackedFile = join(root, 'src/sample.ts');
  const changedContent = 'export const sample = 2;\\n';
  const gh: GitHubOperations = {
    async existingPrForBranch() { return undefined; },
    async createPr() { throw new Error('fixer must not create a PR'); },
    async editPr() {},
    async closePr() {},
  };
  try {
    await writeFile(trackedFile, changedContent);
    const result = await fixIssue(issue, {
      repoRoot: root, gh, tirionCommand: process.execPath, tirionArgs: [STUB], tirionEnv: stubEnv(root),
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'working tree is dirty');
    assert.equal(await readFile(trackedFile, 'utf8'), changedContent);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Fixer passes NIGHT_WATCHMAN_TIRION_MODEL to the Tirion build-base-model flag', async () => {
  const root = await makeRepo();
  const previousModel = process.env.NIGHT_WATCHMAN_TIRION_MODEL;
  process.env.NIGHT_WATCHMAN_TIRION_MODEL = 'fixture-build-model';
  const gh: GitHubOperations = {
    async existingPrForBranch() { return undefined; },
    async createPr() { throw new Error('unexpected PR creation from fixer'); },
    async editPr() {},
    async closePr() {},
  };
  try {
    const result = await fixIssue(issue, {
      repoRoot: root,
      gh,
      tirionCommand: process.execPath,
      tirionArgs: [STUB],
      tirionEnv: stubEnv(root),
    });
    assert.equal(result.status, 'fixed');
  } finally {
    if (previousModel === undefined) delete process.env.NIGHT_WATCHMAN_TIRION_MODEL;
    else process.env.NIGHT_WATCHMAN_TIRION_MODEL = previousModel;
    await rm(root, { recursive: true, force: true });
  }
});

test('fixer records failed Tirion result without hiding its evidence', async () => {
  const root = await makeRepo();
  const gh: GitHubOperations = {
    async existingPrForBranch() { return undefined; },
    async createPr() { throw new Error('fixer must not create a PR'); },
    async editPr() {},
    async closePr() {},
  };
  try {
    const result = await fixIssue(issue, {
      repoRoot: root,
      gh,
      tirionCommand: process.execPath,
      tirionArgs: [STUB],
      tirionEnv: stubEnv(root, 'fail'),
    });
    assert.equal(result.status, 'failed');
    assert.match(result.reason ?? '', /Tirion failed/);
    assert.ok(result.evidenceDir);
    assert.match(await readFile(join(result.evidenceDir!, 'stderr'), 'utf8'), /STUB intentional failure/);
    assert.equal(await runExecFile('git', ['branch', '--show-current'], { cwd: root }).then(r => r.stdout.trim()), result.branch);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
