import { isAbsolute } from 'node:path';
import { isStandaloneGreeting } from '../../shared/greeting.js';
import { redactForStorage } from '../kb/redact.js';
import { searchLibrary } from './store.js';
import type { KbCitationRef } from '../../shared/blocks.js';
import { createHash } from 'node:crypto';

/** 只回忆当前项目的本机历史。对话原文作为背景证据传递。 */
export function projectHistoryCitations(cwd: string | null | undefined, query: string): KbCitationRef[] {
  if (process.env.CLAB_CHATMEM_DISABLE === '1' || !cwd || !isAbsolute(cwd) || !query.trim() || isStandaloneGreeting(query)) return [];
  try {
    const scope = { project: cwd, external: true };
    const hits = searchLibrary(query.trim().slice(0, 220), 3, scope);
    if (!hits.length) {
      const terms = [...new Set(query.match(/[A-Za-z][A-Za-z0-9_.-]{2,}/g) ?? [])].slice(0, 4);
      for (const term of terms) {
        for (const hit of searchLibrary(term, 3, scope)) {
          if (!hits.some(existing => existing.conv_key === hit.conv_key)) hits.push(hit);
        }
        if (hits.length >= 3) break;
      }
    }
    return hits.slice(0, 3).flatMap(hit => {
      const quote = redactForStorage(hit.snippet).text.trim().slice(0, 200);
      if (!quote) return [];
      const title = redactForStorage(hit.title ?? '').text.trim().slice(0, 72);
      const citationId = createHash('sha256').update(JSON.stringify([hit.conv_key, quote])).digest('hex').slice(0, 16);
      return [{
        citationId, sessionId: hit.conv_key, sessionTitle: title || '本机项目历史会话',
        sourceType: 'direct' as const, role: 'history', agentId: hit.agent,
        timeEnd: hit.updated_at ? new Date(hit.updated_at).toISOString() : '',
        snippet: quote, locator: hit.conv_key,
      }];
    });
  } catch {
    return [];
  }
}
