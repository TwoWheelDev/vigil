import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';

const MAX_BYTES = 2 * 1024 * 1024;
let file: string | undefined;

function path(): string | undefined {
  if (file) return file;
  try {
    const dir = app.getPath('logs');
    mkdirSync(dir, { recursive: true });
    file = join(dir, 'vigil.log');
  } catch {
    return undefined;
  }
  return file;
}

function write(level: string, msg: string, err?: unknown): void {
  const line = `${new Date().toISOString()} ${level} ${msg}${err ? ` ${err instanceof Error ? err.stack ?? err.message : String(err)}` : ''}\n`;
  (level === 'ERROR' ? console.error : console.log)(line.trimEnd());
  const p = path();
  if (!p) return;
  try {
    if ((statSync(p, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) renameSync(p, `${p}.1`);
    appendFileSync(p, line);
  } catch {
    // Logging must never crash the app.
  }
}

export const log = {
  info: (m: string, e?: unknown) => write('INFO', m, e),
  warn: (m: string, e?: unknown) => write('WARN', m, e),
  error: (m: string, e?: unknown) => write('ERROR', m, e),
};
