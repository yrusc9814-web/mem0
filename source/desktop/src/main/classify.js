'use strict';
/**
 * 会话分类纯函数（不依赖 DB / Electron，便于单测）。
 *
 * classifyConversation(messages, { source, strippedBlocks }) →
 *   { kind: 'chat' | 'trivial' | 'agent_task', score, hard }
 *
 * agent_task：一个 AI 写好任务单、另一个 AI 执行的「执行记录」，入库前拦截、不备份；
 * trivial： 「你好」「在吗」之类极短寒暄，入库可搜但不做 AI 整理；
 * chat：其余正常会话。
 *
 * T10（CLASSIFY_RULES_VERSION = 2）：
 * - 执行约束词从死字面量改正则，匹配前先去掉反引号与 ** 标记；
 * - 硬工单条件改为「首条 ≥300 字 且 工单字段 ≥2 且（约束命中 或 工单字段 ≥3 或 小节结构）」；
 * - 后续用户消息新增「机器味」判断 isMachineAuthored，机器味消息一律不算真人实质；
 * - 软命中要 ≥2 条真人实质才回 chat，并加短句真人追问保护；
 * - 新增「全程机器对话」兜底（首条得分 ≥1，后续 ≥80% 机器味且无真人实质）。
 *
 * T10-fix（CLASSIFY_RULES_VERSION = 3）：
 * - P7：工单字段/执行约束支持英文（Task ID/Goal/Scope/Acceptance/Deliverable、Do not push/commit），
 *   纯英文首条按词数算长度门槛；
 * - P8：复核结果/审核结论/请修/不通过/下一步工单这类短句也算机器味；首条本身就长得像工单时，
 *   短句真人保护不再生效（派活标记也算工单特征）；
 * - P9：全程机器对话兜底去掉「首条 ≥300 字」要求，改为「首条有工单字段或工单编号 + 后续 ≥2 条且 ≥80% 机器味」。
 */

/** T10：判定规则版本。升级后由 db 对已入库 chat 会话按新规则重判（只改标记，不删除） */
const CLASSIFY_RULES_VERSION = 3;

/** 工单字段（长的放前面，避免「验收标准」被「验收」抢先匹配；英文同理 Task ID 在 ID 之前） */
const TICKET_LABELS = ['任务编号', '验收标准', '验收', '交付物', '交付', '目标', '范围',
  'Acceptance', 'Deliverable', 'Task ID', 'Ticket ID', 'Goal', 'Scope'];
const TICKET_RE = new RegExp(
  `^[ \\t]*(?:#{1,6}[ \\t]*)?(?:[-*+][ \\t]*)?(?:\\*\\*)?[ \\t]*(${TICKET_LABELS.join('|')})(?:[ \\t]*\\*\\*)?[ \\t]*[:：]`,
  'gmi',
);

