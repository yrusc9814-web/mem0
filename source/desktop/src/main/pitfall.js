'use strict';
/**
 * T9b：踩坑与经验库的纯函数库。
 *
 * 这里只放不依赖数据库 / Electron / 网络的确定性逻辑：
 *   - 主标签枚举与别名归一化；
 *   - 卡片标签清洗（禁止项目名、最多 3 个）；
 *   - 新旧卡片相似度打分（用于两步合并的候选筛选）；
 *   - 长正文截断（保住「解决」段）。
 * 主进程与渲染层（通过主进程返回的 primaryTag 字段）共用同一份枚举，避免两份表漂移。
 */

/** 15 个主标签（顺序即枚举顺序；界面分组时「其他」永远排最后） */
const PITFALL_PRIMARY_TAGS = [
  'Electron',
  'Node.js',
  'SQLite',
  'Git',
  'GitHub/CI',
  'Windows',
  'macOS/Linux',
  'Chrome 扩展',
  '前端/CSS',
  '构建打包',
  '网络/代理',
  'Python',
  'AI/Prompt',
  '性能与测试',
  '其他',
];

/**
 * 别名表：原始别名 → 主标签。以后补别名只改这一处。
 * 比较前统一走 normalizeTagKey（小写、去空白与 `. - _ /`），所以这里写成人类可读形式即可。
 */
const PITFALL_TAG_ALIASES = {
  // Node.js
  nodejs: 'Node.js',
  node: 'Node.js',
  npm: 'Node.js',
  // SQLite
  sqlite3: 'SQLite',
  'node:sqlite': 'SQLite',
  // GitHub/CI
  github: 'GitHub/CI',
  actions: 'GitHub/CI',
  ci: 'GitHub/CI',
  'github actions': 'GitHub/CI',
  // Chrome 扩展
  'chrome扩展': 'Chrome 扩展',
  'chrome extension': 'Chrome 扩展',
  浏览器扩展: 'Chrome 扩展',
  浏览器插件: 'Chrome 扩展',
  扩展: 'Chrome 扩展',
  // 前端/CSS
  css: '前端/CSS',
  html: '前端/CSS',
  前端: '前端/CSS',
  react: '前端/CSS',
  vue: '前端/CSS',
  // 构建打包
  打包: '构建打包',
  'electron-builder': '构建打包',
  build: '构建打包',
  安装包: '构建打包',
  // 网络/代理
  网络: '网络/代理',
  代理: '网络/代理',
  proxy: '网络/代理',
  vpn: '网络/代理',
  // macOS/Linux
  mac: 'macOS/Linux',
  macos: 'macOS/Linux',
  linux: 'macOS/Linux',
  // Windows
  win: 'Windows',
  windows11: 'Windows',
  powershell: 'Windows',
  // AI/Prompt
  prompt: 'AI/Prompt',
  llm: 'AI/Prompt',
  ai: 'AI/Prompt',
  模型: 'AI/Prompt',
  // 性能与测试
  性能: '性能与测试',
  测试: '性能与测试',
  test: '性能与测试',
  // 其他明确别名
  git: 'Git',
  python: 'Python',
  pip: 'Python',
  electron: 'Electron',
};

/** 标题切词时忽略的常见虚词 / 泛化词（单字与双字都覆盖） */
const TITLE_STOPWORDS = new Set([
  '的', '了', '和', '与', '在', '时', '是', '有', '就', '都', '也', '又', '很', '把', '被', '让', '给', '从', '到',
  '对', '为', '以', '及', '或', '而', '但', '并', '等', '中', '里', '上', '下', '个', '这', '那', '我', '你', '他',
  '它', '们', '吗', '呢', '吧', '啊', '之', '其', '该', '此', '不', '没', '要', '会', '能', '可', '再', '还', '只',
  '问题', '报错', '错误', '异常', '失败', '解决', '如何', '怎么', '为什么', '一个', '可以', '需要', '使用', '进行',
  '通过', '出现', '导致', '排查', '修复', '记录', '经验', '踩坑', '总结', '方法', '情况', '时候', '没有', '不是',
  '就是', '还是', '然后', '因为', '所以', '如果', '但是', '以及', '其中', '这个', '那个', '我们', '你们', '他们',
  '一下', '什么', '这些', '那些', '已经', '正在', '一直', '时候', '处理', '查看', '发现', '确认', '应该', '无法',
]);

/** 统一比较键：trim、转小写、去掉全部空白（含全角）与 `. - _ /` */
function normalizeTagKey(value) {
  return String(value == null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[.\-_/]+/g, '');
}

/** 枚举 key → 主标签 */
const PRIMARY_BY_KEY = new Map(PITFALL_PRIMARY_TAGS.map((tag) => [normalizeTagKey(tag), tag]));
/** 别名 key → 主标签（启动时一次性归一化） */
const ALIAS_BY_KEY = new Map(
  Object.entries(PITFALL_TAG_ALIASES)
    .map(([alias, tag]) => [normalizeTagKey(alias), tag])
    .filter(([key, tag]) => key && PITFALL_PRIMARY_TAGS.includes(tag))
);

/** 单个标签 → 枚举主标签；匹配枚举优先，再查别名；都不中返回 null */
function normalizePrimaryTag(value) {
  const key = normalizeTagKey(value);
  if (!key) return null;
  if (PRIMARY_BY_KEY.has(key)) return PRIMARY_BY_KEY.get(key);
  if (ALIAS_BY_KEY.has(key)) return ALIAS_BY_KEY.get(key);
  return null;
}

