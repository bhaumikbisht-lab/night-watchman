export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly line?: number;
  readonly message: string;
  readonly status: string;
  readonly creationDate: string;
}

export interface SonarGateCondition {
  readonly status: string;
  readonly metricKey: string;
  readonly actualValue?: string;
  readonly comparator?: string;
  readonly errorThreshold?: string;
}

export interface SonarGateStatus {
  readonly status: string;
  readonly conditions: SonarGateCondition[];
}

export interface SonarOptions {
  readonly baseUrl?: string;
  readonly projectKey?: string;
  readonly organization?: string;
  readonly token?: string;
}

export type SonarMeasures = Record<string, string>;

const DEFAULT_BASE_URL = 'https://sonarcloud.io';
const DEFAULT_PROJECT_KEY = 'bhaumikbisht-lab_night-watchman';
const DEFAULT_ORGANIZATION = 'bhaumikbisht-lab';
const PAGE_SIZE = 100;
const ISSUE_LIMIT = 500;
const REQUEST_TIMEOUT_MS = 15_000;

function objectValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function resolvedOptions(options: SonarOptions = {}) {
  let baseUrl = options.baseUrl ?? process.env.SONAR_BASE_URL ?? DEFAULT_BASE_URL;
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
  return {
    baseUrl,
    projectKey: options.projectKey ?? process.env.SONAR_PROJECT_KEY ?? DEFAULT_PROJECT_KEY,
    organization: options.organization ?? process.env.SONAR_ORGANIZATION ?? DEFAULT_ORGANIZATION,
    token: options.token ?? process.env.SONAR_TOKEN,
  };
}

async function requestJson(url: URL, options: SonarOptions): Promise<unknown> {
  const resolved = resolvedOptions(options);
  const headers = new Headers({ Accept: 'application/json' });
  if (resolved.token) {
    headers.set('Authorization', `Basic ${Buffer.from(`${resolved.token}:`).toString('base64')}`);
  }
  let response: Response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw new Error('Sonar request failed: network error (no HTTP status or response body).');
  }
  if (!response.ok) {
    const body = await response.text();
    const safeBody = body
      .replaceAll(resolved.token ?? '\u0000', '[REDACTED]')
      .replaceAll(resolved.token ? Buffer.from(`${resolved.token}:`).toString('base64') : '\u0000', '[REDACTED]')
      .slice(0, 300);
    throw new Error(`Sonar request failed with HTTP ${response.status}: ${safeBody}`);
  }
  return response.json() as Promise<unknown>;
}

function projectUrl(path: string, options: SonarOptions, params: Record<string, string>): URL {
  const resolved = resolvedOptions(options);
  const url = new URL(`${resolved.baseUrl}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

function mapIssue(value: unknown): SonarIssue {
  const issue = objectValue(value);
  const line = typeof issue.line === 'number' ? issue.line : undefined;
  return {
    key: stringValue(issue.key).slice(0, 128),
    rule: stringValue(issue.rule).slice(0, 128),
    severity: stringValue(issue.severity).slice(0, 32),
    type: stringValue(issue.type).slice(0, 32),
    component: stringValue(issue.component).slice(0, 512),
    ...(line === undefined ? {} : { line }),
    message: stringValue(issue.message).slice(0, 200),
    status: stringValue(issue.status),
    creationDate: stringValue(issue.creationDate).slice(0, 40),
  };
}

export async function fetchIssues(options: SonarOptions = {}): Promise<SonarIssue[]> {
  const resolved = resolvedOptions(options);
  const issues: SonarIssue[] = [];
  let page = 1;
  let total = ISSUE_LIMIT;

  while (issues.length < ISSUE_LIMIT && issues.length < total) {
    const params: Record<string, string> = {
      componentKeys: resolved.projectKey,
      resolved: 'false',
      ps: String(PAGE_SIZE),
      p: String(page),
      organization: resolved.organization,
    };
    const response = objectValue(await requestJson(projectUrl('/api/issues/search', options, params), options));
    const pageIssues = Array.isArray(response.issues) ? response.issues : [];
    const paging = objectValue(response.paging);
    total = typeof paging.total === 'number' ? Math.min(paging.total, ISSUE_LIMIT) : ISSUE_LIMIT;
    issues.push(...pageIssues.slice(0, ISSUE_LIMIT - issues.length).map(mapIssue));
    if (pageIssues.length < PAGE_SIZE) break;
    page += 1;
  }
  return issues.slice(0, ISSUE_LIMIT);
}

function mapGateStatus(value: unknown): SonarGateStatus {
  const response = objectValue(value);
  const projectStatus = objectValue(response.projectStatus);
  const conditions = Array.isArray(projectStatus.conditions) ? projectStatus.conditions : [];
  return {
    status: stringValue(projectStatus.status),
    conditions: conditions.map(value => {
      const condition = objectValue(value);
      return {
        status: stringValue(condition.status),
        metricKey: stringValue(condition.metricKey),
        ...(condition.actualValue === undefined ? {} : { actualValue: stringValue(condition.actualValue) }),
        ...(condition.comparator === undefined ? {} : { comparator: stringValue(condition.comparator) }),
        ...(condition.errorThreshold === undefined ? {} : { errorThreshold: stringValue(condition.errorThreshold) }),
      };
    }),
  };
}

export async function fetchGateStatus(branch = 'main', options: SonarOptions = {}): Promise<SonarGateStatus> {
  const resolved = resolvedOptions(options);
  const response = await requestJson(projectUrl('/api/qualitygates/project_status', options, {
    projectKey: resolved.projectKey,
    branch,
  }), options);
  return mapGateStatus(response);
}

export async function fetchGateStatusForPullRequest(pullRequest: string, options: SonarOptions = {}): Promise<SonarGateStatus> {
  const resolved = resolvedOptions(options);
  const response = await requestJson(projectUrl('/api/qualitygates/project_status', options, {
    projectKey: resolved.projectKey,
    pullRequest,
  }), options);
  return mapGateStatus(response);
}

export async function fetchMeasures(branch = 'main', options: SonarOptions = {}): Promise<SonarMeasures> {
  const resolved = resolvedOptions(options);
  const response = objectValue(await requestJson(projectUrl('/api/measures/component', options, {
    component: resolved.projectKey,
    branch,
    metricKeys: 'ncloc,bugs,vulnerabilities,code_smells,alert_status',
  }), options));
  const component = objectValue(response.component);
  const measures = Array.isArray(component.measures) ? component.measures : [];
  return Object.fromEntries(measures.flatMap(value => {
    const measure = objectValue(value);
    const metric = stringValue(measure.metric);
    return metric && measure.value !== undefined ? [[metric, stringValue(measure.value)]] : [];
  }));
}

export const SONAR_DEFAULTS = {
  baseUrl: DEFAULT_BASE_URL,
  projectKey: DEFAULT_PROJECT_KEY,
  organization: DEFAULT_ORGANIZATION,
} as const;

export const SONAR_ISSUE_LIMIT = ISSUE_LIMIT;
export const SONAR_PAGE_SIZE = PAGE_SIZE;
export const SONAR_REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_MS;

export function mapSonarIssue(value: unknown): SonarIssue {
  return mapIssue(value);
}

export function sonarRequestUrl(path: string, options: SonarOptions, params: Record<string, string>): URL {
  return projectUrl(path, options, params);
}

export function resolvedSonarOptions(options: SonarOptions = {}) {
  return resolvedOptions(options);
}

export function requestSonarJson(url: URL, options: SonarOptions = {}): Promise<unknown> {
  return requestJson(url, options);
}
