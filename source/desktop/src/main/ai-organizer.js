'use strict';
/**
 * 后台静默轻量 AI 自动整理：配置、密钥、网络、脱敏与截断基础设施（SPEC 3.1-3.4）。
 *
 * 本模块可同时在 Electron 主进程与纯 Node 单测环境运行：
 * - Electron 环境可注入 electron（safeStorage / net.fetch）；纯 Node 自动降级 b64 密钥与 globalThis.fetch。
 * - 双水位线 / 空闲防抖 / 严格写入边界 / 粘贴拆卡均在此实现（SPEC 3.5 / 3.6）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { MEMORY_GROUPS, isGenericWorkspace } = require('./db');
const { sourceRoots, dataDir } = require('./paths');
const {
  PITFALL_PRIMARY_TAGS,
  normalizePrimaryTag,
  normalizeCardTags,
  primaryTagOf,
  scoreCandidate,
  clipBody,
} = require('./pitfall');

/** 4 个内置快速预设（SPEC 3.1） */
const AI_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', needKey: true },
  { id: 'gemini', label: 'Gemini Flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', needKey: true },
  { id: 'openai', label: 'OpenAI 兼容 / 中转', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', needKey: true },
  { id: 'ollama', label: '本地 Ollama（免 Key）', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', needKey: false },
];

/** OpenAI 双接口协议（SPEC 3.1 / AC2.1） */
const API_MODES = ['chat_completions', 'responses'];
const DEFAULT_API_MODE = 'chat_completions';
const CHAT_SUFFIX = '/chat/completions';
const RESPONSES_SUFFIX = '/responses';
/** 仅支持 Chat Completions 的内置预设：点这些胶囊必定切回 chat_completions（AC2.3） */
const CHAT_ONLY_PRESET_IDS = ['deepseek', 'gemini', 'ollama'];

/** kv 键名（仅本模块使用） */
const AI_CONFIG_KV = 'ai_config';
const AI_KEY_KV = 'ai_api_key';
/** 首次启用 AI 自动整理时记录的时间水位线（SPEC 3.5） */
const AI_ENABLE_WATERMARK_KV = 'ai_enable_watermark';

/** T9a：agent_task 首条示例（prompt 里各截前 60 字） */
const AGENT_TASK_FIRST_LINES = [
  '任务编号：T-004\n目标：完成 Linear VAN-224（M0-4 Build Spike），验证构建链路…\n范围：\n- 可新增/可修改（仅限工作区 D:\\work\\glint）…\n验收标准：…',
  '任务编号：T-002\n目标：对应 Linear VAN-222（M0-2），在仓库根目录落盘锁定的 DESIGN.md …\n范围：\n- 只读参考输入：…\n交付物：…',
  '请作为资深后端与数据架构师，对以下 GitHub 仓库进行深度代码审计…\n【前置强约束（必读）】\n1. …\n【核心审查维度】\n…\n【输出格式】\n…',
  '你是一位熟悉 Electron 和 Chrome 扩展性能的资深工程师。请审核我附上的源码…\n一、产品背景\n…\n二、已经做过的优化\n…\n三、希望你重点看\n…',
];
const CONVERSATION_KINDS = ['chat', 'trivial', 'agent_task'];

/** 会话类型归一化：非法/缺省一律按 chat 处理 */
function normalizeConversationKind(value) {
  const kind = String(value == null ? '' : value).trim().toLowerCase();
  return CONVERSATION_KINDS.includes(kind) ? kind : 'chat';
}

/** 粘贴导入可选的「新建推进事项」目标 */
const NEW_PROJECT_TARGET = '__new_project__';
/** 后台自动整理唯一允许写入的常驻分组（代码写死，绝不由模型决定） */
const AI_PITFALL_GROUP = '踩坑与经验库';
/** 主动整理旧对话的默认批大小 */
const DEFAULT_OLD_BATCH = 20;
/** T9b-3：相似合并最多送审的候选卡片数 */
const PITFALL_MERGE_CANDIDATE_LIMIT = 15;
/** T9b-5：旧踩坑库整理——模型归类每批上限 / 桶内整理批次大小 / 运行状态 kv / 备份目录 */
const PITFALL_CLEANUP_CLASSIFY_MAX = 100;
const PITFALL_CLEANUP_CHUNK = 40;
const PITFALL_CLEANUP_KV = 'pitfall_cleanup_run';
const PITFALL_BACKUP_DIR = 'backups';
/** 后台每轮自动整理旧对话的默认上限（没有新会话待整理时才跑） */
const AUTO_OLD_PER_TICK = 5;

/** 默认网络超时（SPEC 3.2：30 秒） */
const DEFAULT_TIMEOUT_MS = 30_000;
/** 推理模型 / Responses 模式的默认全周期超时（AC5.4：90 秒） */
const REASONING_TIMEOUT_MS = 90_000;
/** 本地 Ollama /api/show 探针超时（回环地址，短超时避免拖慢模型列表） */
const OLLAMA_SHOW_TIMEOUT_MS = 5_000;
/** Ollama 档位结果缓存时长（同一模型短时间重复解析不重复探测） */
const OLLAMA_EFFORTS_TTL_MS = 30_000;
/** 截断保真预算（SPEC 3.4） */
const HEAD_KEEP = 4500;
const TAIL_KEEP = 7000;
const DEFAULT_MAX_CHARS = 12000;

function presetOf(id) {
  return AI_PRESETS.find((p) => p.id === id) || null;
}

function isMaskedKey(value) {
  return typeof value === 'string' && value.includes('••••');
}

/** 公开展示的 Key 掩码：保留前 3 位与后 4 位，中间固定 4 个圆点（如 sk-••••9a3f） */
function keyHintOf(key) {
  if (!key) return '';
  if (key.length < 8) return '••••';
  return `${key.slice(0, 3)}••••${key.slice(-4)}`;
}

/** 合法化协议模式：非法值回退 fallback（默认 chat_completions）。 */
function normalizeApiMode(apiMode, fallback = DEFAULT_API_MODE) {
  if (API_MODES.includes(apiMode)) return apiMode;
  return API_MODES.includes(fallback) ? fallback : DEFAULT_API_MODE;
}

/**
 * 推理档位（AC4.3）：开放字符串直通，绝不按白名单裁剪。
 * 空串 `''` 表示「默认（不传参数）」，与显式 `'none'` 严格区分；非字符串一律归空串。
 */
function normalizeReasoningEffort(value) {
  return typeof value === 'string' ? value : '';
}

/** 当前协议对应的接口后缀。 */
function apiModeSuffix(apiMode) {
  return normalizeApiMode(apiMode) === 'responses' ? RESPONSES_SUFFIX : CHAT_SUFFIX;
}

/**
 * 解析接口地址（在 new URL() 之前剥离末尾 `#` 锁定标记，修复 new URL 吞 `#`）。
 * 返回 { locked, url, path } 或 null；path 已去掉末尾多余 `/`。
 */
function parseApiBase(baseUrl) {
  let s = String(baseUrl == null ? '' : baseUrl).trim();
  if (!s) return null;
  // 末尾 `#` 是「锁定」标记：new URL() 会把它吞成空 hash，必须在解析前剥离。
  const locked = /#$/.test(s);
  if (locked) s = s.slice(0, -1).trim();
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (!/^https?:$/i.test(u.protocol)) return null;
  u.hash = '';
  const path = u.pathname.replace(/\/+$/, '');
  return { locked, url: u, path };
}

/** 剥离路径末尾已有的 /chat/completions 或 /responses。 */
function stripProtocolSuffix(path) {
  const p = String(path == null ? '' : path);
  if (/\/chat\/completions$/i.test(p)) return p.slice(0, -CHAT_SUFFIX.length);
  if (/\/responses$/i.test(p)) return p.slice(0, -RESPONSES_SUFFIX.length);
  return p;
}

/**
 * 最终请求 URL（SPEC / AC2.2）：
 * - 末尾 `#`：裸域名禁补 /v1，直接拼当前协议后缀；已有非根路径 100% 原样锁定；
 * - 无 `#`：裸域名补 /v1 + 后缀；已有路径先剥离 /chat/completions 或 /responses 再补当前后缀；
 * - 查询串（如 ?api-version=）始终保留且不会重复拼接路径。
 */
function buildEndpoint(baseUrl, apiMode) {
  const mode = normalizeApiMode(apiMode);
  const suffix = apiModeSuffix(mode);
  const parsed = parseApiBase(baseUrl);
  if (!parsed) return '';
  const { locked, url, path } = parsed;
  const isRoot = !path || path === '/';

  if (locked) {
    // 裸域名 + #：不补 /v1，直接拼协议后缀；已有非根路径：原样锁定，绝不追加。
    if (isRoot) url.pathname = suffix;
  } else if (isRoot) {
    url.pathname = `/v1${suffix}`;
  } else {
    url.pathname = `${stripProtocolSuffix(path)}${suffix}`;
  }
  return url.toString();
}

/**
 * [获取模型] 地址（AC2.2 第 3 点）：基于同一 pathname 推导 /models。
 * 裸域名（或剥离协议后缀后为空）补 /v1/models；末尾带 `#` 的裸域名与协议后缀锁定一致，禁补 /v1。
 */
function buildModelsUrl(baseUrl) {
  const parsed = parseApiBase(baseUrl);
  if (!parsed) return '';
  const { locked, url, path } = parsed;
  const basePath = stripProtocolSuffix(path).replace(/\/+$/, '');
  const isRoot = !basePath || basePath === '/';
  if (isRoot) url.pathname = locked ? '/models' : '/v1/models';
  else url.pathname = `${basePath}/models`;
  return url.toString();
}

/** 站点同源归一化（AC3.2 防旧 Key 跨站）：协议 + 主机 + 端口，非法地址返回 ''。 */
function normalizeOrigin(baseUrl) {
  const parsed = parseApiBase(baseUrl);
  if (!parsed) return '';
  return parsed.url.origin;
}

/**
 * 协议自动对齐（按地址后缀）：以 /responses 结尾 → responses；以 /chat/completions 结尾 → chat。
 * 其它地址保持当前模式，绝不猜测。
 */
function apiModeFromBaseUrl(baseUrl, fallback = DEFAULT_API_MODE) {
  const current = normalizeApiMode(fallback);
  const parsed = parseApiBase(baseUrl);
  if (!parsed) return current;
  if (/\/responses$/i.test(parsed.path)) return 'responses';
  if (/\/chat\/completions$/i.test(parsed.path)) return 'chat_completions';
  return current;
}

/**
 * 协议自动对齐（按 /models 返回的 New-API supported_endpoint_types）：
 * 非空且仅含 'openai-response'（不含 'openai'）→ responses；
 * 非空且仅含 'openai'（不含 'openai-response'）→ chat_completions；
 * 未返回端点类型 / 同时含两种 → 保持 fallback，绝不按模型名盲目暗切。
 */
function apiModeFromEndpointTypes(types, fallback = DEFAULT_API_MODE) {
  const current = normalizeApiMode(fallback);
  const list = (Array.isArray(types) ? types : [])
    .map((t) => nonEmptyString(t).toLowerCase())
    .filter(Boolean);
  if (!list.length) return current;
  const hasChat = list.includes('openai');
  const hasResponses = list.includes('openai-response');
  if (hasResponses && !hasChat) return 'responses';
  if (hasChat && !hasResponses) return 'chat_completions';
  return current;
}

/** 预设胶囊对齐：DeepSeek / Gemini Flash / 本地 Ollama 必定切回 chat_completions。 */
function apiModeForPreset(providerId, fallback = DEFAULT_API_MODE) {
  const id = nonEmptyString(providerId);
  if (CHAT_ONLY_PRESET_IDS.includes(id)) return 'chat_completions';
  return normalizeApiMode(fallback);
}

/** 读取模型项自带的端点类型（New-API supported_endpoint_types，兼容 metadata 包装）。 */
function endpointTypesOf(item) {
  if (!item || typeof item !== 'object') return [];
  let types = item.supported_endpoint_types;
  if (!Array.isArray(types) && item.metadata && typeof item.metadata === 'object') {
    types = item.metadata.supported_endpoint_types;
  }
  if (!Array.isArray(types)) return [];
  return types.map((t) => nonEmptyString(t)).filter(Boolean);
}

/**
 * 双向智能对齐总入口：端点类型优先于 URL 后缀，预设胶囊强制 chat_completions 优先于两者。
 * @param {{ provider?: string, baseUrl?: string, endpointTypes?: string[], currentMode?: string, presetTouched?: boolean }} input
 */
function alignApiMode(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const current = normalizeApiMode(opts.currentMode);
  if (opts.presetTouched === true) return apiModeForPreset(opts.provider, current);
  if (Array.isArray(opts.endpointTypes) && opts.endpointTypes.length) {
    return apiModeFromEndpointTypes(opts.endpointTypes, current);
  }
  return apiModeFromBaseUrl(opts.baseUrl, current);
}

// ---------- 推理档位识别（AC4.1 / AC4.2） ----------

/**
 * 归一化模型 ID（AC4.2）：依次剥离 `provider/` 前缀、`:tag` 路由标签与 `-2025-01-01` 日期后缀，统一小写。
 * 例：`openai/gpt-5.2-pro:beta-2025-08-07` → `gpt-5.2-pro`。
 */
function normalizeModelId(modelId) {
  let s = nonEmptyString(modelId).trim();
  if (!s) return '';
  const slash = s.lastIndexOf('/');
  if (slash >= 0) s = s.slice(slash + 1);
  const colon = s.indexOf(':');
  if (colon > 0) s = s.slice(0, colon);
  s = s.replace(/-202\d-\d{2}-\d{2}$/i, '');
  return s.trim().toLowerCase();
}

/** 通配匹配：`*` 匹配任意字符，整串锚定（AC4.2 规则库专用）。 */
function globMatch(pattern, value) {
  const p = String(pattern || '').toLowerCase();
  if (!p) return false;
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(value);
}

/**
 * 第 2 级家族规则库（AC4.2）：具体变体排在主家族之前，逐条对应 SPEC 原文。
 * 命中返回新数组（可为显式 `[]`），未命中返回 null。
 */
const FAMILY_EFFORT_RULES = [
  // 显式无档位
  { patterns: ['gpt-4o*', 'o1-mini*', 'o1-preview*', '*-chat-latest', 'deepseek-chat', 'deepseek-reasoner'], efforts: [] },
  // GPT-5 / GPT-6：pro / codex-max 等具体变体优先于主家族
  { patterns: ['gpt-5.2-pro*', 'gpt-5.4-pro*'], efforts: ['medium', 'high', 'xhigh'] },
  { patterns: ['gpt-5-pro*', 'o1-pro*', 'o3-pro*'], efforts: ['high'] },
  { patterns: ['gpt-5.1-codex-max*'], efforts: ['low', 'medium', 'high', 'xhigh'] },
  { patterns: ['gpt-5.2*', 'gpt-5.3*', 'gpt-5.4*'], efforts: ['none', 'low', 'medium', 'high', 'xhigh'] },
  { patterns: ['gpt-5.1*'], efforts: ['none', 'low', 'medium', 'high'] },
  { patterns: ['gpt-5*'], efforts: ['minimal', 'low', 'medium', 'high'] },
  { patterns: ['gpt-6*'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  // o 系列（pro / mini / preview 已在上面优先命中）
  { patterns: ['o1*', 'o3*', 'o4-mini*'], efforts: ['low', 'medium', 'high'] },
  // Gemini
  { patterns: ['gemini-2.5-flash*'], efforts: ['none', 'low', 'medium', 'high'] },
  { patterns: ['gemini-2.5-pro*'], efforts: ['low', 'medium', 'high'] },
  { patterns: ['gemini-3*-flash*'], efforts: ['minimal', 'low', 'medium', 'high'] },
  { patterns: ['gemini-3*-pro*', 'gemini-4*'], efforts: ['low', 'medium', 'high'] },
  // Claude
  { patterns: ['claude-opus-4-7*'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { patterns: ['claude-opus-4-6*'], efforts: ['low', 'medium', 'high', 'max'] },
  { patterns: ['claude-sonnet-4-6*', 'claude-*-4-5*', 'claude-3-7-sonnet*'], efforts: ['low', 'medium', 'high'] },
  // 其它家族
  { patterns: ['grok-3-mini*'], efforts: ['low', 'high'] },
  { patterns: ['deepseek-v4*', 'deepseek-flash*'], efforts: ['none', 'low', 'medium', 'high', 'max'] },
  { patterns: ['qwen3*', 'qwq*', 'glm-4.5*', 'glm-z1*'], efforts: ['none', 'low', 'medium', 'high'] },
];

/** 第 2 级：按归一化模型家族匹配档位（AC4.2）。未命中返回 null。 */
function familyEfforts(modelId) {
  const id = normalizeModelId(modelId);
  if (!id) return null;
  for (const rule of FAMILY_EFFORT_RULES) {
    if (rule.patterns.some((p) => globMatch(p, id))) return rule.efforts.slice();
  }
  return null;
}

/**
 * 档位数组归一化：字符串直取；`{ effort | level }` 对象取字段；布尔值按 Ollama 语义映射
 * （false → 'none'，true → 'high'）。非数组返回 null（表示该字段不存在，区别于空数组）。
 */
function normalizeEffortList(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const entry of value) {
    let name = '';
    if (typeof entry === 'string') name = entry;
    else if (typeof entry === 'boolean') name = entry ? 'high' : 'none';
    else if (entry && typeof entry === 'object') {
      name = nonEmptyString(entry.effort || entry.level || entry.id || entry.name || entry.value);
    }
    name = String(name || '').trim().toLowerCase();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * 第 1 级：解析 `/models` 响应项自带的网关元数据（AC4.1）：
 * OpenRouter `reasoning.supported_efforts`（mandatory 时剔除 'none'）、
 * Codex `supported_reasoning_levels` / `supported_reasoning_efforts`、`thinking.levels`。
 * 字段存在即视为权威结果（可为 `[]`），完全不存在返回 null。
 */
function effortsFromModelMeta(item) {
  if (!item || typeof item !== 'object') return null;
  const holders = [item];
  if (item.metadata && typeof item.metadata === 'object') holders.push(item.metadata);
  for (const holder of holders) {
    const reasoning = holder.reasoning;
    if (reasoning && typeof reasoning === 'object') {
      const list = normalizeEffortList(reasoning.supported_efforts);
      if (list) return reasoning.mandatory === true ? list.filter((e) => e !== 'none') : list;
    }
    for (const key of ['supported_reasoning_levels', 'supported_reasoning_efforts']) {
      const list = normalizeEffortList(holder[key]);
      if (list) return list;
    }
    const thinking = holder.thinking;
    if (thinking && typeof thinking === 'object') {
      const list = normalizeEffortList(thinking.levels);
      if (list) return list;
    }
  }
  return null;
}

/**
 * 第 1 级：解析本地 Ollama `POST /api/show` 响应（AC4.1）。
 * `thinking.values` 字符串数组直取；布尔数组 `[false, true]` 映射为 `['none', 'high']`。
 */
function effortsFromOllamaShow(data) {
  if (!data || typeof data !== 'object') return null;
  const thinking = data.thinking;
  const values = thinking && typeof thinking === 'object' && !Array.isArray(thinking) ? thinking.values : thinking;
  return normalizeEffortList(values);
}

/** Codex models_cache.json 解析缓存（按文件 mtime 失效，只读，绝不写盘）。 */
let codexModelsCache = { file: '', mtimeMs: -1, size: -1, entries: [] };

/** 读取并缓存 Codex models_cache.json 的模型条目（容忍数组 / models / data / 对象映射四种结构）。 */
function readCodexModelsCache(file) {
  try {
    const stat = fs.statSync(file);
    if (codexModelsCache.file === file && codexModelsCache.mtimeMs === stat.mtimeMs && codexModelsCache.size === stat.size) return codexModelsCache.entries;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    // 兼容数组 / { models } / { data } / 以模型 ID 为键的对象映射
    const asList = (value) => {
      if (Array.isArray(value)) return value;
      if (!value || typeof value !== 'object') return [];
      return Object.entries(value)
        .map(([key, entry]) => (entry && typeof entry === 'object' ? { id: key, ...entry } : null))
        .filter(Boolean);
    };
    let list = [];
    if (Array.isArray(raw)) list = raw;
    else if (raw && raw.models !== undefined) list = asList(raw.models);
    else if (raw && raw.data !== undefined) list = asList(raw.data);
    else if (raw && typeof raw === 'object') list = asList(raw);
    codexModelsCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, entries: list.filter((e) => e && typeof e === 'object') };
  } catch {
    codexModelsCache = { file, mtimeMs: -1, size: -1, entries: [] };
  }
  return codexModelsCache.entries;
}

/**
 * 第 1 级：只读解析 `${sourceRoots().codex}/models_cache.json` 里该模型的 supported_reasoning_levels（AC4.1）。
 * 必须经 paths.sourceRoots() 保持测试隔离，禁止硬编码用户主目录；文件缺失 / 损坏一律返回 null。
 */
function readCodexModelEfforts(modelId, roots = sourceRoots()) {
  const wanted = normalizeModelId(modelId);
  if (!wanted) return null;
  const codexRoot = roots && typeof roots === 'object' ? nonEmptyString(roots.codex) : '';
  if (!codexRoot) return null;
  const entries = readCodexModelsCache(path.join(codexRoot, 'models_cache.json'));
  for (const entry of entries) {
    const id = normalizeModelId(entry.slug || entry.id || entry.model || entry.name || entry.key);
    if (id && id === wanted) {
      const efforts = effortsFromModelMeta(entry);
      if (efforts) return efforts;
    }
  }
  return null;
}

/**
 * 三级漏斗（AC4.1 → AC4.2）：第 1 级（网关元数据 / 本机 Ollama / Codex 缓存）有结果就用，
 * 否则落到第 2 级家族规则；仍未命中返回 null（未知，区别于 `[]` 显式无档位）。
 * 第 3 级「开放字符串直通」由前端 UI 负责，本函数只给出模型原生档位。
 * 支持 `resolveEfforts({ modelId, item, ollamaEfforts, codexEfforts })` 与
 * `resolveEfforts(modelId, item, ollamaEfforts, codexEfforts)` 两种调用方式。
 * @param {{ modelId?: string, id?: string, model?: string, item?: object, ollamaEfforts?: string[], codexEfforts?: string[] }|string} input
 */
function resolveEfforts(input = {}, item, ollamaEfforts, codexEfforts) {
  const opts = input && typeof input === 'object'
    ? input
    : { modelId: input, item, ollamaEfforts, codexEfforts };
  const modelId = nonEmptyString(opts.modelId || opts.id || opts.model);
  if (!modelId) return null;
  const meta = effortsFromModelMeta(opts.item || opts.raw);
  if (meta) return meta;
  const ollama = normalizeEffortList(opts.ollamaEfforts);
  if (ollama) return ollama;
  const codex = normalizeEffortList(opts.codexEfforts);
  if (codex) return codex;
  return familyEfforts(modelId);
}

/** Chat Completions URL 规范化（保留旧导出，语义等价于 buildEndpoint(baseUrl, 'chat_completions')）。 */
function resolveChatCompletionsUrl(baseUrl) {
  return buildEndpoint(baseUrl, 'chat_completions');
}

/**
 * 发送前隐私脱敏（SPEC 3.4）。仅处理临时拼接文本，绝不回写 messages 表。
 */
function redactSecretsForLLM(text) {
  if (text == null) return '';
  let s = String(text);
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g, 'Bearer [REDACTED_TOKEN]');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]');
  s = s.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]');
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]');
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_TOKEN]');
  s = s.replace(/\bAKIA[0-9A-Z]{16,}\b/g, '[REDACTED_TOKEN]');
  s = s.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_TOKEN]');
  return s;
}

