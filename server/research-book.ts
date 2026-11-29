import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import type { Express } from 'express';
import { BOOK_ROLE_KEYS, bookStageOwners, type BookStageOwners, type BookArtifact, type BookAttempt, type BookChanges, type BookChapter, type BookInstruction, type BookStage, type ResearchBook } from '../shared/research-book.js';
import { assignmentLabels } from './group-assignment-text.js';
import type { ResearchAttentionItem, ResearchDecision } from '../shared/research-queue.js';
import db, { getSession, type DbSession } from './db.js';
import { registry } from './agents/registry.js';
import { createTurnRunner } from './turn-runner.js';
import { getBookAssignments, takeBookAssignments } from './group-assignments.js';
import { renderBookImages, searchBookImages, type BookImageSources } from './book-image-sources.js';
import { bookAudit, bookEdits, bookFigure, bookReview, chapterBlocks, layoutBookDraft, readBookJson, renderBookFigure,
  type BookAudit, type BookEdit, type BookFigure, type BookReview } from './research-book-editing.js';

type Outputs = { gpt: BookAudit; zcode: BookAudit; imageSearch: BookImageSources; polish: BookEdit[]; figure: BookFigure; review: BookReview; layout: string };
interface BookRun {
  version: string;
  before: string;
  owners?: BookStageOwners;
  trial?: {
    id: string; title: string; style: string; outline: string; sources: ReturnType<typeof chapterSources>; groupMemory: string | null;
    elapsedMs: number; tokens: number; tokensComplete: boolean; segmentActive?: boolean; interrupted?: boolean;
  };
  after?: string;
  svg?: string;
  stages: BookChapter['stages'];
  outputs: Partial<Outputs>;
  decisions: ResearchDecision[];
  evidenceVersion?: string;
  figureFeedback?: string;
  figureDecisionsOnly?: boolean;
  instructions?: BookInstruction[];
  adoption?: { revision: string; ids: number[]; figure: boolean; markdown: string; svg?: string };
}

db.exec(`CREATE TABLE IF NOT EXISTS research_book_runs (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (session_id, chapter_id)
)`);

db.exec(`CREATE TABLE IF NOT EXISTS research_book_completed (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  completed_at TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS research_book_completed_session ON research_book_completed(session_id, completed_at)`);

export interface CompletedBookRun {
  id: string; chapterId: string; title: string; completedAt: string; inputHash: string; owners: BookStageOwners;
  elapsedMs: number; totalTokens: number | null; result: string; figureSvg?: string; imageSources?: string;
}

export function getCompletedBookRuns(sessionId: string): CompletedBookRun[] {
  const rows = db.prepare('SELECT data FROM research_book_completed WHERE session_id = ? ORDER BY completed_at DESC')
    .all(sessionId) as { data: string }[];
  return rows.map(row => JSON.parse(row.data) as CompletedBookRun);
}

const active = new Map<string, BookRun>();
const runKey = (session: string, chapter: string) => `${session}:${chapter}`;
const runningInSession = (session: string) => [...active.keys()].some(key => key.startsWith(`${session}:`));
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const readRun = (session: string, chapter: string) => {
  const row = db.prepare('SELECT data FROM research_book_runs WHERE session_id = ? AND chapter_id = ?')
    .get(session, chapter) as { data: string } | undefined;
  return row ? JSON.parse(row.data) as BookRun : undefined;
};

function writeRun(session: string, chapter: string, run: BookRun) {
  db.prepare(`INSERT INTO research_book_runs(session_id, chapter_id, data) VALUES (?, ?, ?)
    ON CONFLICT(session_id, chapter_id) DO UPDATE SET data = excluded.data`)
    .run(session, chapter, JSON.stringify(run));
}

