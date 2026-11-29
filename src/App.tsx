import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useRef,
  lazy,
  Suspense,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Routes, Route, Navigate, matchPath, useNavigate, useParams, useLocation } from 'react-router-dom';
import { v4 as uuidv4 } from 'uuid';
import { MessagePlugin } from 'tdesign-react';
import { t } from './i18n';

import { useAgents } from './hooks/useAgents';
import { useTheme } from './hooks/useTheme';
import { useMediaQuery } from './hooks/useMediaQuery';
import { useSessions } from './hooks/useSessions';
import { useModels } from './hooks/useModels';
import { emitCredentialsChanged, subscribeCredentialChanges } from './lib/credentialEvents';
import { useChat } from './hooks/useChat';
import { useBackgroundTasks } from './hooks/useBackgroundTasks';
import { useAgentRegistry } from './hooks/useAgentRegistry';
import { useExtensions, useExtensionDetail } from './hooks/useExtensions';
import { isAutoSessionTitle } from '../shared/session-title';
import { asProvenance } from '../shared/provenance';
import { downloadSessionMarkdown, exportSessionToMarkdown, readLibraryConversationMarkdown, readSessionMarkdown } from './utils/exportSession';
import { copyText } from './clipboard';
import { agentEntryAction, type PermissionMode, type CustomAgent, type Session, type Model, type OrchestrationMode, type Project, type AgentModelSource, type AgentSetupSection, type ExtensionKind, type CliConfiguredModel } from './types';

import { NavRail, type NavKey } from './components/NavRail';
import { AttentionInbox, useAttentionInbox } from './components/AttentionInbox';
import { ASSISTANT_MEMORY_SOURCE, ASSISTANT_SESSION_ID } from '../shared/assistant-session';
import { KnowledgeBasePanel, readSavedKbScope } from './components/kb/KnowledgeBasePanel';
import { citedKbIds, KB_PANEL_EVENT, type KbPanelRequest, type KbTrace } from './components/kb/panelEvents';
import type { KbScope } from './components/kb/types';
import { TitleBar } from './components/TitleBar';
import { CursorGlow } from './components/CursorGlow';
import { ConversationList, markSessionRead } from './components/ConversationList';
import { chatFailureOf } from './utils/chatFailure';
import { ScheduleDialog } from './components/ScheduleDialog';
import { ConversationActions, type ConversationMenuTarget, type ConversationMenuTrigger,
  type LocalConversation, type LocalConversationPatch } from './components/ConversationActions';
import { HandoffDialog, type ForwardRecipient } from './components/HandoffDialog';
import { ContactsPanel } from './components/ContactsPanel';
import { DEFAULT_PROJECT_LIST_VIEW, ProjectPanel, type ProjectListView } from './components/ProjectPanel';
import { ProjectDetail } from './components/ProjectDetail';
import { ExtensionPanel } from './components/ExtensionPanel';
import { ExtensionDetail } from './components/ExtensionDetail';
import { LibraryListPanel, LibraryDetail } from './components/library/LibraryPanel';
import { DEFAULT_MEMORY_VIEW, MemoryListPanel, MemoryDetail, validMemoryView } from './components/memory/MemoryPanel';
import { InsightsListPanel, InsightsDetail, validInsightsView } from './components/insights/InsightsPanel';
import { SidebarResizer } from './components/SidebarResizer';
import { EmptyState } from './components/EmptyState';
import { DetailEmptyState } from './components/DetailEmptyState';
import { ClabCrabOutline } from './components/ClabCrabOutline';
import { MessagesSquare, Search } from 'lucide-react';
import { pickDirectory } from './workspace';
import { AgentDetailPanel } from './components/AgentDetailPanel';
import { ChatHeader } from './components/ChatHeader';
import type { ComposerDraftExtras } from './components/ChatInput';
import { WorkspacePanel } from './components/WorkspacePanel';
import { SettingsPage } from './components/SettingsPage';
import { setSessionTitleResolver } from './permissions/permissionStore';
import { bootPref, pushPrefs } from './prefs';
import {
  clearPendingWorkspaceUrl,
  openInSystemBrowser,
  WORKSPACE_OPEN_URL_EVENT,
} from './answer/linkRouter';
import type { Message, RegisteredAgent } from './types';
import type { CreateGroup } from './components/NewGroupDialog';
import { api } from './api';

/**
 * ChatPage 按需加载。
 *
 * 它连带引入 ChatMessages → ChatMarkdown → cherry-markdown，
 * 而 cherry-markdown 又把 mermaid / katex / highlight.js 一起拖进来，
 * 实测这条链占整个 bundle 的 **2 MB 以上**（gzip 后约 600 kB）。
 *
 * 但这些只有「真的在看消息」时才需要。用户打开应用先看到的是
 * 空态页或新建对话页 —— 那时候花 2 MB 去加载一个 markdown 渲染器是纯浪费。
 *
 * 打包态由 Electron 用 `http://127.0.0.1` 托管 dist，chunk 就是普通 HTTP
 * 请求，本地回环下延迟可忽略，所以这次拆分不会让用户感到「点了要等一下」。
 */
const ChatPage = lazy(() =>
  import('./pages/ChatPage').then(m => ({ default: m.ChatPage }))
);
const ArchivedConversation = lazy(() =>
  import('./pages/ChatPage').then(m => ({ default: m.ArchivedConversation }))
);
type LibraryChange = { key: string; conversation: LocalConversation | null };

function App() {
  return (
    <Routes>
      <Route path="/" element={<AppContent />} />
      <Route path="/chat/:sessionId" element={<AppContent />} />
      <Route path="/attention" element={<AppContent />} />
      <Route path="/contacts" element={<AppContent />} />
      <Route path="/chat/:sessionId?/history" element={<LegacyHistoryRedirect />} />
      <Route path="/chat/:sessionId?/knowledge" element={<AppContent />} />
      {/* A119：项目视图的深链。`/projects` = 只开列表栏、没选项目；
          `/projects/:projectId` = 连详情一起打开。刷新与前进/后退都能还原。 */}
      <Route path="/projects" element={<AppContent />} />
      <Route path="/projects/:projectId" element={<AppContent />} />
      {/* A164：扩展视图的深链。`/extensions` = 只开列表栏；
          `/extensions/skill/:name` / `/extensions/mcp/:name` = 连详情一起打开。
          kind 放在路径里而不是 query：它和 name 一起才唯一确定一条扩展
          （技能与 MCP 是两个命名空间，同名不冲突）。 */}
      <Route path="/extensions" element={<AppContent />} />
      <Route path="/extensions/:extKind/:extName" element={<AppContent />} />
      <Route path="/library" element={<LegacyHistoryRedirect />} />
      <Route path="/memory" element={<AppContent />} />
      <Route path="/insights" element={<AppContent />} />
      <Route path="/settings" element={<AppContent />} />
    </Routes>
  );
}

function LegacyHistoryRedirect() {
  const { sessionId } = useParams();
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const key = params.get('conversation');
  let pathname = key ? '/' : sessionId ? `/chat/${encodeURIComponent(sessionId)}` : '/';
  if (key?.startsWith('app:')) {
    pathname = `/chat/${encodeURIComponent(key.slice(4))}`;
    params.delete('conversation');
  } else if (key?.startsWith('paper:')) {
    pathname = '/chat/knowledge';
  }
  return <Navigate to={{ pathname, search: params.size ? `?${params}` : '' }} replace />;
}