function formatTranscript(messages) {
  const list = Array.isArray(messages) ? messages : (messages == null ? [] : [messages]);
  return list.map((m) => {
    if (typeof m === 'string') return `[用户] ${m}`;
    const role = m && typeof m.role === 'string' ? m.role : '';
    const label = role === 'assistant' ? 'AI' : role === 'user' || !role ? '用户' : role;
    const content = m && m.content != null ? m.content : '';
    return `[${label}] ${content}`;
  }).join('\n\n');
}

function truncationMarker(omitted) {
  return `\n\n...[中间省略 ${omitted} 字]...\n\n`;
}

/**
 * 12,000 字首尾保真截断（SPEC 3.4）：
 * 格式化并脱敏后，超长时保留前 4500 + 省略提示 + 后 7000；任何 maxChars 下总长严格 <= maxChars。
 */
function prepareTranscriptForLLM(messages, maxChars = DEFAULT_MAX_CHARS) {
  const full = redactSecretsForLLM(formatTranscript(messages));
  let limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit < 0) limit = DEFAULT_MAX_CHARS;
  limit = Math.floor(limit);
  if (limit <= 0) return '';
  if (full.length <= limit) return full;

  let headLen;
  let tailLen;
  if (limit >= HEAD_KEEP + TAIL_KEEP) {
    headLen = HEAD_KEEP;
    tailLen = TAIL_KEEP;
  } else {
    // maxChars 不足以容纳 4500 + 7000 时，按同样比例保留首尾，仍保证首尾都保真。
    const reserve = 48;
    const avail = Math.max(0, limit - reserve);
    headLen = Math.min(HEAD_KEEP, Math.floor((avail * HEAD_KEEP) / (HEAD_KEEP + TAIL_KEEP)));
    tailLen = Math.min(TAIL_KEEP, Math.max(0, avail - headLen));
  }

  for (let i = 0; i < 8; i++) {
    const omitted = Math.max(0, full.length - headLen - tailLen);
    const marker = truncationMarker(omitted);
    const over = headLen + tailLen + marker.length - limit;
    if (over <= 0) return full.slice(0, headLen) + marker + full.slice(full.length - tailLen);
    if (tailLen > 0) {
      tailLen = Math.max(0, tailLen - over);
      continue;
    }
    if (headLen > 0) {
      headLen = Math.max(0, headLen - over);
      continue;
    }
    break;
  }

  // 极端小的 maxChars：连省略提示都放不下，退化为首尾对半保留（仍严格 <= maxChars）。
  if (limit < 2) return full.slice(0, limit);
  const half = Math.floor(limit / 2);
  return full.slice(0, half) + full.slice(full.length - (limit - half));
}

/** 归一化导入目标：只允许 4 个常驻分组或「新建推进事项」，非法值回退 fallbackGroup。 */
function normalizeImportTarget(target, fallbackGroup) {
  const fbRaw = typeof fallbackGroup === 'string' ? fallbackGroup.trim() : fallbackGroup;
  const fb = MEMORY_GROUPS.includes(fbRaw)
    ? fbRaw
    : (fbRaw === NEW_PROJECT_TARGET ? NEW_PROJECT_TARGET : MEMORY_GROUPS[0]);
  const next = typeof target === 'string' ? target.trim() : target;
  if (MEMORY_GROUPS.includes(next) || next === NEW_PROJECT_TARGET) return next;
  return fb;
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((x) => x != null && String(x).trim() !== '')
    .map((x) => String(x).trim());
}

function dedupeStrings(value) {
  const seen = new Set();
  const out = [];
  for (const x of normalizeStringList(value)) {
    if (seen.has(x)) continue;
    seen.add(x);
    out.push(x);
  }
  return out;
}

function nonEmptyString(value) {
  return value == null ? '' : String(value).trim();
}

/**
 * 事项名称查重归一化：去掉全部空白与常见中英文标点后转小写。
 * 只用于「完全相等」判断，绝不做前缀/相似度匹配。
 */
