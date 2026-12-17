import { runCycle, resumeCycle } from '../agents/workflow.js';
import { fetchIssues } from '../lib/sonar.js';
import { triageIssues } from '../agents/triager.js';
import { fixIssue } from '../agents/fixer.js';
import { verifyFix } from '../agents/verifier.js';
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseNightArgs, runNight } from './loop.js';

console.log("Night Watchman");
console.log("Crew Roles: Watcher, Triager, Fixer, Verifier, Reporter");

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'night') {
    const parsed = parseNightArgs(args.slice(1));
    const result = await runNight({
      ...parsed,
      ...(process.env.NIGHT_WATCHMAN_RUN_DIRECTORY ? { runDirectory: process.env.NIGHT_WATCHMAN_RUN_DIRECTORY } : {}),
      ...(process.env.NIGHT_WATCHMAN_REPORT_DIRECTORY ? { reportDirectory: process.env.NIGHT_WATCHMAN_REPORT_DIRECTORY } : {}),
    });
    console.log(`Night stopped: ${result.stopReason}; cycles=${result.state.cycles ?? 0}; heartbeats=${result.state.heartbeats ?? 0}`);
    if (result.report) console.log(`Report: ${result.report.markdownPath} and ${result.report.htmlPath}`);
  } else if (args[0] === 'cycle' && args[1] === '--input' && args[2]) {
    const inputPath = args[2];
    const input = JSON.parse(await fs.readFile(inputPath, 'utf8'));
    await runCycle(input);
  } else if (args[0] === 'fix-one' && args[1] === '--issue' && args[2]) {
    const issueKey = args[2];
    const issue = (await fetchIssues()).find(candidate => candidate.key === issueKey);
    if (!issue) throw new Error(`Issue ${issueKey} is not among the unresolved SonarQube issues fetched.`);
    const triage = triageIssues([issue]);
    if (triage.fixQueue.length === 0) {
      console.log(`Refused: ${issueKey} is not an allowlisted code smell.`);
      return;
    }
    const fix = await fixIssue(issue);
    if (fix.status !== 'fixed') {
      console.log(`${issueKey}: ${fix.status}${fix.reason ? ` (${fix.reason})` : ''}${fix.prUrl ? ` ${fix.prUrl}` : ''}`);
      return;
    }
    const verification = await verifyFix(issue, fix);
    console.log(`${issueKey}: ${verification.verdict}${verification.prUrl ? ` ${verification.prUrl}` : ''}${verification.reason ? ` (${verification.reason})` : ''}`);
  } else if (args[0] === 'watch') {
    const result = await runCycle({});
    if (result.status !== 'succeeded') throw new Error('Watch cycle failed; inspect the run log.');
    const envelope = result.output as { content?: Record<string, unknown> };
    const report = envelope.content ?? {};
    const watch = report.watch as { gateStatus?: { status?: string }; measures?: Record<string, string> } | undefined;
    const fixQueue = Array.isArray(report.fixQueue) ? report.fixQueue as Array<Record<string, unknown>> : [];
    console.log(`Gate: ${watch?.gateStatus?.status ?? 'unknown'}`);
    console.log(`Measures: ${JSON.stringify(watch?.measures ?? {})}`);
    console.log(`Issues: ${String(report.issueCount ?? 0)}`);
    console.log('Fix queue:');
    if (fixQueue.length === 0) console.log('  (empty)');
    for (const issue of fixQueue) {
      console.log(`  ${String(issue.key)} ${String(issue.rule)} ${String(issue.severity)}`);
    }
    console.log(`Needs human: ${String(report.needsHumanCount ?? 0)}`);
  } else if (args[0] === 'resume') {
    const result = await resumeCycle();
    if (!result.resumed) {
      console.log('Nothing to resume. No checkpoint found.');
    }
  } else {
    console.log('Usage:');
    console.log('  node dist/cli/main.js cycle --input <file.json>');
    console.log('  node dist/cli/main.js watch');
    console.log('  node dist/cli/main.js fix-one --issue <key>');
    console.log('  node dist/cli/main.js resume');
    console.log('  node dist/cli/main.js night [--hours 6] [--tick-minutes 20 | --tick-seconds N] [--max-fixes-per-cycle 3]');
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
