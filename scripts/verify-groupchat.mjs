/**
 * 群聊房间 UI 验证（稳定回归，不打真实后端、不碰真实 Agent）。
 *
 * 覆盖四块：
 *   [1] 群聊头部：PanelHeader 规格 + 成员头像堆叠 + 人数徽标 + 群设置入口
 *   [2] 多作者气泡：两个 Agent 各按自己的头像与作者名渲染（夹具数据）
 *   [3] 输入框：@ 成员候选、按键插入、指定模型与发送
 *   [4] 真 SSE 流：伪造 /api/group-chat 事件流驱动 useGroupChat，验证
 *       turn 气泡归位、group_note 居中弱化渲染、流式状态收尾
 *
 * ## 三条探针铁律（都是踩过的坑，别改回去）
 *
 * 1. **读正文必须穿透 shadow DOM**。ChatMarkdown 是 web component，气泡
 *    正文在它的 shadowRoot 里，`document.body.innerText` 看不到 —— 拿
 *    innerText 断言气泡内容会全数假失败。用 deepText() 递归走 shadowRoot。
 *
 * 2. **头像不能按 src 正则 `/hermes|opencode/` 找**。Vite 会把 < 4KB 的
 *    资源内联成 data URI（opencode.svg 只有 577B），文件式 URL 只剩
 *    hermes/qoder/workbuddy 这几个大块头。断言「两个作者用了各自的官方
 *    logo」应该比对 img 的 src 值互异，而不是匹配文件名。
 *
 * 3. **group_note 只能用假 SSE 流测**。叙述行只进前端内存不落库，夹具
 *    数据永远造不出 note 行；刷新后重放也不会出现。唯一诚实的测法是
 *    伪造一条带 group_note 的事件流，真的走一遍 useGroupChat。
 */
import { createServer } from 'node:http';
import { readFile, access } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = process.env.CLAB_VERIFY_DIST || join(ROOT, 'dist');
import { resolveChromePath } from './lib/chrome.mjs';
import { pickEnum } from './lib/enum-select.mjs';
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
try {
  await access(join(DIST, 'index.html'));
} catch {
  console.error('缺少 dist/index.html，先 npm run build');
  process.exit(2);
}

// ── 夹具 ────────────────────────────────────────────────────────────
const AGENTS = [
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', icon: 'hermes',
    color: '#5F5E5A', description: '多 provider 网关型 Agent',
    capabilities: ['chat', 'code', 'tools', 'image', 'search'],
    status: { availability: 'ready', version: '0.21.6' },
  },
  {
    id: 'opencode', name: 'OpenCode', vendor: 'SST', kind: 'cli', icon: 'opencode',
    color: '#10A37F', description: '多 provider CLI',
    capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.0.25' },
  },
];
const GID = 'grp-e2e-1';
const SESSION = {
  id: GID, title: 'Hermes、OpenCode', agent_id: null, kind: 'group',
  agent_ids: JSON.stringify(['hermes', 'opencode']), orchestration: 'dispatch',
  model: '', created_at: new Date().toISOString(),
};
const MESSAGES = [
  {
    id: 'u1', role: 'user', content: '用一句话说明什么是多智能体协作',
    author_agent_id: null, created_at: new Date(Date.now() - 6e4).toISOString(),
  },
  {
    id: 'a1', role: 'assistant', content: '多智能体协作是多个自主 Agent 分工协同完成复杂任务。',
    author_agent_id: 'opencode', model: 'zai/glm-4.7',
    created_at: new Date(Date.now() - 4e4).toISOString(),
    blocks: [
      { id: 'skill-run', type: 'tool', toolId: 'read-skill', name: 'Read',
        input: { file_path: 'D:/skills/evidence-check/SKILL.md' }, status: 'completed', startedAt: 1, endedAt: 2 },
      { id: 'skill-failed', type: 'tool', toolId: 'missing-skill', name: 'Skill',
        input: { skill: 'unavailable-skill' }, status: 'failed', startedAt: 2, endedAt: 3, isError: true },
      { id: 'a1-text', type: 'text', text: '多智能体协作是多个自主 Agent 分工协同完成复杂任务。', state: 'done' },
    ],
  },
  {
    id: 'a2', role: 'assistant', content: '补充上一个维度：还可以按层级式、对等式、流水线式分类。',
    author_agent_id: 'hermes', model: null, created_at: new Date().toISOString(),
  },
];

/**
 * 伪造的群聊 SSE 流。
 *
 * 事件形状严格对齐 server/index.ts 的 /api/group-chat 与 useGroupChat 的
 * 消费契约：text/group_note 的载荷字段名分别是 content 和 text（不是
 * delta），turn_done 必须带 messageId 否则前端只做兜底收尾。
 *
 * 场景选 dispatch：同一段流里 hermes 先产出路由判断、随后 opencode 产出
 * 执行正文 —— 正好验证「同一 Agent 多个 turn 按当前 turn 归位」以及
 * group_note 的居中弱化渲染。
 */
