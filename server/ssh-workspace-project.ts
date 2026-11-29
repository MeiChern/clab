import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { dataDirPath } from './paths.js';
import { git } from './worktree.js';

const pending = new Map<string, Promise<string>>();

function cloneTarget(input: unknown) {
  const source = typeof input === 'string' ? input.trim() : '';
  if (source.length > 2048 || /[\x00-\x20\x7f\\]/.test(source)) throw new Error('请输入有效的 Git 仓库地址。');
  const scp = /^([A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+):([A-Za-z0-9_./-]+)$/.exec(source);
  let remotePath = scp?.[2];
  if (!remotePath) {
    const url = URL.canParse(source) ? new URL(source) : undefined;
    if (!url?.hostname || !['https:', 'ssh:'].includes(url.protocol) || url.password ||
      (url.protocol === 'https:' && url.username) || url.hash || url.search) throw new Error('请使用 HTTPS 或 SSH 仓库地址。');
    remotePath = url.pathname;
  }
  const name = path.posix.basename(remotePath).replace(/\.git$/i, '');
  if (!/^[a-z0-9_][\w.-]{0,79}$/i.test(name)) throw new Error('无法从地址确定仓库名称。');
  return { source, name };
}

export async function cloneSshWorkspaceProject(input: unknown) {
  const { source, name } = cloneTarget(input);
  const existing = pending.get(source);
  if (existing) return existing;
  const create = (async () => {
    const parent = path.join(dataDirPath, 'repositories');
    await mkdir(parent, { recursive: true });
    const key = createHash('sha256').update(source).digest('hex').slice(0, 12);
    const directory = path.join(parent, `${name}-${key}`);
    const origin = await git(['remote', 'get-url', 'origin'], directory);
    if (origin.ok && origin.stdout.trim() === source) return await realpath(directory);
    const staging = await mkdtemp(path.join(parent, '.clone-'));
    try {
      const cloned = await git(['-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never', 'clone', '--', source, staging], parent, undefined, 120_000);
      if (!cloned.ok) throw new Error(cloned.stderr.trim().slice(0, 1400) || '克隆失败。请检查主机的 Git 凭据和网络。');
      await rename(staging, directory);
      return await realpath(directory);
    } finally {
      if (path.dirname(staging) === parent) await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  })();
  pending.set(source, create);
  try { return await create; } finally { pending.delete(source); }
}
