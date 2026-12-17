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
      return { watch, ...triageIssues(issues) } as unknown as JsonValue;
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
    description: 'Create a deterministic compact cycle summary.',
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { readOnly: true },
    execute: input => {
      const data = asObject(input);
      const fixQueue = Array.isArray(data.fixQueue) ? data.fixQueue as JsonObject[] : [];
      const needsHuman = Array.isArray(data.needsHuman) ? data.needsHuman as JsonObject[] : [];
      const watch = asObject(data.watch);
      const outcomes = Array.isArray(data.outcomes) ? data.outcomes as JsonObject[] : [];
      const outcomeText = outcomes.map(outcome => {
        const status = String(outcome.status ?? 'skipped');
        const key = String(outcome.issueKey ?? 'unknown');
        if (status === 'fixed') return `${key}: fixed + PR ${String(outcome.prUrl ?? 'pending URL')}`;
        if (status === 'rejected') return `${key}: rejected (${String(outcome.reason ?? 'verification failed')})`;
        if (status === 'already-open') return `${key}: already-open ${String(outcome.prUrl ?? '')}`;
        if (status === 'pending') return `${key}: pending (${String(outcome.reason ?? 'quality gate pending')})`;
        return `${key}: skipped (${String(outcome.reason ?? 'not attempted')})`;
      }).join('; ');
      return {
        ...data,
        issueCount: watch.issueCount ?? fixQueue.length + needsHuman.length,
        report: `Fixable (${fixQueue.length}); Needs human (${needsHuman.length}); Outcomes: ${outcomeText || 'none'}`,
        fixCount: fixQueue.length,
        needsHumanCount: needsHuman.length,
      };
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