const SSE_BODY = [
  { type: 'group_init', sessionId: GID, orchestration: 'dispatch', members: AGENTS, userMessageId: 'u2' },

  // 第一棒：hermes 路由判断
  { type: 'run_start', seq: 1, runId: 'r-h1', sessionId: GID, messageId: 'sse-h1', agentId: 'hermes', model: 'm', phase: 'route' },
  { type: 'block_open', seq: 2, runId: 'r-h1', block: { id: 'h1-b1', type: 'text', text: '', state: 'streaming' } },
  { type: 'block_delta', seq: 3, runId: 'r-h1', blockId: 'h1-b1', channel: 'text', delta: '主控正在判断该交给谁' },
  { type: 'block_close', seq: 4, runId: 'r-h1', blockId: 'h1-b1', state: 'done' },
  { type: 'turn_done', agentId: 'hermes', messageId: 'sse-h1', runId: 'r-h1' },

  { type: 'group_note', text: '路由判断：交给 OpenCode 处理代码问题' },

  // 第二棒：opencode 执行
  { type: 'run_start', seq: 1, runId: 'r-o1', sessionId: GID, messageId: 'sse-o1', agentId: 'opencode', model: 'm', phase: 'work' },
  { type: 'block_open', seq: 2, runId: 'r-o1', block: { id: 'o1-b1', type: 'text', text: '', state: 'streaming' } },
  { type: 'block_delta', seq: 3, runId: 'r-o1', blockId: 'o1-b1', channel: 'text', delta: 'SSE 流式正文渲染成功。' },
  { type: 'block_close', seq: 4, runId: 'r-o1', blockId: 'o1-b1', state: 'done' },
  { type: 'block_open', seq: 5, runId: 'r-o1', block: {
    id: 'o1-skill', type: 'tool', toolId: 'o1-read', name: 'Bash',
    input: { command: 'pwsh -Command "Get-Content D:/skills/source-review/SKILL.md"' },
    output: 'Source review instructions', status: 'completed', startedAt: 1, endedAt: 2,
  } },
  { type: 'turn_done', agentId: 'opencode', messageId: 'sse-o1', runId: 'r-o1' },

  { type: 'done' },
].map(e => `data: ${JSON.stringify(e)}\n\n`).join('');

const QUESTION = '请说明什么是多智能体协作';
const RESEARCH_URL = 'https://example.org/original-study';
const RESEARCH_SSE = [
  { type: 'group_init', sessionId: GID, orchestration: 'research', members: AGENTS, userMessageId: 'u3' },
  { type: 'run_start', seq: 1, runId: 'r-report', sessionId: GID, messageId: 'research-report', agentId: 'hermes', phase: 'research-report' },
  { type: 'block_open', seq: 2, runId: 'r-report', block: { id: 'report-text', type: 'text', text: `研究报告已生成。\n\n- [S1 · 原文](${RESEARCH_URL})`, state: 'streaming' } },
  { type: 'block_close', seq: 3, runId: 'r-report', blockId: 'report-text', state: 'done' },
  { type: 'turn_done', agentId: 'hermes', messageId: 'research-report', runId: 'r-report' },
  { type: 'done' },
].map(e => `data: ${JSON.stringify(e)}\n\n`).join('');

const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = p === '/' ? 'index.html' : p;
  let file = join(DIST, f), body;
  try {
    body = await readFile(file);
  } catch {
    // SPA 回退：/chat/:id 这类前端路由必须落到 index.html
    file = join(DIST, 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });

let chatCalls = 0;
let sentReplyTarget;
let panelWidth;
let clientMessageId;
let researchSent = false;
let researchSaved = false;
let researchContinued = false;
let proposal = null;
let acceptedProposal = '';
let bindings = [
  { key: 'search', label: '检索', agent: 'codex', name: 'Codex', scope: 'default' },
  { key: 'search', label: '检索', agent: 'gemini', name: 'Gemini', scope: 'once' },
];
let groupMemory = '';
const groupFolder = 'D:/fixtures/research-project';
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.endsWith('/api/preferences') && route.request().method() === 'PATCH') {
    panelWidth = route.request().postDataJSON().groupSettingsWidth;
    return json({ ok: true });
  }
  if (url.endsWith('/api/projects')) return json({ projects: [{ name: 'Research', path: groupFolder }] });
  if (url.endsWith('/forwards')) return json({ forwards: [] });
  // 假 SSE 流：完整事件体一次性交付，客户端按 \n\n 分帧消费
  if (url.includes('/api/group-chat') && route.request().method() === 'POST') {
    chatCalls++;
    const request = route.request().postDataJSON();
    clientMessageId = request.clientMessageId;
    sentReplyTarget = request.replyTarget;
    researchSent = request.orchestration === 'research';
    return route.fulfill({ status: 200, contentType: 'text/event-stream; charset=utf-8', body: researchSent ? RESEARCH_SSE : SSE_BODY });
  }
  if (url.endsWith('/turn-records/usage')) {
    const completeAgent = { agentId: 'opencode', calls: 1, pending: 0, durationMs: 4000, missingDuration: 0, tokens: 1024, missingTokens: 0 };
    const missingAgent = { agentId: 'hermes', calls: 1, pending: 0, durationMs: 3000, missingDuration: 0, tokens: null, missingTokens: 1 };
    const rounds = [{
      id: 'fixture-round', promptId: 'u1', messageIds: ['a1', 'a2'], elapsedMs: 5000,
      approximate: false, history: false, running: false,
      totals: { ...completeAgent, calls: 2, durationMs: 7000, missingTokens: 1 },
      agents: [completeAgent, missingAgent],
    }];
    if (chatCalls === 1) rounds.push({
      id: 'sent-round', promptId: clientMessageId, messageIds: ['sse-h1', 'sse-o1'], elapsedMs: 4000,
      approximate: false, history: false, running: false, totals: completeAgent, agents: [completeAgent],
    });
    return json({ rounds });
  }
  if (url.includes('/api/blackboard?')) return json({ state: {
    plan: '核查关键出处', progress: [{ agentId: 'hermes', status: 'done', summary: '已定位原文' }],
    decisions: [], open_questions: [], notes: [], stall_count: 0,
  } });
  if (url.endsWith('/team')) return json({ readiness: { codex: true, gemini: true }, batches: [] });
  if (url.includes('/api/research/')) {
    if (url.endsWith('/assignments')) return json({ proposal, bindings });
    if (url.endsWith('/assignments/remove') && route.request().method() === 'POST') {
      const { scope, key, agent } = route.request().postDataJSON();
      bindings = bindings.filter(binding => binding.scope !== scope || binding.key !== key || binding.agent !== agent);
      return json({ proposal, bindings });
    }
    if (proposal && url.endsWith('/assignments/' + proposal.id + '/accept') && route.request().method() === 'POST') {
      acceptedProposal = proposal.id;
      proposal = null;
      return json({ proposal });
    }
    if (url.endsWith('/task/u3/continue')) researchContinued = route.request().method() === 'POST';
    return json({ active: false, steering: false, paused: false, revision: null, items: [], proposal, task: researchSent ? {
      id: 'u3', goal: '请研究一个可查证的问题', status: researchContinued ? 'complete' : 'partial',
      plan: [{ agentId: 'hermes', subtask: '核查原始数据', acceptance: '证据须注明样本范围' }],
      lanes: [{ agentId: 'hermes', scope: '核查原始数据', evidence: { sources: [{
        url: RESEARCH_URL, title: '原始研究', locator: '表 1', excerpt: '样本范围', finding: '数据来源',
      }], gaps: '' } }],
      review: { assessment: '一份数据', followUp: '核对独立数据', reason: '核验外部一致性', through: 1 },
      reportMessageId: 'research-report',
    } : null });
  }
  if (url.endsWith('/api/agents/opencode/models')) return json({ selectable: true,
    models: [{ modelId: 'zai/glm-4.7', name: 'GLM-4.7' }] });
  if (/\/api\/agents\/[^/]+\/models/.test(url)) return json({ models: [] });
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: [], defaultModel: null });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    // GET 返夹具；PATCH（编排模式持久化）收下即可
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON();
      if (patch.orchestration === 'research') researchSaved = true;
      if (patch.orchestration) SESSION.orchestration = patch.orchestration;
      if (typeof patch.groupMemory === 'string') groupMemory = patch.groupMemory;
      if ('cwd' in patch) SESSION.cwd = patch.cwd || null;
      return json({ ok: true });
    }
    return json({ session: SESSION, messages: MESSAGES });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: [{ ...SESSION, group_memory: groupMemory }] });
  return json({});
});

const page = await ctx.newPage();
const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

const results = [];
const check = (n, ok, d = '') => {
  results.push({ n, ok });
  console.log(`  ${ok ? '✓' : '✗'} ${n}${d ? ' — ' + d : ''}`);
};

/** 穿透 shadow DOM 的文本收集（铁律 1） */
const DEEP_TEXT = () => {
  const walk = (n, out) => {
    if (!n) return out;
    if (n.nodeType === 3) { const t = n.textContent.trim(); if (t) out.push(t); return out; }
    if (n.shadowRoot) walk(n.shadowRoot, out);
    for (const c of n.childNodes || []) walk(c, out);
    return out;
  };
  return walk(document.body, []).join(' ');
};

await page.goto(`${base}/chat/${GID}`, { waitUntil: 'networkidle' });
await page.getByRole('button', { name: /^群名：Hermes、OpenCode/ }).waitFor({ timeout: 8000 }).catch(async error => {
  console.error('群聊未就绪', new URL(page.url()).pathname, await page.locator('body').innerText().then(value => value.slice(0, 500)), errors);
  await browser.close();
  server.close();
  throw error;
});

