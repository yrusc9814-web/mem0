'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const electron = require('electron');
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, nativeTheme, shell, clipboard, dialog } = electron;
const { dataDir, dataDirSource, setPointerFile, getPointerFile, sourceRoots } = require('./paths');
const datamove = require('./datamove');
const { Store, LOCAL_SOURCES, WEB_SOURCES, MEMORY_GROUPS } = require('./db');
const { AiOrganizer, splitPastedTextToDrafts } = require('./ai-organizer');
const { LocalIngestor } = require('./ingest');
// ./mcp（MCP SDK + zod，冷启动约 400ms）和 ./bridge（ws）在窗口出来后才 require，见 startServices()
const { TrayPopover } = require('./tray-window');
const { TrayStats } = require('./stats');
const register = require('./register');
const platform = require('./platform');
const { cleanupForQuit } = require('./quit');
const { createAutoLaunch, hasHiddenFlag } = require('./autolaunch');

const VERSION = app.getVersion();
// Windows 任务栏图标/分组需要与 build.appId 一致的 AppUserModelId
if (process.platform === 'win32') app.setAppUserModelId('dev.mem0.desktop');
const APP_ICON = path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
// Windows 开机静默自启动：仅 Windows 安装版可读写系统登录项（AC1）
const autoLaunch = createAutoLaunch({ app });

// 单实例
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null;
let tray = null;
let popover = null;
let store, ingestor, mcp, bridge, trayStats, aiOrganizer;
let quitting = false;
let quitCleanupStarted = false; // 退出清理只跑一次（防重入）
let quitConfirmed = false; // macOS 用户已确认退出
let quitDialogOpen = false; // 退出确认框是否正开着（再按 ⌘Q 不重复弹）
let systemShuttingDown = false; // 系统关机 / 注销 / 重启，不弹确认
// 主窗口当前页面/会话（renderer 通过 'nav' 上报，托盘跳转也会记下）；窗口销毁重建后按它恢复
let lastNav = null;
const PRELOAD = path.join(__dirname, '..', 'preload', 'index.js');
const RENDERER = path.join(__dirname, '..', 'renderer');

/** 彻底退出：标记后不再重建窗口、托盘小窗直接销毁 */
function quitApp() {
  quitting = true;
  app.isQuitting = true;
  if (popover) popover.destroy();
  app.quit();
}

/** 退出清理：各项并行，整体最多 3 秒（QUIT_CLEANUP_TIMEOUT_MS）；结束后（含超时）强制退出 */
const runQuitCleanup = () => cleanupForQuit({
  tasks: [
    // 数据库最后关：等扫描、MCP、桥接都收尾后再关，避免在途扫描写到已关闭的库
    async () => {
      aiOrganizer?.stop();
      await Promise.allSettled([ingestor?.stopAndWait(), mcp?.close(), bridge?.close()]);
      if (store && !storeClosed) { storeClosed = true; store.close(); }
    },
  ],
  exit: (code) => app.exit(code),
});

/** macOS 应用菜单（仅菜单栏）；Windows/Linux 无菜单 */
function setupAppMenu() {
  if (!platform.needsAppMenu()) return;
  Menu.setApplicationMenu(Menu.buildFromTemplate(platform.appMenuTemplate({ appName: 'mem0' })));
}
// starting=true：服务还没开始/正在启动（窗口先出来，服务随后并行启动），这期间不算异常
const services = { mcp: { ok: false, starting: true, error: null, url: null }, bridge: { ok: false, starting: true, error: null, url: null } };
/** 服务异常 = 启动结束了但没起来；启动中不算 */
const serviceDown = (s) => !s.ok && !s.starting;

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 820,
    minHeight: 520,
    title: 'mem0',
    icon: APP_ICON,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#262624' : '#FAF9F5',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  const w = win;
  w.removeMenu();
  w.loadFile(path.join(RENDERER, 'index.html'));
  // 先隐藏、加载好再显示（背景色与主题一致），避免白屏闪
  w.once('ready-to-show', () => { if (w.isDestroyed()) return; w.show(); w.focus(); });
  // 外链一律用系统浏览器打开
  w.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  // 重建的窗口：加载完按主进程记住的页面/会话恢复（首次创建时 lastNav 为空，不恢复）
  w.webContents.once('did-finish-load', () => { if (lastNav) push('navigate', lastNav); });
  // 点关闭 = 真正销毁窗口（省内存）；托盘常驻，后台备份不受影响，下次 openMain 重建
  w.on('closed', () => {
    if (win === w) win = null;
    // macOS：关掉主窗口后只留菜单栏图标，隐藏 Dock
    if (platform.shouldHideDock() && app.dock) app.dock.hide();
  });
}

/** 主窗口的 webContents：窗口不存在或已销毁时为 null（所有向主窗口 send 的地方都先经过它） */
const mainWc = () => (win && !win.isDestroyed() ? win.webContents : null);

