import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { appendRunLog } from '../lib/run-log.js';

export interface ReportCheck {
  readonly name: string;
  readonly ok: boolean | null;
  readonly detail?: string;
}

export interface ReportIssue {
  readonly issueKey: string;
  readonly rule?: string;
  readonly severity?: string;
  readonly file?: string;
  readonly prUrl?: string;
  readonly gate?: string;
  readonly checks?: readonly ReportCheck[];
  readonly reason?: string;
  readonly why?: string;
}

export interface NightState {
  readonly date?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly cycles?: number;
  readonly cyclesCompleted?: number;
  readonly heartbeats?: number;
  readonly issuesSeen?: number;
  readonly fixAttempts?: number;
  readonly fixed?: readonly ReportIssue[];
  readonly rejected?: readonly ReportIssue[];
  readonly needsHuman?: readonly ReportIssue[];
  readonly alreadyOpen?: readonly ReportIssue[];
  readonly skipped?: readonly ReportIssue[];
  readonly failures?: readonly string[];
  readonly caps?: { readonly maxCycles?: number; readonly maxFixesPerCycle?: number };
  readonly spendNote?: string;
}

export interface BuiltReport {
  readonly markdown: string;
  readonly html: string;
  readonly summary: string;
}

export interface WrittenReport {
  readonly summary: string;
  readonly markdownPath: string;
  readonly htmlPath: string;
}

const DEFAULT_SPEND_NOTE = "Tirion runs on owner's model plan; Night Watchman caps attempts and time instead of dollars";
const esc = (value: unknown): string => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const md = (value: unknown): string => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '\\|').replaceAll('\n', ' ');
const mdPr = (value: unknown): string => {
  const url = String(value ?? '');
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return `[PR](${parsed.href.replaceAll('(', '%28').replaceAll(')', '%29')})`;
  } catch { /* Render malformed URLs as escaped text. */ }
  return md(url);
};

function issueTable(rows: readonly ReportIssue[], includeChecks: boolean): string {
  if (!rows.length) return '_None._';
  const header = includeChecks
    ? '| Issue | Rule | Severity | File | PR | Verifier checks | Gate |\n|---|---|---|---|---|---|---|'
    : '| Issue | Rule | Severity | File | Reason |\n|---|---|---|---|---|';
  const body = rows.map(row => includeChecks
    ? `| ${md(row.issueKey)} | ${md(row.rule)} | ${md(row.severity)} | ${md(row.file)} | ${mdPr(row.prUrl)} | ${md((row.checks ?? []).map(check => `${check.name}: ${check.ok === null ? 'PENDING' : check.ok ? 'PASS' : 'FAIL'}`).join('; '))} | ${md(row.gate)} |`
    : `| ${md(row.issueKey)} | ${md(row.rule)} | ${md(row.severity)} | ${md(row.file)} | ${md(row.reason ?? row.why)} |`).join('\n');
  return `${header}\n${body}`;
}

