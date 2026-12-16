'use strict';
/**
 * 全界面排版检查（开发用，不进 npm test）：
 *   npm run ui-check                 # 无头 Chromium 渲染真实 index.html / tray.html，出问题退出码 1
 *   npm run ui-check -- --phase=before   # 截图前缀改成 before-（修前留档）
 *
 * - 依赖 Playwright：优先从 /workspace/tools/node_modules 找（可用 UI_CHECK_PLAYWRIGHT 指定），
 *   找不到就打印跳过并退出 0，不往 mem0 的 package.json 里加依赖。
 * - 假 window.mem0 返回固定测试数据（超长中文 / 英文 / URL / emoji / 空库 / 上百事项 / 多来源 / 归档）。
 * - 每个检查点：截图到 outputs/ui-check/，并做排版断言：
 *   .mi 行子元素数与 grid 列数不符、文字被挤到 <2 字宽 / 逐字竖排、文字溢出无省略号、
 *   同级兄弟包围盒重叠、弹层超出窗口、菜单行内容顶出按钮。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..', '..', '..');
const OUT_DIR = path.join(REPO, 'outputs', 'ui-check');
const argv = process.argv.slice(2);
const phaseArg = argv.find((a) => a.startsWith('--phase='));
const PHASE = phaseArg ? phaseArg.split('=')[1] : 'after';
if (!['before', 'after'].includes(PHASE)) {
  console.error(`未知 --phase=${PHASE}，只支持 before / after`);
  process.exit(2);
}

// ======================================================================
// 0. 静态检查：所有生成 .mi 菜单行的地方，子元素数量必须与 CSS 网格列数一致
// ======================================================================
/** 从 start（指向 h 后的 '('）开始找配对右括号，跳过字符串 / 模板 / 注释 */
function matchParen(src, start) {
  let depth = 0;
  let i = start;
  let quote = null;
  let tplDepth = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (quote) {
      if (c === '\\') { i += 2; continue; }
      if (quote === '`' && c === '$' && n === '{') { tplDepth++; i += 2; continue; }
      if (quote === '`' && c === '}' && tplDepth) { tplDepth--; i++; continue; }
      if (c === quote && tplDepth === 0) quote = null;
      i++;
      continue;
    }
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; i++; continue; }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}
/** 按顶层逗号切参数 */
function splitArgs(src, from, to) {
  const out = [];
  let start = from;
  let i = from;
  let depth = 0;
  let quote = null;
  let tplDepth = 0;
  while (i < to) {
    const c = src[i];
    const n = src[i + 1];
    if (quote) {
      if (c === '\\') { i += 2; continue; }
      if (quote === '`' && c === '$' && n === '{') { tplDepth++; i += 2; continue; }
      if (quote === '`' && c === '}' && tplDepth) { tplDepth--; i++; continue; }
      if (c === quote && tplDepth === 0) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; i++; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { out.push(src.slice(start, i).trim()); start = i + 1; }
    i++;
  }
  const last = src.slice(start, to).trim();
  if (last) out.push(last);
  return out.filter(Boolean);
}
function classTokens(expr) {
  const m = /class\s*:\s*(`[^`]*`|'[^']*'|"[^"]*")/.exec(expr);
  if (!m) return [];
  let raw = m[1].slice(1, -1);
  raw = raw.replace(/\$\{[^}]*\}/g, ' ');
  return raw.split(/\s+/).filter(Boolean);
}
function findMiRows(file) {
  const src = fs.readFileSync(file, 'utf8');
  const out = [];
  const re = /class\s*:\s*(?:`[^`]*`|'[^']*'|"[^"]*")/g;
  let m;
  while ((m = re.exec(src))) {
    const tokens = classTokens(m[0]);
    if (!tokens.includes('mi')) continue;
    const hAt = src.lastIndexOf("h('button'", m.index);
    if (hAt < 0 || src.slice(hAt, m.index).includes(';')) continue; // 只认同一条 h('button', { class: ... })
    const open = src.indexOf('(', hAt);
    const close = matchParen(src, open);
    if (close < 0) continue;
    const args = splitArgs(src, open + 1, close);
    out.push({ file: path.relative(ROOT, file), line: src.slice(0, m.index).split('\n').length, children: Math.max(0, args.length - 2), classExpr: m[1] });
  }
  return out;
}
function countTracks(v) {
  let depth = 0;
  let n = 0;
  let tok = false;
  for (const c of String(v || '')) {
    if (c === '(') depth++;
    else if (c === ')') depth--;
    if (/\s/.test(c) && depth === 0) { if (tok) { n++; tok = false; } continue; }
    tok = true;
  }
  if (tok) n++;
  return n;
}
function gridColumnCount(ruleBody) {
  const m = /grid-template-columns\s*:\s*([^;}]+)/.exec(ruleBody);
  if (!m) return null;
  return countTracks(m[1].trim());
}
function staticAudit() {
  const issues = [];
  const cssFiles = ['src/renderer/style.css', 'src/renderer/memory-clean.css'];
  const css = cssFiles.map((f) => ({ f, src: fs.readFileSync(path.join(ROOT, f), 'utf8') }));
  // .mi 基础规则必须恰好 3 列（勾选 / 图标 / 文字）
  const style = css[0].src;
  const base = /\.mi\s*\{([^}]*)\}/.exec(style);
  if (!base) issues.push({ type: 'static-mi-css', selector: '.mi', msg: 'style.css 找不到 .mi 基础规则' });
  else {
    const cols = gridColumnCount(base[1]);
    if (cols !== 3) issues.push({ type: 'static-mi-css', selector: '.mi', msg: `基础规则应为 3 列，实际 ${cols}` });
  }
  // 任何局部选择器都不能再改 .mi 的列数（之前 .ai-model-list .mi 的补丁就是这么来的）
  for (const { f, src } of css) {
    const ruleRe = /([^{}]+)\{([^}]*)\}/g;
    let r;
    while ((r = ruleRe.exec(src))) {
      const sel = r[1].trim().replace(/\s+/g, ' ');
      if (!/(^|[\s,>+~])\.mi([\s.:,{[]|$)/.test(sel)) continue;
      if (sel === '.mi') continue;
      if (/grid-template-columns/.test(r[2])) {
        issues.push({ type: 'static-mi-css', selector: sel, msg: `${f.includes('memory-clean') ? 'memory-clean.css' : 'style.css'} 里给 .mi 局部改列数`, file: f });
      }
    }
  }
  // 所有 .mi 行生成点：固定 3 个子元素（勾 / 图标占位 / 文字）
  for (const f of fs.readdirSync(path.join(ROOT, 'src/renderer')).filter((x) => x.endsWith('.js'))) {
    for (const row of findMiRows(path.join(ROOT, 'src/renderer', f))) {
      if (row.children !== 3) {
        issues.push({
          type: 'static-mi-children', selector: `${row.file}:${row.line}`,
          msg: `.mi 行只有 ${row.children} 个子元素，网格是 3 列；补一个空的 .lg-ico 占位`,
          file: row.file, line: row.line,
        });
      }
    }
  }
  return issues;
}

