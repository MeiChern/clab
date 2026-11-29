import { spawn, execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const run = promisify(execFile);
const endpoint = 'http://127.0.0.1:43325';
const executable = 'D:\\Program Files\\WorkBuddy\\WorkBuddy.exe';
const appPage = 'D:\\Program Files\\WorkBuddy\\resources\\app.asar\\renderer\\index.html';
const fuelStation = /^Buddy\s*加油站$/;
const claimedLabel = /^(?:今日已领取|今日已领|已领取)$/;
const claimLabel = /^(?:立即领取|领取今日礼包|领取今日积分|领取积分)(?:\s*\+?\d+\s*积分)?$/;
const expectedAccount = process.argv.find(arg => arg.startsWith('--account='))?.slice('--account='.length).trim();
const checkOnly = process.argv.includes('--check');

async function hasEndpoint() {
  try {
    const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1_500) });
    return response.ok && Boolean((await response.json()).webSocketDebuggerUrl);
  } catch {
    return false;
  }
}

async function connectWorkBuddy() {
  if (!await hasEndpoint()) {
    const { stdout } = await run('tasklist.exe', ['/FI', 'IMAGENAME eq WorkBuddy.exe', '/NH', '/FO', 'CSV']);
    if (/^"WorkBuddy\.exe",/im.test(stdout)) {
      throw new Error('WorkBuddy 已从普通入口打开，本次无法操作其窗口。请关闭 WorkBuddy 后重试。');
    }
    await access(executable);
    const child = spawn(executable, [
      '--remote-debugging-port=43325',
      '--remote-debugging-address=127.0.0.1',
    ], { detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    for (let attempt = 0; attempt < 24 && !await hasEndpoint(); attempt++) await wait(500);
  }
  return chromium.connectOverCDP(endpoint, { timeout: 6_000 });
}

async function mainWindow(browser) {
  for (let attempt = 0; attempt < 32; attempt++) {
    for (const page of browser.contexts().flatMap(context => context.pages())) {
      if (!page.url().startsWith('file:') || fileURLToPath(page.url()) !== appPage) continue;
      const trigger = page.locator('.user-menu-trigger--workbuddy:not(.office-shell__account-trigger)').filter({ visible: true });
      if (await trigger.count() === 1) return { page, trigger };
    }
    await wait(500);
  }
  throw new Error('未找到已加载的 WorkBuddy 主窗口。');
}

async function openAccountMenu(trigger) {
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click({ timeout: 6_000 });
}

async function openCreditsSettings(browser, page, trigger) {
  const getSettings = async () => {
    for (const candidate of browser.contexts().flatMap(context => context.pages())) {
      if (candidate !== page && await candidate.getByText('套餐与积分', { exact: true }).filter({ visible: true }).count() === 1) {
        return candidate;
      }
    }
  };
  let settings = await getSettings();
  if (!settings) {
    await openAccountMenu(trigger);
    await page.locator('.user-menu-popover').getByText('设置', { exact: true }).click({ timeout: 6_000 });
    for (let attempt = 0; attempt < 20 && !settings; attempt++) {
      await wait(400);
      settings = await getSettings();
    }
  }
  if (!settings) throw new Error('未打开 WorkBuddy 套餐与积分设置。');
  const frame = settings.locator('iframe[src^="https://www.workbuddy.cn/console/client-login"]');
  if (await frame.count()) {
    await settings.getByText('通用', { exact: true }).click({ timeout: 6_000 });
    await frame.waitFor({ state: 'detached', timeout: 6_000 });
  }
  await settings.getByText('套餐与积分', { exact: true }).click({ timeout: 6_000 });
}

async function readOfficialBalance(browser, page, trigger) {
  await openCreditsSettings(browser, page, trigger);
  // Electron 的积分明细跨进程渲染，需要连接到它的 iframe 调试目标来读取可见文字。
  const version = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(2_000) });
  const { webSocketDebuggerUrl } = await version.json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let id = 0;
  ws.addEventListener('message', event => {
    const reply = JSON.parse(event.data);
    pending.get(reply.id)?.(reply);
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('读取 WorkBuddy 积分页超时。'));
    }, 3_000);
    pending.set(requestId, reply => {
      clearTimeout(timer);
      pending.delete(requestId);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    });
    ws.send(JSON.stringify({ id: requestId, method, params, sessionId }));
  });
  try {
    await once(ws, 'open', { signal: AbortSignal.timeout(3_000) });
    for (let attempt = 0; attempt < 30; attempt++) {
      const { targetInfos } = await send('Target.getTargets');
      const target = targetInfos.find(entry => {
        if (entry.type !== 'iframe') return false;
        const url = new URL(entry.url);
        return url.origin === 'https://www.workbuddy.cn' &&
          url.pathname === '/profile/credits-usage' && !url.searchParams.has('detail');
      });
      if (target) {
        const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        const result = await send('Runtime.evaluate', {
          expression: 'document.body?.innerText ?? ""',
          returnByValue: true,
        }, sessionId);
        await send('Target.detachFromTarget', { sessionId });
        const text = result.result.value;
        const amount = typeof text === 'string' && text.match(/([\d,]+(?:\.\d+)?)\s+总剩余积分/);
        if (amount) return Number(amount[1].replaceAll(',', ''));
      }
      await wait(500);
    }
    throw new Error('官方积分明细尚未显示余额。');
  } finally {
    ws.close();
  }
}

