import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseNightArgs, runNight } from '../src/cli/loop.js';
import { saveCheckpoint } from '../src/lib/checkpoint.js';

// Synthetic cycle result fixtures only; these tests never call SonarQube, Tirion, or GitHub.
function succeeded(issuesSeen: number) {
  return { status: 'succeeded', output: { content: { summary: { text: 'cycle summary', issuesSeen, fixAttempts: 1, fixed: [{ issueKey: `issue-${issuesSeen}`, rule: 'typescript:S1481', severity: 'MAJOR', file: 'src/example.ts', prUrl: 'https://example.invalid/pr/1', gate: 'PASS', checks: [{ name: 'tests', ok: true }] }], rejected: [], needsHuman: [], alreadyOpen: [], skipped: [] } } } };
}

test('night argument parser supports tick seconds and rejects conflicting tick options', () => {
  assert.deepEqual(parseNightArgs(['--hours', '0.01', '--tick-seconds', '5']), { hours: 0.01, tickSeconds: 5, maxFixesPerCycle: 3 });
  assert.throws(() => parseNightArgs(['--tick-seconds', '5', '--tick-minutes', '1']), /mutually exclusive/);
});

async function fixtureDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'night-watchman-loop-'));
}

test('loop logs ISO heartbeats, continues after a failed cycle, and writes a final report', async () => {
  const directory = await fixtureDirectory();
  let now = Date.parse('2025-04-01T00:00:00.000Z');
  let calls = 0;
  try {
    const result = await runNight({
      hours: 0.01, tickSeconds: 1, maxCycles: 3, runDirectory: join(directory, 'runs'),
      stateFile: join(directory, 'runs/state.json'), checkpointFile: join(directory, 'runs/checkpoint.json'),
      reportDirectory: join(directory, 'reports'), stopFile: join(directory, 'runs/STOP'), now: () => now,
      sleep: async milliseconds => { now += milliseconds; },
      runCycle: async () => {
        calls += 1;
        if (calls === 2) throw new Error('fixture cycle failure');
        return succeeded(calls);
      },
    });
    assert.equal(calls, 3);
    assert.equal(result.state.heartbeats, 3);
    assert.equal(result.state.cycles, 3);
    assert.equal(result.state.cyclesCompleted, 2);
    assert.equal(result.state.fixed?.length, 2);
    assert.match(result.state.failures?.[0] ?? '', /fixture cycle failure/);
    assert.ok(result.report?.markdownPath.endsWith('morning-report-2025-04-01.md'));
    const log = await readFile(join(directory, 'runs/night-2025-04-01.log'), 'utf8');
    assert.match(log, /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z night\.heartbeat/);
    assert.match(log, /night\.cycle_failed/);
    assert.match(log, /night\.finished/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('STOP created during a cycle lets that cycle finish, writes a report, and exits stopped', async () => {
  const directory = await fixtureDirectory();
  const stopFile = join(directory, 'runs/STOP');
  const now = Date.parse('2025-04-03T00:00:00.000Z');
  let calls = 0;
  try {
    const result = await runNight({
      hours: 1, tickSeconds: 1, runDirectory: join(directory, 'runs'), stateFile: join(directory, 'runs/state.json'),
      checkpointFile: join(directory, 'runs/checkpoint.json'), reportDirectory: join(directory, 'reports'), stopFile, now: () => now,
      runCycle: async () => { calls += 1; await fs.mkdir(join(directory, 'runs'), { recursive: true }); await writeFile(stopFile, 'stop'); return succeeded(1); },
    });
    assert.equal(calls, 1);
    assert.equal(result.stopReason, 'stop-file');
    assert.ok(result.report);
    assert.match(await readFile(join(directory, 'runs/night-2025-04-03.log'), 'utf8'), /night\.stopped/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('loop restores night-state and resumes an unfinished checkpoint before starting a new cycle', async () => {
  const directory = await fixtureDirectory();
  const now = Date.parse('2025-04-02T01:00:00.000Z');
  const runDirectory = join(directory, 'runs');
  const stateFile = join(runDirectory, 'night-state.json');
  const checkpointFile = join(runDirectory, 'checkpoint.json');
  await fs.mkdir(runDirectory, { recursive: true });
  await saveCheckpoint(stateFile, { date: '2025-04-02', startedAt: new Date(now).toISOString(), cycles: 1, cyclesCompleted: 1, heartbeats: 4, issuesSeen: 2, fixAttempts: 1, fixed: [], rejected: [], needsHuman: [], alreadyOpen: [], skipped: [], failures: [] });
  await saveCheckpoint(checkpointFile, { unfinished: true });
  let resumed = 0;
  try {
    const result = await runNight({
      hours: 1, tickSeconds: 1, maxCycles: 2, runDirectory, stateFile, checkpointFile,
      reportDirectory: join(directory, 'reports'), stopFile: join(runDirectory, 'STOP'), now: () => now,
      resumeCycle: async () => { resumed += 1; return { resumed: true, result: succeeded(3) }; },
      runCycle: async () => { assert.fail('must resume checkpoint before new cycle'); },
    });
    assert.equal(resumed, 1);
    assert.equal(result.state.cycles, 2);
    assert.equal(result.state.heartbeats, 5);
    assert.equal(result.state.issuesSeen, 5);
    assert.match(await readFile(join(runDirectory, 'night-2025-04-02.log'), 'utf8'), /night\.state_restored/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
