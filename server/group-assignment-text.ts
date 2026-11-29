import { RESEARCH_ROLES } from '../shared/research-team.js';

export const assignmentLabels: Record<string, string> = {
  ...Object.fromEntries(RESEARCH_ROLES.map(role => [role.id, role.label])),
  bookImageSearch: '查找图源', bookFigure: '重绘示意图', bookPolish: '语言润色', bookLayout: '书稿排版',
  bookAudit: '书稿事实核查', bookCheck: '独立核查', bookReview: '书稿终审',
};

const roles: [string, RegExp][] = [
  ['bookImageSearch', /^(?:(?:在)?网上|上网|联网|在线)?(?:找图(?:片)?|搜图(?:片)?|查找(?:图片|图源)|检索(?:图片|图源)|搜集图片)$/],
  ['bookFigure', /^(?:(?:图片|插图|图件|示意图)?重绘|重绘(?:图片|插图|图件|示意图)|绘制示意图)$/],
  ['bookPolish', /^(?:(?:语言|书稿|文字|正文)?润色|润色(?:语言|书稿|文字|正文))$/],
  ['bookLayout', /^(?:(?:书籍|书稿|图书|章节|markdown)(?:的)?)?(?:排版|版式整理)$/i],
  ['bookCheck', /^(?:独立(?:核查|核验|复核)|复算|独立复算)$/],
  ['bookAudit', /^(?:书稿)?事实核查$/], ['bookReview', /^(?:书稿)?终审$/],
  ['plan', /^(?:规划(?:问题)?|规划研究方向|制定计划|拆解问题)$/],
  ['search', /^(?:(?:联网|上网|网上)?(?:检索|搜索)(?:文献|资料|证据|来源)?|补查|取证|搜集资料|查资料|找资料)$/],
  ['review', /^(?:(?:复核|核查|核验|核对)(?:证据|来源|引用)?|审核证据)$/],
  ['report', /^(?:(?:撰写|写|起草|汇总)(?:研究)?报告|报告撰写|综合报告)$/],
];
const names: Record<string, string> = { gpt: 'codex', codex: 'codex', gemini: 'gemini', zcode: 'zcode',
  antigravity: 'antigravity', workbuddy: 'workbuddy', claude: 'claude', claudecode: 'claude', qoder: 'qoder',
  opencode: 'opencode', 'deepseek-harness': 'deepseek-harness', deepseekharness: 'deepseek-harness', deepseek: 'deepseek-harness' };
const agentToken = /@?(?:DeepSeek[ -]Harness|Z\s*Code|Claude\s*Code|[A-Za-z][\w-]*)/gi;
const scope = /(?:这一次|这次|本轮|这轮|本次|本章|这[一]?章|下(?:一[项次个]|次)(?:任务|研究|章节)?|以后|今后|从现在起|作为本群默认|默认)/g;
const persistent = /以后|今后|从现在起|默认/;
const currentTask = /这一次|这次|本轮|这轮|本次|本章|这[一]?章/;
const nextTask = /下(?:一[项次个]|次)/;
export type ParsedAssignment =
  | { decision: 'accept' | 'dismiss' }
  | { error: string }
  | { scope: 'default' | 'once'; next: boolean; chapter: boolean; owners: Record<string, string> };

// Only direct, whole-message assignments are configuration. Examples, quotations and questions stay in chat.
export function parseGroupAssignment(input: string, members: string[]): ParsedAssignment | undefined {
  const text = input.trim().replace(/[。！!]+$/, '').trim();
  if (/^(?:确认本群分工|设为本群默认)$/.test(text)) return { decision: 'accept' };
  if (/^取消分工变更$/.test(text)) return { decision: 'dismiss' };
  if (/[?？「」“”"\x60\n]|(?:如果|假如|例如|比如|是否|怎么|什么|为何|能否|可不可以|可以吗|不要|不让|别让|能不能|能否)|(?:吗|呢)$/.test(text)) return;
  const agents = [...text.matchAll(agentToken)].filter(match => {
    const key = match[0].replace(/^@|\s/g, '').toLowerCase();
    return Object.hasOwn(names, key) || members.includes(key) ||
      /^(?:(?:以后|这次|本轮)?(?:负责|来负责))/.test(text.slice(match.index! + match[0].length));
  });
  const later = persistent.test(text), current = currentTask.test(text), next = nextTask.test(text);
  if (!agents.length || !(later || current || next || /负责|分工/.test(text))) return;
  const prefix = text.slice(0, agents[0].index).replace(scope, '').replace(/[，,：:\s]/g, '');
  if (!/^(?:(?:请|我想|我希望|我|将|让|由|请让|分工|安排|分工调整为|把分工改为|换成|换))*$/.test(prefix)) return;
  if (Number(later) + Number(current) + Number(next) > 1) {
    return { error: '这句话包含不同生效时间。请把当前任务、下一项任务和本群默认分开发送。' };
  }
  const owners: Record<string,string> = {};
  for (const [i, match] of agents.entries()) {
    const token = match[0].replace(/^@|\s/g, '').toLowerCase();
    const id = names[token] ?? token;
    if (!members.includes(id)) return { error: '请先在群设置中添加 ' + match[0] + '，再发送分工。' };
    const chunk = text.slice(match.index! + match[0].length, agents[i+1]?.index ?? text.length)
      .replace(scope, '').replace(/^[\s，,：:]*(?:(?:主要|专门)?(?:来负责|负责|来|做))?[\s：:]*/, '')
      .trimEnd().replace(/[\s，,；;。]*(?:(?:然后|再|同时|并且|以及|和|并)?(?:请)?(?:让|由)?)$/, '').trim();
    const parts = chunk.split(/\s*(?:、|，|,|；|;|以及|并且|并负责|和|与)\s*/).filter(Boolean);
    if (!parts.length) return { error: '请写明每个成员负责的环节，例如「这次由 Codex 检索，Gemini 写报告」。' };
    for (const part of parts) {
      const role = roles.find(([, pattern]) => pattern.test(part))?.[0];
      if (!role) {
        if (!/负责|分工/.test(text) && !persistent.test(text)) return;
        return { error: '未识别分工「' + part.slice(0, 80) + '」。可指定检索、复核、写报告，或书稿的找图、重绘、润色和排版。请把具体任务另发一条。' };
      }
      if (owners[role] && owners[role] !== id) return { error: '请为「' + assignmentLabels[role] + '」指定一位负责人。' };
      owners[role] = id;
    }
  }
  if (Object.keys(owners).some(key => key.startsWith('book')) && owners.review) {
    if (owners.bookCheck && owners.bookCheck !== owners.review) return { error: '请指定一位书稿核查负责人。' };
    owners.bookCheck = owners.review;
    delete owners.review;
  }
  return { scope: later ? 'default' : 'once', next, chapter: /本章|这[一]?章/.test(text), owners };
}