function htmlTable(rows: readonly ReportIssue[], includeChecks: boolean): string {
  if (!rows.length) return '<p>None.</p>';
  const columns = includeChecks ? ['Issue', 'Rule', 'Severity', 'File', 'PR', 'Verifier checks', 'Gate'] : ['Issue', 'Rule', 'Severity', 'File', 'Why'];
  const head = columns.map(column => `<th>${esc(column)}</th>`).join('');
  const body = rows.map(row => {
    const pr = row.prUrl && /^https:\/\//i.test(row.prUrl) ? `<a href="${esc(row.prUrl)}">${esc(row.prUrl)}</a>` : esc(row.prUrl);
    const checks = (row.checks ?? []).map(check => `${esc(check.name)}: ${check.ok === null ? 'PENDING' : check.ok ? 'PASS' : 'FAIL'}`).join('; ');
    const values = includeChecks
      ? [row.issueKey, row.rule, row.severity, row.file, pr, checks, row.gate]
      : [row.issueKey, row.rule, row.severity, row.file, row.reason ?? row.why];
    return `<tr>${values.map(value => `<td>${typeof value === 'string' && value.startsWith('<a ') ? value : esc(value)}</td>`).join('')}</tr>`;
  }).join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function buildReport(nightState: NightState): BuiltReport {
  const date = nightState.date ?? new Date().toISOString().slice(0, 10);
  const fixed = nightState.fixed ?? [];
  const rejected = nightState.rejected ?? [];
  const needsHuman = nightState.needsHuman ?? [];
  const alreadyOpen = nightState.alreadyOpen ?? [];
  const skipped = nightState.skipped ?? [];
  const failures = nightState.failures ?? [];
  const summary = `${fixed.length} fixed, ${rejected.length} rejected, ${needsHuman.length} need human review, ${alreadyOpen.length} already open, ${skipped.length} skipped.`;
  const verdict = rejected.length || failures.length ? 'Issues require attention' : needsHuman.length ? 'Human review needed' : fixed.length ? 'Fixes verified; PRs await review' : 'No actionable issues found';
  const markdown = [
    `# Night Watchman Morning Report — ${md(date)}`, '', `**${summary} ${verdict}.**`, '',
    '## Fixed', issueTable(fixed, true), '', '## Rejected', issueTable(rejected, false), '',
    '## Needs human', issueTable(needsHuman, false), '', '## Already open', issueTable(alreadyOpen, false), '',
    '## Skipped', issueTable(skipped, false), '', '## Night facts',
    `- Cycles: ${nightState.cycles ?? 0} (${nightState.cyclesCompleted ?? 0} completed)`,
    `- Heartbeats: ${nightState.heartbeats ?? 0}`,
    `- Issues seen: ${nightState.issuesSeen ?? 0}`,
    `- Fix attempts: ${nightState.fixAttempts ?? 0}`,
    `- Caps: ${nightState.caps?.maxCycles ?? 50} cycles; ${nightState.caps?.maxFixesPerCycle ?? 3} fixes per cycle`,
    `- Spend note: ${md(nightState.spendNote ?? DEFAULT_SPEND_NOTE)}`,
    `- Failures: ${failures.length ? failures.map(md).join('; ') : 'None'}`,
    '', '## How to review', 'Open each linked PR, inspect its diff and verifier evidence, then merge only after human review.',
    '**Nothing was auto-merged.**', '',
  ].join('\n');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Night Watchman — ${esc(date)}</title><style>:root{color-scheme:light dark}body{font:16px/1.55 system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;background:#fff;color:#17202a}@media(prefers-color-scheme:dark){body{background:#111827;color:#e5e7eb}a{color:#93c5fd}}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #9ca3af;padding:.5rem;text-align:left;overflow-wrap:anywhere}th{background:#e5e7eb}@media(prefers-color-scheme:dark){th{background:#374151}}</style></head><body><h1>Night Watchman Morning Report — ${esc(date)}</h1><p><strong>${esc(summary)} ${esc(verdict)}.</strong></p><h2>Fixed</h2>${htmlTable(fixed, true)}<h2>Rejected</h2>${htmlTable(rejected, false)}<h2>Needs human</h2>${htmlTable(needsHuman, false)}<h2>Already open</h2>${htmlTable(alreadyOpen, false)}<h2>Skipped</h2>${htmlTable(skipped, false)}<h2>Night facts</h2><ul><li>Cycles: ${esc(nightState.cycles ?? 0)} (${esc(nightState.cyclesCompleted ?? 0)} completed)</li><li>Heartbeats: ${esc(nightState.heartbeats ?? 0)}</li><li>Issues seen: ${esc(nightState.issuesSeen ?? 0)}</li><li>Fix attempts: ${esc(nightState.fixAttempts ?? 0)}</li><li>Caps: ${esc(nightState.caps?.maxCycles ?? 50)} cycles; ${esc(nightState.caps?.maxFixesPerCycle ?? 3)} fixes per cycle</li><li>Spend note: ${esc(nightState.spendNote ?? DEFAULT_SPEND_NOTE)}</li><li>Failures: ${esc(failures.length ? failures.join('; ') : 'None')}</li></ul><h2>How to review</h2><p>Open each linked PR, inspect its diff and verifier evidence, then merge only after human review.</p><p><strong>Nothing was auto-merged.</strong></p></body></html>`;
  return { markdown, html, summary };
}

export async function writeReport(nightState: NightState, options: { readonly directory?: string; readonly runLogFile?: string; readonly now?: Date } = {}): Promise<WrittenReport> {
  const directory = options.directory ?? 'reports';
  const requestedDate = nightState.date;
  const date = requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : (options.now ?? new Date()).toISOString().slice(0, 10);
  const report = buildReport({ ...nightState, date });
  await fs.mkdir(directory, { recursive: true });
  for (let suffix = 1; ; suffix += 1) {
    const stem = `morning-report-${date}${suffix === 1 ? '' : `-${suffix}`}`;
    const markdownPath = join(directory, `${stem}.md`);
    const htmlPath = join(directory, `${stem}.html`);
    try {
      await fs.writeFile(markdownPath, report.markdown, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    try {
      await fs.writeFile(htmlPath, report.html, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      await fs.rm(markdownPath, { force: true });
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    await appendRunLog(options.runLogFile ?? 'runs/latest.log', 'report.written', { markdownPath, htmlPath, summary: report.summary });
    return { summary: report.summary, markdownPath, htmlPath };
  }
}
