import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { MAX_FIXES_PER_CYCLE, SAFE_RULES, triageIssues, type TriageIssue } from '../src/agents/triager.js';

const fixture = JSON.parse(await readFile(new URL('./fixtures/sonar-issues.json', import.meta.url), 'utf8')) as {
  issues: TriageIssue[];
};

function issue(overrides: Partial<TriageIssue> = {}): TriageIssue {
  return {
    key: 'FIXTURE-ISSUE',
    rule: 'typescript:S1481',
    severity: 'MAJOR',
    type: 'CODE_SMELL',
    component: 'sample:src/sample.ts',
    creationDate: '2025-01-01T00:00:00+0000',
    ...overrides,
  };
}

test('allowlist sends only listed code smells to fixQueue', () => {
  const result = triageIssues([
    ...fixture.issues,
    issue({ key: 'FIXTURE-TYPESCRIPT-S8786', rule: 'typescript:S8786', severity: 'MAJOR', type: 'CODE_SMELL' }),
  ]);
  assert.deepEqual(result.fixQueue.map(item => item.key), [
    'FIXTURE-TYPESCRIPT-S8786',
    'FIXTURE-TYPESCRIPT-S1481',
    'FIXTURE-TYPESCRIPT-S1128',
  ]);
  assert.deepEqual(result.needsHuman.map(item => item.key), [
    'FIXTURE-VULNERABILITY',
    'FIXTURE-BUG',
    'FIXTURE-UNKNOWN-RULE',
  ]);
  assert.ok(result.needsHuman.every(item => item.reason.length > 0));
  assert.equal(SAFE_RULES['typescript:S8786'], 'regex simplification, branch-only with verifier proof');
  assert.equal(Object.keys(SAFE_RULES).length, 5);
});

test('ranks by severity then oldest creation date', () => {
  const result = triageIssues([
    issue({ key: 'minor-old', severity: 'MINOR', creationDate: '2020-01-01T00:00:00Z' }),
    issue({ key: 'critical-new', severity: 'CRITICAL', creationDate: '2024-01-01T00:00:00Z' }),
    issue({ key: 'blocker-new', severity: 'BLOCKER', creationDate: '2024-01-01T00:00:00Z' }),
    issue({ key: 'critical-old', severity: 'CRITICAL', creationDate: '2023-01-01T00:00:00Z' }),
  ]);
  assert.deepEqual(result.fixQueue.map(item => item.key), ['blocker-new', 'critical-old', 'critical-new']);
  assert.equal(result.needsHuman[0].key, 'minor-old');
});

test('caps fixQueue at three and routes overflow to needsHuman', () => {
  const issues = Array.from({ length: MAX_FIXES_PER_CYCLE + 1 }, (_, index) => issue({ key: `FIXTURE-CAP-${index}` }));
  const result = triageIssues(issues);
  assert.equal(result.fixQueue.length, MAX_FIXES_PER_CYCLE);
  assert.equal(result.needsHuman.length, 1);
  assert.equal(result.needsHuman[0].reason, 'cycle cap');
});
