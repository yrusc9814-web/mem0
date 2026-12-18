'use strict';
/**
 * 本地存储：node:sqlite + FTS5(trigram) 全文检索。
 * trigram 分词对中文、英文、代码都能做子串搜索（关键词需 ≥3 个字符；更短的走 LIKE 兜底）。
 */
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classifyConversation, isFollowupSubstantive, isWebSource, CLASSIFY_RULES_VERSION } = require('./classify');
const { primaryTagOf } = require('./pitfall');
const { dataDir } = require('./paths');

const SCHEMA_VERSION = 2;
/** 设置项「不抓取 AI 执行记录」：kv 无记录视为开启（默认开） */
const SKIP_AGENT_TASKS_KV = 'skip_agent_tasks';
/** T10-fix P4：开关代次。每次切换「不抓取 AI 执行记录」+1，重开时据此无条件重判一次 */
const SKIP_AGENT_TASKS_GEN_KV = 'skip_agent_tasks_gen';
/** T10-2：已入库会话用过的判定规则版本（kv，无记录视为 0） */
const CLASSIFY_VERSION_KV = 'classify_rules_version';
/** T10-fix P4：上次重判时的开关代次（与版本一起决定是否要再跑一次） */
const CLASSIFY_RECHECK_GEN_KV = 'classify_recheck_gen';
/** T10-2：上一次弹过「发现 N 条执行记录」提示的规则版本（同一版本只提示一次） */
const CLASSIFY_NOTICE_KV = 'classify_notice_version';
/** 旧会话连续整理失败达到该次数后跳过（不占队列、不再计入待整理数） */
const AI_MAX_FAILS = 3;
/** T10-fix P11：每种备份前缀只保留最近 N 份 */
const BACKUP_KEEP = 20;
/** 跨设备记忆包格式版本（SPEC 2.2 第 4 点） */
const MEMORY_PACK_VERSION = 'mem0-memory-pack-v1';

/** 4 个固定常驻抽屉分组（顺序与界面一致；后台自动整理只允许写「踩坑与经验库」） */
const MEMORY_GROUPS = [
  '个人与职业背景',
  '协作与沟通准则',
  '环境与工作流',
  '踩坑与经验库',
];

/** 跨分组列表按 MEMORY_GROUPS 固定顺序排列 */
const MEMORY_GROUP_ORDER = `CASE group_name ${MEMORY_GROUPS.map((g, i) => `WHEN '${g.replace(/'/g, "''")}' THEN ${i}`).join(' ')} ELSE ${MEMORY_GROUPS.length} END`;
const MEMORY_COLS = 'id, group_name, title, body, tags_json, source_ids_json, origin_label, superseded, sort_order, created_at, updated_at';
const PROJECT_COLS = 'id, name, state, archived, workspace, progress, decisions_json, rejected_json, next_step, created_at, updated_at';

const LOCAL_SOURCES = ['claude-code', 'codex', 'deepseek-harness', 'antigravity', 'zcode', 'dimcode', 'workbuddy'];
const WEB_SOURCES = ['chatgpt', 'claude', 'gemini', 'deepseek', 'doubao', 'yuanbao', 'kimi', 'qianwen', 'google-ai-mode', 'grok', 'hark'];
const ALL_SOURCES = [...LOCAL_SOURCES, ...WEB_SOURCES.map((s) => `${s}-web`)];

function hash(...parts) {
  return crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
}

class Store {
  constructor(file) {
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
    // 已升到 v2 的旧库补列（幂等）：手动改摘要/决策/下一步后的静默锁
    this.ensureColumn('conversations', 'summary_locked', 'INTEGER NOT NULL DEFAULT 0');
    // 旧会话自动整理失败计数（幂等补列，不推进 SCHEMA_VERSION）
    this.ensureColumn('conversations', 'ai_fail_count', 'INTEGER NOT NULL DEFAULT 0');
    // 浏览器插件快照版本（capturedAt）。旧快照后到时不覆盖新版；幂等补列，不推进 SCHEMA_VERSION
    this.ensureColumn('conversations', 'snapshot_at', 'INTEGER DEFAULT NULL');
    // T9a：会话类型（chat / trivial / agent_task）。老库一律 chat，不做启动时重判
    this.ensureColumn('conversations', 'ai_kind', "TEXT NOT NULL DEFAULT 'chat'");
    this.ensureSkippedTables();
    this.ensureMcpTables();
    // T9b-5：踩坑库整理草稿表（幂等创建，不推进 SCHEMA_VERSION）
    this.ensurePitfallCleanupTables();
  }