// ── [1] 群聊头部 ────────────────────────────────────────────────────
console.log('\n[1] 群聊头部');
check('标题显示群名', await page.locator('text=Hermes、OpenCode').count() > 0);
// 群名旁的状态同时显示总人数和在线人数。
const memberStatus = page.locator('.group-chat-row [data-chat-status]');
check('群名后集中显示人数和在线数', await memberStatus.count() === 1 &&
  /2\s*人\s*2\s*在线/.test(await memberStatus.innerText()) && await memberStatus.getAttribute('data-online') === 'true');
check('群聊头部只有一个设置入口', await page.locator('[data-panel-header-actions] button[data-chat-more]').count() === 1);
check('收起时不显示群配置', await page.locator('[data-group-announcement], [data-member-panel-collapsed]').count() === 0);
const h1 = await page.locator('h1').first().evaluate(el => {
  const cs = getComputedStyle(el);
  return { fontSize: cs.fontSize, fontWeight: cs.fontWeight };
}).catch(() => null);
check('标题字号/字重符合 PanelHeader 规范（16px/600，compact 单行）',
  !!h1 && h1.fontSize === '16px' && h1.fontWeight === '600', JSON.stringify(h1));

// 头像堆叠：两个成员都是真实图片且互异（铁律 2：不按文件名匹配，比 src 值）
const stack = await page.evaluate(() => {
  const out = { hermes: null, opencode: null };
  for (const img of document.querySelectorAll('img')) {
    const title = img.closest('[title]')?.getAttribute('title') || '';
    if (title.startsWith('Hermes') && !out.hermes) out.hermes = img.getAttribute('src');
    if (title.startsWith('OpenCode') && !out.opencode) out.opencode = img.getAttribute('src');
  }
  return out;
});
check('头部堆叠里 Hermes 头像是真实图片', !!stack.hermes, String(stack.hermes).slice(0, 40));
check('头部堆叠里 OpenCode 头像是真实图片', !!stack.opencode, String(stack.opencode).slice(0, 40));
check('两个成员的 logo 互不相同（data URI 也参与比对）',
  !!stack.hermes && !!stack.opencode && stack.hermes !== stack.opencode);

