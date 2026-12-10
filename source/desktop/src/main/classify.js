'use strict';
/**
 * T9a：会话分类纯函数（不依赖 DB / Electron，便于单测）。
 *
 * classifyConversation(messages, { source, strippedBlocks }) →
 *   { kind: 'chat' | 'trivial' | 'agent_task', score, hard }
 *
 * agent_task：一个 AI 写好任务单、另一个 AI 执行的「执行记录」，入库前拦截、不备份；
 * trivial： 「你好」「在吗」之类极短寒暄，入库可搜但不做 AI 整理；
 * chat：其余正常会话。
 */

/** 工单字段（长的放前面，避免「验收标准」被「验收」抢先匹配） */
const TICKET_LABELS = ['任务编号', '验收标准', '验收', '交付物', '交付', '目标', '范围'];
const TICKET_RE = new RegExp(
  `^[ \\t]*(?:#{1,6}[ \\t]*)?(?:[-*+][ \\t]*)?(?:\\*\\*)?[ \\t]*(${TICKET_LABELS.join('|')})(?:[ \\t]*\\*\\*)?[ \\t]*[:：]`,
  'gm',
);

/** 执行约束词：命中任一即计 1 分（只加一次） */
const CONSTRAINT_WORDS = [
  '禁止 git push',
  '禁止git push',
  'tasks/RULES.md',
  '请完整执行任务文件',
  '仅限工作区',
  '只读参考',
  '落盘',
  '前置强约束',
  '不要 push',
];

/** 首条开头 80 字内的角色设定 */
const ROLE_WORDS = ['你是一位', '你是一名', '请作为', '请你作为', '作为一名资深'];

/** 追问词（小写比较）：出现即视为真人追问 */
const FOLLOWUP_WORDS = ['为什么', '怎么', '如果', '不对', '换成', '改成', '能不能', '是不是', '为啥', 'what', 'why', 'how'];

/** 续跑指令：优先匹配，命中后不再做追问检查 */
const RESUME_RE = /^(继续|请继续|接着|继续完成|继续执行|按.*执行|continue|go on)/i;

/** 浏览器插件来源（source 命名以 bridge.js / db.js 的 WEB_SOURCES 为准） */
const WEB_PLATFORMS = [
  'chatgpt', 'claude', 'gemini', 'deepseek', 'doubao', 'yuanbao', 'kimi', 'qianwen',
  'google-ai-mode', 'grok', 'hark',
];