  /**
   * T9a：被采集拦截 / 用户清理的执行记录表（幂等创建，不推进 SCHEMA_VERSION）。
   * id 与 deleted_conversations 用同一套会话键；reason 取值 auto_ingest / manual_clean / manual_delete / restored。
   */
  ensureSkippedTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS skipped_conversations (
        id             TEXT PRIMARY KEY,
        source         TEXT,
        source_locator TEXT,
        title          TEXT,
        first_line     TEXT,
        user_turns     INTEGER NOT NULL DEFAULT 0,
        msg_count      INTEGER NOT NULL DEFAULT 0,
        reason         TEXT NOT NULL,
        project_id     TEXT,
        backup_file    TEXT,
        skipped_at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_skipped_reason ON skipped_conversations(reason, skipped_at DESC);
    `);
  }

  /**
   * MCP 附加表（独立于 SCHEMA_VERSION 迁移，IF NOT EXISTS 幂等创建，不影响既有表结构）：
   *   mcp_recall_delivered  recall 按 process_id 记录已交付的片段坐标（消息 id + 字符区间），24h TTL
   *   mcp_calls_daily       「今天互通」：按本地时区日期累计 MCP 工具成功调用次数
   */
  ensureMcpTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_recall_delivered (
        process_id   TEXT NOT NULL,
        msg_id       TEXT NOT NULL,
        start        INTEGER NOT NULL,
        end          INTEGER NOT NULL,
        delivered_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_delivered_pid ON mcp_recall_delivered(process_id, msg_id);
      CREATE INDEX IF NOT EXISTS idx_mcp_delivered_at ON mcp_recall_delivered(delivered_at);
      CREATE TABLE IF NOT EXISTS mcp_calls_daily (
        day   TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  /**
   * T9b-5：踩坑库整理草稿表。
   * 选择新表而非 kv：每批一条、状态/载荷/卡片快照都能独立查询与逐批应用，
   * 645 张卡约 17 个批次，kv 单键会反复整串读写且难以按批更新。
   */
  ensurePitfallCleanupTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pitfall_cleanup_drafts (
        batch_id      TEXT PRIMARY KEY,
        run_id        TEXT NOT NULL,
        bucket        TEXT NOT NULL,
        payload_json  TEXT NOT NULL DEFAULT '{}',
        card_ids_json TEXT NOT NULL DEFAULT '[]',
        status        TEXT NOT NULL DEFAULT 'ready',
        created_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pitfall_drafts_run ON pitfall_cleanup_drafts(run_id, created_at ASC);
    `);
  }

  static open(dir) {
    return new Store(path.join(dir, 'mem0.db'));
  }

  migrate() {
    const v = this.db.prepare('PRAGMA user_version').get().user_version;
    if (v >= SCHEMA_VERSION) return;
    // v1：基础建表（空库与 v1 存量库都不会重复执行，语句本身也全部 IF NOT EXISTS）
    if (v < 1) this.db.exec(`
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

      -- 本机会话文件的增量游标
      CREATE TABLE IF NOT EXISTS file_cursors (
        path      TEXT PRIMARY KEY,
        source    TEXT NOT NULL,
        size      INTEGER NOT NULL,
        mtime_ms  INTEGER NOT NULL
      );

      -- 来源开关（是否保存）
      CREATE TABLE IF NOT EXISTS source_settings (
        source  TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);

      -- 用户删除过的会话。ZCode、DimCode 等把所有会话存在一个文件里，文件一变就会整体重读，
      -- 没有这张表的话，删掉的会话会被当成新会话再导入回来。
      -- 只有原会话的消息数超过删除时的数量（有了新消息）才重新备份。
      CREATE TABLE IF NOT EXISTS deleted_conversations (
        id          TEXT PRIMARY KEY,
        msg_count   INTEGER NOT NULL,
        deleted_at  INTEGER NOT NULL
      );
    `);
    // v2：conversations 补 10 列 + 推进事项 / 记忆卡表；逐列检查，任何状态重入都幂等
    if (v < 2) {
      const convColumns = [
        ['project_id', 'TEXT DEFAULT NULL'],
        ['summary', "TEXT NOT NULL DEFAULT ''"],
        ['decisions_json', "TEXT NOT NULL DEFAULT '[]'"],
        ['next_step', "TEXT NOT NULL DEFAULT ''"],
        ['original_title', 'TEXT DEFAULT NULL'],
        ['title_locked', 'INTEGER NOT NULL DEFAULT 0'],
        ['project_locked', 'INTEGER NOT NULL DEFAULT 0'],
        ['stripped_blocks', 'INTEGER NOT NULL DEFAULT 0'],
        ['ai_organized_at', 'INTEGER DEFAULT NULL'],
        ['ai_msg_watermark', 'INTEGER NOT NULL DEFAULT 0'],
        ['summary_locked', 'INTEGER NOT NULL DEFAULT 0'],
      ];
      for (const [col, ddl] of convColumns) this.ensureColumn('conversations', col, ddl);
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_conv_project ON conversations(project_id, updated_at DESC);

        CREATE TABLE IF NOT EXISTS projects (
          id             TEXT PRIMARY KEY,
          name           TEXT NOT NULL,
          state          TEXT NOT NULL DEFAULT '推进中',
          archived       INTEGER NOT NULL DEFAULT 0,
          workspace      TEXT DEFAULT NULL,
          progress       TEXT NOT NULL DEFAULT '',
          decisions_json TEXT NOT NULL DEFAULT '[]',
          rejected_json  TEXT NOT NULL DEFAULT '[]',
          next_step      TEXT NOT NULL DEFAULT '',
          created_at     INTEGER NOT NULL,
          updated_at     INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_proj_updated ON projects(archived, updated_at DESC);

        CREATE TABLE IF NOT EXISTS memories (
          id              TEXT PRIMARY KEY,
          group_name      TEXT NOT NULL,
          title           TEXT NOT NULL,
          body            TEXT NOT NULL,
          tags_json       TEXT NOT NULL DEFAULT '[]',
          source_ids_json TEXT NOT NULL DEFAULT '[]',
          origin_label    TEXT NOT NULL DEFAULT '手动录入',
          superseded      TEXT NOT NULL DEFAULT '',
          sort_order      INTEGER NOT NULL DEFAULT 0,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_mem_group ON memories(group_name, sort_order ASC, created_at ASC);

        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          title, body, tags_json, content='memories', content_rowid='rowid', tokenize='trigram'
        );
        CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, title, body, tags_json) VALUES (new.rowid, new.title, new.body, new.tags_json);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, title, body, tags_json) VALUES ('delete', old.rowid, old.title, old.body, old.tags_json);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, title, body, tags_json) VALUES ('delete', old.rowid, old.title, old.body, old.tags_json);
          INSERT INTO memories_fts(rowid, title, body, tags_json) VALUES (new.rowid, new.title, new.body, new.tags_json);
        END;
      `);
    }
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  /** PRAGMA table_info 检查后仅补缺失列（migrate 可重入） */
  ensureColumn(table, col, ddl) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---------- 设置 ----------
  isSourceEnabled(source) {
    const row = this.db.prepare('SELECT enabled FROM source_settings WHERE source = ?').get(source);
    return row ? !!row.enabled : true;
  }
  setSourceEnabled(source, enabled) {
    this.db.prepare('INSERT INTO source_settings(source, enabled) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET enabled = excluded.enabled')
      .run(source, enabled ? 1 : 0);
  }
  getKv(k) {
    const row = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(k);
    return row ? row.v : null;
  }
  setKv(k, v) {
    this.db.prepare('INSERT INTO kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  /** 设置项「不抓取 AI 执行记录」：默认开启；显式存 '0' 才关闭 */
  getSkipAgentTasksEnabled() {
    const v = this.getKv(SKIP_AGENT_TASKS_KV);
    return v === null || v === undefined ? true : String(v) !== '0';
  }
  setSkipAgentTasksEnabled(enabled) {
    const next = !!enabled;
    const cur = this.getSkipAgentTasksEnabled();
    this.setKv(SKIP_AGENT_TASKS_KV, next ? '1' : '0');
    // T10-fix P4：开关状态真的变了才推进代次；重开时重判键随之失效，保证无条件再判一次
    if (next !== cur) this.setKv(SKIP_AGENT_TASKS_GEN_KV, String(this.getSkipAgentTasksGeneration() + 1));
    return this.getSkipAgentTasksEnabled();
  }

  /** T10-fix P4：开关代次（kv 无记录视为 0） */
  getSkipAgentTasksGeneration() {
    const v = Number(this.getKv(SKIP_AGENT_TASKS_GEN_KV));
    return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
  }

  /** 读取一条 skipped 记录（不存在返回 null） */
  getSkippedConversation(id) {
    const row = this.db.prepare('SELECT * FROM skipped_conversations WHERE id = ?').get(String(id));
    return row ? { ...row } : null;
  }

  /**
   * 0.5.5 F2：一次性清掉 Claude Code 的文件游标，让已入库的旧会话按新解析规则重读。
   * 用 kv 标记保证只执行一次；返回本次是否执行。
   */
  migrateClaudeCleanV1() {
    if (this.getKv('claude_clean_v1')) return false;
    return this.tx(() => {
      this.db.prepare("DELETE FROM file_cursors WHERE source = 'claude-code'").run();
      this.setKv('claude_clean_v1', '1');
      return true;
    });
  }

  /**
   * 0.6.1：一次性清掉 DSH 的文件游标，让旧会话按新解析器重洗 thinking/tool_calls。
   * 墓碑由 upsert 拦截不复活；用 kv 标记保证只执行一次；返回本次是否执行。
   */
  migrateDshCleanV1() {
    if (this.getKv('dsh_clean_v1')) return false;
    return this.tx(() => {
      this.db.prepare("DELETE FROM file_cursors WHERE source = 'deepseek-harness'").run();
      this.setKv('dsh_clean_v1', '1');
      return true;
    });
  }

  /**
   * 第二批：DSH 解析器清洗 thinking/tool_calls 后，旧库里多出来的尾部还在。
   * 清一次 DSH 游标，并写入「待整理替换」标记；标记存在期间，DSH 的完整快照按完整替换写入
   * （更新正文并删掉多余尾部），一轮扫描全部成功后再清标记。
   * 用自己的 kv 标记保证只执行一次；已执行过 V1 的库同样会执行。
   */
  migrateDshCleanV2() {
    if (this.getKv('dsh_clean_v2')) return false;
    return this.tx(() => {
      this.db.prepare("DELETE FROM file_cursors WHERE source = 'deepseek-harness'").run();
      this.setKv('dsh_clean_v2', '1');
      this.setKv('dsh_replace_pending', '1');
      return true;
    });
  }

  /** DSH 一轮扫描全部成功后清除「待整理替换」标记 */
  clearDshReplacePending() {
    this.db.prepare("DELETE FROM kv WHERE k = 'dsh_replace_pending'").run();
  }

  // ---------- 文件游标 ----------
  getCursor(p) {
    return this.db.prepare('SELECT size, mtime_ms FROM file_cursors WHERE path = ?').get(p) || null;
  }
  setCursor(p, source, size, mtimeMs) {
    this.db.prepare(`INSERT INTO file_cursors(path, source, size, mtime_ms) VALUES (?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms`).run(p, source, size, Math.floor(mtimeMs));
  }

  /**
   * 写入/更新一个完整会话（幂等）。messages 为该会话目前的全部消息，按顺序。
   * 已存在的消息内容不变则跳过；末尾新增追加；内容变化则更新（网页端流式回答会变化）。
   * 返回 { changed, added }
   */
  upsertConversation(conv) {
    const { source, externalId, ingestMethod } = conv;
    if (!ALL_SOURCES.includes(source)) throw new Error(`unknown source: ${source}`);
    if (!externalId) throw new Error('externalId required');
    const id = hash(source, externalId);
    // capturedAt 是浏览器插件快照版本；旧版扩展不带时按原逻辑处理，不参与比较
    const snapshotAt = typeof conv.capturedAt === 'number' && Number.isFinite(conv.capturedAt) ? conv.capturedAt : null;
    const incomplete = conv.complete === false;
    let messages = (conv.messages || []).filter((m) => m && typeof m.content === 'string' && m.content.trim());
    return this.tx(() => {
      const existing = this.db.prepare(`SELECT id, title, title_locked, project_id, project_locked, summary_locked, stripped_blocks,
        original_title, snapshot_at, ai_kind, ai_msg_watermark FROM conversations WHERE id = ?`).get(id);
      // 来源文件中间有坏行：这是一份残缺快照。库里已有完整备份时整条不写（不覆盖、不截断），
      // 等文件修好后的完整读取再更新；库里还没有时照常写入（有总比没有好）。
      if (existing && incomplete) return { id, changed: false, added: 0, incomplete: true };
      // 旧快照后到：整条拒绝写入，绝不回退已确认的新版（比较与写入在同一事务里）
      if (existing && snapshotAt !== null && existing.snapshot_at != null && Number(existing.snapshot_at) > snapshotAt) {
        return { id, changed: false, added: 0, stale: true };
      }
      const skipEnabled = this.getSkipAgentTasksEnabled();
      // 新会话入库时的会话类型：默认由下方分类决定（restored 分支会预先给定）
      let newKind = null;
      if (!existing) {
        const tomb = this.db.prepare('SELECT msg_count FROM deleted_conversations WHERE id = ?').get(id);
        if (tomb) {
          if (messages.length <= tomb.msg_count) return { id, changed: false, added: 0, skipped: 'deleted' };
          this.db.prepare('DELETE FROM deleted_conversations WHERE id = ?').run(id);
        }
        // T9a-3 第 2 步：不管开关开关，先看以前跳过 / 清理过的记录
        const prior = this.db.prepare('SELECT * FROM skipped_conversations WHERE id = ?').get(id);
        if (prior) {
          if (prior.reason === 'restored') {
            // 用户主动恢复过：当作普通会话入库，只写 trivial / chat（agent_task 视为 chat）
            const cls = this._classifyKind(messages, conv);
            newKind = cls === 'agent_task' ? 'chat' : cls;
          } else if (prior.reason === 'manual_clean') {
            return { id, changed: false, added: 0, skipped: 'agent_task' };
          } else if (prior.reason === 'manual_delete') {
            // T10-3：批量删除时勾了「以后这些会话有新消息也不再抓取」：无论消息数都跳过
            return { id, changed: false, added: 0, skipped: 'manual_delete' };
          } else if (prior.reason === 'auto_ingest') {
            const userTurns = countUserTurns(messages);
            if (userTurns <= Number(prior.user_turns) || classifyConversation(messages, this.classifyOptions(conv)).kind === 'agent_task') {
              // 轮数没变多（同一份快照重读）或重判仍是执行记录：只刷新统计，不入库
              this.db.prepare(`UPDATE skipped_conversations SET user_turns = MAX(user_turns, ?), msg_count = MAX(msg_count, ?),
                skipped_at = ? WHERE id = ?`)
                .run(userTurns, messages.length, Date.now(), id);
              return { id, changed: false, added: 0, skipped: 'agent_task' };
            }
            // 出现足够多的真人追问 → 放开这一条，后续按普通会话入库
            this.db.prepare('DELETE FROM skipped_conversations WHERE id = ?').run(id);
          }
        }
        if (newKind === null && skipEnabled) {
          const cls = classifyConversation(messages, this.classifyOptions(conv));
          if (cls.kind === 'agent_task') {
            this._writeSkippedRow({
              id,
              source,
              sourceLocator: conv.sourceLocator,
              title: deriveTitle(messages) || '',
              firstLine: firstUserText(messages).slice(0, 120),
              userTurns: countUserTurns(messages),
              msgCount: messages.length,
              reason: 'auto_ingest',
            });
            return { id, changed: false, added: 0, skipped: 'agent_task' };
          }
          newKind = cls.kind;
        } else if (newKind === null) {
          const cls = classifyConversation(messages, this.classifyOptions(conv));
          newKind = cls.kind === 'agent_task' ? 'chat' : cls.kind;
        }
      }
      // 网页长对话常常只渲染最近一部分消息（往上滚才加载更早的）。
      // 这时上报的列表不是从第 0 条开始的，要先和已存的对齐，避免覆盖掉前面的内容。
      if (existing && conv.align && messages.length) {
        const same = (a, b) => a && b && a.role === b.role && a.content === b.content;
        // 流式对齐：只记「候选起点 -> 已连续匹配条数」，不把旧正文整段读进内存。
        // 选与快照连续重合最长的位置对齐（内容可能重复，如多次“继续”，不能只取第一个相同的）
        const runs = new Map();
        let k = -1; let best = 0; let storedLen = 0;
        const rows = this.db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY seq').iterate(id);
        for (const row of rows) {
          const i = storedLen++;
          for (const [start, n] of runs) {
            const next = i - start;
            if (next < messages.length && same(row, messages[next])) {
              const len = n + 1;
              runs.set(start, len);
              if (len > best) { best = len; k = start; }
            } else {
              runs.delete(start);
            }
          }
          if (same(row, messages[0])) {
            runs.set(i, 1);
            if (best < 1) { best = 1; k = i; }
          }
        }
        const prefixRows = (limit) => this.db.prepare(`SELECT role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY seq${limit ? ' LIMIT ?' : ''}`)
          .all(...(limit ? [id, limit] : [id]))
          .map((r) => ({ role: r.role, content: r.content, createdAt: r.created_at ?? undefined }));
        if (storedLen && k !== 0) {
          if (k > 0) {
            messages = prefixRows(k).concat(messages);
          } else {
            // 完全没有重叠（快照首条在已存消息里找不到）：快照整体是已存内容之后的新消息，按位置全部追加。
            // 不能按文本去重：两轮都回“好的”这类同文的新消息也是独立的消息。
            messages = prefixRows(0).concat(messages);
          }
          conv = { ...conv, authoritative: false };
        }
      }
      const times = messages.map((m) => m.createdAt).filter(Number.isFinite);
      const createdAt = conv.createdAt ?? (times.length ? Math.min(...times) : Date.now());
      const updatedAt = conv.updatedAt ?? (times.length ? Math.max(...times) : Date.now());
      let title = (conv.title || deriveTitle(messages) || '').slice(0, 300);
      // 手动改过标题：保留库内标题，忽略采集器重新推算的标题
      if (existing && existing.title_locked === 1) title = existing.title || '';
      // 原始首句：首次插入时记录（显式传入优先，否则 deriveTitle / title），之后不再改动
      const incomingOriginal = conv.originalTitle === undefined || conv.originalTitle === null
        ? ''
        : String(conv.originalTitle).slice(0, 300);
      const originalTitle = existing
        ? (existing.original_title == null ? null : existing.original_title)
        : (incomingOriginal || String(deriveTitle(messages) || title || '').slice(0, 300)) || null;
      // 采集侧剥离块数量单调不减：重新采集到更少的旧统计不应该把已有值改小
      const strippedBlocks = Math.max(
        existing ? Number(existing.stripped_blocks) || 0 : 0,
        Number(conv.strippedBlocks) || 0,
      );
      let projectId = existing && existing.project_id != null ? existing.project_id : null;
      if (!existing) {
        // 新会话：只有普通会话才按工作区自动归属（短会话 / 执行记录不挂靠）；显式传入的 projectId 仅在未命中时兜底
        const matched = newKind === 'chat' && conv.workspace ? this.matchProjectByWorkspace(conv.workspace) : null;
        projectId = matched ? matched.id : (conv.projectId || null);
        this.db.prepare(`INSERT INTO conversations(id, source, external_id, title, url, workspace, created_at, updated_at, message_count, ingest_method,
          original_title, stripped_blocks, project_id, snapshot_at, ai_kind)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`).run(id, source, externalId, title, conv.url || null, conv.workspace || null,
          createdAt, updatedAt, ingestMethod, originalTitle, strippedBlocks, projectId, snapshotAt, newKind || 'chat');
      } else if (existing.project_locked === 1) {
        // 已静默锁定：保留库内 project_id，不做工作区自动覆盖
      } else if (conv.projectId !== undefined) {
        // 内部路径显式指定归属
        projectId = conv.projectId || null;
      } else if (!projectId && (conv.workspace || existing.workspace) && (existing.ai_kind || 'chat') === 'chat') {
        // 未静默锁定、尚未关联且当前是普通会话：工作区命中活跃事项时自动关联
        const matched = this.matchProjectByWorkspace(conv.workspace || existing.workspace);
        if (matched) projectId = matched.id;
      }
      // 旧正文逐行比较，比较完即丢，不把整段历史读进内存；行数在迭代中顺带统计
      let changed = !existing;
      let contentChanged = false; // 真正的消息新增/改动/截断（用于清零 AI 整理失败计数）
      let added = 0;
      let oldCount = 0;
      const ins = this.db.prepare('INSERT INTO messages(id, conversation_id, seq, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)');
      // 网页流式回复更新时来源通常不带 createdAt：保留首次入库的时间，不要清成 NULL
      const upd = this.db.prepare('UPDATE messages SET role = ?, content = ?, created_at = COALESCE(?, created_at) WHERE conversation_id = ? AND seq = ?');
      const oldIter = this.db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY seq').iterate(id);
      for (const prev of oldIter) {
        const m = messages[oldCount];
        if (m && (prev.content !== m.content || prev.role !== m.role)) {
          upd.run(m.role, m.content, m.createdAt ?? null, id, oldCount);
          changed = true;
          contentChanged = true;
        }
        oldCount++;
      }
      for (let seq = oldCount; seq < messages.length; seq++) {
        const m = messages[seq];
        // 网页消息不带时间戳：按备份时刻记，首页「今日新增」才能统计到
        ins.run(hash(id, String(seq)), id, seq, m.role, m.content, m.createdAt ?? (ingestMethod === 'browser-extension' ? Date.now() : null));
        added++;
        changed = true;
        contentChanged = true;
      }
      // 网页端会话被截断/编辑重发时删掉多余尾部；
      // Claude Code 每次读到的是完整快照，0.5.5 起解析规则会过滤掉工具内容，变短时同步删掉旧行。
      // DSH 在「待整理替换」标记期间，完整快照也按完整替换处理（删掉清洗迁移残留的旧尾部）。
      // 其它本地来源（工具可能自行清理旧记录）和网页 align 路径保持原行为，不做截断。
      const dshFullReplace = source === 'deepseek-harness' && !incomplete
        && this.getKv('dsh_replace_pending') === '1';
      if (oldCount > messages.length && (conv.authoritative || dshFullReplace || (source === 'claude-code' && !conv.align))) {
        this.db.prepare('DELETE FROM messages WHERE conversation_id = ? AND seq >= ?').run(id, messages.length);
        changed = true;
        contentChanged = true;
      }
      // T9a-3：已入库会话的 ai_kind 状态机（绝不在采集中删除会话）
      const finalCount = this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(id).n;
      if (existing) {
        const curKind = existing.ai_kind || 'chat';
        const locked = Number(existing.title_locked) === 1
          || Number(existing.project_locked) === 1
          || Number(existing.summary_locked) === 1;
        const cls = classifyConversation(messages, { source, strippedBlocks });
        let nextKind = curKind;
        if (curKind === 'trivial') {
          // trivial 变长（不再是极短寒暄）→ chat，进入正常整理；锁定时也允许这一条
          if (cls.kind !== 'trivial') nextKind = 'chat';
        } else if (!locked && curKind === 'chat') {
          // 开关开时重算；判为执行记录只改 ai_kind，绝不删除
          if (skipEnabled && cls.kind === 'agent_task') nextKind = 'agent_task';
        } else if (!locked && curKind === 'agent_task') {
          // 只有新增的后续用户消息里出现「实质」且整段重判为 chat 才改回 chat
          const newUsers = messages.slice(Math.min(oldCount, messages.length))
            .filter((m) => m && m.role === 'user')
            .map((m) => m.content);
          if (newUsers.some((text) => isFollowupSubstantive(text)) && cls.kind === 'chat') nextKind = 'chat';
        }
        if (nextKind !== curKind) {
          this.db.prepare('UPDATE conversations SET ai_kind = ? WHERE id = ?').run(nextKind, id);
        }
        if (nextKind === 'trivial') {
          // T9a-4：极短会话不调模型、不建事项；水位直接推进到当前消息数，标记已整理、不计失败
          this.db.prepare(`UPDATE conversations SET ai_msg_watermark = MAX(COALESCE(ai_msg_watermark, 0), ?),
            ai_organized_at = COALESCE(ai_organized_at, ?), ai_fail_count = 0 WHERE id = ?`)
            .run(finalCount, Date.now(), id);
        } else if (nextKind === 'agent_task') {
          // 执行记录不整理：水位直接推进到当前消息数（不写 ai_organized_at，便于以后回到 chat 时仍可整理）
          this.db.prepare('UPDATE conversations SET ai_msg_watermark = MAX(COALESCE(ai_msg_watermark, 0), ?) WHERE id = ?')
            .run(finalCount, id);
        }
      } else if (newKind === 'trivial') {
        // 新入库的极短会话：直接标记已整理，后台整理不会捞到它
        this.db.prepare(`UPDATE conversations SET ai_msg_watermark = ?, ai_organized_at = ?, ai_fail_count = 0 WHERE id = ?`)
          .run(finalCount, Date.now(), id);
      }
      const projectChanged = (!existing ? !!projectId : (existing.project_id == null ? null : existing.project_id) !== projectId);
      // 剥离块统计变大（同一会话重新采集到更多降噪块）也算需要落库的变更，但不影响 changed 语义
      const strippedGrew = strippedBlocks > (existing ? Number(existing.stripped_blocks) || 0 : 0);
      // 会话内容真的变化了：清空整理失败计数，让更新过的会话能重新尝试；
      // 仅改标题/归属/剥离统计不算内容变化，不重置计数。
      const failReset = contentChanged ? ', ai_fail_count = 0' : '';
      if (changed || projectChanged || strippedGrew) {
        // title_locked=1 时 title 已在上面换成库内值，这里写回不会产生改动
        this.db.prepare(`UPDATE conversations SET title = COALESCE(NULLIF(?, ''), title), url = COALESCE(?, url),
          workspace = COALESCE(?, workspace), updated_at = MAX(COALESCE(updated_at,0), ?), message_count = ?,
          project_id = ?, original_title = COALESCE(original_title, ?), stripped_blocks = MAX(COALESCE(stripped_blocks, 0), ?)${failReset} WHERE id = ?`)
          .run(title, conv.url || null, conv.workspace || null, updatedAt, finalCount, projectId, originalTitle, strippedBlocks, id);
      }
      // 新快照版本总是记录（即使内容没变）；旧版扩展不带 capturedAt 时不更新
      if (snapshotAt !== null) {
        this.db.prepare('UPDATE conversations SET snapshot_at = ? WHERE id = ?').run(snapshotAt, id);
      }
      return incomplete ? { id, changed, added, incomplete: true } : { id, changed, added };
    });
  }

  /** classifyConversation 的公共入参：来源 + 本轮剥离块数（取单调不减后的值） */
  classifyOptions(conv) {
    return { source: conv && conv.source, strippedBlocks: Number(conv && conv.strippedBlocks) || 0 };
  }

  /** 只返回 kind（含 agent_task），供 restored / 开关支路判断 */
  _classifyKind(messages, conv) {
    return classifyConversation(messages, this.classifyOptions(conv)).kind;
  }

  /** 写入/更新一条 skipped 记录（采集自动跳过、用户清理、恢复共用同一套字段） */
  _writeSkippedRow({ id, source, sourceLocator, title, firstLine, userTurns, msgCount, reason, projectId, backupFile, skippedAt }) {
    this.db.prepare(`INSERT INTO skipped_conversations(id, source, source_locator, title, first_line, user_turns, msg_count,
      reason, project_id, backup_file, skipped_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET source = excluded.source, source_locator = excluded.source_locator,
        title = excluded.title, first_line = excluded.first_line, user_turns = excluded.user_turns,
        msg_count = excluded.msg_count, reason = excluded.reason, project_id = excluded.project_id,
        backup_file = excluded.backup_file, skipped_at = excluded.skipped_at`)
      .run(id, source == null ? null : String(source), sourceLocator == null ? null : String(sourceLocator),
        title == null ? null : String(title), firstLine == null ? null : String(firstLine),
        Number(userTurns) || 0, Number(msgCount) || 0, String(reason), projectId == null ? null : String(projectId),
        backupFile == null ? null : String(backupFile),
        Number.isFinite(Number(skippedAt)) && Number(skippedAt) > 0 ? Number(skippedAt) : Date.now());
  }

  /** 已跳过列表（设置页）：只列采集自动跳过与用户清理，支持分页 */
  listSkippedConversations({ limit = 20, offset = 0 } = {}) {
    const n = Math.max(1, Math.min(Math.trunc(Number(limit) || 20), 200));
    const off = Math.max(0, Math.trunc(Number(offset) || 0));
    return this.db.prepare(`SELECT id, source, source_locator, title, first_line, user_turns, msg_count,
      reason, project_id, backup_file, skipped_at FROM skipped_conversations
      WHERE reason IN ('auto_ingest', 'manual_clean', 'manual_delete')
      ORDER BY skipped_at DESC, id ASC LIMIT ? OFFSET ?`).all(n, off).map(skippedRow);
  }

  countSkippedConversations() {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM skipped_conversations
      WHERE reason IN ('auto_ingest', 'manual_clean', 'manual_delete')`).get();
    return Number(row && row.n) || 0;
  }

  /** 记录页状态条：当前来源范围内的短会话 / 执行记录条数 */
  conversationKindCounts({ sources } = {}) {
    const where = ['c.title_locked = 0 AND c.project_locked = 0 AND c.summary_locked = 0'];
    const args = [];
    if (sources && sources.length) {
      where.push(`c.source IN (${sources.map(() => '?').join(',')})`);
      args.push(...sources);
    }
    // T10-fix P5：口径与清理预览一致——锁定会话不算；开关关闭时不再提示待清理
    const showAgent = this.getSkipAgentTasksEnabled();
    const row = this.db.prepare(`SELECT
      SUM(CASE WHEN COALESCE(c.ai_kind, 'chat') = 'trivial' THEN 1 ELSE 0 END) AS trivial,
      SUM(CASE WHEN COALESCE(c.ai_kind, 'chat') = 'agent_task' THEN 1 ELSE 0 END) AS agent_task
      FROM conversations c ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).get(...args);
    return {
      trivial: Number(row && row.trivial) || 0,
      agentTask: showAgent ? Number(row && row.agent_task) || 0 : 0,
    };
  }

  /**
   * 清理预览（只读）：ai_kind='agent_task' ∪ 全部 chat 重跑分类得到 agent_task 的会话。
   * 排除任一锁定、排除 skipped_conversations 里已有的 id（含 restored）。
   * 会话多时每 15ms 让出一次事件循环，避免卡住主线程。
   */
  async previewAgentTaskCleanup() {
    // T10-fix P5：开关关闭时「待清理」不再存在（列表里已经直出这些会话），预览同步清空
    if (!this.getSkipAgentTasksEnabled()) return [];
    const rows = this.db.prepare(`SELECT c.id, c.source, c.title, c.project_id, c.updated_at, c.message_count, c.stripped_blocks,
        COALESCE(c.ai_kind, 'chat') AS ai_kind
      FROM conversations c
      WHERE c.title_locked = 0 AND c.project_locked = 0 AND c.summary_locked = 0
        AND NOT EXISTS (SELECT 1 FROM skipped_conversations s WHERE s.id = c.id)
      ORDER BY c.updated_at DESC, c.id ASC`).all();
    const firstUser = this.db.prepare(`SELECT content FROM messages
      WHERE conversation_id = ? AND role = 'user' ORDER BY seq LIMIT 1`);
    const msgStmt = this.db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY seq');
    const out = [];
    let sliceStart = Date.now();
    const maybeYield = async () => {
      if (Date.now() - sliceStart < 15) return;
      await new Promise((r) => setImmediate(r));
      sliceStart = Date.now();
    };
    for (const row of rows) {
      await maybeYield();
      let candidate = row.ai_kind === 'agent_task';
      if (!candidate && row.ai_kind === 'chat') {
        const messages = msgStmt.all(row.id).map((m) => ({ role: m.role, content: String(m.content == null ? '' : m.content) }));
        candidate = classifyConversation(messages, {
          source: row.source,
          strippedBlocks: Number(row.stripped_blocks) || 0,
        }).kind === 'agent_task';
      }
      if (!candidate) continue;
      const first = firstUser.get(row.id);
      out.push({
        id: row.id,
        source: row.source,
        title: row.title || '',
        firstLine: String(first && first.content || '').trim().slice(0, 120),
        messageCount: Number(row.message_count) || 0,
        projectId: row.project_id == null ? null : row.project_id,
        updatedAt: Number(row.updated_at) || 0,
      });
    }
    return out;
  }

  // ---------- T10-2：已入库会话按新规则重判（只改标记，不删除） ----------
  /** 已写入的判定规则版本（kv 无记录视为 0 = 从没重判过） */
  getClassifyRulesVersion() {
    const v = Number(this.getKv(CLASSIFY_VERSION_KV));
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  needsClassifyRecheck() {
    if (this.getClassifyRulesVersion() < CLASSIFY_RULES_VERSION) return true;
    // T10-fix P4：开关代次变了（重新打开）也要再跑一次，即使规则版本没变
    return this.getClassifyRecheckGeneration() !== this.getSkipAgentTasksGeneration();
  }

  /** 上次重判时记录的开关代次 */
  getClassifyRecheckGeneration() {
    const v = Number(this.getKv(CLASSIFY_RECHECK_GEN_KV));
    return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
  }

  /** 当前待清理候选数（ai_kind='agent_task'；T10-fix P5：与清理预览同口径，排除锁定与关闭开关的情况） */
  countAgentTaskCandidates() {
    if (!this.getSkipAgentTasksEnabled()) return 0;
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM conversations
      WHERE COALESCE(ai_kind, 'chat') = 'agent_task'
        AND title_locked = 0 AND project_locked = 0 AND summary_locked = 0`).get();
    return Number(row && row.n) || 0;
  }

  /**
   * 按当前规则重判已入库的 chat 会话。只改 ai_kind 标记（agent_task = 清理候选），绝不删除：
   * - 排除任一锁定（用户手动改过标题 / 归属 / 摘要）与 skipped_conversations 里的 id（含 restored）；
   * - trivial / agent_task 都推进整理水位，与采集时的状态机保持一致；
   * - 每批 ≤ batchSize（默认 200）后让出一次事件循环，不阻塞界面；
   * - 全部跑完才写入 kv 版本号；中途退出（没写版本）下次启动会重跑，重复标记无副作用。
   * 返回 { ran, version, scanned, agentTask, trivial, notice }。
   */
  async reclassifyStoredConversations({ batchSize = 200, onBatch = null } = {}) {
    const version = CLASSIFY_RULES_VERSION;
    if (!this.needsClassifyRecheck()) {
      return { ran: false, version, scanned: 0, markedAgent: 0, markedTrivial: 0, agentTask: 0, notice: false };
    }
    // 用户关掉了「不抓取 AI 执行记录」：此时不应把会话标成执行记录，等重新开启时再跑
    if (!this.getSkipAgentTasksEnabled()) {
      return { ran: false, version, reason: 'disabled', scanned: 0, markedAgent: 0, markedTrivial: 0, agentTask: 0, notice: false };
    }
    const size = Math.max(1, Math.min(Math.trunc(Number(batchSize) || 200), 200));
    const rows = this.db.prepare(`SELECT c.id, c.source, c.stripped_blocks
      FROM conversations c
      WHERE COALESCE(c.ai_kind, 'chat') = 'chat'
        AND c.title_locked = 0 AND c.project_locked = 0 AND c.summary_locked = 0
        AND NOT EXISTS (SELECT 1 FROM skipped_conversations s WHERE s.id = c.id)
      ORDER BY c.updated_at DESC, c.id ASC`).all();
    const msgStmt = this.db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY seq');
    const cntStmt = this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?');
    const setAgent = this.db.prepare(`UPDATE conversations SET ai_kind = 'agent_task',
      ai_msg_watermark = MAX(COALESCE(ai_msg_watermark, 0), ?) WHERE id = ?`);
    const setTrivial = this.db.prepare(`UPDATE conversations SET ai_kind = 'trivial',
      ai_msg_watermark = MAX(COALESCE(ai_msg_watermark, 0), ?), ai_organized_at = COALESCE(ai_organized_at, ?),
      ai_fail_count = 0 WHERE id = ?`);
    let scanned = 0;
    let markedAgent = 0;
    let markedTrivial = 0;
    for (let i = 0; i < rows.length; i += size) {
      const batch = rows.slice(i, i + size);
      const nextAgent = [];
      const nextTrivial = [];
      for (const row of batch) {
        scanned++;
        let kind = 'chat';
        try {
          const messages = msgStmt.all(row.id)
            .map((m) => ({ role: m.role, content: String(m.content == null ? '' : m.content) }));
          kind = classifyConversation(messages, {
            source: row.source,
            strippedBlocks: Number(row.stripped_blocks) || 0,
          }).kind;
        } catch {
          kind = 'chat'; // 单条数据异常不影响整轮重判
        }
        if (kind === 'agent_task') nextAgent.push(row.id);
        else if (kind === 'trivial') nextTrivial.push(row.id);
      }
      if (nextAgent.length || nextTrivial.length) {
        this.tx(() => {
          for (const id of nextAgent) setAgent.run(Number(cntStmt.get(id).n) || 0, id);
          for (const id of nextTrivial) setTrivial.run(Number(cntStmt.get(id).n) || 0, Date.now(), id);
        });
        markedAgent += nextAgent.length;
        markedTrivial += nextTrivial.length;
      }
      if (typeof onBatch === 'function') onBatch(batch.length, i / size);
      // 让出事件循环：界面不因为重判卡住（最后一批之后不用让）
      if (i + size < rows.length) await new Promise((r) => setImmediate(r));
    }
    this.setKv(CLASSIFY_VERSION_KV, String(version));
    // T10-fix P4：记下本次重判对应的开关代次，重新打开开关后才会再判一次
    this.setKv(CLASSIFY_RECHECK_GEN_KV, String(this.getSkipAgentTasksGeneration()));
    const agentTask = this.countAgentTaskCandidates();
    // 同一版本只提示一次；N=0 不提示也不记版本，之后出现了仍会提示
    const notice = agentTask > 0 && Number(this.getKv(CLASSIFY_NOTICE_KV) || 0) !== version;
    if (notice) this.setKv(CLASSIFY_NOTICE_KV, String(version));
    return { ran: true, version, scanned, markedAgent, markedTrivial, agentTask, notice };
  }

  /** 取出所选会话（含全部消息），供 T9a-5 清理与 T10-3 批量删除共用；skipLocked 时跳过任一锁定会话 */
  _collectConversationPicks(ids, { skipLocked = false } = {}) {
    const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x == null ? '' : x)).filter(Boolean))];
    const picks = [];
    for (const id of wanted) {
      const conv = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
      if (!conv) continue;
      if (skipLocked && (Number(conv.title_locked) === 1 || Number(conv.project_locked) === 1 || Number(conv.summary_locked) === 1)) continue;
      const messages = this.db.prepare(`SELECT seq, role, content, created_at FROM messages
        WHERE conversation_id = ? ORDER BY seq`).all(id)
        .map((m) => ({ seq: m.seq, role: m.role, content: m.content, createdAt: m.created_at }));
      picks.push({ ...conv, messages });
    }
    return picks;
  }

  /**
   * 导出所选会话完整 JSON 到 <数据目录>/backups/<prefix>-<时间戳>-<随机>.json 并回读校验条数。
   * 校验不一致直接抛错，调用方必须停下、不得继续删除（T9a-5 清理 / T10-3 批量删除共用）。
   * T10-fix P11：文件名带随机后缀（同一毫秒两次删除不会互相覆盖），每种前缀只保留最近 BACKUP_KEEP 份。
   */
  _exportConversationsBackup(picks, { prefix, version, action = '清理' } = {}) {
    const dir = path.join(dataDir(), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFile = `${prefix}-${stamp}-${crypto.randomBytes(3).toString('hex')}.json`;
    const fullPath = path.join(dir, backupFile);
    const payload = {
      version,
      exportedAt: new Date().toISOString(),
      conversations: picks,
    };
    fs.writeFileSync(fullPath, JSON.stringify(payload, null, 2), 'utf8');
    // 回读校验：会话条数与消息条数必须与导出前完全一致，否则中止、不删
    const check = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const expectedMsgs = picks.reduce((n, c) => n + c.messages.length, 0);
    const checkConvs = Array.isArray(check.conversations) ? check.conversations.length : -1;
    const checkMsgs = Array.isArray(check.conversations)
      ? check.conversations.reduce((n, c) => n + (Array.isArray(c.messages) ? c.messages.length : 0), 0)
      : -1;
    if (checkConvs !== picks.length || checkMsgs !== expectedMsgs) {
      throw new Error(`备份校验失败：会话或消息条数不一致，已中止${action}`);
    }
    this._pruneBackups(dir, prefix);
    return backupFile;
  }

  /**
   * T10-fix P11：同前缀的备份只保留最近 BACKUP_KEEP 份（按修改时间，最旧先删）。
   * 清理是尽力而为：删不掉（被占用/权限）不影响本次删除，下次再试。
   */
  _pruneBackups(dir, prefix, keep = BACKUP_KEEP) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.startsWith(`${prefix}-`) && n.endsWith('.json'));
    } catch {
      return;
    }
    if (names.length <= keep) return;
    const aged = [];
    for (const n of names) {
      try {
        aged.push({ n, t: fs.statSync(path.join(dir, n)).mtimeMs });
      } catch {
        // 刚被别的进程删掉：忽略
      }
    }
    aged.sort((a, b) => a.t - b.t);
    for (const { n } of aged.slice(0, Math.max(0, aged.length - keep))) {
      try { fs.unlinkSync(path.join(dir, n)); } catch { /* 尽力而为 */ }
    }
  }

  /**
   * 用户确认清理执行记录（T9a-5）：
   * 1. 先导出所选会话完整 JSON 到 <数据目录>/backups/agent-tasks-<时间戳>.json 并回读校验条数；
   * 2. 单事务删 messages / conversations（FTS 由触发器同步），写 skipped(reason='manual_clean')；
   * 3. 任何一步失败整体回滚，不删任何事项、踩坑卡或记忆。
   * 队列的 pause/resume 由 index.js 编排，本方法只负责数据与备份。
   */
  async cleanupAgentTasks(ids) {
    // 预览已排除锁定会话；这里再防一层，避免直接传 id 绕过界面锁
    const picks = this._collectConversationPicks(ids, { skipLocked: true });
    if (!picks.length) return { deleted: 0, backupFile: '' };
    const backupFile = this._exportConversationsBackup(picks, {
      prefix: 'agent-tasks', version: 'mem0-agent-tasks-backup-v1', action: '清理',
    });

    const now = Date.now();
    const insSkip = this.db.prepare(`INSERT INTO skipped_conversations(id, source, source_locator, title, first_line,
      user_turns, msg_count, reason, project_id, backup_file, skipped_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'manual_clean', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET source = excluded.source, source_locator = excluded.source_locator,
        title = excluded.title, first_line = excluded.first_line, user_turns = excluded.user_turns,
        msg_count = excluded.msg_count, reason = 'manual_clean', project_id = excluded.project_id,
        backup_file = excluded.backup_file, skipped_at = excluded.skipped_at`);
    const priorLocator = this.db.prepare('SELECT source_locator FROM skipped_conversations WHERE id = ?');
    this.tx(() => {
      const delMsgs = this.db.prepare('DELETE FROM messages WHERE conversation_id = ?');
      const delConv = this.db.prepare('DELETE FROM conversations WHERE id = ?');
      for (const c of picks) {
        const prior = priorLocator.get(c.id);
        const locator = c.url || (prior && prior.source_locator) || null;
        delMsgs.run(c.id);
        delConv.run(c.id);
        insSkip.run(c.id, c.source, locator, c.title || '',
          firstUserText(c.messages).slice(0, 120), countUserTurns(c.messages), c.messages.length,
          c.project_id == null ? null : c.project_id, backupFile, now);
      }
    });
    return { deleted: picks.length, backupFile };
  }

  /**
   * 恢复抓取（T9a-6）：skipped 行不删，reason 改为 'restored'，同时清墓碑。
   * - manual_clean / manual_delete 且备份文件还能找到该会话：从备份直接写回 conversations / messages，不删 file_cursors；
   * - 网页来源：只改状态，前端提示在网页上重新打开这段对话；
   * - 本机来源：删除 source_locator 对应的 file_cursors 行，由 index.js 随后触发一次扫描。
   */
  restoreSkipped(id) {
    const sid = String(id == null ? '' : id).trim();
    return this.tx(() => {
      if (!sid) return { restored: 'none' };
      const row = this.db.prepare('SELECT * FROM skipped_conversations WHERE id = ?').get(sid);
      if (!row) return { restored: 'none' };
      if (row.reason === 'restored') return { restored: 'none' };
      this.db.prepare("UPDATE skipped_conversations SET reason = 'restored', skipped_at = ? WHERE id = ?").run(Date.now(), sid);
      this.db.prepare('DELETE FROM deleted_conversations WHERE id = ?').run(sid);
      if ((row.reason === 'manual_clean' || row.reason === 'manual_delete') && row.backup_file) {
        if (this._restoreConversationFromBackup(row)) {
          return { restored: 'backup', source: row.source || '' };
        }
      }
      if (isWebSource(row.source)) return { restored: 'web', source: row.source || '' };
      if (row.source_locator && String(row.source_locator).trim()) {
        this.db.prepare('DELETE FROM file_cursors WHERE path = ?').run(String(row.source_locator));
        return { restored: 'rescan', source: row.source || '', cursorDeleted: true };
      }
      return { restored: 'rescan', source: row.source || '', cursorDeleted: false };
    });
  }

  /**
   * 从 <数据目录>/backups/<backup_file> 里找到该会话并写回（必须在调用方事务内）。
   * 只按会话 id 精确匹配；会话已存在、备份缺失或解析失败返回 false（由调用方退回扫描路径）。
   */
  _restoreConversationFromBackup(row) {
    const name = path.basename(String(row.backup_file));
    if (!name || name !== String(row.backup_file)) return false;
    const file = path.join(dataDir(), 'backups', name);
    let pack = null;
    try { pack = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return false; }
    if (!pack || !Array.isArray(pack.conversations)) return false;
    const conv = pack.conversations.find((c) => c && String(c.id) === String(row.id));
    if (!conv) return false;
    if (this.db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(row.id)) return true;
    const messages = (Array.isArray(conv.messages) ? conv.messages : [])
      .filter((m) => m && typeof m.content === 'string')
      .map((m, i) => ({
        seq: Number.isFinite(Number(m.seq)) ? Number(m.seq) : i,
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content,
        createdAt: Number.isFinite(Number(m.createdAt)) ? Number(m.createdAt) : null,
      }))
      .sort((a, b) => a.seq - b.seq);
    // 恢复后永远按普通会话处理：ai_kind 只取 trivial / chat（agent_task 视为 chat）
    const kind = classifyConversation(messages, {
      source: conv.source || row.source || '',
      strippedBlocks: Number(conv.stripped_blocks) || 0,
    }).kind;
    const aiKind = kind === 'trivial' ? 'trivial' : 'chat';
    const cols = this.db.prepare('PRAGMA table_info(conversations)').all()
      .map((c) => c.name)
      .filter((c) => c !== 'ai_kind');
    const values = cols.map((c) => (conv[c] === undefined ? null : conv[c]));
    this.db.prepare(`INSERT INTO conversations(${cols.join(', ')}, ai_kind)
      VALUES (${cols.map(() => '?').join(', ')}, ?)`).run(...values, aiKind);
    const insMsg = this.db.prepare(`INSERT INTO messages(id, conversation_id, seq, role, content, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (const m of messages) {
      insMsg.run(hash(String(row.id), String(m.seq)), row.id, m.seq, m.role, m.content, m.createdAt);
    }
    this.db.prepare(`UPDATE conversations SET message_count = ?, ai_kind = ?, ai_fail_count = 0 WHERE id = ?`)
      .run(messages.length, aiKind, row.id);
    if (aiKind === 'trivial') {
      this.db.prepare('UPDATE conversations SET ai_msg_watermark = ?, ai_organized_at = ? WHERE id = ?')
        .run(messages.length, Date.now(), row.id);
    }
    return true;
  }

  // ---------- 查询 ----------
  /**
   * 会话列表：支持来源 / 事项 / 时间过滤，返回记录页与详情页需要的全部字段。
   * first_prompt 为首条提问的简短预览（空白折叠后截断），供无 summary 时展示副标题。
   */
  listConversations({ sources, projectId, limit = 300, offset = 0, since, until, aiKind } = {}) {
    const where = [];
    const args = [];
    if (sources && sources.length) {
      where.push(`c.source IN (${sources.map(() => '?').join(',')})`);
      args.push(...sources);
    }
    if (projectId !== undefined && projectId !== null) {
      where.push('c.project_id = ?'); args.push(projectId);
    }
    if (since) { where.push('c.updated_at >= ?'); args.push(since); }
    if (until) { where.push('c.updated_at <= ?'); args.push(until); }
    // 记录页：默认隐藏短会话与执行记录；show-trivial 时只隐藏执行记录。其它调用方不传则保持全量
    // T10-fix P4：用户关掉「不抓取 AI 执行记录」后不再过滤 agent_task（已标的会话照常显示）
    const showAgent = !this.getSkipAgentTasksEnabled();
    if (aiKind === 'visible') {
      where.push(showAgent
        ? "COALESCE(c.ai_kind, 'chat') <> 'trivial'"
        : "COALESCE(c.ai_kind, 'chat') NOT IN ('trivial', 'agent_task')");
    } else if (aiKind === 'with-trivial') {
      if (!showAgent) where.push("COALESCE(c.ai_kind, 'chat') <> 'agent_task'");
    }
    const sql = `SELECT c.id, c.source, c.title, c.original_title, c.url, c.workspace, c.created_at, c.updated_at,
        c.message_count, c.ingest_method, c.project_id, c.summary, c.decisions_json, c.next_step, c.stripped_blocks,
        COALESCE(c.ai_kind, 'chat') AS ai_kind,
        (SELECT m.content FROM messages m WHERE m.conversation_id = c.id
          ORDER BY (m.role = 'user') DESC, m.seq LIMIT 1) AS first_prompt
      FROM conversations c ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY c.updated_at DESC LIMIT ? OFFSET ?`;
    return this.db.prepare(sql).all(...args, Math.min(limit, 500), offset).map((r) => ({
      ...r,
      first_prompt: String(r.first_prompt || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    }));
  }

  /**
   * 手动编辑会话元数据（前端胶囊切换 / 编辑框保存）：
   *   title      → 更新标题并静默置 title_locked = 1
   *   projectId  → 更新归属（含 null 取消关联）并静默置 project_locked = 1，同步刷新事项 updated_at
   *   summary / decisions / nextStep 同步写入
   * 返回最新会话行，会话不存在时返回 null。
   */
  updateConversationMeta(id, patch = {}) {
    const p = patch && typeof patch === 'object' ? patch : {};
    return this.tx(() => {
      const existing = this.db.prepare('SELECT id, title, project_id FROM conversations WHERE id = ?').get(id);
      if (!existing) return null;
      const sets = [];
      const args = [];
      if (p.title !== undefined) {
        const nextTitle = String(p.title == null ? '' : p.title).slice(0, 300);
        if (nextTitle && nextTitle !== existing.title) {
          // 首次手动改标题：把采集阶段的旧标题存进 original_title（已有则保留最早的首句）
          sets.push('original_title = COALESCE(NULLIF(original_title, \'\'), ?)');
          args.push(String(existing.title || '').slice(0, 300));
          sets.push('title = ?');
          args.push(nextTitle);
          sets.push('title_locked = 1');
        }
      }
      if (p.projectId !== undefined) {
        const nextProject = p.projectId || null;
        sets.push('project_id = ?');
        args.push(nextProject);
        sets.push('project_locked = 1');
        if (nextProject) this.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(Date.now(), nextProject);
      }
      if (p.summary !== undefined) { sets.push('summary = ?'); args.push(String(p.summary == null ? '' : p.summary)); }
      if (p.decisions !== undefined) { sets.push('decisions_json = ?'); args.push(JSON.stringify(normalizeList(p.decisions))); }
      if (p.nextStep !== undefined) { sets.push('next_step = ?'); args.push(String(p.nextStep == null ? '' : p.nextStep)); }
      if (p.summary !== undefined || p.decisions !== undefined || p.nextStep !== undefined) sets.push('summary_locked = 1');
      if (sets.length) this.db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
      const row = this.db.prepare(`SELECT id, source, title, original_title, url, workspace, created_at, updated_at, message_count,
        ingest_method, project_id, summary, decisions_json, next_step, stripped_blocks, title_locked, project_locked,
        summary_locked, ai_organized_at, ai_msg_watermark FROM conversations WHERE id = ?`).get(id);
      return row ? { ...row, decisions: parseJsonArray(row.decisions_json) } : null;
    });
  }

  getConversation(id, { fromSeq = 0, limit = 200 } = {}) {
    const conv = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    if (!conv) return null;
    conv.messages = this.db.prepare('SELECT seq, role, content, created_at FROM messages WHERE conversation_id = ? AND seq >= ? ORDER BY seq LIMIT ?')
      .all(id, fromSeq, Math.min(limit, 2000));
    return conv;
  }

  // ---------- AI 自动整理（SPEC 3.5 / 3.6） ----------
  /**
   * 旧会话候选：启用水位线之前、尚未自动整理、且至少有 2 条消息。
   * 后台定时器按 AUTO_OLD_PER_TICK 小批量自动处理；用户也可手动「整理旧对话」。
   * 连续失败满 AI_MAX_FAILS 次的会话跳过，避免永远卡在 updated_at ASC 队首。
   */
  listAiOldCandidates({ watermark, limit = 20 } = {}) {
    const wm = Number(watermark);
    if (!Number.isFinite(wm)) return [];
    const n = Math.max(1, Math.min(Math.trunc(Number(limit) || 20), 500));
    return this.db.prepare(`SELECT id, source, title, original_title, workspace, created_at, updated_at,
      message_count, project_id, summary, decisions_json, next_step, title_locked, project_locked,
      ai_organized_at, ai_msg_watermark
      FROM conversations
      WHERE updated_at < ? AND ai_organized_at IS NULL AND message_count >= 2
        AND COALESCE(ai_kind, 'chat') = 'chat' AND ai_fail_count < ?
      ORDER BY updated_at ASC, id ASC LIMIT ?`).all(wm, AI_MAX_FAILS, n);
  }

  /** 旧会话未整理条数（只统计，不触发任何请求；失败满上限的不再计入）。 */
  countAiOldCandidates(watermark) {
    const wm = Number(watermark);
    if (!Number.isFinite(wm)) return 0;
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM conversations
      WHERE updated_at < ? AND ai_organized_at IS NULL AND message_count >= 2
        AND COALESCE(ai_kind, 'chat') = 'chat' AND ai_fail_count < ?`).get(wm, AI_MAX_FAILS);
    return Number(row && row.n) || 0;
  }

  /**
   * 旧会话整理失败 +1（只加计数，绝不改 updated_at 或会话内容）。
   * 达到 AI_MAX_FAILS 后由候选查询跳过；成功写入时 applyAiOrganization 清零。
   */
  bumpAiFailCount(id) {
    if (!id) return 0;
    const r = this.db.prepare('UPDATE conversations SET ai_fail_count = ai_fail_count + 1 WHERE id = ?').run(id);
    return Number(r && r.changes) || 0;
  }

  /**
   * 新活跃会话候选：水位线之后、消息数 >= 2、消息数超过上次整理水位，
   * 且最后活动时间不晚于 idleBefore（即已停更满空闲阈值）。
   * 连续失败满 AI_MAX_FAILS 次的会话跳过；会话内容更新时 upsertConversation 会把计数清零。
   */
  listAiIdleCandidates({ watermark, idleBefore, limit = 50 } = {}) {
    const wm = Number(watermark);
    const before = Number(idleBefore);
    if (!Number.isFinite(wm) || !Number.isFinite(before)) return [];
    const n = Math.max(1, Math.min(Math.trunc(Number(limit) || 50), 500));
    return this.db.prepare(`SELECT id, source, title, original_title, workspace, created_at, updated_at,
      message_count, project_id, summary, decisions_json, next_step, title_locked, project_locked,
      ai_organized_at, ai_msg_watermark
      FROM conversations
      WHERE updated_at >= ? AND updated_at <= ? AND message_count >= 2 AND message_count > ai_msg_watermark
        AND COALESCE(ai_kind, 'chat') = 'chat' AND ai_fail_count < ?
      ORDER BY updated_at ASC, id ASC LIMIT ?`).all(wm, before, AI_MAX_FAILS, n);
  }

  /**
   * 写回自动整理结果（单事务）。红线在 SQL 写入前再次校验：
   * - title_locked = 1 时绝不改 title / original_title；
   * - project_locked = 1 时绝不改 project_id；
   * - projectId 必须是真实存在且未归档的事项；
   * - 只更新会话元数据，不触碰 messages 表，也不改 updated_at。
   */
  applyAiOrganization(id, { title, summary, decisions, nextStep, projectId, aiOrganizedAt, aiMsgWatermark, aiKind } = {}) {
    return this.tx(() => {
      const existing = this.db.prepare(`SELECT id, title, original_title, title_locked, project_id, project_locked, message_count,
        summary, decisions_json, summary_locked FROM conversations WHERE id = ?`).get(id);
      if (!existing) return null;
      const sets = [];
      const args = [];
      if (title !== undefined) {
        const nextTitle = String(title == null ? '' : title).trim().slice(0, 300);
        if (nextTitle && Number(existing.title_locked) === 0 && nextTitle !== existing.title) {
          sets.push("original_title = COALESCE(NULLIF(original_title, ''), ?)");
          args.push(String(existing.title || '').slice(0, 300));
          sets.push('title = ?');
          args.push(nextTitle);
        }
      }
      // summary_locked = 1：用户手动改过摘要/决策/下一步，后台 AI 绝不覆写这三项
      const summaryOpen = Number(existing.summary_locked) === 0;
      if (summaryOpen && summary !== undefined) {
        const nextSummary = String(summary == null ? '' : summary);
        // 模型给空摘要时不清空已有非空摘要
        if (nextSummary.trim() || !String(existing.summary || '').trim()) { sets.push('summary = ?'); args.push(nextSummary); }
      }
      if (summaryOpen && decisions !== undefined) {
        const nextDecisions = normalizeList(decisions);
        // 模型给空结论数组时不清空已有非空结论
        if (nextDecisions.length || !parseJsonArray(existing.decisions_json).length) { sets.push('decisions_json = ?'); args.push(JSON.stringify(nextDecisions)); }
      }
      if (summaryOpen && nextStep !== undefined) { sets.push('next_step = ?'); args.push(String(nextStep == null ? '' : nextStep)); }
      if (projectId !== undefined && Number(existing.project_locked) === 0) {
        const pid = projectId || null;
        if (pid === null) {
          sets.push('project_id = NULL');
        } else {
          const proj = this.db.prepare('SELECT id FROM projects WHERE id = ? AND archived = 0').get(pid);
          if (proj) { sets.push('project_id = ?'); args.push(proj.id); }
        }
      }
      if (aiOrganizedAt !== undefined) {
        sets.push('ai_organized_at = ?');
        args.push(Number(aiOrganizedAt) || 0);
        // 整理成功：清空失败计数（坏会话下一轮重新从队首开始）
        sets.push('ai_fail_count = 0');
      }
      if (aiMsgWatermark !== undefined) { sets.push('ai_msg_watermark = ?'); args.push(Number(aiMsgWatermark) || 0); }
      if (aiKind !== undefined) {
        const kind = String(aiKind);
        if (['chat', 'trivial', 'agent_task'].includes(kind)) { sets.push('ai_kind = ?'); args.push(kind); }
      }
      if (sets.length) this.db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
      const row = this.db.prepare(`SELECT id, source, title, original_title, url, workspace, created_at, updated_at, message_count,
        ingest_method, project_id, summary, decisions_json, next_step, stripped_blocks, title_locked, project_locked,
        summary_locked, ai_organized_at, ai_msg_watermark, ai_kind FROM conversations WHERE id = ?`).get(id);
      return row ? { ...row, decisions: parseJsonArray(row.decisions_json) } : null;
    });
  }

  /** 全文搜索，返回命中的消息片段（按会话聚合） */
  search(query, { sources, limit = 20, since, until } = {}) {
    const q = String(query || '').replace(/\u0000/g, ' ').trim();
    if (!q) return [];
    if (!(limit > 0)) return [];
    const terms = q.split(/\s+/).filter(Boolean);
    const filters = [];
    const fargs = [];
    if (sources && sources.length) { filters.push(`c.source IN (${sources.map(() => '?').join(',')})`); fargs.push(...sources); }
    if (since) { filters.push('c.updated_at >= ?'); fargs.push(since); }
    if (until) { filters.push('c.updated_at <= ?'); fargs.push(until); }
    // 执行记录即使还没清理也不出现在记录页搜索结果里；短会话照常可搜
    filters.push("COALESCE(c.ai_kind, 'chat') <> 'agent_task'");
    const extra = ' AND ' + filters.join(' AND ');
    let stmt; let params;
    if (terms.every((t) => [...t].length >= 3)) {
      const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
      stmt = this.db.prepare(`SELECT m.conversation_id, m.seq, m.role, m.content, m.created_at, c.source, c.title, c.url, c.updated_at,
          bm25(messages_fts) AS score
        FROM messages_fts f JOIN messages m ON m.rowid = f.rowid JOIN conversations c ON c.id = m.conversation_id
        WHERE messages_fts MATCH ?${extra}
        ORDER BY score LIMIT ?`);
      params = [match, ...fargs, limit * 5];
    } else {
      const likes = terms.map(() => 'm.content LIKE ? ESCAPE \'\\\'').join(' AND ');
      const largs = terms.map((t) => `%${t.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
      stmt = this.db.prepare(`SELECT m.conversation_id, m.seq, m.role, m.content, m.created_at, c.source, c.title, c.url, c.updated_at, 0 AS score
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE ${likes}${extra} ORDER BY c.updated_at DESC LIMIT ?`);
      params = [...largs, ...fargs, limit * 5];
    }
    // 逐行生成摘要（不把 limit×5 条正文整份读进数组）；已满且每会话 3 条时提前结束
    const byConv = new Map();
    for (const r of stmt.iterate(...params)) {
      let g = byConv.get(r.conversation_id);
      if (!g) {
        if (byConv.size >= limit) continue;
        g = { conversationId: r.conversation_id, source: r.source, title: r.title, url: r.url, updatedAt: r.updated_at, hits: [] };
        byConv.set(r.conversation_id, g);
      }
      if (g.hits.length < 3) g.hits.push({ seq: r.seq, role: r.role, createdAt: r.created_at, snippet: snippet(r.content, terms) });
      if (byConv.size >= limit) {
        let full = true;
        for (const x of byConv.values()) if (x.hits.length < 3) { full = false; break; }
        if (full) break;
      }
    }
    // 正文未命中，但标题 / 摘要 / 拍板结论 / 下一步 / 所属事项名命中全部关键词时也纳入结果（hits 为空数组）
    if (byConv.size < limit) {
      for (const r of this._searchMetaHits(terms, { sources, since, until }, limit - byConv.size)) {
        if (!byConv.has(r.id)) byConv.set(r.id, { conversationId: r.id, source: r.source, title: r.title, url: r.url, updatedAt: r.updated_at, hits: [] });
      }
    }
    return [...byConv.values()];
  }

  /** 元数据命中：标题 / 摘要 / 拍板结论 / 下一步 / 所属事项名需同时包含全部关键词 */
  _searchMetaHits(terms, { sources, since, until } = {}, limit = 20) {
    if (!(limit > 0) || !terms.length) return [];
    const likes = terms.map(() => `(c.title LIKE ? ESCAPE '\\' OR c.summary LIKE ? ESCAPE '\\'
      OR c.decisions_json LIKE ? ESCAPE '\\' OR c.next_step LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\')`).join(' AND ');
    const args = [];
    for (const t of terms) {
      const like = `%${t.replace(/[\\%_]/g, (ch) => '\\' + ch)}%`;
      args.push(like, like, like, like, like);
    }
    const filters = [];
    if (sources && sources.length) { filters.push(`c.source IN (${sources.map(() => '?').join(',')})`); args.push(...sources); }
    if (since) { filters.push('c.updated_at >= ?'); args.push(since); }
    if (until) { filters.push('c.updated_at <= ?'); args.push(until); }
    filters.push("COALESCE(c.ai_kind, 'chat') <> 'agent_task'");
    return this.db.prepare(`SELECT c.id, c.source, c.title, c.url, c.updated_at
      FROM conversations c LEFT JOIN projects p ON p.id = c.project_id
      WHERE ${likes}${filters.length ? ' AND ' + filters.join(' AND ') : ''}
      ORDER BY c.updated_at DESC LIMIT ?`).all(...args, limit);
  }

  stats() {
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
    const messages = this.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    const today = this.db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE updated_at >= ?').get(startOfDay.getTime()).n;
    const bySource = Object.fromEntries(this.db.prepare('SELECT source, COUNT(*) AS n FROM conversations GROUP BY source').all().map((r) => [r.source, r.n]));
    const messagesBySource = Object.fromEntries(this.db.prepare('SELECT c.source, COUNT(*) AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id GROUP BY c.source').all().map((r) => [r.source, r.n]));
    // 今日：按来源统计今天有更新的会话数，以及今天产生的消息数（无时间戳的消息不计）
    const todayBySource = {};
    for (const r of this.db.prepare('SELECT source, COUNT(*) AS n FROM conversations WHERE updated_at >= ? GROUP BY source').all(startOfDay.getTime())) todayBySource[r.source] = { conversations: r.n, messages: 0 };
    for (const r of this.db.prepare('SELECT c.source, COUNT(*) AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.created_at >= ? GROUP BY c.source').all(startOfDay.getTime())) {
      (todayBySource[r.source] ||= { conversations: 0, messages: 0 }).messages = r.n;
    }
    const todayMessages = Object.values(todayBySource).reduce((a, x) => a + x.messages, 0);
    // 本机确定性降噪累计：全部会话已剥离块数，以及近 7 天有更新的会话剥离块数
    const strippedBlocksTotal = this.db.prepare('SELECT COALESCE(SUM(stripped_blocks), 0) AS n FROM conversations').get().n;
    const strippedBlocksWeek = this.db.prepare('SELECT COALESCE(SUM(stripped_blocks), 0) AS n FROM conversations WHERE updated_at >= ?')
      .get(Date.now() - 7 * 86400_000).n;
    return { total, messages, today, todayMessages, bySource, messagesBySource, todayBySource, strippedBlocksTotal, strippedBlocksWeek };
  }

  deleteConversation(id) {
    this.tx(() => {
      const row = this.db.prepare('SELECT (SELECT COUNT(*) FROM messages WHERE conversation_id = ?) AS n, EXISTS(SELECT 1 FROM conversations WHERE id = ?) AS e').get(id, id);
      if (!row.e) return;
      this.db.prepare('INSERT OR REPLACE INTO deleted_conversations (id, msg_count, deleted_at) VALUES (?, ?, ?)').run(id, row.n, Date.now());
      this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    });
  }

  /**
   * T10-3：记录页批量删除（每 50 条一个事务）。与单条删除的区别只在墓碑类型与备份：
   * 1. 先导出所选会话完整 JSON 到 <数据目录>/backups/deleted-*.json 并回读校验，失败不删；
   * 2. neverRecapture=true → 写 skipped_conversations(reason='manual_delete')，以后有新消息也不再抓取，
   *    设置页「已跳过的执行记录」里可恢复抓取（有备份时直接从备份写回）；
   * 3. neverRecapture=false → 沿用 deleted_conversations 墓碑，有新消息会回来（与单条删除一致）；
   * 4. 只删 conversations / messages，不动事项、踩坑卡与记忆。
   * T10-fix P6：每 50 条一个事务、之间 await setImmediate 让出事件循环，界面不冻结；
   * 中途失败时用内存里的完整快照把已删的批次补回去（对外仍是「全有或全无」）。
   * 返回 Promise<{ deleted, backupFile, projects }>。
   */
  async deleteConversations(ids, { neverRecapture = false } = {}) {
    const picks = this._collectConversationPicks(ids);
    if (!picks.length) return { deleted: 0, backupFile: '', projects: [] };
    const backupFile = this._exportConversationsBackup(picks, {
      prefix: 'deleted', version: 'mem0-deleted-conversations-backup-v1', action: '删除',
    });
    const priorSkips = picks.map((c) => this.db.prepare('SELECT * FROM skipped_conversations WHERE id = ?').get(c.id));
    const now = Date.now();
    const insSkip = this.db.prepare(`INSERT INTO skipped_conversations(id, source, source_locator, title, first_line,
      user_turns, msg_count, reason, project_id, backup_file, skipped_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'manual_delete', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET source = excluded.source, source_locator = excluded.source_locator,
        title = excluded.title, first_line = excluded.first_line, user_turns = excluded.user_turns,
        msg_count = excluded.msg_count, reason = 'manual_delete', project_id = excluded.project_id,
        backup_file = excluded.backup_file, skipped_at = excluded.skipped_at`);
    const priorLocator = this.db.prepare('SELECT source_locator FROM skipped_conversations WHERE id = ?');
    const insTomb = this.db.prepare('INSERT OR REPLACE INTO deleted_conversations (id, msg_count, deleted_at) VALUES (?, ?, ?)');
    const delMsgs = this.db.prepare('DELETE FROM messages WHERE conversation_id = ?');
    const delConv = this.db.prepare('DELETE FROM conversations WHERE id = ?');
    const CHUNK = 50;
    const done = [];
    try {
      for (let i = 0; i < picks.length; i += CHUNK) {
        const chunk = picks.slice(i, i + CHUNK);
        this.tx(() => {
          for (const c of chunk) {
            const prior = priorLocator.get(c.id);
            const locator = c.url || (prior && prior.source_locator) || null;
            delMsgs.run(c.id);
            delConv.run(c.id);
            if (neverRecapture) {
              insSkip.run(c.id, c.source, locator, c.title || '',
                firstUserText(c.messages).slice(0, 120), countUserTurns(c.messages), c.messages.length,
                c.project_id == null ? null : c.project_id, backupFile, now);
            } else {
              insTomb.run(c.id, c.messages.length, now);
            }
          }
        });
        done.push(...chunk);
        // 让出事件循环（最后一批之后不用让）
        if (i + CHUNK < picks.length) await new Promise((r) => setImmediate(r));
      }
    } catch (e) {
      // 补回已经删掉的批次，再抛出原错误：调用方看到的是「整体失败、数据不动」
      this._restoreDeletedPicks(done, { neverRecapture, priorSkips: priorSkips.slice(0, done.length) });
      throw e;
    }
    return { deleted: picks.length, backupFile, projects: [...new Set(picks.map((c) => c.project_id).filter(Boolean))] };
  }

  /** 会话表的列名（批量删除失败补偿用；缓存一次） */
  _conversationColumns() {
    if (!this._convCols) this._convCols = this.db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
    return this._convCols;
  }

  /**
   * T10-fix P6：把批量删除中途失败时已经删掉的会话按内存快照写回（会话、消息、墓碑、skipped）。
   * 快照来自 _collectConversationPicks，字段与删除前一致；FTS 由 messages 的触发器同步。
   */
  _restoreDeletedPicks(picks, { neverRecapture = false, priorSkips = [] } = {}) {
    if (!picks.length) return;
    const cols = this._conversationColumns();
    const insConv = this.db.prepare(`INSERT OR REPLACE INTO conversations(${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
    const insMsg = this.db.prepare('INSERT OR REPLACE INTO messages(id, conversation_id, seq, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const delTomb = this.db.prepare('DELETE FROM deleted_conversations WHERE id = ?');
    const delSkip = this.db.prepare('DELETE FROM skipped_conversations WHERE id = ?');
    const insSkipPrior = this.db.prepare(`INSERT OR REPLACE INTO skipped_conversations(id, source, source_locator, title, first_line,
      user_turns, msg_count, reason, project_id, backup_file, skipped_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.tx(() => {
      picks.forEach((c, i) => {
        insConv.run(...cols.map((k) => (c[k] === undefined ? null : c[k])));
        for (const m of c.messages) {
          insMsg.run(hash(c.id, String(m.seq)), c.id, m.seq, m.role, m.content, m.createdAt ?? null);
        }
        if (!neverRecapture) {
          delTomb.run(c.id);
        } else {
          const prior = priorSkips[i];
          if (prior) {
            insSkipPrior.run(prior.id, prior.source, prior.source_locator, prior.title, prior.first_line,
              prior.user_turns, prior.msg_count, prior.reason, prior.project_id, prior.backup_file, prior.skipped_at);
          } else {
            delSkip.run(c.id);
          }
        }
      });
    });
  }

  // ---------- MCP：今日互通计数 ----------
  /** 今日（本地时区）MCP 工具成功调用次数 +1，返回新计数 */
  bumpMcpCall(now = Date.now()) {
    const day = localDay(now);
    return this.db.prepare(`INSERT INTO mcp_calls_daily(day, count) VALUES (?, 1)
      ON CONFLICT(day) DO UPDATE SET count = count + 1 RETURNING count`).get(day).count;
  }
  getMcpCallsToday(now = Date.now()) {
    const row = this.db.prepare('SELECT count FROM mcp_calls_daily WHERE day = ?').get(localDay(now));
    return row ? row.count : 0;
  }

  // ---------- MCP：recall 去重 ----------
  pruneDelivered(ttlMs = 24 * 3600_000, now = Date.now()) {
    this.db.prepare('DELETE FROM mcp_recall_delivered WHERE delivered_at < ?').run(now - ttlMs);
  }
  /** 返回 Map<msg_id, [[start, end], ...]> */
  getDelivered(processId) {
    const map = new Map();
    for (const r of this.db.prepare('SELECT msg_id, start, end FROM mcp_recall_delivered WHERE process_id = ?').all(processId)) {
      if (!map.has(r.msg_id)) map.set(r.msg_id, []);
      map.get(r.msg_id).push([r.start, r.end]);
    }
    return map;
  }
  addDelivered(processId, ranges, now = Date.now()) {
    if (!ranges.length) return;
    const ins = this.db.prepare('INSERT INTO mcp_recall_delivered(process_id, msg_id, start, end, delivered_at) VALUES (?, ?, ?, ?, ?)');
    this.tx(() => { for (const r of ranges) ins.run(processId, r.msgId, r.start, r.end, now); });
  }

  // ---------- MCP：检索原料（纯本地，无任何改写） ----------
  _recallFilters({ sources, since, until } = {}) {
    const f = []; const a = [];
    if (sources && sources.length) { f.push(`c.source IN (${sources.map(() => '?').join(',')})`); a.push(...sources); }
    if (since != null) { f.push('COALESCE(m.created_at, c.updated_at) >= ?'); a.push(since); }
    if (until != null) { f.push('COALESCE(m.created_at, c.updated_at) <= ?'); a.push(until); }
    return { sql: f.length ? ' AND ' + f.join(' AND ') : '', args: a };
  }

  /**
   * 单个检索词命中的消息：≥3 字符走 FTS5 trigram 短语匹配，更短的走 LIKE 子串兜底。
   * 返回消息行（含会话元数据），按相关度/时间截取 limit 条。
   */
  recallTermHits(term, { sources, since, until, limit = 300 } = {}) {
    const t = String(term || '').replace(/\u0000/g, ' ').trim();
    if (!t) return [];
    const { sql, args } = this._recallFilters({ sources, since, until });
    const cols = `m.id, m.conversation_id, m.seq, m.role, m.content, m.created_at,
      c.source, c.title, c.workspace, c.updated_at, c.message_count, c.ingest_method`;
    if ([...t].length >= 3) {
      return this.db.prepare(`SELECT ${cols} FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
        JOIN conversations c ON c.id = m.conversation_id
        WHERE messages_fts MATCH ?${sql} ORDER BY bm25(messages_fts) LIMIT ?`).all(`"${t.replace(/"/g, '""')}"`, ...args, limit);
    }
    return this.db.prepare(`SELECT ${cols} FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.content LIKE ? ESCAPE '\\'${sql} ORDER BY COALESCE(m.created_at, c.updated_at) DESC LIMIT ?`)
      .all(`%${t.replace(/[\\%_]/g, (ch) => '\\' + ch)}%`, ...args, limit);
  }

  /** 标题命中某词的会话（标题不在 FTS 里，用 LIKE） */
  recallTitleHits(term, { sources, since, until, limit = 50 } = {}) {
    const t = String(term || '').trim();
    if (!t) return [];
    const f = ["c.title LIKE ? ESCAPE '\\'"]; const a = [`%${t.replace(/[\\%_]/g, (ch) => '\\' + ch)}%`];
    if (sources && sources.length) { f.push(`c.source IN (${sources.map(() => '?').join(',')})`); a.push(...sources); }
    if (since != null) { f.push('c.updated_at >= ?'); a.push(since); }
    if (until != null) { f.push('COALESCE(c.created_at, c.updated_at) <= ?'); a.push(until); }
    return this.db.prepare(`SELECT c.id, c.source, c.title, c.workspace, c.updated_at, c.message_count, c.ingest_method
      FROM conversations c WHERE ${f.join(' AND ')} ORDER BY c.updated_at DESC LIMIT ?`).all(...a, limit);
  }

  /** 会话内按 seq 取若干条消息 */
  getMessagesBySeq(conversationId, seqs) {
    if (!seqs.length) return [];
    return this.db.prepare(`SELECT id, conversation_id, seq, role, content, created_at FROM messages
      WHERE conversation_id = ? AND seq IN (${seqs.map(() => '?').join(',')}) ORDER BY seq`).all(conversationId, ...seqs);
  }
  firstMessage(conversationId) {
    return this.db.prepare(`SELECT id, conversation_id, seq, role, content, created_at FROM messages
      WHERE conversation_id = ? ORDER BY (role = 'user') DESC, seq LIMIT 1`).get(conversationId) || null;
  }

  /**
   * 时间范围内有活动的会话及其消息时间（不含正文），供 list_conversations 按本地日期整理。
   * 按（会话, 时间戳）在 SQL 里聚合计数，再逐行迭代归到每个会话；本地日期分组仍由 mcp.js 完成。
   * 有时间戳的消息按消息时间；完全没有时间戳的会话按会话更新时间。
   * 返回 { activity: Map<cid, [{ at, n, untimed? }]>, meta }
   */
  conversationActivity({ since, until, sources } = {}) {
    const sf = sources && sources.length ? ` AND c.source IN (${sources.map(() => '?').join(',')})` : '';
    const sa = sources && sources.length ? sources : [];
    const activity = new Map();
    const rows = this.db.prepare(`SELECT m.conversation_id AS cid, m.created_at AS at, COUNT(*) AS n FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE m.created_at >= ? AND m.created_at <= ?${sf}
      GROUP BY m.conversation_id, m.created_at ORDER BY m.conversation_id`).iterate(since, until, ...sa);
    for (const r of rows) {
      let list = activity.get(r.cid);
      if (!list) { list = []; activity.set(r.cid, list); }
      list.push({ at: r.at, n: r.n });
    }
    const untimed = this.db.prepare(`SELECT c.id AS cid, c.updated_at AS at FROM conversations c
      WHERE c.updated_at >= ? AND c.updated_at <= ?${sf}
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.created_at IS NOT NULL)`).iterate(since, until, ...sa);
    for (const r of untimed) activity.set(r.cid, [{ at: r.at, n: 0, untimed: true }]);
    const ids = [...activity.keys()];
    const meta = new Map();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const c of this.db.prepare(`SELECT id, source, title, workspace, message_count, updated_at, ingest_method
        FROM conversations WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) meta.set(c.id, c);
    }
    return { activity, meta };
  }

  // ---------- 记忆卡（memories）：4 个固定常驻分组 ----------
  /** 按分组（可选）列出卡片；跨分组时按 MEMORY_GROUPS 顺序，组内按 sort_order */
  listMemories({ group } = {}) {
    if (group !== undefined && group !== null) {
      return this.db.prepare(`SELECT ${MEMORY_COLS} FROM memories WHERE group_name = ? ORDER BY sort_order ASC, created_at ASC`)
        .all(group).map(memoryRow);
    }
    return this.db.prepare(`SELECT ${MEMORY_COLS} FROM memories ORDER BY ${MEMORY_GROUP_ORDER}, sort_order ASC, created_at ASC`)
      .all().map(memoryRow);
  }

  getMemory(id) {
    return memoryRow(this.db.prepare(`SELECT ${MEMORY_COLS} FROM memories WHERE id = ?`).get(id));
  }

  /**
   * 新建或更新卡片（id 不存在时按给定 id 插入，供删除后的「撤销」原位恢复）。
   * 新卡 sort_order 追加到分组末尾；JSON 列统一以数组入参、数组出参。
   * superseded 区分「没传」与「显式传空」：
   *   - 没传且正文真的变了：把库内原 body 存为 superseded（与 importMemories 规则一致）；
   *   - 没传且只改标签/标题：保留库内原 superseded；
   *   - 显式传入（含空串，撤销恢复时用）：以调用方为准。
   * sortOrder / createdAt 只在插入时生效，供删除后的撤销原样恢复。
   */
  saveMemory({ id, group, title, body = '', tags = [], sourceIds = [], originLabel = '手动录入', superseded, sortOrder, createdAt } = {}) {
    if (!MEMORY_GROUPS.includes(group)) throw new Error(`unknown memory group: ${group}`);
    const name = String(title == null ? '' : title).trim();
    if (!name) throw new Error('memory title required');
    const tagsJson = JSON.stringify(normalizeList(tags));
    const sourceJson = JSON.stringify(normalizeList(sourceIds));
    const label = String(originLabel || '手动录入');
    const nextBody = String(body == null ? '' : body);
    const explicitSuperseded = superseded !== undefined;
    const supersededValue = explicitSuperseded ? String(superseded || '') : '';
    const now = Date.now();
    return this.tx(() => {
      const existing = id ? this.db.prepare(`SELECT ${MEMORY_COLS} FROM memories WHERE id = ?`).get(id) : null;
      if (existing) {
        const moved = existing.group_name !== group;
        const order = moved
          ? this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM memories WHERE group_name = ?').get(group).n
          : existing.sort_order;
        const oldSuperseded = explicitSuperseded
          ? supersededValue
          : (nextBody !== existing.body ? String(existing.body || '') : String(existing.superseded || ''));
        this.db.prepare(`UPDATE memories SET group_name = ?, title = ?, body = ?, tags_json = ?, source_ids_json = ?,
          origin_label = ?, superseded = ?, sort_order = ?, updated_at = ? WHERE id = ?`)
          .run(group, name, nextBody, tagsJson, sourceJson, label, oldSuperseded, order, now, id);
        return this.getMemory(id);
      }
      const newId = id || crypto.randomUUID();
      const order = Number.isFinite(Number(sortOrder)) && sortOrder !== null && sortOrder !== ''
        ? Math.trunc(Number(sortOrder))
        : this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM memories WHERE group_name = ?').get(group).n;
      const created = Number.isFinite(Number(createdAt)) && createdAt !== null && createdAt !== ''
        ? Number(createdAt)
        : now;
      this.db.prepare(`INSERT INTO memories(id, group_name, title, body, tags_json, source_ids_json, origin_label,
        superseded, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(newId, group, name, nextBody, tagsJson, sourceJson, label, supersededValue, order, created, now);
      return this.getMemory(newId);
    });
  }

  /** 删除卡片并返回被删快照（供前端 Toast 撤销后原样恢复） */
  deleteMemory(id) {
    return this.tx(() => {
      const row = this.getMemory(id);
      if (!row) return null;
      this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
      return row;
    });
  }

  /**
   * 移动卡片：{ targetGroup } 跨常驻分组移到目标组末尾；
   * { delta, scopeIds } 在 scopeIds 给出的可见顺序内上下移动 delta 位，再整体重排组内 sort_order。
   */
  moveMemory(id, { delta, scopeIds, targetGroup } = {}) {
    return this.tx(() => {
      const row = this.db.prepare(`SELECT ${MEMORY_COLS} FROM memories WHERE id = ?`).get(id);
      if (!row) return null;
      if (targetGroup !== undefined) {
        if (!MEMORY_GROUPS.includes(targetGroup)) throw new Error(`unknown memory group: ${targetGroup}`);
        const order = this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM memories WHERE group_name = ?').get(targetGroup).n;
        this.db.prepare('UPDATE memories SET group_name = ?, sort_order = ?, updated_at = ? WHERE id = ?')
          .run(targetGroup, order, Date.now(), id);
        return this.getMemory(id);
      }
      const d = Math.trunc(Number(delta) || 0);
      if (!d) return memoryRow(row);
      const ids = this.db.prepare('SELECT id FROM memories WHERE group_name = ? ORDER BY sort_order ASC, created_at ASC')
        .all(row.group_name).map((r) => r.id);
      let base = ids;
      if (Array.isArray(scopeIds) && scopeIds.length) {
        const inGroup = new Set(ids);
        const scoped = scopeIds.filter((x) => inGroup.has(x));
        if (scoped.includes(id)) base = scoped;
      }
      const at = base.indexOf(id);
      if (at < 0) return memoryRow(row);
      const to = Math.max(0, Math.min(base.length - 1, at + d));
      if (to === at) return memoryRow(row);
      base.splice(to, 0, base.splice(at, 1)[0]);
      // 作用域之外的卡片保持原有相对顺序，接在作用域之后
      const finalIds = base.concat(ids.filter((x) => !base.includes(x)));
      const upd = this.db.prepare('UPDATE memories SET sort_order = ? WHERE id = ?');
      finalIds.forEach((cid, i) => upd.run(i, cid));
      return this.getMemory(id);
    });
  }

  // ---------- T9b-5：踩坑库整理草稿 / 逐批应用 / 从备份恢复 ----------
  /** 保存（或覆盖）一批整理草稿；payload/cardIds 以 JSON 落库。 */
  savePitfallDraft({ batchId, runId, bucket = '其他', payload = {}, cardIds = [], status = 'ready', createdAt = Date.now() } = {}) {
    const id = String(batchId == null ? '' : batchId).trim();
    const run = String(runId == null ? '' : runId).trim();
    if (!id || !run) throw new Error('pitfall draft batchId/runId required');
    const st = ['ready', 'applied', 'discarded'].includes(status) ? status : 'ready';
    this.db.prepare(`INSERT INTO pitfall_cleanup_drafts(batch_id, run_id, bucket, payload_json, card_ids_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(batch_id) DO UPDATE SET run_id = excluded.run_id, bucket = excluded.bucket,
        payload_json = excluded.payload_json, card_ids_json = excluded.card_ids_json,
        status = excluded.status, created_at = excluded.created_at`)
      .run(id, run, String(bucket == null ? '其他' : bucket), JSON.stringify(payload || {}),
        JSON.stringify(Array.isArray(cardIds) ? cardIds : []), st, Number(createdAt) || Date.now());
    return this.getPitfallDraft(id);
  }

  /** 读取一批草稿（payload / cardIds 已解析成对象/数组）。 */
  getPitfallDraft(batchId) {
    const r = this.db.prepare('SELECT * FROM pitfall_cleanup_drafts WHERE batch_id = ?').get(String(batchId));
    if (!r) return null;
    return {
      batchId: r.batch_id,
      runId: r.run_id,
      bucket: r.bucket,
      payload: parseJsonObject(r.payload_json),
      cardIds: parseJsonArray(r.card_ids_json),
      status: r.status,
      createdAt: Number(r.created_at) || 0,
    };
  }

  /** 按 run 列出草稿；可按状态过滤，按创建时间正序（批号顺序）。 */
  listPitfallDrafts({ runId, status } = {}) {
    const where = [];
    const args = [];
    if (runId !== undefined && runId !== null) { where.push('run_id = ?'); args.push(String(runId)); }
    if (status !== undefined && status !== null) { where.push('status = ?'); args.push(String(status)); }
    const sql = `SELECT * FROM pitfall_cleanup_drafts${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, batch_id ASC`;
    return this.db.prepare(sql).all(...args).map((r) => ({
      batchId: r.batch_id,
      runId: r.run_id,
      bucket: r.bucket,
      payload: parseJsonObject(r.payload_json),
      cardIds: parseJsonArray(r.card_ids_json),
      status: r.status,
      createdAt: Number(r.created_at) || 0,
    }));
  }

  /** 更新草稿状态（ready / applied / discarded）。 */
  setPitfallDraftStatus(batchId, status) {
    const st = ['ready', 'applied', 'discarded'].includes(status) ? status : null;
    if (!st) throw new Error(`unknown pitfall draft status: ${status}`);
    this.db.prepare('UPDATE pitfall_cleanup_drafts SET status = ? WHERE batch_id = ?').run(st, String(batchId));
    return this.getPitfallDraft(batchId);
  }

  /**
   * 应用一批草稿（单事务）：
   *   1. 落盘前校验本批涉及的卡片自草稿生成后未被修改（updated_at 未变且仍存在），
   *      有变化则整批标记过期/丢弃，不写任何数据；
   *   2. merge 优先、toProject 次之、delete 最后，同一张卡只处理一次；
   *   3. 任一步抛错整体回滚。
   * 返回 { ok, stale?, changedIds?, mergedGroups, mergedCards, movedToProjects, deletedCards }。
   */
  applyPitfallDraft(batchId) {
    const draft = this.getPitfallDraft(batchId);
    if (!draft) return { ok: false, reason: 'missing' };
    if (draft.status !== 'ready') return { ok: false, reason: 'status', status: draft.status };

    const snapshot = new Map();
    for (const item of draft.cardIds) {
      if (item && typeof item === 'object' && item.id) snapshot.set(String(item.id), Number(item.updatedAt) || 0);
      else if (typeof item === 'string') snapshot.set(item, null);
    }
    const inBatch = new Set(snapshot.keys());
    const payload = draft.payload && typeof draft.payload === 'object' ? draft.payload : {};
    const now = Date.now();

    try {
      return this.tx(() => {
        // ---- 应用前快照校验：任何一张卡被改/被删，整批过期 ----
        const changedIds = [];
        for (const [id, at] of snapshot) {
          const row = this.db.prepare('SELECT id, updated_at FROM memories WHERE id = ?').get(id);
          if (!row || (at !== null && Number(row.updated_at) !== at)) changedIds.push(id);
        }
        if (changedIds.length) {
          const err = new Error('pitfall draft stale');
          err.code = 'PITFALL_DRAFT_STALE';
          err.changedIds = changedIds;
          throw err;
        }

        const used = new Set();
        let mergedGroups = 0;
        let mergedCards = 0;
        let movedToProjects = 0;
        let deletedCards = 0;
        const getMem = (id) => {
          const row = this.db.prepare(`SELECT ${MEMORY_COLS} FROM memories WHERE id = ?`).get(String(id));
          return row ? memoryRow(row) : null;
        };
        const delMem = (id) => {
          if (!inBatch.has(String(id)) || used.has(String(id))) return false;
          used.add(String(id));
          const r = this.db.prepare('DELETE FROM memories WHERE id = ?').run(String(id));
          if (r.changes) deletedCards++;
          return !!r.changes;
        };

        // ---- merge：保留卡写合并正文，旧 body 进 superseded，并入卡删除 ----
        for (const op of Array.isArray(payload.merge) ? payload.merge : []) {
          if (!op || typeof op !== 'object') continue;
          const keepId = String(op.keepId == null ? '' : op.keepId);
          if (!inBatch.has(keepId) || used.has(keepId)) continue;
          const keep = getMem(keepId);
          if (!keep) continue;
          const mergeIds = (Array.isArray(op.mergeIds) ? op.mergeIds : [])
            .map((x) => String(x))
            .filter((id) => id && id !== keepId && inBatch.has(id) && !used.has(id));
          const mergeRows = mergeIds.map(getMem).filter(Boolean);
          if (!mergeRows.length && !Array.isArray(op.mergeIds)) continue;
          used.add(keepId);
          for (const id of mergeIds) used.add(id);
          const oldBody = String(keep.body || '');
          let mergedBody = String(op.mergedBody == null ? '' : op.mergedBody);
          if (!mergedBody) {
            mergedBody = [oldBody, ...mergeRows.map((m) => String(m.body || ''))].filter(Boolean).join('\n\n补充：');
          }
          const tags = dedupeList([
            ...(keep.tags || []),
            ...mergeRows.flatMap((m) => m.tags || []),
            ...(Array.isArray(op.newTags) ? op.newTags : []),
          ]);
          const sourceIds = dedupeList([
            ...(keep.sourceIds || []),
            ...mergeRows.flatMap((m) => m.sourceIds || []),
          ]);
          this.db.prepare(`UPDATE memories SET body = ?, tags_json = ?, source_ids_json = ?, superseded = ?, updated_at = ? WHERE id = ?`)
            .run(mergedBody, JSON.stringify(tags), JSON.stringify(sourceIds), oldBody, now, keepId);
          for (const row of mergeRows) {
            const r = this.db.prepare('DELETE FROM memories WHERE id = ?').run(row.id);
            if (r.changes) mergedCards++;
          }
          mergedGroups++;
        }

        // ---- toProject：追加事项结论（归一化文本去重）后删除原卡；事项不存在则保留 ----
        for (const op of Array.isArray(payload.toProject) ? payload.toProject : []) {
          if (!op || typeof op !== 'object') continue;
          const id = String(op.id == null ? '' : op.id);
          if (!inBatch.has(id) || used.has(id)) continue;
          const decision = String(op.decision == null ? '' : op.decision).trim();
          const projectId = String(op.projectId == null ? '' : op.projectId);
          if (!decision || !projectId) continue;
          const proj = this.db.prepare('SELECT id, decisions_json, updated_at FROM projects WHERE id = ?').get(projectId);
          if (!proj) continue;
          const decisions = parseJsonArray(proj.decisions_json);
          const norm = normalizeDecisionText(decision);
          if (!decisions.some((d) => normalizeDecisionText(d) === norm)) {
            decisions.push(decision);
            this.db.prepare('UPDATE projects SET decisions_json = ?, updated_at = ? WHERE id = ?')
              .run(JSON.stringify(decisions), now, projectId);
          }
          used.add(id);
          const r = this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
          if (r.changes) movedToProjects++;
        }

        // ---- delete ----
        for (const rawId of Array.isArray(payload.delete) ? payload.delete : []) delMem(rawId);

        this.db.prepare("UPDATE pitfall_cleanup_drafts SET status = 'applied' WHERE batch_id = ?").run(draft.batchId);
        return { ok: true, mergedGroups, mergedCards, movedToProjects, deletedCards };
      });
    } catch (e) {
      if (e && e.code === 'PITFALL_DRAFT_STALE') {
        // 过期批次标记为 discarded（status 只有 ready/applied/discarded 三态），并提示重跑
        this.db.prepare("UPDATE pitfall_cleanup_drafts SET status = 'discarded' WHERE batch_id = ?").run(draft.batchId);
        return { ok: false, stale: true, changedIds: e.changedIds || [] };
      }
      throw e;
    }
  }

  /** 从记忆包恢复踩坑分组：单事务内先清空当前踩坑卡，再按原 id 写回备份里的踩坑卡；不动其它分组/事项/会话。 */
  restorePitfallFromPack(pack) {
    if (!pack || typeof pack !== 'object') throw new Error('invalid pitfall backup');
    if (pack.version && pack.version !== MEMORY_PACK_VERSION) {
      throw new Error(`invalid pitfall backup: version must be ${MEMORY_PACK_VERSION}`);
    }
    const group = MEMORY_GROUPS[3];
    const cards = (Array.isArray(pack.memories) ? pack.memories : []).filter((m) => m && m.group === group);
    return this.tx(() => {
      const before = this.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE group_name = ?').get(group).n;
      this.db.prepare('DELETE FROM memories WHERE group_name = ?').run(group);
      let restored = 0;
      let skipped = 0;
      for (let i = 0; i < cards.length; i++) {
        const raw = cards[i];
        const title = String(raw.title == null ? '' : raw.title).trim();
        if (!title) { skipped++; continue; }
        const id = raw.id ? String(raw.id) : crypto.randomUUID();
        // 同 id 若属于其它分组，绝不覆盖（恢复只动踩坑分组）
        const occupied = this.db.prepare('SELECT group_name FROM memories WHERE id = ?').get(id);
        if (occupied) { skipped++; continue; }
        const now = Date.now();
        const createdAt = Number.isFinite(Number(raw.createdAt)) && raw.createdAt !== null && raw.createdAt !== ''
          ? Number(raw.createdAt) : now;
        const updatedAt = Number.isFinite(Number(raw.updatedAt)) && raw.updatedAt !== null && raw.updatedAt !== ''
          ? Number(raw.updatedAt) : now;
        const sortOrder = Number.isFinite(Number(raw.sortOrder)) && raw.sortOrder !== null && raw.sortOrder !== ''
          ? Math.trunc(Number(raw.sortOrder)) : i;
        this.db.prepare(`INSERT INTO memories(id, group_name, title, body, tags_json, source_ids_json, origin_label,
          superseded, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, group, title, String(raw.body == null ? '' : raw.body),
            JSON.stringify(normalizeList(raw.tags)), JSON.stringify(normalizeList(raw.sourceIds)),
            String(raw.originLabel || '手动录入'), String(raw.superseded || ''), sortOrder, createdAt, updatedAt);
        restored++;
      }
      return { restored, removed: Number(before) || 0, skipped };
    });
  }

  /** 从 pitfall-*.json 备份文件恢复踩坑分组（版本不符 / JSON 损坏时抛明确错误）。 */
  restorePitfallBackup(filePath) {
    const text = fs.readFileSync(filePath, 'utf8');
    let pack;
    try { pack = JSON.parse(text); } catch (e) { throw new Error(`无法读取备份 JSON：${String(e.message || e)}`); }
    return { ...this.restorePitfallFromPack(pack), filePath };
  }

  /** sourceIds（会话 id）→ project_id：先查 conversations，查不到再查 skipped_conversations。 */
  getConversationProjectMap(ids) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x)).filter(Boolean))];
    const out = {};
    for (const id of list) out[id] = null;
    if (!list.length) return out;
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500);
      const marks = chunk.map(() => '?').join(',');
      for (const row of this.db.prepare(`SELECT id, project_id FROM conversations WHERE id IN (${marks})`).all(...chunk)) {
        out[row.id] = row.project_id == null ? null : row.project_id;
      }
      for (const row of this.db.prepare(`SELECT id, project_id FROM skipped_conversations WHERE id IN (${marks})`).all(...chunk)) {
        if (out[row.id] == null && row.project_id != null) out[row.id] = row.project_id;
      }
    }
    return out;
  }

  // ---------- 推进事项（projects） ----------
  listProjects({ includeArchived = false } = {}) {
    const where = includeArchived ? '' : ' WHERE archived = 0';
    return this.db.prepare(`SELECT ${PROJECT_COLS} FROM projects${where} ORDER BY updated_at DESC, created_at DESC`)
      .all().map(projectRow);
  }

  getProject(id) {
    return projectRow(this.db.prepare(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`).get(id));
  }

  /** 未归档且设置了非空 workspace 的事项（工作区归属候选） */
  _workspaceProjects() {
    return this.db.prepare(`SELECT ${PROJECT_COLS} FROM projects
      WHERE archived = 0 AND workspace IS NOT NULL AND TRIM(workspace) <> ''`).all();
  }

  /**
   * 按工作区路径为会话找最具体的活跃事项。
   * 归一化：反斜杠 → /、去尾部 /、Windows 盘符路径转小写；
   * 路径相等或位于事项目录的子目录即命中，多个命中取归一化路径最长（最具体）的事项。
   * 已归档事项不参与匹配。返回 projectRow，未命中返回 null。
   */
  matchProjectByWorkspace(workspace) {
    const target = normWorkspacePath(workspace);
    if (!target) return null;
    let best = null;
    let bestLen = -1;
    for (const row of this._workspaceProjects()) {
      const base = normWorkspacePath(row.workspace);
      if (!base) continue;
      // 泛化目录（主目录/桌面/临时目录等）不参与归属，避免存量脏数据吸走全部会话
      if (isGenericWorkspace(row.workspace)) continue;
      if (target !== base && !target.startsWith(base === '/' ? '/' : base + '/')) continue;
      if (base.length > bestLen) { best = row; bestLen = base.length; }
    }
    return best ? projectRow(best) : null;
  }

  /** 把存量「未静默锁定且未关联」的会话按工作区重新归属到最具体的活跃事项，返回关联条数 */
  _autoAssignConversations() {
    const rows = this.db.prepare(`SELECT id, workspace FROM conversations
      WHERE project_locked = 0 AND project_id IS NULL AND workspace IS NOT NULL AND TRIM(workspace) <> ''
        AND COALESCE(ai_kind, 'chat') = 'chat'`).all();
    const upd = this.db.prepare('UPDATE conversations SET project_id = ? WHERE id = ? AND project_locked = 0 AND project_id IS NULL');
    let n = 0;
    for (const r of rows) {
      const m = this.matchProjectByWorkspace(r.workspace);
      if (m) n += Number(upd.run(m.id, r.id).changes || 0);
    }
    return n;
  }

  /** 新建或更新推进事项；未传的字段在更新时保持原值 */
  saveProject({ id, name, state, workspace, progress, decisions, rejected, nextStep, archived } = {}) {
    const nm = String(name == null ? '' : name).trim();
    if (!nm) throw new Error('project name required');
    const now = Date.now();
    return this.tx(() => {
      const existing = id ? this.db.prepare(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`).get(id) : null;
      if (existing) {
        const next = {
          name: nm,
          state: state === undefined ? existing.state : String(state || existing.state || '推进中'),
          workspace: workspace === undefined ? existing.workspace : (workspace ? String(workspace) : null),
          progress: progress === undefined ? existing.progress : String(progress == null ? '' : progress),
          decisions: decisions === undefined ? parseJsonArray(existing.decisions_json) : normalizeList(decisions),
          rejected: rejected === undefined ? parseJsonArray(existing.rejected_json) : normalizeList(rejected),
          nextStep: nextStep === undefined ? existing.next_step : String(nextStep == null ? '' : nextStep),
          archived: archived === undefined ? existing.archived : (archived ? 1 : 0),
        };
        this.db.prepare(`UPDATE projects SET name = ?, state = ?, workspace = ?, progress = ?, decisions_json = ?,
          rejected_json = ?, next_step = ?, archived = ?, updated_at = ? WHERE id = ?`)
          .run(next.name, next.state, next.workspace, next.progress, JSON.stringify(next.decisions),
            JSON.stringify(next.rejected), next.nextStep, next.archived, now, id);
        // 事项设置/修改了非空工作区：把存量「未锁定且未关联」的会话按工作区补关联
        if (next.workspace) this._autoAssignConversations();
        return this.getProject(id);
      }
      const newId = id || crypto.randomUUID();
      this.db.prepare(`INSERT INTO projects(id, name, state, workspace, progress, decisions_json, rejected_json,
        next_step, archived, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(newId, nm, String(state || '推进中'), workspace ? String(workspace) : null,
          String(progress == null ? '' : progress), JSON.stringify(normalizeList(decisions)),
          JSON.stringify(normalizeList(rejected)), String(nextStep == null ? '' : nextStep), archived ? 1 : 0, now, now);
      if (workspace) this._autoAssignConversations();
      return this.getProject(newId);
    });
  }

  /** 删除推进事项：关联会话 project_id 置 NULL，返回被删快照 */
  deleteProject(id) {
    return this.tx(() => {
      const row = this.getProject(id);
      if (!row) return null;
      this.db.prepare('UPDATE conversations SET project_id = NULL WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
      return row;
    });
  }

  /**
   * 目标 workspace 是否已被其它活跃事项占用（相等或互为上下级）。
   * excludeIds 用于排除源/目标自身；泛化目录与已结项事项不算占用。
   */
  isWorkspaceOccupied(workspace, excludeIds = []) {
    const target = normWorkspacePath(workspace);
    if (!target) return false;
    const skip = new Set((Array.isArray(excludeIds) ? excludeIds : [excludeIds]).filter(Boolean).map(String));
    for (const row of this.listProjects()) {
      if (skip.has(row.id)) continue;
      if (isGenericWorkspace(row.workspace)) continue;
      if (workspacesOverlap(target, row.workspace)) return true;
    }
    return false;
  }

  /** 事务内回填：从名下会话统计最常见的非泛化 workspace（占比 ≥50% 且未被占用） */
  _backfillProjectWorkspace(projectId, excludeIds = []) {
    const project = this.getProject(projectId);
    if (!project || project.archived) return project;
    if (normWorkspacePath(project.workspace)) return project;
    const rows = this.db.prepare(`SELECT workspace, COUNT(*) AS n FROM conversations
      WHERE project_id = ? AND workspace IS NOT NULL AND TRIM(workspace) <> ''
      GROUP BY workspace`).all(projectId);
    const groups = new Map();
    let total = 0;
    for (const row of rows) {
      const raw = String(row.workspace == null ? '' : row.workspace).trim();
      const key = normWorkspacePath(raw);
      if (!key || isGenericWorkspace(raw)) continue;
      const n = Number(row.n) || 0;
      const hit = groups.get(key);
      if (hit) hit.count += n;
      else groups.set(key, { count: n, raw });
      total += n;
    }
    if (!total || !groups.size) return project;
    const best = [...groups.values()].sort((a, b) => (b.count - a.count) || a.raw.localeCompare(b.raw))[0];
    if (best.count * 2 < total) return project; // 不足 50%
    if (this.isWorkspaceOccupied(best.raw, [projectId, ...excludeIds])) return project;
    this.db.prepare('UPDATE projects SET workspace = ?, updated_at = ? WHERE id = ?').run(best.raw, Date.now(), projectId);
    return this.getProject(projectId);
  }

  /**
   * 存量事项补 workspace（B2b）：仅当目标为空时，按名下会话统计回填；不做启动时全量回填。
   * 返回最新事项行；条件不满足时保持原样。
   */
  backfillProjectWorkspace(projectId, { excludeIds = [] } = {}) {
    return this.tx(() => this._backfillProjectWorkspace(String(projectId == null ? '' : projectId).trim(), excludeIds));
  }

  /**
   * 手动合并两个推进事项（单事务）：
   * - 源事项全部会话迁移到目标并置 project_locked=1；
   * - decisions/rejected 归一化去重（目标顺序在前）；
   * - progress 取 updated_at 较新的一方，空则取另一方；
   * - nextStep 都非空且不同时用「；」拼接（目标在前）；
   * - state/workspace 保留目标；目标 workspace 为空时尝试源，再走 B2b 回填；
   * - 删除源事项并刷新目标 updated_at。任一步失败整体回滚。
   */
  mergeProjects(sourceId, targetId) {
    const sid = String(sourceId == null ? '' : sourceId).trim();
    const tid = String(targetId == null ? '' : targetId).trim();
    return this.tx(() => {
      if (!sid || !tid) throw new Error('合并事项失败：源事项和目标事项不能为空。');
      if (sid === tid) throw new Error('合并事项失败：不能把事项合并到它自己。');
      const source = this.getProject(sid);
      if (!source) throw new Error('合并事项失败：源事项不存在或已被删除。');
      const target = this.getProject(tid);
      if (!target) throw new Error('合并事项失败：目标事项不存在或已被删除。');
      if (source.archived) throw new Error('合并事项失败：源事项已结项，不能合并。');
      if (target.archived) throw new Error('合并事项失败：目标事项已结项，不能合并。');

      const now = Date.now();
      const movedConversations = Number(this.db.prepare(
        'UPDATE conversations SET project_id = ?, project_locked = 1 WHERE project_id = ?',
      ).run(tid, sid).changes || 0);

      const decisions = mergeMergedTextList(target.decisions, source.decisions);
      const rejected = mergeMergedTextList(target.rejected, source.rejected);
      const newer = (Number(source.updatedAt) || 0) > (Number(target.updatedAt) || 0) ? source : target;
      const older = newer === source ? target : source;
      const progress = String(newer.progress == null ? '' : newer.progress).trim()
        ? newer.progress
        : (String(older.progress == null ? '' : older.progress).trim() ? older.progress : '');
      const nextStep = mergeNextStep(target.nextStep, source.nextStep);

      let workspace = normWorkspacePath(target.workspace) ? target.workspace : null;
      if (!workspace && normWorkspacePath(source.workspace) && !isGenericWorkspace(source.workspace)
        && !this.isWorkspaceOccupied(source.workspace, [sid, tid])) {
        workspace = source.workspace;
      }

      this.db.prepare(`UPDATE projects SET name = ?, state = ?, workspace = ?, progress = ?, decisions_json = ?,
        rejected_json = ?, next_step = ?, archived = 0, updated_at = ? WHERE id = ?`)
        .run(target.name, target.state, workspace, String(progress == null ? '' : progress), JSON.stringify(decisions),
          JSON.stringify(rejected), nextStep, now, tid);
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(sid);
      if (!normWorkspacePath(workspace)) this._backfillProjectWorkspace(tid, [sid]);

      const project = this.getProject(tid);
      return {
        project,
        movedConversations,
        mergedDecisions: decisions.length,
        state: project ? project.state : target.state,
      };
    });
  }

  // ---------- 跨设备记忆包（mem0-memory-pack-v1，SPEC 2.2 第 4 点） ----------
  /** 导出全部常驻卡片与推进事项（含已归档）为可序列化记忆包，memories/projects 均为 JS 数组 */
  exportMemoryPack() {
    return {
      version: MEMORY_PACK_VERSION,
      exportedAt: new Date().toISOString(),
      memories: this.listMemories(),
      projects: this.listProjects({ includeArchived: true }),
    };
  }

  /**
   * 把记忆包幂等合并进当前库（单事务）。版本不符抛明确错误。
   *   projects：按 id 再按同名匹配；不存在则插入；已存在则合并 decisions/rejected 去重，
   *             导入项 updatedAt 更新时覆盖非空 state/progress/nextStep/workspace/archived。
   *   memories：仅接受 MEMORY_GROUPS 内的合法分组（其它分组跳过）；按 id 或 group+title 匹配；
   *             不存在则插入到该分组末尾；已存在且 body 不同且导入项更新时，把原 body 记入 superseded 再更新 body/tags。
   * 返回新建或实际发生合并更新的条数 { importedMemories, importedProjects }。
   */
  importMemoryPack(pack) {
    if (!pack || typeof pack !== 'object' || pack.version !== MEMORY_PACK_VERSION) {
      throw new Error(`invalid memory pack: version must be ${MEMORY_PACK_VERSION}`);
    }
    return this.tx(() => {
      let importedProjects = 0;
      let importedMemories = 0;

      for (const raw of Array.isArray(pack.projects) ? pack.projects : []) {
        if (!raw || typeof raw !== 'object') continue;
        const name = String(raw.name == null ? '' : raw.name).trim();
        if (!name) continue;
        const incomingAt = Number(raw.updatedAt) || 0;
        const local = raw.id ? this.db.prepare(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`).get(String(raw.id)) : null;
        const existing = local || this.db.prepare(`SELECT ${PROJECT_COLS} FROM projects WHERE name = ?`).get(name);
        if (!existing) {
          const id = raw.id ? String(raw.id) : crypto.randomUUID();
          const at = incomingAt || Date.now();
          this.db.prepare(`INSERT INTO projects(id, name, state, archived, workspace, progress, decisions_json, rejected_json,
            next_step, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, name, String(raw.state || '推进中'), raw.archived ? 1 : 0,
              raw.workspace ? String(raw.workspace) : null,
              String(raw.progress == null ? '' : raw.progress),
              JSON.stringify(normalizeList(raw.decisions)), JSON.stringify(normalizeList(raw.rejected)),
              String(raw.nextStep == null ? '' : raw.nextStep), Number(raw.createdAt) || at, at);
          importedProjects++;
          continue;
        }
        const decisions = dedupeList([...parseJsonArray(existing.decisions_json), ...normalizeList(raw.decisions)]);
        const rejected = dedupeList([...parseJsonArray(existing.rejected_json), ...normalizeList(raw.rejected)]);
        const arraysChanged = JSON.stringify(decisions) !== existing.decisions_json
          || JSON.stringify(rejected) !== existing.rejected_json;
        const newer = incomingAt > (Number(existing.updated_at) || 0);
        const next = {
          name: existing.name, state: existing.state, workspace: existing.workspace,
          progress: existing.progress, nextStep: existing.next_step, archived: existing.archived,
          updatedAt: Number(existing.updated_at) || 0,
        };
        if (newer) {
          next.name = name;
          if (raw.state) next.state = String(raw.state);
          if (raw.progress) next.progress = String(raw.progress);
          if (raw.nextStep) next.nextStep = String(raw.nextStep);
          if (raw.workspace) next.workspace = String(raw.workspace);
          next.archived = raw.archived ? 1 : 0;
          if (incomingAt > next.updatedAt) next.updatedAt = incomingAt;
        } else {
          next.name = existing.name;
        }
        if (arraysChanged || newer) {
          this.db.prepare(`UPDATE projects SET name = ?, state = ?, workspace = ?, progress = ?, decisions_json = ?,
            rejected_json = ?, next_step = ?, archived = ?, updated_at = ? WHERE id = ?`)
            .run(next.name, next.state, next.workspace, next.progress, JSON.stringify(decisions),
              JSON.stringify(rejected), next.nextStep, next.archived, next.updatedAt, existing.id);
          importedProjects++;
        }
      }

      for (const raw of Array.isArray(pack.memories) ? pack.memories : []) {
        if (!raw || typeof raw !== 'object') continue;
        const group = raw.group;
        if (!MEMORY_GROUPS.includes(group)) continue; // 非法分组直接跳过
        const title = String(raw.title == null ? '' : raw.title).trim();
        if (!title) continue;
        const body = String(raw.body == null ? '' : raw.body);
        const incomingAt = Number(raw.updatedAt) || 0;
        const local = raw.id ? this.db.prepare(`SELECT ${MEMORY_COLS} FROM memories WHERE id = ?`).get(String(raw.id)) : null;
        const existing = local || this.db.prepare(`SELECT ${MEMORY_COLS} FROM memories WHERE group_name = ? AND title = ?`).get(group, title);
        if (!existing) {
          const id = raw.id ? String(raw.id) : crypto.randomUUID();
          const at = incomingAt || Date.now();
          const order = this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM memories WHERE group_name = ?').get(group).n;
          this.db.prepare(`INSERT INTO memories(id, group_name, title, body, tags_json, source_ids_json, origin_label,
            superseded, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, group, title, body, JSON.stringify(normalizeList(raw.tags)), JSON.stringify(normalizeList(raw.sourceIds)),
              String(raw.originLabel || '手动录入'), String(raw.superseded || ''), order, Number(raw.createdAt) || at, at);
          importedMemories++;
          continue;
        }
        // 已存在：仅当导入项更新且 body 确实不同时，把原 body 存入 superseded 再更新 body/tags
        if (!(incomingAt > (Number(existing.updated_at) || 0)) || existing.body === body) continue;
        this.db.prepare('UPDATE memories SET body = ?, tags_json = ?, superseded = ?, updated_at = ? WHERE id = ?')
          .run(body, JSON.stringify(normalizeList(raw.tags)), String(existing.body || ''), incomingAt, existing.id);
        importedMemories++;
      }

      return { importedMemories, importedProjects };
    });
  }

  close() { this.db.close(); }
}

/**
 * 工作区路径归一化：反斜杠 → /、去尾部 /（保留根路径 /）、Windows 盘符路径转小写。
 * 非字符串或空白返回 ''，便于调用方直接判空。
 */
function normWorkspacePath(p) {
  if (typeof p !== 'string') return '';
  let s = p.trim().replace(/\\/g, '/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  if (/^[a-zA-Z]:(?:\/|$)/.test(s)) s = s.toLowerCase();
  return s;
}

/** 通用用户主目录形式：C:/Users/<名>、/Users/<名>、/home/<名>（不要求是当前机器的真实主目录） */
const GENERIC_HOME_RE = /^(?:[a-z]:\/users\/[^/]+|\/users\/[^/]+|\/home\/[^/]+)$/i;
const GENERIC_HOME_SUB_RE = /^(?:[a-z]:\/users\/[^/]+|\/users\/[^/]+|\/home\/[^/]+)\/(?:desktop|downloads|documents|桌面|下载|文档)$/i;
const GENERIC_HOME_SUBDIRS = new Set(['desktop', 'downloads', 'documents', '桌面', '下载', '文档']);

/**
 * 是否为「泛化目录」：空值、磁盘根、用户主目录本身、主目录下的桌面/下载/文档、系统临时目录。
 * 这些目录不能用来区分事项，写入事项 workspace 会吸走大量无关会话。
 * 比较前统一走 normWorkspacePath（反斜杠、尾部斜杠、Windows 盘符大小写）。
 */
function isGenericWorkspace(p) {
  const s = normWorkspacePath(p);
  if (!s) return true;
  // 磁盘根：normWorkspacePath('C:/') → 'c:'；POSIX 根保留 '/'
  if (s === '/' || /^[a-z]:$/.test(s)) return true;

  const home = normWorkspacePath(os.homedir());
  const lower = s.toLowerCase();
  if (home && lower === home.toLowerCase()) return true;
  if (GENERIC_HOME_RE.test(lower)) return true;
  if (GENERIC_HOME_SUB_RE.test(lower)) return true;
  if (home && lower.startsWith(`${home.toLowerCase()}/`)) {
    const sub = lower.slice(home.length + 1);
    if (GENERIC_HOME_SUBDIRS.has(sub)) return true;
  }

  const tmp = normWorkspacePath(os.tmpdir());
  if (tmp && lower === tmp.toLowerCase()) return true;
  if (lower === '/tmp') return true;
  // Windows 常见临时目录（...\AppData\Local\Temp）与 Unix /tmp 的尾段
  if (/(^|\/)temp$/.test(lower)) return true;
  return false;
}

/** parent 是否等于 child 或为 child 的上级目录（均已归一化，空值不算命中） */
function workspaceContains(parent, child) {
  const a = normWorkspacePath(parent);
  const b = normWorkspacePath(child);
  if (!a || !b) return false;
  return b === a || b.startsWith(a === '/' ? '/' : `${a}/`);
}

/** 两个 workspace 是否相等或互为上下级（任一方为空返回 false） */
function workspacesOverlap(a, b) {
  const x = normWorkspacePath(a);
  const y = normWorkspacePath(b);
  if (!x || !y) return false;
  return workspaceContains(x, y) || workspaceContains(y, x);
}

/** 合并/去重比较：trim 后去掉末尾句号、分号（中英文） */
function normalizeMergedText(value) {
  return String(value == null ? '' : value).trim().replace(/[。；;.]+$/, '').trim();
}

/** 合并两个字符串数组：按 normalizeMergedText 去重，primary 顺序在前，保留原有文字（仅 trim） */
function mergeMergedTextList(primary, secondary) {
  const seen = new Set();
  const out = [];
  for (const value of [...normalizeList(primary), ...normalizeList(secondary)]) {
    const text = String(value).trim();
    const key = normalizeMergedText(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/** 合并下一步：两者都非空且归一化后不同 → 目标；源（用中文分号分隔），否则取非空方 */
function mergeNextStep(primary, secondary) {
  const a = String(primary == null ? '' : primary).trim();
  const b = String(secondary == null ? '' : secondary).trim();
  if (a && b && normalizeMergedText(a) !== normalizeMergedText(b)) return `${a}；${b}`;
  return a || b;
}

/** 本地时区日期 YYYY-MM-DD */
function localDay(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function deriveTitle(messages) {
  const first = messages.find((m) => m.role === 'user');
  if (!first) return '';
  return first.content.replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** 首条用户消息原文（skipped.first_line 用；找不到返回空串） */
function firstUserText(messages) {
  const first = (Array.isArray(messages) ? messages : []).find((m) => m && m.role === 'user' && typeof m.content === 'string');
  return first ? first.content.trim() : '';
}

/** 用户轮数（只看 role='user'） */
function countUserTurns(messages) {
  return (Array.isArray(messages) ? messages : []).filter((m) => m && m.role === 'user').length;
}

function snippet(text, terms, radius = 80) {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) { at = lower.indexOf(t.toLowerCase()); if (at >= 0) break; }
  if (at < 0) return text.slice(0, radius * 2);
  const start = Math.max(0, at - radius);
  const end = Math.min(text.length, at + radius);
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '');
}

/** JSON 列 → JS 数组（空值/非法内容一律回退空数组，绝不向上抛） */
function parseJsonArray(text) {
  if (Array.isArray(text)) return text;
  if (text == null || text === '') return [];
  try {
    const v = JSON.parse(String(text));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

/** JSON 对象解析：损坏或不是对象时返回 {}（草稿载荷兜底） */
function parseJsonObject(text) {
  if (text && typeof text === 'object' && !Array.isArray(text)) return text;
  if (text == null || text === '') return {};
  try {
    const v = JSON.parse(String(text));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

/** 事项结论归一化：去全部空白与常见中英文标点后转小写，只用于「是否同一句」去重。 */
function normalizeDecisionText(value) {
  return String(value == null ? '' : value).trim()
    .replace(/[\s\u3000]/g, '')
    .replace(/[，,。.、；;：:！!？?（）()【】\[\]《》<>「」『』“”"'‘’`—–\-_/\\|·~@#$%^&*+=]/g, '')
    .toLowerCase();
}

/** 入参数组归一化：去掉 null/undefined/空白项并转字符串 */
function normalizeList(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => x != null && String(x).trim() !== '').map((x) => String(x));
}

/** 合并导入时对字符串数组去重（保留首次出现顺序） */
function dedupeList(v) {
  const seen = new Set();
  const out = [];
  for (const x of normalizeList(v)) {
    if (seen.has(x)) continue;
    seen.add(x);
    out.push(x);
  }
  return out;
}

/** skipped_conversations 行 → 前端对象（snake_case 转 camelCase） */
function skippedRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    source: r.source || '',
    sourceLocator: r.source_locator || '',
    title: r.title || '',
    firstLine: r.first_line || '',
    userTurns: Number(r.user_turns) || 0,
    msgCount: Number(r.msg_count) || 0,
    reason: r.reason,
    projectId: r.project_id == null ? null : r.project_id,
    backupFile: r.backup_file || '',
    skippedAt: Number(r.skipped_at) || 0,
  };
}

/** memories 行 → 对外对象（tags / sourceIds 解析成数组；primaryTag 由主进程统一计算，前端不再维护第二份枚举） */
function memoryRow(r) {
  if (!r) return null;
  const tags = parseJsonArray(r.tags_json);
  return {
    id: r.id,
    group: r.group_name,
    title: r.title,
    body: r.body,
    tags,
    primaryTag: primaryTagOf({ tags }),
    sourceIds: parseJsonArray(r.source_ids_json),
    originLabel: r.origin_label,
    superseded: r.superseded || '',
    sortOrder: r.sort_order,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** projects 行 → 对外对象（decisions / rejected 解析成数组，archived 为布尔） */
function projectRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    state: r.state,
    archived: !!r.archived,
    workspace: r.workspace == null ? null : r.workspace,
    progress: r.progress || '',
    decisions: parseJsonArray(r.decisions_json),
    rejected: parseJsonArray(r.rejected_json),
    nextStep: r.next_step || '',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

module.exports = {
  Store,
  MEMORY_GROUPS,
  LOCAL_SOURCES,
  WEB_SOURCES,
  ALL_SOURCES,
  AI_MAX_FAILS,
  SKIP_AGENT_TASKS_KV,
  hash,
  localDay,
  normWorkspacePath,
  isGenericWorkspace,
  workspaceContains,
  workspacesOverlap,
};
