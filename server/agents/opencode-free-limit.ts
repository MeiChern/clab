import { closeSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_LOG_BYTES = 4 * 1024 * 1024;
const MAX_RECORD_CHARS = 1024 * 1024;

interface FreeLimit {
  observedAt: number;
  retryAt?: number;
}

const liveLimits = new Map<string, FreeLimit>();

export function isOpenCodeFreeModel(model: string | null | undefined): model is string {
  return typeof model === 'string' && /^opencode\/[a-z0-9.-]+-free$/i.test(model);
}

function parseFreeLimit(line: string, model: string): FreeLimit | undefined {
  const prefix = line.slice(0, 512);
  const stamp = prefix.match(/^ERROR\s+(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?)\s/)?.[1];
  const [provider, modelId] = model.split('/');
  if (!stamp || !/\bservice=llm\s/.test(prefix) || prefix.match(/\bproviderID=(\S+)/)?.[1] !== provider ||
      prefix.match(/\bmodelID=(\S+)/)?.[1] !== modelId) return;
  const observedAt = Date.parse(stamp.endsWith('Z') ? stamp : stamp + 'Z');
  if (!Number.isFinite(observedAt)) return;

  const responses = line.matchAll(/"statusCode"\s*:\s*429\s*,\s*"responseHeaders"\s*:\s*(\{[^{}]{0,8192}\})\s*,\s*"responseBody"\s*:\s*("(?:[^"\\]|\\.)*")/g);
  for (const [, headersJson, bodyJson] of responses) {
    try {
      const body = JSON.parse(JSON.parse(bodyJson)) as { error?: { type?: string } };
      if (body?.error?.type !== 'FreeUsageLimitError') continue;
      const headers = JSON.parse(headersJson) as Record<string, string | undefined>;
      const after = headers['retry-after']?.trim();
      const serverTime = Date.parse(headers.date ?? '');
      const retryAt = after && /^\d+$/.test(after)
        ? (Number.isFinite(serverTime) ? serverTime : observedAt) + Number(after) * 1000
        : Date.parse(after ?? '');
      return { observedAt, ...(Number.isFinite(new Date(retryAt).getTime()) && retryAt > observedAt && { retryAt }) };
    } catch { /* Ignore malformed native log records. */ }
  }
}

/** Read this child process's diagnostics without exposing native request and response bodies. */
export function openCodeFreeLimitReader(model: string): (chunk: string) => FreeLimit | undefined {
  let partial = '';
  let skipping = false;
  return chunk => {
    const lines = chunk.split(/\r?\n/);
    const tail = lines.pop() ?? '';
    for (const line of lines) {
      const length = partial.length + line.length;
      const limit = !skipping && length <= MAX_RECORD_CHARS ? parseFreeLimit(partial + line, model) : undefined;
      partial = '';
      skipping = false;
      if (limit) {
        liveLimits.set(model, limit);
        return limit;
      }
    }
    if (!skipping && partial.length + tail.length <= MAX_RECORD_CHARS) partial += tail;
    else { partial = ''; skipping = true; }
  };
}

export function describeOpenCodeFreeLimit(limit: FreeLimit): string {
  const reset = limit.retryAt && new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23', timeZoneName: 'shortOffset',
  }).format(limit.retryAt);
  return `OpenCode 上游返回 429，当前模型的免费额度已用完。${reset ? `上游给出的最早重试时间是 ${reset}。` : ''}`;
}

export function readOpenCodeFreeLimit(model: string, now = Date.now()): FreeLimit | undefined {
  if (!isOpenCodeFreeModel(model)) return;
  let latest = liveLimits.get(model);
  if (latest?.retryAt && latest.retryAt > now && latest.observedAt <= now) return latest;
  latest = undefined;
  const dir = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode', 'log');
  try {
    const recent = readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^\d{4}-\d{2}-\d{2}T\d{6}\.log$/.test(entry.name))
      .map(entry => entry.name).sort().reverse().slice(0, 8);
    for (const name of recent) {
      let fd: number | undefined;
      try {
        fd = openSync(join(dir, name), 'r');
        const size = fstatSync(fd).size;
        const buffer = Buffer.alloc(Math.min(size, MAX_LOG_BYTES));
        const length = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
        for (const line of buffer.toString('utf8', 0, length).split(/\r?\n/)) {
          const limit = parseFreeLimit(line, model);
          if (limit?.retryAt && limit.retryAt > now && limit.observedAt <= now &&
              (!latest || limit.observedAt >= latest.observedAt)) latest = limit;
        }
      } catch { /* The CLI may rotate a log during the scan. */ }
      finally { if (fd !== undefined) closeSync(fd); }
    }
  } catch { /* A new installation can have no logs. */ }
  if (latest) liveLimits.set(model, latest);
  return latest;
}

export function isOpenCodeQuotaQuestion(message: string): boolean {
  return /^(?:请问[，,\s]*)?(?:你还剩多少(?:免费)?额度|(?:你的|当前模型的|这个模型的)?(?:免费)?(?:额度有多少|额度还剩多少|还剩多少额度|还有多少额度))[？?。！!\s]*$/u.test(message.trim());
}
