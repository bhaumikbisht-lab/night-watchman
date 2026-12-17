import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { runCycle, resumeCycle, type CycleOptions } from '../agents/workflow.js';
import { writeReport, type NightState, type ReportIssue, type WrittenReport } from '../agents/reporter.js';
import { loadCheckpoint, saveCheckpoint } from '../lib/checkpoint.js';
import { appendRunLog } from '../lib/run-log.js';

const HARD_MAX_CYCLES = 50;
const DEFAULT_TICK_MINUTES = 20;
const DEFAULT_FIX_CAP = 3;
const CHECK_STOP_INTERVAL_MS = 30_000;

type CycleRunner = (options: CycleOptions) => Promise<unknown>;
type ResumeRunner = (options: CycleOptions) => Promise<unknown>;

export interface NightLoopOptions {
  readonly hours: number;
  readonly tickMinutes?: number;
  readonly tickSeconds?: number;
  readonly maxFixesPerCycle?: number;
  readonly maxCycles?: number;
  readonly runDirectory?: string;
  readonly checkpointFile?: string;
  readonly stateFile?: string;
  readonly stopFile?: string;
  readonly reportDirectory?: string;
  readonly runCycle?: CycleRunner;
  readonly resumeCycle?: ResumeRunner;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

export interface NightLoopResult {
  readonly state: NightState;
  readonly report?: WrittenReport;
  readonly stopReason: 'hours' | 'cycle-cap' | 'stop-file' | 'signal';
}

function emptyState(startedAt: string, maxCycles: number, maxFixesPerCycle: number): NightState {
  return { date: startedAt.slice(0, 10), startedAt, cycles: 0, cyclesCompleted: 0, heartbeats: 0, issuesSeen: 0, fixAttempts: 0, fixed: [], rejected: [], needsHuman: [], alreadyOpen: [], skipped: [], failures: [], caps: { maxCycles, maxFixesPerCycle } };
}

function normalizeState(value: unknown, fallback: NightState): NightState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const data = value as Partial<NightState>;
  const count = (number: unknown, alt: number): number => typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : alt;
  const list = <T>(value: unknown): readonly T[] => Array.isArray(value) ? value as T[] : [];
  return {
    ...fallback, ...data,
    cycles: count(data.cycles, 0), cyclesCompleted: count(data.cyclesCompleted, 0), heartbeats: count(data.heartbeats, 0),
    issuesSeen: count(data.issuesSeen, 0), fixAttempts: count(data.fixAttempts, 0),
    fixed: list<ReportIssue>(data.fixed), rejected: list<ReportIssue>(data.rejected), needsHuman: list<ReportIssue>(data.needsHuman),
    alreadyOpen: list<ReportIssue>(data.alreadyOpen), skipped: list<ReportIssue>(data.skipped), failures: list<string>(data.failures),
  };
}

function summaryFrom(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== 'object') return {};
  const resultObject = result as Record<string, unknown>;
  const resumedResult = resultObject.resumed === true && resultObject.result && typeof resultObject.result === 'object' ? resultObject.result as Record<string, unknown> : resultObject;
  const output = resumedResult.output;
  if (!output || typeof output !== 'object') return {};
  const outputObject = output as Record<string, unknown>;
  const content = outputObject.content;
  if (!content || typeof content !== 'object') return outputObject;
  const contentObject = content as Record<string, unknown>;
  return contentObject.summary && typeof contentObject.summary === 'object' ? contentObject.summary as Record<string, unknown> : contentObject;
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT');
}

async function stopFileExists(file: string): Promise<boolean> {
  try { await fs.access(file); return true; } catch (error) { if (isMissing(error)) return false; throw error; }
}

async function realSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>(resolveSleep => {
    const timer = setTimeout(done, milliseconds);
    function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolveSleep(); }
    signal.addEventListener('abort', done, { once: true });
  });
}

