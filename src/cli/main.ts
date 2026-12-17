import { runCycle, resumeCycle } from '../agents/workflow.js';
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

console.log("Night Watchman");
console.log("Crew Roles: Watcher, Triager, Fixer, Verifier, Reporter");

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'cycle' && args[1] === '--input' && args[2]) {
    const inputPath = args[2];
    const input = JSON.parse(await fs.readFile(inputPath, 'utf8'));
    await runCycle(input);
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
    console.log('  node dist/cli/main.js resume');
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
