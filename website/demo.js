const codex = { name: 'Codex', logo: 'codex.svg' };
const claude = { name: 'Claude Code', logo: 'claude.svg' };
const gemini = { name: 'Gemini', logo: 'gemini.svg' };
const desktop = { name: '原主机', avatar: 'PC' };
const phone = { name: '手机浏览器', avatar: '手' };

const scenarios = {
  group: {
    room: '校园开放日筹备组', detail: '3 位 Agent',
    date: '准备开放日', prompt: '@Codex 整理报名页。@Claude Code 核对报名流程。@Gemini 写活动通知。',
    intro: '在同一条群消息里，分别把任务交给三位成员。',
    action: '发送分工', status: '等你发送群消息', members: [codex, claude, gemini],
    tasks: [['整理报名页', codex], ['核对报名流程', claude], ['起草活动通知', gemini]],
    steps: [
      { author: 'Clab', message: '三位成员已收到各自的任务。', action: '查看进度', status: '3 项任务已分派', states: ['active', 'active', 'active'] },
      { author: 'Codex', message: '报名表保留姓名、邮箱和场次，提交后显示确认信息。', action: '查看交付', status: '已完成 1 项', states: ['done', 'active', 'active'] },
      { author: 'Gemini', message: '活动通知已写好，可以和 Claude Code 的核对结果一起查看。', status: '3 项任务已完成', states: ['done', 'done', 'done'] },
    ],
    deliverable: { title: '开放日交付', items: ['Codex · 报名表与确认信息', 'Claude Code · 防止重复报名，满额后提示候补', 'Gemini · 周六 14:00，在图书馆前集合'] },
  },
  research: {
    room: '城市生态读书会', detail: '深度研究',
    date: '开始查资料', prompt: '查一下城市树冠和夏季降温的研究，标出测量口径不同的地方。',
    intro: '分头查原文，对照测量方法，再汇总。',
    action: '开始研究', status: '等你开始研究', members: [codex, claude, gemini],
    tasks: [['查找研究原文', gemini], ['对照测量方法', claude], ['整理报告和出处', codex]],
    steps: [
      { author: 'Clab', message: '已分派原文检索和方法核对。', action: '查看证据核对', status: '正在整理证据', states: ['active', 'active', 'pending'] },
      { author: 'Claude Code', message: '地表温度和近地面气温分开整理。', action: '查看报告提纲', status: '证据已按指标归类', states: ['done', 'done', 'active'] },
      { author: 'Clab', message: '按两种指标整理，分别记录出处。', status: '示例报告已整理', states: ['done', 'done', 'done'] },
    ],
    deliverable: { title: '报告提纲', items: ['地表温度：记录观测时间和地表类型。', '近地面气温：记录测量高度和对照条件。'] },
  },
  device: {
    room: '网站发布小组', detail: '跨设备续聊', icon: '↔',
    date: '离开工位之后', prompt: '我在外面了，想在手机上接着看电脑里的任务。',
    intro: '配对后，手机可以打开电脑上的会话。',
    action: '模拟手机配对', status: '电脑在线，等待配对', members: [desktop, phone, codex],
    tasks: [['配对手机浏览器', desktop], ['打开原会话', phone], ['追加新指令', codex]],
    steps: [
      { author: 'Clab', message: '已连上原主机。', action: '打开原会话', status: '手机已配对', states: ['done', 'active', 'pending'] },
      { author: '手机浏览器', message: '导航已经修好。发版前还要检查什么？', action: '继续发送', status: '手机已打开原会话', states: ['done', 'done', 'active'] },
      { author: 'Codex', message: '检查清单已发到原会话。', status: '已在原会话续聊', states: ['done', 'done', 'done'] },
    ],
    deliverable: { title: '发版前检查', items: ['键盘焦点', '返回键行为', '小屏菜单'] },
  },
};

const panel = document.querySelector('#demo-panel');
const tabList = document.querySelector('.scenario-tabs');
const tabs = [...tabList.querySelectorAll('[role="tab"]')];
const actionButton = document.querySelector('#demo-action');
const resetButton = document.querySelector('#demo-reset');
const playButton = document.querySelector('#demo-play');
const eventList = document.querySelector('#demo-events');
const taskList = document.querySelector('#task-list');
const memberList = document.querySelector('#demo-members');
const roomIcon = document.querySelector('#room-icon');
const chatLog = document.querySelector('#chat-scroll');
const progressSegments = [...document.querySelectorAll('.demo-progress span')];
const stateNames = { pending: '待处理', active: '进行中', done: '已完成' };
let currentScenario = 'group';
let currentStep = 0;
let playbackTimer;

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content) node.textContent = content;
  return node;
}

function setText(id, value) {
  document.getElementById(id).textContent = value;
}

function setTaskState(dot, state) {
  dot.dataset.state = state;
  dot.setAttribute('aria-label', stateNames[state]);
  dot.title = stateNames[state];
}

function createTask([label, member]) {
  const task = element('li');
  const dot = element('span', '', 'task-status');
  dot.setAttribute('role', 'img');
  setTaskState(dot, 'pending');
  const details = element('div');
  details.append(element('strong', label), element('small', member.name));
  task.append(dot, details);
  return task;
}

