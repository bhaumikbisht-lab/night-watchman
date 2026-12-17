import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';

// Atomically write checkpoint: write to .tmp then rename
export async function saveCheckpoint(file: string, data: unknown): Promise<void> {
  const tmpFile = `${file}.tmp`;
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(tmpFile, JSON.stringify(data));
  await fs.rename(tmpFile, file);
}

// Load and parse a checkpoint; a missing file is the only absent-checkpoint case.
export async function loadCheckpoint<T = unknown>(file: string): Promise<T | null> {
  try {
    const content = await fs.readFile(file, 'utf8');
    return JSON.parse(content) as T;
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

// Remove the checkpoint file if it exists
export async function clearCheckpoint(file: string): Promise<void> {
  try {
    await fs.unlink(file);
  } catch (error: unknown) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
}
