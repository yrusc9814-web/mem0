'use strict';
/**
 * 独立测试（不依赖 scripts/selftest.js，不需要 Electron/GUI）。
 * 用法：node --no-warnings test/independent.js
 * 全部 fixture 写在临时目录；HOME 与所有 MEM0_* 环境变量都指向临时目录，绝不触碰真实 HOME。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

// ---------- 隔离环境（必须在 require 源码之前） ----------
const REAL_HOME = os.homedir();
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'mem0-indep-'));
const HOME = path.join(T, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const R = (n) => path.join(T, 'roots', n);
Object.assign(process.env, {
  MEM0_DATA_DIR: path.join(T, 'data'),
  MEM0_CLAUDE_ROOT: R('claude'),
  MEM0_CODEX_ROOT: R('codex'),
  MEM0_DSH_ROOT: R('dsh'),
  MEM0_ANTIGRAVITY_ROOT: R('gemini'),
  MEM0_ZCODE_ROOT: R('zcode'),
  MEM0_DIMCODE_ROOT: R('dimcode'),
  MEM0_WORKBUDDY_ROOT: R('workbuddy'),
});

const ROOT = path.resolve(__dirname, '..');
const { dataDir, sourceRoots, mcpToken } = require(path.join(ROOT, 'src/main/paths'));
const { Store, MEMORY_GROUPS, ALL_SOURCES, AI_MAX_FAILS, hash } = require(path.join(ROOT, 'src/main/db'));
const { LocalIngestor, ADAPTERS } = require(path.join(ROOT, 'src/main/ingest'));
const { startMcpServer } = require(path.join(ROOT, 'src/main/mcp'));
const { startBridge } = require(path.join(ROOT, 'src/main/bridge'));
const register = require(path.join(ROOT, 'src/main/register'));
const WebSocket = require('ws');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

// ---------- 迷你测试框架 ----------
const results = [];
async function t(section, name, fn) {
  try { await fn(); results.push({ section, name, ok: true }); }
  catch (e) { results.push({ section, name, ok: false, err: (e && e.message ? e.message : String(e)).split('\n').slice(0, 4).join(' | ') }); }
}
const j = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let clock = Date.now() - 3600_000;
/** 把文件 mtime 设为"过去且每次都不同"，绕过 2 秒写入防抖 */
function age(f) { clock += 1000; fs.utimesSync(f, clock / 1000, clock / 1000); }
function write(f, s) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); age(f); }
function append(f, s) { fs.appendFileSync(f, s); age(f); }
const ts = (i) => new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString();

/** 动态空闲端口：先 listen(0) 探一个空闲端口再释放，避免测试固定占用 3790/3791 与其它进程冲突 */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

// 任何未捕获异常/拒绝都必须非 0 退出，绝不允许无输出静默 exit 0
process.on('unhandledRejection', (e) => { console.error('FATAL unhandledRejection:', e); process.exit(2); });
process.on('uncaughtException', (e) => { console.error('FATAL uncaughtException:', e); process.exit(2); });
// 事件循环在测试跑完前耗尽（例如只剩 unref 定时器、某个 Promise 未被 await）时，也必须非 0 退出
let finished = false;
process.on('beforeExit', () => {
  if (finished) return;
  console.error('FATAL: 测试尚未跑完事件循环就耗尽了（可能有未 await 的 Promise 或仅剩 unref 定时器），拒绝静默 exit 0');
  process.exit(1);
});

let storeN = 0;
function freshStore() { const d = path.join(T, `db${storeN++}`); fs.mkdirSync(d); return Store.open(d); }
function convs(store, source) { return store.listConversations({ sources: [source], limit: 500 }); }
function msgs(store, id) { return store.getConversation(id, { limit: 2000 }).messages; }

(async () => {
  // =====================================================================
  // 0. 环境覆盖
  // =====================================================================
  await t('0 env', 'paths.js 尊重全部 MEM0_* 覆盖，且未指向真实 HOME', () => {
    const r = sourceRoots();
    assert.equal(r['claude-code'], R('claude'));
    assert.equal(r.codex, R('codex'));
    assert.equal(r['deepseek-harness'], R('dsh'));
    assert.equal(r.antigravity, R('gemini'));
    assert.equal(r.zcode, R('zcode'));
    assert.equal(r.dimcode, R('dimcode'));
    assert.equal(r.workbuddy, R('workbuddy'));
    assert.equal(path.resolve(dataDir()), path.resolve(path.join(T, 'data')));
    // Windows 的 os.tmpdir() 位于 %USERPROFILE% 下，天然以 REAL_HOME 开头，因此只校验不指向真实 .mem0
    const realMem0 = path.resolve(path.join(REAL_HOME, '.mem0'));
    const dd = path.resolve(dataDir());
    assert.ok(dd !== realMem0 && !dd.startsWith(realMem0 + path.sep), 'dataDir 不得指向真实 .mem0');
    assert.equal(os.homedir(), HOME);
  });

  const roots = sourceRoots();

  // =====================================================================
  // 1. 本机来源解析器
  // =====================================================================
  // ---------- Claude Code ----------
  {
    const store = freshStore();
    const ing = new LocalIngestor(store, roots);
    const dir = path.join(roots['claude-code'], '-home-me-proj');
    const huge = 'H'.repeat(5 * 1024 * 1024) + '尾巴';
    const ev = (type, content, extra = {}) => j({ type, sessionId: 'cc-1', cwd: '/home/me/proj', timestamp: extra.ts || ts(1), message: { role: type, content }, ...extra });
    write(path.join(dir, 'empty.jsonl'), '');
    write(path.join(dir, 'garbage.jsonl'), '{bad\n\u0000\u0001\nnot json at all\n[1,2]\nnull\n42\n');
    write(path.join(dir, 'cc-1.jsonl'), [
      j({ type: 'summary', summary: '摘要标题' }),
      ev('user', '你好 👋🏽 emoji 测试 مرحبا 𠜎𠜱'),
      ev('assistant', [{ type: 'text', text: '第一块' }, { type: 'thinking', thinking: 'secret' }]),
      ev('assistant', [{ type: 'text', text: '第二块' }, { type: 'tool_use', name: 'Bash', input: { cmd: 'ls' } }]),
      ev('user', [{ type: 'tool_result', content: 'X'.repeat(10000) }]),
      j({ type: 'user', isSidechain: true, message: { role: 'user', content: '子任务' } }),
      j({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta' } }),
      j({ type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' } }),
      j({ type: 'user' }), // 缺 message
      j({ type: 'user', message: {} }), // 缺 content
      j({ type: 'assistant', message: { role: 'assistant', content: 123 } }),
      ev('user', huge),
    ].join('\n') + '\n');
    // 无 sessionId/timestamp 的会话，回退到文件名
    write(path.join(dir, 'no-sid.jsonl'), j({ type: 'user', message: { role: 'user', content: '没有 sessionId' } }) + '\n');
    // 文件里有一行合法 JSON 的 null，不应让整个文件作废
    write(path.join(dir, 'nullline.jsonl'), 'null\n' + j({ type: 'user', sessionId: 'nl', message: { role: 'user', content: 'null 行之后的消息' } }) + '\n');
    const ccErrs = []; ing.on('error', (e) => ccErrs.push(e));

    await t('1 claude-code', '首次扫描：空文件/坏文件不产生会话，坏行跳过', async () => {
      await ing.scanOnce();
      const cs = convs(store, 'claude-code');
      assert.equal(cs.length, 3, `got ${cs.length}`);
    });
    await t('1 claude-code', 'JSON 行为 null 不会导致读文件抛错（claude-code.js:56）', () => {
      assert.deepEqual(ccErrs.map((e) => path.basename(e.file) + ': ' + e.message), []);
      assert.ok(store.db.prepare("SELECT 1 FROM conversations WHERE external_id='nl'").get());
    });
    const cc = convs(store, 'claude-code').find((c) => c.title === '摘要标题');
    await t('1 claude-code', '解析：标题/工作区/过滤 sidechain、meta、命令包装/assistant 分块合并', () => {
      assert.ok(cc, 'conv with summary title');
      const full = store.getConversation(cc.id);
      assert.equal(full.workspace, '/home/me/proj');
      const m = msgs(store, cc.id);
      assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'user']);
      assert.equal(m[1].content, '第一块\n第二块');
      assert.ok(!m.some((x) => /子任务|meta|command-name|secret|\[调用工具|\[工具结果\]/.test(x.content)));
    });
    await t('1 claude-code', 'unicode/emoji 原样保存并可搜索', () => {
      const m = msgs(store, cc.id);
      assert.equal(m[0].content, '你好 👋🏽 emoji 测试 مرحبا 𠜎𠜱');
      assert.equal(store.search('مرحبا').length, 1);
      assert.equal(store.search('𠜎𠜱').length, 1); // 2 个码点 → LIKE 兜底
    });
    await t('1 claude-code', '5MB 超大消息完整保存', () => {
      const m = msgs(store, cc.id);
      assert.equal(m[2].content.length, huge.length);
      assert.equal(store.search('HHH尾巴').length, 1);
    });
    await t('1 claude-code', '缺 sessionId → 用文件名作 externalId', () => {
      const r = store.db.prepare("SELECT external_id FROM conversations WHERE source='claude-code' AND external_id='no-sid'").get();
      assert.ok(r);
    });
    await t('1 claude-code', '仅改 mtime 重扫不重复、不变化', async () => {
      const before = store.stats();
      age(path.join(dir, 'cc-1.jsonl'));
      const r = await ing.scanOnce();
      assert.equal(r.changed, 0);
      assert.deepEqual(store.stats(), before);
    });
    await t('1 claude-code', '增量追加：只新增 1 条，无重复', async () => {
      append(path.join(dir, 'cc-1.jsonl'), ev('assistant', '新的回复') + '\n');
      await ing.scanOnce();
      const m = msgs(store, cc.id);
      assert.equal(m.length, 4);
      assert.equal(m[3].content, '新的回复');
    });
    await t('1 claude-code', '写入中半行：先跳过，补全后正确入库且不重复', async () => {
      const f = path.join(dir, 'cc-1.jsonl');
      const line = ev('user', '半行写入的消息');
      append(f, line.slice(0, 20));
      await ing.scanOnce();
      assert.equal(msgs(store, cc.id).length, 4);
      append(f, line.slice(20) + '\n');
      await ing.scanOnce();
      const m = msgs(store, cc.id);
      assert.equal(m.length, 5);
      assert.equal(m[4].content, '半行写入的消息');
      age(f); await ing.scanOnce();
      assert.equal(msgs(store, cc.id).length, 5);
    });
    await t('1 claude-code', '2 秒内有改动且已有游标 → 本轮跳过，下轮再读', async () => {
      const f = path.join(dir, 'cc-1.jsonl');
      fs.appendFileSync(f, ev('user', '刚刚写入') + '\n'); // mtime=now
      await ing.scanOnce();
      assert.equal(msgs(store, cc.id).length, 5);
      age(f); await ing.scanOnce();
      assert.equal(msgs(store, cc.id).length, 6);
    });
    await t('1 claude-code', '来源关闭后不采集', async () => {
      store.setSourceEnabled('claude-code', false);
      write(path.join(dir, 'off.jsonl'), ev('user', '关闭时写入', { sessionId: 'off' }) + '\n');
      await ing.scanOnce();
      assert.ok(!convs(store, 'claude-code').some((c) => c.title === '关闭时写入'));
      store.setSourceEnabled('claude-code', true);
    });
    store.close();
  }

  // ---------- Claude Code：只保留用户和 AI 正文（0.5.5 F1） ----------
  {
    const dir = path.join(T, 'claude-text-only');
    const f = path.join(dir, 'text-only.jsonl');
    const line = (ev) => j({ sessionId: 'cc-text', cwd: '/w/cc', timestamp: ts(1), ...ev });
    const msg = (type, content, extra = {}) => line({ type, message: { role: type, content }, ...extra });
    const rows = [
      line({ type: 'summary', summary: '正文过滤标题' }),
      // 正常用户正文
      msg('user', '你好，帮我看看这个 bug'),
      // 工具调用块丢弃，文本保留
      msg('assistant', [{ type: 'text', text: '我先看看。' }, { type: 'tool_use', name: 'Bash', input: { cmd: 'ls' } }]),
      // 只含 tool_result 的 user 事件整条丢弃
      msg('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'X'.repeat(1000) }]),
      // 工具块拆开的多条 assistant 文本仍合并为一条
      msg('assistant', [{ type: 'text', text: '找到了原因。' }, { type: 'tool_use', name: 'Read', input: { file: 'a.js' } }]),
      msg('user', [{ type: 'tool_result', tool_use_id: 't2', content: '文件内容' }]),
      msg('assistant', [{ type: 'text', text: '原因是缓存没清。' }]),
      // 带 tool_result 但仍有正文的 user 事件：保留正文
      msg('user', [{ type: 'tool_result', content: '输出' }, { type: 'text', text: '谢谢' }]),
      // 中断提示
      msg('user', '[Request interrupted by user]'),
      msg('user', '[Request interrupted by user for tool use]'),
      // 压缩上下文续接摘要
      msg('user', 'This session is being continued from a previous conversation that ran out of context. 摘要内容'),
      msg('user', 'This session is being continued from a previous conversation', { isCompactSummary: true }),
      // 正文夹带多段、跨行 system-reminder：整段删除，其余保留
      msg('user', '继续干活<system-reminder>\n多行注入\n第二行\n</system-reminder>中间<system-reminder>再一段</system-reminder>收尾'),
      // 只剩 system-reminder → 整条丢弃
      msg('user', '<system-reminder>只有注入</system-reminder>'),
      // 各类注入标签开头 → 整条丢弃
      ...['command-name', 'command-message', 'command-args', 'local-command-stdout', 'local-command-stderr', 'bash-input', 'bash-stdout', 'bash-stderr', 'task-notification', 'user-memory-input']
        .map((tag) => msg('user', `<${tag}>注入内容</${tag}>`)),
      // 压缩摘要事件标记
      msg('user', '压缩摘要正文', { isCompactSummary: true }),
      // 照旧跳过 meta / sidechain
      msg('user', 'meta 正文', { isMeta: true }),
      msg('user', '旁支正文', { isSidechain: true }),
      // 只有图片 → [图片]；图片 + 文字 → 只留文字
      msg('user', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } }]),
      msg('user', [{ type: 'image', source: { data: 'x' } }, { type: 'text', text: '看图' }]),
      // 只有 thinking/redacted_thinking 的 assistant 整条丢弃
      msg('assistant', [{ type: 'thinking', thinking: '思考' }, { type: 'redacted_thinking', data: 'x' }]),
      // thinking 与正文混排时只留正文
      msg('assistant', [{ type: 'redacted_thinking', data: 'x' }, { type: 'text', text: '最后回答' }, { type: 'thinking', thinking: '思考' }]),
    ];
    write(f, rows.join('\n') + '\n');

    await t('1 claude-code', 'F1 只保留正文：工具/思考/系统注入/中断/压缩摘要全部丢弃，assistant 分块仍合并', async () => {
      const r = await ADAPTERS['claude-code'].read(f);
      assert.ok(r);
      assert.equal(r.externalId, 'cc-text');
      assert.equal(r.workspace, '/w/cc');
      assert.equal(r.title, '正文过滤标题');
      assert.deepEqual(r.messages.map((m) => m.role), ['user', 'assistant', 'user', 'user', 'user', 'user', 'assistant']);
      assert.deepEqual(r.messages.map((m) => m.content), [
        '你好，帮我看看这个 bug',
        '我先看看。\n找到了原因。\n原因是缓存没清。',
        '谢谢',
        '继续干活中间收尾',
        '[图片]',
        '看图',
        '最后回答',
      ]);
    });
    await t('1 claude-code', 'F1 结果不含工具占位、system-reminder、bash 包装、中断提示', async () => {
      const r = await ADAPTERS['claude-code'].read(f);
      const all = r.messages.map((m) => m.content).join('\n');
      for (const bad of ['[调用工具', '[工具结果]', '<system-reminder', '<bash-', 'Request interrupted', 'This session is being continued', '只有注入', '注入内容', '压缩摘要正文', 'meta 正文', '旁支正文', '思考']) {
        assert.ok(!all.includes(bad), `不应包含 ${bad}`);
      }
    });
    await t('1 claude-code', 'F1 只剩注入/工具内容时 read() 返回 null（不入库）', async () => {
      const only = path.join(dir, 'only-injected.jsonl');
      write(only, [
        msg('user', [{ type: 'tool_result', content: '只有结果' }]),
        msg('user', '<system-reminder>注入</system-reminder>'),
        msg('assistant', [{ type: 'thinking', thinking: '只有思考' }]),
      ].join('\n') + '\n');
      assert.equal(await ADAPTERS['claude-code'].read(only), null);
    });
    await t('1 claude-code', 'F1 strippedBlocks 精确统计：工具/思考块 + system-reminder + 注入 + meta/sidechain/compact', async () => {
      const r = await ADAPTERS['claude-code'].read(f);
      // 5 个 tool_use/tool_result 块 + 3 个注入/中断/续接行 + 2 个 isCompactSummary
      // + 3 个 system-reminder 块 + 10 个命令包装注入 + isMeta/isSidechain 各 1 + 4 个 thinking/redacted_thinking 块
      assert.equal(r.strippedBlocks, 29);
    });
  }

  // ---------- Claude Code：已入库旧会话按新规则重读（0.5.5 F2） ----------
  {
    const store = freshStore();
    const ing = new LocalIngestor(store, roots);
    const dir = path.join(roots['claude-code'], '-home-me-f2');
    const f = path.join(dir, 'f2.jsonl');
    const ev = (type, content, extra = {}) => j({ type, sessionId: 'cc-f2', cwd: '/w/f2', timestamp: ts(1), message: { role: type, content }, ...extra });
    // 文件里是工具块；旧解析器会把它们变成「[调用工具」「[工具结果]」文本入库
    write(f, [
      ev('user', '旧问题：怎么修缓存？'),
      ev('assistant', [{ type: 'text', text: '旧回答：先看日志。' }, { type: 'tool_use', name: 'Bash', input: { cmd: 'ls' } }]),
      ev('user', [{ type: 'tool_result', content: 'total 0' }, { type: 'text', text: '日志在这里' }]),
      ev('assistant', '旧回答：清掉缓存就好。'),
    ].join('\n') + '\n');

    await t('1 claude-code F2', '迁移：旧格式入库 + 游标存在；执行迁移后 claude-code 游标被清、kv 标记写入、只执行一次', async () => {
      // 直接按旧格式写库（含工具占位），并写游标模拟已入库的旧会话
      store.upsertConversation({
        source: 'claude-code', externalId: 'cc-f2', ingestMethod: 'local',
        messages: [
          { role: 'user', content: '旧问题：怎么修缓存？' },
          { role: 'assistant', content: '旧回答：先看日志。\n[调用工具] Bash({"cmd":"ls"})' },
          { role: 'user', content: '日志在这里\n[工具结果] total 0' },
          { role: 'assistant', content: '旧回答：清掉缓存就好。' },
        ],
      });
      const id = store.db.prepare("SELECT id FROM conversations WHERE source='claude-code' AND external_id='cc-f2'").get().id;
      const sig = fs.statSync(f);
      store.setCursor(f, 'claude-code', sig.size, sig.mtimeMs);
      const before = msgs(store, id);
      assert.deepEqual(before.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
      assert.ok(before.some((m) => m.content.includes('[调用工具')), '旧格式应含工具占位');
      assert.equal(store.search('调用工具').length, 1, '旧内容应能被搜到');
      assert.ok(store.getCursor(f), '应有游标');
      assert.equal(store.getKv('claude_clean_v1'), null);
      // 其它来源的游标不受影响
      store.setCursor('/tmp/other-codex.jsonl', 'codex', 1, 1);

      // 新版启动：未标记 → 清游标并重读
      await ing.scanOnce();
      assert.equal(store.getKv('claude_clean_v1'), '1');
      const other = store.getCursor('/tmp/other-codex.jsonl');
      assert.ok(other && other.size === 1 && other.mtime_ms === 1, '其它来源游标不应被清');
      // 重读成功后游标按新文件签名写回
      const cur = store.getCursor(f);
      assert.ok(cur && cur.size === sig.size && cur.mtime_ms === Math.floor(sig.mtimeMs), '重读后应写回新游标');

      // 迁移只在未标记时执行一次：再写一个游标，第二次启动不应清掉
      const sig2 = fs.statSync(f);
      store.setCursor(f, 'claude-code', sig2.size, sig2.mtimeMs);
      const again = new LocalIngestor(store, roots);
      await again.scanOnce();
      assert.ok(store.getCursor(f), '第二次启动不应再清游标');
      assert.equal(store.getKv('claude_clean_v1'), '1');
    });

    await t('1 claude-code F2', '重读后旧工具内容被删除：只剩正文、条数正确、搜索不再命中', async () => {
      const id = store.db.prepare("SELECT id FROM conversations WHERE source='claude-code' AND external_id='cc-f2'").get().id;
      const after = msgs(store, id);
      assert.deepEqual(after.map((m) => m.content), [
        '旧问题：怎么修缓存？',
        '旧回答：先看日志。',
        '日志在这里',
        '旧回答：清掉缓存就好。',
      ]);
      assert.equal(after.length, 4);
      assert.equal(store.db.prepare('SELECT message_count FROM conversations WHERE id = ?').get(id).message_count, 4);
      assert.equal(store.search('调用工具').length, 0, '旧工具内容应搜不到');
      assert.equal(store.search('工具结果').length, 0, '旧工具结果应搜不到');
      assert.equal(store.search('缓存').length, 1, '正文仍可搜到');
      store.db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)");
    });

    await t('1 claude-code F2', '用户删除过的会话不被迁移重读复活（墓碑保持）', async () => {
      const g = path.join(dir, 'f2-deleted.jsonl');
      write(g, ev('user', '要删掉的会话', { sessionId: 'cc-f2-del' }) + '\n');
      await ing.scanOnce();
      const id = store.db.prepare("SELECT id FROM conversations WHERE source='claude-code' AND external_id='cc-f2-del'").get().id;
      store.deleteConversation(id);
      // 重置标记，模拟迁移再次发生（清游标后重读）
      store.db.prepare('DELETE FROM kv WHERE k = ?').run('claude_clean_v1');
      await new LocalIngestor(store, roots).scanOnce();
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM conversations WHERE id = ?').get(id).n, 0, '删除的会话不应复活');
      assert.ok(store.db.prepare('SELECT 1 FROM deleted_conversations WHERE id = ?').get(id), '墓碑仍在');
    });
    store.close();
  }

  // ---------- 第二批 01：文件中间坏行 → 不完整快照，绝不覆盖已有完整备份 ----------
  {
    const pd = path.join(T, 'badline-parse');
    const put = (name, s) => {
      const f = path.join(pd, name);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, s);
      return f;
    };
    const ccLine = (text) => j({ type: 'user', sessionId: 'parse-cc', message: { role: 'user', content: text } });

    await t('1 坏行', '解析器：中间坏行 complete=false 且带首处行号；末尾半行/合法噪音不算坏行（Claude/DSH）', async () => {
      const cc = ADAPTERS['claude-code'];
      const mid = put('cc-mid.jsonl', [ccLine('一'), '{"type":"user", broken', ccLine('二')].join('\n') + '\n');
      const rMid = await cc.read(mid);
      assert.equal(rMid.complete, false);
      assert.equal(rMid.badLine, 2, '应报告第一处坏行的 1 基行号');
      assert.deepEqual(rMid.messages.map((m) => m.content), ['一', '二'], '坏行本身仍按噪音跳过');

      const rTail = await cc.read(put('cc-tail.jsonl', [ccLine('一'), '{"type":"user", broken'].join('\n')));
      assert.notEqual(rTail.complete, false, '末尾没有换行的半行写入不算坏文件');
      assert.equal(rTail.badLine, undefined);
      const rTailNl = await cc.read(put('cc-tail-nl.jsonl', [ccLine('一'), '{"type":"user", broken'].join('\n') + '\n'));
      assert.notEqual(rTailNl.complete, false, '末尾带换行的半行写入不算坏文件');
      const rBlank = await cc.read(put('cc-tail-blank.jsonl', [ccLine('一'), '{"type":"user", broken', '', ''].join('\n')));
      assert.notEqual(rBlank.complete, false, '坏行之后只有空行仍视为末尾半行');

      const rNoise = await cc.read(put('cc-noise.jsonl', ['null', '42', '[1,2]', ccLine('噪音之后')].join('\n') + '\n'));
      assert.notEqual(rNoise.complete, false, '合法 JSON 的噪音不是解析失败');
      assert.equal(rNoise.badLine, undefined);

      const hdr = j({ type: 'session', id: 'parse-dsh', version: 1, createdAt: 1, cwd: '/w' });
      const um = (text) => j({ type: 'user/message', seq: 1, time: 1, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } });
      const dsh = ADAPTERS['deepseek-harness'];
      const dMid = await dsh.read(put('dsh-mid.jsonl', [hdr, um('问'), '{"type":"user/message", broken', um('追')].join('\n') + '\n'));
      assert.equal(dMid.complete, false);
      assert.equal(dMid.badLine, 3, 'DSH 行号应含首行 header');
      const dTail = await dsh.read(put('dsh-tail.jsonl', [hdr, um('问'), '{"type":"user/message", broken'].join('\n')));
      assert.notEqual(dTail.complete, false, 'DSH 末尾半行不算坏文件');
      const dNoise = await dsh.read(put('dsh-noise.jsonl', [hdr, um('问'), '42', '[1,2]', 'null'].join('\n') + '\n'));
      assert.notEqual(dNoise.complete, false, 'DSH 合法 JSON 噪音不是解析失败');
    });

    const onlyRoots = Object.fromEntries(Object.keys(ADAPTERS).map((id) => [id, path.join(T, 'nope-badline', id)]));
    const cd = path.join(T, 'badline-ingest', 'claude');
    onlyRoots['claude-code'] = cd;
    const store = freshStore();
    const ing = new LocalIngestor(store, onlyRoots);
    const f = path.join(cd, 'proj', 'badline.jsonl');
    const ev = (text, sid = 'bl-1') => j({ type: 'user', sessionId: sid, cwd: '/w/bl', timestamp: ts(1), message: { role: 'user', content: text } });
    const four = (c = 'C') => [ev('A'), ev('B'), ev(c), ev('D')].join('\n') + '\n';
    const idOf = (ext) => store.db.prepare("SELECT id FROM conversations WHERE source='claude-code' AND external_id=?").get(ext).id;
    const srcError = () => ing.getStatus().find((x) => x.id === 'claude-code').error;

    await t('1 坏行', '入库：中间坏行不覆盖已有完整备份、来源错误含文件与行号、修好后恢复更新并清错；新会话首读带坏行照常入库', async () => {
      write(f, four());
      await ing.scanOnce();
      const id = idOf('bl-1');
      assert.deepEqual(msgs(store, id).map((m) => m.content), ['A', 'B', 'C', 'D']);
      assert.equal(srcError(), null);

      // C 所在行变成坏 JSON，文件有变化 → 读取会得到 A/B/D 的残缺快照
      write(f, [ev('A'), ev('B'), '{"type":"user", broken', ev('D')].join('\n') + '\n');
      const rBad = await ing.scanOnce();
      assert.equal(rBad.changed, 0, '残缺快照不应产生任何写入');
      assert.deepEqual(msgs(store, id).map((m) => m.content), ['A', 'B', 'C', 'D'], '库里必须完整保留上次的 A/B/C/D');
      assert.match(srcError(), /badline\.jsonl/);
      assert.match(srcError(), /第 3 行/);
      assert.match(srcError(), /已保留上次的完整备份/);
      const cur = store.getCursor(f);
      assert.ok(cur && cur.size === fs.statSync(f).size && cur.mtime_ms === Math.floor(fs.statSync(f).mtimeMs), '游标照常提交，文件再变化时会重新读');

      // 文件再次变化但坏行还在：仍然不写，错误提示保持
      write(f, [ev('A'), ev('B'), '{"type":"user", broken', ev('D'), ''].join('\n'));
      await ing.scanOnce();
      assert.deepEqual(msgs(store, id).map((m) => m.content), ['A', 'B', 'C', 'D']);
      assert.match(srcError(), /第 3 行/);

      // 修好这一行：完整快照正常覆盖，错误清掉
      write(f, four('C 修好了'));
      await ing.scanOnce();
      assert.deepEqual(msgs(store, id).map((m) => m.content), ['A', 'B', 'C 修好了', 'D']);
      assert.equal(srcError(), null, '完整读取后错误应清除');

      // 新会话第一次读就有中间坏行：照常入库（有总比没有好），并提示错误
      const f2 = path.join(cd, 'proj', 'firstbad.jsonl');
      write(f2, [ev('新一', 'bl-2'), '{"type":"user", broken', ev('新二', 'bl-2')].join('\n') + '\n');
      await ing.scanOnce();
      const id2 = idOf('bl-2');
      assert.deepEqual(msgs(store, id2).map((m) => m.content), ['新一', '新二']);
      assert.match(srcError(), /firstbad\.jsonl/);
      assert.match(srcError(), /第 2 行/);

      // 另一个文件修好后，错误只剩仍损坏的那个文件
      write(f, four('C 再次更新'));
      await ing.scanOnce();
      assert.deepEqual(msgs(store, id).map((m) => m.content), ['A', 'B', 'C 再次更新', 'D']);
      assert.match(srcError(), /firstbad\.jsonl/);
      assert.ok(!/badline\.jsonl/.test(srcError()), '已修好的文件不再出现在错误里');

      write(f2, [ev('新一', 'bl-2'), ev('新二', 'bl-2'), ev('新三', 'bl-2')].join('\n') + '\n');
      await ing.scanOnce();
      assert.deepEqual(msgs(store, id2).map((m) => m.content), ['新一', '新二', '新三']);
      assert.equal(srcError(), null);
    });
    store.close();
  }

  // ---------- DSH（deepseek-harness）：0.6.1 旧游标清理 ----------
  {
    const store = freshStore();
    // 所有来源指向不存在的目录，避免真实 root 干扰；只验证游标迁移与墓碑语义
    const onlyRoots = Object.fromEntries(Object.keys(ADAPTERS).map((id) => [id, path.join(T, 'nope-dsh', id)]));
    const dshConv = () => ({
      source: 'deepseek-harness',
      externalId: 'dsh-clean-1',
      ingestMethod: 'local',
      messages: [
        { role: 'user', content: 'DSH 旧问题' },
        { role: 'assistant', content: 'DSH 旧回答' },
      ],
    });

    await t('1 dsh clean', 'migrateDshCleanV1 只执行一次、只清 DSH 游标、墓碑不复活', async () => {
      store.setCursor('/tmp/a.jsonl.zstd', 'deepseek-harness', 10, 10);
      store.setCursor('/tmp/b.jsonl', 'codex', 1, 1);
      // 先入库再删除，产生墓碑（msg_count = 2）
      const up = store.upsertConversation(dshConv());
      assert.equal(store.getConversation(up.id, { limit: 10 }).messages.length, 2);
      store.deleteConversation(up.id);
      assert.equal(store.getConversation(up.id, { limit: 1 }), null);
      assert.ok(store.db.prepare('SELECT 1 FROM deleted_conversations WHERE id = ?').get(up.id), '应有墓碑');

      await new LocalIngestor(store, onlyRoots).scanOnce();
      assert.equal(store.getKv('dsh_clean_v1'), '1');
      assert.equal(store.getCursor('/tmp/a.jsonl.zstd'), null, 'DSH 游标应被清空');
      const codex = store.getCursor('/tmp/b.jsonl');
      assert.ok(codex && codex.size === 1 && codex.mtime_ms === 1, '其它来源游标不应被清');

      // 重洗：同条数（或更少）不复活（db.upsert 的墓碑语义）
      const again = store.upsertConversation(dshConv());
      assert.equal(again.changed, false);
      assert.equal(store.getConversation(up.id, { limit: 1 }), null, '删除的会话不应复活');
      assert.equal(convs(store, 'deepseek-harness').filter((c) => c.id === up.id).length, 0, '列表也不应出现');
      assert.ok(store.db.prepare('SELECT 1 FROM deleted_conversations WHERE id = ?').get(up.id), '墓碑仍在');

      // 只执行一次：再写游标后第二次启动不应再清
      store.setCursor('/tmp/a.jsonl.zstd', 'deepseek-harness', 10, 10);
      await new LocalIngestor(store, onlyRoots).scanOnce();
      assert.ok(store.getCursor('/tmp/a.jsonl.zstd'), '第二次启动不应再清游标');
      assert.equal(store.migrateDshCleanV1(), false, '已标记后迁移应返回 false');
      assert.equal(store.getKv('dsh_clean_v1'), '1');
    });
    store.close();
  }

  // ---------- 第二批 10：DSH 清洗 V2（完整替换，删掉迁移残留的旧尾部） ----------
  {
    const dshRoot = path.join(T, 'v2-dsh');
    const onlyRoots = Object.fromEntries(Object.keys(ADAPTERS).map((id) => [id, path.join(T, 'nope-v2', id)]));
    onlyRoots['deepseek-harness'] = dshRoot;
    const hdr = (id) => j({ type: 'session', id, version: 1, createdAt: 1700000000000, cwd: '/w/v2' });
    const um = (seq, text) => j({ type: 'user/message', seq, time: 1700000000000 + seq, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } });
    const am = (seq, text) => j({ type: 'assistant/message', seq, time: 1700000000000 + seq, surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } });
    const dshConv = (ext, list) => ({ source: 'deepseek-harness', externalId: ext, ingestMethod: 'local', messages: list.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })) });
    const f = path.join(dshRoot, 'proj', 'conv1', 'session.jsonl');
    const store = freshStore();

    await t('2 DSH V2', 'V2 清游标并写标记：完整快照（3→2）删掉旧尾部且 FTS 同步，成功后清标记；V2 第二次打开不重跑', async () => {
      const up = store.upsertConversation(dshConv('dsh-v2-1', ['旧一', '旧二', '旧三']));
      const id = up.id;
      write(f, [hdr('dsh-v2-1'), um(1, '新一'), am(2, '新二')].join('\n') + '\n');
      const sig = fs.statSync(f);
      store.setCursor(f, 'deepseek-harness', sig.size, sig.mtimeMs);
      store.setKv('dsh_clean_v1', '1'); // 已执行过 V1 的库也必须跑 V2
      assert.deepEqual(msgs(store, id).map((m) => m.content), ['旧一', '旧二', '旧三']);
      assert.equal(store.search('旧三').length, 1, '迁移前旧尾部应能搜到');

      assert.equal(store.migrateDshCleanV2(), true);
      assert.equal(store.migrateDshCleanV2(), false, '同一库第二次调用应返回 false');
      assert.equal(store.getKv('dsh_clean_v2'), '1');
      assert.equal(store.getKv('dsh_replace_pending'), '1');
      assert.equal(store.getCursor(f), null, 'V2 应清掉 DSH 游标');

      await new LocalIngestor(store, onlyRoots).scanOnce();
      assert.deepEqual(msgs(store, id).map((m) => m.content), ['新一', '新二'], '完整快照应删掉多余尾部');
      assert.equal(store.db.prepare('SELECT message_count FROM conversations WHERE id = ?').get(id).message_count, 2);
      assert.equal(store.search('旧三').length, 0, '旧尾部必须从全文索引里消失');
      store.db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)");
      assert.equal(store.getKv('dsh_replace_pending'), null, '一轮全部成功后应清掉待整理标记');

      // 第二次打开：V2 不重复执行，不重新清游标/写标记
      const sig2 = fs.statSync(f);
      store.setCursor(f, 'deepseek-harness', sig2.size, sig2.mtimeMs);
      const store2 = Store.open(path.dirname(store.file));
      assert.equal(store2.migrateDshCleanV2(), false, '已执行过 V2 的库第二次打开不应重跑');
      assert.equal(store2.getKv('dsh_clean_v2'), '1');
      assert.equal(store2.getKv('dsh_replace_pending'), null);
      assert.ok(store2.getCursor(f), '第二次打开不应再清游标');
      store2.close();
    });

    await t('2 DSH V2', '标记清除后 DSH 快照变短不再删尾部（恢复原行为）', () => {
      const id = store.db.prepare("SELECT id FROM conversations WHERE source='deepseek-harness' AND external_id='dsh-v2-1'").get().id;
      store.upsertConversation(dshConv('dsh-v2-1', ['只更新正文']));
      const got = msgs(store, id);
      assert.equal(got.length, 2, '标记不存在时不应截断旧尾部');
      assert.equal(got[0].content, '只更新正文');
      assert.equal(got[1].content, '新二');
    });
    store.close();

    // 扫描中途出错：标记保留；下一轮成功后清掉
    const errRoot = path.join(T, 'v2-dsh-error');
    const errRoots = Object.fromEntries(Object.keys(ADAPTERS).map((id) => [id, path.join(T, 'nope-v2e', id)]));
    errRoots['deepseek-harness'] = errRoot;
    const fGood = path.join(errRoot, 'p', 's1', 'session.jsonl');
    const fBad = path.join(errRoot, 'p', 's2', 'session.jsonl.zstd');
    const errStore = freshStore();
    await t('2 DSH V2', '扫描中途出错：标记保留、已替换的正文保留；下一轮全部成功后标记清除', async () => {
      const id = errStore.upsertConversation(dshConv('dsh-v2-err', ['旧一', '旧二', '旧三'])).id;
      write(fGood, [hdr('dsh-v2-err'), um(1, '新一'), am(2, '新二')].join('\n') + '\n');
      const sig = fs.statSync(fGood);
      errStore.setCursor(fGood, 'deepseek-harness', sig.size, sig.mtimeMs);
      // 另一个文件是损坏的 zstd → read 抛错，这一轮不算全部成功
      fs.mkdirSync(path.dirname(fBad), { recursive: true });
      fs.writeFileSync(fBad, 'not zstd'); age(fBad);

      assert.equal(errStore.migrateDshCleanV2(), true);
      await new LocalIngestor(errStore, errRoots).scanOnce();
      assert.deepEqual(msgs(errStore, id).map((m) => m.content), ['新一', '新二'], '出错前已读到的完整快照照常替换');
      assert.equal(errStore.getKv('dsh_replace_pending'), '1', '中途出错时标记必须保留');

      // 修好坏文件后下一轮：另一个文件游标未变被跳过，坏文件成功读取 → 标记清除
      write(fBad, zlib.zstdCompressSync(Buffer.from([hdr('dsh-v2-err2'), um(1, '另外一问'), am(2, '另外一答')].join('\n') + '\n')));
      await new LocalIngestor(errStore, errRoots).scanOnce();
      assert.equal(errStore.getKv('dsh_replace_pending'), null, '下一轮全部成功后应清标记');
      assert.ok(errStore.db.prepare("SELECT 1 FROM conversations WHERE external_id='dsh-v2-err2'").get(), '修好的文件应正常入库');
    });
    errStore.close();

    // 墓碑：迁移重读不复活已删除会话
    const tombRoot = path.join(T, 'v2-dsh-tomb');
    const tombRoots = Object.fromEntries(Object.keys(ADAPTERS).map((id) => [id, path.join(T, 'nope-v2t', id)]));
    tombRoots['deepseek-harness'] = tombRoot;
    const fTomb = path.join(tombRoot, 'p', 's', 'session.jsonl');
    const tombStore = freshStore();
    await t('2 DSH V2', '墓碑会话不被 V2 重读复活，墓碑保持', async () => {
      const id = tombStore.upsertConversation(dshConv('dsh-v2-tomb', ['旧一', '旧二', '旧三'])).id;
      tombStore.deleteConversation(id);
      assert.ok(tombStore.db.prepare('SELECT 1 FROM deleted_conversations WHERE id = ?').get(id));
      write(fTomb, [hdr('dsh-v2-tomb'), um(1, '旧一'), am(2, '旧二'), um(3, '旧三')].join('\n') + '\n');
      assert.equal(tombStore.migrateDshCleanV2(), true);
      await new LocalIngestor(tombStore, tombRoots).scanOnce();
      assert.equal(tombStore.db.prepare('SELECT COUNT(*) n FROM conversations WHERE id = ?').get(id).n, 0, '删除的会话不应复活');
      assert.ok(tombStore.db.prepare('SELECT 1 FROM deleted_conversations WHERE id = ?').get(id), '墓碑仍在');
    });
    tombStore.close();
  }

  // ---------- Codex ----------
  {
    const store = freshStore();
    const ing = new LocalIngestor(store, roots);
    const sid = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001';
    const day = path.join(roots.codex, 'sessions', '2026', '11', '01');
    const f = path.join(day, `rollout-2026-11-01T00-00-00-${sid}.jsonl`);
    const ri = (role, text) => j({ timestamp: ts(2), type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
    write(f, [
      j({ timestamp: ts(1), type: 'session_meta', payload: { id: sid, cwd: '/w/site' } }),
      ri('user', '<environment_context>cwd</environment_context>'),
      ri('user', '# AGENTS.md instructions for /w'),
      ri('developer', 'dev msg'),
      j({ type: 'event_msg', payload: { type: 'user_message', message: '重复的 event_msg' } }),
      'garbage{{',
      ri('user', 'Codex 问题 🚀'),
      j({ type: 'response_item', payload: { type: 'function_call', name: 'shell' } }),
      ri('assistant', 'Codex 回答'),
      j({ type: 'response_item' }), // 缺 payload
    ].join('\n') + '\n');
    write(path.join(roots.codex, 'session_index.jsonl'), 'bad\n' + j({ id: sid, thread_name: 'Codex 标题' }) + '\n');
    write(path.join(roots.codex, 'archived_sessions', 'empty.jsonl'), '');
    // 旧格式：首行 {id, timestamp, instructions}（无 type），id 与文件名不同
    write(path.join(roots.codex, 'archived_sessions', 'rollout-old-11111111-2222-3333-4444-555555555555.jsonl'), [
      j({ id: 'legacy-header-id', timestamp: ts(0), instructions: '' }),
      j({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧格式问题' }] }),
      j({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '旧格式回答' }] }),
    ].join('\n') + '\n');
    await ing.scanOnce();
    await t('1 codex', '新格式：注入/developer/event_msg/坏行被过滤，标题来自 session_index', () => {
      const c = convs(store, 'codex').find((x) => x.title === 'Codex 标题');
      assert.ok(c);
      assert.equal(c.workspace, '/w/site');
      assert.deepEqual(msgs(store, c.id).map((m) => m.content), ['Codex 问题 🚀', 'Codex 回答']);
    });
    await t('1 codex', '旧格式：externalId 应取首行 header.id（codex.js:78）', () => {
      const r = store.db.prepare("SELECT external_id FROM conversations WHERE source='codex' AND title LIKE '旧格式%'").get();
      assert.ok(r, 'legacy conv ingested');
      assert.equal(r.external_id, 'legacy-header-id', `实际 externalId=${r.external_id}（header 分支不可达，回退到文件名 UUID）`);
    });
    await t('1 codex', '回归：旧格式 header 无 id 时回退文件名 UUID；header 之后的 message 行照常解析；重扫不重复', async () => {
      write(path.join(roots.codex, 'archived_sessions', 'rollout-old-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'), [
        j({ timestamp: ts(0), instructions: '' }),
        j({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧格式无ID问题' }] }),
        j({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好的' }] }),
      ].join('\n') + '\n');
      await ing.scanOnce();
      const r = store.db.prepare("SELECT id, external_id FROM conversations WHERE source='codex' AND title LIKE '旧格式无ID%'").get();
      assert.ok(r, 'legacy conv without header id ingested');
      assert.equal(r.external_id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
      assert.deepEqual(msgs(store, r.id).map((m) => m.content), ['旧格式无ID问题', '好的']);
      const legacy = store.db.prepare("SELECT id FROM conversations WHERE source='codex' AND external_id='legacy-header-id'").get();
      assert.deepEqual(msgs(store, legacy.id).map((m) => m.content), ['旧格式问题', '旧格式回答']);
      await ing.scanOnce();
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM conversations WHERE source='codex' AND title LIKE '旧格式%'").get().n, 2);
    });
    await t('1 codex', '增量 + 重扫不重复', async () => {
      append(f, ri('user', '第二个问题') + '\n');
      await ing.scanOnce(); age(f); await ing.scanOnce();
      const c = convs(store, 'codex').find((x) => x.title === 'Codex 标题');
      assert.equal(msgs(store, c.id).length, 3);
    });
    store.close();
  }

  // ---------- DeepSeek Harness ----------
  {
    const store = freshStore();
    const ing = new LocalIngestor(store, roots);
    const base = path.join(roots['deepseek-harness'], 'proj');
    const hdr = (id, extra = {}) => j({ type: 'session', id, version: 1, createdAt: 1700000000000, cwd: '/w/dsh', ...extra });
    const um = (seq, text, kind = 'user') => j({ type: 'user/message', seq, time: 1700000000000 + seq, surfaceOp: 'append', data: { role: 'user', source: { kind }, content: [{ type: 'text', text }] } });
    const am = (seq, text, op = 'append') => j({ type: 'assistant/message', seq, time: 1700000000000 + seq, surfaceOp: op, data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } });
    write(path.join(base, 's1', 'session.jsonl'), hdr('old-gen') + '\n' + um(1, '旧代') + '\n');
    write(path.join(base, 's1', 'session.v3.jsonl'), [hdr('dsh-1'), um(1, 'DSH 问题'), um(2, '系统注入', 'system'), am(3, '回答一'), am(4, '回答二'), am(5, '替换', { op: 'replace' }), '42', j({ type: 'session/title', data: { title: 'DSH 标题' } }), j({ type: 'user/message' })].join('\n') + '\n');
    write(path.join(base, 's2', 'session.jsonl'), '');
    write(path.join(base, 's3', 'session.jsonl'), '{"type":"sess');
    write(path.join(base, 's4', 'session.jsonl'), hdr('sub', { origin: 'subagent' }) + '\n' + um(1, '子代理') + '\n');
    write(path.join(base, 's5', 'session.jsonl'), hdr('only-assistant') + '\n' + am(1, '只有回答') + '\n');
    const hasZstd = typeof zlib.zstdCompressSync === 'function';
    if (hasZstd) {
      const p = path.join(base, 's6', 'session.v2.jsonl.zstd');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, zlib.zstdCompressSync(Buffer.from([hdr('dsh-z'), um(1, 'zstd 问题'), am(2, 'zstd 回答')].join('\n') + '\n')));
      age(p);
      const bad = path.join(base, 's7', 'session.jsonl.zstd');
      fs.mkdirSync(path.dirname(bad), { recursive: true });
      fs.writeFileSync(bad, 'not zstd'); age(bad);
    }
    const errs = [];
    ing.on('error', (e) => errs.push(e));
    await ing.scanOnce();
    await t('1 deepseek-harness', '取最高版本、过滤系统注入/replace、合并 assistant、标题', () => {
      const c = convs(store, 'deepseek-harness').find((x) => x.title === 'DSH 标题');
      assert.ok(c);
      assert.deepEqual(msgs(store, c.id).map((m) => m.content), ['DSH 问题', '回答一\n回答二']);
      assert.ok(!store.db.prepare("SELECT 1 FROM conversations WHERE external_id='old-gen'").get());
    });
    await t('1 deepseek-harness', '空/半行 header/子代理/无用户消息 → 不入库', () => {
      for (const id of ['sub', 'only-assistant']) assert.ok(!store.db.prepare('SELECT 1 FROM conversations WHERE external_id=?').get(id));
    });
    await t('1 deepseek-harness', `zstd 压缩会话可读，损坏的 zstd 只报错不崩${hasZstd ? '' : '（跳过：无 zstd）'}`, () => {
      if (!hasZstd) return;
      assert.ok(store.db.prepare("SELECT 1 FROM conversations WHERE external_id='dsh-z'").get());
      assert.ok(errs.some((e) => /s7/.test(e.file || '')));
    });
    await t('1 deepseek-harness', '增量 + 重扫不重复', async () => {
      const f = path.join(base, 's1', 'session.v3.jsonl');
      append(f, um(9, '追问') + '\n');
      await ing.scanOnce(); age(f); await ing.scanOnce();
      const c = convs(store, 'deepseek-harness').find((x) => x.title === 'DSH 标题');
      assert.equal(msgs(store, c.id).length, 3);
    });
    store.close();
  }

  // ---------- DeepSeekRuntime 多帧 Zstd 夹具（SPEC 1.1） ----------
  {
    const { pathToFileURL } = require('node:url');
    const fixtureScript = path.join(__dirname, 'fixtures', 'build-fixtures.mjs');
    const fixture = await import(pathToFileURL(fixtureScript).href);
    const built = fixture.buildFixtures(path.join(T, 'fixtures-dsh'));
    const dsh = ADAPTERS['deepseek-harness'];

    await t('1 deepseek-harness', '多帧 Zstd：4 帧拼接完整读出 3 行问答（不止第 1 帧）且 strippedBlocks > 0', async () => {
      const c = await dsh.read(built.files.dshNormalFile);
      assert.ok(c);
      assert.equal(c.externalId, 'dsh-mf-normal-01');
      assert.deepEqual(c.messages.map((m) => m.role), ['user', 'assistant', 'user']);
      assert.match(c.messages[0].content, /第一轮提问/);
      assert.match(c.messages[1].content, /第一轮回答/);
      assert.doesNotMatch(c.messages[1].content, /分析 Node zlib/); // reasoning 块被剥离
      assert.match(c.messages[2].content, /第二轮追问/);
      assert.ok(c.strippedBlocks > 0, `strippedBlocks 应大于 0，实际为 ${c.strippedBlocks}`);
    });

    await t('1 deepseek-harness', '多帧大容量 subagent：首行提前退出返回 null，无 unhandledRejection/uncaughtException', async () => {
      const errors = [];
      const onRejection = (e) => errors.push(e);
      const onException = (e) => errors.push(e);
      process.on('unhandledRejection', onRejection);
      process.on('uncaughtException', onException);
      try {
        assert.equal(await dsh.read(built.files.dshSubagentFile), null);
        await sleep(200); // 给潜在的流销毁错误留出冒泡窗口
        assert.deepEqual(errors, []);
      } finally {
        process.off('unhandledRejection', onRejection);
        process.off('uncaughtException', onException);
      }
    });

    await t('1 deepseek-harness', '普通 jsonl 读取行为不变（非 .zstd 不走多帧解压）', async () => {
      const f = path.join(T, 'dsh-plain', 'session.jsonl');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const hdr = j({ type: 'session', id: 'dsh-plain-01', version: 1, createdAt: 1700000000000, cwd: '/w/dsh' });
      const um = j({ type: 'user/message', seq: 1, time: 1700000000001, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '普通问题' }] } });
      const am = j({ type: 'assistant/message', seq: 2, time: 1700000000002, surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'text', text: '普通回答' }] } } });
      fs.writeFileSync(f, [hdr, um, am].join('\n') + '\n');
      const c = await dsh.read(f);
      assert.deepEqual(c.messages.map((m) => m.content), ['普通问题', '普通回答']);
      assert.equal(c.strippedBlocks, 0);
    });
  }

  // ---------- Antigravity ----------
  {
    const store = freshStore();
    const ing = new LocalIngestor(store, roots);
    const tr = (variant, id) => path.join(roots.antigravity, variant, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    const row = (i, source, type, content, at = ts(i)) => j({ step_index: i, source, type, created_at: at, content });
    write(tr('antigravity-ide', 'ag-1'), [
      row(3, 'MODEL', 'PLANNER_RESPONSE', '回答B'),
      row(0, 'USER_EXPLICIT', 'USER_INPUT', '<USER_REQUEST>\n  AG 问题 ✨\n</USER_REQUEST><ADDITIONAL_METADATA>大段上下文</ADDITIONAL_METADATA>'),
      row(1, 'MODEL', 'PLANNER_RESPONSE', '回答A'),
      row(2, 'SYSTEM', 'TOOL_RUN_COMMAND', 'ls'),
      'oops',
      j({ step_index: 4, type: 'USER_INPUT', content: { not: 'string' } }),
    ].join('\n') + '\n');
    write(path.join(roots.antigravity, 'antigravity-ide', 'brain', 'ag-1', 'implementation_plan.md'), 'no heading\n# AG 标题\n');
    write(tr('antigravity-cli', 'ag-2'), row(0, 'MODEL', 'PLANNER_RESPONSE', '只有模型') + '\n');
    write(tr('antigravity', 'ag-3'), '');
    write(tr('antigravity', 'ag-4'), j({ type: 'USER_INPUT', content: '缺 created_at 和 source' }) + '\n');
    await ing.scanOnce();
    await t('1 antigravity', '按时间排序、剥 USER_REQUEST、合并模型回复、标题取 md 一级标题', () => {
      const c = convs(store, 'antigravity').find((x) => x.title === 'AG 标题');
      assert.ok(c);
      assert.deepEqual(msgs(store, c.id).map((m) => m.content), ['AG 问题 ✨', '回答A\n\n回答B']);
    });
    await t('1 antigravity', '只有模型/空文件不入库；缺字段仍可入库', () => {
      const ids = store.db.prepare("SELECT external_id FROM conversations WHERE source='antigravity'").all().map((r) => r.external_id).sort();
      assert.deepEqual(ids, ['ag-1', 'ag-4']);
    });
    await t('1 antigravity', '增量 + 重扫不重复', async () => {
      append(tr('antigravity-ide', 'ag-1'), row(9, 'USER_EXPLICIT', 'USER_INPUT', '追问') + '\n');
      await ing.scanOnce(); age(tr('antigravity-ide', 'ag-1')); await ing.scanOnce();
      const c = convs(store, 'antigravity').find((x) => x.title === 'AG 标题');
      assert.equal(msgs(store, c.id).length, 3);
    });
    store.close();
  }

  // ---------- Antigravity / Codex 合成夹具（SPEC 1.2 / 1.3） ----------
  {
    const { pathToFileURL } = require('node:url');
    const fixtureScript = path.join(__dirname, 'fixtures', 'build-fixtures.mjs');
    const fixture = await import(pathToFileURL(fixtureScript).href);
    const built = fixture.buildFixtures(path.join(T, 'fixtures-g2'));

    await t('1 antigravity', 'conversation_summaries.db 显式列读取：原生 title 优先、Windows workspace 解码、不触发 ERR_OUT_OF_RANGE', async () => {
      let r;
      await assert.doesNotReject(async () => { r = await ADAPTERS.antigravity.read(built.files.agMainTranscript); });
      assert.ok(r);
      assert.equal(r.externalId, 'ag-main-0001');
      // 数据库原生标题优先于同目录 task.md 的「旧脑目录回退标题」
      assert.equal(r.title, '订单服务缓存架构重构');
      assert.equal(r.workspace, 'd:\\demo-workspace\\order-service');
      assert.deepEqual(r.messages.map((m) => m.role), ['user', 'assistant']);
      assert.match(r.messages[0].content, /Redis 缓存雪崩/);
      assert.match(r.messages[1].content, /随机抖动 TTL/);
      assert.match(r.messages[1].content, /已完成互斥锁/);
      // thinking 1 + tool_calls 1 + TOOL_RUN_COMMAND 1
      assert.equal(r.strippedBlocks, 3);
    });

    await t('1 antigravity', 'parent_conversation_id 非空 / nesting_depth > 0 的子代理会话返回 null', async () => {
      assert.equal(await ADAPTERS.antigravity.read(built.files.agSubTranscript), null);
    });

    await t('1 antigravity', '数据库不存在时静默回退旧逻辑（titleFromBrain，且不填 workspace）', async () => {
      const brain = path.join(T, 'ag-no-db', 'antigravity', 'brain', 'ag-fallback');
      const f = path.join(brain, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.copyFileSync(built.files.agMainTranscript, f);
      fs.writeFileSync(path.join(brain, 'task.md'), '# 回退标题\n');
      const r = await ADAPTERS.antigravity.read(f);
      assert.ok(r);
      assert.equal(r.title, '回退标题');
      assert.equal(r.workspace, undefined);
      assert.deepEqual(r.messages.map((m) => m.role), ['user', 'assistant']);
    });

    const codexDay = path.join(built.roots.codex, 'sessions', '2026', '11', '15');
    const codexMain = path.join(codexDay, 'rollout-2026-11-15T10-00-00-019a1111-2222-7333-8444-555555550001.jsonl');
    const codexSub = path.join(codexDay, 'rollout-2026-11-15T10-05-00-019a1111-2222-7333-8444-555555550002.jsonl');

    await t('1 codex', 'session_meta.payload.source.subagent 为对象 → 子代理会话返回 null', async () => {
      assert.equal(await ADAPTERS.codex.read(codexSub, built.roots.codex), null);
    });

    await t('1 codex', 'session_meta.payload.source.subagent 为非空字符串 → 同样返回 null', async () => {
      const dir = path.join(T, 'codex-str-sub');
      const f = path.join(dir, 'rollout-str-sub.jsonl');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(f, [
        j({ type: 'session_meta', payload: { id: 'codex-str-sub', cwd: '/w/sub', source: { subagent: 'review' } } }),
        j({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '子代理问题' }] } }),
      ].join('\n') + '\n');
      assert.equal(await ADAPTERS.codex.read(f, dir), null);
    });

    await t('1 codex', '主会话正常入库且 strippedBlocks > 0（注入 / function_call / function_call_output）', async () => {
      const r = await ADAPTERS.codex.read(codexMain, built.roots.codex);
      assert.ok(r);
      assert.equal(r.title, 'Postgres 索引在线创建检查');
      assert.deepEqual(r.messages.map((m) => m.content), [
        '大表加复合索引怎样避免锁表阻塞线上写入？',
        '使用 CREATE INDEX CONCURRENTLY，并确保该语句不在显式事务块内执行。',
      ]);
      assert.equal(r.strippedBlocks, 3);
    });
  }

  // ---------- ZCode ----------
  {
    const store = freshStore();
    const ing = new LocalIngestor(store, roots);
    const p = path.join(roots.zcode, 'cli', 'db', 'db.sqlite');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const w = new DatabaseSync(p); // 保持打开，模拟 ZCode 正在运行（WAL）
    w.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);`);
    let n = 0;
    const addMsg = (sid, role, texts, raw) => {
      const id = `m${n++}`;
      w.prepare('INSERT INTO message VALUES (?,?,?,?)').run(id, sid, 1700000000000 + n, raw ?? j({ role }));
      for (const tx of texts) w.prepare('INSERT INTO part VALUES (?,?,?,?)').run(`p${n++}`, id, sid, typeof tx === 'string' ? j({ type: 'text', text: tx }) : j(tx));
    };
    w.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('z1', null, '/w/zproj', null, 1700000000000, 1700000009000);
    w.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('z2', null, null, 'Z 第二个', 1700000000000, 1700000009000);
    w.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('zsub', 'z1', null, 'sub', 1700000000000, 1700000009000);
    addMsg('z1', 'user', ['Z 问题 🐉', { type: 'text', text: '合成', synthetic: true }]);
    addMsg('z1', 'assistant', ['Z 回答', { type: 'tool', tool: 'bash' }]);
    addMsg('z1', 'user', ['坏 data'], '{not json');
    addMsg('z1', 'system', ['系统']);
    addMsg('z2', 'user', ['Z2 问题']);
    addMsg('zsub', 'user', ['子会话']);
    await ing.scanOnce();
    await t('1 zcode', 'WAL 打开中只读读取；过滤子会话/合成/坏 JSON；标题回退目录名', () => {
      const cs = convs(store, 'zcode');
      assert.deepEqual(cs.map((c) => c.title).sort(), ['Z 第二个', 'zproj']);
      const c = cs.find((x) => x.title === 'zproj');
      assert.deepEqual(msgs(store, c.id).map((m) => m.content), ['Z 问题 🐉', 'Z 回答']);
    });
    await t('1 zcode', '增量（WAL 签名变化）+ 重扫不重复', async () => {
      addMsg('z1', 'user', ['Z 追问']);
      age(p); if (fs.existsSync(p + '-wal')) age(p + '-wal');
      await ing.scanOnce(); await ing.scanOnce();
      const c = convs(store, 'zcode').find((x) => x.title === 'zproj');
      assert.equal(msgs(store, c.id).length, 3);
      assert.equal(store.db.prepare("SELECT COUNT(*) n FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.source='zcode'").get().n, 4);
    });
    await t('1 zcode', '删除会话后，库里其它会话变化不应让已删会话复活（ingest.js:59-65 + 单库多会话）', async () => {
      const c2 = convs(store, 'zcode').find((x) => x.title === 'Z 第二个');
      store.deleteConversation(c2.id);
      addMsg('z1', 'assistant', ['只有 z1 有新消息']);
      age(p); if (fs.existsSync(p + '-wal')) age(p + '-wal');
      await ing.scanOnce();
      const back = convs(store, 'zcode').some((x) => x.title === 'Z 第二个');
      assert.ok(!back, '已删除且无新消息的 z2 被重新备份（删除确认框承诺“有新消息才会重新备份”）');
    });
    w.close();
    store.close();
  }

  // ---------- DimCode ----------
  {
    const store = freshStore();
    const ing = new LocalIngestor(store, roots);
    const p = path.join(roots.dimcode, 'v2', 'dimcode.sqlite');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const w = new DatabaseSync(p);
    w.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE sessions (sessionId TEXT PRIMARY KEY, cwd TEXT NOT NULL DEFAULT '', title TEXT, status TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
      CREATE TABLE messages (messageId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, role TEXT NOT NULL, parts TEXT NOT NULL, orderKey TEXT NOT NULL, createdAt TEXT NOT NULL);
      CREATE TABLE session_catalog_entries (sessionId TEXT PRIMARY KEY, topLevel INTEGER NOT NULL);`);
    const S = (id, title) => w.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)').run(id, '/w/dim', title, 'active', ts(0), ts(9));
    let k = 0;
    const M = (sid, role, parts, order) => w.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?)').run(`dm${k++}`, sid, role, typeof parts === 'string' ? parts : j(parts), order, 'not-a-date');
    S('d1', 'Dim 标题'); S('dsub', 'sub'); S('d2', null);
    w.prepare('INSERT INTO session_catalog_entries VALUES (?,?)').run('dsub', 0);
    M('d1', 'assistant', [{ type: 'text', text: '回答2' }], 'b2');
    M('d1', 'user', [{ type: 'text', text: 'Dim 问题 🦊' }], 'a1');
    M('d1', 'assistant', [{ type: 'reasoning', text: '思考' }, { type: 'text', text: '回答1' }], 'b1');
    M('d1', 'tool_result', [{ type: 'text', text: '工具输出' }], 'b15');
    M('d1', 'user', '{bad json', 'c1');
    M('dsub', 'user', [{ type: 'text', text: '子代理' }], 'a');
    M('d2', 'assistant', [{ type: 'text', text: '只有回答' }], 'a');
    await ing.scanOnce();
    await t('1 dimcode', 'orderKey 排序、合并 assistant（跨 tool_result）、过滤子代理/reasoning/无用户会话', () => {
      const cs = convs(store, 'dimcode');
      assert.deepEqual(cs.map((c) => c.title), ['Dim 标题']);
      const m = msgs(store, cs[0].id).map((x) => x.content);
      assert.equal(m[0], 'Dim 问题 🦊');
      assert.equal(m[1], '回答1\n回答2');
      // parts 坏 JSON 时退回原字符串 → 作为文本入库（记录行为）
      assert.equal(m[2], '{bad json');
    });
    await t('1 dimcode', '增量 + 重扫不重复', async () => {
      M('d1', 'user', [{ type: 'text', text: '追问' }], 'd1');
      age(p); if (fs.existsSync(p + '-wal')) age(p + '-wal');
      await ing.scanOnce(); await ing.scanOnce();
      assert.equal(msgs(store, convs(store, 'dimcode')[0].id).length, 4);
    });
    w.close();
    store.close();
  }

  // ---------- ZCode / DimCode：read() 逐会话产出（async generator） ----------
  {
    const dir = path.join(T, 'gen-read');
    fs.mkdirSync(dir, { recursive: true });
    const zp = path.join(dir, 'z.sqlite');
    const zw = new DatabaseSync(zp);
    zw.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);`);
    zw.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('g1', null, '/w/g1', 'G 一', 1, 100);
    zw.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('g2', null, null, 'G 二', 1, 200);
    zw.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('gsub', 'g1', null, '子', 1, 300);
    const zmsg = (id, sid, role, text) => {
      zw.prepare('INSERT INTO message VALUES (?,?,?,?)').run(id, sid, 1, j({ role }));
      zw.prepare('INSERT INTO part VALUES (?,?,?,?)').run(`p-${id}`, id, sid, j({ type: 'text', text }));
    };
    zmsg('m1', 'g1', 'user', 'G1 问题');
    zmsg('m2', 'g2', 'user', 'G2 问题');
    zmsg('m3', 'gsub', 'user', '子会话');
    zw.close();

    await t('1 zcode', 'read() 是 async generator：逐会话产出，顺序/过滤与整数组一致', async () => {
      const it = ADAPTERS.zcode.read(zp);
      assert.equal(typeof it[Symbol.asyncIterator], 'function');
      assert.equal(typeof it.then, 'undefined', 'read() 不应再返回 Promise');
      const out = [];
      for await (const c of it) out.push(c);
      assert.deepEqual(out.map((c) => c.externalId), ['g2', 'g1']);
      assert.deepEqual(out.map((c) => c.title), ['G 二', 'G 一']);
      assert.deepEqual(out[1].messages.map((m) => m.content), ['G1 问题']);
    });
    await t('1 zcode', 'read() 逐次产出：取第一条后可直接停止（不读完整库）', async () => {
      const it = ADAPTERS.zcode.read(zp);
      const a = await it.next();
      assert.equal(a.done, false);
      assert.equal(a.value.externalId, 'g2');
      assert.equal((await it.return()).done, true);
    });
    await t('1 zcode', 'read() 打开失败时迭代器 reject', async () => {
      await assert.rejects(async () => { for await (const _ of ADAPTERS.zcode.read(path.join(dir, 'nope.sqlite'))) { /* 不会执行 */ } });
    });

    const dp = path.join(dir, 'd.sqlite');
    const dw = new DatabaseSync(dp);
    dw.exec(`CREATE TABLE sessions (sessionId TEXT PRIMARY KEY, cwd TEXT NOT NULL DEFAULT '', title TEXT, status TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
      CREATE TABLE messages (messageId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, role TEXT NOT NULL, parts TEXT NOT NULL, orderKey TEXT NOT NULL, createdAt TEXT NOT NULL);
      CREATE TABLE session_catalog_entries (sessionId TEXT PRIMARY KEY, topLevel INTEGER NOT NULL);`);
    const dS = (id, title, upd) => dw.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)').run(id, '/w/d', title, 'active', ts(0), upd);
    let dk = 0;
    const dM = (sid, role, text, order) => dw.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?)').run(`gm${dk++}`, sid, role, j([{ type: 'text', text }]), order, 'not-a-date');
    dS('gd1', 'D 一', ts(1)); dS('gd2', null, ts(2)); dS('gdsub', '子', ts(3)); dS('gd3', '无用户', ts(4));
    dw.prepare('INSERT INTO session_catalog_entries VALUES (?,?)').run('gdsub', 0);
    dM('gd1', 'user', 'D1 问题', 'a');
    dM('gd2', 'user', 'D2 问题', 'a');
    dM('gdsub', 'user', '子会话', 'a');
    dM('gd3', 'assistant', '只有回答', 'a');
    dw.close();

    await t('1 dimcode', 'read() 是 async generator：逐会话产出，过滤子代理/无用户会话', async () => {
      const it = ADAPTERS.dimcode.read(dp);
      assert.equal(typeof it[Symbol.asyncIterator], 'function');
      assert.equal(typeof it.then, 'undefined', 'read() 不应再返回 Promise');
      const out = [];
      for await (const c of it) out.push(c);
      assert.deepEqual(out.map((c) => c.externalId), ['gd2', 'gd1']);
      assert.deepEqual(out.map((c) => c.title), [undefined, 'D 一']);
      assert.deepEqual(out[1].messages.map((m) => m.content), ['D1 问题']);
    });
    await t('1 dimcode', 'read() 逐次产出：取第一条后可直接停止（不读完整库）', async () => {
      const it = ADAPTERS.dimcode.read(dp);
      const a = await it.next();
      assert.equal(a.done, false);
      assert.equal(a.value.externalId, 'gd2');
      assert.equal((await it.return()).done, true);
    });
  }

  // ---------- ingest：read() 的三种返回形态（对象 / 数组 / async iterable） ----------
  {
    const real = ADAPTERS['claude-code'];
    const fakeRoot = path.join(T, 'fake-src');
    const fakeFile = path.join(fakeRoot, 'a.jsonl');
    fs.mkdirSync(fakeRoot, { recursive: true });
    fs.writeFileSync(fakeFile, 'x');
    const conv = (id) => ({ source: 'claude-code', externalId: id, ingestMethod: 'local', messages: [{ role: 'user', content: id }] });
    const makeStore = () => {
      const log = []; const cursors = [];
      return {
        log, cursors,
        isSourceEnabled: () => true,
        getCursor: () => null,
        upsertConversation: (c) => { log.push(`upsert:${c.externalId}`); return { changed: true, id: c.externalId, added: 1 }; },
        setCursor: (...a) => { log.push('cursor'); cursors.push(a); },
      };
    };
    // 其它来源指向不存在的目录，避免真实 root 干扰
    const onlyRoots = Object.fromEntries(Object.keys(ADAPTERS).map((id) => [id, path.join(T, 'nope', id)]));
    onlyRoots['claude-code'] = fakeRoot;
    const withRead = async (read, fn) => {
      ADAPTERS['claude-code'] = {
        ...real, exists: () => true, discover: async () => [fakeFile],
        signature: () => ({ size: 1, mtimeMs: Date.now() - 60_000 }), read,
      };
      try { return await fn(); } finally { ADAPTERS['claude-code'] = real; }
    };

    await t('1 ingest', 'async generator：写一条放一条（yield→upsert 交替），成功后写游标', async () => {
      const store = makeStore();
      const ing = new LocalIngestor(store, onlyRoots);
      const read = async function* () {
        for (const id of ['a', 'b', 'c']) { store.log.push(`yield:${id}`); yield conv(id); }
      };
      const r = await withRead(read, () => ing.scanOnce());
      assert.deepEqual(store.log, ['yield:a', 'upsert:a', 'yield:b', 'upsert:b', 'yield:c', 'upsert:c', 'cursor']);
      assert.equal(r.changed, 3);
      assert.equal(store.cursors.length, 1);
      assert.deepEqual(store.cursors[0].slice(0, 3), [fakeFile, 'claude-code', 1]);
    });
    await t('1 ingest', 'async generator 中途出错：已写入的保留，不写游标，报错；下一轮重读成功', async () => {
      const store = makeStore();
      const ing = new LocalIngestor(store, onlyRoots);
      const errs = []; ing.on('error', (e) => errs.push(e));
      let round = 0;
      const read = async function* () {
        store.log.push('yield:a'); yield conv('a');
        store.log.push('yield:b'); yield conv('b');
        if (round++ === 0) throw new Error('boom');
        store.log.push('yield:c'); yield conv('c');
      };
      await withRead(read, () => ing.scanOnce());
      assert.deepEqual(store.log, ['yield:a', 'upsert:a', 'yield:b', 'upsert:b']);
      assert.equal(store.cursors.length, 0);
      assert.equal(errs.length, 1);
      assert.equal(errs[0].file, fakeFile);
      assert.match(errs[0].message, /boom/);
      await withRead(read, () => ing.scanOnce());
      assert.equal(store.cursors.length, 1);
      assert.ok(store.log.includes('upsert:c'));
    });
    await t('1 ingest', '数组 / 单个对象 / null 返回照旧', async () => {
      const s1 = makeStore();
      await withRead(async () => [conv('a'), conv('b')], () => new LocalIngestor(s1, onlyRoots).scanOnce());
      assert.deepEqual(s1.log, ['upsert:a', 'upsert:b', 'cursor']);
      const s2 = makeStore();
      await withRead(async () => conv('solo'), () => new LocalIngestor(s2, onlyRoots).scanOnce());
      assert.deepEqual(s2.log, ['upsert:solo', 'cursor']);
      const s3 = makeStore();
      await withRead(async () => null, () => new LocalIngestor(s3, onlyRoots).scanOnce());
      assert.deepEqual(s3.log, ['cursor']);
    });
    await t('1 ingest', 'stop 后不再安排下一轮扫描（在途扫描结束后也停）', async () => {
      const store = makeStore();
      const ing = new LocalIngestor(store, onlyRoots, { intervalMs: 5 });
      let scans = 0;
      const origScan = ing.scanOnce.bind(ing);
      ing.scanOnce = async () => { scans++; return origScan(); };
      await withRead(async () => conv('a'), async () => {
        ing.start();
        await sleep(30);
        assert.ok(scans >= 1);
        ing.stop();
        const n = scans;
        await sleep(60);
        assert.equal(scans, n, 'stop 后不应再有新一轮');
        assert.equal(ing.timer, null);
        assert.equal(ing.stopped, true);
      });
    });
    await t('1 ingest', 'stopAndWait 等在途扫描结束后才返回', async () => {
      const store = makeStore();
      const ing = new LocalIngestor(store, onlyRoots);
      let release;
      const gate = new Promise((r) => { release = r; });
      let done = false;
      const read = async () => { await gate; done = true; return conv('slow'); };
      const p = withRead(read, async () => {
        const scanning = ing.scanOnce().then(() => 'scan');
        await sleep(10);
        assert.equal(ing.running, true);
        const stopped = ing.stopAndWait().then(() => 'stopped');
        const first = await Promise.race([stopped, sleep(30).then(() => 'timeout')]);
        assert.equal(first, 'timeout', '在途扫描未结束前 stopAndWait 不应返回');
        release();
        assert.equal(await scanning, 'scan');
        assert.equal(await stopped, 'stopped');
      });
      await p;
      assert.equal(done, true);
      // 已经停止后再调用：立即返回，不卡住
      await ing.stopAndWait();
      assert.equal(ing.stopped, true);
    });
    await t('1 ingest', 'stopAndWait：没有在途扫描时立即返回', async () => {
      const ing = new LocalIngestor(makeStore(), onlyRoots);
      assert.equal(ing.running, false);
      await ing.stopAndWait();
      assert.equal(ing.stopped, true);
    });
  }

  // ---------- WorkBuddy ----------
  {
    const store = freshStore();
    const ing = new LocalIngestor(store, roots);
    const wbErrs = []; ing.on('error', (e) => wbErrs.push(e));
    const wb = roots.workbuddy;
    const row = (sid, role, content, extra = {}) => j({ type: 'message', sessionId: sid, role, content, ...extra });
    // 字符串内容 + user_query 包装 + system-reminder + sidechain + meta + ISO/数字时间戳
    write(path.join(wb, 'p1', 'a1.jsonl'), [
      j({ type: 'ai-title', aiTitle: 'AI 标题', sessionId: 's-str' }),
      row('s-str', 'user', '<system-reminder>注入</system-reminder>', { cwd: '/w/projA', timestamp: '2026-11-01T00:00:00Z' }),
      row('s-str', 'user', '前缀 <user_query>\n  真正的问题 🦊 \n</user_query> 尾巴', { timestamp: 1762000000000 }),
      row('s-str', 'assistant', '  回答一  ', { timestamp: '1762000001000' }),
      row('s-str', 'user', '旁支', { isSidechain: true }),
      row('s-str', 'user', 'meta 消息', { isMeta: true }),
      row('s-str', 'tool', '工具'),
      j({ type: 'event', sessionId: 's-str', role: 'user', content: '非 message 行' }),
      '{broken',
      'null',
    ].join('\n') + '\n');
    // blocks 内容 + custom-title(title 字段) 优先于 ai-title
    write(path.join(wb, 'p1', 'nested', 'b1.jsonl'), [
      j({ type: 'ai-title', aiTitle: 'AI 标题', sessionId: 's-blk' }),
      j({ type: 'custom-title', title: '  自定义\n  标题  ', sessionId: 's-blk' }),
      row('s-blk', 'user', [{ type: 'input_text', text: '块问题' }, { type: 'image', url: 'x' }]),
      row('s-blk', 'assistant', [{ type: 'output_text', text: '块一' }, { type: 'reasoning', text: '思考' }, { type: 'output_text', text: '块二' }]),
    ].join('\n') + '\n');
    // 标题回退：首条用户消息（长文本截断 80）
    write(path.join(wb, 'p2', 'c1.jsonl'), row('s-first', 'user', '长'.repeat(200), { cwd: '/w/projB' }) + '\n');
    // 标题回退：cwd basename（只有 assistant）
    write(path.join(wb, 'p2', 'c2.jsonl'), row('s-cwd', 'assistant', '只有回答', { cwd: '/w/projC' }) + '\n');
    // 标题回退：文件名
    write(path.join(wb, 'p2', 'c3.jsonl'), row('s-file', 'assistant', '只有回答2') + '\n');
    // 应跳过：subagents 目录、agent- 文件、非 jsonl、sessionId 不一致、无 sessionId
    write(path.join(wb, 'p1', 'subagents', 'x.jsonl'), row('s-sub', 'user', '子代理') + '\n');
    write(path.join(wb, 'p1', 'agent-123.jsonl'), row('s-agent', 'user', '代理文件') + '\n');
    write(path.join(wb, 'p1', 'notes.json'), row('s-json', 'user', '不是 jsonl') + '\n');
    write(path.join(wb, 'p3', 'bad.jsonl'), [row('s-bad', 'user', '一'), row('s-other', 'user', '二')].join('\n') + '\n');
    write(path.join(wb, 'p3', 'nosid.jsonl'), j({ type: 'message', role: 'user', content: '没有 sessionId' }) + '\n');
    await ing.scanOnce();
    const wbAdapter = ADAPTERS.workbuddy;
    await t('1 workbuddy', 'discover：递归、排序、跳过 subagents/ 与 agent-*、只要 .jsonl', async () => {
      const files = (await wbAdapter.discover(wb)).map((f) => path.relative(wb, f));
      assert.deepEqual(files, ['p1/a1.jsonl', 'p1/nested/b1.jsonl', 'p2/c1.jsonl', 'p2/c2.jsonl', 'p2/c3.jsonl', 'p3/bad.jsonl', 'p3/nosid.jsonl'].map((p) => p.split('/').join(path.sep)));
      assert.deepEqual(await wbAdapter.discover(path.join(T, 'nope')), []);
    });
    await t('1 workbuddy', '字符串内容：user_query 取内层、丢 system-reminder、跳过 sidechain/meta/非 message、时间戳转毫秒', async () => {
      const r = await wbAdapter.read(path.join(wb, 'p1', 'a1.jsonl'));
      assert.equal(r.source, 'workbuddy'); assert.equal(r.externalId, 's-str'); assert.equal(r.ingestMethod, 'local');
      assert.equal(r.workspace, '/w/projA');
      assert.equal(r.title, 'AI 标题');
      assert.deepEqual(r.messages.map((m) => [m.role, m.content]), [['user', '真正的问题 🦊'], ['assistant', '回答一']]);
      assert.equal(r.messages[0].createdAt, 1762000000000);
      assert.equal(r.messages[1].createdAt, 1762000001000);
    });
    await t('1 workbuddy', 'ISO 时间戳 → 毫秒', async () => {
      const f = path.join(T, 'wb-iso.jsonl');
      fs.writeFileSync(f, row('s-iso', 'user', 'iso', { timestamp: '2026-11-01T00:00:00Z' }) + '\n');
      assert.equal((await wbAdapter.read(f)).messages[0].createdAt, Date.parse('2026-11-01T00:00:00Z'));
    });
    await t('1 workbuddy', 'blocks 内容：只取 input_text/output_text；custom-title(title) 优先于 ai-title 且压缩空白', async () => {
      const r = await wbAdapter.read(path.join(wb, 'p1', 'nested', 'b1.jsonl'));
      assert.equal(r.title, '自定义 标题');
      assert.deepEqual(r.messages.map((m) => m.content), ['块问题', '块一\n块二']);
    });
    await t('1 workbuddy', '标题回退：首条用户消息（截断 80）> cwd basename > 文件名', async () => {
      const a = await wbAdapter.read(path.join(wb, 'p2', 'c1.jsonl'));
      assert.equal(a.title.length, 80); assert.ok(a.title.startsWith('长长'));
      assert.equal((await wbAdapter.read(path.join(wb, 'p2', 'c2.jsonl'))).title, 'projC');
      assert.equal((await wbAdapter.read(path.join(wb, 'p2', 'c3.jsonl'))).title, 'c3.jsonl');
    });
    await t('1 workbuddy', 'sessionId 不一致 → 抛错（不入库）；无 sessionId → 不入库', async () => {
      await assert.rejects(() => wbAdapter.read(path.join(wb, 'p3', 'bad.jsonl')));
      assert.equal(await wbAdapter.read(path.join(wb, 'p3', 'nosid.jsonl')), null);
      assert.ok(wbErrs.some((e) => e.file && e.file.endsWith('bad.jsonl')));
    });
    await t('1 workbuddy', '扫描入库：5 个会话，子代理/agent-/坏文件不入库', () => {
      const cs = convs(store, 'workbuddy');
      assert.equal(cs.length, 5, `got ${cs.length}`);
      const titles = cs.map((c) => c.title).sort();
      assert.ok(titles.includes('AI 标题') && titles.includes('自定义 标题') && titles.includes('projC') && titles.includes('c3.jsonl'));
      assert.ok(!titles.some((x) => /子代理|代理文件/.test(x)));
    });
    await t('1 workbuddy', '增量 + 重扫不重复', async () => {
      const f = path.join(wb, 'p1', 'a1.jsonl');
      fs.appendFileSync(f, row('s-str', 'user', '追问') + '\n');
      age(f);
      await ing.scanOnce(); await ing.scanOnce();
      const c = convs(store, 'workbuddy').find((x) => x.title === 'AI 标题');
      assert.equal(msgs(store, c.id).length, 3);
      assert.equal(convs(store, 'workbuddy').length, 5);
    });
    store.close();
  }

  // ---------- 逐行流式解析：与旧的整文件 readFile + split('\n') 实现对照 ----------
  {
    const dir = path.join(T, 'stream-compare');
    const put = (name, content) => {
      const f = path.join(dir, name);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, content);
      return f;
    };
    /** 新旧结果必须完全一致（字段、值、顺序） */
    const same = (a, b) => {
      assert.deepEqual(a, b);
      assert.equal(JSON.stringify(a), JSON.stringify(b));
    };
    /** 0.6.0：deepseek-harness 返回对象新增 strippedBlocks；第二批新增 complete/badLine（仅坏行时出现），对照旧实现时剔除 */
    const withoutStripped = (r) => {
      if (!r) return r;
      const { strippedBlocks, complete, badLine, ...rest } = r;
      return rest;
    };

    // 参考实现：claude-code（整文件读取版，语义与逐行版一致）
    const oldClaude = async (file) => {
      const raw = await fs.promises.readFile(file, 'utf8');
      const messages = [];
      let sessionId = path.basename(file, '.jsonl');
      let cwd = null;
      let summary = null;
      let customTitle = null;
      let aiTitle = null;
      const textOf = (content) => {
        if (typeof content === 'string') return content;
        if (!Array.isArray(content)) return '';
        const parts = [];
        let hasImage = false;
        for (const b of content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
          else if (b.type === 'image') hasImage = true;
        }
        const text = parts.join('\n').trim();
        return text || (hasImage ? '[图片]' : '');
      };
      const INJECTED = /^<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr|task-notification|user-memory-input)>/;
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (!ev || typeof ev !== 'object') continue;
        if (ev.type === 'summary' && typeof ev.summary === 'string') { summary = ev.summary; continue; }
        if (ev.type === 'custom-title' && typeof ev.customTitle === 'string') { customTitle = ev.customTitle; continue; }
        if (ev.type === 'ai-title' && typeof ev.aiTitle === 'string') { aiTitle = ev.aiTitle; continue; }
        if (ev.type !== 'user' && ev.type !== 'assistant') continue;
        if (ev.isSidechain || ev.isMeta) continue;
        if (ev.isCompactSummary === true) continue;
        const msg = ev.message;
        if (!msg) continue;
        const role = msg.role === 'assistant' ? 'assistant' : 'user';
        let text = textOf(msg.content);
        if (!text) continue;
        if (role === 'user') {
          text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
          if (!text) continue;
          if (INJECTED.test(text) || text.startsWith('This session is being continued from a previous conversation') || text.startsWith('[Request interrupted by user')) continue;
        }
        if (ev.sessionId) sessionId = ev.sessionId;
        if (ev.cwd) cwd = ev.cwd;
        const t = Date.parse(ev.timestamp);
        const last = messages[messages.length - 1];
        if (last && last.role === role && role === 'assistant') {
          last.content += '\n' + text;
          if (Number.isFinite(t)) last.createdAt = t;
        } else {
          messages.push({ role, content: text, createdAt: Number.isFinite(t) ? t : undefined });
        }
      }
      if (!messages.length) return null;
      return { source: 'claude-code', externalId: sessionId, title: customTitle || aiTitle || summary || undefined, workspace: cwd, messages, ingestMethod: 'local' };
    };

    // 旧实现：codex（含标题索引）
    const oldCodex = (() => {
      const cache = { mtime: 0, map: new Map() };
      async function titles(root) {
        const file = path.join(root, 'session_index.jsonl');
        try {
          const st = await fs.promises.stat(file);
          if (st.mtimeMs === cache.mtime) return cache.map;
          const map = new Map();
          for (const line of (await fs.promises.readFile(file, 'utf8')).split('\n')) {
            try {
              const r = JSON.parse(line);
              const id = r.id || r.session_id;
              const t = r.title || r.thread_name || r.name;
              if (id && t) map.set(id, t);
            } catch { /* 忽略坏行 */ }
          }
          cache.mtime = st.mtimeMs; cache.map = map;
          return map;
        } catch { return new Map(); }
      }
      const textOf = (content) => {
        if (typeof content === 'string') return content;
        if (!Array.isArray(content)) return '';
        return content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n').trim();
      };
      const INJECTED = /^\s*<(environment_context|user_instructions|permissions|INSTRUCTIONS)>|^# AGENTS\.md instructions/;
      async function read(file, root) {
        const raw = await fs.promises.readFile(file, 'utf8');
        const messages = [];
        let sessionId = null;
        let cwd = null;
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (!ev || typeof ev !== 'object') continue;
          let item = ev;
          const t = Date.parse(ev.timestamp);
          if (!ev.type && typeof ev.id === 'string' && ev.id && 'instructions' in ev) {
            if (!sessionId) sessionId = ev.id;
            continue;
          }
          if (ev.type === 'session_meta' && ev.payload) {
            sessionId = ev.payload.id || sessionId;
            cwd = ev.payload.cwd || cwd;
            continue;
          }
          if (ev.type === 'response_item') item = ev.payload;
          else if (ev.type && ev.type !== 'message') continue;
          if (!item || item.type !== 'message') continue;
          if (item.role !== 'user' && item.role !== 'assistant') continue;
          const text = textOf(item.content);
          if (!text || (item.role === 'user' && INJECTED.test(text))) continue;
          messages.push({ role: item.role, content: text, createdAt: Number.isFinite(t) ? t : undefined });
        }
        if (!messages.length) return null;
        if (!sessionId) {
          const m = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
          sessionId = m ? m[1] : path.basename(file, '.jsonl');
        }
        const title = (await titles(root)).get(sessionId);
        return { source: 'codex', externalId: sessionId, title, workspace: cwd, messages, ingestMethod: 'local' };
      }
      return { read };
    })();

    await t('1 stream', 'codex：新/旧格式、空行/坏行/末行无换行，新旧结果一致', async () => {
      const root = path.join(dir, 'codex-root');
      const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      put('codex-root/session_index.jsonl', 'bad\n' + j({ id: sid, thread_name: '流式 Codex' }) + '\n');
      const nf = put(`codex-root/sessions/2026/01/01/rollout-${sid}.jsonl`, [
        j({ timestamp: '2026-11-01T00:00:00Z', type: 'session_meta', payload: { id: sid, cwd: '/w/codex' } }),
        j({ timestamp: '2026-11-01T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '流式问题' }] } }),
        '',
        'not json',
        j({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '流式回答' }] } }),
        j({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>注入</environment_context>' }] } }),
        j({ type: 'event_msg', payload: { type: 'agent_message', message: '事件' } }),
        j({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '最后一行无换行' }] } }),
      ].join('\n'));
      const now = await ADAPTERS.codex.read(nf, root);
      same(withoutStripped(now), await oldCodex.read(nf, root));
      assert.equal(now.strippedBlocks, 2); // 环境注入 1 + event_msg 1
      assert.equal(now.title, '流式 Codex');

      const of = put('codex-root/archived_sessions/rollout-old.jsonl', [
        j({ id: 'legacy-stream', timestamp: '2026-11-01T00:00:00Z', instructions: 'x' }),
        j({ type: 'message', role: 'user', content: '旧格式问题' }),
        '',
        'broken',
        j({ type: 'message', role: 'assistant', content: '旧格式回答' }),
      ].join('\n'));
      same(withoutStripped(await ADAPTERS.codex.read(of, root)), await oldCodex.read(of, root));
    });

    // 旧实现：antigravity
    const oldAntigravity = async (file) => {
      const brainDir = path.resolve(file, '..', '..', '..');
      const cascadeId = path.basename(brainDir);
      const raw = await fs.promises.readFile(file, 'utf8');
      const rows = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try { const r = JSON.parse(line); if (r && typeof r === 'object') rows.push(r); } catch { /* 半行 */ }
      }
      rows.sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0) || (a.step_index ?? 0) - (b.step_index ?? 0));
      const cleanUser = (text) => {
        const m = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
        return (m ? m[1] : text).trim();
      };
      let title;
      for (const name of ['task.md', 'implementation_plan.md', 'walkthrough.md']) {
        try {
          const t = await fs.promises.readFile(path.join(brainDir, name), 'utf8');
          const h = t.match(/^#\s+(.+)$/m);
          if (h) { title = h[1].trim(); break; }
        } catch { /* 没有就算了 */ }
      }
      const messages = [];
      for (const r of rows) {
        let role;
        if (r.type === 'USER_INPUT' && (r.source === 'USER_EXPLICIT' || r.source === undefined)) role = 'user';
        else if (r.type === 'PLANNER_RESPONSE' && (r.source === 'MODEL' || r.source === undefined)) role = 'assistant';
        else continue;
        let text = typeof r.content === 'string' ? r.content : '';
        if (role === 'user') text = cleanUser(text);
        text = text.trim();
        if (!text) continue;
        const t = Date.parse(r.created_at);
        const last = messages[messages.length - 1];
        if (last && last.role === role && role === 'assistant') { last.content += '\n\n' + text; if (Number.isFinite(t)) last.createdAt = t; }
        else messages.push({ role, content: text, createdAt: Number.isFinite(t) ? t : undefined });
      }
      if (!messages.some((m) => m.role === 'user')) return null;
      return { source: 'antigravity', externalId: cascadeId, title, messages, ingestMethod: 'local' };
    };

    await t('1 stream', 'antigravity：空行/坏行/末行无换行，新旧结果一致', async () => {
      const base = 'gemini/antigravity/brain/ag-stream';
      put(`${base}/task.md`, 'no heading\n# 流式 AG\n');
      const f = put(`${base}/.system_generated/logs/transcript.jsonl`, [
        j({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-01T00:00:02Z', content: '回答B' }),
        '',
        j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-01T00:00:00Z', content: '<USER_REQUEST>\n  流式问题\n</USER_REQUEST> 尾巴' }),
        'oops',
        j({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-01T00:00:01Z', content: '回答A' }),
        j({ step_index: 3, source: 'SYSTEM', type: 'TOOL_RUN_COMMAND', content: 'ls' }),
        j({ step_index: 4, type: 'USER_INPUT', content: { not: 'string' } }),
        j({ step_index: 5, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '最后一行无换行' }),
      ].join('\n'));
      const now = await ADAPTERS.antigravity.read(f);
      same(withoutStripped(now), await oldAntigravity(f));
      assert.equal(now.strippedBlocks, 1); // TOOL_RUN_COMMAND 1
      assert.equal(now.title, '流式 AG');
    });

    await t('1 stream', 'antigravity：含 thinking/tool_calls 的样例，新旧结果一致', async () => {
      const base = 'gemini/antigravity/brain/ag-heavy';
      put(`${base}/task.md`, '# 重字段 AG\n');
      const heavy = (extra) => 'x'.repeat(2048) + j(extra);
      const f = put(`${base}/.system_generated/logs/transcript.jsonl`, [
        j({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-01T00:00:01Z', content: '先回答', thinking: heavy({ t: 1 }), tool_calls: [{ name: 'bash', args: heavy({ a: 1 }) }] }),
        j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-01T00:00:00Z', content: '<USER_REQUEST>重字段问题</USER_REQUEST>', thinking: heavy({ t: 2 }), tool_calls: [] }),
        j({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-01T00:00:02Z', content: '再回答', thinking: heavy({ t: 3 }), tool_calls: [{ name: 'grep', args: heavy({ a: 2 }) }] }),
        j({ step_index: 3, source: 'MODEL', type: 'TOOL_CALL', created_at: '2026-11-01T00:00:03Z', content: '工具行', tool_calls: [{ name: 'bash' }] }),
      ].join('\n'));
      const now = await ADAPTERS.antigravity.read(f);
      same(withoutStripped(now), await oldAntigravity(f));
      assert.equal(now.strippedBlocks, 5); // 两轮 thinking + tool_calls 各 2，加 TOOL_CALL 1
      assert.deepEqual(now.messages.map((m) => m.content), ['重字段问题', '先回答\n\n再回答']);
    });

    await t('1 stream', 'antigravity：标题在首行/中间/不存在', async () => {
      const mk = (id, md) => {
        const base = `gemini/antigravity/brain/${id}`;
        put(`${base}/task.md`, md);
        return put(`${base}/.system_generated/logs/transcript.jsonl`,
          j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-01T00:00:00Z', content: '问题' }) + '\n');
      };
      const first = await ADAPTERS.antigravity.read(mk('ag-title-1', '# 首行标题\n正文\n'));
      assert.equal(first.title, '首行标题');
      const mid = await ADAPTERS.antigravity.read(mk('ag-title-2', '前言\n\n# 中间标题\n\n更多\n'));
      assert.equal(mid.title, '中间标题');
      const none = await ADAPTERS.antigravity.read(mk('ag-title-3', '没有标题\n## 二级\n'));
      assert.equal(none.title, undefined);
      same(withoutStripped(none), await oldAntigravity(path.join(dir, 'gemini/antigravity/brain/ag-title-3/.system_generated/logs/transcript.jsonl')));
      assert.equal(none.strippedBlocks, 0);
    });

    // 旧实现：workbuddy
    const oldWorkbuddy = async (file) => {
      const raw = await fs.promises.readFile(file, 'utf8');
      const blocksText = (content) => {
        if (typeof content === 'string') return content.trim();
        if (!Array.isArray(content)) return '';
        const parts = [];
        for (const b of content) {
          if (b && typeof b === 'object' && (b.type === 'input_text' || b.type === 'output_text') && typeof b.text === 'string') parts.push(b.text);
        }
        return parts.join('\n').trim();
      };
      const realUserText = (text) => {
        const m = text.match(/<user_query>([\s\S]*?)<\/user_query>/);
        if (m) return m[1].trim();
        if (text.startsWith('<system-reminder')) return '';
        return text.trim();
      };
      const toMs = (v) => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v))) {
          const n = Number(v);
          return Number.isFinite(n) && Number.isFinite(new Date(n).getTime()) ? n : undefined;
        }
        if (typeof v === 'string') { const n = Date.parse(v); return Number.isFinite(n) ? n : undefined; }
        return undefined;
      };
      const truncate = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
      let sessionId = null;
      let cwd = null;
      let aiTitle = null;
      let customTitle = null;
      let firstUser = null;
      const messages = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
        if (ev.sessionId !== undefined && ev.sessionId !== null) {
          if (typeof ev.sessionId !== 'string' || !ev.sessionId || (sessionId !== null && ev.sessionId !== sessionId)) {
            throw new Error(`WorkBuddy 会话文件 sessionId 不一致或无效：${file}`);
          }
          sessionId = ev.sessionId;
        }
        if (!cwd && typeof ev.cwd === 'string') cwd = ev.cwd;
        if (ev.type === 'ai-title' && typeof ev.aiTitle === 'string') aiTitle = ev.aiTitle;
        if (ev.type === 'custom-title') {
          const t = ev.customTitle ?? ev.title;
          if (typeof t === 'string') customTitle = t;
        }
        if (ev.type !== 'message') continue;
        if (ev.isSidechain === true || ev.isMeta === true) continue;
        const role = ev.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const rawText = blocksText(ev.content);
        const text = role === 'user' ? realUserText(rawText) : rawText;
        if (!text) continue;
        if (role === 'user' && !firstUser) firstUser = text;
        messages.push({ role, content: text, createdAt: toMs(ev.timestamp) });
      }
      if (!sessionId || !messages.length) return null;
      const norm = (s) => (typeof s === 'string' ? s.trim().replace(/\s+/g, ' ') : '');
      const pick = [customTitle, aiTitle, firstUser, cwd ? path.basename(cwd) : null, path.basename(file)].map(norm).find(Boolean);
      return { source: 'workbuddy', externalId: sessionId, title: truncate(pick, 80), workspace: cwd, messages, ingestMethod: 'local' };
    };

    await t('1 stream', 'workbuddy：空行/坏行/末行无换行，新旧结果一致', async () => {
      const row = (role, content, extra = {}) => j({ type: 'message', sessionId: 'wb-stream', role, content, ...extra });
      const f = put('workbuddy/p/s.jsonl', [
        j({ type: 'ai-title', aiTitle: 'AI 流式标题', sessionId: 'wb-stream' }),
        j({ type: 'custom-title', title: '  自定义\n  流式标题  ', sessionId: 'wb-stream' }),
        row('user', '前缀 <user_query>流式问题</user_query> 尾巴', { cwd: '/w/wb', timestamp: '2026-11-01T00:00:00Z' }),
        '',
        'broken',
        row('assistant', [{ type: 'output_text', text: '回答一' }, { type: 'reasoning', text: '思考' }, { type: 'output_text', text: '回答二' }]),
        row('user', '<system-reminder>注入</system-reminder>'),
        row('user', '旁支', { isSidechain: true }),
        row('assistant', '最后一行无换行', { timestamp: 1762000000000 }),
      ].join('\n'));
      const now = await ADAPTERS.workbuddy.read(f);
      same(now, await oldWorkbuddy(f));
      assert.equal(now.title, '自定义 流式标题');
    });

    // 旧实现：deepseek-harness
    const oldDeepseek = async (file) => {
      const load = async (f) => {
        const buf = await fs.promises.readFile(f);
        if (!f.endsWith('.zstd')) return buf.toString('utf8');
        return zlib.zstdDecompressSync(buf).toString('utf8');
      };
      const textOf = (content) => {
        if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
        const parts = [];
        for (const b of content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
          else if (b.type === 'file') parts.push(`[文件] ${b.name || b.path || ''}`.trim());
          else if (b.type === 'image') parts.push('[图片]');
        }
        return parts.join('\n').trim();
      };
      const lines = (await load(file)).split('\n');
      let header;
      try { header = JSON.parse(lines[0]); } catch { return null; }
      if (!header || header.type !== 'session' || !header.id) return null;
      if (header.origin === 'subagent') return null;
      const messages = [];
      let title;
      for (let i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        let row;
        try { row = JSON.parse(lines[i]); } catch { continue; }
        const data = row && row.data;
        if (!data || typeof data !== 'object') continue;
        if (row.type === 'session/title' && typeof data.title === 'string') { title = data.title; continue; }
        if (row.type !== 'user/message' && row.type !== 'assistant/message') continue;
        if (row.surfaceOp !== 'append') continue;
        const role = row.type === 'user/message' ? 'user' : 'assistant';
        const msg = role === 'user' ? data : (data.message || data);
        if (role === 'user' && msg.source && msg.source.kind !== 'user') continue;
        const text = textOf(msg.content);
        if (!text) continue;
        const t = Number.isFinite(row.time) ? row.time : undefined;
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant' && role === 'assistant') { last.content += '\n' + text; last.createdAt = t ?? last.createdAt; }
        else messages.push({ role, content: text, createdAt: t });
      }
      if (!messages.some((m) => m.role === 'user')) return null;
      return {
        source: 'deepseek-harness', externalId: header.id, title, workspace: header.cwd || null,
        createdAt: Number.isFinite(header.createdAt) ? header.createdAt : undefined,
        messages, ingestMethod: 'local',
      };
    };

    await t('1 stream', 'deepseek-harness：空行/坏行/末行无换行，新旧结果一致（含 zstd）', async () => {
      const hdr = j({ type: 'session', id: 'dsh-stream', version: 1, createdAt: 1700000000000, cwd: '/w/dsh' });
      const um = (seq, text, kind = 'user') => j({ type: 'user/message', seq, time: 1700000000000 + seq, surfaceOp: 'append', data: { role: 'user', source: { kind }, content: [{ type: 'text', text }] } });
      const am = (seq, text) => j({ type: 'assistant/message', seq, time: 1700000000000 + seq, surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } });
      const lines = [
        hdr,
        um(1, '流式问题'),
        '',
        'bad',
        um(2, '系统注入', 'system'),
        am(3, '回答一'),
        am(4, '回答二'),
        j({ type: 'session/title', data: { title: 'DSH 流式标题' } }),
        um(5, '最后一行无换行'),
      ].join('\n');
      const plain = put('dsh/p/s1/session.jsonl', lines);
      same(withoutStripped(await ADAPTERS['deepseek-harness'].read(plain)), await oldDeepseek(plain));
      assert.equal((await ADAPTERS['deepseek-harness'].read(plain)).title, 'DSH 流式标题');
      assert.equal((await ADAPTERS['deepseek-harness'].read(plain)).strippedBlocks, 1);

      const zf = put('dsh/p/s2/session.v2.jsonl.zstd', 'placeholder');
      fs.writeFileSync(zf, zlib.zstdCompressSync(Buffer.from(lines)));
      same(withoutStripped(await ADAPTERS['deepseek-harness'].read(zf)), await oldDeepseek(zf));

      // 空文件 / 坏 header 都返回 null，与旧实现一致
      const empty = put('dsh/p/s3/session.jsonl', '');
      same(withoutStripped(await ADAPTERS['deepseek-harness'].read(empty)), await oldDeepseek(empty));
      const badHeader = put('dsh/p/s4/session.jsonl', '{"type":"sess');
      same(withoutStripped(await ADAPTERS['deepseek-harness'].read(badHeader)), await oldDeepseek(badHeader));
    });
  }

  await t('1 all', 'ADAPTERS 覆盖全部 7 个本机来源', () => {
    assert.deepEqual(Object.keys(ADAPTERS).sort(), ['antigravity', 'claude-code', 'codex', 'deepseek-harness', 'dimcode', 'workbuddy', 'zcode']);
  });

  // =====================================================================
  // 2. DB / 搜索
  // =====================================================================
  {
    const store = freshStore();
    const up = (externalId, messages, extra = {}) => store.upsertConversation({ source: 'claude-code', externalId, ingestMethod: 'local', messages, ...extra });
    const day = 86400_000;
    up('a', [{ role: 'user', content: 'PostgreSQL migration for orders', createdAt: 1 * day }, { role: 'assistant', content: 'use CREATE INDEX "idx" (a*b) -x NEAR y', createdAt: 2 * day }]);
    up('b', [{ role: 'user', content: '中文分词测试：数据库索引', createdAt: 10 * day }]);
    store.upsertConversation({ source: 'chatgpt-web', externalId: 'w', ingestMethod: 'browser-extension', messages: [{ role: 'user', content: 'orders on the web, js ok' }] });
    const S = (q, o) => store.search(q, o);
    await t('2 db', 'FTS5 trigram：英文子串/中文/大小写不敏感', () => {
      assert.equal(S('greSQL').length, 1);
      assert.equal(S('数据库').length, 1);
      assert.equal(S('ORDERS').length, 2);
      assert.equal(S('orders migration').length, 1);
    });
    await t('2 db', '<3 字符走 LIKE 兜底（含混合长度、%、_ 转义）', () => {
      assert.equal(S('js').length, 1);
      assert.equal(S('索引').length, 1);
      assert.equal(S('js orders').length, 1);
      assert.equal(S('%').length, 0);
      assert.equal(S('_').length, 0);
      assert.equal(S('\\').length, 0);
    });
    await t('2 db', '特殊字符不抛 SQL/FTS 语法错误', () => {
      const qs = ['"', '""', '"""', "'", "''';DROP TABLE messages;--", '*', 'abc*', '***', '-', '-abc', 'NOT', 'AND', 'OR', 'NEAR', 'NEAR(a b)', 'NEAR/3', '(', ')', '((( )))', '"idx"', '(a*b)', 'a:b', 'content:abc', '^abc', '{x}', '[x]', '\u0000ab\u0000', '😀😀😀', '  \t  ', 'x'.repeat(5000)];
      for (const q of qs) assert.doesNotThrow(() => S(q), `query=${j(q)}`);
      assert.equal(S('"idx"').length, 1);
      assert.equal(S('(a*b)').length, 1);
      assert.equal(S('NEAR').length, 1);
      assert.equal(S('-x').length, 1);
      assert.ok(store.db.prepare('SELECT COUNT(*) n FROM messages').get().n > 0);
    });
    await t('2 db', '过滤：sources / since / until / limit', () => {
      assert.equal(S('orders', { sources: ['chatgpt-web'] }).length, 1);
      assert.equal(S('orders', { sources: ['codex'] }).length, 0);
      assert.equal(S('orders', { since: 3 * day, until: 5 * day }).length, 0);
      assert.equal(S('orders', { until: 3 * day }).length, 1);
      assert.equal(S('orders', { limit: 1 }).length, 1);
      assert.equal(store.listConversations({ sources: ['claude-code'] }).length, 2);
      assert.equal(store.listConversations({ since: 5 * day, sources: ['claude-code'] }).length, 1);
    });
    await t('2 db', '未知来源 / 缺 externalId 拒绝', () => {
      assert.throws(() => store.upsertConversation({ source: 'evil', externalId: 'x', ingestMethod: 'local', messages: [] }));
      assert.throws(() => store.upsertConversation({ source: 'codex', externalId: '', ingestMethod: 'local', messages: [] }));
    });
    await t('2 db', '更新消息后 FTS 同步（旧词搜不到、新词能搜到）', () => {
      up('b', [{ role: 'user', content: '换成了全新的内容' }]);
      assert.equal(S('数据库').length, 0);
      assert.equal(S('全新的').length, 1);
    });
    await t('2 db', '删除会话：级联删消息并同步 FTS', () => {
      const id = store.search('greSQL')[0].conversationId;
      store.deleteConversation(id);
      assert.equal(S('greSQL').length, 0);
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id=?').get(id).n, 0);
      assert.equal(store.db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH '\"greSQL\"'").get().n, 0);
      store.db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)");
    });
    store.close();
  }

  // =====================================================================
  // 2b. upsertConversation 增量写入（旧正文用 iterate 逐行比较）
  // =====================================================================
  {
    const store = freshStore();
    const up = (externalId, messages, extra = {}) => store.upsertConversation({ source: 'claude-code', externalId, ingestMethod: 'local', messages, ...extra });
    const rows = (externalId) => msgs(store, store.db.prepare("SELECT id FROM conversations WHERE source='claude-code' AND external_id=?").get(externalId).id)
      .map((m) => `${m.seq}:${m.role}:${m.content}`);
    // 统计 upsert 期间有没有把 messages 表整份读进数组（.all()）：只应出现 COUNT/LIMIT 之类的小查询
    const spyFullReads = (fn) => {
      const orig = store.db.prepare.bind(store.db);
      const reads = [];
      store.db.prepare = (sql) => {
        const st = orig(sql);
        if (/^\s*SELECT[\s\S]*\bFROM messages\b/i.test(sql) && !/\bCOUNT\s*\(/i.test(sql) && !/\bLIMIT\b/i.test(sql)) {
          const all = st.all.bind(st);
          st.all = (...a) => { reads.push(sql); return all(...a); };
        }
        return st;
      };
      try { return { ret: fn(), reads }; } finally { store.db.prepare = orig; }
    };
    const L = (n, tag = 'm') => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${tag}${i}` }));

    await t('2b upsert', '新增：changed/added 计数正确，message_count 同步', () => {
      const r1 = up('u1', L(3));
      assert.deepEqual([r1.changed, r1.added], [true, 3]);
      const r2 = up('u1', L(3));
      assert.deepEqual([r2.changed, r2.added], [false, 0]);
      assert.deepEqual(rows('u1'), ['0:user:m0', '1:assistant:m1', '2:user:m2']);
      const row = store.db.prepare("SELECT message_count FROM conversations WHERE source='claude-code' AND external_id='u1'").get();
      assert.equal(row.message_count, 3);
    });
    await t('2b upsert', '尾部追加：只新增差额，旧消息原样保留', () => {
      const r = up('u1', L(5));
      assert.deepEqual([r.changed, r.added], [true, 2]);
      assert.deepEqual(rows('u1'), ['0:user:m0', '1:assistant:m1', '2:user:m2', '3:assistant:m3', '4:user:m4']);
    });
    await t('2b upsert', '修改中间一条：原位更新，不增删，added 为 0', () => {
      const list = L(5);
      list[2] = { role: 'assistant', content: '改过的中间一条' };
      const r = up('u1', list);
      assert.deepEqual([r.changed, r.added], [true, 0]);
      assert.deepEqual(rows('u1'), ['0:user:m0', '1:assistant:m1', '2:assistant:改过的中间一条', '3:assistant:m3', '4:user:m4']);
      assert.equal(store.search('改过的中间一条').length, 1, 'FTS 应同步');
      assert.equal(store.search('m2').length, 0, '旧内容应搜不到');
    });
    await t('2b upsert', 'authoritative 截断：删掉多余尾部，message_count 变准', () => {
      const r = up('u1', L(2), { authoritative: true });
      assert.deepEqual([r.changed, r.added], [true, 0]);
      assert.deepEqual(rows('u1'), ['0:user:m0', '1:assistant:m1']);
      assert.equal(store.db.prepare("SELECT message_count FROM conversations WHERE source='claude-code' AND external_id='u1'").get().message_count, 2);
      const count = store.db.prepare("SELECT COUNT(*) n FROM messages WHERE conversation_id=(SELECT id FROM conversations WHERE external_id='u1')").get().n;
      assert.equal(count, 2);
    });
    await t('2b upsert', 'Claude Code 非 authoritative 也按完整快照截断；其它本地来源与网页非 align 不截断；同内容重复写不产生变更', () => {
      const r = up('u1', L(2).slice(0, 1));
      assert.deepEqual([r.changed, r.added], [true, 0]);
      assert.deepEqual(rows('u1'), ['0:user:m0']);
      assert.equal(store.db.prepare("SELECT message_count FROM conversations WHERE source='claude-code' AND external_id='u1'").get().message_count, 1);
      const r2 = up('u1', L(2).slice(0, 1));
      assert.deepEqual([r2.changed, r2.added], [false, 0]);
      // 网页来源未声明 authoritative 时维持旧行为，不截断
      const W = (ext, n) => store.upsertConversation({
        source: 'gemini-web', externalId: ext, ingestMethod: 'browser-extension',
        messages: Array.from({ length: n }, (_, i) => ({ role: 'user', content: `${ext}-${i}` })),
      });
      const C = (ext, n) => store.upsertConversation({
        source: 'codex', externalId: ext, ingestMethod: 'local',
        messages: Array.from({ length: n }, (_, i) => ({ role: 'user', content: `${ext}-${i}` })),
      });
      C('codex-keep', 3);
      C('codex-keep', 1);
      const cid = store.db.prepare("SELECT id FROM conversations WHERE external_id='codex-keep'").get().id;
      assert.equal(msgs(store, cid).length, 3);
      W('no-trunc', 3);
      W('no-trunc', 1);
      const id = store.db.prepare("SELECT id FROM conversations WHERE external_id='no-trunc'").get().id;
      assert.equal(msgs(store, id).length, 3);
    });
    await t('2b upsert', 'upsert 不把旧正文整份读进数组（无全表 .all()）', () => {
      const list = L(50);
      const { ret, reads } = spyFullReads(() => up('u2', list));
      assert.deepEqual([ret.changed, ret.added], [true, 50]);
      assert.deepEqual(reads, [], `仍有一次全量读取：${reads[0]}`);
      list[25] = { role: 'user', content: 'z' + '25' };
      list.push({ role: 'assistant', content: 'm50' });
      list.splice(48, 2); // 变短，触发尾部删除
      const r2 = spyFullReads(() => up('u2', list, { authoritative: true }));
      assert.deepEqual([r2.ret.changed, r2.ret.added], [true, 0]);
      assert.deepEqual(r2.reads, [], `仍有一次全量读取：${r2.reads[0]}`);
      assert.equal(store.db.prepare("SELECT message_count FROM conversations WHERE external_id='u2'").get().message_count, 49);
    });
    await t('2b upsert', '网页对齐：长会话部分快照只读必要前缀，结果与逐条比对一致', () => {
      const W = (ext, list, extra = {}) => store.upsertConversation({
        source: 'gemini-web', externalId: ext, ingestMethod: 'browser-extension', align: true,
        messages: list.map(([role, content]) => ({ role, content })), ...extra,
      });
      const base = Array.from({ length: 200 }, (_, i) => [i % 2 ? 'assistant' : 'user', i % 17 === 3 ? '继续' : `c${i}`]);
      W('al1', base);
      const id = store.db.prepare("SELECT id FROM conversations WHERE external_id='al1'").get().id;
      const { ret, reads } = spyFullReads(() => W('al1',
        base.slice(100).concat([['user', '新问题'], ['assistant', '新回答']]), { authoritative: true }));
      assert.deepEqual([ret.changed, ret.added], [true, 2]);
      assert.deepEqual(reads, [], `align 分支仍有全量读取：${reads[0]}`);
      const got = msgs(store, id);
      assert.equal(got.length, 202);
      assert.equal(got[100].content, 'c100');
      assert.equal(got[200].content, '新问题');
      assert.equal(got[201].content, '新回答');
    });
    await t('2b upsert', '快照版本：旧 capturedAt 后到整条拒绝，无 capturedAt 按原逻辑且不改 snapshot_at', () => {
      const W = (ext, answer, extra = {}) => store.upsertConversation({
        source: 'chatgpt-web', externalId: ext, ingestMethod: 'browser-extension', align: true,
        messages: [{ role: 'user', content: '同一个问题' }, { role: 'assistant', content: answer }], ...extra,
      });
      const id = W('ver-1', '旧内容', { capturedAt: 100 }).id;
      const newer = W('ver-1', '新版内容', { capturedAt: 200 });
      assert.deepEqual([newer.changed, newer.added], [true, 0]);
      const stale = W('ver-1', '旧快照内容', { capturedAt: 150 });
      assert.deepEqual([stale.changed, stale.added, stale.stale], [false, 0, true], '旧快照应整条拒绝');
      assert.deepEqual(msgs(store, id).map((m) => `${m.role}:${m.content}`), ['user:同一个问题', 'assistant:新版内容'], '库里必须保留新版正文');
      assert.equal(store.db.prepare('SELECT snapshot_at FROM conversations WHERE id = ?').get(id).snapshot_at, 200);

      const legacy = W('ver-1', '旧版扩展内容');
      assert.deepEqual([legacy.changed, legacy.added], [true, 0], '无 capturedAt 请求行为不变');
      assert.deepEqual(msgs(store, id).map((m) => `${m.role}:${m.content}`), ['user:同一个问题', 'assistant:旧版扩展内容']);
      assert.equal(store.db.prepare('SELECT snapshot_at FROM conversations WHERE id = ?').get(id).snapshot_at, 200, '无 capturedAt 不更新快照版本');
      const stale2 = W('ver-1', '再来的旧快照', { capturedAt: 180 });
      assert.equal(stale2.stale, true);
      assert.deepEqual(msgs(store, id).map((m) => `${m.role}:${m.content}`), ['user:同一个问题', 'assistant:旧版扩展内容'], '库内 snapshot_at 仍挡住更旧的快照');
      const cols = store.db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
      assert.equal(cols.filter((c) => c === 'snapshot_at').length, 1, 'snapshot_at 只补一次');
    });

    await t('2b upsert', '网页流式更新不清空时间：回答从半截变完整后 created_at 仍为首存时间，今日消息计数不变', () => {
      const s = freshStore();
      const W = (answer) => s.upsertConversation({
        source: 'chatgpt-web', externalId: 'stream-time', ingestMethod: 'browser-extension', align: true,
        messages: [{ role: 'user', content: '流式问题' }, { role: 'assistant', content: answer }],
      });
      const first = W('半截回');
      const id = first.id;
      const times1 = s.db.prepare('SELECT seq, created_at FROM messages WHERE conversation_id = ? ORDER BY seq').all(id);
      assert.equal(times1.length, 2);
      assert.ok(times1.every((r) => r.created_at != null), '首次入库两条消息都应补上时间');
      const answerAt = times1[1].created_at;
      assert.equal(s.stats().todayMessages, 2);

      const second = W('完整的回答');
      assert.deepEqual([second.changed, second.added], [true, 0]);
      const times2 = s.db.prepare('SELECT seq, content, created_at FROM messages WHERE conversation_id = ? ORDER BY seq').all(id);
      assert.equal(times2[0].created_at, times1[0].created_at, '用户消息时间不应变化');
      assert.equal(times2[1].created_at, answerAt, '流式更新不带 createdAt 时应保留回答的首次入库时间');
      assert.equal(times2[1].content, '完整的回答');
      assert.equal(s.stats().todayMessages, 2, '两条消息都应仍计入今日消息');
      s.close();
    });

    await t('2b upsert', '详情分页：getConversation 按 seq 区间读最近 200 条，取回顺序/总数不变', () => {
      const W = (ext, n) => store.upsertConversation({
        source: 'gemini-web', externalId: ext, ingestMethod: 'browser-extension',
        messages: Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${ext}-${i}` })),
      });
      W('page-long', 450);
      const id = store.db.prepare("SELECT id FROM conversations WHERE external_id='page-long'").get().id;
      const meta = store.getConversation(id, { limit: 0 });
      assert.equal(meta.message_count, 450);
      assert.equal(meta.messages.length, 0, 'limit:0 只取元数据，不读正文');
      const fromSeq = Math.max(0, meta.message_count - 200);
      assert.equal(fromSeq, 250);
      const tail = store.getConversation(id, { fromSeq, limit: 200 }).messages;
      assert.equal(tail.length, 200);
      assert.equal(tail[0].seq, 250);
      assert.equal(tail[0].content, 'page-long-250');
      assert.equal(tail[199].seq, 449);
      // 上一页区间
      const prev = tail[0].seq > 0 ? Math.max(0, tail[0].seq - 200) : null;
      const older = store.getConversation(id, { fromSeq: prev, limit: tail[0].seq - prev }).messages;
      assert.equal(older.length, 200);
      assert.equal(older[0].seq, 50);
      assert.equal(older[199].seq, 249);
      // 首页区间（不足 200 条）
      const head = store.getConversation(id, { fromSeq: 0, limit: 50 }).messages;
      assert.equal(head.length, 50);
      assert.equal(head[49].seq, 49);
    });
    await t('2b upsert', '详情分页：短会话 fromSeq=0 全量返回，与旧行为一致', () => {
      store.upsertConversation({
        source: 'gemini-web', externalId: 'page-short', ingestMethod: 'browser-extension',
        messages: Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `s${i}` })),
      });
      const id = store.db.prepare("SELECT id FROM conversations WHERE external_id='page-short'").get().id;
      const meta = store.getConversation(id, { limit: 0 });
      assert.equal(Math.max(0, meta.message_count - 200), 0);
      const all = store.getConversation(id, { fromSeq: 0, limit: 200 }).messages;
      assert.equal(all.length, 12);
      assert.deepEqual(all.map((m) => m.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    });
    store.close();
  }

  // =====================================================================
  // 2c. search / conversationActivity：迭代读取不改变结果
  // =====================================================================
  {
    const store = freshStore();
    const up = (source, externalId, messages, extra = {}) => store.upsertConversation({ source, externalId, ingestMethod: source.endsWith('-web') ? 'browser-extension' : 'local', messages, ...extra });
    const D = 86400_000;
    const base = Date.UTC(2026, 9, 1, 2, 0, 0); // 本地时区下 10-01 前后
    // 同一会话多条命中（用于截断到每会话 3 条）、跨天、无时间戳会话、网页来源
    up('claude-code', 's1', Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `索引方案 orders ${i}`, createdAt: base + i * 60000 })), { title: '搜索会话一' });
    up('codex', 's2', [
      { role: 'user', content: 'orders 与索引方案', createdAt: base + 5 * 60000 },
      { role: 'assistant', content: '另一天继续 orders 讨论', createdAt: base + D },
    ], { title: '搜索会话二' });
    up('claude-code', 's3', [{ role: 'user', content: '无关内容', createdAt: base + 2 * D }]);
    up('gemini-web', 's4', [{ role: 'user', content: '网页 orders 记录' }], { title: '网页会话' });
    up('dimcode', 's5', [{ role: 'user', content: '没有时间戳的 orders 会话' }], { title: '无时间戳' });

    // 旧版 search：先 .all() 取 limit×5 条，再逐条生成摘要；用于对比
    const searchOld = (query, { sources, limit = 20, since, until } = {}) => {
      const terms = query.replace(/\u0000/g, ' ').trim().split(/\s+/).filter(Boolean);
      const filters = []; const fargs = [];
      if (sources && sources.length) { filters.push(`c.source IN (${sources.map(() => '?').join(',')})`); fargs.push(...sources); }
      if (since) { filters.push('c.updated_at >= ?'); fargs.push(since); }
      if (until) { filters.push('c.updated_at <= ?'); fargs.push(until); }
      const extra = filters.length ? ' AND ' + filters.join(' AND ') : '';
      const snip = (text, ts, radius = 80) => {
        const lower = text.toLowerCase(); let at = -1;
        for (const t of ts) { at = lower.indexOf(t.toLowerCase()); if (at >= 0) break; }
        if (at < 0) return text.slice(0, radius * 2);
        const start = Math.max(0, at - radius); const end = Math.min(text.length, at + radius);
        return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '');
      };
      let rows;
      if (terms.every((t) => [...t].length >= 3)) {
        const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
        rows = store.db.prepare(`SELECT m.conversation_id, m.seq, m.role, m.content, m.created_at, c.source, c.title, c.url, c.updated_at,
          bm25(messages_fts) AS score FROM messages_fts f JOIN messages m ON m.rowid = f.rowid JOIN conversations c ON c.id = m.conversation_id
          WHERE messages_fts MATCH ?${extra} ORDER BY score LIMIT ?`).all(match, ...fargs, limit * 5);
      } else {
        const likes = terms.map(() => 'm.content LIKE ? ESCAPE \'\\\'').join(' AND ');
        const largs = terms.map((t) => `%${t.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
        rows = store.db.prepare(`SELECT m.conversation_id, m.seq, m.role, m.content, m.created_at, c.source, c.title, c.url, c.updated_at, 0 AS score
          FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE ${likes}${extra} ORDER BY c.updated_at DESC LIMIT ?`).all(...largs, ...fargs, limit * 5);
      }
      const byConv = new Map();
      for (const r of rows) {
        let g = byConv.get(r.conversation_id);
        if (!g) {
          if (byConv.size >= limit) continue;
          g = { conversationId: r.conversation_id, source: r.source, title: r.title, url: r.url, updatedAt: r.updated_at, hits: [] };
          byConv.set(r.conversation_id, g);
        }
        if (g.hits.length < 3) g.hits.push({ seq: r.seq, role: r.role, createdAt: r.created_at, snippet: snip(r.content, terms) });
      }
      return [...byConv.values()];
    };
    const opts = [{}, { limit: 1 }, { limit: 2 }, { limit: 50 }, { sources: ['codex'] }, { since: base + 2 * D }, { until: base + D }];

    await t('2c search', '逐条迭代生成摘要：结果与旧版（limit×5 后聚合）完全一致', () => {
      for (const q of ['orders', '索引方案', 'orders 索引方案', '网页', 'jd']) {
        for (const o of opts) assert.deepEqual(store.search(q, o), searchOld(q, o), `query=${q} opts=${j(o)}`);
      }
    });
    await t('2c search', 'search 不再对 limit×5 条正文调用 .all()，且凑够即停', () => {
      up('codex', 'many', Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: `uniquealpha 第 ${i} 条`, createdAt: base + i * 1000 })), { title: '多条命中' });
      const orig = store.db.prepare.bind(store.db);
      let fullReads = 0; let rowsRead = 0; let iterCalls = 0;
      store.db.prepare = (sql) => {
        const st = orig(sql);
        if (/\bFROM messages(_fts)?\b/.test(sql) || /FROM messages_fts f/.test(sql)) {
          const all = st.all.bind(st);
          st.all = (...a) => { fullReads++; return all(...a); };
          const iter = st.iterate.bind(st);
          st.iterate = (...a) => { iterCalls++; const it = iter(...a); return { [Symbol.iterator]() { return this; }, next() { const r = it.next(); if (!r.done) rowsRead++; return r; } }; };
        }
        return st;
      };
      try {
        const r = store.search('uniquealpha', { limit: 1 });
        assert.equal(r.length, 1);
        assert.equal(r[0].hits.length, 3);
        assert.equal(fullReads, 0, '不应再有 .all() 全量读取');
        assert.equal(iterCalls, 1);
        assert.ok(rowsRead <= 3, `凑够 3 条即停，实际读取 ${rowsRead} 行（limit×5 = 5）`);
      } finally { store.db.prepare = orig; }
    });

    // 旧版 conversationActivity：.all() 取出每一条消息时间点
    const activityOld = (since, until, sources) => {
      const sf = sources && sources.length ? ` AND c.source IN (${sources.map(() => '?').join(',')})` : '';
      const sa = sources && sources.length ? sources : [];
      const msgs = store.db.prepare(`SELECT m.conversation_id AS cid, m.created_at AS at FROM messages m
        JOIN conversations c ON c.id = m.conversation_id WHERE m.created_at >= ? AND m.created_at <= ?${sf}`).all(since, until, ...sa);
      const untimed = store.db.prepare(`SELECT c.id AS cid, c.updated_at AS at FROM conversations c
        WHERE c.updated_at >= ? AND c.updated_at <= ?${sf}
          AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.created_at IS NOT NULL)`).all(since, until, ...sa);
      return msgs.concat(untimed.map((r) => ({ ...r, untimed: true })));
    };
    const fmtDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const groupOld = (points) => {
      const byDay = new Map();
      for (const p of points) {
        const day = fmtDay(p.at);
        if (!byDay.has(day)) byDay.set(day, new Map());
        const m = byDay.get(day); let g = m.get(p.cid);
        if (!g) { g = { cid: p.cid, first: p.at, last: p.at, n: 0, untimed: !!p.untimed }; m.set(p.cid, g); }
        g.first = Math.min(g.first, p.at); g.last = Math.max(g.last, p.at);
        if (!p.untimed) g.n++;
      }
      return byDay;
    };
    const groupNew = (activity) => {
      const byDay = new Map();
      for (const [cid, list] of activity) {
        for (const p of list) {
          const day = fmtDay(p.at);
          if (!byDay.has(day)) byDay.set(day, new Map());
          const m = byDay.get(day); let g = m.get(cid);
          if (!g) { g = { cid, first: p.at, last: p.at, n: 0, untimed: !!p.untimed }; m.set(cid, g); }
          g.first = Math.min(g.first, p.at); g.last = Math.max(g.last, p.at);
          if (!p.untimed) g.n += p.n;
        }
      }
      return byDay;
    };
    const dump = (byDay) => [...byDay.keys()].sort().reverse().map((d) => [d, [...byDay.get(d).values()].sort((a, b) => b.last - a.last || a.cid.localeCompare(b.cid))]);
    const now = Date.now();
    const ranges = [
      [base - D, base + 3 * D, undefined],
      [base, base + 3 * D, ['claude-code']],
      [base + D, base + D, ['codex']],
      [now - 3600_000, now + 3600_000, undefined],
      [base, base + 3 * D, []],
    ];
    await t('2c activity', 'SQL 聚合 + 迭代结果与旧版逐条时间点完全一致（日期/首末时间/当日条数）', () => {
      for (const [since, until, sources] of ranges) {
        const oldPts = activityOld(since, until, sources);
        const { activity } = store.conversationActivity({ since, until, sources });
        assert.deepEqual(dump(groupNew(activity)), dump(groupOld(oldPts)), `range=${since}-${until} sources=${j(sources)}`);
        assert.deepEqual([...activity.keys()].sort(), [...new Set(oldPts.map((p) => p.cid))].sort());
      }
    });
    await t('2c activity', 'conversationActivity 不再 .all() 读消息时间点；meta 仍按批取会话信息', () => {
      const orig = store.db.prepare.bind(store.db);
      let fullReads = 0;
      store.db.prepare = (sql) => {
        const st = orig(sql);
        if (/\bFROM messages\b/.test(sql)) {
          const all = st.all.bind(st);
          st.all = (...a) => { fullReads++; return all(...a); };
        }
        return st;
      };
      try {
        const { activity, meta } = store.conversationActivity({ since: base - D, until: base + 3 * D });
        assert.ok(activity.size >= 3);
        assert.ok(meta.size >= 3);
        assert.equal(fullReads, 0, '不应再 .all() 消息时间点');
      } finally { store.db.prepare = orig; }
    });
    store.close();
  }
  {
    const store = freshStore();
    store.upsertConversation({ source: 'codex', externalId: 'm1', ingestMethod: 'local', title: 'MCP 会话', messages: Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `message number ${i} kubernetes`, createdAt: 1700000000000 + i })) });
    const port = await freePort();
    let mcp;
    await t('3 mcp', `在 127.0.0.1:${port} 启动，对外地址带 token`, async () => {
      mcp = await startMcpServer(store, { port });
      assert.equal(mcp.token, mcpToken(dataDir()));
      assert.equal(mcp.url, `http://127.0.0.1:${port}/mcp?token=${encodeURIComponent(mcp.token)}`);
      assert.ok(!mcp.url.endsWith('/mcp'));
    });
    await t('3 mcp', '密钥文件：首次生成后复用（再次启动/再次读取都是同一个 token）', async () => {
      const file = path.join(dataDir(), 'mcp-token');
      assert.equal(fs.readFileSync(file, 'utf8').trim(), mcp.token);
      assert.equal(mcpToken(dataDir()), mcp.token);
      if (process.platform !== 'win32') assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
      const again = await startMcpServer(store, { port: 0 });
      assert.equal(again.token, mcp.token);
      assert.equal(again.url, `http://127.0.0.1:0/mcp?token=${encodeURIComponent(mcp.token)}`);
      await again.close();
    });
    // 默认带 Bearer；noAuth 时不带任何密钥，path 可覆盖（如换成查询参数）
    const raw = (opts = {}, body) => new Promise((resolve, reject) => {
      const { noAuth, ...o } = opts;
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', host: `127.0.0.1:${port}`, ...(noAuth ? {} : { authorization: `Bearer ${mcp.token}` }), ...(o.headers || {}) };
      const req = http.request({ agent: false, host: '127.0.0.1', port, path: '/mcp', method: 'POST', ...o, headers }, (res) => {
        let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
    const init = j({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    if (mcp) {
      const client = new Client({ name: 'indep', version: '1' });
      await t('3 mcp', 'SDK 客户端连接，列出 4 个工具（get_memory_context / list_conversations / recall / save_memory）', async () => {
        await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url)));
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((x) => x.name).sort(), ['get_memory_context', 'list_conversations', 'recall', 'save_memory']);
        assert.ok(client.getInstructions() && client.getInstructions().includes('recall'));
      });
      const day0 = (() => { const d = new Date(1700000000000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
      await t('3 mcp', 'list / recall 正常返回纯文本（目录不含正文；片段带角色标签与 process_id）', async () => {
        const l = (await client.callTool({ name: 'list_conversations', arguments: { from: day0, to: day0, sources: ['codex'] } })).content[0].text;
        assert.ok(l.includes(`## ${day0}`) && l.includes('[Codex] MCP 会话') && l.includes('共 30 条消息'), l);
        assert.ok(!l.includes('message number'), '目录不应含正文');
        const r = (await client.callTool({ name: 'recall', arguments: { query: 'kubernetes' } })).content[0].text;
        assert.ok(r.includes('【1】来源：Codex') && r.includes('会话：MCP 会话'), r);
        assert.ok(/\[用户\] message number \d+ kubernetes/.test(r) && /\[AI\] message number \d+ kubernetes/.test(r), r);
        assert.match(r, /process_id: [0-9a-f-]{36}（当前对话窗口固定值；后续每次调用 recall 都必须原样传回，即使更换 query 也不得更换）$/);
        assert.ok(!r.trim().startsWith('{') && !r.trim().startsWith('['), '应为纯文本而非 JSON');
      });
      await t('3 mcp', '坏参数 → isError，不崩', async () => {
        const bad = [
          ['recall', { query: '' }], ['recall', { query: 'x'.repeat(201) }], ['recall', {}],
          ['recall', { query: 'abc', sources: ['evil'] }], ['recall', { query: 123 }],
          ['recall', { query: 'abc', alternatives: Array(9).fill('a') }], ['recall', { query: 'abc', from: 'garbage' }],
          ['recall', { query: 'abc', from: '2026-02-30' }], ['recall', { query: 'abc', from: '2026-11-05', to: '2026-11-01' }],
          ['list_conversations', {}], ['list_conversations', { from: '2026-11-01' }], ['list_conversations', { from: '2026/11/01', to: '2026/11/02' }],
          ['list_conversations', { from: '2026-11-01', to: '2026-12-15' }], ['list_conversations', { from: '2026-11-01', to: '2026-10-01' }],
          ['search_conversations', { query: 'abc' }], ['read_conversation', { id: 'x' }], ['no_such_tool', {}],
        ];
        for (const [name, args] of bad) {
          let r; try { r = await client.callTool({ name, arguments: args }); } catch (e) { r = { isError: true, thrown: e.message }; }
          assert.ok(r.isError, `${name} ${j(args)} 应报错`);
        }
        const ok = await client.callTool({ name: 'recall', arguments: { query: '"(NEAR*' } });
        assert.ok(!ok.isError);
      });
      await t('3 mcp', 'save_memory project：不存在但形如事项 ID 的 UUID 报错且不新建；普通新名称仍新建', async () => {
        const before = store.listProjects({ includeArchived: true }).length;
        const ghost = '00000000-0000-4000-8000-000000000000';
        const bad = await client.callTool({ name: 'save_memory', arguments: { target_type: 'project', project: ghost } });
        assert.equal(bad.isError, true);
        assert.match(bad.content[0].text, /事项不存在或已被合并\/删除/);
        assert.equal(store.getProject(ghost), null, '不得把 ID 字符串当成事项名称落库');
        assert.equal(store.listProjects({ includeArchived: true }).length, before);

        const ok = await client.callTool({ name: 'save_memory', arguments: { target_type: 'project', project: 'T8 MCP 普通新事项', progress: '普通名称应新建' } });
        assert.ok(!ok.isError);
        assert.ok(store.listProjects().some((p) => p.name === 'T8 MCP 普通新事项'));
      });
      await client.close();

      // ---------- 访问密钥 ----------
      const initBody = j({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      await t('3 mcp', '无 token → 401 JSON-RPC 错误体，且不泄露正确密钥', async () => {
        const r = await raw({ noAuth: true }, initBody);
        assert.equal(r.status, 401);
        const b = JSON.parse(r.body);
        assert.equal(b.jsonrpc, '2.0');
        assert.equal(b.id, null);
        assert.equal(b.error.code, -32001);
        assert.match(b.error.message, /未授权/);
        assert.ok(!r.body.includes(mcp.token), '响应里不能出现正确密钥');
        assert.equal((await raw({ noAuth: true, headers: { authorization: '' } }, initBody)).status, 401);
        assert.equal((await raw({ noAuth: true, headers: { authorization: 'Basic xyz' } }, initBody)).status, 401);
        assert.equal((await raw({ noAuth: true, headers: { authorization: 'Bearer' } }, initBody)).status, 401);
      });
      await t('3 mcp', '错 token（头或查询参数，含前缀/长度不同的近似值）→ 401', async () => {
        for (const t2 of [mcp.token.slice(0, -1), mcp.token + 'x', mcp.token.slice(1), 'x', '']) {
          assert.equal((await raw({ noAuth: true, headers: { authorization: `Bearer ${t2}` } }, initBody)).status, 401, `header ${j(t2)}`);
          assert.equal((await raw({ noAuth: true, path: `/mcp?token=${encodeURIComponent(t2)}` }, initBody)).status, 401, `query ${j(t2)}`);
        }
        assert.equal((await raw({ noAuth: true, path: '/mcp?token=' }, initBody)).status, 401);
      });
      await t('3 mcp', 'header / 查询参数两种方式都能通过；二者混用取其一正确即可', async () => {
        assert.equal((await raw({ path: `/mcp?token=${encodeURIComponent(mcp.token)}` }, initBody)).status, 200);
        assert.equal((await raw({ headers: { authorization: `Bearer ${mcp.token}` } }, initBody)).status, 200);
        assert.equal((await raw({ headers: { authorization: `bearer ${mcp.token}` } }, initBody)).status, 200, 'Bearer 大小写不敏感');
        assert.equal((await raw({ headers: { authorization: `Bearer   ${mcp.token}  ` } }, initBody)).status, 200, '允许多余空白');
        assert.equal((await raw({ path: `/mcp?token=${encodeURIComponent(mcp.token)}`, headers: { authorization: 'Bearer wrong' } }, initBody)).status, 200, '查询参数正确即可，不因错误头被拒');
        assert.equal((await raw({ path: '/mcp?token=wrong', headers: { authorization: `Bearer ${mcp.token}` } }, initBody)).status, 200, '头正确即可，不因错误查询参数被拒');
        assert.equal((await raw({ path: `/mcp?x=1&token=${encodeURIComponent(mcp.token)}` }, initBody)).status, 200);
        // 密钥不会被当成 JSON 正文的一部分，初始化仍正常返回
        assert.ok(JSON.parse((await raw({ path: `/mcp?token=${encodeURIComponent(mcp.token)}` }, initBody)).body).result);
      });
      await t('3 mcp', 'Host / Origin 校验仍在密钥之前（外站 Host + 正确密钥 → 403，不是 401）', async () => {
        assert.equal((await raw({ noAuth: true, headers: { host: `evil.com:${port}` } }, initBody)).status, 403);
        assert.equal((await raw({ headers: { host: `evil.com:${port}` } }, initBody)).status, 403);
        assert.equal((await raw({ headers: { origin: 'https://evil.com' } }, initBody)).status, 403);
      });
      await t('3 mcp', 'SDK 客户端：查询参数地址与 Bearer 头两种接法都能调工具', async () => {
        const viaQuery = new Client({ name: 'q', version: '1' });
        await viaQuery.connect(new StreamableHTTPClientTransport(new URL(mcp.url)));
        assert.ok((await viaQuery.callTool({ name: 'recall', arguments: { query: 'kubernetes' } })).content[0].text.includes('【1】'));
        await viaQuery.close();
        const viaHeader = new Client({ name: 'h', version: '1' });
        await viaHeader.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${mcp.token}` } } }));
        assert.ok((await viaHeader.callTool({ name: 'recall', arguments: { query: 'kubernetes' } })).content[0].text.includes('【1】'));
        await viaHeader.close();
        const unauthed = new Client({ name: 'n', version: '1' });
        await assert.rejects(() => unauthed.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))));
        await unauthed.close().catch(() => {});
      });
      await t('3 mcp', 'HTTP 层坏输入：坏 JSON 400、GET 405、未知路径 404、>1MB 413、JSON null/数组/非 JSON-RPC 不崩', async () => {
        assert.equal((await raw({}, '{bad')).status, 400);
        assert.equal((await raw({ method: 'GET' })).status, 405);
        assert.equal((await raw({ path: '/x' }, '{}')).status, 404);
        const big = await raw({}, j({ pad: 'x'.repeat(1_100_000) })).catch((e) => ({ status: 'reset:' + e.code }));
        assert.ok(big.status === 413 || String(big.status).startsWith('reset'), `got ${big.status}`);
        for (const b of ['null', '[]', '{}', '"str"', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":null}']) {
          const r = await raw({}, b);
          assert.ok(r.status >= 200 && r.status < 500, `${b} -> ${r.status}`);
        }
        assert.equal((await raw({ path: '/health', method: 'GET' })).status, 200);
        assert.equal((await raw({ path: '/health', method: 'GET', noAuth: true })).status, 200, '健康检查不含数据，无需密钥');
      });
      await t('3 mcp', 'Host 校验：DNS rebinding 风格 Host 全部 403', async () => {
        for (const h of ['evil.com', `evil.com:${port}`, `127.0.0.1.evil.com:${port}`, `localhost.evil.com:${port}`, '127.0.0.1', '127.0.0.1:80', `[::1]:${port}`, `0.0.0.0:${port}`, `LOCALHOST:${port}x`]) {
          const r = await raw({ headers: { host: h } }, init);
          assert.equal(r.status, 403, `Host ${j(h)} -> ${r.status}`);
        }
        assert.equal((await raw({ headers: { host: `localhost:${port}` } }, init)).status, 200);
      });
      await t('3 mcp', 'Origin 校验：外站/null/伪装前缀 403', async () => {
        for (const o of ['https://evil.com', 'http://evil.com', 'null', 'http://127.0.0.1.evil.com', `http://localhost.evil.com:${port}`, 'http://localhost@evil.com', 'file://', 'chrome-extension://abc']) {
          const r = await raw({ headers: { origin: o } }, init);
          assert.equal(r.status, 403, `Origin ${o} -> ${r.status}`);
        }
        assert.equal((await raw({ headers: { origin: `http://localhost:${port}` } }, init)).status, 200);
      });
      await t('3 mcp', '[信息] 任意本机端口的网页 Origin（如 http://localhost:5173）被放行', async () => {
        const r = await raw({ headers: { origin: 'http://localhost:5173' } }, init);
        assert.equal(r.status, 200);
      });
      await t('3 mcp', 'close()：在途请求收尾后关闭，之后端口不再接受连接', async () => {
        // 发起一个请求但先不读完响应，close() 应等在途请求结束（最多 1 秒）
        const pending = raw({}, init);
        const t0 = Date.now();
        await mcp.close();
        await pending.catch(() => {});
        assert.ok(Date.now() - t0 < 3000, 'close 不应无限等待');
        const err = await raw({}, init).catch((e) => e);
        assert.ok(err && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET'), `关闭后仍能连接：${err && err.code}`);
      });
      await t('3 mcp', 'close()：有卡住的在途请求时最多等 1 秒即强制关闭', async () => {
        // 先占一个空闲端口（port:0 时返回对象里的 port 是请求值 0，不能直接用来连接）
        const m2Port = await freePort();
        const m2 = await startMcpServer(store, { port: m2Port });
        const stuck = http.request({ agent: false, host: '127.0.0.1', port: m2Port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', host: `127.0.0.1:${m2Port}`, authorization: `Bearer ${m2.token}` } }, () => {});
        stuck.on('error', () => {});
        stuck.write('{"jsonrpc":"2.0","id":9,"method":"initialize","params":{}'); // 不结束请求体 → 在途
        await sleep(50);
        const t0 = Date.now();
        await m2.close();
        const ms = Date.now() - t0;
        assert.ok(ms >= 900 && ms < 2500, `应在约 1 秒后强制关闭，实际 ${ms}ms`);
        stuck.destroy();
        // 重复 close 幂等
        await m2.close();
      });
      await mcp.close();
      assert.ok(true);
    }
    store.close();
  }

  // =====================================================================
  // 2d. SQLite v2 迁移与记忆/事项基础读写（SPEC 2.1 / 2.3）
  // =====================================================================
  {
    // 0.5.5 的 v1 建表语句（逐字复制旧 migrate()），用于手工造一个存量旧库
    const V1_DDL = `
      CREATE TABLE IF NOT EXISTS conversations (
        id            TEXT PRIMARY KEY,
        source        TEXT NOT NULL,
        external_id   TEXT NOT NULL,
        title         TEXT,
        url           TEXT,
        workspace     TEXT,
        created_at    INTEGER,
        updated_at    INTEGER,
        message_count INTEGER NOT NULL DEFAULT 0,
        ingest_method TEXT NOT NULL CHECK (ingest_method IN ('local','browser-extension')),
        UNIQUE(source, external_id)
      );
      CREATE INDEX IF NOT EXISTS idx_conv_updated ON conversations(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_source ON conversations(source, updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        seq             INTEGER NOT NULL,
        role            TEXT NOT NULL,
        content         TEXT NOT NULL,
        created_at      INTEGER,
        UNIQUE(conversation_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id, seq);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content, content='messages', content_rowid='rowid', tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
      END;

      CREATE TABLE IF NOT EXISTS file_cursors (
        path      TEXT PRIMARY KEY,
        source    TEXT NOT NULL,
        size      INTEGER NOT NULL,
        mtime_ms  INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS source_settings (
        source  TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);

      CREATE TABLE IF NOT EXISTS deleted_conversations (
        id          TEXT PRIMARY KEY,
        msg_count   INTEGER NOT NULL,
        deleted_at  INTEGER NOT NULL
      );
    `;
    const v1dir = path.join(T, 'db-v1');
    fs.mkdirSync(v1dir);
    {
      const old = new DatabaseSync(path.join(v1dir, 'mem0.db'));
      old.exec('PRAGMA journal_mode = WAL;');
      old.exec(V1_DDL);
      old.prepare(`INSERT INTO conversations(id, source, external_id, title, url, workspace, created_at, updated_at, message_count, ingest_method)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('conv-old', 'claude-code', 'old-1', '旧库会话标题', 'https://example.com/old', '/home/me/proj', 1700000000000, 1700000005000, 2, 'local');
      const ins = old.prepare('INSERT INTO messages(id, conversation_id, seq, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)');
      ins.run('msg-old-0', 'conv-old', 0, 'user', '旧库检索关键词：迁移前的问题', 1700000000000);
      ins.run('msg-old-1', 'conv-old', 1, 'assistant', '旧库回答：保留全部历史正文', 1700000005000);
      old.prepare('INSERT INTO file_cursors(path, source, size, mtime_ms) VALUES (?, ?, ?, ?)')
        .run('/home/me/.claude/old.jsonl', 'claude-code', 4096, 1700000005000);
      old.exec('PRAGMA user_version = 1');
      old.close();
    }

    let store = Store.open(v1dir);

    await t('2d v2 迁移', 'v1 旧库无损升到 v2：旧行逐列一致、游标保留、FTS 照常', () => {
      assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2);
      const conv = store.db.prepare(`SELECT id, source, external_id, title, url, workspace, created_at, updated_at, message_count, ingest_method
        FROM conversations WHERE id = ?`).get('conv-old');
      assert.deepEqual({ ...conv }, {
        id: 'conv-old', source: 'claude-code', external_id: 'old-1', title: '旧库会话标题',
        url: 'https://example.com/old', workspace: '/home/me/proj', created_at: 1700000000000,
        updated_at: 1700000005000, message_count: 2, ingest_method: 'local',
      });
      const rows = store.db.prepare('SELECT id, conversation_id, seq, role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY seq').all('conv-old');
      assert.deepEqual(rows.map((r) => ({ ...r })), [
        { id: 'msg-old-0', conversation_id: 'conv-old', seq: 0, role: 'user', content: '旧库检索关键词：迁移前的问题', created_at: 1700000000000 },
        { id: 'msg-old-1', conversation_id: 'conv-old', seq: 1, role: 'assistant', content: '旧库回答：保留全部历史正文', created_at: 1700000005000 },
      ]);
      assert.deepEqual(store.db.prepare('SELECT path, source, size, mtime_ms FROM file_cursors').all().map((r) => ({ ...r })), [
        { path: '/home/me/.claude/old.jsonl', source: 'claude-code', size: 4096, mtime_ms: 1700000005000 },
      ]);
      const hits = store.search('旧库检索关键词');
      assert.equal(hits.length, 1);
      assert.equal(hits[0].conversationId, 'conv-old');
    });

    await t('2d v2 迁移', '新增 10 列默认值正确，idx_conv_project 已建', () => {
      const c = store.db.prepare(`SELECT project_id, summary, decisions_json, next_step, original_title,
        title_locked, project_locked, stripped_blocks, ai_organized_at, ai_msg_watermark
        FROM conversations WHERE id = 'conv-old'`).get();
      assert.deepEqual({ ...c }, {
        project_id: null, summary: '', decisions_json: '[]', next_step: '', original_title: null,
        title_locked: 0, project_locked: 0, stripped_blocks: 0, ai_organized_at: null, ai_msg_watermark: 0,
      });
      assert.equal(store.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'index' AND name = 'idx_conv_project'").get().n, 1);
      assert.equal(store.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table' AND name IN ('projects', 'memories', 'memories_fts')").get().n, 3);
    });

    await t('2d T9a 迁移', '老库补 conversations.ai_kind 默认 chat，并建 skipped_conversations 表', () => {
      assert.equal(store.db.prepare("SELECT ai_kind FROM conversations WHERE id = 'conv-old'").get().ai_kind, 'chat');
      const cols = store.db.prepare('PRAGMA table_info(skipped_conversations)').all().map((c) => c.name);
      assert.deepEqual(cols, [
        'id', 'source', 'source_locator', 'title', 'first_line', 'user_turns', 'msg_count',
        'reason', 'project_id', 'backup_file', 'skipped_at',
      ]);
      assert.equal(store.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table' AND name = 'skipped_conversations'").get().n, 1);
      // 老库不做启动时重判：已有会话全部保持 chat
      assert.equal(store.db.prepare("SELECT COUNT(*) n FROM conversations WHERE ai_kind <> 'chat'").get().n, 0);
    });

    await t('2d T9a 设置', '「不抓取 AI 执行记录」默认开，关闭/开启可落 kv 并跨实例恢复', () => {
      const s = freshStore();
      assert.equal(s.getSkipAgentTasksEnabled(), true, 'kv 无记录时默认开启');
      assert.equal(s.setSkipAgentTasksEnabled(false), false);
      assert.equal(s.getSkipAgentTasksEnabled(), false);
      assert.equal(s.getKv('skip_agent_tasks'), '0');
      s.close();
      const s2 = Store.open(path.dirname(s.file));
      assert.equal(s2.getSkipAgentTasksEnabled(), false, '关闭状态跨实例保留');
      assert.equal(s2.setSkipAgentTasksEnabled(true), true);
      assert.equal(s2.getKv('skip_agent_tasks'), '1');
      s2.close();
    });

    await t('2d T9a 迁移', '已升到 v2 但没有 ai_kind 的旧库：重新打开幂等补列补表，数据无损', () => {
      const dir = path.join(T, 'db-t9a-v2-old');
      fs.mkdirSync(dir);
      const s = Store.open(dir);
      s.upsertConversation({
        source: 'codex', externalId: 'legacy-ai-kind', ingestMethod: 'local', title: '旧 v2 会话',
        messages: [{ role: 'user', content: '旧 v2 正文' }, { role: 'assistant', content: '回答' }],
      });
      s.close();
      const raw = new DatabaseSync(path.join(dir, 'mem0.db'));
      raw.exec('DROP TABLE skipped_conversations');
      raw.exec('ALTER TABLE conversations DROP COLUMN ai_kind');
      raw.exec('PRAGMA user_version = 2');
      raw.close();
      const s2 = Store.open(dir);
      assert.equal(s2.db.prepare('SELECT ai_kind FROM conversations WHERE external_id = ?').get('legacy-ai-kind').ai_kind, 'chat');
      assert.equal(s2.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name = 'skipped_conversations'").get().n, 1);
      assert.equal(s2.getConversation(s2.db.prepare('SELECT id FROM conversations LIMIT 1').get().id, { limit: 10 }).messages.length, 2);
      s2.close();
    });

    await t('2d v2 迁移', '重复打开幂等：不重复加列、不丢数据、版本仍为 2', () => {
      store.close();
      store = Store.open(v1dir);
      store.close();
      store = Store.open(v1dir);
      assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2);
      const cols = store.db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
      assert.equal(cols.length, 24, `v1 的 10 列 + v2 的 11 列（含 summary_locked）+ ai_fail_count / snapshot_at / ai_kind 补列，实际 ${cols.length}`);
      assert.equal(cols.filter((c) => c === 'summary_locked').length, 1);
      assert.equal(cols.filter((c) => c === 'project_id').length, 1);
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 2);
      assert.equal(store.getConversation('conv-old', { limit: 10 }).messages.length, 2);
      assert.equal(store.search('旧库检索关键词').length, 1);
    });

    await t('2d v2 迁移', '半迁移状态重入：已存在的列不重复 ADD，缺的列补齐', () => {
      const pdir = path.join(T, 'db-partial');
      fs.mkdirSync(pdir);
      const raw = new DatabaseSync(path.join(pdir, 'mem0.db'));
      raw.exec(V1_DDL);
      raw.exec("ALTER TABLE conversations ADD COLUMN summary TEXT NOT NULL DEFAULT ''");
      raw.exec('PRAGMA user_version = 1');
      raw.close();
      const ps = Store.open(pdir);
      const cols = ps.db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
      assert.equal(cols.filter((c) => c === 'summary').length, 1);
      assert.equal(cols.length, 24);
      assert.equal(cols.filter((c) => c === 'summary_locked').length, 1);
      assert.equal(ps.db.prepare('PRAGMA user_version').get().user_version, 2);
      ps.close();
    });

    await t('2d v2 迁移', '空库：0 卡 0 事项，无演示数据；MEMORY_GROUPS 固定 4 组', () => {
      const empty = freshStore();
      assert.equal(empty.db.prepare('PRAGMA user_version').get().user_version, 2);
      assert.equal(empty.db.prepare('SELECT COUNT(*) n FROM memories').get().n, 0);
      assert.equal(empty.db.prepare('SELECT COUNT(*) n FROM projects').get().n, 0);
      assert.deepEqual(empty.listMemories(), []);
      assert.deepEqual(empty.listProjects({ includeArchived: true }), []);
      assert.deepEqual(MEMORY_GROUPS, ['个人与职业背景', '协作与沟通准则', '环境与工作流', '踩坑与经验库']);
      for (const g of MEMORY_GROUPS) assert.deepEqual(empty.listMemories({ group: g }), [], g);
      empty.close();
    });

    await t('2d 记忆卡', '新建/读取/更新/删除：JSON 列解析成数组，新卡追加到分组末尾', () => {
      const s = freshStore();
      const a = s.saveMemory({ group: '踩坑与经验库', title: 'FTS5 trigram 坑', body: '中文两字搜不到', tags: ['SQLite', '检索'], sourceIds: ['conv-old'] });
      assert.ok(a.id);
      assert.equal(a.originLabel, '手动录入');
      assert.deepEqual(a.tags, ['SQLite', '检索']);
      assert.deepEqual(a.sourceIds, ['conv-old']);
      assert.equal(a.sortOrder, 0);
      const b = s.saveMemory({ group: '踩坑与经验库', title: '第二张', body: '正文', tags: [], sourceIds: [] });
      assert.equal(b.sortOrder, 1);
      const c = s.saveMemory({ group: '个人与职业背景', title: '画像卡', body: '十年后端', originLabel: '手动录入' });
      assert.equal(c.sortOrder, 0, '各分组独立从 0 开始');
      assert.deepEqual(s.listMemories().map((x) => x.title), ['画像卡', 'FTS5 trigram 坑', '第二张']);
      assert.deepEqual(s.listMemories({ group: '踩坑与经验库' }).map((x) => x.title), ['FTS5 trigram 坑', '第二张']);
      assert.equal(s.getMemory(a.id).title, 'FTS5 trigram 坑');
      assert.equal(s.getMemory('nope'), null);
      const upd = s.saveMemory({ id: a.id, group: '踩坑与经验库', title: 'FTS5 trigram 坑（改）', body: '新正文', tags: ['SQLite'], sourceIds: ['c2'], superseded: '旧正文' });
      assert.equal(upd.createdAt, a.createdAt);
      assert.equal(upd.sortOrder, 0);
      assert.deepEqual(upd.tags, ['SQLite']);
      assert.deepEqual(upd.sourceIds, ['c2']);
      assert.equal(upd.superseded, '旧正文');
      const del = s.deleteMemory(a.id);
      assert.equal(del.title, 'FTS5 trigram 坑（改）');
      assert.deepEqual(del.tags, ['SQLite']);
      assert.equal(s.getMemory(a.id), null);
      assert.equal(s.deleteMemory(a.id), null);
      assert.throws(() => s.saveMemory({ group: '不存在的分组', title: 'x', body: 'y' }), /unknown memory group/);
      assert.throws(() => s.saveMemory({ group: '踩坑与经验库', title: '  ', body: 'y' }), /title required/);
      s.close();
    });

    await t('2d 记忆卡', 'saveMemory：只改标签保留 superseded，正文变化记旧正文，删除后按原顺序/时间撤销', () => {
      const s = freshStore();
      const g = '踩坑与经验库';
      const card = s.saveMemory({ group: g, title: '旧版卡片', body: 'v2', tags: ['旧'], sourceIds: ['c1'], superseded: 'v1' });
      const tagOnly = s.saveMemory({ id: card.id, group: g, title: card.title, body: 'v2', tags: ['新标签'], sourceIds: ['c1'], originLabel: card.originLabel });
      assert.deepEqual(tagOnly.tags, ['新标签']);
      assert.equal(tagOnly.superseded, 'v1', '只改标签不得丢掉库内旧版正文');
      const titleOnly = s.saveMemory({ id: card.id, group: g, title: '只改标题', body: 'v2', tags: ['新标签'], sourceIds: ['c1'], originLabel: card.originLabel });
      assert.equal(titleOnly.superseded, 'v1', '只改标题不得丢掉库内旧版正文');
      const bodyChanged = s.saveMemory({ id: card.id, group: g, title: titleOnly.title, body: 'v3', tags: ['新标签'], sourceIds: ['c1'], originLabel: card.originLabel });
      assert.equal(bodyChanged.superseded, 'v2', '正文变化且调用方没传 superseded 时，应把库内原正文存为旧版');
      const explicitEmpty = s.saveMemory({ id: card.id, group: g, title: bodyChanged.title, body: 'v4', tags: ['新标签'], sourceIds: ['c1'], originLabel: card.originLabel, superseded: '' });
      assert.equal(explicitEmpty.superseded, '', '显式传空应清空旧版，供撤销恢复原样');
      const beforeDelete = s.saveMemory({ id: card.id, group: g, title: bodyChanged.title, body: 'v4', tags: ['新标签'], sourceIds: ['c1'], originLabel: card.originLabel, superseded: 'v3' });
      s.saveMemory({ group: g, title: '占位卡', body: 'x' });
      const snapshot = s.deleteMemory(card.id);
      assert.equal(snapshot.superseded, 'v3');
      const restored = s.saveMemory({
        id: snapshot.id, group: snapshot.group, title: snapshot.title, body: snapshot.body, tags: snapshot.tags,
        sourceIds: snapshot.sourceIds, originLabel: snapshot.originLabel, superseded: snapshot.superseded,
        sortOrder: snapshot.sortOrder, createdAt: snapshot.createdAt,
      });
      assert.equal(restored.superseded, beforeDelete.superseded, '撤销后旧版正文应恢复');
      assert.equal(restored.sortOrder, beforeDelete.sortOrder, '撤销后排序应恢复');
      assert.equal(restored.createdAt, beforeDelete.createdAt, '撤销后创建时间应恢复');
      assert.deepEqual(s.listMemories({ group: g }).map((m) => m.title), ['只改标题', '占位卡'], '撤销应回到原位置而不是追加到末尾');
      s.close();
    });

    await t('2d 记忆卡', 'memories_fts 触发器：插入可命中，更新后旧词失效、新词命中，删除后清空', () => {
      const s = freshStore();
      const card = s.saveMemory({ group: '踩坑与经验库', title: 'Electron 打包签名', body: 'Windows 代码签名证书过期', tags: ['Electron'] });
      const fts = (q) => s.db.prepare('SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH ?').all(`"${q}"`).map((r) => r.id);
      assert.deepEqual(fts('代码签名'), [card.id]);
      assert.deepEqual(fts('打包签名'), [card.id]);
      s.saveMemory({ id: card.id, group: '踩坑与经验库', title: card.title, body: '改成 notarize 公证问题', tags: ['Electron'] });
      assert.deepEqual(fts('代码签名'), []);
      assert.deepEqual(fts('notarize'), [card.id]);
      s.deleteMemory(card.id);
      assert.deepEqual(fts('notarize'), []);
      s.db.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES ('integrity-check', 1)");
      s.close();
    });

    await t('2d 记忆卡', 'moveMemory：delta 在 scopeIds 可见顺序内上下移动并重排 sort_order', () => {
      const s = freshStore();
      const g = '协作与沟通准则';
      const a = s.saveMemory({ group: g, title: 'A', body: 'a' });
      const b = s.saveMemory({ group: g, title: 'B', body: 'b' });
      const c = s.saveMemory({ group: g, title: 'C', body: 'c' });
      const order = () => s.listMemories({ group: g }).map((x) => x.title);
      assert.deepEqual(order(), ['A', 'B', 'C']);
      s.moveMemory(b.id, { delta: -1, scopeIds: [a.id, b.id, c.id] });
      assert.deepEqual(order(), ['B', 'A', 'C']);
      s.moveMemory(b.id, { delta: 5, scopeIds: [b.id, a.id, c.id] });
      assert.deepEqual(order(), ['A', 'C', 'B'], '越界 delta 收敛到末尾');
      s.moveMemory(b.id, { delta: -5, scopeIds: [a.id, c.id, b.id] });
      assert.deepEqual(order(), ['B', 'A', 'C'], '越界 delta 收敛到开头');
      assert.deepEqual(s.listMemories({ group: g }).map((x) => x.sortOrder), [0, 1, 2]);
      assert.equal(s.moveMemory('nope', { delta: 1 }), null);
      s.close();
    });

    await t('2d 记忆卡', 'moveMemory：targetGroup 跨组移到目标组末尾', () => {
      const s = freshStore();
      const a = s.saveMemory({ group: '个人与职业背景', title: 'A', body: 'a' });
      const b = s.saveMemory({ group: '环境与工作流', title: 'B', body: 'b' });
      const moved = s.moveMemory(a.id, { targetGroup: '环境与工作流' });
      assert.equal(moved.group, '环境与工作流');
      assert.equal(moved.sortOrder, 1);
      assert.deepEqual(s.listMemories({ group: '环境与工作流' }).map((x) => x.title), ['B', 'A']);
      assert.deepEqual(s.listMemories({ group: '个人与职业背景' }), []);
      assert.throws(() => s.moveMemory(b.id, { targetGroup: '非法分组' }), /unknown memory group/);
      s.close();
    });

    await t('2d 推进事项', '新建/读取/更新/归档过滤/删除：JSON 列解析成数组', () => {
      const s = freshStore();
      const p = s.saveProject({ name: 'v0.6.0 升级', state: '推进中', workspace: 'D:\\work\\mem0', progress: '写迁移', decisions: ['用 FTS5', '零新依赖'], rejected: ['Elasticsearch'], nextStep: '补测试' });
      assert.ok(p.id);
      assert.equal(p.archived, false);
      assert.deepEqual(p.decisions, ['用 FTS5', '零新依赖']);
      assert.deepEqual(p.rejected, ['Elasticsearch']);
      const q = s.saveProject({ name: '已结项事项', archived: true });
      assert.equal(q.state, '推进中', 'state 默认推进中');
      assert.equal(q.workspace, null);
      assert.deepEqual(q.decisions, []);
      assert.deepEqual(s.listProjects().map((x) => x.name), ['v0.6.0 升级']);
      assert.deepEqual(s.listProjects({ includeArchived: true }).map((x) => x.name).sort(), ['v0.6.0 升级', '已结项事项'].sort());
      assert.equal(s.getProject(p.id).progress, '写迁移');
      assert.equal(s.getProject('nope'), null);
      const upd = s.saveProject({ id: p.id, name: 'v0.6.0 升级', state: '待验证', progress: '迁移完成', decisions: ['用 FTS5', '零新依赖', 'JSON 数组化'], nextStep: '跑门禁' });
      assert.equal(upd.state, '待验证');
      assert.deepEqual(upd.decisions, ['用 FTS5', '零新依赖', 'JSON 数组化']);
      assert.deepEqual(upd.rejected, ['Elasticsearch'], '未传字段保持原值');
      assert.equal(upd.workspace, 'D:\\work\\mem0');
      assert.equal(upd.createdAt, p.createdAt);
      assert.throws(() => s.saveProject({ name: '  ' }), /project name required/);
      const del = s.deleteProject(q.id);
      assert.equal(del.name, '已结项事项');
      assert.equal(s.getProject(q.id), null);
      assert.equal(s.deleteProject(q.id), null);
      s.close();
    });

    await t('2d 推进事项', 'deleteProject 解除关联会话 project_id（会话本身保留）', () => {
      const s = freshStore();
      const up = s.upsertConversation({ source: 'claude-code', externalId: 'p1', ingestMethod: 'local', messages: [{ role: 'user', content: '事项关联会话' }] });
      const other = s.upsertConversation({ source: 'codex', externalId: 'p2', ingestMethod: 'local', messages: [{ role: 'user', content: '无关会话' }] });
      const p = s.saveProject({ name: '关联事项' });
      s.db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(p.id, up.id);
      assert.equal(s.db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(up.id).project_id, p.id);
      s.deleteProject(p.id);
      assert.equal(s.db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(up.id).project_id, null);
      assert.equal(s.db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(other.id).project_id, null);
      assert.equal(s.getProject(p.id), null);
      assert.equal(s.getConversation(up.id, { limit: 10 }).messages.length, 1);
      s.close();
    });

    store.close();
  }

  // =====================================================================
  // 2e. H2：工作区自动归属、静默加锁、列表/统计/搜索扩展（SPEC 2.2 第 1-3 点）
  // =====================================================================
  {
    const store = freshStore();
    const up = (externalId, messages, extra = {}) => {
      const out = store.upsertConversation({ source: 'claude-code', externalId, ingestMethod: 'local', messages, ...extra });
      // T9a：本节检验工作区归属/静默锁，测试正文很短会被判 trivial；显式标成 chat 保持原用例语义
      store.db.prepare("UPDATE conversations SET ai_kind = 'chat' WHERE id = ?").run(out.id);
      if (extra.workspace) store._autoAssignConversations();
      return out;
    };
    const rowOf = (externalId) => store.db.prepare("SELECT * FROM conversations WHERE source='claude-code' AND external_id=?").get(externalId);
    const msg = (text) => [{ role: 'user', content: text }];

    const winProj = store.saveProject({ name: 'Windows 事项', workspace: 'D:\\Work\\Mem0\\' });

    await t('2e 工作区归属', 'matchProjectByWorkspace：Windows 盘符大小写/反斜杠/尾部斜杠归一化，POSIX 路径相等与子目录命中', () => {
      assert.equal(store.matchProjectByWorkspace('d:/work/mem0').id, winProj.id);
      assert.equal(store.matchProjectByWorkspace('D:\\Work\\Mem0\\source\\desktop').id, winProj.id);
      assert.equal(store.matchProjectByWorkspace('d:/work/mem0-other'), null, '前缀近似但不是子目录');
      const posixProj = store.saveProject({ name: 'POSIX 事项', workspace: '/home/me/app/' });
      assert.equal(store.matchProjectByWorkspace('/home/me/app').id, posixProj.id);
      assert.equal(store.matchProjectByWorkspace('/home/me/app/src/').id, posixProj.id);
      assert.equal(store.matchProjectByWorkspace('/home/me/application'), null);
      assert.equal(store.matchProjectByWorkspace(''), null);
      assert.equal(store.matchProjectByWorkspace(null), null);
    });

    await t('2e 工作区归属', '多个命中取归一化路径最长（最具体）的事项；已归档事项不参与', () => {
      const parent = store.saveProject({ name: '父事项', workspace: '/w/app' });
      const child = store.saveProject({ name: '子事项', workspace: '/w/app/api' });
      assert.equal(store.matchProjectByWorkspace('/w/app/api/handler.js').id, child.id);
      assert.equal(store.matchProjectByWorkspace('/w/app/web').id, parent.id);
      assert.equal(store.matchProjectByWorkspace('/w/app').id, parent.id);
      up('h2-arch', msg('归档工作区里的会话'), { workspace: '/w/old/x' });
      store.saveProject({ name: '已结项事项', workspace: '/w/old', archived: true });
      assert.equal(store.matchProjectByWorkspace('/w/old/x'), null, '归档事项不参与匹配');
      assert.equal(rowOf('h2-arch').project_id, null, '归档事项不自动收编存量会话');
    });

    await t('2e 工作区归属', '入库带 workspace 自动关联；事项后建/改 workspace 时扫描存量未锁定未关联会话', () => {
      up('h2-a', msg('子目录里的会话'), { workspace: 'd:/work/mem0/source/desktop' });
      assert.equal(rowOf('h2-a').project_id, winProj.id);
      up('h2-b', msg('先入库的会话'), { workspace: '/w/late/pkg' });
      assert.equal(rowOf('h2-b').project_id, null);
      const late = store.saveProject({ name: '后建事项', workspace: '/w/late' });
      assert.equal(rowOf('h2-b').project_id, late.id, 'saveProject 应扫描存量会话');
      up('h2-move', msg('待收编会话'), { workspace: '/w/moved/pkg' });
      const movedProj = store.saveProject({ name: '搬迁事项' });
      assert.equal(rowOf('h2-move').project_id, null);
      store.saveProject({ id: movedProj.id, name: '搬迁事项', workspace: '/w/moved' });
      assert.equal(rowOf('h2-move').project_id, movedProj.id, '修改事项 workspace 也应扫描存量会话');
    });

    await t('2e 静默加锁', '改标题置 title_locked，重新 upsert 不覆盖库内标题', () => {
      const conv = up('h2-lock', msg('原始问题'), { workspace: 'd:/work/mem0/x', title: '采集标题' });
      assert.equal(rowOf('h2-lock').project_id, winProj.id);
      store.updateConversationMeta(conv.id, { title: '手动标题' });
      assert.equal(rowOf('h2-lock').title_locked, 1);
      up('h2-lock', [...msg('原始问题'), { role: 'assistant', content: 'AI 回答' }], { workspace: 'd:/work/mem0/x', title: '采集器重新推算的标题' });
      assert.equal(rowOf('h2-lock').title, '手动标题');
    });

    await t('2e 静默加锁', '改事项（含置 null）置 project_locked，重新 upsert 不被工作区自动覆盖', () => {
      const conv = rowOf('h2-lock');
      store.updateConversationMeta(conv.id, { projectId: null });
      assert.equal(rowOf('h2-lock').project_locked, 1);
      assert.equal(rowOf('h2-lock').project_id, null);
      up('h2-lock', [...msg('原始问题'), { role: 'assistant', content: 'AI 回答' }, { role: 'user', content: '继续追问' }], { workspace: 'd:/work/mem0/x' });
      assert.equal(rowOf('h2-lock').project_id, null, '锁定后不得被工作区自动覆盖');
      // 锁定的项目不被其它路径影响；未锁定会话仍可正常归属
      assert.equal(store.matchProjectByWorkspace('d:/work/mem0/x').id, winProj.id);
    });

    await t('2e original_title', '首次插入记录 deriveTitle，后续改标题/重新 upsert 均不变；显式传入截断 300', () => {
      const conv = up('h2-orig', msg('首条用户提问用来做原始标题'), { title: '采集标题' });
      assert.equal(rowOf('h2-orig').original_title, '首条用户提问用来做原始标题');
      up('h2-orig', [...msg('首条用户提问用来做原始标题'), { role: 'assistant', content: 'AI 回答' }], { title: '第二次标题' });
      assert.equal(rowOf('h2-orig').original_title, '首条用户提问用来做原始标题');
      store.updateConversationMeta(conv.id, { title: '第三次手动标题' });
      assert.equal(rowOf('h2-orig').title, '第三次手动标题');
      assert.equal(rowOf('h2-orig').original_title, '首条用户提问用来做原始标题');
      up('h2-orig-long', msg('问题'), { originalTitle: '长'.repeat(400) });
      assert.equal(rowOf('h2-orig-long').original_title.length, 300);
    });

    await t('2e stripped_blocks', '取 max：重新采集到更小统计不覆盖已有更大值', () => {
      up('h2-strip', msg('剥离统计'), { strippedBlocks: 7 });
      assert.equal(rowOf('h2-strip').stripped_blocks, 7);
      up('h2-strip', [...msg('剥离统计'), { role: 'assistant', content: '答' }], { strippedBlocks: 3 });
      assert.equal(rowOf('h2-strip').stripped_blocks, 7);
      up('h2-strip', [...msg('剥离统计'), { role: 'assistant', content: '答' }], { strippedBlocks: 9 });
      assert.equal(rowOf('h2-strip').stripped_blocks, 9);
    });

    const listProj = store.saveProject({ name: '列表事项', workspace: '/w/list' });
    const c1 = up('h2-list-1', [{ role: 'user', content: '列表问题一\n第二行' }, { role: 'assistant', content: '回答' }], { workspace: '/w/list/a' });
    const c2 = up('h2-list-2', msg('列表问题二'), { workspace: '/w/list/b' });
    up('h2-list-3', msg('无关会话'), { workspace: '/w/other' });

    await t('2e list', 'projectId 过滤 + 返回全部字段（含 first_prompt 单行预览）', () => {
      const rows = store.listConversations({ projectId: listProj.id, limit: 100 });
      assert.deepEqual(rows.map((r) => r.id).sort(), [c1.id, c2.id].sort());
      const fields = ['id', 'source', 'title', 'original_title', 'url', 'workspace', 'created_at', 'updated_at', 'message_count',
        'ingest_method', 'project_id', 'summary', 'decisions_json', 'next_step', 'stripped_blocks', 'first_prompt'];
      for (const k of fields) assert.ok(k in rows[0], `缺少字段 ${k}`);
      const r1 = rows.find((r) => r.id === c1.id);
      assert.equal(r1.project_id, listProj.id);
      assert.equal(r1.first_prompt, '列表问题一 第二行');
      assert.ok(!r1.first_prompt.includes('\n'), 'first_prompt 应为单行预览');
      assert.equal(rows.find((r) => r.id === c2.id).first_prompt, '列表问题二');
    });

    await t('2e meta', 'updateConversationMeta 支持 summary/decisions/nextStep 并返回最新行；关联事项时刷新 updated_at', () => {
      const before = store.getProject(listProj.id).updatedAt;
      const meta = store.updateConversationMeta(c1.id, { projectId: listProj.id, summary: '一句话摘要', decisions: ['结论一', '结论二'], nextStep: '下一步做缓存压测' });
      assert.equal(meta.id, c1.id);
      assert.equal(meta.summary, '一句话摘要');
      assert.deepEqual(meta.decisions, ['结论一', '结论二']);
      assert.equal(meta.next_step, '下一步做缓存压测');
      assert.ok(store.getProject(listProj.id).updatedAt >= before);
      assert.equal(store.updateConversationMeta('nope', { title: 'x' }), null);
    });

    await t('2e stats', '原字段保留，新增 strippedBlocksTotal / strippedBlocksWeek', () => {
      const st = store.stats();
      for (const k of ['total', 'messages', 'today', 'todayMessages', 'bySource', 'messagesBySource', 'todayBySource']) assert.ok(k in st, `缺少原字段 ${k}`);
      const sumAll = store.db.prepare('SELECT COALESCE(SUM(stripped_blocks), 0) AS n FROM conversations').get().n;
      const sumWeek = store.db.prepare('SELECT COALESCE(SUM(stripped_blocks), 0) AS n FROM conversations WHERE updated_at >= ?')
        .get(Date.now() - 7 * 86400_000).n;
      assert.equal(st.strippedBlocksTotal, sumAll);
      assert.equal(st.strippedBlocksWeek, sumWeek);
      assert.ok(st.strippedBlocksTotal >= 9);
      assert.ok(st.strippedBlocksWeek > 0);
      assert.equal(st.total, store.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n);
    });

    await t('2e search', '标题/摘要/拍板/下一步/事项名命中（正文不命中）也返回，hits 为空且结构不变', () => {
      const sp = store.saveProject({ name: '缓存雪崩专项', workspace: '/w/cache' });
      const s1 = up('h2-search-1', msg('完全无关的正文内容'), { title: '缓存雪崩复盘' });
      const s2 = up('h2-search-2', msg('另一段无关正文'));
      store.updateConversationMeta(s2.id, { summary: '缓存雪崩与限流摘要' });
      const s3 = up('h2-search-3', msg('第三段无关正文'));
      store.db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(sp.id, s3.id);
      const s4 = up('h2-search-4', msg('第四段无关正文'));
      store.updateConversationMeta(s4.id, { decisions: ['决定采用本地缓存'], nextStep: '补齐缓存压测' });

      const res = store.search('缓存雪崩');
      const ids = res.map((r) => r.conversationId);
      for (const id of [s1.id, s2.id, s3.id]) assert.ok(ids.includes(id), `应命中 ${id}`);
      for (const r of res) {
        assert.deepEqual(Object.keys(r).sort(), ['conversationId', 'hits', 'source', 'title', 'updatedAt', 'url']);
        if ([s1.id, s2.id, s3.id].includes(r.conversationId)) assert.deepEqual(r.hits, []);
      }
      assert.ok(store.search('本地缓存').some((r) => r.conversationId === s4.id), '拍板结论命中');
      assert.ok(store.search('缓存压测').some((r) => r.conversationId === s4.id), '下一步命中');
      assert.equal(store.search('缓存雪崩', { limit: 1 }).length, 1);

      // 正文命中时结构、hits 行为保持不变
      const body = store.search('无关的正文');
      assert.ok(body.length >= 1);
      assert.deepEqual(Object.keys(body[0]).sort(), ['conversationId', 'hits', 'source', 'title', 'updatedAt', 'url']);
      assert.ok(body[0].hits.length > 0);
    });

    store.close();
  }

  // =====================================================================
  // 2f. H3：记忆包导出/导入（SPEC 2.2 第 4 点）
  // =====================================================================
  {
    const PACK_VERSION = 'mem0-memory-pack-v1';
    const buildSource = () => {
      const s = freshStore();
      const m1 = s.saveMemory({ group: '个人与职业背景', title: '背景卡', body: '十年后端', tags: ['画像'], sourceIds: ['c1'] });
      const m2 = s.saveMemory({ group: '踩坑与经验库', title: 'Zstd 多帧坑', body: '只读到第一帧', tags: ['采集', 'Zstd'] });
      const p1 = s.saveProject({ name: 'v0.6.0 升级', state: '推进中', workspace: 'D:\\work\\mem0', progress: '写迁移', decisions: ['用 FTS5'], rejected: ['Elasticsearch'], nextStep: '补测试' });
      const p2 = s.saveProject({ name: '已结项事项', state: '已完成', archived: true, progress: 'done' });
      return { s, m1, m2, p1, p2 };
    };

    await t('2f 记忆包', 'exportMemoryPack：版本/ISO 时间，memories 与 projects 均为 JS 数组', () => {
      const { s } = buildSource();
      const pack = s.exportMemoryPack();
      assert.equal(pack.version, PACK_VERSION);
      assert.ok(typeof pack.exportedAt === 'string' && !Number.isNaN(Date.parse(pack.exportedAt)), 'exportedAt 应为 ISO 时间');
      assert.ok(Array.isArray(pack.memories));
      assert.ok(Array.isArray(pack.projects));
      assert.deepEqual(pack.memories, s.listMemories());
      assert.deepEqual(pack.projects, s.listProjects({ includeArchived: true }));
      const round = JSON.parse(JSON.stringify(pack));
      assert.ok(Array.isArray(round.memories) && Array.isArray(round.projects), 'JSON 往返后仍为数组');
      s.close();
    });

    await t('2f 记忆包', '导出→新库导入一致：卡片 / 事项（含归档）/ 时间戳全部保留', () => {
      const { s: src } = buildSource();
      const pack = src.exportMemoryPack();
      const dst = freshStore();
      const res = dst.importMemoryPack(pack);
      assert.deepEqual(dst.listMemories(), src.listMemories());
      assert.deepEqual(dst.listProjects({ includeArchived: true }), src.listProjects({ includeArchived: true }));
      assert.equal(res.importedMemories, pack.memories.length);
      assert.equal(res.importedProjects, pack.projects.length);
      src.close(); dst.close();
    });

    await t('2f 记忆包', '重复导入幂等：行数不增加、内容不变、计数为 0', () => {
      const { s: src } = buildSource();
      const pack = src.exportMemoryPack();
      const dst = freshStore();
      const first = dst.importMemoryPack(pack);
      assert.ok(first.importedMemories > 0 && first.importedProjects > 0);
      const memRows = dst.db.prepare('SELECT COUNT(*) n FROM memories').get().n;
      const projRows = dst.db.prepare('SELECT COUNT(*) n FROM projects').get().n;
      const memSnap = dst.listMemories();
      const projSnap = dst.listProjects({ includeArchived: true });
      const second = dst.importMemoryPack(pack);
      assert.deepEqual(second, { importedMemories: 0, importedProjects: 0 });
      assert.equal(dst.db.prepare('SELECT COUNT(*) n FROM memories').get().n, memRows);
      assert.equal(dst.db.prepare('SELECT COUNT(*) n FROM projects').get().n, projRows);
      assert.deepEqual(dst.listMemories(), memSnap);
      assert.deepEqual(dst.listProjects({ includeArchived: true }), projSnap);
      src.close(); dst.close();
    });

    await t('2f 记忆包', '项目合并：按 id 再按同名匹配，decisions/rejected 去重，非更新不覆盖字段', () => {
      const dst = freshStore();
      const local = dst.saveProject({
        id: 'p-merge', name: '订单服务改造', state: '推进中', workspace: '/old', progress: '旧进展',
        decisions: ['a', 'b'], rejected: ['x'], nextStep: '旧下一步',
      });
      const older = local.updatedAt - 10000;
      const res = dst.importMemoryPack({
        version: PACK_VERSION,
        projects: [
          { id: 'p-merge', name: '订单服务改造', state: '待验证', workspace: '/new', progress: '新进展', nextStep: '新下一步', decisions: ['b', 'c'], rejected: ['x', 'y'], archived: false, updatedAt: older },
          { id: 'p-different', name: '订单服务改造', state: '已完成', progress: '同名匹配不新建', decisions: ['z'], rejected: [], archived: true, updatedAt: older },
          { id: 'p-different-2', name: '订单服务改造', state: '已完成', progress: '同名匹配不新建', decisions: ['z'], rejected: [], archived: true, updatedAt: older },
        ],
        memories: [],
      });
      assert.equal(dst.db.prepare('SELECT COUNT(*) n FROM projects').get().n, 1, '同名事项应合并而非新建');
      const merged = dst.getProject('p-merge');
      assert.deepEqual(merged.decisions, ['a', 'b', 'c', 'z']);
      assert.deepEqual(merged.rejected, ['x', 'y']);
      assert.equal(merged.state, '推进中', '导入项更旧时非空字段不覆盖');
      assert.equal(merged.workspace, '/old');
      assert.equal(merged.progress, '旧进展');
      assert.equal(merged.nextStep, '旧下一步');
      assert.equal(merged.archived, false);
      assert.equal(res.importedProjects, 2, '仅前两条产生合并写库');
      dst.close();
    });

    await t('2f 记忆包', '项目更新：导入项 updatedAt 更新时覆盖非空 state/progress/next/workspace/archived', () => {
      const dst = freshStore();
      const local = dst.saveProject({
        id: 'p-up', name: '升级事项', state: '推进中', workspace: '/old', progress: '旧进展',
        decisions: ['keep'], rejected: ['rkeep'], nextStep: '旧下一步',
      });
      const newer = local.updatedAt + 5000;
      const first = dst.importMemoryPack({
        version: PACK_VERSION,
        projects: [{ id: 'p-up', name: '升级事项（改名）', state: '待验证', workspace: '/new', progress: '新进展', nextStep: '新下一步', decisions: ['keep', 'add'], rejected: ['rkeep', 'radd'], archived: true, updatedAt: newer }],
        memories: [],
      });
      const p = dst.getProject('p-up');
      assert.equal(p.name, '升级事项（改名）');
      assert.equal(p.state, '待验证');
      assert.equal(p.workspace, '/new');
      assert.equal(p.progress, '新进展');
      assert.equal(p.nextStep, '新下一步');
      assert.equal(p.archived, true);
      assert.deepEqual(p.decisions, ['keep', 'add']);
      assert.deepEqual(p.rejected, ['rkeep', 'radd']);
      assert.equal(first.importedProjects, 1);
      // 再次导入更新但字段留空：非空字段不被空值清掉，archived 按布尔覆盖
      dst.importMemoryPack({
        version: PACK_VERSION,
        projects: [{ id: 'p-up', name: '升级事项（改名）', state: '', workspace: '', progress: '', nextStep: '', decisions: [], rejected: [], archived: false, updatedAt: newer + 5000 }],
        memories: [],
      });
      const p2 = dst.getProject('p-up');
      assert.equal(p2.state, '待验证', '空 state 不清空');
      assert.equal(p2.workspace, '/new', '空 workspace 不清空');
      assert.equal(p2.progress, '新进展');
      assert.equal(p2.nextStep, '新下一步');
      assert.equal(p2.archived, false, 'archived 为布尔，更新时覆盖');
      dst.close();
    });

    await t('2f 记忆包', '记忆卡：id / group+title 匹配，新卡插分组末尾，更新时原 body 记入 superseded', () => {
      const dst = freshStore();
      const byId = dst.saveMemory({ id: 'mem-id', group: '踩坑与经验库', title: '旧卡', body: '旧正文', tags: ['t1'] });
      dst.saveMemory({ group: '踩坑与经验库', title: '同名卡', body: '同名旧正文', tags: ['t2'] });
      dst.saveMemory({ group: '个人与职业背景', title: '背景卡', body: '背景正文' });
      const base = Date.now() + 100000;
      const res = dst.importMemoryPack({
        version: PACK_VERSION,
        memories: [
          { id: 'mem-id', group: '踩坑与经验库', title: '旧卡', body: '新正文', tags: ['t1', 't9'], updatedAt: base },
          { id: 'other-id', group: '踩坑与经验库', title: '同名卡', body: '同名新正文', tags: ['t3'], updatedAt: base },
          { group: '踩坑与经验库', title: '新卡A', body: 'A', tags: [], updatedAt: base },
          { group: '踩坑与经验库', title: '新卡B', body: 'B', tags: [], updatedAt: base },
        ],
        projects: [],
      });
      const byTitle = (x) => dst.listMemories().find((m) => m.title === x);
      assert.equal(byTitle('旧卡').id, byId.id, '按 id 命中应更新原卡而非新建');
      assert.equal(byTitle('旧卡').body, '新正文');
      assert.equal(byTitle('旧卡').superseded, '旧正文');
      assert.deepEqual(byTitle('旧卡').tags, ['t1', 't9']);
      assert.equal(byTitle('同名卡').body, '同名新正文');
      assert.equal(byTitle('同名卡').superseded, '同名旧正文');
      assert.deepEqual(dst.listMemories({ group: '踩坑与经验库' }).map((m) => m.title), ['旧卡', '同名卡', '新卡A', '新卡B'], '新卡插分组末尾');
      assert.deepEqual(dst.listMemories({ group: '个人与职业背景' }).map((m) => m.title), ['背景卡'], '未导入分组保持原样');
      assert.equal(res.importedMemories, 4);
      // 导入项更旧：不覆盖
      dst.importMemoryPack({ version: PACK_VERSION, memories: [{ id: 'mem-id', group: '踩坑与经验库', title: '旧卡', body: '过期正文', tags: ['stale'], updatedAt: 1 }], projects: [] });
      assert.equal(byTitle('旧卡').body, '新正文');
      assert.equal(byTitle('旧卡').superseded, '旧正文');
      // 导入项更新但 body 相同：不更新、不重写 superseded
      const same = dst.importMemoryPack({ version: PACK_VERSION, memories: [{ id: 'mem-id', group: '踩坑与经验库', title: '旧卡', body: '新正文', tags: ['changed'], updatedAt: base + 5000 }], projects: [] });
      assert.equal(same.importedMemories, 0, 'body 相同不更新');
      assert.deepEqual(byTitle('旧卡').tags, ['t1', 't9']);
      assert.equal(byTitle('旧卡').superseded, '旧正文');
      dst.close();
    });

    await t('2f 记忆包', '非法版本/结构抛明确错误；非法分组与非法条目一律跳过', () => {
      const dst = freshStore();
      for (const bad of [null, undefined, {}, { version: 'mem0-memory-pack-v2' }, { version: 'x' }]) {
        assert.throws(() => dst.importMemoryPack(bad), /mem0-memory-pack-v1/);
      }
      const existing = dst.saveMemory({ group: '协作与沟通准则', title: '已存在卡', body: '原正文' });
      const res = dst.importMemoryPack({
        version: PACK_VERSION,
        memories: [
          { id: existing.id, group: '非法分组', title: '已存在卡', body: '非法分组不应更新', updatedAt: existing.updatedAt + 99999 },
          { group: '非法分组', title: '不应入库', body: 'x' },
          { group: '个人与职业背景', title: '应入库', body: 'y' },
          { group: '踩坑与经验库', title: '   ', body: '空标题跳过' },
          null, 'x',
        ],
        projects: [null, { name: '  ' }],
      });
      assert.equal(dst.getMemory(existing.id).body, '原正文', '非法分组即使 id 命中也不更新');
      assert.deepEqual(dst.listMemories().map((m) => m.title).sort(), ['已存在卡', '应入库'].sort());
      assert.deepEqual(dst.listProjects({ includeArchived: true }), []);
      assert.equal(res.importedMemories, 1);
      assert.equal(res.importedProjects, 0);
      dst.close();
    });
  }

  // =====================================================================
  // 2g. I1 AI organizer 基础：预设 / URL / 网络 / 密钥 / 脱敏 / 截断（SPEC 3.1-3.4）
  // =====================================================================
  {
    const {
      AI_PRESETS, AI_KEY_KV, resolveChatCompletionsUrl, redactSecretsForLLM,
      prepareTranscriptForLLM, AiOrganizer,
    } = require(path.join(ROOT, 'src/main/ai-organizer'));

    await t('2g AI 预设', '4 个内置预设与 SPEC 3.1 完全一致', () => {
      assert.deepEqual(AI_PRESETS, [
        { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', needKey: true },
        { id: 'gemini', label: 'Gemini Flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', needKey: true },
        { id: 'openai', label: 'OpenAI 兼容 / 中转', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', needKey: true },
        { id: 'ollama', label: '本地 Ollama（免 Key）', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', needKey: false },
      ]);
    });

    await t('2g URL', 'resolveChatCompletionsUrl：裸 origin 补 /v1，已有路径补 /chat/completions，已完整不重复', () => {
      const cases = [
        ['https://api.deepseek.com', 'https://api.deepseek.com/v1/chat/completions'],
        [' https://api.deepseek.com/ ', 'https://api.deepseek.com/v1/chat/completions'],
        ['https://api.deepseek.com/v1/', 'https://api.deepseek.com/v1/chat/completions'],
        ['https://generativelanguage.googleapis.com/v1beta/openai', 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'],
        ['https://api.openai.com/v1/chat/completions', 'https://api.openai.com/v1/chat/completions'],
        ['https://api.openai.com/v1/chat/completions/', 'https://api.openai.com/v1/chat/completions'],
        ['http://127.0.0.1:11434', 'http://127.0.0.1:11434/v1/chat/completions'],
        ['http://127.0.0.1:11434/v1', 'http://127.0.0.1:11434/v1/chat/completions'],
        ['', ''],
      ];
      for (const [input, expected] of cases) assert.equal(resolveChatCompletionsUrl(input), expected, input);
    });

    await t('2g 脱敏', 'redactSecretsForLLM 覆盖 sk-/AIza/ghp_/github_pat_/AKIA/xox/Bearer/私钥块且幂等', () => {
      const privateKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0123456789\n-----END RSA PRIVATE KEY-----';
      const raw = [
        'key sk-abcdefghijklmnop1234 end',
        'google AIzaSyA1234567890abcdefghijklmnopqrstu end',
        'github ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 end',
        'fine github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 end',
        'aws AKIAIOSFODNN7EXAMPLE end',
        // 运行时拼接，避免假令牌字面量触发 GitHub 推送保护
        `slack ${['xoxb', '123456789012', 'abcdefghijklmnop'].join('-')} end`,
        'auth Bearer abcdefghijklmnopqrstuvwxyz.0123456789 end',
        privateKey,
        '普通正文保持不变',
      ].join('\n');
      const out = redactSecretsForLLM(raw);
      assert.match(out, /\[REDACTED_KEY\]/);
      assert.match(out, /\[REDACTED_TOKEN\]/);
      assert.match(out, /\[REDACTED_PRIVATE_KEY\]/);
      for (const secret of ['sk-abcdefghijklmnop1234', 'AIzaSyA1234567890abcdefghijklmnopqrstu', 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'github_pat_11ABCDEFG0123456789_', 'AKIAIOSFODNN7EXAMPLE', 'xoxb-123456789012', 'Bearer abcdefghijklmnopqrstuvwxyz']) {
        assert.ok(!out.includes(secret), `未脱敏: ${secret}`);
      }
      assert.match(out, /普通正文保持不变/);
      assert.equal(redactSecretsForLLM(out), out, '脱敏应幂等');
    });

    await t('2g 脱敏', '本地 messages 原文不因脱敏/截断而改变', () => {
      const store = freshStore();
      const raw = '我的 Key 是 sk-abcdefghijklmnop1234，请勿外传。';
      const { id } = store.upsertConversation({
        source: 'claude-code',
        externalId: 'ai-redact-1',
        ingestMethod: 'local',
        messages: [
          { role: 'user', content: raw },
          { role: 'assistant', content: '收到，已记录。' },
        ],
      });
      const rows = () => msgs(store, id).map((m) => `${m.role}:${m.content}`);
      const before = rows();
      const out = prepareTranscriptForLLM(msgs(store, id).map((m) => ({ role: m.role, content: m.content })));
      assert.match(out, /\[REDACTED_KEY\]/);
      assert.ok(!out.includes('sk-abcdefghijklmnop1234'));
      assert.deepEqual(rows(), before);
      assert.equal(store.db.prepare('SELECT content FROM messages WHERE conversation_id = ? ORDER BY seq LIMIT 1').get(id).content, raw);
      store.close();
    });

    await t('2g 截断', 'prepareTranscriptForLLM：12000 边界原样/截断，4500 头 + 提示 + 7000 尾且严格 <= maxChars', () => {
      const prefix = '[用户] ';
      const exactContent = 'x'.repeat(12000 - prefix.length);
      const exact = prepareTranscriptForLLM([{ role: 'user', content: exactContent }]);
      assert.equal(exact.length, 12000);
      assert.doesNotMatch(exact, /中间省略/);

      const longContent = '头'.repeat(4500) + '中'.repeat(20000) + '尾'.repeat(7000);
      const out = prepareTranscriptForLLM([{ role: 'user', content: longContent }]);
      assert.ok(out.length <= 12000, `实际 ${out.length}`);
      const fullText = prefix + longContent;
      assert.ok(out.startsWith(fullText.slice(0, 4500)));
      assert.ok(out.endsWith('尾'.repeat(7000)));
      assert.match(out, /中间省略 \d+ 字/);
      assert.ok(out.length < exact.length);

      const overContent = 'x'.repeat(12000 - prefix.length + 1);
      const over = prepareTranscriptForLLM([{ role: 'user', content: overContent }]);
      assert.ok(over.length <= 12000);
      assert.match(over, /中间省略 501 字/);

      const tiny = prepareTranscriptForLLM([{ role: 'user', content: 'y'.repeat(5000) }], 1000);
      assert.ok(tiny.length <= 1000);
      assert.ok(tiny.startsWith(prefix));
    });

    await t('2g 密钥', 'apiKey 落盘不是明文（纯 Node 用 b64:），getPublicState 无 apiKey 且 keyHint 掩码', () => {
      const store = freshStore();
      const key = 'sk-1234567890abcdef';
      const org = new AiOrganizer({ store });
      const state = org.saveConfig({ provider: 'deepseek', enabled: true, apiKey: key });
      for (const row of store.db.prepare('SELECT k, v FROM kv').all()) {
        assert.ok(!String(row.v).includes(key), `${row.k} 不得明文保存 Key`);
      }
      assert.match(store.getKv(AI_KEY_KV), /^b64:/);
      assert.ok(!('apiKey' in state));
      assert.ok(!JSON.stringify(state).includes(key));
      assert.equal(state.hasKey, true);
      assert.match(state.keyHint, /••••/);
      assert.ok(!state.keyHint.includes(key));
      assert.ok(state.keyHint.endsWith('cdef'));

      const org2 = new AiOrganizer({ store });
      assert.equal(org2.getPublicState().hasKey, true);
      assert.equal(org2.getApiKey(), key);
      store.close();
    });

    await t('2g 密钥', 'safeStorage 可用时以 enc: 加密落盘，读取解密且公开状态不含明文', () => {
      const store = freshStore();
      const electron = {
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
          decryptString: (b) => Buffer.from(b).toString('utf8').replace(/^enc:/, ''),
        },
      };
      const key = 'sk-encrypted-987654';
      const org = new AiOrganizer({ store, electron });
      org.saveConfig({ apiKey: key, enabled: true });
      assert.match(store.getKv(AI_KEY_KV), /^enc:/);
      assert.equal(org.getApiKey(), key);
      assert.equal(org.getPublicState().hasKey, true);
      assert.ok(!JSON.stringify(org.getPublicState()).includes(key));
      store.close();
    });

    await t('2g 状态', 'getPublicState 字段与 SPEC 3.3 一致，默认 deepseek/未配置，配置可跨实例恢复', () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      const s = org.getPublicState();
      assert.deepEqual(Object.keys(s), [
        'enabled', 'provider', 'baseUrl', 'apiMode', 'reasoningEffort', 'model', 'hasKey', 'keyHint',
        'statusText', 'statusOk', 'unorganizedCount', 'organizing',
      ]);
      assert.equal(s.enabled, false);
      assert.equal(s.provider, 'deepseek');
      assert.equal(s.baseUrl, 'https://api.deepseek.com/v1');
      assert.equal(s.apiMode, 'chat_completions');
      assert.equal(s.reasoningEffort, '', '默认不传档位：空串与 none 严格区分');
      assert.equal(s.model, 'deepseek-chat');
      assert.equal(s.hasKey, false);
      assert.equal(s.keyHint, '');
      assert.equal(s.statusText, '未配置');
      assert.equal(s.statusOk, false);
      assert.equal(s.unorganizedCount, 0);
      assert.equal(s.organizing, false);

      const key = 'AIzaSyA1234567890abcdefghijklmnopqrstu';
      org.saveConfig({ enabled: true, provider: 'gemini', apiKey: key });
      assert.equal(org.getPublicState().provider, 'gemini');
      assert.equal(org.getPublicState().baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
      assert.equal(org.getPublicState().model, 'gemini-2.5-flash');
      assert.equal(org.getPublicState().statusText, '已就绪');

      const org2 = new AiOrganizer({ store });
      assert.equal(org2.getPublicState().provider, 'gemini');
      assert.equal(org2.getPublicState().hasKey, true);
      assert.equal(org2.getApiKey(), key);

      // apiMode 落盘并跨实例恢复（AC2.1）
      org.saveConfig({ apiMode: 'responses' });
      assert.equal(org.getPublicState().apiMode, 'responses');
      const org3 = new AiOrganizer({ store });
      assert.equal(org3.getPublicState().apiMode, 'responses');
      store.close();
    });

    const seen = [];
    const mock = await new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(body); } catch { parsed = null; }
          seen.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
          const headers = { 'Content-Type': 'application/json', Connection: 'close' };
          if (req.headers.authorization === 'Bearer bad-key-123456') {
            res.writeHead(401, headers);
            res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
            return;
          }
          res.writeHead(200, headers);
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    });
    const mockBase = `http://127.0.0.1:${mock.port}/v1`;

    await t('2g 网络', 'testConfig 本地 Mock 成功：ok/latencyMs、Bearer 头、Content-Type 与 POST 路径正确', async () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      const r = await org.testConfig({ provider: 'openai', baseUrl: mockBase, model: 'mock-model', apiKey: 'good-key-123456', enabled: true });
      assert.equal(r.ok, true);
      assert.equal(r.error, undefined);
      assert.ok(Number.isFinite(r.latencyMs) && r.latencyMs >= 0);
      const req = seen[seen.length - 1];
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer good-key-123456');
      assert.match(req.headers['content-type'], /^application\/json/);
      assert.equal(req.body.model, 'mock-model');
      assert.ok(Array.isArray(req.body.messages) && req.body.messages.length === 1);
      assert.equal(org.getPublicState().statusOk, true);
      assert.match(org.getPublicState().statusText, /^连接正常 · \d+ms$/);
      store.close();
    });

    await t('2g 网络', 'testConfig 对 Mock 401 返回 ok=false、error 含 401，状态置错', async () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      const r = await org.testConfig({ provider: 'openai', baseUrl: mockBase, model: 'm', apiKey: 'bad-key-123456', enabled: true });
      assert.equal(r.ok, false);
      assert.match(r.error, /401/);
      assert.ok(Number.isFinite(r.latencyMs) && r.latencyMs >= 0);
      assert.equal(org.getPublicState().statusOk, false);
      assert.match(org.getPublicState().statusText, /401/);
      assert.equal(org.getPublicState().hasKey, true);
      store.close();
    });

    await t('2g 密钥', '掩码/空 Key 自动复用旧 Key，clearKey 清空且请求不再带 Authorization', async () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      org.saveConfig({ provider: 'openai', baseUrl: mockBase, model: 'm', apiKey: 'reuse-key-123456', enabled: true });
      await org.testConfig({ apiKey: 'sk-••••3456' });
      assert.equal(seen[seen.length - 1].headers.authorization, 'Bearer reuse-key-123456');
      await org.testConfig({ apiKey: '' });
      assert.equal(seen[seen.length - 1].headers.authorization, 'Bearer reuse-key-123456');
      await org.testConfig({});
      assert.equal(seen[seen.length - 1].headers.authorization, 'Bearer reuse-key-123456');

      const cleared = org.saveConfig({ clearKey: true });
      assert.equal(cleared.hasKey, false);
      assert.equal(cleared.keyHint, '');
      await org.testConfig({});
      assert.equal(seen[seen.length - 1].headers.authorization, undefined);
      store.close();
    });

    await t('2g 网络', '回环走 globalThis.fetch（忽略 electron.net.fetch）；公网优先 electron.net.fetch；fetchImpl 最高优先', async () => {
      const store1 = freshStore();
      const throwingElectron = { net: { fetch: async () => { throw new Error('不应使用 electron.net.fetch'); } } };
      const org = new AiOrganizer({ store: store1, electron: throwingElectron });
      org.saveConfig({ provider: 'openai', baseUrl: mockBase, model: 'm', apiKey: 'loop-key-123456' });
      assert.equal(await org.callChat([{ role: 'user', content: 'ping' }]), 'OK');

      const store2 = freshStore();
      let netUrl = '';
      const electron = {
        net: {
          fetch: async (url) => {
            netUrl = url;
            return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'NET' } }] }) };
          },
        },
      };
      const publicOrg = new AiOrganizer({ store: store2, electron });
      publicOrg.saveConfig({ provider: 'openai', baseUrl: 'https://example.com/v1', model: 'm' });
      assert.equal(await publicOrg.callChat([{ role: 'user', content: 'ping' }]), 'NET');
      assert.equal(netUrl, 'https://example.com/v1/chat/completions');

      const store3 = freshStore();
      let injected = 0;
      const injectedOrg = new AiOrganizer({
        store: store3,
        electron,
        fetchImpl: async () => {
          injected++;
          return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'STUB' } }] }) };
        },
      });
      injectedOrg.saveConfig({ provider: 'openai', baseUrl: mockBase, model: 'm' });
      assert.equal(await injectedOrg.callChat([{ role: 'user', content: 'ping' }]), 'STUB');
      assert.equal(injected, 1);

      store1.close();
      store2.close();
      store3.close();
    });

    await new Promise((resolve) => {
      mock.server.close(resolve);
      if (typeof mock.server.closeAllConnections === 'function') mock.server.closeAllConnections();
    });
  }

  // =====================================================================
  // 2g2. T3：双协议 URL 规范化 / 智能对齐 / 只读获取模型 / 防旧 Key 跨站（AC2.2 / AC3.1 / AC3.2）
  // =====================================================================
  {
    const {
      buildEndpoint, buildModelsUrl, normalizeOrigin, normalizeApiMode,
      apiModeFromBaseUrl, apiModeFromEndpointTypes, apiModeForPreset, alignApiMode,
      resolveChatCompletionsUrl, DEFAULT_API_MODE, AiOrganizer,
    } = require(path.join(ROOT, 'src/main/ai-organizer'));

    await t('2g2 URL', 'buildEndpoint：裸域名 / 已有路径 / 尾部 # 锁定 / ?api-version= 不重复拼路径', () => {
      const cases = [
        ['https://api.deepseek.com', 'chat_completions', 'https://api.deepseek.com/v1/chat/completions'],
        ['https://api.deepseek.com', 'responses', 'https://api.deepseek.com/v1/responses'],
        [' https://host/v1/ ', 'responses', 'https://host/v1/responses'],
        ['https://host/v1', 'chat_completions', 'https://host/v1/chat/completions'],
        ['http://127.0.0.1:11434', 'chat_completions', 'http://127.0.0.1:11434/v1/chat/completions'],
        // 末尾 # 锁定：裸域名禁补 /v1，直接拼协议后缀
        ['https://host#', 'chat_completions', 'https://host/chat/completions'],
        ['https://host#', 'responses', 'https://host/responses'],
        // 末尾 # 锁定：已有非根路径 100% 原样锁定（切协议也不追加后缀）
        ['https://host/custom/endpoint#', 'chat_completions', 'https://host/custom/endpoint'],
        ['https://host/custom/endpoint#', 'responses', 'https://host/custom/endpoint'],
        ['https://host/v1/chat/completions#', 'responses', 'https://host/v1/chat/completions'],
        // 无 #：已有 /chat/completions 或 /responses 结尾先剥离再补当前协议后缀
        ['https://host/v1/chat/completions', 'responses', 'https://host/v1/responses'],
        ['https://host/v1/responses', 'chat_completions', 'https://host/v1/chat/completions'],
        ['https://host/v1/chat/completions/', 'chat_completions', 'https://host/v1/chat/completions'],
        // ?api-version= 查询串：保留且不重复拼 /chat/completions
        ['https://host/openai/deployments/d/chat/completions?api-version=2024-02-01', 'chat_completions',
          'https://host/openai/deployments/d/chat/completions?api-version=2024-02-01'],
        ['https://host/openai/deployments/d?api-version=2024-02-01', 'chat_completions',
          'https://host/openai/deployments/d/chat/completions?api-version=2024-02-01'],
        ['https://host/openai/deployments/d?api-version=2024-02-01', 'responses',
          'https://host/openai/deployments/d/responses?api-version=2024-02-01'],
        // 非法模式回退 chat_completions；非法地址返回空串
        ['https://host', 'bogus', 'https://host/v1/chat/completions'],
        ['', 'chat_completions', ''],
        ['ftp://host/v1', 'chat_completions', ''],
        ['not a url', 'responses', ''],
      ];
      for (const [input, mode, expected] of cases) {
        assert.equal(buildEndpoint(input, mode), expected, `${input} @ ${mode}`);
      }
      // 旧导出保留且与 buildEndpoint 等价
      assert.equal(resolveChatCompletionsUrl('https://host/v1'), buildEndpoint('https://host/v1', 'chat_completions'));
      assert.equal(normalizeApiMode('bogus'), DEFAULT_API_MODE);
      assert.equal(normalizeApiMode('responses'), 'responses');
    });

    await t('2g2 URL', 'buildModelsUrl：基于同一 pathname 推导 /models；末尾 # 的裸域名不补 /v1，无 # 的裸域名补 /v1/models', () => {
      const cases = [
        ['https://host', 'https://host/v1/models'],
        ['https://host/v1', 'https://host/v1/models'],
        // 末尾 # 锁定与协议后缀一致：裸域名禁补 /v1
        ['https://host#', 'https://host/models'],
        ['https://host/#', 'https://host/models'],
        ['https://host/?api-version=1#', 'https://host/models?api-version=1'],
        // 已有非根路径：锁定 / 非锁定都按同一 pathname 推导
        ['https://host/v1/chat/completions', 'https://host/v1/models'],
        ['https://host/v1/responses?api-version=1', 'https://host/v1/models?api-version=1'],
        ['https://host/custom/endpoint#', 'https://host/custom/endpoint/models'],
        ['https://generativelanguage.googleapis.com/v1beta/openai', 'https://generativelanguage.googleapis.com/v1beta/openai/models'],
        ['', ''],
        ['not a url', ''],
      ];
      for (const [input, expected] of cases) assert.equal(buildModelsUrl(input), expected, input);
      // 锁定（#）与否只影响「裸域名是否补 /v1」，两者共用同一 pathname
      assert.equal(buildModelsUrl('https://host#'), 'https://host/models');
      assert.equal(buildModelsUrl('https://host'), 'https://host/v1/models');
    });

    await t('2g2 URL', '渲染层接口地址纯函数与主进程同规则（AI_ENDPOINT_PURE 区块逐条对照）', () => {
      const vm = require('node:vm');
      const src = fs.readFileSync(path.join(ROOT, 'src/renderer/memory.js'), 'utf8');
      const block = /\/\* AI_ENDPOINT_PURE_BEGIN[\s\S]*?\/\* AI_ENDPOINT_PURE_END \*\//.exec(src);
      assert.ok(block, 'memory.js 应保留 AI_ENDPOINT_PURE_BEGIN / END 纯函数区块标记');
      const ui = vm.runInNewContext(
        `${block[0]}\n;({ aiEndpointUrl, aiModeFromUrl, aiModeForPreset, aiModeFromModelTypes, aiOrigin })`,
        { URL }, { filename: 'memory-ai-endpoint.js' },
      );
      const urls = [
        'https://api.deepseek.com', 'https://api.deepseek.com/v1', 'http://127.0.0.1:11434',
        'https://host/v1/', 'https://host#', 'https://host/#', 'https://host/v1/chat/completions#',
        'https://host/custom/endpoint#', 'https://host/v1/chat/completions', 'https://host/v1/responses',
        'https://host/openai/deployments/d?api-version=2024-02-01',
        'https://host/openai/deployments/d/chat/completions?api-version=2024-02-01',
        'https://generativelanguage.googleapis.com/v1beta/openai', '', '   ', 'not a url', 'ftp://host/v1',
      ];
      for (const url of urls) {
        for (const mode of ['chat_completions', 'responses']) {
          assert.equal(ui.aiEndpointUrl(url, mode), buildEndpoint(url, mode), `${url} @ ${mode}`);
          assert.equal(ui.aiModeFromUrl(url, mode), apiModeFromBaseUrl(url, mode), `对齐 ${url} @ ${mode}`);
        }
        assert.equal(ui.aiOrigin(url), normalizeOrigin(url), `同源 ${url}`);
      }
      for (const types of [[], ['openai'], ['openai-response'], ['openai', 'openai-response'], ['bogus']]) {
        for (const mode of ['chat_completions', 'responses']) {
          assert.equal(ui.aiModeFromModelTypes(types, mode), apiModeFromEndpointTypes(types, mode), `${types} @ ${mode}`);
        }
      }
      for (const id of ['deepseek', 'gemini', 'ollama', 'openai', '']) {
        assert.equal(ui.aiModeForPreset(id, 'responses'), apiModeForPreset(id, 'responses'), id);
        assert.equal(ui.aiModeForPreset(id, 'chat_completions'), apiModeForPreset(id, 'chat_completions'), id);
      }
    });

    await t('2g2 同源', 'normalizeOrigin：协议 + 主机 + 端口归一，非法地址返回空串', () => {
      assert.equal(normalizeOrigin('https://API.Example.com/v1'), 'https://api.example.com');
      assert.equal(normalizeOrigin('https://api.example.com:443/v1'), 'https://api.example.com');
      assert.equal(normalizeOrigin('http://api.example.com:80/v1'), 'http://api.example.com');
      assert.equal(normalizeOrigin('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434');
      assert.equal(normalizeOrigin('https://api.example.com#'), 'https://api.example.com');
      assert.notEqual(normalizeOrigin('https://api.example.com/v1'), normalizeOrigin('https://api.example.com:8443/v1'));
      for (const bad of ['', '   ', '://bad', 'ftp://api.example.com', 'not a url']) {
        assert.equal(normalizeOrigin(bad), '', bad);
      }
    });

    await t('2g2 对齐', '双向智能对齐：URL 后缀 / supported_endpoint_types / 预设胶囊，未返回端点类型不盲切', () => {
      assert.equal(apiModeFromBaseUrl('https://h/v1/responses', 'chat_completions'), 'responses');
      assert.equal(apiModeFromBaseUrl('https://h/v1/chat/completions', 'responses'), 'chat_completions');
      assert.equal(apiModeFromBaseUrl('https://h/v1', 'responses'), 'responses', '无后缀保持当前模式');
      assert.equal(apiModeFromBaseUrl('https://h/v1/responses?x=1', 'chat_completions'), 'responses');

      assert.equal(apiModeFromEndpointTypes(['openai-response'], 'chat_completions'), 'responses');
      assert.equal(apiModeFromEndpointTypes(['openai'], 'responses'), 'chat_completions');
      assert.equal(apiModeFromEndpointTypes(['openai', 'openai-response'], 'responses'), 'responses', '两种都支持时不盲切');
      assert.equal(apiModeFromEndpointTypes([], 'responses'), 'responses', '未返回端点类型时保持原模式');
      assert.equal(apiModeFromEndpointTypes([], 'chat_completions'), 'chat_completions');

      for (const id of ['deepseek', 'gemini', 'ollama']) {
        assert.equal(apiModeForPreset(id, 'responses'), 'chat_completions', id);
      }
      assert.equal(apiModeForPreset('openai', 'responses'), 'responses', 'OpenAI 兼容 / 中转不强制切换');

      assert.equal(alignApiMode({ provider: 'ollama', presetTouched: true, currentMode: 'responses' }), 'chat_completions');
      assert.equal(alignApiMode({ baseUrl: 'https://relay.test/v1', currentMode: 'responses' }), 'responses', '第三方中转不按模型名盲切');
      assert.equal(alignApiMode({ baseUrl: 'https://relay.test/v1', endpointTypes: ['openai'], currentMode: 'responses' }), 'chat_completions');
      assert.equal(alignApiMode({ baseUrl: 'https://relay.test/v1/responses', currentMode: 'chat_completions' }), 'responses');
    });

    await t('2g2 对齐', 'saveConfig：默认 chat_completions，按 URL 后缀与预设胶囊自动对齐并落盘', () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      assert.equal(org.getPublicState().apiMode, 'chat_completions');

      org.saveConfig({ baseUrl: 'https://relay.test/v1/responses' });
      assert.equal(org.getPublicState().apiMode, 'responses');
      org.saveConfig({ baseUrl: 'https://relay.test/v1/chat/completions' });
      assert.equal(org.getPublicState().apiMode, 'chat_completions');
      org.saveConfig({ apiMode: 'responses' });
      assert.equal(org.getPublicState().apiMode, 'responses');
      // 预设胶囊（DeepSeek / Gemini Flash / 本地 Ollama）切回 chat_completions
      for (const id of ['deepseek', 'gemini', 'ollama']) {
        org.saveConfig({ apiMode: 'responses' });
        org.saveConfig({ provider: id });
        assert.equal(org.getPublicState().apiMode, 'chat_completions', id);
      }
      store.close();
    });

    // -------- 本地 Mock：/models 只认 Bearer，POST 探针恒成功 --------
    const startMock = () => new Promise((resolve, reject) => {
      const seen = [];
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(body); } catch { parsed = null; }
          seen.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
          const headers = { 'Content-Type': 'application/json', Connection: 'close' };
          const isModels = req.method === 'GET' && /\/models$/.test(req.url.split('?')[0]);
          if (isModels) {
            if (!req.headers.authorization) {
              res.writeHead(401, headers);
              res.end(JSON.stringify({ error: { message: 'no api key' } }));
              return;
            }
            const responsesOnly = req.url.startsWith('/resp');
            const data = responsesOnly
              ? [{ id: 'resp-model', object: 'model', supported_endpoint_types: ['openai-response'] }]
              : [{ id: 'mock-chat', object: 'model', supported_endpoint_types: ['openai'] }, { id: 'mock-reasoner', object: 'model' }];
            res.writeHead(200, headers);
            res.end(JSON.stringify({ object: 'list', data }));
            return;
          }
          if (req.method === 'POST') {
            res.writeHead(200, headers);
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
            return;
          }
          res.writeHead(404, headers);
          res.end('{}');
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        resolve({ server, seen, originBase: `http://127.0.0.1:${port}`, base: `http://127.0.0.1:${port}/v1` });
      });
    });
    const mockA = await startMock();
    const mockB = await startMock();
    const lastSeen = (m) => m.seen[m.seen.length - 1];
    // AC4.1 起 fetchAiModels 会对回环地址追加 POST /api/show 探测，取模型列表请求必须过滤而不是取「最后一条」
    const lastModelsReq = (m) => [...m.seen].reverse().find((s) => s.method === 'GET' && /\/models$/.test(s.url.split('?')[0]));

    await t('2g2 模型', 'fetchAiModels 只读：返回 id / endpointTypes / raw，不调用 saveConfig 污染运行态', async () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      org.saveConfig({ provider: 'openai', baseUrl: mockA.base, model: 'mock-model', apiKey: 'key-A-1234567890', enabled: true });
      const before = org.getPublicState();

      const r = await org.fetchAiModels({ provider: 'openai', baseUrl: mockA.base });
      assert.equal(r.ok, true);
      assert.equal(r.error, '');
      assert.equal(r.modelsUrl, `${mockA.base}/models`);
      assert.equal(r.baseUrl, mockA.base);
      assert.equal(r.count, 2);
      assert.deepEqual(r.models.map((m) => m.id), ['mock-chat', 'mock-reasoner']);
      assert.deepEqual(r.models[0].endpointTypes, ['openai']);
      assert.deepEqual(r.models[1].endpointTypes, []);
      assert.equal(r.models[0].raw.object, 'model', '保留原始元数据供后续档位识别');
      assert.equal(r.apiMode, 'chat_completions', '仅 openai 端点类型 → chat_completions');
      assert.equal(lastModelsReq(mockA).method, 'GET');
      assert.equal(lastModelsReq(mockA).url, '/v1/models');
      assert.equal(lastModelsReq(mockA).headers.authorization, 'Bearer key-A-1234567890', '同源复用库内 Key');

      // 只读：配置与密钥完全不变
      const after = org.getPublicState();
      assert.deepEqual(after, before);
      assert.equal(org.getApiKey(), 'key-A-1234567890');
      assert.equal(lastModelsReq(mockA).body, null, 'GET 不带请求体');
      store.close();
    });

    await t('2g2 模型', 'fetchAiModels：/models 仅含 openai-response 时反推 responses，传递给后续档位识别', async () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      org.saveConfig({ provider: 'openai', baseUrl: `${mockA.originBase}/resp/v1`, model: 'm', apiKey: 'key-R-1234567890' });
      const r = await org.fetchAiModels({ baseUrl: `${mockA.originBase}/resp/v1` });
      assert.equal(r.ok, true);
      assert.deepEqual(r.models.map((m) => m.id), ['resp-model']);
      assert.deepEqual(r.models[0].endpointTypes, ['openai-response']);
      assert.equal(r.modelsUrl, `${mockA.originBase}/resp/v1/models`);
      assert.equal(r.apiMode, 'responses');
      store.close();
    });

    await t('2g2 密钥', 'fetchAiModels：草稿 key 为空且域名变化时不复用旧 Key，显式新 Key 才发送', async () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      org.saveConfig({ provider: 'openai', baseUrl: mockA.base, model: 'm', apiKey: 'key-A-1234567890', enabled: true });
      const before = org.getPublicState();

      const cross = await org.fetchAiModels({ provider: 'openai', baseUrl: mockB.base });
      assert.equal(cross.ok, false, '新域名没有旧 Key，Mock 返回 401');
      assert.match(cross.error, /401/);
      assert.equal(lastModelsReq(mockB).headers.authorization, undefined, '绝不复用旧域名 Key');
      assert.deepEqual(org.getPublicState(), before, '只读调用不得改动配置 / 密钥');

      const explicit = await org.fetchAiModels({ provider: 'openai', baseUrl: mockB.base, apiKey: 'key-B-1234567890' });
      assert.equal(explicit.ok, true);
      assert.equal(lastModelsReq(mockB).headers.authorization, 'Bearer key-B-1234567890');
      assert.equal(org.getApiKey(), 'key-A-1234567890', '草稿 Key 绝不落盘');
      assert.equal(org.getPublicState().baseUrl, mockA.base);
      store.close();
    });

    await t('2g2 密钥', 'saveConfig / testConfig：域名变更且未显式新 Key 时不把旧域名 Key 发往新域名', async () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      org.saveConfig({ provider: 'openai', baseUrl: mockA.base, model: 'm', apiKey: 'key-A-1234567890', enabled: true });
      assert.equal(org.getPublicState().hasKey, true);

      // 同域名改路径：仍复用旧 Key
      await org.testConfig({ baseUrl: mockA.base });
      assert.equal(lastSeen(mockA).headers.authorization, 'Bearer key-A-1234567890');

      // 域名变更 + 空 Key：库内旧 Key 被清空，探针不带 Authorization
      const afterSwitch = org.saveConfig({ baseUrl: mockB.base });
      assert.equal(afterSwitch.hasKey, false, '域名变更后不得继续持有旧域名 Key');
      assert.equal(org.getApiKey(), '');
      await org.testConfig({});
      assert.equal(lastSeen(mockB).headers.authorization, undefined);

      // 掩码占位 + 域名变更：同样不复用
      org.saveConfig({ baseUrl: mockB.base, apiKey: 'key-B-1234567890' });
      assert.equal(org.getPublicState().hasKey, true);
      const masked = org.saveConfig({ baseUrl: mockA.base, apiKey: 'sk-••••3456' });
      assert.equal(masked.hasKey, false);
      await org.testConfig({});
      assert.equal(lastSeen(mockA).headers.authorization, undefined);

      // 显式新 Key：正常保存并使用
      org.saveConfig({ baseUrl: mockA.base, apiKey: 'key-A2-1234567890' });
      await org.testConfig({});
      assert.equal(lastSeen(mockA).headers.authorization, 'Bearer key-A2-1234567890');
      store.close();
    });

    for (const m of [mockA, mockB]) {
      await new Promise((resolve) => {
        m.server.close(resolve);
        if (typeof m.server.closeAllConnections === 'function') m.server.closeAllConnections();
      });
    }
  }

  // =====================================================================
  // 2g3. T5：推理档位识别（AC4.1 第 1 级 / AC4.2 第 2 级 / 三级漏斗）
  // =====================================================================
  {
    const {
      normalizeModelId, familyEfforts, effortsFromModelMeta, effortsFromOllamaShow,
      readCodexModelEfforts, resolveEfforts, AiOrganizer,
    } = require(path.join(ROOT, 'src/main/ai-organizer'));

    await t('2g3 归一化', 'normalizeModelId：剥离 provider/ 前缀、:tag、-202x-xx-xx 日期后缀并小写', () => {
      const cases = [
        ['openai/gpt-5.2-pro', 'gpt-5.2-pro'],
        ['openrouter/anthropic/claude-opus-4-7', 'claude-opus-4-7'],
        ['gpt-5.2:beta', 'gpt-5.2'],
        ['qwen3:8b', 'qwen3'],
        ['gpt-5.2-2025-08-07', 'gpt-5.2'],
        ['openai/gpt-5.2-pro:beta-2025-08-07', 'gpt-5.2-pro'],
        ['  GPT-5.2  ', 'gpt-5.2'],
        ['gpt-5.2-2025-08-07-preview', 'gpt-5.2-2025-08-07-preview'],
        ['', ''],
        ['   ', ''],
        [null, ''],
        [undefined, ''],
      ];
      for (const [input, expected] of cases) assert.equal(normalizeModelId(input), expected, String(input));
    });

    await t('2g3 家族', 'familyEfforts：AC4.2 每条规则至少一个用例，具体变体优先于主家族', () => {
      const cases = [
        // 显式无档位
        ['gpt-4o', []], ['gpt-4o-mini', []], ['o1-mini', []], ['o1-preview', []],
        ['gpt-5-chat-latest', []], ['deepseek-chat', []], ['deepseek-reasoner', []],
        // pro / codex-max 等具体变体
        ['gpt-5.2-pro', ['medium', 'high', 'xhigh']], ['gpt-5.4-pro', ['medium', 'high', 'xhigh']],
        ['gpt-5-pro', ['high']], ['o1-pro', ['high']], ['o3-pro', ['high']],
        ['gpt-5.1-codex-max', ['low', 'medium', 'high', 'xhigh']],
        // GPT-5.x 主家族
        ['gpt-5.2', ['none', 'low', 'medium', 'high', 'xhigh']],
        ['gpt-5.3', ['none', 'low', 'medium', 'high', 'xhigh']],
        ['gpt-5.4', ['none', 'low', 'medium', 'high', 'xhigh']],
        ['gpt-5.2-codex', ['none', 'low', 'medium', 'high', 'xhigh']],
        ['gpt-5.1', ['none', 'low', 'medium', 'high']],
        ['gpt-5', ['minimal', 'low', 'medium', 'high']],
        ['gpt-6', ['low', 'medium', 'high', 'xhigh', 'max']],
        // o 系列
        ['o1', ['low', 'medium', 'high']], ['o3', ['low', 'medium', 'high']], ['o4-mini', ['low', 'medium', 'high']],
        // Gemini
        ['gemini-2.5-flash', ['none', 'low', 'medium', 'high']],
        ['gemini-2.5-pro', ['low', 'medium', 'high']],
        ['gemini-3-flash-preview', ['minimal', 'low', 'medium', 'high']],
        ['gemini-3-pro-preview', ['low', 'medium', 'high']],
        ['gemini-4-pro', ['low', 'medium', 'high']],
        // Claude
        ['claude-opus-4-7', ['low', 'medium', 'high', 'xhigh', 'max']],
        ['claude-opus-4-6', ['low', 'medium', 'high', 'max']],
        ['claude-sonnet-4-6', ['low', 'medium', 'high']],
        ['claude-sonnet-4-5-20250929', ['low', 'medium', 'high']],
        ['claude-3-7-sonnet-20250219', ['low', 'medium', 'high']],
        // 其它家族
        ['grok-3-mini', ['low', 'high']],
        ['deepseek-v4', ['none', 'low', 'medium', 'high', 'max']],
        ['deepseek-flash', ['none', 'low', 'medium', 'high', 'max']],
        ['qwen3:8b', ['none', 'low', 'medium', 'high']],
        ['qwq-32b', ['none', 'low', 'medium', 'high']],
        ['glm-4.5', ['none', 'low', 'medium', 'high']],
        ['glm-z1', ['none', 'low', 'medium', 'high']],
        // 未命中
        ['llama-3.3-70b', null], ['mystery-model', null], ['', null], [null, null],
      ];
      for (const [input, expected] of cases) {
        assert.deepEqual(familyEfforts(input), expected, String(input));
      }
      // 返回值是副本，外部修改不污染规则库
      const copy = familyEfforts('gpt-5.2');
      copy.push('ultra');
      assert.deepEqual(familyEfforts('gpt-5.2'), ['none', 'low', 'medium', 'high', 'xhigh']);
    });

    await t('2g3 元数据', 'effortsFromModelMeta：OpenRouter / Codex 字符串与对象混合 / thinking.levels / mandatory 剔除 none', () => {
      assert.deepEqual(
        effortsFromModelMeta({ reasoning: { supported_efforts: ['low', 'medium', 'high'] } }),
        ['low', 'medium', 'high'],
      );
      assert.deepEqual(
        effortsFromModelMeta({ reasoning: { supported_efforts: ['none', 'low', 'high'], mandatory: true } }),
        ['low', 'high'],
        'mandatory 时剔除 none',
      );
      assert.deepEqual(
        effortsFromModelMeta({ reasoning: { supported_efforts: ['none', 'low'], mandatory: false } }),
        ['none', 'low'],
        '非 mandatory 保留 none',
      );
      assert.deepEqual(
        effortsFromModelMeta({ reasoning: { supported_efforts: ['none'], mandatory: true } }),
        [],
        '只剩 none 被剔除后是显式空档位，不是未知',
      );
      assert.deepEqual(
        effortsFromModelMeta({ supported_reasoning_levels: ['low', 'high'] }),
        ['low', 'high'],
      );
      assert.deepEqual(
        effortsFromModelMeta({ supported_reasoning_levels: [{ effort: 'low' }, { level: 'high' }, 'medium'] }),
        ['low', 'high', 'medium'],
        '字符串与 { effort | level } 对象混合',
      );
      assert.deepEqual(
        effortsFromModelMeta({ supported_reasoning_efforts: [{ effort: 'high' }, 'xhigh'] }),
        ['high', 'xhigh'],
      );
      assert.deepEqual(
        effortsFromModelMeta({ thinking: { levels: ['low', 'medium'] } }),
        ['low', 'medium'],
      );
      assert.deepEqual(
        effortsFromModelMeta({ metadata: { supported_reasoning_levels: ['minimal', 'low'] } }),
        ['minimal', 'low'],
        '兼容 metadata 包装',
      );
      assert.deepEqual(effortsFromModelMeta({ reasoning: { supported_efforts: ['low', 'LOW', 'low'] } }), ['low'], '去重');
      assert.deepEqual(effortsFromModelMeta({ reasoning: { supported_efforts: [] } }), [], '字段存在即权威');
      assert.equal(effortsFromModelMeta({ reasoning: {} }), null);
      assert.equal(effortsFromModelMeta({}), null);
      assert.equal(effortsFromModelMeta(null), null);
      assert.equal(effortsFromModelMeta('gpt-5.2'), null);
    });

    await t('2g3 Ollama', 'effortsFromOllamaShow：thinking.values 字符串直取，布尔数组映射 none/high', () => {
      assert.deepEqual(effortsFromOllamaShow({ thinking: { values: ['low', 'medium', 'high'] } }), ['low', 'medium', 'high']);
      assert.deepEqual(effortsFromOllamaShow({ thinking: { values: [false, true] } }), ['none', 'high']);
      assert.deepEqual(effortsFromOllamaShow({ thinking: { values: [true] } }), ['high']);
      assert.deepEqual(effortsFromOllamaShow({ thinking: { values: [] } }), []);
      assert.equal(effortsFromOllamaShow({ thinking: {} }), null);
      assert.equal(effortsFromOllamaShow({}), null);
      assert.equal(effortsFromOllamaShow(null), null);
    });

    await t('2g3 Codex 缓存', 'readCodexModelEfforts：经 sourceRoots().codex 只读解析 models_cache.json，缺文件/未命中返回 null', () => {
      const codexRoot = sourceRoots().codex;
      assert.equal(codexRoot, process.env.MEM0_CODEX_ROOT, '必须经 paths.sourceRoots() 保持测试隔离');
      const file = path.join(codexRoot, 'models_cache.json');
      fs.mkdirSync(codexRoot, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({
        models: [
          { slug: 'gpt-5.2-codex', supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'] },
          { slug: 'gpt-5.1-codex-max-2025-09-15', supported_reasoning_levels: [{ effort: 'low' }, { level: 'high' }] },
          { slug: 'gpt-4o', supported_reasoning_levels: [] },
        ],
      }));
      assert.deepEqual(readCodexModelEfforts('openai/gpt-5.2-codex:latest'), ['low', 'medium', 'high', 'xhigh']);
      assert.deepEqual(readCodexModelEfforts('gpt-5.1-codex-max'), ['low', 'high'], '缓存条目同样做前缀/日期剥离');
      assert.deepEqual(readCodexModelEfforts('gpt-4o'), [], '缓存里的空数组是显式无档位');
      assert.equal(readCodexModelEfforts('gpt-5.2-pro'), null, '缓存未命中');
      assert.equal(readCodexModelEfforts(''), null);
      // 对象映射结构（以模型 ID 为键）同样支持
      fs.writeFileSync(file, JSON.stringify({ models: { 'gpt-5.3-codex': { supported_reasoning_levels: ['low', 'high'] } } }));
      assert.deepEqual(readCodexModelEfforts('gpt-5.3-codex'), ['low', 'high']);
      // 文件损坏 / 缺失都不得抛错
      fs.writeFileSync(file, '{ not json');
      assert.equal(readCodexModelEfforts('gpt-5.2-codex'), null);
      fs.rmSync(file);
      assert.equal(readCodexModelEfforts('gpt-5.2-codex'), null);
      // 禁止硬编码 os.homedir()：只允许走 paths.sourceRoots()
      const src = fs.readFileSync(path.join(ROOT, 'src/main/ai-organizer.js'), 'utf8');
      assert.ok(!src.includes('homedir'), 'ai-organizer.js 不得使用 os.homedir()');
      assert.match(src, /sourceRoots\(\)/, 'ai-organizer.js 应经 paths.sourceRoots() 读取 Codex 缓存');
    });

    await t('2g3 漏斗', 'resolveEfforts：第 1 级元数据 / Ollama / Codex 优先，否则第 2 级家族，未命中 null', () => {
      assert.deepEqual(resolveEfforts({ modelId: 'gpt-4o', item: { reasoning: { supported_efforts: ['high'] } } }), ['high'], '元数据优先');
      assert.deepEqual(resolveEfforts({ modelId: 'qwen3:8b', ollamaEfforts: [false, true] }), ['none', 'high'], 'Ollama 优先于家族');
      assert.deepEqual(resolveEfforts({ modelId: 'gpt-5.2-codex', codexEfforts: ['minimal'] }), ['minimal'], 'Codex 缓存优先于家族');
      assert.deepEqual(resolveEfforts({ modelId: 'gpt-5.2', item: { supported_reasoning_levels: [] } }), [], '显式空档位不被家族覆盖');
      assert.deepEqual(resolveEfforts({ modelId: 'gpt-5.2-pro' }), ['medium', 'high', 'xhigh'], '落到家族规则');
      assert.deepEqual(resolveEfforts({ modelId: 'gpt-4o' }), [], '显式无档位');
      assert.equal(resolveEfforts({ modelId: 'mystery-model' }), null, '未知返回 null');
      assert.equal(resolveEfforts({}), null);
      assert.deepEqual(resolveEfforts({ modelId: 'gpt-5.2', ollamaEfforts: [] }), [], '空数组是显式无档位，不再下钻');
      assert.deepEqual(resolveEfforts('gpt-5.2-pro'), ['medium', 'high', 'xhigh'], '兼容位置参数调用');
      assert.deepEqual(resolveEfforts('gpt-4o', null, ['high']), ['high'], '位置参数：Ollama 结果优先');
    });

    // -------- 假 fetch：记录调用并按路由返回 JSON --------
    const makeFetch = (routes) => {
      const calls = [];
      const fn = async (url, opts = {}) => {
        const method = opts.method || 'GET';
        const call = {
          url: String(url),
          method,
          headers: opts.headers || {},
          body: opts.body ? JSON.parse(opts.body) : null,
        };
        calls.push(call);
        const route = routes.find(([m, re]) => m === method && re.test(String(url)));
        if (!route) return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
        const out = typeof route[2] === 'function' ? route[2](call) : route[2];
        const status = out && out.status ? out.status : 200;
        const body = out && Object.prototype.hasOwnProperty.call(out, 'body') ? out.body : out;
        return { ok: status < 400, status, json: async () => body };
      };
      fn.calls = calls;
      return fn;
    };

    await t('2g3 接入', 'fetchAiModels：每个模型带 efforts（元数据 > 家族），非回环地址不探测 /api/show', async () => {
      const store = freshStore();
      const fetchImpl = makeFetch([['GET', /\/models$/, {
        object: 'list',
        data: [
          { id: 'anthropic/claude-opus-4-7:beta', reasoning: { supported_efforts: ['none', 'low', 'high'], mandatory: true } },
          { id: 'gpt-5.2-codex', supported_reasoning_levels: [{ effort: 'low' }, 'high'] },
          { id: 'deepseek-chat' },
          { id: 'mystery-model' },
          'gpt-6',
        ],
      }]]);
      const org = new AiOrganizer({ store, fetchImpl });
      const before = org.getPublicState();
      const r = await org.fetchAiModels({ provider: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'key-T5-1234567890' });
      assert.equal(r.ok, true);
      const byId = new Map(r.models.map((m) => [m.id, m]));
      assert.deepEqual(byId.get('anthropic/claude-opus-4-7:beta').efforts, ['low', 'high'], 'mandatory 剔除 none');
      assert.deepEqual(byId.get('gpt-5.2-codex').efforts, ['low', 'high'], 'Codex 字符串与对象混合');
      assert.deepEqual(byId.get('deepseek-chat').efforts, [], '家族显式无档位');
      assert.equal(byId.get('mystery-model').efforts, null, '未知模型 efforts 为 null');
      assert.deepEqual(byId.get('gpt-6').efforts, ['low', 'medium', 'high', 'xhigh', 'max'], '纯字符串模型项也走家族规则');
      assert.equal(fetchImpl.calls.length, 1, '非回环地址绝不探测 /api/show');
      assert.equal(fetchImpl.calls[0].url, 'https://api.example.com/v1/models');
      assert.deepEqual(org.getPublicState(), before, '只读调用不得改动配置');
      store.close();
    });

    await t('2g3 接入', 'fetchAiModels：回环地址逐模型 POST /api/show，thinking.values 优先于家族规则，失败静默降级', async () => {
      const store = freshStore();
      const fetchImpl = makeFetch([
        ['GET', /\/models$/, { data: [{ id: 'qwen3:8b' }, { id: 'llama3.2:latest' }, { id: 'broken:1b' }] }],
        ['POST', /\/api\/show$/, (call) => {
          if (call.body.model === 'qwen3:8b') return { thinking: { values: [false, true] } };
          if (call.body.model === 'llama3.2:latest') return { thinking: { values: ['low', 'medium', 'high'] } };
          return { status: 500, body: { error: 'boom' } };
        }],
      ]);
      const org = new AiOrganizer({ store, fetchImpl });
      const r = await org.fetchAiModels({ provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' });
      assert.equal(r.ok, true);
      const byId = new Map(r.models.map((m) => [m.id, m]));
      assert.deepEqual(byId.get('qwen3:8b').efforts, ['none', 'high'], 'Ollama 原生布尔档位优先于家族规则');
      assert.deepEqual(byId.get('llama3.2:latest').efforts, ['low', 'medium', 'high']);
      assert.equal(byId.get('broken:1b').efforts, null, '/api/show 500 时静默降级到家族（未命中 null）');
      const shows = fetchImpl.calls.filter((c) => c.method === 'POST');
      assert.equal(shows.length, 3, '每个模型一次 /api/show');
      for (const call of shows) {
        assert.equal(call.url, 'http://127.0.0.1:11434/api/show');
        assert.equal(call.headers.Authorization, undefined, 'Ollama 探针不带 Key');
      }
      assert.deepEqual(shows.map((c) => c.body), [{ model: 'qwen3:8b' }, { model: 'llama3.2:latest' }, { model: 'broken:1b' }]);
      store.close();
    });

    await t('2g3 接入', 'fetchAiModels：正文读取永不结束时按超时返回 error，不无限挂起（AC5.4 全周期超时）', async () => {
      const store = freshStore();
      const hung = () => new Promise(() => {});
      // fetch 立刻返回 200，但正文 json()/text() 永不 resolve：超时必须覆盖到正文读完
      const fetchImpl = async () => ({ ok: true, status: 200, json: hung, text: hung });
      const org = new AiOrganizer({ store, fetchImpl });
      const started = Date.now();
      const r = await org.fetchAiModels({ provider: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'key-T8-1234567890' }, { timeoutMs: 80 });
      const elapsed = Date.now() - started;
      assert.equal(r.ok, false, '正文读不完必须判失败');
      assert.deepEqual(r.models, []);
      assert.match(r.error, /超时/, r.error);
      assert.ok(elapsed < 2000, `应在注入的 80ms 超时附近返回，实际 ${elapsed}ms`);
      assert.deepEqual(org.getPublicState(), new AiOrganizer({ store }).getPublicState(), '超时也不得改动配置');

      // 同一超时同样包住 /api/show 的正文读取：回环地址下探测挂起必须收敛（降级到家族规则）
      const orgLoop = new AiOrganizer({
        store,
        fetchImpl: async (url) => (String(url).endsWith('/models')
          ? { ok: true, status: 200, json: async () => ({ data: [{ id: 'mystery-model' }] }) }
          : { ok: true, status: 200, json: hung, text: hung }),
      });
      const loopStart = Date.now();
      const rl = await orgLoop.fetchAiModels({ provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' }, { timeoutMs: 80 });
      assert.equal(rl.ok, true, '单模型档位探测挂起不得拖垮整份模型列表');
      assert.equal(rl.models[0].id, 'mystery-model');
      assert.equal(rl.models[0].efforts, null, '探测超时静默降级，未知模型保持 null');
      assert.ok(Date.now() - loopStart < 2000, '每个模型的 /api/show 都必须被超时包住');
      store.close();
    });

    await t('2g3 单模型', 'resolveModelEfforts：只读按单个模型解析，空模型名报错，不调用 saveConfig', async () => {
      const store = freshStore();
      const fetchImpl = makeFetch([
        ['POST', /\/api\/show$/, { thinking: { values: ['low', 'medium', 'high'] } }],
      ]);
      const org = new AiOrganizer({ store, fetchImpl });
      org.saveConfig({ provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o', apiKey: 'key-T5-1234567890' });
      const before = org.getPublicState();

      const remote = await org.resolveModelEfforts({ provider: 'openai', baseUrl: 'https://api.example.com/v1' }, 'gpt-5.2-pro');
      assert.equal(remote.ok, true);
      assert.equal(remote.modelId, 'gpt-5.2-pro');
      assert.deepEqual(remote.efforts, ['medium', 'high', 'xhigh']);
      assert.equal(remote.error, '');

      const meta = await org.resolveModelEfforts(
        { provider: 'openai', baseUrl: 'https://api.example.com/v1', item: { reasoning: { supported_efforts: ['minimal'] } } },
        'gpt-5.2',
      );
      assert.deepEqual(meta.efforts, ['minimal'], '草稿 item 元数据优先');

      const local = await org.resolveModelEfforts({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' }, 'llama3.2:latest');
      assert.deepEqual(local.efforts, ['low', 'medium', 'high'], 'ollama 预设走 /api/show');
      assert.equal(fetchImpl.calls.filter((c) => c.method === 'POST').length, 1);

      const bad = await org.resolveModelEfforts({}, '   ');
      assert.equal(bad.ok, false);
      assert.equal(bad.efforts, null);
      assert.equal(bad.error, '模型名称无效');

      const unknown = await org.resolveModelEfforts({ provider: 'openai', baseUrl: 'https://api.example.com/v1' }, 'mystery-model');
      assert.equal(unknown.ok, true);
      assert.equal(unknown.efforts, null, '未知返回 null 而非 []');
      assert.deepEqual(org.getPublicState(), before, '只读调用不得改动配置 / 密钥');
      store.close();
    });
  }

  // =====================================================================
  // 2g4. T6：推理档位开放字符串存储与界面接线（AC4.3）
  // =====================================================================
  {
    const { AiOrganizer, normalizeReasoningEffort, AI_CONFIG_KV } = require(path.join(ROOT, 'src/main/ai-organizer'));

    await t('2g4 档位存储', 'reasoningEffort 默认空串；空串 / none / 自定义原样保存并可跨实例恢复', () => {
      const store = freshStore();
      const org = new AiOrganizer({ store });
      assert.equal(org.getPublicState().reasoningEffort, '');
      assert.equal(normalizeReasoningEffort(undefined), '');
      assert.equal(normalizeReasoningEffort(null), '');
      assert.equal(normalizeReasoningEffort(123), '');
      assert.equal(normalizeReasoningEffort({}), '');
      assert.equal(normalizeReasoningEffort('none'), 'none');
      assert.equal(normalizeReasoningEffort(' Ultra-Custom '), ' Ultra-Custom ', '开放字符串不做白名单裁剪');

      assert.equal(org.saveConfig({ reasoningEffort: 'none' }).reasoningEffort, 'none');
      assert.equal(org.getPublicState().reasoningEffort, 'none', '显式 none 必须保留');
      assert.equal(org.saveConfig({ reasoningEffort: 'Ultra-Custom' }).reasoningEffort, 'Ultra-Custom', '任意字符串原样保存');
      assert.equal(new AiOrganizer({ store }).getPublicState().reasoningEffort, 'Ultra-Custom', '落盘并跨实例恢复');

      org.saveConfig({ reasoningEffort: '' });
      assert.equal(org.getPublicState().reasoningEffort, '', '空串 = 默认不传参数');
      assert.notEqual(org.getPublicState().reasoningEffort, 'none', '空串与 none 严格区分');
      assert.equal(new AiOrganizer({ store }).getPublicState().reasoningEffort, '', '空串同样落盘');
      assert.equal(org.saveConfig({ reasoningEffort: null }).reasoningEffort, '', '非字符串归空串');

      // 旧配置没有该字段时安全降级为空串
      store.setKv(AI_CONFIG_KV, JSON.stringify({
        enabled: false, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat', apiMode: 'chat_completions',
      }));
      assert.equal(new AiOrganizer({ store }).getPublicState().reasoningEffort, '');
      store.close();
    });

    await t('2g4 档位界面', 'EMPTY_AI_STATE / 保存 payload / LRU 50 / 记忆键 / 折叠与提示文案静态接线齐全', () => {
      const indexSrc = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      const empty = /const EMPTY_AI_STATE = \{([\s\S]*?)\n\};/.exec(indexSrc);
      assert.ok(empty, 'index.js 应有 EMPTY_AI_STATE');
      assert.match(empty[1], /reasoningEffort:\s*''/);

      const memSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/memory.js'), 'utf8');
      assert.match(memSrc, /reasoningEffort:\s*String\(aiDraft\.reasoningEffort \|\| ''\)/, '保存 payload 必须带 reasoningEffort');
      assert.match(memSrc, /AI_EFFORT_MEMORY_LIMIT\s*=\s*50/, 'LRU 上限 50 条');
      assert.ok(memSrc.includes('}::${aiOrigin(baseUrl)}::${String(model'), '记忆键为 provider::origin::model');
      assert.match(memSrc, /AI_HIGH_EFFORTS\s*=\s*\[[^\]]*'high'[^\]]*'xhigh'[^\]]*'max'[^\]]*'ultra'/, '高消耗档位提示集合');
      assert.ok(memSrc.includes('默认（不指定）'), '无档位模型折叠行文案');
      assert.ok(memSrc.includes('自定义档位'), '折叠行自定义入口');
      assert.ok(memSrc.includes('后台耗时与 Token 消耗更多'), '高消耗档位淡提示');
      assert.ok(memSrc.includes('resolveAiModelEfforts'), '切模型走只读档位解析');
      assert.ok(!memSrc.includes('insertAdjacentHTML'), '严格 CSP：禁止 insertAdjacentHTML');
      assert.doesNotMatch(memSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''), /\.style\./, '严格 CSP：禁止内联样式赋值');
    });
  }

  // =====================================================================
  // 2h. I2 AI 自动整理：双水位线 / 空闲防抖 / 写入红线 / 粘贴拆卡（SPEC 3.5-3.6）
  // =====================================================================
  {
    const {
      AiOrganizer, AI_ENABLE_WATERMARK_KV, NEW_PROJECT_TARGET, AUTO_OLD_PER_TICK,
      isTransientAiError, parseOrganizerJson, splitPastedTextToDrafts,
    } = require(path.join(ROOT, 'src/main/ai-organizer'));

    const aiReply = (over = {}) => ({
      shortTitle: '自动标题',
      summary: '自动摘要',
      decisions: ['自动结论'],
      nextStep: '自动下一步',
      projectMatch: { action: 'none' },
      pitfallCard: null,
      ...over,
    });

    const requests = [];
    let responder = () => aiReply();
    const mockServer = await new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(body); } catch { parsed = null; }
          const item = { method: req.method, url: req.url, headers: req.headers, body: parsed, raw: body };
          requests.push(item);
          let out;
          try { out = responder(parsed, item); } catch (e) { out = { __status: 500, __error: e.message }; }
          const headers = { 'Content-Type': 'application/json', Connection: 'close' };
          if (out && out.__status) {
            res.writeHead(out.__status, headers);
            res.end(JSON.stringify({ error: { message: out.__error || 'mock error' } }));
            return;
          }
          const content = typeof out === 'string' ? out : JSON.stringify(out);
          res.writeHead(200, headers);
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server));
    });
    const mockBase = `http://127.0.0.1:${mockServer.address().port}/v1`;
    const makeOrg = (store, opts = {}) => new AiOrganizer({ store, idleMs: 100, checkIntervalMs: 10, ...opts });
    const enable = (org) => org.saveConfig({
      enabled: true, provider: 'openai', baseUrl: mockBase, model: 'mock-model', apiKey: 'test-key-1234567890',
    });
    const addConv = (store, externalId, contents, updatedAt) => {
      const out = store.upsertConversation({
        source: 'claude-code',
        externalId,
        ingestMethod: 'local',
        createdAt: updatedAt - 1000,
        updatedAt,
        messages: contents.map((content, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content })),
      });
      // T9a：本节检验 AI 整理本身；测试正文很短会被判 trivial，显式标成 chat 保持原用例语义
      store.db.prepare("UPDATE conversations SET ai_kind = 'chat', ai_organized_at = NULL, ai_msg_watermark = 0 WHERE id = ?").run(out.id);
      return out;
    };
    const waitFor = async (fn, timeout = 2000) => {
      const started = Date.now();
      while (!fn()) {
        if (Date.now() - started > timeout) throw new Error('等待超时');
        await sleep(10);
      }
    };

    await t('2h 拆卡', 'splitPastedTextToDrafts：空行/标题/列表项确定性切分，target 只允许合法值', () => {
      const paragraphs = splitPastedTextToDrafts('第一段内容。\n\n第二段内容。', '协作与沟通准则');
      assert.equal(paragraphs.length, 2);
      assert.deepEqual(paragraphs.map((x) => x.title), ['第一段内容', '第二段内容']);
      assert.deepEqual(paragraphs.map((x) => x.body), ['第一段内容。', '第二段内容。']);

      const headings = splitPastedTextToDrafts('## 标题一\n正文一\n\n## 标题二\n正文二', '环境与工作流');
      assert.deepEqual(headings.map((x) => x.title), ['标题一', '标题二']);
      assert.deepEqual(headings.map((x) => x.body), ['正文一', '正文二']);

      const list = splitPastedTextToDrafts('- 要点一：内容一\n- 要点二：内容二', '踩坑与经验库');
      assert.deepEqual(list.map((x) => x.title), ['要点一', '要点二']);
      assert.deepEqual(list.map((x) => x.body), ['内容一', '内容二']);

      const project = splitPastedTextToDrafts('一段笔记', '__new_project__');
      assert.equal(project[0].target, NEW_PROJECT_TARGET);
      for (const d of [...paragraphs, ...headings, ...list, ...project]) {
        assert.ok(MEMORY_GROUPS.includes(d.target) || d.target === NEW_PROJECT_TARGET, d.target);
      }
      assert.deepEqual(splitPastedTextToDrafts('   \n\n  ', '环境与工作流'), []);
    });

    await t('2h 拆卡', 'splitImportWithAI：未启用/无 Key/报错/非数组回退本地，合法数组归一化 target', async () => {
      const store = freshStore();
      const raw = '## 标题\n正文内容';
      const local = splitPastedTextToDrafts(raw, '环境与工作流');
      const org = makeOrg(store);
      const n0 = requests.length;
      assert.deepEqual(await org.splitImportWithAI(raw, '环境与工作流'), local);
      assert.equal(requests.length, n0, '未启用不应请求');

      org.saveConfig({ enabled: true, provider: 'openai', baseUrl: mockBase, model: 'm' });
      assert.deepEqual(await org.splitImportWithAI(raw, '环境与工作流'), local, '无 Key 应回退');
      assert.equal(requests.length, n0, '无 Key 不应请求');

      org.saveConfig({ apiKey: 'test-key-1234567890' });
      responder = () => ({ __status: 500, __error: 'boom' });
      assert.deepEqual(await org.splitImportWithAI(raw, '环境与工作流'), local, '网络报错应回退');

      responder = () => ({ ok: true, notArray: [] });
      assert.deepEqual(await org.splitImportWithAI(raw, '环境与工作流'), local, '非数组应回退');

      responder = () => '```json\n' + JSON.stringify([
        { title: 'A', body: 'a', target: '非法分组' },
        { title: 'B', body: 'b', target: NEW_PROJECT_TARGET },
        { title: '', body: '', target: '环境与工作流' },
      ]) + '\n```';
      const out = await org.splitImportWithAI(raw, '踩坑与经验库');
      assert.deepEqual(out.map((x) => x.title), ['A', 'B']);
      assert.equal(out[0].target, '踩坑与经验库');
      assert.equal(out[1].target, NEW_PROJECT_TARGET);
      store.close();
    });

    await t('2h 围栏', 'parseOrganizerJson 只在开头剥 think 块（整串围栏仍兼容），不再从正文中间截 JSON', () => {
      // AC5.5：extractJsonCandidate 仅锚定字符串开头剥离 think / thought 块
      assert.deepEqual(parseOrganizerJson('```json\n{"a":1}\n```'), { a: 1 }, '整串围栏仍可解析');
      assert.deepEqual(parseOrganizerJson('<think>思考 {"x":1}</think>\n{"a":2}'), { a: 2 }, '开头 think 块被剥离');
      assert.deepEqual(parseOrganizerJson('<thought>a</thought><think>b</think>{"a":3}'), { a: 3 }, '连续多个思考块');
      assert.equal(parseOrganizerJson('说明\n```JSON\n[1,2]\n```\n结尾'), null, '围栏必须首尾锚定，不再中间搜');
      assert.equal(parseOrganizerJson('前言 {"a":2} 后记'), null, '禁止从正文中间截取 JSON');
      assert.equal(parseOrganizerJson('这不是 JSON'), null);
      assert.equal(parseOrganizerJson(''), null);
    });

    await t('2h 水位线', '旧会话只计入 unorganizedCount；organizeOldConversations 按 limit 串行且更新水位', async () => {
      const store = freshStore();
      const base = 1_700_000_000_000;
      const ids = [];
      for (let i = 0; i < 3; i++) ids.push(addConv(store, `old-${i}`, [`旧问题${i}`, `旧回答${i}`], base + i * 1000).id);
      const now = base + 100_000;
      const org = makeOrg(store, { now: () => now, autoOldPerTick: 0 });
      enable(org);
      assert.equal(org.getPublicState().unorganizedCount, 3);
      assert.equal(store.getKv(AI_ENABLE_WATERMARK_KV), String(now));

      responder = () => aiReply({ shortTitle: '旧会话整理标题' });
      const n0 = requests.length;
      await org.checkNow();
      assert.equal(requests.length, n0, '旧会话不能被定时器自动整理');
      assert.equal(org.getPublicState().unorganizedCount, 3);

      const first = await org.organizeOldConversations({ limit: 2 });
      assert.deepEqual(first, { organized: 2, remaining: 1 });
      assert.equal(requests.length, n0 + 2);
      assert.equal(org.getPublicState().unorganizedCount, 1);

      const second = await org.organizeOldConversations({ limit: 2 });
      assert.deepEqual(second, { organized: 1, remaining: 0 });
      for (const id of ids) {
        const row = store.getConversation(id, { limit: 1 });
        assert.equal(row.ai_msg_watermark, 2);
        assert.equal(row.ai_organized_at, now);
        assert.equal(row.summary, '自动摘要');
      }
      store.close();
    });

    await t('2h 水位线', 'organizeOldConversations 中途 enabled 关闭立即停止', async () => {
      const store = freshStore();
      const base = 1_700_000_050_000;
      for (let i = 0; i < 3; i++) addConv(store, `stop-${i}`, [`问题${i}`, `回答${i}`], base + i * 1000);
      const org = makeOrg(store, { now: () => base + 100_000 });
      enable(org);
      responder = () => {
        org.saveConfig({ enabled: false });
        return aiReply();
      };
      const n0 = requests.length;
      const r = await org.organizeOldConversations({ limit: 3 });
      assert.deepEqual(r, { organized: 1, remaining: 2 });
      assert.equal(requests.length, n0 + 1);
      assert.equal(org.getPublicState().enabled, false);
      responder = () => aiReply();
      store.close();
    });

    await t('2h 自动旧会话', '没有新会话时 checkNow 一轮自动整理 5 个旧会话（7 个剩 2）', async () => {
      const store = freshStore();
      const base = 1_700_000_300_000;
      const ids = [];
      for (let i = 0; i < 7; i++) ids.push(addConv(store, `auto-old-${i}`, [`自动问题${i}`, `自动回答${i}`], base + i * 1000).id);
      const now = base + 200_000;
      const org = makeOrg(store, { now: () => now });
      enable(org);
      assert.equal(AUTO_OLD_PER_TICK, 5);
      assert.equal(org.autoOldPerTick, 5, '默认每轮 5 个');
      assert.equal(org.getPublicState().unorganizedCount, 7);

      responder = () => aiReply({ summary: '自动旧会话摘要' });
      const n0 = requests.length;
      assert.equal(await org.checkNow(), 5, '一轮自动整理 5 个旧会话');
      assert.equal(requests.length, n0 + 5);
      assert.equal(org.getPublicState().unorganizedCount, 2, '7 个旧会话一轮后剩 2 个');
      for (const id of ids.slice(0, 5)) {
        const row = store.getConversation(id, { limit: 1 });
        assert.equal(row.ai_organized_at, now);
        assert.equal(Number(row.ai_fail_count), 0);
      }
      for (const id of ids.slice(5)) assert.equal(store.getConversation(id, { limit: 1 }).ai_organized_at, null);
      store.close();
    });

    await t('2h 自动旧会话', '有新会话待整理的那一轮不碰旧会话', async () => {
      const store = freshStore();
      const base = 1_700_000_400_000;
      let now = base + 100_000;
      const org = makeOrg(store, { now: () => now });
      enable(org);
      const old = addConv(store, 'old-b', ['旧问题', '旧回答'], base);
      const freshConv = addConv(store, 'new-b', ['新问题', '新回答'], now + 50);
      now += 200; // 新会话停更满 100ms，进入本轮候选
      responder = () => aiReply({ summary: '新会话摘要' });
      const n0 = requests.length;
      assert.equal(await org.checkNow(), 1);
      assert.equal(requests.length, n0 + 1, '本轮只整理新会话');
      assert.equal(store.getConversation(freshConv.id, { limit: 1 }).ai_organized_at, now);
      assert.equal(store.getConversation(old.id, { limit: 1 }).ai_organized_at, null, '旧会话本轮不动');
      assert.equal(org.getPublicState().unorganizedCount, 1);
      store.close();
    });

    await t('2h 自动旧会话', '非 JSON 连续 3 次后跳过，后面的旧会话能整理；成功后计数清零', async () => {
      assert.equal(AI_MAX_FAILS, 3, '失败上限常量为 3');
      const store = freshStore();
      const base = 1_700_000_500_000;
      const bad = addConv(store, 'fail-old', ['坏会话问题', '坏会话回答'], base);
      const after1 = addConv(store, 'after-old-1', ['后续问题一', '后续回答一'], base + 1000);
      const after2 = addConv(store, 'after-old-2', ['后续问题二', '后续回答二'], base + 2000);
      const now = base + 100_000;
      const org = makeOrg(store, { now: () => now, autoOldPerTick: 1 });
      enable(org);
      assert.equal(org.getPublicState().unorganizedCount, 3);
      const before = store.getConversation(bad.id, { limit: 1 });
      responder = (body) => (JSON.stringify(body).includes('坏会话问题') ? '这不是合法 JSON' : aiReply({ summary: '后续整理成功' }));
      const n0 = requests.length;
      for (let i = 0; i < 3; i++) {
        assert.equal(await org.checkNow(), 0, `第 ${i + 1} 次失败`);
      }
      assert.equal(requests.length, n0 + 3, '失败未满 3 次时每轮只重试排在最前的坏会话');
      const badRow = store.getConversation(bad.id, { limit: 1 });
      assert.equal(Number(badRow.ai_fail_count), 3, '会话自身失败累计 3 次');
      assert.equal(badRow.ai_organized_at, null);
      assert.equal(badRow.updated_at, before.updated_at, '失败计数不改 updated_at');
      assert.equal(badRow.title, before.title, '失败计数不改会话内容');
      assert.equal(org.getPublicState().unorganizedCount, 2, '失败满 3 次不再计入待整理数');
      assert.equal(await org.checkNow(), 1, '跳过坏会话，整理后面的旧会话');
      const row1 = store.getConversation(after1.id, { limit: 1 });
      assert.equal(row1.ai_organized_at, now);
      assert.equal(Number(row1.ai_fail_count), 0);
      assert.equal(await org.checkNow(), 1);
      assert.equal(store.getConversation(after2.id, { limit: 1 }).ai_organized_at, now);
      assert.equal(org.getPublicState().unorganizedCount, 0, '坏会话不再阻塞队列');
      store.close();

      // 失败 1 次后成功：ai_fail_count 清零
      const resetStore = freshStore();
      const resetBase = base + 50_000;
      const flaky = addConv(resetStore, 'flaky-old', ['偶发失败问题', '偶发失败回答'], resetBase);
      const resetOrg = makeOrg(resetStore, { now: () => resetBase + 100_000 });
      enable(resetOrg);
      let attempt = 0;
      responder = () => (++attempt === 1 ? '不是 JSON' : aiReply({ summary: '重试成功' }));
      const m0 = requests.length;
      assert.equal(await resetOrg.checkNow(), 0);
      assert.equal(Number(resetStore.getConversation(flaky.id, { limit: 1 }).ai_fail_count), 1);
      assert.equal(await resetOrg.checkNow(), 1);
      const fixed = resetStore.getConversation(flaky.id, { limit: 1 });
      assert.equal(Number(fixed.ai_fail_count), 0, '成功后失败计数清零');
      assert.equal(fixed.ai_organized_at, resetBase + 100_000);
      assert.equal(requests.length, m0 + 2);
      resetStore.close();
    });

    await t('2h 自动旧会话', '新会话失败 3 次后跳过不堵旧会话；追加消息后计数清零再试一次', async () => {
      const store = freshStore();
      const base = 1_700_000_550_000;
      const oldConv = addConv(store, 'idle-old', ['旧问题', '旧回答'], base);
      let now = base + 100_000;
      const bad = addConv(store, 'idle-bad', ['坏新问题', '坏新回答'], now + 50);
      const org = makeOrg(store, { now: () => now, autoOldPerTick: 1 });
      enable(org);
      now += 200; // 新会话停更已满 idleMs=100
      responder = (body) => (JSON.stringify(body).includes('坏新问题') ? '这不是合法 JSON' : aiReply({ summary: '旧会话整理成功' }));
      const n0 = requests.length;
      for (let i = 0; i < 3; i++) assert.equal(await org.checkNow(), 0, `第 ${i + 1} 次新会话失败`);
      assert.equal(requests.length, n0 + 3, '失败未满 3 次时每轮都重试新会话');
      assert.equal(Number(store.getConversation(bad.id, { limit: 1 }).ai_fail_count), 3);
      assert.equal(store.getConversation(oldConv.id, { limit: 1 }).ai_organized_at, null, '新会话未跳过时先不整理旧会话');

      assert.equal(await org.checkNow(), 1, '新会话满 3 次被跳过，同一轮/下一轮旧会话能整理');
      assert.equal(store.getConversation(oldConv.id, { limit: 1 }).ai_organized_at, now);
      assert.equal(requests.length, n0 + 4, '第 4 次请求应是旧会话，不再请求坏新会话');

      // 会话内容真的变化：失败计数清零，允许再尝试一次
      addConv(store, 'idle-bad', ['坏新问题', '坏新回答', '追加的新问题'], now - 150);
      assert.equal(Number(store.getConversation(bad.id, { limit: 1 }).ai_fail_count), 0, '新增消息应清零失败计数');
      assert.equal(await org.checkNow(), 0);
      assert.equal(requests.length, n0 + 5, '计数清零后应再尝试一次');
      assert.equal(Number(store.getConversation(bad.id, { limit: 1 }).ai_fail_count), 1);
      store.close();
    });

    await t('2h 自动旧会话', '失败分类与全局性失败：429/503/网络异常不计数且本轮只请求 1 次', async () => {
      assert.equal(isTransientAiError(new Error('HTTP 429 Too Many Requests')), true);
      assert.equal(isTransientAiError(new Error('HTTP 503 Service Unavailable')), true);
      assert.equal(isTransientAiError(new Error('HTTP 401 Unauthorized')), true);
      assert.equal(isTransientAiError(new Error('HTTP 403 Forbidden')), true);
      assert.equal(isTransientAiError(new Error('HTTP 408 Request Timeout')), true);
      assert.equal(isTransientAiError(new Error('HTTP 500 Internal Server Error')), true);
      assert.equal(isTransientAiError(new TypeError('fetch failed')), true);
      assert.equal(isTransientAiError(new Error('AI 请求超时（30 秒）')), true);
      assert.equal(isTransientAiError(new Error('HTTP 400 Bad Request: content too long')), false);
      assert.equal(isTransientAiError(new Error('AI 接口返回错误：bad body')), false);

      const cases = [
        ['429', () => new Response('{"error":{"message":"rate limit"}}', { status: 429, headers: { 'Content-Type': 'application/json' } })],
        ['503', () => new Response('{"error":{"message":"unavailable"}}', { status: 503, headers: { 'Content-Type': 'application/json' } })],
        ['网络异常', () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }],
      ];
      for (const [label, makeResponse] of cases) {
        const store = freshStore();
        const base = 1_700_000_600_000;
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push(addConv(store, `global-${label}-${i}`, [`全局问题${i}`, `全局回答${i}`], base + i * 1000).id);
        let sent = 0;
        const fetchImpl = async () => { sent++; return makeResponse(); };
        const org = makeOrg(store, { now: () => base + 100_000, fetchImpl });
        enable(org);
        responder = () => aiReply();
        assert.equal(await org.checkNow(), 0, label);
        assert.equal(sent, 1, `${label}：遇到全局性失败立即停止本轮，只请求 1 次`);
        for (const id of ids) {
          const row = store.getConversation(id, { limit: 1 });
          assert.equal(Number(row.ai_fail_count), 0, `${label}：全局性失败不计数`);
          assert.equal(row.ai_organized_at, null);
        }
        assert.equal(org.getPublicState().unorganizedCount, 3, `${label}：待整理数不变`);
        store.close();
      }
    });

    await t('2h 自动旧会话', '手动 organizeOldConversations 在后台轮次进行中会等待，不重复请求同一会话', async () => {
      const store = freshStore();
      const base = 1_700_000_700_000;
      addConv(store, 'wait-old-a', ['等待问题A', '等待回答A'], base);
      addConv(store, 'wait-old-b', ['等待问题B', '等待回答B'], base + 1000);
      let release = null;
      let blocked = false;
      const gate = new Promise((resolve) => { release = resolve; });
      const bodies = [];
      const fetchImpl = async (url, opts) => {
        bodies.push(JSON.parse(opts.body));
        if (!blocked) { blocked = true; await gate; }
        const content = JSON.stringify(aiReply({ summary: '等待测试摘要' }));
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };
      const org = makeOrg(store, { now: () => base + 100_000, fetchImpl });
      enable(org);
      const checkPromise = org.checkNow();
      await waitFor(() => bodies.length === 1);
      assert.equal(org._checking, true, '后台轮次进行中');
      let manualSettled = false;
      const manualPromise = org.organizeOldConversations({ limit: 5 }).then((r) => { manualSettled = true; return r; });
      await sleep(30);
      assert.equal(manualSettled, false, '后台轮次未结束前手动整理应等待');
      release();
      assert.equal(await checkPromise, 2, '后台轮次整理两个旧会话');
      assert.deepEqual(await manualPromise, { organized: 0, remaining: 0 });
      assert.equal(bodies.length, 2, '两个旧会话各请求一次，没有被手动重复请求');
      store.close();
    });

    await t('2h 自动旧会话', '已是 user_version=2 但缺 ai_fail_count 的旧库重开后幂等补列、数据无损', async () => {
      const d = path.join(T, `db${storeN++}`); fs.mkdirSync(d);
      let st = Store.open(d);
      const conv = addConv(st, 'old-no-fail-col', ['旧库问题', '旧库回答'], 1_700_000_800_000);
      st.close();
      const raw = new DatabaseSync(path.join(d, 'mem0.db'));
      raw.exec('ALTER TABLE conversations DROP COLUMN ai_fail_count');
      assert.ok(!raw.prepare('PRAGMA table_info(conversations)').all().some((c) => c.name === 'ai_fail_count'));
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 2);
      raw.close();
      st = Store.open(d);
      const cols = st.db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
      assert.ok(cols.includes('ai_fail_count'), '打开旧库自动补 ai_fail_count 列');
      assert.equal(st.db.prepare('PRAGMA user_version').get().user_version, 2, '不推进 SCHEMA_VERSION');
      assert.equal(Number(st.getConversation(conv.id, { limit: 5 }).ai_fail_count), 0, '旧行默认 0');
      st.close();
      st = Store.open(d); // 再开一次仍幂等
      assert.equal(st.db.prepare('PRAGMA table_info(conversations)').all().filter((c) => c.name === 'ai_fail_count').length, 1);
      st.close();
    });

    await t('2h 空闲防抖', '新会话空闲后仅请求 1 次；无新增不再请求；新增后再请求 1 次', async () => {
      const store = freshStore();
      let now = 1_700_000_100_000;
      const org = makeOrg(store, { now: () => now, idleMs: 100, checkIntervalMs: 10 });
      enable(org);
      const conv = addConv(store, 'idle-new', ['新问题', '新回答'], now + 10);
      responder = () => aiReply({ shortTitle: '空闲标题' });
      const n0 = requests.length;

      now += 50;
      await org.checkNow();
      assert.equal(requests.length, n0, '未满空闲阈值不应请求');

      now += 100;
      org.start();
      try {
        await waitFor(() => requests.length >= n0 + 1);
      } finally {
        org.stop();
      }
      assert.equal(requests.length, n0 + 1, '空闲后只请求 1 次');
      let row = store.getConversation(conv.id, { limit: 1 });
      assert.equal(row.title, '空闲标题');
      assert.equal(row.ai_msg_watermark, 2);
      assert.equal(row.ai_organized_at, now);

      await org.checkNow();
      assert.equal(requests.length, n0 + 1, '无新增消息不再请求');

      const updatedAt = now - 10;
      store.upsertConversation({
        source: 'claude-code',
        externalId: 'idle-new',
        ingestMethod: 'local',
        createdAt: updatedAt - 1000,
        updatedAt,
        messages: [
          { role: 'user', content: '新问题' },
          { role: 'assistant', content: '新回答' },
          { role: 'user', content: '继续追问' },
        ],
      });
      now += 100;
      await org.checkNow();
      assert.equal(requests.length, n0 + 2, '新增消息并再次空闲后只再请求 1 次');
      row = store.getConversation(conv.id, { limit: 1 });
      assert.equal(row.ai_msg_watermark, 3);
      assert.equal(row.ai_organized_at, now);
      store.close();
    });

    await t('2h 围栏/脱敏', 'organizeConversation 解析围栏 JSON；请求体脱敏而库内 messages 原文不变', async () => {
      const store = freshStore();
      const secret = 'sk-abcdefghijklmnop1234';
      const raw = `我的密钥是 ${secret}，请勿外传。`;
      const base = 1_700_000_200_000;
      const conv = addConv(store, 'redact-conv', [raw, '收到，已记录。'], base);
      const org = makeOrg(store, { now: () => base + 1000 });
      enable(org);
      responder = () => '```json\n' + JSON.stringify(aiReply({ shortTitle: '围栏标题', summary: '围栏摘要' })) + '\n```';
      const n0 = requests.length;
      const r = await org.organizeConversation(conv.id);
      assert.ok(r);
      const req = requests[n0];
      assert.ok(req && req.raw);
      assert.ok(!req.raw.includes(secret), '请求体不得包含明文密钥');
      assert.match(req.raw, /\[REDACTED_KEY\]/);
      const row = store.getConversation(conv.id, { limit: 5 });
      assert.equal(row.title, '围栏标题');
      assert.equal(row.summary, '围栏摘要');
      assert.equal(row.ai_msg_watermark, 2);
      assert.equal(store.db.prepare('SELECT content FROM messages WHERE conversation_id = ? ORDER BY seq LIMIT 1').get(conv.id).content, raw);
      store.close();
    });

    await t('2h 解析失败', 'LLM 返回非 JSON 时不写任何字段、不推进水位、不改 messages', async () => {
      const store = freshStore();
      const base = 1_700_000_300_000;
      const conv = addConv(store, 'bad-json', ['问题', '回答'], base);
      const org = makeOrg(store, { now: () => base + 1000 });
      enable(org);
      const before = store.getConversation(conv.id, { limit: 5 });
      const beforeMsgs = msgs(store, conv.id);
      responder = () => '这不是 JSON，只是普通文本';
      const r = await org.organizeConversation(conv.id);
      assert.equal(r, null);
      const after = store.getConversation(conv.id, { limit: 5 });
      assert.equal(after.title, before.title);
      assert.equal(after.summary, '');
      assert.equal(after.decisions_json, '[]');
      assert.equal(after.next_step, '');
      assert.equal(after.project_id, before.project_id);
      assert.equal(after.ai_organized_at, null);
      assert.equal(after.ai_msg_watermark, 0);
      assert.deepEqual(msgs(store, conv.id), beforeMsgs);
      store.close();
    });

    await t('2h 校验', '空 JSON / 字段名拼错 / 类型不对算失败：不写结果不推水位；最小合法结果成功', async () => {
      const store = freshStore();
      const base = 1_700_000_650_000;
      const conv = addConv(store, 'validate-json', ['校验问题', '校验回答'], base);
      const org = makeOrg(store, { now: () => base + 1000 });
      enable(org);
      const before = store.getConversation(conv.id, { limit: 5 });
      const n0 = requests.length;
      const failOnce = async (payload, expected) => {
        responder = () => payload;
        assert.equal(await org.organizeConversation(conv.id), null);
        const row = store.getConversation(conv.id, { limit: 5 });
        assert.equal(row.ai_msg_watermark, 0, '失败不得推进水位');
        assert.equal(row.ai_organized_at, null, '失败不得标记已整理');
        assert.equal(Number(row.ai_fail_count), expected, '会话自身失败应计数');
        assert.equal(row.title, before.title, '失败不得改标题');
        assert.equal(row.summary, before.summary, '失败不得写摘要');
        assert.equal(row.decisions_json, before.decisions_json, '失败不得写结论');
        assert.equal(row.next_step, before.next_step, '失败不得写待办');
        assert.equal(store.listProjects({ includeArchived: true }).length, 0, '失败不得合并/新建事项');
        assert.equal(store.listMemories({ group: '踩坑与经验库' }).length, 0, '失败不得写踩坑卡');
        if (expected < 3) {
          assert.ok(store.listAiIdleCandidates({ watermark: 0, idleBefore: base + 1000 }).some((c) => c.id === conv.id), '失败未满 3 次时仍在候选里可重试');
        }
      };
      await failOnce('{}', 1);
      await failOnce({ sumary: '字段名拼错', decisions: [] }, 2);
      await failOnce({ summary: '类型不对', decisions: 'not-array' }, 3);

      responder = () => ({ summary: '最小合法摘要', decisions: [] });
      const r = await org.organizeConversation(conv.id);
      assert.ok(r, '只有摘要、数组为空应视为成功');
      const row = store.getConversation(conv.id, { limit: 5 });
      assert.equal(row.summary, '最小合法摘要');
      assert.equal(row.ai_msg_watermark, 2, '合法结果应推进水位');
      assert.equal(row.ai_organized_at, base + 1000);
      assert.equal(Number(row.ai_fail_count), 0, '成功后失败计数清零');
      assert.equal(requests.length, n0 + 4);
      store.close();
    });

    await t('2h 红线', '锁定会话：标题/事项与事项字段均不变，其它分组卡片被硬拦截', async () => {
      const store = freshStore();
      const base = 1_700_000_400_000;
      const proj = store.saveProject({ name: '锁定事项', state: '推进中', progress: '原进展', decisions: ['原结论'], rejected: ['原否决'], nextStep: '原下一步' });
      const conv = addConv(store, 'locked-conv', ['锁定问题', '锁定回答'], base);
      store.updateConversationMeta(conv.id, { title: '锁定标题', projectId: proj.id });
      const beforeConv = store.getConversation(conv.id, { limit: 5 });
      const beforeProj = store.getProject(proj.id);
      const beforeMsgs = msgs(store, conv.id);
      const org = makeOrg(store, { now: () => base + 1000 });
      enable(org);
      responder = () => aiReply({
        shortTitle: '不应覆盖标题',
        summary: '允许更新摘要',
        decisions: ['允许更新结论'],
        nextStep: '允许更新下一步',
        projectMatch: { action: 'new', newProjectName: '不应新建事项', state: '已完成', progress: '不应改', addedDecisions: ['不应加'], addedRejected: ['不应加'], nextStep: '不应改' },
        pitfallCard: { group: '个人与职业背景', title: '锁定会话踩坑', body: '根因与修复', tags: ['SQLite'] },
        cards: [{ group: '协作与沟通准则', title: '非法卡', body: '不应写入' }],
        memories: [{ group: '环境与工作流', title: '非法卡2', body: '不应写入' }],
      });
      const r = await org.organizeConversation(conv.id);
      assert.ok(r);
      const afterConv = store.getConversation(conv.id, { limit: 5 });
      assert.equal(afterConv.title, '锁定标题');
      assert.equal(afterConv.original_title, beforeConv.original_title);
      assert.equal(afterConv.project_id, proj.id);
      assert.equal(afterConv.title_locked, 1);
      assert.equal(afterConv.project_locked, 1);
      assert.equal(afterConv.summary, '允许更新摘要');
      assert.equal(afterConv.ai_msg_watermark, 2);
      assert.deepEqual(store.getProject(proj.id), beforeProj, '锁定事项字段不应被修改');
      assert.equal(store.listProjects({ includeArchived: true }).length, 1, '不应新建事项');
      assert.deepEqual(msgs(store, conv.id), beforeMsgs, 'messages 原文不得修改');
      for (const group of ['个人与职业背景', '协作与沟通准则', '环境与工作流']) {
        assert.equal(store.listMemories({ group }).length, 0, `${group} 必须 0 写入`);
      }
      const pits = store.listMemories({ group: '踩坑与经验库' });
      assert.equal(pits.length, 1);
      assert.equal(pits[0].title, '锁定会话踩坑');
      assert.equal(pits[0].originLabel, 'AI 自动沉淀');
      assert.deepEqual(pits[0].sourceIds, [conv.id]);
      store.close();
    });

    await t('2h 红线', '未锁定会话：existing 事项合并去重、非法 id 忽略；踩坑卡同名合并且三画像分组 0 写入', async () => {
      const store = freshStore();
      const base = 1_700_000_500_000;
      const proj = store.saveProject({ name: '合并事项', state: '推进中', progress: '旧进展', decisions: ['已拍板A'], rejected: ['已否决A'], nextStep: '旧下一步' });
      const conv = addConv(store, 'merge-conv', ['排查 SQLite 报错', '根因是锁等待，已修复'], base);
      const org = makeOrg(store, { now: () => base + 1000 });
      enable(org);
      responder = () => aiReply({
        shortTitle: 'SQLite 锁等待',
        summary: '锁等待导致报错',
        projectMatch: {
          action: 'existing', projectId: proj.id, state: '待验证', progress: '新进展',
          addedDecisions: ['已拍板A', '已拍板B'], addedRejected: ['已否决A', '已否决B'], nextStep: '新下一步',
        },
        pitfallCard: { group: '个人与职业背景', title: 'SQLite 锁等待', body: '现象：报错；根因：长事务；修复：缩短事务。', tags: ['SQLite'] },
        cards: [{ group: '协作与沟通准则', title: '非法卡', body: 'x' }],
      });
      const n0 = requests.length;
      const r = await org.organizeConversation(conv.id);
      assert.ok(r);
      const after = store.getConversation(conv.id, { limit: 5 });
      assert.equal(after.title, 'SQLite 锁等待');
      assert.equal(after.original_title, '排查 SQLite 报错', 'AI 改标题前应保留 original_title');
      assert.equal(after.title_locked, 0);
      assert.equal(after.project_id, proj.id);
      assert.equal(after.project_locked, 0);
      const merged = store.getProject(proj.id);
      assert.equal(merged.state, '待验证');
      assert.equal(merged.progress, '新进展');
      assert.equal(merged.nextStep, '新下一步');
      assert.deepEqual(merged.decisions, ['已拍板A', '已拍板B']);
      assert.deepEqual(merged.rejected, ['已否决A', '已否决B']);
      assert.equal(store.listProjects({ includeArchived: true }).length, 1);

      responder = () => aiReply({
        shortTitle: 'SQLite 锁等待',
        summary: '锁等待导致报错',
        pitfallCard: { group: '环境与工作流', title: 'SQLite 锁等待', body: '现象：报错；根因：长事务；修复：缩短事务并重试。', tags: ['重试'] },
      });
      const conv2 = addConv(store, 'merge-conv-2', ['另一个 SQLite 报错', '同样根因'], base + 100);
      const r2 = await org.organizeConversation(conv2.id);
      assert.ok(r2);
      const pits = store.listMemories({ group: '踩坑与经验库' });
      assert.equal(pits.length, 1);
      assert.match(pits[0].body, /重试/);
      assert.match(pits[0].superseded, /缩短事务。/);
      assert.deepEqual(pits[0].tags, ['SQLite', '重试']);
      assert.deepEqual(pits[0].sourceIds, [conv.id, conv2.id]);
      for (const group of ['个人与职业背景', '协作与沟通准则', '环境与工作流']) {
        assert.equal(store.listMemories({ group }).length, 0, `${group} 必须 0 写入`);
      }
      assert.equal(requests.length, n0 + 2);

      responder = () => aiReply({ projectMatch: { action: 'existing', projectId: 'missing-project-id' } });
      const conv3 = addConv(store, 'bad-project-id', ['独立问答', '普通回答'], base + 200);
      await org.organizeConversation(conv3.id);
      assert.equal(store.getConversation(conv3.id, { limit: 1 }).project_id, null, '不存在的事项 id 不得写入');

      responder = () => aiReply({ projectMatch: { action: 'new', newProjectName: '新事项', state: '推进中', addedDecisions: ['新结论'] } });
      const conv4 = addConv(store, 'new-project', ['新项目讨论', '形成结论'], base + 300);
      await org.organizeConversation(conv4.id);
      const created = store.listProjects().find((x) => x.name === '新事项');
      assert.ok(created, 'action=new 应创建事项');
      assert.equal(store.getConversation(conv4.id, { limit: 1 }).project_id, created.id);
      store.close();
    });

    await t('2h Schema', 'buildOrganizePrompt 写全 pitfallCard/projectMatch 子字段', () => {
      const { buildOrganizePrompt } = require(path.join(ROOT, 'src/main/ai-organizer'));
      const projects = [{ id: 'proj-schema-1', name: 'Schema 事项', workspace: '/w/schema', state: '推进中' }];
      const transcript = '用户：Schema 会话问题\n助手：Schema 会话回答';
      const prompt = buildOrganizePrompt(projects, transcript);
      for (const key of ['pitfallCard', '"title"', '"body"', '"tags"', 'projectId', 'newProjectName']) {
        assert.ok(prompt.includes(key), `prompt 应包含 ${key}`);
      }
      assert.match(prompt, /"none"\s*\|\s*"existing"\s*\|\s*"new"/, 'projectMatch.action 三个合法值必须列全');
      assert.ok(prompt.includes('proj-schema-1'), 'prompt 应包含传入事项 id');
      assert.ok(prompt.includes(transcript), 'prompt 应包含对话原文');
    });

    await t('2h 别名', 'projectMatch.id 与 problem+fix / name+content 别名落库且仅写踩坑分组', async () => {
      const store = freshStore();
      const base = 1_700_000_700_000;
      const proj = store.saveProject({ name: 'Electron 打包事项', state: '推进中' });
      const conv = addConv(store, 'alias-conv', ['Electron 打包后白屏怎么排查', '把 loadFile 路径改成 __dirname 相对路径就好了'], base);
      const org = makeOrg(store, { now: () => base + 1000 });
      enable(org);
      responder = () => aiReply({
        shortTitle: 'Electron 打包白屏',
        summary: 'loadFile 路径导致白屏',
        projectMatch: { action: 'existing', id: proj.id },
        pitfallCard: { group: '个人与职业背景', problem: 'Electron 打包后白屏', fix: '把 loadFile 路径改为 __dirname 相对路径', tags: ['Electron'] },
      });
      const r = await org.organizeConversation(conv.id);
      assert.ok(r);
      assert.equal(store.getConversation(conv.id, { limit: 1 }).project_id, proj.id, 'projectMatch.id 别名应能匹配既有事项');
      let pits = store.listMemories({ group: '踩坑与经验库' });
      assert.equal(pits.length, 1);
      assert.ok(pits[0].title && String(pits[0].title).trim(), '无 title 时应 deriveShortTitle 兜底出非空标题');
      assert.equal(pits[0].body, 'Electron 打包后白屏 → 把 loadFile 路径改为 __dirname 相对路径', 'problem + fix 应拼成「问题 → 修复」');
      assert.match(pits[0].body, /白屏/);
      assert.match(pits[0].body, /loadFile/);
      assert.deepEqual(pits[0].tags, ['Electron']);

      responder = () => aiReply({ pitfallCard: { name: 'npm 镜像超时', content: '根因：registry 失效 → 修复：切换镜像源' } });
      const conv2 = addConv(store, 'alias-conv-2', ['npm 装包一直超时', '切了镜像源就好了'], base + 100);
      await org.organizeConversation(conv2.id);
      pits = store.listMemories({ group: '踩坑与经验库' });
      assert.equal(pits.length, 2);
      const np = pits.find((m) => m.title === 'npm 镜像超时');
      assert.ok(np, 'name 别名应作为卡片标题');
      assert.match(np.body, /registry 失效/);
      assert.match(np.body, /切换镜像源/);
      for (const group of ['个人与职业背景', '协作与沟通准则', '环境与工作流']) {
        assert.equal(store.listMemories({ group }).length, 0, `${group} 必须 0 写入`);
      }
      store.close();
    });

    await t('2i 摘要静默锁', '手动改摘要/决策/下一步后 summary_locked=1，AI 整理不覆写；标题等其它字段照常', async () => {
      const store = freshStore();
      const base = 1_700_000_500_000;
      const conv = addConv(store, 'sum-locked', ['问题甲', '回答甲'], base);
      assert.equal(Number(store.getConversation(conv.id, { limit: 1 }).summary_locked), 0, '新会话默认未锁');
      const meta = store.updateConversationMeta(conv.id, { summary: '手动摘要', decisions: ['手动结论'], nextStep: '手动下一步' });
      assert.equal(Number(meta.summary_locked), 1, '手动改摘要静默置锁');
      const org = makeOrg(store, { now: () => base + 1000 });
      enable(org);
      responder = () => aiReply({ shortTitle: 'AI 标题', summary: 'AI 摘要', decisions: ['AI 结论'], nextStep: 'AI 下一步' });
      const r = await org.organizeConversation(conv.id);
      assert.ok(r);
      const row = store.getConversation(conv.id, { limit: 1 });
      assert.equal(row.summary, '手动摘要');
      assert.equal(row.decisions_json, JSON.stringify(['手动结论']));
      assert.equal(row.next_step, '手动下一步');
      assert.equal(row.title, 'AI 标题', '摘要锁不影响未锁定的标题');
      assert.equal(row.ai_msg_watermark, 2);
      // db 层二次拦截：绕过 organizer 直接写也不得覆写
      store.applyAiOrganization(conv.id, { summary: '直写摘要', decisions: ['直写'], nextStep: '直写下一步' });
      const row2 = store.getConversation(conv.id, { limit: 1 });
      assert.equal(row2.summary, '手动摘要');
      assert.equal(row2.decisions_json, JSON.stringify(['手动结论']));
      assert.equal(row2.next_step, '手动下一步');
      // 只改标题/归属不置摘要锁
      const conv2 = addConv(store, 'title-only', ['问题乙', '回答乙'], base + 10);
      assert.equal(Number(store.updateConversationMeta(conv2.id, { title: '只改标题' }).summary_locked), 0);
      store.close();
    });

    await t('2i 摘要续聊刷新', '未手动改摘要：续聊后再次整理正常刷新；模型给空摘要不清空已有摘要', async () => {
      const store = freshStore();
      const base = 1_700_000_600_000;
      const conv = addConv(store, 'sum-refresh', ['问题丙', '回答丙'], base);
      const org = makeOrg(store, { now: () => base + 1000 });
      enable(org);
      responder = () => aiReply({ summary: '第一版摘要' });
      await org.organizeConversation(conv.id);
      assert.equal(store.getConversation(conv.id, { limit: 1 }).summary, '第一版摘要');
      addConv(store, 'sum-refresh', ['问题丙', '回答丙', '追问丙', '再答丙'], base + 50);
      responder = () => aiReply({ summary: '第二版摘要', decisions: ['新结论'] });
      await org.organizeConversation(conv.id);
      let row = store.getConversation(conv.id, { limit: 1 });
      assert.equal(row.summary, '第二版摘要');
      assert.equal(row.decisions_json, JSON.stringify(['新结论']));
      assert.equal(Number(row.summary_locked), 0);
      assert.equal(row.ai_msg_watermark, 4);
      responder = () => aiReply({ summary: '' });
      await org.organizeConversation(conv.id);
      row = store.getConversation(conv.id, { limit: 1 });
      assert.equal(row.summary, '第二版摘要', '空摘要不得清空已有非空摘要');
      store.applyAiOrganization(conv.id, { summary: '   ' });
      assert.equal(store.getConversation(conv.id, { limit: 1 }).summary, '第二版摘要', 'db 层同样防清空');
      const keptDecisions = store.getConversation(conv.id, { limit: 1 }).decisions_json;
      assert.notEqual(keptDecisions, '[]');
      responder = () => aiReply({ summary: '第三版摘要', decisions: [], nextStep: '' });
      await org.organizeConversation(conv.id);
      row = store.getConversation(conv.id, { limit: 1 });
      assert.equal(row.decisions_json, keptDecisions, '空结论数组不得清空已有非空结论');
      assert.equal(row.next_step, '', 'nextStep 允许置空（待办完成）');
      store.applyAiOrganization(conv.id, { decisions: [] });
      assert.equal(store.getConversation(conv.id, { limit: 1 }).decisions_json, keptDecisions, 'db 层同样防清空结论');
      store.close();
    });

    await t('2i 水位竞态', '请求飞行期间新入库的消息不被提前计入 ai_msg_watermark', async () => {
      const store = freshStore();
      const base = 1_700_000_700_000;
      const conv = addConv(store, 'wm-race', ['问题丁', '回答丁'], base);
      const org = makeOrg(store, { now: () => base + 1000 });
      enable(org);
      let injected = false;
      responder = () => {
        if (!injected) {
          injected = true;
          addConv(store, 'wm-race', ['问题丁', '回答丁', '飞行中追问', '飞行中回答'], base + 500);
        }
        return aiReply({ summary: '竞态摘要' });
      };
      const r = await org.organizeConversation(conv.id);
      assert.ok(r && injected);
      const row = store.getConversation(conv.id, { limit: 1 });
      assert.equal(row.message_count, 4, '飞行期间消息已入库');
      assert.equal(row.ai_msg_watermark, 2, '水位只计送审的 2 条');
      const pending = store.listAiIdleCandidates({ watermark: 0, idleBefore: base + 10_000 }).map((c) => c.id);
      assert.ok(pending.includes(conv.id), '新消息仍待下一轮整理');
      store.close();
    });

    await t('2i 旧 v2 库补列', '已是 user_version=2 但缺 summary_locked 的库重开后幂等补列、数据无损', async () => {
      const d = path.join(T, `db${storeN++}`); fs.mkdirSync(d);
      let store = Store.open(d);
      const conv = addConv(store, 'old-v2', ['旧问题', '旧回答'], 1_700_000_800_000);
      store.updateConversationMeta(conv.id, { title: '旧标题' });
      store.close();
      const raw = new DatabaseSync(path.join(d, 'mem0.db'));
      raw.exec('ALTER TABLE conversations DROP COLUMN summary_locked');
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 2);
      assert.ok(!raw.prepare('PRAGMA table_info(conversations)').all().some((c) => c.name === 'summary_locked'));
      raw.close();
      store = Store.open(d);
      const cols = store.db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
      assert.ok(cols.includes('summary_locked'));
      const row = store.getConversation(conv.id, { limit: 5 });
      assert.equal(Number(row.summary_locked), 0);
      assert.equal(row.title, '旧标题');
      assert.equal(row.messages.length, 2);
      store.close();
      store = Store.open(d); // 再开一次仍幂等
      assert.equal(store.db.prepare('PRAGMA table_info(conversations)').all().filter((c) => c.name === 'summary_locked').length, 1);
      store.close();
    });

    await new Promise((resolve) => {
      mockServer.close(resolve);
      if (typeof mockServer.closeAllConnections === 'function') mockServer.closeAllConnections();
    });
  }

  // =====================================================================
  // 2j. T7：双协议请求构造 / 全周期超时 / 双模 SSE（AC5）
  // =====================================================================
  {
    const {
      AiOrganizer, DEFAULT_TIMEOUT_MS, REASONING_TIMEOUT_MS,
    } = require(path.join(ROOT, 'src/main/ai-organizer'));

    const makeOrg = (store, fetchImpl, opts = {}) => {
      const org = new AiOrganizer({ store, fetchImpl, ...opts });
      org.saveConfig({
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://api.example.com/v1',
        model: 'mock-model',
        apiKey: 'key-T7-1234567890',
        apiMode: 'chat_completions',
        reasoningEffort: '',
      });
      return org;
    };
    const jsonRes = (data, status = 200) => ({
      ok: status < 400,
      status,
      headers: { 'content-type': 'application/json' },
      text: async () => JSON.stringify(data),
    });
    const sseRes = (text, contentType = 'text/event-stream') => ({
      ok: true,
      status: 200,
      headers: { 'content-type': contentType },
      text: async () => text,
    });

    await t('2j 请求体', 'chat_completions：messages + 顶层 reasoning_effort；默认不发 max_tokens / temperature / top_p', async () => {
      const store = freshStore();
      const calls = [];
      const org = makeOrg(store, async (url, init) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return jsonRes({ choices: [{ message: { role: 'assistant', content: 'OK' } }] });
      });

      assert.equal(await org.callChat([{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }]), 'OK');
      assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions');
      assert.equal(calls[0].headers.Authorization, 'Bearer key-T7-1234567890');
      assert.deepEqual(calls[0].body, {
        model: 'mock-model',
        messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }],
      }, '默认请求体只有 model + messages');
      for (const key of ['max_tokens', 'max_output_tokens', 'temperature', 'top_p', 'reasoning_effort', 'store']) {
        assert.equal(key in calls[0].body, false, `默认绝不发 ${key}`);
      }

      org.saveConfig({ reasoningEffort: 'high' });
      await org.callChat([{ role: 'user', content: 'U' }]);
      assert.deepEqual(calls[1].body, {
        model: 'mock-model',
        messages: [{ role: 'user', content: 'U' }],
        reasoning_effort: 'high',
      }, 'reasoningEffort 非空时仅传顶层 reasoning_effort');

      await org.callChat([{ role: 'user', content: 'U' }], { maxTokens: 64 });
      assert.equal(calls[2].body.max_tokens, 64, '仅显式 maxTokens 才发送');
      assert.equal('max_output_tokens' in calls[2].body, false);
      store.close();
    });

    await t('2j 请求体', 'responses：system/developer → instructions，其余 → input，store:false，reasoning.effort', async () => {
      const store = freshStore();
      const calls = [];
      const org = makeOrg(store, async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return jsonRes({ output_text: 'OK' });
      });
      org.saveConfig({ apiMode: 'responses', reasoningEffort: 'xhigh' });
      assert.equal(await org.callChat([
        { role: 'system', content: '系统提示' },
        { role: 'developer', content: '开发提示' },
        { role: 'user', content: '问题' },
        { role: 'assistant', content: '回答' },
      ]), 'OK');
      assert.equal(calls[0].url, 'https://api.example.com/v1/responses');
      assert.deepEqual(calls[0].body, {
        model: 'mock-model',
        input: [
          { role: 'user', content: [{ type: 'input_text', text: '问题' }] },
          { role: 'assistant', content: [{ type: 'output_text', text: '回答' }] },
        ],
        store: false,
        instructions: '系统提示\n\n开发提示',
        reasoning: { effort: 'xhigh' },
      });
      for (const key of ['max_tokens', 'max_output_tokens', 'temperature', 'top_p', 'messages', 'reasoning_effort']) {
        assert.equal(key in calls[0].body, false, `responses 默认绝不发 ${key}`);
      }

      org.saveConfig({ reasoningEffort: '' });
      await org.callChat([{ role: 'user', content: '只一个问题' }]);
      assert.deepEqual(calls[1].body, {
        model: 'mock-model',
        input: [{ role: 'user', content: [{ type: 'input_text', text: '只一个问题' }] }],
        store: false,
      }, '空档位不传 reasoning、无 system 时无 instructions');
      store.close();
    });

    await t('2j 快照', 'callChat 入口浅拷贝配置：请求飞行期间 saveConfig 不改变本次请求', async () => {
      const store = freshStore();
      const calls = [];
      let org = null;
      org = makeOrg(store, async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        org.saveConfig({ model: 'changed-model', baseUrl: 'https://other.example.com/v1', apiMode: 'responses' });
        return jsonRes({ choices: [{ message: { content: 'OK' } }] });
      });
      assert.equal(await org.callChat([{ role: 'user', content: 'ping' }]), 'OK');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions', 'URL 用入口快照');
      assert.equal(calls[0].body.model, 'mock-model', 'model 用入口快照');
      assert.equal('messages' in calls[0].body, true, '协议用入口快照');
      assert.equal(org.getPublicState().model, 'changed-model', '飞行期间的配置修改照常生效');
      store.close();
    });

    await t('2j 超时', '推理 / responses 默认超时 90 秒，普通模式仍 30 秒', () => {
      assert.equal(REASONING_TIMEOUT_MS, 90_000);
      assert.equal(DEFAULT_TIMEOUT_MS, 30_000);
    });

    await t('2j 超时', '半开 SSE 流超时：callChat 拒绝、organizeConversation 复位 organizing', async () => {
      const store = freshStore();
      const base = 1_700_000_900_000;
      const conv = store.upsertConversation({
        source: 'claude-code',
        externalId: 't7-half-open',
        ingestMethod: 'local',
        createdAt: base - 1000,
        updatedAt: base,
        messages: [{ role: 'user', content: '问' }, { role: 'assistant', content: '答' }],
      });
      let aborted = false;
      const org = new AiOrganizer({
        store,
        idleMs: 100,
        checkIntervalMs: 10,
        timeoutMs: 60,
        // text() 永不 resolve，模拟半开流：正文读取也必须被超时包住
        fetchImpl: (url, init) => {
          init.signal.addEventListener('abort', () => { aborted = true; });
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            text: () => new Promise(() => {}),
          });
        },
      });
      org.saveConfig({
        enabled: true, provider: 'openai', baseUrl: 'https://api.example.com/v1',
        model: 'mock-model', apiKey: 'key-T7-1234567890',
      });
      const started = Date.now();
      const r = await org.organizeConversation(conv.id);
      const elapsed = Date.now() - started;
      assert.equal(r, null, '超时不得写库');
      assert.equal(org.organizing, false, '超时后 organizing 必须复位');
      assert.equal(org.getPublicState().organizing, false);
      assert.match(org._lastError, /超时/);
      assert.ok(elapsed < 2000, `应在注入的 60ms 超时附近失败，实际 ${elapsed}ms`);
      assert.equal(aborted, true, '超时必须 abort 底层请求');
      store.close();
    });

    await t('2j 400 重试', 'responses 400：要求 stream:true / 拒绝 store 各重试一次；无关 400 不重试', async () => {
      const store = freshStore();

      const streamCalls = [];
      const streamOrg = makeOrg(store, async (url, init) => {
        const body = JSON.parse(init.body);
        streamCalls.push(body);
        if (streamCalls.length === 1) {
          return {
            ok: false,
            status: 400,
            headers: { 'content-type': 'application/json' },
            text: async () => JSON.stringify({ error: { message: 'This endpoint requires stream: true' } }),
          };
        }
        return jsonRes({ output_text: '重试成功' });
      });
      streamOrg.saveConfig({ apiMode: 'responses' });
      assert.equal(await streamOrg.callChat([{ role: 'user', content: 'U' }]), '重试成功');
      assert.equal(streamCalls.length, 2, '只重试一次');
      assert.equal('stream' in streamCalls[0], false);
      assert.equal(streamCalls[1].stream, true, '400 要求流式时补 stream:true');
      assert.equal(streamCalls[1].store, false, '仅补 stream，不误删 store');
      assert.deepEqual(streamCalls[1].input, streamCalls[0].input);

      const storeCalls = [];
      const storeOrg = makeOrg(store, async (url, init) => {
        const body = JSON.parse(init.body);
        storeCalls.push(body);
        if (storeCalls.length === 1) {
          return {
            ok: false,
            status: 400,
            headers: { 'content-type': 'application/json' },
            text: async () => JSON.stringify({ error: { message: 'Unknown parameter: store is not supported' } }),
          };
        }
        return jsonRes({ output: [{ type: 'message', content: [{ type: 'output_text', text: '剥离成功' }] }] });
      });
      storeOrg.saveConfig({ apiMode: 'responses' });
      assert.equal(await storeOrg.callChat([{ role: 'user', content: 'U' }]), '剥离成功');
      assert.equal(storeCalls.length, 2);
      assert.equal('store' in storeCalls[1], false, '400 拒绝 store 时剥离后重试');
      assert.equal('stream' in storeCalls[1], false);

      const plainCalls = [];
      const plainOrg = makeOrg(store, async () => {
        plainCalls.push(1);
        return {
          ok: false,
          status: 400,
          headers: { 'content-type': 'application/json' },
          text: async () => JSON.stringify({ error: { message: 'invalid model' } }),
        };
      });
      plainOrg.saveConfig({ apiMode: 'responses' });
      await assert.rejects(() => plainOrg.callChat([{ role: 'user', content: 'U' }]), /HTTP 400.*invalid model/);
      assert.equal(plainCalls.length, 1, '无关 400 不重试');
      store.close();
    });

    await t('2j 无 res.text', '只有 json() 的 mock 替身仍可解析（typeof res.text 嗅探）', async () => {
      const store = freshStore();
      const org = makeOrg(store, async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          output_text: 'RESP 文本',
          choices: [{ message: { role: 'assistant', content: 'CHAT 文本' } }],
        }),
      }));
      assert.equal(await org.callChat([{ role: 'user', content: 'ping' }]), 'CHAT 文本', 'json 替身走 chat 解析');
      org.saveConfig({ apiMode: 'responses' });
      assert.equal(await org.callChat([{ role: 'user', content: 'ping' }]), 'RESP 文本', 'json 替身走 output_text 分支');
      store.close();
    });

    await t('2j SSE', 'chat_completions SSE：delta 累加、[DONE]、keep-alive 与思考增量过滤', async () => {
      const store = freshStore();
      const sse = [
        ': SSE-Keep-Alive',
        'event: SSE-Keep-Alive',
        'data: {}',
        '',
        'data: {"choices":[{"delta":{"role":"assistant"}}]}',
        '',
        'data: {"choices":[{"delta":{"reasoning_content":"这段思考不应出现"}}]}',
        '',
        'data: {"choices":[{"delta":{"thinking":"这段也不应出现"}}]}',
        '',
        'data: {"choices":[{"delta":{"content":"你好"}}]}',
        '',
        'data: {"choices":[{"delta":{"content":"，世界"}}]}',
        '',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      const org = makeOrg(store, async () => sseRes(sse));
      assert.equal(await org.callChat([{ role: 'user', content: 'U' }]), '你好，世界');

      // 无 content-type，仅凭首非空行 data: 识别 SSE
      const store2 = freshStore();
      const bare = makeOrg(store2, async () => ({
        ok: true,
        status: 200,
        text: async () => 'data: {"choices":[{"delta":{"content":"A"}}]}\n\ndata: [DONE]\n\n',
      }));
      assert.equal(await bare.callChat([{ role: 'user', content: 'U' }]), 'A');

      // SSE 里的 error 对象必须抛出
      const store3 = freshStore();
      const errOrg = makeOrg(store3, async () => sseRes('data: {"error":{"message":"quota exceeded"}}\n\n'));
      await assert.rejects(() => errOrg.callChat([{ role: 'user', content: 'U' }]), /quota exceeded/);
      store.close();
      store2.close();
      store3.close();
    });

    await t('2j SSE', 'responses SSE：completed 全文优先、delta 累加不重复、思考增量过滤', async () => {
      const store = freshStore();
      const withCompleted = [
        'event: response.created',
        'data: {"type":"response.created","response":{"id":"r1"}}',
        '',
        'event: response.reasoning_summary_text.delta',
        'data: {"type":"response.reasoning_summary_text.delta","delta":"思考片段"}',
        '',
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"片段一"}',
        '',
        'data: {"type":"response.output_text.delta","delta":"片段二"}',
        '',
        'event: response.completed',
        'data: {"type":"response.completed","response":{"output_text":"完整全文"}}',
        '',
      ].join('\n');
      const org = makeOrg(store, async () => sseRes(withCompleted));
      org.saveConfig({ apiMode: 'responses' });
      assert.equal(await org.callChat([{ role: 'user', content: 'U' }]), '完整全文', 'completed 全文优先，绝不与 delta 双倍拼接');

      // 没有 completed 时累加 output_text.delta，忽略 reasoning 增量
      const deltaOnly = [
        'event: response.reasoning_text.delta',
        'data: {"type":"response.reasoning_text.delta","delta":"思考"}',
        '',
        'data: {"type":"response.output_text.delta","delta":"甲"}',
        '',
        'data: {"type":"response.output_text.delta","delta":"乙"}',
        '',
        'event: response.completed',
        'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":""}]}]}}',
        '',
      ].join('\n');
      const store2 = freshStore();
      const org2 = makeOrg(store2, async () => sseRes(deltaOnly));
      org2.saveConfig({ apiMode: 'responses' });
      assert.equal(await org2.callChat([{ role: 'user', content: 'U' }]), '甲乙', 'completed 无全文时回退 delta 累加');

      // completed 用 output 数组给全文
      const outputArray = [
        'data: {"type":"response.output_text.delta","delta":"不应出现"}',
        '',
        'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"数组全文"}]}]}}',
        '',
      ].join('\n');
      const store3 = freshStore();
      const org3 = makeOrg(store3, async () => sseRes(outputArray));
      org3.saveConfig({ apiMode: 'responses' });
      assert.equal(await org3.callChat([{ role: 'user', content: 'U' }]), '数组全文');
      store.close();
      store2.close();
      store3.close();
    });

    await t('2j SSE', 'responses SSE / 顶层 JSON：response.failed、error 事件与 { error } 一律抛出', async () => {
      const store = freshStore();
      const failed = makeOrg(store, async () => sseRes(
        'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"message":"upstream boom"}}}\n\n',
      ));
      failed.saveConfig({ apiMode: 'responses' });
      await assert.rejects(() => failed.callChat([{ role: 'user', content: 'U' }]), /upstream boom/);

      const errorEvent = makeOrg(store, async () => sseRes(
        'event: error\ndata: {"type":"error","message":"bad request"}\n\n',
      ));
      errorEvent.saveConfig({ apiMode: 'responses' });
      await assert.rejects(() => errorEvent.callChat([{ role: 'user', content: 'U' }]), /bad request/);

      const jsonError = makeOrg(store, async () => jsonRes({ error: { message: 'invalid api key' } }));
      await assert.rejects(() => jsonError.callChat([{ role: 'user', content: 'U' }]), /invalid api key/);
      store.close();
    });
  }

  // =====================================================================
  // 2k. T8：项目查重 / workspace 保护与回填 / 手动合并 / MCP 旧 bug
  // =====================================================================
  {
    const {
      AiOrganizer, buildOrganizePrompt, normalizeProjectName,
    } = require(path.join(ROOT, 'src/main/ai-organizer'));
    const {
      normWorkspacePath, isGenericWorkspace, workspaceContains, workspacesOverlap,
    } = require(path.join(ROOT, 'src/main/db'));

    const addConvForT8 = (store, externalId, updatedAt) => store.upsertConversation({
      source: 'claude-code', externalId, ingestMethod: 'local', createdAt: updatedAt - 1000, updatedAt,
      messages: [{ role: 'user', content: `问题 ${externalId}` }, { role: 'assistant', content: '回答' }],
    });

    const addLinkedConv = (store, externalId, workspace, projectId, locked = 0) => {
      const c = store.upsertConversation({
        source: 'claude-code', externalId, ingestMethod: 'local', workspace,
        messages: [{ role: 'user', content: `会话 ${externalId}` }, { role: 'assistant', content: '回答' }],
      });
      store.db.prepare('UPDATE conversations SET project_id = ?, project_locked = ? WHERE id = ?').run(projectId, locked, c.id);
      return c;
    };

    await t('2k 泛化目录', 'isGenericWorkspace / workspacesOverlap：空值、根、主目录、桌面/下载/文档、临时目录；空串不互相命中', () => {
      for (const p of ['', null, undefined, '/', 'C:/', 'C:\\', os.homedir(), path.join(os.homedir(), 'Desktop'),
        path.join(os.homedir(), 'Downloads'), path.join(os.homedir(), 'Documents'), path.join(os.homedir(), '桌面'),
        path.join(os.homedir(), '下载'), path.join(os.homedir(), '文档'), '/home/me', '/Users/me', 'C:/Users/me',
        '/home/me/Desktop', '/home/me/下载', '/tmp', os.tmpdir(), 'C:/Users/me/AppData/Local/Temp']) {
        assert.equal(isGenericWorkspace(p), true, `应判为泛化目录：${p}`);
      }
      assert.equal(isGenericWorkspace('/home/me/app'), false);
      assert.equal(isGenericWorkspace('C:\\Proj\\A'), false);
      assert.equal(isGenericWorkspace('/w/a'), false);
      assert.equal(workspacesOverlap('', ''), false, '空串与空串不互相命中');
      assert.equal(workspacesOverlap('', '/w/a'), false);
      assert.equal(workspacesOverlap('C:\\Proj\\A\\', 'c:/proj/a'), true, '反斜杠/盘符大小写/尾部斜杠应视为同一目录');
      assert.equal(workspacesOverlap('/w/a', '/w/a/src'), true, '上下级命中');
      assert.equal(workspacesOverlap('/w/a', '/w/a-other'), false, '前缀近似不是上下级');
      assert.equal(workspaceContains('/w/a', '/w/a'), true);
      assert.equal(normWorkspacePath('C:\\Proj\\A\\'), 'c:/proj/a');

      // matchProjectByWorkspace 必须跳过存量里的泛化 workspace 事项
      const s = freshStore();
      const desktopWs = path.join(os.homedir(), 'Desktop');
      const homeProj = s.saveProject({ name: '存量泛化事项', workspace: desktopWs });
      assert.equal(s.matchProjectByWorkspace(desktopWs), null, '主目录 Desktop 事项不参与工作区匹配');
      const conv = s.upsertConversation({
        source: 'claude-code', externalId: 'generic-ws-conv', ingestMethod: 'local',
        workspace: path.join(desktopWs, '某个项目'), messages: [{ role: 'user', content: '不应被泛化事项吸走' }],
      });
      assert.equal(s.getConversation(conv.id, { limit: 1 }).project_id, null);
      assert.equal(s.getProject(homeProj.id).workspace, desktopWs, '存量数据原样保留，仅匹配时跳过');
      s.close();
    });

    await t('2k 名称查重', '名称归一化精确查重：空白/标点/大小写差异命中；不同专项不命中；已结项不参与；不做前缀匹配', () => {
      const s = freshStore();
      const org = new AiOrganizer({ store: s });
      const p = s.saveProject({ name: '搭饭小馆 Android 版', workspace: 'C:\\Proj\\A\\' });
      const same = org._applyProjectMatch({ action: 'new', newProjectName: '搭饭小馆android版。' }, { workspace: 'c:/proj/a' });
      assert.equal(same, p.id, '归一化后完全相等应按 existing 归入已有事项');
      assert.equal(s.listProjects().length, 1);
      assert.equal(normalizeProjectName('搭饭小馆 Android 版'), '搭饭小馆android版');

      const win = s.saveProject({ name: 'Windows C 盘清理' });
      const other = org._applyProjectMatch({ action: 'new', newProjectName: 'Windows 网络优化' }, {});
      assert.notEqual(other, win.id, '互不相干的专项任务不得按公共前缀合并');
      assert.equal(s.listProjects().length, 3);

      const archived = s.saveProject({ name: '已结项事项', archived: true });
      const recreated = org._applyProjectMatch({ action: 'new', newProjectName: '已结项事项。' }, {});
      assert.notEqual(recreated, archived.id, '已结项事项不参与查重');
      assert.equal(s.listProjects().length, 4);
      assert.equal(s.listProjects({ includeArchived: true }).length, 5);

      // 纯前缀不同名：仍然新建
      const n1 = org._applyProjectMatch({ action: 'new', newProjectName: 'Claude 桌面端' }, {});
      const n2 = org._applyProjectMatch({ action: 'new', newProjectName: 'Claude 桌面端主题插件' }, {});
      assert.notEqual(n1, n2, '只做完全相等查重，不做前缀/相似度匹配');
      s.close();
    });

    await t('2k 新建 workspace', 'AI 新建事项：非泛化且未被占用才写 workspace；泛化目录、被占用目录及其上下级都不写入', () => {
      const s = freshStore();
      const org = new AiOrganizer({ store: s });
      const occupied = s.saveProject({ name: '占用事项', workspace: 'C:\\Proj\\A\\' });

      const a = org._applyProjectMatch({ action: 'new', newProjectName: '新目录事项' }, { workspace: 'D:\\New\\Proj\\' });
      assert.equal(s.getProject(a).workspace, 'D:\\New\\Proj\\', '无冲突目录应写入');
      const child = org._applyProjectMatch({ action: 'new', newProjectName: '子目录事项' }, { workspace: 'd:/new/proj/src' });
      assert.equal(s.getProject(child).workspace, null, '已是活跃事项的下级目录不得写入');
      const parent = org._applyProjectMatch({ action: 'new', newProjectName: '上级目录事项' }, { workspace: 'C:\\Proj' });
      assert.equal(s.getProject(parent).workspace, null, '已是活跃事项的上级目录不得写入');
      const same = org._applyProjectMatch({ action: 'new', newProjectName: '同一目录事项' }, { workspace: 'c:/proj/a' });
      assert.equal(s.getProject(same).workspace, null, '同一目录（归一化后）不得写入');

      for (const [i, ws] of ['', '/', 'C:/', os.homedir(), path.join(os.homedir(), 'Desktop'), '/tmp'].entries()) {
        const id = org._applyProjectMatch({ action: 'new', newProjectName: `泛化目录事项 ${i}` }, { workspace: ws });
        assert.equal(s.getProject(id).workspace, null, `泛化目录不得落库：${ws}`);
      }
      assert.equal(s.getProject(occupied.id).workspace, 'C:\\Proj\\A\\');
      s.close();
    });

    await t('2k B2b 回填', '存量事项补 workspace：多数目录占比 ≥50% 时回填，不足、泛化或被其他活跃事项占用时不填', () => {
      const s = freshStore();
      const p = s.saveProject({ name: '多数目录事项' });
      addLinkedConv(s, 'b2b-a1', '/w/a', p.id);
      addLinkedConv(s, 'b2b-a2', '/w/a', p.id);
      addLinkedConv(s, 'b2b-b1', '/w/b', p.id);
      assert.equal(s.backfillProjectWorkspace(p.id).workspace, '/w/a', '2/3 ≥ 50% 应回填');

      const half = s.saveProject({ name: '正好一半事项' });
      addLinkedConv(s, 'b2b-half-1', '/w/half', half.id);
      addLinkedConv(s, 'b2b-half-2', '/w/other', half.id);
      assert.equal(s.backfillProjectWorkspace(half.id).workspace, '/w/half', '正好 50% 应回填');

      const low = s.saveProject({ name: '不足一半事项' });
      addLinkedConv(s, 'b2b-low-1', '/w/low', low.id);
      addLinkedConv(s, 'b2b-low-2', '/w/x', low.id);
      addLinkedConv(s, 'b2b-low-3', '/w/y', low.id);
      assert.equal(s.backfillProjectWorkspace(low.id).workspace, null, '不足 50% 不填');

      const generic = s.saveProject({ name: '泛化目录事项' });
      addLinkedConv(s, 'b2b-g1', '/tmp', generic.id);
      addLinkedConv(s, 'b2b-g2', os.homedir(), generic.id);
      assert.equal(s.backfillProjectWorkspace(generic.id).workspace, null, '泛化目录不参与回填');

      const other = s.saveProject({ name: '占用者', workspace: '/w/occupied' });
      const blocked = s.saveProject({ name: '被占用事项' });
      addLinkedConv(s, 'b2b-occ-1', '/w/occupied', blocked.id);
      addLinkedConv(s, 'b2b-occ-2', '/w/occupied', blocked.id);
      assert.equal(s.backfillProjectWorkspace(blocked.id).workspace, null, '被其他活跃事项占用的目录不得回填');
      assert.equal(s.getProject(other.id).workspace, '/w/occupied');
      s.close();
    });

    await t('2k 合并事项', 'mergeProjects：会话全部迁移且 locked=1；结论归一化去重；progress 取较新；nextStep 拼接；源被删；记忆包结构完整', () => {
      const s = freshStore();
      const base = 1_800_000_000_000;
      const target = s.saveProject({
        name: '目标事项', state: '待验证', workspace: '/w/target',
        progress: '目标进展', decisions: ['结论甲。', '共同结论'], rejected: ['否决甲'],
        nextStep: '目标下一步',
      });
      const source = s.saveProject({
        name: '源事项', state: '卡住', workspace: '/w/source',
        progress: '源进展', decisions: ['共同结论；', '结论乙。'], rejected: ['否决甲;', '否决乙'],
        nextStep: '源下一步',
      });
      s.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(base - 3000, target.id);
      s.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(base - 1000, source.id);
      const c1 = addLinkedConv(s, 'merge-c1', '/tmp/x', source.id, 0);
      const c2 = addLinkedConv(s, 'merge-c2', '/tmp/y', source.id, 1);
      const movedBefore = Date.now();
      const r = s.mergeProjects(source.id, target.id);
      assert.equal(r.movedConversations, 2);
      assert.equal(r.mergedDecisions, 3, '目标顺序在前，按 trim+去末尾标号去重后共 3 条');
      assert.deepEqual(r.project.decisions, ['结论甲。', '共同结论', '结论乙。']);
      assert.deepEqual(r.project.rejected, ['否决甲', '否决乙']);
      assert.equal(r.project.progress, '源进展', 'updated_at 较新的源进展胜出');
      assert.equal(r.project.nextStep, '目标下一步；源下一步');
      assert.equal(r.project.state, '待验证', '状态保留目标');
      assert.equal(r.project.workspace, '/w/target', 'workspace 保留目标');
      assert.equal(r.state, '待验证');
      assert.ok(r.project.updatedAt >= movedBefore, '目标 updated_at 应刷新');
      assert.equal(s.getProject(source.id), null, '源事项应被删除');
      for (const c of [c1, c2]) {
        const row = s.db.prepare('SELECT project_id, project_locked FROM conversations WHERE id = ?').get(c.id);
        assert.equal(row.project_id, target.id);
        assert.equal(Number(row.project_locked), 1, '手动合并迁移的会话应锁定');
      }
      const pack = s.exportMemoryPack();
      assert.equal(pack.version, 'mem0-memory-pack-v1');
      assert.ok(Array.isArray(pack.memories) && Array.isArray(pack.projects));
      const packed = pack.projects.find((p) => p.id === target.id);
      assert.ok(packed, '记忆包应包含目标事项');
      assert.deepEqual(packed.decisions, r.project.decisions);
      assert.ok(!pack.projects.some((p) => p.id === source.id), '记忆包不应包含已删除的源事项');
      s.close();
    });

    await t('2k 合并 workspace', '目标 workspace 为空：未被占用的源 workspace 可用；源为空则按 B2b 从迁移会话回填；被占用不填', () => {
      const s = freshStore();
      const t1 = s.saveProject({ name: '目标一' });
      const s1 = s.saveProject({ name: '源一', workspace: '/w/merge-src' });
      assert.equal(s.mergeProjects(s1.id, t1.id).project.workspace, '/w/merge-src');

      const t2 = s.saveProject({ name: '目标二' });
      const s2 = s.saveProject({ name: '源二', workspace: '/tmp' });
      addLinkedConv(s, 'merge-ws-conv', '/w/from-conv', s2.id);
      assert.equal(s.mergeProjects(s2.id, t2.id).project.workspace, '/w/from-conv', '源为泛化时按迁移会话 B2b 回填');

      const t3 = s.saveProject({ name: '目标三' });
      const s3 = s.saveProject({ name: '源三', workspace: '/w/occupied-source' });
      s.saveProject({ name: '占用者二', workspace: '/w/occupied-source' });
      assert.equal(s.mergeProjects(s3.id, t3.id).project.workspace, null, '被其他活跃事项占用的源目录不得写入');
      s.close();
    });

    await t('2k 合并校验与回滚', '自合并/不存在/已结项报错；事务中途失败整体回滚', () => {
      const s = freshStore();
      const a = s.saveProject({ name: 'A 事项', decisions: ['A 结论'], nextStep: 'A 步' });
      const b = s.saveProject({ name: 'B 事项', decisions: ['B 结论'], nextStep: 'B 步' });
      const arch = s.saveProject({ name: '已结项', archived: true });
      assert.throws(() => s.mergeProjects(a.id, a.id), /不能把事项合并到它自己/);
      assert.throws(() => s.mergeProjects('missing', b.id), /源事项不存在/);
      assert.throws(() => s.mergeProjects(a.id, 'missing'), /目标事项不存在/);
      assert.throws(() => s.mergeProjects(arch.id, b.id), /源事项已结项/);
      assert.throws(() => s.mergeProjects(a.id, arch.id), /目标事项已结项/);
      assert.throws(() => s.mergeProjects('', ''), /不能为空/);

      const moved = addLinkedConv(s, 'rollback-c', '/tmp/rb', a.id, 0);
      const before = {
        a: s.getProject(a.id), b: s.getProject(b.id),
        conv: s.db.prepare('SELECT project_id, project_locked FROM conversations WHERE id = ?').get(moved.id),
      };
      const orig = s.db.prepare.bind(s.db);
      s.db.prepare = (sql) => {
        if (/^DELETE FROM projects WHERE id = \?$/.test(sql)) throw new Error('mock delete boom');
        return orig(sql);
      };
      try {
        assert.throws(() => s.mergeProjects(a.id, b.id), /mock delete boom/);
      } finally {
        s.db.prepare = orig;
      }
      assert.deepEqual(s.getProject(a.id), before.a, '回滚后源事项不变');
      assert.deepEqual(s.getProject(b.id), before.b, '回滚后目标事项不变');
      assert.deepEqual(s.db.prepare('SELECT project_id, project_locked FROM conversations WHERE id = ?').get(moved.id), before.conv,
        '回滚后会话归属与锁标记不变');
      s.close();
    });

    await t('2k 串行同名新建', '连续整理两条都返回 new 且同名：第二条归入第一条新建的事项，不重复新建', async () => {
      const s = freshStore();
      let calls = 0;
      const fetchImpl = async () => {
        calls++;
        const content = JSON.stringify({
          shortTitle: '同名事项会话', summary: '同一产品的两段对话', decisions: [], nextStep: '',
          projectMatch: { action: 'new', newProjectName: '搭饭小馆同步引擎' }, pitfallCard: null,
        });
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      };
      const org = new AiOrganizer({ store: s, fetchImpl, now: () => 1_800_000_100_000 });
      org.saveConfig({ enabled: true, provider: 'openai', baseUrl: 'https://example.com/v1', model: 'mock', apiKey: 'test-key-1234567890' });
      const c1 = addConvForT8(s, 'serial-a', 1_800_000_050_000);
      const c2 = addConvForT8(s, 'serial-b', 1_800_000_060_000);
      assert.ok(await org.organizeConversation(c1.id));
      assert.equal(s.listProjects().length, 1);
      const firstId = s.listProjects()[0].id;
      assert.ok(await org.organizeConversation(c2.id));
      assert.equal(s.listProjects().length, 1, '同名第二条不得重复新建');
      assert.equal(s.getConversation(c2.id, { limit: 1 }).project_id, firstId);
      assert.equal(calls, 2);
      s.close();
    });

    await t('2k Prompt', 'buildOrganizePrompt：包含事项进展/当前会话目录/新规则关键句；无 workspace 参数不报错', async () => {
      const prompt = buildOrganizePrompt(
        [{ id: 'p1', name: '事项一', workspace: '/w/p1', state: '推进中', progress: '当前进展内容' }],
        '用户：问题\n助手：回答',
        '/w/current/dir',
      );
      for (const key of ['当前进展内容', '当前对话所在目录：/w/current/dir', '同一代码仓库', '同一持续演进产品',
        '彼此独立的插件', '互不相干的专项任务', '语义最具体', '多轮推进', '日常零散独立问答']) {
        assert.ok(prompt.includes(key), `prompt 应包含 ${key}`);
      }
      const old = buildOrganizePrompt([], '仅对话');
      assert.ok(old.includes('当前对话所在目录：'), '未传 workspace 时按空串处理');

      // 活跃事项 progress 的回退顺序与截断：progress > nextStep > 第一条 decisions，压成单行约 80 字
      const s = freshStore();
      const long = '长'.repeat(120);
      s.saveProject({ name: '进展事项', progress: `第一行\n${long}` });
      s.saveProject({ name: '下一步事项', nextStep: '回退下一步' });
      s.saveProject({ name: '结论事项', decisions: ['回退第一条结论'] });
      let captured = '';
      const fetchImpl = async (url, opts) => {
        captured = JSON.parse(opts.body).messages[1].content;
        const content = JSON.stringify({ shortTitle: 't', summary: 's', projectMatch: { action: 'none' }, pitfallCard: null });
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      };
      const org = new AiOrganizer({ store: s, fetchImpl, now: () => 1_800_000_200_000 });
      org.saveConfig({ enabled: true, provider: 'openai', baseUrl: 'https://example.com/v1', model: 'mock', apiKey: 'test-key-1234567890' });
      const c = addConvForT8(s, 'prompt-conv', 1_800_000_150_000);
      assert.ok(await org.organizeConversation(c.id));
      const line = captured.split('\n').find((x) => x.startsWith('当前活跃推进事项：'));
      assert.ok(line, 'prompt 应包含活跃事项列表');
      const listed = JSON.parse(line.slice('当前活跃推进事项：'.length));
      const byName = Object.fromEntries(listed.map((p) => [p.name, p.progress]));
      assert.equal(byName['进展事项'], `第一行 ${long}`.slice(0, 80), 'progress 压成单行并截断约 80 字');
      assert.equal(byName['下一步事项'], '回退下一步', 'progress 为空回退 nextStep');
      assert.equal(byName['结论事项'], '回退第一条结论', 'nextStep 也为空时回退第一条 decisions');
      assert.ok(!line.includes('\\n'), 'progress 中不应残留换行');
      s.close();
    });

    await t('2k none 不解绑', 'AI 判为 none：已有归属的会话不变、不触发 B2b 回填', async () => {
      const s = freshStore();
      const p = s.saveProject({ name: '未回填事项' });
      const c = addLinkedConv(s, 'none-keep', '/w/should-not-fill', p.id, 0);
      const fetchImpl = async () => {
        const content = JSON.stringify({ shortTitle: '无关问答', summary: '日常零散问答', projectMatch: { action: 'none' }, pitfallCard: null });
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      };
      const org = new AiOrganizer({ store: s, fetchImpl, now: () => 1_800_000_300_000 });
      org.saveConfig({ enabled: true, provider: 'openai', baseUrl: 'https://example.com/v1', model: 'mock', apiKey: 'test-key-1234567890' });
      assert.ok(await org.organizeConversation(c.id));
      assert.equal(s.getConversation(c.id, { limit: 1 }).project_id, p.id, 'action=none 不得解绑已有归属');
      assert.equal(s.getProject(p.id).workspace, null, 'action=none 不应触发 B2b 回填');
      s.close();
    });

    await t('2k 合并前查重读取最新列表', 'prompt 构造后库里新增同名事项：写库前重新读取，按 existing 命中而不是重复新建', () => {
      const s = freshStore();
      const org = new AiOrganizer({ store: s });
      // 模拟 prompt 构造时列表为空，随后另一个会话抢先新建了同名事项
      const newId = org._applyProjectMatch({ action: 'new', newProjectName: '最新同名事项' }, {});
      const again = org._applyProjectMatch({ action: 'new', newProjectName: '最新同名 事项。' }, {});
      assert.equal(again, newId);
      assert.equal(s.listProjects().length, 1);
      s.close();
    });
  }

  // =====================================================================
  // 2l. T9a-1 / T10-1 会话分类：agent_task / trivial / chat
  // =====================================================================
  {
    const {
      classifyConversation, isFollowupSubstantive, scoreFirstMessage,
      isMachineAuthored, isHumanShortFollowup, CLASSIFY_RULES_VERSION, normalizeConstraintText,
    } = require(path.join(ROOT, 'src/main/classify'));
    // 按需补足正文到 ≥300 字，只追加中性说明，保持首条既有特征原样
    const pad = (text, n = 320) => {
      let s = String(text);
      while ([...s].length < n) s += '\n补充正文：这段说明只用于把首条补足到 300 字以上，不改变原有的工单与角色特征。';
      return s;
    };
    const S1 = pad([
      '任务编号：T-004',
      '目标：完成 Linear VAN-224（M0-4 Build Spike），验证构建链路…',
      '范围：',
      '- 可新增/可修改（仅限工作区 D:\\work\\glint）…',
      '验收标准：构建通过且产物能启动。',
    ].join('\n'));
    const S2 = pad([
      '任务编号：T-002',
      '目标：对应 Linear VAN-222（M0-2），在仓库根目录落盘锁定的 DESIGN.md …',
      '范围：',
      '- 只读参考输入：…',
      '交付物：',
    ].join('\n'));
    const S3 = pad([
      '请作为资深后端与数据架构师，对以下 GitHub 仓库进行深度代码审计…',
      '【前置强约束（必读）】',
      '1. 只读审计，不改代码。',
      '【核心审查维度】',
      '一致性与边界。',
      '【输出格式】',
      '按严重级别列表。',
    ].join('\n'));
    const S4 = pad([
      '你是一位熟悉 Electron 和 Chrome 扩展性能的资深工程师。请审核我附上的源码…',
      '一、产品背景',
      '本地对话备份工具。',
      '二、已经做过的优化',
      '减少了主进程阻塞。',
      '三、希望你重点看',
      '插件桥与采集性能。',
    ].join('\n'));
    const first = (text) => [{ role: 'user', content: text }];
    const withFollowups = (text, ...followups) => [
      { role: 'user', content: text },
      ...followups.map((x) => ({ role: 'user', content: x })),
    ];

    await t('2l classify', '4 个真实执行类首条 → agent_task（1/2 硬工单，3/4 软命中）', () => {
      const expected = [[S1, true], [S2, true], [S3, false], [S4, false]];
      for (const [text, hard] of expected) {
        const r = classifyConversation(first(text));
        assert.equal(r.kind, 'agent_task', text.slice(0, 30));
        assert.equal(r.hard, hard);
        assert.ok(r.score >= 2);
      }
    });

    await t('2l classify', '附录 1 首条 + 各种续跑/附和后续 → 仍为 agent_task', () => {
      for (const followup of [
        '继续完成任务（任务文件 D:\\work\\tasks\\T-004-build-spike.md）',
        '继续执行，如果报错就回滚',
        '可以，按文档继续做不要改测试',
        '继续',
      ]) {
        assert.equal(classifyConversation(withFollowups(S1, followup)).kind, 'agent_task', followup);
      }
    });

    await t('2l classify', '硬工单：只有 1 条实质 + 2 条继续 → agent_task（实质 < 2）', () => {
      assert.equal(classifyConversation(withFollowups(S1, '为什么不用方案二？', '继续', '继续')).kind, 'agent_task');
      assert.equal(classifyConversation(withFollowups(S1, '为什么不用方案二？', '继续')).kind, 'agent_task');
    });

    await t('2l classify', '硬工单：2 条实质追问且占后续 100% → chat', () => {
      assert.equal(classifyConversation(withFollowups(S1, '为什么不用方案二？', '那 Windows 下权限怎么处理？')).kind, 'chat');
      // 2/4 = 50% 仍达到门槛；1/3 = 33% 不够
      assert.equal(classifyConversation(withFollowups(S1, '为什么不用方案二？', '那 Windows 下权限怎么处理？', '继续', '继续')).kind, 'chat');
      assert.equal(classifyConversation(withFollowups(S1, '为什么不用方案二？', '继续', '继续')).kind, 'agent_task');
    });

    await t('2l classify', '软命中：附录 4 首条 + 1 条追问 → chat；网页来源无后续 → chat', () => {
      assert.equal(classifyConversation(withFollowups(S4, '为什么不用方案二？')).kind, 'chat');
      assert.equal(classifyConversation(first(S4), { source: 'chatgpt-web' }).kind, 'chat');
      assert.equal(classifyConversation(first(S3), { source: 'chatgpt-web' }).kind, 'agent_task', '有执行约束的网页来源不降权');
    });

    await t('2l classify', '首条 400 字普通需求（无特征）→ chat；<300 字即使有工单字段也不是 agent_task', () => {
      assert.equal(classifyConversation(first('这是一段普通需求描述，需要实现一个列表页。'.repeat(20))).kind, 'chat');
      const short = '任务编号：T-9\n目标：小任务\n范围：无\n验收标准：通过\n仅限工作区';
      assert.ok([...short].length < 300);
      // T10：硬工单加了「首条 ≥300 字」门槛，不足 300 字时即使工单特征齐全也不再算硬工单
      assert.equal(scoreFirstMessage(short).hard, false, '正文不足 300 字不算硬工单');
      assert.equal(scoreFirstMessage(short).fieldCount, 4, '工单字段仍照常计分');
      assert.equal(classifyConversation(first(short)).kind, 'chat', '但正文不足 300 字仍不算 agent_task');
    });

    await t('2l classify', 'trivial：「你好」「谢谢」；含代码/路径/URL/附件/多轮/长回复都不是 trivial', () => {
      assert.equal(classifyConversation([
        { role: 'user', content: '你好' }, { role: 'assistant', content: '你好！有什么可以帮你？' },
      ]).kind, 'trivial');
      assert.equal(classifyConversation([
        { role: 'user', content: '谢谢' }, { role: 'assistant', content: '不客气！' },
      ]).kind, 'trivial');
      assert.equal(classifyConversation([
        { role: 'user', content: 'Electron 打包白屏怎么排查' }, { role: 'assistant', content: `${'排查过程。'.repeat(80)}\n\`\`\`js\nconsole.log(1)\n\`\`\`` },
      ]).kind, 'chat');
      assert.equal(classifyConversation([{ role: 'user', content: '这个怎么修' }], { strippedBlocks: 1 }).kind, 'chat');
      assert.equal(classifyConversation([{ role: 'user', content: '看下 D:\\work\\a.txt' }]).kind, 'chat');
      assert.equal(classifyConversation([{ role: 'user', content: '看下 https://example.com/a' }]).kind, 'chat');
      assert.equal(classifyConversation([{ role: 'user', content: '一' }, { role: 'user', content: '二' }, { role: 'user', content: '三' }]).kind, 'chat');
    });

    await t('2l classify', 'scoreFirstMessage：工单字段区分「验收/验收标准」「交付/交付物」，小节与角色、约束各计 1 分', () => {
      const r = scoreFirstMessage([
        '任务编号：T-1',
        '**目标**：做一件事',
        '## 范围：全仓库',
        '- **验收标准**：通过',
        '交付物：报告',
        '【一】A',
        '【二】B',
        '【三】C',
      ].join('\n'));
      assert.deepEqual(r.fields.sort(), ['交付物', '任务编号', '目标', '范围', '验收标准'].sort());
      assert.equal(r.fieldCount, 5);
      assert.equal(r.fieldScore, 2);
      assert.equal(r.sections, true);
      assert.equal(r.role, false);
      assert.equal(r.constraint, false);
      assert.equal(r.score, 3);
      assert.equal(scoreFirstMessage('你是一位工程师。\n仅限工作区').fieldCount, 0);
      assert.equal(scoreFirstMessage('你是一位工程师。\n仅限工作区').score, 2);
      assert.equal(scoreFirstMessage('目标：x').fieldScore, 1);
      assert.equal(scoreFirstMessage('任务编号/目标/范围 都没有冒号').fieldScore, 0);
    });

    await t('2l classify', 'isFollowupSubstantive：续跑与短附和不算，问号/追问词/≥25 字算', () => {
      assert.equal(isFollowupSubstantive('继续'), false);
      assert.equal(isFollowupSubstantive('继续完成任务（任务文件 D:\\work\\tasks\\T-004.md）'), false);
      assert.equal(isFollowupSubstantive('请继续'), false);
      assert.equal(isFollowupSubstantive('可以，按文档继续做不要改测试'), false);
      assert.equal(isFollowupSubstantive('为什么不用方案二？'), true);
      assert.equal(isFollowupSubstantive('那 Windows 下权限怎么处理'), true);
      assert.equal(isFollowupSubstantive('请把这段代码的边界条件、异常路径和并发行为都解释一遍'), true);
      assert.equal(isFollowupSubstantive('`继续`'), false, '去掉反引号包裹内容后为空，按短附和');
      assert.equal(isFollowupSubstantive('`继续` 这段代码）'), false, '剩余不足 25 字且无问号/追问词，按短附和');
    });

    await t('2l classify', 'T10 回归样本：test/fixtures/agent-task-samples.json 逐条断言（4 条执行记录 + 7 条真人反例）', () => {
      const pack = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/agent-task-samples.json'), 'utf8'));
      assert.ok(Array.isArray(pack.samples) && pack.samples.length >= 10, '样本数');
      assert.ok(pack.samples.filter((s) => s.expect === 'chat').length >= 6, '真人反例至少 6 条');
      assert.ok(pack.samples.filter((s) => s.expect === 'agent_task').length >= 3, '执行记录样本至少 3 条');
      for (const s of pack.samples) {
        const r = classifyConversation(s.messages, { source: s.source || '', strippedBlocks: 0 });
        assert.equal(r.kind, s.expect, `${s.name}（${s.why}）期望 ${s.expect}，实际 ${r.kind}`);
      }
    });

    await t('2l classify', 'T10 约束词改正则：反引号/** 不再打断匹配，「、」「或」可连接多条命令', () => {
      for (const text of [
        '不要执行 `git commit`、`git reset` 或 `git push`',
        '（不 `push`）',
        '**严禁触碰或越界**',
        '可只读参考仓库外的文档',
        '明确不做（严禁触碰或越界）',
        '工作目录与唯一 Git 仓库',
        '落盘位置固定',
        '前置强约束（必读）',
        'tasks/RULES.md 里的规则',
        'Gate 2 独立复核',
        '阶段 commit 只到本地',
        '验收人：主会话',
      ]) assert.equal(scoreFirstMessage(`任务编号：T-1\n目标：做一件事\n${text}`).constraint, true, text);
      assert.equal(scoreFirstMessage('请不要修改任何原始会话文件，也不要新增依赖').constraint, false, '「不要修改」不是 git 约束');
      assert.equal(normalizeConstraintText('**不 `push`**'), '不 push');
      assert.equal(CLASSIFY_RULES_VERSION, 3);
    });

    await t('2l classify', 'T10 机器味：工单字段 / [MAJOR-x] / 列表+代码 / 行号 / 小标题 / 报告词；真人短句不是机器味', () => {
      for (const text of [
        '目标：改一处\n范围：只改一个文件',
        '修复清单：\n[MAJOR-1] key 缺失\n[MINOR-2] 文案错字',
        '请处理：\n- `src/a.js` 的 retry()\n- `src/b.js` 的 timeout()\n- `src/c.js` 的 abort()',
        `${'说明文字。'.repeat(40)}请对照 L3980-3990 修改。`,
        `## 审核结论\n${'通过。'.repeat(80)}\n## 复核结果\n${'其余通过。'.repeat(20)}`,
        `${'这次修复的说明写在这里，包含改动范围与验证方式，'.repeat(6)}交付物已放在 outputs 目录。`,
      ]) assert.equal(isMachineAuthored(text), true, text.slice(0, 24));
      for (const text of ['为什么这里还报错？', '改成蓝色吧', '不对，我说的是登录页', '你把这段代码的边界条件和异常路径都解释一遍']) {
        assert.equal(isMachineAuthored(text), false, text);
      }
      assert.equal(isHumanShortFollowup('为什么这里还报错？'), true);
      assert.equal(isHumanShortFollowup('改成蓝色吧'), false, '没有问号也没有追问词，不算短句追问');
      assert.equal(isHumanShortFollowup(`${'为什么'.repeat(30)}？`), false, '≥80 字不算短句');
    });

    await t('2l classify', 'T10 软命中：1 条真人实质不再回 chat，≥2 条才回；短句追问一律回 chat；续跑不影响', () => {
      const soft = pad('目标：把登录页改成品牌蓝。\n范围：只改登录页与主题变量。');
      assert.equal(scoreFirstMessage(soft).hard, false);
      assert.equal(classifyConversation(first(soft)).kind, 'agent_task', '无后续时软命中仍是执行记录');
      assert.equal(classifyConversation(withFollowups(soft, '为什么这里还报错？')).kind, 'chat', '短句真人追问保护');
      assert.equal(classifyConversation(withFollowups(soft, '请把这段代码的边界条件、异常路径和并发行为都解释一遍')).kind, 'agent_task', '单条长真人消息不再让软命中回 chat');
      assert.equal(classifyConversation(withFollowups(soft, '请把这段代码的边界条件、异常路径和并发行为都解释一遍', '那断网了怎么办？')).kind, 'chat', '2 条真人实质 → chat');
      assert.equal(classifyConversation(withFollowups(soft, '继续', '继续执行')).kind, 'agent_task', '续跑不影响判定');
    });

    await t('2l classify', 'T10 硬工单：机器清单不算真人实质，真人 2 条但占比 <50% 仍是执行记录', () => {
      const m = '修复清单：\n[MAJOR-1] `src/a.js` 的 retry()\n[MAJOR-2] `src/b.js` 的 timeout()\n[MAJOR-3] `src/c.js` 的 abort()';
      assert.equal(classifyConversation(withFollowups(S1, '为什么不用方案二？', '那 Windows 下权限怎么处理？')).kind, 'chat', '2 条真人实质且占 100%');
      assert.equal(classifyConversation(withFollowups(S1, '为什么不用方案二？', m, m, m, '那 Windows 下权限怎么处理？', m)).kind, 'agent_task', '真人 2/6 = 33% < 50%');
    });

    await t('2l classify', 'T10 全程机器对话兜底：首条只 1 分 + 后续 ≥2 条且 ≥80% 机器味、真人实质 0 条', () => {
      const one = pad('目标：排查漏抓原因，把结论写成报告，样例放进测试夹具，别靠人工点。');
      const m = '## 排查结果\n- [MAJOR-1] `classify.js` 约束词是死字面量\n- [MAJOR-2] 后续长消息被当成真人实质\n- [MINOR-1] 门槛太高';
      assert.equal(scoreFirstMessage(one).score, 1);
      assert.equal(classifyConversation(first(one)).kind, 'chat', '只有 1 分、无后续 → chat');
      assert.equal(classifyConversation(withFollowups(one, m, m)).kind, 'agent_task', '后续全是机器清单 → 兜底');
      assert.equal(classifyConversation(withFollowups(one, m)).kind, 'chat', '兜底要求后续 ≥2 条');
      assert.equal(classifyConversation(withFollowups(one, m, '为什么这里还报错？')).kind, 'chat', '有真人实质不兜底');
    });

    await t('2l classify', 'T10-fix P7/P8/P9：英文工单、短复核算机器味、兜底不再要求首条 ≥300 字', () => {
      // P7：英文工单字段 + Do not push 计分；纯英文按词数过长度门槛
      const en = [
        'Task ID: T-014',
        'Goal: add a bounded retry policy to the upload pipeline so transient 502 responses do not fail a whole batch. Keep the public API unchanged and add one regression test.',
        'Scope: only `src/upload/retry.ts` and `test/upload-retry.test.ts`. Do not push, do not commit, leave the worktree dirty for the reviewer.',
        'Acceptance: `npm test -- upload` passes; the retry count is capped at 3 and logged once; no new dependency.',
      ].join('\n');
      const enR = classifyConversation(first(en), { source: 'dimcode' });
      assert.equal(enR.kind, 'agent_task', '英文工单应识别');
      assert.ok(scoreFirstMessage(en).fields.includes('Task ID'));
      assert.ok(scoreFirstMessage(en).constraint, 'Do not push/commit 算执行约束');
      // P8：短复核句也是机器味；a07 那种「贴给下一个会话」算派活
      assert.equal(isMachineAuthored('## 复核结果\n- 分页循环没有处理空数组'), true);
      assert.equal(isMachineAuthored('审核结论：不通过。'), true);
      const a07 = pad('目标：修掉上传队列在断网重连后重复入队的问题。现象是断网 30 秒再恢复，同一个文件会同时出现在「等待」和「上传中」两个状态里，进度条来回跳。期望队列里同一个 fileId 只允许存在一个任务。\n范围：`src/renderer/upload-queue.js`、`test/upload-queue.test.js`，其它文件一律只看不改。改完把复现步骤写在回复里，方便我贴给下一个会话继续做。');
      const a07R = classifyConversation([{ role: 'user', content: a07 }, { role: 'user', content: '第 3 项为什么没改？' }]);
      assert.equal(a07R.hard, true, '派活标记让软命中升为硬工单');
      assert.equal(a07R.kind, 'agent_task');
      // P9：兜底去掉首条 ≥300 字要求（首条 1 个字段 + 3 条机器后续）
      const short = '任务编号：T-105（详情页复制全文 · 第一步）\n这次只做第一步：详情页动作区加一个「复制全文」按钮。';
      const r1 = '## 复核结果\n- `app.js` L2660：分页循环没有处理空数组的情况。\n审核结论：不通过。';
      const r2 = '下一步工单 T-106：加「导出 .md」，验收标准是文件名取会话标题、非法字符替换为下划线。';
      assert.ok([...short].length < 300, '首条不足 300 字');
      assert.equal(classifyConversation([{ role: 'user', content: short }, { role: 'user', content: r1 }, { role: 'user', content: r2 }]).kind, 'agent_task', '兜底不再看首条长度');
      // 短句真人保护仍对不像工单的软命中生效（h05 型）
      const softHuman = pad('目标：把设置页的「数据目录」那一行改得更像一个入口：显示当前路径、旁边一个「打开」按钮，下面一行小字说明。');
      const h05 = withFollowups(softHuman, '为什么这里显示 0 条？');
      assert.equal(classifyConversation(h05).kind, 'chat', '没有约束/派活的软命中仍保护真人');
    });
  }

  // =====================================================================
  // 2m. T9a-2 数据结构：sourceLocator 与采集游标路径一致
  // =====================================================================
  {
    await t('2m T9a-2 定位', '本机采集把 setCursor 用的 file 原样作为 sourceLocator', async () => {
      const store = freshStore();
      const file = path.join(roots['claude-code'], '-t9a-locator', 'conv.jsonl');
      write(file, [
        j({ type: 'user', sessionId: 't9a-locator', cwd: '/home/me/proj', timestamp: ts(1), message: { role: 'user', content: '定位路径测试' } }),
        j({ type: 'assistant', sessionId: 't9a-locator', timestamp: ts(2), message: { role: 'assistant', content: '收到' } }),
      ].join('\n') + '\n');
      const ing = new LocalIngestor(store, roots);
      const orig = store.upsertConversation.bind(store);
      let captured;
      store.upsertConversation = (conv) => {
        if (conv && conv.externalId === 't9a-locator') captured = conv.sourceLocator;
        return orig(conv);
      };
      await ing.scanOnce();
      assert.equal(captured, file, 'sourceLocator 必须与 setCursor 的 file 完全一致');
      assert.ok(store.getCursor(file), 'setCursor 已写同一个路径');
      store.close();
    });

    await t('2m T9a-2 定位', 'bridge.js 把网页 URL 作为 sourceLocator（取不到时留空）', () => {
      const src = fs.readFileSync(path.join(ROOT, 'src/main/bridge.js'), 'utf8');
      assert.match(src, /sourceLocator:\s*sourceUrl/);
      assert.match(src, /const sourceUrl = typeof c\.url === 'string' && \/\^https:\\\/\\\/\/\.test\(c\.url\)/);
      const ingestSrc = fs.readFileSync(path.join(ROOT, 'src/main/ingest.js'), 'utf8');
      assert.match(ingestSrc, /sourceLocator:\s*file/);
    });
  }

  // =====================================================================
  // 2n. T9a-3 采集拦截与已入库状态机
  // =====================================================================
  {
    const pad = (text) => {
      let s = String(text);
      while ([...s].length < 320) s += '\n补充正文：这是一段普通的需求说明，用于把首条补足到 300 字以上，不保留其它特征。';
      return s;
    };
    const S1 = pad([
      '任务编号：T-004',
      '目标：完成 Linear VAN-224（M0-4 Build Spike），验证构建链路…',
      '范围：',
      '- 可新增/可修改（仅限工作区 D:\\work\\glint）…',
      '验收标准：构建通过且产物能启动。',
    ].join('\n'));
    const agentMsgs = (extra = []) => [{ role: 'user', content: S1 }, { role: 'assistant', content: '收到，开始执行。' }, ...extra];
    const chatMsgs = [
      { role: 'user', content: '我们讨论一下项目排期和风险。' },
      { role: 'assistant', content: '好的，先拆解里程碑。' },
      { role: 'user', content: '下周三之前能完成吗？' },
      { role: 'assistant', content: '需要再确认依赖。' },
    ];
    const base = (source, externalId, extra = {}) => ({ source, externalId, ingestMethod: 'local', ...extra });

    await t('2n 采集拦截', 'agent_task 新会话不入库、写 skipped（含来源/定位/首句/轮数/消息数）', () => {
      const s = freshStore();
      const conv = base('claude-code', 'agent-new', { sourceLocator: '/x/agent.jsonl' });
      const r = s.upsertConversation({ ...conv, messages: agentMsgs() });
      assert.equal(r.changed, false);
      assert.equal(r.added, 0);
      assert.equal(r.skipped, 'agent_task');
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM conversations').get().n, 0);
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 0);
      const row = s.getSkippedConversation(r.id);
      assert.equal(row.reason, 'auto_ingest');
      assert.equal(row.source, 'claude-code');
      assert.equal(row.source_locator, '/x/agent.jsonl');
      assert.equal(row.user_turns, 1);
      assert.equal(row.msg_count, 2);
      assert.equal(row.first_line, S1.slice(0, 120));
      assert.ok(row.title);
      assert.ok(row.skipped_at > 0);
      s.close();
    });

    await t('2n 采集拦截', '同一会话重复 upsert（ZCode/DimCode 整库重读）不会加回，也不新增 skipped 行', () => {
      const s = freshStore();
      const conv = base('dimcode', 'agent-repeat');
      const a = s.upsertConversation({ ...conv, messages: agentMsgs() });
      const b = s.upsertConversation({ ...conv, messages: agentMsgs() });
      assert.equal(a.id, b.id);
      assert.equal(b.skipped, 'agent_task');
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM conversations').get().n, 0);
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM skipped_conversations').get().n, 1);
      s.close();
    });

    await t('2n 采集拦截', 'auto_ingest 会话后续出现 2 条实质追问 → 放开并正常入库为 chat', () => {
      const s = freshStore();
      const conv = base('zcode', 'agent-wake');
      const first = s.upsertConversation({ ...conv, messages: agentMsgs() });
      assert.equal(first.skipped, 'agent_task');
      const r = s.upsertConversation({
        ...conv,
        messages: agentMsgs([
          { role: 'user', content: '为什么不用方案二？' },
          { role: 'assistant', content: '方案二有兼容性问题。' },
          { role: 'user', content: '那 Windows 下权限怎么处理？' },
        ]),
      });
      assert.notEqual(r.skipped, 'agent_task');
      assert.equal(r.changed, true);
      const row = s.getConversation(r.id, { limit: 100 });
      assert.ok(row);
      assert.equal(row.ai_kind, 'chat');
      assert.equal(s.getSkippedConversation(r.id), null, '放行后删除 skipped 行');
      s.close();
    });

    await t('2n 采集拦截', 'auto_ingest 只多 1 条继续指令仍跳过（轮数变多但重判仍是执行记录）', () => {
      const s = freshStore();
      const conv = base('dimcode', 'agent-keep');
      s.upsertConversation({ ...conv, messages: agentMsgs() });
      const r = s.upsertConversation({ ...conv, messages: agentMsgs([{ role: 'user', content: '继续' }]) });
      assert.equal(r.skipped, 'agent_task');
      const row = s.getSkippedConversation(r.id);
      assert.equal(row.user_turns, 2);
      assert.equal(row.msg_count, 3);
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM conversations').get().n, 0);
      s.close();
    });

    await t('2n 采集拦截', 'manual_clean 永不回来（开关开/关都一样），且墓碑优先于 skipped', () => {
      const s = freshStore();
      const id = hash('codex', 'manual-clean');
      s._writeSkippedRow({ id, source: 'codex', reason: 'manual_clean', userTurns: 1, msgCount: 2, skippedAt: 1 });
      const r = s.upsertConversation({ ...base('codex', 'manual-clean'), messages: agentMsgs() });
      assert.equal(r.skipped, 'agent_task');
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM conversations').get().n, 0);
      s.setSkipAgentTasksEnabled(false);
      const r2 = s.upsertConversation({ ...base('codex', 'manual-clean'), messages: agentMsgs() });
      assert.equal(r2.skipped, 'agent_task', '开关关闭时 manual_clean 仍不回来');
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM conversations').get().n, 0);

      // 墓碑优先级：同 id 的 deleted_conversations 命中时返回 deleted，不落到 skipped
      const tombConv = base('codex', 'tomb-skip');
      const c = s.upsertConversation({ ...tombConv, messages: [{ role: 'user', content: '普通聊天问题' }, { role: 'assistant', content: '回答' }] });
      s.deleteConversation(c.id);
      s._writeSkippedRow({ id: c.id, source: 'codex', reason: 'manual_clean', userTurns: 1, msgCount: 2, skippedAt: 1 });
      const r3 = s.upsertConversation({ ...tombConv, messages: [{ role: 'user', content: '普通聊天问题' }, { role: 'assistant', content: '回答' }] });
      assert.equal(r3.skipped, 'deleted', '墓碑判断必须优先于 skipped');
      s.close();
    });

    await t('2n 采集拦截', '开关关闭：auto_ingest / manual_clean 仍不回来，全新执行类会话正常入库且 ai_kind=chat', () => {
      const s = freshStore();
      const autoConv = base('zcode', 'sw-auto');
      s.upsertConversation({ ...autoConv, messages: agentMsgs() });
      const mcId = hash('codex', 'sw-manual');
      s._writeSkippedRow({ id: mcId, source: 'codex', reason: 'manual_clean', userTurns: 1, msgCount: 2, skippedAt: 1 });
      s.setSkipAgentTasksEnabled(false);
      assert.equal(s.upsertConversation({ ...autoConv, messages: agentMsgs() }).skipped, 'agent_task');
      assert.equal(s.upsertConversation({ ...base('codex', 'sw-manual'), messages: agentMsgs() }).skipped, 'agent_task');
      const fresh = s.upsertConversation({ ...base('codex', 'sw-new-agent'), messages: agentMsgs() });
      assert.notEqual(fresh.skipped, 'agent_task');
      assert.equal(s.getConversation(fresh.id, { limit: 10 }).ai_kind, 'chat', '开关关闭时 agent_task 也写 chat');
      s.close();
    });

    await t('2n 采集拦截', 'restored 的会话被 upsert 时正常入库，ai_kind 只取 trivial/chat', () => {
      const s = freshStore();
      const conv = base('claude-code', 'agent-restored', { sourceLocator: '/x/restored.jsonl' });
      const first = s.upsertConversation({ ...conv, messages: agentMsgs() });
      s.db.prepare("UPDATE skipped_conversations SET reason = 'restored' WHERE id = ?").run(first.id);
      const r = s.upsertConversation({ ...conv, messages: agentMsgs() });
      assert.notEqual(r.skipped, 'agent_task');
      assert.equal(s.getConversation(r.id, { limit: 10 }).ai_kind, 'chat', 'agent_task 在 restored 分支视为 chat');
      assert.equal(s.getSkippedConversation(first.id).reason, 'restored');
      // 极短寒暄恢复后仍按 trivial 入库
      const tExt = base('codex', 'trivial-restored');
      const tId = hash('codex', 'trivial-restored');
      s._writeSkippedRow({ id: tId, source: 'codex', reason: 'restored', userTurns: 1, msgCount: 2, skippedAt: 1 });
      const tr = s.upsertConversation({ ...tExt, messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好！有什么可以帮你？' }] });
      assert.equal(s.getConversation(tr.id, { limit: 10 }).ai_kind, 'trivial');
      s.close();
    });

    await t('2n 状态机', 'trivial 变长 → chat；chat 后来判 agent_task 只改 ai_kind、不删会话', () => {
      const s = freshStore();
      const tExt = base('codex', 'st-trivial');
      const tr = s.upsertConversation({ ...tExt, messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好！有什么可以帮你？' }] });
      assert.equal(s.getConversation(tr.id, { limit: 10 }).ai_kind, 'trivial');
      s.upsertConversation({ ...tExt, messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好！有什么可以帮你？' },
        { role: 'user', content: 'Electron 打包白屏怎么排查？' },
        { role: 'assistant', content: `${'先看主进程日志与渲染进程控制台。'.repeat(20)}\n\`\`\`js\nconsole.log(1)\n\`\`\`` },
      ] });
      assert.equal(s.getConversation(tr.id, { limit: 10 }).ai_kind, 'chat');

      const cExt = base('codex', 'st-chat-agent');
      const c = s.upsertConversation({ ...cExt, messages: chatMsgs });
      assert.equal(s.getConversation(c.id, { limit: 10 }).ai_kind, 'chat');
      const r = s.upsertConversation({ ...cExt, messages: agentMsgs() });
      assert.notEqual(r.skipped, 'agent_task');
      assert.equal(s.getConversation(c.id, { limit: 10 }).ai_kind, 'agent_task');
      assert.ok(s.getConversation(c.id, { limit: 10 }), '绝不在采集中删除会话');
      assert.ok(s.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id = ?').get(c.id).n >= 2);
      s.close();
    });

    await t('2n 状态机', 'agent_task 收到「继续」保持并推进水位；收到实质讨论 → chat', () => {
      const s = freshStore();
      const ext = base('codex', 'st-agent-keep');
      const c = s.upsertConversation({ ...ext, messages: chatMsgs });
      s.upsertConversation({ ...ext, messages: agentMsgs() });
      assert.equal(s.getConversation(c.id, { limit: 10 }).ai_kind, 'agent_task');
      s.upsertConversation({ ...ext, messages: agentMsgs([{ role: 'user', content: '继续' }]) });
      let row = s.db.prepare('SELECT ai_kind, ai_msg_watermark, message_count FROM conversations WHERE id = ?').get(c.id);
      assert.equal(row.ai_kind, 'agent_task');
      assert.equal(Number(row.ai_msg_watermark), Number(row.message_count), '水位推进到当前消息数');
      s.upsertConversation({ ...ext, messages: agentMsgs([
        { role: 'user', content: '为什么不用方案二？' },
        { role: 'assistant', content: '方案二不兼容。' },
        { role: 'user', content: '那 Windows 下权限怎么处理？' },
      ]) });
      row = s.db.prepare('SELECT ai_kind FROM conversations WHERE id = ?').get(c.id);
      assert.equal(row.ai_kind, 'chat', '出现实质讨论后回到 chat');
      s.close();
    });

    await t('2n 状态机', '锁定会话不改判 agent_task（trivial 变长例外可改 chat）', () => {
      const s = freshStore();
      const lExt = base('codex', 'st-locked');
      const c = s.upsertConversation({ ...lExt, messages: chatMsgs });
      s.db.prepare('UPDATE conversations SET title_locked = 1 WHERE id = ?').run(c.id);
      s.upsertConversation({ ...lExt, messages: agentMsgs() });
      assert.equal(s.getConversation(c.id, { limit: 10 }).ai_kind, 'chat');

      const tExt = base('codex', 'st-locked-trivial');
      const t = s.upsertConversation({ ...tExt, messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好！' }] });
      s.db.prepare('UPDATE conversations SET summary_locked = 1 WHERE id = ?').run(t.id);
      s.upsertConversation({ ...tExt, messages: [
        { role: 'user', content: '你好' }, { role: 'assistant', content: '你好！' },
        { role: 'user', content: 'Electron 打包白屏怎么排查？' }, { role: 'assistant', content: '看日志。'.repeat(100) },
      ] });
      assert.equal(s.getConversation(t.id, { limit: 10 }).ai_kind, 'chat', 'trivial 变长即使锁定也允许改 chat');
      s.close();
    });
  }

  // =====================================================================
  // 2o. T9a-4 AI 整理：候选排除、水位推进、模型会话类型与写库红线
  // =====================================================================
  {
    const { AiOrganizer, buildOrganizePrompt, isValidOrganizeResult, normalizeConversationKind } = require(path.join(ROOT, 'src/main/ai-organizer'));
    const T9A_NOW = 1_800_000_900_000;
    const makeOrg = (store, content, now = T9A_NOW) => {
      const requests = [];
      const fetchImpl = async (url, opts) => {
        requests.push(JSON.parse(opts.body));
        const text = typeof content === 'function' ? content(store) : content;
        const body = typeof text === 'string' ? text : JSON.stringify(text);
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: body } }] }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      };
      const org = new AiOrganizer({ store, fetchImpl, now: () => now, idleMs: 100, checkIntervalMs: 10 });
      org.saveConfig({ enabled: true, provider: 'openai', baseUrl: 'https://example.com/v1', model: 'mock', apiKey: 'test-key-1234567890' });
      return { org, requests };
    };
    const chatMsgs = [
      { role: 'user', content: '我们讨论一下这个项目的排期、依赖和风险，先拆里程碑再排人力。' },
      { role: 'assistant', content: '好的，先把依赖列出来，再估算每个里程碑的工作量。' },
    ];
    const mkChat = (store, ext, updatedAt) => store.upsertConversation({
      source: 'claude-code', externalId: ext, ingestMethod: 'local', updatedAt,
      messages: chatMsgs,
    });
    const chatReply = {
      conversationKind: 'chat', shortTitle: '模型标题', summary: '模型摘要', decisions: ['模型结论'],
      nextStep: '模型下一步', projectMatch: { action: 'none' }, pitfallCard: null,
    };

    await t('2o 候选', '三个候选查询都排除 trivial / agent_task，只返回 chat', () => {
      const s = freshStore();
      const ids = {};
      for (const kind of ['chat', 'trivial', 'agent_task']) {
        const c = mkChat(s, `cand-${kind}`, T9A_NOW - 10_000);
        s.db.prepare('UPDATE conversations SET ai_kind = ?, ai_organized_at = NULL, ai_msg_watermark = 0 WHERE id = ?').run(kind, c.id);
        ids[kind] = c.id;
      }
      const idle = s.listAiIdleCandidates({ watermark: T9A_NOW - 60_000, idleBefore: T9A_NOW, limit: 50 });
      assert.deepEqual(idle.map((x) => x.id), [ids.chat]);
      const old = s.listAiOldCandidates({ watermark: T9A_NOW, limit: 50 });
      assert.deepEqual(old.map((x) => x.id), [ids.chat]);
      assert.equal(s.countAiOldCandidates(T9A_NOW), 1);
      s.close();
    });

    await t('2o trivial', 'trivial 入库即推进水位、标记已整理、不计失败，后台不调模型', async () => {
      const s = freshStore();
      const c = s.upsertConversation({
        source: 'codex', externalId: 'triv-ai', ingestMethod: 'local', updatedAt: T9A_NOW - 10_000,
        messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好！有什么可以帮你？' }],
      });
      let row = s.db.prepare('SELECT ai_kind, ai_msg_watermark, ai_organized_at, ai_fail_count, message_count FROM conversations WHERE id = ?').get(c.id);
      assert.equal(row.ai_kind, 'trivial');
      assert.equal(Number(row.ai_msg_watermark), Number(row.message_count));
      assert.ok(row.ai_organized_at != null);
      assert.equal(Number(row.ai_fail_count), 0);
      const { org, requests } = makeOrg(s, chatReply);
      await org.checkNow();
      assert.equal(requests.length, 0, 'trivial 不调模型');
      row = s.db.prepare('SELECT ai_msg_watermark, ai_fail_count, message_count FROM conversations WHERE id = ?').get(c.id);
      assert.equal(Number(row.ai_msg_watermark), Number(row.message_count));
      assert.equal(Number(row.ai_fail_count), 0);
      s.close();
    });

    await t('2o 模型判 agent_task', '不写标题/摘要/事项/踩坑卡，只改 ai_kind 并推进水位，之后不再被捞出', async () => {
      const s = freshStore();
      const c = mkChat(s, 'model-agent', T9A_NOW - 3_600_000);
      const before = s.getConversation(c.id, { limit: 1 });
      const { org, requests } = makeOrg(s, {
        conversationKind: 'agent_task', shortTitle: '不应写入', summary: '不应写入',
        decisions: ['不应写入'], nextStep: '不应写入',
        projectMatch: { action: 'new', newProjectName: '不应新建' },
        pitfallCard: { title: '不应写卡', body: '不应写卡', tags: ['不该'] },
      });
      const r = await org.checkNow();
      assert.equal(r, 1);
      assert.equal(requests.length, 1);
      const after = s.getConversation(c.id, { limit: 1 });
      assert.equal(after.ai_kind, 'agent_task');
      assert.equal(after.title, before.title, '不写标题');
      assert.equal(after.summary, '', '不写摘要');
      assert.equal(after.next_step, '', '不写下一步');
      assert.equal(after.project_id, null, '不建事项');
      assert.equal(s.listProjects().length, 0);
      assert.equal(s.listMemories().length, 0, '不写踩坑卡');
      assert.equal(Number(after.ai_msg_watermark), Number(after.message_count));
      assert.equal(s.listAiOldCandidates({ watermark: T9A_NOW + 1, limit: 50 }).length, 0, '之后不再被捞出');
      assert.equal(s.listAiIdleCandidates({ watermark: T9A_NOW - 2 * 3_600_000, idleBefore: T9A_NOW + 1, limit: 50 }).length, 0);
      s.close();
    });

    await t('2o 锁定会话', '锁定会话忽略模型给的 agent_task，按 chat 原逻辑处理', async () => {
      const s = freshStore();
      const c = mkChat(s, 'model-locked', T9A_NOW - 3_600_000);
      s.db.prepare('UPDATE conversations SET title_locked = 1 WHERE id = ?').run(c.id);
      const before = s.getConversation(c.id, { limit: 1 });
      const { org } = makeOrg(s, {
        conversationKind: 'agent_task', shortTitle: '不应改名', summary: '模型摘要',
        decisions: ['结论'], nextStep: '下一步', projectMatch: { action: 'none' }, pitfallCard: null,
      });
      const r = await org.organizeConversation(c.id);
      assert.ok(r);
      const after = s.getConversation(c.id, { limit: 1 });
      assert.equal(after.ai_kind, 'chat', '锁定会话不改判 agent_task');
      assert.equal(after.title, before.title, 'title_locked 生效');
      assert.equal(after.summary, '模型摘要', '其它 chat 字段照常写入');
      assert.equal(after.next_step, '下一步');
      s.close();
    });

    await t('2o 结果丢弃', '写入前会话已被清理 / 已进 skipped → 丢弃结果且不计失败', async () => {
      const s = freshStore();
      const c = mkChat(s, 'model-deleted', T9A_NOW - 3_600_000);
      let bumps = 0;
      const origBump = s.bumpAiFailCount.bind(s);
      s.bumpAiFailCount = (id) => { bumps++; return origBump(id); };
      const { org } = makeOrg(s, (store) => {
        store.deleteConversation(c.id);
        return chatReply;
      });
      assert.equal(await org.organizeConversation(c.id), null);
      assert.equal(bumps, 0, '会话在请求期间被清理不计失败');

      const c2 = mkChat(s, 'model-skipped', T9A_NOW - 3_600_000);
      s._writeSkippedRow({ id: c2.id, source: 'claude-code', reason: 'manual_clean', userTurns: 1, msgCount: 2, skippedAt: 1 });
      const { org: org2 } = makeOrg(s, chatReply);
      assert.equal(await org2.organizeConversation(c2.id), null);
      assert.equal(bumps, 0, '会话在 skipped 中也不计失败');
      s.close();
    });

    await t('2o 候选与自动归属', '_autoAssignConversations 只处理普通会话', () => {
      const s = freshStore();
      const p = s.saveProject({ name: '工作区事项', workspace: '/w/t9a' });
      const ids = {};
      for (const kind of ['chat', 'trivial', 'agent_task']) {
        const c = mkChat(s, `assign-${kind}`, T9A_NOW - 10_000);
        s.db.prepare('UPDATE conversations SET workspace = ?, ai_kind = ?, project_id = NULL, project_locked = 0 WHERE id = ?')
          .run('/w/t9a', kind, c.id);
        ids[kind] = c.id;
      }
      assert.equal(s._autoAssignConversations(), 1);
      const rows = Object.fromEntries(s.db.prepare('SELECT id, project_id FROM conversations').all().map((r) => [r.id, r.project_id]));
      assert.equal(rows[ids.chat], p.id);
      assert.equal(rows[ids.trivial], null);
      assert.equal(rows[ids.agent_task], null);
      s.close();
    });

    await t('2o prompt/校验', 'buildOrganizePrompt 输出 conversationKind 与 4 个示例；isValidOrganizeResult 接受合法/缺省、拒绝非法', () => {
      const prompt = buildOrganizePrompt([], '对话原文');
      assert.match(prompt, /"conversationKind": "chat" \| "trivial" \| "agent_task"/);
      assert.match(prompt, /真人自己写的结构化长需求、随后亲自讨论的，是 chat/);
      for (const i of [1, 2, 3, 4]) assert.match(prompt, new RegExp(`agent_task 示例 ${i}（截前 60 字）：`));
      assert.ok(prompt.includes('任务编号：T-004'));
      assert.ok(prompt.includes('你是一位熟悉 Electron'));
      const base = { summary: '摘要' };
      assert.equal(isValidOrganizeResult(base), true);
      assert.equal(isValidOrganizeResult({ ...base, conversationKind: 'agent_task' }), true);
      assert.equal(isValidOrganizeResult({ ...base, conversationKind: 'Agent_Task' }), true);
      assert.equal(isValidOrganizeResult({ ...base, conversationKind: 'other' }), false);
      assert.equal(isValidOrganizeResult({ ...base, conversationKind: 1 }), false);
      assert.equal(normalizeConversationKind('trivial'), 'trivial');
      assert.equal(normalizeConversationKind('unknown'), 'chat');
      assert.equal(normalizeConversationKind(undefined), 'chat');
    });
  }

  // =====================================================================
  // 2p. T9a-5 清理旧执行记录：预览 / 备份 / 事务 / 已跳过记录
  // =====================================================================
  {
    const { AiOrganizer } = require(path.join(ROOT, 'src/main/ai-organizer'));
    const T9A5 = 1_800_001_000_000;
    const pad = (text) => {
      let s = String(text);
      while ([...s].length < 320) s += '\n补充正文：这是一段普通的需求说明，用于把首条补足到 300 字以上，不保留其它特征。';
      return s;
    };
    const S1 = pad([
      '任务编号：T-004',
      '目标：完成 Linear VAN-224（M0-4 Build Spike），验证构建链路…',
      '范围：',
      '- 可新增/可修改（仅限工作区 D:\\work\\glint）…',
      '验收标准：构建通过且产物能启动。',
    ].join('\n'));
    const chatMsgs = (extra = '') => [
      { role: 'user', content: `我们讨论一下项目的排期、依赖关系、风险和验收标准，然后再安排人力。${extra}` },
      { role: 'assistant', content: '好的，先拆解里程碑再排人力。' },
    ];
    const mkAgent = (s, ext, extra = {}) => {
      const c = s.upsertConversation({ source: 'claude-code', externalId: ext, ingestMethod: 'local', ...extra, messages: chatMsgs() });
      s.db.prepare("UPDATE conversations SET ai_kind = 'agent_task' WHERE id = ?").run(c.id);
      return c.id;
    };
    const mkAgentByClassify = (s, ext, extra = {}) => {
      const c = s.upsertConversation({ source: 'claude-code', externalId: ext, ingestMethod: 'local', ...extra, messages: chatMsgs() });
      s.upsertConversation({ source: 'claude-code', externalId: ext, ingestMethod: 'local', ...extra, messages: [{ role: 'user', content: S1 }, { role: 'assistant', content: '执行中' }] });
      return c.id;
    };

    await t('2p 预览', '候选 = ai_kind=agent_task ∪ chat 重跑分类；排除 trivial 与任一锁定；预览不改数据', async () => {
      const s = freshStore();
      const a = mkAgent(s, 'pv-agent', { workspace: '/w/pv' });
      s.db.prepare('UPDATE conversations SET project_id = (SELECT id FROM projects LIMIT 1) WHERE id = ?').run(a);
      const b = mkAgentByClassify(s, 'pv-classified');
      const locked = mkAgent(s, 'pv-locked');
      s.db.prepare('UPDATE conversations SET title_locked = 1 WHERE id = ?').run(locked);
      const triv = s.upsertConversation({ source: 'codex', externalId: 'pv-trivial', ingestMethod: 'local', messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好！' }] });
      const before = {
        conv: s.db.prepare('SELECT COUNT(*) n FROM conversations').get().n,
        msg: s.db.prepare('SELECT COUNT(*) n FROM messages').get().n,
        skipped: s.db.prepare('SELECT COUNT(*) n FROM skipped_conversations').get().n,
      };
      const list = await s.previewAgentTaskCleanup();
      assert.deepEqual(list.map((x) => x.id).sort(), [a, b].sort());
      assert.ok(!list.some((x) => x.id === locked), '锁定会话不在预览');
      assert.ok(!list.some((x) => x.id === triv.id), 'trivial 不在预览');
      const after = {
        conv: s.db.prepare('SELECT COUNT(*) n FROM conversations').get().n,
        msg: s.db.prepare('SELECT COUNT(*) n FROM messages').get().n,
        skipped: s.db.prepare('SELECT COUNT(*) n FROM skipped_conversations').get().n,
      };
      assert.deepEqual(after, before, '预览不改数据');
      const item = list.find((x) => x.id === a);
      assert.equal(item.source, 'claude-code');
      assert.equal(item.firstLine, chatMsgs()[0].content.slice(0, 120));
      assert.ok(item.messageCount >= 2);
      assert.ok(item.updatedAt > 0);
      assert.equal(item.projectId, null, '未挂事项时 projectId 为 null');
      s.close();
    });

    await t('2p 清理', '备份含完整消息且条数一致；删除后写 manual_clean（project_id/backup_file）', async () => {
      const s = freshStore();
      const p = s.saveProject({ name: '清理事项' });
      const id = mkAgent(s, 'cl-agent', { workspace: '/w/cl', url: 'https://example.com/c/1' });
      s.db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(p.id, id);
      // 加一条唯一正文，用于清理后的 FTS 断言
      s.db.prepare('INSERT INTO messages(id, conversation_id, seq, role, content, created_at) VALUES (?,?,?,?,?,?)')
        .run(hash(id, 'unique'), id, 99, 'user', '清理后不应搜到的唯一词 zzqqxxt9a', T9A5);
      s.db.prepare('UPDATE conversations SET message_count = (SELECT COUNT(*) FROM messages WHERE conversation_id = ?) WHERE id = ?').run(id, id);
      const expectedMsgs = s.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id = ?').get(id).n;
      const backupExpected = dataDir();
      const r = await s.cleanupAgentTasks([id]);
      assert.equal(r.deleted, 1);
      assert.match(r.backupFile, /^agent-tasks-[\w:.-]+\.json$/i);
      const full = path.join(backupExpected, 'backups', r.backupFile);
      assert.ok(fs.existsSync(full), `备份文件应存在：${full}`);
      const pack = JSON.parse(fs.readFileSync(full, 'utf8'));
      const saved = pack.conversations.find((c) => c.id === id);
      assert.ok(saved, '备份含该会话行');
      assert.equal(saved.messages.length, expectedMsgs, '备份含全部消息');
      assert.deepEqual(saved.messages.map((m) => m.seq), [...Array(expectedMsgs)].map((_, i) => i).slice(0, 2).concat([99]), '消息按 seq 有序');
      assert.equal(s.getConversation(id, { limit: 200 }), null, '会话已删除');
      assert.equal(s.search('zzqqxxt9a').length, 0, 'messages_fts 搜不到被删内容');
      const sk = s.getSkippedConversation(id);
      assert.equal(sk.reason, 'manual_clean');
      assert.equal(sk.project_id, p.id);
      assert.equal(sk.backup_file, r.backupFile);
      assert.equal(sk.source_locator, 'https://example.com/c/1', '网页来源填 URL');
      assert.equal(sk.msg_count, expectedMsgs);
      assert.equal(sk.user_turns, 2, '清理时统计用户轮数');
      // 事项 / 记忆不受影响
      assert.ok(s.getProject(p.id));
      s.close();
    });

    await t('2p 清理', '只删 conversations/messages，不删事项、踩坑卡、记忆', async () => {
      const s = freshStore();
      const p = s.saveProject({ name: '保留事项', progress: '进行中' });
      const card = s.saveMemory({ group: '踩坑与经验库', title: '保留卡片', body: '内容', tags: ['SQLite'] });
      const id = mkAgent(s, 'cl-keep', { workspace: '/w/keep' });
      s.db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(p.id, id);
      await s.cleanupAgentTasks([id]);
      assert.ok(s.getProject(p.id), '事项必须保留');
      assert.equal(s.getProject(p.id).progress, '进行中');
      assert.equal(s.listMemories({ group: '踩坑与经验库' }).length, 1, '踩坑卡必须保留');
      assert.equal(s.getMemory(card.id).title, '保留卡片');
      s.close();
    });

    await t('2p 清理', '事务中途失败整体回滚：会话/消息/跳过记录都不变', async () => {
      const s = freshStore();
      const id = mkAgent(s, 'cl-rollback');
      const before = {
        conv: s.db.prepare('SELECT COUNT(*) n FROM conversations').get().n,
        msg: s.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id = ?').get(id).n,
        skipped: s.db.prepare('SELECT COUNT(*) n FROM skipped_conversations').get().n,
      };
      const orig = s.db.prepare.bind(s.db);
      s.db.prepare = (sql) => {
        const st = orig(sql);
        if (String(sql).includes('INSERT INTO skipped_conversations')) {
          st.run = () => { throw new Error('inject failure'); };
        }
        return st;
      };
      await assert.rejects(() => s.cleanupAgentTasks([id]), /inject failure/);
      s.db.prepare = orig;
      assert.ok(s.getConversation(id, { limit: 10 }), 'rollback 恢复成清理前的状态（会话仍存在）');
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM conversations').get().n, before.conv);
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id = ?').get(id).n, before.msg);
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM skipped_conversations').get().n, before.skipped);
      s.close();
    });

    await t('2p 清理', '备份条数校验不通过时中止、不删除（注入坏备份）', async () => {
      const s = freshStore();
      const id = mkAgent(s, 'cl-badbackup');
      const origWrite = fs.writeFileSync;
      fs.writeFileSync = (file, data, enc) => {
        if (String(file).includes('agent-tasks-')) {
          const obj = JSON.parse(String(data));
          obj.conversations[0].messages = obj.conversations[0].messages.slice(0, 1);
          return origWrite(file, JSON.stringify(obj), enc);
        }
        return origWrite(file, data, enc);
      };
      try {
        await assert.rejects(() => s.cleanupAgentTasks([id]), /备份校验失败/);
      } finally {
        fs.writeFileSync = origWrite;
      }
      assert.ok(s.getConversation(id, { limit: 10 }), '校验失败不删除');
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM skipped_conversations').get().n, 0);
      s.close();
    });

    await t('2p 队列', 'AiOrganizer.pause 阻止新请求、等待在途一条结束；resume 后恢复队列', async () => {
      const s = freshStore();
      const c = s.upsertConversation({
        source: 'claude-code', externalId: 'pause-conv', ingestMethod: 'local', updatedAt: T9A5 - 3_600_000,
        messages: chatMsgs(),
      });
      let release = null;
      let calls = 0;
      const gate = new Promise((r) => { release = r; });
      const fetchImpl = async () => {
        calls++;
        await gate;
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'S', projectMatch: { action: 'none' }, pitfallCard: null }) } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };
      const org = new AiOrganizer({ store: s, fetchImpl, now: () => T9A5, idleMs: 100, checkIntervalMs: 10 });
      org.saveConfig({ enabled: true, provider: 'openai', baseUrl: 'https://example.com/v1', model: 'm', apiKey: 'test-key-1234567890' });
      const p = org.organizeConversation(c.id);
      const pauseP = org.pause();
      let paused = false;
      pauseP.then(() => { paused = true; });
      await sleep(20);
      assert.equal(paused, false, 'pause 必须等当前一条整理结束');
      assert.equal(org.isPaused(), true, '暂停标记已立即生效');
      release();
      await p;
      await pauseP;
      assert.equal(paused, true);
      const n = calls;
      await org.checkNow();
      assert.equal(calls, n, '暂停期间 checkNow 不再发请求');
      org.resume();
      assert.equal(org.isPaused(), false);
      const c2 = s.upsertConversation({
        source: 'claude-code', externalId: 'pause-conv-2', ingestMethod: 'local', updatedAt: T9A5 - 1_800_000,
        messages: chatMsgs(),
      });
      await org.organizeConversation(c2.id);
      assert.equal(calls > n, true, 'resume 后恢复领任务');
      s.close();
    });

    await t('2p 队列', 'index.js：清理 IPC 在 try/finally 里 pause/resume，异常也恢复队列', () => {
      const src = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      const block = /ipcMain\.handle\('cleanupAgentTasks'[\s\S]*?\n  \}\);/.exec(src);
      assert.ok(block, '应注册 cleanupAgentTasks IPC');
      assert.match(block[0], /aiOrganizer\.pause\(\)/);
      assert.match(block[0], /try \{[\s\S]*?store\.cleanupAgentTasks\(/);
      assert.match(block[0], /finally \{[\s\S]*?aiOrganizer\.resume\(\)/);
      assert.match(block[0], /state = fullState\(\)/, '清理后推送最新状态');
    });

    await t('2p 已跳过列表', '只列 auto_ingest / manual_clean，按时间倒序，含分页与总数', async () => {
      const s = freshStore();
      s._writeSkippedRow({ id: 'sk-a', source: 'claude-code', reason: 'auto_ingest', title: '自动跳过', firstLine: '首句A', userTurns: 1, msgCount: 2, skippedAt: 1000 });
      s._writeSkippedRow({ id: 'sk-b', source: 'chatgpt-web', reason: 'manual_clean', title: '已清理', firstLine: '首句B', userTurns: 2, msgCount: 4, skippedAt: 2000 });
      s._writeSkippedRow({ id: 'sk-c', source: 'codex', reason: 'restored', title: '已恢复', firstLine: '首句C', userTurns: 1, msgCount: 2, skippedAt: 3000 });
      assert.equal(s.countSkippedConversations(), 2);
      const page = s.listSkippedConversations({ limit: 1, offset: 0 });
      assert.equal(page.length, 1);
      assert.equal(page[0].id, 'sk-b', '按 skipped_at 倒序');
      const page2 = s.listSkippedConversations({ limit: 1, offset: 1 });
      assert.equal(page2[0].id, 'sk-a');
      assert.ok(![...page, ...page2].some((x) => x.id === 'sk-c'), 'restored 不列出');
      assert.equal(page[0].reason, 'manual_clean');
      assert.ok(page[0].sourceLocator !== undefined && page[0].firstLine && page[0].skippedAt);
      s.close();
    });

    await t('2p 计数', 'conversationKindCounts 按来源统计 trivial / agent_task', () => {
      const s = freshStore();
      const a = s.upsertConversation({ source: 'claude-code', externalId: 'cnt-a', ingestMethod: 'local', messages: chatMsgs() });
      s.db.prepare("UPDATE conversations SET ai_kind = 'trivial' WHERE id = ?").run(a.id);
      const b = s.upsertConversation({ source: 'codex', externalId: 'cnt-b', ingestMethod: 'local', messages: chatMsgs() });
      s.db.prepare("UPDATE conversations SET ai_kind = 'agent_task' WHERE id = ?").run(b.id);
      s.upsertConversation({ source: 'codex', externalId: 'cnt-c', ingestMethod: 'local', messages: chatMsgs() });
      assert.deepEqual(s.conversationKindCounts({}), { trivial: 1, agentTask: 1 });
      assert.deepEqual(s.conversationKindCounts({ sources: ['codex'] }), { trivial: 0, agentTask: 1 });
      s.close();
    });
  }

  // =====================================================================
  // 2q. T9a-6 恢复抓取：备份写回 / 删游标重扫 / 网页提示 / 预览排除
  // =====================================================================
  {
    const pad = (text) => {
      let s = String(text);
      while ([...s].length < 320) s += '\n补充正文：这是一段普通的需求说明，用于把首条补足到 300 字以上，不保留其它特征。';
      return s;
    };
    const S1 = pad([
      '任务编号：T-004',
      '目标：完成 Linear VAN-224（M0-4 Build Spike），验证构建链路…',
      '范围：',
      '- 可新增/可修改（仅限工作区 D:\\work\\glint）…',
      '验收标准：构建通过且产物能启动。',
    ].join('\n'));
    const agentMsgs = () => [{ role: 'user', content: S1 }, { role: 'assistant', content: '收到，开始执行。' }];

    await t('2q 恢复', 'manual_clean 从备份写回完整会话，ai_kind 只取 trivial/chat，file_cursors 不删', async () => {
      const s = freshStore();
      const id = s.upsertConversation({
        source: 'claude-code', externalId: 'restore-manual', ingestMethod: 'local', sourceLocator: '/x/restore-manual.jsonl',
        messages: [
          { role: 'user', content: '普通会话讨论项目排期与验收标准，先拆里程碑再排人力，最后确认交付时间。' },
          { role: 'assistant', content: '好的，先列依赖。' },
        ],
      }).id;
      // 同一会话随后变成执行记录，再清理；游标是清理前的原文件游标
      s.upsertConversation({ source: 'claude-code', externalId: 'restore-manual', ingestMethod: 'local', sourceLocator: '/x/restore-manual.jsonl', messages: agentMsgs() });
      s.db.prepare("UPDATE conversations SET ai_kind = 'agent_task' WHERE id = ?").run(id);
      s.setCursor('/x/restore-manual.jsonl', 'claude-code', 123, 456);
      const beforeMsgs = s.getConversation(id, { limit: 100 }).messages.map((m) => `${m.seq}:${m.role}:${m.content}`);
      const r = await s.cleanupAgentTasks([id]);
      s.db.prepare('INSERT OR REPLACE INTO deleted_conversations(id, msg_count, deleted_at) VALUES (?, ?, ?)').run(id, 2, 1);
      assert.equal(s.getSkippedConversation(id).reason, 'manual_clean');
      const back = s.restoreSkipped(id);
      assert.equal(back.restored, 'backup');
      assert.equal(s.getSkippedConversation(id).reason, 'restored', 'skipped 行保留并改 restored');
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM deleted_conversations WHERE id = ?').get(id).n, 0, '墓碑被删除');
      const conv = s.getConversation(id, { limit: 200 });
      assert.ok(conv, '从备份写回会话');
      assert.equal(conv.ai_kind, 'chat', '执行类会话恢复后按 chat 处理');
      assert.deepEqual(conv.messages.map((m) => `${m.seq}:${m.role}:${m.content}`), beforeMsgs, '全部消息原样写回');
      assert.ok(s.getCursor('/x/restore-manual.jsonl'), 'manual_clean 从备份恢复不删 file_cursors');
      assert.equal((await s.previewAgentTaskCleanup()).some((x) => x.id === id), false, '恢复后预览不再列出');
      s.close();
    });

    await t('2q 恢复', 'auto_ingest 恢复：删 source_locator 对应游标并返回 rescan；之后 upsert 正常入库', () => {
      const s = freshStore();
      const ext = { source: 'zcode', externalId: 'restore-auto', ingestMethod: 'local', sourceLocator: '/z/db.sqlite' };
      const first = s.upsertConversation({ ...ext, messages: agentMsgs() });
      assert.equal(first.skipped, 'agent_task');
      s.setCursor('/z/db.sqlite', 'zcode', 999, 888);
      s.db.prepare('INSERT OR REPLACE INTO deleted_conversations(id, msg_count, deleted_at) VALUES (?, ?, ?)').run(first.id, 2, 1);
      const r = s.restoreSkipped(first.id);
      assert.equal(r.restored, 'rescan');
      assert.equal(r.source, 'zcode');
      assert.equal(s.getCursor('/z/db.sqlite'), null, '游标被删除，下一轮会重读原文件');
      assert.equal(s.getSkippedConversation(first.id).reason, 'restored');
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM deleted_conversations WHERE id = ?').get(first.id).n, 0);
      const again = s.upsertConversation({ ...ext, messages: agentMsgs() });
      assert.notEqual(again.skipped, 'agent_task');
      assert.equal(s.getConversation(again.id, { limit: 10 }).ai_kind, 'chat');
      s.close();
    });

    await t('2q 恢复', '网页来源返回 web（不改游标）；无备份的 manual_clean 走删游标重扫', () => {
      const s = freshStore();
      s._writeSkippedRow({ id: 'web-1', source: 'chatgpt-web', sourceLocator: 'https://chatgpt.com/c/1', reason: 'auto_ingest', userTurns: 1, msgCount: 2, skippedAt: 1 });
      const web = s.restoreSkipped('web-1');
      assert.equal(web.restored, 'web');
      assert.equal(s.getSkippedConversation('web-1').reason, 'restored');

      // manual_clean 但备份文件不存在 → 退回 rescan 并删游标
      s._writeSkippedRow({ id: 'mc-2', source: 'codex', sourceLocator: '/file/mc2.jsonl', reason: 'manual_clean', backupFile: 'not-exists-123.json', userTurns: 1, msgCount: 2, skippedAt: 1 });
      s.setCursor('/file/mc2.jsonl', 'codex', 1, 1);
      const r = s.restoreSkipped('mc-2');
      assert.equal(r.restored, 'rescan');
      assert.equal(s.getCursor('/file/mc2.jsonl'), null);
      s.close();
    });

    await t('2q 记录页', 'listConversations 按 aiKind 过滤；搜索包含 trivial、永远不含 agent_task', () => {
      const s = freshStore();
      const triv = s.upsertConversation({
        source: 'codex', externalId: 'rec-triv', ingestMethod: 'local',
        messages: [{ role: 'user', content: '排序词' }, { role: 'assistant', content: '好的' }],
      });
      assert.equal(s.getConversation(triv.id, { limit: 1 }).ai_kind, 'trivial');
      const agent = s.upsertConversation({
        source: 'codex', externalId: 'rec-agent', ingestMethod: 'local',
        messages: [{ role: 'user', content: '排序词执行记录讨论' }, { role: 'assistant', content: '收到' }],
      });
      s.db.prepare("UPDATE conversations SET ai_kind = 'agent_task' WHERE id = ?").run(agent.id);
      const chat = s.upsertConversation({
        source: 'codex', externalId: 'rec-chat', ingestMethod: 'local',
        messages: [{ role: 'user', content: '这是普通会话，讨论排序词和项目排期，内容足够长不会被判成极短寒暄。' }, { role: 'assistant', content: '好的' }],
      });
      assert.equal(s.getConversation(chat.id, { limit: 1 }).ai_kind, 'chat');
      assert.deepEqual(s.listConversations({ aiKind: 'visible' }).map((x) => x.id), [chat.id]);
      assert.deepEqual(s.listConversations({ aiKind: 'with-trivial' }).map((x) => x.id).sort(), [triv.id, chat.id].sort());
      assert.equal(s.listConversations({}).length, 3, '不传 aiKind 保持全量（兼容其它调用方）');
      const hits = s.search('排序词').map((x) => x.conversationId).sort();
      assert.deepEqual(hits, [chat.id, triv.id].sort(), '短会话可搜，执行记录不出现');
      // 标题/摘要元数据命中也排除执行记录
      s.db.prepare("UPDATE conversations SET title = '排序词执行记录标题' WHERE id = ?").run(agent.id);
      const meta = s.search('排序词').map((x) => x.conversationId);
      assert.ok(!meta.includes(agent.id), '元数据命中也不含 agent_task');
      s.close();
    });

    await t('2q 恢复', 'index.js：rescan 后立即触发一次采集扫描，web / backup 不强扫', () => {
      const src = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      const block = /ipcMain\.handle\('restoreSkippedConversation'[\s\S]*?\n  \}\);/.exec(src);
      assert.ok(block, '应有 restoreSkippedConversation IPC');
      assert.match(block[0], /store\.restoreSkipped\(id\)/);
      assert.match(block[0], /restored === 'rescan'[\s\S]*?ingestor\.scanOnce\(\)/);
      assert.match(block[0], /state = fullState\(\)/);
    });
  }

  // =====================================================================
  // 2r. T10-2 已入库会话按新规则重判（只改标记，不删除）
  // =====================================================================
  {
    const pack = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/agent-task-samples.json'), 'utf8'));
    const sample = (name) => pack.samples.find((s) => s.name === name);
    const kindOf = (s, id) => s.db.prepare('SELECT COALESCE(ai_kind, \'chat\') AS k FROM conversations WHERE id = ?').get(id).k;
    /** 老版本库：全部按 chat 入库（关闭采集拦截后 upsert），再清掉版本号 */
    const oldStore = () => {
      const s = freshStore();
      s.setSkipAgentTasksEnabled(false);
      const ids = {};
      pack.samples.forEach((x, i) => {
        const c = s.upsertConversation({
          source: x.source || 'claude-code', externalId: `t10-${x.name}`, ingestMethod: 'local',
          title: x.name, updatedAt: 1_800_002_000_000 - i * 1000, messages: x.messages,
        });
        ids[x.name] = c.id;
      });
      s.setSkipAgentTasksEnabled(true);
      s.db.prepare("DELETE FROM kv WHERE k = 'classify_rules_version'").run();
      return { s, ids };
    };

    await t('2r 重判', '旧版本库：T-005/T-006 型变 agent_task 候选，真人反例不变；锁定与 restored 不动；版本写入后不再跑', async () => {
      const { s, ids } = oldStore();
      for (const id of Object.values(ids)) assert.equal(kindOf(s, id), 'chat', '老库一律 chat');
      // 手动改过标题（title_locked）的会话不重判
      s.db.prepare('UPDATE conversations SET title_locked = 1 WHERE id = ?').run(ids['t005-van278-dimcode']);
      // 用户手动恢复过（skipped.reason = restored）的会话不重判
      s._writeSkippedRow({ id: ids['t006-m4-dimcode'], source: 'dimcode', reason: 'restored' });
      assert.equal(s.getClassifyRulesVersion(), 0);
      assert.equal(s.needsClassifyRecheck(), true);

      const r = await s.reclassifyStoredConversations();
      assert.equal(r.ran, true);
      assert.equal(r.version, 3);
      assert.equal(r.scanned, pack.samples.length - 2, '锁定与 restored 不参与重判');
      assert.equal(kindOf(s, ids['t005-van278-dimcode']), 'chat', '锁定会话不动');
      assert.equal(kindOf(s, ids['t006-m4-dimcode']), 'chat', 'restored 会话不动');
      for (const x of pack.samples) {
        if (x.name === 't005-van278-dimcode' || x.name === 't006-m4-dimcode') continue;
        assert.equal(kindOf(s, ids[x.name]), x.expect, `${x.name} 重判结果`);
      }
      assert.equal(r.agentTask, 2, '待清理候选数 = 其余 2 条执行记录样本');
      assert.equal(r.notice, true, '首次出现候选 → 提示一次');
      assert.equal(s.getClassifyRulesVersion(), 3);
      // 已经跑完：同一版本再启动不会重跑
      const again = await s.reclassifyStoredConversations();
      assert.equal(again.ran, false);
      assert.equal(again.notice, false);
      // 版本回退后再跑一次：候选数仍 >0，但同一版本已经提示过 → 不再弹
      s.setKv('classify_rules_version', '1');
      const rerun = await s.reclassifyStoredConversations();
      assert.equal(rerun.ran, true);
      assert.equal(rerun.notice, false, '同一版本只提示一次');
      s.close();
    });

    await t('2r 重判', 'trivial：只改标记并推进水位/记账已整理，不删除；批量上限与让出事件循环', async () => {
      const { s, ids } = oldStore();
      const triv = s.upsertConversation({
        source: 'codex', externalId: 't10-trivial', ingestMethod: 'local',
        messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好！' }],
      });
      const sizes = [];
      const p = s.reclassifyStoredConversations({ batchSize: 2, onBatch: (n) => sizes.push(n) });
      // 同步段只处理首批（最多 batchSize 条）后就让出，不等全部跑完
      const partial = pack.samples.filter((x) => kindOf(s, ids[x.name]) === 'agent_task').length;
      const r = await p;
      assert.equal(r.ran, true);
      assert.ok(sizes.length >= 2, '按批处理');
      for (const n of sizes) assert.ok(n <= 2 && n <= 200, '每批 ≤ batchSize 且 ≤200');
      assert.ok(partial < 4, '调用后同步段不应一次跑完所有候选（证明分批让出）');
      assert.equal(kindOf(s, triv.id), 'trivial', '极短寒暄只改标记');
      const row = s.db.prepare('SELECT ai_msg_watermark, ai_organized_at FROM conversations WHERE id = ?').get(triv.id);
      assert.equal(row.ai_msg_watermark, 2, '水位推进到当前消息数');
      assert.ok(row.ai_organized_at > 0, '标记已整理');
      assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n, pack.samples.length + 1, '不删除任何会话');
      s.close();
    });

    await t('2r 重判', '关闭「不抓取 AI 执行记录」时不重判、不写版本；重新开启后补跑', async () => {
      const { s, ids } = oldStore();
      s.setSkipAgentTasksEnabled(false);
      const r = await s.reclassifyStoredConversations();
      assert.equal(r.ran, false);
      assert.equal(r.reason, 'disabled');
      assert.equal(s.getClassifyRulesVersion(), 0, '没跑就不写版本');
      assert.equal(kindOf(s, ids['glint-tm4b1-role']), 'chat');
      s.setSkipAgentTasksEnabled(true);
      const r2 = await s.reclassifyStoredConversations();
      assert.equal(r2.ran, true);
      assert.equal(kindOf(s, ids['glint-tm4b1-role']), 'agent_task');
      s.close();
    });

    await t('2r 重判', 'T10-fix P4/P5：关闭开关时记录页不过滤 agent_task、计数与预览为 0；重开时同一版本也再判一次', async () => {
      const { s, ids } = oldStore();
      const first = await s.reclassifyStoredConversations();
      assert.equal(first.ran, true);
      assert.equal(first.version, 3);
      const markedNames = pack.samples.filter((x) => x.expect === 'agent_task').map((x) => x.name);
      const markedIds = markedNames.map((n) => ids[n]);
      for (const id of markedIds) {
        assert.ok(!s.listConversations({ aiKind: 'visible' }).some((x) => x.id === id), `${id} 默认隐藏`);
      }
      // 关闭开关：列表不过滤，也不再算「待清理」
      s.setSkipAgentTasksEnabled(false);
      for (const id of markedIds) {
        assert.ok(s.listConversations({ aiKind: 'visible' }).some((x) => x.id === id), `${id} 关闭后应显示`);
      }
      assert.equal(s.conversationKindCounts().agentTask, 0, '关闭时状态条不提示');
      assert.equal(s.countAgentTaskCandidates(), 0);
      assert.equal((await s.previewAgentTaskCleanup()).length, 0, '关闭时预览为空');
      // 重新打开：规则版本没变，但开关代次变了 → 无条件再判一次
      s.setSkipAgentTasksEnabled(true);
      assert.equal(s.needsClassifyRecheck(), true, '开关代次变化应要求重判');
      const again = await s.reclassifyStoredConversations();
      assert.equal(again.ran, true);
      assert.equal(again.version, 3);
      assert.ok(s.conversationKindCounts().agentTask >= markedIds.length, '重开后恢复待清理计数');
      assert.ok((await s.previewAgentTaskCleanup()).some((x) => x.id === markedIds[0]));
      s.setSkipAgentTasksEnabled(false);
      s.setSkipAgentTasksEnabled(true);
      const third = await s.reclassifyStoredConversations();
      assert.equal(third.ran, true, '再切换一次仍会重判');
      s.close();
    });

    await t('2r 重判', 'index.js：启动后台重判并推 changed / classify-notice；开关重新开启时补跑', () => {
      const src = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      assert.match(src, /reclassifyStoredConversations\(\{ batchSize: 200 \}\)/);
      assert.match(src, /push\('classify-notice', \{ version: r\.version, agentTask: r\.agentTask \}\)/);
      assert.match(src, /if \(enabled\) reclassifyInBackground\(\)/);
      assert.match(src, /FIRST_SCAN_DELAY_MS \+ 800/);
    });
  }

  // =====================================================================
  // 2s. T10-3 记录页批量删除：备份 / 单事务 / 两种墓碑 / 事项会话数
  // =====================================================================
  {
    const chatMsgs = (tag) => [
      { role: 'user', content: `我们讨论一下 ${tag} 的排期、依赖关系、风险和验收标准，然后再安排人力。` },
      { role: 'assistant', content: `好的，先拆解 ${tag} 的里程碑再排人力。` },
    ];
    const mk = (s, ext, tag, extra = {}) => s.upsertConversation({
      source: 'claude-code', externalId: ext, ingestMethod: 'local', ...extra, messages: chatMsgs(tag),
    }).id;
    const hasConv = (s, id) => !!s.db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(id);
    const tomb = (s, id) => s.db.prepare('SELECT * FROM deleted_conversations WHERE id = ?').get(id) || null;
    const skipRow = (s, id) => s.db.prepare('SELECT * FROM skipped_conversations WHERE id = ?').get(id) || null;
    const backups = () => fs.readdirSync(path.join(dataDir(), 'backups'));

    await t('2s 批量删除', '不勾「不再抓取」：分块删除（每 50 条让出）+ deleted 备份可回读 + deleted_conversations 墓碑；隶属事项保留且会话数刷新', async () => {
      const s = freshStore();
      const p1 = s.saveProject({ name: '事项甲' });
      const p2 = s.saveProject({ name: '事项乙' });
      s.saveMemory({ group: '踩坑与经验库', title: '一条经验', body: '正文' });
      const before = fs.readdirSync(path.join(dataDir(), 'backups')).length;
      const a = mk(s, 'bd-a', '事项甲首页', { workspace: '/w/a' });
      const b = mk(s, 'bd-b', '事项甲详情', { workspace: '/w/a' });
      const c = mk(s, 'bd-c', '事项乙列表', { workspace: '/w/b' });
      s.updateConversationMeta(a, { projectId: p1.id });
      s.updateConversationMeta(b, { projectId: p1.id });
      s.updateConversationMeta(c, { projectId: p2.id });
      assert.equal(s.listConversations({ projectId: p1.id }).length, 2);
      const r = await s.deleteConversations([a, b], { neverRecapture: false });
      assert.equal(r.deleted, 2);
      assert.match(r.backupFile, /^deleted-[\w:.-]+\.json$/i);
      assert.deepEqual(r.projects, [p1.id], '返回受影响的事项 id，供界面刷新');
      for (const id of [a, b]) {
        assert.equal(hasConv(s, id), false, '会话已删除');
        assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(id).n, 0, '消息已删除');
        assert.ok(tomb(s, id), '写入 deleted_conversations 墓碑');
        assert.equal(skipRow(s, id), null, '未勾选时不写 skipped');
      }
      assert.ok(hasConv(s, c), '未选中的会话不受影响');
      assert.equal(s.listConversations({ projectId: p1.id }).length, 0, '事项会话数刷新');
      assert.equal(s.listConversations({ projectId: p2.id }).length, 1);
      const projects = s.listProjects();
      assert.deepEqual(projects.map((x) => x.id).sort(), [p1.id, p2.id].sort(), '事项本身不动');
      assert.equal(s.listMemories({ group: '踩坑与经验库' }).length, 1, '记忆卡不动');
      assert.equal(s.search('事项甲的排期').length, 0, '全文索引随删除清理');
      // 备份可回读：会话条数与消息正文与删除前一致
      const file = path.join(dataDir(), 'backups', r.backupFile);
      const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(pack.version, 'mem0-deleted-conversations-backup-v1');
      assert.equal(pack.conversations.length, 2);
      const aPack = pack.conversations.find((x) => x.id === a);
      assert.equal(aPack.messages.length, 2);
      assert.match(aPack.messages[0].content, /事项甲首页/);
      assert.equal(fs.readdirSync(path.join(dataDir(), 'backups')).length, before + 1, '只新增一个备份文件');
      s.close();
    });

    await t('2s 批量删除', '勾「以后不再抓取」：写 skipped(manual_delete)，不写墓碑；有新消息也不再入库；可恢复抓取', async () => {
      const s = freshStore();
      const a = mk(s, 'bd-never', '不再抓取的会话');
      const r = await s.deleteConversations([a], { neverRecapture: true });
      assert.equal(r.deleted, 1);
      const row = skipRow(s, a);
      assert.ok(row, '写入 skipped_conversations');
      assert.equal(row.reason, 'manual_delete');
      assert.equal(row.backup_file, r.backupFile);
      assert.equal(tomb(s, a), null, '勾选时不写 deleted 墓碑');
      assert.deepEqual(s.listSkippedConversations().map((x) => x.reason), ['manual_delete'], '已跳过列表包含批量删除');
      assert.equal(s.countSkippedConversations(), 1);
      // 有新消息（消息数变多）也仍然跳过
      const again = s.upsertConversation({
        source: 'claude-code', externalId: 'bd-never', ingestMethod: 'local',
        messages: [...chatMsgs('不再抓取'), { role: 'user', content: '又来一条新消息，应该仍然不入库。' }],
      });
      assert.equal(again.skipped, 'manual_delete');
      assert.ok(!hasConv(s, again.id), '不再抓取的会话不会被重新入库');
      // 设置页「恢复抓取」：从 deleted 备份直接写回
      const restored = s.restoreSkipped(a);
      assert.equal(restored.restored, 'backup');
      assert.ok(hasConv(s, a), '恢复后会话写回');
      assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(a).n, 2);
      assert.equal(skipRow(s, a).reason, 'restored');
      assert.equal(s.listConversations({}).length, 1, '恢复后按普通会话出现');
      s.close();
    });

    await t('2s 批量删除', '中途失败整体回滚：会话、消息、墓碑、skipped 全部保持原样，备份已落盘但没删数据', async () => {
      const s = freshStore();
      const beforeSet = new Set(backups());
      const a = mk(s, 'bd-rb-a', '回滚会话甲');
      const b = mk(s, 'bd-rb-b', '回滚会话乙');
      s.db.exec(`CREATE TRIGGER t10_bd_boom BEFORE DELETE ON conversations
        WHEN old.external_id = 'bd-rb-b' BEGIN SELECT RAISE(ABORT, 't10-injected'); END;`);
      await assert.rejects(() => s.deleteConversations([a, b], { neverRecapture: true }), /t10-injected/);
      s.db.exec('DROP TRIGGER t10_bd_boom');
      for (const id of [a, b]) {
        assert.ok(hasConv(s, id), '整批回滚：会话还在');
        assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(id).n, 2, '消息还在');
        assert.equal(skipRow(s, id), null, 'skipped 未写入');
        assert.equal(tomb(s, id), null, '墓碑未写入');
      }
      const bd = backups().filter((x) => x.startsWith('deleted-') && !beforeSet.has(x));
      assert.equal(bd.length, 1, '回滚前已导出备份（失败不会删数据）');
      const pack = JSON.parse(fs.readFileSync(path.join(dataDir(), 'backups', bd[0]), 'utf8'));
      assert.equal(pack.conversations.length, 2);
      // 修复后重试成功
      const r = await s.deleteConversations([a, b], { neverRecapture: false });
      assert.equal(r.deleted, 2);
      s.close();
    });

    await t('2s 批量删除', '空输入 / 不存在的 id：不写备份、不报错；单条删除行为保持 deleted 墓碑', async () => {
      const s = freshStore();
      const before = backups().length;
      assert.deepEqual(await s.deleteConversations([], { neverRecapture: true }), { deleted: 0, backupFile: '', projects: [] });
      assert.deepEqual(await s.deleteConversations(['ghost-id'], {}), { deleted: 0, backupFile: '', projects: [] });
      assert.equal(backups().length, before, '没有可删会话时不产生备份');
      const a = mk(s, 'bd-single', '单条删除');
      s.deleteConversation(a);
      assert.ok(tomb(s, a), '单条删除仍是 deleted 墓碑');
      assert.equal(skipRow(s, a), null);
      s.close();
    });

    await t('2s 批量删除', 'T10-fix P11：备份文件名带随机后缀、同前缀只保留最近 20 份', async () => {
      const s = freshStore();
      const names = [];
      for (let i = 0; i < 23; i++) {
        const id = mk(s, `bk-${i}`, `备份${i}`);
        const r = await s.deleteConversations([id], { neverRecapture: false });
        names.push(r.backupFile);
      }
      assert.equal(new Set(names).size, 23, '同一毫秒多次删除也不会重名');
      assert.ok(names.every((n) => /^deleted-.*-[0-9a-f]{6}\.json$/.test(n)), `随机后缀：${names[0]}`);
      const left = fs.readdirSync(path.join(dataDir(), 'backups')).filter((n) => n.startsWith('deleted-'));
      assert.ok(left.length <= 20, `每种前缀只保留最近 20 份，实际 ${left.length}`);
      assert.ok(left.includes(names[names.length - 1]), '最新一份还在');
      assert.ok(!left.includes(names[0]), '最旧的一份被清掉');
      s.close();
    });

  }

  // =====================================================================
  // 4. 浏览器插件桥
  // =====================================================================
  {
    const store = freshStore();
    const port = await freePort();
    const URLWS = `ws://127.0.0.1:${port}/browser/v1`;
    let bridge;
    await t('4 bridge', `在 127.0.0.1:${port}/browser/v1 启动`, async () => { bridge = await startBridge(store, { port }); assert.equal(bridge.url, URLWS); });
    const uncaught = [];
    const onUnc = (e) => uncaught.push(e);
    process.on('uncaughtException', onUnc);

    /** 打开连接；返回 {ws, next(), closed} */
    const open = (opts = {}) => new Promise((resolve) => {
      const ws = new WebSocket(URLWS, { origin: opts.origin, headers: opts.headers, maxPayload: 64 * 1024 * 1024 });
      const q = []; const waiters = [];
      let closeInfo = null; const closeWaiters = [];
      ws.on('message', (d) => { const m = JSON.parse(String(d)); waiters.length ? waiters.shift()(m) : q.push(m); });
      ws.on('close', (code) => { closeInfo = { code }; closeWaiters.splice(0).forEach((f) => f(closeInfo)); waiters.splice(0).forEach((f) => f(null)); });
      ws.on('error', () => {});
      ws.on('unexpected-response', (_req, res) => resolve({ rejected: res.statusCode }));
      const api = {
        ws,
        next: (ms = 2000) => q.length ? Promise.resolve(q.shift()) : new Promise((r) => { waiters.push(r); setTimeout(() => r(null), ms); }),
        closed: (ms = 2000) => closeInfo ? Promise.resolve(closeInfo) : new Promise((r) => { closeWaiters.push(r); setTimeout(() => r(null), ms); }),
        send: (o) => ws.send(typeof o === 'string' ? o : j(o)),
      };
      ws.on('open', () => resolve(api));
    });
    const hello = (extra) => ({ type: 'hello', protocol: 1, extensionId: 'ext', ...extra });

    if (bridge) {
      await t('4 bridge', '非扩展 Origin（http/https/null/伪装）握手被拒', async () => {
        for (const o of ['https://chatgpt.com', 'http://localhost:3000', 'null', 'https://chrome-extension.evil.com', 'file://']) {
          const r = await open({ origin: o });
          assert.ok(r.rejected, `Origin ${o} 未被拒`);
        }
        const ok = await open({ origin: 'chrome-extension://abcdef' });
        assert.ok(ok.ws); ok.ws.close();
      });
      await t('4 bridge', 'DNS rebinding Host 被拒', async () => {
        for (const h of [`evil.com:${port}`, `127.0.0.1.evil.com:${port}`, 'localhost']) {
          const r = await open({ origin: 'chrome-extension://x', headers: { Host: h } });
          assert.ok(r.rejected, `Host ${h} 未被拒`);
        }
      });
      await t('4 bridge', '未认证：坏 JSON → bad_json；非 hello → protocol 并关闭；无配对码 → pair_required', async () => {
        let c = await open();
        c.send('{oops'); assert.equal((await c.next()).code, 'bad_json');
        c.send({ type: 'upsert', conversation: {} }); assert.equal((await c.next()).code, 'protocol'); assert.equal((await c.closed()).code, 4002);
        c = await open(); c.send(hello()); assert.equal((await c.next()).code, 'pair_required'); assert.equal((await c.closed()).code, 4003);
      });
      await t('4 bridge', '未认证发送 JSON null/数字/字符串：不应抛未捕获异常（bridge.js:57）', async () => {
        const before = uncaught.length;
        for (const payload of ['null', '0', '"x"', 'true']) {
          const c = await open(); c.send(payload); await c.next(500); c.ws.close();
        }
        await sleep(100);
        assert.equal(uncaught.length, before, `未捕获异常：${uncaught.slice(before).map((e) => e.message).join('; ')}`);
      });
      await t('4 bridge', '配对码过期后拒绝', async () => {
        const { code } = bridge.newPairCode();
        const realNow = Date.now; Date.now = () => realNow() + 121_000;
        try {
          const c = await open(); c.send(hello({ pairCode: code }));
          assert.equal((await c.next()).code, 'pair_required');
        } finally { Date.now = realNow; }
      });
      let token;
      await t('4 bridge', '正确配对码 → token；同一配对码不能复用', async () => {
        const { code } = bridge.newPairCode();
        let c = await open({ origin: 'chrome-extension://abc' }); c.send(hello({ pairCode: code }));
        const w = await c.next(); assert.equal(w.type, 'welcome'); token = w.token; assert.ok(token.length >= 40);
        c.ws.close();
        c = await open(); c.send(hello({ pairCode: code })); assert.equal((await c.next()).code, 'pair_required');
        const raw = store.getKv('bridge_tokens'); assert.ok(!raw.includes(token), 'token 明文落库');
      });
      await t('4 bridge', '输错 4 次后正确配对码仍可用（不误伤手误）', async () => {
        const { code } = bridge.newPairCode();
        for (let i = 1; i <= 4; i++) { const c = await open(); c.send(hello({ pairCode: String((Number(code) + i) % 1_000_000).padStart(6, '0') })); await c.next(); c.ws.terminate(); }
        const c = await open(); c.send(hello({ pairCode: code })); const w = await c.next();
        assert.equal(w && w.type, 'welcome'); c.ws.close();
      });
      await t('4 bridge', '配对暴力破解：多次错误尝试后配对码应失效', async () => {
        const { code } = bridge.newPairCode();
        const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
        const t0 = Date.now(); const N = 200;
        for (let i = 0; i < N; i++) {
          const c = await open(); c.send(hello({ pairCode: String((Number(code) + 1 + i) % 1_000_000).padStart(6, '0') })); await c.next(); c.ws.terminate();
        }
        const rate = Math.round(N / ((Date.now() - t0) / 1000));
        results.push({ section: '4 bridge', name: `[信息] 单线程暴力尝试速率 ≈ ${rate} 次/秒（120 秒窗口约 ${Math.min(100, Math.round(rate * 120 / 1e4))}% 码空间）`, ok: true });
        void wrong;
        const c = await open(); c.send(hello({ pairCode: code }));
        const m = await c.next();
        assert.notEqual(m && m.type, 'welcome', `${N} 次错误尝试后正确配对码仍然有效`);
      });
      await t('4 bridge', 'token 认证 → upsert/ping；吊销后旧连接被关、token 不能复用', async () => {
        const c = await open(); c.send(hello({ token }));
        assert.equal((await c.next()).type, 'welcome');
        c.send({ type: 'ping' }); assert.equal((await c.next()).type, 'pong');
        c.send({ type: 'upsert', reqId: 1, conversation: { platform: 'chatgpt', externalId: 'c1', url: 'javascript:alert(1)', messages: [{ role: 'user', content: 'hi there' }] } });
        const a = await c.next(); assert.equal(a.ok, true); assert.equal(a.added, 1);
        assert.equal(store.listConversations({ sources: ['chatgpt-web'] })[0].url, null);
        c.send({ type: 'upsert', reqId: 2, conversation: { platform: 'evil', externalId: 'x' } }); assert.equal((await c.next()).ok, false);
        c.send({ type: 'upsert', reqId: 3, conversation: { platform: 'claude' } }); assert.equal((await c.next()).ok, false);
        c.send({ type: 'upsert', reqId: 4, conversation: { platform: 'claude', externalId: 'x', messages: 'notarray' } }); assert.equal((await c.next()).ok, true);
        for (const [i, p] of [['grok', 'grok'], ['hark', 'hark']].map(([p], k) => [10 + k, p])) {
          c.send({ type: 'upsert', reqId: i, conversation: { platform: p, externalId: `${p}-1`, url: `https://${p}.com/c/1`, messages: [{ role: 'user', content: `${p} web question` }, { role: 'assistant', content: 'ok' }] } });
          const r = await c.next(); assert.equal(r.ok, true, `${p}: ${JSON.stringify(r)}`); assert.equal(r.added, 2);
          assert.equal(store.listConversations({ sources: [`${p}-web`] }).length, 1, `${p}-web 未入库`);
        }
        c.send({ type: 'whatever' }); assert.equal((await c.next()).code, 'unknown_type');
        c.send('{bad'); assert.equal((await c.next()).code, 'bad_json');
        bridge.revokeAll();
        assert.equal((await c.closed()).code, 4004);
        const d = await open(); d.send(hello({ token })); assert.equal((await d.next()).code, 'token_invalid');
      });
      await t('4 bridge', '已认证发送 JSON null：不应抛未捕获异常', async () => {
        const { code } = bridge.newPairCode();
        const c = await open(); c.send(hello({ pairCode: code })); const w = await c.next(); assert.equal(w.type, 'welcome');
        const before = uncaught.length;
        c.send('null'); await c.next(500); await sleep(100);
        token = w.token; c.ws.close();
        assert.equal(uncaught.length, before, `未捕获异常：${uncaught.slice(before).map((e) => e.message).join('; ')}`);
      });
      await t('4 bridge', '超大帧 (>16MB) 断开连接，服务仍可用', async () => {
        const c = await open(); c.send(hello({ token })); await c.next();
        c.send('x'.repeat(17 * 1024 * 1024));
        const cl = await c.closed(5000); assert.equal(cl && cl.code, 1009);
        const d = await open(); d.send(hello({ token })); assert.equal((await d.next()).type, 'welcome'); d.ws.close();
      });
      await t('4 bridge', 'upsert 超限不截断：>5000 条 / 单条 >500000 字拒绝且库里无半截写入', async () => {
        const c = await open(); c.send(hello({ token })); assert.equal((await c.next()).type, 'welcome');
        const mk = (externalId, count, len) => ({
          platform: 'chatgpt', externalId,
          messages: Array.from({ length: count }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: len ? 'x'.repeat(len) : `m${i}` })),
        });
        const rowOf = (externalId) => store.db.prepare("SELECT message_count FROM conversations WHERE source='chatgpt-web' AND external_id=?").get(externalId);

        c.send({ type: 'upsert', reqId: 201, conversation: mk('limit-5000', 5000, 0) });
        let a = await c.next(); assert.equal(a.ok, true, JSON.stringify(a)); assert.equal(rowOf('limit-5000').message_count, 5000);

        c.send({ type: 'upsert', reqId: 202, conversation: mk('limit-5001', 5001, 0) });
        a = await c.next(); assert.equal(a.ok, false); assert.equal(a.error, 'too_large'); assert.equal(a.count, 5001); assert.equal(a.maxLength, 5);
        assert.equal(rowOf('limit-5001'), undefined, '超限请求不得写库');

        c.send({ type: 'upsert', reqId: 203, conversation: mk('limit-char-ok', 1, 500000) });
        a = await c.next(); assert.equal(a.ok, true, JSON.stringify(a)); assert.equal(rowOf('limit-char-ok').message_count, 1);

        c.send({ type: 'upsert', reqId: 204, conversation: mk('limit-char-bad', 1, 500001) });
        a = await c.next(); assert.equal(a.ok, false); assert.equal(a.error, 'too_large'); assert.equal(a.count, 1); assert.equal(a.maxLength, 500001);
        assert.equal(rowOf('limit-char-bad'), undefined, '超长正文不得截断入库');
        c.ws.close();
      });
      await t('4 bridge', '旧 capturedAt 快照后到：ack stale、库内正文不回退；无 capturedAt 按原逻辑', async () => {
        const c = await open(); c.send(hello({ token })); assert.equal((await c.next()).type, 'welcome');
        const payload = (answer, extra = {}) => ({
          platform: 'claude', externalId: 'stale-1',
          messages: [{ role: 'user', content: '同一个问题' }, { role: 'assistant', content: answer }], ...extra,
        });
        c.send({ type: 'upsert', reqId: 301, conversation: payload('新版回答', { capturedAt: 200 }) });
        let a = await c.next(); assert.equal(a.ok, true); assert.equal(a.changed, true);
        c.send({ type: 'upsert', reqId: 302, conversation: payload('旧版回答', { capturedAt: 100 }) });
        a = await c.next(); assert.deepEqual([a.ok, a.changed, a.stale], [true, false, true], JSON.stringify(a));
        const conv = store.getConversation(store.db.prepare("SELECT id FROM conversations WHERE source='claude-web' AND external_id='stale-1'").get().id, { limit: 10 });
        assert.deepEqual(conv.messages.map((m) => m.content), ['同一个问题', '新版回答'], '旧快照不得覆盖新版');
        assert.equal(store.db.prepare('SELECT snapshot_at FROM conversations WHERE id = ?').get(conv.id).snapshot_at, 200);
        c.send({ type: 'upsert', reqId: 303, conversation: payload('无版本回答') });
        a = await c.next(); assert.equal(a.ok, true); assert.equal(a.changed, true);
        const conv2 = store.getConversation(conv.id, { limit: 10 });
        assert.deepEqual(conv2.messages.map((m) => m.content), ['同一个问题', '无版本回答'], '无 capturedAt 行为不变');
        assert.equal(store.db.prepare('SELECT snapshot_at FROM conversations WHERE id = ?').get(conv.id).snapshot_at, 200, '无 capturedAt 不更新 snapshot_at');
        c.ws.close();
      });
      await t('4 bridge', '10 秒未认证自动断开', async () => {
        const c = await open();
        const cl = await c.closed(11_500); assert.equal(cl && cl.code, 4001);
      });
      await t('4 bridge', 'close()：未认证连接也 terminate，不阻塞关闭', async () => {
        const c1 = await open(); // 未认证、保持连接
        const c2 = await open(); c2.send(hello({ token })); assert.equal((await c2.next()).type, 'welcome');
        const t0 = Date.now();
        await bridge.close();
        assert.ok(Date.now() - t0 < 2000, 'close 不应等未认证连接自然断开');
        const cl1 = await c1.closed(2000);
        assert.ok(cl1, '未认证连接应被断开');
        const cl2 = await c2.closed(2000);
        assert.ok(cl2, '已认证连接应被断开');
      });
    }
    process.off('uncaughtException', onUnc);
    // close() 幂等：已在上面关闭时直接返回
    if (bridge) await bridge.close();

    // ---------- align 逻辑（直接调 store，与 bridge 写入参数一致） ----------
    const W = (externalId, list, extra = {}) => store.upsertConversation({ source: 'gemini-web', externalId, ingestMethod: 'browser-extension', align: true, messages: list.map(([role, content]) => ({ role, content })), ...extra });
    const get = (externalId) => store.getConversation(store.db.prepare("SELECT id FROM conversations WHERE source='gemini-web' AND external_id=?").get(externalId).id, { limit: 2000 }).messages.map((m) => `${m.role[0]}:${m.content}`);
    const base = [['user', 'u1'], ['assistant', 'a1'], ['user', 'u2'], ['assistant', 'a2'], ['user', 'u3'], ['assistant', 'a3']];
    await t('4 align', '部分快照（后缀+新消息）：前缀保留', () => {
      W('p', base, { authoritative: true });
      W('p', [['user', 'u2'], ['assistant', 'a2'], ['user', 'u3'], ['assistant', 'a3'], ['user', 'u4'], ['assistant', 'a4']], { authoritative: true });
      assert.deepEqual(get('p'), ['u:u1', 'a:a1', 'u:u2', 'a:a2', 'u:u3', 'a:a3', 'u:u4', 'a:a4']);
    });
    await t('4 align', '无重叠：只追加新消息', () => {
      W('n', base.slice(0, 2));
      W('n', [['user', 'u9'], ['assistant', 'a9']], { authoritative: true });
      assert.deepEqual(get('n'), ['u:u1', 'a:a1', 'u:u9', 'a:a9']);
    });
    await t('4 align', '部分快照中编辑最后一轮：更新而不丢前缀/不截断', () => {
      W('e', base);
      W('e', [['user', 'u3'], ['assistant', 'a3-edited']], { authoritative: true });
      assert.deepEqual(get('e'), ['u:u1', 'a:a1', 'u:u2', 'a:a2', 'u:u3', 'a:a3-edited']);
    });
    await t('4 align', '完整快照 authoritative 截断尾部（编辑重发）', () => {
      W('tr', base);
      W('tr', [['user', 'u1'], ['assistant', 'a1-new']], { authoritative: true });
      assert.deepEqual(get('tr'), ['u:u1', 'a:a1-new']);
    });
    await t('4 align', '流式回答内容变长：原位更新', () => {
      W('s', [['user', 'q'], ['assistant', 'par']]);
      W('s', [['user', 'q'], ['assistant', 'partial answer']]);
      assert.deepEqual(get('s'), ['u:q', 'a:partial answer']);
    });
    await t('4 align', '重复内容：部分快照首条与 stored[0] 相同（如都是“继续”）不应覆盖前文（db.js:150-163）', () => {
      W('d1', [['user', '继续'], ['assistant', 'A1'], ['user', '继续'], ['assistant', 'A2']]);
      W('d1', [['user', '继续'], ['assistant', 'A2'], ['user', '继续'], ['assistant', 'A3']], { authoritative: true });
      assert.deepEqual(get('d1'), ['u:继续', 'a:A1', 'u:继续', 'a:A2', 'u:继续', 'a:A3']);
    });
    await t('4 align', '重复内容：首条在前文多次出现时应对齐到正确位置（db.js:154 findIndex 取第一个）', () => {
      W('d2', [['user', '写个函数'], ['assistant', 'F'], ['user', '继续'], ['assistant', 'A1'], ['user', '继续'], ['assistant', 'A2']]);
      W('d2', [['user', '继续'], ['assistant', 'A2'], ['user', '继续'], ['assistant', 'A3']], { authoritative: true });
      assert.deepEqual(get('d2'), ['u:写个函数', 'a:F', 'u:继续', 'a:A1', 'u:继续', 'a:A2', 'u:继续', 'a:A3']);
    });
    await t('4 align', '无重叠追加时，与旧消息同文的新消息不应被丢弃（db.js:159-160）', () => {
      W('d3', [['user', 'q1'], ['assistant', '好的']]);
      W('d3', [['user', 'q2'], ['assistant', '好的']]);
      assert.deepEqual(get('d3'), ['u:q1', 'a:好的', 'u:q2', 'a:好的']);
    });
    await t('4 align', '回归：同一快照内重复“好的”全部保留；重发同一快照不重复追加', () => {
      W('d4', [['user', 'q1'], ['assistant', '好的']]);
      W('d4', [['user', 'q2'], ['assistant', '好的'], ['user', 'q3'], ['assistant', '好的']]);
      assert.deepEqual(get('d4'), ['u:q1', 'a:好的', 'u:q2', 'a:好的', 'u:q3', 'a:好的']);
      W('d4', [['user', 'q2'], ['assistant', '好的'], ['user', 'q3'], ['assistant', '好的']]);
      W('d4', [['user', 'q3'], ['assistant', '好的']], { authoritative: true });
      assert.deepEqual(get('d4'), ['u:q1', 'a:好的', 'u:q2', 'a:好的', 'u:q3', 'a:好的']);
      const row = store.db.prepare("SELECT message_count FROM conversations WHERE source='gemini-web' AND external_id='d4'").get();
      assert.equal(row.message_count, 6);
    });
    await t('4 align', '回归：删除后墓碑仍生效（消息数不增不恢复；有新的同文消息才恢复）', () => {
      W('d5', [['user', 'q1'], ['assistant', '好的']]);
      W('d5', [['user', 'q2'], ['assistant', '好的']]);
      const id = store.db.prepare("SELECT id FROM conversations WHERE source='gemini-web' AND external_id='d5'").get().id;
      store.deleteConversation(id);
      const r1 = W('d5', [['user', 'q1'], ['assistant', '好的'], ['user', 'q2'], ['assistant', '好的']]);
      assert.equal(r1.skipped, 'deleted');
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE id = ?').get(id).n, 0);
      W('d5', [['user', 'q1'], ['assistant', '好的'], ['user', 'q2'], ['assistant', '好的'], ['user', 'q3'], ['assistant', '好的']]);
      assert.deepEqual(get('d5'), ['u:q1', 'a:好的', 'u:q2', 'a:好的', 'u:q3', 'a:好的']);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM deleted_conversations WHERE id = ?').get(id).n, 0);
    });
    store.close();
  }

  // =====================================================================
  // 5. 一键接入（临时 HOME）
  // =====================================================================
  {
    const H = path.join(T, 'reghome');
    fs.mkdirSync(H);
    const TOK = 'test-token-abc123';
    const URL1 = `http://127.0.0.1:3790/mcp?token=${TOK}`;
    const URL2 = `http://127.0.0.1:4790/mcp?token=${TOK}`;
    const URL_NO_TOKEN = 'http://127.0.0.1:3790/mcp';
    const URL_OLD_TOKEN = 'http://127.0.0.1:3790/mcp?token=old-token';
    const backups = (dir, base) => fs.readdirSync(dir).filter((f) => f.startsWith(base + '.mem0-backup-'));
    const cj = path.join(H, '.claude.json');
    await t('5 register', '真实 HOME 不受影响（所有调用显式传临时 home）', () => {
      assert.notEqual(H, REAL_HOME);
      assert.equal(register.listClients(URL1, H).find((c) => c.id === 'claude-code').status, 'not_installed');
    });
    await t('5 register', 'Claude：保留原有字段/其它 server，写备份，状态 connected', () => {
      fs.writeFileSync(cj, j({ numStartups: 3, mcpServers: { other: { type: 'stdio', command: 'x' } }, projects: { '/a': { mcpServers: {} } } }), { mode: 0o600 });
      assert.equal(register.connectClient('claude-code', URL1, H), 'connected');
      const d = JSON.parse(fs.readFileSync(cj, 'utf8'));
      assert.equal(d.numStartups, 3); assert.ok(d.mcpServers.other); assert.deepEqual(d.mcpServers.mem0, { type: 'http', url: URL1 }); assert.ok(d.projects);
      assert.equal(backups(H, '.claude.json').length, 1);
    });
    await t('5 register', 'Claude：保留 .claude.json 的 0600 权限（register.js:15-19）', () => {
      const mode = fs.statSync(cj).mode & 0o777;
      if (process.platform !== 'win32') assert.equal(mode.toString(8), '600');
    });
    await t('5 register', 'Claude：重复 connect 幂等（内容不变）；URL 变化 → stale → 更新', async () => {
      const before = fs.readFileSync(cj, 'utf8');
      await sleep(2);
      register.connectClient('claude-code', URL1, H);
      assert.equal(fs.readFileSync(cj, 'utf8'), before);
      assert.equal(register.listClients(URL2, H).find((c) => c.id === 'claude-code').status, 'stale');
      assert.equal(register.connectClient('claude-code', URL2, H), 'connected');
    });
    await t('5 register', 'Claude：disconnect 只删 mem0；二次 disconnect 不再写备份', async () => {
      register.disconnectClient('claude-code', H);
      const d = JSON.parse(fs.readFileSync(cj, 'utf8'));
      assert.ok(!d.mcpServers.mem0); assert.ok(d.mcpServers.other);
      const n = backups(H, '.claude.json').length;
      await sleep(2);
      register.disconnectClient('claude-code', H);
      assert.equal(backups(H, '.claude.json').length, n);
    });
    await t('5 register', 'Claude：坏 JSON → 抛错且原文件不被覆盖', () => {
      fs.writeFileSync(cj, '{ broken');
      assert.throws(() => register.connectClient('claude-code', URL1, H));
      assert.equal(fs.readFileSync(cj, 'utf8'), '{ broken');
    });
    await t('5 register', 'Claude：已写入地址不带当前 token（无 token / 旧 token）→ stale；更新后写入带 token 地址', () => {
      const st = (u) => register.listClients(u, H).find((c) => c.id === 'claude-code').status;
      for (const old of [URL_NO_TOKEN, URL_OLD_TOKEN]) {
        fs.writeFileSync(cj, j({ mcpServers: { mem0: { type: 'http', url: old } } }));
        assert.equal(st(URL1), 'stale', old);
      }
      assert.equal(register.connectClient('claude-code', URL1, H), 'connected');
      assert.equal(JSON.parse(fs.readFileSync(cj, 'utf8')).mcpServers.mem0.url, URL1);
      assert.ok(URL1.includes(`token=${TOK}`));
    });
    await t('5 register', '手动配置（其它客户端）同样带 token', () => {
      const cfg = JSON.parse(register.manualConfig(URL1));
      assert.equal(cfg.mcpServers.mem0.url, URL1);
      assert.match(cfg.mcpServers.mem0.url, /\?token=test-token-abc123$/);
    });
    await t('5 register', 'Claude：文件不存在时创建，不产生备份', () => {
      const H2 = path.join(T, 'reghome2'); fs.mkdirSync(H2);
      register.connectClient('claude-code', URL1, H2);
      assert.equal(JSON.parse(fs.readFileSync(path.join(H2, '.claude.json'), 'utf8')).mcpServers.mem0.url, URL1);
      assert.equal(backups(H2, '.claude.json').length, 0);
    });
    const wbf = path.join(H, '.workbuddy', 'mcp.json');
    const wbc = (u) => register.listClients(u, H).find((c) => c.id === 'workbuddy');
    await t('5 register', 'WorkBuddy：未安装 → not_installed；列表带 label/file/重启提示', () => {
      const c = wbc(URL1);
      assert.equal(c.status, 'not_installed'); assert.equal(c.label, 'WorkBuddy'); assert.equal(c.file, wbf);
      assert.equal(c.note, '重启 WorkBuddy 后生效');
    });
    await t('5 register', 'WorkBuddy：目录存在无 mcp.json → not_connected；connect 创建文件、无备份', () => {
      fs.mkdirSync(path.dirname(wbf), { recursive: true });
      assert.equal(wbc(URL1).status, 'not_connected');
      assert.equal(register.connectClient('workbuddy', URL1, H), 'connected');
      assert.deepEqual(JSON.parse(fs.readFileSync(wbf, 'utf8')).mcpServers.mem0, { type: 'http', url: URL1 });
      assert.equal(backups(path.dirname(wbf), 'mcp.json').length, 0);
    });
    await t('5 register', 'WorkBuddy：保留其它 server/字段，写备份；重复 connect 幂等；URL 变化 → stale', async () => {
      fs.writeFileSync(wbf, j({ theme: 'dark', mcpServers: { other: { command: 'x' }, mem0: { type: 'http', url: 'http://old/mcp' } } })); fs.chmodSync(wbf, 0o600);
      assert.equal(wbc(URL1).status, 'stale');
      assert.equal(register.connectClient('workbuddy', URL1, H), 'connected');
      const d = JSON.parse(fs.readFileSync(wbf, 'utf8'));
      assert.equal(d.theme, 'dark'); assert.deepEqual(d.mcpServers.other, { command: 'x' }); assert.deepEqual(d.mcpServers.mem0, { type: 'http', url: URL1 });
      assert.equal(backups(path.dirname(wbf), 'mcp.json').length, 1);
      if (process.platform !== 'win32') assert.equal((fs.statSync(wbf).mode & 0o777).toString(8), '600');
      const before = fs.readFileSync(wbf, 'utf8');
      await sleep(2);
      register.connectClient('workbuddy', URL1, H);
      assert.equal(fs.readFileSync(wbf, 'utf8'), before);
      assert.equal(backups(path.dirname(wbf), 'mcp.json').length, 1);
      assert.equal(wbc(URL2).status, 'stale');
      const keep = { theme: 'dark', mcpServers: { other: { command: 'x' } } };
      fs.writeFileSync(wbf, j({ ...keep, mcpServers: { ...keep.mcpServers, mem0: { type: 'http', url: URL_NO_TOKEN } } }));
      assert.equal(wbc(URL1).status, 'stale', '无 token 视为需更新');
      fs.writeFileSync(wbf, j({ ...keep, mcpServers: { ...keep.mcpServers, mem0: { type: 'http', url: URL_OLD_TOKEN } } }));
      assert.equal(wbc(URL1).status, 'stale', '旧 token 视为需更新');
      assert.equal(register.connectClient('workbuddy', URL1, H), 'connected');
      assert.equal(JSON.parse(fs.readFileSync(wbf, 'utf8')).mcpServers.mem0.url, URL1);
    });
    await t('5 register', 'WorkBuddy：disconnect 只删 mem0；二次 disconnect 不再写备份', async () => {
      register.disconnectClient('workbuddy', H);
      const d = JSON.parse(fs.readFileSync(wbf, 'utf8'));
      assert.ok(!d.mcpServers.mem0); assert.ok(d.mcpServers.other); assert.equal(d.theme, 'dark');
      assert.equal(wbc(URL1).status, 'not_connected');
      const n = backups(path.dirname(wbf), 'mcp.json').length;
      await sleep(2);
      register.disconnectClient('workbuddy', H);
      assert.equal(backups(path.dirname(wbf), 'mcp.json').length, n);
    });
    await t('5 register', 'WorkBuddy：坏 JSON → 抛错且原文件不被覆盖', () => {
      fs.writeFileSync(wbf, '{ broken');
      assert.throws(() => register.connectClient('workbuddy', URL1, H));
      assert.equal(fs.readFileSync(wbf, 'utf8'), '{ broken');
    });
    const cfg = path.join(H, '.codex', 'config.toml');
    await t('5 register', 'Codex：未安装 → not_installed；替换旧 mem0 段、保留其它段、写备份', async () => {
      assert.equal(register.listClients(URL1, H).find((c) => c.id === 'codex').status, 'not_installed');
      fs.mkdirSync(path.dirname(cfg), { recursive: true });
      fs.writeFileSync(cfg, 'model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.mem0]\nurl = "http://old/mcp"\n\n[profiles.fast]\nmodel = "mini"\n', { mode: 0o600 });
      assert.equal(register.listClients(URL1, H).find((c) => c.id === 'codex').status, 'stale');
      assert.equal(register.connectClient('codex', URL1, H), 'connected');
      const s = fs.readFileSync(cfg, 'utf8');
      assert.equal((s.match(/\[mcp_servers\.mem0\]/g) || []).length, 1);
      assert.ok(!s.includes('http://old/mcp')); assert.ok(s.includes('[mcp_servers.other]')); assert.ok(s.includes('[profiles.fast]\nmodel = "mini"'));
      assert.equal(backups(path.dirname(cfg), 'config.toml').length, 1);
    });
    await t('5 register', 'Codex：重复 connect 幂等', () => {
      const a = fs.readFileSync(cfg, 'utf8');
      register.connectClient('codex', URL1, H); register.connectClient('codex', URL1, H);
      assert.equal(fs.readFileSync(cfg, 'utf8'), a);
    });
    await t('5 register', 'Codex：disconnect 删除 mem0 段，其它不动；再次 disconnect 无操作', async () => {
      register.disconnectClient('codex', H);
      const s = fs.readFileSync(cfg, 'utf8');
      assert.ok(!s.includes('mcp_servers.mem0')); assert.ok(s.includes('[mcp_servers.other]')); assert.ok(s.includes('[profiles.fast]'));
      const n = backups(path.dirname(cfg), 'config.toml').length;
      register.disconnectClient('codex', H);
      assert.equal(backups(path.dirname(cfg), 'config.toml').length, n);
      assert.equal(register.listClients(URL1, H).find((c) => c.id === 'codex').status, 'not_connected');
    });
    await t('5 register', 'Codex：保留 config.toml 的 0600 权限', () => {
      if (process.platform !== 'win32') assert.equal((fs.statSync(cfg).mode & 0o777).toString(8), '600');
    });
    await t('5 register', 'Codex：带行尾注释的表头 [mcp_servers.mem0] # x 也应被替换（register.js:87）', () => {
      fs.writeFileSync(cfg, '[mcp_servers.mem0] # added by hand\nurl = "http://old/mcp"\n');
      register.connectClient('codex', URL1, H);
      const s = fs.readFileSync(cfg, 'utf8');
      assert.equal((s.match(/^\s*\[mcp_servers\.mem0\]/gm) || []).length, 1, '出现重复表 → 无效 TOML:\n' + s);
    });
    await t('5 register', 'Codex：disconnect 也应删掉 [mcp_servers.mem0.env] 子表', () => {
      fs.writeFileSync(cfg, '[mcp_servers.mem0]\nurl = "x"\n\n[mcp_servers.mem0.env]\nA = "1"\n');
      register.disconnectClient('codex', H);
      const s = fs.readFileSync(cfg, 'utf8');
      assert.ok(!s.includes('mcp_servers.mem0'), '残留子表会隐式定义一个没有 url 的 mem0 server:\n' + s);
    });
    const codexStatus = (u) => register.listClients(u, H).find((c) => c.id === 'codex').status;
    await t('5 register', 'Codex：文件末尾无换行也能识别为 connected，connect 后仍是单个段且以换行结尾', () => {
      fs.writeFileSync(cfg, `[mcp_servers.mem0]\nurl = "${URL1}"`);
      assert.equal(codexStatus(URL1), 'connected');
      assert.equal(register.connectClient('codex', URL1, H), 'connected');
      const s = fs.readFileSync(cfg, 'utf8');
      assert.equal((s.match(/\[mcp_servers\.mem0\]/g) || []).length, 1);
      assert.ok(s.endsWith('\n'));
    });
    await t('5 register', 'Codex：mem0 段后紧跟其它 [section] / [[array]]，不能误删后面的段', () => {
      const tail = '[mcp_servers.other]\ncommand = "x"\n\n[[profiles.list]]\nname = "a"\n\n[profiles.fast]\nmodel = "mini"\n';
      fs.writeFileSync(cfg, `model = "o3"\n\n[mcp_servers.mem0]\nurl = "http://old/mcp"\n${tail}`);
      assert.equal(register.connectClient('codex', URL1, H), 'connected');
      const s = fs.readFileSync(cfg, 'utf8');
      assert.ok(!s.includes('http://old/mcp'));
      assert.ok(s.includes(tail.trim()), '后面的段被误删：\n' + s);
      assert.equal((s.match(/^\s*\[mcp_servers\.mem0\]/gm) || []).length, 1);
      assert.equal((s.match(/\[\[profiles\.list\]\]/g) || []).length, 1);
      register.disconnectClient('codex', H);
      const d = fs.readFileSync(cfg, 'utf8');
      assert.ok(!d.includes('mcp_servers.mem0'));
      assert.ok(d.includes(tail.trim()), 'disconnect 误删后面的段：\n' + d);
    });
    await t('5 register', 'Codex：mem0 段里的子表 [mcp_servers.mem0.env] / [[...tools]] 一并删除', () => {
      fs.writeFileSync(cfg, `[mcp_servers.mem0]\nurl = "http://old/mcp"\n\n[mcp_servers.mem0.env]\nA = "1"\n\n[[mcp_servers.mem0.tools]]\nname = "t"\n\n[profiles.fast]\nmodel = "mini"\n`);
      assert.equal(register.connectClient('codex', URL1, H), 'connected');
      const s = fs.readFileSync(cfg, 'utf8');
      assert.ok(!s.includes('mcp_servers.mem0.env'), '残留子表：\n' + s);
      assert.ok(!s.includes('mcp_servers.mem0.tools'), '残留数组子表：\n' + s);
      assert.ok(s.includes('[profiles.fast]'));
      assert.equal((s.match(/\[mcp_servers\.mem0\]/g) || []).length, 1);
    });
    await t('5 register', 'Codex：值/注释里的 "[" 不能被误判为段边界', () => {
      fs.writeFileSync(cfg, '[mcp_servers.mem0]\nurl = "http://127.0.0.1:1/mcp/[a]?token=old" # 注释里的 [b]\n\n[profiles.fast]\nmodel = "mini"\n');
      assert.equal(codexStatus(URL1), 'stale');
      assert.equal(register.connectClient('codex', URL1, H), 'connected');
      const s = fs.readFileSync(cfg, 'utf8');
      assert.ok(s.includes('[profiles.fast]\nmodel = "mini"'), '注释里的 [ 导致后面段被误删：\n' + s);
      assert.ok(!s.includes('/[a]'), '旧值未删除：\n' + s);
      // url 本身带 [ ] 也能正确判为 connected
      const u = 'http://127.0.0.1:3790/mcp/[a]?token=test-token-abc123';
      assert.equal(register.connectClient('codex', u, H), 'connected');
      assert.equal(codexStatus(u), 'connected');
    });
    await t('5 register', 'Codex：点号写法 mcp_servers.mem0.url 能识别；connect 先删再追加，不产生重复定义', () => {
      fs.writeFileSync(cfg, '[mcp_servers]\nmem0.url = "http://old/mcp"\n\n[profiles.fast]\nmodel = "mini"\n');
      assert.equal(codexStatus(URL1), 'stale');
      assert.equal(register.connectClient('codex', URL1, H), 'connected');
      const s = fs.readFileSync(cfg, 'utf8');
      assert.ok(!s.includes('mem0.url'), '点号写法未删除：\n' + s);
      assert.equal((s.match(/mem0/g) || []).length, 1, 'mem0 重复定义：\n' + s);
      assert.ok(s.includes('[profiles.fast]'));
      // 已是标准段但地址不同 → stale；地址相同 → connected
      assert.equal(codexStatus(URL2), 'stale');
      assert.equal(codexStatus(URL1), 'connected');
      // 内联点号写法 mem0 = { url = "..." } 同样识别并清除
      fs.writeFileSync(cfg, '[mcp_servers]\nmem0 = { url = "http://old/mcp" }\n');
      assert.equal(codexStatus(URL1), 'stale');
      assert.equal(register.connectClient('codex', URL1, H), 'connected');
      const t2 = fs.readFileSync(cfg, 'utf8');
      assert.ok(!t2.includes('{ url'), '内联点号写法未删除：\n' + t2);
      assert.equal((t2.match(/mem0/g) || []).length, 1);
      // 文件顶层的 mcp_servers.mem0.url = "..." 同样识别；disconnect 一并清除
      fs.writeFileSync(cfg, `mcp_servers.mem0.url = "http://old/mcp"\nmodel = "o3"\n`);
      assert.equal(codexStatus(URL1), 'stale');
      register.disconnectClient('codex', H);
      assert.equal(fs.readFileSync(cfg, 'utf8'), 'model = "o3"\n');
      assert.equal(codexStatus(URL1), 'not_connected');
    });
    await t('5 register', 'Codex：CRLF 文件保留 CRLF 风格（connect 追加段、disconnect 删除段）', () => {
      fs.writeFileSync(cfg, '[mcp_servers.mem0]\r\nurl = "http://old/mcp"\r\n\r\n[profiles.fast]\r\nmodel = "mini"\r\n');
      assert.equal(register.connectClient('codex', URL1, H), 'connected');
      const s = fs.readFileSync(cfg, 'utf8');
      assert.ok(s.includes(`[mcp_servers.mem0]\r\nurl = "${URL1}"\r\n`), '追加段没用 CRLF：\n' + JSON.stringify(s));
      assert.equal(s.replace(/\r\n/g, '').includes('\n'), false, '混入了裸 LF：\n' + JSON.stringify(s));
      register.disconnectClient('codex', H);
      const d = fs.readFileSync(cfg, 'utf8');
      assert.equal(d, '[profiles.fast]\r\nmodel = "mini"\r\n');
    });
    await t('5 register', 'Codex：内联表 [mcp_servers] mem0 = { url = "..." } 也能识别地址', () => {
      fs.writeFileSync(cfg, `[mcp_servers]\nmem0 = { url = "${URL1}", args = [] }\n`);
      assert.equal(codexStatus(URL1), 'connected');
      assert.equal(codexStatus(URL2), 'stale');
    });
    await t('5 register', 'Codex：空文件/仅空白的 connect 不产生开头空行', () => {
      for (const init of ['', '\n', '\r\n']) {
        fs.writeFileSync(cfg, init);
        register.connectClient('codex', URL1, H);
        const s = fs.readFileSync(cfg, 'utf8');
        assert.ok(s.startsWith('[mcp_servers.mem0]'), `开头多了空行：${JSON.stringify(s)}`);
      }
    });
    await t('5 register', 'stripTomlTable：不匹配的表原样返回（含 CRLF 与无末尾换行）', () => {
      for (const s of ['a = 1', 'a = 1\r\n[b]\r\nc = 2\r\n', '']) {
        assert.equal(register.stripTomlTable(s, 'mcp_servers.mem0'), s);
      }
    });
    await t('5 register', '未知客户端抛错', () => { assert.throws(() => register.connectClient('cursor', URL1, H)); });
    await t('5 register', '真实 HOME 下没有新产生的 mem0 备份', () => {
      if (REAL_HOME === H) return;
      for (const f of [path.join(REAL_HOME, '.claude.json'), path.join(REAL_HOME, '.codex', 'config.toml')]) {
        const dir = path.dirname(f);
        if (!fs.existsSync(dir)) continue;
        const recent = fs.readdirSync(dir).filter((x) => x.startsWith(path.basename(f) + '.mem0-backup-') && Number(x.split('-').pop()) > Date.now() - 600_000);
        assert.equal(recent.length, 0);
      }
    });
  }

  // =====================================================================
  // 5.5 重启参数（免安装版 / AppImage 不能直接 relaunch 临时解压目录）
  // =====================================================================
  {
    const dm = require(path.join(ROOT, 'src/main/datamove'));
    await t('5.5 relaunch', 'portable：用 PORTABLE_EXECUTABLE_FILE，参数去掉 argv[0]', () => {
      const o = dm.relaunchOptions({ PORTABLE_EXECUTABLE_FILE: 'C:\\Users\\u\\mem0.exe' }, 'C:\\Temp\\2f3a\\mem0.exe', ['C:\\Temp\\2f3a\\mem0.exe', '--no-sandbox']);
      assert.deepEqual(o, { execPath: 'C:\\Users\\u\\mem0.exe', args: ['--no-sandbox'] });
    });
    await t('5.5 relaunch', 'AppImage：用 APPIMAGE，参数去掉 argv[0]', () => {
      const o = dm.relaunchOptions({ APPIMAGE: '/home/u/mem0.AppImage' }, '/tmp/.mount_mem0/mem0', ['/tmp/.mount_mem0/mem0', '--x']);
      assert.deepEqual(o, { execPath: '/home/u/mem0.AppImage', args: ['--x'] });
    });
    await t('5.5 relaunch', '两个变量都有时优先免安装版；参数为空也不崩', () => {
      assert.deepEqual(dm.relaunchOptions({ PORTABLE_EXECUTABLE_FILE: 'p.exe', APPIMAGE: 'a.AppImage' }, 'x', ['x']),
        { execPath: 'p.exe', args: [] });
      assert.deepEqual(dm.relaunchOptions({ APPIMAGE: 'a.AppImage' }, 'x', []), { execPath: 'a.AppImage', args: [] });
      assert.deepEqual(dm.relaunchOptions({ APPIMAGE: 'a.AppImage' }, 'x'), { execPath: 'a.AppImage', args: [] });
    });
    await t('5.5 relaunch', '普通安装 / 开发运行：返回 undefined（照旧 app.relaunch()）', () => {
      assert.equal(dm.relaunchOptions({}, '/opt/mem0/mem0', ['/opt/mem0/mem0']), undefined);
      assert.equal(dm.relaunchOptions(undefined, '/opt/mem0/mem0', []), undefined);
      assert.equal(dm.relaunchOptions({ PORTABLE_EXECUTABLE_FILE: '' }, 'x', ['x']), undefined);
    });
    await t('5.5 relaunch', '--hidden 重启剥离该参数；免安装 / AppImage 仍用外层可执行文件', () => {
      assert.deepEqual(dm.relaunchOptions({}, 'C:\\Apps\\mem0.exe', ['C:\\Apps\\mem0.exe', '--hidden']),
        { execPath: 'C:\\Apps\\mem0.exe', args: [] });
      assert.deepEqual(dm.relaunchOptions({}, 'C:\\Apps\\mem0.exe', ['C:\\Apps\\mem0.exe', '--hidden', '--no-sandbox']),
        { execPath: 'C:\\Apps\\mem0.exe', args: ['--no-sandbox'] });
      assert.deepEqual(dm.relaunchOptions({ PORTABLE_EXECUTABLE_FILE: 'p.exe' }, 'C:\\Temp\\mem0.exe', ['C:\\Temp\\mem0.exe', '--hidden']),
        { execPath: 'p.exe', args: [] });
      assert.deepEqual(dm.relaunchOptions({ APPIMAGE: 'a.AppImage' }, '/tmp/mem0', ['/tmp/mem0', '--hidden']),
        { execPath: 'a.AppImage', args: [] });
      // 普通会话（无 --hidden、无便携变量）绝不返回重启参数
      assert.equal(dm.relaunchOptions({}, '/opt/mem0/mem0', ['/opt/mem0/mem0', '--no-sandbox']), undefined);
    });
    await t('5.5 relaunch', 'index.js 两处重启都走 relaunchOptions', () => {
      const main = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      assert.equal((main.match(/app\.relaunch\(\);/g) || []).length, 1, '只应剩 relaunchApp 里的兜底调用');
      assert.match(main, /function relaunchApp\(\)[^}]*datamove\.relaunchOptions\(process\.env, process\.execPath, process\.argv\)/);
      assert.equal((main.match(/relaunchApp\(\); quitApp\(\);/g) || []).length, 2);
    });
  }

  // =====================================================================
  // 5.55 Windows 开机静默自启动（AC1.1 纯逻辑 + 接线 + 卸载残留）
  // =====================================================================
  {
    const al = require(path.join(ROOT, 'src/main/autolaunch'));
    const { createAutoLaunch, hasHiddenFlag } = al;
    const REASON = '仅在 Windows 安装版中生效';
    /** 假 app：登录项状态 / 是否忽略写入（模拟系统回读不一致） */
    function fakeApp(opts = {}) {
      const a = { isPackaged: opts.packaged !== false, on: !!opts.on, calls: [] };
      a.getLoginItemSettings = (p) => {
        a.calls.push(['get', p]);
        return { openAtLogin: a.on, executableWillLaunchAtLogin: opts.willLaunch === false ? false : a.on };
      };
      a.setLoginItemSettings = (p) => { a.calls.push(['set', p]); if (!opts.ignoreSet) a.on = !!p.openAtLogin; };
      return a;
    }

    await t('5.55 autolaunch', 'supported：仅 win32 为 true，其余平台一律 false 且不碰系统登录项', () => {
      for (const p of ['darwin', 'linux']) {
        const a = fakeApp();
        const la = createAutoLaunch({ app: a, platform: p, env: {}, execPath: '/x/mem0' });
        assert.equal(la.supported, false);
        assert.deepEqual(la.get(), { supported: false, enabled: false });
        assert.equal(a.calls.length, 0, '非 Windows 不调用 getLoginItemSettings');
      }
      const a = fakeApp();
      const la = createAutoLaunch({ app: a, platform: 'win32', env: {}, execPath: 'C:\\Apps\\mem0.exe' });
      assert.equal(la.supported, true);
      assert.deepEqual(la.get(), { supported: true, enabled: false }, '默认关闭');
      assert.deepEqual(a.calls.pop()[1], { path: 'C:\\Apps\\mem0.exe', args: ['--hidden'] });
    });

    await t('5.55 autolaunch', '打包 Windows：读写参数完全同构，写后回读一致', () => {
      const a = fakeApp();
      const la = createAutoLaunch({ app: a, platform: 'win32', env: {}, execPath: 'C:\\Apps\\mem0.exe' });
      const r = la.set(true);
      assert.deepEqual(r, { supported: true, enabled: true, ok: true, reason: '' });
      const set = a.calls.find((c) => c[0] === 'set')[1];
      assert.deepEqual(set, { openAtLogin: true, path: 'C:\\Apps\\mem0.exe', args: ['--hidden'] });
      // 查询与写入的 path / args 必须完全同构（set 额外带 openAtLogin）
      for (const c of a.calls.filter((x) => x[0] === 'get')) {
        assert.deepEqual(c[1], { path: 'C:\\Apps\\mem0.exe', args: ['--hidden'] }, '读写必须同构');
      }
      assert.deepEqual(la.get(), { supported: true, enabled: true });
      const off = la.set(false);
      assert.deepEqual(off, { supported: true, enabled: false, ok: true, reason: '' });
    });

    await t('5.55 autolaunch', '未打包 / 便携版 / 非 Windows：开启不写注册表，返回原因并回弹', () => {
      for (const [opts, env] of [
        [{ packaged: false }, {}],
        [{}, { PORTABLE_EXECUTABLE_FILE: 'C:\\portable\\mem0.exe' }],
      ]) {
        const a = fakeApp(opts);
        const la = createAutoLaunch({ app: a, platform: 'win32', env, execPath: 'C:\\Apps\\mem0.exe' });
        const r = la.set(true);
        assert.deepEqual(r, { supported: true, enabled: false, ok: false, reason: REASON });
        assert.equal(a.calls.length, 0, '不可安装环境不写注册表');
      }
      const a = fakeApp();
      const la = createAutoLaunch({ app: a, platform: 'darwin', env: {}, execPath: '/x/mem0' });
      assert.deepEqual(la.set(true), { supported: false, enabled: false, ok: false, reason: REASON });
      // 关闭在不可安装环境本就是既成事实
      assert.deepEqual(la.set(false), { supported: false, enabled: false, ok: true, reason: '' });
    });

    await t('5.55 autolaunch', '回读校验：写入后读不到 / executableWillLaunchAtLogin=false 都判关闭', () => {
      const a = fakeApp({ ignoreSet: true });
      const la = createAutoLaunch({ app: a, platform: 'win32', env: {}, execPath: 'C:\\Apps\\mem0.exe' });
      const r = la.set(true);
      assert.equal(r.ok, false);
      assert.equal(r.enabled, false);
      assert.ok(r.reason && r.reason.length > 0, '回读不一致要给原因');
      const b = fakeApp({ willLaunch: false });
      const lb = createAutoLaunch({ app: b, platform: 'win32', env: {}, execPath: 'C:\\Apps\\mem0.exe' });
      assert.equal(lb.get().enabled, false, 'openAtLogin=true 但 executableWillLaunchAtLogin=false 视为关闭');
    });

    await t('5.55 autolaunch', 'hasHiddenFlag：只认启动参数里的 --hidden', () => {
      assert.equal(hasHiddenFlag(['C:\\a.exe', '--hidden']), true);
      assert.equal(hasHiddenFlag(['/a', '--no-sandbox', '--hidden']), true);
      assert.equal(hasHiddenFlag(['C:\\a.exe']), false);
      assert.equal(hasHiddenFlag(['--hidden-x']), false);
      assert.equal(hasHiddenFlag(undefined), false);
      assert.equal(hasHiddenFlag('--hidden'), false);
      assert.equal(hasHiddenFlag([]), false);
    });

    await t('5.55 autolaunch', 'index.js 接线：--hidden 不建窗口、second-instance 静默返回、activate 前置主窗口', () => {
      const main = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      assert.match(main, /const \{ createAutoLaunch, hasHiddenFlag \} = require\('\.\/autolaunch'\)/);
      assert.match(main, /const autoLaunch = createAutoLaunch\(\{ app \}\)/);
      assert.match(main, /const hiddenStart = hasHiddenFlag\(process\.argv\);\s*if \(!hiddenStart\) \{ createWindow\(\);/);
      assert.match(main, /if \(hiddenStart\) \{[\s\S]*?bootLog\('hidden start: services without window'\);\s*afterLoad\(\);/);
      assert.match(main, /app\.on\('second-instance', \(_ev, argv\) => \{ if \(hasHiddenFlag\(argv\)\) return; if \(popover\) popover\.hide\(\); openMain\(\); \}\)/);
      assert.match(main, /app\.on\('activate', \(\) => \{ if \(popover\) popover\.hide\(\); openMain\(\); \}\)/);
      assert.match(main, /ipcMain\.handle\('getAutoLaunch', guard\(\(\) => autoLaunch\.get\(\)\)\)/);
      assert.match(main, /ipcMain\.handle\('setAutoLaunch', guard\(\(enabled\) => autoLaunch\.set\(enabled\)\)\)/);
      assert.match(main, /autoLaunch: autoLaunch\.get\(\)/);
    });

    await t('5.55 autolaunch', 'preload / preview 同步暴露自启动读取与切换', () => {
      const pre = fs.readFileSync(path.join(ROOT, 'src/preload/index.js'), 'utf8');
      assert.match(pre, /getAutoLaunch: call\('getAutoLaunch'\)/);
      assert.match(pre, /setAutoLaunch: call\('setAutoLaunch'\)/);
      const preview = fs.readFileSync(path.join(ROOT, 'scripts/preview.js'), 'utf8');
      assert.match(preview, /createAutoLaunch/);
      assert.match(preview, /getLoginItemSettings/);
      assert.match(preview, /setLoginItemSettings/);
      assert.match(preview, /isPackaged: true/);
      assert.match(preview, /autoLaunch: autoLaunch\.get\(\)/);
    });

    await t('5.55 autolaunch', 'installer.nsh：保留 customInit，新增 customUnInstall 删除两个 Run 键', () => {
      const s = fs.readFileSync(path.join(ROOT, 'build/installer.nsh'), 'utf8');
      assert.match(s, /!macro customInit/);
      assert.match(s, /nsExec::Exec `taskkill \/F \/IM mem0\.exe \/T`/);
      assert.match(s, /!macro customUnInstall/);
      assert.match(s, /DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "electron\.app\.mem0"/);
      assert.match(s, /DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "dev\.mem0\.desktop"/);
      assert.match(s, /!macroend/);
    });
  }


  // =====================================================================
  // 5.6 macOS 适配（平台判断 / 菜单 / 退出确认 / 托盘位置）
  // =====================================================================
  {
    const plat = require(path.join(ROOT, 'src/main/platform'));
    const tw = require(path.join(ROOT, 'src/main/tray-window'));
    await t('5.6 mac', '平台纯函数：isMac / 菜单 / Dock / 托盘图标路径', () => {
      assert.equal(plat.isMac('darwin'), true);
      assert.equal(plat.isMac('win32'), false);
      assert.equal(plat.isMac('linux'), false);
      assert.equal(plat.needsAppMenu('darwin'), true);
      assert.equal(plat.needsAppMenu('win32'), false);
      assert.equal(plat.shouldHideDock('darwin'), true);
      assert.equal(plat.shouldHideDock('win32'), false);
      assert.equal(plat.shouldShowDock('darwin'), true);
      assert.equal(plat.shouldShowDock('win32'), false);
      assert.equal(plat.trayIconPath({ dirname: '/a/main', rendererDir: '/a/renderer', platform: 'darwin' }), path.join('/a/main', 'assets', 'trayTemplate.png'));
      for (const p of ['win32', 'linux']) {
        assert.equal(plat.trayIconPath({ dirname: '/a/main', rendererDir: '/a/renderer', platform: p }), path.join('/a/renderer', 'tray.png'));
      }
    });
    await t('5.6 mac', '应用菜单：中文 mem0 / 编辑 / 窗口，退出 ⌘Q、关闭窗口 ⌘W', () => {
      const [mem, edit, winMenu] = plat.appMenuTemplate({ appName: 'mem0' });
      assert.equal(mem.label, 'mem0');
      assert.deepEqual(mem.submenu.map((i) => i.label || i.type), ['关于 mem0', 'separator', '隐藏 mem0', '隐藏其他', '全部显示', 'separator', '退出 mem0']);
      assert.equal(mem.submenu[mem.submenu.length - 1].accelerator, 'CmdOrCtrl+Q');
      assert.equal(mem.submenu.find((i) => i.label === '隐藏其他').role, 'hideOthers');
      assert.deepEqual(edit.submenu.map((i) => i.label || i.type), ['撤销', '重做', 'separator', '剪切', '复制', '粘贴', '全选']);
      assert.deepEqual(winMenu.submenu.map((i) => i.label), ['最小化', '关闭窗口']);
      assert.equal(winMenu.submenu[1].accelerator, 'CmdOrCtrl+W');
      assert.equal(winMenu.submenu[1].role, 'close');
    });
    await t('5.6 mac', 'shouldConfirmQuit：仅 macOS 用户主动退出确认；系统关机/注销不弹', () => {
      assert.equal(plat.shouldConfirmQuit({ platform: 'darwin' }), true);
      assert.equal(plat.shouldConfirmQuit({ platform: 'darwin', shutdown: true }), false);
      assert.equal(plat.shouldConfirmQuit({ platform: 'win32' }), false);
      assert.equal(plat.shouldConfirmQuit({ platform: 'linux' }), false);
      assert.equal(plat.shouldConfirmQuit(), process.platform === 'darwin');
    });
    await t('5.6 mac', 'computePosition：macOS 菜单栏在顶部，向下弹出且不越界', () => {
      const W = tw.PANEL_WIDTH + tw.INSET * 2;
      const wa = { x: 0, y: 25, width: 1920, height: 1055 }; // 顶部菜单栏 25px
      const b = tw.computePosition({ trayBounds: { x: 1500, y: 0, width: 22, height: 24 }, workArea: wa, width: W, height: 400 });
      assert.equal(b.edge, 'top');
      assert.equal(b.y, 25, '贴着菜单栏下沿向下弹出');
      assert.ok(b.x >= wa.x && b.x + b.width <= wa.x + wa.width);
      // 副屏（workArea 从 0 开始，无菜单栏）：仍在图标下方弹出且不越界
      const sub = tw.computePosition({ trayBounds: { x: 1500, y: 0, width: 22, height: 24 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, width: W, height: 400 });
      assert.equal(sub.y, 24); // 图标下沿向下弹出
      assert.ok(sub.y + sub.height <= 1080);
      // Windows 行为不变：任务栏在下 → 贴底
      const win = tw.computePosition({ trayBounds: { x: 1700, y: 1048, width: 24, height: 24 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, width: W, height: 400 });
      assert.equal(win.edge, 'bottom'); assert.equal(win.y + win.height, 1040);
    });
    await t('5.6 mac', '托盘模板图：16x16 / @2x 32x32 且被打包（src/**/*）', () => {
      const png = (f) => {
        const b = fs.readFileSync(f);
        assert.equal(b.toString('ascii', 1, 4), 'PNG', f);
        return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
      };
      assert.deepEqual(png(path.join(ROOT, 'src/main/assets/trayTemplate.png')), { w: 16, h: 16 });
      assert.deepEqual(png(path.join(ROOT, 'src/main/assets/trayTemplate@2x.png')), { w: 32, h: 32 });
      const pkg = require(path.join(ROOT, 'package.json'));
      assert.equal(pkg.scripts['dist:mac'], 'electron-builder --mac zip --arm64');
      assert.deepEqual(pkg.build.mac.target, [{ target: 'zip', arch: ['arm64'] }]);
      assert.equal(pkg.build.mac.icon, 'build/icon.png');
      assert.equal(pkg.build.mac.identity, null);
      assert.ok(pkg.build.files.includes('src/**/*'), 'src/**/* 覆盖 src/main/assets');
    });
    await t('5.6 mac', 'index.js 接线：模板图 / 菜单 / Dock / 系统关机豁免；Windows 不设菜单', () => {
      const main = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      assert.match(main, /setTemplateImage\(true\)/);
      assert.match(main, /platform\.trayIconPath\(\{ dirname: __dirname, rendererDir: RENDERER \}\)/);
      assert.match(main, /Menu\.setApplicationMenu\(Menu\.buildFromTemplate\(platform\.appMenuTemplate/);
      assert.match(main, /w\.removeMenu\(\)/);
      assert.match(main, /app\.dock\.hide\(\)/);
      assert.match(main, /app\.dock\.show\(\)/);
      assert.match(main, /powerMonitor\.on\('shutdown'/);
      assert.match(main, /退出后将停止后台备份和 MCP 服务，确定退出？/);
      assert.match(main, /buttons: \['退出', '取消'\]/);
    });
    await t('5.6 mac', '托盘小窗：darwin 全工作区可见（含全屏），win32 不变', () => {
      const calls = [];
      class Win {
        constructor(opts) { this.opts = opts; this.webContents = { setWindowOpenHandler() {}, on() {}, once() {} }; }
        removeMenu() {}
        setVisibleOnAllWorkspaces(...a) { calls.push(['workspaces', ...a]); }
        setAlwaysOnTop(...a) { calls.push(['aot', ...a]); }
        loadFile() {}
        on() {}
        isDestroyed() { return false; }
      }
      const electron = {
        ipcMain: { on() {}, removeListener() {} }, BrowserWindow: Win,
        shell: { openExternal() {} }, screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
      };
      const pop = new tw.TrayPopover({ electron, tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) }, preload: '/p.js', htmlPath: '/t.html', platform: 'darwin' });
      pop.ensureWindow(); // 构造时不建窗口，按需创建后再验证平台相关调用
      assert.deepEqual(calls.find((c) => c[0] === 'workspaces'), ['workspaces', true, { visibleOnFullScreen: true }]);
      assert.deepEqual(calls.find((c) => c[0] === 'aot'), ['aot', true, 'pop-up-menu']);
      assert.equal(pop.bounds().y, 16); // workArea 从 0 开始：贴着托盘图标下沿向下弹出
      calls.length = 0;
      const pop2 = new tw.TrayPopover({ electron, tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) }, preload: '/p.js', htmlPath: '/t.html', platform: 'win32' });
      pop2.ensureWindow();
      assert.equal(calls.some((c) => c[0] === 'workspaces'), false, 'Windows 不调用 setVisibleOnAllWorkspaces');
      assert.equal(pop2.win.opts.thickFrame, false);
    });
  }

  // =====================================================================
  // 6. 窗口生命周期纯函数（关闭即销毁 / 托盘小窗闲置销毁）
  // =====================================================================
  {
    const tw = require(path.join(ROOT, 'src/main/tray-window'));
    await t('6 window', 'shouldDestroyIdle：收起满 60 秒才销毁；未收起 / 提前 / 时钟回拨都不销毁', () => {
      assert.equal(tw.IDLE_DESTROY_MS, 60_000);
      const t0 = 1_700_000_000_000;
      assert.equal(tw.shouldDestroyIdle(t0, t0 + tw.IDLE_DESTROY_MS - 1), false);
      assert.equal(tw.shouldDestroyIdle(t0, t0 + tw.IDLE_DESTROY_MS), true);
      assert.equal(tw.shouldDestroyIdle(0, t0), false);
      assert.equal(tw.shouldDestroyIdle(t0, t0 - 1), false);
      assert.equal(tw.shouldDestroyIdle(NaN, t0), false);
    });
    await t('6 window', 'popoverOptions：主窗口/托盘小窗都关闭 spellcheck，安全配置一致', () => {
      const pop = tw.popoverOptions({ preload: '/p.js' }).webPreferences;
      assert.equal(pop.spellcheck, false);
      const main = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      assert.match(main, /webPreferences:\s*\{[^}]*spellcheck:\s*false/);
      assert.match(main, /backgroundColor:\s*nativeTheme\.shouldUseDarkColors \? '#262624' : '#FAF9F5'/);
      assert.match(main, /w\.once\('ready-to-show'/);
      assert.match(main, /w\.on\('closed',\s*\(\)\s*=>\s*\{[^}]*win = null/);
    });
    await t('6 window', 'shouldIgnoreClick 保持原语义（blur→click 300ms 守卫）', () => {
      assert.equal(tw.shouldIgnoreClick(1000, 1000), true);
      assert.equal(tw.shouldIgnoreClick(1000, 1300), false);
      assert.equal(tw.shouldIgnoreClick(0, 1000), false);
    });
    await t('6 window', 'TrayPopover 构造时不建窗口；show 按需创建，窗口不存在时方法安全', async () => {
      const { EventEmitter } = require('node:events');
      const created = [];
      class Win extends EventEmitter {
        constructor(opts) { super(); this.opts = opts; this.visible = false; this.destroyed = false; this.webContents = new EventEmitter(); this.webContents.send = () => {}; this.webContents.setWindowOpenHandler = () => {}; created.push(this); }
        loadFile() {} removeMenu() {} show() { this.visible = true; } hide() { this.visible = false; } focus() {}
        isVisible() { return this.visible; } isDestroyed() { return this.destroyed; } destroy() { this.destroyed = true; }
        setBounds() {} getSize() { return [356, 456]; } setSize() {} setOpacity() {}
        setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {}
      }
      const listeners = [];
      const electron = {
        ipcMain: { on: (ch, fn) => listeners.push([ch, fn]), removeListener: (ch, fn) => { const i = listeners.findIndex((x) => x[0] === ch && x[1] === fn); if (i >= 0) listeners.splice(i, 1); } },
        BrowserWindow: Win, shell: { openExternal() {} },
        screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
      };
      const pop = new tw.TrayPopover({ electron, tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) }, preload: '/p.js', htmlPath: '/t.html' });
      assert.equal(created.length, 0, '构造时不创建 BrowserWindow');
      assert.equal(pop.alive, false);
      assert.equal(listeners.filter((x) => x[0] === 'tray-ready').length, 1, 'IPC 监听只注册一次');
      assert.equal(pop.isVisible(), false);
      assert.doesNotThrow(() => pop.hide());
      assert.doesNotThrow(() => pop.destroy());
      assert.equal(created.length, 0);
      // 新的实例：show 才创建，且只创建一次
      const pop2 = new tw.TrayPopover({ electron, tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) }, preload: '/p.js', htmlPath: '/t.html' });
      const p = pop2.show();
      assert.equal(created.length, 1, 'show 时创建窗口');
      await p; // 握手超时兜底（renderer 不回 ready）后结束
      assert.equal(pop2.alive, true);
      pop2.destroy();
      assert.equal(listeners.length, 0, 'destroy() 移除监听');
    });
  }

  // =====================================================================
  // 6. TrayStats 退路 Map（不依赖真实库）
  // =====================================================================
  {
    const { TrayStats, MAX_MEM_ENTRIES } = require(path.join(ROOT, 'src/main/stats'));
    const brokenStore = { db: { exec: () => { throw new Error('readonly'); } } };
    await t('6 stats', '退路 Map：上限 1000，超出删最旧；跨天删旧日期项', () => {
      let now = new Date(2026, 10, 11, 15, 0, 0).getTime();
      const s = new TrayStats(brokenStore, { now: () => now });
      assert.equal(s.persist, false);
      for (let i = 0; i < MAX_MEM_ENTRIES + 5; i++) { now += 1000; s.recordIngest({ conversationId: `c${i}`, source: 'x', added: 1 }); }
      assert.equal(s.mem.size, MAX_MEM_ENTRIES);
      assert.equal(s.mem.has('c0'), false, '最旧的被删');
      assert.equal(s.mem.has(`c${MAX_MEM_ENTRIES + 4}`), true);
      now += 24 * 3600_000;
      s.recordIngest({ conversationId: 'next', source: 'x', added: 1 });
      assert.deepEqual([...s.mem.keys()], ['next'], '跨天后只剩今天的项');
    });
    await t('6 stats', '退路 Map：写库成功后删除对应内存项', () => {
      const { Store: S } = require(path.join(ROOT, 'src/main/db'));
      const d = fs.mkdtempSync(path.join(T, 'stats-mem-'));
      const real = S.open(d);
      const conv = real.upsertConversation({
        source: 'claude-code', ingestMethod: 'local', externalId: 'm1', title: 'm',
        messages: [{ role: 'user', content: 'hi', createdAt: Date.now() }],
      });
      let fail = true;
      const wrapper = { db: { exec: (...a) => real.db.exec(...a), prepare: (...a) => { if (fail) throw new Error('readonly'); return real.db.prepare(...a); } } };
      const s = new TrayStats(wrapper);
      s.recordIngest({ conversationId: conv.id, source: 'claude-code', added: 2 });
      assert.equal(s.mem.has(conv.id), true, '写库失败时落到内存');
      fail = false;
      s.recordIngest({ conversationId: conv.id, source: 'claude-code', added: 1 });
      assert.equal(s.mem.has(conv.id), false, '写库成功后清掉内存项');
      assert.equal(s.addedToday(conv.id), 1);
      real.close();
    });
  }

  // =====================================================================
  // 6. 字体缺字检查（MiSans 子集 vs 界面用到的中文/全角标点）
  // =====================================================================
  {
    const cov = require(path.join(ROOT, 'scripts/check-font-coverage'));
    const css = fs.readFileSync(path.join(ROOT, 'src/renderer/fonts/fonts.css'), 'utf8');
    await t('6 font', 'parseUnicodeRange：单码点/区间/大小写/非法项', () => {
      assert.deepEqual(cov.parseUnicodeRange('U+3001-3002,U+FF1F'), [[0x3001, 0x3002], [0xff1f, 0xff1f]]);
      assert.deepEqual(cov.parseUnicodeRange(' u+4e00 '), [[0x4e00, 0x4e00]]);
      assert.deepEqual(cov.parseUnicodeRange('U+FF00-FFEF'), [[0xff00, 0xffef]]);
      assert.deepEqual(cov.parseUnicodeRange('U+3000,U+zz,U+4e00-'), [[0x3000, 0x3000]]);
      assert.deepEqual(cov.parseUnicodeRange(''), []);
    });
    await t('6 font', 'mergeRanges：重叠与相邻区间合并，端点判断正确', () => {
      const m = cov.mergeRanges([[0x3002, 0x3003], [0x3000, 0x3001], [0x3005, 0x3005]]);
      assert.deepEqual(m, [[0x3000, 0x3003], [0x3005, 0x3005]]);
      assert.equal(cov.isCovered(m, 0x3000), true);
      assert.equal(cov.isCovered(m, 0x3003), true);
      assert.equal(cov.isCovered(m, 0x3004), false);
      assert.equal(cov.isCovered([], 0x3000), false);
    });
    await t('6 font', 'misansRanges：只取 MiSans，忽略其它字体族与无 range 的 face', () => {
      const sample = [
        "@font-face { font-family: 'MiSans'; unicode-range: U+3001; }",
        "@font-face { font-family: 'DM Sans'; unicode-range: U+4e00; }",
        "@font-face { font-family: 'MiSans'; unicode-range: U+FF1F; }",
        "@font-face { font-family: 'MiSans'; src: url('x.woff2'); }",
      ].join('\n');
      assert.deepEqual(cov.misansRanges(sample), [[0x3001, 0x3001], [0xff1f, 0xff1f]]);
      // 真实 fonts.css 至少含 MiSans 的多个分片
      assert.ok(cov.misansRanges(css).length > 10);
    });
    await t('6 font', 'collectChars：只收集 3000-303F / FF00-FFEF / 4E00-9FFF', () => {
      const dir = fs.mkdtempSync(path.join(T, 'font-'));
      fs.mkdirSync(path.join(dir, 'sub'));
      fs.writeFileSync(path.join(dir, 'a.html'), '<p>中文？</p>abc');
      fs.writeFileSync(path.join(dir, 'sub/b.js'), "'，'; 'é'; '　'");
      const used = cov.collectChars(dir);
      assert.deepEqual([...used.keys()].sort((a, b) => a - b), [0x3000, 0x4e2d, 0x6587, 0xff0c, 0xff1f]);
      assert.deepEqual([...used.get(0x4e2d)], ['a.html']);
      assert.deepEqual([...used.get(0xff0c)], ['sub/b.js']);
    });
    await t('6 font', 'checkFontCoverage：缺字会出现在 missing 里，并带上所在文件', () => {
      const dir = fs.mkdtempSync(path.join(T, 'font2-'));
      fs.mkdirSync(path.join(dir, 'fonts'));
      fs.writeFileSync(path.join(dir, 'index.html'), '中文？');
      fs.writeFileSync(path.join(dir, 'fonts/fonts.css'),
        "@font-face { font-family: 'MiSans'; unicode-range: U+4E2D,U+6587; }");
      const r = cov.checkFontCoverage({ rendererDir: dir });
      assert.equal(r.used, 3);
      assert.equal(r.covered, 2);
      assert.deepEqual(r.missing.map((m) => m.char), ['？']);
      assert.deepEqual(r.missing[0].files, ['index.html']);
    });
    await t('6 font', 'checkFontCoverage：完整覆盖时 missing 为空', () => {
      const dir = fs.mkdtempSync(path.join(T, 'font3-'));
      fs.mkdirSync(path.join(dir, 'fonts'));
      fs.writeFileSync(path.join(dir, 'index.html'), '中文？');
      fs.writeFileSync(path.join(dir, 'fonts/fonts.css'),
        "@font-face { font-family: 'MiSans'; unicode-range: U+4E00-9FFF,U+FF00-FFEF; }");
      const r = cov.checkFontCoverage({ rendererDir: dir });
      assert.deepEqual(r.missing, []);
    });
    await t('6 font', '真实字体表能被解析出足够多的 MiSans 覆盖区间', () => {
      const merged = cov.misansRanges(css);
      assert.ok(merged.length > 100, `MiSans 合并区间过少：${merged.length}`);
      assert.ok(cov.isCovered(merged, 0x4e2d), '应覆盖常见汉字「中」');
    });
    await t('6 font', 'style.css 的 --font-ui / --font-mono 在 MiSans 之后有系统中文字体兜底', () => {
      const style = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf8');
      for (const name of ['--font-ui', '--font-mono']) {
        const decl = new RegExp(`${name}:([^;]+);`).exec(style);
        assert.ok(decl, `缺少 ${name}`);
        const stack = decl[1].split(',').map((s) => s.trim().replace(/^["']|["']$/g, ''));
        const mi = stack.indexOf('MiSans');
        assert.ok(mi >= 0, `${name} 应包含 MiSans`);
        const tail = stack.slice(mi + 1);
        for (const f of ['PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei']) {
          assert.ok(tail.includes(f), `${name} 的 MiSans 之后应包含 ${f}`);
        }
      }
    });
  }

  // =====================================================================
  // 6. 退出清理（不依赖 Electron 的纯函数）
  // =====================================================================
  {
    const quit = require(path.join(ROOT, 'src/main/quit'));
    await t('6 quit', 'cleanupForQuit：各项清理都执行，结束后 exit(0)', async () => {
      const done = [];
      let exitCode = null;
      await quit.cleanupForQuit({
        tasks: [() => done.push('ingest'), async () => { await sleep(5); done.push('mcp'); }, () => done.push('store')],
        exit: (c) => { exitCode = c; },
      });
      assert.deepEqual(done.sort(), ['ingest', 'mcp', 'store']);
      assert.equal(exitCode, 0);
    });
    await t('6 quit', 'cleanupForQuit：单项抛错/非函数不阻塞，仍 exit(0)', async () => {
      let exitCode = null;
      const done = [];
      await quit.cleanupForQuit({
        tasks: [() => { throw new Error('boom'); }, null, async () => { throw new Error('async boom'); }, () => done.push('ok')],
        exit: (c) => { exitCode = c; },
      });
      assert.deepEqual(done, ['ok']);
      assert.equal(exitCode, 0);
    });
    await t('6 quit', 'cleanupForQuit：清理超时也会 exit(0)（不等卡住的清理）', async () => {
      const t0 = Date.now();
      let exitCode = null;
      await quit.cleanupForQuit({
        tasks: [() => new Promise(() => {})], // 永不结束
        timeoutMs: 30,
        exit: (c) => { exitCode = c; },
      });
      assert.equal(exitCode, 0);
      assert.ok(Date.now() - t0 < 2000, '不应一直等下去');
    });
    await t('6 quit', '默认超时为 3 秒；index.js 退出分支：preventDefault + 防重入 + app.exit', () => {
      assert.equal(quit.QUIT_CLEANUP_TIMEOUT_MS, 3000);
      const main = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      assert.match(main, /const \{ cleanupForQuit \} = require\('\.\/quit'\)/);
      assert.match(main, /if \(!quitCleanupStarted\) \{\s*quitCleanupStarted = true;\s*e\.preventDefault\(\);\s*runQuitCleanup\(\);/);
      assert.match(main, /runQuitCleanup = \(\) => cleanupForQuit\(\{[\s\S]*?exit: \(code\) => app\.exit\(code\)/);
      assert.match(main, /stopAndWait\(\)/);
      assert.match(main, /mcp\?\.close\(\)/);
      assert.match(main, /bridge\?\.close\(\)/);
      assert.match(main, /store\.close\(\)/);
    });
  }

  // =====================================================================
  // T9b-1. 踩坑库纯函数：标签枚举 / 归一化 / 打分 / 截断
  // =====================================================================
  {
    const {
      PITFALL_PRIMARY_TAGS, PITFALL_TAG_ALIASES,
      normalizeTagKey, normalizePrimaryTag, primaryTagOf, normalizeCardTags,
      titleKeywords, scoreCandidate, clipBody,
    } = require(path.join(ROOT, 'src/main/pitfall'));

    await t('T9b-1 枚举', '主标签枚举固定 15 项且顺序稳定；别名表是对象', () => {
      assert.deepEqual(PITFALL_PRIMARY_TAGS, [
        'Electron', 'Node.js', 'SQLite', 'Git', 'GitHub/CI', 'Windows', 'macOS/Linux',
        'Chrome 扩展', '前端/CSS', '构建打包', '网络/代理', 'Python', 'AI/Prompt',
        '性能与测试', '其他',
      ]);
      assert.equal(PITFALL_PRIMARY_TAGS.length, 15);
      assert.equal(typeof PITFALL_TAG_ALIASES, 'object');
      assert.ok(!Array.isArray(PITFALL_TAG_ALIASES));
    });

    await t('T9b-1 归一化', 'normalizeTagKey：trim / 小写 / 去空白与 . - _ /', () => {
      assert.equal(normalizeTagKey('  Node.js  '), 'nodejs');
      assert.equal(normalizeTagKey('NODE-JS'), 'nodejs');
      assert.equal(normalizeTagKey('GitHub / Actions'), 'githubactions');
      assert.equal(normalizeTagKey('我的 项目_名.A'), '我的项目名a');
      assert.equal(normalizeTagKey('网络\u3000代理'), '网络代理');
      assert.equal(normalizeTagKey(null), '');
      assert.equal(normalizeTagKey(undefined), '');
    });

    await t('T9b-1 主标签', 'normalizePrimaryTag：枚举 / 全部指定别名 / 未知返回 null', () => {
      const cases = {
        'Node.js': 'Node.js', nodejs: 'Node.js', node: 'Node.js', npm: 'Node.js',
        sqlite3: 'SQLite', 'node:sqlite': 'SQLite',
        github: 'GitHub/CI', actions: 'GitHub/CI', ci: 'GitHub/CI', 'github actions': 'GitHub/CI',
        'chrome扩展': 'Chrome 扩展', 'chrome extension': 'Chrome 扩展', 浏览器扩展: 'Chrome 扩展',
        浏览器插件: 'Chrome 扩展', 扩展: 'Chrome 扩展',
        css: '前端/CSS', html: '前端/CSS', 前端: '前端/CSS', react: '前端/CSS', vue: '前端/CSS',
        打包: '构建打包', 'electron-builder': '构建打包', build: '构建打包', 安装包: '构建打包',
        网络: '网络/代理', 代理: '网络/代理', proxy: '网络/代理', vpn: '网络/代理',
        mac: 'macOS/Linux', macos: 'macOS/Linux', linux: 'macOS/Linux',
        win: 'Windows', windows11: 'Windows', powershell: 'Windows',
        prompt: 'AI/Prompt', llm: 'AI/Prompt', ai: 'AI/Prompt', 模型: 'AI/Prompt',
        性能: '性能与测试', 测试: '性能与测试', test: '性能与测试',
        git: 'Git', python: 'Python', pip: 'Python', electron: 'Electron',
        '  WINDOWS  ': 'Windows',
        ' 未知标签 ': null,
        '': null,
        null: null,
      };
      for (const [input, expected] of Object.entries(cases)) {
        assert.equal(normalizePrimaryTag(input), expected, `别名归一化失败：${String(input)}`);
      }
    });

    await t('T9b-1 主标签', 'primaryTagOf：tags[0] 失败依次试 tags[1..]，全失败→其他', () => {
      assert.equal(primaryTagOf({ tags: ['Windows'] }), 'Windows');
      assert.equal(primaryTagOf({ tags: ['unknown', 'npm'] }), 'Node.js');
      assert.equal(primaryTagOf({ tags: ['unknown', 'also-unknown', 'SQLite'] }), 'SQLite');
      assert.equal(primaryTagOf({ tags: ['unknown'] }), '其他');
      assert.equal(primaryTagOf({ tags: [] }), '其他');
      assert.equal(primaryTagOf({ tags: 'not-array' }), '其他');
      assert.equal(primaryTagOf(null), '其他');
    });

    await t('T9b-1 卡片标签', 'normalizeCardTags：主标签第 0 位、去重、去项目名、最多 3 个', () => {
      assert.deepEqual(
        normalizeCardTags(['unknown', 'NodeJS', 'node.js', '  npm ', 'Windows', 'extra'], { projectNames: [] }),
        ['Node.js', 'unknown', 'Windows'],
        '主标签非首位时仍提升到 0；按 key 去重；同一主标签的别名不再作补充；最多 3 个'
      );
      assert.deepEqual(
        normalizeCardTags(['Windows', '我的项目', 'SQLite'], { projectNames: ['我的 项目'] }),
        ['Windows', 'SQLite'],
        '项目名按 normalizeTagKey 比较后必须去掉'
      );
      assert.deepEqual(
        normalizeCardTags(['我的项目', 'SQLite'], { projectNames: ['我的项目'] }),
        ['SQLite'],
        '首个标签是项目名时，主标签顺延到下一个合法值'
      );
      assert.deepEqual(normalizeCardTags(['未知'], { projectNames: [] }), ['其他', '未知'], '没有合法主标签时兜底为「其他」，自由标签保留为补充');
      assert.deepEqual(normalizeCardTags([], {}), ['其他']);
      assert.deepEqual(normalizeCardTags(null), ['其他']);
      // 补充标签里的重复枚举值不再重复出现
      assert.deepEqual(normalizeCardTags(['Electron', 'electron', 'Electron'], {}), ['Electron']);
    });

    await t('T9b-1 打分', 'titleKeywords：英文≥3字母、中文 2 字滑窗、去虚词；scoreCandidate 权重 3/2', () => {
      const kw = titleKeywords('Electron 打包后白屏怎么排查 npm 报错');
      assert.ok(kw.includes('electron'));
      assert.ok(kw.includes('打包'));
      assert.ok(kw.includes('白屏'));
      assert.ok(kw.includes('npm'));
      assert.ok(!kw.includes('怎么'), '常见虚词应被过滤');
      assert.ok(!kw.includes('报错'), '泛化词应被过滤');
      assert.ok(!kw.includes('ab'), '少于 3 个字母的英文词不参与');

      // 1 个重叠标签 ×3 + 2 个关键词命中 ×2 = 7
      assert.equal(scoreCandidate(
        { title: 'Electron beta', tags: ['Electron'] },
        { title: 'Electron beta crash', body: '', tags: ['electron'] }
      ), 7);
      // 中文 2 字滑窗：打包 / 白屏 都命中旧卡标题与正文
      assert.equal(scoreCandidate(
        { title: '打包白屏', tags: [] },
        { title: '打包后白屏', body: '' }
      ), 4);
      // 2 个重叠标签 ×3 + 0 关键词 = 6
      assert.equal(scoreCandidate(
        { title: '完全不同的英文标题', tags: ['Node.js', 'Windows'] },
        { title: '无关内容', body: '', tags: ['nodejs', 'windows'] }
      ), 6);
      assert.equal(scoreCandidate({ title: '完全无关', tags: ['Git'] }, { title: '另一个问题', body: '内容' }), 0);
      assert.equal(scoreCandidate({ title: '', tags: [] }, { title: '', body: '' }), 0);
      // 只比较旧卡正文前 300 字：300 字之后才出现的关键词不算命中
      const old = { title: '无关标题', body: `${'x'.repeat(300)} Electron白屏` };
      assert.equal(scoreCandidate({ title: 'Electron 白屏', tags: [] }, old), 0);
    });

    await t('T9b-1 截断', 'clipBody：≤max 原样；超长头 700 + 省略符 + 尾 700 且保住结尾', () => {
      assert.equal(clipBody('short', 1500), 'short');
      const exact = 'a'.repeat(1500);
      assert.equal(clipBody(exact), exact, '正好等于 max 不截断');
      const body = `${'头'.repeat(1000)}${'尾'.repeat(1000)}`;
      const clipped = clipBody(body);
      assert.equal(clipped.length, 1403);
      assert.ok(clipped.startsWith('头'.repeat(700)));
      assert.ok(clipped.endsWith('尾'.repeat(700)));
      assert.ok(clipped.includes('\n…\n'));
      assert.equal(clipBody('', 10), '');
      assert.equal(clipBody(null), '');
      const custom = clipBody('z'.repeat(500), 100);
      assert.ok(custom.length <= 100, '自定义 max 不能超限');
      assert.ok(custom.includes('\n…\n'));
      assert.equal(clipBody('abcdef', 2), 'ab', 'max 小于省略符时直接截断');
      assert.equal(clipBody('abcdef', 0), '');
    });
  }

  // =====================================================================
  // T9b-2. 入库门槛：只收通用经验；主标签枚举 + 项目名不作为标签
  // =====================================================================
  {
    const {
      AiOrganizer, buildOrganizePrompt, AI_PITFALL_GROUP,
    } = require(path.join(ROOT, 'src/main/ai-organizer'));
    const { PITFALL_PRIMARY_TAGS } = require(path.join(ROOT, 'src/main/pitfall'));

    await t('T9b-2 prompt', 'pitfallCard 说明：只收通用经验、项目专属 bug 改写 addedDecisions、body 三段、tags 枚举', () => {
      const prompt = buildOrganizePrompt([], '用户：测试\n助手：测试');
      assert.match(prompt, /换个项目也用得上/);
      assert.match(prompt, /只和当前项目代码有关的 bug/);
      assert.match(prompt, /不出卡/);
      assert.match(prompt, /改写进 projectMatch\.addedDecisions/);
      assert.match(prompt, /现象 → 根因 → 解决/);
      assert.ok(prompt.includes('现象：…\\n根因：…\\n解决：…'), 'body 必须固定三段（JSON 示例里保留转义符）');
      assert.match(prompt, /tags\[0\] 必须从主标签枚举中选/);
      assert.match(prompt, /tags\[1\.\.2\] 可自由补充/);
      assert.match(prompt, /禁止用项目名、仓库名作标签/);
      for (const tag of PITFALL_PRIMARY_TAGS) {
        assert.ok(prompt.includes(tag), `prompt 必须列出主标签：${tag}`);
      }
    });

    await t('T9b-2 入库门槛', '项目专属 bug：pitfallCard=null 时不出卡，结论进对应事项 addedDecisions', async () => {
      const s = freshStore();
      const proj = s.saveProject({ name: '页面排版专项', decisions: ['已有结论'] });
      const conv = s.upsertConversation({
        source: 'claude-code', externalId: 't9b2-project-only', ingestMethod: 'local',
        messages: [{ role: 'user', content: '设置页按钮都挤在一起了，怎么修' }, { role: 'assistant', content: '那个列表容器少了 min-width，补上就好了' }],
      });
      const org = new AiOrganizer({ store: s });
      const result = await org._applyOrganization(conv, {
        summary: '设置页按钮错位已修复',
        projectMatch: {
          action: 'existing',
          projectId: proj.id,
          addedDecisions: ['按钮错位 → 容器少 min-width → 补 min-width'],
        },
        pitfallCard: null,
      }, 2);
      assert.ok(result);
      assert.equal(s.listMemories({ group: AI_PITFALL_GROUP }).length, 0, '只与当前项目代码有关的 bug 不得出卡');
      assert.deepEqual(s.getProject(proj.id).decisions, ['已有结论', '按钮错位 → 容器少 min-width → 补 min-width']);
      assert.equal(s.getConversation(conv.id, { limit: 1 }).project_id, proj.id);
      s.close();
    });

    await t('T9b-2 标签清洗', '非法主标签落库为「其他」；项目名标签被去掉；总数最多 3 个', async () => {
      const s = freshStore();
      s.saveProject({ name: 'mem0 桌面端' });
      const org = new AiOrganizer({ store: s });
      const invalid = await org._applyPitfallCard({ id: 'conv-invalid-tag' }, {
        title: '非法主标签示例', body: '现象：a\n根因：b\n解决：c', tags: ['NoSuchTag'],
      });
      assert.equal(invalid.tags[0], '其他');

      const cleaned = await org._applyPitfallCard({ id: 'conv-project-tag' }, {
        title: '项目名标签示例', body: '现象：a\n根因：b\n解决：c',
        tags: ['SQLite', 'mem0 桌面端', 'Windows', 'Node.js', '多余标签'],
      });
      assert.deepEqual(cleaned.tags, ['SQLite', 'Windows', 'Node.js'], '项目名去掉、最多 3 个');
      assert.ok(!cleaned.tags.some((t) => t.replace(/\s+/g, '').toLowerCase() === 'mem0桌面端'));
      for (const group of ['个人与职业背景', '协作与沟通准则', '环境与工作流']) {
        assert.equal(s.listMemories({ group }).length, 0, `${group} 必须 0 写入`);
      }
      s.close();
    });
  }

  // =====================================================================
  // T9b-3. 两步相似合并：标题精确 → 候选打分 → 轻量模型合并
  // =====================================================================
  {
    const {
      AiOrganizer, AI_PITFALL_GROUP, buildPitfallMergePrompt, PITFALL_MERGE_CANDIDATE_LIMIT,
    } = require(path.join(ROOT, 'src/main/ai-organizer'));

    const addPitCard = (s, over = {}) => s.saveMemory({
      group: AI_PITFALL_GROUP,
      title: 'Electron 打包白屏',
      body: '现象：打包后白屏\n根因：loadFile 路径写死\n解决：改成 __dirname 相对路径，命令 electron-builder --win',
      tags: ['Electron', '构建打包'],
      sourceIds: ['old-conv'],
      originLabel: 'AI 自动沉淀',
      ...over,
    });

    await t('T9b-3 合并', '合法 mergeInto：更新原卡、标题保留旧卡、旧正文进 superseded、标签与来源并集', async () => {
      const s = freshStore();
      const old = addPitCard(s);
      const org = new AiOrganizer({ store: s });
      org.callChat = async () => JSON.stringify({
        mergeInto: old.id,
        mergedBody: '现象：打包后白屏\n根因：loadFile 路径写死，页面加载失败\n解决：改成 __dirname 相对路径；补充 loadFile 用 __dirname 并验证 electron-builder --win',
        mergedTags: ['Windows'],
      });
      const merged = await org._applyPitfallCard({ id: 'new-conv-1' }, {
        title: 'Electron 打包后页面空白',
        body: '现象：白屏\n根因：路径问题\n解决：loadFile 用 __dirname',
        tags: ['Electron'],
      });
      assert.ok(merged);
      assert.equal(merged.id, old.id, '合并必须更新原卡而不是新建');
      const pits = s.listMemories({ group: AI_PITFALL_GROUP });
      assert.equal(pits.length, 1);
      assert.equal(pits[0].title, 'Electron 打包白屏', '标题保留旧卡');
      assert.match(pits[0].body, /loadFile 路径写死/, '旧正文具体细节仍在');
      assert.match(pits[0].body, /electron-builder --win/, '旧命令仍在');
      assert.match(pits[0].body, /补充 loadFile/, '新正文细节也进入合并结果');
      assert.equal(pits[0].superseded, old.body, '旧 body 必须进 superseded');
      assert.deepEqual(pits[0].tags, ['Electron', '构建打包', 'Windows'], '旧标签 ∪ mergedTags ∪ 新标签并清洗');
      assert.deepEqual(pits[0].sourceIds, ['old-conv', 'new-conv-1'], '来源 id 并集');
    });

    await t('T9b-3 合并', '非法 mergeInto / 非 JSON / 空正文：一律新建，不丢当前结果', async () => {
      const s = freshStore();
      const old = addPitCard(s);
      const org = new AiOrganizer({ store: s });
      const replies = [
        JSON.stringify({ mergeInto: 'not-in-candidates', mergedBody: 'x', mergedTags: [] }),
        '这不是 JSON',
        JSON.stringify({ mergeInto: '', mergedBody: 'x', mergedTags: [] }),
      ];
      let n = 0;
      org.callChat = async () => replies[n++];
      for (let i = 0; i < replies.length; i++) {
        const r = await org._applyPitfallCard({ id: `new-conv-bad-${i}` }, {
          title: `Electron 打包白屏 ${'变体'[i]}${i}`,
          body: `现象：打包白屏 ${i}\n根因：路径 ${i}\n解决：用 __dirname ${i}`,
          tags: ['Electron'],
        });
        assert.ok(r, `第 ${i + 1} 次非法返回也应新建成功`);
      }
      assert.equal(s.listMemories({ group: AI_PITFALL_GROUP }).length, 1 + replies.length, '全部新建，原卡不被覆盖');
      assert.equal(n, 3, '有候选时每次都应尝试一次轻量合并调用');
    });

    await t('T9b-3 合并', '最高分 0：直接新建且不调模型（计数桩验证）', async () => {
      const s = freshStore();
      addPitCard(s, { title: 'Python pip 安装超时', body: '现象：安装超时\n根因：镜像源慢\n解决：换清华源', tags: ['Python'] });
      const org = new AiOrganizer({ store: s });
      let calls = 0;
      org.callChat = async () => { calls++; return JSON.stringify({ mergeInto: null }); };
      const r = await org._applyPitfallCard({ id: 'new-conv-zero' }, {
        title: 'Electron 窗口透明失效', body: '现象：透明失效\n根因：vibrancy 配置\n解决：改用 backgroundMaterial', tags: ['Electron'],
      });
      assert.ok(r);
      assert.equal(calls, 0, '最高分 0 时绝不调模型');
      assert.equal(s.listMemories({ group: AI_PITFALL_GROUP }).length, 2);
    });

    await t('T9b-3 合并', '第二步抛错：新建成功且 organizeConversation 整体成功，不计整理失败', async () => {
      const s = freshStore();
      addPitCard(s);
      const base = 1_700_000_950_000;
      const conv = s.upsertConversation({
        source: 'claude-code', externalId: 't9b3-throw', ingestMethod: 'local',
        createdAt: base - 1000, updatedAt: base,
        messages: [{ role: 'user', content: 'Electron 打包后白屏怎么排查' }, { role: 'assistant', content: 'loadFile 路径改成 __dirname 就行' }],
      });
      const org = new AiOrganizer({ store: s, now: () => base + 1000 });
      org.saveConfig({ enabled: true, provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'test-key-1234567890' });
      let calls = 0;
      org.callChat = async () => {
        calls++;
        if (calls === 1) {
          return JSON.stringify({
            summary: 'Electron 打包白屏已定位',
            projectMatch: { action: 'none' },
            pitfallCard: { title: 'Electron 打包后白屏排查', body: '现象：白屏\n根因：loadFile 路径\n解决：改用 __dirname', tags: ['Electron'] },
          });
        }
        throw new Error('merge call boom');
      };
      const r = await org.organizeConversation(conv.id);
      assert.ok(r, '第二步失败不得让本次整理失败');
      assert.ok(r.pitfallCardId, '应回退为新建卡片');
      assert.equal(calls, 2, '先整理调用，再一次合并调用');
      assert.equal(s.listMemories({ group: AI_PITFALL_GROUP }).length, 2);
      assert.equal(s.getConversation(conv.id, { limit: 1 }).ai_organized_at, base + 1000, '水位与整理时间照常推进');
      assert.equal(Number(s.getConversation(conv.id, { limit: 1 }).ai_fail_count), 0, '不计整理失败');
      assert.equal(org._lastFailTransient, false);
    });

    await t('T9b-3 合并', 'mergedBody 过短：退回「旧 body + 补充 + 新 body」', async () => {
      const s = freshStore();
      const old = addPitCard(s);
      const org = new AiOrganizer({ store: s });
      org.callChat = async () => JSON.stringify({ mergeInto: old.id, mergedBody: '太短', mergedTags: [] });
      const newBody = '现象：白屏\n根因：路径\n解决：__dirname';
      const merged = await org._applyPitfallCard({ id: 'new-conv-short' }, {
        title: 'Electron 打包白屏问题', body: newBody, tags: ['Electron'],
      });
      assert.equal(merged.body, `${old.body}\n\n补充：${newBody}`, '低于 max(旧,新) 50% 时按拼接兜底');
      assert.equal(merged.superseded, old.body);
    });

    await t('T9b-3 候选', '候选正文传完整正文的 1500 字截断版（头 700 + 尾 700），不是前 300 字', async () => {
      const s = freshStore();
      const head = 'HEAD_SHOULD_APPEAR' + 'h'.repeat(700);
      const middle = 'MIDDLE_SHOULD_NOT_APPEAR'.repeat(10);
      const tail = 't'.repeat(700) + 'TAIL_SHOULD_APPEAR';
      const oldBody = head + middle + tail;
      assert.ok(oldBody.length > 1500);
      addPitCard(s, { body: oldBody });
      const org = new AiOrganizer({ store: s });
      let prompt = '';
      org.callChat = async (messages) => {
        prompt = messages[1].content;
        return JSON.stringify({ mergeInto: null });
      };
      await org._applyPitfallCard({ id: 'new-conv-clip' }, {
        title: 'Electron 打包白屏 排查', body: '现象：x\n根因：y\n解决：z', tags: ['Electron'],
      });
      assert.ok(prompt.includes('HEAD_SHOULD_APPEAR'), '候选头 700 字应送入');
      assert.ok(prompt.includes('TAIL_SHOULD_APPEAR'), '候选尾 700 字应送入');
      assert.ok(!prompt.includes('MIDDLE_SHOULD_NOT_APPEAR'), '中间超长部分应被截掉');
      assert.ok(prompt.includes('"mergeInto"'), 'prompt 必须声明返回结构');
      assert.match(prompt, /同一个问题、同一根因/);
    });

    await t('T9b-3 标题精确', '标题 trim 后完全相同：沿用原合并逻辑且不调模型', async () => {
      const s = freshStore();
      const old = addPitCard(s);
      const org = new AiOrganizer({ store: s });
      let calls = 0;
      org.callChat = async () => { calls++; return '{}'; };
      const r = await org._applyPitfallCard({ id: 'new-conv-same' }, {
        title: '  Electron 打包白屏  ', body: '现象：新\n根因：新\n解决：新', tags: ['Electron'],
      });
      assert.equal(calls, 0, '标题精确命中不调模型');
      assert.equal(r.id, old.id);
      assert.match(r.superseded, /loadFile 路径写死/, '正文变化时旧正文进 superseded');
      assert.deepEqual(r.sourceIds, ['old-conv', 'new-conv-same']);
    });

    await t('T9b-3 候选', '候选最多 15 张、只保留得分 >0，按分数倒序', async () => {
      const s = freshStore();
      const org = new AiOrganizer({ store: s });
      for (let i = 0; i < 20; i++) {
        addPitCard(s, {
          title: `Electron 打包白屏 变体 ${i}`,
          body: `现象：白屏 ${i}\n根因：路径 ${i}\n解决：__dirname ${i}`,
          tags: ['Electron'],
          sourceIds: [],
        });
      }
      // 一张完全无关的卡永远不进候选
      addPitCard(s, { title: 'Python pip 安装超时', body: '现象：超时\n根因：源慢\n解决：换源', tags: ['Python'] });
      const candidates = org._pitfallMergeCandidates({ title: 'Electron 打包白屏 新', body: '', tags: ['Electron'] });
      assert.equal(candidates.length, PITFALL_MERGE_CANDIDATE_LIMIT);
      assert.equal(PITFALL_MERGE_CANDIDATE_LIMIT, 15);
      assert.ok(candidates.every((m) => m.tags.includes('Electron')));
      const prompt = buildPitfallMergePrompt({ title: '新', body: '', tags: [] }, candidates);
      assert.ok(prompt.includes(candidates[0].id));
    });
  }

  // =====================================================================
  // T9b-4. 主进程给 listMemories 结果补 primaryTag（前端只消费一份枚举）
  // =====================================================================
  {
    await t('T9b-4 主进程', 'listMemories / getMemory 返回 primaryTag：别名按枚举归一，无标签或未知标签→其他', () => {
      const s = freshStore();
      const g = '踩坑与经验库';
      const a = s.saveMemory({ group: g, title: '别名卡', body: '正文', tags: ['nodejs'] });
      const b = s.saveMemory({ group: g, title: '未知卡', body: '正文', tags: ['奇怪标签'] });
      const c = s.saveMemory({ group: g, title: '无标签卡', body: '正文', tags: [] });
      assert.equal(a.primaryTag, 'Node.js');
      assert.equal(b.primaryTag, '其他');
      assert.equal(c.primaryTag, '其他');
      const byTitle = Object.fromEntries(s.listMemories({ group: g }).map((m) => [m.title, m]));
      assert.equal(byTitle['别名卡'].primaryTag, 'Node.js');
      assert.equal(s.getMemory(a.id).primaryTag, 'Node.js');
      // tags 原数组保持不变，primaryTag 只是派生字段
      assert.deepEqual(a.tags, ['nodejs']);
      s.close();
    });

    await t('T9b-4 preset', 'index.js 踩坑库 presetTags 使用枚举里的常用值', () => {
      const src = fs.readFileSync(path.join(ROOT, 'src/main/index.js'), 'utf8');
      assert.match(src, /'踩坑与经验库': \{ icon: 'bulb', copyLabel: '复制本页', presetTags: \['Windows', 'Electron', 'SQLite', '网络\/代理'\] \}/);
      assert.ok(!src.includes("'采集与前端'"), '旧的非枚举标签应从 presetTags 移除');
    });
  }

  // =====================================================================
  // T9b-5. 整理旧踩坑库：备份校验 / 分桶 / 草稿预览 / 逐批应用 / 从备份恢复
  // =====================================================================
  {
    const {
      AiOrganizer, AI_PITFALL_GROUP, PITFALL_CLEANUP_CHUNK,
      normalizePitfallCleanupResult, buildPitfallCleanupPrompt,
    } = require(path.join(ROOT, 'src/main/ai-organizer'));

    const addPit = (s, title, tags, body, extra = {}) => s.saveMemory({
      group: AI_PITFALL_GROUP, title, body: body || `现象：${title}\n根因：根因\n解决：解决`, tags: tags || ['Windows'],
      sourceIds: [], originLabel: 'AI 自动沉淀', ...extra,
    });
    const emptyOps = () => JSON.stringify({ merge: [], toProject: [], delete: [] });
    const mkCleanupOrg = (s, chat) => {
      const org = new AiOrganizer({ store: s });
      org.saveConfig({ enabled: true, provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'mock', apiKey: 'test-key-1234567890' });
      if (chat) org.callChat = chat;
      return org;
    };
    const isClassify = (messages) => String(messages && messages[1] && messages[1].content).includes('主标签归类助手');
    const isCleanup = (messages) => String(messages && messages[1] && messages[1].content).includes('踩坑与经验库的整理助手');

    await t('T9b-5 结果校验', 'normalizePitfallCleanupResult：非法 id / 冲突优先级 merge>toProject>delete / 无效事项保留 / 正文过短兜底', () => {
      const cards = [
        { id: 'a', title: 'A', body: '现象：a\n根因：ra\n解决：sa', tags: ['Windows'] },
        { id: 'b', title: 'B', body: '现象：b\n根因：rb\n解决：sb', tags: ['Windows'] },
        { id: 'c', title: 'C', body: '短', tags: ['Windows'] },
      ];
      const projects = [{ id: 'p1', name: '目标事项' }];
      const out = normalizePitfallCleanupResult({
        merge: [{ keepId: 'a', mergeIds: ['b', 'not-in-batch'], mergedBody: '', newTags: ['SQLite'] }],
        toProject: [{ id: 'a', projectId: 'p1', decision: '冲突卡' }, { id: 'c', projectId: 'missing', decision: '无效事项' }],
        delete: ['b', 'a', 'ghost'],
      }, cards, projects);
      assert.deepEqual(out.merge.map((m) => [m.keepId, m.mergeIds]), [['a', ['b']]]);
      assert.match(out.merge[0].mergedBody, /现象：a/);
      assert.match(out.merge[0].mergedBody, /现象：b/, 'mergedBody 为空时拼接双方正文');
      assert.deepEqual(out.toProject, [], 'a 已并入、c 的事项不存在 → 都改为保留');
      assert.deepEqual(out.delete, [], 'b/a 已被 merge 占用、ghost 不在本批 → 全部丢弃');
      assert.ok(out.conflicts.some((x) => x.id === 'not-in-batch' && x.from === 'merge' && x.reason === 'id-not-in-batch'));
      assert.ok(out.conflicts.some((x) => x.id === 'c' && x.reason === 'project-not-found'));
      assert.ok(out.conflicts.some((x) => x.id === 'ghost'));
    });

    await t('T9b-5 prompt', '单批 prompt 传 clipBody(1500) 正文与 sourceIds 事项信息，并要求保留现象/根因/解决', () => {
      const long = `${'头'.repeat(900)}MIDDLE${'尾'.repeat(900)}`;
      const prompt = buildPitfallCleanupPrompt([{
        id: 'c1', title: '标题', body: long, tags: ['Windows'], projectId: 'p1', projectName: '事项甲',
      }]);
      assert.match(prompt, /"projectId":"p1"/);
      assert.match(prompt, /事项甲/);
      assert.ok(prompt.includes('现象：…\\n根因：…\\n解决：…'));
      assert.ok(!prompt.includes('MIDDLE'), '正文必须 clipBody 到 1500（中间截掉）');
    });

    await t('T9b-5 备份', '备份写 pitfall-*.json 并回读校验踩坑卡数量；校验失败中止整理', async () => {
      const s = freshStore();
      addPit(s, '备份卡一', ['Windows']);
      addPit(s, '备份卡二', ['Windows']);
      s.saveMemory({ group: '个人与职业背景', title: '非踩坑卡', body: 'x' });
      const org = mkCleanupOrg(s);
      const b = org.backupPitfallLibrary();
      assert.equal(b.ok, true);
      assert.equal(b.count, 2);
      assert.ok(b.file.includes(`${path.sep}backups${path.sep}pitfall-`));
      const pack = JSON.parse(fs.readFileSync(b.file, 'utf8'));
      assert.equal(pack.version, 'mem0-memory-pack-v1');
      assert.equal(pack.memories.filter((m) => m.group === AI_PITFALL_GROUP).length, 2);
      assert.equal(org._verifyPitfallBackupFile(b.file, 2), true);
      assert.equal(org._verifyPitfallBackupFile(b.file, 1), false, '数量不一致必须校验失败');
      const bad = path.join(path.dirname(b.file), 'pitfall-bad.json');
      fs.writeFileSync(bad, JSON.stringify({ version: 'mem0-memory-pack-v1', memories: [] }));
      assert.equal(org._verifyPitfallBackupFile(bad, 2), false);

      org.backupPitfallLibrary = () => ({ ok: false, error: '备份回读校验失败' });
      let calls = 0;
      org.callChat = async () => { calls++; return emptyOps(); };
      const r = await org.startPitfallCleanup();
      assert.equal(r.ok, false);
      assert.equal(r.status, 'aborted');
      assert.equal(calls, 0, '备份失败必须在调模型/分桶前中止');
      assert.equal(s.listPitfallDrafts({}).length, 0);
      s.close();
    });

    await t('T9b-5 分桶', '本地 primaryTagOf 直接入桶；剩余只发 id/title/oldTags 归类；非法值→其他', async () => {
      const s = freshStore();
      const a = addPit(s, 'Windows 卡', ['Windows']);
      const b = addPit(s, '模型归类卡', ['奇怪标签'], '现象：不该发给归类模型的正文UNIQUE\n根因：r\n解决：s');
      const c = addPit(s, '非法归类卡', [], '现象：c\n根因：r\n解决：s');
      let classifyPrompt = '';
      const org = mkCleanupOrg(s, async (messages) => {
        if (isClassify(messages)) {
          classifyPrompt = messages[1].content;
          return JSON.stringify({ [b.id]: 'SQLite', [c.id]: '根本不存在的标签' });
        }
        return emptyOps();
      });
      const r = await org.startPitfallCleanup();
      assert.equal(r.status, 'preview');
      const byBucket = Object.fromEntries(r.buckets.map((x) => [x.bucket, x.count]));
      assert.equal(byBucket.Windows, 1);
      assert.equal(byBucket.SQLite, 1);
      assert.equal(byBucket['其他'], 1);
      assert.ok(classifyPrompt.includes(b.id));
      assert.ok(classifyPrompt.includes('奇怪标签'));
      assert.ok(!classifyPrompt.includes('不该发给归类模型的正文UNIQUE'), '归类请求不得发送正文');
      s.close();
    });

    await t('T9b-5 分桶', '归类网络失败：本批暂归「其他」并在预览注明；整理本身不失败', async () => {
      const s = freshStore();
      addPit(s, '未知卡一', ['??']);
      addPit(s, '未知卡二', ['??']);
      const org = mkCleanupOrg(s, async (messages) => {
        if (isClassify(messages)) throw new Error('network down');
        return emptyOps();
      });
      const r = await org.startPitfallCleanup();
      assert.equal(r.status, 'preview');
      assert.equal(r.buckets.find((x) => x.bucket === '其他').count, 2);
      assert.ok(r.notes.some((n) => n.includes('标签归类失败') && n.includes('其他')));
      assert.equal(r.drafts.length, 1, '两张卡仍会进一个整理批次');
      s.close();
    });

    await t('T9b-5 切块', '同桶 >40 张按标题排序切批，一张卡只进一个批次；45 张 = 40 + 5', async () => {
      const s = freshStore();
      const ids = [];
      for (let i = 0; i < 45; i++) ids.push(addPit(s, `Windows 卡 ${String(i).padStart(2, '0')}`, ['Windows']).id);
      const org = mkCleanupOrg(s, async () => emptyOps());
      const r = await org.startPitfallCleanup();
      assert.equal(r.status, 'preview');
      assert.equal(r.batchTotal, 2);
      assert.equal(r.drafts.length, 2);
      assert.deepEqual(r.drafts.map((d) => d.cardCount), [40, 5]);
      const seen = r.drafts.flatMap((d) => (d.merge || []).length ? [] : []);
      assert.deepEqual(seen, []);
      const allIds = [];
      for (const d of r.drafts) {
        const draft = s.getPitfallDraft(d.batchId);
        allIds.push(...draft.cardIds.map((x) => x.id));
      }
      assert.equal(new Set(allIds).size, 45, '一张卡只能出现在一个批次');
      assert.equal(allIds.length, 45);
      assert.ok(r.drafts.every((d) => d.bucket === 'Windows'));
      assert.equal(PITFALL_CLEANUP_CHUNK, 40);
      const all = org.applyAllPitfallCleanup(r.runId);
      assert.equal(all.applied, 2);
      assert.equal(all.preview.status, 'done');
      s.close();
    });

    await t('T9b-5 预览应用', '预览显示合并前后标题/事项名/删除标题；应用一批写库并删除并入卡，事项结论追加', async () => {
      const s = freshStore();
      const proj = s.saveProject({ name: '目标事项甲', decisions: ['已有结论'] });
      const keep = addPit(s, '合并保留卡', ['Windows', 'Electron'], '现象：旧现象\n根因：旧根因\n解决：旧解决', { sourceIds: ['old-conv'] });
      const merged = addPit(s, '被并入卡', ['Windows'], '现象：被并入现象\n根因：被并入根因\n解决：被并入解决', { sourceIds: ['merged-conv'] });
      const move = addPit(s, '移入事项卡', ['Windows']);
      const del = addPit(s, '删除卡', ['Windows']);
      const org = mkCleanupOrg(s, async (messages) => {
        if (isClassify(messages)) throw new Error('不应有归类调用');
        return JSON.stringify({
          merge: [{ keepId: keep.id, mergeIds: [merged.id], mergedBody: '现象：旧现象+被并入现象\n根因：旧根因+被并入根因\n解决：旧解决+被并入解决', newTags: ['SQLite'] }],
          toProject: [{ id: move.id, projectId: proj.id, decision: '移入结论：现象 → 根因 → 解决' }],
          delete: [del.id],
        });
      });
      const r = await org.startPitfallCleanup();
      assert.equal(r.status, 'preview');
      assert.equal(r.drafts.length, 1);
      const d = r.drafts[0];
      assert.equal(d.merge.length, 1);
      assert.equal(d.merge[0].keepTitle, '合并保留卡');
      assert.deepEqual(d.merge[0].mergeTitles, ['被并入卡']);
      assert.equal(d.toProject[0].projectName, '目标事项甲');
      assert.deepEqual(d.delete.map((x) => x.title), ['删除卡']);

      const applied = org.applyPitfallCleanupBatch(d.batchId);
      assert.equal(applied.ok, true);
      const kept = s.getMemory(keep.id);
      assert.match(kept.body, /旧现象\+被并入现象/);
      assert.match(kept.body, /旧根因\+被并入根因/);
      assert.equal(kept.superseded, '现象：旧现象\n根因：旧根因\n解决：旧解决');
      assert.deepEqual(kept.tags, ['Windows', 'Electron', 'SQLite']);
      assert.deepEqual(kept.sourceIds, ['old-conv', 'merged-conv']);
      assert.equal(s.getMemory(merged.id), null);
      assert.equal(s.getMemory(move.id), null);
      assert.equal(s.getMemory(del.id), null);
      assert.deepEqual(s.getProject(proj.id).decisions, ['已有结论', '移入结论：现象 → 根因 → 解决']);
      assert.equal(applied.preview.drafts[0].status, 'applied');
      assert.equal(applied.preview.counts.applied, 1);
      s.close();
    });

    await t('T9b-5 丢弃', '逐批丢弃：状态 discarded、不删任何卡；已丢弃批次不能再应用', async () => {
      const s = freshStore();
      const card = addPit(s, '待丢弃卡', ['Windows']);
      const org = mkCleanupOrg(s, async () => emptyOps());
      const r = await org.startPitfallCleanup();
      const batchId = r.drafts[0].batchId;
      const out = org.discardPitfallCleanupBatch(batchId);
      assert.equal(out.ok, true);
      assert.equal(out.preview.drafts[0].status, 'discarded');
      assert.ok(s.getMemory(card.id), '丢弃不动卡片');
      const again = org.applyPitfallCleanupBatch(batchId);
      assert.equal(again.ok, false);
      assert.equal(again.reason, 'status');
      s.close();
    });

    await t('T9b-5 过期', '应用前卡片被修改：该批标记过期、不应用、提示重跑；其它卡不变', async () => {
      const s = freshStore();
      const keep = addPit(s, '过期保留卡', ['Windows']);
      const merged = addPit(s, '过期并入卡', ['Windows']);
      const org = mkCleanupOrg(s, async () => JSON.stringify({
        merge: [{ keepId: keep.id, mergeIds: [merged.id], mergedBody: '现象：x\n根因：y\n解决：z', newTags: [] }],
        toProject: [], delete: [],
      }));
      const r = await org.startPitfallCleanup();
      const batchId = r.drafts[0].batchId;
      s.db.prepare('UPDATE memories SET body = ?, updated_at = updated_at + 1 WHERE id = ?').run('用户刚改过', merged.id);
      const applied = org.applyPitfallCleanupBatch(batchId);
      assert.equal(applied.ok, false);
      assert.equal(applied.stale, true);
      assert.ok(applied.changedIds.includes(merged.id));
      assert.equal(s.getMemory(keep.id).body, '现象：过期保留卡\n根因：根因\n解决：解决', '整批不应用');
      assert.equal(s.getMemory(merged.id).body, '用户刚改过', '被改卡片保持用户版本');
      assert.equal(s.getPitfallDraft(batchId).status, 'discarded');
      s.close();
    });

    await t('T9b-5 回滚', '应用事务中途注入错误：整体回滚，草稿仍 ready，卡片与事项都不变', async () => {
      const s = freshStore();
      const proj = s.saveProject({ name: '回滚事项', decisions: ['原结论'] });
      const keep = addPit(s, '回滚保留卡', ['Windows']);
      const merged = addPit(s, '回滚并入卡', ['Windows']);
      const move = addPit(s, '回滚移入卡', ['Windows']);
      const org = mkCleanupOrg(s, async () => JSON.stringify({
        merge: [{ keepId: keep.id, mergeIds: [merged.id], mergedBody: '现象：新\n根因：新\n解决：新', newTags: [] }],
        toProject: [{ id: move.id, projectId: proj.id, decision: '回滚新结论' }],
        delete: [],
      }));
      const r = await org.startPitfallCleanup();
      const batchId = r.drafts[0].batchId;
      s.db.exec(`CREATE TRIGGER pit_block_delete BEFORE DELETE ON memories WHEN old.id = '${merged.id}' BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
      assert.throws(() => org.applyPitfallCleanupBatch(batchId), /boom/);
      s.db.exec('DROP TRIGGER pit_block_delete');
      assert.equal(s.getMemory(keep.id).body, '现象：回滚保留卡\n根因：根因\n解决：解决');
      assert.equal(s.getMemory(keep.id).superseded, '');
      assert.ok(s.getMemory(merged.id));
      assert.ok(s.getMemory(move.id));
      assert.deepEqual(s.getProject(proj.id).decisions, ['原结论']);
      assert.equal(s.getPitfallDraft(batchId).status, 'ready');
      s.close();
    });

    await t('T9b-5 去重', 'toProject 结论与事项已有 decisions 归一化去重；无效 projectId / 冲突 id 保留卡片并记入草稿', async () => {
      const s = freshStore();
      const proj = s.saveProject({ name: '去重事项', decisions: ['已有结论 A'] });
      const c1 = addPit(s, '结论重复卡', ['Windows']);
      const c2 = addPit(s, '无效事项卡', ['Windows']);
      const c3 = addPit(s, '冲突卡', ['Windows']);
      const org = mkCleanupOrg(s, async () => JSON.stringify({
        merge: [{ keepId: c3.id, mergeIds: [c2.id], mergedBody: '现象：x\n根因：y\n解决：z', newTags: [] }],
        toProject: [
          { id: c1.id, projectId: proj.id, decision: ' 已有结论A。' },
          { id: c2.id, projectId: 'not-exist', decision: '应保留' },
        ],
        delete: [c2.id],
      }));
      const r = await org.startPitfallCleanup();
      const d = r.drafts[0];
      assert.equal(d.toProject.length, 1);
      assert.deepEqual(d.delete, [], 'c2 已被 merge 占用，delete 冲突丢弃');
      assert.ok(d.conflicts.length >= 2);
      org.applyPitfallCleanupBatch(d.batchId);
      assert.deepEqual(s.getProject(proj.id).decisions, ['已有结论 A'], '归一化后同一句不重复追加');
      assert.equal(s.getMemory(c1.id), null, '移入事项后原卡删除');
      assert.equal(s.getMemory(c2.id), null, '合并且删除');
      assert.ok(s.getMemory(c3.id), '保留卡仍在');
      s.close();
    });

    await t('T9b-5 续跑', '批次网络失败：停在断点 paused 并记 note；恢复网络后 resume 继续且不重复已有草稿', async () => {
      const s = freshStore();
      for (let i = 0; i < 45; i++) addPit(s, `续跑卡 ${String(i).padStart(2, '0')}`, ['Windows']);
      let fail = true;
      const org = mkCleanupOrg(s, async (messages) => { if (isCleanup(messages)) throw new Error('net down'); return emptyOps(); });
      const first = await org.startPitfallCleanup();
      assert.equal(first.status, 'paused');
      assert.ok(first.notes.some((n) => n.includes('整理中断')));
      assert.equal(first.drafts.length, 0);
      fail = false;
      org.callChat = async () => emptyOps();
      const second = await org.resumePitfallCleanup();
      assert.equal(second.status, 'preview');
      assert.equal(second.drafts.length, 2);
      assert.equal(fail, false);
      s.close();
    });

    await t('T9b-5 暂停', '暂停在批次之间生效；resume 从断点继续，不重复调用已完成批次', async () => {
      const s = freshStore();
      for (let i = 0; i < 45; i++) addPit(s, `暂停卡 ${String(i).padStart(2, '0')}`, ['Windows']);
      let batchCalls = 0;
      const org = mkCleanupOrg(s, async (messages) => {
        if (isCleanup(messages)) {
          batchCalls++;
          if (batchCalls === 1) org.pausePitfallCleanup();
        }
        return emptyOps();
      });
      const paused = await org.startPitfallCleanup();
      assert.equal(paused.status, 'paused');
      assert.equal(paused.drafts.length, 1);
      assert.equal(batchCalls, 1);
      const resumed = await org.resumePitfallCleanup();
      assert.equal(resumed.status, 'preview');
      assert.equal(resumed.drafts.length, 2);
      assert.equal(batchCalls, 2, '已完成的批次不重复调用');
      s.close();
    });

    await t('T9b-5 恢复', '从备份恢复只动踩坑分组：卡片按原 id 写回、其他分组完全不变、事项结论不撤回', () => {
      const s = freshStore();
      const proj = s.saveProject({ name: '恢复事项', decisions: ['备份前结论'] });
      const a = addPit(s, '备份踩坑 A', ['Windows'], '现象：a\n根因：r\n解决：s', { sourceIds: ['ca'] });
      const b = addPit(s, '备份踩坑 B', ['SQLite'], '现象：b\n根因：r\n解决：s');
      const other = s.saveMemory({ group: '个人与职业背景', title: '背景卡', body: '背景正文', tags: ['画像'], sourceIds: ['cb'] });
      const pack = s.exportMemoryPack();
      const file = path.join(T, 'pitfall-restore-test.json');
      fs.writeFileSync(file, JSON.stringify(pack));
      const beforeOther = s.getMemory(other.id);
      // 备份后：删一张踩坑卡、加一张新卡、改动事项结论
      s.deleteMemory(a.id);
      addPit(s, '备份后新增踩坑卡', ['Windows']);
      s.db.prepare('UPDATE projects SET decisions_json = ? WHERE id = ?').run(JSON.stringify(['备份前结论', '备份后新增结论']), proj.id);
      const out = s.restorePitfallBackup(file);
      assert.equal(out.restored, 2);
      const pits = s.listMemories({ group: AI_PITFALL_GROUP });
      assert.deepEqual(pits.map((m) => m.id).sort(), [a.id, b.id].sort(), '保持原 id');
      assert.equal(pits.find((m) => m.id === a.id).body, '现象：a\n根因：r\n解决：s');
      assert.ok(!pits.some((m) => m.title === '备份后新增踩坑卡'), '恢复会清掉当前踩坑分组');
      assert.deepEqual(s.getMemory(other.id), beforeOther, '其他分组卡片前后完全一致');
      assert.deepEqual(s.getProject(proj.id).decisions, ['备份前结论', '备份后新增结论'], '已移入事项的结论不会自动撤回');
      s.close();
    });
  }

  // =====================================================================
  // 6. 覆盖安装（NSIS：先结束旧版进程）
  // =====================================================================
  {
    const pkg = require(path.join(ROOT, 'package.json'));
    const nsh = path.join(ROOT, 'build/installer.nsh');
    await t('6 installer', 'nsis.include 指向 build/installer.nsh，其它安装配置不变', () => {
      assert.equal(pkg.build.nsis.include, 'build/installer.nsh');
      assert.equal(pkg.build.appId, 'dev.mem0.desktop');
      assert.equal(pkg.build.productName, 'mem0');
      assert.equal(pkg.build.nsis.oneClick, true);
      assert.equal(pkg.build.nsis.perMachine, false);
      assert.equal(pkg.build.nsis.createDesktopShortcut, true);
      assert.equal(pkg.build.nsis.shortcutName, 'mem0');
      assert.equal(pkg.build.nsis.installerIcon, 'build/icon.ico');
      assert.equal(pkg.build.nsis.uninstallerIcon, 'build/icon.ico');
      assert.ok(fs.existsSync(nsh), 'build/installer.nsh 应存在');
    });
    await t('6 installer', 'customInit 用 nsExec::Exec 执行 taskkill 并忽略返回值', () => {
      const s = fs.readFileSync(nsh, 'utf8');
      assert.match(s, /!macro customInit/);
      assert.match(s, /!macroend/);
      assert.match(s, /nsExec::Exec `taskkill \/F \/IM mem0\.exe \/T`/);
      assert.match(s, /Pop \$0/, '必须 Pop 掉 nsExec 的返回值，避免栈失衡');
      assert.doesNotMatch(s, /MessageBox|Abort|Quit/, '结束失败也不能中断安装');
    });
  }

  // =====================================================================
  // 6. 语法检查
  // =====================================================================
  await t('6 build', 'node --check 全部 .js', () => {
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) files.push(p); } };
    for (const d of ['src', 'scripts', 'test']) walk(path.join(ROOT, d));
    const bad = [];
    for (const f of files) { try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { bad.push(`${f}: ${e.stderr}`); } }
    assert.deepEqual(bad, []);
    results.push({ section: '6 build', name: `[信息] 已检查 ${files.length} 个文件`, ok: true });
  });

  // ---------- 输出 ----------
  finished = true; // 已跑到输出阶段，beforeExit 兜底不再触发
  let pass = 0; let fail = 0;
  let sec = '';
  for (const r of results) {
    if (r.section !== sec) { sec = r.section; console.log(`\n## ${sec}`); }
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `\n      → ${r.err}`}`);
    r.ok ? pass++ : fail++;
  }
  console.log(`\n合计：${pass} 通过，${fail} 失败`);
  fs.rmSync(T, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
