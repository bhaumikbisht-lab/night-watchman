import type { SonarIssue } from '../lib/sonar.js';

export const SAFE_RULES = {
  // Removing an unused local variable does not change program behavior.
  'typescript:S1481': 'unused local variable',
  // Removing a useless assignment preserves the value that is actually used.
  'typescript:S1854': 'useless assignment',
  // Removing an unused import does not change module behavior.
  'typescript:S1128': 'unused import',
  // Removing a duplicate import preserves the single remaining import.
  'typescript:S3863': 'duplicate import',
  // Regex simplification is branch-only and requires verifier proof.
  'typescript:S8786': 'regex simplification, branch-only with verifier proof',
} as const;

export const MAX_FIXES_PER_CYCLE = 3;

export interface TriageIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly line?: number;
  readonly creationDate?: string;
}

export interface TriagedIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly component: string;
  readonly line?: number;
  readonly reason: string;
}

export interface TriageResult {
  readonly fixQueue: TriagedIssue[];
  readonly needsHuman: TriagedIssue[];
}

const SEVERITY_RANK: Readonly<Record<string, number>> = {
  BLOCKER: 0,
  CRITICAL: 1,
  MAJOR: 2,
  MINOR: 3,
  INFO: 4,
};

function severityRank(severity: string): number {
  return SEVERITY_RANK[severity] ?? Number.MAX_SAFE_INTEGER;
}

function createdAt(issue: TriageIssue): number {
  const value = issue.creationDate ? Date.parse(issue.creationDate) : Number.NaN;
  return Number.isNaN(value) ? Number.MAX_SAFE_INTEGER : value;
}

function triageEntry(issue: TriageIssue, reason: string): TriagedIssue {
  return {
    key: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    component: issue.component,
    ...(issue.line === undefined ? {} : { line: issue.line }),
    reason,
  };
}

export function triageIssues(issues: readonly (TriageIssue | SonarIssue)[]): TriageResult {
  const ranked = issues.map((issue, index) => ({ issue, index })).sort((left, right) =>
    severityRank(left.issue.severity) - severityRank(right.issue.severity) ||
    createdAt(left.issue) - createdAt(right.issue) ||
    left.index - right.index,
  );
  const eligible: TriageIssue[] = [];
  const needsHuman: TriagedIssue[] = [];

  for (const { issue } of ranked) {
    const reason = SAFE_RULES[issue.rule as keyof typeof SAFE_RULES];
    if (issue.type === 'CODE_SMELL' && reason) {
      eligible.push(issue);
    } else {
      needsHuman.push(triageEntry(issue, reason ? 'not a code smell' : 'rule not allowlisted'));
    }
  }

  const fixQueue = eligible.slice(0, MAX_FIXES_PER_CYCLE).map(issue =>
    triageEntry(issue, SAFE_RULES[issue.rule as keyof typeof SAFE_RULES]));
  for (const issue of eligible.slice(MAX_FIXES_PER_CYCLE)) {
    needsHuman.push(triageEntry(issue, 'cycle cap'));
  }
  return { fixQueue, needsHuman };
}

export function watcherIssues(issues: readonly SonarIssue[]): TriageIssue[] {
  return issues.map(issue => ({
    key: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    type: issue.type,
    component: issue.component,
    ...(issue.line === undefined ? {} : { line: issue.line }),
    creationDate: issue.creationDate,
  }));
}
