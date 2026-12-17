import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearCheckpoint, loadCheckpoint, saveCheckpoint } from '../src/lib/checkpoint.js';

test('checkpoint save/load/clear round-trips atomically without leaving a temp file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'night-watchman-checkpoint-'));
  const file = join(directory, 'checkpoint.json');
  try {
    const data = { input: { issues: [{ id: 'issue-1', rule: 'java:S1128' }] }, completedNodeIds: ['input', 'watch'] };
    await saveCheckpoint(file, data);
    assert.deepEqual(await loadCheckpoint(file), data);
    assert.deepEqual(await readdir(directory), ['checkpoint.json']);
    await clearCheckpoint(file);
    assert.equal(await loadCheckpoint(file), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('loading a missing checkpoint returns null', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'night-watchman-missing-'));
  try {
    assert.equal(await loadCheckpoint(join(directory, 'missing.json')), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
