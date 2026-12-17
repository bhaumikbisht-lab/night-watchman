import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadCheckpoint } from '../src/lib/checkpoint.js';
import { RULE_ALLOWLIST, runCycle, resumeCycle, triageIssues, type CycleInput } from '../src/agents/workflow.js';

test('triage allowlist sends permitted rules to fixQueue and unknown rules to needsHuman', () => {
  const result = triageIssues([
    { key: 'safe-issue', rule: RULE_ALLOWLIST[0], severity: 'MAJOR', type: 'CODE_SMELL', component: 'sample:src/safe.ts' },
    { key: 'unknown-issue', rule: 'unknown:rule', severity: 'MINOR', type: 'CODE_SMELL', component: 'sample:src/unknown.ts' },
  ]);
  assert.deepEqual(result.fixQueue.map(issue => issue.key), ['safe-issue']);
  assert.deepEqual(result.needsHuman.map(issue => issue.key), ['unknown-issue']);
});

test('resume continues after failed triage without rerunning the completed watch step', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'night-watchman-resume-'));
  const checkpointFile = join(directory, 'checkpoint.json');
  const runLogFile = join(directory, 'run.log');
  const counters = { watch: 0, triageFailures: 0 };
  const input: CycleInput = {
    issues: [{ id: 'issue-1', rule: RULE_ALLOWLIST[0] }],
    testFailTriageOnce: true,
  };
  const options = { checkpointFile, runLogFile, reportDirectory: join(directory, 'reports'), testCounters: counters };

  try {
    const firstRun = await runCycle(input, options);
    assert.equal(firstRun.status, 'failed');
    assert.equal(counters.watch, 1);
    const checkpoint = await loadCheckpoint<{ completedNodeIds: string[] }>(checkpointFile);
    assert.ok(checkpoint);
    assert.ok(checkpoint.completedNodeIds.includes('watch'));

    const resumedRun = await resumeCycle(options);
    assert.equal(resumedRun.resumed, true);
    if (resumedRun.resumed) assert.equal(resumedRun.result.status, 'succeeded');
    assert.equal(counters.watch, 1);
    assert.equal(await loadCheckpoint(checkpointFile), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