async function claimCredits() {
  if (process.platform !== 'win32' || !expectedAccount) throw new Error('请指定当前 Windows WorkBuddy 的账户名称。');
  const browser = await connectWorkBuddy();
  const { page, trigger } = await mainWindow(browser);
  const name = (await trigger.locator('.user-menu-trigger-name').textContent({ timeout: 6_000 }))?.trim();
  if (name !== expectedAccount) throw new Error('当前 WorkBuddy 账户与定时任务绑定的账户不一致。');

  await openAccountMenu(trigger);
  const station = page.locator('.daily-checkin').filter({ has: page.getByText(fuelStation) });
  const activeStation = station.filter({ visible: true });
  const alreadyClaimed = activeStation.getByRole('button', { name: claimedLabel }).filter({ visible: true });
  const claim = activeStation.getByRole('button', { name: claimLabel }).filter({ visible: true });
  const menuEntry = page.locator('.fuel-menu-entry').filter({ has: page.getByText(fuelStation) }).filter({ visible: true });
  if (!await activeStation.count() && await menuEntry.count() === 1) {
    await menuEntry.click({ timeout: 6_000 });
  }
  await alreadyClaimed.or(claim).first().waitFor({ timeout: 14_000 });
  if (await alreadyClaimed.count()) {
    return checkOnly
      ? { status: 'already-claimed', balance: await readOfficialBalance(browser, page, trigger) }
      : { status: 'already-claimed' };
  }
  if (await claim.count() !== 1 || !await claim.isEnabled()) throw new Error('无法确认唯一可用的加油站领取按钮。');
  if (checkOnly) return { status: 'eligible', balance: await readOfficialBalance(browser, page, trigger) };

  const before = await readOfficialBalance(browser, page, trigger);
  await page.bringToFront();
  await openAccountMenu(trigger);
  // 头像菜单会盖住领取按钮。通过菜单里的加油站入口打开卡片并收起菜单。
  if (await trigger.getAttribute('aria-expanded') === 'true') {
    if (await menuEntry.count() !== 1) throw new Error('未找到唯一的 Buddy 加油站菜单入口。');
    await menuEntry.click({ timeout: 6_000 });
  }
  await alreadyClaimed.or(claim).first().waitFor({ timeout: 10_000 });
  if (await alreadyClaimed.count()) return { status: 'already-claimed', balance: before };
  await claim.click({ timeout: 6_000 });
  await openAccountMenu(trigger);
  await alreadyClaimed.first().waitFor({ timeout: 9_000 });
  for (let attempt = 0; attempt < 2; attempt++) {
    const after = await readOfficialBalance(browser, page, trigger);
    if (after > before) {
      return { status: 'claimed', before, after, added: Math.round((after - before) * 100) / 100 };
    }
    await wait(1_000);
  }
  throw new Error('已提交一次领取，余额与领取状态暂未同时得到确认，请查看 WorkBuddy 积分明细。');
}

try {
  console.log(JSON.stringify(await claimCredits()));
  process.exit(0); // 断开调试连接并保留 WorkBuddy 窗口。
} catch (error) {
  console.log(JSON.stringify({ status: 'error', message: error.message }));
  process.exit(1);
}
