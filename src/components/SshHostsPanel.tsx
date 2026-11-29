import { useEffect, useState } from 'react';
import { ExternalLink, Plus } from 'lucide-react';
import { REMOTE_CHAT_LOCAL_ORIGIN, type SshHost } from '../../shared/remote-chat';
import { api } from '../api';

const base = '/api/remote-access/ssh-hosts';

async function request<T>(response: Response): Promise<T> {
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'SSH 主机操作失败。');
  return result;
}

function openPairLink(host: SshHost, value: string) {
  if (!host.url || !value.trim()) return;
  try {
    const link = new URL(value.trim());
    const destination = new URL(host.url);
    if (link.origin !== REMOTE_CHAT_LOCAL_ORIGIN || link.username || link.password || link.search ||
      !/^\/remote(?:\/chat\/[\w-]{1,120})?$/.test(link.pathname) || !/^#pair=[A-Za-z0-9_-]{32}$/.test(link.hash)) return;
    destination.pathname = link.pathname;
    destination.hash = link.hash;
    return destination.href;
  } catch { return; }
}

export function SshHostsPanel() {
  const [open, setOpen] = useState(false);
  const [hosts, setHosts] = useState<SshHost[]>([]);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [destination, setDestination] = useState('');
  const [port, setPort] = useState('');
  const [pairingHost, setPairingHost] = useState('');
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  async function load(signal?: AbortSignal) {
    const result = await request<{ hosts: SshHost[] }>(await api.get(base, { cache: 'no-store', signal }));
    if (!signal?.aborted) setHosts(result.hosts);
  }
  useEffect(() => {
    if (!open || busy) return;
    const controller = new AbortController();
    void load(controller.signal).catch(error => { if (!controller.signal.aborted) setError(error.message); });
    const timer = setInterval(() => { if (!document.hidden) void load(controller.signal).catch(() => {}); }, 3000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [open, busy]);

  async function run(id: string, action: () => Promise<unknown>) {
    setBusy(id); setError('');
    try { await action(); await load(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(''); }
  }

  return <details className="border-t border-[var(--tc-edge)] pt-2 text-body" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer py-1 font-medium">SSH 主机</summary>
    {open && <div className="mt-2 space-y-3">
      <p className="text-caption text-[var(--td-text-color-secondary)]">连接后可添加远程仓库并使用主机上的 Agent。首次连接会安装 Clab 运行组件，主机需要 Node.js 22.13+、npm 和 Git。</p>
      {error && <p role="alert" className="whitespace-pre-wrap break-words text-caption text-[var(--td-error-color)]">{error}</p>}
      <ul className="space-y-2">
        {hosts.map(host => {
          const pairUrl = pairingHost === host.id && openPairLink(host, link);
          return <li key={host.id} className="space-y-2 rounded-lg border border-[var(--tc-edge)] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{host.name}</strong>
              <span className="break-all text-caption text-[var(--td-text-color-secondary)]">{host.destination}{host.port ? ` · ${host.port}` : ''}</span>
              <span className="text-caption">{host.url ? '已连接' : host.connecting || busy === host.id ? '处理中…' : '未连接'}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {host.url ? <>
                <a className="tc-btn-secondary" href={host.url} target="_blank" rel="noreferrer"><ExternalLink size={14} />打开工作区</a>
                {!host.managed && <button type="button" disabled={!!busy} className="tc-btn-secondary" onClick={() => {
                  setPairingHost(pairingHost === host.id ? '' : host.id); setLink('');
                }}>配对设备</button>}
                <button type="button" disabled={!!busy} className="tc-btn-secondary" onClick={() => void run(host.id, async () => {
                  await request(await api.post(base + '/' + host.id + '/disconnect'));
                  setPairingHost(''); setLink('');
                })}>断开</button>
              </> : <>
                <button type="button" disabled={!!busy || host.connecting} className="tc-btn-secondary"
                  onClick={() => void run(host.id, async () => request(await api.post(base + '/' + host.id + '/connect', {
                    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'workspace' }),
                  })))}>连接</button>
                <button type="button" disabled={!!busy || host.connecting} className="tc-btn-secondary"
                  onClick={() => void run(host.id, async () => {
                    await request(await api.post(base + '/' + host.id + '/connect'));
                    setPairingHost(host.id); setLink('');
                  })}>连接已有会话</button>
                <button type="button" disabled={!!busy || host.connecting} className="tc-btn-secondary"
                  onClick={() => void run(host.id, async () => request(await api.delete(base + '/' + host.id)))}>移除主机</button>
              </>}
            </div>
            {host.url && pairingHost === host.id && <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-0 flex-1 text-caption">原主机的一次性配对链接
                <input className="tc-input mt-1 block w-full px-2 py-1" type="password" autoComplete="off"
                  value={link} onChange={event => setLink(event.currentTarget.value)} />
              </label>
              {pairUrl && <a className="tc-btn-secondary" href={pairUrl} target="_blank" rel="noreferrer">打开配对页</a>}
              {link.trim() && !pairUrl && <p role="status" className="w-full text-caption">请粘贴原主机以 SSH 转发方式生成的完整链接。</p>}
            </div>}
          </li>;
        })}
      </ul>
      {adding ? <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
        event.preventDefault();
        void run('add', async () => {
          await request(await api.post(base, { headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, destination: destination.trim(), port: port ? Number(port) : undefined }) }));
          setAdding(false); setName(''); setDestination(''); setPort('');
        });
      }}>
        <label className="min-w-24 flex-1 text-caption">名称<input className="tc-input mt-1 block w-full px-2 py-1" required
          maxLength={60} value={name} onChange={event => setName(event.currentTarget.value)} /></label>
        <label className="min-w-36 flex-1 text-caption">SSH 地址或别名<input className="tc-input mt-1 block w-full px-2 py-1"
          placeholder="user@host" required maxLength={200} value={destination} onChange={event => setDestination(event.currentTarget.value)} /></label>
        <label className="text-caption">端口（可选）<input type="number" min={1} max={65535} className="tc-input mt-1 block w-24 px-2 py-1"
          value={port} onChange={event => setPort(event.currentTarget.value)} /></label>
        <button type="submit" className="tc-btn-primary" disabled={!!busy}>保存主机</button>
        <button type="button" className="tc-btn-secondary" disabled={!!busy} onClick={() => setAdding(false)}>取消</button>
      </form> : <button type="button" className="tc-btn-secondary" onClick={() => setAdding(true)}><Plus size={14} />添加 SSH 主机</button>}
    </div>}
  </details>;
}
