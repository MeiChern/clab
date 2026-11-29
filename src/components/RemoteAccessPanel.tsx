import { useEffect, useRef, useState } from 'react';
import { Copy, MonitorSmartphone } from 'lucide-react';
import { PairingQr } from './PairingQr';
import { SshHostsPanel } from './SshHostsPanel';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';
import { api } from '../api';
import { copyText } from '../clipboard';
import { REMOTE_CHAT_LOCAL_ORIGIN, type HostedConnectStatus, type RemoteChatStatus, type RemotePairingLink } from '../../shared/remote-chat';

const json = (body: object) => ({
  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

async function read<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new Error(body?.error || '无法连接 Clab，请重试。');
  return body;
}

async function waitForRelay(status: RemoteChatStatus, signal: AbortSignal) {
  const deadline = AbortSignal.timeout(12_000);
  const bounded = AbortSignal.any([signal, deadline]);
  try {
    while (!status.relay?.online) {
      await new Promise(resolve => setTimeout(resolve, 450));
      const next = await read<RemoteChatStatus>(await api.get('/api/remote-access', { signal: bounded }));
      if (!next.enabled || next.origin !== status.origin) throw new Error('连接设置已变更，请重新生成配对码。');
      status = next;
    }
    return status;
  } catch (error) {
    if (deadline.aborted) throw new Error('原主机暂时连不上远程服务，请稍后重试。');
    throw error;
  }
}

export function RemoteAccessPanel({ sessionId }: { sessionId?: string }) {
  const [hosted, setHosted] = useState<HostedConnectStatus>();
  useEffect(() => {
    const abort = new AbortController();
    void api.get('/api/remote-access/hosted', { signal: abort.signal })
      .then(read<HostedConnectStatus>).then(setHosted).catch(() => {});
    return () => abort.abort();
  }, []);
  return <div className="space-y-4">
    {hosted?.configured ? <>
      <HostedConnectPanel initial={hosted} />
      <SettingDisclosure className="clab-setting-surface" label="其他连接方式">
        <LocalRemoteAccessPanel sessionId={sessionId} />
      </SettingDisclosure>
    </> : <LocalRemoteAccessPanel sessionId={sessionId} />}
    <SshHostsPanel />
  </div>;
}

function HostedConnectPanel({ initial }: { initial: HostedConnectStatus }) {
  const [status, setStatus] = useState(initial);
  const [invitation, setInvitation] = useState<RemotePairingLink>();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState('');
  const [showLink, setShowLink] = useState(false);
  const [expired, setExpired] = useState(false);
  const endpoint = '/api/remote-access/hosted';
  const paired = invitation && status.lastPairing?.id === invitation.id;

  useEffect(() => {
    const abort = new AbortController();
    const timer = setInterval(() => {
      void api.get(endpoint, { signal: abort.signal }).then(read<HostedConnectStatus>).then(setStatus).catch(() => {});
    }, 2000);
    return () => { clearInterval(timer); abort.abort(); };
  }, []);
  useEffect(() => {
    if (!invitation) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, invitation.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [invitation]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setOutcome('');
    try { await action(); }
    catch (error) { setOutcome(error instanceof Error ? error.message : '连接失败，请重试。'); }
    finally { setBusy(false); }
  }

  return <section data-hosted-connect-settings className="space-y-3">
    <h2 className="flex items-center gap-2 text-title font-semibold"><MonitorSmartphone size={17} />跨设备</h2>
    {invitation && !expired && !paired ? (
      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-[var(--tc-edge)] p-3">
        <PairingQr url={invitation.url} />
        <div className="min-w-0 flex-1 basis-44 space-y-2">
          <h3 className="font-medium">用手机相机扫码</h3>
          <p className="text-caption text-[var(--td-text-color-secondary)]">扫码后即可打开会话和任务。配对码有效 10 分钟。</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="tc-btn-secondary" disabled={busy} onClick={async () => {
              if (await copyText(invitation.url)) setOutcome('链接已复制。');
              else setShowLink(true);
            }}><Copy size={14} />复制链接</button>
            <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void run(async () => {
              await read(await api.delete(endpoint + '/pair/' + invitation.id));
              setInvitation(undefined);
            })}>取消邀请</button>
          </div>
          {showLink && <input readOnly aria-label="配对链接" className="tc-input w-full px-2 py-1"
            value={invitation.url} onFocus={event => event.target.select()} />}
        </div>
      </div>
    ) : <>
      <button type="button" className="tc-btn-brand" disabled={!status.online || busy} onClick={() => void run(async () => {
        setInvitation(await read<RemotePairingLink>(await api.post(endpoint + '/pair')));
        setShowLink(false);
        setExpired(false);
      })}>{paired ? '连接新设备' : '连接手机'}</button>
      {paired && <p role="status" className="text-caption">手机已配对</p>}
      {!status.online && <p role="status" className="text-caption">正在连接 Clab 公网入口…</p>}
      {expired && !paired && <p role="status" className="text-caption">二维码已过期</p>}
    </>}
    {outcome && <p role="status" className="text-caption">{outcome}</p>}
    {status.devices.length > 0 && <SettingDisclosure className="clab-setting-surface" label={`已配对的设备（${status.devices.length}）`}>
      <ul className="space-y-1">
        {status.devices.map(device => <li key={device.id} className="flex items-center justify-between gap-2 text-body">
          <span>{device.name} · {new Date(device.pairedAt).toLocaleString()}</span>
          <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void run(async () => {
            setStatus(await read<HostedConnectStatus>(await api.delete(endpoint + '/devices/' + device.id)));
          })}>移除</button>
        </li>)}
      </ul>
    </SettingDisclosure>}
  </section>;
}

