import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { getMeta, isDeletedLibraryConversation, libraryDb, setMeta, upsertConversation, type LibraryMessage } from './store.js';
import { openChatmemDatabase } from './local-memory.js';

const SOURCES = [
  { agent: 'codex', roots: ['.codex/sessions', '.codex/archived_sessions'] },
  { agent: 'claude', roots: ['.claude/projects'] },
  { agent: 'qoder', roots: ['.qoder/projects', '.qoder-cn/projects'] },
  { agent: 'workbuddy', roots: ['.workbuddy/projects', '.workbuddy-ai/projects'] },
];

function mirroredSessions(): Map<string, string> {
  const imported = new Set(libraryDb().prepare("SELECT conv_key FROM conv WHERE source = 'chatmem' UNION SELECT conv_key FROM deleted_conversation WHERE conv_key LIKE 'chatmem:%'")
    .all().map(row => row.conv_key));
  const keys = new Map<string, string>();
  const db = openChatmemDatabase();
  if (!db) return keys;
  try {
    const rows = db.prepare('SELECT conversation_id, source_agent, source_conversation_id FROM conversations').all() as Array<{
      conversation_id: string; source_agent: string; source_conversation_id: string;
    }>;
    for (const row of rows) {
      const key = `chatmem:${row.conversation_id}`;
      if (row.source_conversation_id && imported.has(key)) keys.set(`${row.source_agent}:${row.source_conversation_id}`, key);
    }
  } catch {
    // An older index may have no source IDs. Direct files can still be read.
  } finally {
    db.close();
  }
  return keys;
}

async function* transcriptFiles(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const filename = path.join(dir, entry.name);
    if (entry.isDirectory() && !['subagents', 'tool-results'].includes(entry.name)) yield* transcriptFiles(filename);
    else if (entry.isFile() && entry.name.endsWith('.jsonl') && !entry.name.startsWith('agent-')) yield filename;
  }
}

function textPart(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter(part => part && ['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string')
    .map(part => part.text).join('\n').trim();
}

async function readTranscript(filename: string, agent: string, fallbackId: string) {
  let id = fallbackId;
  let cwd: string | null = null;
  let title = '';
  let created: number | null = null;
  let updated: number | null = null;
  const messages: LibraryMessage[] = [];
  const input = createReadStream(filename, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || row.isSidechain || row.type === 'summary') continue;
    const payload = row.payload;
    if (agent === 'codex' && row.type === 'session_meta') {
      if (payload?.source && typeof payload.source === 'object' && 'subagent' in payload.source) {
        input.destroy();
        return null;
      }
      id = typeof payload?.id === 'string' ? payload.id : id;
      cwd = typeof payload?.cwd === 'string' ? payload.cwd : cwd;
    }
    if (typeof row.sessionId === 'string') id = row.sessionId;
    if (!cwd && typeof row.cwd === 'string') cwd = row.cwd;
    if (row.type === 'ai-title' && typeof row.aiTitle === 'string') title = row.aiTitle;
    if (row.type === 'custom-title' && typeof row.customTitle === 'string') title = row.customTitle;
    const message = agent === 'codex'
      ? row.type === 'response_item' && payload?.type === 'message' ? payload : null
      : row.type === 'message' ? row : row.type === 'user' || row.type === 'assistant' ? row.message : null;
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const content = textPart(message.content);
    if (!content || /^(?:<environment_context>|<system-reminder>|<local-command-caveat>|# AGENTS\.md instructions|<user_instructions>)/.test(content)) continue;
    const time = typeof row.timestamp === 'number' ? row.timestamp : Date.parse(row.timestamp);
    const ts = Number.isFinite(time) ? time : null;
    if (ts !== null) {
      created = created === null ? ts : Math.min(created, ts);
      updated = updated === null ? ts : Math.max(updated, ts);
    }
    messages.push({ seq: messages.length, role: message.role, author: null, content: content.slice(0, 50000), ts });
  }
  const first = messages.find(row => row.role === 'user');
  if (!first) return null;
  return { id, cwd, title: (title.trim() || first.content.replace(/\s+/g, ' ')).slice(0, 150), created, updated, messages };
}

export async function importAgentHistories() {
  const mirrored = mirroredSessions();
  const existing = libraryDb().prepare('SELECT updated_at, created_at, title, project_dir, message_count FROM conv WHERE conv_key = ?');
  const totals = [];
  for (const { agent, roots } of SOURCES) {
    let imported = 0;
    let skipped = 0;
    let failures = 0;
    for (const relative of roots) {
      for await (const filename of transcriptFiles(path.join(os.homedir(), relative))) {
        try {
          const stem = path.basename(filename, '.jsonl');
          const id = stem.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)?.[0] ?? stem;
          const key = `${agent}:${id}`;
          const file = await stat(filename);
          const version = `${file.size}:${file.mtimeMs}`;
          const marker = `agent-transcript:${createHash('sha1').update(filename).digest('hex')}`;
          if (isDeletedLibraryConversation(mirrored.get(key) ?? key) || getMeta(marker) === version) {
            skipped += 1;
            continue;
          }
          const parsed = await readTranscript(filename, agent, id);
          if (!parsed) {
            skipped += 1;
            continue;
          }
          const nativeKey = `${agent}:${parsed.id}`;
          const archiveKey = mirrored.get(nativeKey);
          const convKey = archiveKey ?? nativeKey;
          if (isDeletedLibraryConversation(convKey) || isDeletedLibraryConversation(nativeKey)) {
            skipped += 1;
            continue;
          }
          const updated = parsed.updated ?? file.mtimeMs;
          const previous = existing.get(convKey);
          const previousTime = previous?.updated_at;
          const previousCount = Number(previous?.message_count ?? 0);
          if (typeof previousTime === 'number' && (previousTime > updated ||
            !!archiveKey && (previousCount > parsed.messages.length || previousTime === updated && previousCount === parsed.messages.length))) {
            setMeta(marker, version);
            skipped += 1;
            continue;
          }
          upsertConversation({
            conv_key: convKey,
            source: archiveKey ? 'chatmem' : agent,
            source_id: archiveKey ? archiveKey.slice('chatmem:'.length) : parsed.id,
            title: archiveKey && typeof previous?.title === 'string' ? previous.title : parsed.title,
            project_dir: parsed.cwd ?? (typeof previous?.project_dir === 'string' ? previous.project_dir : null),
            agent,
            message_count: parsed.messages.length,
            created_at: typeof previous?.created_at === 'number' ? previous.created_at : parsed.created ?? file.birthtimeMs,
            updated_at: updated,
          }, parsed.messages);
          setMeta(marker, version);
          imported += 1;
        } catch {
          failures += 1;
        }
      }
    }
    totals.push({ source: agent, imported, skipped, error: failures ? `${failures} 份会话日志读取失败` : undefined });
  }
  return totals;
}
