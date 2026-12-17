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

export const RULE_ALLOWLIST = ['java:S1128'] as const;
export const DEFAULT_CHECKPOINT_FILE = 'runs/checkpoint.json';
export const DEFAULT_RUN_LOG_FILE = 'runs/latest.log';

export interface IssueInput extends JsonObject {
  readonly id: string;
  readonly rule: string;
}

export interface CycleInput {
  readonly issues: IssueInput[];
  /** Test-only switch; requires a mutable counter in options to fail once. */
  readonly testFailTriageOnce?: boolean;
}

export interface CycleOptions {
  readonly checkpointFile?: string;
  readonly runLogFile?: string;
  readonly testCounters?: { watch?: number; triageFailures?: number };
}

interface TriageOutput {
  readonly fixQueue: Array<{ id: string; rule: string }>;
  readonly needsHuman: Array<{ id: string; rule: string }>;
}

function asObject(value: JsonValue | undefined): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const object = value as JsonObject;
  const content = object.content;
  return content && typeof content === 'object' && !Array.isArray(content) ? content as JsonObject : object;
}

function issueList(value: JsonValue | undefined): IssueInput[] {
  const input = asObject(value);
  const issues = Array.isArray(input.issues) ? input.issues : [];
  return issues.filter((issue): issue is JsonObject => Boolean(issue) && typeof issue === 'object' && !Array.isArray(issue))
    .map(issue => ({ id: String(issue.id ?? ''), rule: String(issue.rule ?? '') }));
}

function createCycleWorkflow(options: CycleOptions) {
  const counters = options.testCounters;
  const watchTool: ToolDefinition<JsonObject, JsonValue> = {
    name: 'night_watchman_watch',
    description: 'Pass the caller-provided issue summaries to triage.',
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { readOnly: true },
    execute: input => {
      if (counters) counters.watch = (counters.watch ?? 0) + 1;
      // Next task: replace caller-provided issues with real SonarQube fetching.
      return { issues: issueList(input), testFailTriageOnce: input.testFailTriageOnce === true };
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
      const fixQueue: TriageOutput['fixQueue'] = [];
      const needsHuman: TriageOutput['needsHuman'] = [];
      for (const issue of issueList(input)) {
        (RULE_ALLOWLIST.includes(issue.rule as typeof RULE_ALLOWLIST[number]) ? fixQueue : needsHuman).push(issue);
      }
      return { fixQueue, needsHuman };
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
      const ids = (items: JsonObject[]) => items.map(item => String(item.id ?? '')).join(', ');
      return {
        report: `Fixable (${fixQueue.length}): ${ids(fixQueue)}; Needs human (${needsHuman.length}): ${ids(needsHuman)}`,
        fixCount: fixQueue.length,
        needsHumanCount: needsHuman.length,
      };
    },
  };

  const tools = new ToolRegistry();
  tools.register(watchTool).register(triageTool).register(reportTool);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools });
  const definition = defineWorkflow({
    id: 'night-watchman-cycle',
    name: 'Night Watchman Cycle',
    description: 'Deterministic checkpointed issue triage cycle.',
    steps: [
      inputStep('input'),
      toolStep('watch', watchTool),
      toolStep('triage', triageTool),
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
  if (!Array.isArray(input.issues) || input.issues.length > 500) {
    throw new Error('Cycle input must contain at most 500 issues.');
  }
  for (const issue of input.issues) {
    if (!issue || typeof issue.id !== 'string' || issue.id.length === 0 || issue.id.length > 128 ||
      typeof issue.rule !== 'string' || issue.rule.length === 0 || issue.rule.length > 128) {
      throw new Error('Each issue must have a non-empty id and rule key no longer than 128 characters.');
    }
  }
}

export async function runCycle(input: CycleInput, options: CycleOptions = {}) {
  validateInput(input);
  const checkpointFile = options.checkpointFile ?? DEFAULT_CHECKPOINT_FILE;
  const logFile = options.runLogFile ?? DEFAULT_RUN_LOG_FILE;
  await appendRunLog(logFile, 'cycle.started', { issueCount: input.issues.length });
  const { definition, runner } = createCycleWorkflow(options);
  const result = await runner.run(definition, runnerInput(input));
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

export function triageIssues(issues: readonly IssueInput[]): TriageOutput {
  const fixQueue = issues.filter(issue => RULE_ALLOWLIST.includes(issue.rule as typeof RULE_ALLOWLIST[number]));
  const needsHuman = issues.filter(issue => !RULE_ALLOWLIST.includes(issue.rule as typeof RULE_ALLOWLIST[number]));
  return { fixQueue, needsHuman };
}

export type { AgentWorkflowCheckpoint };

