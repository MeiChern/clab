import path from 'node:path';
import { approveMemory, createMemory, getMemory, getMeta, memDb, normalizeScopeKey, setMeta, type EvidenceInput, type MemoryStatus, type MemoryType } from '../memstore/store.js';
import { libraryDb } from './store.js';
import { legacyHandoffText, openChatmemDatabase } from './local-memory.js';

interface LegacyMemory extends Record<string, unknown> {
  id: string;
  project: string | null;
  kind: string;
  title: string | null;
  text: string | null;
  status: string;
  created_at: string | null;
  candidate_id?: string | null;
  confidence?: number | null;
}

function memoryType(kind: string): MemoryType {
  if (/preference|feedback/.test(kind)) return 'preference';
  if (/decision|architecture|roadmap/.test(kind)) return 'decision';
  if (/gotcha|guard|rule|policy/.test(kind)) return 'gotcha';
  if (/procedure|convention|runbook/.test(kind)) return 'procedure';
  if (kind === 'handoff') return 'handoff';
  return 'fact';
}

export function migrateLegacyMemories() {
  const result = { source: 'project-memory', imported: 0, skipped: 0, restoredApprovals: 0, reviewRequired: 0, error: undefined as string | undefined };
  const source = openChatmemDatabase();
  if (!source) return result;
  try {
    const tables = new Set((source.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name));
    if (!tables.has('repos')) return result;
    const evidenceRows = tables.has('evidence_refs') ? source.prepare(`SELECT evidence_id, conversation_id, excerpt
      FROM evidence_refs WHERE owner_id = ? ORDER BY created_at LIMIT 6`) : null;
    const conversation = libraryDb().prepare('SELECT conv_key FROM conv WHERE conv_key = ?');
    const destination = memDb();
    const lists: Array<{ bucket: string; rows: LegacyMemory[] }> = [];
    if (tables.has('approved_memories')) lists.push({ bucket: 'memory', rows: source.prepare(`SELECT m.memory_id AS id, r.repo_root AS project,
      m.kind, m.title, m.value AS text, m.status, m.created_at, m.created_from_candidate_id AS candidate_id
      FROM approved_memories m LEFT JOIN repos r ON r.repo_id = m.repo_id`).all() as unknown as LegacyMemory[] });
    if (tables.has('memory_candidates')) lists.push({ bucket: 'candidate', rows: source.prepare(`SELECT m.candidate_id AS id, r.repo_root AS project,
      m.kind, m.summary AS title, m.value AS text, m.status, m.created_at, m.confidence
      FROM memory_candidates m LEFT JOIN repos r ON r.repo_id = m.repo_id
      WHERE m.status <> 'approved'`).all() as unknown as LegacyMemory[] });
    if (tables.has('handoff_packets')) lists.push({ bucket: 'handoff', rows: source.prepare(`SELECT h.handoff_id AS id, r.repo_root AS project,
      'handoff' AS kind, h.current_goal AS title, h.current_goal AS text, h.*
      FROM handoff_packets h LEFT JOIN repos r ON r.repo_id = h.repo_id`).all() as unknown as LegacyMemory[] });

    destination.exec('SAVEPOINT migrate_legacy_memories');
    try {
      for (const { bucket, rows } of lists) {
        for (const row of rows) {
          const marker = `memory-import:chatmem:${bucket}:${row.id}`;
          const claim = (bucket === 'handoff' ? legacyHandoffText(row) : row.text || row.title || '').trim();
          if (!claim || row.kind === 'skill') { result.skipped += 1; continue; }
          const project = row.project && path.isAbsolute(row.project) ? row.project : null;
          const wasApproved = bucket === 'memory' && row.status === 'active';
          const existingId = getMeta(marker);
          if (existingId) {
            const prior = project && wasApproved ? getMemory(existingId) : null;
            if (prior?.status === 'candidate' && prior.author === 'local-migration' && !prior.review_by &&
              prior.scope === 'project' && prior.scope_key === normalizeScopeKey('project', project) && prior.claim === claim &&
              approveMemory(existingId, 'chatmem-legacy-approval')?.status === 'active') result.restoredApprovals += 1;
            else result.skipped += 1;
            continue;
          }
          const refs = [...(evidenceRows?.all(row.id) ?? []), ...(row.candidate_id ? evidenceRows?.all(row.candidate_id) ?? [] : [])];
          const usedRefs = new Set<string>();
          const evidence: EvidenceInput[] = [];
          for (const ref of refs) {
            if (typeof ref.evidence_id !== 'string' || typeof ref.excerpt !== 'string' || !ref.excerpt.trim() || usedRefs.has(ref.evidence_id)) continue;
            usedRefs.add(ref.evidence_id);
            const key = typeof ref.conversation_id === 'string' ? `chatmem:${ref.conversation_id}` : '';
            evidence.push(key && conversation.get(key)
              ? { convKey: key, quote: ref.excerpt }
              : { importRef: `chatmem:evidence:${ref.evidence_id}`, quote: ref.excerpt });
          }
          let status: MemoryStatus = 'candidate';
          if (row.status === 'rejected') status = 'rejected';
          else if (row.status === 'retired' || row.status === 'consumed') status = 'expired';
          else if (wasApproved) {
            if (project) status = 'active';
            else result.reviewRequired += 1;
          }
          if (!evidence.length) evidence.push({ importRef: `chatmem:record:${row.id}`, quote: claim });
          const recordedAt = row.created_at ? Date.parse(row.created_at) : NaN;
          const memory = createMemory({
            type: memoryType(row.kind), scope: project ? 'project' : 'user', scopeKey: project,
            subject: row.title, claim, status, author: 'local-migration', evidence,
            confidence: typeof row.confidence === 'number' ? Math.max(0, Math.min(1, row.confidence)) : undefined,
            recordedAt: Number.isFinite(recordedAt) ? recordedAt : undefined,
          });
          if (memory) { setMeta(marker, memory.id); result.imported += 1; }
          else result.skipped += 1;
        }
      }
      destination.exec('RELEASE migrate_legacy_memories');
    } catch (error) {
      destination.exec('ROLLBACK TO migrate_legacy_memories; RELEASE migrate_legacy_memories');
      throw error;
    }
  } catch (error) {
    result.imported = 0;
    result.restoredApprovals = 0;
    result.error = (error as Error).message;
  } finally {
    source.close();
  }
  return result;
}
