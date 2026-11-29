import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Request, type Response } from 'express';
import type { Browser, Page } from 'playwright-core';
import { TerminalSession } from '../electron/terminal.js';
import { CLAB_LOCAL_TOKEN_ENV } from '../shared/harness-protocol.js';
import type { RemoteChatDevice } from '../shared/remote-chat.js';
import { listDir, MAX_TEXT_BYTES, readFileInside, resolveInside } from './fs.js';
import { startSseHeartbeat } from './sse-heartbeat.js';
import { git } from './worktree.js';
import { registerWorkspaceGit } from './workspace-git.js';

const PREVIEW_SIZE = { width: 1200, height: 760 };
const PREFIX = '/api/remote/workspace';
type Preview = { browser: Browser; page: Page; origin: string; matches: (url: string) => boolean };

const version = (content: Buffer) => createHash('sha256').update(content).digest('hex');

function inspectFile(root: string, rel: string) {
  const target = resolveInside(root, rel);
  if ('error' in target || !fs.statSync(target.abs, { throwIfNoEntry: false })?.isFile()) return undefined;
  const file = readFileInside(root, rel);
  if ('error' in file || file.kind !== 'text') {
    return undefined;
  }
  const bytes = fs.readFileSync(file.abs);
  if (bytes.length > MAX_TEXT_BYTES) return undefined;
  const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  const body = bom ? bytes.subarray(3) : bytes;
  return {
    file,
    bytes,
    bom,
    editable: body.equals(Buffer.from(file.content ?? '', 'utf8')),
  };
}

