import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

// Render Clab's production Markdown shadow root and native React table cells.
const html = '<div id="app"></div><script type="module" src="/fixture.js"></script>';
const text = ['**甲 [KB:b]**，乙 [KB:a]。未找到 [KB:unknown]。',
  '代码示例 `[KB:ignored]`。', '~~~text\n[KB:code]\n~~~',
  '| 样地 | 原文 |\n| --- | --- |\n| 板下 | **[KB:row]** |\n| 板间 | [KB:b] |'].join('\n\n');
const main = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { AnswerMarkdown } from './src/components/AnswerMarkdown';
  import { decorateKbText, KbAnswerCitations } from './src/components/kb/KbAnswerCitations';
  import { installAnswerLinkDecor } from './src/answer/linkDecor';
  import { RemoteAnswerSources } from './src/components/kb/RemoteAnswerSources';
  const root = createRoot(document.getElementById('app'));
  const refs = ['row','a','b','ignored','code','unused'].map(citationId => ({
    citationId, sessionId:'', sessionTitle:'Sample study', sourceType:'native', role:'source', timeEnd:'',
    locator:'D:/private/paper.pdf · 第 8 页', snippet:'excerpt '+citationId,
  }));
  window.renderAnswer = (body, streaming, remote = false, empty = false) => {
    const msg = {id:'answer',content:body,kbRefs:empty ? [] : refs};
    root.render(<><KbAnswerCitations message={msg} sessionId="current">
      <AnswerMarkdown text={body} streaming={streaming} />
    </KbAnswerCitations>{remote && <RemoteAnswerSources sessionId="current" />}</>);
  };
  window.addEventListener('clab:open-kb-panel', e => window.lookup = e.detail);
  window.checkSanitizedCitation = async () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({mode:'open'});
    const content = document.createElement('div');
    content.innerHTML = '<a href="">KB:b</a> <a href="javascript:void(0)">KB:b</a>';
    shadow.append(content);
    const undo = installAnswerLinkDecor(content);
    try {
      await new Promise(requestAnimationFrame);
      const blocked = content.querySelectorAll('a[data-clab-link-blocked]:not([href])').length;
      decorateKbText(shadow,{numberById:new Map([['b',1]]),label:()=> '查看引文 1',open:()=>{}});
      return [blocked,content.querySelectorAll('button[data-kb-inline="b"]').length,content.querySelectorAll('a[data-clab-link-blocked]').length];
    } finally { undo(); }
  };
  window.renderAnswer(${JSON.stringify(text)}, false);
`;
let server, browser;
try {
  const bundle = await build({
    stdin:{contents:main,loader:'tsx',resolveDir:process.cwd()},bundle:true,write:false,
    format:'esm',platform:'browser',jsx:'automatic',logLevel:'silent',
    define:{'process.env.NODE_ENV':'"production"','import.meta.glob':'emptyGlob'},
    banner:{js:'const emptyGlob = () => ({});'},
    loader:{'.css':'empty','.less':'empty','.svg':'dataurl','.png':'dataurl','.webp':'dataurl'},
  });
  server = createServer((req,res)=>{
    const js=req.url==='/fixture.js';
    res.writeHead(200,{'Content-Type':js?'text/javascript; charset=utf-8':'text/html; charset=utf-8'});
    res.end(js?bundle.outputFiles[0].contents:html);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  browser = await chromium.launch({executablePath:resolveChromePath(),headless:true,args:['--disable-gpu']});
  const page = await browser.newPage();
  page.on('pageerror',error=>console.error(error.message));
  const searches = [];
  page.on('request',r=>{if(/\/api\/(kb|knowledge)\//.test(r.url()))searches.push(r.url())});
  const url = 'http://127.0.0.1:'+server.address().port+'/';
  await page.goto(url,{waitUntil:'domcontentloaded',timeout:90000});
  const button = id => page.locator('button[data-kb-inline="'+id+'"]');
  await button('b').first().waitFor({timeout:60000});
  assert.deepEqual(await page.evaluate(()=>window.checkSanitizedCitation()),[2,1,1]);
  assert.deepEqual(await button('b').allTextContents(),['1','1']);
  assert.equal(await button('a').innerText(),'2');
  assert.equal(await button('row').innerText(),'3');
  for (const id of ['unknown','ignored','code','unused']) assert.equal(await button(id).count(),0);
  await button('b').first().focus();
  await page.keyboard.press('Enter');
  let event=await page.evaluate(()=>window.lookup);
  assert.equal(event.citationId,'b');
  assert.deepEqual(event.trace.citedIds,['b','a','row']);
  assert.equal(event.trace.citations.length,6);
  assert.equal(event.trace.messageId,'answer');
  assert.equal(event.sessionId,'current');
  await button('row').click();
  assert.equal((await page.evaluate(()=>window.lookup)).citationId,'row');
  await page.locator('[data-kb-refs]').click();
  assert.equal((await page.evaluate(()=>window.lookup)).citationId,undefined);
  await page.evaluate(()=>window.renderAnswer('开始 [KB:',true));
  await page.waitForFunction(()=>document.querySelector('[data-kb-refs]')?.textContent?.includes('正文未标注'));
  await page.evaluate(()=>window.renderAnswer('开始 [KB:b]',true));
  await button('b').first().waitFor();
  await button('b').first().click();
  assert.deepEqual((await page.evaluate(()=>window.lookup)).trace.citedIds,['b']);
  await page.evaluate(()=>window.renderAnswer('已保存 [KB:b]。',false,true));
  await button('b').first().click();
  const dialog = page.getByRole('dialog', {name:'本轮出处'});
  await dialog.waitFor();
  assert.equal(await dialog.locator('blockquote').innerText(),'excerpt b');
  assert.match(await dialog.innerText(),/PDF 第 8 页/);
  assert.doesNotMatch(await dialog.innerText(),/private|查看原页/);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await page.evaluate(()=>window.renderAnswer('未检索到资料。',false,true,true));
  await page.locator('[data-kb-count="0"]').click();
  await dialog.getByText('本次检索未返回片段').waitFor();
  assert.deepEqual(searches,[]);
  console.log('Markdown/table citations, keyboard, streaming, code exclusions, read-only remote excerpts/pages, zero hits, and no retrieval on open passed.');
} finally {
  await browser?.close();
  server?.close();
}
