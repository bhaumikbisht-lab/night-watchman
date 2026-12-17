export interface WatchDisplay {
  readonly gateStatus: string;
  readonly measures: Record<string, unknown>;
  readonly issueCount: number | string;
  readonly fixQueue: Array<Record<string, unknown>>;
  readonly needsHumanCount: number | string;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function watchDisplayFromCycleResult(result: unknown): WatchDisplay {
  const root = asObject(result);
  const output = asObject(root.output);
  const envelope = asObject(output.content ?? output);
  const summary = asObject(envelope.summary ?? envelope);
  const legacyWatch = asObject(envelope.watch);
  const gate = asObject(legacyWatch.gateStatus);
  const rawMeasures = summary.measures ?? legacyWatch.measures;
  const queue = summary.fixQueue ?? envelope.fixQueue;
  return {
    gateStatus: String(summary.gateStatus ?? gate.status ?? 'unknown'),
    measures: asObject(rawMeasures),
    issueCount: (summary.issueCount ?? summary.issuesSeen ?? envelope.issueCount ?? 0) as number | string,
    fixQueue: Array.isArray(queue) ? queue as Array<Record<string, unknown>> : [],
    needsHumanCount: (summary.needsHumanCount ?? envelope.needsHumanCount ?? 0) as number | string,
  };
}