function AppContent() {
  const navigate = useNavigate();
  const { sessionId: urlSessionId, projectId: urlProjectId } = useParams<{
    sessionId?: string;
    projectId?: string;
  }>();
  /**
   * A164：扩展视图的深链参数。
   *
   * 参数名刻意不叫 `kind` / `name`：`useParams` 返回的是**所有**路由参数的并集，
   * 用这么泛的名字容易和以后别处加的 `:name` 撞上，撞了还查不出来。
   */
  const { extKind: urlExtKind, extName: urlExtName } = useParams<{
    extKind?: string;
    extName?: string;
  }>();
  const location = useLocation();
  const isSettingsPage = location.pathname === '/settings';
  const settingsReturnRef = useRef({ pathname: '/', search: '', hash: '' });
  const settingsReturnIndex = useRef<number | undefined>(undefined);
  const viewLocation = isSettingsPage ? settingsReturnRef.current : location;
  useLayoutEffect(() => {
    if (!isSettingsPage) {
      settingsReturnRef.current = location;
      settingsReturnIndex.current = window.history.state?.idx;
    }
  }, [isSettingsPage, location]);
  const isAttention = viewLocation.pathname === '/attention';
  const section = viewLocation.pathname.split('/')[1];
  const nav: NavKey =
    section === 'attention' || section === 'contacts' || section === 'projects' ||
    section === 'extensions' || section === 'memory' || section === 'insights' ? section : 'chats';
  const attentionItems = useAttentionInbox();
  const knowledgeRoute = matchPath('/chat/:sessionId?/knowledge', viewLocation.pathname);
  const isKnowledgeSearch = !!knowledgeRoute;
  const knowledgeSessionId = knowledgeRoute?.params.sessionId;
  const closeKnowledgeSearch = useCallback(() => {
    navigate(knowledgeSessionId ? `/chat/${encodeURIComponent(knowledgeSessionId)}` : '/');
  }, [knowledgeSessionId, navigate]);
  /**
   * A119：当前是不是停在项目视图。
   *
   * 判据是**路径前缀**而不是 `urlProjectId` 是否存在：`/projects`（没选具体
   * 项目）也属于项目视图，只看 projectId 会把这一档漏掉，刷新后退回聊天栏。
   */
  const isProjectsPath =
    location.pathname === '/projects' || location.pathname.startsWith('/projects/');

  /**
   * A164：是不是停在扩展视图。判据同项目栏 —— **路径前缀**，
   * 因为 `/extensions`（没选具体条目）也属于这一栏。
   */
  const isExtensionsPath =
    location.pathname === '/extensions' || location.pathname.startsWith('/extensions/');

  /**
   * A117：项目视图的状态。
   *
   * `projects` 放在 App 层而不是 ProjectPanel 内部：右侧详情页也要用同一个
   * 项目对象（名字、路径、记忆统计），两栏各拉一份会出现「列表已改名、
   * 详情还是旧名」这种半秒不一致。
   *
   * 拉取时机是「首次切到项目栏」而不是启动即拉：`GET /api/projects` 会
   * 顺带算每个项目的记忆 token 与技能数（要读磁盘），启动时白白多付一次
   * 与首屏无关的开销。
   */
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [projectListView, setProjectListView] = useState<ProjectListView>(DEFAULT_PROJECT_LIST_VIEW);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    () => urlProjectId ?? null
  );

  const viewParams = new URLSearchParams(viewLocation.search);
  const linkedConversation = viewParams.get('conversation');
  const knowledgeSelected = isKnowledgeSearch ? linkedConversation : null;
  const chatArchiveKey = viewLocation.pathname === '/' ? linkedConversation : null;
  const linkedProject = viewParams.get('project') ?? '';
  const returnProjectId = viewParams.get('fromProject');
  const returnMemoryView = validMemoryView(viewParams.get('fromMemory'));
  const openProjectHistory = useCallback((project: Project, key?: string) => {
    const params = new URLSearchParams({ project: project.path, fromProject: project.id });
    if (key) params.set('conversation', key);
    navigate(`/?${params}`);
  }, [navigate]);

  const openKnowledgeResult = useCallback((key: string | null) => {
    if (key === knowledgeSelected) return;
    const params = new URLSearchParams(viewLocation.search);
    if (key) params.set('conversation', key);
    else params.delete('conversation');
    navigate({ pathname: viewLocation.pathname, search: params.size ? `?${params}` : '' });
  }, [knowledgeSelected, navigate, viewLocation.pathname, viewLocation.search]);
  const memorySelected = viewLocation.pathname === '/memory' ? validMemoryView(viewParams.get('view')) : null;
  const openMemoryView = useCallback((key: string) => {
    navigate(`/memory?${new URLSearchParams({ view: key })}`);
  }, [navigate]);
  const insightsSelected = nav === 'insights' ? validInsightsView(viewParams.get('view')) : null;
  const openInsightsView = useCallback((key: string | null) => {
    if (key === insightsSelected) return;
    navigate(key ? `/insights?${new URLSearchParams({ view: key })}` : '/insights');
  }, [insightsSelected, navigate]);

  const fetchProjects = useCallback(async () => {
    setProjectsLoading(true);
    setProjectsError(null);
    try {
      const r = await api.get('/api/projects');
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `读取项目失败（${r.status}）`);
      const list: Project[] = (j.projects ?? []).map((p: any) => ({
        id: p.id,
        path: p.path,
        name: p.name,
        createdAt: p.created_at,
        lastOpenedAt: p.last_opened_at,
        sessionCount: p.sessionCount ?? 0,
        archiveCount: p.archiveCount ?? 0,
        agents: p.agents ?? [],
        managed: p.managed !== false,
        memory: p.memory ?? null,
      }));
      setProjects(list);
      // 只清理失效的选中项（项目被删），**不自动选第一个**：
      // 自动选中会让窄屏用户一进项目栏就落在某个详情页上、看不到列表，
      // 而宽屏则是一进来就有内容 —— 两种屏幕的行为不一致，且「为什么是
      // 这个项目」说不清。统一成「没选就是没选」，右侧给一句提示。
      setSelectedProjectId(prev => (prev && list.some(p => p.id === prev) ? prev : null));
    } catch (e: any) {
      setProjectsError(e?.message || '读取项目失败');
    } finally {
      setProjectsLoading(false);
    }
  }, []);
  const detailAgentId = nav === 'contacts' ? viewParams.get('agent') : null;
  const setup = viewParams.get('setup');
  const detailSetup = useMemo<{ section: AgentSetupSection } | undefined>(() =>
    detailAgentId && (setup === 'install' || setup === 'login' || setup === 'key')
    ? { section: setup } : undefined, [detailAgentId, setup]);
  const openAgentDetail = useCallback((agentId: string, section?: AgentSetupSection) => {
    const params = new URLSearchParams({ agent: agentId });
    if (section) params.set('setup', section);
    if (viewLocation.pathname === '/contacts' && viewLocation.search === `?${params}`) return;
    const contactsListIndex = location.pathname === '/contacts' && !detailAgentId
      ? window.history.state?.idx
      : location.state?.contactsListIndex;
    navigate(`/contacts?${params}`, { state: { contactsListIndex } });
  }, [navigate, detailAgentId, location, viewLocation.pathname, viewLocation.search]);
  const closeAgentDetail = useCallback(() => {
    const from = location.state?.contactsListIndex;
    const current = window.history.state?.idx;
    if (typeof from === 'number' && typeof current === 'number' && current > from) navigate(from - current);
    else navigate('/contacts', { replace: true });
  }, [location.state, navigate]);
  // E-2 / 共性 3：通讯录搜索词与「无匹配」标记的真源上移到 App ——
  // 右侧空态（E-2）要能说「没有匹配的 Agent」并提供「清除搜索」出口，
  // 而搜索框在左栏的 ContactsPanel 里。词与标记都由 ContactsPanel 回传。
  const [contactsKeyword, setContactsKeyword] = useState('');
  const [contactsNoMatch, setContactsNoMatch] = useState(false);

  /* ── A164：扩展（Agent 技能 + MCP 服务）──────────────────────────────
   *
   * 与项目栏同一套结构：列表在 App 层、详情按需拉、选中项进 URL。
   * 详情单独拉（不走列表那份）的理由见 hooks/useExtensions.ts 的文件头 ——
   * 23 条正文一起塞进首屏响应是纯浪费。
   */
  const ext = useExtensions();
  const [selectedExt, setSelectedExt] = useState<{ kind: ExtensionKind; name: string } | null>(
    () =>
      (urlExtKind === 'skill' || urlExtKind === 'mcp') && urlExtName
        ? { kind: urlExtKind, name: urlExtName }
        : null
  );
  const extDetail = useExtensionDetail(selectedExt?.kind ?? null, selectedExt?.name ?? null);
  /** 详情组件按需重拉的入口，避免在依赖数组里写 `extDetail`（每次渲染都是新对象） */
  const reloadExtDetail = extDetail.reload;
  const reloadExtList = ext.load;
  const removeExtension = ext.remove;
  const runExtImport = ext.runImport;
  const toggleExtEnabled = ext.toggleEnabled;
  const toggleExtKindEnabled = ext.toggleKindEnabled;

  /**
   * A77：右侧工作区文件面板是否展开。
   *
   * 持久化到 localStorage：它是**布局偏好**，不是会话状态。用户收起它
   * 通常是「这块屏幕不够宽」，下次开应用不该又自己弹回来。
   *
   * 读的时候包 try：隐私模式 / 禁用存储时 localStorage 会抛，而这是
   * 首屏渲染路径上的一次读取 —— 为它崩掉整个应用不值得。
   */
  const [workspaceOpen, setWorkspaceOpen] = useState<boolean>(() => {
    // A135：服务端注入的那份优先（打包态每次启动换端口 ⇒ localStorage 归零）
    const injected = bootPref('workspaceOpen');
    if (injected !== undefined) return injected;
    try {
      return localStorage.getItem('clab.workspace-open') === '1';
    } catch {
      return false;
    }
  });
  const [focusedWorkspaceSession, setFocusedWorkspaceSession] = useState<string | null>(null);
  const [hiddenWorkspaceForDraft, setHiddenWorkspaceForDraft] = useState<string>();

  const setWorkspaceVisibility = useCallback((open: boolean) => {
    setWorkspaceOpen(open);
    try {
      localStorage.setItem('clab.workspace-open', open ? '1' : '0');
    } catch {
      /* 服务端偏好仍会保存。 */
    }
    pushPrefs({ workspaceOpen: open });
  }, []);

  /**
   * 左侧列表栏是否收起（标题栏的侧栏开关）。
   *
   * 与 `workspaceOpen` 同一条链：**服务端偏好是事实来源**，localStorage 只是
   * 镜像（打包态每次启动换端口，按源隔离的 localStorage 会归零，见 A135）。
   * 缺键 = 展开，所以既有用户的界面不变。
   *
   * 这里存的是**用户意愿**；当前页能不能真的收起由下面的 `canCollapseSidebar`
   * 决定（通讯录 / 项目 / 扩展没有选中项时收起，主区那句「从左侧选一个…」
   * 就指向一块被藏起来的列表 —— 那是记录过的死路）。
   */
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    const injected = bootPref('sidebarCollapsed');
    if (injected !== undefined) return injected;
    try {
      return localStorage.getItem('clab.sidebar-collapsed') === '1';
    } catch {
      return false;
    }
  });

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed(prev => {
      const next = !prev;
      try {
        localStorage.setItem('clab.sidebar-collapsed', next ? '1' : '0');
      } catch {
        /* 服务端偏好仍会保存。 */
      }
      pushPrefs({ sidebarCollapsed: next });
      return next;
    });
  }, []);

  // Hooks
  const { preference, setPreference } = useTheme();
  /**
   * 单栏模式（窄屏）。
   *
   * 阈值 900：再窄下去「导航条 64 + 列表 272 + 内容」里内容区只剩 560 上下，
   * 消息气泡和输入框都会被挤成细条。到这条线以下就改成「列表与内容二选一」，
   * 用标题栏左侧的返回键回列表 —— 这是 IM 在手机上的标准行为。
   */
  const compact = useMediaQuery('(max-width: 899px)');
  // 旧的「自定义 Agent」功能保留在设置页里（本地提示词等）
  const { agents: customAgents, addAgent, updateAgent, deleteAgent } = useAgents();
  const { models, modelProvenance, selectedModel, setSelectedModel, fetchModels } = useModels();
  const registry = useAgentRegistry();
  // HTTP entries provide models for chats and settings. The address book lists Agent runtimes.
  const contactAgents = useMemo(() => registry.agents.filter(agent => agent.kind !== 'http'), [registry.agents]);
  const hiddenContactAgents = useMemo(() => registry.hiddenAgents.filter(agent => agent.kind !== 'http'), [registry.hiddenAgents]);
  const probeAgentOne = registry.probeOne;
  /**
   * A177：单 Agent 探测 + 扩展矩阵重算。
   *
   * 探测结束后只重拉扩展列表（重新计算「可分发目标」），**不再触发任何探测**。
   * 这是 A177 的一条硬约束：矩阵刷新属于展示重算，不允许顺手把全量探测跑一遍。
   */
  const handleProbeAgent = useCallback(
    async (agentId: string) => {
      const result = await probeAgentOne(agentId);
      if (result) void reloadExtList();
    },
    [probeAgentOne, reloadExtList]
  );
  const {
    sessions,
    setSessions,
    currentSessionId,
    setCurrentSessionId,
    currentSession,
    deletedInOtherWindow,
    sessionModels,
    fetchSessions,
    loadSessionMessages,
    deleteSession,
    saveConversation,
    updateSessionModel,
    addSession,
    updateSession,
    updateSessionMessages,
    setSessionPinned,
    setSessionReasoningEffort,
    setSessionPermissionMode,
    setSessionCwd,
    clearSessionMessages,
    isMessagesLoaded,
    messageLoadFailures,
  } = useSessions();
  const [conversationMenu, setConversationMenu] = useState<ConversationMenuTarget | null>(null);
  const [forwardSource, setForwardSource] = useState<{ id: string; messageId?: string }>();
  const [agentSwitchSession, setAgentSwitchSession] = useState<string>();
  const switchingSessionRef = useRef<string | undefined>(undefined);
  const viewedSessionRef = useRef(currentSessionId);
  viewedSessionRef.current = currentSessionId;
  const forwardingSession = sessions.find(session => session.id === forwardSource?.id);
  const [libraryChange, setLibraryChange] = useState<{ revision: number; change?: LibraryChange }>({ revision: 0 });
  const libraryChannel = useRef<BroadcastChannel | null>(null);
  const closeConversationMenu = useCallback(() => setConversationMenu(null), []);
  const openConversationMenu = useCallback<ConversationMenuTrigger>((id, event, local) => {
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    const rect = event.currentTarget.getBoundingClientRect();
    const pointer = 'clientX' in event && (event.clientX !== 0 || event.clientY !== 0);
    setConversationMenu({ id, x: pointer ? event.clientX : rect.left + 12, y: pointer ? event.clientY : rect.bottom, local });
  }, []);

  const applyLibraryChange = useCallback((change: LibraryChange) => {
    setLibraryChange(current => ({ revision: current.revision + 1, change }));
  }, []);
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('clab:library-conversations');
    libraryChannel.current = channel;
    channel.onmessage = event => applyLibraryChange(event.data as LibraryChange);
    return () => { libraryChannel.current = null; channel.close(); };
  }, [applyLibraryChange]);

  const [kbPanel, setKbPanel] = useState<{ request: KbPanelRequest; open: boolean } | null>(null);
  const kbRequest = kbPanel?.request;
  const kbOpen = !!kbPanel?.open && kbRequest?.sessionId === (currentSessionId ?? '');
  const [kbGlobalScope, setKbGlobalScope] = useState<KbScope>('workspace');
  const showKnowledge = useCallback((request: KbPanelRequest) => {
    const sessionId = request.sessionId ?? currentSessionId ?? '';
    if (sessionId && sessionId !== currentSessionId) return;
    setKbGlobalScope(sessionId ? readSavedKbScope(sessionId) : 'workspace');
    setKbPanel({ request: { ...request, sessionId }, open: true });
  }, [currentSessionId]);
  const openKnowledgeBase = useCallback(() => showKnowledge({ view: 'search' }), [showKnowledge]);
  const closeKnowledgeBase = useCallback(() => setKbPanel(panel => panel?.open ? { ...panel, open: false } : panel), []);
  useEffect(() => {
    const onRequest = (event: Event) => showKnowledge((event as CustomEvent<KbPanelRequest>).detail);
    window.addEventListener(KB_PANEL_EVENT, onRequest);
    return () => window.removeEventListener(KB_PANEL_EVENT, onRequest);
  }, [showKnowledge]);
  useEffect(() => {
    setKbPanel(panel => panel && panel.request.sessionId !== (currentSessionId ?? '') ? null : panel);
  }, [currentSessionId]);
  const kbTrace = useMemo<KbTrace | undefined>(() => {
    if (!kbOpen || !kbRequest) return;
    const pinned = kbRequest.trace;
    const messages = currentSession?.messages ?? [];
    const message = pinned ? messages.find(item => item.id === pinned.messageId)
      : [...messages].reverse().find(item => !item.note);
    if (!message?.kbRefs || message.role !== 'assistant') return pinned;
    return { messageId: message.id, citations: message.kbRefs, citedIds: citedKbIds(message) };
  }, [kbOpen, kbRequest, currentSession?.messages]);

  /**
   * useChat 与 ChatPage 目前仍按 CustomAgent 的形态取数据（systemPrompt /
   * permissionMode）。把注册表里的 Agent 映射成这个形态，避免改动这两处的
   * 内部逻辑；等自定义提示词功能整体迁移过去后可以再收掉这层适配。
   */
  const legacyAgents: CustomAgent[] = useMemo(
    () =>
      registry.agents.map(a => ({
        id: a.id,
        name: a.name,
        description: a.description,
        systemPrompt: '',
        icon: a.icon,
        // A160：上传的 Logo 也要带过去，否则「新建对话页」里选 Agent 时
        // 显示的还是内置图标，和通讯录/会话列表对不上。
        logoUrl: a.logoUrl,
        color: a.color,
        permissionMode: 'default' as PermissionMode,
        // P4-5：把注册表的能力矩阵一起带过去，场景页据此如实提示
        // 「该 Agent 无法强制只读」——否则用户会以为选了只读就真的只读。
        permissionSupport: a.permissionSupport,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    [registry.agents]
  );

  const getLegacyAgent = useCallback(
    (id: string) => legacyAgents.find(a => a.id === id),
    [legacyAgents]
  );

  /**
   * P1：服务端把「这一轮真正生效的模型」盖章回来时回显。
   *
   * `effective` 为空 = 解析结果是「不传 --model、由 Agent 自己决定」，
   * 此时**不**清成空：一个空的下拉比一个不生效的名字更难解释，提示由
   * `useChat` 给出。会话里存的那份也要一起改，否则切换会话时恢复 effect
   * 会按旧值把界面拉回去。
   */
  const handleModelResolved = useCallback(
    ({ sessionId, effective }: { sessionId: string; effective: string }) => {
      if (!effective) return;
      setSelectedModel(effective);
      updateSessionModel(sessionId, effective);
    },
    [setSelectedModel, updateSessionModel]
  );

  const {
    isLoading,
    /** 正在跑的会话 id（a142）：会话列表的粒子角标据此派生「正在跑」 */
    runningIds,
    inputValue,
    setInputValue,
    clearInputIfUnchanged,
    discardDraft,
    sendMessage,
    regenerate,
    handleStop,
    handlePause,
    canPause,
    pausing,
    resumePrompt,
    resolveResumeConfirm,
  } = useChat({
    currentSession,
    currentSessionId,
    selectedModel,
    getAgent: getLegacyAgent,
    addSession,
    updateSession,
    updateSessionMessages,
    updateSessionModel,
    setCurrentSessionId,
    setSessions,
    onModelResolved: handleModelResolved,
  });
  const composerDrafts = useRef(new Map<string, ComposerDraftExtras>());
  const activeRuns = useBackgroundTasks();
  const activeSessionIds = useMemo(() => {
    const ids = new Set(runningIds);
    for (const run of activeRuns) {
      if (run.sessionId) ids.add(run.sessionId);
    }
    return [...ids];
  }, [runningIds, activeRuns]);

  // 当前会话绑定的 Agent
  const currentAgent = registry.getAgent(currentSession?.agentId);
  const currentAgentId = currentAgent?.id;
  const [authRecovered, setAuthRecovered] = useState<Record<string, number>>({});
  const refreshAgents = registry.load;
  const handleAuthRecovered = useCallback((agentId: string) => {
    setAuthRecovered(previous => ({ ...previous, [agentId]: Date.now() }));
    void refreshAgents();
  }, [refreshAgents]);
  const authRequired = useMemo(() => {
    if (!currentAgent || !currentSession || currentSession.kind === 'group') return false;
    for (let index = currentSession.messages.length - 1; index >= 0; index--) {
      const reply = currentSession.messages[index];
      if (reply.role !== 'assistant' || (reply.agentId && reply.agentId !== currentAgent.id)) continue;
      const failure = chatFailureOf(reply);
      if (!failure && reply.isStreaming) continue;
      if (failure?.kind !== 'auth') return false;
      const at = reply.timestamp.getTime();
      const diagnostic = currentAgent.diagnostic;
      return !(authRecovered[currentAgent.id] > at ||
        (diagnostic?.class === 'ok' && diagnostic.source !== 'probe' && Date.parse(diagnostic.at) > at));
    }
    return false;
  }, [currentAgent, currentSession, authRecovered]);
  // 通讯录点开的资料页对象。名册刷新后若该 Agent 消失，这里自然变 undefined，
  // 资料页随之退回空态，不会停在一个已不存在的人身上。
  const selectedContact = detailAgentId ? contactAgents.find(agent => agent.id === detailAgentId) : undefined;
  const detailAgent = selectedContact?.familyPeers ? {
    ...selectedContact,
    familyPeers: selectedContact.familyPeers.filter(peer => contactAgents.some(agent => agent.id === peer.id)),
  } : selectedContact;
  const firstReadyAgent = (nav === 'contacts' ? contactAgents : registry.agents)
    .find(agent => agent.status.availability === 'ready');

  /**
   * 当前 Agent 自己的模型列表。
   *
   * 为什么不直接用全局的 SDK 模型列表：模型名是**各 Agent 私有的命名空间**。
   * 对 hermes / opencode 展示 claude-* 既不真实（选中后调用直接失败），
   * 也让「模型」这个控件对它们失去意义。列表为空 = 前端不显示下拉。
   */
  const [agentModels, setAgentModels] = useState<Model[]>([]);
  /**
   * 该 Agent 自己的默认模型（后端随模型列表一起给出）。
   *
   * 为什么需要：模型列表按 provider 分组、免费在前，第一条**不是**默认模型
   * （opencode 的默认是 zai/glm-4.7，列表第一条是 OpenCode Zen 的免费模型）。
   * 靠下标选初始值等于把「默认」这个语义丢掉，用户会在不知情时换掉模型。
   */
  const [agentDefaultModel, setAgentDefaultModel] = useState<string>('');

  /**
   * 模型清单的来源与可切换性（A151）。
   *
   * 默认 `selectable: true`：绝大多数 Agent 走 catalog 那条路，不能因为
   * 请求还没回来就把下拉禁掉。只有后端明确说 `selectable: false`
   * （目前只有 zcode 的只读清单）才切成只读。
   */
  const [agentModelSource, setAgentModelSource] = useState<AgentModelSource & { forAgent?: string }>({
    kind: 'unknown',
    selectable: true,
  });

  /**
   * 「本机 CLI 配置里写过的模型名」（自动发现并可选）。
   *
   * 与 agentModels 是**两条独立的线**：那份是 CLI 枚举/配置清单（受
   * source / selectable / readonly 那套闸门约束），这份只是从本机各家
   * 配置文件 + 通用环境变量里发现的名字，界面单独成一组、标「未验证」。
   * 服务端随 /api/agents/:id/models 以平级字段 `configured` 下发；
   * 前端按 agentIds 过滤成「只属于当前 Agent」的那些。
   */
  const [configuredModels, setConfiguredModels] = useState<CliConfiguredModel[]>([]);

  /**
   * 模型清单的「代号」。
   *
   * 设置页里点了「刷新模型清单」之后，后端会重新枚举，但下面那个 effect 只
   * 依赖 `currentAgentId` —— 用户刷完回到会话，菜单还是刷新前那份，等于按钮
   * 白点了。改一个计数器当依赖，就能在不换 Agent 的情况下强制重取。
   */
  const [modelsEpoch, setModelsEpoch] = useState(0);

  /**
   * #16：任何一处保存 / 清除 / 切换凭据后，服务端都会让模型缓存失效；
   * 这里把同一件事通知给「当前 Agent 的模型清单」那条 effect。
   * 平台清单由 `useModels` 自己订阅同一个事件重拉，两条线互不重复。
   * 事件总线已做同 tick 合并，一次保存只重取一轮。
   */
  useEffect(() => subscribeCredentialChanges(() => {
    setModelsEpoch(v => v + 1);
  }), []);

  /**
   * 上一个 Agent 的 id（A162）。
   *
   * 用来区分两种「清单要重取」：**换 Agent** 和 **同一个 Agent 重新枚举**
   * （`modelsEpoch`）。只有前者需要把模型选中值作废 —— 模型名是各 Agent
   * 私有的命名空间，opencode 的 `zai/glm-4.7` 在 gemini 那里根本不存在。
   *
   * `mounted` 是必须的：首次挂载时 `currentAgentId` 从 undefined 变成有值，
   * 那不是「换 Agent」，不能因此清掉用户上次用过的默认模型。
   */
  const agentSwitchRef = useRef<{ mounted: boolean; id?: string }>({ mounted: false });

  useEffect(() => {
    const switched =
      agentSwitchRef.current.mounted && agentSwitchRef.current.id !== currentAgentId;
    agentSwitchRef.current = { mounted: true, id: currentAgentId };

    if (!currentAgentId) {
      setAgentModels([]);
      setAgentDefaultModel('');
      setAgentModelSource({ kind: 'unknown', selectable: true });
      setConfiguredModels([]);
      return;
    }

    /* A162：换 Agent 的**那一刻**就把模型选中值清空，不等新清单回来。
       等清单就有一段窗口期：此刻手上还是上一个 Agent 的清单，一个陌生模型名
       在里面「合法」，`pickableModels` 的校验会放它过去 —— 用户这时发出
       首条消息就带着它走了（服务端按该 Agent 的默认模型处理，界面却显示
       「已选中」，正是这个项目一直在守的那种假控件）。
       清空是安全的：空值在后端就是「用这个 Agent 自己的默认模型」。 */
    if (switched) {
      setAgentModels([]);
      setAgentDefaultModel('');
      setAgentModelSource({ kind: 'unknown', selectable: true });
      setSelectedModel('');
      setConfiguredModels([]);
    }

    let cancelled = false;
    void (async () => {
      try {
        const res = await api.get(
          `/api/agents/${encodeURIComponent(currentAgentId)}/models`
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!cancelled) {
          setAgentModels(Array.isArray(data.models) ? data.models : []);
          setAgentDefaultModel(typeof data.defaultModel === 'string' ? data.defaultModel : '');
          /* A151：后端会明确说这份清单是哪来的、能不能切。
             老服务端不返回这两个字段时按「有列表就可选」处理 —— 向后兼容，
             别把升级前的响应解读成「只读」。 */
          const kind: AgentModelSource['kind'] =
            data.source === 'agent-config'
              ? 'agent-config'
              : data.source === 'manual'
                ? 'manual'
                : data.source === 'catalog'
                  ? 'catalog'
                  : 'unknown';
          setAgentModelSource({
            kind,
            selectable: data.selectable !== false,
            // P3：手动填模型名模式。后端只在这种 Agent **真的接受 --model**
            // 时才会给，前端不自己判断。
            manual: kind === 'manual' && data.manual !== false,
            note: typeof data.note === 'string' ? data.note : undefined,
            currentModel:
              kind === 'agent-config' && typeof data.defaultModel === 'string'
                ? data.defaultModel
                : undefined,
            // P0：这份清单的来源 / 枚举时刻 / 是否校验过（老服务端没有就留空）
            provenance: asProvenance(data.provenance) ?? undefined,
            // 这份结论属于哪个 Agent —— 切 Agent 时旧结论不能沿用
            forAgent: currentAgentId,
          });
          /* 「本机 CLI 配置模型」是**平级字段**，与 data.source / selectable
             那套闸门无关：单独读、按 agentIds 过滤成只属于当前 Agent 的，
             单独成组。老服务端不下发 data.configured 时按空处理。 */
          const configured: CliConfiguredModel[] = Array.isArray(data.configured)
            ? (data.configured as CliConfiguredModel[]).filter(
                (m) => m && Array.isArray(m.agentIds) && m.agentIds.includes(currentAgentId)
              )
            : [];
          setConfiguredModels(configured);
        }
      } catch {
        // 拿不到就当没有：宁可不显示下拉，也不塞一份不属于它的模型列表
        if (!cancelled) {
          setAgentModels([]);
          setAgentDefaultModel('');
          setAgentModelSource({ kind: 'unknown', selectable: true });
          setConfiguredModels([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentAgentId, modelsEpoch, setSelectedModel]);

  /**
   * A156：只有 Tencent SDK（CodeBuddy / WorkBuddy）用平台模型清单。
   * claude / codex 也是 kind='sdk'，但模型名属于各自厂商的命名空间；
   * 把平台清单兜底给它们，下拉里就会出现点了必然失败的假选项。
   */
  const usesPlatformModels = useMemo(
    () => currentAgent?.kind === 'sdk' && (currentAgent.sdkProvider ?? 'tencent') === 'tencent',
    [currentAgent?.kind, currentAgent?.sdkProvider]
  );

  /** SDK 类 Agent 用平台模型列表；其余用各自上报或声明的列表 */
  const activeModels = useMemo(() => {
    if (agentModels.length > 0) return agentModels;
    return usesPlatformModels ? models : [];
  }, [agentModels, usesPlatformModels, models]);

  /** 与 activeModels 配套的来源信息；SDK 类退回平台清单时同样是可选的 catalog */
  const activeModelSource = useMemo<AgentModelSource>(() => {
    /* 判据不能是「列表非空」：手动模式（P3）与只读清单都可能是空数组，
       按长度判会把刚拿到的结论丢掉，界面又退回「模型由 Agent 决定」。
       所以认的是「这份结论是不是当前这个 Agent 的」。 */
    if (agentModelSource.forAgent === currentAgentId) {
      /* 但 `unknown` + 空列表这条结论**不能**直接采信（A161 回归）。
         它表达的是「这个 Agent 自己不枚举模型」，不是「模型不能切」。
         WorkBuddy 改走 SDK（A155）后正好落进这一格：模型清单来自 SDK 的
         平台目录（`/api/models`，26 条 Auto/Fast/DeepSeek…），而 Agent 级
         接口只回 unknown —— 旧写法于是把一份**能选**的清单渲染成只读，
         表现为「模型不能切换了」。
         只读清单（zcode 的 agent-config）自带 models，走不到这里；
         手动模式 kind='manual' 也不受影响。 */
      const noOwnCatalog = agentModelSource.kind === 'unknown' && agentModels.length === 0;
      if (!noOwnCatalog) return agentModelSource;
      if (usesPlatformModels && models.length > 0) {
        return { kind: 'catalog', selectable: true, provenance: modelProvenance ?? undefined };
      }
      return agentModelSource;
    }
    if (agentModels.length > 0) return agentModelSource;
    if (usesPlatformModels && models.length > 0) {
      return { kind: 'catalog', selectable: true, provenance: modelProvenance ?? undefined };
    }
    return { kind: 'unknown', selectable: true };
  }, [agentModels, agentModelSource, currentAgentId, usesPlatformModels, models, modelProvenance]);

  /**
   * **能真正传下去**的模型（A151）。
   *
   * 只读清单（zcode 从配置文件读出来的 13 条）不能参与「自动选一个」——
   * 否则会挑中第一条「BigModel - Coding Plan」写进会话，发出去时被 CLI
   * 忽略，界面上却显示已选中。那正是这个项目一直在守的假控件。
   */
  const pickableModels = useMemo(
    () => (activeModelSource.selectable ? activeModels.filter(model => model.enabled !== false) : []),
    [activeModelSource.selectable, activeModels]
  );

  const setQoderModelEnabled = useCallback(async (modelId: string, enabled: boolean) => {
    const res = await api.patch('/api/preferences', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ qoderModelOverrides: { [modelId]: enabled } }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (agentSwitchRef.current.id === 'qoder') {
      setAgentModels(models => models.map(model => model.modelId === modelId ? { ...model, enabled } : model));
      setModelsEpoch(epoch => epoch + 1);
    }
  }, []);

  /**
   * 手动填模型名模式（P3）。
   *
   * 这一类 Agent 的 `models` 恒为空（没有枚举命令），但用户填的名字
   * **真的能传下去**。所以不能走下面那条「列表为空就清空选中」的规则 ——
   * 那会在每次渲染时把用户刚填的模型名抹掉。
   */
  const manualModel = !!activeModelSource.manual;

  /**
   * 标定一个「未验证」模型（A151 / P2）。
   *
   * 触发点只有一个：用户**在菜单里点了那一条**。不挂在打开菜单、启动应用
   * 这类自动路径上 —— 一次标定要真起一次 CLI（qoder 冷态实测 8-20s）、
   * 真花 token，十几条一起跑就是十几分钟的黑屏。
   *
   * 返回值决定浮层的下一步：`ok` 才写进会话，否则把 CLI 的**原话**贴出来。
   * 改写过的「不可用」用户没法判断是自己账号的问题还是模型名的问题。
   *
   * 成功时 `modelsEpoch++` 让清单重取一次：那条的 `verified` 会变成 true，
   * 「未验证」角标随之消失。只改本地 state 不够 —— 刷新一次又回来了。
   */
  const handleProbeModel = useCallback(
    async (
      modelId: string
    ): Promise<{ ok: boolean; message?: string; verdict?: 'ok' | 'routed' | 'invalid' | 'unknown' }> => {
      if (!currentAgentId) return { ok: false, message: '当前没有绑定 Agent，无法标定' };
      try {
        const res = await api.post(
          `/api/agents/${encodeURIComponent(currentAgentId)}/models/probe`,
          {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ models: [modelId] }),
          }
        );
        const data: any = await res.json().catch(() => null);
        if (!res.ok) {
          return { ok: false, message: data?.error || `标定失败（HTTP ${res.status}）` };
        }
        const rec = data?.results?.[modelId];
        if (!rec) return { ok: false, message: '标定没有返回结果' };
        if (rec.verdict === 'ok' || rec.verdict === 'routed') {
          setModelsEpoch(e => e + 1);
          return { ok: true, verdict: rec.verdict };
        }
        if (rec.verdict === 'invalid') {
          return {
            ok: false,
            verdict: 'invalid',
            message: `该模型在本机不可用：${rec.evidence || 'CLI 说这个名字不存在'}`,
          };
        }
        /* unknown 与 invalid 必须分开报：invalid 是「CLI 明确说没这个名字」，
           unknown 是「CLI 没给出可判读的回应」（超时 / 没装 / 没登录）。
           手动模式（P3）下前者不许选中，后者允许用户自己决定 —— 比如
           claude 本机缺 native binary，永远判 unknown，一刀切会把这个功能
           直接锁死。 */
        return {
          ok: false,
          verdict: 'unknown',
          message: `CLI 没有给出可判读的回应：${rec.evidence || '无输出'}`,
        };
      } catch (e: any) {
        return { ok: false, message: e?.message || '标定请求失败' };
      }
    },
    [currentAgentId]
  );

  // 切到某个 Agent 后，若当前选中的模型不属于它，改用**它自己的默认模型**
  // （后端随列表给出），拿不到默认值时才退到第一条。
  // 否则界面上会显示一个该 Agent 根本不认识的模型名。
  // 该 Agent 没有模型列表时（自管模型）清空选中：既避免显示一个陌生模型名，
  // 也不该为了这个空值去 PATCH 一次会话。
  useEffect(() => {
    // 手动模式（P3）：模型名是用户自己填的，这里没有「列表」可比对，
    // 一旦按列表清空就等于把用户填的值抹掉。
    if (manualModel) return;
    /* A162：清单还没跟上当前 Agent（刚切过去、请求在途）。
       此刻这份清单属于上一个 Agent，拿它校验只会把值改错；更糟的是
       `pickableModels` 为空时下面会走「清空选中」—— 那正是 A151 踩过的
       坑，这次从「切 Agent」这个入口复发。等清单回来再判。 */
    if (agentModelSource.forAgent !== currentAgentId) return;
    if (pickableModels.length === 0) {
      if (selectedModel) setSelectedModel('');
      return;
    }
    if (pickableModels.some(m => m.modelId === selectedModel)) return;
    /* A213：configured（本机 CLI 配置 / WorkBuddy 桌面端自定义模型）是平级
       可选组，不在平台目录里 —— 不放行的话，点选后下一帧就被本 effect
       按上面的规则弹回内置默认，表现为「菜单里点不动」（2026-11-13 真机
       实测：WorkBuddy 自定义模型两条全中）。与 model-routing 的
       configuredLookup 放行（A210）必须同源：弹窗层放行、归一化层不放行
       等于假控件。 */
    if (configuredModels.some(m => m.id === selectedModel)) return;
    const preferred = pickableModels.some(m => m.modelId === agentDefaultModel)
      ? agentDefaultModel
      : pickableModels[0].modelId;
    setSelectedModel(preferred);
  }, [
    pickableModels,
    selectedModel,
    setSelectedModel,
    agentDefaultModel,
    manualModel,
    agentModelSource.forAgent,
    currentAgentId,
    configuredModels,
  ]);

  // 从 URL 同步 sessionId
  useEffect(() => {
    if (urlSessionId && urlSessionId !== currentSessionId) {
      setCurrentSessionId(urlSessionId);
    } else if (!urlSessionId && !isSettingsPage && currentSessionId) {
      setCurrentSessionId(null);
    }
  }, [urlSessionId, isSettingsPage, currentSessionId, setCurrentSessionId]);

  useEffect(() => {
    if (urlSessionId && urlSessionId === deletedInOtherWindow) navigate('/', { replace: true });
  }, [deletedInOtherWindow, navigate, urlSessionId]);

  /**
   * A119：URL → 项目视图状态的同步（深链的另一半）。
   *
   * 深链要**双向**才成立：`handleSelectProject` 负责 state → URL，这里负责
   * URL → state（刷新、前进/后退、直接粘一个链接进来）。只做单向的话，
   * 浏览器后退会退到上一个项目，界面却停在原地。
   *
   * 清空分支（`/projects` 而没有 projectId）是必须的：从 `/projects/A`
   * 退到 `/projects` 时若不清，右侧会继续挂着 A 的详情 —— URL 说没选、
   * 界面说选了。
   */
  useEffect(() => {
    if (!isProjectsPath) return;
    if (urlProjectId && urlProjectId !== selectedProjectId) {
      setSelectedProjectId(urlProjectId);
    } else if (!urlProjectId && selectedProjectId) {
      setSelectedProjectId(null);
    }
  }, [isProjectsPath, urlProjectId, selectedProjectId]);

  /**
   * A119：深链里的项目已经不存在（被删掉）时，把 URL 收回 `/projects`。
   *
   * 必须在「列表确实拉过一轮」之后再判断：首帧 `projects` 还是空数组，
   * 直接比会把一个完全合法的深链误判成失效，用户刷新一下就被踢回列表。
   * 所以三个前置条件缺一不可 —— 在加载中、拉取报错、列表为空，一律不判。
   */
  useEffect(() => {
    if (!isProjectsPath || !urlProjectId) return;
    if (projectsLoading || projectsError || projects.length === 0) return;
    if (projects.some(p => p.id === urlProjectId)) return;
    navigate('/projects', { replace: true });
  }, [isProjectsPath, urlProjectId, projects, projectsLoading, projectsError, navigate]);

  /**
   * A164：URL → 扩展视图状态的同步（与项目栏同一套双向深链）。
   *
   * 清空分支同样必须存在：从 `/extensions/skill/A` 退到 `/extensions` 时
   * 若不清，右侧会继续挂着 A 的详情 —— URL 说没选、界面说选了。
   *
   * kind 白名单校验不可省：`/extensions/bogus/x` 这种手输链接如果原样
   * 塞进 state，详情接口会回 400，用户看到的是一句「kind 只能是 skill 或 mcp」
   * 的技术错误，而不是「这条不存在，已退回列表」。
   */
  useEffect(() => {
    if (!isExtensionsPath) return;
    const validKind = urlExtKind === 'skill' || urlExtKind === 'mcp';
    if (validKind && urlExtName) {
      setSelectedExt(prev =>
        prev && prev.kind === urlExtKind && prev.name === urlExtName
          ? prev
          : { kind: urlExtKind as ExtensionKind, name: urlExtName }
      );
    } else if (selectedExt) {
      setSelectedExt(null);
    }
  }, [isExtensionsPath, urlExtKind, urlExtName, selectedExt]);

  /**
   * A164：深链里的扩展已经不存在（被移除 / 手输了一个不存在的名字）时，
   * 把 URL 收回 `/extensions`。
   *
   * 判据是 `ext.loaded` 而不是 `items.length`：一个扩展都没导入的干净环境里
   * 列表合法地是空数组，拿长度判会把「还没拉过」误当成「不存在」
   * （A151 踩过两次）。`loaded` 只在**成功**拉过一轮后才为 true，
   * 请求失败时保持 false，于是网络抖动不会把人踢回列表。
   */
  useEffect(() => {
    if (!isExtensionsPath || !selectedExt) return;
    if (!ext.loaded) return;
    if (ext.items.some(it => it.kind === selectedExt.kind && it.name === selectedExt.name)) return;
    setSelectedExt(null);
    navigate('/extensions', { replace: true });
  }, [isExtensionsPath, selectedExt, ext.loaded, ext.items, navigate]);

  /**
   * A164：进扩展栏才拉列表。
   *
   * 与项目栏同一条理由 —— 启动时白拉一次纯浪费。但这里**每次进栏都拉**：
   * 用户可能刚在自己的客户端里装了个新技能，只拉一次的话切回来看到的
   * 是一份没有线索说明它过期的旧快照。
   */
  useEffect(() => {
    if (nav !== 'extensions') return;
    void reloadExtList();
  }, [nav, reloadExtList]);

  // 打开会话即标记已读（驱动未读红点）
  useEffect(() => {
    if (currentSessionId) markSessionRead(currentSessionId);
  }, [currentSessionId]);
  // 当切换会话时，恢复该会话的模型选择。
  // 会话里**没有记模型**（新会话 / 老数据）时不要写空值 —— 那会把上面
  // 按 Agent 默认模型选好的值清掉，界面变成一个空的模型下拉。
  // 该 Agent 真的没有模型列表时，由上面的 effect 负责清空。
  useEffect(() => {
    if (currentSessionId && sessionModels[currentSessionId]) {
      setSelectedModel(sessionModels[currentSessionId]);
    } else if (currentSession?.model) {
      setSelectedModel(currentSession.model);
    }
  }, [currentSessionId, sessionModels, currentSession, setSelectedModel]);

  useEffect(() => {
    fetchSessions();
  }, [fetchSessions]);

  /**
   * A117：每次进入项目栏都拉一次项目列表。
   *
   * 为什么不在启动时拉：`GET /api/projects` 要读每个项目的记忆文件来算
   * token 占用，那是磁盘 IO，与首屏无关。
   *
   * 为什么不做「只拉一次」：项目列表里有两个数会**在别的页面变**——
   * `sessionCount`（删会话 / 新会话落库）和 `memory`（用户在设置页改了
   * 项目记忆）。只拉一次的话，用户切回来看到的是一份过期快照，而界面上
   * 没有任何线索说明它是旧的。项目数量级是「十几个目录」，重拉一次的
   * 成本远低于「数字不对」的困惑。
   *
   * 列表非空时不显示 loading 文案（见 ProjectPanel 里 `loading && length===0`
   * 的判断），所以重拉不会闪一下骨架。
   */
  useEffect(() => {
    if (nav !== 'projects') return;
    void fetchProjects();
  }, [nav, fetchProjects]);

  const updateCurrentSessionModel = useCallback(
    (modelId: string) => {
      if (switchingSessionRef.current === currentSessionId) return;
      setSelectedModel(modelId);
      // A135：用户亲手选过的模型成为下次启动的默认（原来只落在 localStorage，
      // 打包态换端口就没了）。会话级那份仍由 updateSessionModel 管，两者不冲突。
      pushPrefs({ defaultModel: modelId });
      if (currentSessionId) updateSessionModel(currentSessionId, modelId);
    },
    [currentSessionId, updateSessionModel, setSelectedModel]
  );

  /**
   * 新建会话时该带哪个模型名（A162）。
   *
   * 只有当目标 Agent **就是**当前 Agent 时才敢沿用界面上的选中值。换了一个
   * Agent 就必须留空 —— 模型名是各 Agent 私有的命名空间，把一个不属于它的
   * 名字写进会话，等于给这条会话埋一个「界面显示已选中、发出去却被忽略」的
   * 假值；而它会随会话落库，下次打开还挂着。空值由后端解释为
   * 「用该 Agent 自己的默认模型」，等清单回来再由 effect 填上具体名字。
   */
  const modelForNewSession = useCallback(
    (agentId?: string) => (agentId && agentId === currentAgentId ? selectedModel : ''),
    [currentAgentId, selectedModel]
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      try {
        const navigateTo = await deleteSession(sessionId);
        discardDraft(sessionId);
        for (const attachment of composerDrafts.current.get(sessionId)?.attachments ?? []) {
          if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
        }
        composerDrafts.current.delete(sessionId);
        if (projects.length > 0) void fetchProjects();
        if (navigateTo) navigate(navigateTo, { replace: true });
        MessagePlugin.success('会话已永久删除');
        return true;
      } catch (error) {
        MessagePlugin.error(error instanceof Error ? error.message : '删除会话失败');
        return false;
      }
    },
    [deleteSession, discardDraft, navigate, fetchProjects, projects.length]
  );

  const updateConversation = useCallback(async (...args: Parameters<typeof saveConversation>) => {
    try {
      await saveConversation(...args);
      return true;
    } catch (error) {
      MessagePlugin.error(error instanceof Error ? error.message : '保存会话失败');
      return false;
    }
  }, [saveConversation]);

  const handlePinConversation = useCallback((id: string, pinned: boolean) => updateConversation(id, { pinned }), [updateConversation]);

  const handleArchiveSession = useCallback(async (id: string, archived: boolean) => {
    if (!await updateConversation(id, {}, archived)) return;
    if (projects.length) void fetchProjects();
    MessagePlugin.success(archived ? '会话已归档' : '已取消归档');
  }, [updateConversation, fetchProjects, projects.length]);

  const handleCopyConversation = useCallback(async (id: string, local = false) => {
    try {
      const read = local ? readLibraryConversationMarkdown : readSessionMarkdown;
      const { markdown } = await read(id, agentId => registry.getAgent(agentId)?.name ?? agentId);
      if (!await copyText(markdown)) throw new Error('无法访问剪贴板');
      MessagePlugin.success('已复制 Markdown 对话全文');
    } catch (error) {
      MessagePlugin.error(error instanceof Error ? error.message : '复制会话失败');
    }
  }, [registry]);

  const handleOpenConversationWindow = useCallback(async (id: string, local = false) => {
    const target = sessions.find(session => session.id === id);
    if (!target && !local) return;
    const desktop = (window as Window & { clab?: { openConversationWindow?: (id: string, local?: boolean) => Promise<boolean> } }).clab;
    try {
      if (target?.isLocal && !await updateConversation(id, { title: target.title })) return;
      if (desktop?.openConversationWindow) {
        if (!await desktop.openConversationWindow(id, local)) throw new Error('无法打开会话窗口');
      } else {
        const path = local ? `/?${new URLSearchParams({ conversation: id })}` : `/chat/${encodeURIComponent(id)}`;
        window.open(path, '_blank', 'noopener,noreferrer,popup');
      }
    } catch (error) {
      MessagePlugin.error(error instanceof Error ? error.message : '无法打开会话窗口');
    }
  }, [sessions, updateConversation]);

  /**
   * 导出会话为 Markdown（P6）。
   *
   * 成败都要给反馈：下载动作发生在浏览器里，用户看不到文件系统，
   * 静默成功和静默失败都让人以为「点了没反应」。Agent 名用注册表
   * 现译，群聊导出时每个气泡才有作者名（而不是一串 id）。
   */
  const handleExportSession = useCallback(
    async (sessionId: string, local = false) => {
      try {
        const resolveAgent = (id: string) => registry.getAgent(id)?.name ?? id;
        const { fileName } = local
          ? downloadSessionMarkdown(await readLibraryConversationMarkdown(sessionId, resolveAgent))
          : await exportSessionToMarkdown(sessionId, resolveAgent);
        MessagePlugin.success(`已导出 ${fileName}`);
      } catch (err) {
        MessagePlugin.error(`导出失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [registry]
  );

  const handleSelectSession = useCallback(
    (sessionId: string, decisionId?: string, chapterId?: string, messageId?: string) => {
      setCurrentSessionId(sessionId);
      const params = new URLSearchParams(returnProjectId ? viewLocation.search : '');
      params.delete('conversation');
      const anchor = messageId ? `#msg-${encodeURIComponent(messageId)}` :
        chapterId ? `#book-decision-${encodeURIComponent(chapterId)}` :
        decisionId ? `#research-decision-${encodeURIComponent(decisionId)}` : '';
      const target = `/chat/${encodeURIComponent(sessionId)}${params.size ? `?${params}` : ''}${anchor}`;
      if (target !== `${location.pathname}${location.search}${location.hash}`) navigate(target);
    },
    [navigate, setCurrentSessionId, returnProjectId, viewLocation.search, location]
  );

  const openForwardLink = useCallback((id: string, messageId: string) => {
    handleSelectSession(id, undefined, undefined, messageId);
  }, [handleSelectSession]);

  async function forwardConversation(recipient: ForwardRecipient, prompt: string, model?: string) {
    if (!forwardSource) return;
    const res = await api.post(`/api/sessions/${encodeURIComponent(forwardSource.id)}/forwards`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: forwardSource.messageId, recipient, prompt, model }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(String(result.error || t('handoff.failed')));
    if (result.created) {
      addSession({ id: result.targetId, title: result.title, agentId: recipient.id,
        cwd: result.cwd ?? undefined, projectId: result.projectId ?? undefined,
        kind: 'direct', model: result.model || '', createdAt: new Date(), messages: [] });
    }
    openForwardLink(result.targetId, result.messageId);
    void loadSessionMessages(result.targetId, true);
  }

  const assistantRunningLocally = runningIds.includes(ASSISTANT_SESSION_ID);
  useEffect(() => {
    if (currentSessionId !== ASSISTANT_SESSION_ID || assistantRunningLocally) return;
    const controller = new AbortController();
    let revision: string | undefined;
    const refresh = async () => {
      if (document.hidden) return;
      try {
        const response = await api.get('/api/assistant/session/status', { signal: controller.signal });
        if (!response.ok) return;
        const info = await response.json();
        if (controller.signal.aborted || revision === info.revision) return;
        revision = info.revision;
        await loadSessionMessages(ASSISTANT_SESSION_ID, true);
      } catch { /* The next check can reconnect. */ }
    };
    const timer = window.setInterval(refresh, 3000);
    window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [currentSessionId, assistantRunningLocally, loadSessionMessages]);

  const handleSelectChatArchive = useCallback((key: string) => {
    if (key === chatArchiveKey) return;
    setCurrentSessionId(null);
    const params = new URLSearchParams(viewLocation.pathname === '/' || urlSessionId ? viewLocation.search : '');
    params.set('conversation', key);
    if (viewLocation.pathname === '/memory') params.set('fromMemory', memorySelected ?? DEFAULT_MEMORY_VIEW);
    navigate(`/?${params}`);
  }, [chatArchiveKey, memorySelected, navigate, setCurrentSessionId, viewLocation.pathname, viewLocation.search, urlSessionId]);

  const closeChatArchive = useCallback(() => {
    if (returnMemoryView) {
      navigate(`/memory?${new URLSearchParams({ view: returnMemoryView })}`, { replace: true });
      return;
    }
    const params = new URLSearchParams(viewLocation.search);
    params.delete('conversation');
    navigate(params.size ? `/?${params}` : '/', { replace: true });
  }, [navigate, returnMemoryView, viewLocation.search]);

  useEffect(() => {
    const change = libraryChange.change;
    if (change && !change.conversation && change.key === chatArchiveKey) closeChatArchive();
  }, [libraryChange, chatArchiveKey, closeChatArchive]);

  const changeLibraryConversation = useCallback(async (key: string, patch?: LocalConversationPatch) => {
    try {
      const path = `/api/library/conversations/${encodeURIComponent(key)}`;
      const response = patch
        ? await api.patch(path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
        : await api.delete(path);
      const data = await response.json().catch(() => ({}));
      if (!response.ok && (patch || response.status !== 404)) throw new Error(data.error || '本机会话操作失败');
      const change = { key, conversation: patch ? data.conversation as LocalConversation : null };
      applyLibraryChange(change);
      libraryChannel.current?.postMessage(change);
      if (!patch) {
        if (projects.length) void fetchProjects();
        MessagePlugin.success('已永久删除 Clab 中的会话副本');
      } else if (patch.archived !== undefined) {
        MessagePlugin.success(patch.archived ? '会话已归档' : '已取消归档');
      }
      return true;
    } catch (error) {
      MessagePlugin.error(error instanceof Error ? error.message : '本机会话操作失败');
      return false;
    }
  }, [applyLibraryChange, projects.length, fetchProjects]);

  /**
   * A132：把「会话 id → 标题」注册给权限 store，供系统通知用。
   *
   * store 在 App 之外（不依赖 React），拿不到会话列表；反过来由 App 注册进去，
   * 通知标题才写得出「研发小组 等待授权」而不是一串 UUID。
   */
  useEffect(() => {
    setSessionTitleResolver(id => sessions.find(s => s.id === id)?.title || '未知会话');
    return () => setSessionTitleResolver(null);
  }, [sessions]);

  /**
   * A132：点系统通知 → 跳到那条会话。
   *
   * 只做「定位」，**不做任何答复** —— 通知里没有批准按钮，这条桥也不提供
   * 「批准」通道（`preload.cjs` 里刻意没有 permission-response）。
   * 浏览器开发态没有 `window.clab`，可选链直接跳过。
   */
  useEffect(() => {
    const bridge = (window as unknown as {
      clab?: { onPermissionFocus?: (cb: (sessionId: string) => void) => () => void };
    }).clab;
    const off = bridge?.onPermissionFocus?.(id => handleSelectSession(id));
    return () => off?.();
  }, [handleSelectSession]);

  useEffect(() => {
    const bridge = (window as Window & { clab?: { onAttentionFocus?: (callback: () => void) => () => void } }).clab;
    return bridge?.onAttentionFocus?.(() => {
      setCurrentSessionId(null);
      navigate('/attention');
    });
  }, [navigate, setCurrentSessionId]);

  /**
   * M01：harness 进程壳状态 → 界面明说。
   *
   * 「核心服务重启了一次，正在恢复」这条文案是 M01 验收的硬要求：杀掉
   * harness 必须看得见，而不是界面静悄悄地自己恢复。restarting 在重启
   * 期间可能出现多次（退避 3 次），用 key 去重弹一次即可 —— 恢复后的
   * 真实状态由页面刷新/数据重拉兜底。浏览器开发态没有 window.clab，
   * 可选链直接跳过。
   */
  useEffect(() => {
    const bridge = (window as unknown as {
      clab?: {
        onHarnessEvent?: (cb: (ev: { type: string; port?: number }) => void) => () => void;
      };
    }).clab;
    if (!bridge?.onHarnessEvent) return;
    const off = bridge.onHarnessEvent(ev => {
      if (ev.type === 'restarting') {
        MessagePlugin.info('核心服务重启了一次，正在恢复…');
      } else if (ev.type === 'recovered') {
        MessagePlugin.success('核心服务已恢复');
      }
      // gave-up 由主进程弹原生对话框，渲染端不重复打扰
    });
    return () => off?.();
  }, []);

  /**
   * A119：选中一个项目 —— 状态与 URL 一起改。
   *
   * 为什么不在 effect 里由 state 反推 URL：那样「点一下多一条历史记录」和
   * 「state 被别处改（比如刚添加完项目）也顺带改 URL」会混在一起，出问题时
   * 分不清是谁触发的。这里显式成对调用，因果一眼可见。
   *
   * `null` = 回到「项目栏但没选具体项目」，对应 `/projects`。
   */
  const handleSelectProject = useCallback(
    (projectId: string | null) => {
      const target = projectId ? `/projects/${encodeURIComponent(projectId)}` : '/projects';
      setSelectedProjectId(projectId);
      if (target !== location.pathname) navigate(target);
    },
    [navigate, location.pathname]
  );

  /**
   * A164：选中一条扩展（state → URL）。
   *
   * 与 `handleSelectProject` 对称。name 要 encodeURIComponent —— 技能名里
   * 有点号、斜杠的不少（`ui-ux-pro-max`、`superpowers/brainstorming`），
   * 不编码会把路径切错，落到 `/extensions/skill/superpowers` 上。
   */
  const handleSelectExtension = useCallback(
    (kind: ExtensionKind, name: string) => {
      const target = `/extensions/${kind}/${encodeURIComponent(name)}`;
      setSelectedExt({ kind, name });
      if (target !== location.pathname) navigate(target);
    },
    [navigate, location.pathname]
  );

  /**
   * A164：移除一条扩展的 **OPC 副本**（源文件不动）。
   *
   * 删完必须把选中项一起清掉并导航回列表：不清的话 URL 还指着一条
   * 已经不存在的扩展，那个「深链失效」的 effect 也会在下一帧补一刀 ——
   * 两处同时 navigate 会让后退历史里多出一条空记录。
   */
  const handleDeleteExtension = useCallback(
    async (kind: string, name: string) => {
      const ok = await removeExtension(kind, name);
      if (ok) {
        setSelectedExt(null);
        navigate('/extensions', { replace: true });
      }
      return ok;
    },
    [removeExtension, navigate]
  );

  /**
   * A164：窄屏单栏模式下的「返回列表」。
   *
   * 与项目详情不同，扩展列表**不记住选中项**在返回后回填 —— 返回的语义是
   * 「我要挑另一条」，把刚才那条继续标着高亮会让人以为它还是当前页。
   */
  const handleBackToExtensions = useCallback(() => {
    setSelectedExt(null);
    navigate('/extensions');
  }, [navigate]);

  /**
   * A164：从本机所有 Agent 目录导入一次。
   *
   * 报告必须弹给用户看 —— 「导入」这个动作在用户脑子里是「装东西」，
   * 而它实际做的是「读一遍已有目录」。不说清「新增 0 / 未变 25」，
   * 他会以为导入失败了，然后反复点。
   */
  const handleImportExtensions = useCallback(async () => {
    const report = await runExtImport();
    if (!report) return;
    const parts = [
      `新增 ${report.added}`,
      `更新 ${report.updated}`,
      `未变 ${report.unchanged}`,
    ];
    if (report.conflicts.length > 0) parts.push(`${report.conflicts.length} 条冲突`);
    if (report.blocked.length > 0) parts.push(`${report.blocked.length} 条含敏感内容`);
    MessagePlugin.success(`导入完成：${parts.join(' · ')}`);
  }, [runExtImport]);

  /**
   * A117：添加项目。
   *
   * 两个入口合一：不传 `cwd` 时开原生目录对话框（Electron），传了就按手输
   * 路径提交（浏览器开发态 / 验证脚本没有 `window.clab`）。
   * 后端是「取或建」—— 同一个目录重复添加只会刷新 last_opened_at，不会
   * 造出第二行，所以这里不必先查重。
   */
  const handleAddProject = useCallback(async (cwd?: string) => {
    let dir = cwd;
    if (!dir) {
      const picked = await pickDirectory();
      if (!picked) return; // 用户取消 / 当前环境没有原生对话框：安静退出
      dir = picked;
    }
    try {
      const clone = window.location.hostname.endsWith('.localhost') && /^(?:https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(dir);
      const r = await api.post('/api/projects', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clone ? { cloneUrl: dir } : { cwd: dir }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || '添加项目失败');
      await fetchProjects();
      if (j.project?.id) handleSelectProject(j.project.id);
      MessagePlugin.success(`已添加项目「${j.project?.name ?? dir}」`);
    } catch (e: any) {
      // 目录不存在是这里最常见的失败（后端 validateDirectory 会拦），
      // 必须把后端那句话原样给用户 —— 它带着具体路径，比「添加失败」有用得多。
      MessagePlugin.error(e?.message || '添加项目失败');
    }
  }, [fetchProjects, handleSelectProject]);

  /** 在项目下开新会话：cwd 一起带上，后端会按 cwd 自动绑到同一个项目（A98） */
  const handleNewSessionInProject = useCallback(
    (project: Project, agentId: string) => {
      const agent = registry.getAgent(agentId);
      const newSession: Session = {
        id: uuidv4(),
        title: agent?.name || '新对话',
        // A162：不是同一个 Agent 就不继承界面上的模型名
        model: modelForNewSession(agentId),
        agentId,
        permissionMode: 'default',
        createdAt: new Date(),
        messages: [],
        cwd: project.path,
        // 本地先标上，落库前就能在项目详情里看见；后端会按 cwd 算出同一个 id
        projectId: project.id,
        isLocal: true,
      };
      setHiddenWorkspaceForDraft(newSession.id);
      setSessions(prev => [newSession, ...prev]);
      setCurrentSessionId(newSession.id);
      navigate(`/chat/${newSession.id}`);
    },
    [registry, modelForNewSession, setSessions, setCurrentSessionId, navigate]
  );

  const handleRenameProject = useCallback(async (project: Project, name: string) => {
    try {
      const r = await api.patch(`/api/projects/${project.id}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j?.error || '重命名失败');
      }
      // 本地先改，避免等一次往返才看到新名字
      setProjects(prev => prev.map(p => (p.id === project.id ? { ...p, name } : p)));
    } catch (e: any) {
      MessagePlugin.error(e?.message || '重命名失败');
      await fetchProjects();
    }
  }, [fetchProjects]);

  const handleDeleteProject = useCallback(async (project: Project) => {
    try {
      const r = await api.delete(`/api/projects/${project.id}`);
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j?.error || '移除项目失败');
      }
      await fetchProjects();
      // 会话的 project_id 已被后端置空 —— 本地那份也要跟着清，否则项目
      // 视图里还能看见已经解绑的会话（要等下一次 fetchSessions 才消失）
      setSessions(prev => prev.map(s => (s.projectId === project.id ? { ...s, projectId: undefined } : s)));
      // A119：选中态与 URL 一起收。只清 state 的话，深链同步的 effect 会
      // 拿 URL 里的旧 id 把它写回去（URL 说还选着、库里已经没有这个项目）。
      if (selectedProjectId === project.id) handleSelectProject(null);
      MessagePlugin.success(`已移除「${project.name}」`);
    } catch (e: any) {
      MessagePlugin.error(e?.message || '移除项目失败');
    }
  }, [fetchProjects, setSessions, selectedProjectId, handleSelectProject]);

  /**
   * A33 分支：把「截至这条消息」的会话复制成一个新会话并跳过去。
   *
   * 复制发生在**后端**（会话元数据 + 全部消息逐条重落），前端只拿新 id 走
   * 「刷新列表 → 选中 → 导航」三步。为什么不本地复制：消息里可能带图片
   * 块、成本统计、blocks JSON，本地拼一份迟早与库里的口径不一致，
   * 而刷新后真正被读出来的是库里那份。
   */
  const forkConversation = useCallback(
    async (sessionId: string, messageId?: string) => {
      try {
        const res = await api.post(`/api/sessions/${sessionId}/branch`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messageId }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
        // 新会话不在本地列表里，必须先拉一次列表 —— 否则刷新后它会消失
        await fetchSessions();
        handleSelectSession(j.sessionId);
        MessagePlugin.success(`已分支出新会话（${j.messageCount} 条历史）`);
      } catch (err) {
        MessagePlugin.error(
          `分支失败：${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [fetchSessions, handleSelectSession]
  );
  const handleBranch = useCallback((message: Message) => {
    if (currentSessionId) void forkConversation(currentSessionId, message.id);
  }, [currentSessionId, forkConversation]);

  /**
   * 会话栏「+」菜单里的「重新探测」。
   *
   * 这个应用里没有「加好友」——联系人就是本机已装、能被探测到的 Agent。
   * 所以「重新探测」的正确落点是**通讯录 + 重新探测**：新装一个 Agent
   * 之后，用户点这里就能让它出现在名单里，而不是给一个填 ID 的空表单。
   */
  const handleAddContacts = useCallback(() => {
    setCurrentSessionId(null);
    navigate('/contacts');
    registry.probe();
  }, [navigate, registry.probe, setCurrentSessionId]);

  /**
   * 从通讯录发起一对一对话：先建一个空的本地会话，首条消息发出时后端落库。
   *
   * A119：这个空壳会话**就是「新建对话页」的载体** —— 内容区只在
   * `currentSession` 存在时才渲染 ChatPage，而 ChatPage 在「会话为空」时
   * 整页渲染 NewChatView。所以「先建空壳」不是冗余动作，是进入新建页的
   * 唯一路径（项目详情里的「新建会话」同理）。
   *
   * 由此带来一个必须一起修的约束：空壳会话绑的 Agent 才是**事实**，
   * 新建页里那张 Agent 卡片的高亮/预览必须跟着它走，不能各说各话。
   * 见 ChatPage 的 `draftAgentId` 与 `onRebindAgent`。
   */
  const handleStartChatWith = useCallback(
    (agentId: string, fresh = false, connectedAgent?: RegisteredAgent) => {
      const existing = fresh ? undefined : sessions.find(s => s.agentId === agentId && !s.archivedAt);
      if (existing) {
        handleSelectSession(existing.id);
        return;
      }

      const agent = connectedAgent ?? registry.getAgent(agentId);
      const newSession: Session = {
        id: uuidv4(),
        title: agent?.name || '新对话',
        // A162：从别的 Agent 那边过来时不许继承它的模型名
        model: modelForNewSession(agentId),
        agentId,
        permissionMode: 'default',
        createdAt: new Date(),
        messages: [],
        // 尚未落库：首条消息发出时后端才会按这个 id 建记录
        isLocal: true,
      };

      setHiddenWorkspaceForDraft(newSession.id);
      setSessions(prev => [newSession, ...prev]);
      setCurrentSessionId(newSession.id);
      navigate(`/chat/${newSession.id}`);
    },
    [sessions, registry, modelForNewSession, setSessions, setCurrentSessionId, navigate, handleSelectSession]
  );

  const handleStartConnectedAgent = (agent: RegisteredAgent) => {
    registry.rememberAgent(agent);
    handleStartChatWith(agent.id, true, agent);
  };

  const draftAgents = registry.agents.filter(agent => agentEntryAction(agent) === 'chat');
  const defaultDraftAgent = draftAgents.find(agent => agent.diagnostic?.source === 'runtime' &&
    agent.diagnostic.class === 'ok')?.id ?? draftAgents.find(agent => agent.status.availability === 'ready')?.id ?? draftAgents[0]?.id;

  const handleNewTask = () => handleStartChatWith(defaultDraftAgent ?? '', true);
  const [scheduleTarget, setScheduleTarget] = useState<{ id: string; title: string; kind: 'group' } | 'all' | null>(null);

  useEffect(() => {
    if (!defaultDraftAgent || !currentSession?.isLocal || currentSession.agentId || currentSession.kind === 'group') return;
    updateSession(currentSession.id, { agentId: defaultDraftAgent });
  }, [currentSession, defaultDraftAgent, updateSession]);

  /** 换 Agent 后仍使用同一条会话，持久会话的上下文由服务端续接。 */
  const handleRebindAgent = useCallback(
    async (agentId: string) => {
      const target = currentSession;
      if (!target || target.kind === 'group' || target.id === ASSISTANT_SESSION_ID || target.agentId === agentId ||
          switchingSessionRef.current || activeSessionIds.includes(target.id)) return;
      const nextAgent = registry.getAgent(agentId);
      if (!nextAgent) return;

      if (!target.isLocal) {
        switchingSessionRef.current = target.id;
        setAgentSwitchSession(target.id);
        try {
          const response = await api.post(`/api/sessions/${encodeURIComponent(target.id)}/handoff`, {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetAgentId: agentId, expectedAgentId: target.agentId ?? null }),
          });
          if (!response.ok) {
            const result = await response.json().catch(() => null);
            MessagePlugin.error(result?.error || t('chat.input.agentSwitchFailed'));
            if (response.status === 409) void fetchSessions();
            return;
          }
        } catch {
          MessagePlugin.error(t('chat.input.agentSwitchFailed'));
          return;
        } finally {
          switchingSessionRef.current = undefined;
          setAgentSwitchSession(undefined);
        }
      }
      const previousName = target.agentId && registry.getAgent(target.agentId)?.name;
      const autoTitle = target.isLocal && (isAutoSessionTitle(target.title) || target.title === previousName);
      updateSession(target.id, { agentId, reasoningEffort: '', dangling: null, ...(autoTitle && { title: nextAgent.name }) });
      updateSessionModel(target.id, '');
      if (viewedSessionRef.current === target.id) {
        setSelectedModel('');
        if (resumePrompt?.sessionId === target.id) void resolveResumeConfirm('cancel');
      }
    },
    [currentSession, activeSessionIds, registry, fetchSessions, updateSession, updateSessionModel, setSelectedModel, resumePrompt, resolveResumeConfirm]
  );

  /**
   * 切换主导航。
   *
   * ## 为什么这里要**同步**清掉当前会话（2026-10-18 修卡顿）
   *
   * 从设置页点「消息 / 通讯录」时，原先只 `navigate('/')`，会话 id 由
   * 「URL → sessionId」的 effect 在**渲染之后**清掉。于是这一帧里
   * `currentSession` 还在：
   *   ① React 先把整个 ChatPage 挂起来（懒加载组件 + 整段聊天记录重渲染，
   *      消息里的 markdown 全部重新解析）；
   *   ② effect 跑完，session 变 null，ChatPage 立刻又被卸载。
   * 一次点击要付一次「完整挂载 + 完整卸载」的代价 —— 用户感受到的就是
   * 「从设置页切回消息/通讯录明显卡一下」，会话越长越明显。
   *
   * 现在在同一个 handler 里先清会话再导航：第一帧就没有 ChatPage，
   * 那一次昂贵的挂载根本不会发生。
   *
   * 注意「消息」页在**非**设置页时不清理 —— 那里点「消息」的语义是
   * 「回到消息栏」，右侧正在看的会话应该留着。
   */
  const handleNavigate = useCallback((key: NavKey) => {
    if (key === 'chats' && !isSettingsPage && nav === 'chats') {
      if (isKnowledgeSearch) closeKnowledgeSearch();
      return;
    }
    let target = key === 'chats' ? '/' : `/${key}`;
    if (key === 'projects' && selectedProjectId) target += `/${encodeURIComponent(selectedProjectId)}`;
    if (key === 'extensions' && selectedExt) target += `/${selectedExt.kind}/${encodeURIComponent(selectedExt.name)}`;
    if (location.pathname === target && !location.search && !location.hash) return;
    setCurrentSessionId(null);
    navigate(target);
  }, [navigate, nav, isSettingsPage, isKnowledgeSearch, closeKnowledgeSearch, setCurrentSessionId, selectedProjectId, selectedExt, location]);

  /**
   * A37：设置从「整页路由」改成「弹窗」。
   *
   * 路由仍然是 `/settings`（深链、刷新、返回键都还能用），但界面上不再
   * 把主内容替换掉 —— 会话留在下面当背景，设置浮在上面。
   *
   * 关闭时要回到**打开它之前**那一页，而不是固定跳回首页：用户常常是
   * 「正在看某个会话 → 改个外观 → 关掉继续看」，跳回首页等于把上下文弄丢。
   */
  const handleOpenSettings = useCallback(() => {
    if (!isSettingsPage) navigate('/settings');
  }, [isSettingsPage, navigate]);

  /**
   * 打开设置并定位到某条 Agent 的凭据行（A71）。
   *
   * 为什么带 `?agent=` 而不是只打开设置页：`method:'key'` 的条目（豆包 / Kimi /
   * WorkBuddy）的下一步就是"填一个 Key"，而设置页里有好几行凭据。只把用户送到
   * 门口、让他自己在一列里找，等于把「快捷」丢掉了一半。
   */
  const handleOpenCredential = useCallback(
    (agentId: string) => {
      // A129：自建厂商的 Key 归「自定义模型厂商」编辑器管，凭据列表里没有它的行 ——
      // 带 `?agent=` 过去会找不到锚点，直接落到那个分区。
      if (agentId.startsWith('custom-')) {
        navigate('/settings?section=login');
        return;
      }
      // 必须带 section=login：设置页默认停在「外观」，而凭据行只在
      // 「登录配置」里渲染 —— 不带的话 `?agent=` 的定位会静默失败，
      // 用户就被扔在外观页（这正是之前那个 bug）。
      navigate(`/settings?section=login&agent=${encodeURIComponent(agentId)}`);
    },
    [navigate]
  );

  const handleCloseSettings = useCallback(() => {
    const from = settingsReturnIndex.current;
    const current = window.history.state?.idx as number | undefined;
    if (from !== undefined && current !== undefined && current > from) navigate(from - current);
    else navigate(settingsReturnRef.current, { replace: true });
  }, [navigate]);

  /**
   * 删除一个自建 Agent（A114）。
   *
   * 后端会一并清掉定义、Key 与内存态。删完必须重拉名册，否则通讯录里
   * 还挂着这一条，点进去又是 404。detailAgent 也一并关掉 —— 它引用的
   * 就是刚被删掉的那个对象。
   */
  const handleDeleteCustomAgent = useCallback(
    async (agentId: string) => {
      try {
        const res = await api.delete(`/api/agents/custom/${encodeURIComponent(agentId)}`);
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          MessagePlugin.warning((data as { error?: string }).error || '删除失败');
          return;
        }
        if (window.location.pathname === '/contacts' && new URLSearchParams(window.location.search).get('agent') === agentId) {
          closeAgentDetail();
        }
        await registry.load();
      } catch (err) {
        MessagePlugin.warning((err as Error).message || '删除失败');
      }
    },
    [closeAgentDetail, registry]
  );

  /**
   * 把内置 Agent 从列表移除 / 放回（可恢复）。
   *
   * `registry.hideAgent/showAgent` 内部已经重拉名册；这里只负责失败提示，
   * 以及移除后关掉正停在该条目的资料页 —— 它引用的对象已经从列表消失。
   */
  const handleHideBuiltinAgent = useCallback(
    async (agentId: string) => {
      const ok = await registry.hideAgent(agentId);
      if (!ok) {
        MessagePlugin.warning('移除 Agent 失败，请稍后重试');
        return;
      }
      if (window.location.pathname === '/contacts' && new URLSearchParams(window.location.search).get('agent') === agentId) {
        closeAgentDetail();
      }
    },
    [closeAgentDetail, registry]
  );

  const handleShowBuiltinAgent = useCallback(
    async (agentId: string) => {
      const ok = await registry.showAgent(agentId);
      if (!ok) MessagePlugin.warning('恢复 Agent 失败，请稍后重试');
    },
    [registry]
  );

  // Esc 关闭设置弹窗。弹窗的键盘出口是必备项 —— 鼠标在滑杆上时，
  // 用户最直觉的动作是「按 Esc」，而不是把指针移到右上角那个 × 上。
  useEffect(() => {
    if (!isSettingsPage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleCloseSettings();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isSettingsPage, handleCloseSettings]);

  /**
   * 追加/合并一条群聊消息。
   *
   * 合并而不是替换：流式过程中同一 id 的消息会来很多次，每次只带增量字段
   * （正文、思考、某个工具的状态）。整条替换会把没在那一次事件里出现的
   * 字段（contentBlocks、thinking）抹掉。
   */
  const upsertGroupMessage = useCallback(
    (sessionId: string, message: Message) => {
      setSessions(prev =>
        prev.map(s => {
          if (s.id !== sessionId) return s;
          const idx = s.messages.findIndex(m => m.id === message.id);
          if (idx < 0) return { ...s, messages: [...s.messages, message] };
          const next = [...s.messages];
          next[idx] = { ...next[idx], ...message };
          return { ...s, messages: next };
        })
      );
    },
    [setSessions]
  );

  /**
   * 改群聊的编排模式。本地先改（界面立刻响应），再 PATCH 后端持久化。
   * 后端 /api/group-chat 每次请求也会带 mode，这里主要是为了让
   * 「刷新后模式还在」。
   */
  const handleOrchestrationChange = useCallback(
    (mode: OrchestrationMode) => {
      if (!currentSessionId) return;
      updateSession(currentSessionId, { orchestration: mode });
      void api.patch(`/api/sessions/${currentSessionId}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orchestration: mode }),
      }).catch(err => console.error('保存编排模式失败:', err));
    },
    [currentSessionId, updateSession]
  );

  /**
   * 改群成员（本地 + PATCH）。
   *
   * 建群时写第一批名单，之后由群聊成员栏的「邀请 / 移出」增量修改
   * （见 GroupMemberPanel）。两条路都走这里，落库形状一致。
   */
  const handleMembersChange = useCallback(
    (agentIds: string[]) => {
      if (!currentSessionId) return;
      updateSession(currentSessionId, { agentIds });
      void api.patch(`/api/sessions/${currentSessionId}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentIds }),
      }).catch(err => console.error('保存群成员失败:', err));
    },
    [currentSessionId, updateSession]
  );

  /**
   * 改群名。
   *
   * 本地先改（群聊头部立刻显示新名字），再 PATCH 持久化。
   *
   * ⚠️ 本地空壳会话（isLocal，从通讯录刚建、还没发过消息）**不发 PATCH** ——
   *    后端此刻还没有这条记录，请求必然 404，控制台会多一条无意义的报错。
   *    这类群的改名留在内存里，等首条消息落库时由 /api/group-chat 的
   *    `title` 字段一起带上（见 useGroupChat 的 title 选项）。
   */
  const handleRenameGroup = useCallback(
    (title: string) => {
      if (!currentSessionId) return;
      updateSession(currentSessionId, { title });
      const isLocal = sessions.find(s => s.id === currentSessionId)?.isLocal;
      if (isLocal) return;
      void api.patch(`/api/sessions/${currentSessionId}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      }).catch(err => console.error('保存群名失败:', err));
    },
    [currentSessionId, updateSession, sessions]
  );

  const handleSaveGroupMemory = useCallback(async (sessionId: string, text: string) => {
    const response = await api.patch(`/api/sessions/${sessionId}`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupMemory: text }),
    });
    if (!response.ok) {
      const { error } = await response.json();
      throw new Error(error || '协作指令保存失败');
    }
    updateSession(sessionId, { groupMemory: text.trim() ? text : undefined });
  }, [updateSession]);

  const handleCreateGroup = useCallback<CreateGroup>(
    async (agentIds, { title, mode }) => {
      if (agentIds.length === 0) return false;
      const names = agentIds.map(id => registry.getAgent(id)?.name || id);
      const permissionMode = mode === 'research' ? 'plan' : 'default';
      const groupTitle = title || names.slice(0, 3).join('、') + (names.length > 3 ? ' 等' : '');
      let newSession: Session;
      try {
        const response = await api.post('/api/sessions', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'group', title: groupTitle, agentIds, orchestration: mode, permissionMode }),
        });
        const { session: saved, error } = await response.json();
        if (!response.ok || !saved?.id) throw new Error(error || '创建群聊失败');
        newSession = {
          id: saved.id,
          title: groupTitle,
          model: saved.model,
          permissionMode,
          createdAt: new Date(saved.created_at),
          messages: [],
          kind: 'group',
          agentIds,
          orchestration: mode,
        };
      } catch (error) {
        MessagePlugin.error(error instanceof Error ? error.message : '创建群聊失败');
        return false;
      }

      setSessions(prev => [newSession, ...prev]);
      setCurrentSessionId(newSession.id);
      navigate(`/chat/${newSession.id}`);
      return true;
    },
    [registry, setSessions, setCurrentSessionId, navigate]
  );

  /**
   * 权限档位是**会话级设置**（A123）。
   *
   * 这里原本是一个全局 `useState('default')`：芯片改的是它，而发消息时 `useChat`
   * 读的是 `currentSession.permissionMode` —— 两个来源永不相交。后果是「选了全放行、
   * 下一轮还是弹窗问授权」，而芯片上看不出任何异常（它显示的正是自己刚设的值）。
   * 现在读会话、写会话（PATCH 落库），与工作目录 / 思考档位走同一条链。
   *
   * 不需要「先记一个待用值」的中间态：芯片只在有 currentSession 时才渲染。
   */
  const permissionMode: PermissionMode = currentSession?.permissionMode ?? 'default';
  const setPermissionMode = useCallback(
    (mode: PermissionMode) => {
      if (currentSession) void setSessionPermissionMode(currentSession.id, mode);
    },
    [currentSession, setSessionPermissionMode]
  );

  /**
   * 单栏模式下「该显示哪一栏」。
   *
   * 判据是「用户是否正在看某个具体对象」：打开了资料页或会话 → 显示内容区；
   * 否则显示列表。宽屏下两栏同时显示，这个判断不参与。
   */
  /**
   * 单栏模式（窄屏）下「列表栏」与「内容区」互斥。
   *
   * A117：项目详情也算内容区 —— 否则窄屏点一个项目，右侧的详情根本不渲染，
   * 看起来像「点了没反应」。
   */
  const showContent = isAttention || (isKnowledgeSearch ? !!knowledgeSelected : (
    !!chatArchiveKey ||
    !!detailAgent ||
    !!currentSession ||
    (nav === 'projects' && !!selectedProjectId) ||
    /* A164：扩展详情也算内容区 —— 否则窄屏点一条扩展，右侧详情根本不渲染，
       看起来像「点了没反应」（与项目详情同一条）。 */
    (nav === 'extensions' && !!selectedExt) ||
    (nav === 'memory' && !!memorySelected) ||
    (nav === 'insights' && !!insightsSelected)
  ));
  const showColumn = !isAttention && (!compact || !showContent);

  /**
   * A77：工作区面板什么时候真的渲染。
   *
   * 两个条件缺一不可：
   *   - 用户把它展开着（偏好）；
   *   - 是**一对一**会话。群聊成员各有各的 cwd，一个面板只能指向其中
   *     某一个，那等于谎报一个不存在的「共同工作目录」——与 A63 不在
   *     群聊头部放工作区徽标是同一条理由。
   *
   * 早先还有第三个条件「不是窄屏单栏模式」。C2 起窄屏不再等于「没有面板」：
   * 面板改成浮层抽屉，列宽不吃紧，所以这一条去掉了。
   */
  /**
   * C2：窄窗里工作区不再占列宽，改成浮层抽屉。
   *
   * 1100px 以下让工作区浮在聊天列上，优先给回复留出阅读宽度。
   * 左侧列表仍按自己的断点切换，抽屉宽度不能越过聊天列。
   */
  const drawerWorkspace = useMediaQuery('(max-width: 1100px)');
  // 新会话先露出输入框。只隐藏会挡住聊天的抽屉，保留工作区偏好。
  const hideDraftDrawer = drawerWorkspace && currentSession?.id === hiddenWorkspaceForDraft;
  const showWorkspace =
    workspaceOpen && !!currentSession && currentSession.kind !== 'group' && !hideDraftDrawer;
  const workspaceFocused = showWorkspace && focusedWorkspaceSession === currentSession?.id;
  const chatPaneRef = useRef<HTMLDivElement>(null);
  const workspaceCoversChat = showWorkspace && (drawerWorkspace || workspaceFocused);
  useLayoutEffect(() => {
    if (chatPaneRef.current) chatPaneRef.current.inert = workspaceCoversChat;
  }, [workspaceCoversChat, currentSession?.id, nav]);

  const openWorkspace = () => {
    if (currentSession?.id === hiddenWorkspaceForDraft) setHiddenWorkspaceForDraft(undefined);
    if (!workspaceOpen) setWorkspaceVisibility(true);
  };

  const hideWorkspace = useCallback(() => {
    setFocusedWorkspaceSession(null);
    setWorkspaceVisibility(false);
  }, [setWorkspaceVisibility]);

  const closeWorkspace = useCallback(() => {
    hideWorkspace();
    requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>('[data-workspace-toggle="expand"]')?.focus({ preventScroll: true });
    });
  }, [hideWorkspace]);

  useEffect(() => {
    setFocusedWorkspaceSession(null);
  }, [currentSession?.id]);

  /**
   * A174：正文外链「在应用内打开」的**面板开关**这一半。
   *
   * 链接本身由 `WorkspacePanel` 加载（它取走 pending），这里只决定要不要
   * 把面板打开 —— 以及**打不开时**退回去用系统浏览器：
   * 窄屏（工作区与列表二选一）和群聊（没有共同工作目录，见上文
   * `showWorkspace`）都不渲染面板，硬切过去就是「点了没反应」。
   */
  useEffect(() => {
    const onOpenRequest = (ev: Event) => {
      const url = (ev as CustomEvent<{ url?: string }>).detail?.url;
      if (!url) return;
      /* 面板打不开的两种现实：窄屏单列（工作区与列表二选一）、群聊（没有
         共同工作目录）。这里**不能**用 `showWorkspace` 判 —— 它要求
         `workspaceOpen` 已经为真，而面板通常正是被这次点击才打开的，
         用当前值判等于自己否掉自己。 */
      const canOpenPanel = !!currentSession && currentSession.kind !== 'group';
      if (!canOpenPanel) {
        clearPendingWorkspaceUrl();
        void openInSystemBrowser(url);
        return;
      }
      setHiddenWorkspaceForDraft(id => id === currentSession.id ? undefined : id);
      setWorkspaceVisibility(true);
    };
    window.addEventListener(WORKSPACE_OPEN_URL_EVENT, onOpenRequest);
    return () => window.removeEventListener(WORKSPACE_OPEN_URL_EVENT, onOpenRequest);
  }, [currentSession, setWorkspaceVisibility]);

  /** 单栏模式的返回：回到列表（清掉会话与资料页） */
  const handleBackToList = useCallback(() => {
    setCurrentSessionId(null);
    navigate('/');
  }, [navigate, setCurrentSessionId]);

  /* ── A117：项目视图的派生数据 ────────────────────────────────────────
   *
   * 会话按 `projectId` 在前端过滤，不再向后端要「某项目的会话」接口：
   * 会话列表本来就整份在内存里（fetchSessions 一次拉全），多一个接口只会
   * 多一份可能与主列表不一致的数据源。
   *
   * 排序按创建时间倒序 —— 项目详情回答的是「在这儿干过什么」，
   * 最近干的排最前。不跟聊天列表的「置顶优先」：那是消息栏的规则，
   * 在这里置顶会把一个三个月前的会话顶到最上面。 */
  const selectedProject = useMemo(
    () => projects.find(p => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  );
  const projectSessions = useMemo(() => {
    if (!selectedProject) return [];
    return sessions
      .filter(s => s.projectId === selectedProject.id && !s.archivedAt)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }, [sessions, selectedProject]);

  /**
   * 折叠钮在当前页是否可用。
   *
   * 只有「当前页确实有内容可看」时才允许收起二级栏：否则收起后主区只剩
   * 一句「从左侧选一个…」，而左侧那块正是唯一的入口 —— 通讯录 / 项目 /
   * 扩展三页都有这个死路（空态把用户指回一块被藏起来的列表），聊天页在
   * 没有选中会话时同理。窄屏（≤899px）本来就是列表与内容二选一，收起没有
   * 意义（主区可能整块不渲染），一律不可用。
   *
   * 判据用**已解析的对象**而不是 URL 里的 id：项目 / 会话还在加载或已经被
   * 删掉时，id 仍在而主区没有内容 —— 那正是「空白页」的成因。
   */
  const canCollapseSidebar =
    showColumn && !compact && !chatArchiveKey &&
    (isKnowledgeSearch
      ? !!knowledgeSelected
      : nav === 'projects'
        ? !!selectedProject
        : nav === 'extensions'
          ? !!selectedExt
          : nav === 'contacts'
            ? !!detailAgent
            : nav === 'memory'
              ? !!memorySelected
              : nav === 'insights'
                ? !!insightsSelected
                : !!currentSession);

  /** 真正生效的收起状态 = 用户意愿 + 当前页允许收起 */
  const collapsedSidebar = sidebarCollapsed && canCollapseSidebar;

  return (
    /*
     * 纵向两段：自绘标题栏（40px 固定）+ 三栏主体。
     *
     * 标题栏**不在**三栏里，而是压在它们上面横贯整窗 —— 这样它才能盖住
     * 系统画的那三个窗口控件（`titleBarOverlay` 画在页面之上、右上角），
     * 而左侧的导航条与列表栏从它下面开始。见 TitleBar.tsx 的注释。
     *
     * 主体必须 `min-h-0 flex-1`：flex 子项默认 `min-height: auto`，
     * 消息列表一旦变长就会把整行撑出视口，`h-screen` 也拦不住。
     */
    <div className="flex h-screen w-screen flex-col overflow-hidden">
      <ConversationActions
        menu={conversationMenu}
        onClose={closeConversationMenu}
        sessions={sessions}
        selectedId={currentSessionId}
        runningIds={activeSessionIds}
        getAgent={registry.getAgent}
        projects={projects}
        projectsLoading={projectsLoading}
        loadProjects={() => { void fetchProjects(); }}
        onRename={(id, title) => void updateConversation(id, { title })}
        onTogglePin={handlePinConversation}
        onMoveProject={async (id, cwd) => {
          if (await updateConversation(id, { cwd })) void fetchProjects();
        }}
        onSetSection={(id, sidebarSection) => void updateConversation(id, { sidebarSection, pinned: false })}
        onFork={forkConversation}
        onForward={id => setForwardSource({ id })}
        onCopyMarkdown={handleCopyConversation}
        onExport={handleExportSession}
        onOpenWindow={handleOpenConversationWindow}
        onArchive={handleArchiveSession}
        onDelete={handleDeleteSession}
        onUpdateLocal={(key, patch) => void changeLibraryConversation(key, patch)}
        onDeleteLocal={changeLibraryConversation}
      />
      {forwardingSession && <HandoffDialog source={forwardingSession} messageId={forwardSource?.messageId}
        sessions={sessions} agents={registry.agents} onSend={forwardConversation} onClose={() => setForwardSource(undefined)} />}
      <TitleBar
        compact={compact}
        sidebarCollapsed={collapsedSidebar}
        canCollapseSidebar={canCollapseSidebar}
        onToggleSidebar={toggleSidebarCollapsed}
      />
      {/* 跟随鼠标的玻璃反光。固定定位 + `pointer-events: none`，不参与布局；
          只在窗口真有 acrylic 材质时（`data-clab-glass=1`）才亮，见组件注释。 */}
      <CursorGlow />

      <div
        className="relative flex min-h-0 flex-1 overflow-hidden"
        data-kb-docked={kbOpen ? '' : undefined}
        style={{
          backgroundColor: 'var(--tc-surface-content)',
          // A103（需求）：全局各栏微圆角。两件事必须一起做才看得见圆角 ——
          //   ① 这一层加 6px 内缩：最左/最右的栏不再顶到窗口边，圆角处露出的
          //      是这块画布（内容面白）而不是被窗口裁掉；
          //   ② `gap` 让栏与栏之间留缝：紧贴的两块圆角只会拼出一个梭形缺口。
          // 画布沿用内容面白，不引入第五种表面色 —— 消息区本来就是这块白，
          // 栏目是浮在它上面的几张圆角卡片。
          padding: 'var(--tc-column-gap)',
          gap: 'var(--tc-column-gap)',
        }}
      >
        {/* A37：设置不再替换主内容，而是浮在它上面（见下面的弹窗）。
            主界面继续渲染 —— 遮罩后面能看见原来的会话，关掉就接着看。 */}
        <>
          <div
            data-workspace-sidebar
            data-list-visible={showColumn && !collapsedSidebar ? '' : undefined}
            className={`flex min-h-0 min-w-0 ${compact && showColumn && !collapsedSidebar ? 'flex-1' : 'shrink-0'}`}
          >
            <NavRail
              active={isSettingsPage ? 'settings' : isAttention ? 'attention' : isKnowledgeSearch || chatArchiveKey ? 'chats' : nav}
              attentionCount={attentionItems?.filter(item => !item.decision.answer).length}
              onNavigate={handleNavigate}
              onOpenSettings={handleOpenSettings}
              onOpenKnowledge={openKnowledgeBase}
              compact={compact}
            />
            {/* 本机会话在窄窗下先藏起聊天列表，返回时接着用原来的搜索和筛选。 */}
            {(isKnowledgeSearch || chatArchiveKey || (showColumn && !collapsedSidebar) || (nav === 'chats' && collapsedSidebar)) && (isKnowledgeSearch ? (
              <LibraryListPanel
                selectedKey={knowledgeSelected}
                initialProject={linkedProject}
                initialAgent={viewParams.get('agent') ?? ''}
                initialQuery={viewParams.get('q') ?? ''}
                onSelect={openKnowledgeResult}
                onBack={returnProjectId
                  ? () => navigate(`/projects/${encodeURIComponent(returnProjectId)}`)
                  : closeKnowledgeSearch}
                backLabel={returnProjectId ? '返回项目' : undefined}
                onOpenChat={handleSelectSession}
                activeSessionId={knowledgeSessionId}
                compact={compact}
                hidden={!showColumn || collapsedSidebar}
              />
            ) : nav === 'chats' || chatArchiveKey ? (
              <ConversationList
                sessions={sessions}
                currentSessionId={currentSessionId}
                authRequired={authRequired}
                selectedArchiveKey={chatArchiveKey}
                libraryRevision={libraryChange.revision}
                initialScope={{ agent: viewParams.get('agent') ?? '', project: linkedProject }}
                initialQuery={viewParams.get('q') ?? ''}
                onBackToProject={returnProjectId ? () => navigate(`/projects/${encodeURIComponent(returnProjectId)}`) : undefined}
                hidden={!showColumn || collapsedSidebar}
                runningIds={activeSessionIds}
                getAgent={registry.getAgent}
                onNewTask={handleNewTask}
                onOpenSchedules={() => setScheduleTarget('all')}
                onOpenKnowledgeSearch={(scope, query) => {
                  const pathname = currentSessionId ? `/chat/${encodeURIComponent(currentSessionId)}/knowledge` : '/chat/knowledge';
                  const search = new URLSearchParams();
                  if (scope.agent) search.set('agent', scope.agent);
                  if (scope.project) search.set('project', scope.project);
                  if (query) search.set('q', query);
                  navigate(search.size ? `${pathname}?${search}` : pathname);
                }}
                onOpenLocalConversation={handleSelectChatArchive}
                onCloseLocalConversation={closeChatArchive}
                onAddContacts={handleAddContacts}
                onSelect={handleSelectSession}
                onConversationMenu={openConversationMenu}
                onPinConversation={handlePinConversation}
                onArchiveConversation={handleArchiveSession}
                onUpdateLocal={changeLibraryConversation}
                compact={compact}
                agents={registry.agents}
                groups={sessions.filter(s => s.kind === 'group' && !s.archivedAt)}
                onCreateGroup={handleCreateGroup}
                onSelectGroup={handleSelectSession}
              />
            ) : nav === 'projects' ? (
              <ProjectPanel
                projects={projects}
                view={projectListView}
                onViewChange={setProjectListView}
                loading={projectsLoading}
                error={projectsError}
                selectedId={selectedProjectId}
                onSelect={handleSelectProject}
                onAdd={handleAddProject}
                onRefresh={fetchProjects}
                compact={compact}
              />
            ) : nav === 'extensions' ? (
              <ExtensionPanel
                items={ext.items}
                stats={ext.stats}
                loading={ext.loading}
                importing={ext.importing}
                error={ext.error}
                selected={selectedExt}
                onSelect={handleSelectExtension}
                onImport={() => void handleImportExtensions()}
                onRefresh={() => void reloadExtList()}
                onToggleEnabled={(kind, name, enabled) => void toggleExtEnabled(kind, name, enabled)}
                onToggleKindEnabled={(kind, enabled) => void toggleExtKindEnabled(kind, enabled)}
                compact={compact}
              />
            ) : nav === 'memory' ? (
              <MemoryListPanel
                selectedKey={memorySelected ?? (compact ? null : DEFAULT_MEMORY_VIEW)}
                onSelect={openMemoryView}
                compact={compact}
              />
            ) : nav === 'insights' ? (
              <InsightsListPanel
                selected={insightsSelected}
                onSelect={openInsightsView}
                compact={compact}
              />
            ) : (
              <ContactsPanel
                agents={contactAgents}
                hiddenAgents={hiddenContactAgents}
                comingSoon={registry.comingSoon}
                loading={registry.loading}
                probing={registry.probing}
                error={registry.error}
                onProbe={registry.probe}
                onHideAgent={handleHideBuiltinAgent}
                onShowAgent={handleShowBuiltinAgent}
                onViewDetail={openAgentDetail}
                onStartChat={handleStartChatWith}
                onLoginStatusChanged={registry.load}
                onStartConnectedAgent={handleStartConnectedAgent}
                compact={compact}
                onOpenCredential={handleOpenCredential}
                keyword={contactsKeyword}
                onKeywordChange={setContactsKeyword}
                onNoMatchChange={setContactsNoMatch}
              />
            ))}
          </div>

            {/* 列表栏与内容区之间的宽度拖拽手柄。
                只在宽屏、且列表栏真的在场时渲染 —— 单栏模式下两栏互斥，
                中间没有缝可拖。手柄自己用负边距把 5px 的占位抵掉，所以
                渲染它不会让主内容右移、也不会在接缝处露一条异色竖带
                （见 SidebarResizer.tsx 的「手柄不占布局宽度」）。 */}
            {showColumn && !compact && !collapsedSidebar && <SidebarResizer />}

            {/* 右侧：会话内容。
                A103：这一层**不再自己铺底色** —— 底色交给里面的聊天列，
                这样「聊天列 / 工作区」之间才能露出 6px 缝（露的是外层画布的白），
                两块的圆角才都看得见。main 只是定位容器。 */}
            {showContent || !compact ? (
              <main
                className="flex min-w-0 flex-1 flex-col"
              >
                {isAttention ? (
                  <AttentionInbox items={attentionItems}
                    onOpen={item => item.source === 'assistant'
                      ? handleSelectSession(item.sessionId, undefined, undefined, item.messageId)
                      : handleSelectSession(item.sessionId, item.decision.answer ? undefined : item.decision.id, item.chapterId)} />
                ) : isKnowledgeSearch || chatArchiveKey ? (
                  <LibraryDetail
                    key={isKnowledgeSearch ? knowledgeSelected : chatArchiveKey}
                    convKey={isKnowledgeSearch ? knowledgeSelected : chatArchiveKey}
                    updatedConversation={libraryChange.change?.conversation ?? undefined}
                    onRestore={chatArchiveKey ? () => void changeLibraryConversation(chatArchiveKey, { archived: false }) : undefined}
                    getAgent={registry.getAgent}
                    onBack={chatArchiveKey && returnMemoryView ? closeChatArchive : compact ? (isKnowledgeSearch ? () => openKnowledgeResult(null) : closeChatArchive) : undefined}
                    backLabel={chatArchiveKey && returnMemoryView ? '返回记忆' : isKnowledgeSearch ? '返回检索列表' : '返回聊天列表'}
                    onOpenChat={handleSelectSession}
                    onOpenPaper={isKnowledgeSearch ? id => openKnowledgeResult(`paper:${id}`) : undefined}
                  />
                ) : nav === 'projects' ? (
                  selectedProject ? (
                    <ProjectDetail
                      key={selectedProject.id}
                      project={selectedProject}
                      sessions={projectSessions}
                      libraryRevision={libraryChange.revision}
                      onConversationMenu={openConversationMenu}
                      onPinConversation={handlePinConversation}
                      onArchiveConversation={handleArchiveSession}
                      onUpdateLocal={changeLibraryConversation}
                      runningIds={activeSessionIds}
                      agents={registry.agents}
                      getAgent={registry.getAgent}
                      onOpenSession={handleSelectSession}
                      onOpenTaskSession={async sessionId => {
                        await fetchSessions();
                        handleSelectSession(sessionId);
                      }}
                      onOpenHistory={openProjectHistory}
                      onNewSession={handleNewSessionInProject}
                      onRegister={handleAddProject}
                      onRename={handleRenameProject}
                      onDelete={handleDeleteProject}
                      onBack={compact ? () => handleSelectProject(null) : undefined}
                      compact={compact}
                    />
                  ) : (
                    <div
                      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center"
                      style={{
                        backgroundColor: 'var(--tc-surface-content)',
                        borderRadius: 'var(--tc-column-radius)',
                      }}
                      data-project-detail-empty
                    >
                      {projectsLoading && projects.length === 0 ? (
                        <p className="text-body-lg text-[var(--td-text-color-secondary)]">正在读取项目…</p>
                      ) : (
                        <DetailEmptyState
                          message="从左侧选择项目"
                          description={projects.length > 0 ? '查看该目录下的会话和项目资料' : undefined}
                        />
                      )}
                    </div>
                  )
                ) : nav === 'memory' ? (
                  /* 阅读本应用记忆和 ChatMem 项目记忆。 */
                  <MemoryDetail
                    selection={memorySelected ?? DEFAULT_MEMORY_VIEW}
                    onSelect={openMemoryView}
                    onOpenConversation={key => {
                      if (key === ASSISTANT_MEMORY_SOURCE) handleSelectSession(ASSISTANT_SESSION_ID);
                      else handleSelectChatArchive(key);
                    }}
                    onOpenProjectHistory={project => {
                      navigate(`/?${new URLSearchParams({ project })}`);
                    }}
                    onBack={compact ? () => navigate('/memory', { replace: true }) : undefined}
                  />
                ) : nav === 'insights' ? (
                  /* S6：评估面板（只读指标聚合）。 */
                  <InsightsDetail
                    category={insightsSelected ?? 'overview'}
                    agents={registry.agents}
                    onBack={insightsSelected && (!showColumn || collapsedSidebar) ? () => openInsightsView(null) : undefined}
                  />
                ) : nav === 'extensions' ? (
                  /* A164：扩展详情。**不判 selectedExt 是否为空** —— 组件自己
                     会渲染空态（「选一个扩展」），比在这里再写一份空态少一处漂移。
                     窄屏下 showContent 为 false 时这块整段不渲染，所以空态
                     不会把列表栏顶掉。 */
                  <ExtensionDetail
                    item={extDetail.item}
                    targets={extDetail.targets}
                    allTargets={ext.targets}
                    matrixStates={ext.matrixStates}
                    agents={registry.agents}
                    loading={extDetail.loading}
                    error={extDetail.error}
                    /* S5-1：零条目时右栏不再说「选一个扩展」（左侧一条都没有，
                       没得选），改说前瞻引导。列表是否有货由这里递下去。 */
                    hasItems={ext.items.length > 0}
                    onReload={() => void reloadExtDetail()}
                    onBack={compact ? handleBackToExtensions : undefined}
                    onSaved={() => void reloadExtList()}
                    onDeleted={() => {
                      setSelectedExt(null);
                      navigate('/extensions', { replace: true });
                    }}
                    onDelete={handleDeleteExtension}
                  />
                ) : detailAgent ? (
                  <AgentDetailPanel
                    agent={detailAgent}
                    onBack={closeAgentDetail}
                    onStartChat={handleStartChatWith}
                    onStartConnectedAgent={handleStartConnectedAgent}
                    // 同族的 Agent 可以直接跳转到各自的资料页。
                    onSelectAgent={openAgentDetail}
                    personalAccountAgent={detailAgent.id === 'gemini' ? registry.getAgent('antigravity') : undefined}
                    setupFocus={detailSetup}
                    onReprobe={handleProbeAgent}
                    onOpenCredential={handleOpenCredential}
                    onDeleteCustom={handleDeleteCustomAgent}
                    onHideBuiltin={handleHideBuiltinAgent}
                    onAvatarChanged={registry.load}
                    onRequestRefresh={registry.load}
                  />
                ) : currentSession?.archivedAt ? (
                  <Suspense fallback={null}>
                    <ArchivedConversation session={currentSession} messagesLoaded={isMessagesLoaded(currentSession.id)}
                      messagesFailed={messageLoadFailures.has(currentSession.id)}
                      onRetryMessages={() => loadSessionMessages(currentSession.id, true)}
                      getAgent={registry.getAgent} onRestore={() => void handleArchiveSession(currentSession.id, false)}
                      onBack={compact ? handleBackToList : undefined} />
                  </Suspense>
                ) : currentSession ? (
                  /* A103：gap 让「聊天列 / 工作区」之间留缝；两块各自圆角，
                     缝里露出的是外层画布（内容面白）。
                     min-w-0 不可省 —— 长标题/长行文本会把 flex 子项顶宽，
                     聊天列不会收缩，面板会被挤出视口。 */
                  <div className="relative flex min-h-0 min-w-0 flex-1 flex-row" style={{ gap: 'var(--tc-column-gap)' }}>
                    {/* 聊天列。单独套一层而不是让 header/ChatPage 直接当 main 的子节点：
                        右侧工作区面板要作为**兄弟列**并排，横向容器必须在这一层。 */}
                    <div
                      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                      data-tc-column="chat"
                      ref={chatPaneRef}
                      style={{
                        backgroundColor: 'var(--tc-surface-content)',
                        borderRadius: 'var(--tc-column-radius)',
                      }}
                    >
                      {/*
                        群聊用自己的头部（成员堆叠 + 编排模式），由 ChatPage 内部渲染；
                        一对一才用 ChatHeader。两套头部都基于同一个 PanelHeader，
                        规格统一，差别只在往槽位里填什么。
                      */}
                      {currentSession.kind !== 'group' && (
                        <ChatHeader
                          agent={currentAgent}
                          authRequired={authRequired}
                          fallbackTitle={currentSession.title || '新对话'}
                          // 首条消息之前，Agent 显示在输入区，顶栏保留「新会话」。
                          isNewChatShell={
                            isMessagesLoaded(currentSession.id) &&
                            !messageLoadFailures.has(currentSession.id) &&
                            currentSession.messages.length === 0
                          }
                          // 单聊使用顶部徽标，群聊在群设置中选择项目。
                          cwd={currentSession.cwd}
                          onCwdChange={cwd => void setSessionCwd(currentSession.id, cwd).catch(error => MessagePlugin.error(error.message))}
                          // A77：工作区面板开关。窄屏（≤900）下它是一个浮层
                          // 抽屉（C2），不再是「点了没反应的假控件」。
                          workspaceOpen={showWorkspace}
                          onToggleWorkspace={openWorkspace}
                          onRename={currentSession.id === ASSISTANT_SESSION_ID
                            ? title => void updateConversation(currentSession.id, { title })
                            : undefined}
                          onDelete={() => handleDeleteSession(currentSession.id)}
                          onBack={compact ? handleBackToList : undefined}
                          sessionId={currentSession.id}
                          sessionTitle={currentSession.title}
                          onForward={currentSession.messages.length ? () => setForwardSource({ id: currentSession.id }) : undefined}
                        />
                      )}
                      <Suspense
                        fallback={
                          <div
                            className="flex flex-1 items-center justify-center text-body"
                            style={{ color: 'var(--td-text-color-placeholder)' }}
                          >
                            正在加载会话…
                          </div>
                        }
                      >
                      <ChatPage
                        currentSession={currentSession}
                        currentSessionId={currentSessionId}
                        messagesLoaded={isMessagesLoaded(currentSession.id)}
                        messagesFailed={messageLoadFailures.has(currentSession.id)}
                        models={activeModels}
                        modelSource={activeModelSource}
                        onSetModelEnabled={currentAgentId === 'qoder' ? setQoderModelEnabled : undefined}
                        configuredModels={configuredModels}
                        // A151 / P2：「未验证」模型被点中时先标定一次
                        onProbeModel={handleProbeModel}
                        selectedModel={selectedModel}
                        currentAgent={currentAgent}
                        onOpenCredential={handleOpenCredential}
                        onAuthRecovered={handleAuthRecovered}
                        getAgent={registry.getAgent}
                        allAgents={registry.agents}
                        upsertGroupMessage={upsertGroupMessage}
                        refreshMessages={loadSessionMessages}
                        isLoading={isLoading}
                        inputValue={inputValue}
                        composerDrafts={composerDrafts.current}
                        permissionMode={permissionMode}
                        onSendMessage={sendMessage}
                        onStop={handleStop}
                        onPause={canPause ? handlePause : undefined}
                        pausing={pausing}
                        onInputChange={setInputValue}
                        clearInputIfUnchanged={clearInputIfUnchanged}
                        onModelChange={updateCurrentSessionModel}
                        onPermissionModeChange={setPermissionMode}
                        onOrchestrationChange={handleOrchestrationChange}
                        onInviteSync={(id, agentIds, orchestration) =>
                          updateSession(id, { kind: 'group', agentId: undefined, agentIds, orchestration,
                            ...(currentSession.kind === 'group' ? {} : {
                              scenarioId: undefined, systemPrompt: undefined, model: '', reasoningEffort: undefined,
                            }),
                          })
                        }
                        onMembersChange={handleMembersChange}
                        onRenameGroup={handleRenameGroup}
                        onSaveGroupMemory={text => handleSaveGroupMemory(currentSession.id, text)}
                        onSaveGroupCwd={cwd => setSessionCwd(currentSession.id, cwd)}
                        onResearchMemoryChange={groupMemory => updateSession(currentSession.id, { groupMemory })}
                        onOpenGroupSchedules={(id, title) => setScheduleTarget({ id, title, kind: 'group' })}
                        // A62：改当前会话的思考强度档位（useSessions 里 PATCH 落库）
                        onReasoningEffortChange={setSessionReasoningEffort}
                        onClearMessages={clearSessionMessages}
                        onDelete={() => handleDeleteSession(currentSession.id)}
                        onBack={compact ? handleBackToList : undefined}
                        // A33：消息底部操作行的「重新生成」「分支」。
                        // 群聊不让用：一条消息里多个作者，重跑该找谁的上下文、
                        // 分支该切到哪都说不清（如实隐藏而不是给个含糊的动作）。
                        onRegenerate={!(currentSession?.kind === 'group') ? regenerate : undefined}
                        onBranch={!(currentSession?.kind === 'group') ? handleBranch : undefined}
                        onForward={currentSession.messages.length ? message => setForwardSource({ id: currentSession.id, messageId: message?.id }) : undefined}
                        onOpenForward={openForwardLink}
                        onRebindAgent={handleRebindAgent}
                        agentSwitching={agentSwitchSession === currentSession.id}
                        agentSwitchBusy={activeSessionIds.includes(currentSession.id)}
                        // A207 补充（方案 C）：悬空回合只有一条流内状态行，
                        // 决策与全文在「查看处理」弹层里（见 ResumeNotice）。
                        // 只在这个确认所属的会话里显示：切到别的会话不该挂着它。
                        resumeConfirm={
                          resumePrompt && resumePrompt.sessionId === currentSession.id
                            ? resumePrompt.info
                            : null
                        }
                        onResolveResume={choice => void resolveResumeConfirm(choice)}
                      />
                    </Suspense>
                    </div>

                    {/* A77：工作区面板（右侧兄弟列）。
                        C2：窄窗时它不是一列，而是浮在聊天列上方的抽屉 ——
                        先铺一层遮罩（点它即关闭），再把面板抬到 z-30。 */}
                    {showWorkspace && drawerWorkspace && !workspaceFocused && (
                      <div
                        className="absolute inset-0 z-20"
                        data-workspace-scrim
                        style={{ backgroundColor: 'var(--tc-scrim)' }}
                        aria-hidden="true"
                        onClick={closeWorkspace}
                      />
                    )}
                    {showWorkspace && (
                      <WorkspacePanel
                        sessionId={currentSession.id}
                        cwd={currentSession.cwd}
                        drawer={drawerWorkspace}
                        focused={workspaceFocused}
                        onToggleFocus={() => setFocusedWorkspaceSession(workspaceFocused ? null : currentSession.id)}
                        onClose={closeWorkspace}
                      />
                    )}
                  </div>
                ) : (
                  <MainEmptyState
                    onGoContacts={() => handleNavigate('contacts')}
                    nav={nav}
                    contactsNoMatch={contactsNoMatch}
                    onClearContactsSearch={() => setContactsKeyword('')}
                    onStartChat={firstReadyAgent ? () => handleStartChatWith(firstReadyAgent.id) : undefined}
                  />
                )}
              </main>
          ) : null}
        </>
        {kbRequest && kbRequest.sessionId === (currentSessionId ?? '') && (
          <KnowledgeBasePanel key={kbRequest.sessionId} open={kbOpen} sessionId={kbRequest.sessionId ?? ''} sessionTitle={currentSession?.title}
            request={kbRequest} trace={kbTrace} scope={kbGlobalScope}
            onScopeChange={setKbGlobalScope} onClose={closeKnowledgeBase} />
        )}

        {/* 设置弹窗（A37）。
            · 定位在标题栏**下方**（父级是标题栏之外的那一行），所以三个
              窗口按钮和拖动区仍然可用 —— 全屏 fixed 会把它们盖住。
            · 遮罩点击 = 关闭（次要出口），右上角 × 是主出口（Esc 也行）。
            · 尺寸用 min() 夹住：窗口再大也不会把弹窗撑成第二块全屏页面。 */}
        {scheduleTarget && <ScheduleDialog open session={null}
          group={scheduleTarget === 'all' ? undefined : scheduleTarget}
          sessions={sessions.filter(session => !session.isLocal && !session.archivedAt)}
          onClose={() => setScheduleTarget(null)} />}
        {isSettingsPage && (
          <div
            className="absolute inset-0 z-40 flex items-center justify-center p-3 sm:p-6"
            data-settings-modal
          >
            <div
              className="absolute inset-0"
              /* A115 续：遮罩换到 --tc-mask-soft。设置弹窗现在是半透明玻璃
                 （.tc-dialog），再压 38% 的黑会让整块比周围暗一圈，
                 立体感反而没了 —— 与 A115 给 workflow-dialog 换遮罩同因。 */
              style={{ backgroundColor: 'var(--tc-mask-soft)' }}
              onClick={handleCloseSettings}
              data-settings-backdrop
            />
            {/* 尺寸：`min()` 夹住 —— 窄窗口时铺满可用宽度，宽窗口时收在 900px。
                反馈「宽度太大、与整体不协调」：1080 在 1080 的窗口里几乎
                等于第二块全屏页面；900 之后两侧能看见遮罩与背后的会话，
                「浮层」这层语义才成立。 */}
            <div
              /* A115 续：改挂 .tc-dialog —— 与其余六个业务弹窗同一套
                 「玻璃 + 四层立体影 + 两条厚度边」。改之前这里是内联
                 实色底 + 1px 10% 墨描边 + --shadow-float 两段影：
                 整个应用里最后一块「旧语言」的面，而它恰恰是用户最常
                 打开的一块。⚠️ 内联的 backgroundColor / border / boxShadow
                 必须一并删掉 —— 内联优先级高于 class，留着任何一个都会
                 把玻璃底盖回实色，那种失效没有报错，只是「看起来没变」。
                 A130（定稿）：弹窗固定在窗口内、不许拖动。A120 接的
                 拖拽已摘 —— DOM 浮层出不了视口，拖到边上只会被裁成半截文字。 */
              /* A138（反馈）：**高度固定，不再跟内容走**。
                 原来是 `h-auto max-h-[…]`，于是切换分区时整块弹窗在 419 ~ 700px
                 之间弹跳（实测极差 281px：「我的资料 / 权限门禁 / 外观 / 模型清单 /
                 助手人设」都是 419，「记忆 / 关于与隐私」顶到 700）。用户的原话是
                 「每打开一个设置页的选项，窗口大小都会重新变化」。
                 设置浮层是**同一块面板换内容**，不是每次开一个新窗口 ——
                 外框跟着内容伸缩，读起来就像每次都重新开了一个窗口。
                 固定后高度恒定：内容多的分区自己滚（滚动容器本来就有
                 `overflow-y-auto` + `.tc-scroll-fade`），少的分区下方留白。
                 ⚠️ 别再改回 `h-auto`，那是这个问题的直接成因。
                 `100%` 相对的是 `absolute inset-0` 那一层（高度确定），
                 所以窗口矮时自动退成「铺满可用高度」，不会顶出视口。 */
              className="tc-dialog relative flex h-[min(700px,100%)] w-[min(900px,100%)] overflow-hidden rounded-2xl [&_header]:select-none"
              data-settings-panel
            >
              <SettingsPage
                agents={customAgents}
                registeredAgents={registry.agents}
                hiddenAgents={registry.hiddenAgents}
                onViewAgent={openAgentDetail}
                onAdd={addAgent}
                onUpdate={updateAgent}
                onDelete={deleteAgent}
                remoteChatSessionId={currentSession?.isLocal ? undefined : currentSession?.id}
                themePreference={preference}
                onThemePreferenceChange={setPreference}
                onStartAgentChat={handleStartConnectedAgent}
                onCredentialsSaved={() => {
                  void registry.load();
                  // #16：别只刷名册 —— 平台模型清单与当前 Agent 清单都要重拉。
                  // 统一走事件总线（useModels 与上面的 modelsEpoch effect 各订阅一次），
                  // 不再直接调 onModelsRefreshed，避免同一动作打两轮 /api/models。
                  emitCredentialsChanged();
                }}
                onModelsRefreshed={() => {
                  // 两条来源都要重取：SDK 类走 useModels 那份，其余走下面那个 effect
                  setModelsEpoch(v => v + 1);
                  void fetchModels();
                }}
                onClose={handleCloseSettings}
              />
            </div>
          </div>
        )}

        {/* 审批卡已内嵌进消息流（2026-11-18，ui-review P-1）：不再在 App 层挂
            浮层。数据源仍是全局 permissionStore，挂载点见 ChatMessages 里的
            PermissionDock；切走的会话由列表角标与「等待授权」预览提醒。 */}
      </div>
    </div>
  );
}

/** 未选中会话时的空态 */
function MainEmptyState({
  onGoContacts,
  nav,
  contactsNoMatch,
  onClearContactsSearch,
  onStartChat,
}: {
  onGoContacts: () => void;
  nav: NavKey;
  /** E-2：通讯录搜索无结果 —— 右侧要换成「没有匹配的 Agent」空态，
      不再说与事实矛盾的「从左侧选一个 Agent 开始对话」。 */
  contactsNoMatch?: boolean;
  onClearContactsSearch?: () => void;
  /** S3-1：「发起会话」主按钮（开始与第一个就绪 Agent 的会话） */
  onStartChat?: () => void;
}) {
  if (nav === 'contacts') {
    if (contactsNoMatch) {
      return (
        <div className="flex min-w-0 flex-1 items-center justify-center">
          <EmptyState
            icon={Search}
            title="没有匹配的 Agent"
            description="试试换个关键词，或清除搜索查看全部"
            action="清除搜索"
            onAction={onClearContactsSearch}
          />
        </div>
      );
    }
    return (
      <div className="flex min-w-0 flex-1 items-center justify-center">
        <EmptyState
          icon={MessagesSquare}
          title="从左侧选一个 Agent 开始对话"
          action={onStartChat ? '发起会话' : undefined}
          onAction={onStartChat}
        />
      </div>
    );
  }
  return (
    <div className="tc-empty-stage flex flex-1 flex-col items-center justify-center px-4 text-center sm:px-8">
      <ClabCrabOutline />
      <h3 className="tc-empty-title" style={{ color: 'var(--td-text-color-primary)' }}>
        选择一个会话，或发起新会话
      </h3>
      <button
        type="button"
        onClick={onGoContacts}
        className="tc-btn-brand mt-6"
      >
        {/* A37：去掉行尾的「→」。按钮本身有底色和圆角，已经明确是「可点」，
            再挂一个箭头是重复的指示。 */}
        打开通讯录
      </button>
    </div>
  );
}

export default App;
