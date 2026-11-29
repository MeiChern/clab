import { cronIntervalWarning, parseCron } from './cron.js';
import type { ScheduleTiming } from '../shared/schedule.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone?: string) {
  const name = zone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const existing = formatters.get(name);
  if (existing) return existing;
  const result = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
    timeZone: name, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric',
    minute: 'numeric', second: 'numeric', hourCycle: 'h23',
  });
  formatters.set(name, result);
  return result;
}

function wallTime(epoch: number, format: Intl.DateTimeFormat) {
  const fields = Object.fromEntries(format.formatToParts(epoch).map(part => [part.type, Number(part.value)]));
  return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second);
}

function wallMinuteAt(wall: number, format: Intl.DateTimeFormat, offsets: readonly number[]) {
  // A repeated wall minute runs once at its earlier occurrence. A missing minute is skipped.
  const candidates = offsets.map(offset => wall - offset).filter(time => wallTime(time, format) === wall);
  return candidates.length ? Math.min(...candidates) : undefined;
}

function offsetsNear(wall: number, format: Intl.DateTimeFormat) {
  return [...new Set([wall - day, wall, wall + day].map(time => wallTime(time, format) - time))];
}

function dateTimeAt(input: string, zone?: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(input)) return undefined;
  const wall = Date.parse(input + ':00Z');
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16) !== input) return undefined;
  const format = formatter(zone);
  return wallMinuteAt(wall, format, offsetsNear(wall, format));
}

export function readScheduleTiming(raw: unknown, legacyCron?: unknown): ScheduleTiming {
  const input = raw === undefined ? { kind: 'cron', cron: legacyCron } : raw as Record<string, unknown>;
  if (!input || typeof input !== 'object') throw new Error('请选择定时方式');
  if (input.kind === 'interval') {
    const everyMinutes = input.everyMinutes;
    if (typeof everyMinutes !== 'number' || !Number.isSafeInteger(everyMinutes) || everyMinutes < 1 || everyMinutes > 525_600) {
      throw new Error('请输入 1 至 525600 之间的间隔分钟数');
    }
    return { kind: 'interval', everyMinutes };
  }
  let timeZone: string | undefined;
  if (input.timeZone !== undefined && input.timeZone !== '') {
    if (typeof input.timeZone !== 'string' || input.timeZone.length > 100) throw new Error('时区无效');
    try { timeZone = formatter(input.timeZone.trim()).resolvedOptions().timeZone; }
    catch { throw new Error('请输入有效时区，例如 Asia/Shanghai'); }
  }
  if (input.kind === 'once') {
    const runAt = typeof input.localDateTime === 'string' ? dateTimeAt(input.localDateTime, timeZone) : input.runAt;
    if (typeof runAt !== 'number' || !Number.isSafeInteger(runAt) || !Number.isFinite(new Date(runAt).getTime())) {
      throw new Error('请填写有效日期和时间。夏令时跳过的时刻请选择其他时间。');
    }
    return { kind: 'once', runAt, timeZone };
  }
  if (input.kind !== 'cron') throw new Error('未知的定时方式');
  const cron = typeof input.cron === 'string' ? input.cron.trim().replace(/\s+/g, ' ') : '';
  const parsed = parseCron(cron);
  if (!parsed.ok) throw new Error(parsed.error);
  const warning = cronIntervalWarning(cron);
  if (warning) throw new Error(warning);
  return { kind: 'cron', cron, timeZone };
}

export function nextScheduleAt(timing: ScheduleTiming, after: number, anchor = after): number | undefined {
  if (timing.kind === 'once') return timing.runAt > after ? timing.runAt : undefined;
  if (timing.kind === 'interval') {
    const period = timing.everyMinutes * minute;
    return anchor + Math.max(1, Math.floor((after - anchor) / period) + 1) * period;
  }
  const parsed = parseCron(timing.cron);
  if (!parsed.ok) return;
  const { fields } = parsed;
  const format = formatter(timing.timeZone);
  const start = Math.floor(wallTime(after, format) / day) * day;
  for (let i = 0; i < 366 * 8; i++) {
    const wallDay = start + i * day;
    const date = new Date(wallDay);
    if (!fields.month.includes(date.getUTCMonth() + 1) || !fields.dom.includes(date.getUTCDate()) ||
        !fields.dow.includes(date.getUTCDay())) continue;
    const offsets = offsetsNear(wallDay, format);
    for (const hour of fields.hour) {
      for (const m of fields.minute) {
        const time = wallMinuteAt(wallDay + (hour * 60 + m) * minute, format, offsets);
        if (time !== undefined && time > after) return time;
      }
    }
  }
}
