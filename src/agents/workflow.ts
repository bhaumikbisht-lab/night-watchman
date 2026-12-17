import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  type AgentWorkflowCheckpoint,
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
} from '@future-agi/omega-core';
import { clearCheckpoint, loadCheckpoint, saveCheckpoint } from '../lib/checkpoint.js';
import { appendRunLog } from '../lib/run-log.js';
import { writeReport, type NightState, type ReportIssue } from './reporter.js';
import { summarizeInputIssues, watchSonar } from './watcher.js';
import { MAX_FIXES_PER_CYCLE, SAFE_RULES, triageIssues, type TriageIssue } from './triager.js';
import { fixIssue, type FixResult, type FixerOptions } from './fixer.js';
import { verifyFix, type VerifierOptions, type VerifyResult } from './verifier.js';
import type { SonarIssue } from '../lib/sonar.js';

export { MAX_FIXES_PER_CYCLE, SAFE_RULES, triageIssues };
export const RULE_ALLOWLIST = Object.keys(SAFE_RULES) as Array<keyof typeof SAFE_RULES>;
export const DEFAULT_CHECKPOINT_FILE = 'runs/checkpoint.json';
export const DEFAULT_RUN_LOG_FILE = 'runs/latest.log';

export interface IssueInput {
  readonly id?: string;
  readonly key?: string;
  readonly rule: string;
}

export interface CycleInput {
  readonly issues?: IssueInput[];
  /** Test-only switch; requires a mutable counter in options to fail once. */
  readonly testFailTriageOnce?: boolean;
}

export interface CycleOptions {
  readonly checkpointFile?: string;
  readonly runLogFile?: string;
  readonly testCounters?: { watch?: number; triageFailures?: number };
  readonly fixer?: FixerOptions;
  readonly verifier?: VerifierOptions;
  readonly reportDirectory?: string;
  readonly maxFixesPerCycle?: number;
}

function asObject(value: JsonValue | undefined): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const object = value as JsonObject;
  const content = object.content;
  return content && typeof content === 'object' && !Array.isArray(content) ? content as JsonObject : object;
}

