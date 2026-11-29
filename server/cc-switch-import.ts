import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

type ProviderRow = { id: string; name: string; settings_config: string; is_current: number };

export function readCcSwitchClaudeProfiles(dbPath = join(homedir(), '.cc-switch', 'cc-switch.db')) {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT id, name, settings_config, is_current FROM providers
      WHERE app_type = 'claude' ORDER BY is_current DESC, name`).all() as ProviderRow[];
    return rows.flatMap(row => {
      try {
        const config = JSON.parse(row.settings_config);
        const env = config?.env;
        const apiKey = typeof env?.ANTHROPIC_API_KEY === 'string' ? env.ANTHROPIC_API_KEY.trim() : '';
        const token = typeof env?.ANTHROPIC_AUTH_TOKEN === 'string' ? env.ANTHROPIC_AUTH_TOKEN.trim() : '';
        // Automatic import only supports unambiguous credentials and explicit gateways.
        if ((!apiKey && !token) || (apiKey && token && apiKey !== token)) return [];
        const base = new URL(env.ANTHROPIC_BASE_URL);
        if (base.username || base.password || base.search || base.hash ||
            (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)))) return [];
        const model = [env.ANTHROPIC_MODEL, config.model, env.ANTHROPIC_DEFAULT_SONNET_MODEL]
          .find(value => typeof value === 'string' && value.trim())?.trim();
        return [{ id: row.id, name: row.name, host: base.host, current: !!row.is_current,
          baseUrl: base.href.replace(/\/+$/, ''), key: token || apiKey, model,
          authType: token ? 'bearer' as const : undefined }];
      } catch { return []; }
    });
  } finally {
    db.close();
  }
}