// 核对侧栏占位和窄屏换行后的真实坐标。
const groupHeaderRow = page.locator('.group-chat-row');
const settingsTrigger = groupHeaderRow.locator('[data-chat-more]');
const settings = page.locator('[data-group-settings] aside');
const collaboration = groupHeaderRow.getByRole('button', { name: '智能体协作', exact: true });
const collaborationDialog = page.getByRole('dialog', { name: '智能体协作', exact: true });
const modeSelect = collaborationDialog.getByRole('combobox', { name: '协作模式' });
for (const width of [936, 597, 390, 320]) {
  await page.setViewportSize({ width, height: 850 });
  await page.waitForFunction(narrow =>
    !!document.querySelector('.group-chat-row [aria-label="返回消息列表"]') === narrow, width < 900);
  const layout = await groupHeaderRow.evaluate(row => {
    const box = el => el.getBoundingClientRect();
    const { left, right } = box(row);
    const identity = box(row.querySelector('[data-panel-header-title]'));
    const actions = box(row.querySelector('[data-panel-header-actions]'));
    const name = box(row.querySelector('.group-chat-name > span'));
    const status = box(row.querySelector('[data-chat-status]'));
    const overlap = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 &&
      a.top < b.bottom - 1 && a.bottom > b.top + 1;
    return {
      fits: [identity, actions, name, status].every(rect => rect.left >= left - 1 && rect.right <= right + 1),
      clear: !overlap(identity, actions) && !overlap(name, status),
      name: name.width,
    };
  });
  check(`窗口 ${width}px 时群名、人数和操作互不遮挡`,
    layout.fits && layout.clear && layout.name >= 24, JSON.stringify(layout));

  await settingsTrigger.click();
  check(`窗口 ${width}px 时群设置没有重复的协作入口`,
    await settings.locator('[data-group-announcement], [data-orchestration-menu], [data-chat-workflow]').count() === 0);
  await settingsTrigger.click();
  await settings.waitFor({ state: 'detached' });
  await collaboration.click();
  await modeSelect.press('ArrowDown');
  const menu = collaborationDialog.getByRole('listbox', { name: '协作模式' });
  await menu.waitFor();
  const menuLayout = await menu.evaluate(list => {
    const box = list.getBoundingClientRect();
    return {
      options: list.querySelectorAll('[role="option"]').length,
      topLayer: list.matches(':popover-open'),
      fits: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
    };
  });
  check(`窗口 ${width}px 时协作菜单在视口内且可使用全部模式`, menuLayout.fits && menuLayout.topLayer && menuLayout.options === 11, JSON.stringify(menuLayout));
  if (width === 936) {
    const appearance = await menu.evaluate(node => {
      const root = document.documentElement;
      const lit = getComputedStyle(node).backgroundColor;
      const original = root.classList.contains('dark');
      root.classList.toggle('dark', !original);
      const other = getComputedStyle(node).backgroundColor;
      root.classList.toggle('dark', original);
      return { lit, other, outline: getComputedStyle(node).outlineStyle };
    });
    check('菜单表面随主题变化并用选项高亮表示焦点', appearance.lit !== appearance.other && appearance.outline === 'none', JSON.stringify(appearance));
  }
  if (width === 936 && process.env.CLAB_CAPTURE_SETTINGS) {
    const [dialogBox, menuBox] = await Promise.all([collaborationDialog.boundingBox(), menu.boundingBox()]);
    const x = Math.max(0, Math.floor(Math.min(dialogBox.x, menuBox.x)) - 12);
    const y = Math.max(0, Math.floor(Math.min(dialogBox.y, menuBox.y)) - 12);
    const right = Math.min(width, Math.ceil(Math.max(dialogBox.x + dialogBox.width, menuBox.x + menuBox.width)) + 12);
    const bottom = Math.min(850, Math.ceil(Math.max(dialogBox.y + dialogBox.height, menuBox.y + menuBox.height)) + 12);
    await page.screenshot({ path: '.render-check/collaboration-settings.png', clip: { x, y, width: right - x, height: bottom - y } });
  }
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  check('Esc 关闭菜单并回焦协作模式', await modeSelect.evaluate(node => document.activeElement === node));
  await page.keyboard.press('Escape');
  await collaborationDialog.waitFor({ state: 'hidden' });
}
await page.setViewportSize({ width: 1440, height: 900 });
await settingsTrigger.click();
const resizer = page.getByRole('separator', { name: /调整群聊设置宽度/ });
const panelStart = await settings.boundingBox();
const grip = await resizer.boundingBox();
await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
await page.mouse.down();
await page.mouse.move(grip.x + grip.width / 2 - 96, grip.y + grip.height / 2, { steps: 8 });
await page.mouse.up();
check('从左边缘拖宽群聊设置', Math.round((await settings.boundingBox()).width - panelStart.width) === 96);
await page.waitForResponse(response => response.url().endsWith('/api/preferences') && response.request().method() === 'PATCH');
check('松手后同步侧栏宽度', panelWidth === Math.round(panelStart.width + 96));
const workspace = settings.getByRole('button', { name: /工作目录/ });
await workspace.click();
await settings.getByRole('button', { name: '选择已有项目' }).click();
await settings.getByRole('searchbox', { name: '搜索项目或路径' }).fill(groupFolder);
await settings.getByRole('list', { name: '已有项目' }).getByRole('button').first().click();
await settings.getByRole('button', { name: '保存文件夹' }).click();
await settings.getByText('research-project', { exact: true }).waitFor();
check('选择项目后绑定群的工作目录', SESSION.cwd === groupFolder);
await page.reload();
await settingsTrigger.click();
await workspace.click();
const folderInput = settings.getByRole('textbox', { name: '原主机文件夹' });
check('刷新后保留主机完整路径', await folderInput.inputValue() === groupFolder);
const isolation = settings.getByRole('combobox', { name: '并行写代码时分开目录' });
await pickEnum(isolation, 'off');
check('在工作目录里关闭独立目录', await isolation.getAttribute('data-value') === 'off');
await pickEnum(isolation, 'auto');
check('可恢复自动选择独立目录', await isolation.getAttribute('data-value') === 'auto');
await folderInput.fill('');
await settings.getByRole('button', { name: '解除绑定' }).click();
await settings.getByText('未绑定', { exact: true }).first().waitFor();
check('解除绑定提交给主机', SESSION.cwd === null);
await settingsTrigger.click();
await settings.waitFor({ state: 'detached' });
const turnRecords = page.getByRole('button', { name: '轮次记录', exact: true });
const skills = page.locator('[data-turn-records-dialog] [data-group-turn-skills]');
await turnRecords.click();
check('只展示实际加载的技能，并标明成员',
  /OpenCode/.test(await skills.innerText()) && /evidence-check/.test(await skills.innerText()) &&
  !/unavailable-skill/.test(await skills.innerText()));
await page.keyboard.press('Escape');
await skills.waitFor({ state: 'hidden' });
const progress = page.locator('[data-chat-scroll] [data-blackboard-bar]');
await progress.getByText('任务进度与决定', { exact: true }).click();
check('在聊天里查看当前目标和成员进度', /核查关键出处/.test(await progress.innerText())
  && /已定位原文/.test(await progress.innerText()));


