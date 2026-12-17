import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildReport, writeReport, type NightState } from '../src/agents/reporter.js';

// Deliberately synthetic test fixture data; never written into the repository's reports/ directory.
const fixture: NightState = {
  date: '2025-03-04', cycles: 4, cyclesCompleted: 3, heartbeats: 12, issuesSeen: 8, fixAttempts: 3,
  fixed: [{ issueKey: 'issue-1', rule: 'typescript:S1481', severity: 'MAJOR', file: 'src/a.ts', prUrl: 'https://example.invalid/pr/1', gate: 'PASS', checks: [{ name: 'npm test', ok: true }] }],
  rejected: [{ issueKey: 'issue-2', rule: 'typescript:S1854', severity: 'MINOR', file: 'src/b.ts', reason: 'Diff cap exceeded.' }],
  needsHuman: [{ issueKey: 'issue-3', rule: 'other:rule', severity: 'CRITICAL', file: 'src/c.ts', why: 'rule not allowlisted' }],
  failures: ['one cycle error'], caps: { maxCycles: 50, maxFixesPerCycle: 3 },
};

test('buildReport renders real counts, PR/check/gate, rejection and human-review reasons', () => {
  const report = buildReport(fixture);
  assert.match(report.summary, /1 fixed, 1 rejected, 1 need human review/);
  assert.match(report.markdown, /\[PR\]/);
  assert.match(report.markdown, /Diff cap exceeded/);
  assert.match(report.markdown, /rule not allowlisted/);
  assert.match(report.markdown, /Nothing was auto-merged/);
  assert.match(report.html, /npm test: PASS/);
});

test('report output escapes HTML values and writes unique dated files without overwriting', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'night-watchman-reporter-'));
  try {
    const malicious: NightState = { ...fixture, fixed: [{ issueKey: '<script>alert(1)</script>', rule: 'x<&', file: '<img src=x onerror=1>', prUrl: 'javascript:alert(1)' }] };
    const rendered = buildReport(malicious);
    assert.doesNotMatch(rendered.html, /<script>|<img src/);
    assert.match(rendered.html, /&lt;script&gt;/);
    const first = await writeReport(fixture, { directory, runLogFile: join(directory, 'run.log') });
    const second = await writeReport(fixture, { directory, runLogFile: join(directory, 'run.log') });
    assert.equal(first.markdownPath, join(directory, 'morning-report-2025-03-04.md'));
    assert.equal(second.markdownPath, join(directory, 'morning-report-2025-03-04-2.md'));
    assert.match(await readFile(first.markdownPath, 'utf8'), /Morning Report/);
    assert.match(await readFile(join(directory, 'run.log'), 'utf8'), /report\.written/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