async function persist(file: string, state: NightState): Promise<void> {
  await saveCheckpoint(file, state);
}

function addSummary(state: NightState, summary: Record<string, unknown>): NightState {
  const entries = (key: string): ReportIssue[] => Array.isArray(summary[key]) ? summary[key] as ReportIssue[] : [];
  return {
    ...state,
    issuesSeen: (state.issuesSeen ?? 0) + (Number(summary.issuesSeen) || 0),
    fixAttempts: (state.fixAttempts ?? 0) + (Number(summary.fixAttempts) || 0),
    fixed: [...(state.fixed ?? []), ...entries('fixed')], rejected: [...(state.rejected ?? []), ...entries('rejected')],
    needsHuman: [...(state.needsHuman ?? []), ...entries('needsHuman')], alreadyOpen: [...(state.alreadyOpen ?? []), ...entries('alreadyOpen')],
    skipped: [...(state.skipped ?? []), ...entries('skipped')],
  };
}

function terminalStatus(result: unknown): 'succeeded' | 'failed' {
  if (!result || typeof result !== 'object') return 'failed';
  const data = result as Record<string, unknown>;
  if (data.status === 'succeeded') return 'succeeded';
  if (data.resumed === true && data.result && typeof data.result === 'object' && (data.result as Record<string, unknown>).status === 'succeeded') return 'succeeded';
  return 'failed';
}