/** 原生对话框：主窗口还在就用它做父窗口，已销毁时退回无父窗口调用 */
const showBox = (opts) => (win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));
const showOpen = (opts) => (win && !win.isDestroyed() ? dialog.showOpenDialog(win, opts) : dialog.showOpenDialog(opts));
const showSave = (opts) => (win && !win.isDestroyed() ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts));

/** 规整 renderer 上报的页面/会话，脏数据一律丢弃 */
function sanitizeNav(nav) {
  if (!nav || typeof nav !== 'object') return null;
  const view = typeof nav.view === 'string' ? nav.view.slice(0, 32) : '';
  if (!view) return null;
  return { view, conversationId: nav.conversationId == null ? '' : String(nav.conversationId).slice(0, 128) };
}

function createTray() {
  // macOS：模板图标 trayTemplate.png（16pt）+ 同目录 trayTemplate@2x.png 自动作为 2x 表示，
  // setTemplateImage(true) 让系统按深/浅色菜单栏自动反色。
  // Windows/Linux：沿用彩色 tray.png（同目录 tray@2x.png 为 2x 表示）。
  const mac = platform.isMac();
  const iconPath = platform.trayIconPath({ dirname: __dirname, rendererDir: RENDERER });
  const icon = nativeImage.createFromPath(iconPath);
  if (mac) {
    try { icon.setTemplateImage(true); } catch { /* ignore */ }
  }
  const TRAY = 16;
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty()
    : mac || icon.getSize().width === TRAY ? icon : icon.resize({ width: TRAY, height: TRAY, quality: 'best' }));
  tray.setToolTip('mem0 · 正在备份 AI 对话');
  // 右键：极简原生菜单兜底。不用 setContextMenu —— 那样在 macOS 上左键也会弹菜单，抢掉小窗
  const menu = Menu.buildFromTemplate([
    { label: '打开 mem0', click: () => openMain() },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() },
  ]);
  popover = new TrayPopover({
    electron, tray, preload: PRELOAD, htmlPath: path.join(RENDERER, 'tray.html'),
    onShow: () => popover.send('tray-state', trayState()),
  });
  // 左键：只切换托盘小窗，不直接弹主窗口
  tray.on('click', () => popover.toggle());
  tray.on('right-click', () => { popover.hide(); tray.popUpContextMenu(menu); });
  // Linux（AppIndicator）多数桌面不发 click / right-click 事件，只能挂原生菜单
  if (process.platform === 'linux') tray.setContextMenu(menu);
}