function createAgentIcon(member, size) {
  const icon = new Image(size, size);
  icon.alt = '';
  icon.src = `assets/agent-logos/${member.logo}`;
  return icon;
}

function createMember(member) {
  const item = element('li');
  const avatar = member.logo ? createAgentIcon(member, 23) : element('span', member.avatar);
  avatar.className = member.logo ? 'mini-avatar avatar-brand' : 'mini-avatar avatar-device';
  avatar.setAttribute('aria-hidden', 'true');
  item.append(avatar, document.createTextNode(member.name));
  return item;
}

function createDeliverable({ title, items }) {
  const preview = element('details', '', 'demo-deliverable');
  const summary = element('summary', title);
  const list = element('ul');
  list.append(...items.map(item => element('li', item)));
  preview.open = true;
  preview.append(summary, list);
  return preview;
}

function renderScenario(name) {
  stopPlayback();
  const scenario = scenarios[name];
  const isDevice = name === 'device';
  currentScenario = name;
  currentStep = 0;

  for (const tab of tabs) {
    const selected = tab.dataset.scenario === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (selected) panel.setAttribute('aria-labelledby', tab.id);
  }

  setText('sidebar-label', isDevice ? '原会话' : '项目会话');
  roomIcon.classList.toggle('room-icon--group', !isDevice);
  if (isDevice) roomIcon.textContent = scenario.icon;
  else roomIcon.replaceChildren(...scenario.members.map(member => createAgentIcon(member, 13)));
  setText('room-name', scenario.room);
  setText('room-detail', scenario.detail);
  setText('member-label', isDevice ? '参与设备与成员' : '群聊成员');
  setText('chat-date', scenario.date);
  setText('demo-prompt', scenario.prompt);
  setText('chat-intro', scenario.intro);
  setText('demo-status', scenario.status);
  setText('tasks-title', isDevice ? '连接进度' : '任务看板');
  taskList.replaceChildren(...scenario.tasks.map(createTask));
  memberList.replaceChildren(...scenario.members.map(createMember));
  eventList.replaceChildren();
  chatLog.scrollTop = 0;
  actionButton.textContent = scenario.action;
  actionButton.disabled = false;
  actionButton.hidden = false;
  resetButton.hidden = true;
  resetButton.className = 'demo-reset';
  resetButton.textContent = '重置';
  updateProgress();
}

function updateProgress() {
  progressSegments.forEach((segment, index) => {
    segment.classList.toggle('is-filled', index < currentStep);
  });
}

function stopPlayback(finished = false) {
  clearTimeout(playbackTimer);
  playbackTimer = undefined;
  playButton.dataset.playing = 'false';
  playButton.lastElementChild.textContent = finished ? '重播演示' : '自动演示';
}

function advanceScenario(moveFocus) {
  const scenario = scenarios[currentScenario];
  const step = scenario.steps[currentStep++];
  const entry = element('li', '', 'demo-event');
  entry.append(element('strong', step.author), element('p', step.message));
  const preview = step.action ? null : createDeliverable(scenario.deliverable);
  if (preview) entry.append(preview);
  eventList.append(entry);
  chatLog.scrollTop = chatLog.scrollHeight;
  updateProgress();
  setText('demo-status', step.status);
  taskList.querySelectorAll('.task-status').forEach((dot, index) => {
    setTaskState(dot, step.states[index]);
  });
  resetButton.hidden = false;

  if (step.action) {
    actionButton.textContent = step.action;
  } else {
    stopPlayback(true);
    resetButton.textContent = '再试一次';
    resetButton.className = 'button button-primary demo-action';
    actionButton.hidden = true;
    if (moveFocus) preview.querySelector('summary').focus({ preventScroll: true });
  }
}

function playNextStep() {
  advanceScenario(false);
  if (currentStep < scenarios[currentScenario].steps.length) {
    playbackTimer = setTimeout(playNextStep, 1850);
  }
}

playButton.hidden = false;
playButton.addEventListener('click', () => {
  if (playbackTimer !== undefined) {
    stopPlayback();
    return;
  }
  if (currentStep === scenarios[currentScenario].steps.length) renderScenario(currentScenario);
  playButton.dataset.playing = 'true';
  playButton.lastElementChild.textContent = '暂停演示';
  playbackTimer = setTimeout(playNextStep, 400);
});

for (const tab of tabs) {
  tab.addEventListener('click', () => {
    if (tab.dataset.scenario !== currentScenario) renderScenario(tab.dataset.scenario);
  });
}

tabList.addEventListener('keydown', (event) => {
  const index = tabs.indexOf(event.target);
  if (index < 0) return;

  const directions = {
    ArrowRight: (index + 1) % tabs.length,
    ArrowLeft: (index + tabs.length - 1) % tabs.length,
    Home: 0,
    End: tabs.length - 1,
  };
  if (!Object.hasOwn(directions, event.key)) return;

  event.preventDefault();
  const next = tabs[directions[event.key]];
  renderScenario(next.dataset.scenario);
  next.focus();
});

actionButton.addEventListener('click', () => {
  stopPlayback();
  advanceScenario(true);
});
resetButton.addEventListener('click', () => {
  renderScenario(currentScenario);
  actionButton.focus({ preventScroll: true });
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && playbackTimer !== undefined) stopPlayback();
});
renderScenario(currentScenario);
