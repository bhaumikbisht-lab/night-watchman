import {
  fetchGateStatus,
  fetchIssues,
  fetchMeasures,
  type SonarGateStatus,
  type SonarIssue,
  type SonarMeasures,
  type SonarOptions,
} from '../lib/sonar.js';

export interface WatchIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly line?: number;
  readonly creationDate: string;
  readonly message: string;
  readonly status: string;
}

export interface WatchSummary {
  readonly fetchedAt: string;
  readonly issueCount: number;
  readonly issues: WatchIssue[];
  readonly gateStatus: SonarGateStatus;
  readonly measures: SonarMeasures;
}

function compactIssue(issue: SonarIssue): WatchIssue {
  return {
    key: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    type: issue.type,
    component: issue.component,
    ...(issue.line === undefined ? {} : { line: issue.line }),
    creationDate: issue.creationDate,
    message: issue.message.slice(0, 200),
    status: issue.status,
  };
}

export async function watchSonar(options: SonarOptions = {}): Promise<WatchSummary> {
  const [issues, gateStatus, measures] = await Promise.all([
    fetchIssues(options),
    fetchGateStatus('main', options),
    fetchMeasures('main', options),
  ]);
  return {
    fetchedAt: new Date().toISOString(),
    issueCount: issues.length,
    issues: issues.map(compactIssue),
    gateStatus,
    measures,
  };
}

export function summarizeInputIssues(issues: readonly unknown[]): WatchSummary {
  const safeIssues = issues.slice(0, 500).map(value => {
    const issue = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    return {
      key: (typeof issue.key === 'string' ? issue.key : typeof issue.id === 'string' ? issue.id : '').slice(0, 128),
      rule: (typeof issue.rule === 'string' ? issue.rule : '').slice(0, 128),
      severity: (typeof issue.severity === 'string' ? issue.severity : 'INFO').slice(0, 32),
      type: (typeof issue.type === 'string' ? issue.type : 'UNKNOWN').slice(0, 32),
      component: (typeof issue.component === 'string' ? issue.component : '').slice(0, 512),
      ...(typeof issue.line === 'number' ? { line: issue.line } : {}),
      creationDate: (typeof issue.creationDate === 'string' ? issue.creationDate : '').slice(0, 40),
      message: (typeof issue.message === 'string' ? issue.message : '').slice(0, 200),
      status: (typeof issue.status === 'string' ? issue.status : 'OPEN').slice(0, 32),
    };
  });
  return {
    fetchedAt: new Date().toISOString(),
    issueCount: safeIssues.length,
    issues: safeIssues,
    gateStatus: { status: 'NOT_FETCHED', conditions: [] },
    measures: {},
  };
}
