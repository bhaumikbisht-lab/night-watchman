// FIXTURE: tests/fixtures/sonar-issues.json is sample API data for local stubs, not live project data.
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fetchGateStatus, fetchGateStatusForPullRequest, fetchIssues, fetchMeasures, type SonarOptions } from '../src/lib/sonar.js';
import { watchDisplayFromCycleResult } from '../src/cli/watch-output.js';

const fixture = JSON.parse(await readFile(new URL('./fixtures/sonar-issues.json', import.meta.url), 'utf8')) as {
  issues: Array<Record<string, unknown>>;
  paging: { total: number };
};
// Labelled fixture with real SonarQube API response shape; values are synthetic test data.
const projectResponses = JSON.parse(await readFile(new URL('./fixtures/sonar-project-responses.json', import.meta.url), 'utf8')) as {
  qualityGate: Record<string, unknown>;
  measures: Record<string, unknown>;
};

type Responder = (request: IncomingMessage, response: ServerResponse) => void;

async function startStub(responder: Responder) {
  const server = createServer(responder);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}

function json(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

test('Sonar client maps issues and reads gate and measure summaries from local API stubs', async () => {
  const observed: string[] = [];
  const stub = await startStub((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    observed.push(`${url.pathname}${url.search}`);
    if (url.pathname === '/api/issues/search') {
      const sample = structuredClone(fixture);
      sample.issues[0].message = 'M'.repeat(250);
      json(response, sample);
    } else if (url.pathname === '/api/qualitygates/project_status') {
      json(response, projectResponses.qualityGate);
    } else {
      json(response, projectResponses.measures);
    }
  });

  try {
    const options: SonarOptions = { baseUrl: stub.baseUrl, projectKey: 'fixture-project', organization: 'fixture-org' };
    const issues = await fetchIssues(options);
    const gate = await fetchGateStatus('main', options);
    const measures = await fetchMeasures('main', options);
    const pullRequestGate = await fetchGateStatusForPullRequest('42', options);
    assert.equal(issues.length, 5);
    assert.equal(issues[0].key, 'FIXTURE-TYPESCRIPT-S1481');
    assert.equal(issues[0].message.length, 200);
    assert.equal(issues[0].line, 12);
    assert.equal(gate.status, 'OK');
    assert.equal(gate.conditions[0].metricKey, 'bugs');
    assert.deepEqual(measures, { ncloc: '42', alert_status: 'OK' });
    assert.equal(pullRequestGate.status, 'OK');
    const display = watchDisplayFromCycleResult({ output: { content: { summary: { gateStatus: gate.status, measures } } } });
    assert.equal(display.gateStatus, 'OK');
    assert.deepEqual(display.measures, { ncloc: '42', alert_status: 'OK' });
    assert.match(observed[0], /componentKeys=fixture-project/);
    assert.match(observed[0], /resolved=false/);
    assert.match(observed[0], /ps=100/);
    assert.match(observed[0], /organization=fixture-org/);
    assert.match(observed[1], /branch=main/);
    assert.match(observed[2], /metricKeys=ncloc%2Cbugs%2Cvulnerabilities%2Ccode_smells%2Calert_status/);
    assert.match(observed[3], /pullRequest=42/);
    assert.doesNotMatch(observed[3], /branch=/);
  } finally {
    await stub.close();
  }
});

test('issue pagination stops at the hard limit of 500', async () => {
  const requestedPages: string[] = [];
  const stub = await startStub((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requestedPages.push(url.searchParams.get('p') ?? '');
    json(response, {
      issues: Array.from({ length: 100 }, (_, index) => ({
        key: `FIXTURE-${url.searchParams.get('p')}-${index}`,
        rule: 'typescript:S1481',
        severity: 'MINOR',
        type: 'CODE_SMELL',
        component: 'sample:src/file.ts',
        message: 'FIXTURE issue',
        status: 'OPEN',
        creationDate: '2025-01-01T00:00:00Z',
      })),
      paging: { total: 900 },
    });
  });
  try {
    assert.equal((await fetchIssues({ baseUrl: stub.baseUrl })).length, 500);
    assert.deepEqual(requestedPages, ['1', '2', '3', '4', '5']);
  } finally {
    await stub.close();
  }
});

test('Sonar errors include HTTP status and excerpt but redact the configured token', async () => {
  const secret = 'test-secret-not-for-output';
  const stub = await startStub((request, response) => {
    assert.equal(request.headers.authorization, `Basic ${Buffer.from(`${secret}:`).toString('base64')}`);
    response.writeHead(500, { 'Content-Type': 'text/plain' });
    response.end(`failure for ${secret}`);
  });

  try {
    await assert.rejects(fetchIssues({ baseUrl: stub.baseUrl, token: secret }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /HTTP 500/);
      assert.doesNotMatch(error.message, new RegExp(secret));
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    });
  } finally {
    await stub.close();
  }
});
