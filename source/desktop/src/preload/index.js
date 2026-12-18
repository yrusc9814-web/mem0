'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);
/** 订阅主进程推送，返回取消函数 */
const on = (ch) => (fn) => {
  const h = (_e, s) => fn(s);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('mem0', {
  state: call('state'),
  list: call('list'),
  search: call('search'),
  /** 详情分页：{ tail } 取最近 N 条，或 { fromSeq, limit } 取指定区间（复制全文时分页取完） */
  read: (id, opts) => ipcRenderer.invoke('read', id, opts),
  remove: call('delete'),
  /** 记录页：手动编辑会话元数据（标题 / 归属事项 / 摘要 / 拍板结论 / 下一步） */
  updateConvMeta: call('updateConvMeta'),
  /** 记忆页：推进事项与常驻卡片读写（SPEC 4.4） */
  saveProject: call('saveProject'),
  deleteProject: call('deleteProject'),
  /** 手动把源推进事项合并到目标事项（会话迁移 + 结论去重，源事项删除） */
  mergeProjects: call('mergeProjects'),
  saveMemory: call('saveMemory'),
  moveMemory: call('moveMemory'),
  deleteMemory: call('deleteMemory'),
  batchImportMemories: call('batchImportMemories'),
  splitImportText: call('splitImportText'),
  /** T10-3：记录页批量删除（{ neverRecapture } 勾选时写入 skipped_conversations，以后不再抓取） */
  deleteConversations: (ids, opts) => ipcRenderer.invoke('deleteConversations', ids, opts),
  /** 设置页：后台轻量 AI 自动整理配置与旧对话批处理 */
  saveAiConfig: call('saveAiConfig'),
  testAiConfig: call('testAiConfig'),
  /** 只读获取模型列表（不保存配置；草稿 Key 为空且域名变化时不复用旧 Key） */
  fetchAiModels: call('fetchAiModels'),
  /** 只读解析单个模型的推理档位（AC4.1 / AC4.2，未命中返回 efforts: null） */
  resolveAiModelEfforts: call('resolveAiModelEfforts'),
  organizeOld: call('organizeOld'),
  /** T9a：不抓取 AI 执行记录的开关、清理预览/执行、已跳过列表 */
  setSkipAgentLogs: call('setSkipAgentLogs'),
  conversationKindCounts: call('conversationKindCounts'),
  previewAgentTaskCleanup: call('previewAgentTaskCleanup'),
  cleanupAgentTasks: call('cleanupAgentTasks'),
  listSkippedConversations: call('listSkippedConversations'),
  /** 恢复单条被跳过的执行记录（备份直接写回 / 删游标重扫 / 网页提示） */
  restoreSkippedConversation: call('restoreSkippedConversation'),
  /** T10-2：按新规则重判完成后，首次发现待清理执行记录时的一次性提示 { version, agentTask } */
  onClassifyNotice: on('classify-notice'),
  /** 跨设备记忆包导出 / 导入（mem0-memory-pack-v1） */
  exportMemoryPack: call('exportMemoryPack'),
  importMemoryPack: call('importMemoryPack'),
  /** T9b-5：整理旧踩坑库（开始 / 暂停 / 续跑 / 状态预览 / 逐批应用丢弃 / 全部应用 / 备份恢复） */
  startPitfallCleanup: call('startPitfallCleanup'),
  pausePitfallCleanup: call('pausePitfallCleanup'),
  resumePitfallCleanup: call('resumePitfallCleanup'),
  pitfallCleanupState: call('pitfallCleanupState'),
  applyPitfallCleanupBatch: call('applyPitfallCleanupBatch'),
  discardPitfallCleanupBatch: call('discardPitfallCleanupBatch'),
  applyAllPitfallCleanup: call('applyAllPitfallCleanup'),
  listPitfallBackups: call('listPitfallBackups'),
  restorePitfallBackup: call('restorePitfallBackup'),
  setSource: call('setSource'),
  rescan: call('rescan'),
  connectClient: call('connectClient'),
  disconnectClient: call('disconnectClient'),
  pairCode: call('pairCode'),
  revokeExtensions: call('revokeExtensions'),
  copy: call('copy'),
  setTheme: call('setTheme'),
  /** 设置页：Windows 开机静默自启动（读取 / 切换，返回 supported、enabled、ok、reason） */
  getAutoLaunch: call('getAutoLaunch'),
  setAutoLaunch: call('setAutoLaunch'),
  openDataDir: call('openDataDir'),
  changeDataDir: call('changeDataDir'),
  openUrl: call('openUrl'),
  onChanged: on('changed'),
  /** 主窗口：上报当前页面/会话，窗口被销毁重建后主进程按它恢复 */
  reportNav: (nav) => ipcRenderer.send('nav', nav),
  /** 主窗口：托盘小窗点某条活动后跳到「记录」页对应会话 { view, conversationId } */
  onNavigate: on('navigate'),
  /** 今日 MCP 被读取次数实时推送 { today } */
  onMcpCalls: on('mcp-calls'),
  /** 托盘小窗专用（主进程只接受来自小窗自身的 resize / hide / open / quit） */
  tray: {
    state: call('trayState'),
    rescan: call('trayRescan'),
    resize: call('trayResize'),
    hide: call('trayHide'),
    openMain: call('trayOpenMain'),
    openConversation: call('trayOpenConversation'),
    quit: call('trayQuit'),
    onState: on('tray-state'),
    /** 显示握手：主进程 show 前发 tray-prepare {token}，renderer 渲染好后回 ready(token, 面板高度) */
    ready: (token, height) => ipcRenderer.send('tray-ready', { token, height }),
    onPrepare: on('tray-prepare'),
    /** 小窗收起 / 将要显示：复位临时状态（如退出确认条） */
    onReset: on('tray-reset'),
  },
});