function loadPlaywright() {
  const candidates = [
    process.env.UI_CHECK_PLAYWRIGHT,
    '/workspace/tools/node_modules/playwright',
    '/workspace/tools/node_modules/playwright-core',
    path.join(ROOT, 'node_modules/playwright'),
    path.join(ROOT, 'node_modules/playwright-core'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { return { mod: require(c), from: c }; } catch { /* 继续找 */ }
  }
  return null;
}

// ======================================================================
// 1. 假 window.mem0（固定测试数据；在页面任何脚本之前安装）
// ======================================================================
function mockInstall(opts) {
  const HOUR = 3600_000;
  const now = opts.now || Date.now();
  let scenario = opts.scenario || 'default';
  const subs = Object.create(null);
  const overrides = { projects: new Map(), deletedMemories: new Set(), archived: new Map() };
  const convOverrides = new Map();
  const SOURCE_IDS = ['claude-code', 'codex', 'deepseek-harness', 'antigravity', 'zcode', 'dimcode', 'workbuddy',
    'chatgpt-web', 'claude-web', 'gemini-web', 'deepseek-web', 'doubao-web', 'yuanbao-web', 'kimi-web', 'qianwen-web', 'grok-web'];
  const LONG_CN = '跨端记忆同步与浏览器插件桥接稳定性改造（超长事项名称用于排版压力测试，请勿截断成竖排单字）';
  const LONG_EN = 'Supercalifragilisticexpialidocious-project-name-with-an-extremely-long-unbroken-english-word-0123456789';
  const LONG_URL = 'https://example.com/a/very/long/path/that/keeps/going/and/going/with-query?param=abcdefghijklmnopqrstuvwxyz0123456789&another=value';
  const CN = ['重构', '迁移', '搭建', '验证', '打磨', '上线', '复盘', '排障'];
  const groupIds = ['个人与职业背景', '协作与沟通准则', '环境与工作流', '踩坑与经验库'];
  const groups = [
    { id: groupIds[0], icon: 'user', copyLabel: '复制本页' },
    { id: groupIds[1], icon: 'shield', copyLabel: '复制本页' },
    { id: groupIds[2], icon: 'monitor', copyLabel: '复制本页' },
    { id: groupIds[3], icon: 'bulb', copyLabel: '复制本页', presetTags: ['Windows', '网络', 'SQLite', '采集与前端', '我自定义的特别长的标签名'] },
  ];

  function buildProjects() {
    const list = [];
    const longNames = [LONG_CN, LONG_EN, `🧪✨ ${LONG_CN.slice(0, 34)}`, `${LONG_URL}`];
    for (let i = 1; i <= 122; i++) {
      list.push({
        id: `p${i}`,
        name: i <= longNames.length ? longNames[i - 1] : `${CN[i % CN.length]}${i}号事项：${'多来源会话归档与复盘'.repeat(i % 4 + 1)}`,
        state: i % 5 === 0 ? '卡住' : i % 4 === 0 ? '待验收' : '推进中',
        workspace: i % 3 === 0 ? `/Users/demo/Documents/Projects/very-long-workspace-folder-name-${i}/mem0-desktop/source/desktop` : null,
        progress: i <= 6 ? `${'后端接口与迁移脚本已经完成并通过测试，正在做记忆页与设置页前端排版自查。'.repeat(2)}` : `第 ${i} 个事项的当前进展：已经推进到联调阶段。`,
        decisions: i <= 4 ? ['MCP 启动时不注入任何上下文', '后台 AI 只允许写踩坑与经验库', '所有菜单行必须单行省略'] : [],
        rejected: i <= 3 ? ['待确认审批收件箱', '在渲染进程里直接拼 HTML'] : [],
        nextStep: i <= 4 ? '前端截图自查后跑全量测试' : `确认 ${i} 号事项的验收标准`,
        archived: i > 108,
        updatedAt: now - i * 37 * 60 * 1000,
        createdAt: now - i * 3 * HOUR,
      });
    }
    for (const [id, patch] of overrides.projects) { const p = list.find((x) => x.id === id); if (p) Object.assign(p, patch); }
    for (const [id, archived] of overrides.archived) { const p = list.find((x) => x.id === id); if (p) p.archived = archived; }
    return list;
  }
  function buildMemories() {
    const list = [];
    for (const gid of groupIds) {
      const count = gid === groupIds[3] ? 42 : 14;
      for (let i = 1; i <= count; i++) {
        const isPitfall = gid === groupIds[3];
        const tags = isPitfall ? [['Windows'], ['网络', 'SQLite'], ['采集与前端'], ['我自定义的特别长的标签名', 'SQLite']][i % 4] : [];
        // 模拟主进程 listMemories 已补的 primaryTag（T9b-4：前端不再维护第二份枚举）
        const primaryTag = isPitfall ? ({ Windows: 'Windows', 网络: '网络/代理', '采集与前端': '前端/CSS' })[tags[0]] || '其他' : undefined;
        list.push({
          id: `m-${gid}-${i}`,
          group: gid,
          title: i === 1 ? 'Windows 下 node:sqlite 读纳秒列抛 ERR_OUT_OF_RANGE（超长标题也不要竖排单字）' : `${gid.slice(0, 3)}经验 ${i}：${'排查浏览器插件断连与 SQLite 时序问题'.repeat(i % 3 + 1)}`,
          body: i === 1
            ? `64 位纳秒时间戳超出 Number 安全范围。\n\n- 查询时显式列出需要的列，别用 \`SELECT *\`\n- 用 [官方文档](${LONG_URL}) 对照字段类型\n\n\`\`\`js\nconst rows = db.prepare('SELECT id, role, parts FROM messages WHERE session_id = ? ORDER BY orderKey').all(sid);\n\`\`\`\n\n${LONG_EN}`
            : `这是第 ${i} 张卡片的正文，用于检查长文本、中文换行、列表和代码块排版。\n\n- 先复现再修，修完补一条回归测试\n- ${LONG_URL}\n- ${'特别长的中文内容用来测试换行和省略号处理。'.repeat(3)}`,
          tags,
          primaryTag,
          sourceIds: isPitfall && i <= 4 ? ['c1', 'c2', 'c3'] : i % 3 === 0 ? ['c4'] : [],
          originLabel: i % 2 ? 'AI 自动沉淀' : '手动录入',
          superseded: i === 2 ? '旧版：Windows 下 node:sqlite 读纳秒列报错，曾用 CAST 绕过但会丢精度。' : '',
          updatedAt: now - i * 45 * 60 * 1000,
          createdAt: now - i * 3 * HOUR,
          sortOrder: i,
        });
      }
    }
    return list.filter((m) => !overrides.deletedMemories.has(m.id));
  }
  function pitfallCleanupPreview() {
    const longTitle = `${'超长踩坑标题用于检查合并列表换行'.repeat(2)}`;
    return {
      ok: true, status: 'preview', runId: 'run-demo', cardCount: 42,
      backupFile: '/Users/demo/.mem0/backups/pitfall-2026-12-15T10-00-00-000Z.json',
      batchTotal: 2, processed: 2,
      buckets: [{ bucket: 'Windows', count: 20 }, { bucket: '其他', count: 22 }],
      counts: { ready: 2, applied: 0, discarded: 0 }, notes: [],
      drafts: [
        {
          batchId: 'run-demo-b1', bucket: 'Windows', status: 'ready', cardCount: 40,
          merge: [
            { keepId: 'm1', keepTitle: longTitle, mergeIds: ['m2'], mergeTitles: [`${longTitle}（旧）`], mergedBody: '合并正文', newTags: ['SQLite'] },
            { keepId: 'm3', keepTitle: 'node:sqlite 读纳秒列报错', mergeIds: ['m4'], mergeTitles: ['SQLite 时间戳越界'], mergedBody: '合并正文', newTags: [] },
          ],
          toProject: [{ id: 'm5', title: longTitle, projectId: 'p1', projectName: LONG_CN, decision: '现象 → 根因 → 解决' }],
          delete: [{ id: 'm6', title: longTitle }, { id: 'm7', title: '重复的 Windows 经验' }],
          conflicts: [{ id: 'ghost', from: 'delete', reason: 'id-not-in-batch' }],
        },
        {
          batchId: 'run-demo-b2', bucket: '其他', status: 'applied', cardCount: 2,
          merge: [], toProject: [], delete: [{ id: 'm8', title: '已应用的删除卡' }], conflicts: [],
        },
      ],
    };
  }

  function convTitle(i) {
    if (i === 1) return `🧠 ${LONG_CN} —— 会话标题也要测试超长中文和 emoji 的排版`;
    if (i === 2) return LONG_EN;
    if (i === 3) return LONG_URL;
    if (i === 4) return '🌏 一次关于跨时区协作、异步沟通、文档同步与浏览器插件配对流程的超长中英混排会话标题 English words inside';
    return `${CN[i % CN.length]}会话 ${i}：${'多来源备份与全文检索'.repeat(i % 3 + 1)}`;
  }
  function buildConversations() {
    const rows = [];
    if (scenario === 'empty') return rows;
    for (let i = 1; i <= 60; i++) {
      const source = SOURCE_IDS[(i - 1) % SOURCE_IDS.length];
      const projectId = i <= 6 ? `p${i}` : i % 7 === 0 ? `p${(i % 20) + 1}` : i % 4 === 0 ? 'p109' : null;
      const summary = i <= 6 ? `定位到插件桥在 413 后未关闭连接导致下一请求被重置；已加 connection: close 并补回归测试。${LONG_EN}` : i % 3 === 0 ? '这次会话主要梳理了实现步骤与验收标准。' : '';
      const row = {
        id: `c${i}`,
        source,
        title: convTitle(i),
        summary,
        project_id: projectId,
        workspace: i % 5 === 0 ? `/Users/demo/Documents/Projects/very-long-workspace-folder-name-${i}/mem0-desktop` : i % 5 === 1 ? 'C:\\Users\\demo\\Documents\\Projects\\very-long-workspace-folder-name\\mem0-desktop' : null,
        url: /-web$/.test(source) ? `${LONG_URL}&conversation=${i}` : null,
        updated_at: now - (i - 1) * HOUR - (i % 5) * 60_000,
        message_count: 6 + (i % 25),
        ai_kind: i % 11 === 0 ? 'trivial' : i % 13 === 0 ? 'agent_task' : 'chat',
        original_title: i === 1 ? '原始首句：帮我看看这个下拉菜单为什么所有事项名称都竖着挤成一团，完全没法读。' : '',
        stripped_blocks: i % 6 === 0 ? 37 : 0,
        ingest_method: /-web$/.test(source) ? 'browser-extension' : 'local',
        created_at: now - (i + 20) * HOUR,
      };
      if (convOverrides.has(row.id)) Object.assign(row, convOverrides.get(row.id));
      rows.push(row);
    }
    return rows;
  }
  function conversation(id) {
    const row = buildConversations().find((r) => r.id === id);
    if (!row) return null;
    const msgs = [];
    const n = Math.min(row.message_count, 26);
    for (let k = 0; k < n; k++) {
      const user = k % 2 === 0;
      const long = k === 0 || k === 2;
      msgs.push({
        seq: k,
        role: user ? 'user' : 'assistant',
        content: user
          ? (long ? `${LONG_CN}\n\n顺便看一下这个链接：${LONG_URL}\n还有这个超长英文单词：${LONG_EN}` : `第 ${k + 1} 个问题：${'这段提问用来测试中文长句在气泡里的换行。'.repeat(k % 3 + 1)}`)
          : (long
            ? `## 先说结论\n\n可以做，但要注意增量游标不能回退。\n\n- 读取 \`session_catalog_entries\` 拿到会话列表\n- 按 \`orderKey\` 排序消息\n- **跳过** 子代理与 tool_result\n\n1. 先建索引\n2. 再写入 FTS\n3. 最后更新游标\n\n> 注意：不要修改原始 sqlite 文件，只读打开。\n\n\`\`\`js\nconst db = new DatabaseSync(file, { readOnly: true });\nconst rows = db.prepare('SELECT id, role, parts FROM messages WHERE session_id = ? ORDER BY orderKey').all(sid);\n\`\`\`\n\n${LONG_URL}`
            : `这是第 ${k} 条 AI 回复，用于检查正文排版。\n\n- 第一点结论\n- 第二点结论\n\n${'补充说明文字。'.repeat(6)}`),
        created_at: row.created_at + k * 60_000,
        content_type: 'text',
      });
    }
    return { ...row, messages: msgs, message_count: n, workspace: row.workspace };
  }
  function buildStats() {
    if (scenario === 'empty') {
      return { total: 0, messages: 0, today: 0, todayMessages: 0, bySource: {}, messagesBySource: {}, todayBySource: {}, mcpCallsToday: 0 };
    }
    const convs = buildConversations();
    const bySource = {};
    const messagesBySource = {};
    const todayBySource = {};
    for (const c of convs) {
      bySource[c.source] = (bySource[c.source] || 0) + 1;
      messagesBySource[c.source] = (messagesBySource[c.source] || 0) + c.message_count;
      if (c.updated_at > now - 24 * HOUR) todayBySource[c.source] = { conversations: 1, messages: Math.min(c.message_count, 9) };
      else if (!todayBySource[c.source]) todayBySource[c.source] = { conversations: 0, messages: 0 };
    }
    return { total: convs.length, messages: Object.values(messagesBySource).reduce((a, b) => a + b, 0), today: 4, todayMessages: 37, bySource, messagesBySource, todayBySource, mcpCallsToday: 12 };
  }
  function localSources() {
    const defs = [
      ['claude-code', 'Claude Code', '/Users/demo/.claude/projects'],
      ['codex', 'Codex', '/Users/demo/.codex/sessions'],
      ['deepseek-harness', 'DeepSeek Harness', '/Users/demo/.dsh/sessions'],
      ['antigravity', 'Antigravity', '/Users/demo/.antigravity/sessions'],
      ['zcode', 'ZCode', '/Users/demo/Library/Application Support/ZCode/db'],
      ['dimcode', 'DimCode', '/Users/demo/.dimcode/v2/dimcode.sqlite'],
      ['workbuddy', 'WorkBuddy', '/Users/demo/.workbuddy/sessions'],
      ['local-notes', 'Local Notes', '/Users/demo/Documents/notes/sessions'],
    ];
    if (scenario === 'empty') return defs.map(([id, label, root], i) => ({ id, label, root, found: false, enabled: i < 4, error: null, lastScanAt: 0, lastError: null }));
    return defs.map(([id, label, root], i) => ({
      id, label, root, found: i !== 7, enabled: i !== 2,
      error: i === 3 ? '读取失败：EACCES permission denied' : null,
      lastScanAt: now - i * 1000,
    }));
  }
  function webSources() {
    return ['chatgpt', 'claude', 'gemini', 'deepseek', 'doubao', 'yuanbao', 'kimi', 'qianwen', 'google-ai-mode', 'grok', 'hark', 'perplexity']
      .map((p, i) => ({ id: `${p}-web`, platform: p, enabled: i % 6 !== 4 }));
  }
  function buildState() {
    const st = buildStats();
    const projects = scenario === 'empty' ? [] : buildProjects();
    const memories = scenario === 'empty' ? [] : buildMemories();
    const empty = scenario === 'empty';
    return {
      version: '0.6.2',
      dataDir: '/Users/demo/Library/Application Support/mem0/data-with-a-very-long-folder-name',
      stats: st,
      localSources: localSources(),
      webSources: webSources(),
      services: {
        mcp: empty ? { ok: false, starting: false, url: null, error: '端口被占用：127.0.0.1:3790' } : { ok: true, starting: false, url: 'http://127.0.0.1:3790/mcp?token=abcdefghijklmnopqrstuvwxyz0123456789', error: null },
        bridge: empty ? { ok: false, starting: false, url: null, error: null } : { ok: true, starting: false, url: 'ws://127.0.0.1:3791/browser/v1', error: null },
      },
      bridge: empty ? { connected: 0, paired: 0 } : { connected: 1, paired: 2 },
      clients: empty ? [] : [
        { id: 'claude-code', label: 'Claude Code', status: 'connected', file: '/Users/demo/.claude/settings.json', note: '' },
        { id: 'codex', label: 'Codex', status: 'stale', file: '/Users/demo/.codex/config.toml', note: '配置中的 mcp 地址与当前服务不同，点「更新配置」自动改写。' },
        { id: 'workbuddy', label: 'WorkBuddy', status: 'not_connected', file: '/Users/demo/Library/Application Support/WorkBuddy/mcp.json', note: '' },
        { id: 'cherry', label: 'Cherry Studio（未安装）', status: 'not_installed', file: '/Applications/Cherry Studio.app/Contents/Resources/mcp.json', note: '' },
      ],
      manualConfig: JSON.stringify({ mcpServers: { mem0: { command: 'npx', args: ['-y', 'mcp-remote', 'http://127.0.0.1:3790/mcp?token=abcdefghijklmnopqrstuvwxyz'] } } }, null, 2),
      mcpCallsToday: empty ? 0 : 12,
      projects,
      memories,
      memoryGroups: groups,
      ai: empty
        ? { enabled: false, statusOk: false, statusText: '未开启', provider: 'deepseek', baseUrl: '', apiMode: 'chat_completions', model: '', reasoningEffort: '', hasKey: false, keyHint: '', unorganizedCount: 0, organizing: false }
        : {
          enabled: true, statusOk: true, statusText: '已开启', provider: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1/chat/completions', apiMode: 'chat_completions',
          model: 'deepseek-chat', reasoningEffort: '', hasKey: true, keyHint: 'sk-…9f2a', unorganizedCount: 87, organizing: false,
        },
      autoLaunch: { supported: true, enabled: true },
      skipAgentLogs: true,
    };
  }
  function emit(ch) { (subs[ch] || []).forEach((fn) => { try { fn(buildState()); } catch { /* ignore */ } }); }
  function emitRaw(ch, payload) { (subs[ch] || []).forEach((fn) => { try { fn(payload); } catch { /* ignore */ } }); }
  const models = [];
  const modelDefs = [
    ['deepseek-chat', ['low', 'medium', 'high']],
    ['deepseek-reasoner', []],
    ['gpt-4o-mini', []],
    ['gpt-5.2', ['none', 'low', 'medium', 'high', 'xhigh']],
    ['o3-mini', ['low', 'medium', 'high']],
    ['grok-3-mini', []],
    ['qwen2.5:7b', []],
    ['gemini-2.5-flash', ['low', 'high']],
  ];
  for (let i = 0; i < 42; i++) {
    const base = modelDefs[i % modelDefs.length];
    const id = i < modelDefs.length ? base[0] : `${base[0]}-${LONG_EN.slice(0, 46)}-version-${i}`;
    models.push({ id, endpointTypes: i % 9 === 0 ? ['openai-response'] : ['openai'], efforts: base[1], raw: { id, object: 'model' } });
  }
  const memory = () => scenario === 'empty' ? [] : buildMemories();
  const mem0 = {
    state: async () => buildState(),
    list: async (o = {}) => {
      let rows = buildConversations();
      if (o.sources && o.sources.length) rows = rows.filter((r) => o.sources.includes(r.source));
      if (o.projectId) rows = rows.filter((r) => r.project_id === o.projectId);
      if (o.aiKind === 'visible') rows = rows.filter((r) => r.ai_kind !== 'trivial' && r.ai_kind !== 'agent_task');
      else if (o.aiKind === 'with-trivial') rows = rows.filter((r) => r.ai_kind !== 'agent_task');
      return rows.slice(0, o.limit || 300);
    },
    search: async (q) => {
      const rows = buildConversations().filter((r) => String(r.title).includes(q) || String(r.summary).includes(q)).slice(0, 50);
      return rows.map((r) => ({ conversationId: r.id, source: r.source, title: r.title, updatedAt: r.updated_at, hits: [{ snippet: `${q} 命中片段：${r.summary || r.title}` }] }));
    },
    read: async (id, o = {}) => {
      const c = conversation(id);
      if (!c) return null;
      if (o.fromSeq !== undefined) return { ...c, messages: c.messages.filter((m) => m.seq >= o.fromSeq).slice(0, o.limit || 200) };
      if (o.tail) return { ...c, messages: c.messages.slice(-o.tail) };
      return c;
    },
    updateConvMeta: async (id, patch) => {
      const prev = convOverrides.get(id) || {};
      const next = { ...prev };
      if (patch && patch.projectId !== undefined) next.project_id = patch.projectId;
      if (patch && patch.title !== undefined) next.title = patch.title;
      if (patch && patch.summary !== undefined) next.summary = patch.summary;
      convOverrides.set(id, next);
      return { state: buildState() };
    },
    saveProject: async (p = {}) => {
      const projects = buildProjects();
      let project;
      if (p.id) { overrides.projects.set(p.id, p); project = { ...projects.find((x) => x.id === p.id), ...p }; }
      else {
        const id = `p-new-${Date.now()}`;
        project = { ...p, id, updatedAt: Date.now(), createdAt: Date.now(), archived: false };
        overrides.projects.set(id, project);
      }
      return { project, state: buildState() };
    },
    deleteProject: async () => ({ state: buildState() }),
    saveMemory: async (m = {}) => {
      overrides.deletedMemories.delete(m.id);
      return { id: m.id || `m-new-${Date.now()}`, state: buildState() };
    },
    moveMemory: async () => ({ state: buildState() }),
    deleteMemory: async (id) => {
      const snap = buildMemories().find((m) => m.id === id) || { id };
      overrides.deletedMemories.add(id);
      return { memory: snap, state: buildState() };
    },
    batchImportMemories: async () => ({ importedMemories: 3, importedProjects: 0, state: buildState() }),
    splitImportText: async () => ([
      { title: '回复风格', body: '先给结论，再给理由；代码改动附上验证命令。', target: '协作与沟通准则' },
      { title: LONG_CN, body: `从一段超长中文里拆出来的卡片，标题不要竖排。\n\n${LONG_URL}`, target: '踩坑与经验库' },
      { title: '排障习惯', body: '先复现再修，修完补一条回归测试。', target: '踩坑与经验库' },
    ]),
    saveAiConfig: async (cfg) => { emit('changed'); return buildState(); },
    testAiConfig: async () => ({ ok: true, latencyMs: 186, error: '', state: buildState() }),
    fetchAiModels: async (cfg = {}) => ({ ok: true, models, count: models.length, apiMode: cfg.apiMode || 'chat_completions', baseUrl: cfg.baseUrl || 'https://api.deepseek.com/v1', modelsUrl: `${(cfg.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '')}/models` }),
    resolveAiModelEfforts: async (cfg, modelId) => {
      const hit = models.find((m) => m.id === modelId);
      return { ok: true, modelId, efforts: hit ? hit.efforts : null, error: '' };
    },
    organizeOld: async () => ({ organized: 5, remaining: 82, state: buildState() }),
    // T9a：执行记录开关 / 清理预览 / 已跳过列表（假数据只用于排版检查）
    setSkipAgentLogs: async () => buildState(),
    conversationKindCounts: async (o = {}) => {
      let rows = buildConversations();
      if (o.sources && o.sources.length) rows = rows.filter((r) => o.sources.includes(r.source));
      return {
        trivial: rows.filter((r) => r.ai_kind === 'trivial').length,
        agentTask: rows.filter((r) => r.ai_kind === 'agent_task').length,
      };
    },
    previewAgentTaskCleanup: async () => buildConversations().filter((r) => r.ai_kind === 'agent_task').map((r) => ({
      id: r.id, source: r.source, title: r.title, firstLine: '这是一段很长的执行记录首句，用来检查清理预览里的省略号排版是否正常，不应撑破弹窗宽度。'.repeat(2),
      messageCount: r.message_count, projectId: r.project_id || null, updatedAt: r.updated_at,
    })),
    cleanupAgentTasks: async (ids) => ({ deleted: (ids || []).length, backupFile: 'agent-tasks-demo.json', state: buildState() }),
    listSkippedConversations: async (opts = {}) => {
      const items = [
        { id: 'sk1', source: 'claude-code', title: '这是一个很长的自动跳过执行记录标题，用于检查省略号排版', firstLine: '首句很长很长，用于检查列表里的单行省略与布局是否被撑破。'.repeat(2), userTurns: 3, msgCount: 8, reason: 'auto_ingest', projectId: null, backupFile: '', skippedAt: now - HOUR },
        { id: 'sk2', source: 'chatgpt-web', title: '已清理的执行记录', firstLine: '另一段首句', userTurns: 2, msgCount: 4, reason: 'manual_clean', projectId: 'p1', backupFile: 'agent-tasks-demo.json', skippedAt: now - 2 * HOUR },
      ];
      const off = Number(opts.offset) || 0;
      return { items: items.slice(off, off + (opts.limit || 20)), total: items.length };
    },
    restoreSkippedConversation: async () => ({ restored: 'rescan', state: buildState() }),
    startPitfallCleanup: async () => ({ ...pitfallCleanupPreview(), state: buildState() }),
    pausePitfallCleanup: async () => ({ ...pitfallCleanupPreview({ status: 'paused' }), state: buildState() }),
    resumePitfallCleanup: async () => ({ ...pitfallCleanupPreview({ status: 'running' }), state: buildState() }),
    pitfallCleanupState: async () => pitfallCleanupPreview(),
    applyPitfallCleanupBatch: async () => ({ ok: true, preview: pitfallCleanupPreview(), state: buildState() }),
    discardPitfallCleanupBatch: async () => ({ ok: true, preview: pitfallCleanupPreview(), state: buildState() }),
    applyAllPitfallCleanup: async () => ({ ok: true, applied: 2, preview: pitfallCleanupPreview({ status: 'done', counts: { ready: 0, applied: 2, discarded: 0 } }), state: buildState() }),
    listPitfallBackups: async () => [],
    restorePitfallBackup: async () => ({ ok: false, canceled: true }),
    exportMemoryPack: async () => ({ ok: true, canceled: true }),
    importMemoryPack: async () => ({ ok: true, canceled: true, state: buildState() }),
    remove: async () => false,
    setSource: async () => buildState(),
    rescan: async () => buildState(),
    connectClient: async () => buildState(),
    disconnectClient: async () => buildState(),
    pairCode: async () => ({ code: '482913', expiresAt: Date.now() + 300_000 }),
    revokeExtensions: async () => buildState(),
    setTheme: async () => true,
    copy: async () => true,
    openDataDir: () => true,
    openUrl: () => true,
    changeDataDir: async () => null,
    reportNav: () => true,
    getAutoLaunch: async () => buildState().autoLaunch,
    setAutoLaunch: async (enabled) => ({ ok: true, supported: true, enabled: !!enabled }),
    onChanged: (fn) => { (subs.changed ||= []).push(fn); return () => { subs.changed = (subs.changed || []).filter((f) => f !== fn); }; },
    onNavigate: (fn) => { (subs.navigate ||= []).push(fn); return () => { subs.navigate = (subs.navigate || []).filter((f) => f !== fn); }; },
    onMcpCalls: (fn) => { (subs['mcp-calls'] ||= []).push(fn); return () => { subs['mcp-calls'] = (subs['mcp-calls'] || []).filter((f) => f !== fn); }; },
  };
  const trayState = () => {
    const c = scenario === 'empty' ? [] : buildConversations().slice(0, 6);
    return {
      todayMessages: scenario === 'empty' ? 0 : 39,
      mcpCallsToday: scenario === 'empty' ? 0 : 12,
      errors: 0,
      lastSyncAt: now,
      recent: c.map((r) => ({ id: r.id, source: r.source, title: r.title, updatedAt: r.updated_at, messageCount: r.message_count, addedToday: r.id === 'c1' ? 3 : 0 })),
    };
  };
  mem0.tray = {
    state: async () => trayState(),
    rescan: async () => trayState(),
    resize: async () => true,
    hide: async () => true,
    openMain: async () => true,
    openConversation: async () => true,
    quit: async () => true,
    ready: async () => true,
    onState: (fn) => { (subs['tray-state'] ||= []).push(fn); return () => {}; },
    onPrepare: (fn) => { (subs['tray-prepare'] ||= []).push(fn); return () => {}; },
    onReset: (fn) => { (subs['tray-reset'] ||= []).push(fn); return () => {}; },
  };
  window.__mem0Mock = {
    setScenario(next) {
      scenario = next;
      emit('changed');
      emitRaw('tray-state', trayState());
    },
    emit: (ch, payload) => emitRaw(ch, payload),
    now,
  };
  window.mem0 = mem0;
}

// ======================================================================
// 2. 浏览器内排版审计
// ======================================================================
function auditInPage() {
  const issues = [];
  const seen = new Set();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const styleCache = new WeakMap();
  const cs = (el) => { if (!styleCache.has(el)) styleCache.set(el, getComputedStyle(el)); return styleCache.get(el); };
  // 只审计当前可见视图 + 顶部栏 + 可见浮层；隐藏视图里的元素 display:none，扫描它们只是白费时间
  const scopes = [...document.querySelectorAll('.view.on, header.top, .pop, .toast, .panel, .tp-confirm')];
  const scopeEls = (sel) => {
    const out = [];
    for (const scope of scopes) {
      if (scope.matches(sel)) out.push(scope);
      for (const el of scope.querySelectorAll(sel)) out.push(el);
    }
    return [...new Set(out)];
  };
  const pathOf = (el) => {
    if (!el || el.nodeType !== 1) return String(el);
    let out = el.tagName.toLowerCase();
    if (el.id) out += `#${el.id}`;
    const cls = [...el.classList].filter((c) => !c.startsWith('css-')).slice(0, 4);
    if (cls.length) out += '.' + cls.join('.');
    return out;
  };
  const txt = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const add = (type, el, msg, extra) => {
    const selector = pathOf(el);
    const key = `${type}|${selector}|${msg || ''}|${txt(el)}`;
    if (seen.has(key) || issues.length >= 120) return;
    seen.add(key);
    const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    issues.push({ type, selector, text: el ? txt(el) : '', msg: msg || '', rect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null, ...(extra || {}) });
  };
  const visible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const st = cs(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    if (Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1;
  };
  const directText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
  const cjkCount = (s) => (String(s).match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length;
  const countTracks = (v) => {
    let depth = 0;
    let n = 0;
    let tok = false;
    for (const c of String(v || '')) {
      if (c === '(') depth++;
      else if (c === ')') depth--;
      if (/\s/.test(c) && depth === 0) { if (tok) { n++; tok = false; } continue; }
      tok = true;
    }
    if (tok) n++;
    return n;
  };

  // 2.1 .mi 菜单行：运行时网格列数 vs 子元素数量；内容是否顶出按钮
  const miRows = scopeEls('.mi').filter(visible);
  for (const el of miRows) {
    const cols = countTracks(cs(el).gridTemplateColumns);
    if (el.children.length !== cols) {
      add('mi-columns', el, `子元素 ${el.children.length} 个，grid-template-columns 为 ${cols} 列`);
    }
    if (el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2) {
      add('mi-content-overflow', el, `内容 ${el.scrollWidth}×${el.scrollHeight} 超出按钮 ${el.clientWidth}×${el.clientHeight}`);
    }
    const br = el.getBoundingClientRect();
    for (const child of [...el.children]) {
      if (!visible(child) || !directText(child) && !child.querySelector('.src-name')) continue;
      const cr = child.getBoundingClientRect();
      if (cr.top < br.top - 1.5 || cr.bottom > br.bottom + 1.5) {
        add('mi-label-bleed', child, `文字块高 ${Math.round(cr.height)}px 顶出 ${Math.round(br.height)}px 高的菜单行`);
      }
    }
  }

  // 2.2 单行元素：被挤到不足 2 字宽 / 逐字竖排
  const singleSel = [
    '.mi', '.mi-main', '.tag-pill', '.mini-pill', '.state-pill', '.badge', '.meta-chip', '.chipsel', '.nav', '.tab',
    '.btn', '.head-copy-btn', '.card-act-btn', '.quiet-btn', '.topic-tag', '.mnav-txt', '.pgrp-name', '.tp-t',
    '.toast', '.toast-undo', '.qo-row', '.qo-row .t', '.search-hit-jump', '.src-jump', '.ws-copy-btn', '.ws-path .mono',
    '.proj-ws-code', '.lp-row', '.legend', '.lg', '.tp-sync', '.tp-time', '.tp-lbl', '.tp-confirm-text', '.tp-open',
    '.tp-cbtn', '.ai-url-preview', '.ai-effort-input', '.pop-inline-input button', '.settle-row-txt', '.psess-mini-title',
    '.psess-fold-summary', '.psess-fold-acts button', '.ai-effort-cur', '.ai-effort-lbl', '.ai-preset-lbl', '.ai-model-empty',
    '.mnav-btn', '.tag-custom-in', '.inbox-sel', '.import-pv-title', '.tar-name',
  ].join(',');
  const single = scopeEls(singleSel).filter(visible);
  for (const el of single) {
    const text = txt(el);
    if (!directText(el) && !el.matches('.mi')) continue;
    if (text.length < 2) continue;
    const st = cs(el);
    if (st.display === 'contents' || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.tagName === 'SELECT') continue;
    const fs = parseFloat(st.fontSize) || 13;
    const cjk = cjkCount(text);
    const asciiWords = text.replace(/[\u3400-\u9fff]/g, '');
    const r = el.getBoundingClientRect();
    // 允许「AI」「PDF」这类 2–4 个纯拉丁字母的短标签；中文/长文本才要求至少 2 字宽
    if ((cjk >= 2 || asciiWords.length >= 6) && r.width < fs * 1.55) {
      add('too-narrow', el, `宽 ${Math.round(r.width)}px < ${Math.round(fs * 1.55)}px（不足 2 字宽），文字：${text.slice(0, 30)}`);
    }
    const ws = st.whiteSpace;
    if (ws !== 'nowrap' && ws !== 'pre' && ws !== 'pre-wrap') {
      const lh = parseFloat(st.lineHeight) || fs * 1.5;
      if (r.height > lh * 2.2 && text.length >= 4) {
        add('vertical-wrap', el, `高 ${Math.round(r.height)}px ≈ ${(r.height / lh).toFixed(1)} 行，宽只有 ${Math.round(r.width)}px，疑似逐字竖排`);
      }
    }
  }

  // 2.2b 固定高度控件：文字换行 / 内容超出高度（长事项胶囊、标签、按钮等）
  const fixedSel = '.btn, .head-copy-btn, .card-act-btn, .quiet-btn, .tag-pill, .tag-pick-chip, .state-pill, .mini-pill, .meta-chip, .chipsel, .nav, .tab, .toast, .tp-row, .mnav-btn, .qo-row, .pgrp-hd, .tp-open, .tp-cbtn';
  for (const el of scopeEls(fixedSel).filter(visible)) {
    if (el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 2) {
      add('fixed-row-overflow', el, `固定高度 ${el.clientHeight}px 被内容撑到 ${el.scrollHeight}px`);
    }
  }

  // 2.2c 横向容器：子元素整体把容器撑破 / 被裁掉（例如超长事项胶囊撑出阅读轨道）
  const growSel = '.meta, .detail-head, .mem-head-left, .topic-hd-left, .topic-foot, .grow-main, .tp-main, .search-hit-top, .psess-fold-left, .edit-row2, .ai-key-row, .sum-hd, .paste-bar, .inbox-top';
  for (const el of scopeEls(growSel).filter(visible)) {
    if (el.clientWidth < 8) continue;
    const st = cs(el);
    if (['auto', 'scroll'].includes(st.overflowX)) continue;
    if (el.scrollWidth > el.clientWidth + 2 && (el.textContent || '').trim()) {
      add('container-overflow', el, `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}（${st.overflowX}），子元素被撑破`);
    }
  }

  // 2.3 文字溢出容器，但没有省略号 / 滚动
  const overflowCandidates = scopeEls('*').filter((el) => {
    if (!visible(el) || !directText(el)) return false;
    const st = cs(el);
    if (/^(inline|ruby|contents)$/.test(cs.display)) return false;
    if (el.clientWidth < 8) return false;
    if (!(el.scrollWidth > el.clientWidth + 2)) return false;
    if (['TEXTAREA', 'INPUT', 'SELECT', 'PRE', 'CODE'].includes(el.tagName)) return false;
    return true;
  });
  for (const el of overflowCandidates) {
    const st = cs(el);
    const scrollable = ['auto', 'scroll'].includes(st.overflowX);
    const ellipsis = st.textOverflow === 'ellipsis';
    let ancestorEllipsis = false;
    let p = el.parentElement;
    for (let i = 0; i < 3 && p; i++, p = p.parentElement) {
      const pcs = getComputedStyle(p);
      if (pcs.textOverflow === 'ellipsis' && pcs.overflowX !== 'visible') { ancestorEllipsis = true; break; }
    }
    if (!scrollable && !ellipsis && !ancestorEllipsis) {
      add('text-overflow', el, `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}，未设省略号/滚动`);
    }
  }

  // 2.4 同一容器内兄弟元素包围盒重叠（只查正常流式布局，绝对定位浮层除外）
  const containers = scopeEls([
    '.menu', '.topic-acts', '.meta', '.filter-row', '.rec-mode-bar', '.tabs', '.group', '.grow', '.tp-sub', '.tp-stats',
    '.topic-hd', '.topic-hd-left', '.mem-head', '.mem-head-left', '.mem-head-acts', '.edit-row2', '.ai-preset-row',
    '.tag-filter-bar', '.legend', '.sum-actions', '.detail-actions', '.top', '.top-right', '.tp-foot', '.settle-row-main',
    '.settle-row-extra', '.search-hit-top', '.ai-effort-line', '.ai-mode-pills', '.topic-foot', '.psess-fold-hd',
    '.mcp-flow', '.edit-foot', '.inbox-top', '.import-pv-top', '.ai-key-row', '.pair', '.toast', '.qo-row',
  ].join(',')).filter(visible);
  const skipContainer = (el) => el.classList.contains('av-stack');
  for (const box of containers) {
    if (skipContainer(box)) continue;
    const kids = [...box.children].filter((k) => visible(k) && !['absolute', 'fixed'].includes(String(cs(k).position).toLowerCase()) && !k.classList.contains('sr-clip'));
    for (let i = 0; i < kids.length; i++) {
      for (let j = i + 1; j < kids.length; j++) {
        const a = kids[i].getBoundingClientRect();
        const b = kids[j].getBoundingClientRect();
        const iw = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const ih = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (iw > 2 && ih > 2) {
          const area = Math.round(iw * ih);
          if (area > 4) add('sibling-overlap', box, `${pathOf(kids[i])} 与 ${pathOf(kids[j])} 重叠 ${area}px²`, { pair: [pathOf(kids[i]), pathOf(kids[j])] });
        }
      }
    }
  }

  // 2.5 弹层 / toast / 对话框超出窗口边界
  const popSel = '.pop, .toast, .tp-confirm, .qo-panel, .legend-pop';
  for (const el of scopeEls(popSel).filter(visible)) {
    const r = el.getBoundingClientRect();
    const outside = r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1;
    if (outside) {
      add('pop-outside', el, `包围盒 ${Math.round(r.left)},${Math.round(r.top)} → ${Math.round(r.right)},${Math.round(r.bottom)} 超出视口 ${vw}×${vh}`);
    }
  }

  // 2.6 归入事项菜单宽度合理：236–320px
  for (const el of scopeEls('.chip-pop').filter(visible)) {
    const r = el.getBoundingClientRect();
    if (r.width < 236 - 1 || r.width > 320 + 1) {
      add('menu-width', el, `宽 ${Math.round(r.width)}px，期望 236–320px`);
    }
  }

  return { issues, viewport: { width: vw, height: vh }, url: location.href };
}

// ======================================================================
// 3. 本地静态服务（只读 renderer 目录；CSP 不用改，window.mem0 由 addInitScript 注入）
// ======================================================================
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json',
};
function startServer() {
  const dir = path.join(ROOT, 'src/renderer');
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let rel;
      try { rel = decodeURIComponent(req.url.split(/[?#]/)[0]); } catch { res.statusCode = 400; res.end(); return; }
      const f = path.join(dir, rel === '/' ? 'index.html' : path.normalize(rel).replace(/^[/\\]+/, ''));
      if ((f !== dir && !f.startsWith(dir + path.sep)) || !fs.existsSync(f) || !fs.statSync(f).isFile()) {
        res.statusCode = 404; res.end('not found'); return;
      }
      res.setHeader('content-type', MIME[path.extname(f)] || 'application/octet-stream');
      fs.createReadStream(f).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// ======================================================================
// 4. 页面操作小工具 + 检查点
// ======================================================================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function settle(page, ms = 120) {
  await page.evaluate(() => document.fonts && document.fonts.ready);
  await page.waitForTimeout(ms);
}
async function clickText(page, selector, text) {
  const loc = page.locator(selector, { hasText: text }).first();
  await loc.click();
}
async function shot(page, name, width, theme) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${PHASE}-${name}-${width}-${theme}.png`);
  await page.screenshot({ path: file, animations: 'disabled' });
  return path.relative(REPO, file);
}
async function skipIf(page, selector, timeout = 350) {
  try { await page.waitForSelector(selector, { timeout }); return false; } catch { return true; }
}
function comboTag(width, theme) { return `${width}-${theme}`; }

/** 单个组合内按顺序走检查点；返回 [{name, screenshot, issues, skipped}] */
async function runMain(page, ctx) {
  const { width, theme } = ctx;
  const results = [];
  const record = async (name, fn) => {
    let skipped = false;
    try {
      await fn();
      await settle(page);
    } catch (e) {
      skipped = /skip/i.test(String(e && e.message));
      if (!skipped) results.push({ name, error: String(e && e.message || e).split('\n')[0] });
    }
    const screenshot = await shot(page, name, width, theme);
    const audit = await page.evaluate(auditInPage);
    for (const it of audit.issues) results.push({ name, checkpoint: name, screenshot, ...it });
    if (skipped) results.push({ name, checkpoint: name, screenshot, skipped: true });
    console.log(`  ${skipped ? '-' : '·'} ${name}${audit.issues.length ? `：${audit.issues.length} 个问题` : ''}${skipped ? '（跳过）' : ''}`);
    for (const it of audit.issues.slice(0, 4)) console.log(`      [${it.type}] ${it.selector} ${it.msg}`);
  };

  await page.goto(ctx.url, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => window.__mem0Mock.setScenario('default'));
  await settle(page, 500);

  await record('home', async () => {
    await page.waitForSelector('#timeline .row');
  });
  await record('home-legend-more', async () => {
    await page.hover('.lg-more');
    await page.waitForSelector('.legend-pop', { state: 'visible' });
  });

  await record('records-time', async () => {
    await page.click('.nav[data-view="records"]');
    await page.waitForSelector('#list .li');
    await page.locator('#list .li').first().click();
    await page.waitForSelector('#scroller .detail-head h1');
  });
  await record('records-status-bar', async () => {
    await page.waitForSelector('.list-status-bar');
  });
  // T10-3：记录页多选模式（行前复选框 / 组头全选 / 顶部工具条 / 批量删除确认框）
  await record('records-multiselect', async () => {
    await page.locator('.list-ms-bar .ms-enter').click();
    await page.waitForSelector('#list .li.ms');
    await page.locator('#list .li.ms').first().click();
    await page.waitForSelector('#list .li.ms-on');
    await page.waitForSelector('#list .grp-ms .ms-grp-ck');
    await page.waitForTimeout(80);
  });
  await record('records-multiselect-group', async () => {
    await page.locator('#list .grp-ms .ms-grp-ck').first().click();
    await page.waitForTimeout(120);
  });
  await record('records-multiselect-confirm', async () => {
    await page.locator('.list-ms-bar .ms-del').click();
    await page.waitForSelector('.modal-mask .modal');
  });
  await record('records-multiselect-cancel', async () => {
    await page.locator('.modal-mask .modal-foot .btn').first().click();
    await page.waitForSelector('.modal-mask', { state: 'detached' });
    await page.locator('.list-ms-bar .ms-cancel').click();
    await page.waitForSelector('#list .li.ms', { state: 'detached' });
  });

  await record('record-project-menu', async () => {
    await page.locator('#scroller .meta-chip').first().click();
    await page.waitForSelector('.chip-pop', { state: 'visible' });
    await page.waitForSelector('.chip-pop .mi');
  });
  await record('record-project-menu-scrolled', async () => {
    await page.evaluate(() => { const p = document.querySelector('.chip-pop'); if (p) p.scrollTop = p.scrollHeight; });
    await page.waitForTimeout(80);
  });
  await record('record-project-toast', async () => {
    await page.locator('.chip-pop .mi').first().click();
    await page.waitForSelector('.toast', { state: 'visible' });
  });
  await record('record-summary-edit', async () => {
    await page.keyboard.press('Escape');
    const btn = page.locator('#scroller .detail-actions button[title*="编辑"]').first();
    if (await btn.count()) await btn.click();
    else throw new Error('skip: 没有摘要编辑按钮');
    await page.waitForSelector('.sum-card .edit-form');
  });
  await record('record-source-filter', async () => {
    await page.click('#filter-btn');
    await page.waitForSelector('#filter-menu .mi', { state: 'visible' });
  });
  await record('record-project-mode', async () => {
    await page.keyboard.press('Escape');
    await page.click('#rec-mode-seg button[data-rmode="project"]');
    await page.waitForSelector('.pgrp-hd');
    await page.locator('.pgrp-items .li').first().click();
    await page.waitForSelector('#scroller .detail-head h1');
  });
  await record('record-search', async () => {
    await page.fill('#q', '会话');
    await page.waitForSelector('#list .grp');
  });
  await record('record-detail-ws-pop', async () => {
    await page.fill('#q', '');
    await page.waitForTimeout(250);
    await page.locator('#list .li').first().click();
    await page.waitForSelector('#scroller .ws-tip');
    await page.hover('#scroller .ws-btn');
    await page.waitForSelector('.ws-pop', { state: 'visible' });
  });
  await record('record-detail-outline', async () => {
    const has = await page.locator('.question-outline').count();
    if (!has) throw new Error('skip: 该会话不足 2 个提问，无提问目录');
    await page.locator('.question-outline .qo-ticks').hover({ force: true });
    await page.waitForSelector('.qo-panel', { state: 'visible' });
  });

  await record('memory-group', async () => {
    await page.keyboard.press('Escape');
    await page.click('.nav[data-view="memory"]');
    await page.waitForSelector('#mem-nav .mnav-btn');
    await clickText(page, '#mem-nav .mnav-btn', '踩坑与经验库');
    await page.waitForSelector('.topic-card');
  });
  await record('memory-pitfall-groups', async () => {
    await page.waitForSelector('.pitfall-group');
    await page.waitForSelector('.pitfall-group .pitfall-expand');
    await page.waitForTimeout(80);
  });
  await record('memory-pitfall-cleanup', async () => {
    await clickText(page, '#mem-track button', '整理踩坑库');
    await page.waitForSelector('.pitfall-cleanup-panel');
    await page.waitForSelector('.pitfall-batch');
    const toggle = page.locator('.pitfall-batch .pb-toggle').first();
    if (await toggle.count()) await toggle.click();
    await page.waitForTimeout(120);
  });
  await record('memory-topic-actions', async () => {
    await page.locator('.topic-card').first().hover();
    await page.waitForTimeout(80);
  });
  await record('memory-move-menu', async () => {
    await page.locator('.topic-card .card-act-btn[title="移到其它分组"]').first().click();
    await page.waitForSelector('.src-pop', { state: 'visible' });
  });
  await record('memory-source-menu', async () => {
    await page.keyboard.press('Escape');
    const jump = page.locator('.topic-card .src-jump', { hasText: '来源会话' }).first();
    if (!(await jump.count())) throw new Error('skip: 没有多来源卡片');
    await jump.scrollIntoViewIfNeeded();
    await jump.click({ force: true });
    await page.waitForSelector('.src-pop:not(.hidden)', { state: 'visible' });
  });
  await record('memory-card-editor', async () => {
    await page.keyboard.press('Escape');
    await clickText(page, '#mem-track button', '新增卡片');
    await page.waitForSelector('.prof-add-box .edit-form');
  });
  await record('memory-paste-import', async () => {
    await clickText(page, '#mem-track button', '粘贴导入');
    await page.waitForSelector('.paste-import-box');
    await clickText(page, '.paste-import-box button', '填入示例文本');
    await clickText(page, '.paste-import-box button', '拆成卡片预览');
    await page.waitForSelector('.import-pv-card');
  });
  await record('memory-project', async () => {
    await clickText(page, '.paste-import-box button', '关闭');
    await page.locator('#mem-nav .mnav-btn', { hasText: '跨端记忆同步' }).first().click();
    await page.waitForSelector('.brief-card');
    await page.waitForSelector('.psess-fold-bar');
    await page.waitForTimeout(200);
  });
  await record('memory-project-settling', async () => {
    await clickText(page, '#mem-track button', '结项');
    await page.waitForSelector('.archive-settle-box');
  });
  await record('memory-new-project', async () => {
    await page.locator('.mem-sec-add').first().click();
    await page.waitForSelector('#mem-track .brief-card .edit-form');
  });
  await record('memory-search', async () => {
    await page.fill('#mem-q', '长');
    await page.waitForSelector('.search-hit-card');
  });
  await record('memory-delete-toast', async () => {
    await page.fill('#mem-q', '');
    await clickText(page, '#mem-nav .mnav-btn', '踩坑与经验库');
    await page.waitForSelector('.topic-card');
    await page.locator('.topic-card').first().hover();
    await page.locator('.topic-card .card-act-btn[title="删除"]').first().click();
    await page.waitForSelector('.toast .toast-undo');
  });

  await record('settings-ai', async () => {
    await page.click('#btn-settings');
    await page.waitForSelector('#settings-ai .ai-cfg-box');
    await page.waitForTimeout(200);
  });
  await record('settings-agent-cleanup', async () => {
    await page.locator('#btn-cleanup-agent-tasks').scrollIntoViewIfNeeded();
    await page.locator('#btn-cleanup-agent-tasks').click();
    await page.waitForSelector('.archive-settle-box');
  });
  await record('settings-skipped-list', async () => {
    await page.locator('#skipped-records').scrollIntoViewIfNeeded();
    await page.waitForSelector('#skipped-records .skipped-row');
    await page.waitForTimeout(100);
  });
  await record('settings-model-list', async () => {
    await page.click('.ai-fetch-btn');
    await page.waitForSelector('.ai-model-pop .mi', { state: 'visible' });
  });
  await record('settings-model-list-scrolled', async () => {
    await page.evaluate(() => { const p = document.querySelector('.ai-model-pop'); if (p) p.scrollTop = p.scrollHeight; });
    await page.waitForTimeout(80);
  });
  await record('settings-effort', async () => {
    await page.keyboard.press('Escape');
    const custom = page.locator('.ai-effort-pills button', { hasText: '自定义' }).first();
    if (await custom.count()) await custom.click();
    else await page.locator('.ai-effort-line button', { hasText: '自定义档位' }).first().click();
    await page.waitForSelector('.ai-effort-input');
  });
  await record('settings-appearance', async () => {
    await page.locator('#settings-appearance').scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
  });
  await record('settings-data', async () => {
    await page.locator('#btn-datadir').scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
  });

  await record('connect-sources', async () => {
    await page.click('.nav[data-view="connect"]');
    await page.waitForSelector('#local-sources .grow');
    const fold = page.locator('#local-fold');
    if (await fold.count()) await fold.click();
    await page.waitForTimeout(100);
  });
  await record('connect-pair', async () => {
    await page.click('#btn-pair');
    await page.waitForSelector('#pair .code');
  });
  await record('connect-mcp-help', async () => {
    await page.click('.tab[data-tab="mcp"]');
    await page.waitForSelector('#clients .grow');
    await page.hover('#mcp-help');
    await page.waitForSelector('.mcp-help-head.show .mcp-help-pop', { state: 'visible' });
  });

  await record('empty-home', async () => {
    await page.evaluate(() => window.__mem0Mock.setScenario('empty'));
    await settle(page, 250);
    await page.click('.nav[data-view="home"]');
    await page.waitForSelector('#timeline .empty');
  });
  await record('empty-records', async () => {
    await page.click('.nav[data-view="records"]');
    await page.waitForSelector('#list .empty');
  });
  await record('empty-memory', async () => {
    await page.click('.nav[data-view="memory"]');
    await page.waitForSelector('#mem-track .empty');
  });

  return results;
}

async function runTray(page, ctx) {
  const { width, theme } = ctx;
  const results = [];
  const record = async (name, fn) => {
    let skipped = false;
    try { await fn(); await settle(page); } catch (e) {
      skipped = /skip/i.test(String(e && e.message));
      if (!skipped) results.push({ name, error: String(e && e.message || e).split('\n')[0] });
    }
    const screenshot = await shot(page, name, width, theme);
    const audit = await page.evaluate(auditInPage);
    for (const it of audit.issues) results.push({ name, checkpoint: name, screenshot, ...it });
    if (skipped) results.push({ name, checkpoint: name, screenshot, skipped: true });
    console.log(`  ${skipped ? '-' : '·'} ${name}${audit.issues.length ? `：${audit.issues.length} 个问题` : ''}${skipped ? '（跳过）' : ''}`);
    for (const it of audit.issues.slice(0, 4)) console.log(`      [${it.type}] ${it.selector} ${it.msg}`);
  };
  await page.goto(ctx.url, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => window.__mem0Mock.setScenario('default'));
  await settle(page, 400);
  await record('tray', async () => { await page.waitForSelector('#tp-list .tp-row'); });
  await record('tray-confirm', async () => {
    await page.click('#tp-quit');
    await page.waitForSelector('#tp-confirm', { state: 'visible' });
  });
  await record('tray-empty', async () => {
    await page.evaluate(() => window.__mem0Mock.setScenario('empty'));
    await page.click('#tp-cancel');
    await page.waitForSelector('.tp-empty');
  });
  return results;
}

// ======================================================================
// 5. 主流程
// ======================================================================
(async () => {
  const staticIssues = staticAudit();
  console.log(`\n=== 静态检查：.mi 行结构 / CSS 网格列数 ===`);
  for (const it of staticIssues) console.log(`  ✗ [${it.type}] ${it.selector} ${it.msg}`);
  if (!staticIssues.length) console.log('  ✓ 全部 .mi 生成点固定 3 个子元素，CSS 无局部改列数');

  const pw = loadPlaywright();
  const results = [];
  if (!pw) {
    console.log('\n未找到 Playwright（/workspace/tools/node_modules/playwright 或 playwright-core），跳过渲染检查。');
    console.log('提示：cd /workspace/tools && npm i playwright && npx playwright install chromium');
    const failed = staticIssues.length > 0;
    console.log(`\n静态问题 ${staticIssues.length} 个；渲染检查已跳过。`);
    process.exit(failed ? 1 : 0);
  }
  console.log(`\n使用 ${pw.from} 启动 Chromium…`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { server, port } = await startServer();
  const browser = await pw.mod.chromium.launch({ headless: true, args: ['--no-sandbox', '--force-color-profile=srgb'] });
  const allCombos = [
    { width: 1280, height: 800, theme: 'light' },
    { width: 900, height: 800, theme: 'light' },
    { width: 1280, height: 800, theme: 'dark' },
    { width: 900, height: 800, theme: 'dark' },
  ];
  const comboArg = argv.find((a) => a.startsWith('--combos='));
  const comboFilter = comboArg ? comboArg.split('=')[1].split(',') : null;
  const combos = comboFilter ? allCombos.filter((c) => comboFilter.includes(`${c.width}-${c.theme}`)) : allCombos;
  try {
    for (const combo of combos) {
      console.log(`\n=== 渲染 ${combo.width}px / ${combo.theme} ===`);
      const context = await browser.newContext({
        viewport: { width: combo.width, height: combo.height },
        colorScheme: combo.theme,
        reducedMotion: 'reduce',
        deviceScaleFactor: 1,
        locale: 'zh-CN',
      });
      await context.addInitScript(mockInstall, { now: Date.now(), scenario: 'default' });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
      page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`console: ${m.text()}`); });
      page.on('dialog', (d) => d.accept());
      const url = `http://127.0.0.1:${port}/index.html`;
      const res = await runMain(page, { ...combo, url });
      results.push(...res.map((r) => ({ ...r, width: combo.width, theme: combo.theme, page: 'index' })));
      // 页面报错也算问题，避免脚本“绿”但界面白屏
      if (pageErrors.length) {
        const uniq = [...new Set(pageErrors)].slice(0, 10);
        for (const msg of uniq) results.push({ name: 'page-error', page: 'index', width: combo.width, theme: combo.theme, type: 'page-error', selector: 'window', text: msg, msg: '页面脚本报错' });
      }
      await page.close();

      const tpage = await context.newPage();
      tpage.setDefaultTimeout(8000);
      tpage.on('dialog', (d) => d.accept());
      const trayRes = await runTray(tpage, { ...combo, url: `http://127.0.0.1:${port}/tray.html` });
      results.push(...trayRes.map((r) => ({ ...r, width: combo.width, theme: combo.theme, page: 'tray' })));
      await tpage.close();
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }

  // 汇总
  const issues = results.filter((r) => !r.error && !r.skipped && r.type);
  const errors = results.filter((r) => r.error);
  const skipped = results.filter((r) => r.skipped);
  const byType = issues.reduce((m, r) => { m[r.type] = (m[r.type] || 0) + 1; return m; }, {});
  console.log(`\n=== 问题明细（${issues.length}） ===`);
  for (const r of issues) {
    console.log(`  ✗ [${r.type}] ${r.width}px/${r.theme}/${r.page} @${r.checkpoint || r.name} ${r.selector}`);
    console.log(`      ${r.msg}${r.text ? ` | 文字：${r.text}` : ''}`);
    if (r.screenshot) console.log(`      截图：${r.screenshot}`);
  }
  if (errors.length) {
    console.log(`\n=== 脚本步骤失败（${errors.length}） ===`);
    for (const e of errors) console.log(`  ! ${e.width}px/${e.theme}/${e.page} @${e.name}: ${e.error}`);
  }
  if (skipped.length) {
    console.log(`\n=== 跳过（${skipped.length}，属可选界面） ===`);
    for (const s of skipped) console.log(`  - ${s.width}px/${s.theme}/${s.page} @${s.name}`);
  }
  console.log(`\n截图目录：${path.relative(REPO, OUT_DIR)}`);
  console.log(`静态问题：${staticIssues.length}；渲染问题：${issues.length}${errors.length ? `；步骤失败：${errors.length}` : ''}；跳过：${skipped.length}`);
  console.log(issues.length || staticIssues.length || errors.length ? 'ui-check: FAILED' : 'ui-check: PASS (0 问题)');
  process.exit(staticIssues.length || issues.length || errors.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });