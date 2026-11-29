import assert from 'node:assert/strict';
import { explicitKnowledgeRequest as parse } from '../server/knowledge/request.js';

for (const text of [
  '你好', '继续改第 4 章', '我想知道知识库怎么用', '帮我把 OneFind 和 ScanSci Harness 接进来',
  '不要查知识库：光伏', '请查知识库：光伏，但不要调用 OneFind',
  '查知识库这个功能怎么关闭？', '查 OneFind 的命令是什么？',
  '例如：查 OneFind：土壤水分', '> 查知识库：土壤水分', '`查知识库：土壤水分`',
  '总结下面的材料\n查 ScanSci Harness：土壤水分', '/kb', 'search OneFinder for water',
  '帮我查光伏论文', '整理论文库', 'Zotero 里有一个条目需要修改', '查我的资料这个功能怎么开启？',
  '把 Zotero 和文档目录绑定到知识库', '请不要查我的资料', '查 ZoteroABC：土壤',
  '查我的资料有没有必要？', '查 Zotero 和论文库有什么区别？',
  '查资料源「田间笔记」：', '「查资料源「田间笔记」：天气」', '不要查资料源「田间笔记」：天气', '查资料源「甲」和「乙」：天气',
]) {
  assert.equal(parse(text), null, text);
}
for (const [text, sources, query] of [
  ['查 OneFind：土壤水分', ['materials'], '土壤水分'],
  ['请在 ScanSci Harness 里检索土壤水分', ['papers'], '土壤水分'],
  ['请根据我的知识库回答：土壤水分', ['history', 'materials', 'papers'], '土壤水分'],
  ['只查历史会话：第四章', ['history'], '第四章'],
  ['查 OneFind 和 ScanSci Harness：土壤水分', ['materials', 'papers'], '土壤水分'],
  ['查知识库：光伏', ['history', 'materials', 'papers'], '光伏'],
  ['/kb scansci 土壤水分', ['papers'], '土壤水分'],
  ['/kb papers 土壤水分', ['papers'], '土壤水分'],
  ['/kb materials 土壤水分', ['materials'], '土壤水分'],
  ['/kb: OneFind: water', ['materials'], 'water'],
  ['search OneFind for soil moisture', ['materials'], 'soil moisture'],
  ['查我的资料：土壤水分', ['materials', 'papers'], '土壤水分'],
] as const) {
  assert.deepEqual(parse(text), { sources, query }, text);
}
for (const [text, sources, sourceKinds] of [
  ['查 Zotero：土壤水分', ['materials'], ['zotero']],
  ['查 Zotero 的知识库：土壤水分', ['materials'], ['zotero']],
  ['查笔记库和文档目录：土壤水分', ['materials'], ['obsidian', 'folder']],
  ['查 Zotero 和论文库：土壤水分', ['materials', 'papers'], ['zotero', 'endnote', 'mendeley', 'citavi', 'papers', 'paper-archive']],
  ['请从我的论文库中查询土壤水分', ['materials', 'papers'], ['zotero', 'endnote', 'mendeley', 'citavi', 'papers', 'paper-archive']],
  ['search my paper library for 土壤水分', ['materials', 'papers'], ['zotero', 'endnote', 'mendeley', 'citavi', 'papers', 'paper-archive']],
  ['查历史会话和 Zotero：土壤水分', ['history', 'materials'], ['zotero']],
  ['/kb Notion 土壤水分', ['materials'], ['notion']],
] as const) {
  assert.deepEqual(parse(text), { sources, sourceKinds, query: '土壤水分' }, text);
}
console.log('Explicit search, source selection, ordinary messages, quoted instructions and opt-outs passed.');
assert.deepEqual(parse('请查资料源「光伏生态文献」：土壤水分'), { sources: ['materials', 'papers'], sourceLabel: '光伏生态文献', query: '土壤水分' });
const bound = (label: string) => label === '光伏生态文献';
assert.deepEqual(parse('查光伏生态文献，板下土壤到底更湿还是更干？', bound), {
  sources: ['materials', 'papers'], sourceLabel: '光伏生态文献', query: '板下土壤到底更湿还是更干？',
});
assert.equal(parse('查国际文献，哪些期刊关注农业？', bound), null);
for (const text of ['板下土壤到底更湿还是更干？', '有人说过“查光伏生态文献，板下土壤更湿吗”', '别查光伏生态文献，帮我润色。']) {
  assert.equal(parse(text, () => { throw Error('普通消息不应访问资料源列表'); }), null);
}