/**
 * 卡片主标签：tags[0] 优先，失败依次试 tags[1..]；都不中 →「其他」。
 * tags 不合法（非数组）按空数组处理。
 */
function primaryTagOf(card) {
  const tags = card && Array.isArray(card.tags) ? card.tags : [];
  for (const tag of tags) {
    const primary = normalizePrimaryTag(tag);
    if (primary) return primary;
  }
  return '其他';
}

/**
 * 卡片标签清洗：
 *   第 0 位一定是枚举主标签（原标签里找不到合法主标签 →「其他」）；
 *   其余标签按 normalizeTagKey 去重，且不得与任何事项名称 key 相同（禁止项目名作标签）；
 *   总数最多 3 个（主标签 + 2 个补充）。
 * 返回值保留调用方第一次出现时的原始写法，便于界面展示。
 */
function normalizeCardTags(tags, { projectNames } = {}) {
  const raw = (Array.isArray(tags) ? tags : [])
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter(Boolean);
  const primary = primaryTagOf({ tags: raw });
  const primaryKey = normalizeTagKey(primary);
  const projectKeys = new Set(
    (Array.isArray(projectNames) ? projectNames : [])
      .map((name) => normalizeTagKey(name))
      .filter(Boolean)
  );
  const seen = new Set([primaryKey]);
  const extras = [];
  for (const tag of raw) {
    const key = normalizeTagKey(tag);
    if (!key || seen.has(key) || projectKeys.has(key)) continue;
    // 同一主标签的别名（如主标签 Node.js 后仍写 npm）不再重复作为补充标签；
    // 「其他」只是兜底主标签，作为补充标签没有信息量，也一并丢弃。
    const tagPrimary = normalizePrimaryTag(tag);
    if (tagPrimary === primary || tagPrimary === '其他') continue;
    seen.add(key);
    extras.push(tag);
    if (extras.length >= 2) break;
  }
  return [primary, ...extras];
}

/** 英文/数字词是否值得作为关键词（≥3 个字母；纯数字忽略） */
function isUsefulWord(word) {
  return /^[a-z][a-z0-9]{2,}$/i.test(word) && !TITLE_STOPWORDS.has(word.toLowerCase());
}

/** 标题切词：中英文标点/空白切分；英文词 ≥3 字母；中文按 2 字滑窗；去掉常见虚词 */
function titleKeywords(title) {
  const text = String(title == null ? '' : title).toLowerCase();
  const pieces = text.split(/[^a-z0-9\u4e00-\u9fff]+/i);
  const words = new Set();
  for (const piece of pieces) {
    if (!piece) continue;
    // 英文 / 数字词
    const latin = piece.match(/[a-z][a-z0-9]+/gi) || [];
    for (const w of latin) {
      if (isUsefulWord(w)) words.add(w.toLowerCase());
    }
    // 中文按连续片段做 2 字滑窗
    const han = piece.match(/[\u4e00-\u9fff]+/g) || [];
    for (const run of han) {
      for (let i = 0; i + 2 <= run.length; i++) {
        const gram = run.slice(i, i + 2);
        if (TITLE_STOPWORDS.has(gram)) continue;
        // 两个字符都是停用字 / 虚词时也忽略（如「的时」）
        if ([...gram].every((ch) => TITLE_STOPWORDS.has(ch))) continue;
        words.add(gram);
      }
    }
  }
  return [...words];
}

/**
 * 相似度：标签 key 交集数 ×3 + 新卡标题关键词命中旧卡标题/正文前 300 字 ×2。
 * 只看旧卡前 300 字，避免长正文把分数抬得虚高；比较不分大小写。
 */
function scoreCandidate(newCard, oldCard) {
  const newTags = new Set(
    ((newCard && Array.isArray(newCard.tags) ? newCard.tags : []).map(normalizeTagKey).filter(Boolean))
  );
  const oldTags = new Set(
    ((oldCard && Array.isArray(oldCard.tags) ? oldCard.tags : []).map(normalizeTagKey).filter(Boolean))
  );
  let overlap = 0;
  for (const key of newTags) if (oldTags.has(key)) overlap++;
  const haystack = `${String((oldCard && oldCard.title) || '')}\n${String((oldCard && oldCard.body) || '').slice(0, 300)}`.toLowerCase();
  let hits = 0;
  for (const keyword of titleKeywords(newCard && newCard.title)) {
    if (haystack.includes(keyword)) hits++;
  }
  return overlap * 3 + hits * 2;
}

/**
 * 截断长正文：≤ max 原样返回；否则头 700 + 「\n…\n」+ 尾 700（保住「解决」段）。
 * 非默认 max 时按可用预算等分头尾（默认 max=1500 时正好 700/700）。
 */
function clipBody(body, max = 1500) {
  const s = String(body == null ? '' : body);
  const limit = Number(max);
  if (!Number.isFinite(limit) || limit <= 0) return '';
  if (s.length <= limit) return s;
  const sep = '\n…\n';
  if (limit <= sep.length) return s.slice(0, limit);
  const keep = Math.min(700, Math.floor((limit - sep.length) / 2));
  return s.slice(0, keep) + sep + s.slice(-keep);
}

module.exports = {
  PITFALL_PRIMARY_TAGS,
  PITFALL_TAG_ALIASES,
  TITLE_STOPWORDS,
  normalizeTagKey,
  normalizePrimaryTag,
  primaryTagOf,
  normalizeCardTags,
  titleKeywords,
  scoreCandidate,
  clipBody,
};
