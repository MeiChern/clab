import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Button,
  Input,
  MessagePlugin,
  Popconfirm,
  Switch,
  Textarea,
} from 'tdesign-react';
import {
  Check,
  CircleAlert,
  Copy,
  LoaderCircle,
  PencilLine,
  Plus,
  RefreshCw,
  Send,
  Server,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useTranslation } from '../i18n';
import { api } from '../api';

interface A2APeerSkill {
  id: string;
  name: string;
  description?: string;
  tags: string[];
}

interface A2APeerCard {
  name: string;
  description?: string;
  version?: string;
  skills: A2APeerSkill[];
}

interface A2APeer {
  id: string;
  name: string;
  url: string;
  hasToken: boolean;
  card: A2APeerCard | null;
  lastProbeAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface A2AConfig {
  enabled: boolean;
  host: string;
  port: number;
  publicUrl: string;
  token: string;
  allowAgents: string[];
}

interface A2AStatus {
  enabled: boolean;
  running: boolean;
  host: string;
  port: number;
  node: string;
  endpoint: string;
  cardUrl: string;
  startedAt: string | null;
  error: string | null;
}

interface LocalAgent {
  id: string;
  name: string;
}

interface PeerDraft {
  id?: string;
  name: string;
  url: string;
  token: string;
}

interface RemoteEvent {
  type: 'task' | 'status' | 'artifact' | 'done' | 'error';
  taskId?: string;
  state?: string;
  text?: string;
  name?: string;
  message?: string;
}

interface ReceivedTask {
  id: string;
  contextId: string;
  state: number;
  stateLabel: string;
  statusTimestamp: string | null;
  updatedAt: number;
  title: string;
  agentId: string | null;
  prompt: string;
  artifactText: string | null;
}

interface OutgoingTask {
  id: string;
  peerId: string;
  peerName: string;
  remoteTaskId: string | null;
  skill: string;
  agentId: string | null;
  prompt: string;
  state: string;
  artifactText: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

const TASK_STATE_LABEL: Record<string, string> = {
  submitted: '已提交',
  working: '执行中',
  completed: '已完成',
  failed: '失败',
  canceled: '已取消',
  rejected: '已拒绝',
  'input-required': '等待补充输入',
  'auth-required': '需要认证',
  interrupted: '已中断',
  unknown: '未知',
};

const PERMISSION_MODES = [
  { value: 'default', label: '默认（每次询问）' },
  { value: 'acceptEdits', label: '接受编辑' },
  { value: 'plan', label: '只读计划' },
  { value: 'bypassPermissions', label: '跳过确认' },
];

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="block text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
      <span className="mb-1 block font-medium">{label}</span>
      {children}
      {hint && (
        <span
          className="mt-1 block text-caption"
          style={{ color: 'var(--td-text-color-placeholder)' }}
        >
          {hint}
        </span>
      )}
    </div>
  );
}

function Card({ children }: { children: ReactNode }) {
  return (
    <div
      className="rounded-xl border p-4"
      style={{
        borderColor: 'var(--tc-divider)',
        backgroundColor: 'var(--td-bg-color-container)',
      }}
    >
      {children}
    </div>
  );
}

function StatusPill({
  running,
  error,
}: {
  running: boolean;
  error: string | null;
}) {
  const ok = running && !error;
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption"
      style={{
        color: ok ? 'var(--td-success-color)' : error ? 'var(--td-error-color)' : 'var(--td-text-color-secondary)',
        backgroundColor: ok
          ? 'var(--td-success-color-1)'
          : error
            ? 'var(--td-error-color-1)'
            : 'var(--td-bg-color-component)',
      }}
    >
      <span
        className="h-1.5 w-1.5 rounded-full"
        style={{
          backgroundColor: ok
            ? 'var(--td-success-color)'
            : error
              ? 'var(--td-error-color)'
              : 'var(--td-text-color-placeholder)',
        }}
      />
      {ok ? '运行中' : error ? '启动失败' : '未启动'}
    </span>
  );
}

