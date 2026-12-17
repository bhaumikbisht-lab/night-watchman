// STUB: local test double for Tirion; this fixture never contacts a model or service.
import { appendFile, readFile, writeFile } from 'node:fs/promises';

let task = '';
for await (const chunk of process.stdin) task += chunk.toString();
const target = process.env.STUB_TIRION_FILE;
if (process.env.STUB_TIRION_COUNTER) await appendFile(process.env.STUB_TIRION_COUNTER, 'run\n');
if (process.env.STUB_TIRION_MODE === 'fail') {
  process.stderr.write('STUB intentional failure\n');
  process.exitCode = 1;
} else {
  if (target) {
    if (process.env.STUB_TIRION_MODE === 'big-diff') {
      await writeFile(target, `${Array.from({ length: 130 }, (_, index) => `export const stub_${index} = ${index};`).join('\n')}\n`);
    } else {
      const original = await readFile(target, 'utf8');
      await writeFile(target, `${original}\n// STUB deterministic edit\n`);
    }
  }
  process.stdout.write(`${JSON.stringify({ format: 'result-json', status: 'succeeded', taskLength: task.length })}\n`);
}