// ── [2] 多作者气泡（夹具） ───────────────────────────────────────────
console.log('\n[2] 多作者气泡');
const rows = await page.evaluate(() => {
  const deep = (n, out) => {
    if (!n) return out;
    if (n.nodeType === 3) { const t = n.textContent.trim(); if (t) out.push(t); return out; }
    if (n.shadowRoot) deep(n.shadowRoot, out);
    for (const c of n.childNodes || []) deep(c, out);
    return out;
  };
  /* 用 data 钩子而不是宽度类名。原来写的是
     `div.flex.flex-col.gap-6.max-w-3xl.mx-auto`，容器宽度一改成
     `max-w-[800px]` 就匹配不到 —— rows 变成 []，于是「作者名标签 /
     正文 / 头像」六条一起红，但报错只显示「未找到」，看不出是选择器过期。 */
  const list = document.querySelector('[data-msg-list]');
  if (!list) return [];
  return Array.from(list.children).map(row => {
    /* A115 续：叙述行按 data-note 锚点认（A55 起它就是 `<div data-note>`，
       不再有 span.rounded-full 药丸）。这里**不能**再写
       `:scope > span.rounded-full` —— A115 给用户消息加了 UserAvatar，
       它正是一颗 span.rounded-full，于是用户整行会被误判成叙述行、
       label 为 undefined，「用户气泡在右侧」一条必红。写错的迹象很隐蔽：
       红的是另一条断言，看不出是解析器把行分错了类。 */
    if (row.matches('[data-note]')) return { kind: 'note', text: row.textContent, centered: row.classList.contains('justify-center') };
    const col = row.querySelector(':scope > div.flex.flex-col');
    if (!col) return { kind: 'other', classes: row.className };
    // A35：作者名从「气泡列内的一行小字」提到了消息头部（logo 后面），
    // 所以标签要从 [data-msg-header] 里读；用户行没有头部，标签仍为 null。
    const header = row.querySelector(':scope > [data-msg-header]');
    const label = (header
      ? header.querySelector('[data-msg-agent]')?.textContent
      : col.querySelector(':scope > span.text-caption')?.textContent)?.trim() ?? null;
    const text = deep(col, []).join(' ');
    const img = row.querySelector('img');
    return {
      kind: 'msg',
      classes: row.className,
      label,
      text,
      avatarSrc: img ? img.getAttribute('src') : null,
    };
  });
});
const byLabel = rows.filter(r => r.kind === 'msg');
const oc = byLabel.find(r => r.label === 'OpenCode');
const hm = byLabel.find(r => r.label === 'Hermes');
const usr = byLabel.find(r => r.label === null);
check('OpenCode 气泡带作者名标签', !!oc);
check('OpenCode 气泡正文正确（穿透 shadow DOM 读取）',
  !!oc && /多智能体协作是多个自主 Agent/.test(oc.text), oc?.text?.slice(0, 30));
check('Hermes 气泡带作者名标签', !!hm);
check('Hermes 气泡正文正确',
  !!hm && /补充上一个维度/.test(hm.text), hm?.text?.slice(0, 30));
check('两个作者的 logo 互不相同',
  !!oc && !!hm && !!oc.avatarSrc && !!hm.avatarSrc && oc.avatarSrc !== hm.avatarSrc);
check('用户气泡在右侧且不带作者标签',
  !!usr && /flex-row-reverse/.test(usr.classes || '') && /多智能体协作/.test(usr.text || ''));
const usage = page.locator('[data-group-turn-usage="fixture-round"]');
await usage.waitFor();
const summary = await usage.locator('summary').innerText();
check('每轮先显示实际总耗时、已上报 Token 和缺报数量',
  summary.includes('本轮耗时 5 秒') && summary.includes('已上报 1,024 Token') && summary.includes('1 次缺报'));
check('Agent 明细默认折叠', !await usage.locator('[data-group-usage-agent="hermes"]').isVisible());
await usage.locator('summary').press('Enter');
const hermesUsage = await usage.locator('[data-group-usage-agent="hermes"]').innerText();
check('展开后按 Agent 显示累计耗时和未上报状态',
  hermesUsage.includes('Hermes') && hermesUsage.includes('累计 3 秒') && hermesUsage.includes('Token 未上报'));
await usage.locator('summary').click();

// ── [3] 输入框 ──────────────────────────────────────────────────────
console.log('\n[3] 输入框');
const ta = page.locator('t-chat-sender textarea').first();
const modelTrigger = page.locator('[data-group-model-trigger]');
await ta.fill('@');
const mentionOptions = page.getByRole('listbox', { name: '可提及的群成员' });
check('输入 @ 时列出两个成员', (await mentionOptions.getByRole('option').count()) === 2);
await ta.fill('请 @Open');
await mentionOptions.getByRole('option', { name: 'OpenCode' }).waitFor();
check('按名称过滤可提及成员', (await mentionOptions.getByRole('option').count()) === 1);
await ta.press('Enter');
check('回车插入提及且没有发送', (await ta.inputValue()) === '请 @OpenCode ' && chatCalls === 0);
await ta.fill('hello@opencode.example');
check('输入邮箱时不显示提及候选', !(await mentionOptions.isVisible()));
await ta.fill('');
await page.getByRole('button', { name: '提及群成员', exact: true }).click();
await mentionOptions.waitFor();
await mentionOptions.getByRole('option', { name: 'Hermes' }).click();
check('点击提及入口及候选，可在光标处插入', (await ta.inputValue()) === '@Hermes ');
await ta.fill('');
await modelTrigger.click();
const modelMenu = page.getByRole('dialog', { name: '指定回复成员和模型' });
await modelMenu.getByRole('button', { name: 'OpenCode' }).click();
await modelMenu.getByRole('button', { name: 'GLM-4.7' }).click();
check('选定模型在输入框可见', /OpenCode.*GLM-4.7/.test(await modelTrigger.innerText()));

