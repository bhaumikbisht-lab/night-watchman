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
  } else if (args[0] === 'resume') {
    const result = await resumeCycle();
    if (!result.resumed) {
      console.log('Nothing to resume. No checkpoint found.');
    }
  } else {
    console.log('Usage:');
    console.log('  node dist/cli/main.js cycle --input <file.json>');
    console.log('  node dist/cli/main.js resume');
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
