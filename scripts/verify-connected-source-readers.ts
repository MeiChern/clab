import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readConnectedSource } from '../server/knowledge/source-readers.js';

const tmpRoot = path.resolve('.tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const root = fs.mkdtempSync(path.join(tmpRoot, 'connected-source-readers-'));
function database(name: string, sql: string) {
  const file = path.join(root, name);
  const db = new DatabaseSync(file);
  try { db.exec(sql); } finally { db.close(); }
  return file;
}
async function read(kind: string, file: string, warnings: string[] = []) {
  const result = [];
  for await (const doc of readConnectedSource({ kind, path: file, id: kind, label: kind }, undefined, s => warnings.push(s))) result.push(doc);
  assert.equal(new Set(result.map(d => d.id)).size, result.length);
  return result;
}
try {
  const zotero = database('zotero.sqlite', `
    CREATE TABLE items(itemID INTEGER PRIMARY KEY,itemTypeID,libraryID,key);
    INSERT INTO items VALUES(1,1,2,'PAPER'),(2,2,2,'ATTACH'),(3,1,2,'TRASH'),(4,3,2,'NOTE'),(5,4,2,'MARK');
    CREATE TABLE groups(groupID,libraryID); INSERT INTO groups VALUES(42,2);
    CREATE TABLE itemTypes(itemTypeID,typeName); INSERT INTO itemTypes VALUES(1,'journalArticle'),(2,'attachment'),(3,'note'),(4,'annotation');
    CREATE TABLE fields(fieldID,fieldName); INSERT INTO fields VALUES(1,'title'),(2,'abstractNote');
    CREATE TABLE itemData(itemID,fieldID,valueID); INSERT INTO itemData VALUES(1,1,1),(1,2,2),(3,1,3);
    CREATE TABLE itemDataValues(valueID,value); INSERT INTO itemDataValues VALUES(1,'Study'),(2,'Paper abstract'),(3,'Deleted item');
    CREATE TABLE itemNotes(itemID,title,note,parentItemID); INSERT INTO itemNotes VALUES(4,'Note','<p>Note text</p>',1);
    CREATE TABLE itemAttachments(itemID,path,parentItemID); INSERT INTO itemAttachments VALUES(2,'storage:test.pdf',1);
    CREATE TABLE itemAnnotations(itemID,text,comment,pageLabel,parentItemID); INSERT INTO itemAnnotations VALUES(5,'Highlight','Comment','iv',2);
    CREATE TABLE deletedItems(itemID); INSERT INTO deletedItems VALUES(3);`);
  fs.mkdirSync(path.join(root,'storage','ATTACH'), { recursive: true });
  fs.writeFileSync(path.join(root,'storage','ATTACH','.zotero-ft-cache'),'needle'.repeat(1700));
  const z = await read('zotero',zotero);
  assert(z.some(row => row.title === 'Study' && row.text.includes('Paper abstract') && row.locator === 'zotero://select/groups/42/items/PAPER'));
  assert(z.some(row => row.text === 'Note text'));
  assert(z.some(row => row.text.includes('Highlight') && row.locator.includes('annotation=MARK')));
  assert(z.some(row => row.id.endsWith(':fulltext:2')));
  assert(!z.some(row => row.title.includes('Deleted')));

  const notion = database('notion.db', `CREATE TABLE block(id,meta_user_id,type,properties,parent_table,parent_id,alive,meta_role);
    INSERT INTO block VALUES ('p','a','page','{"title":[["Visible page"]]}','space','s',1,'editor'),
       ('b','a','text','{"title":[["Visible text"]]}','block','p',1,'reader'),
       ('p','b','page','{"title":[["Revoked page"]]}','space','s',1,'none'),
       ('b','b','text','{"title":[["Revoked child"]]}','block','p',1,'reader'),
       ('t','a','page','{"title":[["Trashed"]]}','space','s',0,'editor'),
       ('s','a','text','{"title":[["Nested under trashed"]]}','block','t',1,'editor');`);
  const n = await read('notion',notion);
  assert.equal(n.length,2);
  assert(n.some(r => r.title === 'Visible page' && r.text === 'Visible text' && r.locator.endsWith('/p#b')));

  for (const [kind,table] of [['endnote','refs'],['mendeley','Documents'],['citavi','Reference']]) {
    const file = database(kind+'.sqlite', `CREATE TABLE "${table}"(id,title,abstract,doi,inTrash);
      INSERT INTO "${table}" VALUES('1','Library title','Original abstract','10.1234/ref',0),('2','Removed','Removed','','true');` +
      (kind === 'citavi' ? 'CREATE TABLE KnowledgeItem(id,ReferenceID,CoreStatement); INSERT INTO KnowledgeItem VALUES(4,\'1\',\'Key idea\');' : '') +
      (kind === 'mendeley' ? `CREATE TABLE FileNotes(documentId,uuid,page,note); INSERT INTO FileNotes VALUES('1','note1',7,'Paper annotation');
          CREATE TABLE DocumentFiles(documentId, hash); INSERT INTO DocumentFiles VALUES('1','h');
          CREATE TABLE Files(hash,localUrl); INSERT INTO Files VALUES('h','paper.txt');` : ''));
    if (kind === 'mendeley') fs.writeFileSync(path.join(root,'paper.txt'),'Attachment evidence');
    const docs = await read(kind,file);
    assert.equal(docs[0].title,'Library title');
    assert(docs[0].text.includes('Original abstract') && docs[0].locator.includes('10.1234/ref'));
    assert(!docs.some(row => row.title === 'Removed'));
    if (kind === 'citavi') assert(docs.some(row => row.text === 'Key idea'));
    if (kind === 'mendeley') {
      assert(docs.some(row => row.text === 'Paper annotation' && row.locator.endsWith('页 7')));
      assert(docs.some(row => row.text === 'Attachment evidence'));
    }
  }
  const vault = path.join(root,'vault');
  const external = path.join(root,'outside');
  fs.mkdirSync(vault); fs.mkdirSync(external);
  fs.writeFileSync(path.join(vault,'note.md'),'# Heading\n\nLocal note.');
  fs.writeFileSync(path.join(external,'inaccessible.md'),'must stay outside');
  fs.symlinkSync(external,path.join(vault,'junction'),process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(vault,'classic.doc'),'legacy');
  assert((await read('obsidian',vault)).every(row => row.text.includes('Heading') || row.text.includes('Local note')));
  const warnings: string[] = [];
  const files = await read('folder',vault,warnings);
  assert(files.some(row => row.text.includes('Local note')) && files.some(row => row.title === 'classic.doc'));
  assert(!files.some(row => row.text.includes('must stay outside')));
  assert(warnings.some(w => w.includes('文件名')));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readConnectedSource({kind:'folder',path:vault,label:'f',id:'f'},controller.signal).next());
  console.log('Connected sources: 7 native readers, Zotero evidence and trash, Notion permissions, paths and cancellation passed');
} finally {
  assert(path.dirname(root) === tmpRoot);
  fs.rmSync(root, { recursive: true, force: true });
}