// ── [4] 真 SSE 流驱动 useGroupChat ──────────────────────────────────
console.log('\n[4] 真 SSE 流（发一条消息）');
await ta.fill(QUESTION);
await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last()
  .click({ timeout: 5000 }).catch(e => check('点击发送', false, String(e).slice(0, 80)));

// 等流跑完：opencode 的执行正文出现且流式光标已消失
await page.waitForFunction(() => {
  const walk = (n, out) => {
    if (!n) return out;
    if (n.nodeType === 3) { const t = n.textContent.trim(); if (t) out.push(t); return out; }
    if (n.shadowRoot) walk(n.shadowRoot, out);
    for (const c of n.childNodes || []) walk(c, out);
    return out;
  };
  const text = walk(document.body, []).join(' ');
  return text.includes('SSE 流式正文渲染成功。') &&
    document.querySelectorAll('.animate-cursor-blink').length === 0;
}, { timeout: 10000 }).catch(() => {});

const full = await page.evaluate(DEEP_TEXT);
check('真的打了 /api/group-chat', chatCalls === 1, `${chatCalls} 次`);
check('发送携带明确的成员及模型', sentReplyTarget?.agentId === 'opencode' && sentReplyTarget?.modelId === 'zai/glm-4.7');
await modelTrigger.click();
await modelMenu.getByRole('button', { name: '按群规则回复' }).click();
check('可切回群默认回复规则', (await modelTrigger.innerText()).includes('按群规则回复'));
check('用户消息即时回显', full.includes(QUESTION));
check('hermes turn 气泡出现（作者 Hermes）',
  /Hermes/.test(full) && /主控正在判断该交给谁/.test(full));
/* 叙述行当前是 `<div data-note>` + `· 文案` 的 caption（A55 前后从
   `span.rounded-full` 的「药丸」改成了行内小字）。原来按
   `div.flex.justify-center.py-0\\.5` + `:scope > span.rounded-full` 找，
   两个类名都不在了 —— 所以这条一直报「未找到」。改锚 data 钩子。 */
const notes = await page.evaluate(() => {
  const out = [];
  for (const row of document.querySelectorAll('[data-note]')) {
    out.push({
      text: row.textContent || '',
      centered: row.classList.contains('justify-center'),
      inList: !!row.closest('[data-msg-list]'),
    });
  }
  return out;
});
const note = notes.find(n => /路由判断/.test(n.text));
check('group_note 渲染为居中的叙述行', !!note && note.centered, note ? `centered=${note.centered}` : '未找到');
check('group_note 落在消息列表里（不是浮在别处）', !!note && note.inList);
check('叙述行带 `·` 前缀（不是气泡标题）', !!note && /^\s*·/.test(note.text), note?.text?.trim().slice(0, 20));
check('group_note 不是气泡',
  (await page.locator('.tc-bubble-assistant:has-text("路由判断")').count()) === 0);
check('opencode turn 气泡正文正确', /SSE 流式正文渲染成功。/.test(full));
check('流式状态已收尾（无残留光标）',
  (await page.locator('.animate-cursor-blink').count()) === 0);
const newUsage = page.locator('[data-group-turn-usage="sent-round"]');
await newUsage.waitFor();
check('发完一轮自动出现汇总，完整上报时显示总 Token',
  (await newUsage.locator('summary').innerText()).includes('总 Token 1,024'));
check('新汇总紧跟在这轮最后一个 Agent 的消息后',
  await newUsage.evaluate(node => node.previousElementSibling?.getAttribute('data-message-id') === 'sse-o1'));

// 发送后输入框必须清空。
// 群聊走的是 useGroupChat，不经过 useChat 的 setInputValue('') ——
// 早先漏了这一步，指令发出去还留在框里，用户以为没发成功又按一次回车。
const afterSend = await ta.inputValue().catch(() => '<读不到>');
check('发送后输入框已清空', afterSend === '', JSON.stringify(afterSend));

console.log('\n[5] 深度研究模式与报告引用');
await turnRecords.click();
check('新一轮技能来自运行记录，上一轮技能不混入',
  /source-review/.test(await skills.innerText()) && !/evidence-check/.test(await skills.innerText()));