function normalizeProjectName(name) {
  return String(name == null ? '' : name).trim()
    .replace(/[\s\u3000]/g, '')
    .replace(/[，,。.、；;：:！!？?（）()【】\[\]《》<>「」『』“”"'‘’`—–\-_/\\|·~@#$%^&*+=]/g, '')
    .toLowerCase();
}

/** 数组字段：缺省可视为空数组，但给了就必须是字符串数组 */
function isStringArray(value) {
  return Array.isArray(value) && value.every((x) => typeof x === 'string');
}

/**
 * 从踩坑卡对象提取标题与正文（兼容 0.6.1 引入的别名）。
 * 自动整理校验与实际写入共用同一套规则，避免「校验通过但写不出卡」或反之。
 */
function pitfallCardFields(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return { title: '', body: '' };
  const firstStr = (...vs) => vs.map(nonEmptyString).find(Boolean) || '';
  let body = firstStr(card.body, card.content, card.description);
  if (!body) {
    // 模型拆成「问题 + 修复」两段时拼成完整正文；只给 solution/fix 一段时直接用它
    const problem = firstStr(card.problem, card.rootCause, card.issue);
    const fix = firstStr(card.fix, card.solution, card.resolution);
    body = problem && fix ? `${problem} → ${fix}` : fix;
  }
  let title = firstStr(card.title, card.name, card.summary).slice(0, 120);
  if (!title && body) title = deriveShortTitle(body).slice(0, 120);
  return { title, body };
}

/**
 * 校验模型返回的整理结果是否满足 buildOrganizePrompt 要求的字段名与类型：
 * - summary 必须是非空字符串；shortTitle 可选，但给了也必须非空字符串；
 * - decisions / addedDecisions / addedRejected / tags：可选，给了必须是字符串数组；
 * - nextStep 等字符串字段给了必须是字符串；
 * - projectMatch 可选；给了必须是对象且 action 为 none/existing/new；
 * - pitfallCard 可选；null 或对象，对象必须能提取出非空 title/body。
 * 未知字段（模型偶尔多给的 cards/memories 等）忽略，不因此判失败。
 */
function isValidOrganizeResult(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (typeof data.summary !== 'string' || !data.summary.trim()) return false;
  if (data.shortTitle !== undefined && (typeof data.shortTitle !== 'string' || !data.shortTitle.trim())) return false;
  if (data.conversationKind !== undefined) {
    if (typeof data.conversationKind !== 'string') return false;
    if (!CONVERSATION_KINDS.includes(data.conversationKind.trim().toLowerCase())) return false;
  }
  if (data.decisions !== undefined && !isStringArray(data.decisions)) return false;
  if (data.nextStep !== undefined && typeof data.nextStep !== 'string') return false;
  if (data.projectMatch !== undefined) {
    const pm = data.projectMatch;
    if (!pm || typeof pm !== 'object' || Array.isArray(pm)) return false;
    if (typeof pm.action !== 'string' || !['none', 'existing', 'new'].includes(pm.action.toLowerCase())) return false;
    for (const k of ['projectId', 'newProjectName', 'state', 'progress', 'nextStep']) {
      if (pm[k] !== undefined && typeof pm[k] !== 'string') return false;
    }
    for (const k of ['addedDecisions', 'addedRejected']) {
      if (pm[k] !== undefined && !isStringArray(pm[k])) return false;
    }
  }
  if (data.pitfallCard !== undefined && data.pitfallCard !== null) {
    const pc = data.pitfallCard;
    if (!pc || typeof pc !== 'object' || Array.isArray(pc)) return false;
    if (pc.tags !== undefined && !isStringArray(pc.tags)) return false;
    const { title, body } = pitfallCardFields(pc);
    if (!title || !body) return false;
  }
  return true;
}

/**
 * 构造自动整理的用户 Prompt（纯函数，便于单测）。
 * 明确列出完整 JSON 结构与全部子字段，并保留活跃推进事项列表、当前会话目录与对话原文。
 * workspace 为可选参数，旧调用方不传时按空串处理。
 */
function buildOrganizePrompt(projects, transcript, workspace) {
  const cwd = workspace == null ? '' : String(workspace);
  return [
    '你是本地对话整理助手。请只输出一个 JSON 对象，不要输出 Markdown 说明。',
    'JSON 结构（必须严格按此字段名与类型输出）：',
    '{',
    '  "conversationKind": "chat" | "trivial" | "agent_task",',
    '  "shortTitle": string,',
    '  "summary": string,',
    '  "decisions": string[],',
    '  "nextStep": string,',
    '  "projectMatch": {',
    '    "action": "none" | "existing" | "new",',
    '    "projectId"?: string,',
    '    "newProjectName"?: string,',
    '    "state"?: "推进中" | "卡住" | "待验证",',
    '    "progress"?: string,',
    '    "addedDecisions"?: string[],',
    '    "addedRejected"?: string[],',
    '    "nextStep"?: string',
    '  },',
    '  "pitfallCard": null | {',
    '    "title": string,',
    '    "body": "现象：…\\n根因：…\\n解决：…",',
    '    "tags": [string, ...]',
    '  }',
    '}',
    '字段说明：',
    '- conversationKind: "chat" | "trivial" | "agent_task"（会话类型，用于决定是否整理）',
    '会话类型判断：',
    '- agent_task：一个 AI 写好任务单、另一个 AI 执行的执行记录（首条通常是 300 字以上、含任务编号/目标/范围/验收等工单字段，或【】小节与执行约束，后续用户消息多为「继续」）。',
    '- trivial：「你好」「谢谢」「在吗」这类极短寒暄，通常 1~2 轮、没有代码/路径/附件。',
    '- chat：其余正常对话。注意：真人自己写的结构化长需求、随后亲自讨论的，是 chat，不要判成 agent_task。',
    ...AGENT_TASK_FIRST_LINES.map((line, i) => `- agent_task 示例 ${i + 1}（截前 60 字）：${[...line].slice(0, 60).join('').replace(/\s+/g, ' ')}`),
    '- shortTitle: string（简明中文短标题）',
    '- summary: string（1~2 句话核心摘要）',
    '- decisions: string[]（已拍板结论，无则 []）',
    '- nextStep: string（下一步待办，无则 ""）',
    '- projectMatch.action 只能是 none / existing / new；action="existing" 时 projectId 必须填下面活跃推进事项列表里的真实 id。',
    '项目归属规则：',
    '- 同一代码仓库或同一持续演进产品的缺陷修复、功能模块、阶段里程碑，一律 action="existing" 归入已有事项。',
    '- 同一宿主平台下彼此独立的插件/独立仓库、同一系统下互不相干的专项任务（如 C 盘清理与网络优化）可以 action="new"。',
    '- 列表中已存在更具体的专项事项时，优先归入语义最具体的那一项。',
    '- 只有与所有已有事项都无关、且需要多轮推进的长期工作才 action="new"；日常零散独立问答选 "none"。',
    '- pitfallCard: null 或对象。只收「换个项目也用得上」的通用经验（工具、平台、环境、依赖、API 行为）。',
    '  只和当前项目代码有关的 bug（某函数写错、某页面布局问题）不出卡，改写进 projectMatch.addedDecisions，一句话写清「现象 → 根因 → 解决」；没有关联事项就丢弃。',
    '  普通对话输出 null。',
    `  body 固定三段（缺一不可）：现象：…\\n根因：…\\n解决：…`,
    `  tags[0] 必须从主标签枚举中选：${PITFALL_PRIMARY_TAGS.join(' / ')}；tags[1..2] 可自由补充；禁止用项目名、仓库名作标签。`,
    `当前对话所在目录：${cwd}`,
    `当前活跃推进事项：${JSON.stringify(projects)}`,
    '对话原文（已脱敏）：',
    String(transcript == null ? '' : transcript),
  ].join('\n');
}

/**
 * T9b-3：构造「新踩坑卡是否与已有候选合并」的轻量 Prompt。
 * 新卡与候选都只给 title + clipBody(body, 1500) + tags；候选正文传完整正文的截断版
 * （头 700 + 尾 700），不是旧实现的前 300 字。
 */
function buildPitfallMergePrompt(newCard, candidates) {
  const card = newCard || {};
  const list = (Array.isArray(candidates) ? candidates : []).map((m) => ({
    id: m.id,
    title: String(m.title || ''),
    body: clipBody(m.body, 1500),
    tags: Array.isArray(m.tags) ? m.tags : [],
  }));
  return [
    '你是踩坑与经验库的合并助手。请判断新卡片是否可以并入某个已有候选卡片，只输出一个 JSON 对象。',
    '只有新卡与候选讲的是同一个问题、同一根因时才允许合并；只是同一平台/同一工具但问题不同，必须返回 null。',
    'JSON 结构：{"mergeInto": "<候选id>" | null, "mergedBody": "...", "mergedTags": [...]}',
    '合并后正文必须保持「现象：…\\n根因：…\\n解决：…」三段，并保留双方所有具体细节（命令、版本号、报错原文），不得丢失任何一方信息。',
    'newTags 给合并后的标签（主标签仍放第 0 位）；不合并时 mergedBody 可为空、mergedTags 可为空数组。',
    '新卡片：',
    JSON.stringify({ title: String(card.title || ''), body: clipBody(card.body, 1500), tags: Array.isArray(card.tags) ? card.tags : [] }),
    '候选卡片：',
    JSON.stringify(list),
  ].join('\n');
}

/**
 * T9b-5：旧踩坑库「本地归类不了的卡片」批量归类 Prompt。
 * 只发 {id,title,oldTags}，绝不发正文；每批 ≤100 张。
 */
function buildPitfallClassifyPrompt(cards) {
  const list = (Array.isArray(cards) ? cards : []).map((c) => ({
    id: String(c.id || ''),
    title: String(c.title || ''),
    oldTags: Array.isArray(c.tags) ? c.tags : [],
  }));
  return [
    '你是踩坑与经验库的主标签归类助手。只输出一个 JSON 对象，不要解释或代码围栏。',
    'JSON 结构：{"<卡片id>": "<主标签>", ...}；每个输入卡片都必须出现在结果里。',
    `主标签只能是：${PITFALL_PRIMARY_TAGS.join(' / ')}`,
    '只根据标题与旧标签判断；无法判断就填「其他」。',
    '待归类卡片（只有 id/title/oldTags，没有正文）：',
    JSON.stringify(list),
  ].join('\n');
}

/**
 * T9b-5：单批旧踩坑库整理 Prompt。
 * 每张卡传 id、title、clipBody(body,1500)、tags，以及 sourceIds 对应会话的事项信息。
 */
function buildPitfallCleanupPrompt(cards) {
  const list = (Array.isArray(cards) ? cards : []).map((c) => ({
    id: String(c.id || ''),
    title: String(c.title || ''),
    body: clipBody(c.body, 1500),
    tags: Array.isArray(c.tags) ? c.tags : [],
    projectId: c.projectId || null,
    projectName: c.projectName || '',
  }));
  return [
    '你是踩坑与经验库的整理助手，只输出一个 JSON 对象，不要解释或代码围栏。',
    'JSON 结构：',
    '{"merge":[{"keepId":"...","mergeIds":["..."],"mergedBody":"...","newTags":["..."]}],',
    ' "toProject":[{"id":"...","projectId":"...","decision":"一句话结论"}],',
    ' "delete":["..."]}',
    '规则：',
    '- 只处理本批给出的 id，绝不编造 id；同一张卡只能出现在 merge / toProject / delete 其中一处。',
    '- merge：只有讲的是同一个问题、同一根因才合并；mergedBody 必须保持「现象：…\\n根因：…\\n解决：…」三段，并保留双方所有具体细节（命令、版本号、报错原文）。',
    '- toProject：只把「只和某个项目代码有关、换个项目用不上」的经验移入对应事项；有 projectId 的卡片才可移入，decision 写「现象 → 根因 → 解决」一句话。',
    '- delete：只删明显重复、没有独立信息量的卡片。',
    '- 没有可处理项就返回空数组。',
    '本批卡片：',
    JSON.stringify(list),
  ].join('\n');
}

/**
 * T9b-5：归一化模型返回的一批整理结果。
 * - 所有 id 必须属于本批；
 * - 一张卡只出现在一处：merge > toProject > delete，其余丢弃并记入 conflicts；
 * - projectId 必须是存在的事项，否则该条改为「保留」；
 * - mergedBody 防退化规则同 T9b-3：为空或长度 < 双方最长正文的 50% 时拼接兜底。
 * 返回 { merge, toProject, delete, conflicts }。
 */
function normalizePitfallCleanupResult(data, cards, projects) {
  const list = Array.isArray(cards) ? cards : [];
  const byId = new Map(list.map((c) => [String(c.id), c]));
  const projectMap = new Map((Array.isArray(projects) ? projects : []).map((p) => [String(p.id), p]));
  const used = new Set();
  const conflicts = [];
  const merge = [];
  const toProject = [];
  const del = [];
  const note = (id, from, reason) => conflicts.push({ id: String(id == null ? '' : id), from, reason });

  // 1) merge 优先级最高
  for (const raw of Array.isArray(data && data.merge) ? data.merge : []) {
    if (!raw || typeof raw !== 'object') continue;
    const keepId = String(raw.keepId == null ? '' : raw.keepId);
    if (!byId.has(keepId)) { note(keepId, 'merge', 'id-not-in-batch'); continue; }
    if (used.has(keepId)) { note(keepId, 'merge', 'already-used'); continue; }
    const mergeIds = [];
    for (const rawId of Array.isArray(raw.mergeIds) ? raw.mergeIds : []) {
      const id = String(rawId == null ? '' : rawId);
      if (!id) continue;
      if (id === keepId) { note(id, 'merge', 'keep-and-merge-same'); continue; }
      if (!byId.has(id)) { note(id, 'merge', 'id-not-in-batch'); continue; }
      if (used.has(id)) { note(id, 'merge', 'already-used'); continue; }
      if (mergeIds.includes(id)) { note(id, 'merge', 'duplicate-in-merge'); continue; }
      mergeIds.push(id);
    }
    used.add(keepId);
    for (const id of mergeIds) used.add(id);
    const keepCard = byId.get(keepId);
    const mergeCards = mergeIds.map((id) => byId.get(id));
    const oldBodies = [keepCard.body, ...mergeCards.map((c) => c.body)].map((b) => String(b == null ? '' : b));
    const threshold = Math.max(0, ...oldBodies.map((b) => b.length)) * 0.5;
    let mergedBody = typeof raw.mergedBody === 'string' ? raw.mergedBody.trim() : '';
    if (!mergedBody || mergedBody.length < threshold) {
      mergedBody = oldBodies.filter(Boolean).join('\n\n补充：');
    }
    if (!mergedBody) mergedBody = oldBodies.find(Boolean) || '';
    const newTags = Array.isArray(raw.newTags) ? raw.newTags.filter((t) => typeof t === 'string') : [];
    merge.push({ keepId, mergeIds, mergedBody, newTags });
  }

  // 2) toProject 次之
  for (const raw of Array.isArray(data && data.toProject) ? data.toProject : []) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id == null ? '' : raw.id);
    if (!byId.has(id)) { note(id, 'toProject', 'id-not-in-batch'); continue; }
    if (used.has(id)) { note(id, 'toProject', 'already-used'); continue; }
    const projectId = String(raw.projectId == null ? '' : raw.projectId);
    const decision = String(raw.decision == null ? '' : raw.decision).trim();
    if (!projectId || !decision) { note(id, 'toProject', 'missing-project-or-decision'); continue; }
    const project = projectMap.get(projectId);
    if (!project) { note(id, 'toProject', 'project-not-found'); continue; } // 改为保留
    used.add(id);
    toProject.push({ id, projectId, projectName: String(project.name || ''), decision });
  }

  // 3) delete 最后
  for (const rawId of Array.isArray(data && data.delete) ? data.delete : []) {
    const id = String(rawId == null ? '' : rawId);
    if (!byId.has(id)) { note(id, 'delete', 'id-not-in-batch'); continue; }
    if (used.has(id)) { note(id, 'delete', 'already-used'); continue; }
    used.add(id);
    del.push(id);
  }

  return { merge, toProject, delete: del, conflicts };
}

/** 开头连续 think / thought 思考块（AC5.5：仅锚定字符串开头剥离，绝不扫描正文内部）。 */
const LEADING_THINK_RE = /^\s*(?:<(?:think|thought)>[\s\S]*?<\/(?:think|thought)>\s*)+/;

/**
 * 提取 JSON 候选文本（AC5.5）。
 * 只在字符串开头剥离 think / thought 思考块，不再从正文中间搜 `{` / `[`；
 * 整串代码围栏仍按首尾锚定剥一层，避免模型把 JSON 包在 ```json 里时解析失败。
 */
function extractJsonCandidate(text) {
  let s = String(text == null ? '' : text).replace(LEADING_THINK_RE, '').trim();
  if (!s) return '';
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(s);
  if (fence && fence[1] && fence[1].trim()) s = fence[1].trim();
  return s;
}

function parseLLMJson(text) {
  const candidate = extractJsonCandidate(text);
  if (!candidate) return null;
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

/** 兼容旧命名：自动整理固定期望一个 JSON 对象。 */
function parseOrganizerJson(text) {
  return parseLLMJson(text);
}

/** 本地确定性短标题（与 v4 参考原型一致）。 */
function deriveShortTitle(raw, fallback = '新增要点') {
  const first = String(raw == null ? '' : raw).trim().split('\n')[0].replace(/^[-*+\d.)#\s`]+/, '').trim();
  if (!first) return fallback;
  const cut = first.split(/[；。！？：:—]/)[0].trim() || first;
  return cut.length > 26 ? `${cut.slice(0, 26)}…` : cut;
}

function stripBoldTitle(value) {
  return String(value == null ? '' : value).trim().replace(/^\*\*|\*\*$/g, '').trim();
}

/** 单段文本 → { title, body }（标题行 / 粗体小标题 / 「标题：正文」/ 首行短句）。 */
function draftFromText(text) {
  const clean = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
  if (!clean) return { title: '', body: '' };
  const lines = clean.split('\n');
  const first = lines[0].trim();
  const heading = /^#{1,6}\s+(.*)$/.exec(first);
  if (heading) {
    const title = stripBoldTitle(heading[1]);
    const body = lines.slice(1).join('\n').trim();
    return { title, body: body || title };
  }
  const boldLine = /^\*\*([^*\n]{2,60})\*\*\s*$/.exec(first);
  if (boldLine) {
    const title = boldLine[1].trim();
    const body = lines.slice(1).join('\n').trim();
    return { title, body: body || title };
  }
  const inlineBold = /^\*\*([^*\n]{2,60})\*\*\s*[：:]\s*([\s\S]+)$/.exec(clean);
  if (inlineBold) return { title: inlineBold[1].trim(), body: inlineBold[2].trim() };
  const firstColon = /^([^：:\n]{1,32})[：:]\s*(.*)$/.exec(first);
  if (firstColon && firstColon[2].trim()) {
    const body = [firstColon[2].trim(), ...lines.slice(1)].filter(Boolean).join('\n').trim();
    return { title: firstColon[1].trim(), body };
  }
  const firstLine = first.replace(/^[-*+\d.)#\s`]+/, '').replace(/[：:]$/, '').trim();
  if (lines.length >= 2 && firstLine && firstLine.length <= 32 && !/^([-*+]|\d+[.)])\s/.test(first) && !/^```/.test(first)) {
    const body = lines.slice(1).join('\n').trim();
    return { title: firstLine, body: body || firstLine };
  }
  return { title: deriveShortTitle(clean), body: clean };
}

/** 一段内若含 >= 2 个同级列表项，则逐项拆成草稿；否则返回 []。 */
function splitListItems(block) {
  const lines = String(block || '').split('\n');
  const marker = /^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/;
  let minIndent = Infinity;
  let count = 0;
  for (const line of lines) {
    const m = marker.exec(line);
    if (!m) continue;
    const indent = m[1].replace(/\t/g, '    ').length;
    if (indent < minIndent) minIndent = indent;
    count++;
  }
  if (count < 2) return [];
  const items = [];
  const intro = [];
  let cur = null;
  for (const line of lines) {
    const m = marker.exec(line);
    const indent = m ? m[1].replace(/\t/g, '    ').length : -1;
    if (m && indent === minIndent) {
      if (cur) items.push(cur);
      cur = [m[3]];
    } else if (cur) {
      cur.push(line);
    } else if (line.trim()) {
      intro.push(line);
    }
  }
  if (cur) items.push(cur);
  if (items.length < 2) return [];
  if (intro.length) items.unshift(intro);
  return items.map((arr) => draftFromText(arr.join('\n').trim())).filter((x) => x.title || x.body);
}

/**
 * 本地确定性粘贴拆卡（SPEC 3.6 第 3 点）：
 * 先按 Markdown 标题切；无标题时按空行分段，段内若为列表则按同级列表项切。
 * target 只使用 fallbackGroup（非法时回退第一个常驻分组），绝不受文本内容影响。
 */
function splitPastedTextToDrafts(rawText, fallbackGroup) {
  const target = normalizeImportTarget('__invalid__', fallbackGroup);
  const clean = String(rawText == null ? '' : rawText).replace(/\r\n?/g, '\n').trim();
  if (!clean) return [];

  const lines = clean.split('\n');
  let inFence = false;
  let h23 = 0;
  let h1 = 0;
  for (const ln of lines) {
    const t = ln.trim();
    if (/^```/.test(t)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^#{2,3}\s+\S+/.test(t)) h23++;
    else if (/^#\s+\S+/.test(t)) h1++;
  }

  const chunks = [];
  if (h23 > 0 || h1 >= 2) {
    const re = h23 > 0 ? /^#{2,3}\s+(.*)$/ : /^#\s+(.*)$/;
    let curTitle = '';
    let curBody = [];
    inFence = false;
    const flush = () => {
      const body = curBody.join('\n').trim();
      if (curTitle || body) chunks.push({ title: curTitle || deriveShortTitle(body), body: body || curTitle });
      curTitle = '';
      curBody = [];
    };
    for (const ln of lines) {
      const t = ln.trim();
      if (/^```/.test(t)) { inFence = !inFence; curBody.push(ln); continue; }
      if (!inFence && h23 > 0 && !curTitle && !curBody.join('').trim() && /^#\s+(.*)$/.test(t)) continue;
      const m = !inFence ? re.exec(t) : null;
      if (m) { flush(); curTitle = stripBoldTitle(m[1]); }
      else curBody.push(ln);
    }
    flush();
  } else {
    const blocks = [];
    let buf = [];
    inFence = false;
    const flushBlock = () => { const b = buf.join('\n').trim(); if (b) blocks.push(b); buf = []; };
    for (const ln of lines) {
      const t = ln.trim();
      if (/^```/.test(t)) { inFence = !inFence; buf.push(ln); continue; }
      if (!inFence && !t) { flushBlock(); continue; }
      buf.push(ln);
    }
    flushBlock();
    for (const block of blocks) {
      const items = splitListItems(block);
      if (items.length) chunks.push(...items);
      else chunks.push(draftFromText(block));
    }
  }

  return chunks
    .map((c) => ({ title: String(c.title || '').trim(), body: String(c.body || '').trim() }))
    .filter((c) => c.title || c.body)
    .map((c) => ({ title: c.title || deriveShortTitle(c.body), body: c.body || c.title, target }));
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function isLoopbackUrl(url) {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function extractChatText(data) {
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : (choice ? choice.text : undefined);
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      if (part && typeof part.content === 'string') return part.content;
      return '';
    }).join('');
  }
  if (data && typeof data.output_text === 'string') return data.output_text;
  throw new Error('AI 接口响应缺少文本内容');
}

// ---------- AC5：双协议请求体构造 ----------

/** AC5.2：Chat Completions 请求体（默认不发 max_tokens / temperature / top_p）。 */
function buildChatRequestBody(cfg, messages, effort) {
  const body = { model: cfg.model, messages };
  if (effort) body.reasoning_effort = effort;
  return body;
}

/** AC5.3：Responses 请求体（system / developer 抽为 instructions，其余转 input，默认 store: false）。 */
function buildResponsesRequestBody(cfg, messages, effort) {
  const instructions = [];
  const input = [];
  for (const message of messages) {
    const role = message && message.role ? String(message.role) : 'user';
    const content = message && typeof message.content === 'string'
      ? message.content
      : String(message && message.content != null ? message.content : '');
    if (role === 'system' || role === 'developer') {
      instructions.push(content);
      continue;
    }
    input.push({
      role,
      content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: content }],
    });
  }
  const body = { model: cfg.model, input, store: false };
  if (instructions.length) body.instructions = instructions.join('\n\n');
  if (effort) body.reasoning = { effort };
  return body;
}