async function openPreview(port: number): Promise<Preview> {
  const { chromium } = await import('playwright-core');
  const options = { headless: true, chromiumSandbox: true, timeout: 6000 };
  const browser = await chromium.launch({ ...options, channel: 'chrome' })
    .catch(() => chromium.launch({ ...options, channel: 'msedge' }))
    .catch(() => { throw new Error('原主机需要可启动的 Chrome 或 Edge 才能预览。'); });
  const origin = `http://127.0.0.1:${port}`;
  try {
    const context = await browser.newContext({ viewport: PREVIEW_SIZE, serviceWorkers: 'block', acceptDownloads: false });
    const matches = (url: string) => {
      const parsed = new URL(url);
      return (parsed.protocol === 'http:' || parsed.protocol === 'ws:') &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && parsed.port === String(port);
    };
    await context.route('**/*', route => matches(route.request().url()) ? route.continue() : route.abort());
    await context.routeWebSocket('**/*', socket => {
      if (matches(socket.url())) socket.connectToServer();
      else socket.close();
    });
    const page = await context.newPage();
    page.on('popup', popup => void popup.close().catch(() => {}));
    page.on('dialog', dialog => void dialog.dismiss().catch(() => {}));
    await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 6000 });
    if (!matches(page.url())) throw new Error('预览已离开原主机上授权的开发端口。');
    return { browser, page, origin, matches };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export function registerRemoteWorkspace(remote: Express, isAuthorized: (id: string) => boolean) {
  const terminals = new Map<string, TerminalSession>();
  const previews = new Map<string, Promise<Preview>>();
  const previewBusy = new Set<string>();
  const streams = new Map<string, Response>();

  function close(id: string) {
    terminals.get(id)?.kill();
    terminals.delete(id);
    streams.get(id)?.end();
    streams.delete(id);
    const preview = previews.get(id);
    previews.delete(id);
    void preview?.then(({ browser }) => browser.close()).catch(() => {});
  }

  const cleanup = setInterval(() => {
    for (const id of new Set([...terminals.keys(), ...previews.keys()])) if (!isAuthorized(id)) close(id);
  }, 60_000);
  cleanup.unref();

  remote.use(PREFIX, (_req, res, next) => {
    const device = res.locals.device as RemoteChatDevice;
    if (!device.workspace) return res.status(403).json({ error: '此设备使用续聊权限配对。请在原主机生成工作区配对链接。' });
    const root = resolveInside(device.workspace.root, '');
    if ('error' in root || root.abs !== device.workspace.root || !fs.statSync(root.abs, { throwIfNoEntry: false })?.isDirectory()) {
      return res.status(409).json({ error: '原主机的工作目录已变更，请重新配对。' });
    }
    next();
  });

  const device = (res: Response) => res.locals.device as RemoteChatDevice;
  const rootOf = (res: Response) => device(res).workspace!.root;
  const relative = (req: Request) => typeof req.query.path === 'string' ? req.query.path : '';
  const fail = (res: Response, error: unknown) => res.status(400).json({ error: (error as Error).message });
  registerWorkspaceGit(remote, PREFIX + '/git', rootOf, res => device(res).workspace!.sessionId);

  remote.get(`${PREFIX}/files`, (req, res) => {
    const list = listDir(rootOf(res), relative(req));
    if ('error' in list) return res.status(404).json({ error: '目录不存在或超出工作区。' });
    res.json({ path: list.path, truncated: list.truncated, entries: list.entries.map(({ abs: _, ...entry }) => entry) });
  });

  remote.get(`${PREFIX}/file`, (req, res) => {
    try {
      const current = inspectFile(rootOf(res), relative(req));
      if (!current) return res.status(404).json({ error: '无法读取此文本文件。' });
      res.json({ content: current.file.content, revision: version(current.bytes), editable: current.editable });
    } catch (error) { fail(res, error); }
  });

  remote.put(`${PREFIX}/file`, express.json({ limit: '7mb' }), (req, res) => {
    const { content, revision } = req.body ?? {};
    if (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content) > MAX_TEXT_BYTES ||
        typeof revision !== 'string') return res.status(400).json({ error: '保存需要文件版本和有效文本。' });
    try {
      const current = inspectFile(rootOf(res), relative(req));
      if (!current?.editable) return res.status(409).json({ error: '当前文件无法编辑，请重新打开。' });
      if (version(current.bytes) !== revision) {
        return res.status(409).json({ error: '原主机上的文件已有新改动。请先复制草稿，再重新打开文件核对。' });
      }
      const original = current.file.content ?? '';
      const eol = original.includes('\r\n') && !original.replace(/\r\n/g, '').includes('\n')
        ? content.replace(/\r?\n/g, '\r\n') : content;
      const bytes = Buffer.from((current.bom ? '\ufeff' : '') + eol);
      const target = current.file.abs;
      const tmp = path.join(path.dirname(target), `.clab-save-${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: fs.statSync(target).mode });
        fs.renameSync(tmp, target);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
      res.json({ revision: version(bytes) });
    } catch (error) { fail(res, error); }
  });

  remote.get(`${PREFIX}/git`, async (_req, res) => {
    const root = rootOf(res);
    const [status, diff] = await Promise.all([
      git(['--no-optional-locks', 'status', '--short', '--branch'], root),
      git(['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--'], root),
    ]);
    if (!status.ok) return res.status(400).json({ error: '此目录无法读取 Git 状态。' });
    res.json({ status: status.stdout.slice(0, 24_000), diff: diff.stdout.slice(0, 180_000),
      truncated: diff.stdout.length > 180_000, diffAvailable: diff.ok });
  });

  remote.post(`${PREFIX}/terminal/start`, (_req, res) => {
    const id = device(res).id;
    const existing = terminals.get(id);
    if (existing?.getState().running) return res.json(existing.getState());
    const env = { ...process.env };
    delete env[CLAB_LOCAL_TOKEN_ENV];
    delete env.ELECTRON_RUN_AS_NODE;
    const terminal = new TerminalSession(env);
    const result = terminal.start(rootOf(res));
    if (!result.ok) return res.status(500).json({ error: result.error });
    terminals.set(id, terminal);
    res.json(terminal.getState());
  });

  remote.get(`${PREFIX}/terminal/events`, (_req, res) => {
    const id = device(res).id;
    const terminal = terminals.get(id);
    if (!terminal) return res.status(404).json({ error: '请先打开终端。' });
    streams.get(id)?.end();
    streams.set(id, res);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-store', 'X-Accel-Buffering': 'no' });
    startSseHeartbeat(res);
    const emit = (value: object) => {
      if (res.destroyed) return;
      if (res.writableLength > 256 * 1024) { res.destroy(); return; }
      res.write(`data: ${JSON.stringify(value)}\n\n`);
    };
    emit({ kind: 'snapshot', text: terminal.getOutput(), state: terminal.getState() });
    const detachData = terminal.onData(text => emit({ kind: 'data', text }));
    const detachState = terminal.onState(state => emit({ kind: 'state', state }));
    res.on('close', () => {
      detachData();
      detachState();
      if (streams.get(id) === res) streams.delete(id);
    });
  });

  remote.post(`${PREFIX}/terminal/input`, express.json({ limit: '120kb' }), (req, res) => {
    const terminal = terminals.get(device(res).id);
    if (!terminal?.getState().running) return res.status(409).json({ error: '终端已结束。' });
    const { text, cols, rows } = req.body ?? {};
    if (typeof text === 'string' && text.length <= 16_384) terminal.write(text);
    else if (Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && cols <= 500 && rows > 0 && rows <= 200) {
      terminal.resize(cols, rows);
    } else return res.status(400).json({ error: '无效的终端输入。' });
    res.json({ ok: true });
  });

  remote.post(`${PREFIX}/terminal/stop`, (_req, res) => {
    const id = device(res).id;
    terminals.get(id)?.kill();
    terminals.delete(id);
    streams.get(id)?.end();
    streams.delete(id);
    res.json({ ok: true });
  });

  remote.get(`${PREFIX}/preview/frame`, async (_req, res) => {
    let claimed = false;
    const id = device(res).id;
    try {
      const preview = previews.get(id);
      if (!preview) return res.status(404).json({ error: '请开始预览。' });
      if (previewBusy.has(id)) return res.sendStatus(204);
      previewBusy.add(id);
      claimed = true;
      const { page, matches } = await preview;
      if (!matches(page.url())) throw new Error('网页已离开授权的开发端口，请刷新网页。');
      const image = await page.screenshot({ type: 'jpeg', quality: 74, timeout: 3000 });
      res.type('jpeg').send(image);
    } catch (error) { fail(res, error); }
    finally { if (claimed) previewBusy.delete(id); }
  });

  remote.post(`${PREFIX}/preview/action`, express.json({ limit: '32kb' }), async (req, res) => {
    const { id, workspace } = device(res);
    const port = workspace?.previewPort;
    if (!port) return res.status(403).json({ error: '配对时没有授权开发预览。' });
    try {
      const { action, x, y, delta, text, key } = req.body ?? {};
      let running = previews.get(id);
      if (action === 'close') {
        previews.delete(id);
        void running?.then(({ browser }) => browser.close()).catch(() => {});
        return res.json({ ok: true });
      }
      if (action === 'open' && !running) {
        running = openPreview(port);
        previews.set(id, running);
        const opening = running;
        void running.catch(() => { if (previews.get(id) === opening) previews.delete(id); });
      }
      if (!running) return res.status(409).json({ error: '请先打开预览。' });
      const { page, origin, matches } = await running;
      if (previews.get(id) !== running) return res.status(410).json({ error: '预览已关闭。' });
      if (action !== 'reload' && !matches(page.url())) throw new Error('网页已离开授权的开发端口，请刷新网页。');
      if (action === 'reload') await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 6000 });
      else if (action === 'click' && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1) {
        await page.mouse.click(x * PREVIEW_SIZE.width, y * PREVIEW_SIZE.height);
      } else if (action === 'scroll' && Number.isFinite(delta)) await page.mouse.wheel(0, Math.max(-1200, Math.min(1200, delta)));
      else if (action === 'text' && typeof text === 'string' && text.length <= 4096) await page.keyboard.insertText(text);
      else if (action === 'key' && ['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowUp', 'ArrowDown'].includes(key)) await page.keyboard.press(key);
      else if (action !== 'open') return res.status(400).json({ error: '无效的预览操作。' });
      res.json({ ok: true });
    } catch (error) { fail(res, error); }
  });

  return {
    close,
    closeAll: () => {
      for (const id of new Set([...terminals.keys(), ...previews.keys()])) close(id);
    },
  };
}