function createCycleWorkflow(options: CycleOptions) {
  const counters = options.testCounters;
  const watchTool: ToolDefinition<JsonObject, JsonValue> = {
    name: 'night_watchman_watch',
    description: 'Read unresolved SonarQube Cloud issues or accept caller-provided test input.',
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { readOnly: true },
    execute: async input => {
      if (counters) counters.watch = (counters.watch ?? 0) + 1;
      const source = Array.isArray(input.issues) ? 'input' : 'sonar';
      try {
        const summary = source === 'input'
          ? summarizeInputIssues(input.issues as unknown[])
          : await watchSonar();
        await appendRunLog(options.runLogFile ?? DEFAULT_RUN_LOG_FILE, 'watch.source', {
          source,
          issueCount: summary.issueCount,
        });
        return {
          ...summary,
          ...(input.testFailTriageOnce === true ? { testFailTriageOnce: true } : {}),
        } as unknown as JsonValue;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Sonar request failed.';
        await appendRunLog(options.runLogFile ?? DEFAULT_RUN_LOG_FILE, 'watch.failed', { error: message });
        throw error;
      }
    },
  };
  const triageTool: ToolDefinition<JsonObject, JsonValue> = {
    name: 'night_watchman_triage',
    description: 'Rank issue summaries against the deterministic safe-rule allowlist.',
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { readOnly: true },
    execute: input => {
      const data = asObject(input);
      if (data.testFailTriageOnce === true && counters && (counters.triageFailures ?? 0) === 0) {
        counters.triageFailures = 1;
        throw new Error('test-only triage failure');
      }
      const watch = asObject(data.watch ?? data);
      const issues = Array.isArray(watch.issues) ? watch.issues as unknown as TriageIssue[] : [];
      const triage = triageIssues(issues);
      const cap = Math.max(1, Math.min(MAX_FIXES_PER_CYCLE, options.maxFixesPerCycle ?? MAX_FIXES_PER_CYCLE));
      const capped = triage.fixQueue.slice(cap).map(issue => ({ ...issue, reason: 'cycle cap' }));
      return { watch, fixQueue: triage.fixQueue.slice(0, cap), needsHuman: [...triage.needsHuman, ...capped] } as unknown as JsonValue;
    },
  };
  const fixTool: ToolDefinition<JsonObject, JsonValue> = {
    name: 'night_watchman_fix',
    description: 'Run one bounded Tirion Fixer attempt for each allowlisted issue.',
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { readOnly: false },
    execute: async input => {
      const data = asObject(input);
      const watch = asObject(data.watch);
      const candidates = Array.isArray(data.fixQueue) ? data.fixQueue as JsonObject[] : [];
      const issues = Array.isArray(watch.issues) ? watch.issues as JsonObject[] : [];
      const fixResults: FixResult[] = [];
      for (const candidate of candidates) {
        const issueKey = String(candidate.key ?? '');
        const source = issues.find(issue => issue.key === issueKey);
        if (!source) {
          fixResults.push({ issueKey, status: 'skipped', reason: 'issue details unavailable' });
          continue;
        }
        const result = await fixIssue(source as unknown as SonarIssue, {
          ...options.fixer,
          runLogFile: options.runLogFile ?? DEFAULT_RUN_LOG_FILE,
        });
        fixResults.push(result);
      }
      return { ...data, fixResults } as unknown as JsonValue;
    },
  };
  const verifyTool: ToolDefinition<JsonObject, JsonValue> = {
    name: 'night_watchman_verify',
    description: 'Verify candidate fixes, publish passing branches, or roll back failures.',
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { readOnly: false },
    execute: async input => {
      const data = asObject(input);
      const watch = asObject(data.watch);
      const issues = Array.isArray(watch.issues) ? watch.issues as JsonObject[] : [];
      const fixResults = Array.isArray(data.fixResults) ? data.fixResults as unknown as FixResult[] : [];
      const outcomes: Array<Record<string, JsonValue>> = [];
      for (const fix of fixResults) {
        const source = issues.find(issue => issue.key === fix.issueKey);
        if (fix.status === 'already-open' || fix.status === 'skipped' || !source) {
          outcomes.push({
            issueKey: fix.issueKey,
            status: fix.status === 'already-open' ? 'already-open' : 'skipped',
            ...(fix.prUrl ? { prUrl: fix.prUrl } : {}),
            ...(fix.reason ? { reason: fix.reason } : {}),
          });
          continue;
        }
        const verification: VerifyResult = await verifyFix(source as unknown as SonarIssue, fix, {
          ...options.verifier,
          runLogFile: options.runLogFile ?? DEFAULT_RUN_LOG_FILE,
        });
        outcomes.push({
          issueKey: fix.issueKey,
          branch: fix.branch ?? '',
          status: verification.verdict === 'pass' ? 'fixed' : verification.verdict === 'fail' ? 'rejected' : 'pending',
          ...(verification.prUrl ? { prUrl: verification.prUrl } : {}),
          ...(verification.reason ? { reason: verification.reason } : {}),
          checks: verification.checks.map(check => ({ name: check.name, ok: check.ok, detail: check.detail })),
        });
      }
      return { ...data, outcomes } as unknown as JsonValue;
    },
  };
  const reportTool: ToolDefinition<JsonObject, JsonValue> = {
    name: 'night_watchman_report',
    description: 'Write a deterministic report from this cycle without invoking a model.',
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { readOnly: false },
    execute: async input => {
      const data = asObject(input);
      const watch = asObject(data.watch);
      const issues = Array.isArray(watch.issues) ? watch.issues as JsonObject[] : [];
      const outcomes = Array.isArray(data.outcomes) ? data.outcomes as JsonObject[] : [];
      const needsHuman = Array.isArray(data.needsHuman) ? data.needsHuman as JsonObject[] : [];
      const issueFor = (key: string) => issues.find(issue => issue.key === key) ?? {};
      const asIssue = (entry: JsonObject, reason?: string): ReportIssue => {
        const key = String(entry.issueKey ?? entry.key ?? 'unknown');
        const source = issueFor(key);
        const component = String(entry.component ?? source.component ?? '');
        const file = component.includes(':') ? component.slice(component.lastIndexOf(':') + 1) : component;
        return { issueKey: key, rule: String(entry.rule ?? source.rule ?? ''), severity: String(entry.severity ?? source.severity ?? ''), file, ...(reason ? { reason } : entry.reason ? { reason: String(entry.reason) } : {}) };
      };
      const fixed: ReportIssue[] = [];
      const rejected: ReportIssue[] = [];
      const alreadyOpen: ReportIssue[] = [];
      const skipped: ReportIssue[] = [];
      const pending: ReportIssue[] = [];
      for (const outcome of outcomes) {
        const status = String(outcome.status ?? 'skipped');
        const entry = asIssue(outcome, outcome.reason ? String(outcome.reason) : undefined);
        if (status === 'fixed') {
          const checks = Array.isArray(outcome.checks) ? outcome.checks as unknown as NonNullable<ReportIssue['checks']> : [];
          const gateCheck = checks.find(check => check.name.toLowerCase().includes('sonar'));
          fixed.push({ ...entry, ...(outcome.prUrl ? { prUrl: String(outcome.prUrl) } : {}), ...(gateCheck ? { gate: gateCheck.ok === null ? 'PENDING' : gateCheck.ok ? 'PASS' : 'FAIL' } : {}), checks });
        } else if (status === 'rejected') rejected.push(entry);
        else if (status === 'already-open') alreadyOpen.push({ ...entry, ...(outcome.prUrl ? { prUrl: String(outcome.prUrl) } : {}) });
        else if (status === 'pending') pending.push({ ...entry, why: String(outcome.reason ?? 'SonarQube gate pending') });
        else skipped.push(entry);
      }
      for (const item of needsHuman) pending.push(asIssue(item, String(item.reason ?? 'not allowlisted or cycle cap')));
      const issuesSeen = Number(watch.issueCount ?? issues.length);
      const fixAttempts = Array.isArray(data.fixResults) ? data.fixResults.length : 0;
      const cap = options.maxFixesPerCycle ?? MAX_FIXES_PER_CYCLE;
      const gateStatus = String(asObject(watch.gateStatus).status ?? 'unknown');
      const measures = asObject(watch.measures);
      const fixQueue = Array.isArray(data.fixQueue) ? data.fixQueue as JsonObject[] : [];
      const report = await writeReport({
        cycles: 1, cyclesCompleted: 1, issuesSeen, fixAttempts,
        fixed, rejected, needsHuman: pending, alreadyOpen, skipped,
        caps: { maxFixesPerCycle: cap },
      }, { directory: options.reportDirectory, runLogFile: options.runLogFile ?? DEFAULT_RUN_LOG_FILE });
      return {
        summary: {
          text: report.summary,
          gateStatus,
          measures,
          issueCount: issuesSeen,
          issuesSeen,
          fixAttempts,
          fixQueue: fixQueue.map(issue => ({ key: issue.key, rule: issue.rule, severity: issue.severity })),
          needsHumanCount: needsHuman.length,
          fixed, rejected, needsHuman: pending, alreadyOpen, skipped,
        },
        reportPaths: { markdown: report.markdownPath, html: report.htmlPath },
      } as unknown as JsonValue;
    },
  };

  const tools = new ToolRegistry();
  tools.register(watchTool).register(triageTool).register(fixTool).register(verifyTool).register(reportTool);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools });
  const definition = defineWorkflow({
    id: 'night-watchman-cycle',
    name: 'Night Watchman Cycle',
    description: 'Deterministic checkpointed issue triage cycle.',
    steps: [
      inputStep('input'),
      toolStep('watch', watchTool),
      toolStep('triage', triageTool),
      toolStep('fix', fixTool),
      toolStep('verify', verifyTool),
      toolStep('report', reportTool),
      outputStep('output'),
    ],
  });
  const runner = new AgentWorkflowRunner({
    runtime,
    journal: false,
    onEvent: async event => {
      if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
        await saveCheckpoint(options.checkpointFile ?? DEFAULT_CHECKPOINT_FILE, event.checkpoint);
        await appendRunLog(options.runLogFile ?? DEFAULT_RUN_LOG_FILE, 'cycle.checkpointed', {
          nodeId: event.nodeId,
          nextNodeIds: event.nextNodeIds,
        });
      }
    },
  });
  return { definition: definition.workflow, runner };
}