const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'）)】]+/gi;
const WIN_PATH_RE = /(^|[\s，。；、:：;()（）【】"'（])(?:[A-Za-z]:[\\/]|\\\\)[^\s，。；、:：;()（）【】"'）)]*/g;
const UNIX_PATH_RE = /(^|[\s，。；、:：;()（）【】"'（])\/(?:[\w.@-]+\/)*[\w.@-]+/g;
const REL_PATH_RE = /(^|[\s，。；、:：;()（）【】"'（])(?:\.{1,2}\/)[^\s，。；、:：;()（）【】"'）)]+/g;

/** 按 Unicode 码点计「字」数（中文与常见 emoji 都算 1 个） */
function charCount(value) {
  return [...String(value == null ? '' : value)].length;
}

function takeChars(value, n) {
  return [...String(value == null ? '' : value)].slice(0, Math.max(0, Math.trunc(Number(n) || 0))).join('');
}

/** 是否为浏览器插件（网页）来源 */
function isWebSource(source) {
  const s = String(source == null ? '' : source).trim().toLowerCase();
  if (!s) return false;
  return /-web$/.test(s) || WEB_PLATFORMS.includes(s);
}

/** 文本里是否含 URL / Windows / Unix / 相对路径 */
function hasPathOrUrl(text) {
  const s = String(text == null ? '' : text);
  URL_RE.lastIndex = 0;
  if (URL_RE.test(s)) return true;
  for (const re of [WIN_PATH_RE, UNIX_PATH_RE, REL_PATH_RE]) {
    re.lastIndex = 0;
    if (re.test(s)) return true;
  }
  return false;
}

/**
 * 后续用户消息预处理：去掉代码围栏 / 行内反引号内容、URL、路径与首尾空白。
 * 只用于判断意图，绝不回写库内正文。
 */
function preprocessFollowupText(text) {
  let s = String(text == null ? '' : text);
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`[^`]*`/g, ' ');
  s = s.replace(URL_RE, ' ');
  s = s.replace(WIN_PATH_RE, '$1');
  s = s.replace(UNIX_PATH_RE, '$1');
  s = s.replace(REL_PATH_RE, '$1');
  return s.replace(/\s+/g, ' ').trim();
}

/** 首条工单字段计分：命中 ≥2 个不同字段 +2，只 1 个 +1 */
function scoreFirstMessage(text) {
  const first = String(text == null ? '' : text).trim();
  const fields = new Set();
  TICKET_RE.lastIndex = 0;
  let m;
  while ((m = TICKET_RE.exec(first))) {
    // 半角/全角冒号都在正则里，捕获组只可能是 TICKET_LABELS 之一
    if (m[1]) fields.add(m[1]);
    if (m.index === TICKET_RE.lastIndex) TICKET_RE.lastIndex++;
  }
  const fieldCount = fields.size;
  const fieldScore = fieldCount >= 2 ? 2 : fieldCount === 1 ? 1 : 0;
  const enclosed = (first.match(/【[^】\n]*】/g) || []).length;
  const numbered = (first.match(/^[ \t]*(?:#{1,6}[ \t]*)?[一二三四五六七八九十]+、/gm) || []).length;
  const sections = enclosed >= 3 || numbered >= 3;
  const head = takeChars(first, 80);
  const role = ROLE_WORDS.some((w) => head.includes(w));
  const constraint = CONSTRAINT_WORDS.some((w) => first.includes(w));
  const score = fieldScore + (sections ? 1 : 0) + (role ? 1 : 0) + (constraint ? 1 : 0);
  const hard = fieldCount >= 2 && constraint && score >= 3;
  return {
    score,
    hard,
    fields: [...fields],
    fieldCount,
    fieldScore,
    sections,
    role,
    constraint,
  };
}

/**
 * 后续用户消息是否为「实质」讨论：续跑指令与短附和都不算；含问号/追问词或 ≥25 字算实质。
 */
function isFollowupSubstantive(text) {
  const s = preprocessFollowupText(text);
  if (!s) return false;
  if (RESUME_RE.test(s)) return false;
  if (s.includes('?') || s.includes('？')) return true;
  const lower = s.toLowerCase();
  if (FOLLOWUP_WORDS.some((w) => lower.includes(w))) return true;
  return charCount(s) >= 25;
}

/** trivial 判定（全部满足）：极短、无代码/路径/URL/附件、助手回复也短 */
function isTrivialConversation(messages, strippedBlocks) {
  if (Number(strippedBlocks) !== 0) return false;
  const list = Array.isArray(messages) ? messages : [];
  const users = [];
  const assistants = [];
  for (const m of list) {
    if (!m || typeof m.content !== 'string') continue;
    if (m.role === 'user') users.push(m.content);
    else if (m.role === 'assistant') assistants.push(m.content);
  }
  if (!users.length) return false;
  if (users.length > 2) return false;
  const userText = users.join('');
  if (charCount(userText.replace(/\s+/g, '')) >= 20) return false;
  const userJoined = users.join('\n');
  if (userJoined.includes('```')) return false;
  if (hasPathOrUrl(userJoined)) return false;
  const assistantText = assistants.join('\n');
  if (charCount(assistantText) >= 300) return false;
  if (assistantText.includes('```')) return false;
  return true;
}

/**
 * 分类入口。messages 为 [{ role, content }]；只看 user / assistant。
 * 返回 { kind, score, hard }，score/hard 为首条消息的工单特征分。
 */
function classifyConversation(messages, { source = '', strippedBlocks = 0 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const users = list
    .filter((m) => m && m.role === 'user' && typeof m.content === 'string')
    .map((m) => m.content);
  const first = users.length ? String(users[0]).trim() : '';
  const scored = scoreFirstMessage(first);

  let agentTask = false;
  if (charCount(first) >= 300 && scored.score >= 2) {
    agentTask = true;
    // 网页来源降权：只靠角色设定 + 小标题得分、没有工单字段与执行约束 → 交给模型兜底
    if (isWebSource(source) && scored.fieldCount === 0 && !scored.constraint) agentTask = false;
    if (agentTask && users.length > 1) {
      const followups = users.slice(1);
      const substantive = followups.filter(isFollowupSubstantive).length;
      if (!scored.hard) {
        // 软命中：任意 1 条实质讨论即回到 chat
        if (substantive >= 1) agentTask = false;
      } else if (substantive >= 2 && substantive * 2 >= followups.length) {
        // 硬工单：至少 2 条且占后续用户消息 ≥50% 才回到 chat
        agentTask = false;
      }
    }
  }

  if (agentTask) return { kind: 'agent_task', score: scored.score, hard: scored.hard };
  if (isTrivialConversation(list, strippedBlocks)) return { kind: 'trivial', score: scored.score, hard: scored.hard };
  return { kind: 'chat', score: scored.score, hard: scored.hard };
}

module.exports = {
  classifyConversation,
  isFollowupSubstantive,
  scoreFirstMessage,
  // 供测试与 db 复用的辅助（不属于任务要求的三个导出，但保持无副作用）
  isWebSource,
  preprocessFollowupText,
  isTrivialConversation,
};