/** 打开并聚焦完整主窗口；新建的窗口等 ready-to-show 再显示（show:false 防白屏闪） */
function openMain() {
  if (platform.shouldShowDock() && app.dock) app.dock.show();
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/** 托盘小窗数据：今日备份 / 今日互通 / 最近 4 条 / 同步状态 */
function trayState() {
  const snap = trayStats ? trayStats.snapshot({ limit: 4 }) : { todayMessages: 0, mcpCallsToday: 0, recent: [] };
  const local = ingestor ? ingestor.getStatus() : [];
  const errors = local.filter((x) => x.enabled && x.error).length + (serviceDown(services.mcp) ? 1 : 0) + (serviceDown(services.bridge) ? 1 : 0);
  const lastScan = Math.max(0, ...local.map((x) => x.lastScanAt || 0));
  return { ...snap, errors, lastSyncAt: lastScan || Date.now(), scanning: !!(ingestor && ingestor.running) };
}
const pushTray = () => { if (popover) popover.send('tray-state', trayState()); };
const mcpCallsToday = () => (trayStats ? trayStats.mcpCallsToday() : 0);

const push = (channel, payload) => { const wc = mainWc(); if (wc) wc.send(channel, payload); };
const pushAll = (channel, payload) => { push(channel, payload); if (popover) popover.send(channel, payload); };

/** 4 个固定常驻分组的展示元数据（顺序以 db.MEMORY_GROUPS 为准，空库也返回） */
const MEMORY_GROUP_META = {
  '个人与职业背景': { icon: 'user', copyLabel: '复制本页' },
  '协作与沟通准则': { icon: 'shield', copyLabel: '复制准则 MD' },
  '环境与工作流': { icon: 'monitor', copyLabel: '复制本页' },
  '踩坑与经验库': { icon: 'bulb', copyLabel: '复制本页', presetTags: ['Windows', 'Electron', 'SQLite', '网络/代理'] },
};
const memoryGroupMeta = () => MEMORY_GROUPS.map((id) => ({ id, ...(MEMORY_GROUP_META[id] || { icon: 'bulb', copyLabel: '复制本页' }) }));

/** AI 尚未初始化时的公开状态兜底（同样不含 apiKey） */
const EMPTY_AI_STATE = {
  enabled: false, provider: 'deepseek', baseUrl: '', model: '',
  apiMode: 'chat_completions',
  reasoningEffort: '',
  hasKey: false, keyHint: '', statusText: '未配置', statusOk: false,
  unorganizedCount: 0, organizing: false,
};

/**
 * 创建后台 AI 整理器：注入 electron（safeStorage 加密密钥、net.fetch 复用系统代理）。
 * 包一层 organizeConversation：每条整理完成后向渲染层推送最新 fullState，前端实时刷新。
 */
function createAiOrganizer() {
  const organizer = new AiOrganizer({ store, electron });
  const organize = organizer.organizeConversation.bind(organizer);
  organizer.organizeConversation = async (id) => {
    const result = await organize(id);
    if (result) push('changed', fullState());
    return result;
  };
  return organizer;
}

function fullState() {
  const mcpUrl = services.mcp.url;
  return {
    version: VERSION,
    dataDir: dataDir(),
    dataDirSource: dataDirSource(),
    stats: store.stats(),
    projects: store.listProjects({ includeArchived: true }),
    memories: store.listMemories(),
    memoryGroups: memoryGroupMeta(),
    ai: aiOrganizer ? aiOrganizer.getPublicState() : { ...EMPTY_AI_STATE },
    skipAgentLogs: store.getSkipAgentTasksEnabled(),
    autoLaunch: autoLaunch.get(),
    localSources: ingestor.getStatus(),
    webSources: WEB_SOURCES.map((p) => ({ id: `${p}-web`, platform: p, enabled: store.isSourceEnabled(`${p}-web`) })),
    services,
    bridge: bridge ? bridge.status() : { connected: 0, paired: 0 },
    clients: mcpUrl ? register.listClients(mcpUrl) : [],
    manualConfig: mcpUrl ? register.manualConfig(mcpUrl) : '',
    mcpCallsToday: mcpCallsToday(),
  };
}

/**
 * T10-2：后台按当前规则重判已入库会话（只改 ai_kind 标记，不删除）。
 * 同一规则版本只跑一次；重判期间 store 内部分批让出事件循环，不阻塞界面。
 * 跑完推一次状态；首次出现待清理候选时再推一次 classify-notice（渲染层弹一次 toast）。
 */
async function reclassifyInBackground() {
  if (!store || quitting) return null;
  const r = await store.reclassifyStoredConversations({ batchSize: 200 });
  if (!r || !r.ran) return r;
  if (r.markedAgent || r.markedTrivial) {
    push('changed', fullState());
    pushTray();
  }
  if (r.notice) push('classify-notice', { version: r.version, agentTask: r.agentTask });
  return r;
}

function registerIpc() {
  // 所有 IPC 只接受来自本应用页面的调用
  const guard = (fn) => (event, ...args) => {
    if (!event.senderFrame || !event.senderFrame.url.startsWith('file://')) throw new Error('forbidden');
    return fn(...args);
  };
  ipcMain.handle('state', guard(() => fullState()));
  ipcMain.handle('list', guard((opts) => store.listConversations(opts || {})));
  ipcMain.handle('search', guard((q, opts) => store.search(q, opts || {})));
  // 详情页只读最近 N 条（tail），翻页/复制全文按 seq 区间读（fromSeq/limit）
  ipcMain.handle('read', guard((id, opts) => {
    const o = opts || {};
    if (o.tail > 0) {
      const n = Math.min(Math.floor(o.tail), 2000);
      const meta = store.getConversation(id, { limit: 0 }); // 只取会话元数据，不读正文
      if (!meta) return null;
      // 最近一页：fromSeq = max(0, message_count - n)
      const fromSeq = Math.max(0, (meta.message_count || 0) - n);
      return store.getConversation(id, { fromSeq, limit: n });
    }
    if (o.fromSeq !== undefined || o.limit !== undefined) {
      const fromSeq = Math.max(0, Math.floor(o.fromSeq) || 0);
      const limit = Math.min(Math.max(1, Math.floor(o.limit) || 200), 2000);
      return store.getConversation(id, { fromSeq, limit });
    }
    return store.getConversation(id, { limit: 2000 });
  }));
  // ---------- v4：记录页会话元数据 / 记忆页卡片与推进事项 / 设置页 AI ----------
  ipcMain.handle('updateConvMeta', guard((id, patch) => {
    const conversation = store.updateConversationMeta(id, patch || {});
    // 同时保留顶层会话字段（title / project_id 等）与 conversation 包装，兼容前端两种取法
    return { ...(conversation || {}), conversation, state: fullState() };
  }));
  ipcMain.handle('saveProject', guard((proj) => {
    const input = proj && typeof proj === 'object' ? proj : {};
    const { settleCards, ...fields } = input;
    const project = store.saveProject(fields);
    // 结项归档时可选把拍板结论转存为常驻卡片（仅接受 4 个合法分组）
    if (Array.isArray(settleCards)) {
      for (const card of settleCards) {
        if (!card || typeof card !== 'object') continue;
        const group = MEMORY_GROUPS.includes(card.group) ? card.group
          : MEMORY_GROUPS.includes(card.target) ? card.target : null;
        const title = String(card.title == null ? '' : card.title).trim();
        if (!group || !title) continue;
        store.saveMemory({
          group,
          title,
          body: card.body,
          tags: card.tags,
          sourceIds: card.sourceIds,
          originLabel: card.originLabel || '手动录入',
        });
      }
    }
    return { project, state: fullState() };
  }));
  ipcMain.handle('deleteProject', guard((id) => {
    const project = store.deleteProject(id);
    return { ...(project || {}), project, state: fullState() };
  }));
  ipcMain.handle('mergeProjects', guard((sourceId, targetId) => {
    const result = store.mergeProjects(sourceId, targetId);
    return { ...result, state: fullState() };
  }));
  ipcMain.handle('saveMemory', guard((card) => {
    const memory = store.saveMemory(card || {});
    return { ...(memory || {}), memory, state: fullState() };
  }));
  ipcMain.handle('moveMemory', guard((id, patch) => {
    const memory = store.moveMemory(id, patch || {});
    return { ...(memory || {}), memory, state: fullState() };
  }));
  ipcMain.handle('deleteMemory', guard((id) => {
    const memory = store.deleteMemory(id);
    return { ...(memory || {}), memory, state: fullState() };
  }));
  // 粘贴导入确认：target 为 4 个常驻分组之一，或 '__new_project__' 新建推进事项
  ipcMain.handle('batchImportMemories', guard((items) => {
    const list = Array.isArray(items) ? items : (items && Array.isArray(items.items) ? items.items : []);
    const memories = [];
    const projects = [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const target = String(raw.target || raw.group || '').trim();
      const title = String(raw.title == null ? '' : raw.title).trim();
      const body = String(raw.body == null ? '' : raw.body);
      if (target === '__new_project__' || raw.kind === 'project') {
        const name = title || body.split('\n')[0].trim().slice(0, 120);
        if (!name) continue;
        const project = store.saveProject({
          name,
          state: raw.state || '推进中',
          workspace: raw.workspace,
          progress: raw.progress || body,
          decisions: raw.decisions,
          rejected: raw.rejected,
          nextStep: raw.nextStep,
        });
        if (project) projects.push(project);
        continue;
      }
      if (!title) continue;
      const group = MEMORY_GROUPS.includes(target) ? target : MEMORY_GROUPS[0];
      const memory = store.saveMemory({
        group,
        title,
        body,
        tags: raw.tags,
        sourceIds: raw.sourceIds,
        originLabel: raw.originLabel || '手动录入',
      });
      if (memory) memories.push(memory);
    }
    return {
      memories,
      projects,
      importedMemories: memories.length,
      importedProjects: projects.length,
      state: fullState(),
    };
  }));
  ipcMain.handle('splitImportText', guard(async (raw, fallbackGroup) => {
    const fallback = MEMORY_GROUPS.includes(fallbackGroup) ? fallbackGroup : MEMORY_GROUPS[0];
    if (aiOrganizer) return aiOrganizer.splitImportWithAI(raw, fallback);
    return splitPastedTextToDrafts(raw, fallback);
  }));
  ipcMain.handle('saveAiConfig', guard((cfg) => {
    aiOrganizer.saveConfig(cfg || {});
    const state = fullState();
    push('changed', state);
    return state;
  }));
  // 只读获取模型列表：绝不调用 saveConfig，不污染后台运行态（AC3.1）
  ipcMain.handle('fetchAiModels', guard((cfg) => aiOrganizer.fetchAiModels(cfg || {})));
  // 只读解析单个模型的推理档位（AC4.1 / AC4.2）：同样绝不调用 saveConfig
  ipcMain.handle('resolveAiModelEfforts', guard((cfg, modelId) => aiOrganizer.resolveModelEfforts(cfg || {}, modelId)));
  ipcMain.handle('testAiConfig', guard(async (cfg) => {
    const result = await aiOrganizer.testConfig(cfg || {});
    const state = fullState();
    push('changed', state);
    return { ...result, state };
  }));
  // T9a：不抓取 AI 执行记录开关、清理预览/执行、已跳过列表
  ipcMain.handle('setSkipAgentLogs', guard((enabled) => {
    store.setSkipAgentTasksEnabled(!!enabled);
    // 重新开启「不抓取 AI 执行记录」：按当前规则补跑一次重判（后台，不阻塞返回）
    if (enabled) reclassifyInBackground().catch((e) => console.error('[classify] recheck', e));
    const state = fullState();
    push('changed', state);
    return state;
  }));
  ipcMain.handle('conversationKindCounts', guard((opts) => store.conversationKindCounts(opts || {})));
  ipcMain.handle('previewAgentTaskCleanup', guard(() => store.previewAgentTaskCleanup()));
  ipcMain.handle('cleanupAgentTasks', guard(async (ids) => {
    // 先暂停整理队列并等当前一条结束；finally 里恢复，任何失败都不让队列停住
    if (aiOrganizer) await aiOrganizer.pause();
    try {
      const result = await store.cleanupAgentTasks(ids);
      const state = fullState();
      push('changed', state);
      return { ...result, state };
    } finally {
      if (aiOrganizer) aiOrganizer.resume();
    }
  }));
  ipcMain.handle('listSkippedConversations', guard((opts) => {
    const items = store.listSkippedConversations(opts || {});
    return { items, total: store.countSkippedConversations() };
  }));
  ipcMain.handle('restoreSkippedConversation', guard(async (id) => {
    const result = store.restoreSkipped(id);
    // 本机来源：游标已被删除，立刻对该来源触发一次重新扫描，让原文件被重读入库
    if (result.restored === 'rescan' && ingestor) await ingestor.scanOnce();
    const state = fullState();
    push('changed', state);
    return { ...result, state };
  }));
  ipcMain.handle('organizeOld', guard(async (opts) => {
    const result = await aiOrganizer.organizeOldConversations(opts || {});
    const state = fullState();
    push('changed', state);
    return { ...result, state };
  }));
  ipcMain.handle('exportMemoryPack', guard(async () => {
    const pack = store.exportMemoryPack();
    const stamp = new Date().toISOString().slice(0, 10);
    const picked = await showSave({
      title: '导出记忆包',
      defaultPath: path.join(dataDir(), `mem0-memory-pack-${stamp}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (!picked || picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    await fs.writeFile(picked.filePath, JSON.stringify(pack, null, 2), 'utf8');
    return {
      ok: true,
      filePath: picked.filePath,
      counts: { memories: pack.memories.length, projects: pack.projects.length },
    };
  }));
  ipcMain.handle('importMemoryPack', guard(async () => {
    const picked = await showOpen({
      title: '导入记忆包',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (!picked || picked.canceled || !picked.filePaths || !picked.filePaths[0]) {
      return { ok: false, canceled: true, state: fullState() };
    }
    let pack;
    try {
      pack = JSON.parse(await fs.readFile(picked.filePaths[0], 'utf8'));
    } catch (e) {
      return { ok: false, error: `无法读取记忆包：${String(e.message || e)}`, state: fullState() };
    }
    try {
      const result = store.importMemoryPack(pack);
      const state = fullState();
      push('changed', state);
      return { ok: true, ...result, state };
    } catch (e) {
      return { ok: false, error: String(e.message || e), state: fullState() };
    }
  }));
  // T9b-5：整理旧踩坑库（备份 → 分桶草稿 → 逐批预览应用 → 从备份恢复）
  ipcMain.handle('startPitfallCleanup', guard(async () => {
    const result = await aiOrganizer.startPitfallCleanup({ background: true });
    const state = fullState();
    push('changed', state);
    return { ...result, state };
  }));
  ipcMain.handle('pausePitfallCleanup', guard(() => {
    const preview = aiOrganizer.pausePitfallCleanup();
    const state = fullState();
    push('changed', state);
    return { ...preview, state };
  }));
  ipcMain.handle('resumePitfallCleanup', guard(async () => {
    const result = await aiOrganizer.resumePitfallCleanup({ background: true });
    const state = fullState();
    push('changed', state);
    return { ...result, state };
  }));
  ipcMain.handle('pitfallCleanupState', guard(() => aiOrganizer.getPitfallCleanupPreview()));
  ipcMain.handle('applyPitfallCleanupBatch', guard((batchId) => {
    const result = aiOrganizer.applyPitfallCleanupBatch(String(batchId || ''));
    const state = fullState();
    push('changed', state);
    return { ...result, state };
  }));
  ipcMain.handle('discardPitfallCleanupBatch', guard((batchId) => {
    const result = aiOrganizer.discardPitfallCleanupBatch(String(batchId || ''));
    const state = fullState();
    push('changed', state);
    return { ...result, state };
  }));
  ipcMain.handle('applyAllPitfallCleanup', guard((runId) => {
    const result = aiOrganizer.applyAllPitfallCleanup(String(runId || ''));
    const state = fullState();
    push('changed', state);
    return { ...result, state };
  }));
  ipcMain.handle('listPitfallBackups', guard(() => aiOrganizer.listPitfallBackups()));
  ipcMain.handle('restorePitfallBackup', guard(async () => {
    const picked = await showOpen({
      title: '从备份恢复踩坑库',
      defaultPath: path.join(dataDir(), 'backups'),
      properties: ['openFile'],
      filters: [{ name: '踩坑库备份', extensions: ['json'] }],
    });
    if (!picked || picked.canceled || !picked.filePaths || !picked.filePaths[0]) {
      return { ok: false, canceled: true, state: fullState() };
    }
    if (!/^pitfall-.*\.json$/.test(path.basename(picked.filePaths[0]))) {
      return { ok: false, error: '请选择 backups 目录下的 pitfall-*.json 备份', state: fullState() };
    }
    try {
      const result = aiOrganizer.restorePitfallBackup(picked.filePaths[0]);
      const state = fullState();
      push('changed', state);
      return { ...result, state };
    } catch (e) {
      return { ok: false, error: `恢复失败：${String(e.message || e)}`, state: fullState() };
    }
  }));

  // T10-3：记录页批量删除（确认框在渲染层；主进程负责备份 + 分块删除 + 两种墓碑）
  ipcMain.handle('deleteConversations', guard(async (ids, opts) => {
    const o = opts && typeof opts === 'object' ? opts : {};
    // 先暂停整理队列并等当前一条结束；finally 里恢复，任何失败都不让队列停住
    if (aiOrganizer) await aiOrganizer.pause();
    try {
      const result = await store.deleteConversations(ids, { neverRecapture: !!o.neverRecapture });
      const state = fullState();
      push('changed', state);
      return { ...result, state };
    } finally {
      if (aiOrganizer) aiOrganizer.resume();
    }
  }));
  ipcMain.handle('delete', guard(async (id) => {
    const { response } = await showBox({ type: 'warning', buttons: ['删除', '取消'], defaultId: 1, cancelId: 1, message: '从 mem0 删除这个会话？', detail: '只删除本地备份，不影响原平台。若原会话之后有新消息，会被重新备份。' });
    if (response !== 0) return false;
    store.deleteConversation(id);
    return true;
  }));
  ipcMain.handle('setSource', guard((source, enabled) => { store.setSourceEnabled(source, !!enabled); if (enabled && LOCAL_SOURCES.includes(source)) ingestor.scanOnce(); return fullState(); }));
  ipcMain.handle('rescan', guard(async () => { await ingestor.scanOnce(); return fullState(); }));
  ipcMain.handle('connectClient', guard((id) => { if (services.mcp.url) register.connectClient(id, services.mcp.url); return fullState(); }));
  ipcMain.handle('disconnectClient', guard((id) => { register.disconnectClient(id); return fullState(); }));
  ipcMain.handle('pairCode', guard(() => bridge ? bridge.newPairCode() : null));
  ipcMain.handle('revokeExtensions', guard(() => { bridge && bridge.revokeAll(); return fullState(); }));
  ipcMain.handle('setTheme', guard((pref) => {
    const p = ['light', 'dark'].includes(pref) ? pref : 'system';
    store.setKv('theme', p);
    nativeTheme.themeSource = p;
    if (win && !win.isDestroyed()) win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#262624' : '#FAF9F5');
    return p;
  }));
  // Windows 开机静默自启动：读取状态 / 切换（非 Windows 或未安装版由 autolaunch.js 返回 supported:false + 原因）
  ipcMain.handle('getAutoLaunch', guard(() => autoLaunch.get()));
  ipcMain.handle('setAutoLaunch', guard((enabled) => autoLaunch.set(enabled)));
  ipcMain.handle('copy', guard((text) => { clipboard.writeText(String(text)); return true; }));
  ipcMain.handle('openDataDir', guard(() => shell.openPath(dataDir())));
  ipcMain.handle('changeDataDir', guard(() => changeDataDir()));
  ipcMain.handle('openUrl', guard((url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); }));
  // renderer 上报当前页面/会话：主窗口被销毁重建后按它恢复
  ipcMain.on('nav', (event, nav) => {
    if (!event.senderFrame || !event.senderFrame.url.startsWith('file://')) return;
    lastNav = sanitizeNav(nav);
  });

  // ---------- 托盘小窗 ----------
  // 需要知道调用方窗口的通道：只接受托盘小窗自己的 webContents
  const fromPopover = (fn) => (event, ...args) => {
    if (!event.senderFrame || !event.senderFrame.url.startsWith('file://')) throw new Error('forbidden');
    if (!popover || !popover.alive || event.sender !== popover.win.webContents) throw new Error('forbidden');
    return fn(...args);
  };
  ipcMain.handle('trayState', guard(() => trayState()));
  ipcMain.handle('trayRescan', guard(async () => { await ingestor.scanOnce(); push('changed', fullState()); return trayState(); }));
  ipcMain.handle('trayResize', fromPopover((h) => { popover.setPanelHeight(h); return true; }));
  ipcMain.handle('trayHide', fromPopover(() => { popover.hide(); return true; }));
  ipcMain.handle('trayOpenMain', fromPopover(() => { popover.hide(); openMain(); return true; }));
  ipcMain.handle('trayOpenConversation', fromPopover((id) => {
    popover.hide();
    openMain();
    const nav = { view: 'records', conversationId: String(id || '') };
    lastNav = nav;
    // 主窗口还在加载时不直接发：加载完由 createWindow 的 did-finish-load 按 lastNav 恢复
    const wc = mainWc();
    if (wc && !wc.isLoading()) push('navigate', nav);
    return true;
  }));
  ipcMain.handle('trayQuit', fromPopover(() => { quitApp(); return true; }));
}

/** 重启：免安装版 / AppImage 用外层可执行文件，其余照旧 app.relaunch() */
function relaunchApp() {
  const opts = datamove.relaunchOptions(process.env, process.execPath, process.argv);
  if (opts) app.relaunch(opts); else app.relaunch();
}

/** 设置 → 数据目录 → 更改：选文件夹 → 确认 → 停服务、关库 → 复制核对 → 写指针 → 重启。旧目录保留 */
let movingData = false;
let storeClosed = false;
async function changeDataDir() {
  if (movingData) return { ok: false, error: '正在搬迁中' };
  if (process.env.MEM0_DATA_DIR) {
    await showBox({ type: 'info', buttons: ['好'], message: '数据目录现在由环境变量 MEM0_DATA_DIR 指定', detail: '请先删除这个环境变量并重启 mem0，再在这里更改。' });
    return { ok: false, error: 'env' };
  }
  const current = dataDir();
  const pick = await showOpen({ title: '选择新的数据目录', buttonLabel: '选择', properties: ['openDirectory', 'createDirectory', 'promptToCreate'] });
  if (pick.canceled || !pick.filePaths || !pick.filePaths[0]) return { ok: false, error: 'canceled' };
  const plan = datamove.planTarget(current, pick.filePaths[0]);
  if (!plan.ok) {
    await showBox({ type: 'warning', buttons: ['好'], message: '不能用这个文件夹', detail: plan.error });
    return { ok: false, error: plan.error };
  }
  const reuse = plan.mode === 'use-existing';
  const { response } = await showBox(reuse ? {
    type: 'question', buttons: ['改用那里的数据', '取消'], defaultId: 0, cancelId: 1,
    message: '这个文件夹里已经有 mem0 数据',
    detail: `改用 ${plan.target} 里的数据？\n当前数据不会搬过去，也不会删除。mem0 会自动重启。`,
  } : {
    type: 'question', buttons: ['开始搬迁', '取消'], defaultId: 0, cancelId: 1,
    message: '把数据搬到新位置？',
    detail: `从 ${current}\n到 ${plan.target}\n\n搬迁时会暂停备份，完成后 mem0 自动重启。旧文件夹会保留，确认没问题后可以自己删掉。`,
  });
  if (response !== 0) return { ok: false, error: 'canceled' };

  movingData = true;
  ingestor && ingestor.stop();
  aiOrganizer?.stop();
  try { await mcp?.close(); } catch { /* ignore */ }
  try { await bridge?.close(); } catch { /* ignore */ }
  mcp = null; bridge = null; aiOrganizer = null;
  if (store && !storeClosed) { storeClosed = true; try { store.close(); } catch { /* ignore */ } }
  let detail;
  try {
    if (!reuse) {
      const r = datamove.copyData(current, plan.target);
      detail = `已复制 ${r.files} 个文件（${(r.bytes / 1048576).toFixed(1)} MB）到 ${plan.target}。\n旧文件夹 ${current} 已保留，确认没问题后可以自己删掉。`;
    } else {
      detail = `已改用 ${plan.target} 里的数据。`;
    }
    datamove.writePointer(getPointerFile(), plan.target);
  } catch (e) {
    await showBox({ type: 'error', buttons: ['重启 mem0'], message: '搬迁失败，数据仍在原位置', detail: String(e.message || e) });
    relaunchApp(); quitApp();
    return { ok: false, error: String(e.message || e) };
  }
  await showBox({ type: 'info', buttons: ['重启 mem0'], message: reuse ? '已切换数据目录' : '搬迁完成', detail });
  relaunchApp(); quitApp();
  return { ok: true };
}

/** 启动阶段计时：距进程启动的毫秒数 */
const bootLog = (phase) => console.log(`[boot] ${phase} +${Math.round(performance.now())}ms`);
const FIRST_SCAN_DELAY_MS = 1500;

/** MCP 与插件桥并行启动；不阻塞窗口。结束后推一次最新状态 */
async function startServices(saved, changed) {
  bootLog('services start');
  const mcpModule = require('./mcp');
  const { startBridge } = require('./bridge');
  bootLog('services modules loaded');
  // 今日互通：mcp.js 每次工具成功调用 emit('call', { today })。模块尚未提供 mcpEvents 时跳过（计数恒为 0）
  const ev = mcpModule.mcpEvents;
  if (ev && typeof ev.on === 'function') {
    ev.on('call', (p) => {
      const today = p && Number.isFinite(Number(p.today)) ? Number(p.today) : mcpCallsToday();
      pushAll('mcp-calls', { today });
    });
    // save_memory 写入卡片/事项后实时通知前端刷新记忆页与首页
    ev.on('mutated', () => push('changed', fullState()));
  }
  const startMcp = mcpModule.startMcpServer(store, { version: VERSION }).then((m) => {
    mcp = m;
    Object.assign(services.mcp, { ok: true, url: m.url });
  }, (e) => {
    services.mcp.error = e.code === 'EADDRINUSE' ? '端口 3790 被占用' : String(e.message);
  }).finally(() => { services.mcp.starting = false; bootLog(`mcp ${services.mcp.ok ? 'ready' : 'failed'}`); });
  const startBr = startBridge(store, { version: VERSION, onSaved: (e) => { saved(e); changed(); }, onStatus: changed }).then((b) => {
    bridge = b;
    Object.assign(services.bridge, { ok: true, url: b.url });
  }, (e) => {
    services.bridge.error = e.code === 'EADDRINUSE' ? '端口 3791 被占用' : String(e.message);
  }).finally(() => { services.bridge.starting = false; bootLog(`bridge ${services.bridge.ok ? 'ready' : 'failed'}`); });
  await Promise.all([startMcp, startBr]);
  // 退出过程中服务才起来：立即关掉，避免端口残留
  if (quitting) { try { await mcp?.close(); await bridge?.close(); } catch { /* ignore */ } return; }
  push('changed', fullState());
  pushTray();
}

async function boot() {
  bootLog('app ready');
  try { setPointerFile(path.join(app.getPath('userData'), 'data-location.json')); } catch (e) { console.error('[boot] userData', e.message); }
  store = Store.open(dataDir());
  bootLog('store opened');
  aiOrganizer = createAiOrganizer();
  ingestor = new LocalIngestor(store, sourceRoots());
  trayStats = new TrayStats(store);
  let refresh = null;
  const changed = () => { clearTimeout(refresh); refresh = setTimeout(() => { push('changed', fullState()); pushTray(); }, 500); };
  // 每次备份的增量记到 ui_ingest_log，用于小窗「存入 X 条新消息」
  const saved = (e) => { if (e && e.conversationId) trayStats.recordIngest(e); };
  ingestor.on('saved', saved);
  ingestor.on('changed', changed);
  ingestor.on('error', (e) => console.error('[ingest]', e.file || '', e.message));

  const savedTheme = store.getKv('theme');
  if (savedTheme === 'light' || savedTheme === 'dark') nativeTheme.themeSource = savedTheme;

  registerIpc();
  setupAppMenu();
  // 开机自启动以 --hidden 拉起：不建主窗口（零渲染进程），托盘常驻、后台服务照常
  const hiddenStart = hasHiddenFlag(process.argv);
  if (!hiddenStart) { createWindow(); bootLog('window created'); }
  createTray();
  bootLog(hiddenStart ? 'tray created (hidden start)' : 'tray created');
  // app ready 后启动后台静默整理定时器（未启用 / 无 Key 时每轮空转，不发请求）
  aiOrganizer.start();
  bootLog('ai organizer started');

  // 主窗口页面加载完（首个 state 已可取）后再起服务和首轮扫描，不和窗口抢主线程
  let afterLoadDone = false;
  const afterLoad = () => {
    if (afterLoadDone) return;
    afterLoadDone = true;
    startServices(saved, changed).catch((e) => console.error('[boot] services', e));
    ingestor.once('scanned', (r) => bootLog(`first scan done (${r.changed} changed, ${r.ms}ms)`));
    setTimeout(() => { if (!quitting) { bootLog('first scan start'); ingestor.start(); } }, FIRST_SCAN_DELAY_MS);
    // T10-2：等窗口与首轮扫描起步后，再按当前规则重判旧会话（后台，只改标记不删除）
    setTimeout(() => { reclassifyInBackground().catch((e) => console.error('[classify] recheck', e)); }, FIRST_SCAN_DELAY_MS + 800);
  };
  if (hiddenStart) {
    // 没有窗口可等：托盘建好后立刻启动 MCP、插件桥与首轮备份扫描
    bootLog('hidden start: services without window');
    afterLoad();
  } else {
    const firstWin = win;
    firstWin.once('ready-to-show', () => bootLog('window ready-to-show'));
    firstWin.webContents.once('did-finish-load', () => { bootLog('renderer did-finish-load'); afterLoad(); });
    // 兜底：页面迟迟不加载（或加载失败）也要把服务和备份跑起来
    setTimeout(afterLoad, 5000);
  }
}

// macOS：系统关机 / 注销 / 重启时不弹退出确认
try { electron.powerMonitor.on('shutdown', () => { systemShuttingDown = true; }); } catch { /* ignore */ }
// 第二次启动：开机静默参数（--hidden）不弹主窗口，其余照旧前置主窗口
app.on('second-instance', (_ev, argv) => { if (hasHiddenFlag(argv)) return; if (popover) popover.hide(); openMain(); });
// macOS 点 Dock 图标 / 其他平台 activate：隐藏小窗并前置主窗口
app.on('activate', () => { if (popover) popover.hide(); openMain(); });
app.on('window-all-closed', (e) => e.preventDefault());
app.on('before-quit', async (e) => {
  // macOS 用户主动退出（⌘Q / 菜单）：先确认；托盘「退出」已明确点过，不再二次确认
  if (platform.shouldConfirmQuit({ shutdown: systemShuttingDown }) && !quitConfirmed && !quitting) {
    e.preventDefault();
    if (quitDialogOpen) return; // 确认框已开着：再按 ⌘Q 不重复弹，也不直接退出
    quitDialogOpen = true;
    try {
      const { response } = await showBox({
        type: 'question', buttons: ['退出', '取消'], defaultId: 1, cancelId: 1,
        message: '退出后将停止后台备份和 MCP 服务，确定退出？',
      });
      if (response === 0) { quitConfirmed = true; quitApp(); }
    } finally {
      quitDialogOpen = false;
    }
    return;
  }
  quitting = true;
  app.isQuitting = true;
  if (popover) popover.destroy();
  // 第一次进入：拦下本次退出，清理（最多 3 秒）结束后再真正退出
  if (!quitCleanupStarted) {
    quitCleanupStarted = true;
    e.preventDefault();
    runQuitCleanup();
  }
});
app.whenReady().then(boot).catch((e) => { dialog.showErrorBox('mem0 启动失败', String(e.stack || e)); app.quit(); });