export async function runNight(options: NightLoopOptions): Promise<NightLoopResult> {
  if (!Number.isFinite(options.hours) || options.hours <= 0) throw new Error('--hours must be a positive finite number.');
  if (options.tickMinutes !== undefined && options.tickSeconds !== undefined) throw new Error('--tick-seconds and --tick-minutes are mutually exclusive.');
  const tickMs = options.tickSeconds !== undefined ? options.tickSeconds * 1000 : (options.tickMinutes ?? DEFAULT_TICK_MINUTES) * 60_000;
  if (!Number.isFinite(tickMs) || tickMs <= 0) throw new Error('Tick interval must be a positive finite number.');
  const maxFixes = options.maxFixesPerCycle ?? DEFAULT_FIX_CAP;
  if (!Number.isInteger(maxFixes) || maxFixes < 1 || maxFixes > DEFAULT_FIX_CAP) throw new Error(`--max-fixes-per-cycle must be between 1 and ${DEFAULT_FIX_CAP}.`);

  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const startedMs = now();
  const startedAt = new Date(startedMs).toISOString();
  const currentDate = startedAt.slice(0, 10);
  const maxCycles = Math.min(options.maxCycles ?? HARD_MAX_CYCLES, HARD_MAX_CYCLES);
  const directory = options.runDirectory ?? 'runs';
  const stateFile = options.stateFile ?? join(directory, 'night-state.json');
  const checkpointFile = options.checkpointFile ?? join(directory, 'checkpoint.json');
  const stopFile = options.stopFile ?? join(directory, 'STOP');
  const fallback = emptyState(startedAt, maxCycles, maxFixes);
  const savedState = await loadCheckpoint<NightState>(stateFile);
  const pendingCheckpoint = await loadCheckpoint(checkpointFile);
  const restored = Boolean(savedState && typeof savedState === 'object' && (!savedState.finishedAt || pendingCheckpoint !== null));
  let state = restored ? normalizeState(savedState, fallback) : fallback;
  const date = restored && state.date && /^\d{4}-\d{2}-\d{2}$/.test(state.date) ? state.date : currentDate;
  if (!restored) state = { ...state, date, caps: { maxCycles, maxFixesPerCycle: maxFixes } };
  const logFile = join(directory, `night-${date}.log`);
  const cycleOptions: CycleOptions = { checkpointFile, runLogFile: logFile, reportDirectory: options.reportDirectory, maxFixesPerCycle: maxFixes };
  await appendRunLog(logFile, 'night.started', { hours: options.hours, tickMinutes: tickMs / 60_000, pid: process.pid, ...(options.tickSeconds === undefined ? {} : { tickSeconds: options.tickSeconds }) });
  if (restored) await appendRunLog(logFile, 'night.state_restored', { stateFile, cycles: state.cycles, heartbeats: state.heartbeats });

  let interrupted = false;
  let interruptedBy: NodeJS.Signals | undefined;
  let interruptedPhase: 'cycle' | 'sleep' | undefined;
  let inCycle = false;
  const abortSleep = new AbortController();
  const onSignal = (signal: NodeJS.Signals) => {
    interrupted = true;
    interruptedBy ??= signal;
    interruptedPhase ??= inCycle ? 'cycle' : 'sleep';
    abortSleep.abort();
  };
  const onInt = () => onSignal('SIGINT');
  const onTerm = () => onSignal('SIGTERM');
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);

  const cycle = options.runCycle ?? (async cycleOpts => runCycle({}, cycleOpts));
  const resume = options.resumeCycle ?? (async cycleOpts => resumeCycle(cycleOpts));
  const deadline = startedMs + options.hours * 3_600_000;
  let resumeFirst = pendingCheckpoint !== null;
  let tick = state.heartbeats ?? 0;
  let reason: NightLoopResult['stopReason'] = 'hours';
  let finalReport: WrittenReport | undefined;
  try {
    while (!interrupted && now() < deadline && ((state.cycles ?? 0) < maxCycles || resumeFirst)) {
      if (await stopFileExists(stopFile)) { reason = 'stop-file'; break; }
      tick += 1;
      state = { ...state, heartbeats: (state.heartbeats ?? 0) + 1 };
      await appendRunLog(logFile, 'night.heartbeat', { tick, uptimeMinutes: Math.floor((now() - startedMs) / 60_000), cyclesCompleted: state.cyclesCompleted ?? 0 });
      const checkpoint = await loadCheckpoint(checkpointFile);
      resumeFirst = false;
      if (checkpoint) await appendRunLog(logFile, 'night.resumed', { checkpointFile, tick });
      if (!checkpoint && (state.cycles ?? 0) >= maxCycles) break;
      inCycle = true;
      let result: unknown;
      try {
        result = checkpoint ? await resume(cycleOptions) : await cycle(cycleOptions);
        const status = terminalStatus(result);
        state = { ...state, cycles: (state.cycles ?? 0) + 1, cyclesCompleted: (state.cyclesCompleted ?? 0) + (status === 'succeeded' ? 1 : 0) };
        if (status === 'succeeded') {
          state = addSummary(state, summaryFrom(result));
          await appendRunLog(logFile, 'night.cycle', { tick, status });
        } else {
          state = { ...state, failures: [...(state.failures ?? []), 'cycle returned a non-succeeded status'] };
          await appendRunLog(logFile, 'night.cycle_failed', { tick, error: 'workflow returned a non-succeeded status' });
        }
      } catch (error) {
        state = { ...state, cycles: (state.cycles ?? 0) + 1, failures: [...(state.failures ?? []), error instanceof Error ? error.message : 'cycle error'] };
        await appendRunLog(logFile, 'night.cycle_failed', { tick, error: error instanceof Error ? error.message : 'cycle error' });
      } finally { inCycle = false; }
      await persist(stateFile, state);
      if (interrupted) { reason = 'signal'; break; }
      if (await stopFileExists(stopFile)) { reason = 'stop-file'; break; }
      if ((state.cycles ?? 0) >= maxCycles) { reason = 'cycle-cap'; break; }
      const remaining = deadline - now();
      if (remaining <= 0) { reason = 'hours'; break; }
      let wait = Math.min(tickMs, remaining);
      while (wait > 0 && !interrupted) {
        const slice = Math.min(wait, CHECK_STOP_INTERVAL_MS);
        await sleep(slice, abortSleep.signal);
        wait -= slice;
        if (await stopFileExists(stopFile)) { reason = 'stop-file'; wait = 0; break; }
      }
      if (reason === 'stop-file') break;
    }
    if (interrupted && interruptedBy) await appendRunLog(logFile, 'night.interrupted', { signal: interruptedBy, phase: interruptedPhase ?? 'sleep' });
    if (interrupted) reason = 'signal';
    else if ((state.cycles ?? 0) >= maxCycles) reason = 'cycle-cap';
    else if (reason !== 'stop-file' && now() >= deadline) reason = 'hours';
    if (reason === 'cycle-cap') await appendRunLog(logFile, 'night.caps', { maxCycles, cycles: state.cycles });
    else if (reason === 'hours') await appendRunLog(logFile, 'night.caps', { hours: options.hours, cycles: state.cycles });
    const finishedAt = new Date(now()).toISOString();
    state = { ...state, ...(reason === 'signal' ? {} : { finishedAt }), caps: { maxCycles, maxFixesPerCycle: maxFixes } };
    await persist(stateFile, state);
    try {
      finalReport = await writeReport(state, { directory: options.reportDirectory, runLogFile: logFile, now: new Date(now()) });
    } catch (error) {
      await appendRunLog(logFile, 'night.report_failed', { error: error instanceof Error ? error.message : 'report write failed' });
    }
    if (reason === 'stop-file') await appendRunLog(logFile, 'night.stopped', { cycles: state.cycles, reportPaths: finalReport ? [finalReport.markdownPath, finalReport.htmlPath] : [] });
    else await appendRunLog(logFile, 'night.finished', { cycles: state.cycles, fixed: state.fixed?.length ?? 0, rejected: state.rejected?.length ?? 0, needsHuman: state.needsHuman?.length ?? 0, reportPaths: finalReport ? [finalReport.markdownPath, finalReport.htmlPath] : [] });
    return { state, ...(finalReport ? { report: finalReport } : {}), stopReason: reason };
  } finally {
    process.removeListener('SIGINT', onInt);
    process.removeListener('SIGTERM', onTerm);
  }
}