// ---------- AC5.5：双模响应解析（标准 JSON / 无 res.text 的 mock / SSE 流） ----------

/** 响应头取值：兼容 Headers 实例与普通对象。 */
function responseHeader(res, name) {
  const headers = res && res.headers;
  if (!headers) return '';
  const target = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value == null ? '' : String(value);
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      const value = headers[key];
      return value == null ? '' : String(value);
    }
  }
  return '';
}

function apiErrorText(error) {
  if (error == null) return '';
  if (typeof error === 'string') return error;
  const msg = error.message || error.detail || error.code || error.type;
  if (msg) return String(msg);
  try { return JSON.stringify(error); } catch { return String(error); }
}

/** 顶层 `{ error }` / `type: 'error'` / `status: 'failed'` 一律抛出（AC5.5）。 */
function throwIfApiError(data) {
  if (!data || typeof data !== 'object') return;
  if (data.error) throw new Error(`AI 接口返回错误：${apiErrorText(data.error)}`);
  if (data.type === 'error') throw new Error(`AI 接口返回错误：${apiErrorText(data)}`);
  if (data.status === 'failed') throw new Error(`AI 接口返回失败：${apiErrorText(data.error || data)}`);
}

/** Responses 输出全文：优先 output_text，其次 output[].content[] 中的 output_text / text 片段。 */
function extractResponsesText(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.output_text === 'string' && node.output_text) return node.output_text;
  if (!Array.isArray(node.output)) return '';
  const parts = [];
  for (const item of node.output) {
    if (!item || typeof item !== 'object') continue;
    if (!Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!part || typeof part.text !== 'string') continue;
      if (part.type && part.type !== 'output_text' && part.type !== 'text') continue;
      parts.push(part.text);
    }
  }
  return parts.join('');
}

function extractTextFromJson(data, apiMode) {
  throwIfApiError(data);
  if (apiMode === 'responses') {
    const text = extractResponsesText(data);
    if (text) return text;
  }
  return extractChatText(data);
}

/** 按 SSE 规范切分事件（兼容 CRLF；`:` 开头为注释 / keep-alive，直接忽略）。 */
function parseSseEvents(raw) {
  const events = [];
  let event = '';
  let dataLines = [];
  const flush = () => {
    if (!event && !dataLines.length) return;
    events.push({ event, data: dataLines.join('\n') });
    event = '';
    dataLines = [];
  };
  for (const line of String(raw == null ? '' : raw).split(/\r?\n/)) {
    if (!line.trim()) { flush(); continue; }
    if (line.startsWith(':')) continue;
    const idx = line.indexOf(':');
    const field = idx < 0 ? line : line.slice(0, idx);
    let value = idx < 0 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value.trim();
    else if (field === 'data') dataLines.push(value);
  }
  flush();
  return events;
}

function tryJsonObject(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s || s === '[DONE]') return null;
  try {
    const data = JSON.parse(s);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/** Chat Completions SSE：只累加 delta.content / message.content，思考增量与 keep-alive 一律过滤。 */
function parseChatSse(raw) {
  let text = '';
  let saw = false;
  for (const ev of parseSseEvents(raw)) {
    if (/keep-?alive/i.test(ev.event)) continue;
    const data = tryJsonObject(ev.data);
    if (!data) continue;
    throwIfApiError(data);
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    if (!choice) continue;
    const delta = choice.delta || choice.message || null;
    let piece = '';
    if (delta && typeof delta.content === 'string') {
      piece = delta.content;
    } else if (delta && Array.isArray(delta.content)) {
      piece = delta.content.map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      }).join('');
    } else if (!delta && typeof choice.text === 'string') {
      piece = choice.text;
    }
    if (!piece) continue;
    text += piece;
    saw = true;
  }
  if (!saw) throw new Error('AI 接口响应缺少文本内容');
  return text;
}

/** Responses SSE：response.completed 全文优先，否则累加 response.output_text.delta，绝不双倍拼接。 */
function parseResponsesSse(raw) {
  let deltaText = '';
  let completedText = '';
  for (const ev of parseSseEvents(raw)) {
    if (/keep-?alive/i.test(ev.event)) continue;
    const data = tryJsonObject(ev.data);
    if (!data) continue;
    const type = typeof data.type === 'string' ? data.type : ev.event;
    if (type === 'response.failed') {
      const response = data.response && typeof data.response === 'object' ? data.response : null;
      throw new Error(`AI 接口返回失败：${apiErrorText((response && response.error) || data.error || data)}`);
    }
    if (type === 'error') throw new Error(`AI 接口返回错误：${apiErrorText(data.error || data)}`);
    throwIfApiError(data);
    if (type === 'response.completed') {
      const text = extractResponsesText(data.response) || extractResponsesText(data);
      if (text) completedText = text;
      continue;
    }
    if (type === 'response.output_text.delta' && typeof data.delta === 'string') deltaText += data.delta;
  }
  if (completedText) return completedText;
  if (deltaText) return deltaText;
  throw new Error('AI 接口响应缺少文本内容');
}

function isSsePayload(raw, contentType) {
  if (/text\/event-stream/i.test(String(contentType || ''))) return true;
  const firstLine = String(raw == null ? '' : raw).split(/\r?\n/).find((line) => line.trim() !== '') || '';
  return /^(?:event|data):/.test(firstLine.trim());
}

/** 读取响应体：真实 Response 走 text()，无 res.text 的单测 mock 回退 json()（AC5.5 嗅探）。 */
async function readResponsePayload(res) {
  if (res && typeof res.text === 'function') {
    return { kind: 'text', text: String(await res.text()) };
  }
  if (res && typeof res.json === 'function') {
    return { kind: 'json', data: await res.json() };
  }
  return { kind: 'none' };
}

async function readErrorDetail(res) {
  if (!res || typeof res.text !== 'function') return '';
  try { return String(await res.text()); } catch { return ''; }
}

function httpErrorOf(res, detail) {
  const status = Number(res && res.status) || 0;
  const label = `HTTP ${status}${res && res.statusText ? ` ${res.statusText}` : ''}`;
  const snippet = detail ? `: ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}` : '';
  return new Error(`${label}${snippet}`);
}

/** 成功响应 → 文本（SSE 或标准 JSON 双模）。 */
async function consumeSuccessResponse(res, apiMode) {
  const payload = await readResponsePayload(res);
  if (payload.kind === 'json') {
    if (!payload.data || typeof payload.data !== 'object') throw new Error('AI 接口返回的不是合法 JSON');
    return extractTextFromJson(payload.data, apiMode);
  }
  if (payload.kind !== 'text') throw new Error('AI 接口响应无法读取');
  if (isSsePayload(payload.text, responseHeader(res, 'content-type'))) {
    return apiMode === 'responses' ? parseResponsesSse(payload.text) : parseChatSse(payload.text);
  }
  let data = null;
  try { data = JSON.parse(payload.text); } catch { data = null; }
  if (!data || typeof data !== 'object') throw new Error('AI 接口返回的不是合法 JSON');
  return extractTextFromJson(data, apiMode);
}

/**
 * Responses 上游 HTTP 400 时的单次重试体（AC5.3）：
 * 要求必须 stream: true 就补上，拒绝 store 就剥离；两者都不命中则返回 null（不重试）。
 */
function responsesRetryBody(body, detail) {
  const text = String(detail == null ? '' : detail);
  if (!text) return null;
  const next = { ...body };
  let changed = false;
  if (!next.stream && /(stream|流式)/i.test(text) && /(true|required|require|must|only|必须|需要)/i.test(text)) {
    next.stream = true;
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(next, 'store') && /store/i.test(text)
    && /(unsupported|not support|unknown|invalid|unrecognized|not allowed|must|reject|forbid|不支持|不允许|无效|禁止)/i.test(text)) {
    delete next.store;
    changed = true;
  }
  return changed ? next : null;
}

function shortError(error) {
  const msg = error && error.message ? error.message : String(error || '未知错误');
  return msg.split('\n')[0].slice(0, 300);
}

/** 从错误对象 / 消息里取 HTTP 状态码（callChat 统一抛 `HTTP <status>`）。 */
function httpStatusOf(error) {
  if (!error) return 0;
  const direct = Number(error.status || error.statusCode || (error.response && error.response.status));
  if (Number.isFinite(direct) && direct >= 100 && direct <= 599) return direct;
  const m = /\bHTTP\s*(\d{3})\b/i.exec(String(error.message || error));
  return m ? Number(m[1]) : 0;
}

/**
 * 全局性 AI 失败判定（不怪当前会话，不累计失败次数，并让调用方停止本轮）：
 * 网络异常、超时、HTTP 401/403/408/429/5xx、地址/运行环境等配置错误。
 * 返回 false 表示会话自身失败（应计 1 次）：模型返回体解析不出 JSON 对象、
 * 其他 HTTP 4xx（如 400 内容过长）、以「AI 接口」开头的返回体错误。
 */
function isTransientAiError(error) {
  if (!error) return true;
  const status = httpStatusOf(error);
  if (status) {
    if (status === 401 || status === 403 || status === 408 || status === 429 || status >= 500) return true;
    if (status >= 400) return false;
  }
  const msg = String(error.message || error);
  // 返回体自身错误：模型/上游给的内容有问题，算这个会话的失败
  if (/^AI 接口/.test(msg) && !/^AI 接口(?:无响应|地址无效)/.test(msg)) return false;
  const code = String(error.code || (error.cause && error.cause.code) || '');
  if (/^(?:E(?:TIMEDOUT|CONNRESET|CONNREFUSED|HOSTUNREACH|NETUNREACH|NETDOWN|AI_AGAIN|NOTFOUND|PIPE|CONNABORTED)|UND_ERR_)/i.test(code)) return true;
  if (error.name === 'AbortError') return true;
  if (/(?:超时|timeout|timed out|abort(?:ed)?|socket hang up|fetch failed|network|网络|连接(?:失败|被重置|中断))/i.test(msg)) return true;
  // 其余未知错误不把锅算到会话头上（避免误伤后被永久跳过）。
  return true;
}

class AiOrganizer {
  constructor({ store, electron, fetchImpl, idleMs, checkIntervalMs, now, timeoutMs, autoOldPerTick } = {}) {
    this.store = store || null;
    this.electron = electron || null;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
    this.idleMs = Number.isFinite(idleMs) && idleMs >= 0 ? idleMs : 5 * 60 * 1000;
    this.checkIntervalMs = Number.isFinite(checkIntervalMs) && checkIntervalMs > 0 ? checkIntervalMs : 60 * 1000;
    this.now = typeof now === 'function' ? now : Date.now;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    // 每轮自动整理旧会话的条数；0 表示关闭后台旧会话整理（手动按钮不受影响）
    this.autoOldPerTick = Number.isFinite(autoOldPerTick) && autoOldPerTick >= 0
      ? Math.trunc(autoOldPerTick)
      : AUTO_OLD_PER_TICK;

    this.organizing = false;
    this._paused = false; // 用户清理执行记录期间暂停整理队列
    this.unorganizedCount = 0;
    this.statusText = '未配置';
    this.statusOk = false;
    this._timer = null;
    this._checking = false;
    this._checkDone = null;
    this._lastFailTransient = false;
    this._lastError = '';
    this._pitfallRunning = false; // T9b-5：旧踩坑库整理是否正在跑（与整理队列共用串行锁）
    this._pitfallPaused = false;
    this._ollamaEffortCache = new Map();
    this._loadConfig();
    this._refreshStatus();
    this._ensureWatermark();
    this._refreshUnorganizedCount();
  }

  // ---------- 配置读写 ----------
  _getKv(key) {
    if (!this.store || typeof this.store.getKv !== 'function') return null;
    try { return this.store.getKv(key); } catch { return null; }
  }

  _setKv(key, value) {
    if (!this.store || typeof this.store.setKv !== 'function') return;
    this.store.setKv(key, value);
  }

  _loadConfig() {
    const fallback = presetOf('deepseek');
    const cfg = { enabled: false, provider: fallback.id, baseUrl: fallback.baseUrl, model: fallback.model, apiMode: DEFAULT_API_MODE, reasoningEffort: '' };
    let parsed = null;
    try {
      const raw = this._getKv(AI_CONFIG_KV);
      if (raw) parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === 'object') {
      if (parsed.enabled !== undefined) cfg.enabled = !!parsed.enabled;
      if (typeof parsed.provider === 'string' && parsed.provider.trim()) cfg.provider = parsed.provider.trim();
      if (typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()) cfg.baseUrl = parsed.baseUrl.trim();
      if (typeof parsed.model === 'string' && parsed.model.trim()) cfg.model = parsed.model.trim();
      if (API_MODES.includes(parsed.apiMode)) cfg.apiMode = parsed.apiMode;
      cfg.reasoningEffort = normalizeReasoningEffort(parsed.reasoningEffort);
    }
    this.config = cfg;
  }

  _persistConfig() {
    this._setKv(AI_CONFIG_KV, JSON.stringify({
      enabled: !!this.config.enabled,
      provider: this.config.provider,
      baseUrl: this.config.baseUrl,
      model: this.config.model,
      apiMode: normalizeApiMode(this.config.apiMode),
      reasoningEffort: normalizeReasoningEffort(this.config.reasoningEffort),
    }));
  }

  _safeStorage() {
    const ss = this.electron && this.electron.safeStorage;
    if (!ss || typeof ss.encryptString !== 'function' || typeof ss.decryptString !== 'function') return null;
    if (typeof ss.isEncryptionAvailable === 'function') {
      try {
        if (!ss.isEncryptionAvailable()) return null;
      } catch {
        return null;
      }
    }
    return ss;
  }

