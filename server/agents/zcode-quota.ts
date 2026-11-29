import { createDecipheriv, createHash } from 'node:crypto';
import { homedir, platform, userInfo } from 'node:os';
import { join } from 'node:path';
import type { QuotaPool, QuotaReading } from '../../shared/agent-quota.js';
import { quotaHttpFailure, quotaJson, quotaNumber, quotaRequest, quotaWindow } from './quota-utils.js';

// ZCode's machine-local envelope, as used by Token Monitor's zcodeDiscovery.
// Only the active subscription entry and the billing JWT are used.
function zcodeCredential(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('enc:v1:')) return null;
  const [ivText, tagText, dataText] = value.slice('enc:v1:'.length).split('.');
  if (!ivText || !tagText || !dataText) return null;
  try {
    const iv = Buffer.from(ivText, 'base64url');
    const tag = Buffer.from(tagText, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const secret = process.env.ZCODE_CREDENTIAL_SECRET?.trim()
      || ['zcode-credential-fallback', platform(), homedir(), userInfo().username].join(':');
    const decipher = createDecipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(dataText, 'base64url')), decipher.final()]).toString('utf8') || null;
  } catch { return null; }
}

function planDuration(unit: unknown, number: unknown): number | null {
  const span = quotaNumber(number);
  const multiplier = { 1: 1440, 3: 60, 5: 1, 6: 10080 }[Number(unit) as 1 | 3 | 5 | 6];
  return multiplier && span && span > 0 ? multiplier * span : null;
}

function parseCodingPlan(raw: any): QuotaPool[] {
  const limits = raw?.data?.limits;
  if (!Array.isArray(limits)) return [];
  const windows = limits.flatMap(limit => {
    const type = limit?.type ?? limit?.limit_type;
    if (!['TOKENS_LIMIT', 'CREDIT_LIMIT', 'TIME_LIMIT'].includes(type)) return [];
    const capacity = quotaNumber(limit.usage);
    const remaining = quotaNumber(limit.remaining);
    const used = quotaNumber(limit.currentValue ?? limit.current_value);
    const pct = capacity !== null && capacity > 0 && (remaining !== null || used !== null)
      ? 100 * (remaining ?? capacity - used!) / capacity
      : quotaNumber(limit.percentage ?? limit.usedPercent ?? limit.used_percent);
    const window = quotaWindow(pct === null ? null
      : capacity !== null && capacity > 0 && (remaining !== null || used !== null) ? pct : 100 - pct,
      type === 'TIME_LIMIT' ? null : planDuration(limit.unit, limit.number),
      limit.nextResetTime ?? limit.next_reset_time, type === 'TIME_LIMIT' ? 'MCP 额度' : undefined);
    return window ? [window] : [];
  });
  return windows.length ? [{ id: 'glm-coding-plan', name: 'GLM Coding Plan', windows, credits: null }] : [];
}

function parseZcodeBalance(raw: any): QuotaPool[] {
  const entries = raw?.data?.balances;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry, index) => {
    const total = quotaNumber(entry.total_units);
    const used = quotaNumber(entry.used_units);
    const left = quotaNumber(entry.remaining_units) ?? (total !== null && used !== null ? total - used : null);
    if (left === null) return [];
    const daily = entry.period === 'daily';
    const reset = entry.next_reset_time ?? (daily ? entry.period_end : null);
    const name = typeof entry.show_name === 'string' ? entry.show_name.slice(0, 80) : 'ZCode 套餐';
    const window = quotaWindow(total && total > 0 ? left / total * 100 : null, daily ? 1440 : null,
      reset ?? entry.expires_at, name);
    if (window && !reset && entry.expires_at) window.boundary = 'expires';
    return [{ id: 'zcode-balance-' + index, name, windows: window ? [window] : [], credits: String(Math.max(0, left)) }];
  });
}