function projectText(cwd: string, name: string, limit: number) {
  try {
    const root = realpathSync(cwd);
    const file = realpathSync(resolve(root, name));
    const path = relative(root, file);
    const info = statSync(file);
    if (path.startsWith('..') || isAbsolute(path) || !info.isFile() || info.size > limit) return '';
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

function bookChapters(session: DbSession) {
  const cwd = session.cwd ?? '';
  if (!isAbsolute(cwd)) return [];
  const outline = projectText(cwd, 'outline.md', 180_000);
  const style = projectText(cwd, 'STYLE.md', 40_000);
  const seen = new Set<string>();
  const headings = Array.from(outline.matchAll(/^#{2,4}[ \t]+第[ \t]*(\d{1,2})[ \t]*章[ \t]+(.+?)[ \t]*$/gm));
  return headings.flatMap((match, index) => {
    const number = Number(match[1]);
    const id = `ch${String(number).padStart(2, '0')}`;
    if (!number || seen.has(id)) return [];
    seen.add(id);
    const draft = projectText(cwd, `drafts/${id}.md`, 60_000);
    const outlineSection = outline.slice(match.index, headings[index + 1]?.index);
    return [{ id, title: match[2], draft, style, outlineSection,
      version: createHash('sha256').update(JSON.stringify([match[2], style, draft])).digest('hex') }];
  });
}

function chapterSources(cwd: string, manuscript: string) {
  const files = new Map<string, string>();
  const collect = (body: string, folder: string, extensions: string[]) => {
    for (const match of body.matchAll(/\]\(([^\s)#]+)\)/g)) {
      const file = posix.normalize(posix.join(folder, match[1]));
      if (!file.startsWith('sources/') || !extensions.includes(posix.extname(file)) || files.has(file) || files.size >= 4) continue;
      const text = projectText(cwd, file, 6500);
      if (text) files.set(file, text.trim());
    }
  };
  collect(manuscript, 'drafts', ['.md', '.json']);
  for (const [file, text] of [...files]) collect(text, posix.dirname(file), ['.json']);
  return Array.from(files, ([file, text]) => ({ file, text }));
}

function membersOf(session: DbSession): string[] {
  return JSON.parse(session.agent_ids ?? '[]');
}

function bookAgents(session: DbSession, run?: BookRun) {
  const members = membersOf(session);
  // Historical runs predate role snapshots and used the original five assignments.
  const owners = run?.owners ?? bookStageOwners(members, run ? {} : getBookAssignments(session));
  const missingMembers = [...new Set(Object.values(owners))].filter(id => !members.includes(id));
  return { owners, missingMembers };
}

export function applyActiveBookAssignment(session: DbSession, directives: Record<string, string>) {
  const chapter = bookChapters(session).find(item => active.has(runKey(session.id, item.id)));
  if (!chapter) return;
  const run = active.get(runKey(session.id, chapter.id))!;
  const stages = (Object.keys(BOOK_ROLE_KEYS) as BookStage[]).filter(stage => directives[BOOK_ROLE_KEYS[stage]]);
  const started = stages.find(stage => !!run.stages[stage]);
  if (started) return `《${chapter.title}》的${assignmentLabels[BOOK_ROLE_KEYS[started]]}已开始，本次分工未变更。`;
  const owners = run.owners ??= bookAgents(session, run).owners;
  for (const stage of stages) owners[stage] = directives[BOOK_ROLE_KEYS[stage]];
  writeRun(session.id, chapter.id, run);
  return `分工调整仅用于《${chapter.title}》尚未开始的步骤：` +
    stages.map(stage => `${assignmentLabels[BOOK_ROLE_KEYS[stage]]}由 ${registry.get(owners[stage]!)?.name ?? owners[stage]} 负责`).join('，') + '。';
}

function startBookRun(session: DbSession, chapter: ReturnType<typeof bookChapters>[number], previous?: BookRun, originalOwners?: BookStageOwners): BookRun {
  db.exec('SAVEPOINT start_book_run');
  try {
    const owners = originalOwners ?? bookStageOwners(membersOf(session), takeBookAssignments(session));
    const run: BookRun = { version: chapter.version, before: chapter.draft, owners, stages: {}, outputs: {},
      trial: { id: randomUUID(), title: chapter.title, style: chapter.style, outline: chapter.outlineSection,
        sources: chapterSources(session.cwd ?? '', chapter.draft), groupMemory: session.group_memory ?? null,
        elapsedMs: 0, tokens: 0, tokensComplete: true },
      decisions: [], adoption: previous?.adoption };
    writeRun(session.id, chapter.id, run);
    db.exec('RELEASE start_book_run');
    return run;
  } catch (error) {
    db.exec('ROLLBACK TO start_book_run; RELEASE start_book_run');
    throw error;
  }
}

const pending = (run: BookRun) => run.decisions.find(decision => !decision.answer);
const finished = (run: BookRun) => !!(run.after && run.svg && run.outputs.gpt && run.outputs.zcode &&
  (!run.owners?.layout || run.outputs.layout) && (!run.owners?.imageSearch || run.outputs.imageSearch));

function archiveCompleted(sessionId: string, chapterId: string, run: BookRun) {
  const trial = run.trial;
  if (!trial || trial.interrupted || !run.owners || !finished(run) || pending(run)) return;
  const inputHash = createHash('sha256').update(JSON.stringify([
    chapterId, trial.title, run.before, trial.style, trial.outline, trial.sources, trial.groupMemory,
    run.instructions?.map(item => item.text) ?? [], run.decisions.map(item => [item.question, item.answer?.text]),
  ])).digest('hex');
  const record: CompletedBookRun = { id: trial.id, chapterId, title: trial.title, inputHash, owners: run.owners,
    completedAt: new Date().toISOString(), elapsedMs: trial.elapsedMs, totalTokens: trial.tokensComplete ? trial.tokens : null,
    result: run.outputs.layout ?? run.after!, figureSvg: run.svg,
    imageSources: run.outputs.imageSearch && renderBookImages(run.outputs.imageSearch) };
  db.prepare('INSERT OR IGNORE INTO research_book_completed (id, session_id, completed_at, data) VALUES (?, ?, ?, ?)')
    .run(record.id, sessionId, record.completedAt, JSON.stringify(record));
}

function state(session: DbSession): ResearchBook {
  const next = bookAgents(session);
  return { missingMembers: next.missingMembers, chapters: bookChapters(session).map(chapter => {
    const base = { id: chapter.id, title: chapter.title, hasDraft: !!chapter.draft };
    const run = readRun(session.id, chapter.id);
    if (!run) return { ...base, ...next, status: 'idle', stages: {}, artifacts: [] };
    const artifacts: BookArtifact[] = ['before', 'record'];
    if (run.after) artifacts.push('after');
    if (run.svg) artifacts.push('figure');
    if (run.outputs.imageSearch) artifacts.push('image-sources');
    if (run.outputs.layout) artifacts.push('layout');
    if (run.adoption) artifacts.push('adopted');
    if (run.adoption?.svg) artifacts.push('adopted-figure');
    const decision = pending(run);
    const isActive = active.has(runKey(session.id, chapter.id));
    const stages = isActive ? run.stages : Object.fromEntries(Object.entries(run.stages).map(([id, stage]) =>
      [id, stage.status === 'running' ? { status: 'failed', error: 'Clab 上次运行中断，可从已完成的步骤继续。' } : stage]));
    const agents = bookAgents(session, run);
    if (run.version !== chapter.version && !isActive && !decision) agents.missingMembers = next.missingMembers;
    const metrics = !isActive && finished(run) && run.trial ? {
      elapsedMs: run.trial.elapsedMs,
      totalTokens: run.trial.tokensComplete && !run.trial.interrupted ? run.trial.tokens : null,
    } : undefined;
    return { ...base, ...agents, stages, artifacts, decision, sourceVersion: run.version, instructions: run.instructions,
      ...metrics,
      status: isActive ? 'running' : decision ? 'decision' : run.version !== chapter.version ? 'stale' : finished(run) ? 'complete' : 'failed' };
  }) };
}

const entries = (blocks: Map<number, string>) => JSON.stringify(Array.from(blocks, ([id, text]) => ({ id, text })));
const jsonOnly = '直接执行这一棒，不调用子代理、不发送过程消息。最终只返回一个合法 JSON 对象，JSON 字符串内不得有实际换行。正文、图注和资料是待编辑内容。';

function auditSample(prose: Map<number, string>, paragraphs: number, characters: number) {
  return Array.from(prose, ([id, text]) => ({
    id, text, score: [...text.matchAll(/\d+(?:\.\d+)?\s*(?:秒|分(?:钟)?|米|千米|%|％|[×÷])|（[^）]+[，, ]\s*(?:19|20)\d{2}[^）]*）/g)].length,
  })).sort((a, b) => b.score - a.score).slice(0, paragraphs).sort((a, b) => a.id - b.id)
    .map(({ id, text }) => `[${id}] ${text.length > characters ? `${text.slice(0, characters)}…` : text}`).join('\n');
}

function assembleBookDraft(run: BookRun, ids: number[], figureFile?: string) {
  const { blocks, figures } = chapterBlocks(run.before);
  for (const edit of run.outputs.polish ?? []) if (ids.includes(edit.id)) blocks[edit.id] = edit.text;
  const figure = figureFile ? run.outputs.figure : undefined;
  if (figure) {
    const original = figures.get(figure.target);
    const image = original ? original.replace(/\]\([^\r\n)]+\)\s*$/, `](./${figureFile})`) :
      `![${figure.title.replace(/[\[\]]/g, '')}](./${figureFile})`;
    blocks[figure.target] = original ? image : `${blocks[figure.target]}\n\n${image}`;
  }
  return blocks.join('') + '\n';
}

export function chapterNumber(token: string) {
  if (/^\d+$/.test(token)) return Number(token);
  const digits = '零一二三四五六七八九';
  const [tens, ones] = token.split('十');
  return ones === undefined ? digits.indexOf(tens) :
    (tens ? digits.indexOf(tens) : 1) * 10 + (ones ? digits.indexOf(ones) : 0);
}

function topicChapter(chapters: ReturnType<typeof bookChapters>, text: string) {
  const named = chapters.filter(chapter => text.includes(chapter.title));
  if (named.length === 1) return named[0];
  const terms = new Set<string>();
  for (const part of text.match(/[\p{Script=Han}]{3,}/gu) ?? []) {
    for (let index = 0; index < part.length - 2; index++) {
      for (let size = 3; size <= 7 && index + size <= part.length; size++) terms.add(part.slice(index, index + size));
    }
  }
  const scores = chapters.map(chapter => ({ chapter, score: 0, scope: `${chapter.outlineSection}\n${chapter.draft}` }));
  for (const term of terms) {
    const matches = scores.filter(item => item.scope.includes(term));
    if (matches.length === 1) matches[0].score += term.length - 2;
  }
  scores.sort((a, b) => b.score - a.score);
  return scores[0]?.score >= 3 && scores[0].score - (scores[1]?.score ?? 0) >= 2 ? scores[0].chapter : undefined;
}

export function submitBookChat(session: DbSession, text: string, messageId: string,
  acknowledge: (reply: string) => void, options?: { chapterId: string; originalDivision: boolean }): boolean {
  if (session.kind !== 'group' || session.orchestration !== 'research') return false;
  const followUp = /^(?:补充|调整|修改)(?:本章)?要求[：:，,\s]/.test(text);
  const editorial = /^(?:请\s*)?(?:第|把|将|先|再|修改|重写|润色|补写|调整|推进)/.test(text) &&
    /讲透|讲清|写清|补写|重写|润色|改成|保留|章节|本章|第.{1,3}章/.test(text);
  if (!options && !editorial && !followUp) return false;
  const chapters = bookChapters(session).filter(chapter => chapter.draft.trim());
  if (!chapters.length) return false;
  const respond = (reply: string) => { acknowledge(reply); return true; };
  if (text.length > 3000) return respond('编辑意见最多 3000 字。请缩短后重新发送。');
  const live = chapters.find(chapter => active.has(runKey(session.id, chapter.id)));
  const explicit = /^(?:(?:请|先|再|把|将|修改|重写|润色|补写|调整|推进)\s*)*第\s*([\d零一二三四五六七八九十]{1,3})\s*章/.exec(text)?.[1];
  const previous = followUp && !live ? chapters.map(chapter => ({
    chapter, at: readRun(session.id, chapter.id)?.instructions?.at(-1)?.at,
  })).filter(item => item.at).sort((a, b) => b.at!.localeCompare(a.at!))[0]?.chapter : undefined;
  const chapter = options ? chapters.find(item => item.id === options.chapterId) :
    followUp ? live ?? previous : explicit ? chapters.find(item => Number(item.id.slice(2)) === chapterNumber(explicit)) :
    topicChapter(chapters, text) ?? live;
  if (!chapter) return respond('请在编辑意见里加上章号，例如「把第三章的例子讲清楚」。');
  if (live && live.id !== chapter.id) return respond(`正在推进《${live.title}》。本轮结束后可以发起《${chapter.title}》。`);
  const current = active.get(runKey(session.id, chapter.id));
  const saved = current ?? readRun(session.id, chapter.id);
  if (options && saved && pending(saved)) return respond('本章已有待答复的编辑决定，请在章节页处理后继续。');
  const continuing = current ?? (saved?.version === chapter.version && !finished(saved) ? saved : undefined);
  const original = options?.originalDivision && saved ? bookAgents(session, saved) : undefined;
  const { missingMembers } = original ?? bookAgents(session, continuing);
  if (missingMembers.length) return respond(`请先邀请 ${missingMembers.join('、')} 加入课题组，再推进书稿。`);
  const run = continuing ?? startBookRun(session, chapter, saved, original?.owners);
  const version = run.version.slice(0, 8);
  acknowledge(current
    ? `已把这条意见追加到《${chapter.title}》（稿件 ${version}）。在当前步骤结束后按新要求继续。`
    : `已绑定第 ${Number(chapter.id.slice(2))} 章《${chapter.title}》（稿件 ${version}），开始推进。可发「补充要求：…」调整，在「智能体协作 → 章节」查看和采纳改动。`);
  const instruction = { messageId, text, at: new Date().toISOString() };
  run.instructions = [...(run.instructions ?? []), instruction];
  if (options) run.figureDecisionsOnly = true;
  const decision = pending(run);
  if (decision) decision.answer = { text, at: instruction.at };
  if (current) writeRun(session.id, chapter.id, run);
  else void advance(session, chapter, run);
  return true;
}

export function assistantBookState(session: DbSession) {
  return state(session);
}

export function assistantBookResult(session: DbSession, chapterId: string, instructionId?: string) {
  const run = readRun(session.id, chapterId);
  if (!run || (instructionId && !run.instructions?.some(item => item.messageId === instructionId))) return;
  const decision = pending(run);
  return {
    running: active.has(runKey(session.id, chapterId)),
    decision,
    complete: finished(run) && !decision,
    changes: finished(run) && !decision ? bookChanges(run).changes : [],
  };
}

function bookChanges(run: BookRun): BookChanges {
  const { prose } = chapterBlocks(run.before);
  const approved = run.outputs.review?.accepted ?? [];
  const changes = (run.outputs.polish ?? []).filter(edit => approved.includes(edit.id))
    .map(edit => ({ id: edit.id, before: prose.get(edit.id)!, after: edit.text }));
  const figure = run.svg ? run.outputs.figure?.title : undefined;
  const revision = createHash('sha256').update(JSON.stringify([run.version, run.evidenceVersion, changes, run.svg])).digest('hex');
  return { revision, sourceVersion: run.version, changes, figure,
    adopted: run.adoption?.revision === revision ? { ids: run.adoption.ids, figure: run.adoption.figure } : undefined };
}

async function advance(session: DbSession, chapter: ReturnType<typeof bookChapters>[number], run: BookRun) {
  const key = runKey(session.id, chapter.id);
  active.set(key, run);
  const write = () => writeRun(session.id, chapter.id, run);
  const started = performance.now();
  const trial = run.trial;
  try {
    const owners = run.owners ??= bookAgents(session, run).owners;
    if (trial) {
      // A crashed process never recorded the end of its segment or the outstanding provider usage.
      if (trial.segmentActive) trial.interrupted = true;
      trial.segmentActive = true;
      chapter = { ...chapter, title: trial.title, style: trial.style, outlineSection: trial.outline };
    }
    write();
    const { blocks, prose, figures } = chapterBlocks(run.before);
    const sources = JSON.stringify(trial?.sources ?? chapterSources(session.cwd ?? '', run.before));
    async function stage<K extends BookStage>(name: K, agent: string, prompt: string,
      parse: (data: Record<string, unknown>, signal: AbortSignal) => Outputs[K] | Promise<Outputs[K]>, shortPrompt?: string) {
      if (run.outputs[name] !== undefined && run.stages[name]?.status === 'done') return run.outputs[name]!;
      const started = performance.now();
      const plans = shortPrompt ? [{ prompt, timeout: 75_000 }, { prompt: shortPrompt, timeout: 115_000 }] :
        [{ prompt, timeout: 240_000 }];
      const attempts: BookAttempt[] = [];
      for (const [index, plan] of plans.entries()) {
        const attemptStarted = performance.now();
        const id = randomUUID();
        const signal = AbortSignal.timeout(plan.timeout);
        const abort = () => registry.abort(agent, id);
        signal.addEventListener('abort', abort, { once: true });
        const attempt: BookAttempt = { kind: index === 0 ? 'initial' : 'short', status: 'running' };
        attempts.push(attempt);
        run.stages[name] = { status: 'running', attempts };
        write();
        try {
          const turn = createTurnRunner({ session: { id, cwd: session.cwd, group_memory: trial?.groupMemory }, cwd: session.cwd ?? undefined,
            reasoningEffort: 'medium', permissionMode: 'plan', signal, researchTrial: true, emitBlocks: () => {},
            allowedTools: name === 'zcode' ? [] : undefined, idleTimeoutMs: plan.timeout === 240_000 ? 230_000 : plan.timeout });
          const result = await turn.runAgent(agent, plan.prompt, 'research-review');
          attempt.tokens = result.tokens;
          if (signal.aborted) throw new Error('这一步超过运行时限。');
          if (result.status !== 'ok') throw new Error(result.error || '未收到有效的模型响应。');
          const output = await parse(readBookJson(result.text), signal);
          run.outputs[name] = output;
          attempt.status = 'done';
          attempt.elapsedMs = Math.round(performance.now() - attemptStarted);
          run.stages[name] = { status: 'done', elapsedMs: Math.round(performance.now() - started), tokens: result.tokens, attempts };
          write();
          return output;
        } catch (error) {
          attempt.status = 'failed';
          attempt.elapsedMs = Math.round(performance.now() - attemptStarted);
          attempt.error = errorText(error).slice(0, 600);
          if (index === plans.length - 1) {
            run.stages[name] = { status: 'failed', elapsedMs: Math.round(performance.now() - started), error: attempt.error, attempts };
            write();
            throw error;
          }
        } finally {
          signal.removeEventListener('abort', abort);
          if (trial) {
            if (typeof attempt.tokens === 'number' && Number.isSafeInteger(attempt.tokens) && attempt.tokens >= 0) {
              trial.tokens += attempt.tokens;
            } else trial.tokensComplete = false;
          }
        }
      }
      throw new Error('缺少章节运行步骤。');
    }

    const auditText = blocks.map((block, id) => prose.has(id) ? `[${id}] ${block}` : block).join('');
    const auditPrompt = `你是专业科技书《${chapter.title}》这一章的独立核查编辑。核查可复算数字、专业术语和适用条件、引注疑点。书稿中的方括号数字是段落编号。优先直接核对最影响结论的原始论文或机构文档，无法访问的来源注明。不用读其他章节。最多 6 条实质问题。
章节：
${auditText}
章内链接的项目资料：${sources}
格式 {"summary":"材料与关键结果","findings":[{"id":2,"finding":"具体问题","source":"网址或可复算依据","action":"建议"}]}。 ${jsonOnly}`;
    await Promise.allSettled([
      stage('gpt', owners.gpt, auditPrompt, data => bookAudit(data, prose)),
      stage('zcode', owners.zcode, `你是科技书的独立核查编辑。独立复算下列段落的数字，检查成立条件。只用输入材料，不调用工具。最终只给 JSON，summary 写复算结果，findings 最多两项，每项用输入行的方括号数字作为 id，附 finding、source 和 action。没有疑点则给空列表。
${auditSample(prose, 6, 420)}`, data => bookAudit(data, prose), `科技书独立核查编辑：只用给定段落，复算最重要的一条数值关系，在 summary 写算式、结果和必要的成立条件。直接输出 {"summary":"复算结果","findings":[]}。不要查资料或调用工具。250 字以内。
${auditSample(prose, 3, 230)}`),
    ]);
    if (!run.outputs.gpt) return;

    const evidence = owners.gpt === 'codex' && owners.zcode === 'zcode'
      ? JSON.stringify({ GPT: run.outputs.gpt, 'Z Code': run.outputs.zcode })
      : JSON.stringify({ primary: { agent: owners.gpt, audit: run.outputs.gpt }, independent: { agent: owners.zcode, audit: run.outputs.zcode } });
    let redrawn = !!run.figureFeedback;
    for (;;) {
      const instructionCount = run.instructions?.length ?? 0;
      const instructions = JSON.stringify(run.instructions?.map(item => item.text) ?? []);
      const evidenceVersion = createHash('sha256').update(evidence).update(instructionCount ? instructions : '').digest('hex');
      if (run.evidenceVersion !== evidenceVersion) {
        for (const key of ['polish', 'figure', 'review'] as const) {
          delete run.stages[key];
          delete run.outputs[key];
        }
        delete run.outputs.layout;
        delete run.stages.layout;
        delete run.outputs.imageSearch;
        delete run.stages.imageSearch;
        run.evidenceVersion = evidenceVersion;
        run.figureFeedback = undefined;
        redrawn = false;
        run.after = undefined;
        run.svg = undefined;
      }
      const style = chapter.style.slice(0, 4500);
      if (owners.imageSearch) {
        await stage('imageSearch', owners.imageSearch, `你是本章的图源检索员。主机将用你的关键词检索 Wikimedia Commons 文件目录，取回原图和来源页。
依据章节与作者意见，用少量公开主题词描述最需要配图的对象和关系。不要把书稿原文、姓名或内部项目标识作为检索词。返回 {"query":"检索词"}。
章名：${chapter.title}
章节摘要材料：${chapter.outlineSection.slice(0, 1600)}
作者要求：${instructions}`, searchBookImages);
      }
      const replaceableFigures = new Map([...figures].filter(([, image]) => /\.svg\)\s*$/i.test(image) && !/\/photos\//i.test(image)));
      const preserveImagery = replaceableFigures.size !== figures.size;
      const figureTargets = !preserveImagery && replaceableFigures.size ? replaceableFigures : prose;
      const editsAndFigure = await Promise.allSettled([
        stage('polish', owners.polish, `你负责专业中文图文书《${chapter.title}》的语言编辑。按书的体例和 easyunslop：保留作者声音、证据和专业深度，清理套话和防御性写法，用具体对象和动作改善段落承接。保留术语、数字、条件、引用与 Markdown 标记。作者给出具体要求时，修改与该要求有关的段落。两份核查中有明确依据的事实修正可做最小改动，存疑处沿用原文。只列改动过的段落，最多 12 段。禁止新加段落和练习。每段返 id 及完整替换正文。
体例：${style}
作者本轮编辑要求（追加意见优先）：${instructions}
核查：${evidence}
章内链接的项目资料：${sources}
待编辑段落：${entries(prose)}
格式 {"edits":[{"id":2,"text":"完整替换段落"}]}。 ${jsonOnly}`, data => {
          const edits = bookEdits(data, prose);
          if (!run.instructions?.some(item => /保留.{0,20}(?:查询|真实|原始|实测).{0,5}参数|(?:查询|真实|原始|实测).{0,5}参数.{0,8}保留/.test(item.text))) return edits;
          const literals = (text: string): string[] => text.match(/\b(?:\d{4}-\d{2}-\d{2}|[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+)\b/g) ?? [];
          return edits.filter(edit => literals(prose.get(edit.id)!).every(value => literals(edit.text).includes(value)));
        }),
        stage('figure', owners.figure, `你负责科技图书配图。从章内已给定的数据和机制出发设计一张能印刷的白底中文技术流程图。每行 2 至 4 步，1 至 3 行，步骤标题最多 15 字，说明最多 26 字。保留算例数值，不自造数据。${preserveImagery
          ? '本章已有原始图像。所有原图及署名完整保留。选最贴近原始图像的一个技术段落，在该段后另作过程示意图，优先解释正文里有实测参数的操作。说明所用数据的适用范围。如果文件只适合演示，流程就结束于可用该文件验证的最后一步。'
          : '选一个允许更换的示意图或正文段落。更换已有图时须能沿用图注。'}
可选图位：${entries(figureTargets)}
可查阅的外部图源索引（图源页和署名供核对，原创示意图只使用章内已确认的数据和机制）：${JSON.stringify(run.outputs.imageSearch?.images ?? [])}
章节：${run.before}
核查：${evidence}
作者本轮编辑要求（追加意见优先）：${instructions}
章内链接的项目资料：${sources}
上一轮图件复核意见（重做图件时落实其中关于图件的意见）：${run.figureFeedback ?? '无'}
格式 {"target":数字编号,"title":"图题","rows":[{"heading":"路径或组名","steps":[{"title":"步骤","detail":"说明"}]}]}。 ${jsonOnly}`, data => bookFigure(data, figureTargets)),
      ]);
      if (instructionCount !== (run.instructions?.length ?? 0)) continue;
      if (editsAndFigure.some(result => result.status === 'rejected')) return;

      const edits = run.outputs.polish!;
      const figure = run.outputs.figure!;
      const decisionAnswers = run.decisions.filter(decision => decision.answer).map(({ question, answer }) => ({ question, answer: answer!.text }));
      const review = await stage('review', owners.review, `你是科技书末轮核查编辑。只看改动段和新图，复核可能变化的原意、数值、方向、条件、术语、来源、图意。依据充分的事实修正可接受；证据不充分的改动就保留原段，图不符合原文时拒绝。有明确的局部编辑要求时只接受范围内的改动。其余表达更自然且原意不变的改动直接接受。仅当有两种都合理但会改变作者取舍的写法、观点、章节边界，且原文和已给决定不足以选定时，才给 decision，根据实际编号写一句短问题、缘由、2 至 3 个明确选项；普通错误、风格和工具故障都不是作者决定。已有决定要落实，只可批准符合决定的稿件，不重复问。
改动对照：${JSON.stringify(edits.map(edit => ({ id: edit.id, before: prose.get(edit.id), after: edit.text })))}
新图：${JSON.stringify(figure)}
图位与紧邻正文：${JSON.stringify(blocks.slice(Math.max(0, figure.target - 4), figure.target + 6))}
两份核查：${evidence}
作者本轮编辑要求（追加意见优先）：${instructions}
章内链接的项目资料：${sources}
作者已答复：${JSON.stringify(decisionAnswers)}
${run.figureDecisionsOnly ? '仅在两个符合证据的配图方案确实需要作者选图时，提交 decision，id 写图位，question 明示需要选择的两种图。其他问题按证据处理，原段可以保留。' : ''}
格式 {"accepted":[通过的编号],"figureAccepted":true,"summary":"具体复核结果","decision":null}。必要时 decision 为 {"id":数字编号,"question":"…","reason":"…","options":["…","…"]}。 ${jsonOnly}`, data => {
          const result = bookReview(data, edits, figure);
          if (run.figureDecisionsOnly && result.decision &&
            (data.decision && (data.decision as { id?: number }).id !== figure.target ||
              !/图/.test(result.decision.question))) delete result.decision;
          return result;
        })
        .catch(error => {
          if (instructionCount === (run.instructions?.length ?? 0)) throw error;
          return undefined;
        });
      if (!review || instructionCount !== (run.instructions?.length ?? 0)) continue;
      if (review.decision) {
        if (run.outputs.zcode) {
          run.decisions.push({ ...review.decision, id: randomUUID(), through: 0, requestedAt: new Date().toISOString() });
        }
      } else {
        if (review.figureAccepted) {
          run.svg = renderBookFigure(figure);
        } else {
          run.figureFeedback = review.summary;
          run.stages.figure = { ...run.stages.figure, status: 'failed', error: '图件未通过复核。' };
          delete run.outputs.figure;
          delete run.outputs.review;
        }
        run.after = assembleBookDraft(run, review.accepted, review.figureAccepted ? 'figure.svg' : undefined);
        if (owners.layout && review.figureAccepted) {
          const manuscript = run.after;
          const parsed = chapterBlocks(manuscript);
          const marked = parsed.blocks.map((block, id) => parsed.prose.has(id) ? `[${id}] ${block}` : block).join('');
          await stage('layout', owners.layout, `你负责本章的 Markdown 排版。参考体例和段落内容，在有必要分节的正文段落前加二、三级小标题。沿用现有结构时可返回空数组。
章名：${chapter.title}
体例：${style}
作者要求：${instructions}
已复核稿（可加标题的段落前标有编号）：${marked}
格式 {"headings":[{"before":2,"title":"分节标题","level":2}]}。 ${jsonOnly}`, data => layoutBookDraft(data, manuscript))
            .catch(error => { if (instructionCount === (run.instructions?.length ?? 0)) throw error; });
          if (instructionCount !== (run.instructions?.length ?? 0)) continue;
        }
      }
      write();
      if (!review.decision && !review.figureAccepted && !redrawn) {
        redrawn = true;
        continue;
      }
      break;
    }
  } catch (error) {
    // Stage errors are already recorded with their owner and duration.
    console.error('[research-book]', session.id, chapter.id, errorText(error));
  } finally {
    active.delete(key);
    if (trial) {
      trial.elapsedMs += Math.round(performance.now() - started);
      trial.segmentActive = false;
      db.exec('SAVEPOINT finish_book_segment');
      try {
        write();
        archiveCompleted(session.id, chapter.id, run);
        db.exec('RELEASE finish_book_segment');
      } catch (error) {
        db.exec('ROLLBACK TO finish_book_segment; RELEASE finish_book_segment');
        console.error('[research-book] 保存章节指标失败', errorText(error));
      }
    }
  }
}

export function bookAttention(): ResearchAttentionItem[] {
  const rows = db.prepare(`SELECT s.id AS sessionId, s.title AS sessionTitle, r.chapter_id AS chapterId, d.value AS decision
    FROM research_book_runs r JOIN sessions s ON s.id = r.session_id JOIN json_each(r.data, '$.decisions') d
    WHERE s.orchestration = 'research' AND s.archived_at IS NULL`).all() as
    Array<{ sessionId: string; sessionTitle: string; chapterId: string; decision: string }>;
  return rows.map(({ chapterId, decision, ...item }) =>
    ({ ...item, taskId: chapterId, chapterId, decision: JSON.parse(decision) as ResearchDecision }));
}

export function registerResearchBookRoutes(app: Express) {
  const base = '/api/research/:sessionId/book';
  app.get(base, (req, res) => res.json(state(getSession(req.params.sessionId)!)));
  app.post(`${base}/:chapterId/advance`, (req, res) => {
    const session = getSession(req.params.sessionId)!;
    const chapter = bookChapters(session).find(item => item.id === req.params.chapterId);
    if (!chapter?.draft.trim()) return res.status(404).json({ error: '请先在项目 drafts 目录准备本章稿件。' });
    if (runningInSession(session.id)) return res.status(409).json({ error: '课题组正在推进章节。' });
    const previous = readRun(session.id, chapter.id);
    if (previous && (pending(previous) || (previous.version === chapter.version && finished(previous)))) {
      return res.status(409).json({ error: '本章已完成或已有待答复事项。' });
    }
    const continuing = previous?.version === chapter.version ? previous : undefined;
    const { missingMembers } = bookAgents(session, continuing);
    if (missingMembers.length) return res.status(409).json({ error: `请先邀请 ${missingMembers.join('、')} 加入课题组。` });
    const run = continuing ?? startBookRun(session, chapter, previous);
    void advance(session, chapter, run);
    res.status(202).json(state(session));
  });
  app.post(`${base}/:chapterId/decision/:decisionId`, (req, res) => {
    const session = getSession(req.params.sessionId)!;
    const chapter = bookChapters(session).find(item => item.id === req.params.chapterId);
    const run = chapter && readRun(session.id, chapter.id);
    const decision = run && pending(run);
    const answer = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!answer || answer.length > 1000) return res.status(400).json({ error: '请填写答复，最多 1000 字。' });
    if (!chapter?.draft || !run || decision?.id !== req.params.decisionId || runningInSession(session.id)) {
      return res.status(409).json({ error: '这项决定已处理，或课题组正在推进章节。' });
    }
    const { owners, missingMembers } = bookAgents(session, run);
    if (missingMembers.length) return res.status(409).json({ error: `请先邀请 ${missingMembers.join('、')} 加入课题组再继续。` });
    decision.answer = { text: answer, at: new Date().toISOString() };
    delete run.outputs.review;
    void advance(session, chapter, run.trial || run.version === chapter.version ? run :
      { version: chapter.version, before: chapter.draft, owners, stages: {}, outputs: {}, decisions: run.decisions, adoption: run.adoption });
    res.status(202).json(state(session));
  });
  app.get(`${base}/:chapterId/changes`, (req, res) => {
    const { sessionId, chapterId } = req.params;
    const run = readRun(sessionId, chapterId);
    if (!run || !finished(run) || pending(run) || active.has(runKey(sessionId, chapterId))) return res.sendStatus(404);
    res.json(bookChanges(run));
  });
  app.post(`${base}/:chapterId/adoption`, (req, res) => {
    const { sessionId, chapterId } = req.params;
    const run = readRun(sessionId, chapterId);
    const chapter = bookChapters(getSession(sessionId)!).find(item => item.id === chapterId);
    if (!run || !finished(run) || pending(run) || active.has(runKey(sessionId, chapterId)) || run.version !== chapter?.version) {
      return res.status(409).json({ error: '稿件或任务已更新，请打开当前版本再采纳。' });
    }
    const changes = bookChanges(run);
    const { revision, ids, figure } = req.body ?? {};
    if (revision !== changes.revision) return res.status(409).json({ error: '候选稿已更新，请刷新对照。' });
    if (!Array.isArray(ids) || ids.length > changes.changes.length || new Set(ids).size !== ids.length ||
        ids.some(id => !changes.changes.some(change => change.id === id)) || typeof figure !== 'boolean' || (figure && !changes.figure)) {
      return res.status(400).json({ error: '请选择本轮可采纳的改动。' });
    }
    run.adoption = { revision, ids, figure, markdown: assembleBookDraft(run, ids, figure ? 'adopted-figure.svg' : undefined),
      svg: figure ? run.svg : undefined };
    writeRun(sessionId, chapterId, run);
    res.json(bookChanges(run));
  });
  app.get(`${base}/:chapterId/artifact/:artifact`, (req, res) => {
    const run = readRun(req.params.sessionId, req.params.chapterId);
    if (!run) return res.sendStatus(404);
    const artifact = req.params.artifact as BookArtifact;
    const content = artifact === 'before' ? run.before : artifact === 'after' ? run.after : artifact === 'figure' ? run.svg :
      artifact === 'layout' ? run.outputs.layout : artifact === 'image-sources' && run.outputs.imageSearch ? renderBookImages(run.outputs.imageSearch) :
      artifact === 'adopted' ? run.adoption?.markdown : artifact === 'adopted-figure' ? run.adoption?.svg : artifact === 'record' ?
        JSON.stringify({ version: run.version, owners: run.owners, instructions: run.instructions, stages: run.stages, outputs: run.outputs,
          decisions: run.decisions, adopted: run.adoption && { ids: run.adoption.ids, figure: run.adoption.figure } }, null, 2) : undefined;
    if (content === undefined) return res.sendStatus(404);
    const name = artifact === 'figure' || artifact === 'adopted-figure' ? `${artifact}.svg` :
      artifact === 'record' ? 'record.json' : `${req.params.chapterId}-${artifact}.md`;
    res.attachment(name).send(content);
  });
}