  /** 读取库内明文 Key（仅进程内使用，绝不经 getPublicState 泄露）。 */
  getApiKey() {
    const raw = this._getKv(AI_KEY_KV);
    if (!raw) return '';
    if (raw.startsWith('enc:')) {
      const ss = this._safeStorage();
      if (!ss) return '';
      try {
        const out = ss.decryptString(Buffer.from(raw.slice(4), 'base64'));
        return Buffer.isBuffer(out) ? out.toString('utf8') : String(out == null ? '' : out);
      } catch {
        return '';
      }
    }
    if (raw.startsWith('b64:')) {
      try { return Buffer.from(raw.slice(4), 'base64').toString('utf8'); } catch { return ''; }
    }
    // 兼容手工写入的旧明文（新代码永不这样落盘）。
    return String(raw);
  }

  _setApiKey(apiKey) {
    if (!apiKey) {
      this._setKv(AI_KEY_KV, '');
      return;
    }
    const ss = this._safeStorage();
    if (ss) {
      try {
        const encrypted = ss.encryptString(apiKey);
        const buf = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted);
        this._setKv(AI_KEY_KV, `enc:${buf.toString('base64')}`);
        return;
      } catch {
        // 加密失败时继续走 b64 降级，绝不裸存明文。
      }
    }
    this._setKv(AI_KEY_KV, `b64:${Buffer.from(apiKey, 'utf8').toString('base64')}`);
  }

  needKey() {
    const preset = presetOf(this.config.provider);
    return preset ? !!preset.needKey : true;
  }

  _refreshStatus() {
    const ready = !this.needKey() || !!this.getApiKey();
    this.statusText = this.config.enabled && ready ? '已就绪' : '未配置';
    this.statusOk = false;
  }

  // ---------- 双水位线 / 空闲防抖（SPEC 3.5） ----------
  /** 首次启用时写入 ai_enable_watermark；之后永久复用该基准水位线。 */
  _ensureWatermark() {
    let wm = Number(this._getKv(AI_ENABLE_WATERMARK_KV));
    if (Number.isFinite(wm) && wm > 0) return wm;
    if (!this.config.enabled) return null;
    wm = Number(this.now());
    if (!Number.isFinite(wm) || wm <= 0) wm = Date.now();
    this._setKv(AI_ENABLE_WATERMARK_KV, String(wm));
    return wm;
  }

  /** 只统计旧会话条数，绝不触发请求。 */
  _refreshUnorganizedCount() {
    if (!this.store || typeof this.store.countAiOldCandidates !== 'function') {
      this.unorganizedCount = 0;
      return 0;
    }
    const watermark = this._ensureWatermark();
    this.unorganizedCount = watermark ? Number(this.store.countAiOldCandidates(watermark)) || 0 : 0;
    return this.unorganizedCount;
  }

  /** 当前配置是否真的可以发请求（开启 + 需要 Key 时已有 Key）。 */
  _aiUsable() {
    return !!this.config.enabled && (!this.needKey() || !!this.getApiKey());
  }

  /** 分页读全量消息（getConversation 单页上限 2000），不修改 messages 表。 */
  _readAllMessages(id) {
    const out = [];
    let fromSeq = 0;
    for (let page = 0; page < 50; page++) {
      const conv = this.store.getConversation(id, { fromSeq, limit: 2000 });
      if (!conv) break;
      const list = Array.isArray(conv.messages) ? conv.messages : [];
      out.push(...list);
      if (list.length < 2000) break;
      const last = list[list.length - 1];
      if (!last || !Number.isFinite(Number(last.seq))) break;
      fromSeq = Number(last.seq) + 1;
    }
    return out;
  }

  /**
   * 保存配置。apiKey 为空/未传/掩码占位时复用库内旧 Key（仅同源，AC3.2）；
   * 仅显式新 Key 覆盖，`{ clearKey: true }` 才清空。返回不含 apiKey 的公开状态。
   */
  saveConfig(cfg = {}) {
    const input = cfg && typeof cfg === 'object' ? cfg : {};
    const prevProvider = this.config.provider;
    const prevOrigin = normalizeOrigin(this.config.baseUrl);
    const next = { ...this.config };
    next.apiMode = normalizeApiMode(next.apiMode);
    next.reasoningEffort = normalizeReasoningEffort(next.reasoningEffort);

    if (Object.prototype.hasOwnProperty.call(input, 'enabled')) next.enabled = !!input.enabled;
    if (input.provider !== undefined) {
      const provider = String(input.provider == null ? '' : input.provider).trim();
      if (provider) next.provider = provider;
    }
    if (input.apiMode !== undefined) next.apiMode = normalizeApiMode(input.apiMode, next.apiMode);
    // 推理档位是开放字符串：原样保存（含大小写与自定义值），空串代表默认不传
    if (Object.prototype.hasOwnProperty.call(input, 'reasoningEffort')) {
      next.reasoningEffort = normalizeReasoningEffort(input.reasoningEffort);
    }

    const preset = presetOf(next.provider);
    if (next.provider !== prevProvider && preset) {
      if (input.baseUrl === undefined) next.baseUrl = preset.baseUrl;
      if (input.model === undefined) next.model = preset.model;
    }
    // 预设胶囊（含重复点击当前预设）缺省切回 chat_completions
    if (input.provider !== undefined && preset && input.apiMode === undefined) {
      next.apiMode = apiModeForPreset(next.provider, next.apiMode);
    }
    if (input.baseUrl !== undefined) {
      const baseUrl = String(input.baseUrl == null ? '' : input.baseUrl).trim();
      next.baseUrl = baseUrl || (preset ? preset.baseUrl : next.baseUrl);
      // 用户手输的地址后缀（/responses 或 /chat/completions）优先对齐协议
      if (input.apiMode === undefined) next.apiMode = apiModeFromBaseUrl(next.baseUrl, next.apiMode);
    }
    if (input.model !== undefined) {
      const model = String(input.model == null ? '' : input.model).trim();
      next.model = model || (preset ? preset.model : next.model);
    }
    if (!next.baseUrl) next.baseUrl = (presetOf('deepseek') || {}).baseUrl || '';
    if (!next.model) next.model = (preset || presetOf('deepseek') || {}).model || '';

    this.config = next;
    this._persistConfig();

    // AC3.2 红线：草稿 Key 为空且域名变化时，绝不复用旧域名 Key。
    const originChanged = normalizeOrigin(next.baseUrl) !== prevOrigin;
    if (input.clearKey === true) {
      this._setApiKey('');
    } else if (input.apiKey !== undefined && input.apiKey !== null) {
      const provided = String(input.apiKey);
      if (provided.trim() && !isMaskedKey(provided)) this._setApiKey(provided.trim());
      else if (originChanged) this._setApiKey('');
    } else if (originChanged) {
      this._setApiKey('');
    }
    // 其它情况（同源下空字符串 / 未传 / 掩码）自动复用旧 Key，无需重写。

    this._refreshStatus();
    this._ensureWatermark();
    this._refreshUnorganizedCount();
    return this.getPublicState();
  }

  /**
   * AC3.2：草稿 Key 决定规则。显式新 Key 优先；草稿 Key 为空时，
   * 仅当草稿地址与库内已保存地址同源才复用库内 Key，域名变化一律返回空串。
   */
  _keyForDraft(draftCfg, baseUrl) {
    const input = draftCfg && typeof draftCfg === 'object' ? draftCfg : {};
    const provided = input.apiKey === undefined || input.apiKey === null ? '' : String(input.apiKey);
    if (provided.trim() && !isMaskedKey(provided)) return provided.trim();
    const stored = this.getApiKey();
    if (!stored) return '';
    const draftOrigin = normalizeOrigin(baseUrl);
    return draftOrigin && draftOrigin === normalizeOrigin(this.config.baseUrl) ? stored : '';
  }

  /** SPEC 3.3：仅返回公开字段，绝不包含 apiKey。 */
  getPublicState() {
    const apiKey = this.getApiKey();
    return {
      enabled: !!this.config.enabled,
      provider: this.config.provider,
      baseUrl: this.config.baseUrl,
      apiMode: normalizeApiMode(this.config.apiMode),
      reasoningEffort: normalizeReasoningEffort(this.config.reasoningEffort),
      model: this.config.model,
      hasKey: !!apiKey,
      keyHint: keyHintOf(apiKey),
      statusText: this.statusText,
      statusOk: !!this.statusOk,
      unorganizedCount: Number(this.unorganizedCount) || 0,
      organizing: !!this.organizing,
    };
  }

  // ---------- 网络层 ----------
  _fetchFor(url) {
    // 注入的测试替身优先级最高。
    if (this.fetchImpl) return { fn: this.fetchImpl, ctx: undefined };
    // 回环地址一律 globalThis.fetch 直连，避免全局代理把本地 Ollama / Mock Server 发往远端。
    if (isLoopbackUrl(url)) {
      if (typeof globalThis.fetch !== 'function') throw new Error('当前运行环境不支持 fetch');
      return { fn: globalThis.fetch, ctx: globalThis };
    }
    const net = this.electron && this.electron.net;
    if (net && typeof net.fetch === 'function') return { fn: net.fetch, ctx: net };
    if (typeof globalThis.fetch !== 'function') throw new Error('当前运行环境不支持 fetch');
    return { fn: globalThis.fetch, ctx: globalThis };
  }

  /**
   * 调 AI 接口并返回首条文本（AC5：双协议请求体 + 全周期超时 + 双模响应解析）。
   * 默认 30 秒超时；启用推理档位或 Responses 模式放宽至 90 秒。
   * @param {Array<{role:string, content:string}>} messages
   * @param {{ maxTokens?: number, timeoutMs?: number }} [options] 仅在显式传入时才发送 token 上限
   */
  async callChat(messages, options = {}) {
    // 入口浅拷贝配置快照：请求飞行期间 saveConfig 不改变本次请求语义（AC5.1）。
    const cfg = { ...this.config };
    const apiMode = normalizeApiMode(cfg.apiMode);
    const url = buildEndpoint(cfg.baseUrl, apiMode);
    if (!url) throw new Error('AI 接口地址无效');

    const list = Array.isArray(messages)
      ? messages
      : [{ role: 'user', content: String(messages == null ? '' : messages) }];
    const apiKey = this.getApiKey();
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const effort = normalizeReasoningEffort(cfg.reasoningEffort);
    const body = apiMode === 'responses'
      ? buildResponsesRequestBody(cfg, list, effort)
      : buildChatRequestBody(cfg, list, effort);
    // 默认不发 max_tokens / max_output_tokens / temperature / top_p，仅显式要求时映射到当前协议字段。
    const requestedMaxTokens = Number(options && options.maxTokens);
    if (options && options.maxTokens !== undefined && Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0) {
      const capped = Math.trunc(requestedMaxTokens);
      if (apiMode === 'responses') body.max_output_tokens = capped;
      else body.max_tokens = capped;
    }

    const requestedTimeout = Number(options && options.timeoutMs);
    const fallbackTimeout = (apiMode === 'responses' || effort) ? REASONING_TIMEOUT_MS : this.timeoutMs;
    const timeout = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : fallbackTimeout;
    const picked = this._fetchFor(url);
    const controller = new AbortController();
    let timer = null;
    const timeoutError = new Error(`AI 请求超时（${Math.round(timeout / 1000)} 秒）`);
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(timeoutError);
      }, timeout);
    });

    const send = (payload) => Promise.resolve().then(() => picked.fn.call(picked.ctx, url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    }));
    const isHttpFailure = (res) => !!res && (res.ok === false || Number(res.status) >= 400);

    // 全周期：fetch + 读完正文 / SSE 流都在 Promise.race 内，半开流也会按超时失败（AC5.4）。
    const run = async () => {
      let res = await send(body);
      if (!res) throw new Error('AI 接口无响应');
      if (isHttpFailure(res)) {
        const detail = await readErrorDetail(res);
        // AC5.3：Responses 上游 400 要求 stream: true 或拒绝 store 时，仅重试一次。
        if (apiMode === 'responses' && Number(res.status) === 400) {
          const retry = responsesRetryBody(body, detail);
          if (retry) {
            res = await send(retry);
            if (!res) throw new Error('AI 接口无响应');
            if (isHttpFailure(res)) throw httpErrorOf(res, await readErrorDetail(res));
            return await consumeSuccessResponse(res, apiMode);
          }
        }
        throw httpErrorOf(res, detail);
      }
      return await consumeSuccessResponse(res, apiMode);
    };

    try {
      // Promise.race 兜底：即使注入的 fetchImpl 不响应 AbortSignal，也会按超时失败。
      return await Promise.race([run(), timeoutPromise]);
    } catch (e) {
      if (e === timeoutError || controller.signal.aborted) throw timeoutError;
      throw e;
    } finally {
      // 读完正文 / 流之后才清计时器：超时覆盖整个请求周期。
      if (timer) clearTimeout(timer);
    }
  }

  /** 发送最小连通性探针并保存配置；返回 { ok, latencyMs, error? }。 */
  async testConfig(cfg = {}) {
    this.saveConfig(cfg);
    const started = this.now();
    try {
      await this.callChat([{ role: 'user', content: '请只回复 OK' }]);
      const latencyMs = this._elapsed(started);
      this.statusOk = true;
      this.statusText = `连接正常 · ${latencyMs}ms`;
      return { ok: true, latencyMs };
    } catch (e) {
      const latencyMs = this._elapsed(started);
      const error = shortError(e);
      this.statusOk = false;
      this.statusText = error;
      return { ok: false, latencyMs, error };
    }
  }

  _elapsed(started) {
    const elapsed = Number(this.now()) - Number(started);
    return Number.isFinite(elapsed) && elapsed > 0 ? Math.round(elapsed) : 0;
  }

  /**
   * 第 1 级：本地 Ollama `POST /api/show` 读取 thinking.values（AC4.1）。
   * 仅回环地址或 ollama 预设调用；失败 / 超时一律返回 null，绝不阻断模型列表。
   */
  async _ollamaShowEfforts(modelId, baseUrl, options = {}) {
    const origin = normalizeOrigin(baseUrl);
    if (!origin || !modelId) return null;
    const key = `${origin}::${modelId}`;
    const now = Number(this.now()) || 0;
    const cached = this._ollamaEffortCache.get(key);
    if (cached && now - cached.at < OLLAMA_EFFORTS_TTL_MS) return cached.efforts;

    const requested = Number(options && options.timeoutMs);
    const timeout = Number.isFinite(requested) && requested > 0 ? requested : OLLAMA_SHOW_TIMEOUT_MS;
    const url = `${origin}/api/show`;
    const controller = new AbortController();
    let timer = null;
    const timeoutError = new Error('Ollama /api/show 超时');
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(timeoutError);
      }, timeout);
    });

    let efforts = null;
    // 全周期：fetch + 读完正文都在 Promise.race 内（与 callChat 一致），正文永不结束也会按超时收敛为 null。
    const probe = async () => {
      const picked = this._fetchFor(url);
      const res = await Promise.resolve().then(() => picked.fn.call(picked.ctx, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId }),
        signal: controller.signal,
      }));
      if (!res || res.ok === false || Number(res.status) >= 400) return null;
      try {
        const data = typeof res.json === 'function' ? await res.json() : JSON.parse(await res.text());
        return effortsFromOllamaShow(data);
      } catch {
        return null;
      }
    };
    try {
      efforts = await Promise.race([probe(), timeoutPromise]);
    } catch {
      efforts = null;
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (efforts) {
      if (this._ollamaEffortCache.size > 200) this._ollamaEffortCache.clear();
      this._ollamaEffortCache.set(key, { efforts, at: now });
    }
    return efforts;
  }

  /**
   * 单个模型的档位解析：第 1 级网关元数据 → 本机 Ollama / Codex 缓存 → 第 2 级家族规则。
   * 未命中返回 null（未知），与显式 `[]`（无档位）严格区分。
   */
  async _effortsForModel(modelId, item, ctx = {}) {
    const meta = effortsFromModelMeta(item);
    if (meta) return meta;
    const ollamaEfforts = ctx.ollama === true
      ? await this._ollamaShowEfforts(modelId, ctx.baseUrl, ctx.options)
      : null;
    const codexEfforts = ollamaEfforts ? null : readCodexModelEfforts(modelId);
    return resolveEfforts({ modelId, ollamaEfforts, codexEfforts });
  }

  /**
   * 只读解析单个模型的推理档位（IPC 用，AC4.1 / AC4.2）：
   * 返回 { ok, modelId, efforts, error? }；efforts 为 null 表示未知（交给前端开放字符串直通）。
   */
  async resolveModelEfforts(draftCfg = {}, modelId = '', options = {}) {
    const input = draftCfg && typeof draftCfg === 'object' ? draftCfg : {};
    const id = nonEmptyString(modelId) || nonEmptyString(input.model);
    const result = { ok: false, modelId: id, efforts: null, error: '' };
    if (!id) {
      result.error = '模型名称无效';
      return result;
    }
    const provider = nonEmptyString(input.provider) || this.config.provider;
    const baseUrl = nonEmptyString(input.baseUrl) || this.config.baseUrl;
    const item = input.item && typeof input.item === 'object' ? input.item : null;
    result.efforts = await this._effortsForModel(id, item, {
      baseUrl,
      ollama: provider === 'ollama' || isLoopbackUrl(baseUrl),
      options,
    });
    result.ok = true;
    return result;
  }

  /**
   * 只读获取模型列表（AC3.1）：GET /models，绝不调用 saveConfig，不污染后台运行态。
   * 返回 { ok, models: [{ id, endpointTypes, efforts, raw }], apiMode, baseUrl, modelsUrl, count?, error? }。
   * apiMode 由 /models 的 supported_endpoint_types 反推（无端点类型时保持地址后缀推导结果）。
   */
  async fetchAiModels(draftCfg = {}, options = {}) {
    const input = draftCfg && typeof draftCfg === 'object' ? draftCfg : {};
    const provider = nonEmptyString(input.provider) || this.config.provider;
    const preset = presetOf(provider);
    let baseUrl = nonEmptyString(input.baseUrl);
    if (!baseUrl) baseUrl = (provider !== this.config.provider && preset) ? preset.baseUrl : this.config.baseUrl;
    const apiMode = input.apiMode !== undefined
      ? normalizeApiMode(input.apiMode, this.config.apiMode)
      : apiModeFromBaseUrl(baseUrl, this.config.apiMode);
    const modelsUrl = buildModelsUrl(baseUrl);
    const result = { ok: false, models: [], apiMode, baseUrl, modelsUrl, error: '' };
    if (!modelsUrl) {
      result.error = 'AI 接口地址无效';
      return result;
    }

    const apiKey = this._keyForDraft(input, baseUrl);
    const headers = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const requestedTimeout = Number(options && options.timeoutMs);
    const timeout = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : this.timeoutMs;
    const picked = this._fetchFor(modelsUrl);
    const controller = new AbortController();
    let timer = null;
    const timeoutError = new Error(`获取模型列表超时（${Math.round(timeout / 1000)} 秒）`);
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(timeoutError);
      }, timeout);
    });

    // 全周期：fetch + 读完正文都在 Promise.race 内，正文读取不会无限挂起（与 callChat 一致）。
    const run = async () => {
      const res = await Promise.resolve().then(() => picked.fn.call(picked.ctx, modelsUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
      }));
      if (!res) return { error: '模型列表无响应' };
      const status = Number(res.status) || 0;
      if (res.ok === false || status >= 400) {
        let detail = '';
        if (typeof res.text === 'function') {
          try { detail = String(await res.text()); } catch { detail = ''; }
        }
        const label = `HTTP ${status}${res.statusText ? ` ${res.statusText}` : ''}`;
        const snippet = detail ? `: ${detail.replace(/\s+/g, ' ').slice(0, 300)}` : '';
        return { error: `${label}${snippet}` };
      }
      try {
        const data = typeof res.json === 'function' ? await res.json() : JSON.parse(await res.text());
        return { data };
      } catch {
        return { error: '模型列表返回的不是合法 JSON' };
      }
    };

    let fetched;
    try {
      fetched = await Promise.race([run(), timeoutPromise]);
    } catch (e) {
      result.error = shortError(e === timeoutError || controller.signal.aborted ? timeoutError : e);
      return result;
    } finally {
      // 读完正文之后才清计时器：超时覆盖整个请求周期。
      if (timer) clearTimeout(timer);
    }
    if (fetched.error) {
      result.error = fetched.error;
      return result;
    }
    const data = fetched.data;

    const rawList = Array.isArray(data) ? data
      : (data && Array.isArray(data.data) ? data.data
        : (data && Array.isArray(data.models) ? data.models : []));
    const models = [];
    const typeUnion = [];
    // 本地 Ollama（回环地址或 ollama 预设）才探测 /api/show 读取 thinking.values（AC4.1）
    const ollama = provider === 'ollama' || isLoopbackUrl(baseUrl);
    for (const item of rawList) {
      if (item == null) continue;
      if (typeof item === 'string' || typeof item === 'number') {
        const id = nonEmptyString(item);
        if (id) {
          const efforts = await this._effortsForModel(id, item, { baseUrl, ollama, options });
          models.push({ id, endpointTypes: [], efforts, raw: item });
        }
        continue;
      }
      if (typeof item !== 'object') continue;
      const id = nonEmptyString(item.id || item.name || item.model);
      if (!id) continue;
      const endpointTypes = endpointTypesOf(item);
      typeUnion.push(...endpointTypes);
      const efforts = await this._effortsForModel(id, item, { baseUrl, ollama, options });
      models.push({ id, endpointTypes, efforts, raw: item });
    }

    result.ok = true;
    result.models = models;
    result.count = models.length;
    result.apiMode = apiModeFromEndpointTypes(typeUnion, apiMode);
    return result;
  }

  // ---------- 后台定时器 / 单会话整理 / 旧对话批处理 ----------
  /** 启动后台空闲检查定时器；重复 start 不会叠加定时器。 */
  start() {
    if (this._timer) return this;
    this._timer = setInterval(() => {
      this.checkNow().catch(() => {});
    }, this.checkIntervalMs);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    return this;
  }

  /** 停止后台定时器（幂等）。 */
  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    return this;
  }

  /**
   * 暂停整理队列（用户清理执行记录前调用）：先置暂停标记阻止新任务，再等当前一条整理结束。
   * 与 resume() 成对使用；index.js 在 finally 里恢复。
   */
  async pause() {
    this._paused = true;
    while (this.organizing) await new Promise((resolve) => setTimeout(resolve, 10));
    return this;
  }

  /** 恢复整理队列 */
  resume() {
    this._paused = false;
    return this;
  }

  /** 当前是否被暂停（队列不再领取新会话） */
  isPaused() {
    return !!this._paused;
  }

  /**
   * 手动触发一次空闲检查（定时器与单测共用）。同一时间只允许一轮检查，
   * 每轮内部串行调用 organizeConversation，因此同一时间只有一个 LLM 请求。
   * 先整理新会话；只有本轮没有新会话待整理、且未遇全局性失败时，才小批量整理旧会话。
   */
  async checkNow() {
    if (this._paused) return 0;
    if (this._checking) return 0;
    const endCheck = this._beginCheck();
    try {
      if (!this._aiUsable()) {
        this._refreshUnorganizedCount();
        return 0;
      }
      const watermark = this._ensureWatermark();
      if (!watermark) return 0;
      if (!this.store || typeof this.store.listAiIdleCandidates !== 'function') return 0;
      const idleBefore = Number(this.now()) - this.idleMs;
      const rows = this.store.listAiIdleCandidates({ watermark, idleBefore, limit: 20 });
      let organized = 0;
      let hitTransient = false;
      for (const row of rows) {
        if (!this.config.enabled || !this._aiUsable()) break;
        const r = await this.organizeConversation(row.id);
        if (r) organized++;
        else if (this._lastFailTransient) { hitTransient = true; break; }
      }
      // 新会话优先：本轮有新会话候选（不论成功与否）都不碰旧会话
      if (!rows.length && !hitTransient && this.config.enabled && this._aiUsable()) {
        organized += await this._organizeOldBatch(watermark, this.autoOldPerTick);
      }
      this._refreshUnorganizedCount();
      return organized;
    } finally {
      endCheck();
    }
  }

  /** 标记一轮检查开始；返回结束函数（同时唤醒等待中的手动整理）。 */
  _beginCheck() {
    this._checking = true;
    let resolve = null;
    this._checkDone = new Promise((r) => { resolve = r; });
    return () => {
      this._checking = false;
      this._checkDone = null;
      if (resolve) resolve();
    };
  }

  /** 等待后台这一轮跑完，然后原子地占住 _checking（手动整理专用）。 */
  async _acquireCheck() {
    while (this._checking) {
      const done = this._checkDone;
      if (done) await done;
      else await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return this._beginCheck();
  }

  /** 串行整理一批旧会话；遇到全局性失败立即停下，避免一次网络故障连坐整批。 */
  async _organizeOldBatch(watermark, limit) {
    const n = Math.max(0, Math.min(Math.trunc(Number(limit) || 0), 500));
    if (!n) return 0;
    if (!this.store || typeof this.store.listAiOldCandidates !== 'function') return 0;
    const rows = this.store.listAiOldCandidates({ watermark, limit: n });
    let organized = 0;
    for (const row of rows) {
      if (!this.config.enabled || !this._aiUsable()) break;
      const r = await this.organizeConversation(row.id);
      if (r) organized++;
      else if (this._lastFailTransient) break;
    }
    return organized;
  }

  /**
   * 单会话自动整理：读消息 → 脱敏截断 → 带活跃事项列表请求 → 解析 JSON → 严格写库。
   * 解析失败 / 网络失败 / 未启用均不写库；成功后才推进 ai_organized_at 与 ai_msg_watermark。
   */
  async organizeConversation(id) {
    if (!id || this._paused || this.organizing || !this._aiUsable()) return null;
    this.organizing = true;
    // 每次调用先清空上一次的失败类型；早退（不存在/无消息等）不计数也不影响调用方。
    this._lastFailTransient = false;
    try {
      const conv = this.store.getConversation(id, { fromSeq: 0, limit: 1 });
      if (!conv) return null;
      const messages = this._readAllMessages(id);
      if (!messages.length) return null;
      const transcript = prepareTranscriptForLLM(messages.map((m) => ({ role: m.role, content: m.content })));
      if (!transcript.trim()) return null;
      const projects = this.store.listProjects().map((p) => {
        // 进展优先；为空回退 nextStep，再空回退第一条 decisions，统一压成单行并截断约 80 字
        const oneLine = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
        let progress = oneLine(p.progress);
        if (!progress) progress = oneLine(p.nextStep);
        if (!progress) progress = oneLine((Array.isArray(p.decisions) ? p.decisions : [])[0]);
        return {
          id: p.id,
          name: p.name,
          workspace: p.workspace || '',
          state: p.state,
          progress: progress.slice(0, 80),
        };
      });
      const prompt = buildOrganizePrompt(projects, transcript, conv.workspace || '');
      const text = await this.callChat([
        { role: 'system', content: '你只返回严格 JSON，不返回任何解释或代码围栏。' },
        { role: 'user', content: prompt },
      ]);
      const data = parseLLMJson(text);
      if (!isValidOrganizeResult(data)) {
        // 模型返回空 JSON / 字段名拼错 / 字段类型不对：算这个会话自己的失败，
        // 不推进水位、不写任何整理结果（也不合并事项/写踩坑卡）
        this._lastFailTransient = false;
        this._bumpAiFail(id);
        return null;
      }
      // T9a-4：结果写入前再查一次，会话已被清理 / 跳过则丢弃本次结果，不计失败
      const skipped = typeof this.store.getSkippedConversation === 'function' ? this.store.getSkippedConversation(id) : null;
      if (skipped && (skipped.reason === 'auto_ingest' || skipped.reason === 'manual_clean')) return null;
      if (!this.store.getConversation(id, { fromSeq: 0, limit: 1 })) return null;
      // 水位用本次实际送审的消息条数，请求飞行期间新入库的消息留给下一轮
      const result = await this._applyOrganization(conv, data, messages.length);
      if (result) this._refreshUnorganizedCount();
      return result;
    } catch (e) {
      this._lastError = shortError(e);
      this._lastFailTransient = isTransientAiError(e);
      if (!this._lastFailTransient) this._bumpAiFail(id);
      return null;
    } finally {
      this.organizing = false;
    }
  }

  /** 会话自身整理失败 +1（store 未提供该方法时静默跳过，便于纯单测替身）。 */
  _bumpAiFail(id) {
    if (!this.store || typeof this.store.bumpAiFailCount !== 'function') return;
    try { this.store.bumpAiFailCount(id); } catch { /* 计数失败不阻断整理流程 */ }
  }

  /** 按 SPEC 3.6 严格写入：标题/事项锁保护 + 仅踩坑分组 + 推进事项合并。 */
  async _applyOrganization(conv, data, sentCount) {
    const fresh = this.store.getConversation(conv.id, { fromSeq: 0, limit: 1 });
    if (!fresh) return null;
    // T9a-4：写入前再查一次，会话已被清理 / 跳过则丢弃本次结果（不计失败）
    if (typeof this.store.getSkippedConversation === 'function') {
      const skipped = this.store.getSkippedConversation(fresh.id);
      if (skipped && (skipped.reason === 'auto_ingest' || skipped.reason === 'manual_clean')) return null;
    }
    const sent = Number(sentCount);
    const watermark = Number.isFinite(sent) && sent >= 0
      ? Math.min(sent, Number(fresh.message_count) || 0)
      : (Number(fresh.message_count) || 0);
    const now = Number(this.now());
    const organizedAt = Number.isFinite(now) && now > 0 ? now : Date.now();
    // 任一锁：忽略模型给的会话类型，按 chat 原逻辑处理（各字段锁仍在 applyAiOrganization 内生效）
    const locked = Number(fresh.title_locked) === 1
      || Number(fresh.project_locked) === 1
      || Number(fresh.summary_locked) === 1;
    const kind = locked ? 'chat' : normalizeConversationKind(data.conversationKind);

    if (kind === 'agent_task') {
      // 执行记录：不写标题 / 摘要 / 事项 / 踩坑卡，只改 ai_kind 并推进水位
      const row = this.store.applyAiOrganization(fresh.id, { aiKind: 'agent_task', aiMsgWatermark: watermark });
      return row ? {
        id: row.id,
        kind: 'agent_task',
        organizedAt: row.ai_organized_at,
        messageWatermark: row.ai_msg_watermark,
      } : null;
    }

    if (kind === 'trivial') {
      // 极短会话：只写 shortTitle（遵守 title_locked），不写摘要 / 事项 / 踩坑卡
      const patch = { aiKind: 'trivial', aiOrganizedAt: organizedAt, aiMsgWatermark: watermark };
      const shortTitle = nonEmptyString(data.shortTitle).slice(0, 300);
      if (shortTitle && Number(fresh.title_locked) === 0) patch.title = shortTitle;
      const row = this.store.applyAiOrganization(fresh.id, patch);
      return row ? {
        id: row.id,
        kind: 'trivial',
        title: row.title,
        summary: row.summary,
        decisions: row.decisions,
        nextStep: row.next_step,
        projectId: row.project_id,
        pitfallCardId: null,
        organizedAt: row.ai_organized_at,
        messageWatermark: row.ai_msg_watermark,
      } : null;
    }

    // chat 或缺省：原逻辑
    const patch = {};

    const shortTitle = nonEmptyString(data.shortTitle).slice(0, 300);
    if (shortTitle && Number(fresh.title_locked) === 0) patch.title = shortTitle;
    if (Number(fresh.summary_locked || 0) === 0) {
      if (data.summary !== undefined) {
        const nextSummary = nonEmptyString(data.summary);
        if (nextSummary || !nonEmptyString(fresh.summary)) patch.summary = nextSummary;
      }
      if (data.decisions !== undefined) {
        const nextDecisions = normalizeStringList(data.decisions);
        let had = [];
        try { had = JSON.parse(fresh.decisions_json || '[]'); } catch { had = []; }
        if (nextDecisions.length || !(Array.isArray(had) && had.length)) patch.decisions = nextDecisions;
      }
      if (data.nextStep !== undefined) patch.nextStep = nonEmptyString(data.nextStep);
    }

    // 事项锁：锁定后连事项合并/新建都不做，确保锁定事项字段完全不变。
    let projectId;
    if (Number(fresh.project_locked) === 0) projectId = this._applyProjectMatch(data.projectMatch, fresh);
    if (projectId !== undefined) patch.projectId = projectId;

    const pitfall = await this._applyPitfallCard(fresh, data.pitfallCard);

    patch.aiOrganizedAt = organizedAt;
    patch.aiMsgWatermark = watermark;

    const row = this.store.applyAiOrganization(fresh.id, patch);
    // B2b：会话写入归属后再补一次（此时本次会话已算作目标名下，可参与多数目录统计）
    if (row && projectId !== undefined && row.project_id && typeof this.store.backfillProjectWorkspace === 'function') {
      const proj = this.store.getProject(row.project_id);
      if (proj && !proj.workspace) this.store.backfillProjectWorkspace(row.project_id);
    }
    return row ? {
      id: row.id,
      kind: 'chat',
      title: row.title,
      summary: row.summary,
      decisions: row.decisions,
      nextStep: row.next_step,
      projectId: row.project_id,
      pitfallCardId: pitfall ? pitfall.id : null,
      organizedAt: row.ai_organized_at,
      messageWatermark: row.ai_msg_watermark,
    } : null;
  }

  /**
   * 合并已有事项（必须是真实未归档 id）或新建事项；返回要写入会话的 project_id。
   * 写库前重新读取最新活跃事项列表，避免使用 prompt 构造时的旧快照。
   */
  _applyProjectMatch(pm, conv) {
    if (!pm || typeof pm !== 'object' || Array.isArray(pm)) return undefined;
    const action = nonEmptyString(pm.action).toLowerCase();
    const active = this.store.listProjects();
    if (action === 'existing') {
      const pid = nonEmptyString(pm.projectId) || nonEmptyString(pm.id);
      if (!pid) return undefined;
      const existing = active.find((p) => p.id === pid && !p.archived);
      if (!existing) return undefined;
      return this._applyExistingProjectMatch(existing, pm);
    }
    if (action === 'new') {
      const name = (nonEmptyString(pm.newProjectName) || nonEmptyString(pm.name)).slice(0, 120);
      if (!name) return undefined;
      // 名称归一化后与某个未结项事项完全相等 → 按 existing 处理（不做前缀/相似度匹配）
      const normalized = normalizeProjectName(name);
      const duplicate = normalized ? active.find((p) => normalizeProjectName(p.name) === normalized) : null;
      if (duplicate) return this._applyExistingProjectMatch(duplicate, pm);

      // 新建事项的 workspace：仅当会话目录非泛化、且不与任何活跃事项相等/互为上下级时才写入
      const convWorkspace = nonEmptyString(conv && conv.workspace);
      const occupied = typeof this.store.isWorkspaceOccupied === 'function'
        ? this.store.isWorkspaceOccupied(convWorkspace)
        : false;
      let workspace = null;
      if (convWorkspace && !isGenericWorkspace(convWorkspace) && !occupied) {
        workspace = convWorkspace;
      }
      const proj = this.store.saveProject({
        name,
        state: nonEmptyString(pm.state) || '推进中',
        workspace,
        progress: nonEmptyString(pm.progress),
        decisions: normalizeStringList(pm.addedDecisions),
        rejected: normalizeStringList(pm.addedRejected),
        nextStep: nonEmptyString(pm.nextStep),
      });
      return proj ? proj.id : undefined;
    }
    return undefined;
  }

  /** 把 pm 的增量并入一个已确认的最新事项；workspace 为空时按 B2b 规则回填。 */
  _applyExistingProjectMatch(existing, pm) {
    const decisions = dedupeStrings([...(existing.decisions || []), ...normalizeStringList(pm.addedDecisions)]);
    const rejected = dedupeStrings([...(existing.rejected || []), ...normalizeStringList(pm.addedRejected)]);
    const state = nonEmptyString(pm.state) || existing.state;
    const progress = nonEmptyString(pm.progress) || existing.progress;
    const nextStep = nonEmptyString(pm.nextStep) || existing.nextStep;
    const changed = JSON.stringify(decisions) !== JSON.stringify(existing.decisions || [])
      || JSON.stringify(rejected) !== JSON.stringify(existing.rejected || [])
      || state !== existing.state
      || progress !== existing.progress
      || nextStep !== existing.nextStep;
    if (changed) {
      this.store.saveProject({
        id: existing.id,
        name: existing.name,
        state,
        workspace: existing.workspace,
        progress,
        decisions,
        rejected,
        nextStep,
        archived: existing.archived,
      });
    }
    // B2b：命中 existing 时若目标 workspace 为空，按名下会话统计回填（占比 ≥50% 且未被占用）
    if (!existing.workspace && typeof this.store.backfillProjectWorkspace === 'function') {
      this.store.backfillProjectWorkspace(existing.id);
    }
    return existing.id;
  }

  /**
   * 写踩坑卡前可用的「项目名黑名单」：活跃 + 已结项事项都算，
   * 防止模型把仓库名/事项名当标签写进库。
   */
  _pitfallProjectNames() {
    try {
      const all = typeof this.store.listProjects === 'function'
        ? this.store.listProjects({ includeArchived: true })
        : [];
      return (Array.isArray(all) ? all : []).map((p) => p && p.name).filter(Boolean);
    } catch {
      return [];
    }
  }

  /** 新建踩坑卡（统一走标签清洗与来源记录）。 */
  _createPitfallCard(conv, { title, body, tags }) {
    return this.store.saveMemory({
      group: AI_PITFALL_GROUP,
      title,
      body,
      tags,
      sourceIds: [conv.id],
      originLabel: 'AI 自动沉淀',
    });
  }

  /**
   * 按 scoreCandidate 给现有踩坑卡打分，只留 >0 的前 15 张。
   * 最高分为 0 时返回空数组，调用方据此直接新建、不调模型。
   */
  _pitfallMergeCandidates(card) {
    const all = this.store.listMemories({ group: AI_PITFALL_GROUP });
    return all
      .map((m) => ({ card: m, score: scoreCandidate(card, m) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => (b.score - a.score) || ((Number(b.card.updatedAt) || 0) - (Number(a.card.updatedAt) || 0)))
      .slice(0, PITFALL_MERGE_CANDIDATE_LIMIT)
      .map((x) => x.card);
  }

  /**
   * T9b-3 第二步：一次轻量合并调用。
   * 返回合并后的卡片；任何失败（无候选 / 网络 / 超时 / JSON 解析失败 / 非法 id）返回 null，
   * 由调用方直接新建——不计整理失败，也不影响本次会话整理结果。
   */
  async _mergePitfallCardWithAI(conv, card, { title, body, tags, projectNames }) {
    try {
      const candidates = this._pitfallMergeCandidates({ title, body, tags });
      if (!candidates.length) return null;
      const text = await this.callChat([
        { role: 'system', content: '你只返回严格 JSON，不返回任何解释或代码围栏。' },
        { role: 'user', content: buildPitfallMergePrompt({ title, body, tags }, candidates) },
      ]);
      const data = parseLLMJson(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
      const mergeInto = nonEmptyString(data.mergeInto);
      if (!mergeInto) return null;
      const target = candidates.find((m) => m.id === mergeInto);
      if (!target) return null;
      // 候选可能在请求飞行期间被删除：目标不存在时按新建处理
      if (typeof this.store.getMemory === 'function' && !this.store.getMemory(target.id)) return null;

      const oldBody = String(target.body == null ? '' : target.body);
      const threshold = Math.max(oldBody.length, body.length) * 0.5;
      let mergedBody = typeof data.mergedBody === 'string' ? data.mergedBody.trim() : '';
      if (!mergedBody || mergedBody.length < threshold) {
        mergedBody = oldBody ? `${oldBody}\n\n补充：${body}` : body;
      }
      const modelTags = Array.isArray(data.mergedTags)
        ? data.mergedTags.filter((t) => typeof t === 'string')
        : [];
      return this.store.saveMemory({
        id: target.id,
        group: AI_PITFALL_GROUP,
        // 标题保留旧卡：用户手动编辑过的标题绝不被模型改掉
        title: target.title,
        body: mergedBody,
        tags: normalizeCardTags([...(target.tags || []), ...modelTags, ...tags], { projectNames }),
        sourceIds: dedupeStrings([...(target.sourceIds || []), conv.id]),
        originLabel: 'AI 自动沉淀',
        superseded: oldBody,
      });
    } catch {
      // 第二步任何失败都不算整理失败：直接走新建分支
      return null;
    }
  }

  /**
   * 踩坑卡写入（T9b-3 两步合并）：
   *   1. 标题完全相同（trim 后）→ 沿用原来的合并且不调模型；
   *   2. 否则按 scoreCandidate 取 >0 的前 15 张候选，最高分 0 直接新建、不调模型；
   *   3. 有候选才发一次轻量合并调用；非法返回 / 失败一律新建。
   * 分组硬编码为「踩坑与经验库」，绝不读取模型给出的 group/target 字段；
   * 写库前用 normalizeCardTags 清洗（主标签枚举 + 去项目名 + 最多 3 个）。
   */
  async _applyPitfallCard(conv, card) {
    if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
    // 兼容模型返回的多种字段名：正文/标题任一为空即视为无效卡
    const { title, body } = pitfallCardFields(card);
    if (!title || !body) return null;
    const group = AI_PITFALL_GROUP;
    const projectNames = this._pitfallProjectNames();
    const tags = normalizeCardTags(card.tags, { projectNames });
    const existing = this.store.listMemories({ group }).find((m) => String(m.title || '').trim() === title);
    if (existing) {
      const sameBody = existing.body === body;
      return this.store.saveMemory({
        id: existing.id,
        group,
        title,
        body: sameBody ? existing.body : body,
        tags: normalizeCardTags([...(existing.tags || []), ...tags], { projectNames }),
        sourceIds: dedupeStrings([...(existing.sourceIds || []), conv.id]),
        originLabel: 'AI 自动沉淀',
        superseded: sameBody ? existing.superseded : existing.body,
      });
    }
    const merged = await this._mergePitfallCardWithAI(conv, card, { title, body, tags, projectNames });
    if (merged) return merged;
    return this._createPitfallCard(conv, { title, body, tags });
  }

  // ---------- T9b-5：整理旧踩坑库（备份 / 归类分桶 / 逐批草稿 / 预览应用 / 备份恢复） ----------
  /** 备份目录：<数据目录>/backups */
  _pitfallBackupDir() {
    return path.join(dataDir(), PITFALL_BACKUP_DIR);
  }

  /** 列出历史 pitfall-*.json 备份（新的在前），供界面提示与选择。 */
  listPitfallBackups() {
    const dir = this._pitfallBackupDir();
    try {
      return fs.readdirSync(dir)
        .filter((name) => /^pitfall-.*\.json$/.test(name))
        .map((name) => {
          const file = path.join(dir, name);
          let mtime = 0;
          try { mtime = fs.statSync(file).mtimeMs; } catch { /* ignore */ }
          return { name, file, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime);
    } catch {
      return [];
    }
  }

  /** 回读校验备份文件：存在、可解析、踩坑卡数量等于预期。 */
  _verifyPitfallBackupFile(file, expectedCount) {
    try {
      const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!pack || !Array.isArray(pack.memories)) return false;
      const n = pack.memories.filter((m) => m && m.group === AI_PITFALL_GROUP).length;
      return n === expectedCount;
    } catch {
      return false;
    }
  }

  /**
   * 备份：按 exportMemoryPack 的格式把完整记忆包写到 <数据目录>/backups/pitfall-<时间戳>.json，
   * 再回读校验踩坑库卡片数一致；不一致返回 ok=false（调用方中止）。
   */
  backupPitfallLibrary({ dir } = {}) {
    const pack = this.store.exportMemoryPack();
    const count = (pack.memories || []).filter((m) => m && m.group === AI_PITFALL_GROUP).length;
    const backupDir = dir || this._pitfallBackupDir();
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date(Number(this.now()) || Date.now()).toISOString().replace(/[:.]/g, '-');
    let file = path.join(backupDir, `pitfall-${stamp}.json`);
    let n = 1;
    while (fs.existsSync(file)) file = path.join(backupDir, `pitfall-${stamp}-${n++}.json`);
    fs.writeFileSync(file, JSON.stringify(pack, null, 2), 'utf8');
    if (!this._verifyPitfallBackupFile(file, count)) {
      return { ok: false, file, count, error: '备份回读校验失败：踩坑卡数量不一致，已中止整理' };
    }
    return { ok: true, file, count };
  }

  _loadPitfallCleanupState() {
    try {
      const raw = this._getKv(PITFALL_CLEANUP_KV);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  _savePitfallCleanupState(state) {
    this._setKv(PITFALL_CLEANUP_KV, JSON.stringify(state));
  }

  /**
   * 旧踩坑库整理预览：运行状态 + 按批草稿（含合并前后标题、目标事项名、删除标题、冲突记录）。
   * 任何时候可调用；已应用的批次也保留在列表里标记 applied，便于用户看结果。
   */
  getPitfallCleanupPreview() {
    const state = this._loadPitfallCleanupState();
    if (!state) {
      return { status: 'idle', drafts: [], counts: { ready: 0, applied: 0, discarded: 0 }, notes: [] };
    }
    let drafts = [];
    try { drafts = this.store.listPitfallDrafts({ runId: state.runId }); } catch { drafts = []; }
    const decorated = drafts.map((d) => {
      const payload = d.payload && typeof d.payload === 'object' ? d.payload : {};
      const titleOf = new Map((d.cardIds || []).map((x) => [String(x.id || ''), String(x.title || '')]));
      const merge = (Array.isArray(payload.merge) ? payload.merge : []).map((op) => ({
        keepId: op.keepId,
        keepTitle: titleOf.get(String(op.keepId || '')) || '',
        mergeIds: Array.isArray(op.mergeIds) ? op.mergeIds : [],
        mergeTitles: (Array.isArray(op.mergeIds) ? op.mergeIds : []).map((id) => titleOf.get(String(id)) || ''),
        mergedBody: String(op.mergedBody == null ? '' : op.mergedBody),
        newTags: Array.isArray(op.newTags) ? op.newTags : [],
      }));
      const toProject = (Array.isArray(payload.toProject) ? payload.toProject : []).map((op) => ({
        id: op.id,
        title: titleOf.get(String(op.id || '')) || '',
        projectId: op.projectId,
        projectName: op.projectName || '',
        decision: op.decision || '',
      }));
      const del = (Array.isArray(payload.delete) ? payload.delete : []).map((id) => ({
        id,
        title: titleOf.get(String(id || '')) || '',
      }));
      return {
        batchId: d.batchId,
        bucket: d.bucket,
        status: d.status,
        createdAt: d.createdAt,
        cardCount: (d.cardIds || []).length,
        merge,
        toProject,
        delete: del,
        conflicts: Array.isArray(payload.conflicts) ? payload.conflicts : [],
      };
    });
    const counts = {
      ready: decorated.filter((d) => d.status === 'ready').length,
      applied: decorated.filter((d) => d.status === 'applied').length,
      discarded: decorated.filter((d) => d.status === 'discarded').length,
    };
    return {
      status: state.status || 'idle',
      runId: state.runId || '',
      createdAt: state.createdAt || '',
      startedAt: state.startedAt || 0,
      backupFile: state.backupFile || '',
      cardCount: Number(state.cardCount) || 0,
      buckets: Array.isArray(state.buckets) ? state.buckets : [],
      batchTotal: Array.isArray(state.plan) ? state.plan.length : 0,
      processed: Number(state.processed) || 0,
      cursor: Number(state.cursor) || 0,
      notes: Array.isArray(state.notes) ? state.notes : [],
      error: state.error || '',
      drafts: decorated,
      counts,
    };
  }

  /**
   * 开始一轮新的旧踩坑库整理：
   *   1. 备份全部记忆包到 <数据目录>/backups/pitfall-<时间戳>.json 并回读校验；
   *   2. 先本地按 primaryTagOf 归类，剩下只发 {id,title,oldTags}（每批 ≤100）让模型归类；
   *   3. 每桶按标题排序切 40 张一批（一张卡只进一个批次）；
   *   4. 后台逐批整理成草稿（可暂停 / 网络错误可继续）。
   * background=true 时立即返回预览，整理在后台继续；默认等待整轮完成（测试用）。
   */
  async startPitfallCleanup({ background = false } = {}) {
    if (this._pitfallRunning) return this.getPitfallCleanupPreview();
    if (!this.store || typeof this.store.listMemories !== 'function') return { ok: false, status: 'error', error: '存储未就绪', drafts: [] };
    const cards = this.store.listMemories({ group: AI_PITFALL_GROUP });
    if (!cards.length) {
      return { ok: true, status: 'empty', cardCount: 0, drafts: [], counts: { ready: 0, applied: 0, discarded: 0 }, notes: [] };
    }
    if (!this._aiUsable()) {
      return { ok: false, status: 'unconfigured', error: '请先在设置页启用 AI 自动整理', cardCount: cards.length, drafts: [] };
    }
    let backup;
    try {
      backup = this.backupPitfallLibrary();
    } catch (e) {
      return { ok: false, status: 'aborted', error: `备份失败：${shortError(e)}`, drafts: [] };
    }
    if (!backup.ok) return { ok: false, status: 'aborted', error: backup.error || '备份失败', backup, drafts: [] };

    const endCheck = await this._acquireCheck();
    this._pitfallRunning = true;
    try {
      const notes = [];
      const buckets = new Map();
      const add = (tag, card) => {
        if (!buckets.has(tag)) buckets.set(tag, []);
        buckets.get(tag).push(card);
      };
      const remaining = [];
      for (const card of cards) {
        const primary = primaryTagOf(card);
        if (primary !== '其他') add(primary, card);
        else remaining.push(card);
      }
      // 本地归不了类的：只发 id/title/oldTags，最多 100 张一批
      for (let i = 0; i < remaining.length; i += PITFALL_CLEANUP_CLASSIFY_MAX) {
        const chunk = remaining.slice(i, i + PITFALL_CLEANUP_CLASSIFY_MAX);
        let data = null;
        try {
          const text = await this.callChat([
            { role: 'system', content: '你只返回严格 JSON，不返回任何解释或代码围栏。' },
            { role: 'user', content: buildPitfallClassifyPrompt(chunk) },
          ]);
          data = parseLLMJson(text);
          if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('返回不是 JSON 对象');
        } catch (e) {
          notes.push(`第 ${Math.floor(i / PITFALL_CLEANUP_CLASSIFY_MAX) + 1} 组标签归类失败（${shortError(e)}），${chunk.length} 张暂归「其他」`);
          for (const card of chunk) add('其他', card);
          continue;
        }
        for (const card of chunk) {
          const raw = data[card.id];
          const primary = normalizePrimaryTag(raw);
          add(primary || '其他', card);
        }
      }

      const runId = `p${Number(this.now()) || Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const plan = [];
      let seq = 0;
      const order = [...PITFALL_PRIMARY_TAGS];
      const sortedBuckets = [...buckets.entries()].sort((a, b) => {
        if (a[0] === '其他' && b[0] !== '其他') return 1;
        if (b[0] === '其他' && a[0] !== '其他') return -1;
        const ai = order.indexOf(a[0]);
        const bi = order.indexOf(b[0]);
        return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
      });
      for (const [bucket, list] of sortedBuckets) {
        const sorted = list.slice().sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh'));
        for (let i = 0; i < sorted.length; i += PITFALL_CLEANUP_CHUNK) {
          const chunk = sorted.slice(i, i + PITFALL_CLEANUP_CHUNK);
          plan.push({ batchId: `${runId}-b${++seq}`, runId, bucket, cardIds: chunk.map((c) => c.id) });
        }
      }
      const state = {
        runId,
        status: 'running',
        createdAt: new Date(Number(this.now()) || Date.now()).toISOString(),
        startedAt: Number(this.now()) || Date.now(),
        backupFile: backup.file,
        cardCount: cards.length,
        buckets: sortedBuckets.map(([bucket, list]) => ({ bucket, count: list.length })),
        plan,
        cursor: 0,
        processed: 0,
        notes,
        error: '',
      };
      this._savePitfallCleanupState(state);
      this._pitfallPaused = false;
      if (background) {
        this._runPitfallCleanupLoop(state)
          .catch((e) => {
            state.status = 'paused';
            state.error = shortError(e);
            state.notes = Array.isArray(state.notes) ? state.notes : [];
            state.notes.push(`整理循环中断（${shortError(e)}），可继续整理`);
            this._savePitfallCleanupState(state);
          })
          .finally(() => { this._pitfallRunning = false; endCheck(); });
        return this.getPitfallCleanupPreview();
      }
      await this._runPitfallCleanupLoop(state);
      return this.getPitfallCleanupPreview();
    } catch (e) {
      if (!background) throw e;
      this._pitfallRunning = false;
      endCheck();
      return { ok: false, status: 'error', error: shortError(e), drafts: [] };
    } finally {
      if (!background) {
        this._pitfallRunning = false;
        endCheck();
      }
    }
  }

  /** 继续上一次暂停（或网络错误中断）的整理：跳过已有草稿的批次，从断点继续。 */
  async resumePitfallCleanup({ background = false } = {}) {
    if (this._pitfallRunning) return this.getPitfallCleanupPreview();
    const state = this._loadPitfallCleanupState();
    if (!state || !Array.isArray(state.plan) || state.status === 'done' || state.status === 'preview') {
      return this.getPitfallCleanupPreview();
    }
    const endCheck = await this._acquireCheck();
    this._pitfallRunning = true;
    this._pitfallPaused = false;
    state.status = 'running';
    state.error = '';
    this._savePitfallCleanupState(state);
    try {
      if (background) {
        this._runPitfallCleanupLoop(state)
          .catch((e) => {
            state.status = 'paused';
            state.error = shortError(e);
            state.notes = Array.isArray(state.notes) ? state.notes : [];
            state.notes.push(`整理循环中断（${shortError(e)}），可继续整理`);
            this._savePitfallCleanupState(state);
          })
          .finally(() => { this._pitfallRunning = false; endCheck(); });
        return this.getPitfallCleanupPreview();
      }
      await this._runPitfallCleanupLoop(state);
      return this.getPitfallCleanupPreview();
    } finally {
      if (!background) {
        this._pitfallRunning = false;
        endCheck();
      }
    }
  }

  /** 请求暂停：当前批次结束后停住，状态置 paused；之后可续跑。 */
  pausePitfallCleanup() {
    this._pitfallPaused = true;
    const state = this._loadPitfallCleanupState();
    if (state && state.status === 'running') {
      state.status = 'paused';
      this._savePitfallCleanupState(state);
    }
    return this.getPitfallCleanupPreview();
  }

  /** 后台逐批循环：每批一次模型调用 + 存草稿；网络/超时/解析错误不算失败，停在断点可续跑。 */
  async _runPitfallCleanupLoop(state) {
    for (let i = Number(state.cursor) || 0; i < state.plan.length; i++) {
      if (this._pitfallPaused) {
        state.status = 'paused';
        this._savePitfallCleanupState(state);
        return this.getPitfallCleanupPreview();
      }
      const item = state.plan[i];
      if (this.store.getPitfallDraft(item.batchId)) {
        state.cursor = i + 1;
        this._savePitfallCleanupState(state);
        continue;
      }
      const all = this.store.listMemories({ group: AI_PITFALL_GROUP });
      const byId = new Map(all.map((m) => [String(m.id), m]));
      const cards = (item.cardIds || []).map((id) => byId.get(String(id))).filter(Boolean);
      if (!cards.length) {
        state.cursor = i + 1;
        this._savePitfallCleanupState(state);
        continue;
      }
      const projects = this.store.listProjects({ includeArchived: true });
      const projectNameById = new Map(projects.map((p) => [String(p.id), String(p.name || '')]));
      let convProjects = {};
      try {
        if (typeof this.store.getConversationProjectMap === 'function') {
          convProjects = this.store.getConversationProjectMap(cards.flatMap((c) => c.sourceIds || []));
        }
      } catch { convProjects = {}; }
      const enriched = cards.map((card) => {
        let projectId = null;
        for (const sid of card.sourceIds || []) {
          const pid = convProjects[String(sid)];
          if (pid) { projectId = pid; break; }
        }
        return {
          id: card.id,
          title: card.title,
          body: card.body,
          tags: card.tags || [],
          projectId,
          projectName: projectId ? (projectNameById.get(String(projectId)) || '') : '',
        };
      });
      let data = null;
      try {
        const text = await this.callChat([
          { role: 'system', content: '你只返回严格 JSON，不返回任何解释或代码围栏。' },
          { role: 'user', content: buildPitfallCleanupPrompt(enriched) },
        ]);
        data = parseLLMJson(text);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('返回不是 JSON 对象');
      } catch (e) {
        // 网络错误不算失败：停在当前位置，用户可「继续整理」
        state.status = 'paused';
        state.error = shortError(e);
        state.notes = Array.isArray(state.notes) ? state.notes : [];
        state.notes.push(`第 ${i + 1}/${state.plan.length} 批整理中断（${shortError(e)}），可继续整理`);
        this._savePitfallCleanupState(state);
        return this.getPitfallCleanupPreview();
      }
      const normalized = normalizePitfallCleanupResult(data, cards, projects);
      this.store.savePitfallDraft({
        batchId: item.batchId,
        runId: state.runId,
        bucket: item.bucket,
        payload: normalized,
        cardIds: cards.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt })),
        status: 'ready',
        createdAt: Number(this.now()) || Date.now(),
      });
      state.cursor = i + 1;
      state.processed = i + 1;
      state.updatedAt = Number(this.now()) || Date.now();
      this._savePitfallCleanupState(state);
    }
    state.status = 'preview';
    this._savePitfallCleanupState(state);
    return this.getPitfallCleanupPreview();
  }

  /** 如果本轮所有草稿都已应用/丢弃，把运行状态置为 done。 */
  _markPitfallCleanupDoneIfFinished() {
    const state = this._loadPitfallCleanupState();
    if (!state || !state.runId) return;
    let drafts = [];
    try { drafts = this.store.listPitfallDrafts({ runId: state.runId }); } catch { return; }
    if (drafts.length && drafts.every((d) => d.status !== 'ready')) {
      state.status = 'done';
      this._savePitfallCleanupState(state);
    }
  }

  /** 应用一批草稿（落盘前校验卡片是否被改；过期则该批不应用并提示重跑）。 */
  applyPitfallCleanupBatch(batchId) {
    const result = this.store.applyPitfallDraft(batchId);
    this._markPitfallCleanupDoneIfFinished();
    return { ...result, preview: this.getPitfallCleanupPreview() };
  }

  /** 丢弃一批草稿（不动任何卡片）。 */
  discardPitfallCleanupBatch(batchId) {
    const draft = this.store.setPitfallDraftStatus(batchId, 'discarded');
    this._markPitfallCleanupDoneIfFinished();
    return { ok: !!draft, draft, preview: this.getPitfallCleanupPreview() };
  }

  /** 全部应用：逐批单事务应用所有 ready 草稿；遇到过期批记录并继续其它批。 */
  applyAllPitfallCleanup(runId) {
    const state = this._loadPitfallCleanupState();
    const rid = runId || (state && state.runId) || '';
    const drafts = rid ? this.store.listPitfallDrafts({ runId: rid, status: 'ready' }) : [];
    let applied = 0;
    let stale = 0;
    let failed = 0;
    const errors = [];
    for (const d of drafts) {
      try {
        const r = this.store.applyPitfallDraft(d.batchId);
        if (r.ok) applied++;
        else if (r.stale) stale++;
      } catch (e) {
        failed++;
        errors.push(`${d.batchId}: ${shortError(e)}`);
      }
    }
    this._markPitfallCleanupDoneIfFinished();
    return { ok: true, applied, stale, failed, total: drafts.length, errors, preview: this.getPitfallCleanupPreview() };
  }

  /** 从 pitfall-*.json 备份恢复踩坑分组（只动踩坑库，不回滚已移入事项的结论）。 */
  restorePitfallBackup(filePath) {
    const result = this.store.restorePitfallBackup(filePath);
    return { ok: true, ...result };
  }

  /**
   * 主动整理历史旧会话（用户点击「整理旧对话」才调用）。
   * 按 limit 串行逐条处理；若后台这一轮正在跑则先等它结束，执行期间占住 _checking，
   * 避免手动与自动抢同一批会话；中途 enabled 关闭或遇到全局性失败立即停止。
   */
  async organizeOldConversations({ limit } = {}) {
    if (this._paused) return { organized: 0, remaining: this._refreshUnorganizedCount() };
    const rawLimit = Number(limit);
    const batch = limit === undefined || limit === null || !Number.isFinite(rawLimit)
      ? DEFAULT_OLD_BATCH
      : Math.max(0, Math.min(Math.trunc(rawLimit), 500));
    if (!this._aiUsable()) {
      const remaining = this._refreshUnorganizedCount();
      return { organized: 0, remaining };
    }
    if (!batch) return { organized: 0, remaining: this._refreshUnorganizedCount() };
    const watermark = this._ensureWatermark();
    if (!watermark) return { organized: 0, remaining: 0 };
    if (!this.store || typeof this.store.listAiOldCandidates !== 'function') {
      return { organized: 0, remaining: this._refreshUnorganizedCount() };
    }
    // 先等后台这一轮跑完；_acquireCheck 在同一个同步片段里占住标志，避免两个手动请求同时开工。
    const endCheck = await this._acquireCheck();
    try {
      if (!this._aiUsable()) {
        const remaining = this._refreshUnorganizedCount();
        return { organized: 0, remaining };
      }
      const rows = this.store.listAiOldCandidates({ watermark, limit: batch });
      let organized = 0;
      for (const row of rows) {
        if (!this.config.enabled || !this._aiUsable()) break;
        const r = await this.organizeConversation(row.id);
        if (r) organized++;
        this._refreshUnorganizedCount();
        if (!r && this._lastFailTransient) break;
      }
      return { organized, remaining: this._refreshUnorganizedCount() };
    } finally {
      endCheck();
    }
  }

  /**
   * 粘贴导入智能拆卡：AI 未启用 / 无 Key / 网络报错 / 返回非数组时无缝回退本地确定性切分。
   * target 只允许 4 个常驻分组或「新建推进事项」。
   */
  async splitImportWithAI(rawText, fallbackGroup) {
    const fallback = normalizeImportTarget('__invalid__', fallbackGroup);
    const raw = String(rawText == null ? '' : rawText).trim();
    if (!raw) return [];
    const local = () => splitPastedTextToDrafts(raw, fallback);
    if (!this._aiUsable()) return local();
    try {
      const redacted = redactSecretsForLLM(raw);
      const allowed = MEMORY_GROUPS.concat(NEW_PROJECT_TARGET).join(' / ');
      const text = await this.callChat([
        {
          role: 'system',
          content: `你是记忆拆卡助手。只返回 JSON 数组，每项 {"title","body","target"}；target 只能是：${allowed}。默认归属：${fallback}。不要输出解释。`,
        },
        { role: 'user', content: redacted },
      ]);
      const data = parseLLMJson(text);
      if (!Array.isArray(data) || !data.length) return local();
      const drafts = data.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const title = nonEmptyString(item.title);
        const body = nonEmptyString(item.body);
        if (!title && !body) return null;
        return {
          title: title || deriveShortTitle(body),
          body: body || title,
          target: normalizeImportTarget(nonEmptyString(item.target), fallback),
        };
      }).filter(Boolean);
      return drafts.length ? drafts : local();
    } catch {
      return local();
    }
  }
}

module.exports = {
  AI_PRESETS,
  API_MODES,
  DEFAULT_API_MODE,
  CHAT_ONLY_PRESET_IDS,
  AI_CONFIG_KV,
  AI_KEY_KV,
  AI_ENABLE_WATERMARK_KV,
  AI_WATERMARK_KV: AI_ENABLE_WATERMARK_KV,
  NEW_PROJECT_TARGET,
  AI_PITFALL_GROUP,
  DEFAULT_OLD_BATCH,
  AUTO_OLD_PER_TICK,
  PITFALL_MERGE_CANDIDATE_LIMIT,
  PITFALL_CLEANUP_CLASSIFY_MAX,
  PITFALL_CLEANUP_CHUNK,
  PITFALL_CLEANUP_KV,
  PITFALL_BACKUP_DIR,
  DEFAULT_TIMEOUT_MS,
  REASONING_TIMEOUT_MS,
  HEAD_KEEP,
  TAIL_KEEP,
  DEFAULT_MAX_CHARS,
  normalizeApiMode,
  normalizeReasoningEffort,
  buildOrganizePrompt,
  buildPitfallMergePrompt,
  buildPitfallClassifyPrompt,
  buildPitfallCleanupPrompt,
  normalizePitfallCleanupResult,
  buildEndpoint,
  buildModelsUrl,
  normalizeOrigin,
  apiModeFromBaseUrl,
  apiModeFromEndpointTypes,
  apiModeForPreset,
  alignApiMode,
  resolveChatCompletionsUrl,
  normalizeModelId,
  familyEfforts,
  effortsFromModelMeta,
  effortsFromOllamaShow,
  readCodexModelEfforts,
  resolveEfforts,
  redactSecretsForLLM,
  prepareTranscriptForLLM,
  isLoopbackHost,
  normalizeImportTarget,
  isTransientAiError,
  parseLLMJson,
  parseOrganizerJson,
  deriveShortTitle,
  normalizeProjectName,
  normalizeConversationKind,
  CONVERSATION_KINDS,
  isValidOrganizeResult,
  splitPastedTextToDrafts,
  AiOrganizer,
};