export function parseNightArgs(args: readonly string[]): Pick<NightLoopOptions, 'hours' | 'tickMinutes' | 'tickSeconds' | 'maxFixesPerCycle'> {
  let hours = 6;
  let tickMinutes: number | undefined;
  let tickSeconds: number | undefined;
  let maxFixesPerCycle = DEFAULT_FIX_CAP;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!['--hours', '--tick-minutes', '--tick-seconds', '--max-fixes-per-cycle'].includes(flag)) throw new Error(`Unknown night option: ${flag}`);
    if (seen.has(flag)) throw new Error(`Duplicate night option: ${flag}`);
    seen.add(flag);
    const raw = args[index + 1];
    if (raw === undefined || raw.startsWith('--')) throw new Error(`Missing numeric value for ${flag}.`);
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${flag} must be a positive finite number.`);
    if (flag === '--hours') hours = value;
    else if (flag === '--tick-minutes') tickMinutes = value;
    else if (flag === '--tick-seconds') tickSeconds = value;
    else {
      if (!Number.isInteger(value)) throw new Error('--max-fixes-per-cycle must be an integer.');
      maxFixesPerCycle = value;
    }
    index += 1;
  }
  if (tickMinutes !== undefined && tickSeconds !== undefined) throw new Error('--tick-seconds and --tick-minutes are mutually exclusive.');
  return { hours, ...(tickSeconds === undefined ? { tickMinutes: tickMinutes ?? DEFAULT_TICK_MINUTES } : { tickSeconds }), maxFixesPerCycle };
}

export const NIGHT_HARD_MAX_CYCLES = HARD_MAX_CYCLES;
export const NIGHT_DEFAULT_TICK_MINUTES = DEFAULT_TICK_MINUTES;
export const NIGHT_DEFAULT_FIX_CAP = DEFAULT_FIX_CAP;
