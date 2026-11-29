import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readPaperFile, readPaperSource, type PaperPassage } from '../server/knowledge/paper-sources.js';

// A tiny valid two-page document, independent of any system fonts, converter or test service.
function pdfFixture() {
  const stream = (text: string) => {
    const program = `BT /F1 12 Tf 70 100 Td (${text}) Tj ET`;
    return `<< /Length ${program.length} >>\nstream\n${program}\nendstream`;
  };
  const page = (contents: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 7 0 R >> >> /Contents ${contents} 0 R >>`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] >>',
    page(4), stream('First page field evidence.'), page(6), stream('Second page follow-up measurements.'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Title (Field Notes) >>'];
  let result = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const [i, obj] of objects.entries()) { offsets.push(result.length); result += `${i + 1} 0 obj\n${obj}\nendobj\n`; }
  const xref = result.length;
  return result + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer << /Size ${objects.length + 1} /Root 1 0 R /Info 8 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

async function collect(source: AsyncIterable<PaperPassage>) {
  const rows: PaperPassage[] = [];
  for await (const row of source) rows.push(row);
  return rows;
}

const root = await mkdtemp(path.join(os.tmpdir(), 'clab-paper-ingest-'));
try {
  const docs = path.join(root, 'papers');
  await mkdir(docs);
  const pdf = path.join(docs, 'two-pages.pdf');
  const html = path.join(docs, 'article.html');
  const md = path.join(docs, 'study.md');
  await writeFile(pdf, pdfFixture());
  await writeFile(html, '<title>Tab title</title><meta name="citation_title" content="生态实验"><article><h1>实验</h1><p id="p2">叶面积 &amp; 温度<em>同时</em>测量。</p><script>should_be_absent()</script></article>');
  await writeFile(md, '# 论文标题\n\n## 结果\n研究样本。\n\n' + '树木温度下降。'.repeat(260));
  await writeFile(path.join(docs, 'bad.pdf'), 'bad PDF');
  const pdfRows = await collect(readPaperFile(pdf));
  assert.equal(pdfRows.length, 2);
  assert.equal(pdfRows[0]!.title, 'Field Notes');
  assert.match(pdfRows[1]!.text, /Second page follow-up/);
  assert.match(pdfRows[1]!.locator, /第 2 页/);
  assert.deepEqual(pdfRows, await collect(readPaperFile(pdf)));

  const warnings: string[] = [];
  const raw = { kind: 'papers', path: docs, id: 'raw', label: '研究资料' };
  const mixed = await collect(readPaperSource(raw, undefined, warning => warnings.push(warning)));
  assert.ok(warnings.some(message => message.includes('bad.pdf')));
  assert.ok(mixed.some(row => row.title === '生态实验' && row.locator.includes('#p2') && row.text === '叶面积 & 温度同时测量。'));
  assert.ok(mixed.every(row => !row.text.includes('should_be_absent') && row.text.length <= 1000));
  assert.ok(mixed.some(row => row.title === '论文标题' && row.locator.includes('结果') && row.text.includes('研究样本')));
  assert.equal(new Set(mixed.map(row => row.id)).size, mixed.length);
  const failed = { ...raw, path: path.join(docs, 'bad.pdf') };
  await assert.rejects(collect(readPaperSource(failed)), /bad\.pdf/);
  const control = new AbortController();
  const cancelled = readPaperFile(pdf, control.signal);
  await cancelled.next(); control.abort();
  await assert.rejects(cancelled.next(), error => (error as Error).name === 'AbortError');

  const old = path.join(root, 'legacy');
  const libraries = path.join(old, 'evidence.libraries');
  await mkdir(libraries, { recursive: true });
  const workspace = new DatabaseSync(path.join(old, 'workspace.sqlite'));
  workspace.exec("CREATE TABLE notebooks(notebook_id TEXT); INSERT INTO notebooks VALUES ('registered'), ('placeholder')");
  workspace.close();
  const placeholder = path.join(libraries, 'placeholder.sqlite');
  const annotated = path.join(old, 'registered.evidence.html');
  await writeFile(placeholder, '');
  await writeFile(annotated, '<article><p>Other evidence</p><p><span id="p1">registered</span><script>hidden text</script></p></article>');
  for (const name of ['registered', 'orphan']) {
    const db = new DatabaseSync(path.join(libraries, name + '.sqlite'));
    db.exec(`CREATE TABLE source_documents(doc_id TEXT PRIMARY KEY,title TEXT,source_url TEXT,doi TEXT);
      CREATE TABLE evidence_spans(evidence_id TEXT, doc_id TEXT, html_anchor TEXT, section TEXT, text TEXT, sentence_index INTEGER, evidence_html_path TEXT)`);
    db.prepare('INSERT INTO source_documents VALUES(?,?,?,?)').run('d', 'Long archive title', 'old.pdf', '');
    db.prepare('INSERT INTO evidence_spans VALUES(?,?,?,?,?,?,?)').run('s1', 'd', 'p1', '结果', name, 1, annotated);
    db.close();
  }
  const archiveWarnings: string[] = [];
  const archived = await collect(readPaperSource({ ...raw, kind: 'paper-archive', path: old }, undefined, warning => archiveWarnings.push(warning)));
  assert.equal(archiveWarnings.length, 0);
  await assert.rejects(collect(readPaperSource({ ...raw, kind: 'paper-archive', path: placeholder })));
  assert.equal(archived.length, 1);
  assert.equal(archived[0]!.text, 'registered');
  assert.equal(archived[0]!.title, 'Long archive title');
  assert.match(archived[0]!.locator, /old\.pdf.*#p1.*结果.*句 1/);
  process.env.CLAB_DATA_DIR = path.join(root, 'chat');
  process.env.CLAB_KNOWLEDGE_DIR = path.join(root, 'index');
  const chat = await import('../server/db.js');
  try {
    const { addKnowledgeSource, indexKnowledgeSource, removeKnowledgeSource } = await import('../server/knowledge/source-index.js');
    const { searchNativeSources } = await import('../server/knowledge/native-sources.js');
    const { nativeCitationOf } = await import('../server/knowledge/request-context.js');
    const { openCitationPdf, openKnowledgeOriginal } = await import('../server/knowledge/citation-file.js');
    const source = addKnowledgeSource('papers', docs, '研究资料');
    await indexKnowledgeSource(source.id);
    const { hits } = await searchNativeSources({ query:'follow-up', sourceIds:[source.id] });
    assert.equal(hits.length, 1);
    const ref = nativeCitationOf(hits[0]!);
    const searchPdf = await openKnowledgeOriginal(ref);
    assert.equal(searchPdf.kind, 'pdf');
    if (searchPdf.kind === 'pdf') {
      try { assert.equal(searchPdf.page, 2); } finally { await searchPdf.handle.close(); }
    }
    const archive = addKnowledgeSource('paper-archive', old);
    await indexKnowledgeSource(archive.id);
    const archiveHits = await searchNativeSources({ query:'registered', sourceIds:[archive.id] });
    const archiveRef = nativeCitationOf(archiveHits.hits[0]!);
    assert.deepEqual(await openKnowledgeOriginal(archiveRef), { kind:'html', text:'registered' });
    await rm(annotated);
    assert.deepEqual(await openKnowledgeOriginal(archiveRef), { kind:'indexed', text:'registered' });
    const registered = new DatabaseSync(path.join(libraries,'registered.sqlite'));
    registered.exec("UPDATE evidence_spans SET text='changed evidence' WHERE evidence_id='s1'");
    registered.close();
    await indexKnowledgeSource(archive.id);
    await assert.rejects(openKnowledgeOriginal(archiveRef));
    const at = new Date().toISOString();
    chat.createSession({ id:'s', title:'s', model:'test', agent_id:'claude', sdk_session_id:null,
      kind:'direct', agent_ids:null, orchestration:null, cwd:null, reasoning_effort:null, scenario_id:null,
      system_prompt:null, permission_mode:null, project_id:null, created_at:at, updated_at:at });
    function save(id:string, r:typeof ref, role:'user'|'assistant'='assistant') {
      chat.createMessage({ id, session_id:'s', role, content:'Evidence', model:'test', tool_calls:null,
        blocks:null, created_at:at, kb_refs:JSON.stringify([r]) });
    }
    save('answer', ref);
    save('legacy', {...ref, sourceId:undefined});
    save('user', ref, 'user');
    for (const id of ['answer','legacy']) {
      const { page, handle } = await openCitationPdf('s',id,ref.citationId);
      try { assert.equal(page,2); assert.equal(await handle.readFile('utf8'),pdfFixture()); }
      finally { await handle.close(); }
    }
    await assert.rejects(openCitationPdf('wrong','answer',ref.citationId));
    await assert.rejects(openCitationPdf('s','user',ref.citationId));
    await assert.rejects(openCitationPdf('s','answer','unknown'));
    const zotero = path.join(root,'zotero');
    const storage = path.join(zotero,'storage','ATTACH');
    await mkdir(storage,{recursive:true});
    await writeFile(path.join(storage,'paper.pdf'),pdfFixture());
    await writeFile(path.join(storage,'.zotero-ft-cache'),'unpaginated text cache');
    const zdb = new DatabaseSync(path.join(zotero,'zotero.sqlite'));
    zdb.exec(`CREATE TABLE items(itemID INTEGER PRIMARY KEY,itemTypeID,libraryID INTEGER,key);
      INSERT INTO items VALUES(1,1,2,'PAPER'),(2,2,2,'ATTACH'),(3,3,2,'MARK');
      CREATE TABLE groups(groupID INTEGER,libraryID INTEGER); INSERT INTO groups VALUES(42,2);
      CREATE TABLE itemTypes(itemTypeID,typeName); INSERT INTO itemTypes VALUES(1,'journalArticle'),(2,'attachment'),(3,'annotation');
      CREATE TABLE fields(fieldID,fieldName); CREATE TABLE itemData(itemID,fieldID,valueID);
      CREATE TABLE itemDataValues(valueID,value);
      CREATE TABLE itemAttachments(itemID,path,parentItemID); INSERT INTO itemAttachments VALUES(2,'storage:paper.pdf',1);
      CREATE TABLE itemAnnotations(itemID,text,comment,pageLabel,parentItemID,position);
      INSERT INTO itemAnnotations VALUES(3,'Marked passage',NULL,'iv',2,'{"pageIndex":1}');`);
    zdb.close();
    const library = addKnowledgeSource('zotero',zotero);
    await indexKnowledgeSource(library.id);
    for (const query of ['Marked passage','follow-up']) {
      const found = await searchNativeSources({ query, sourceIds:[library.id] });
      const hit = nativeCitationOf(found.hits[0]!);
      if (query === 'Marked passage') assert.match(hit.locator!,/页 iv/);
      else assert.match(hit.locator!,/第 2 页/);
      save(query,hit);
      const opened = await openCitationPdf('s',query,hit.citationId);
      try { assert.equal(opened.page,2); assert.equal(await opened.handle.readFile('utf8'),pdfFixture()); }
      finally { await opened.handle.close(); }
    }
    const oldZotero = path.join(root, 'old-zotero');
    await symlink(zotero, oldZotero, process.platform === 'win32' ? 'junction' : 'dir');
    const archivePdf = new DatabaseSync(path.join(libraries,'registered.sqlite'));
    archivePdf.exec("ALTER TABLE evidence_spans ADD COLUMN source_locator TEXT DEFAULT ''");
    archivePdf.prepare('INSERT INTO source_documents VALUES(?,?,?,?)')
      .run('archived-pdf', 'Field Notes', path.join(oldZotero,'storage','ATTACH','paper.pdf'), '');
    archivePdf.prepare('INSERT INTO evidence_spans VALUES(?,?,?,?,?,?,?,?)')
      .run('archive-page-2', 'archived-pdf', 'md-block-0003-s0002', 'Results', 'Second page follow-up measurements.', 18, '', 'page:2');
    archivePdf.close();
    await indexKnowledgeSource(archive.id);
    const viaArchive = await searchNativeSources({ query:'follow-up', sourceIds:[archive.id] });
    const viaArchiveRef = nativeCitationOf(viaArchive.hits[0]!);
    const viaArchivePdf = await openKnowledgeOriginal(viaArchiveRef);
    assert.equal(viaArchivePdf.kind, 'pdf');
    if (viaArchivePdf.kind === 'pdf') {
      try { assert.equal(viaArchivePdf.page,2); assert.equal(await viaArchivePdf.handle.readFile('utf8'),pdfFixture()); }
      finally { await viaArchivePdf.handle.close(); }
    }
    const libraryFile = path.join(docs,'mendeley.sqlite');
    const mdb = new DatabaseSync(libraryFile);
    mdb.exec(`CREATE TABLE Documents(id,title); INSERT INTO Documents VALUES('d','Field Notes');
      CREATE TABLE DocumentFiles(documentId,hash); INSERT INTO DocumentFiles VALUES('d','h');
      CREATE TABLE Files(hash,localUrl); INSERT INTO Files VALUES('h','two-pages.pdf');`);
    mdb.close();
    const mendeley = addKnowledgeSource('mendeley', libraryFile);
    await indexKnowledgeSource(mendeley.id);
    const attached = await searchNativeSources({ query:'follow-up', sourceIds:[mendeley.id] });
    const attachment = nativeCitationOf(attached.hits[0]!);
    save('attachment',attachment);
    const openedAttachment = await openCitationPdf('s','attachment',attachment.citationId);
    try { assert.equal(openedAttachment.page,2); } finally { await openedAttachment.handle.close(); }
    await writeFile(path.join(docs,'unrelated.pdf'),pdfFixture());
    save('unrelated',{...attachment, locator:path.join(docs,'unrelated.pdf')+' · 第 2 页'});
    await assert.rejects(openCitationPdf('s','unrelated',attachment.citationId));
    const other = path.join(root, 'other');
    await mkdir(other);
    await writeFile(path.join(other,'outside.pdf'), pdfFixture());
    const linked = path.join(docs,'linked');
    await symlink(other, linked, process.platform === 'win32' ? 'junction' : 'dir');
    for (const [i, loc] of [path.join(other,'outside.pdf'),path.join(linked,'outside.pdf')].entries()) {
      save('outside'+i, {...ref, locator:loc+' · 第 1 页'});
      await assert.rejects(openCitationPdf('s','outside'+i,ref.citationId));
    }
    removeKnowledgeSource(source.id);
    await indexKnowledgeSource(addKnowledgeSource('papers',pdf,source.label).id);
    for (const id of ['answer','legacy']) await assert.rejects(openCitationPdf('s',id,ref.citationId));
    assert.match(chat.getMessage('answer')!.kb_refs!, /follow-up/);
    console.log('通过：保存引用的原页、旧引用、会话与角色校验、目录及链接边界、解绑与重绑。');
  } finally { chat.default.close(); }
  console.log('通过：本地 PDF 分页、HTML 段落锚点、中文 Markdown、损坏文件隔离、稳定引用、取消与已注册论文证据迁移。');
} finally {
  await rm(root, { recursive: true, force: true });
}
