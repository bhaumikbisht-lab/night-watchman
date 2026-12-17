import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';

export async function appendRunLog(file: string, event: string, details: unknown): Promise<void> {
  const line = `${new Date().toISOString()} ${event} ${JSON.stringify(details)}\n`;
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.appendFile(file, line);
}