function LocalRemoteAccessPanel({ sessionId }: { sessionId?: string }) {
  const [status, setStatus] = useState<RemoteChatStatus | null>(null);
  const [origin, setOrigin] = useState('');
  const [invitation, setInvitation] = useState<RemotePairingLink | null>(null);
  const [expired, setExpired] = useState(false);
  const [showLink, setShowLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [workspace, setWorkspace] = useState(false);
  const [workspaceSession, setWorkspaceSession] = useState(sessionId ?? '');
  const [workspaces, setWorkspaces] = useState<{ id: string; title: string; cwd: string }[]>([]);
  const [previewPort, setPreviewPort] = useState('');
  const [chosenLan, setChosenLan] = useState('');
  const pairingRequest = useRef<AbortController | null>(null);
  const interfaces = status?.lan?.interfaces ?? [];
  const lanAddress = [chosenLan, status?.lan?.address, interfaces[0]?.address]
    .find(address => interfaces.some(item => item.address === address));
  const usingRelay = !!status?.relay && !status.lan?.address && status.origin === status.relay.origin;
  const useSavedConnection = !!status && (status.running || status.origin !== REMOTE_CHAT_LOCAL_ORIGIN || status.devices.length > 0);
  const pairingOrigin = useSavedConnection ? status?.origin : status?.relay?.origin;
  const sshOnly = pairingOrigin === REMOTE_CHAT_LOCAL_ORIGIN;
  const tailnetOnly = !!pairingOrigin && /\.ts\.net(?::\d+)?$/.test(pairingOrigin);
  const lanOnly = !!status?.lan?.address || (!pairingOrigin && !!lanAddress);
  const connectionHint = sshOnly ? '链接可在已建立 SSH 转发的电脑上打开。'
    : tailnetOnly ? '要打开链接，设备需要加入原主机的 Tailscale 网络。'
    : lanOnly ? '扫码设备需要和原主机处在可以互相访问的同一网络。'
    : undefined;
  const paired = invitation && status?.lastPairing?.id === invitation.id ? status.lastPairing : null;
  const waiting = (!!invitation && !expired && !paired) || (usingRelay && !!status?.enabled && !status.relay?.online);
  const disabled = busy || (workspace && !workspaceSession);

  useEffect(() => {
    const abort = new AbortController();
    void api.get('/api/remote-access', { signal: abort.signal }).then(read<RemoteChatStatus>).then(next => {
      if (abort.signal.aborted) return;
      setStatus(next);
      setOrigin(next.lan?.address || next.origin === REMOTE_CHAT_LOCAL_ORIGIN ? '' : next.origin);
    }).catch(error => { if (!abort.signal.aborted) setFeedback(error.message); });
    return () => abort.abort();
  }, []);

  useEffect(() => () => pairingRequest.current?.abort(), []);

  useEffect(() => {
    if (!waiting || busy) return;
    const abort = new AbortController();
    const timer = setInterval(() => {
      void api.get('/api/remote-access', { signal: abort.signal }).then(read<RemoteChatStatus>).then(next => {
        if (!abort.signal.aborted) setStatus(next);
      }).catch(() => {});
    }, 2000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [waiting, busy]);

  useEffect(() => {
    if (!invitation) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, invitation.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [invitation]);

  useEffect(() => {
    if (!workspace) return;
    const abort = new AbortController();
    void api.get('/api/sessions', { signal: abort.signal })
      .then(read<{ sessions?: { id: string; title: string; cwd?: string }[] }>)
      .then(({ sessions }) => {
        if (abort.signal.aborted) return;
        const choices = (sessions ?? []).filter((session): session is { id: string; title: string; cwd: string } => !!session.cwd);
        setWorkspaces(choices);
        setWorkspaceSession(previous => choices.some(session => session.id === previous) ? previous : choices[0]?.id ?? '');
      }).catch(error => { if (!abort.signal.aborted) setFeedback(error.message); });
    return () => abort.abort();
  }, [workspace]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setFeedback('');
    try { await action(); }
    catch (error) { setFeedback(error instanceof Error ? error.message : '连接失败，请重试。'); }
    finally { setBusy(false); }
  }

  async function saveConnection(configuration: { enabled: boolean; lanAddress?: string; origin?: string }) {
    const next = await read<RemoteChatStatus>(await api.put('/api/remote-access', json(configuration)));
    setStatus(next);
    setInvitation(null);
    return next;
  }

  async function withdrawInvitation() {
    if (invitation && !expired && !paired) {
      await read(await api.delete('/api/remote-access/pair/' + invitation.id));
    }
    setInvitation(null);
    setExpired(false);
  }

  function connectDevice() {
    if (!status || pairingRequest.current) return;
    const request = new AbortController();
    pairingRequest.current = request;
    void run(async () => {
      try {
        let ready = status;
        if (!ready.running) {
          if (useSavedConnection) ready = await saveConnection({ enabled: true });
          else if (status.relay) ready = await saveConnection({ enabled: true, origin: status.relay.origin });
          else if (lanAddress) ready = await saveConnection({ enabled: true, lanAddress });
          else throw new Error('原主机当前没有可用的连接，请接入网络后重试。');
        }
        if (!ready.lan?.address && ready.relay?.origin === ready.origin && !ready.relay?.online) {
          ready = await waitForRelay(ready, request.signal);
          setStatus(ready);
        }
        const next = await read<RemotePairingLink>(await api.post('/api/remote-access/pair', {
          ...json({
            sessionId: workspace ? workspaceSession : sessionId,
            workspace,
            previewPort: workspace && previewPort.trim() ? Number(previewPort) : undefined,
          }),
          signal: request.signal,
        }));
        setShowLink(false);
        setExpired(false);
        setInvitation(next);
      } finally {
        pairingRequest.current = null;
      }
    });
  }

  return (
    <section data-remote-access-settings className="space-y-3">
      <div>
        <h2 className="flex items-center gap-2 text-title font-semibold"><MonitorSmartphone size={17} />跨设备</h2>
        <p className="mt-1 text-body text-[var(--td-text-color-secondary)]">在手机或另一台电脑上查看任务、继续聊天。</p>
      </div>

      {paired ? <p role="status" className="rounded-lg bg-[var(--tc-surface-chrome)] px-3 py-2 text-body">{paired.deviceName} 已配对</p>
        : invitation && !expired ? (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3 rounded-xl border border-[var(--tc-edge)] p-3">
            {!sshOnly && <PairingQr url={invitation.url} />}
            <div className="min-w-0 flex-1 basis-44 space-y-2">
              <h3 className="font-medium">{sshOnly ? '复制到另一台电脑' : '用手机扫码'}</h3>
              <p className="text-caption text-[var(--td-text-color-secondary)]">{connectionHint} 配对链接在 10 分钟内有效。</p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="tc-btn-secondary" disabled={busy} onClick={async () => {
                  if (await copyText(invitation.url)) setFeedback('链接已复制。');
                  else setShowLink(true);
                }}><Copy size={14} />复制链接</button>
                <button type="button" disabled={busy} className="tc-btn-secondary" onClick={() => void run(withdrawInvitation)}>取消邀请</button>
              </div>
              {showLink && <input aria-label="配对链接" readOnly value={invitation.url}
                onFocus={event => event.target.select()} className="tc-input block w-full px-2 py-1" />}
              {status?.lan?.fingerprint && <SettingDisclosure className="text-caption text-[var(--td-text-color-secondary)]" label="第一次打开提示证书？">
                <p className="mt-1">核对浏览器里的 SHA-256 指纹与下面一致后继续。</p>
                <code className="mt-1 block select-all break-all">{status.lan.fingerprint}</code>
              </SettingDisclosure>}
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="tc-btn-brand" disabled={!status || disabled} onClick={connectDevice}>
              {busy ? '正在准备…' : expired ? '重新生成链接' : '连接设备'}
            </button>
            {expired && <span className="text-caption text-[var(--td-text-color-secondary)]">配对链接已过期</span>}
          </div>
        )}

      {paired && <button type="button" className="tc-btn-secondary" disabled={disabled} onClick={connectDevice}>连接新设备</button>}
      {(!invitation || expired) && connectionHint && <p className="text-caption text-[var(--td-text-color-secondary)]">{connectionHint}</p>}

      {feedback && <p role="status" className="text-caption text-[var(--td-text-color-secondary)]">{feedback}</p>}

      <SettingDisclosure className="clab-setting-surface text-body" label="项目权限">
        <div className="space-y-2 pt-1">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={workspace} disabled={busy} onChange={event => {
              const next = event.target.checked;
              void run(async () => { await withdrawInvitation(); setWorkspace(next); });
            }} />
            允许新设备查看和操作项目
          </label>
          {workspace && <>
            <p className="text-caption text-[var(--td-text-color-secondary)]">设备可在所选工作目录读写文件，并以原主机账号运行终端。</p>
            <div>
              工作目录
              <EnumSelect label="工作目录" size="field" value={workspaceSession} disabled={busy} onChange={next => {
                void run(async () => { await withdrawInvitation(); setWorkspaceSession(next); });
              }} options={[{ value: '', label: '选择绑定了目录的会话' },
                ...workspaces.map(item => ({ value: item.id, label: `${item.title} · ${item.cwd}`, hint: item.cwd }))]} />
            </div>
          </>}
        </div>
      </SettingDisclosure>

      {!!status?.devices.length && <SettingDisclosure className="clab-setting-surface text-body" label={`已配对的设备（${status.devices.length}）`} onToggle={event => {
        if (event.currentTarget.open && !busy) void api.get('/api/remote-access').then(read<RemoteChatStatus>).then(setStatus).catch(() => {});
      }}>
        <ul aria-label="已配对的设备" className="mt-1 space-y-1">
          {status.devices.map(device => <li key={device.id} className="flex items-center justify-between gap-2 px-2 py-1">
            <span className="truncate" title={device.workspace?.root}>{device.name}{device.workspace ? ' · 可操作项目' : ''}</span>
            <button type="button" className="tc-btn-secondary shrink-0" disabled={busy} aria-label={'移除 ' + device.name}
              onClick={() => void run(async () => {
                setStatus(await read<RemoteChatStatus>(await api.delete('/api/remote-access/devices/' + device.id)));
                if (paired?.deviceName === device.name) setInvitation(null);
              })}>移除</button>
          </li>)}
        </ul>
      </SettingDisclosure>}

      {status && <SettingDisclosure className="clab-setting-surface text-body" label="连接设置" onToggle={event => {
        if (event.currentTarget.open && !busy) void api.get('/api/remote-access').then(read<RemoteChatStatus>).then(setStatus).catch(() => {});
      }}>
        <div className="space-y-3 pt-2">
          <div>本机网络
            <EnumSelect label="本机网络" size="field" value={lanAddress ?? ''} disabled={busy || !interfaces.length}
              onChange={setChosenLan} options={interfaces.length
                ? interfaces.map(item => ({ value: item.address, label: `${item.name} · ${item.address}` }))
                : [{ value: '', label: '当前没有可用网络' }]} />
          </div>
          {lanAddress && <button type="button" className="tc-btn-secondary" disabled={busy || (status.running && status.lan?.address === lanAddress)}
            onClick={() => {
              if (status.devices.length && status.lan?.address !== lanAddress &&
                !window.confirm('更改连接后，已有设备需要重新配对。')) return;
              void run(async () => { await saveConnection({ enabled: true, lanAddress }); });
            }}>使用此网络</button>}
          {workspace && <label className="block">开发预览端口（选填）
            <input value={previewPort} disabled={busy} onChange={event => {
              const next = event.target.value;
              void run(async () => { await withdrawInvitation(); setPreviewPort(next); });
            }}
              type="number" min={1024} max={65535} placeholder="例如 5173" className="tc-input mt-1 block w-32 px-3 py-1.5" />
          </label>}
          <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
            event.preventDefault();
            const target = origin.trim() || REMOTE_CHAT_LOCAL_ORIGIN;
            if (target !== status.origin && status.devices.length &&
              !window.confirm('更改地址后，已有设备需要重新配对。')) return;
            void run(async () => { await saveConnection({ enabled: true, origin: target }); });
          }}>
            <label className="min-w-0 flex-1 basis-52">已有 HTTPS 地址
              <input value={origin} onChange={event => setOrigin(event.target.value)}
                placeholder="留空使用 SSH 转发" className="tc-input mt-1 w-full px-3 py-1.5" />
            </label>
            <button type="submit" disabled={busy} className="tc-btn-secondary">{origin.trim() ? '使用此地址' : '使用 SSH 转发'}</button>
          </form>
          <div className="flex flex-wrap items-center gap-2">
            {status.relay && <button type="button" className="tc-btn-secondary" disabled={busy || usingRelay}
              onClick={() => {
                if (status.devices.length && !window.confirm('切换后，已有设备需要重新配对。')) return;
                void run(async () => { await saveConnection({ enabled: true, origin: status.relay?.origin }); });
              }}>启用 Clab 中继</button>}
            {usingRelay && <span role="status" className="text-caption">{status.relay?.online ? '已连接中继' : '正在连接中继…'}</span>}
            {status.enabled && <button type="button" className="tc-btn-secondary" disabled={busy}
              onClick={() => void run(async () => { await saveConnection({ enabled: false }); })}>关闭远程连接</button>}
          </div>
        </div>
      </SettingDisclosure>}
    </section>
  );
}