function runnerInput(input: CycleInput) {
  return { input: input as unknown as JsonValue };
}

function validateInput(input: CycleInput): void {
  if (input.issues === undefined) return;
  if (!Array.isArray(input.issues) || input.issues.length > 500) {
    throw new Error('Cycle input must contain at most 500 issues.');
  }
  for (const issue of input.issues) {
    const key = issue?.key ?? issue?.id;
    if (!issue || typeof key !== 'string' || key.length === 0 || key.length > 128 ||
      typeof issue.rule !== 'string' || issue.rule.length === 0 || issue.rule.length > 128) {
      throw new Error('Each issue must have a non-empty key and rule key no longer than 128 characters.');
    }
  }
}

export async function runCycle(input: CycleInput, options: CycleOptions = {}) {
  validateInput(input);
  const checkpointFile = options.checkpointFile ?? DEFAULT_CHECKPOINT_FILE;
  const logFile = options.runLogFile ?? DEFAULT_RUN_LOG_FILE;
  const maxFixes = options.maxFixesPerCycle ?? MAX_FIXES_PER_CYCLE;
  if (!Number.isInteger(maxFixes) || maxFixes < 1 || maxFixes > MAX_FIXES_PER_CYCLE) throw new Error(`maxFixesPerCycle must be between 1 and ${MAX_FIXES_PER_CYCLE}.`);
  const normalizedInput: CycleInput = {
    ...(input.issues === undefined ? {} : { issues: summarizeInputIssues(input.issues).issues }),
    ...(input.testFailTriageOnce === true ? { testFailTriageOnce: true } : {}),
  };
  await appendRunLog(logFile, 'cycle.started', { issueCount: normalizedInput.issues?.length ?? 0 });
  const { definition, runner } = createCycleWorkflow(options);
  const result = await runner.run(definition, runnerInput(normalizedInput));
  if (result.status === 'succeeded') await clearCheckpoint(checkpointFile);
  await appendRunLog(logFile, 'cycle.finished', { status: result.status });
  return result;
}

export async function resumeCycle(options: CycleOptions = {}) {
  const checkpointFile = options.checkpointFile ?? DEFAULT_CHECKPOINT_FILE;
  const logFile = options.runLogFile ?? DEFAULT_RUN_LOG_FILE;
  const checkpoint = await loadCheckpoint<AgentWorkflowCheckpoint>(checkpointFile);
  if (!checkpoint) return { resumed: false as const };
  const savedInput = checkpoint.state.input;
  if (savedInput === undefined) throw new Error('Checkpoint does not contain workflow input.');
  await appendRunLog(logFile, 'cycle.resumed', {});
  const { definition, runner } = createCycleWorkflow(options);
  const result = await runner.resume(definition, { input: savedInput }, { checkpoint });
  if (result.status === 'succeeded') await clearCheckpoint(checkpointFile);
  await appendRunLog(logFile, 'cycle.finished', { status: result.status });
  return { resumed: true as const, result };
}

export type { AgentWorkflowCheckpoint };