export function CollaborationPanel() {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [config, setConfig] = useState<A2AConfig | null>(null);
  const [status, setStatus] = useState<A2AStatus | null>(null);
  const [peers, setPeers] = useState<A2APeer[]>([]);
  const [localAgents, setLocalAgents] = useState<LocalAgent[]>([]);
  const [receivedTasks, setReceivedTasks] = useState<ReceivedTask[]>([]);
  const [outgoingTasks, setOutgoingTasks] = useState<OutgoingTask[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [savingNode, setSavingNode] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [peerDraft, setPeerDraft] = useState<PeerDraft | null>(null);
  const [savingPeer, setSavingPeer] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [selectedPeerId, setSelectedPeerId] = useState('');
  const [remoteSkill, setRemoteSkill] = useState<'run_agent' | 'knowledge_query'>('run_agent');
  const [remoteScope, setRemoteScope] = useState('all');
  const [remoteAgent, setRemoteAgent] = useState('');
  const [remotePrompt, setRemotePrompt] = useState('');
  const [remoteCwd, setRemoteCwd] = useState('');
  const [remoteModel, setRemoteModel] = useState('');
  const [remotePermission, setRemotePermission] = useState('default');
  const [taskRunning, setTaskRunning] = useState(false);
  const [taskState, setTaskState] = useState<string>('unknown');
  const [taskStatusText, setTaskStatusText] = useState('');
  const [taskArtifact, setTaskArtifact] = useState('');
  const [taskError, setTaskError] = useState<string | null>(null);
  const taskAbortRef = useRef<AbortController | null>(null);

  const loadHistory = useCallback(async () => {
    setHistoryBusy(true);
    try {
      const [receivedRes, outgoingRes] = await Promise.all([
        api.get('/api/a2a/tasks?limit=30'),
        api.get('/api/a2a/outgoing?limit=30'),
      ]);
      if (receivedRes.ok) {
        const data = (await receivedRes.json()) as { tasks?: ReceivedTask[] };
        setReceivedTasks(Array.isArray(data.tasks) ? data.tasks : []);
      }
      if (outgoingRes.ok) {
        const data = (await outgoingRes.json()) as { tasks?: OutgoingTask[] };
        setOutgoingTasks(Array.isArray(data.tasks) ? data.tasks : []);
      }
    } catch {
      /* 历史是增强信息，不阻断配置面板 */
    } finally {
      setHistoryBusy(false);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [statusRes, peersRes, agentsRes] = await Promise.all([
        api.get('/api/a2a/status'),
        api.get('/api/a2a/peers'),
        api.get('/api/agents'),
      ]);
      if (!statusRes.ok) throw new Error(`状态接口 HTTP ${statusRes.status}`);
      if (!peersRes.ok) throw new Error(`对端接口 HTTP ${peersRes.status}`);
      const statusData = (await statusRes.json()) as {
        config: A2AConfig;
        status: A2AStatus;
      };
      const peersData = (await peersRes.json()) as { peers: A2APeer[] };
      setConfig(statusData.config);
      setStatus(statusData.status);
      setPeers(Array.isArray(peersData.peers) ? peersData.peers : []);
      if (agentsRes.ok) {
        const agentData = (await agentsRes.json()) as
          | LocalAgent[]
          | { agents?: LocalAgent[] };
        const list = Array.isArray(agentData)
          ? agentData
          : Array.isArray(agentData.agents)
            ? agentData.agents
            : [];
        setLocalAgents(
          list
            .filter(a => a && typeof a.id === 'string')
            .map(a => ({ id: a.id, name: a.name || a.id }))
        );
      }
    } catch (err) {
      setLoadError((err as Error).message || '加载 A2A 配置失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    void loadHistory();
  }, [load, loadHistory]);

  useEffect(() => {
    if (!selectedPeerId && peers.length > 0) setSelectedPeerId(peers[0].id);
    if (selectedPeerId && !peers.some(p => p.id === selectedPeerId)) {
      setSelectedPeerId(peers[0]?.id ?? '');
    }
  }, [peers, selectedPeerId]);

  const selectedPeer = useMemo(
    () => peers.find(p => p.id === selectedPeerId) ?? null,
    [peers, selectedPeerId]
  );

  const patchConfig = (patch: Partial<A2AConfig>) => {
    setConfig(prev => (prev ? { ...prev, ...patch } : prev));
  };

  const toggleAllowAgent = (id: string) => {
    if (!config) return;
    const has = config.allowAgents.includes(id);
    patchConfig({
      allowAgents: has
        ? config.allowAgents.filter(x => x !== id)
        : [...config.allowAgents, id],
    });
  };

  const saveNode = async () => {
    if (!config) return;
    setSavingNode(true);
    try {
      const res = await api.put('/api/a2a/config', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: config.enabled,
          host: config.host,
          port: Number(config.port),
          publicUrl: config.publicUrl,
          allowAgents: config.allowAgents,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        config?: A2AConfig;
        status?: A2AStatus;
      };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.config) setConfig(data.config);
      if (data.status) setStatus(data.status);
      if (data.status?.error) MessagePlugin.warning(data.status.error);
      else MessagePlugin.success(t('settings.collab.saved'));
    } catch (err) {
      MessagePlugin.error((err as Error).message || '保存失败');
    } finally {
      setSavingNode(false);
    }
  };

  const rotateToken = async () => {
    setRotating(true);
    try {
      const res = await api.post('/api/a2a/token/rotate');
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        config?: A2AConfig;
        status?: A2AStatus;
      };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.config) setConfig(data.config);
      if (data.status) setStatus(data.status);
      MessagePlugin.success(t('settings.collab.tokenRotated'));
    } catch (err) {
      MessagePlugin.error((err as Error).message || '轮换失败');
    } finally {
      setRotating(false);
    }
  };

  const copyText = async (text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      MessagePlugin.success(t('settings.collab.copied'));
    } catch {
      MessagePlugin.error(t('settings.collab.copyFailed'));
    }
  };

  const savePeer = async () => {
    if (!peerDraft) return;
    if (!peerDraft.url.trim()) {
      MessagePlugin.warning(t('settings.collab.peerUrlRequired'));
      return;
    }
    setSavingPeer(true);
    try {
      const payload: Record<string, unknown> = {
        name: peerDraft.name,
        url: peerDraft.url,
      };
      if (peerDraft.id) payload.id = peerDraft.id;
      // 编辑时留空 = 不修改已保存的令牌；新增时留空 = 无鉴权对端。
      if (!peerDraft.id || peerDraft.token.trim()) payload.token = peerDraft.token;
      const res = await api.post('/api/a2a/peers', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        peer?: A2APeer;
      };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.peer) {
        setPeers(prev => {
          const exists = prev.some(p => p.id === data.peer!.id);
          return exists
            ? prev.map(p => (p.id === data.peer!.id ? data.peer! : p))
            : [...prev, data.peer!];
        });
        setSelectedPeerId(data.peer.id);
      }
      setPeerDraft(null);
      MessagePlugin.success(t('settings.collab.peerSaved'));
    } catch (err) {
      MessagePlugin.error((err as Error).message || '保存对端失败');
    } finally {
      setSavingPeer(false);
    }
  };

  const probePeer = async (peer: A2APeer) => {
    setProbingId(peer.id);
    try {
      const res = await api.post(`/api/a2a/peers/${peer.id}/probe`);
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        peer?: A2APeer;
      };
      if (data.peer) {
        setPeers(prev => prev.map(p => (p.id === data.peer!.id ? data.peer! : p)));
      }
      if (data.ok) MessagePlugin.success(t('settings.collab.probeOk'));
      else MessagePlugin.warning(data.error || t('settings.collab.probeFailed'));
    } catch (err) {
      MessagePlugin.error((err as Error).message || '探测失败');
    } finally {
      setProbingId(null);
    }
  };

  const deletePeer = async (id: string) => {
    setDeletingId(id);
    try {
      const res = await api.delete(`/api/a2a/peers/${id}`);
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setPeers(prev => prev.filter(p => p.id !== id));
      if (selectedPeerId === id) setSelectedPeerId('');
      MessagePlugin.success(t('settings.collab.peerDeleted'));
    } catch (err) {
      MessagePlugin.error((err as Error).message || '删除失败');
    } finally {
      setDeletingId(null);
    }
  };

  const cancelReceivedTask = async (id: string) => {
    try {
      const res = await api.post(`/api/a2a/tasks/${id}/cancel`);
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      MessagePlugin.success('已请求中止本机任务');
      void loadHistory();
    } catch (err) {
      MessagePlugin.warning((err as Error).message || '中止失败');
    }
  };

  const stopTask = () => {
    taskAbortRef.current?.abort();
    setTaskRunning(false);
    setTaskState('canceled');
    setTaskStatusText('已停止等待远程任务');
  };

  const sendTask = async () => {
    if (!selectedPeer) {
      MessagePlugin.warning(t('settings.collab.needPeer'));
      return;
    }
    if (remoteSkill === 'run_agent' && !remoteAgent.trim()) {
      MessagePlugin.warning(t('settings.collab.needAgent'));
      return;
    }
    if (!remotePrompt.trim()) {
      MessagePlugin.warning(t('settings.collab.needPrompt'));
      return;
    }

    const controller = new AbortController();
    taskAbortRef.current = controller;
    setTaskRunning(true);
    setTaskState('submitted');
    setTaskStatusText('');
    setTaskArtifact('');
    setTaskError(null);

    const handleEvent = (event: RemoteEvent) => {
      if (event.type === 'status' || event.type === 'task') {
        if (event.state) setTaskState(event.state);
        if (event.text) setTaskStatusText(event.text);
      } else if (event.type === 'artifact') {
        if (event.text) setTaskArtifact(event.text);
      } else if (event.type === 'done') {
        if (event.state) setTaskState(event.state);
        if (event.text) setTaskArtifact(event.text);
        setTaskRunning(false);
      } else if (event.type === 'error') {
        setTaskError(event.message || '远程任务失败');
        setTaskState('failed');
        setTaskRunning(false);
      }
    };

    try {
      const res = await api.post(`/api/a2a/peers/${selectedPeer.id}/tasks`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: remotePrompt,
          skill: remoteSkill,
          agentId: remoteSkill === 'run_agent' ? remoteAgent : undefined,
          scope: remoteSkill === 'knowledge_query' ? remoteScope : undefined,
          cwd: remoteSkill === 'run_agent' ? remoteCwd.trim() || undefined : undefined,
          model: remoteSkill === 'run_agent' ? remoteModel.trim() || undefined : undefined,
          permissionMode: remoteSkill === 'run_agent' ? remotePermission : undefined,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (!res.body) throw new Error('响应没有可读流');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let at = buffer.indexOf('\n\n');
        while (at >= 0) {
          const chunk = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              handleEvent(JSON.parse(raw) as RemoteEvent);
            } catch {
              // 心跳/非 JSON 行忽略
            }
          }
          at = buffer.indexOf('\n\n');
        }
      }
    } catch (err) {
      if (controller.signal.aborted) {
        setTaskState('canceled');
        setTaskStatusText('已停止等待远程任务');
      } else {
        setTaskError((err as Error).message || '远程任务失败');
        setTaskState('failed');
      }
    } finally {
      if (taskAbortRef.current === controller) taskAbortRef.current = null;
      setTaskRunning(false);
      void loadHistory();
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-8 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
        <LoaderCircle className="h-4 w-4 animate-spin" />
        {t('settings.collab.loading')}
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="space-y-3 py-6">
        <div className="flex items-center gap-2 text-sm" style={{ color: 'var(--td-error-color)' }}>
          <CircleAlert className="h-4 w-4" />
          {loadError}
        </div>
        <Button variant="outline" icon={<RefreshCw />} onClick={() => void load()}>
          {t('settings.collab.retry')}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-8" data-a2a-panel>
      <section>
        <div className="flex items-start justify-between gap-4">
          <div>
            <span className="tc-eyebrow mb-1 block">A2A / LOCAL NODE</span>
            <h2 className="tc-section-title">{t('settings.collab.nodeTitle')}</h2>
            <p className="mt-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('settings.collab.nodeHint')}
            </p>
          </div>
          <StatusPill running={!!status?.running} error={status?.error ?? null} />
        </div>

        <Card>
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                <Server className="h-4 w-4" />
                {t('settings.collab.enabled')}
              </div>
              <p className="mt-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {t('settings.collab.enabledHint')}
              </p>
            </div>
            <Switch
              value={!!config?.enabled}
              onChange={v => patchConfig({ enabled: !!v })}
              aria-label={t('settings.collab.enabled')}
            />
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <Field label={t('settings.collab.host')} hint={t('settings.collab.hostHint')}>
              <Input
                value={config?.host ?? ''}
                onChange={v => patchConfig({ host: String(v) })}
                placeholder="127.0.0.1"
              />
            </Field>
            <Field label={t('settings.collab.port')} hint={t('settings.collab.portHint')}>
              <Input
                type="number"
                value={String(config?.port ?? 43110)}
                onChange={v => patchConfig({ port: Number(v) || 0 })}
                placeholder="43110"
              />
            </Field>
            <Field label={t('settings.collab.publicUrl')} hint={t('settings.collab.publicUrlHint')}>
              <Input
                value={config?.publicUrl ?? ''}
                onChange={v => patchConfig({ publicUrl: String(v) })}
                placeholder="http://100.64.0.12:43110"
              />
            </Field>
            <div className="flex items-end">
              <Button theme="primary" loading={savingNode} onClick={() => void saveNode()}>
                {t('settings.collab.save')}
              </Button>
            </div>
          </div>

          <div className="mt-4">
            <div className="text-caption font-medium" style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('settings.collab.allowAgents')}
            </div>
            <p className="mt-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {t('settings.collab.allowAgentsHint')}
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => patchConfig({ allowAgents: [] })}
                className="rounded-full border px-2.5 py-1 text-caption"
                style={{
                  borderColor: (config?.allowAgents.length ?? 0) === 0 ? 'var(--td-brand-color)' : 'var(--tc-divider)',
                  color: (config?.allowAgents.length ?? 0) === 0 ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)',
                  backgroundColor: (config?.allowAgents.length ?? 0) === 0 ? 'var(--td-brand-color-light)' : 'transparent',
                }}
              >
                {t('settings.collab.allowAll')}
              </button>
              {localAgents.map(agent => {
                const active = config?.allowAgents.includes(agent.id) ?? false;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    onClick={() => toggleAllowAgent(agent.id)}
                    className="rounded-full border px-2.5 py-1 text-caption"
                    style={{
                      borderColor: active ? 'var(--td-brand-color)' : 'var(--tc-divider)',
                      color: active ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)',
                      backgroundColor: active ? 'var(--td-brand-color-light)' : 'transparent',
                    }}
                  >
                    {active && <Check className="mr-1 inline h-3 w-3" />}
                    {agent.name}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-5 space-y-2 border-t pt-4" style={{ borderColor: 'var(--tc-divider)' }}>
            <Field label={t('settings.collab.token')} hint={t('settings.collab.tokenHint')}>
              <div className="flex gap-2">
                <Input
                  readonly
                  value={config?.token ? `${config.token.slice(0, 6)}…${config.token.slice(-4)}` : ''}
                  style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}
                />
                <Button
                  variant="outline"
                  icon={<Copy />}
                  onClick={() => void copyText(config?.token ?? '')}
                >
                  {t('settings.collab.copy')}
                </Button>
                <Popconfirm
                  content={t('settings.collab.rotateConfirm')}
                  onConfirm={() => void rotateToken()}
                >
                  <Button variant="outline" loading={rotating} icon={<RefreshCw />}>
                    {t('settings.collab.rotate')}
                  </Button>
                </Popconfirm>
              </div>
            </Field>

            <div className="grid gap-2 sm:grid-cols-2">
              <Field label={t('settings.collab.endpoint')}>
                <div className="flex gap-1">
                  <Input readonly value={status?.endpoint ?? ''} />
                  <Button variant="text" icon={<Copy />} onClick={() => void copyText(status?.endpoint ?? '')} />
                </div>
              </Field>
              <Field label={t('settings.collab.cardUrl')}>
                <div className="flex gap-1">
                  <Input readonly value={status?.cardUrl ?? ''} />
                  <Button variant="text" icon={<Copy />} onClick={() => void copyText(status?.cardUrl ?? '')} />
                </div>
              </Field>
            </div>
          </div>
        </Card>
      </section>

      <section>
        <div className="flex items-start justify-between gap-3">
          <div>
            <span className="tc-eyebrow mb-1 block">A2A / PEERS</span>
            <h2 className="tc-section-title">{t('settings.collab.peersTitle')}</h2>
            <p className="mt-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('settings.collab.peersHint')}
            </p>
          </div>
          {!peerDraft && (
            <Button
              variant="outline"
              icon={<Plus />}
              onClick={() => setPeerDraft({ name: '', url: '', token: '' })}
            >
              {t('settings.collab.addPeer')}
            </Button>
          )}
        </div>

        <div className="mt-3 space-y-2">
          {peerDraft && (
            <Card>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('settings.collab.peerName')}>
                  <Input
                    value={peerDraft.name}
                    onChange={v => setPeerDraft({ ...peerDraft, name: String(v) })}
                    placeholder={t('settings.collab.peerNamePlaceholder')}
                  />
                </Field>
                <Field label={t('settings.collab.peerUrl')} hint={t('settings.collab.peerUrlHint')}>
                  <Input
                    value={peerDraft.url}
                    onChange={v => setPeerDraft({ ...peerDraft, url: String(v) })}
                    placeholder="http://100.64.0.12:43110"
                  />
                </Field>
                <Field
                  label={t('settings.collab.peerToken')}
                  hint={peerDraft.id ? t('settings.collab.peerTokenKeep') : t('settings.collab.peerTokenHint')}
                >
                  <Input
                    type="password"
                    value={peerDraft.token}
                    onChange={v => setPeerDraft({ ...peerDraft, token: String(v) })}
                    placeholder={peerDraft.id ? '••••••••' : ''}
                  />
                </Field>
              </div>
              <div className="mt-3 flex gap-2">
                <Button theme="primary" loading={savingPeer} onClick={() => void savePeer()}>
                  {peerDraft.id ? t('settings.collab.updatePeer') : t('settings.collab.addPeer')}
                </Button>
                <Button variant="outline" onClick={() => setPeerDraft(null)}>
                  {t('settings.collab.cancel')}
                </Button>
              </div>
            </Card>
          )}

          {peers.length === 0 && !peerDraft && (
            <Card>
              <div className="flex items-start gap-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                <WifiOff className="mt-0.5 h-4 w-4 shrink-0" />
                {t('settings.collab.noPeers')}
              </div>
            </Card>
          )}

          {peers.map(peer => (
            <Card key={peer.id}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                      {peer.name}
                    </span>
                    <span
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption"
                      style={{
                        color: peer.lastError
                          ? 'var(--td-error-color)'
                          : peer.lastProbeAt
                            ? 'var(--td-success-color)'
                            : 'var(--td-text-color-secondary)',
                        backgroundColor: peer.lastError
                          ? 'var(--td-error-color-1)'
                          : peer.lastProbeAt
                            ? 'var(--td-success-color-1)'
                            : 'var(--td-bg-color-component)',
                      }}
                    >
                      {peer.lastError ? <WifiOff className="h-3 w-3" /> : <Wifi className="h-3 w-3" />}
                      {peer.lastError ? '不可访问' : peer.lastProbeAt ? '可访问' : '未探测'}
                    </span>
                    {peer.hasToken && (
                      <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                        {t('settings.collab.tokenSaved')}
                      </span>
                    )}
                  </div>
                  <div
                    className="mt-1 truncate text-caption"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                    title={peer.url}
                  >
                    {peer.url}
                  </div>
                  {peer.card && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {peer.card.skills.slice(0, 6).map(skill => (
                        <span
                          key={`${peer.id}-${skill.id || skill.name}`}
                          className="rounded bg-[var(--td-bg-color-component)] px-1.5 py-0.5 text-caption"
                          style={{ color: 'var(--td-text-color-secondary)' }}
                          title={skill.description}
                        >
                          {skill.name}
                        </span>
                      ))}
                    </div>
                  )}
                  {peer.lastError && (
                    <div className="mt-2 text-caption" style={{ color: 'var(--td-error-color)' }}>
                      {peer.lastError}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button
                    size="small"
                    variant="outline"
                    loading={probingId === peer.id}
                    icon={<RefreshCw />}
                    onClick={() => void probePeer(peer)}
                  >
                    {t('settings.collab.probe')}
                  </Button>
                  <Button
                    size="small"
                    variant="text"
                    icon={<PencilLine />}
                    aria-label={t('settings.collab.editPeer')}
                    onClick={() =>
                      setPeerDraft({ id: peer.id, name: peer.name, url: peer.url, token: '' })
                    }
                  />
                  <Popconfirm
                    content={t('settings.collab.deleteConfirm')}
                    onConfirm={() => void deletePeer(peer.id)}
                  >
                    <Button
                      size="small"
                      variant="text"
                      loading={deletingId === peer.id}
                      icon={<Trash2 />}
                      aria-label={t('settings.collab.deletePeer')}
                    />
                  </Popconfirm>
                </div>
              </div>
            </Card>
          ))}
        </div>
      </section>

      <section>
        <span className="tc-eyebrow mb-1 block">A2A / REMOTE TASK</span>
        <h2 className="tc-section-title">{t('settings.collab.taskTitle')}</h2>
        <p className="mt-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('settings.collab.taskHint')}
        </p>

        <div className="mt-3 grid gap-4 lg:grid-cols-2">
          <Card>
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('settings.collab.peer')}>
                  <select
                    value={selectedPeerId}
                    onChange={e => setSelectedPeerId(e.target.value)}
                    className="h-8 w-full rounded-lg border px-2 text-sm outline-none"
                    style={{
                      borderColor: 'var(--tc-divider)',
                      backgroundColor: 'var(--td-bg-color-container)',
                      color: 'var(--td-text-color-primary)',
                    }}
                  >
                    {peers.length === 0 && <option value="">{t('settings.collab.needPeer')}</option>}
                    {peers.map(peer => (
                      <option key={peer.id} value={peer.id}>
                        {peer.name} · {peer.url}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t('settings.collab.skill')} hint={t('settings.collab.skillHint')}>
                  <select
                    value={remoteSkill}
                    onChange={e =>
                      setRemoteSkill(
                        e.target.value === 'knowledge_query' ? 'knowledge_query' : 'run_agent'
                      )
                    }
                    className="h-8 w-full rounded-lg border px-2 text-sm outline-none"
                    style={{
                      borderColor: 'var(--tc-divider)',
                      backgroundColor: 'var(--td-bg-color-container)',
                      color: 'var(--td-text-color-primary)',
                    }}
                  >
                    <option value="run_agent">{t('settings.collab.skillRunAgent')}</option>
                    <option value="knowledge_query">
                      {t('settings.collab.skillKnowledge')}
                    </option>
                  </select>
                </Field>
              </div>
              {remoteSkill === 'run_agent' ? (
                <>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t('settings.collab.remoteAgent')} hint={t('settings.collab.remoteAgentHint')}>
                      <Input
                        value={remoteAgent}
                        onChange={v => setRemoteAgent(String(v))}
                        placeholder="zcode / opencode / workbuddy"
                      />
                    </Field>
                    <Field label={t('settings.collab.permission')} hint={t('settings.collab.permissionHint')}>
                      <select
                        value={remotePermission}
                        onChange={e => setRemotePermission(e.target.value)}
                        className="h-8 w-full rounded-lg border px-2 text-sm outline-none"
                        style={{
                          borderColor: 'var(--tc-divider)',
                          backgroundColor: 'var(--td-bg-color-container)',
                          color: 'var(--td-text-color-primary)',
                        }}
                      >
                        {PERMISSION_MODES.map(item => (
                          <option key={item.value} value={item.value}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t('settings.collab.cwd')} hint={t('settings.collab.cwdHint')}>
                      <Input
                        value={remoteCwd}
                        onChange={v => setRemoteCwd(String(v))}
                        placeholder="D:\\Project"
                      />
                    </Field>
                    <Field label={t('settings.collab.model')} hint={t('settings.collab.modelHint')}>
                      <Input
                        value={remoteModel}
                        onChange={v => setRemoteModel(String(v))}
                        placeholder="default"
                      />
                    </Field>
                  </div>
                </>
              ) : (
                <Field label={t('settings.collab.scope')} hint={t('settings.collab.scopeHint')}>
                  <select
                    value={remoteScope}
                    onChange={e => setRemoteScope(e.target.value)}
                    className="h-8 w-full rounded-lg border px-2 text-sm outline-none"
                    style={{
                      borderColor: 'var(--tc-divider)',
                      backgroundColor: 'var(--td-bg-color-container)',
                      color: 'var(--td-text-color-primary)',
                    }}
                  >
                    <option value="all">{t('settings.collab.scopeAll')}</option>
                    <option value="paper">{t('settings.collab.scopePaper')}</option>
                    <option value="session">{t('settings.collab.scopeSession')}</option>
                    <option value="memory">{t('settings.collab.scopeMemory')}</option>
                  </select>
                </Field>
              )}
              <Field label={t('settings.collab.prompt')}>
                <Textarea
                  value={remotePrompt}
                  onChange={v => setRemotePrompt(String(v))}
                  autosize={{ minRows: 5, maxRows: 10 }}
                  placeholder={
                    remoteSkill === 'knowledge_query'
                      ? t('settings.collab.knowledgePromptPlaceholder')
                      : t('settings.collab.promptPlaceholder')
                  }
                />
              </Field>
              <div className="flex items-center gap-2">
                <Button
                  theme="primary"
                  loading={taskRunning}
                  disabled={!selectedPeer}
                  icon={<Send />}
                  onClick={() => void sendTask()}
                >
                  {taskRunning ? t('settings.collab.sending') : t('settings.collab.send')}
                </Button>
                {taskRunning && (
                  <Button variant="outline" onClick={stopTask}>
                    {t('settings.collab.stop')}
                  </Button>
                )}
                {taskState !== 'unknown' && (
                  <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {TASK_STATE_LABEL[taskState] ?? taskState}
                  </span>
                )}
              </div>
            </div>
          </Card>

          <Card>
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                {t('settings.collab.result')}
              </div>
              {taskArtifact && (
                <Button
                  size="small"
                  variant="text"
                  icon={<Copy />}
                  onClick={() => void copyText(taskArtifact)}
                >
                  {t('settings.collab.copy')}
                </Button>
              )}
            </div>
            <div
              data-a2a-result
              data-a2a-task-state={taskState}
              className="mt-2 max-h-80 min-h-32 overflow-auto whitespace-pre-wrap break-words rounded-lg p-2 text-caption"
              style={{
                backgroundColor: 'var(--td-bg-color-component)',
                color: 'var(--td-text-color-primary)',
              }}
            >
              {taskError ? (
                <span style={{ color: 'var(--td-error-color)' }}>{taskError}</span>
              ) : taskArtifact ? (
                taskArtifact
              ) : taskStatusText ? (
                <span style={{ color: 'var(--td-text-color-secondary)' }}>{taskStatusText}</span>
              ) : (
                <span style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {t('settings.collab.noResult')}
                </span>
              )}
            </div>
            {taskStatusText && taskArtifact && (
              <div className="mt-2 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {taskStatusText}
              </div>
            )}
          </Card>
        </div>
      </section>

      <section>
        <div className="flex items-start justify-between gap-3">
          <div>
            <span className="tc-eyebrow mb-1 block">A2A / TASK LEDGER</span>
            <h2 className="tc-section-title">任务记录</h2>
            <p className="mt-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              本机收到与发出的 A2A 任务；任务落盘在 a2a.db，重启后仍可查看。
            </p>
          </div>
          <Button
            variant="outline"
            icon={<RefreshCw />}
            loading={historyBusy}
            onClick={() => void loadHistory()}
          >
            刷新
          </Button>
        </div>

        <div className="mt-3 grid gap-4 lg:grid-cols-2">
          <Card>
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                本机接收
              </div>
              <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {receivedTasks.length}
              </span>
            </div>
            <div className="mt-2 flex max-h-80 flex-col gap-2 overflow-auto">
              {receivedTasks.length === 0 ? (
                <div className="py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  还没有远端任务
                </div>
              ) : (
                receivedTasks.map(task => (
                  <div
                    key={task.id}
                    className="rounded-lg border p-2"
                    style={{ borderColor: 'var(--tc-divider)' }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-caption font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                          {task.title}
                        </div>
                        <div className="mt-0.5 text-[10px]" style={{ color: 'var(--td-text-color-placeholder)' }}>
                          {task.agentId || '—'} · {task.stateLabel} ·{' '}
                          {new Date(task.updatedAt).toLocaleString()}
                        </div>
                      </div>
                      {(task.state === 1 || task.state === 2) && (
                        <Button size="small" variant="text" onClick={() => void cancelReceivedTask(task.id)}>
                          中止
                        </Button>
                      )}
                    </div>
                    <div className="mt-1 line-clamp-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {task.prompt}
                    </div>
                    {task.artifactText && (
                      <div className="mt-1 line-clamp-2 rounded px-1.5 py-1 text-[10px]" style={{ backgroundColor: 'var(--td-bg-color-component)', color: 'var(--td-text-color-primary)' }}>
                        {task.artifactText}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </Card>

          <Card>
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                本机发出
              </div>
              <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {outgoingTasks.length}
              </span>
            </div>
            <div className="mt-2 flex max-h-80 flex-col gap-2 overflow-auto">
              {outgoingTasks.length === 0 ? (
                <div className="py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  还没有发出任务
                </div>
              ) : (
                outgoingTasks.map(task => (
                  <div
                    key={task.id}
                    className="rounded-lg border p-2"
                    style={{ borderColor: 'var(--tc-divider)' }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-caption font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                          {task.peerName || task.peerId} · {task.skill === 'knowledge_query' ? '检索知识库' : '运行 Agent'}
                        </div>
                        <div className="mt-0.5 text-[10px]" style={{ color: 'var(--td-text-color-placeholder)' }}>
                          {task.agentId || '—'} · {TASK_STATE_LABEL[task.state] ?? task.state} ·{' '}
                          {new Date(task.updatedAt).toLocaleString()}
                        </div>
                      </div>
                    </div>
                    <div className="mt-1 line-clamp-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {task.prompt}
                    </div>
                    {task.error ? (
                      <div className="mt-1 text-[10px]" style={{ color: 'var(--td-error-color)' }}>
                        {task.error}
                      </div>
                    ) : task.artifactText ? (
                      <div className="mt-1 line-clamp-2 rounded px-1.5 py-1 text-[10px]" style={{ backgroundColor: 'var(--td-bg-color-component)', color: 'var(--td-text-color-primary)' }}>
                        {task.artifactText}
                      </div>
                    ) : null}
                  </div>
                ))
              )}
            </div>
          </Card>
        </div>
      </section>
    </div>
  );
}
