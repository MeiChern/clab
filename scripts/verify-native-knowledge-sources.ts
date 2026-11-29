import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const fixture = mkdtempSync(path.join(tmpdir(), 'clab-owned-knowledge-'));
process.env.CLAB_DATA_DIR = path.join(fixture,'profile');
process.env.CLAB_KNOWLEDGE_DIR = path.join(fixture,'index');
process.env.CLAB_ONEFIND_HOME = process.env.CLAB_SCANSCI_EVIDENCE_PATH = path.join(fixture,'absent-old-app');
const { addKnowledgeSource, indexKnowledgeSource, listKnowledgeSources, removeKnowledgeSource } =
  await import('../server/knowledge/source-index.js');
const { searchNativeSources } = await import('../server/knowledge/native-sources.js');

try {
  assert.deepEqual(await searchNativeSources({ query: '',sources:['materials'] }), { hits:[],warnings:[] });
  assert.equal(existsSync(process.env.CLAB_KNOWLEDGE_DIR), false);
  const notes = path.join(fixture,'notes');
  const papers = path.join(fixture,'papers');
  mkdirSync(notes); mkdirSync(papers);
  writeFileSync(path.join(notes,'plot-7.md'), '# Plot 7\nThe soil moisture probe was read at dawn.\n本周记录了土壤含水量。');
  writeFileSync(path.join(papers,'trial.txt'), 'A trial of soil moisture sensors. The paper describes a calibration experiment.');
  const note = addKnowledgeSource('obsidian',notes,'田间笔记');
  const paper = addKnowledgeSource('papers',papers,'试验论文');
  assert.equal(addKnowledgeSource('obsidian',notes).id,note.id);
  assert.equal((await searchNativeSources({ query:'moisture',sourceIds:[note.id] })).hits.length,0);
  const builds = await Promise.all([indexKnowledgeSource(note.id),indexKnowledgeSource(note.id),indexKnowledgeSource(paper.id)]);
  assert.ok(builds.every(s => s.documents > 0 && s.indexedAt && !s.indexing));
  assert.equal(builds[0].indexedAt,builds[1].indexedAt);
  const search = (query:string) => searchNativeSources({query,sourceIds:[note.id]});
  const zh = await search('土壤');
  assert.ok(zh.hits.some(h => h.snippet.includes('含水量') && h.sourceLabel === '田间笔记' && h.locator));
  const all = await searchNativeSources({ query:'soil moisture',sources:['materials','papers'] });
  assert.deepEqual(new Set(all.hits.map(h => h.sourceId)),new Set([note.id,paper.id]));
  const byLabel = (sourceLabel:string) => searchNativeSources({query:'soil moisture',sources:['materials','papers'],sourceLabel});
  assert.deepEqual(new Set((await byLabel('田间笔记')).hits.map(h => h.sourceId)),new Set([note.id]));
  assert.equal((await byLabel('不存在的来源')).hits.length,0);
  const duplicate = addKnowledgeSource('papers',notes,'田间笔记');
  assert.match((await byLabel('田间笔记')).warnings.join(''),/同名/);
  removeKnowledgeSource(duplicate.id);
  assert.ok((await searchNativeSources({ query:'土壤',sources:['materials'],sourceKinds:['notion'] })).hits.length === 0);
  renameSync(notes,notes + '-offline');
  assert.equal((await search('土壤')).hits[0].id,zh.hits[0].id);
  await assert.rejects(indexKnowledgeSource(note.id));
  assert.equal((await search('土壤')).hits[0].id,zh.hits[0].id);
  renameSync(notes + '-offline',notes);
  writeFileSync(path.join(notes,'plot-7.md'), '# Plot 7\nNew chlorophyll reading.');
  await indexKnowledgeSource(note.id);
  assert.equal((await search('土壤')).hits.length,0);
  assert.ok((await search('chlorophyll')).hits.length);
  removeKnowledgeSource(note.id);
  assert.equal((await search('chlorophyll')).hits.length,0);
  assert.deepEqual(listKnowledgeSources().map(s=>s.id),[paper.id]);
  assert.ok(existsSync(path.join(notes,'plot-7.md')));
  console.log('Clab-owned indexes passed: raw inputs, source isolation, citation, CJK, offline use, atomic refresh and unbinding.');
} finally {
  rmSync(fixture,{recursive:true,force:true});
}