await page.keyboard.press('Escape');
await skills.waitFor({ state: 'hidden' });
await collaboration.click();
await pickEnum(modeSelect, 'research');
await collaborationDialog.getByRole('button', { name: '切换模式' }).click();
check('深度研究成为当前模式', await modeSelect.getAttribute('data-value') === 'research');
const researchDialog = collaborationDialog;
check('协作设置默认展示，实验细节按需查看', await researchDialog.getByRole('button', { name: '协作设置', pressed: true }).isVisible()
  && !await researchDialog.getByRole('textbox', { name: /GPT 模型 ID/ }).isVisible());
await researchDialog.getByRole('button', { name: '当前分工' }).click();
await researchDialog.getByRole('region', { name: '本群默认' }).getByText('检索 · Codex').waitFor();
await researchDialog.getByRole('region', { name: '待用的一次分工' }).getByText('检索 · Gemini').waitFor();
await researchDialog.getByRole('button', { name: '撤销一次分工：检索' }).click();
await researchDialog.getByText('暂无一次性分工。').waitFor();
check('撤销一次分工保留同环节的默认负责人', bindings.length === 1 && bindings[0].scope === 'default');
await researchDialog.getByRole('button', { name: '恢复工作流规则：检索' }).click();
await researchDialog.getByText('按工作流规则分配。').waitFor();
check('清除单项默认分工恢复工作流规则', bindings.length === 0);
check('从智能体协作进入实际分工配置', (await researchDialog.innerText()).includes('当前分工'));
await page.keyboard.press('Escape');
await researchDialog.waitFor({ state: 'hidden' });
check('关闭分工配置后回到聊天', await collaboration.isVisible() && !await settings.isVisible());
check('研究聊天保留精简输入栏', !await page.locator('[data-permission-mode-select], [data-mention-name]').first().isVisible());
proposal = { id: 'assign-e2e', changes: [{ label: '复核', before: 'Codex', after: 'Gemini' }] };
const proposalCard = page.getByRole('region', { name: '待确认的分工' });
await proposalCard.getByText('Codex → Gemini').waitFor();
await proposalCard.getByRole('button', { name: '设为本群默认' }).click();
await proposalCard.waitFor({ state: 'detached' });
check('群聊预览显示原分工并按提案 ID 确认', acceptedProposal === 'assign-e2e');
await ta.fill('请研究一个可查证的问题');
await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click();
const sourceLink = page.locator(`[data-clab-url="${RESEARCH_URL}"]`);
await sourceLink.waitFor({ timeout: 5000 }).catch(() => {});
check('界面保存模式并按深度研究发出请求', researchSaved && researchSent);
check('报告来源指向原文', await sourceLink.getAttribute('href', { timeout: 1500 }).catch(() => null) === RESEARCH_URL);
const task = page.locator('[data-research-task="u3"]');
await task.waitFor();
const activity = task.locator('[data-research-activity]');
check('研究详情在聊天里按需展开', await activity.getAttribute('open') === null);
await activity.locator(':scope > summary').click();
check('研究任务展示取证要求、来源和证据缺口',
  (await task.innerText()).includes('证据须注明样本范围') && (await task.innerText()).includes('核对独立数据') &&
  await task.getByRole('link', { name: '原始研究' }).getAttribute('href') === RESEARCH_URL);
await task.getByRole('button', { name: '继续研究' }).click();
await task.getByText('研究已完成').waitFor({ timeout: 5000 });
check('继续研究作用于当前任务且状态更新', researchContinued);

console.log('\n[6] 群约定');
const announcement = collaborationDialog.getByRole('region', { name: '协作指令', exact: true });
const memoryText = '优先查阅原始论文。\n记录检索日期和机构。';
await collaboration.click();
await announcement.getByRole('button', { name: '编辑协作指令' }).click();
await page.locator('[data-group-announcement-edit]').fill(memoryText);
await announcement.getByRole('button', { name: '保存', exact: true }).click();
await page.locator('[data-group-announcement-edit]').waitFor({ state: 'hidden' });
check('协作指令原样保存，面板显示摘要', groupMemory === memoryText && (await announcement.innerText()).includes('优先查阅原始论文'));
await page.reload({ waitUntil: 'networkidle' });
await collaboration.click();
await announcement.getByRole('button', { name: '编辑协作指令' }).click();
check('重新打开群后完整保留多行公告', await page.locator('[data-group-announcement-edit]').inputValue() === memoryText);
await page.locator('[data-group-announcement-edit]').fill('');
await announcement.getByRole('button', { name: '保存', exact: true }).click();
await page.locator('[data-group-announcement-edit]').waitFor({ state: 'hidden' });
check('清空后显示群公告入口', groupMemory === '' && (await announcement.innerText()).includes('未设置'));
check('无控制台错误', errors.length === 0, errors.slice(0, 2).join(' | '));

await page.screenshot({ path: '.render-check/group-chat.png' });
await browser.close();
server.close();
const failed = results.filter(r => !r.ok);
console.log(`\n群聊 UI 验证：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
