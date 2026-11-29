import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type StartupLogFields = Record<string, string | number | boolean | null | undefined>;
const MAX_LOG_BYTES = 512 * 1024;

/** Log only selected fields. Startup errors can contain credentials or other private data. */
export function startupErrorFields(error: unknown): StartupLogFields {
  if (!(error instanceof Error)) return {};
  const { name, code, errno, errcode } = error as NodeJS.ErrnoException & { errcode?: number };
  return {
    errorName: /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : 'Error',
    errorCode: typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(code) ? code : undefined,
    errno: typeof errno === 'number' ? errno : undefined,
    sqliteCode: typeof errcode === 'number' ? errcode : undefined,
  };
}

export function guardConsoleOutput(): void {
  // A GUI process can outlive the terminal or launcher reading its output.
  for (const name of ['stdout', 'stderr'] as const) {
    process[name].on('error', error => {
      recordStartup('console_output_error', { stream: name, ...startupErrorFields(error) });
    });
  }
}

export function recordStartup(event: string, fields: StartupLogFields = {}): void {
  const dataDir = process.env.CLAB_DATA_DIR;
  if (!dataDir) return;
  const directory = join(dataDir, 'logs');
  const file = join(directory, 'startup.log');
  try {
    mkdirSync(directory, { recursive: true });
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= MAX_LOG_BYTES) {
      try {
        renameSync(file, `${file}.1`);
      } catch {
        // A reader or another process may hold the file. Keep writing and retry rotation later.
      }
    }
    // Synchronous append makes terminal events available even when the process quits immediately.
    appendFileSync(file, JSON.stringify({
      at: new Date().toISOString(), pid: process.pid, elapsedMs: Math.round(process.uptime() * 1000), event, ...fields,
    }) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    // An inaccessible log directory must never stop Clab from opening.
  }
}