/** T10-fix P7：纯英文首条的长度门槛按词数算（300 中文字符 ≈ 60 英文词） */
const ENGLISH_MIN_WORDS = 60;
const CJK_RE = /[\u4e00-\u9fff]/;
const LATIN_WORD_RE = /[A-Za-z][A-Za-z0-9'_-]*/g;
/** 工单编号引用：T-006 / T-041 / VAN-224 */
const TICKET_REF_RE = /(?:^|[^A-Za-z0-9])[A-Z]{1,5}-\d{2,}/;

/** 首条开头的派活标记（「贴给下一个会话」= AI 写给下一个 AI，不是真人自己在写需求） */
const DISPATCH_RE = /(?:贴给|交给|转给|发给|留给|供)\s*(?:下一个|下一位|下个)\s*(?:[A-Za-z]+\s*)?会话|下一个会话/;

/**
 * 执行约束词（T10：改正则，命中任一即计 1 分，只加一次）。
 * 匹配前先用 normalizeConstraintText 去掉反引号与 ** —— 否则「（不 `push`）」这类写法会被打断。
 */
const CONSTRAINT_RES = [
  // 「不要 / 禁止 / 严禁 / 不得 / 切勿 / 勿 / 不」+ 可选「执行 git」+ 命令；
  // 「、」「或」「和」「/」可连接多条命令（用户原文：不要执行 git commit、git reset 或 git push）
  /(?:不要|禁止|严禁|不得|切勿|勿|不)\s*(?:执行\s*)?(?:git\s*)?(?:push|commit|reset|force)(?:\s*[、,，/或和]\s*(?:git\s*)?(?:push|commit|reset|force))*/i,
  /可修改文件清单/,
  /明确不做/,
  /严禁触碰/,
  /越界/,
  /只读参考/,
  /可只读/,
  /工作目录与唯一/,
  /仅限/,
  /落盘/,
  /前置强约束/,
  /tasks\/RULES\.md/i,
  /请完整执行任务文件/,
  /Gate\s*\d/i,
  /阶段\s*commit/i,
  /验收人/,
  // T10-fix P7：英文工单约束（Do not push / do not commit / Reference only …）
  /\bdo\s+not\s+(?:run\s+)?(?:git\s+)?(?:push|commit|reset|force)\b/i,
  /\b(?:don'?t|never)\s+(?:run\s+)?(?:git\s+)?(?:push|commit|reset|force)\b/i,
  /\breference\s+only\b/i,
  /\bleave\s+the\s+worktree\s+dirty\b/i,
];

/** 首条开头 80 字内的角色设定 */
const ROLE_WORDS = [
  '你是一位', '你是一名', '请作为', '请你作为', '作为一名资深',
  // T10 补充：执行会话 / 审核人角色
  '你是执行会话', '你是独立', '请作为独立', '作为独立第二审核人', '你是审核人',
];

/** 追问词（小写比较）：出现即视为真人追问 */
const FOLLOWUP_WORDS = ['为什么', '怎么', '如果', '不对', '换成', '改成', '能不能', '是不是', '为啥', 'what', 'why', 'how'];

/** 续跑指令：优先匹配，命中后不再做追问检查 */
const RESUME_RE = /^(继续|请继续|接着|继续完成|继续执行|按.*执行|continue|go on)/i;

/** 短句真人追问词（T10 真人保护）：<80 字且带问号或这些词，视为真人在追问 */
const HUMAN_QUERY_WORDS = ['为什么', '怎么', '不对', '报错', '截图'];

/** 机器审核标记：[MAJOR-1] [MINOR-2] [BLOCKER] [P0] 等 */
const MACHINE_MARK_RE = /\[\s*(?:MAJOR|MINOR|BLOCKER|P\d)\b/i;

/** 行号定位：L3980-3990 / 42-58 / 第 12 行 */
const LINE_NO_RE = /(?:\bL\d+\s*[-~–]\s*\d+\b|:\d+\s*[-~–]\s*\d+|第\s*\d+\s*行)/;

/** 机器报告格式词 */
const REPORT_WORDS = ['审核结论', '复核结果', '验收结果', '交付物', '下一步工单'];

/**
 * T10-fix P8：短句机器味——以这些词开头就是 AI 写给 AI 的复核/退回/下一单，
 * 不再要求 ≥150 字（m02 的「## 复核结果」「审核结论：不通过」就是被长度门槛漏掉的）。
 */
const MACHINE_SHORT_RE = /^(?:#{1,6}[ \t]*)?(?:复核结果|审核结论|验收结论|验收结果|请修|不通过|下一步工单)/;

/** 代码路径 / 反引号 / 函数名（机器清单的判断辅助） */
const CODEISH_RE = /`[^`\n]+`|\b[A-Za-z_$][A-Za-z0-9_$]*\s*\(|(?:[A-Za-z]:\\[^\s，。；、）)]*|\/[\w.@-]+\/[\w.@-]+|\.{1,2}\/[\w.@-]+)|[A-Za-z0-9_-]+\.(?:js|ts|tsx|jsx|mjs|cjs|json|css|html|py|go|rs|java|kt|md|yml|yaml|sql|sh|toml)\b/;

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

/** T10-fix P7：拉丁词数（英文工单的长度口径） */
function latinWordCount(value) {
  const m = String(value == null ? '' : value).match(LATIN_WORD_RE);
  return m ? m.length : 0;
}

/** T10-fix P7：纯英文（无中文）且达到词数门槛 */
function isEnglishTicketLength(value) {
  const s = String(value == null ? '' : value);
  return !CJK_RE.test(s) && latinWordCount(s) >= ENGLISH_MIN_WORDS;
}

/** T10-fix P7：首条长度门槛——中文按字（≥300），纯英文按词（≥60） */
function lengthOk(value) {
  return charCount(value) >= 300 || isEnglishTicketLength(value);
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

/** T10：约束词匹配前去掉反引号与 **，避免 `不 \`push\`` / **仅限** 打断字面量 */
function normalizeConstraintText(text) {
  return String(text == null ? '' : text).replace(/[`*]/g, '');
}

/** 文本里命中的工单字段（去重，保持首次出现顺序） */
function ticketFieldsOf(text) {
  const s = String(text == null ? '' : text);
  const fields = new Set();
  TICKET_RE.lastIndex = 0;
  let m;
  while ((m = TICKET_RE.exec(s))) {
    // 半角/全角冒号都在正则里，捕获组只可能是 TICKET_LABELS 之一
    if (m[1]) fields.add(m[1]);
    if (m.index === TICKET_RE.lastIndex) TICKET_RE.lastIndex++;
  }
  return [...fields];
}

/** 文本命中的执行约束词数量（0/1，只用于计分） */
function hasConstraint(text) {
  const s = normalizeConstraintText(text);
  return CONSTRAINT_RES.some((re) => re.test(s));
}

/** 首条工单字段计分：命中 ≥2 个不同字段 +2，只 1 个 +1 */
function scoreFirstMessage(text) {
  const first = String(text == null ? '' : text).trim();
  const fields = ticketFieldsOf(first);
  const fieldCount = fields.length;
  const fieldScore = fieldCount >= 2 ? 2 : fieldCount === 1 ? 1 : 0;
  const enclosed = (first.match(/【[^】\n]*】/g) || []).length;
  const numbered = (first.match(/^[ \t]*(?:#{1,6}[ \t]*)?[一二三四五六七八九十]+、/gm) || []).length;
  const sections = enclosed >= 3 || numbered >= 3;
  const head = takeChars(first, 80);
  const role = ROLE_WORDS.some((w) => head.includes(w));
  const constraint = hasConstraint(first);
  // T10-fix P8：派活标记（「贴给下一个会话」）与执行约束同权重，都会让软命中升为硬工单
  const dispatch = DISPATCH_RE.test(first);
  const okLength = lengthOk(first);
  const score = fieldScore + (sections ? 1 : 0) + (role ? 1 : 0) + (constraint || dispatch ? 1 : 0);
  // T10：硬工单 = 首条长度达标 且 字段 ≥2 且（约束/派活 或 字段 ≥3 或 小节结构）
  const hard = okLength && fieldCount >= 2 && (constraint || dispatch || fieldCount >= 3 || sections);
  return {
    score,
    hard,
    lenOk: okLength,
    fields,
    fieldCount,
    fieldScore,
    sections,
    role,
    constraint,
    dispatch,
  };
}

/** 行首列表项条数（机器清单判断） */
function listLineCount(text) {
  let n = 0;
  for (const line of String(text == null ? '' : text).split('\n')) {
    if (/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\S/.test(line)) n++;
  }
  return n;
}

/** 行首 Markdown 小标题条数（# 到 ######） */
function headingCount(text) {
  let n = 0;
  for (const line of String(text == null ? '' : text).split('\n')) {
    if (/^[ \t]{0,3}#{1,6}[ \t]+\S/.test(line)) n++;
  }
  return n;
}

/**
 * T10：后续消息的「机器味」判断（命中任一即是）。
 * 只用于把 AI 写给 AI 的清单 / 报告 / 下一张工单从「真人实质」里剔除，不落库、不改正文。
 */
function isMachineAuthored(text) {
  const s = String(text == null ? '' : text);
  if (!s.trim()) return false;
  if (ticketFieldsOf(s).length >= 2) return true;
  if (MACHINE_SHORT_RE.test(s.trim())) return true;
  // T10-fix P9：短小机器报告也认——带小标题 + 行号，或 [T-006 第 1 条] 这种条目式回报
  if (/^\[\s*[^\]]*第\s*\d+\s*条\s*\]/.test(s.trim())) return true;
  if (headingCount(s) >= 1 && (LINE_NO_RE.test(s) || /\bL\d+\b/.test(s))) return true;
  if (MACHINE_MARK_RE.test(s)) return true;
  if (listLineCount(s) >= 3 && CODEISH_RE.test(s)) return true;
  const len = charCount(s);
  if (len >= 150 && LINE_NO_RE.test(s)) return true;
  if (len >= 200 && headingCount(s) >= 2) return true;
  if (len >= 150 && REPORT_WORDS.some((w) => s.includes(w))) return true;
  return false;
}

/**
 * T10：短句真人追问（真人保护）。<80 字、不是机器味，且含问号或「为什么/怎么/不对/报错/截图」。
 */
function isHumanShortFollowup(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return false;
  if (charCount(s) >= 80) return false;
  if (isMachineAuthored(s)) return false;
  if (s.includes('?') || s.includes('？')) return true;
  const lower = s.toLowerCase();
  return HUMAN_QUERY_WORDS.some((w) => lower.includes(w));
}

/**
 * 后续用户消息是否为「实质」讨论：机器味消息、续跑指令与短附和都不算；
 * 含问号/追问词或 ≥25 字算实质。
 */
function isFollowupSubstantive(text) {
  // T10：机器味消息一律不算真人实质（放在原有判断之前）
  if (isMachineAuthored(text)) return false;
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
  const followups = users.slice(1);
  const lenOk = scored.lenOk;
  // T10-fix P8：首条自己就长得像工单（硬工单/带派活标记），短句真人保护不生效
  const ticketShaped = scored.hard || scored.dispatch;
  // 网页来源降权：只靠角色设定 + 小标题得分、没有工单字段与执行约束 → 交给模型兜底
  const webDowngrade = isWebSource(source) && scored.fieldCount === 0 && !scored.constraint;

  // 后续消息拆分：机器味（AI 写给 AI）与真人的实质讨论
  let machineCount = 0;
  let humanSubstantive = 0;
  let humanShort = false;
  for (const text of followups) {
    if (isMachineAuthored(text)) { machineCount++; continue; }
    if (isFollowupSubstantive(text)) humanSubstantive++;
    if (isHumanShortFollowup(text)) humanShort = true;
  }

  let agentTask = false;
  if (lenOk && scored.score >= 2 && !webDowngrade) agentTask = true;

  if (agentTask && followups.length) {
    if (scored.hard) {
      // 硬工单：真人实质 ≥2 且占后续用户消息 ≥50% 才回到 chat
      if (humanSubstantive >= 2 && humanSubstantive * 2 >= followups.length) agentTask = false;
    } else {
      // 软命中：真人实质 ≥2 才回到 chat
      if (humanSubstantive >= 2) agentTask = false;
      // 真人保护：有任意一条短句真人追问 → 软命中回到 chat（首条本身像工单时不保护）
      if (agentTask && humanShort && !ticketShaped) agentTask = false;
    }
  }

  // T10 兜底：全程机器对话（后续 ≥2 条且 ≥80% 机器味、无真人实质）。
  // T10-fix P9：不再要求首条 ≥300 字，改成「首条有工单特征（得分/工单编号）」；
  // 首条本身就是强工单（字段 ≥2 + 约束/派活）时，1 条 100% 机器味后续也算全程机器。
  if (!agentTask && !webDowngrade) {
    const strongTicket = scored.fieldCount >= 2 && (scored.constraint || scored.dispatch);
    const enoughFollowups = followups.length >= 2 || (followups.length >= 1 && strongTicket);
    const hasTicketSignal = scored.score >= 1 || TICKET_REF_RE.test(first);
    if (enoughFollowups && hasTicketSignal && machineCount / followups.length >= 0.8 && humanSubstantive === 0) {
      agentTask = true;
    }
  }

  if (agentTask) return { kind: 'agent_task', score: scored.score, hard: scored.hard };
  if (isTrivialConversation(list, strippedBlocks)) return { kind: 'trivial', score: scored.score, hard: scored.hard };
  return { kind: 'chat', score: scored.score, hard: scored.hard };
}

module.exports = {
  CLASSIFY_RULES_VERSION,
  classifyConversation,
  isFollowupSubstantive,
  isMachineAuthored,
  isHumanShortFollowup,
  scoreFirstMessage,
  // 供测试与 db 复用的辅助（不属于任务要求的三个导出，但保持无副作用）
  isWebSource,
  preprocessFollowupText,
  normalizeConstraintText,
  isTrivialConversation,
};
