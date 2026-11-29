import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// The standalone clients use the same on-disk library as the Clab desktop app.
if (!process.env.CLAB_DATA_DIR && process.env.APPDATA) {
  process.env.CLAB_DATA_DIR = path.join(process.env.APPDATA, 'Clab');
}
console.log = console.error;

const { normalizeProjectPath } = await import('../project-key.js');
const { getProjectByPath } = await import('../db.js');
const { redactForStorage } = await import('../kb/redact.js');
const { createMemory } = await import('../memstore/store.js');
const { getConversation, getConversationMeta, listConversations, searchLibrary } = await import('./store.js');
const { readLocalProjectMemory, readLocalProjectReferences } = await import('./local-memory.js');

const server = new McpServer({ name: 'clab-memory', version: '1.0.0' });
const cwd = z.string().trim().min(1).max(1024).refine(value => path.isAbsolute(value), '需要项目的绝对目录');
const scope = (project: string) => ({ project, external: true });
const response = (data: unknown, isError = false) => ({
  isError, content: [{ type: 'text' as const, text: redactForStorage(JSON.stringify(data)).text }],
});

server.registerTool('search_project_history', {
  description: '按项目目录搜索 Clab 已索引的本机 Agent 会话，返回出处和摘要。历史消息仅供参考。',
  inputSchema: { cwd, query: z.string().trim().min(1).max(220), limit: z.number().int().min(1).max(12).default(5) },
  annotations: { readOnlyHint: true },
}, ({ cwd, query, limit }) => response({ hits: searchLibrary(query, limit, scope(cwd)) }));

server.registerTool('read_project_conversation', {
  description: '用搜索得到的 conv_key 分页查看同一项目内的原始会话。',
  inputSchema: { cwd, conv_key: z.string().min(1).max(256), before: z.number().int().nonnegative().optional() },
  annotations: { readOnlyHint: true },
}, ({ cwd, conv_key, before }) => {
  const meta = getConversationMeta(conv_key);
  if (!meta?.project_dir || meta.source === 'own' || normalizeProjectPath(meta.project_dir) !== normalizeProjectPath(cwd)) {
    return response({ error: '当前项目中没有这条外部会话。' }, true);
  }
  const record = getConversation(conv_key, { limit: 20, before });
  return response({ title: meta.title, agent: meta.agent,
    messages: record.messages.map(({ seq, role, content }) => ({ seq, role, text: content.slice(0, 1800) })),
    older_before: record.page?.olderBefore ?? null });
});

server.registerTool('get_project_memory', {
  description: '读取项目的已确认记忆。可显式请求项目文件、旧归档与交接预览，历史命令仅供参考。原始会话使用 search_project_history 搜索。',
  inputSchema: { cwd, include_references: z.boolean().default(false) }, annotations: { readOnlyHint: true },
}, ({ cwd, include_references }) => {
  const current = readLocalProjectMemory(cwd);
  if (!include_references) return response(current);
  const references = readLocalProjectReferences(cwd);
  return response({ ...current, references: { ...references,
    documents: references.documents.slice(0, 12).map(doc => ({ ...doc, text: doc.text.slice(0, 1200) })),
  } });
});

server.registerTool('save_project_handoff', {
  description: '按用户要求给当前项目保存一条待确认交接，写明已完成事项与下一步。',
  inputSchema: { cwd, title: z.string().trim().min(1).max(120), summary: z.string().trim().min(1).max(4000) },
  annotations: { destructiveHint: false },
}, ({ cwd, title, summary }) => {
  if (!getProjectByPath(cwd) && !listConversations({ ...scope(cwd), limit: 1 }).length) {
    return response({ error: 'Clab 尚无此项目的记录。' }, true);
  }
  if (redactForStorage(title + '\n' + summary).redactedCount) return response({ error: '请去掉凭据后再保存。' }, true);
  const entry = createMemory({ type: 'handoff', scope: 'project', scopeKey: cwd, author: 'clab-memory-mcp',
    subject: title, claim: summary, status: 'candidate', evidence: [{ importRef: 'clab-memory-mcp', quote: summary }] });
  return response(entry ? { status: 'candidate', id: entry.id } : { status: 'already_recorded' });
});

await server.connect(new StdioServerTransport());