export async function readZcodeQuota(): Promise<QuotaReading> {
  const base = join(process.env.ZCODE_DATA_BASE_DIR || homedir(), '.zcode', 'v2');
  const settings = quotaJson(join(base, 'setting.json'));
  const family = settings?.providerFamilyDomain;
  if (family !== 'bigmodel' && family !== 'zai') {
    return { state: 'no-data', detail: 'ZCode 当前未选择智谱套餐连接。' };
  }
  const kind = settings?.providerFamilyConnectionSelections?.[family]?.kind;
  if (!['individual-coding-plan', 'team-coding-plan', 'start-plan'].includes(kind)) {
    return { state: 'external-provider', detail: 'ZCode 当前连接未使用可查询的智谱订阅。' };
  }
  const credentials = quotaJson(join(base, 'credentials.json'));
  const profileText = zcodeCredential(credentials?.['oauth:' + family + ':user_info']);
  let userId: string | undefined;
  if (profileText) {
    try {
      const profile = JSON.parse(profileText);
      const id = profile?.id ?? profile?.user_id;
      if (typeof id === 'string' || typeof id === 'number') userId = String(id);
    } catch { /* invalid profile must not select a different account's key */ }
  }
  const provider = quotaJson(join(base, 'config.json'))?.provider?.['builtin:' + family + '-coding-plan'];
  const storedKey = userId && zcodeCredential(credentials?.[
    'account-provider:coding-plan:account:' + family + '-' + kind + ':account:' + encodeURIComponent(userId) + ':api-key'
  ]);
  const legacyKey = !profileText && typeof provider?.options?.apiKey === 'string'
    && !provider.options.apiKey.startsWith('enc:') ? provider.options.apiKey : null;
  const key = storedKey || legacyKey;
  const jwt = zcodeCredential(credentials?.zcodejwttoken);
  const mid = quotaJson(join(base, 'telemetry-state.json'))?.deviceMid;
  const jobs: Promise<QuotaReading>[] = [];
  if (key && (kind === 'individual-coding-plan' || kind === 'team-coding-plan')) {
    const org = process.env.ZAI_TEAM_ORGANIZATION_ID;
    const project = process.env.ZAI_TEAM_PROJECT_ID;
    if (kind !== 'team-coding-plan' || (org && project)) {
      const url = (family === 'bigmodel' ? 'https://open.bigmodel.cn' : 'https://api.z.ai') + '/api/monitor/usage/quota/limit';
      const headers: Record<string, string> = { Authorization: 'Bearer ' + key, Accept: 'application/json' };
      if (kind === 'team-coding-plan' && org && project) {
        headers['bigmodel-organization'] = org;
        headers['bigmodel-project'] = project;
      }
      jobs.push(readPlan(url + (kind === 'team-coding-plan' ? '?type=2' : ''), headers, parseCodingPlan));
    }
  }
  if (jwt && typeof mid === 'string' && mid) {
    jobs.push(readPlan('https://zcode.z.ai/api/v1/zcode-plan/billing/balance', {
      Authorization: 'Bearer ' + jwt, 'X-Device-Mid': mid, Accept: 'application/json',
    }, parseZcodeBalance));
  }
  if (!jobs.length) return {
    state: credentials ? 'access-denied' : 'needs-login',
    detail: '未找到当前套餐可用的查询凭据。团队套餐需同时提供对应的组织和项目。',
  };
  const readings = await Promise.all(jobs);
  const pools = readings.flatMap(reading => reading.state === 'available' ? reading.pools : []);
  if (pools.length) return { state: 'available', pools };
  return readings.find(reading => reading.state !== 'no-data') ?? {
    state: 'no-data', detail: 'ZCode 已登录。服务端未返回当前账号的可用套餐额度。',
  };
}

async function readPlan(url: string, headers: Record<string, string>, parse: (body: unknown) => QuotaPool[]): Promise<QuotaReading> {
  try {
    const response = await quotaRequest(url, { headers });
    if (!response.ok) return quotaHttpFailure(response.status);
    const body = await response.json() as { code?: number; msg?: string };
    const code = Number(body?.code);
    if (code === 401 || code === 403) return quotaHttpFailure(code);
    if (/当前用户不存在\s*coding\s*plan/i.test(body?.msg ?? '')) {
      return { state: 'no-plan', detail: '智谱未找到当前连接的 Coding Plan。ZCode 内可查看其他已绑定的套餐。' };
    }
    const pools = parse(body);
    return pools.length ? { state: 'available', pools } : { state: 'no-data' };
  } catch {
    return { state: 'read-failed' };
  }
}
