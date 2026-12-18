'use strict';
/**
 * T-mem0-ui-v2-patch 测试：托盘快捷小窗 + 连接页「未检测到」折叠（主进程 / 预加载 / 静态部分）。
 * 用法：node --no-warnings test/ui-patch.js
 * 不需要 Electron/GUI：用假的 electron 模块加载真实 src/main/index.js，驱动托盘点击、blur、Esc、IPC。
 * 渲染层交互（小窗布局、连接页折叠）的浏览器测试在 Playwright 脚本里（见 TRAY_REPORT.md）。
 * 全部数据写临时目录；HOME / MEM0_* 指向临时目录，绝不触碰真实 HOME。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

// ---------- 隔离环境（必须在 require 源码之前） ----------
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'mem0-uipatch-'));
const HOME = path.join(T, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const R = (n) => path.join(T, 'roots', n);
Object.assign(process.env, {
  MEM0_DATA_DIR: path.join(T, 'data'),
  MEM0_CLAUDE_ROOT: R('claude'), MEM0_CODEX_ROOT: R('codex'), MEM0_DSH_ROOT: R('dsh'),
  MEM0_ANTIGRAVITY_ROOT: R('gemini'), MEM0_ZCODE_ROOT: R('zcode'), MEM0_DIMCODE_ROOT: R('dimcode'),
  MEM0_WORKBUDDY_ROOT: R('workbuddy'),
});
fs.mkdirSync(R('claude'), { recursive: true }); // 只有 Claude Code 「检测到」

const ROOT = path.resolve(__dirname, '..');
const SRC = (p) => path.join(ROOT, 'src', p);
const { computePosition, shouldIgnoreClick, shouldDestroyIdle, popoverOptions, TrayPopover, PANEL_WIDTH, INSET, BLUR_CLICK_GUARD_MS, READY_TIMEOUT_MS, REVEAL_TIMEOUT_MS, IDLE_DESTROY_MS } = require(SRC('main/tray-window'));
const { TrayStats, startOfDay, TABLE } = require(SRC('main/stats'));
const { Store } = require(SRC('main/db'));
// 渲染层接口地址纯函数与主进程同规则：用后端 buildEndpoint 作为 URL 预览的对照基准
const { buildEndpoint, resolveEfforts } = require(SRC('main/ai-organizer'));

// ---------- 迷你测试框架 ----------
const results = [];
let group = '';
async function test(name, fn) {
  try { await fn(); results.push({ group, name, ok: true }); process.stdout.write(`  ✓ ${name}\n`); } catch (e) {
    results.push({ group, name, ok: false, err: e }); process.stdout.write(`  ✗ ${name}\n    ${String(e && e.stack || e).split('\n').slice(0, 4).join('\n    ')}\n`);
  }
}
const section = (g) => { group = g; process.stdout.write(`\n${g}\n`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 轮询等待条件成立（默认 2s 超时）；机器忙时比固定 sleep 可靠，超时直接失败
async function waitFor(cond, timeoutMs = 2000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() >= deadline) throw new Error(`waitFor 超时（${timeoutMs}ms）：条件仍未满足`);
    await sleep(intervalMs);
  }
}
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ---------- T6：.mi 菜单行结构静态扫描 ----------
// 菜单行固定 3 个子元素（勾选 / 图标占位 / 文字），必须与 style.css 的 3 列网格一致。
// 这里不依赖浏览器：扫描所有 `h('button', { class: '... mi ...' }, ...)` 生成点，数顶层子元素个数。
function matchParenAt(src, start) {
  let depth = 0; let quote = null; let tpl = 0; let i = start;
  while (i < src.length) {
    const c = src[i]; const n = src[i + 1];
    if (quote) {
      if (c === '\\') { i += 2; continue; }
      if (quote === '`' && c === '$' && n === '{') { tpl++; i += 2; continue; }
      if (quote === '`' && c === '}' && tpl) { tpl--; i++; continue; }
      if (c === quote && !tpl) quote = null;
      i++; continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; i++; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
    i++;
  }
  return -1;
}
function topLevelArgs(src, from, to) {
  const out = []; let start = from; let depth = 0; let quote = null; let tpl = 0;
  for (let i = from; i < to; i++) {
    const c = src[i]; const n = src[i + 1];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (quote === '`' && c === '$' && n === '{') { tpl++; i++; continue; }
      if (quote === '`' && c === '}' && tpl) { tpl--; continue; }
      if (c === quote && !tpl) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) { out.push(src.slice(start, i).trim()); start = i + 1; }
  }
  const last = src.slice(start, to).trim(); if (last) out.push(last);
  return out.filter(Boolean);
}
function miRowGenerators() {
  const dir = path.join(ROOT, 'src/renderer');
  const rows = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const re = /class\s*:\s*(?:`([^`]*)`|'([^']*)'|"([^"]*)")/g;
    let m;
    while ((m = re.exec(src))) {
      const raw = (m[1] || m[2] || m[3] || '').replace(/\$\{[^}]*\}/g, ' ');
      if (!raw.split(/\s+/).includes('mi')) continue; // 只认 class="... mi ..."，不认 mi-main
      const hAt = src.lastIndexOf("h('button'", m.index);
      if (hAt < 0 || src.slice(hAt, m.index).includes(';')) continue;
      const open = src.indexOf('(', hAt);
      const close = matchParenAt(src, open);
      if (close < 0) continue;
      const args = topLevelArgs(src, open + 1, close);
      rows.push({ file: `src/renderer/${f}`, line: src.slice(0, m.index).split('\n').length, children: Math.max(0, args.length - 2) });
    }
  }
  return rows;
}

// ======================================================================
// 假 Electron
// ======================================================================
function makeFakeElectron({ trayBounds, cursor, display }) {
  const log = { quit: 0, popUp: [], contextMenu: null, loginGet: [], loginSet: [] };
  class WC extends EventEmitter {
    constructor() { super(); this.sent = []; this.loading = false; this.win = null; }
    send(ch, p) {
      // 真实 Electron 向已销毁窗口 send 会抛错：不先判断 win 存在的代码在这里就会失败
      if (this.win && this.win.isDestroyed()) throw new Error('Object has been destroyed');
      this.sent.push([ch, p]);
      // 模拟渲染层显示握手：收到 tray-prepare 后在微任务里回 tray-ready（fake.autoReady=false 时不回，走超时兜底）
      if (ch === 'tray-prepare' && fake.autoReady) queueMicrotask(() => fake.emitIpc('tray-ready', this, { token: p && p.token, height: fake.readyHeight }));
    }
    setWindowOpenHandler(fn) { this.openHandler = fn; }
    isLoading() { return this.loading; }
  }
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super(); this.opts = opts; this.visible = false; this.destroyed = false; this.focused = false;
      this.bounds = { x: 0, y: 0, width: opts.width, height: opts.height }; this.webContents = new WC();
      this.webContents.win = this;
      BrowserWindow.all.push(this);
    }
    loadFile(f) { this.file = f; }
    removeMenu() {}
    show() { this.visible = true; }
    hide() { this.visible = false; this.focused = false; }
    focus() { this.focused = true; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.visible = false; this.emit('closed'); } }
    isMinimized() { return false; }
    restore() {}
    setBounds(b) { this.bounds = { ...b }; }
    getSize() { return [this.bounds.width, this.bounds.height]; }
    setSize(w, h) { this.bounds.width = w; this.bounds.height = h; }
    setBackgroundColor() {}
    setOpacity(v) { this.opacity = v; (this.opacityLog = this.opacityLog || []).push(v); }
    setAlwaysOnTop(v, level) { this.aotLevel = level; }
    setVisibleOnAllWorkspaces(v, o) { this.visibleOnAllWorkspaces = { v, o }; }
    /** 模拟用户点关闭：返回是否真的关了 */
    tryClose() { const e = { prevented: false, preventDefault() { this.prevented = true; } }; this.emit('close', e); if (!e.prevented) this.destroy(); return !e.prevented; }
  }
  BrowserWindow.all = [];
  class Tray extends EventEmitter {
    constructor(img) { super(); this.img = img; Tray.last = this; }
    setToolTip(t) { this.tip = t; }
    setContextMenu(m) { log.contextMenu = m; }
    popUpContextMenu(m) { log.popUp.push(m); }
    getBounds() { return { ...fake.trayBounds }; }
  }
  const handlers = new Map();
  const ipcListeners = new Map();
  const appEv = new EventEmitter();
  let readyResolve;
  const ready = new Promise((r) => { readyResolve = r; });
  const fake = {
    trayBounds, cursor, display, log, handlers, BrowserWindow, Tray, readyResolve, ipcListeners,
    autoReady: true, readyHeight: undefined, loginOn: false,
    emitIpc: (ch, senderWc, payload) => { for (const fn of ipcListeners.get(ch) || []) fn({ sender: senderWc }, payload); },
    app: Object.assign(appEv, {
      requestSingleInstanceLock: () => true, getVersion: () => '0.5.0', getPath: () => path.join(T, 'userData'),
      whenReady: () => ready, quit: () => { log.quit++; }, exit: (code) => { log.exit = (log.exit || 0) + 1; log.exitCode = code; }, isQuitting: false,
      // Windows 开机静默自启动桩：读写同构参数，登录项状态存在 fake.loginOn
      isPackaged: true,
      getLoginItemSettings: (opts) => {
        log.loginGet.push(opts);
        return { openAtLogin: !!fake.loginOn, executableWillLaunchAtLogin: !!fake.loginOn };
      },
      setLoginItemSettings: (opts) => { log.loginSet.push(opts); fake.loginOn = !!opts.openAtLogin; },
      dock: { visible: true, show() { this.visible = true; }, hide() { this.visible = false; } },
    }),
    powerMonitor: Object.assign(new EventEmitter(), {}),
    ipcMain: {
      handle: (ch, fn) => { if (handlers.has(ch)) throw new Error(`dup handler ${ch}`); handlers.set(ch, fn); },
      on: (ch, fn) => { if (!ipcListeners.has(ch)) ipcListeners.set(ch, []); ipcListeners.get(ch).push(fn); },
      removeListener: (ch, fn) => { const a = ipcListeners.get(ch) || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
    },
    Menu: { buildFromTemplate: (t) => ({ items: t }), setApplicationMenu: (m) => { log.appMenu = m; } },
    nativeImage: {
      createFromPath: (p) => {
        // 托盘模板图标真实存在（16x16），返回非空图像以便断言 setTemplateImage
        const icon = fs.readFileSync(p);
        log.iconPath = p;
        const png = { width: icon.readUInt32BE(16), height: icon.readUInt32BE(20) };
        const img = { isEmpty: () => false, getSize: () => ({ ...png }), resize: () => img };
        img.setTemplateImage = (v) => { log.templateImage = v; };
        return img;
      },
      createEmpty: () => ({ empty: true }),
    },
    nativeTheme: { shouldUseDarkColors: false, themeSource: 'system' },
    shell: { openExternal: () => {}, openPath: () => {} },
    clipboard: { writeText: () => {} },
    dialog: { showMessageBox: async () => ({ response: 1 }), showErrorBox: () => {} },
    screen: {
      getCursorScreenPoint: () => ({ ...fake.cursor }),
      getDisplayMatching: () => fake.display,
      getDisplayNearestPoint: () => fake.display,
    },
  };
  fake.dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  fake.app.relaunch = () => {};
  fake.app.setAppUserModelId = () => {}; // Windows 下 src/main/index.js:20 会调用
  return fake;
}

/** 用假 electron（以及可替换的 ./mcp、./bridge、记录 TrayPopover 实例）加载真实 index.js */
async function bootApp({ mcpMock, trayBounds, cursor, display }) {
  const fake = makeFakeElectron({ trayBounds, cursor, display });
  const origLoad = Module._load;
  const indexFile = SRC('main/index.js');
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fake;
    if (parent && parent.filename === indexFile) {
      if (request === './mcp') return mcpMock;
      if (request === './bridge') return { startBridge: async () => ({ url: 'ws://127.0.0.1:0/browser/v1', status: () => ({ connected: 0, paired: 0 }), close: async () => {}, newPairCode: () => null, revokeAll: () => {} }) };
      if (request === './tray-window') {
        const tw = origLoad.apply(this, arguments);
        class TrackedPopover extends tw.TrayPopover {
          constructor(o) { super(o); fake.popover = this; }
        }
        return { ...tw, TrayPopover: TrackedPopover };
      }
    }
    return origLoad.apply(this, arguments);
  };
  // index.js 在窗口加载完后才懒加载 ./mcp、./bridge，所以钩子保持到 shutdown 再还原
  let hookRestored = false;
  const restoreHook = () => { if (!hookRestored) { hookRestored = true; if (Module._load !== origLoad) Module._load = origLoad; } };
  try {
    delete require.cache[indexFile];
    require(indexFile);
  } catch (e) { restoreHook(); throw e; }
  fake.readyResolve();
  for (let i = 0; i < 200 && !fake.handlers.has('trayState'); i++) await sleep(10);
  if (!fake.handlers.has('trayState')) throw new Error('boot did not register IPC');
  await sleep(50);
  const wins = fake.BrowserWindow.all;
  fake.main = wins.find((w) => !w.opts.transparent);
  // 托盘小窗构造时不建窗口：这里直接 ensureWindow() 建出来（不显示、不启动闲置定时器），供后续断言/调用
  assert.ok(fake.popover, 'index.js 应创建 TrayPopover');
  assert.equal(fake.popover.alive, false, '启动时托盘小窗不建窗口（首次点托盘才创建）');
  fake.popover.ensureWindow();
  fake.pop = fake.popover.win;
  assert.ok(fake.pop, '托盘小窗应已按需创建');
  fake.tray = fake.Tray.last;
  const ev = (sender) => ({ senderFrame: { url: 'file:///app/index.html' }, sender: sender.webContents });
  fake.invoke = (ch, from, ...args) => fake.handlers.get(ch)(ev(from), ...args);
  // 启动顺序：窗口先出来，MCP/插件桥在主窗口 did-finish-load 之后才并行启动（期间状态为「启动中」，不算异常）
  const snap = () => JSON.parse(JSON.stringify({ state: fake.invoke('state', fake.main), tray: fake.invoke('trayState', fake.main) }));
  fake.beforeLoad = snap();
  fake.main.webContents.emit('did-finish-load');
  for (let i = 0; i < 300 && (fake.invoke('state', fake.main).services.mcp.starting || fake.invoke('state', fake.main).services.bridge.starting); i++) await sleep(10);
  fake.afterLoad = snap();
  /** 左键托盘并等 show 握手完成（show 是异步的） */
  fake.click = async () => { fake.tray.emit('click'); await sleep(2); };
  fake.shutdown = async () => { for (const l of fake.app.listeners('before-quit')) await l({ preventDefault() {} }); restoreHook(); };
  return fake;
}

/** 在 vm 里用最小假 DOM 跑真实 src/renderer/tray.js，返回元素与 mem0 调用记录 */
function runTrayRenderer() {
  const vm = require('node:vm');
  class Node {}
  class El extends Node {
    constructor(tag, id) {
      super(); this.tag = tag; this.id = id; this.attrs = {}; this.children = []; this.listeners = {}; this.textContent = ''; this.disabled = false; this._cls = new Set();
      const self = this;
      this.classList = {
        add: (...c) => c.forEach((x) => self._cls.add(x)), remove: (...c) => c.forEach((x) => self._cls.delete(x)),
        contains: (c) => self._cls.has(c), toggle: (c, f) => { const on = f === undefined ? !self._cls.has(c) : !!f; if (on) self._cls.add(c); else self._cls.delete(c); return on; },
      };
    }
    set className(v) { this._cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get className() { return [...this._cls].join(' '); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    dispatch(t, e = {}) { for (const fn of this.listeners[t] || []) fn(e); }
    click() { if (!this.disabled) this.dispatch('click', { target: this }); }
    focus() { doc.activeElement = this; }
    append(...k) { this.children.push(...k); }
    replaceChildren(...k) { this.children = k; }
    getBoundingClientRect() { return { height: 411.4, width: 320 }; }
  }
  const els = new Map();
  const el = (id) => { if (!els.has(id)) els.set(id, new El('div', id)); return els.get(id); };
  const doc = new El('document');
  doc.querySelector = (sel) => (sel.startsWith('#') ? el(sel.slice(1)) : null);
  doc.createElement = (t) => new El(t);
  doc.createTextNode = (t) => { const n = new Node(); n.textContent = t; return n; };
  const calls = { quit: 0, hide: 0, ready: [], openMain: 0 };
  const cb = {};
  const mem0 = {
    tray: {
      state: async () => null, rescan: async () => null, resize: async () => true,
      hide: () => { calls.hide++; }, openMain: () => { calls.openMain++; }, openConversation: () => {},
      quit: () => { calls.quit++; return new Promise(() => {}); },
      onState: (fn) => { cb.state = fn; }, ready: (t, h) => { calls.ready.push([t, h]); },
      onPrepare: (fn) => { cb.prepare = fn; }, onReset: (fn) => { cb.reset = fn; },
    },
  };
  const ctx = {
    document: doc, mem0, Node, Intl, Date, Promise, setTimeout, clearTimeout, console, MEM0_SOURCES: {},
    icon: () => new El('svg'), sourceLogo: () => new El('img'),
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: (f) => setTimeout(f, 5),
    addEventListener: () => {},
  };
  ctx.window = ctx;
  vm.runInNewContext(read('src/renderer/tray.js'), ctx, { filename: 'tray.js' });
  const key = (k) => doc.dispatch('keydown', { key: k });
  return { el, calls, cb, ctx, key };
}

/** 在 vm 里用最小假 DOM 跑真实 src/renderer/app.js，返回元素、调用记录与求值器 */
function runAppRenderer() {
  const vm = require('node:vm');
  class Node {}
  class El extends Node {
    constructor(tag) {
      super(); this.tag = tag || 'div'; this.id = ''; this.attrs = {}; this.children = []; this.listeners = {}; this.style = {}; this.dataset = {};
      this.textContent = ''; this.scrollTop = 0; this.disabled = false; this.title = ''; this._cls = new Set();
      const self = this;
      this.classList = {
        add: (...c) => c.forEach((x) => self._cls.add(x)), remove: (...c) => c.forEach((x) => self._cls.delete(x)),
        contains: (c) => self._cls.has(c), toggle: (c, f) => { const on = f === undefined ? !self._cls.has(c) : !!f; if (on) self._cls.add(c); else self._cls.delete(c); return on; },
      };
    }
    set className(v) { this._cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get className() { return [...this._cls].join(' '); }
    get firstChild() { return this.children[0]; }
    get lastChild() { return this.children[this.children.length - 1]; }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); if (k === 'disabled') this.disabled = true; if (k === 'checked') this.checked = true; }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    removeAttribute(k) { delete this.attrs[k]; if (k === 'disabled') this.disabled = false; if (k === 'checked') this.checked = false; }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    removeEventListener(t, fn) { const a = this.listeners[t] || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
    dispatch(t, e = {}) { return Promise.all((this.listeners[t] || []).map((fn) => fn(e))); }
    click() { return this.dispatch('click', { target: this, stopPropagation() {} }); }
    append(...k) {
      // 与浏览器原生语义一致：null / undefined / false 不再被吞掉，而是变成文本节点 "null"/"undefined"/"false"，
      // 这样全文本节点扫描才能抓到任何绕过 fill() 的裸值。
      for (const x of k.flat()) {
        if (x instanceof El) {
          if (x.tag === '#fragment') { for (const c of x.children) { c.parent = this; this.children.push(c); } } else { x.parent = this; this.children.push(x); }
        } else this.children.push(doc.createTextNode(String(x)));
      }
    }
    insertBefore(n, ref) { n.parent = this; const i = this.children.indexOf(ref); if (i < 0) this.children.push(n); else this.children.splice(i, 0, n); }
    replaceChildren(...k) { this.children = []; this.append(...k); }
    remove() { const p = this.parent; if (p) { const i = p.children.indexOf(this); if (i >= 0) p.children.splice(i, 1); } }
    focus() {}
    matches() { return false; }
    closest() { return null; }
    contains() { return false; }
    scrollIntoView() {}
    getBoundingClientRect() { return { top: 0, bottom: 600, height: 600, left: 0, right: 680, width: 680 }; }
    get clientHeight() { return 600; }
    get clientWidth() { return 680; }
    get scrollHeight() {
      let n = 0;
      const walk = (e) => { n += 1; for (const c of e.children) if (c instanceof El) walk(c); };
      walk(this);
      return 400 + n * 60;
    }
  }
  const doc = new El('document');
  doc.documentElement = new El('html');
  doc.body = new El('body');
  const ids = new Map();
  const el = (id) => { if (!ids.has(id)) { const e = new El('div'); e.id = id; ids.set(id, e); doc.body.append(e); } return ids.get(id); };
  doc.querySelector = (sel) => (sel.startsWith('#') ? el(sel.slice(1)) : null);
  doc.querySelectorAll = () => [];
  doc.createElement = (t) => new El(t);
  doc.createTextNode = (t) => { const n = new El('#text'); n.textContent = String(t); return n; };
  doc.createDocumentFragment = () => new El('#fragment');
  doc.addEventListener = () => {};

  const calls = { read: [], copy: [], remove: [], reportNav: [], cancelled: [], skipAgentLogs: [], cleanupAgentTasks: [], skippedList: [], restoreSkipped: [], previewCleanup: 0,
    pitfallStart: 0, pitfallPause: 0, pitfallResume: 0, pitfallApply: [], pitfallDiscard: [], pitfallApplyAll: [], pitfallState: 0, pitfallRestore: 0,
    deleteConversations: [] };
  let stateImpl = () => new Promise(() => {}); // 默认不 resolve：模块加载时的 renderAll 不跑
  const mem0 = {
    state: () => stateImpl(), list: async () => [], search: async () => [], read: async () => null,
    remove: async (id) => { calls.remove.push(id); return true; }, copy: async (t) => { calls.copy.push(t); return true; },
    setSource: async () => stateImpl(), rescan: async () => stateImpl(), connectClient: async () => stateImpl(),
    disconnectClient: async () => stateImpl(), pairCode: async () => null, revokeExtensions: async () => stateImpl(),
    // Windows 开机自动启动：默认成功（单测里按需替换成失败桩）
    getAutoLaunch: async () => ({ supported: false, enabled: false }),
    setAutoLaunch: async (v) => ({ supported: true, enabled: !!v, ok: true, reason: '' }),
    setTheme: () => {}, openDataDir: () => {}, changeDataDir: async () => null, openUrl: () => {}, reportNav: (n) => calls.reportNav.push(n),
    // 只读获取模型列表桩：默认返回带端点类型与推理档位的演示列表（T4 / T6 交互测试按需替换）
    fetchAiModels: async () => ({
      ok: true, count: 2, apiMode: 'chat_completions', baseUrl: 'https://example.com/v1', modelsUrl: 'https://example.com/v1/models',
      models: [
        { id: 'mock-chat', endpointTypes: ['openai'], efforts: [], raw: { id: 'mock-chat', supported_endpoint_types: ['openai'] } },
        { id: 'mock-reasoner', endpointTypes: [], efforts: ['low', 'medium', 'high'], raw: { id: 'mock-reasoner' } },
      ],
    }),
    // 只读解析单个模型档位桩：走真实家族规则，保证与后端一致
    resolveAiModelEfforts: async (cfg, modelId) => {
      const input = cfg && typeof cfg === 'object' ? cfg : {};
      const id = String(modelId || input.model || '');
      return { ok: !!id, modelId: id, efforts: id ? resolveEfforts({ modelId: id }) : null, error: id ? '' : '模型名称无效' };
    },
    // T9a：执行记录开关 / 清理 / 已跳过列表桩（测试按需替换返回值）
    setSkipAgentLogs: async (enabled) => { calls.skipAgentLogs.push(!!enabled); return stateImpl(); },
    conversationKindCounts: async () => ({ trivial: 0, agentTask: 0 }),
    previewAgentTaskCleanup: async () => { calls.previewCleanup++; return []; },
    cleanupAgentTasks: async (ids) => { calls.cleanupAgentTasks.push(ids.slice()); return { deleted: ids.length, backupFile: 'agent-tasks-test.json', state: await stateImpl() }; },
    listSkippedConversations: async (opts = {}) => { calls.skippedList.push(opts); return { items: [], total: 0 }; },
    restoreSkippedConversation: async (id) => { calls.restoreSkipped.push(id); return { restored: 'rescan', state: await stateImpl() }; },
    // T9b-5：整理旧踩坑库桩（测试按需替换）
    startPitfallCleanup: async () => { calls.pitfallStart++; return { ok: true, status: 'idle', drafts: [], counts: {}, notes: [] }; },
    pausePitfallCleanup: async () => { calls.pitfallPause++; return { status: 'paused', drafts: [], counts: {}, notes: [] }; },
    resumePitfallCleanup: async () => { calls.pitfallResume++; return { status: 'running', drafts: [], counts: {}, notes: [] }; },
    pitfallCleanupState: async () => { calls.pitfallState++; return { status: 'idle', drafts: [], counts: {}, notes: [] }; },
    applyPitfallCleanupBatch: async (id) => { calls.pitfallApply.push(id); return { ok: true, preview: { status: 'preview', drafts: [] } }; },
    discardPitfallCleanupBatch: async (id) => { calls.pitfallDiscard.push(id); return { ok: true, preview: { status: 'preview', drafts: [] } }; },
    applyAllPitfallCleanup: async (runId) => { calls.pitfallApplyAll.push(runId); return { ok: true, applied: 0, preview: { status: 'preview', drafts: [] } }; },
    listPitfallBackups: async () => [],
    restorePitfallBackup: async () => { calls.pitfallRestore++; return { ok: false, canceled: true }; },
    // T10-3：批量删除桩（测试按需替换；默认返回成功并带上 state）
    deleteConversations: async (ids, opts) => { calls.deleteConversations.push({ ids: ids.slice(), opts }); return { deleted: ids.length, backupFile: 'deleted-test.json', projects: [], state: await stateImpl() }; },
    onChanged: () => {}, onNavigate: () => {}, onMcpCalls: () => {},
    // T10-2：重判后的一次性提示订阅（测试里按需触发 subs.classifyNotice）
    onClassifyNotice: (fn) => { subs.classifyNotice = fn; },
  };
  const subs = {};
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(String(k)) ? storage.get(String(k)) : null),
    setItem: (k, v) => storage.set(String(k), String(v)),
    removeItem: (k) => storage.delete(String(k)),
  };
  const ctx = {
    document: doc, mem0, localStorage, Node, El, URL, Intl, Date, Promise, setTimeout, clearTimeout, console, CSS: { escape: (s) => s },
    icon: () => new El('svg'), sourceLogo: () => new El('img'), brandMark: () => new El('img'),
    MEM0_SOURCES: {}, innerHeight: 900,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {}, removeEventListener: () => {},
    mem0Theme: { get: () => 'light', set: () => {}, toggle: () => {} },
  };
  let rafId = 0;
  const rafs = new Map();
  ctx.requestAnimationFrame = (fn) => { const id = ++rafId; rafs.set(id, fn); return id; };
  ctx.cancelAnimationFrame = (id) => { calls.cancelled.push(id); rafs.delete(id); };
  ctx.window = ctx;
  vm.runInNewContext(read('src/renderer/app.js'), ctx, { filename: 'app.js' });
  // v4：同一上下文里先 app.js 后 memory.js，扩展通过 window.mem0Ext 挂载
  vm.runInContext(read('src/renderer/memory.js'), ctx, { filename: 'memory.js' });
  const ev = (code) => vm.runInContext(code, ctx);
  const setState = (s) => { stateImpl = async () => s; };
  const text = (n) => (n.tag === '#text' ? n.textContent : n.children.map(text).join(''));
  const all = (n, out = []) => { out.push(n); for (const c of n.children) if (c instanceof El) all(c, out); return out; };
  const byClass = (root, cls) => all(root).filter((n) => n._cls && n._cls.has(cls));
  const plain = (x) => JSON.parse(JSON.stringify(x)); // vm 里创建的对象原型不同，比较前转成普通对象
  return { el, calls, ctx, ev, setState, text, all, byClass, plain, subs };
}


const WA = { x: 0, y: 0, width: 1920, height: 1040 }; // 1920×1080，任务栏在下 40px
const DISPLAY = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: WA };
const W = PANEL_WIDTH + INSET * 2;

(async () => {
  // ======================================================================
  section('1 定位 computePosition');
  await test('Windows 任务栏在下：贴着工作区底边、水平居中于托盘图标', () => {
    const b = computePosition({ trayBounds: { x: 1700, y: 1048, width: 24, height: 24 }, workArea: WA, width: W, height: 400 });
    assert.equal(b.edge, 'bottom');
    assert.equal(b.y + b.height, WA.y + WA.height);
    assert.equal(b.x, Math.round(1712 - W / 2));
  });
  await test('macOS 菜单栏在上：贴着工作区顶边', () => {
    const b = computePosition({ trayBounds: { x: 1500, y: 0, width: 22, height: 24 }, workArea: { x: 0, y: 25, width: 1920, height: 1055 }, width: W, height: 400 });
    assert.equal(b.edge, 'top'); assert.equal(b.y, 25);
  });
  await test('任务栏在左 / 在右：贴边并垂直居中于图标', () => {
    const wa = { x: 60, y: 0, width: 1860, height: 1080 };
    const l = computePosition({ trayBounds: { x: 18, y: 900, width: 24, height: 24 }, workArea: wa, width: W, height: 300 });
    assert.equal(l.edge, 'left'); assert.equal(l.x, 60); assert.equal(l.y, Math.round(912 - 150));
    const wr = { x: 0, y: 0, width: 1860, height: 1080 };
    const r = computePosition({ trayBounds: { x: 1878, y: 900, width: 24, height: 24 }, workArea: wr, width: W, height: 300 });
    assert.equal(r.edge, 'right'); assert.equal(r.x + r.width, 1860);
  });
  await test('托盘靠近屏幕右缘：窗口被夹回工作区，不越界', () => {
    const b = computePosition({ trayBounds: { x: 1905, y: 1048, width: 14, height: 24 }, workArea: WA, width: W, height: 400 });
    assert.equal(b.x + b.width, WA.x + WA.width);
    assert.ok(b.x >= WA.x && b.y >= WA.y);
  });
  await test('tray.getBounds() 宽高为 0：退回鼠标位置；下半屏放在鼠标上方', () => {
    const b = computePosition({ trayBounds: { x: 0, y: 0, width: 0, height: 0 }, cursor: { x: 800, y: 1000 }, workArea: WA, width: W, height: 400 });
    assert.equal(b.edge, 'inside'); assert.equal(b.y, 600); assert.equal(b.x, Math.round(800 - W / 2));
    const t = computePosition({ trayBounds: null, cursor: { x: 800, y: 10 }, workArea: WA, width: W, height: 400 });
    assert.equal(t.y, 10);
  });
  await test('内容比工作区还高：高度截到工作区高度，位置在工作区内', () => {
    const b = computePosition({ trayBounds: { x: 1700, y: 1048, width: 24, height: 24 }, workArea: WA, width: W, height: 5000 });
    assert.equal(b.height, WA.height); assert.equal(b.y, 0);
  });
  await test('副屏（负坐标）也按所在屏的 workArea 夹紧', () => {
    const wa = { x: -1280, y: 0, width: 1280, height: 984 };
    const b = computePosition({ trayBounds: { x: -30, y: 990, width: 24, height: 24 }, workArea: wa, width: W, height: 300 });
    assert.ok(b.x >= wa.x && b.x + b.width <= wa.x + wa.width); assert.equal(b.y + b.height, 984);
  });

  section('2 blur → click 竞态 / 窗口参数');
  await test('shouldIgnoreClick：300ms 内忽略，之后不忽略，未 blur 过不忽略', () => {
    assert.equal(BLUR_CLICK_GUARD_MS, 300);
    assert.equal(shouldIgnoreClick(1000, 1000), true);
    assert.equal(shouldIgnoreClick(1000, 1299), true);
    assert.equal(shouldIgnoreClick(1000, 1300), false);
    assert.equal(shouldIgnoreClick(0, 1000), false);
    assert.equal(shouldIgnoreClick(2000, 1000), false); // 时钟回拨不误伤
  });
  await test('popoverOptions：无边框透明、无系统阴影、不可缩放/最小化/最大化/全屏、不进任务栏、置顶', () => {
    const o = popoverOptions({ preload: '/p.js', platform: 'darwin' });
    for (const [k, v] of Object.entries({ frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, show: false })) assert.equal(o[k], v, k);
    assert.equal(o.width, 320 + 2 * INSET);
    assert.equal('thickFrame' in o, false);
    assert.deepEqual(o.webPreferences, { preload: '/p.js', contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, backgroundThrottling: false });
  });
  await test('popoverOptions：关闭拼写检查（spellcheck:false，省内存）', () => {
    assert.equal(popoverOptions({ preload: '/p.js' }).webPreferences.spellcheck, false);
  });
  await test('shouldDestroyIdle：收起后满 60 秒才该销毁；没收起过 / 时钟回拨 / 提前都不销毁', () => {
    assert.equal(IDLE_DESTROY_MS, 60_000);
    const t0 = 1_700_000_000_000;
    assert.equal(shouldDestroyIdle(t0, t0 + IDLE_DESTROY_MS - 1), false);
    assert.equal(shouldDestroyIdle(t0, t0 + IDLE_DESTROY_MS), true);
    assert.equal(shouldDestroyIdle(t0, t0 + 10 * IDLE_DESTROY_MS), true);
    assert.equal(shouldDestroyIdle(0, t0), false);            // 没收起过
    assert.equal(shouldDestroyIdle(t0, t0 - 1), false);        // 时钟回拨
    assert.equal(shouldDestroyIdle(NaN, t0), false);
    assert.equal(shouldDestroyIdle(t0, t0 + 500, 300), true);  // 可用自定义阈值（单测/调试）
  });
  await test('Windows 平台 thickFrame:false', () => {
    assert.equal(popoverOptions({ preload: '/p.js', platform: 'win32' }).thickFrame, false);
  });

  // ======================================================================
  section('2b 托盘小窗闲置销毁 / 重建（TrayPopover，常驻内存）');
  const newPop = (opts = {}) => {
    const f = makeFakeElectron({ trayBounds: { x: 1700, y: 1048, width: 24, height: 24 }, cursor: { x: 1, y: 1 }, display: DISPLAY });
    const pop = new TrayPopover({ electron: f, tray: new f.Tray(null), preload: '/p.js', htmlPath: '/tray.html', ...opts });
    return { f, pop };
  };
  await test('构造时不建窗口；首次 show 才按需创建（IPC 监听只注册一次）', async () => {
    const { f, pop } = newPop();
    assert.equal(pop.alive, false, '构造后还没有窗口');
    assert.equal(pop.win, null);
    assert.equal(f.BrowserWindow.all.length, 0, '没有创建 BrowserWindow');
    assert.equal((f.ipcListeners.get('tray-ready') || []).length, 1, 'tray-ready 监听注册了一次');
    assert.equal(await pop.show(), true);
    assert.equal(pop.alive, true);
    assert.equal(f.BrowserWindow.all.length, 1, 'show 时创建了一个窗口');
    pop.hide();
    await pop.show();
    assert.equal(f.BrowserWindow.all.length, 1, '同一窗口复用，不重复创建');
    assert.equal((f.ipcListeners.get('tray-ready') || []).length, 1, '监听仍然只有一次');
    pop.destroy();
    assert.equal((f.ipcListeners.get('tray-ready') || []).length, 0, 'destroy() 移除监听');
  });
  await test('窗口不存在时 isVisible/hide/destroy/send/setPanelHeight 都安全，不抛错', () => {
    const { pop } = newPop();
    assert.equal(pop.isVisible(), false);
    assert.doesNotThrow(() => pop.hide());
    assert.equal(pop.isVisible(), false);
    assert.doesNotThrow(() => pop.reposition());
    assert.doesNotThrow(() => pop.send('tray-state', {}));
    assert.doesNotThrow(() => pop.setPanelHeight(300));
    assert.equal(pop.panelHeight, 300, '面板高度仍记在对象上，供下次创建使用');
    assert.doesNotThrow(() => pop.closeWindow());
    assert.doesNotThrow(() => pop.destroy());
    assert.doesNotThrow(() => pop.destroy(), '重复 destroy 也安全');
    assert.equal(pop.win, null);
    assert.equal(pop.isVisible(), false);
  });
  await test('收起后启动闲置定时器；再次显示清掉定时器并重置计时', async () => {
    const { pop } = newPop();
    assert.equal(await pop.show(), true);
    assert.equal(pop.isVisible(), true);
    assert.equal(pop.idleTimer, null, '显示时没有闲置定时器');
    pop.hide();
    assert.equal(pop.isVisible(), false);
    assert.ok(pop.idleTimer, '收起后启动定时器');
    assert.ok(pop.hiddenAt > 0);
    assert.equal(await pop.show(), true);
    assert.equal(pop.idleTimer, null, '再次显示清掉定时器');
    assert.equal(pop.hiddenAt, 0);
    pop.destroy();
    assert.equal(pop.alive, false);
  });
  await test('闲置到点销毁小窗；下次显示重新创建并沿用记住的面板高度', async () => {
    const { pop } = newPop({ idleMs: 20 });
    assert.equal(await pop.show(), true);
    pop.setPanelHeight(333);
    pop.hide();
    const first = pop.win;
    assert.equal(first.isDestroyed(), false);
    await sleep(60);
    assert.equal(pop.alive, false, '闲置到点已销毁');
    assert.equal(pop.win, null);
    assert.equal(first.isDestroyed(), true);
    assert.equal(pop.panelHeight, 333, '面板高度记在常驻对象上');
    assert.equal(await pop.show(), true);
    assert.ok(pop.win && pop.win !== first && !pop.win.isDestroyed(), '重新创建了窗口');
    assert.equal(pop.win.bounds.height, 333 + 2 * INSET, '按记住的高度定位');
    pop.destroy();
  });
  await test('闲置销毁后 toggle 重新创建；destroy() 之后（退出）不再重建', async () => {
    const { pop } = newPop({ idleMs: 20 });
    await pop.show();
    pop.hide();
    await waitFor(() => pop.win === null);
    assert.equal(pop.win, null);
    assert.equal(await pop.toggle(), true, 'toggle 会重建并显示');
    assert.equal(pop.isVisible(), true);
    pop.destroy();
    assert.equal(pop.win, null);
    assert.equal(await pop.show(), false, 'destroy() 之后不再重建');
    assert.equal(await pop.toggle(), false);
  });
  await test('Windows 防闪：新建 / 重建的窗口都先 opacity 0，画完（或 80ms 兜底）再设 1', async () => {
    const { pop } = newPop({ platform: 'win32', idleMs: 20 });
    assert.equal(await pop.show(), true);
    const first = pop.win;
    assert.equal(first.opacity, 0, '显示瞬间先不透明');
    await sleep(REVEAL_TIMEOUT_MS + 30);
    assert.deepEqual(first.opacityLog, [0, 1], 'renderer 画完后亮出来');
    pop.hide();
    await waitFor(() => pop.win === null);
    assert.equal(pop.win, null, '闲置销毁');
    assert.equal(await pop.show(), true);
    const second = pop.win;
    assert.notEqual(second, first);
    assert.equal(second.opacity, 0, '重建的窗口同样先透明');
    await sleep(REVEAL_TIMEOUT_MS + 30);
    assert.deepEqual(second.opacityLog, [0, 1]);
    pop.destroy();
  });
  await test('闲置定时器提前 1ms 触发：未到点会重排定时器，随后仍销毁（回归「永不销毁」）', async () => {
    const { pop } = newPop({ idleMs: 40 });
    assert.equal(await pop.show(), true);
    pop.hide();
    const first = pop.win;
    const hiddenAt = pop.hiddenAt;
    const realNow = Date.now;
    let signalFirstCheck;
    const firstCheckDone = new Promise((r) => { signalFirstCheck = r; });
    let dateCalls = 0;
    let earlyAt = 0;
    const keepAlive = setInterval(() => {}, 5); // 闲置定时器是 unref 的，等它时必须另保事件循环
    try {
      // 模拟 setTimeout 比到点时刻早约 1ms 触发：第一次闲置检查看到 idleMs-1（未到点）。
      // 修复前回调会直接 return 且不再重排，窗口永远不销毁 → 这里会 waitFor 超时失败。
      Date.now = () => {
        dateCalls += 1;
        if (dateCalls === 1) { earlyAt = realNow(); signalFirstCheck(); return hiddenAt + pop.idleMs - 1; }
        return realNow();
      };
      await firstCheckDone;   // 等定时器第一次「到点检查」发生
    } finally {
      Date.now = realNow;     // 恢复正常时钟（waitFor 的超时判断也依赖它）
      clearInterval(keepAlive);
    }
    assert.equal(dateCalls, 1, '第一次到点检查由闲置定时器触发');
    assert.ok(earlyAt - hiddenAt >= pop.idleMs - 2, '这次检查确实发生在接近到点时刻（模拟提前触发）');
    await waitFor(() => pop.win === null);
    assert.equal(pop.win, null, '未到点重排后仍会销毁');
    assert.equal(first.isDestroyed(), true);
    assert.equal(pop.alive, false);
    pop.destroy();
  });
  await test('blur 收起 → 紧接着 toggle：仍按守卫忽略（重建不改竞态逻辑）', async () => {
    const { pop } = newPop({ idleMs: 20 });
    await pop.show();
    pop.win.emit('blur'); // 模拟点托盘导致失焦收起
    assert.equal(pop.isVisible(), false);
    assert.equal(await pop.toggle(), false, '守卫窗口内的 toggle 不打开');
    assert.equal(pop.isVisible(), false);
    pop.destroy();
  });

  // ======================================================================
  section('3 TrayStats（只读统计 + 增量小表）');
  const sdir = fs.mkdtempSync(path.join(T, 'stats-'));
  const store = Store.open(sdir);
  let clock = new Date(2026, 10, 11, 15, 0, 0).getTime();
  const stats = new TrayStats(store, { now: () => clock });
  const mk = (ext, n, at, source = 'claude-code') => store.upsertConversation({
    source, ingestMethod: source.endsWith('-web') ? 'browser-extension' : 'local', externalId: ext, title: `会话 ${ext}`,
    messages: Array.from({ length: n }, (_, k) => ({ role: k % 2 ? 'assistant' : 'user', content: `m${ext}-${k}`, createdAt: at + k })),
  });
  const yesterday = clock - 30 * 3600_000;
  const c1 = mk('a', 3, yesterday);
  const c2 = mk('b', 4, clock - 3600_000);
  const c3 = mk('c', 2, clock - 1800_000, 'kimi-web');
  mk('d', 2, clock - 600_000); mk('e', 2, clock - 300_000);
  await test('独立小表 ui_ingest_log 已创建（不改 db.js 的表）', () => {
    const t = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(TABLE);
    assert.ok(t);
    assert.equal(stats.persist, true);
  });
  await test('todayMessages = 今天产生的消息数（昨天的不计）', () => {
    assert.equal(stats.todayMessages(), 4 + 2 + 2 + 2);
  });
  await test('recent 最多 4 条，按更新时间倒序', () => {
    const r = stats.recent(4);
    assert.equal(r.length, 4);
    assert.deepEqual(r.map((x) => x.title), ['会话 e', '会话 d', '会话 c', '会话 b']);
    assert.equal(r[2].source, 'kimi-web');
  });
  await test('recordIngest：同一天累加 → addedToday；没记录的为 0（显示「共 X 条」）', () => {
    stats.recordIngest({ conversationId: c2.id, source: 'claude-code', added: 3 });
    stats.recordIngest({ conversationId: c2.id, source: 'claude-code', added: 2 });
    stats.recordIngest({ conversationId: c3.id, source: 'kimi-web', added: 0 });
    assert.equal(stats.addedToday(c2.id), 5);
    assert.equal(stats.addedToday(c3.id), 0);
    assert.equal(stats.addedToday(c1.id), 0);
    const r = stats.recent(4).find((x) => x.id === c2.id);
    assert.equal(r.addedToday, 5); assert.equal(r.messageCount, 4);
  });
  await test('跨天：昨天的增量今天不再显示，今天重新从 0 累加', () => {
    stats.recordIngest({ conversationId: c1.id, source: 'claude-code', added: 9 });
    clock += 24 * 3600_000;
    assert.equal(stats.addedToday(c1.id), 0);
    stats.recordIngest({ conversationId: c1.id, source: 'claude-code', added: 1 });
    assert.equal(stats.addedToday(c1.id), 1);
    assert.ok(startOfDay(clock) <= clock);
  });
  await test('会话删除后增量记录跟着删（外键级联），不报错', () => {
    store.deleteConversation(c2.id);
    const n = store.db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE conversation_id = ?`).get(c2.id).n;
    assert.equal(n, 0);
    stats.recordIngest({ conversationId: 'not-exist', source: 'x', added: 1 }); // 外键失败 → 降级内存，不抛
  });
  await test('退路 Map：持久化成功后删除对应内存项', () => {
    const fail = { on: true };
    const wrapper = { db: { exec: () => {}, prepare: (...a) => { if (fail.on) throw new Error('readonly'); return store.db.prepare(...a); } } };
    const s = new TrayStats(wrapper, { now: () => clock });
    assert.equal(s.persist, true);
    s.recordIngest({ conversationId: c3.id, source: 'kimi-web', added: 2 }); // 写库失败 → 落到内存
    assert.equal(s.mem.has(c3.id), true);
    fail.on = false;
    s.recordIngest({ conversationId: c3.id, source: 'kimi-web', added: 1 }); // 写库成功 → 清掉内存项
    assert.equal(s.mem.has(c3.id), false);
    assert.equal(s.addedToday(c3.id), 1, '写库成功：新的一天从 0 开始累加');
  });
  await test('退路 Map：跨天删除旧日期项，今天从 0 重新计', () => {
    const s = new TrayStats({ db: { exec: () => { throw new Error('readonly'); } } }, { now: () => clock });
    assert.equal(s.persist, false);
    s.recordIngest({ conversationId: 'old', source: 'x', added: 5 });
    assert.equal(s.addedToday('old'), 5);
    clock += 24 * 3600_000;
    s.recordIngest({ conversationId: 'new', source: 'x', added: 1 });
    assert.equal(s.mem.has('old'), false, '跨天的旧项已删');
    assert.equal(s.mem.size, 1);
    assert.equal(s.addedToday('old'), 0);
  });
  await test('退路 Map：上限 1000 项，超出删最旧', () => {
    const s = new TrayStats({ db: { exec: () => { throw new Error('readonly'); } } }, { now: () => clock });
    for (let i = 0; i < 1005; i++) {
      clock += 1000;
      s.recordIngest({ conversationId: `c${i}`, source: 'x', added: 1 });
    }
    assert.equal(s.mem.size, 1000);
    assert.equal(s.mem.has('c0'), false, '最旧的被删');
    assert.equal(s.mem.has('c4'), false);
    assert.equal(s.mem.has('c5'), true);
    assert.equal(s.mem.has('c1004'), true);
  });

  await test('今日互通：store.getMcpCallsToday 存在时取真实值；不存在 / 抛错时计 0', () => {
    const fakeStore = { db: store.db };
    assert.equal(new TrayStats(fakeStore).mcpCallsToday(), 0);
    fakeStore.getMcpCallsToday = () => 7;
    assert.equal(new TrayStats(fakeStore).mcpCallsToday(), 7);
    fakeStore.getMcpCallsToday = () => { throw new Error('boom'); };
    assert.equal(new TrayStats(fakeStore).mcpCallsToday(), 0);
    if (typeof store.getMcpCallsToday === 'function') assert.equal(typeof stats.mcpCallsToday(), 'number');
  });
  await test('snapshot 结构', () => {
    const s = stats.snapshot();
    assert.deepEqual(Object.keys(s).sort(), ['mcpCallsToday', 'recent', 'todayMessages']);
  });
  store.close();

  // ======================================================================
  section('4 主进程集成（假 Electron + 真实 index.js）');
  const mcpEvents = new EventEmitter();
  const mcpMock = { mcpEvents, startMcpServer: async () => ({ url: 'http://127.0.0.1:3790/mcp?token=uitest-token', close: async () => {} }) };
  const app = await bootApp({ mcpMock, trayBounds: { x: 1700, y: 1048, width: 24, height: 24 }, cursor: { x: 1, y: 1 }, display: DISPLAY });
  await test('创建主窗口 + 托盘小窗（加载 tray.html，安全配置与主窗口一致）', () => {
    assert.ok(app.main && app.pop);
    assert.ok(app.pop.file.endsWith(path.join('renderer', 'tray.html')));
    const { backgroundThrottling, ...popPrefs } = app.pop.opts.webPreferences;
    assert.equal(backgroundThrottling, false);
    assert.deepEqual(popPrefs, app.main.opts.webPreferences);
    assert.equal(app.pop.opts.frame, false); assert.equal(app.pop.opts.transparent, true);
    assert.equal(app.pop.opts.backgroundColor, '#00000000'); assert.equal(app.pop.opts.hasShadow, false);
  });
  await test('启动：窗口加载完之前服务为「启动中」且不计异常；加载完后 MCP/插件桥并行起来', () => {
    const pre = app.beforeLoad.state.services;
    assert.equal(pre.mcp.starting, true); assert.equal(pre.bridge.starting, true);
    assert.equal(pre.mcp.ok, false); assert.equal(pre.mcp.error, null);
    assert.equal(app.beforeLoad.tray.errors, 0);
    const post = app.afterLoad.state.services;
    assert.equal(post.mcp.starting, false); assert.equal(post.bridge.starting, false);
    assert.equal(post.mcp.ok, true); assert.equal(post.bridge.ok, true);
    assert.equal(app.afterLoad.tray.errors, 0);
  });
  await test('左键托盘：只弹出小窗并聚焦，不显示主窗口；位置在工作区内贴底', async () => {
    await app.click();
    assert.equal(app.pop.isVisible(), true); assert.equal(app.pop.focused, true);
    assert.equal(app.main.isVisible(), false);
    const b = app.pop.bounds;
    assert.ok(b.x >= 0 && b.x + b.width <= 1920 && b.y >= 0);
    assert.equal(b.y + b.height, 1040);
  });
  await test('小窗打开时收到 tray-state（含今日统计与最近活动）', () => {
    const st = app.pop.webContents.sent.filter(([c]) => c === 'tray-state').pop();
    assert.ok(st); assert.ok(Array.isArray(st[1].recent)); assert.equal(typeof st[1].mcpCallsToday, 'number');
  });
  await test('再次左键托盘（已展开）：收起', async () => {
    await app.click();
    assert.equal(app.pop.isVisible(), false);
  });
  await test('Windows 竞态：展开 → blur（收起）→ 紧接着 click：保持收起，不闪一下重开', async () => {
    await app.click(); assert.equal(app.pop.isVisible(), true);
    app.pop.emit('blur'); assert.equal(app.pop.isVisible(), false);
    await app.click(); assert.equal(app.pop.isVisible(), false);
  });
  await test('点击外部失焦后超过 300ms 再点托盘：正常弹出', async () => {
    await sleep(BLUR_CLICK_GUARD_MS + 20);
    await app.click(); assert.equal(app.pop.isVisible(), true);
  });
  await test('blur 守卫只吃掉一次：竞态 click 之后的下一次 click 正常打开', async () => {
    app.pop.emit('blur'); await app.click(); assert.equal(app.pop.isVisible(), false);
    await app.click(); assert.equal(app.pop.isVisible(), true);
  });
  await test('Esc（主进程 before-input-event）收起小窗', () => {
    let prevented = false;
    app.pop.webContents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, { type: 'keyDown', key: 'Escape' });
    assert.equal(app.pop.isVisible(), false); assert.equal(prevented, true);
  });
  await test('trayHide IPC（renderer 侧 Esc）收起；非小窗来源调用被拒绝', async () => {
    await app.click();
    await app.invoke('trayHide', app.pop);
    assert.equal(app.pop.isVisible(), false);
    assert.throws(() => app.invoke('trayHide', app.main), /forbidden/);
    assert.throws(() => app.handlers.get('trayState')({ senderFrame: { url: 'https://evil.example/' }, sender: app.pop.webContents }), /forbidden/);
  });
  await test('右键托盘：弹出原生菜单「打开 mem0 / 退出」，并收起小窗', async () => {
    await app.click();
    app.tray.emit('right-click');
    assert.equal(app.pop.isVisible(), false);
    const m = app.log.popUp.pop();
    assert.deepEqual(m.items.map((x) => x.label || x.type), ['打开 mem0', 'separator', '退出']);
  });
  await test('trayResize：窗口高度 = 面板高度 + 2×INSET；展开时重新贴底定位', async () => {
    await app.invoke('trayResize', app.pop, 287.4);
    assert.equal(app.pop.bounds.height, 288 + 2 * INSET);
    await app.click();
    await app.invoke('trayResize', app.pop, 350);
    assert.equal(app.pop.bounds.height, 350 + 2 * INSET);
    assert.equal(app.pop.bounds.y + app.pop.bounds.height, 1040);
    assert.throws(() => app.invoke('trayResize', app.main, 100), /forbidden/);
    await app.invoke('trayHide', app.pop);
  });
  await test('托盘 getBounds 宽高为 0：用鼠标位置定位，仍在工作区内', async () => {
    app.trayBounds = { x: 0, y: 0, width: 0, height: 0 }; app.cursor = { x: 1900, y: 1030 };
    await app.click();
    const b = app.pop.bounds;
    assert.ok(b.x + b.width <= 1920 && b.y >= 0 && b.y + b.height <= 1040);
    app.trayBounds = { x: 1700, y: 1048, width: 24, height: 24 };
    app.pop.hide();
  });
  await test('trayState / trayRescan IPC 返回统计结构', async () => {
    const s = await app.invoke('trayState', app.pop);
    for (const k of ['todayMessages', 'mcpCallsToday', 'recent', 'errors', 'lastSyncAt', 'scanning']) assert.ok(k in s, k);
    assert.ok(s.recent.length <= 4);
    const r = await app.invoke('trayRescan', app.pop);
    assert.ok(Array.isArray(r.recent));
  });
  await test('「打开 mem0 ↗」：收起小窗，显示并聚焦主窗口', async () => {
    await app.click();
    await app.invoke('trayOpenMain', app.pop);
    assert.equal(app.pop.isVisible(), false);
    assert.equal(app.main.isVisible(), true); assert.equal(app.main.focused, true);
  });
  await test('点某条活动：收起 → 打开主窗口 → 发 navigate 到「记录」页对应会话', async () => {
    app.main.hide(); await app.click();
    app.main.webContents.sent.length = 0;
    await app.invoke('trayOpenConversation', app.pop, 'conv123');
    assert.equal(app.pop.isVisible(), false); assert.equal(app.main.isVisible(), true);
    assert.deepEqual(app.main.webContents.sent.find(([c]) => c === 'navigate'), ['navigate', { view: 'records', conversationId: 'conv123' }]);
  });
  await test('主窗口加载中不直接发 navigate：加载完成（did-finish-load）后按记住的页面补发', async () => {
    app.main.tryClose();                       // 关掉旧窗口（真销毁）
    app.app.emit('second-instance');           // 唤起 → 重建
    const m = app.BrowserWindow.all.filter((w) => !w.opts.transparent).pop();
    app.main = m;
    m.webContents.loading = true;              // 模拟新窗口还在加载
    await app.invoke('trayOpenConversation', app.pop, 'conv456');
    assert.equal(m.webContents.sent.length, 0, '加载中不发');
    m.webContents.loading = false; m.webContents.emit('did-finish-load');
    assert.deepEqual(m.webContents.sent.find(([c]) => c === 'navigate'), ['navigate', { view: 'records', conversationId: 'conv456' }]);
    m.emit('ready-to-show');
  });
  await test('今日互通实时：mcpEvents emit("call") → 主窗与小窗都收到 mcp-calls', () => {
    app.main.webContents.sent.length = 0; app.pop.webContents.sent.length = 0;
    mcpEvents.emit('call', { today: 7 });
    assert.deepEqual(app.main.webContents.sent.find(([c]) => c === 'mcp-calls'), ['mcp-calls', { today: 7 }]);
    assert.deepEqual(app.pop.webContents.sent.find(([c]) => c === 'mcp-calls'), ['mcp-calls', { today: 7 }]);
  });
  await test('state（主窗口）带 mcpCallsToday', async () => {
    const s = await app.invoke('state', app.main);
    assert.equal(typeof s.mcpCallsToday, 'number');
  });
  await test('空库 state 扩展 projects / memories / memoryGroups / ai：两个集合为空数组，ai 不含 apiKey', async () => {
    const s = await app.invoke('state', app.main);
    assert.ok(Array.isArray(s.projects), 'projects 为数组');
    assert.ok(Array.isArray(s.memories), 'memories 为数组');
    assert.deepEqual(s.projects, [], '空库 projects 为空数组（未混入演示数据）');
    assert.deepEqual(s.memories, [], '空库 memories 为空数组（未混入演示数据）');
    assert.equal(s.memoryGroups.length, 4, '4 个固定记忆分组');
    assert.deepEqual(s.memoryGroups.map((g) => g.id), ['个人与职业背景', '协作与沟通准则', '环境与工作流', '踩坑与经验库']);
    for (const g of s.memoryGroups) assert.equal(typeof g.icon, 'string');
    assert.ok(s.ai && typeof s.ai === 'object', 'ai 为对象');
    assert.equal(Object.prototype.hasOwnProperty.call(s.ai, 'apiKey'), false, 'ai 不含 apiKey 字段');
    assert.equal(JSON.stringify(s.ai).includes('apiKey'), false, 'ai 序列化后也不含 apiKey');
    assert.equal(typeof s.ai.hasKey, 'boolean');
    assert.equal(typeof s.ai.statusText, 'string');
  });
  await test('MCP 地址对外带 token：services.mcp.url 与手动配置用同一份完整地址', async () => {
    const s = await app.invoke('state', app.main);
    assert.equal(s.services.mcp.url, 'http://127.0.0.1:3790/mcp?token=uitest-token');
    assert.ok(s.manualConfig.includes('http://127.0.0.1:3790/mcp?token=uitest-token'), s.manualConfig);
    const cfg = JSON.parse(s.manualConfig);
    assert.equal(cfg.mcpServers.mem0.url, s.services.mcp.url);
  });
  await test('一键连接写入的也是带 token 的地址；旧地址（无 token）→ stale', async () => {
    const cj = path.join(HOME, '.claude.json');
    fs.writeFileSync(cj, JSON.stringify({ mcpServers: { mem0: { type: 'http', url: 'http://127.0.0.1:3790/mcp' } } }));
    let s = await app.invoke('state', app.main);
    assert.equal(s.clients.find((c) => c.id === 'claude-code').status, 'stale');
    s = await app.invoke('connectClient', app.main, 'claude-code');
    assert.equal(s.clients.find((c) => c.id === 'claude-code').status, 'connected');
    assert.equal(JSON.parse(fs.readFileSync(cj, 'utf8')).mcpServers.mem0.url, 'http://127.0.0.1:3790/mcp?token=uitest-token');
  });
  await test('二次启动 second-instance：唤起主窗口并收起小窗', async () => {
    app.main.hide(); await app.click();
    app.app.emit('second-instance');
    assert.equal(app.main.isVisible(), true); assert.equal(app.pop.isVisible(), false);
  });
  await test('主窗口点关闭：真正销毁（托盘常驻，后台继续备份）；小窗 close 仍只隐藏', () => {
    const m = app.main;
    assert.equal(m.tryClose(), true); assert.equal(m.isDestroyed(), true);
    assert.equal(app.pop.tryClose(), false); assert.equal(app.pop.isDestroyed(), false);
  });
  await test('主窗口销毁后推送不再发往它：统计广播只到小窗（发到销毁窗口会抛错）', () => {
    assert.equal(app.main.isDestroyed(), true);
    app.main.webContents.sent.length = 0; app.pop.webContents.sent.length = 0;
    assert.doesNotThrow(() => mcpEvents.emit('call', { today: 4 }));
    assert.equal(app.main.webContents.sent.length, 0);
    assert.deepEqual(app.pop.webContents.sent.find(([c]) => c === 'mcp-calls'), ['mcp-calls', { today: 4 }]);
  });
  await test('关掉主窗口不退出（window-all-closed 被拦）', () => {
    let prevented = false;
    app.app.emit('window-all-closed', { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(app.log.quit, 0);
  });
  await test('再次唤起：重建窗口，show:false + 主题背景色 + spellcheck:false，ready-to-show 才显示', () => {
    const before = app.BrowserWindow.all.length;
    app.app.emit('second-instance');
    assert.equal(app.BrowserWindow.all.length, before + 1, '重建了一个窗口');
    const m = app.BrowserWindow.all.filter((w) => !w.opts.transparent).pop();
    assert.ok(m && !m.isDestroyed());
    assert.equal(m.opts.show, false);
    assert.ok(['#262624', '#FAF9F5'].includes(m.opts.backgroundColor), m.opts.backgroundColor);
    assert.equal(m.opts.webPreferences.spellcheck, false);
    assert.equal(m.isVisible(), false, 'ready-to-show 之前不显示');
    m.emit('ready-to-show');
    assert.equal(m.isVisible(), true);
    app.main = m;
  });
  await test('关闭 → 重建后恢复上次页面/会话（托盘点到哪个会话，重建后还停在哪）', async () => {
    app.main.webContents.sent.length = 0;
    await app.invoke('trayOpenConversation', app.pop, 'conv-restore');
    assert.deepEqual(app.main.webContents.sent.find(([c]) => c === 'navigate'), ['navigate', { view: 'records', conversationId: 'conv-restore' }]);
    const old = app.main;
    assert.equal(old.tryClose(), true);
    assert.equal(old.isDestroyed(), true);
    app.app.emit('second-instance');
    const m = app.BrowserWindow.all.filter((w) => !w.opts.transparent).pop();
    assert.equal(m.webContents.sent.length, 0, '加载完之前不发');
    m.webContents.emit('did-finish-load');
    assert.deepEqual(m.webContents.sent.find(([c]) => c === 'navigate'), ['navigate', { view: 'records', conversationId: 'conv-restore' }]);
    m.emit('ready-to-show');
    app.main = m;
  });
  await test("renderer 上报当前页面（'nav'）：主进程记住，重建后恢复；非 file:// 来源忽略", () => {
    const onNav = app.ipcListeners.get('nav') || [];
    assert.equal(onNav.length, 1);
    onNav[0]({ senderFrame: { url: 'file:///app/index.html' }, sender: app.main.webContents }, { view: 'settings', conversationId: 'c9' });
    onNav[0]({ senderFrame: { url: 'https://evil.example/' }, sender: app.main.webContents }, { view: 'home', conversationId: 'evil' }); // 非本应用页面：忽略
    app.main.tryClose();
    app.app.emit('second-instance');
    const m = app.BrowserWindow.all.filter((w) => !w.opts.transparent).pop();
    m.webContents.emit('did-finish-load');
    assert.deepEqual(m.webContents.sent.find(([c]) => c === 'navigate'), ['navigate', { view: 'settings', conversationId: 'c9' }]);
    m.emit('ready-to-show');
    app.main = m;
  });
  await test('显示握手：show 前依次发 tray-reset → tray-state → tray-prepare{token}，收到 tray-ready 后才 show+focus', async () => {
    app.pop.hide(); app.pop.webContents.sent.length = 0;
    app.autoReady = false;
    app.tray.emit('click');
    assert.equal(app.pop.isVisible(), false, '握手完成前不显示');
    const chs = app.pop.webContents.sent.map(([c]) => c);
    assert.deepEqual(chs.filter((c) => /^tray-(reset|state|prepare)$/.test(c)), ['tray-reset', 'tray-state', 'tray-prepare']);
    const { token } = app.pop.webContents.sent.find(([c]) => c === 'tray-prepare')[1];
    assert.ok(Number.isInteger(token));
    app.emitIpc('tray-ready', app.main.webContents, { token, height: 200 }); // 非小窗来源：忽略
    app.emitIpc('tray-ready', app.pop.webContents, { token: token + 99, height: 200 }); // 过期 token：忽略
    assert.equal(app.pop.isVisible(), false);
    app.emitIpc('tray-ready', app.pop.webContents, { token, height: 333 });
    assert.equal(app.pop.isVisible(), true); assert.equal(app.pop.focused, true);
    assert.equal(app.pop.bounds.height, 333 + 2 * INSET);
    assert.equal(app.pop.bounds.y + app.pop.bounds.height, 1040, '按回报高度贴底定位');
    app.autoReady = true;
    app.pop.webContents.sent.length = 0;
    await app.invoke('trayHide', app.pop);
    assert.ok(app.pop.webContents.sent.some(([c]) => c === 'tray-reset'), '收起时发 tray-reset');
  });
  await test(`握手超时兜底：renderer 不回 tray-ready，${READY_TIMEOUT_MS}ms 后仍按已知高度显示`, async () => {
    app.autoReady = false;
    app.tray.emit('click');
    await sleep(Math.floor(READY_TIMEOUT_MS / 3));
    assert.equal(app.pop.isVisible(), false);
    await sleep(READY_TIMEOUT_MS);
    assert.equal(app.pop.isVisible(), true);
    assert.equal(app.pop.bounds.y + app.pop.bounds.height, 1040);
    app.autoReady = true;
    await app.invoke('trayHide', app.pop);
  });
  await test('show 等待中再点托盘：取消这次显示，迟到的 tray-ready 也不再弹出', async () => {
    app.autoReady = false; app.pop.webContents.sent.length = 0;
    app.tray.emit('click');
    const { token } = app.pop.webContents.sent.find(([c]) => c === 'tray-prepare')[1];
    app.tray.emit('click');
    app.emitIpc('tray-ready', app.pop.webContents, { token, height: 300 });
    await sleep(READY_TIMEOUT_MS + 30);
    assert.equal(app.pop.isVisible(), false);
    app.autoReady = true;
    await app.click(); assert.equal(app.pop.isVisible(), true, '之后的点击正常打开');
    await app.invoke('trayHide', app.pop);
  });
  await test('⏻ 退出：app.isQuitting=true、app.quit()，之后主窗口 close 不再拦截', async () => {
    const q = app.log.quit;
    assert.throws(() => app.invoke('trayQuit', app.main), /forbidden/);
    await app.invoke('trayQuit', app.pop);
    assert.equal(app.app.isQuitting, true); assert.equal(app.log.quit, q + 1);
    assert.equal(app.pop.isDestroyed(), true);
    assert.equal(app.main.tryClose(), true);
  });

  // ======================================================================
  section('4b 会话详情分页（Store / IPC read 参数）');
  {
    // 直接写进正在运行的主进程所用的库（WAL，两个连接可见），IPC read 走真实 store
    const s = Store.open(process.env.MEM0_DATA_DIR);
    const mk = (ext, n) => s.upsertConversation({
      source: 'claude-code', ingestMethod: 'local', externalId: ext, title: `长会话 ${ext}`,
      messages: Array.from({ length: n }, (_, k) => ({ role: k % 2 ? 'assistant' : 'user', content: `m${k}`, createdAt: 1_700_000_000_000 + k })),
    });
    const long = mk('long', 450);
    mk('short', 12);
    const inv = (ch, ...args) => app.invoke(ch, app.main, ...args);
    await test('read 默认行为不变：仍返回全部消息（≤2000）', async () => {
      const c = await inv('read', long.id);
      assert.equal(c.messages.length, 450);
      assert.equal(c.messages[0].seq, 0);
      assert.equal(c.messages[449].seq, 449);
    });
    await test('read {tail:200}：只返回最后 200 条，fromSeq = message_count-200', async () => {
      const c = await inv('read', long.id, { tail: 200 });
      assert.equal(c.message_count, 450);
      assert.equal(c.messages.length, 200);
      assert.equal(c.messages[0].seq, 250);
      assert.equal(c.messages[199].seq, 449);
    });
    await test('read {tail:200}：少于 200 条的会话原样全返回', async () => {
      const id = s.db.prepare("SELECT id FROM conversations WHERE external_id='short'").get().id;
      const c = await inv('read', id, { tail: 200 });
      assert.equal(c.messages.length, 12);
      assert.equal(c.messages[0].seq, 0);
    });
    await test('read {fromSeq,limit}：按 seq 区间翻页，边界 clamp', async () => {
      const a = await inv('read', long.id, { fromSeq: 50, limit: 200 });
      assert.equal(a.messages.length, 200);
      assert.equal(a.messages[0].seq, 50);
      const b = await inv('read', long.id, { fromSeq: 250, limit: 200 });
      assert.equal(b.messages[0].seq, 250);
      const neg = await inv('read', long.id, { fromSeq: -5, limit: 3 });
      assert.equal(neg.messages[0].seq, 0);
      assert.equal(neg.messages.length, 3);
    });
    await test('read：不存在的会话仍返回 null', async () => {
      assert.equal(await inv('read', 'no-such-id'), null);
      assert.equal(await inv('read', 'no-such-id', { tail: 200 }), null);
    });
    await test('预加载 read 透传分页参数（不吞第二个参数）', () => {
      const pre = read('src/preload/index.js');
      assert.match(pre, /read: \(id, opts\) => ipcRenderer\.invoke\('read', id, opts\)/);
    });
    s.close();
  }
  await app.shutdown();

  section('5 mcp.js 未提供 mcpEvents 时的防护');
  const app2 = await bootApp({ mcpMock: { startMcpServer: async () => ({ url: 'http://127.0.0.1:3790/mcp?token=uitest-token', close: async () => {} }) }, trayBounds: { x: 0, y: 0, width: 0, height: 0 }, cursor: { x: 500, y: 500 }, display: DISPLAY });
  await test('无 mcpEvents 仍能启动；今日互通为数字（store 无计数方法时为 0）', async () => {
    const s = await app2.invoke('trayState', app2.pop);
    assert.equal(typeof s.mcpCallsToday, 'number');
    await app2.click(); assert.equal(app2.pop.isVisible(), true);
  });
  await test('设置 → 数据目录 → 更改：环境变量指定时只提示不搬', async () => {
    const r = await app2.invoke('changeDataDir', app2.main);
    assert.equal(r.ok, false); assert.equal(r.error, 'env');
  });
  await test('设置 → 数据目录 → 更改：复制核对 → 写指针 → 重启；旧目录保留', async () => {
    const oldDir = process.env.MEM0_DATA_DIR;
    const ptr = path.join(T, 'userData', 'data-location.json');
    const dm = require(SRC('main/datamove.js'));
    dm.writePointer(ptr, oldDir);           // 当前位置 = 测试数据目录（由指针给出）
    delete process.env.MEM0_DATA_DIR;
    const target = path.join(T, 'newdata');
    const msgs = [];
    app2.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
    app2.dialog.showMessageBox = async (_w, o) => { msgs.push(o.message); return { response: 0 }; };
    let relaunched = 0; app2.app.relaunch = () => { relaunched++; };
    const st = await app2.invoke('state', app2.main);
    assert.equal(st.dataDirSource, 'custom'); assert.equal(st.dataDir, oldDir);
    const r = await app2.invoke('changeDataDir', app2.main);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(target, 'mem0.db')));
    assert.ok(fs.existsSync(path.join(oldDir, 'mem0.db')), '旧目录保留');
    assert.equal(dm.readPointer(ptr), path.resolve(target));
    assert.equal(relaunched, 1);
    assert.deepEqual(msgs, ['把数据搬到新位置？', '搬迁完成']);
    // 新位置的库能正常打开、数据完整
    const { Store } = require(SRC('main/db.js'));
    const a = Store.open(oldDir); const b = Store.open(target);
    assert.deepEqual(b.stats(), a.stats()); a.close(); b.close();
    process.env.MEM0_DATA_DIR = oldDir;
  });
  await app2.shutdown();

  // ======================================================================
  section('6 静态检查：CSP / 预加载 / 渲染层');
  const index = read('src/renderer/index.html');
  const tray = read('src/renderer/tray.html');
  const csp = (html) => (/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html) || [])[1];
  await test('tray.html 的 CSP 与 index.html 完全一致（禁内联 style、禁外链）', () => {
    assert.ok(csp(tray)); assert.equal(csp(tray), csp(index));
    assert.match(csp(tray), /style-src 'self'/); assert.doesNotMatch(csp(tray), /unsafe-inline|https?:/);
  });
  await test('tray.html / tray.js / tray.css 无内联 style、无内联脚本、无外链', () => {
    assert.doesNotMatch(tray, /\sstyle=/i);
    assert.doesNotMatch(tray, /<script(?![^>]*\ssrc=)[^>]*>/i);
    assert.doesNotMatch(tray, /\son[a-z]+=/i);
    for (const f of ['src/renderer/tray.html', 'src/renderer/tray.js', 'src/renderer/tray.css']) assert.doesNotMatch(read(f), /https?:\/\/(?!www\.w3\.org)/, f);
    const js = read('src/renderer/tray.js');
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|setAttribute\(\s*['"]style/);
  });
  await test('tray.html 只引用存在的本地资源', () => {
    for (const m of tray.matchAll(/(?:src|href)="([^"]+)"/g)) assert.ok(fs.existsSync(path.join(ROOT, 'src/renderer', m[1])), m[1]);
  });
  await test('小窗四段式结构：顶部栏 / 双卡 / 最近活动 / 底部栏', () => {
    for (const id of ['tp-refresh', 'tp-sync-text', 'tp-backup', 'tp-mcp', 'tp-list', 'tp-open', 'tp-quit']) assert.match(tray, new RegExp(`id="${id}"`), id);
    assert.match(tray, /今天备份/); assert.match(tray, /今天互通/); assert.match(tray, /最近活动/); assert.match(tray, /打开 mem0/);
    assert.match(tray, /data-brand/);
  });
  await test('tray.css：320px 面板、14px 圆角、10px 卡片圆角、26/30px 按钮、reduced-motion、INSET 与主进程一致', () => {
    const css = read('src/renderer/tray.css');
    assert.match(css, /\.panel\s*\{[^}]*width:\s*320px/);
    assert.match(css, /\.panel\s*\{[^}]*border-radius:\s*14px/);
    assert.match(css, /\.tp-card\s*\{[^}]*border-radius:\s*10px/);
    assert.match(css, /\.tp-icon\s*\{[^}]*width:\s*26px;\s*height:\s*26px/);
    assert.match(css, /\.tp-power\s*\{[^}]*width:\s*30px;\s*height:\s*30px/);
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
    assert.match(css, new RegExp(`\\.tray-root\\s*\\{\\s*padding:\\s*${INSET}px`));
    assert.match(css, /tabular-nums/);
  });
  await test('预加载：暴露托盘 API 与 onNavigate / onMcpCalls', () => {
    const pre = read('src/preload/index.js');
    for (const k of ["'tray-ready'", "'tray-prepare'", "'tray-reset'", 'ready:', 'onPrepare:', 'onReset:', 'trayState', 'trayRescan', 'trayResize', 'trayHide', 'trayOpenMain', 'trayOpenConversation', 'trayQuit', "'navigate'", "'mcp-calls'", "'tray-state'"]) assert.ok(pre.includes(k), k);
  });
  await test('连接页逻辑：按 found 拆分、已打开 X / Y、未检测到 (N) 折叠、指定文案、未检测项无开关', () => {
    const js = read('src/renderer/app.js');
    assert.match(js, /filter\(\(x\) => x\.found\)/);
    assert.match(js, /已打开 \$\{on\} \/ \$\{found\.length\}/);
    assert.match(js, /未检测到 \(\$\{n\}\)/);
    assert.ok(js.includes("'未检测到本地对话目录，需要先安装或完成 1 次对话'"));
    const ur = /function undetectedRow[\s\S]*?\n\}/.exec(js)[0];
    assert.doesNotMatch(ur, /toggle\(/);
    assert.match(index, /id="local-count"/);
  });
  await test('连接页 MCP 地址：显示带 token 的完整地址，复制按钮复用现有组件类并复制完整地址', () => {
    assert.match(index, /id="mcp-url"/);
    assert.match(index, /id="btn-copy-mcp-url"[^>]*>复制</);
    const js = read('src/renderer/app.js');
    assert.match(js, /\$\('#mcp-url'\)\.textContent = mcpUrl/);
    assert.match(js, /const mcpUrl = s\.services\.mcp\.url/);
    assert.match(js, /\$\('#btn-copy-mcp-url'\)\.addEventListener\('click'[\s\S]*?mem0\.copy\(url\)/);
    assert.match(js, /\$\('#btn-copy-mcp-url'\)\.disabled = !mcpUrl/);
  });
  await test('「一键连接」后有「？」说明：结构、文案、沿用现有图标与配色、命令行可选中', () => {
    // 「？」紧跟「一键连接」，且在「一键连接」客户端列表之前
    const seg = /<h3>一键连接([\s\S]*?)<\/h3>/.exec(index);
    assert.ok(seg, '存在「一键连接」标题');
    assert.match(seg[1], /class="mcp-help"/);
    assert.match(seg[1], /id="mcp-help"[^>]*data-icon="help"/);
    assert.match(seg[1], /aria-describedby="mcp-help-pop"/);
    assert.match(index, /id="mcp-help-pop"[^>]*role="tooltip"/);
    // 浮层挂在悬停容器内：鼠标移进浮层不会触发 mouseleave
    const headBlock = /<div class="mcp-help-head"[\s\S]*?<div class="pop mcp-help-pop"[\s\S]*?<\/div>\s*<\/div>/.exec(index);
    assert.ok(headBlock, '浮层在 .mcp-help-head 内');
    // 带地址的命令行在浮层文案里
    const popBlock = /<div class="pop mcp-help-pop"[\s\S]*?<\/div>\s*<\/div>/.exec(index)[0];
    assert.match(popBlock, /id="mcp-help-cmd"/);
    for (const s of ['用 Magpie 代理？按这样手动添加：', '打开 Magpie → 资源库 → MCP 服务器 → 添加', '名称填 mem0，运行方式选「命令」',
      '命令填：', '勾选要用的 Agent（如 Claude Desktop、WorkBuddy），保存', '重启对应客户端', '需要电脑已安装 Node.js。密钥变更后，这里的地址也要同步更新。']) {
      assert.ok(index.includes(s), s);
    }
    const css = read('src/renderer/style.css');
    // 不引入新配色：只用现有变量
    const block = /\/\* 连接页「一键连接」旁[\s\S]*$/.exec(css)[0];
    assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    assert.match(block, /background:\s*var\(--surface2\)/);
    assert.match(block, /color:\s*var\(--muted\)/);
    assert.match(block, /\.mcp-help-head\.show \.mcp-help-pop\s*\{[^}]*display:\s*block/);
    assert.match(block, /user-select:\s*text/);
    assert.match(block, /max-width:\s*calc\(100vw - 48px\)/);
    // 悬停与键盘聚焦都通过 JS 切换 .show
    const js = read('src/renderer/app.js');
    assert.match(js, /head\.addEventListener\('mouseenter', \(\) => showMcpHelp\(true\)\)/);
    assert.match(js, /head\.addEventListener\('focusin', \(\) => showMcpHelp\(true\)\)/);
    assert.match(js, /head\.addEventListener\('mouseleave', \(\) => showMcpHelp\(false\)\)/);
  });
  await test('不改主界面配色 / Logo：style.css 主题变量与 Logo 路径不变', () => {
    const css = read('src/renderer/style.css');
    for (const v of ['--bg:#FAF9F5', '--surface:#F3F1EA', '--accent:#C96442', '--bg:#262624', '--accent:#D97757']) assert.ok(css.includes(v), v);
    assert.ok(read('src/renderer/icons.js').includes("mark: 'brand/mem0-mark.png'"));
    assert.ok(fs.existsSync(path.join(ROOT, 'src/renderer/brand/mem0-mark.png')));
  });
  await test('v4 顶栏 4 个导航项（含记忆页）、记录页排序切换、记忆页与设置页容器齐全', () => {
    const header = /<header class="top">([\s\S]*?)<\/header>/.exec(index);
    assert.ok(header, '存在顶栏');
    assert.equal((header[1].match(/class="nav"/g) || []).length, 4, '顶栏恰好 4 个 .nav');
    for (const v of ['home', 'records', 'memory', 'connect']) assert.match(header[1], new RegExp(`class="nav"[^>]*data-view="${v}"`), v);
    assert.match(header[1], /data-view="memory"/, '含记忆页导航');
    const seg = /<div class="mode-seg" id="rec-mode-seg"[\s\S]*?<\/div>/.exec(index);
    assert.ok(seg, '存在 #rec-mode-seg');
    assert.match(seg[0], /data-rmode="time"/); assert.match(seg[0], /data-rmode="project"/);
    for (const id of ['settings-ai', 'view-memory', 'mem-nav', 'mem-track', 'home-projects']) assert.match(index, new RegExp(`id="${id}"`), id);
  });
  await test('v4 加载 memory-clean.css 与 memory.js（app.js 之后），且无 demo-data 演示数据', () => {
    const cssAt = index.indexOf('href="memory-clean.css"');
    const appAt = index.indexOf('src="app.js"');
    const memAt = index.indexOf('src="memory.js"');
    assert.ok(cssAt >= 0, '加载 memory-clean.css');
    assert.ok(appAt >= 0 && memAt > appAt, 'memory.js 在 app.js 之后加载');
    const rendererDir = path.join(ROOT, 'src/renderer');
    const files = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(html|js)$/i.test(e.name)) files.push(p);
      }
    };
    walk(rendererDir);
    assert.equal(files.some((f) => path.basename(f) === 'demo-data.js'), false, 'src/renderer 下不得存在 demo-data.js');
    for (const f of files) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /demo-data/i, path.relative(ROOT, f));
  });
  await test('v4 CSP 仍与 tray.html 完全一致，且无内联 style / on* 事件 / insertAdjacentHTML', () => {
    assert.ok(csp(index)); assert.equal(csp(index), csp(tray));
    assert.match(csp(index), /style-src 'self'/); assert.doesNotMatch(csp(index), /unsafe-inline|https?:/);
    const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const f of ['src/renderer/app.js', 'src/renderer/memory.js']) {
      const js = strip(read(f));
      assert.doesNotMatch(js, /\bstyle\s*=\s*["']/, `${f} 含内联 style 属性串`);
      assert.doesNotMatch(js, /\bon[a-z]+\s*=\s*["']/i, `${f} 含内联事件`);
      assert.doesNotMatch(js, /insertAdjacentHTML/, `${f} 含 insertAdjacentHTML`);
      assert.doesNotMatch(js, /setAttribute\(\s*['"]style/, `${f} 用 setAttribute 设置 style`);
    }
  });

  await test('T6：.mi 菜单行子元素数量与 CSS 网格列数一致（3 列：勾选 / 图标 / 文字）', () => {
    const style = read('src/renderer/style.css');
    const clean = read('src/renderer/memory-clean.css');
    const base = /\.mi\s*\{([^}]*)\}/.exec(style);
    assert.ok(base, 'style.css 应有 .mi 基础规则');
    const cols = (() => {
      const m = /grid-template-columns\s*:\s*([^;}]+)/.exec(base[1]);
      assert.ok(m, '.mi 必须使用 grid-template-columns');
      const v = m[1].trim();
      let depth = 0; let n = 0; let tok = false;
      for (const c of v) {
        if (c === '(') depth++; else if (c === ')') depth--;
        if (/\s/.test(c) && depth === 0) { if (tok) { n++; tok = false; } continue; }
        tok = true;
      }
      return n + (tok ? 1 : 0);
    })();
    assert.equal(cols, 3, `.mi 必须是 3 列网格，实际 ${cols}`);
    // 任何局部选择器都不得再改 .mi 的列数（防止 .ai-model-list .mi 式的局部补丁回归）
    for (const [f, src] of [['style.css', style], ['memory-clean.css', clean]]) {
      const ruleRe = /([^{}]+)\{([^}]*)\}/g;
      let r;
      while ((r = ruleRe.exec(src))) {
        const sel = r[1].trim().replace(/\s+/g, ' ');
        if (!/(^|[\s,>+~])\.mi(?![\w-])/.test(sel) || sel === '.mi') continue;
        assert.doesNotMatch(r[2], /grid-template-columns/, `${f} 的 ${sel} 不得局部改 .mi 列数`);
      }
    }
    const rows = miRowGenerators();
    assert.ok(rows.length >= 3, `.mi 生成点扫描结果异常（${rows.length}）`);
    for (const row of rows) assert.equal(row.children, 3, `${row.file}:${row.line} 的 .mi 行必须固定 3 个子元素（含空 .lg-ico 占位），实际 ${row.children}`);
  });

  // ======================================================================
  section('7 渲染层：退出确认条 + 显示握手（vm 里跑真实 tray.js，最小假 DOM）');
  const R7 = runTrayRenderer();
  const foot = R7.el('tp-foot');
  await test('确认条在 .tp-foot 内部，文案「退出 mem0？· 取消 · 退出」，退出用 var(--bad)，绝对定位不改底栏高度', () => {
    const m = /<footer class="tp-foot"[\s\S]*?<\/footer>/.exec(tray)[0];
    assert.match(m, /class="tp-confirm"/); assert.match(m, /退出 mem0？/); assert.match(m, />取消</); assert.match(m, /id="tp-quit-yes"[^>]*>退出</);
    const css = read('src/renderer/tray.css');
    assert.match(css, /\.tp-confirm\s*\{[^}]*position:\s*absolute;\s*inset:\s*0/);
    assert.match(css, /\.tp-foot\.confirming \.tp-confirm\s*\{[^}]*display:\s*flex/);
    assert.match(css, /\.tp-cbtn\.bad\s*\{[^}]*color:\s*var\(--bad\)/);
  });
  await test('初始未确认；点 ⏻ → .confirming（不直接退出）', () => {
    assert.equal(foot.classList.contains('confirming'), false);
    R7.el('tp-quit').click();
    assert.equal(foot.classList.contains('confirming'), true);
    assert.equal(R7.calls.quit, 0);
  });
  await test('取消 → 复位', () => {
    R7.el('tp-cancel').click();
    assert.equal(foot.classList.contains('confirming'), false);
  });
  await test('Esc：确认中只复位不收起；未确认时收起小窗', () => {
    R7.el('tp-quit').click();
    R7.key('Escape');
    assert.equal(foot.classList.contains('confirming'), false); assert.equal(R7.calls.hide, 0);
    R7.key('Escape');
    assert.equal(R7.calls.hide, 1);
  });
  await test('小窗收起（tray-reset）→ 复位', () => {
    R7.el('tp-quit').click();
    R7.cb.reset();
    assert.equal(foot.classList.contains('confirming'), false);
  });
  await test('点「退出」：按钮禁用、显示「退出中…」、调用 mem0.tray.quit()（重复点击只调一次）', () => {
    R7.el('tp-quit').click();
    R7.el('tp-quit-yes').click(); R7.el('tp-quit-yes').click();
    assert.equal(R7.calls.quit, 1);
    assert.equal(R7.el('tp-quit-yes').disabled, true); assert.equal(R7.el('tp-cancel').disabled, true);
    assert.equal(R7.el('tp-confirm-text').textContent, '退出中…');
    R7.cb.reset();
    assert.equal(R7.el('tp-quit-yes').disabled, false); assert.equal(R7.el('tp-confirm-text').textContent, '退出 mem0？');
  });
  await test('tray-prepare：等 2 帧后回 ready(token, 面板高度)，只回一次', async () => {
    R7.cb.prepare({ token: 7 });
    assert.equal(R7.calls.ready.length, 0);
    await sleep(80);
    assert.deepEqual(R7.calls.ready, [[7, 412]]);
  });
  await test('tray-prepare：rAF 不触发（隐藏窗口被节流）时 60ms 兜底回 ready', async () => {
    R7.ctx.requestAnimationFrame = () => {};
    R7.calls.ready.length = 0;
    R7.cb.prepare({ token: 8 });
    await sleep(30); assert.equal(R7.calls.ready.length, 0);
    await sleep(60); assert.deepEqual(R7.calls.ready, [[8, 412]]);
  });


  // ======================================================================
  section('8 macOS 适配（darwin 下真实 index.js + 假 Electron）');
  const plat = require(SRC('main/platform'));
  const ORIG_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');
  /** 在 vm 里跑真实 index.js，把 process.platform 改成 darwin（Windows 分支不受影响） */
  async function bootMac() {
    // process.platform 不可写、但可配置：整段 macOS 测试期间切成 darwin
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const fake = makeFakeElectron({ trayBounds: { x: 1500, y: 0, width: 22, height: 24 }, cursor: { x: 1, y: 1 }, display: { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 25, width: 1920, height: 1055 } } });
    const code = read('src/main/index.js');
    const m = new Module(SRC('main/index.js'), module);
    m.filename = SRC('main/index.js');
    m.paths = Module._nodeModulePaths(path.dirname(SRC('main/index.js')));
    const origLoad = Module._load;
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') return fake;
      if (request === './mcp') return { mcpEvents: new EventEmitter(), startMcpServer: async () => ({ url: 'http://127.0.0.1:3790/mcp?token=mac', close: async () => {} }) };
      if (request === './bridge') return { startBridge: async () => ({ url: 'ws://127.0.0.1:3791/x', status: () => ({ connected: 0, paired: 0 }), close: async () => {}, newPairCode: () => null, revokeAll: () => {} }) };
      if (parent && parent.filename === SRC('main/index.js') && request === './tray-window') {
        const tw = origLoad.apply(this, arguments);
        class TrackedPopover extends tw.TrayPopover {
          constructor(o) { super(o); fake.popover = this; }
        }
        return { ...tw, TrayPopover: TrackedPopover };
      }
      return origLoad.apply(this, arguments);
    };
    m._compile(code, SRC('main/index.js'));
    fake.readyResolve();
    for (let i = 0; i < 200 && !fake.handlers.has('trayState'); i++) await sleep(10);
    const wins = fake.BrowserWindow.all;
    fake.main = wins.find((w) => !w.opts.transparent);
    // 托盘小窗构造时不建窗口：这里 ensureWindow() 建出来供断言
    fake.popover.ensureWindow();
    fake.pop = fake.popover.win;
    fake.tray = fake.Tray.last;
    fake.closeMain = () => { fake.main.destroy(); };
    fake.shutdown = async () => {
      for (const l of fake.app.listeners('before-quit')) await l({ preventDefault() {} });
      Module._load = origLoad;
    };
    return fake;
  }
  const mac = await bootMac();
  await test('platform 纯函数：isMac / 菜单 / Dock / 托盘图标路径', () => {
    assert.equal(plat.isMac('darwin'), true); assert.equal(plat.isMac('win32'), false);
    assert.equal(plat.needsAppMenu('darwin'), true); assert.equal(plat.needsAppMenu('win32'), false);
    assert.equal(plat.shouldHideDock('darwin'), true); assert.equal(plat.shouldHideDock('win32'), false);
    assert.equal(plat.shouldShowDock('darwin'), true); assert.equal(plat.shouldShowDock('win32'), false);
    assert.equal(plat.trayIconPath({ dirname: '/a/main', rendererDir: '/a/renderer', platform: 'darwin' }), path.join('/a/main', 'assets', 'trayTemplate.png'));
    assert.equal(plat.trayIconPath({ dirname: '/a/main', rendererDir: '/a/renderer', platform: 'win32' }), path.join('/a/renderer', 'tray.png'));
    assert.equal(plat.trayIconPath({ dirname: '/a/main', rendererDir: '/a/renderer', platform: 'linux' }), path.join('/a/renderer', 'tray.png'));
  });
  await test('托盘：macOS 用 trayTemplate.png 且 setTemplateImage(true)', () => {
    assert.ok(mac.log.iconPath.endsWith(path.join('assets', 'trayTemplate.png')), mac.log.iconPath);
    assert.equal(mac.log.templateImage, true);
    assert.equal(mac.tray.img.getSize().width, 16, '模板图 16x16 原样使用，不 resize');
  });
  await test('应用菜单：macOS 有中文菜单（mem0/编辑/窗口，退出 ⌘Q、关闭窗口 ⌘W）', () => {
    assert.ok(mac.log.appMenu, '应设置应用菜单');
    const [mem, edit, winMenu] = mac.log.appMenu.items;
    assert.equal(mem.label, 'mem0');
    assert.deepEqual(mem.submenu.map((i) => i.label || i.type), ['关于 mem0', 'separator', '隐藏 mem0', '隐藏其他', '全部显示', 'separator', '退出 mem0']);
    assert.equal(mem.submenu.pop().accelerator, 'CmdOrCtrl+Q');
    assert.deepEqual(edit.submenu.map((i) => i.label || i.type), ['撤销', '重做', 'separator', '剪切', '复制', '粘贴', '全选']);
    assert.deepEqual(winMenu.submenu.map((i) => i.label), ['最小化', '关闭窗口']);
    assert.equal(winMenu.submenu[1].accelerator, 'CmdOrCtrl+W');
  });
  await test('托盘小窗：macOS setVisibleOnAllWorkspaces(true, {visibleOnFullScreen:true})，菜单栏在顶部向下弹出', async () => {
    assert.deepEqual(mac.pop.visibleOnAllWorkspaces, { v: true, o: { visibleOnFullScreen: true } });
    // 触发一次显示：面板应弹在菜单栏下方（y = 工作区顶边）
    mac.tray.emit('click');
    await sleep(5);
    assert.equal(mac.pop.isVisible(), true);
    assert.equal(mac.pop.bounds.y, 25);
    mac.pop.emit('blur');
  });
  await test('Dock：关闭主窗口后 hide，托盘再次打开主窗口时 show', async () => {
    assert.equal(mac.app.dock.visible, true);
    mac.closeMain();
    assert.equal(mac.app.dock.visible, false);
    mac.tray.emit('right-click');
    const menu = mac.log.popUp[0];
    menu.items.find((i) => i.label === '打开 mem0').click();
    assert.equal(mac.app.dock.visible, true);
  });
  await test('shouldConfirmQuit：仅 macOS 用户主动退出需要确认；系统关机/注销不弹', () => {
    assert.equal(plat.shouldConfirmQuit({ platform: 'darwin' }), true);
    assert.equal(plat.shouldConfirmQuit({ platform: 'darwin', shutdown: true }), false);
    assert.equal(plat.shouldConfirmQuit({ platform: 'win32' }), false);
    assert.equal(plat.shouldConfirmQuit({ platform: 'linux' }), false);
  });
  await test('⌘Q（before-quit）：弹「退出后将停止后台备份和 MCP 服务，确定退出？」；取消则不退', async () => {
    const boxes = [];
    mac.dialog.showMessageBox = async (a, b) => { boxes.push(b || a); return { response: 1 }; };
    const q = mac.log.quit;
    for (const l of mac.app.listeners('before-quit')) await l({ preventDefault() {} });
    assert.equal(boxes.length, 1);
    assert.equal(boxes[0].message, '退出后将停止后台备份和 MCP 服务，确定退出？');
    assert.deepEqual(boxes[0].buttons, ['退出', '取消']);
    assert.equal(mac.log.quit, q, '取消后不退出');
  });
  await test('⌘Q 确认「退出」：真正退出', async () => {
    mac.dialog.showMessageBox = async () => ({ response: 0 });
    const q = mac.log.quit;
    for (const l of mac.app.listeners('before-quit')) await l({ preventDefault() {} });
    assert.equal(mac.log.quit, q + 1);
  });
  await test('系统关机（powerMonitor shutdown）：before-quit 不弹窗阻挡', async () => {
    const app3 = await bootMac();
    let boxes = 0;
    app3.dialog.showMessageBox = async () => { boxes++; return { response: 1 }; };
    app3.powerMonitor.emit('shutdown');
    for (const l of app3.app.listeners('before-quit')) await l({ preventDefault() {} });
    assert.equal(boxes, 0);
    await app3.shutdown();
  });
  // 恢复真实 platform，再验证 Windows/Linux 行为未变
  Object.defineProperty(process, 'platform', ORIG_PLATFORM);
  await test('Windows 下仍无应用菜单、托盘仍用彩色 tray.png、不设模板图', async () => {
    const app4 = await bootApp({ mcpMock: { mcpEvents: new EventEmitter(), startMcpServer: async () => ({ url: 'http://127.0.0.1:3790/mcp?token=w', close: async () => {} }) }, trayBounds: { x: 1700, y: 1048, width: 24, height: 24 }, cursor: { x: 1, y: 1 }, display: DISPLAY });
    assert.equal(app4.log.appMenu, undefined);
    assert.ok(app4.log.iconPath.endsWith(path.join('renderer', 'tray.png')), app4.log.iconPath);
    assert.equal(app4.log.templateImage, undefined);
    await app4.shutdown();
  });
  await mac.shutdown();

  // ======================================================================
  section('8b 双平台模拟：win32 / darwin 都跑真实 index.js（AC1.1 / AC1.2 / AC6.2）');
  /**
   * 只在本轮编译 / 启动期间把 process.platform 与 process.argv 切成目标平台，
   * 用假 Electron 跑真实 src/main/index.js；返回假 Electron + 服务调用计数。
   */
  async function bootAs(platformName, argv) {
    const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const prevArgv = process.argv;
    Object.defineProperty(process, 'platform', { value: platformName, configurable: true });
    process.argv = argv;
    const started = { mcp: 0, bridge: 0 };
    const fake = makeFakeElectron({ trayBounds: { x: 1700, y: 1048, width: 24, height: 24 }, cursor: { x: 1, y: 1 }, display: DISPLAY });
    const code = read('src/main/index.js');
    const m = new Module(SRC('main/index.js'), module);
    m.filename = SRC('main/index.js');
    m.paths = Module._nodeModulePaths(path.dirname(SRC('main/index.js')));
    const origLoad = Module._load;
    Module._load = function (request, parent) {
      if (request === 'electron') return fake;
      if (request === './mcp') return { mcpEvents: new EventEmitter(), startMcpServer: async () => { started.mcp++; return { url: 'http://127.0.0.1:3790/mcp?token=t8', close: async () => {} }; } };
      if (request === './bridge') return { startBridge: async () => { started.bridge++; return { url: 'ws://127.0.0.1:3791/browser/v1', status: () => ({ connected: 0, paired: 0 }), close: async () => {}, newPairCode: () => null, revokeAll: () => {} }; } };
      if (parent && parent.filename === SRC('main/index.js') && request === './tray-window') {
        const tw = origLoad.apply(this, arguments);
        class TrackedPopover extends tw.TrayPopover { constructor(o) { super(o); fake.popover = this; } }
        return { ...tw, TrayPopover: TrackedPopover };
      }
      return origLoad.apply(this, arguments);
    };
    try {
      m._compile(code, SRC('main/index.js'));
      fake.readyResolve();
      await waitFor(() => fake.handlers.has('trayState'), 2000);
      await sleep(40);
    } finally {
      Module._load = origLoad;
      process.argv = prevArgv;
      Object.defineProperty(process, 'platform', prevPlatform);
    }
    fake.started = started;
    fake.tray = fake.Tray.last;
    fake.mainWins = () => fake.BrowserWindow.all.filter((w) => !w.opts.transparent);
    fake.invoke = (ch, ...args) => fake.handlers.get(ch)({ senderFrame: { url: 'file:///app/index.html' } }, ...args);
    fake.shutdown = async () => { for (const l of fake.app.listeners('before-quit')) await l({ preventDefault() {} }); };
    return fake;
  }

  const win32 = await bootAs('win32', ['C:\\Apps\\mem0.exe']);
  await test('win32 模拟：托盘用彩色 tray.png、无应用菜单、不动 Dock', () => {
    assert.equal(win32.mainWins().length, 1, '普通启动建一个主窗口');
    assert.ok(win32.log.iconPath.endsWith(path.join('renderer', 'tray.png')), win32.log.iconPath);
    assert.equal(win32.log.templateImage, undefined, 'Windows 不设模板图');
    assert.equal(win32.log.appMenu, undefined, 'Windows 不装应用菜单');
    assert.equal(win32.app.dock.visible, true, '非 macOS 不隐藏 Dock');
  });
  await test('win32 模拟：state.autoLaunch 默认关闭，且读 / 写登录项参数完全同构', () => {
    assert.deepEqual(win32.invoke('state').autoLaunch, { supported: true, enabled: false });
    assert.deepEqual(win32.invoke('getAutoLaunch'), { supported: true, enabled: false }, '默认关闭');
    assert.ok(win32.log.loginGet.length > 0, '读取走真实 getLoginItemSettings');
    const iso = { path: process.execPath, args: ['--hidden'] };
    for (const p of win32.log.loginGet) assert.deepEqual(p, iso, '读登录项必须带 args（否则查询恒为 false）');
    assert.equal(win32.app.isPackaged, true, '打包态才允许写注册表');
  });
  await test('win32 模拟：IPC 开启 → 写注册表并回读校验，state 同步；关闭同样回读', () => {
    const r = win32.invoke('setAutoLaunch', true);
    assert.deepEqual(r, { supported: true, enabled: true, ok: true, reason: '' });
    assert.deepEqual(win32.log.loginSet[0], { openAtLogin: true, path: process.execPath, args: ['--hidden'] });
    const iso = { path: process.execPath, args: ['--hidden'] };
    for (const p of win32.log.loginGet) assert.deepEqual(p, iso, '写后回读参数与写入同构');
    assert.deepEqual(win32.invoke('state').autoLaunch, { supported: true, enabled: true });
    assert.deepEqual(win32.invoke('setAutoLaunch', false), { supported: true, enabled: false, ok: true, reason: '' });
    assert.deepEqual(win32.log.loginSet[1], { openAtLogin: false, path: process.execPath, args: ['--hidden'] });
    assert.deepEqual(win32.invoke('state').autoLaunch, { supported: true, enabled: false });
  });
  await test('win32 模拟：second-instance / activate 都前置主窗口（--hidden 除外，见下条）', async () => {
    const w = win32.mainWins()[0];
    w.hide();
    win32.app.emit('second-instance', {}, ['C:\\Apps\\mem0.exe']);
    await sleep(5);
    assert.equal(w.visible, true, '普通二次启动前置主窗口');
    w.hide();
    win32.app.emit('activate');
    await sleep(5);
    assert.equal(w.visible, true, 'activate（点任务栏）也前置主窗口');
    assert.equal(win32.mainWins().length, 1, '不重复建窗');
  });
  await test('--hidden 启动（win32）：零窗口，托盘与本地 MCP / 插件桥照常启动', async () => {
    const hidden = await bootAs('win32', ['C:\\Apps\\mem0.exe', '--hidden']);
    assert.equal(hidden.mainWins().length, 0, '--hidden 不建任何主窗口（零渲染进程）');
    assert.ok(hidden.tray, '托盘常驻');
    assert.ok(hidden.handlers.has('trayState'), '无窗口也照常注册 IPC');
    await waitFor(() => hidden.started.mcp === 1 && hidden.started.bridge === 1, 2000);
    // 开机后用户又手动启动一次（不带 --hidden）：不得因为第二次是 --hidden 就静默，反之亦然
    hidden.app.emit('second-instance', {}, ['C:\\Apps\\mem0.exe', '--hidden']);
    await sleep(20);
    assert.equal(hidden.mainWins().length, 0, '带 --hidden 的 second-instance 静默返回');
    hidden.app.emit('second-instance', {}, ['C:\\Apps\\mem0.exe']);
    await sleep(20);
    assert.equal(hidden.mainWins().length, 1, '普通 second-instance 仍前置主窗口');
    await hidden.shutdown();
  });
  const darwin = await bootAs('darwin', ['/Applications/mem0.app/Contents/MacOS/mem0']);
  await test('darwin 模拟：自启动恒为不支持，且从不读写系统登录项', () => {
    assert.deepEqual(darwin.invoke('getAutoLaunch'), { supported: false, enabled: false });
    assert.deepEqual(darwin.invoke('state').autoLaunch, { supported: false, enabled: false });
    assert.deepEqual(darwin.invoke('setAutoLaunch', true), { supported: false, enabled: false, ok: false, reason: '仅在 Windows 安装版中生效' });
    assert.equal(darwin.log.loginGet.length, 0, 'darwin 绝不读登录项');
    assert.equal(darwin.log.loginSet.length, 0, 'darwin 绝不写登录项');
  });
  await test('darwin 模拟：模板托盘图标 + 应用菜单（与 win32 分支互不干扰）', () => {
    assert.ok(darwin.log.iconPath.endsWith(path.join('assets', 'trayTemplate.png')), darwin.log.iconPath);
    assert.equal(darwin.log.templateImage, true);
    assert.ok(darwin.log.appMenu, 'macOS 装应用菜单');
  });
  await darwin.shutdown();
  await win32.shutdown();

  // ======================================================================
  section('9 会话详情分页 / 复制时才取全文 / 删除时清理大纲（vm 里跑真实 app.js）');
  const A = runAppRenderer();
  const detailActions = () => A.byClass(A.el('detail'), 'detail-actions')[0];
  const detailCopyBtn = () => A.byClass(detailActions(), 'head-copy-btn')[0];
  const convOf = (n, prefix = 'm') => ({
    id: 'conv-1', source: 'claude-code', title: '长会话', message_count: n, updated_at: 1_700_000_000_000,
    messages: Array.from({ length: Math.min(n, 200) }, (_, i) => ({ seq: n - Math.min(n, 200) + i, role: i % 2 ? 'assistant' : 'user', content: `${prefix}${n - Math.min(n, 200) + i}`, created_at: 1_700_000_000_000 + i })),
  });
  // read 返回最近 200 条（记录参数）；fromSeq/limit 按区间返回
  A.ctx.mem0.read = async (id, opts) => {
    A.calls.read.push([id, opts]);
    if (opts && opts.tail) return convOf(450);
    const all = Array.from({ length: 450 }, (_, i) => ({ seq: i, role: i % 2 ? 'assistant' : 'user', content: `m${i}` }));
    return { ...convOf(450), messages: all.slice(opts.fromSeq, opts.fromSeq + opts.limit) };
  };
  await A.setState({
    stats: { total: 1, messages: 450, today: 1, todayMessages: 1, bySource: { 'claude-code': 1 }, messagesBySource: { 'claude-code': 450 }, todayBySource: {} },
    localSources: [{ id: 'claude-code', label: 'Claude Code', found: true, enabled: true }],
    webSources: [], bridge: { connected: false, paired: false }, services: { mcp: { ok: true, starting: false, url: 'http://x' }, bridge: { ok: true, starting: false, url: 'ws://x' } },
    clients: [], mcpCallsToday: 0, dataDir: '/tmp', version: '0.5.3', manualConfig: '{}',
  });

  await test('分页参数：prevPageRange 取前 200 条，到顶返回 null', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(A.ev('prevPageRange(250)'))), { fromSeq: 50, limit: 200 });
    assert.deepEqual(JSON.parse(JSON.stringify(A.ev('prevPageRange(200)'))), { fromSeq: 0, limit: 200 });
    assert.deepEqual(JSON.parse(JSON.stringify(A.ev('prevPageRange(50)'))), { fromSeq: 0, limit: 50 });
    assert.equal(A.ev('prevPageRange(0)'), null);
  });
  await test('打开详情：只取最近 200 条（tail:200），不在打开时取全文', async () => {
    A.calls.read.length = 0; A.calls.copy.length = 0;
    await A.ctx.openConversation('conv-1', []);
    assert.deepEqual(A.plain(A.calls.read), [['conv-1', { tail: 200 }]]);
    assert.equal(A.calls.copy.length, 0, '打开详情不复制、不拼全文');
    const msgs = A.byClass(A.el('detail'), 'msg');
    assert.equal(msgs.length, 200);
  });
  await test('复制全文：点击时才分页读完再拼接（从 seq 0 起，每页 200）', async () => {
    A.calls.read.length = 0; A.calls.copy.length = 0;
    const btn = detailCopyBtn();
    await btn.click();
    const full = A.calls.read.filter(([, o]) => o && o.limit && !o.tail);
    assert.deepEqual(A.plain(full.map(([, o]) => [o.fromSeq, o.limit])), [[0, 200], [200, 200], [400, 200]]);
    assert.equal(A.calls.copy.length, 1);
    assert.equal(A.calls.copy[0], Array.from({ length: 450 }, (_, i) => `## ${i % 2 ? 'AI' : '我'}\n\nm${i}`).join('\n\n'));
  });
  await test('复制全文：与打开详情时取的消息无关，每次都重新按页读取', async () => {
    A.calls.read.length = 0;
    const btn = detailCopyBtn();
    await btn.click();
    assert.equal(A.calls.read.filter(([, o]) => o && o.limit && !o.tail).length, 3);
  });
  await test('删除当前会话：替换详情 DOM 之前调用 outlineCleanup()（并取消待执行的 rAF）', async () => {
    await A.ctx.openConversation('conv-1', []);
    assert.ok(A.ev('outlineCleanup'), '打开长会话后有大纲');
    // 包一层：记录 cleanup 被调用时详情里是否还有旧消息（有 = 在替换 DOM 之前调用）
    let msgsWhenCleaned = -1;
    A.ev(`__msgsWhenCleaned = -1; outlineCleanup = (() => { const orig = outlineCleanup; return () => { __msgsWhenCleaned = document.querySelector('#detail').children.filter((n) => n.classList.contains('scroller')).length; orig(); }; })()`);
    const cancelledBefore = A.calls.cancelled.length;
    const scroller = A.el('detail').children.find((n) => n._cls && n._cls.has('scroller'));
    const actions = A.byClass(scroller, 'detail-actions')[0];
    const trashBtn = actions.children[actions.children.length - 1];
    await trashBtn.click();
    assert.equal(A.calls.remove.pop(), 'conv-1');
    assert.equal(A.ev('outlineCleanup'), null, '删除后大纲已解绑');
    assert.equal(A.ev('__msgsWhenCleaned'), 1, 'cleanup 在替换详情 DOM 之前被调用');
    assert.ok(A.calls.cancelled.length > cancelledBefore, '同时取消了挂起的 requestAnimationFrame');
    assert.equal(A.byClass(A.el('detail'), 'msg').length, 0);
    assert.match(A.text(A.el('detail')), /已删除/);
  });
  await test('outlineCleanup 取消挂起的一帧（防删除后回调碰旧 DOM）', async () => {
    await A.ctx.openConversation('conv-1', []);
    A.calls.cancelled.length = 0;
    A.ev('outlineCleanup()');
    assert.equal(A.calls.cancelled.length, 1);
    A.ev('outlineCleanup = null');
  });
  await test('打开长会话停在最新处（往上滚才有得加载）；短会话仍从顶部开始', async () => {
    await A.ctx.openConversation('conv-1', []);
    const sc = A.el('detail').children.find((n) => n._cls && n._cls.has('scroller'));
    assert.ok(sc.scrollTop > 0, '长会话停在底部');
    A.ctx.mem0.read = async (id, opts) => { A.calls.read.push([id, opts]); return convOf(12); };
    await A.ctx.openConversation('conv-1', []);
    const sc2 = A.el('detail').children.find((n) => n._cls && n._cls.has('scroller'));
    assert.equal(sc2.scrollTop, 0, '短会话从顶部开始');
  });
  await test('滚到顶部附近：补上一页并插入到顶部，滚动位置保持不跳', async () => {
    A.ctx.mem0.read = async (id, opts) => {
      A.calls.read.push([id, opts]);
      if (opts.tail) return convOf(450);
      const all = Array.from({ length: 450 }, (_, i) => ({ seq: i, role: i % 2 ? 'assistant' : 'user', content: `m${i}` }));
      return { ...convOf(450), messages: all.slice(opts.fromSeq, opts.fromSeq + opts.limit) };
    };
    await A.ctx.openConversation('conv-1', []);
    const sc = A.el('detail').children.find((n) => n._cls && n._cls.has('scroller'));
    assert.equal(A.byClass(A.el('detail'), 'msg').length, 200);
    A.calls.read.length = 0;
    const before = sc.scrollHeight;
    sc.scrollTop = 10;
    await sc.dispatch('scroll');
    await new Promise((r) => setTimeout(r, 0)); // 等 loadOlder 的 await 完成
    assert.deepEqual(A.plain(A.calls.read.map(([, o]) => [o.fromSeq, o.limit])), [[50, 200]]);
    const msgs = A.byClass(A.el('detail'), 'msg');
    assert.equal(msgs.length, 400, '上一页插到前面');
    assert.equal(msgs[0].title || '', '', '首条为 assistant（无 title）');
    const text = msgs.map(A.text);
    assert.match(text[0], /m50/);
    assert.match(text[199], /m249/);
    assert.match(text[200], /m250/);
    assert.ok(sc.scrollTop > 10, '补进顶部高度后视觉位置不变');
    assert.equal(sc.scrollTop - 10, sc.scrollHeight - before);
    // 大纲按新加载的消息重建：刻度/条目与提问数一致（首屏 100 条提问 + 上一页 100 条）
    const outline = A.byClass(A.el('detail'), 'question-outline');
    assert.equal(outline.length, 1);
    assert.equal(A.byClass(outline[0], 'tick').length, 200);
    assert.equal(A.byClass(outline[0], 'qo-row').length, 200);
    assert.match(A.text(A.byClass(outline[0], 'qo-row')[0]), /m50/);
  });
  await test('从搜索打开：命中在更早页里时继续往前取并定位到命中', async () => {
    A.calls.read.length = 0;
    await A.ctx.openConversation('conv-1', ['m60']);
    await new Promise((r) => setTimeout(r, 0)); // 等回溯取页的 Promise 完成
    // 首屏最近 200 条（seq 250-449）不含 m60，需继续补页
    const pagesRead = A.calls.read.filter(([, o]) => o && o.limit && !o.tail).map(([, o]) => o.fromSeq);
    assert.deepEqual(A.plain(pagesRead), [50]);
    const hit = A.byClass(A.el('detail'), 'hit');
    assert.equal(hit.length, 1);
    assert.match(A.text(hit[0]), /m60/);
  });
  await test('少于 200 条：行为不变（全部消息都在 DOM 里，不追加分页读取）', async () => {
    A.ctx.mem0.read = async (id, opts) => { A.calls.read.push([id, opts]); return convOf(12); };
    A.calls.read.length = 0;
    await A.ctx.openConversation('conv-1', []);
    assert.deepEqual(A.plain(A.calls.read), [['conv-1', { tail: 200 }]]);
    assert.equal(A.byClass(A.el('detail'), 'msg').length, 12);
  });

  // ======================================================================
  section('10 连接页「一键连接」说明浮层（vm 里跑真实 app.js）');
  const mcpState = (url) => ({
    stats: { total: 0, messages: 0, today: 0, todayMessages: 0, bySource: {}, messagesBySource: {}, todayBySource: {} },
    localSources: [], webSources: [], bridge: { connected: false, paired: false },
    services: { mcp: { ok: true, starting: false, url }, bridge: { ok: true, starting: false, url: 'ws://x' } },
    clients: [], mcpCallsToday: 0, dataDir: '/tmp', version: '0.5.4', manualConfig: '{}',
  });
  // 直接写 vm 里的模块级 state（renderConnect 读的是它）
  const setMcpState = (url) => A.ev(`state = ${JSON.stringify(mcpState(url))}`);
  await test('说明浮层里的命令用与「复制地址」相同的带 token 地址', async () => {
    setMcpState('http://127.0.0.1:3790/mcp?token=abc');
    A.ev('renderConnect()');
    const url = 'http://127.0.0.1:3790/mcp?token=abc';
    // 悬停文案（浮层里的命令行）含地址，且与「复制」用的值一致
    assert.ok(A.el('mcp-help-cmd').textContent.includes(url), '浮层文案含地址');
    assert.equal(A.el('mcp-help-cmd').textContent, `npx -y mcp-remote ${url}`);
    assert.equal(A.el('mcp-url').textContent, url);
    // 复制按钮复制的也是同一个值
    await A.el('btn-copy-mcp-url').click();
    assert.equal(A.calls.copy.pop(), url);
  });
  await test('token 变化后说明里的地址同步更新（每次渲染都重算）', async () => {
    setMcpState('http://127.0.0.1:3790/mcp?token=xyz789');
    A.ev('renderConnect()');
    assert.equal(A.el('mcp-help-cmd').textContent, 'npx -y mcp-remote http://127.0.0.1:3790/mcp?token=xyz789');
    setMcpState('');
    A.ev('renderConnect()');
    assert.equal(A.el('mcp-help-cmd').textContent, 'npx -y mcp-remote', '地址未就绪时不拼出半截地址');
  });
  await test('fitPopover：默认在锚点下方，右边/下边越界时夹回窗口内', () => {
    const near = (v, want) => assert.ok(Math.abs(v - want) < 0.01, `${v} ≈ ${want}`);
    // 正常：紧贴锚点下方 8px
    let p = A.plain(A.ev('fitPopover({ left: 100, top: 200, bottom: 216 }, { width: 320, height: 180 }, { width: 1100, height: 720 })'));
    near(p.left, 100); near(p.top, 224);
    // 靠近右边：不超出右边界
    p = A.plain(A.ev('fitPopover({ left: 900, top: 200, bottom: 216 }, { width: 320, height: 180 }, { width: 1100, height: 720 })'));
    assert.ok(p.left + 320 <= 1100 - 12, `右边不越界：${p.left + 320}`);
    assert.ok(p.left >= 12, '左边不越界');
    // 靠近底部：翻到锚点上方，且上下都不越界
    p = A.plain(A.ev('fitPopover({ left: 100, top: 620, bottom: 636 }, { width: 320, height: 180 }, { width: 1100, height: 720 })'));
    assert.ok(p.top >= 12, `上边不越界：${p.top}`);
    assert.ok(p.top + 180 <= 720 - 12, `下边不越界：${p.top + 180}`);
    assert.ok(p.top + 180 <= 620, '翻到锚点上方');
  });
  await test('窗口很矮时浮层仍完整落在窗口内（不越界）', () => {
    const p = A.plain(A.ev('fitPopover({ left: 20, top: 500, bottom: 516 }, { width: 320, height: 400 }, { width: 820, height: 520 })'));
    assert.ok(p.left >= 12 && p.left + 320 <= 820 - 12, '水平在窗口内');
    assert.ok(p.top >= 12 && p.top + 400 <= 520 - 12, '垂直在窗口内');
  });
  await test('显示浮层时把夹好边界的定位写进 style（left/top 都是 px）', async () => {
    setMcpState('http://127.0.0.1:3790/mcp?token=abc');
    A.ev('renderConnect()');
    await A.el('mcp-help-head').dispatch('mouseenter', {});
    const pop = A.el('mcp-help-pop');
    assert.match(String(pop.style.left), /^-?\d+(\.\d+)?px$/);
    assert.match(String(pop.style.top), /^-?\d+(\.\d+)?px$/);
  });
  await test('悬停/键盘聚焦显示浮层，移开后延迟收起（给鼠标移到浮层留时间）', async () => {
    const head = A.el('mcp-help-head');
    A.ev('showMcpHelp(false)');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(head.classList.contains('show'), false, '初始不显示');
    await head.dispatch('mouseenter', {});
    assert.equal(head.classList.contains('show'), true, '悬停显示');
    await head.dispatch('mouseleave', {});
    assert.equal(head.classList.contains('show'), true, '立即不移除，留出移入浮层的过渡');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(head.classList.contains('show'), false, '延迟后收起');
    await head.dispatch('focusin', {});
    assert.equal(head.classList.contains('show'), true, '键盘聚焦显示');
    await head.dispatch('focusout', { relatedTarget: null });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(head.classList.contains('show'), false);
  });

  // ======================================================================
  section('10b v4 摘要卡 / 复制全文（vm 里真实 app.js + memory.js）');
  const v4conv = (extra) => ({
    id: 'conv-v4', source: 'claude-code', title: '带摘要的会话', message_count: 3, updated_at: 1_700_000_000_000,
    messages: [
      { seq: 0, role: 'user', content: 'u0' },
      { seq: 1, role: 'assistant', content: 'a1' },
      { seq: 2, role: 'user', content: 'u2' },
    ], ...extra,
  });
  const v4read = (conv) => async (id, opts) => {
    if (opts && opts.tail) return { ...conv, messages: conv.messages.slice(-opts.tail) };
    const from = opts.fromSeq || 0;
    return { ...conv, messages: conv.messages.slice(from, from + (opts.limit || conv.messages.length)) };
  };
  await test('无 summary / decisions / next_step 的会话不渲染 .sum-card 空框', async () => {
    const conv = v4conv({});
    A.ctx.mem0.read = v4read(conv);
    await A.ctx.openConversation(conv.id, []);
    assert.equal(A.byClass(A.el('detail'), 'sum-card').length, 0);
  });
  await test('有 summary 的会话渲染 .sum-card 并显示摘要', async () => {
    const conv = v4conv({ summary: '这次把导出流程修好了', decisions_json: '[]', next_step: '' });
    A.ctx.mem0.read = v4read(conv);
    await A.ctx.openConversation(conv.id, []);
    const cards = A.byClass(A.el('detail'), 'sum-card');
    assert.equal(cards.length, 1);
    assert.match(A.text(cards[0]), /这次把导出流程修好了/);
  });
  await test('无摘要会话「复制全文」输出仍是纯 ## 我 / ## AI', async () => {
    const conv = v4conv({});
    A.ctx.mem0.read = v4read(conv);
    await A.ctx.openConversation(conv.id, []);
    A.calls.copy.length = 0;
    const btn = detailCopyBtn();
    await btn.click();
    assert.equal(A.calls.copy[0], '## 我\n\nu0\n\n## AI\n\na1\n\n## 我\n\nu2');
  });
  await test('有摘要时「复制全文」顶部为 # 标题 / > 摘要：… 前缀', async () => {
    const conv = v4conv({ summary: '这是摘要' });
    A.ctx.mem0.read = v4read(conv);
    await A.ctx.openConversation(conv.id, []);
    A.calls.copy.length = 0;
    const btn = detailCopyBtn();
    await btn.click();
    assert.equal(A.calls.copy[0], '# 带摘要的会话\n\n> 摘要：这是摘要\n\n## 我\n\nu0\n\n## AI\n\na1\n\n## 我\n\nu2');
  });

  // ======================================================================
  section('10c v4 前端回归：裸文本扫描 / 详情操作区 / 关联会话折叠 / 设置页旧会话');
  const MEM_GROUPS = ['个人与职业背景', '协作与沟通准则', '环境与工作流', '踩坑与经验库']
    .map((id) => ({ id, icon: 'bulb', copyLabel: '复制本页' }));
  const baseState = (over = {}) => ({
    stats: { total: 3, messages: 30, today: 1, todayMessages: 2, bySource: { 'claude-code': 3 }, messagesBySource: { 'claude-code': 30 }, todayBySource: {} },
    localSources: [{ id: 'claude-code', label: 'Claude Code', found: true, enabled: true }],
    webSources: [], bridge: { connected: false, paired: false },
    services: { mcp: { ok: true, starting: false, url: 'http://127.0.0.1:3790/mcp?token=t' }, bridge: { ok: true, starting: false, url: 'ws://x' } },
    clients: [], mcpCallsToday: 0, dataDir: '/tmp', version: '0.6.0', manualConfig: '{}',
    memories: [], projects: [], memoryGroups: MEM_GROUPS,
    ai: { enabled: true, provider: 'deepseek', baseUrl: '', model: '', apiMode: 'chat_completions', reasoningEffort: '', hasKey: false, keyHint: '', statusText: '已就绪', statusOk: true, unorganizedCount: 0, organizing: false },
    ...over,
  });
  const setFullState = (over = {}) => A.ev(`state = ${JSON.stringify(baseState(over))}`);
  const projectOf = (extra = {}) => ({
    id: 'p1', name: '推进事项甲', state: '推进中', archived: false, workspace: '/w/p1',
    progress: '进行中', decisions: ['结论一'], rejected: [], nextStep: '下一步',
    createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, ...extra,
  });
  const BAD_TEXT = new Set(['null', 'undefined', 'false', 'NaN']);
  const badTextNodes = (root = A.ctx.document.body) => A.all(root)
    .filter((n) => n.tag === '#text' && BAD_TEXT.has(String(n.textContent).trim()))
    .map((n) => String(n.textContent).trim());
  const assertNoBadText = (label) => {
    const bad = badTextNodes();
    assert.deepEqual(bad, [], `${label}：document.body 下出现裸文本节点 ${JSON.stringify(bad)}`);
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  await test('扫描工具灵敏度：直接 append(null) 产生的裸 "null" 文本节点能被抓到（假 DOM 原生语义）', () => {
    A.ev('window.__nullProbe = document.createElement("span"); window.__nullProbe.append(null); document.body.append(window.__nullProbe);');
    assert.deepEqual(badTextNodes(), ['null'], '假 DOM 应把 null 变成 "null" 文本节点并被扫描抓到');
    A.ev('window.__nullProbe.remove()');
    assert.deepEqual(badTextNodes(), []);
  });

  await test('首页渲染后 document.body 下无裸 null/undefined/false/NaN 文本节点', async () => {
    setFullState();
    A.ctx.mem0.list = async () => [{ id: 'c1', source: 'claude-code', title: '一条会话', message_count: 4, updated_at: 1_700_000_000_000 }];
    await A.ctx.renderHome();
    assertNoBadText('首页');
  });

  await test('记录页详情（无摘要）：无 .float、复制按钮为 .head-copy-btn「复制全文」、meta 内有胶囊、无锁/备注', async () => {
    const conv = v4conv({});
    A.ctx.mem0.read = v4read(conv);
    await A.ctx.openConversation(conv.id, []);
    const detail = A.el('detail');
    assert.equal(A.byClass(detail, 'float').length, 0, '旧的底部悬浮 .float 复制按钮应已删除');
    const actions = detailActions();
    assert.equal(actions.children[0], detailCopyBtn(), '.detail-actions 第一个按钮应是复制按钮');
    assert.ok(detailCopyBtn()._cls.has('head-copy-btn'));
    assert.equal(A.text(detailCopyBtn()).trim(), '复制全文');
    const meta = A.byClass(detail, 'meta')[0];
    assert.ok(meta, '详情应有 .meta 行');
    assert.ok(A.byClass(meta, 'meta-chip').length >= 1, '事项胶囊 .meta-chip 应在 .meta 行内');
    const dt = A.text(detail);
    assert.ok(!dt.includes('锁'), '详情区不应出现「锁」字');
    assert.ok(!dt.includes('备注'), '详情区不应出现「备注」字样');
    assert.equal(A.byClass(detail, 'lock-pill').length, 0);
    assert.ok(!dt.includes('已手动锁定'));
    assert.equal(A.byClass(detail, 'sum-card').length, 0, '无摘要不渲染 .sum-card');
    assertNoBadText('记录页详情（无摘要）');
  });

  await test('记录页详情（有摘要）：.sum-card 标题为「会话摘要」，复制按钮为「复制摘要与全文」', async () => {
    const conv = v4conv({ summary: '这次把导出流程修好了' });
    A.ctx.mem0.read = v4read(conv);
    await A.ctx.openConversation(conv.id, []);
    const detail = A.el('detail');
    assert.equal(A.byClass(detail, 'float').length, 0);
    assert.equal(A.text(detailCopyBtn()).trim(), '复制摘要与全文');
    const cards = A.byClass(detail, 'sum-card');
    assert.equal(cards.length, 1);
    const titles = A.byClass(cards[0], 'sum-hd-title');
    assert.equal(titles.length, 1);
    assert.equal(A.text(titles[0]).trim(), '会话摘要');
    assert.ok(A.text(detail).includes('这次把导出流程修好了'));
    assertNoBadText('记录页详情（有摘要）');
  });

  await test('记录页详情（编辑态）：点编辑图标进入表单，仍无裸文本/锁/备注', async () => {
    const conv = v4conv({ summary: '这是摘要' });
    A.ctx.mem0.read = v4read(conv);
    await A.ctx.openConversation(conv.id, []);
    const editBtn = detailActions().children.find((b) => b._cls && b._cls.has('icon-btn') && /标题/.test(String(b.attrs.title || b.title)));
    assert.ok(editBtn, '详情操作区应有编辑标题 / 摘要的图标按钮');
    await editBtn.click();
    await tick();
    const detail = A.el('detail');
    const titles = A.byClass(detail, 'sum-hd-title');
    assert.equal(titles.length, 1);
    assert.equal(A.text(titles[0]).trim(), '编辑会话标题与摘要');
    const dt = A.text(detail);
    assert.ok(!dt.includes('锁') && !dt.includes('备注'));
    assertNoBadText('记录页详情（编辑态）');
  });

  await test('记忆页分组视图：渲染卡片后无裸文本节点', async () => {
    setFullState({
      memories: [
        { id: 'm1', group: '个人与职业背景', title: '背景一', body: '正文一', tags: [], sourceIds: [], originLabel: '手动录入', superseded: '', updatedAt: 1_700_000_000_000 },
        { id: 'm2', group: '个人与职业背景', title: '背景二', body: '正文二', tags: ['标签'], sourceIds: ['conv-1'], originLabel: '手动录入', superseded: '', updatedAt: 1_700_000_001_000 },
      ],
    });
    A.ev('window.mem0Ext.openMemory({ type: "group", id: "个人与职业背景" })');
    assert.ok(A.byClass(A.el('mem-track'), 'topic-card').length >= 2, '分组视图应渲染卡片');
    assertNoBadText('记忆页分组视图');
  });

  await test('记忆页删除后撤销：恢复参数带 superseded / sortOrder / createdAt', async () => {
    const card = {
      id: 'm-del', group: '个人与职业背景', title: '待删卡片', body: '正文v2', tags: ['标签'], sourceIds: ['conv-9'],
      originLabel: '手动录入', superseded: '旧版v1', sortOrder: 7, createdAt: 1_700_000_000_123, updatedAt: 1_700_000_001_000,
    };
    setFullState({ memories: [card] });
    A.ctx.mem0.deleteMemory = async (id) => {
      assert.equal(id, 'm-del');
      return { ...card, memory: { ...card }, state: baseState({ memories: [] }) };
    };
    let restored = null;
    A.ctx.mem0.saveMemory = async (payload) => {
      restored = payload;
      return { ...payload, state: baseState({ memories: [card] }) };
    };
    A.ev('window.mem0Ext.openMemory({ type: "group", id: "个人与职业背景" })');
    const del = A.byClass(A.el('mem-track'), 'card-act-btn').find((b) => b.attrs.title === '删除');
    assert.ok(del, '卡片应有删除按钮');
    await del.click();
    await tick();
    const undo = A.byClass(A.ctx.document.body, 'toast-undo');
    assert.equal(undo.length, 1, '删除后应出现撤销按钮');
    await undo[0].click();
    await tick();
    assert.ok(restored, '撤销应调用 saveMemory');
    assert.equal(restored.id, 'm-del');
    assert.equal(restored.superseded, '旧版v1', '撤销必须带回删除前的旧版正文');
    assert.equal(restored.sortOrder, 7, '撤销必须带回删除前的排序');
    assert.equal(restored.createdAt, 1_700_000_000_123, '撤销必须带回删除前的创建时间');
    assertNoBadText('记忆页删除撤销');
  });

  await test('推进事项详情：收起态只有汇总条、无 mini-list；展开态行数等于 list 条数', async () => {
    const rows = [
      { id: 'c1', source: 'claude-code', title: '会话甲', updated_at: 1_700_000_000_000 },
      { id: 'c2', source: 'codex', title: '会话乙', updated_at: 1_700_000_001_000 },
      { id: 'c3', source: 'gemini-web', title: '会话丙', updated_at: 1_700_000_002_000 },
    ];
    setFullState({ projects: [projectOf()] });
    A.ctx.mem0.list = async () => rows;
    A.ev('window.mem0Ext.openMemory({ type: "project", id: "p1" })');
    await tick();
    let bars = A.byClass(A.el('mem-track'), 'psess-fold-bar');
    assert.equal(bars.length, 1, '应有一个 .psess-fold-bar');
    assert.equal(bars[0].children.filter((n) => n instanceof A.ctx.El).length, 1, '收起态只有一个子元素（汇总条）');
    assert.equal(A.byClass(bars[0], 'psess-mini-list').length, 0, '收起态不含 .psess-mini-list');
    assertNoBadText('推进事项关联会话（收起态）');
    const openBtn = A.byClass(bars[0], 'quiet-btn').find((b) => A.text(b).includes('展开'));
    assert.ok(openBtn, '应有展开按钮');
    await openBtn.click();
    await tick();
    bars = A.byClass(A.el('mem-track'), 'psess-fold-bar');
    assert.equal(bars.length, 1);
    const mini = A.byClass(bars[0], 'psess-mini-list');
    assert.equal(mini.length, 1, '展开态应出现 .psess-mini-list');
    assert.equal(A.byClass(mini[0], 'psess-mini-row').length, rows.length, '行数应等于 list 返回条数');
    assertNoBadText('推进事项关联会话（展开态）');
  });

  await test('推进事项详情：关联会话 0 条时折叠条仍只有一个子元素且无 mini-list', async () => {
    setFullState({ projects: [projectOf()] });
    A.ctx.mem0.list = async () => [];
    A.ev('window.mem0Ext.openMemory({ type: "project", id: "p1" })');
    await tick();
    const bars = A.byClass(A.el('mem-track'), 'psess-fold-bar');
    assert.equal(bars.length, 1);
    assert.equal(bars[0].children.filter((n) => n instanceof A.ctx.El).length, 1);
    assert.equal(A.byClass(bars[0], 'psess-mini-list').length, 0);
    assertNoBadText('推进事项关联会话（0 条）');
  });

  // ---------- T8：结项全选/全不选 + 事项合并到… ----------
  const openProjectDetail = async (projects, id) => {
    setFullState({ projects });
    A.ev(`window.mem0Ext.openMemory({ type: "project", id: ${JSON.stringify(id)} })`);
    await tick();
  };
  const projectHeadBtn = (label) => A.byClass(A.el('mem-track'), 'btn')
    .find((b) => A.text(b).trim() === label && b.tag === 'button') || null;
  const openSettle = async (projects) => {
    await openProjectDetail(projects, 'p1');
    const settle = projectHeadBtn('结项');
    assert.ok(settle, '应有「结项」按钮');
    await settle.click();
    await tick();
    const box = A.byClass(A.el('mem-track'), 'archive-settle-box')[0];
    assert.ok(box, '应渲染结项沉淀弹窗');
    return box;
  };
  const settleToggle = (box) => A.byClass(A.byClass(box, 'settle-hd')[0], 'quiet-btn')[0] || null;
  const settleChecks = (box) => A.byClass(box, 'import-pv-ck');

  await test('结项弹窗：只有结论时初始按钮为「全不选」，点击后全部取消并变「全选」，再点全部勾选', async () => {
    const box = await openSettle([projectOf({ decisions: ['结论一', '结论二'], rejected: [] })]);
    const toggle = settleToggle(box);
    assert.ok(toggle, '标题行右侧应有全选/全不选按钮');
    assert.equal(A.text(toggle).trim(), '全不选', '全部已勾 → 全不选');
    const checks = settleChecks(box);
    assert.equal(checks.length, 2);
    assert.ok(checks.every((c) => c.checked), '默认：已拍板结论全部勾选');
    await toggle.click();
    assert.equal(A.text(toggle).trim(), '全选');
    assert.ok(checks.every((c) => !c.checked), '点全不选后所有 checkbox 都应取消');
    await toggle.click();
    assert.equal(A.text(toggle).trim(), '全不选');
    assert.ok(checks.every((c) => c.checked), '点全选后所有 checkbox 都应勾选');
    assertNoBadText('结项全选（只有结论）');
  });

  await test('结项弹窗：有否决项时初始为「全选」；点单条文字或 checkbox 后按钮文案同步', async () => {
    const box = await openSettle([projectOf({ decisions: ['结论一'], rejected: ['否决方案'] })]);
    const toggle = settleToggle(box);
    assert.equal(A.text(toggle).trim(), '全选', '存在未勾选项 → 全选');
    let checks = settleChecks(box);
    assert.equal(checks.length, 2);
    assert.deepEqual(checks.map((c) => !!c.checked), [true, false], '默认：结论勾、已否决不勾');
    await toggle.click();
    assert.equal(A.text(toggle).trim(), '全不选');
    assert.ok(checks.every((c) => c.checked));

    const rows = A.byClass(box, 'settle-row');
    const firstTxt = A.byClass(rows[0], 'settle-row-txt')[0];
    await firstTxt.click();
    assert.equal(A.text(toggle).trim(), '全选', '点文字取消单条后应同步为全选');
    assert.equal(checks[0].checked, false);
    assert.equal(checks[1].checked, true);

    checks[0].checked = true; // 模拟用户点勾选框
    await checks[0].dispatch('change');
    assert.equal(A.text(toggle).trim(), '全不选', '点 checkbox 重新全勾后应同步为全不选');
    assert.ok(checks.every((c) => c.checked));
    assertNoBadText('结项全选（有否决）');
  });

  await test('结项弹窗：没有结论/否决项时不显示全选按钮', async () => {
    const box = await openSettle([projectOf({ decisions: [], rejected: [] })]);
    assert.equal(settleToggle(box), null, 'picks 为空时不显示全选按钮');
    assert.ok(A.text(box).includes('还没有拍板结论'), '仍应显示空态说明');
    assert.equal(settleChecks(box).length, 0);
    assertNoBadText('结项全选（空列表）');
  });

  await test('推进事项「合并到…」：只列其他未结项事项（按更新时间倒序），确认前算好会话数与结论数', async () => {
    const source = projectOf({ id: 'p1', name: '源事项', workspace: '/w/source', decisions: ['甲'], updatedAt: 1_700_000_000_000 });
    const target = projectOf({ id: 'p2', name: '目标事项', workspace: '/w/target', decisions: ['乙。', '甲'], updatedAt: 1_700_000_002_000 });
    const older = projectOf({ id: 'p3', name: '较早事项', updatedAt: 1_700_000_001_000 });
    const archived = projectOf({ id: 'p4', name: '已结项事项', archived: true, updatedAt: 1_700_000_003_000 });
    await openProjectDetail([source, target, older, archived], 'p1');
    const mergeBtn = projectHeadBtn('合并到…');
    assert.ok(mergeBtn, '未结项事项应有「合并到…」按钮');
    // 按钮在「删除」前
    const headLabels = A.byClass(A.el('mem-track'), 'btn').map((b) => A.text(b).trim());
    assert.ok(headLabels.indexOf('合并到…') < headLabels.indexOf('删除'), '合并到… 应放在删除前');
    await mergeBtn.click();
    const menu = A.byClass(A.el('mem-track'), 'chip-pop')[0];
    assert.ok(menu, '应弹出目标事项菜单');
    assert.ok(!A.text(menu).includes('已结项事项'), '已结项事项不得出现在合并目标里');
    assert.ok(!A.text(menu).includes('源事项'), '不得把自身列为合并目标');
    const labels = A.byClass(menu, 'mi-label').map((n) => A.text(n).trim());
    assert.deepEqual(labels, ['目标事项', '较早事项'], '其他未结项事项按更新时间倒序');

    let confirmMsg = '';
    A.ctx.confirm = (msg) => { confirmMsg = msg; return false; };
    A.calls.mergeProjects = [];
    A.ctx.mem0.mergeProjects = async (...args) => { A.calls.mergeProjects.push(args); return null; };
    A.ctx.mem0.list = async () => [
      { id: 'c1', source: 'claude-code', title: '会话一', updated_at: 1_700_000_000_000 },
      { id: 'c2', source: 'codex', title: '会话二', updated_at: 1_700_000_001_000 },
    ];
    const targetItem = A.byClass(menu, 'mi').find((b) => A.text(b).includes('目标事项'));
    await targetItem.click();
    await waitFor(() => confirmMsg);
    assert.ok(confirmMsg.includes('把「源事项」合并到「目标事项」？'), confirmMsg);
    assert.ok(confirmMsg.includes('将迁移 2 个会话、合并 2 条结论'), confirmMsg);
    assert.ok(confirmMsg.includes('原事项会被删除，操作不可撤销'), confirmMsg);
    assert.ok(confirmMsg.includes('将保留目标事项的工作区'), '两边 workspace 都非空且不同应额外提示');
    assert.equal(A.calls.mergeProjects.length, 0, '取消确认后不得调用合并 IPC');
    assertNoBadText('合并确认弹窗');
  });

  await test('推进事项「合并到…」：确认后调用 IPC、提示已合并并跳转到目标事项', async () => {
    const source = projectOf({ id: 'p1', name: '源事项', workspace: '/w/source', decisions: ['甲'], updatedAt: 1_700_000_000_000 });
    const target = projectOf({ id: 'p2', name: '目标事项', workspace: '/w/target', decisions: ['乙', '甲'], updatedAt: 1_700_000_002_000 });
    await openProjectDetail([source, target], 'p1');
    A.ctx.confirm = () => true;
    A.calls.mergeProjects = [];
    A.ctx.mem0.list = async () => [{ id: 'c1', source: 'claude-code', title: '会话一', updated_at: 1_700_000_000_000 }];
    A.ctx.mem0.mergeProjects = async (sourceId, targetId) => {
      A.calls.mergeProjects.push([sourceId, targetId]);
      return { project: target, movedConversations: 1, mergedDecisions: 2, state: baseState({ projects: [target] }) };
    };
    const mergeBtn = projectHeadBtn('合并到…');
    await mergeBtn.click();
    const menu = A.byClass(A.el('mem-track'), 'chip-pop')[0];
    const targetItem = A.byClass(menu, 'mi').find((b) => A.text(b).includes('目标事项'));
    await targetItem.click();
    await waitFor(() => A.calls.mergeProjects.length === 1);
    assert.deepEqual(A.calls.mergeProjects[0], ['p1', 'p2']);
    await waitFor(() => A.byClass(A.ctx.document.body, 'toast').some((n) => A.text(n).includes('已合并到「目标事项」')));
    await tick();
    const trackText = A.text(A.el('mem-track'));
    assert.ok(trackText.includes('目标事项'), '成功后应跳转到目标事项');
    assert.ok(!trackText.includes('源事项'), '源事项已删除，不应再显示');
    assertNoBadText('合并成功跳转');
  });

  await test('设置页历史旧会话：count=0 与 37 两侧 data-unorganized 一致、文案/禁用符合规则、无裸文本', async () => {
    for (const n of [0, 37]) {
      setFullState({ ai: { ...baseState().ai, unorganizedCount: n } });
      A.ev('window.mem0Ext.renderAll()');
      const box = A.el('settings-ai');
      const ds = A.all(box).find((e) => e._cls && e._cls.has('ds') && e.attrs['data-unorganized'] !== undefined);
      const oldBtn = A.all(box).find((e) => e.tag === 'button' && e.attrs['data-unorganized'] !== undefined);
      assert.ok(ds, `count=${n} 应渲染左侧说明`);
      assert.ok(oldBtn, `count=${n} 应渲染整理按钮`);
      assert.equal(ds.attrs['data-unorganized'], oldBtn.attrs['data-unorganized'], '两侧 data-unorganized 必须相等');
      assert.equal(ds.attrs['data-unorganized'], String(n));
      const dsText = A.text(ds);
      const btnText = A.text(oldBtn);
      if (n === 0) {
        assert.ok(dsText.includes('没有待整理的历史会话'), dsText);
        assert.equal(btnText, '全部已整理');
        assert.equal(oldBtn.disabled, true, 'count=0 时按钮应禁用');
      } else {
        assert.ok(dsText.includes('37'), dsText);
        assert.equal(btnText, '整理旧对话 (20)');
        assert.equal(oldBtn.disabled, false, 'count>0 且已开启 AI 时按钮应可用');
      }
      const boxText = A.text(box);
      assert.ok(!(boxText.includes('没有待整理') && boxText.includes('整理旧对话 (')), `count=${n} 不应同时出现两种文案`);
      assertNoBadText(`设置页 AI 区（count=${n}）`);
    }
  });

  // ======================================================================
  section('10d 设置页「常规与外观 → 开机自动启动」（vm 里真实 app.js）');
  // 假 DOM 不解析 index.html：这里补一个「主题」行探针，用来断言自启动行插在它上方
  A.ev(`(() => {
    const box = document.querySelector('#settings-appearance');
    const t = document.createElement('div');
    t.className = 'grow'; t.id = 'theme-row';
    box.append(t);
  })()`);
  const alRow = () => A.all(A.el('settings-appearance')).filter((n) => n.id === 'autolaunch-row')[0] || null;
  const alSwitch = () => { const r = alRow(); return r ? A.byClass(r, 'switch')[0] || null : null; };
  const alInput = () => { const s = alSwitch(); return s ? s.children[0] : null; };
  const clearToasts = () => { for (const n of A.byClass(A.ctx.document.body, 'toast')) n.remove(); };

  await test('index.html：外观卡片有标题 id / 卡片 id，开机自动启动行由渲染层按平台插入（静态 HTML 不预置）', () => {
    const html = read('src/renderer/index.html');
    assert.match(html, /<h3 id="settings-appearance-hd">外观<\/h3>/);
    assert.match(html, /<div class="group" id="settings-appearance">/);
    assert.ok(!html.includes('开机自动启动'), '静态 HTML 不得预置该行（非 Windows 要完全不渲染）');
    assert.ok(!html.includes('开机后静默驻留托盘'), '副文案只在渲染层按平台输出');
    assert.doesNotMatch(html, /\sstyle=/i);
  });

  await test('Windows（supported=true）：「外观」标题显示「常规与外观」，同卡片「主题」上方渲染开机自动启动行', () => {
    setFullState({ autoLaunch: { supported: true, enabled: false } });
    A.ctx.renderSettings();
    assert.equal(A.el('settings-appearance-hd').textContent, '常规与外观');
    const row = alRow();
    assert.ok(row, '应渲染 #autolaunch-row');
    const box = A.el('settings-appearance');
    assert.equal(box.children[0], row, '该行在卡片第一位（「主题」上方）');
    assert.equal(box.children[1].id, 'theme-row', '「主题」行紧随其后');
    const t = A.text(row);
    assert.ok(t.includes('开机自动启动'), t);
    assert.ok(t.includes('开机后静默驻留托盘，自动备份对话并运行本地 MCP 服务'), t);
    const sw = A.byClass(row, 'switch');
    assert.equal(sw.length, 1, '右侧复用现有 .switch 开关');
    assert.equal(sw[0].attrs.title, '开机自动启动');
    assert.equal(A.byClass(row, 'end')[0].children[0], sw[0], '开关在 .end 右侧');
    assert.equal(sw[0].children[0].attrs.type, 'checkbox');
    assert.equal(sw[0].children[0].checked, false, '默认关闭');
    assertNoBadText('设置页外观区（Windows）');
  });

  await test('Windows 已开启：开关为勾选态', () => {
    setFullState({ autoLaunch: { supported: true, enabled: true } });
    A.ctx.renderSettings();
    assert.equal(alInput().checked, true);
    assert.equal(A.byClass(alRow(), 'switch').length, 1, '状态推送不重复插入该行');
  });

  await test('非 Windows（supported=false）：完全不渲染该行，标题仍为「外观」', () => {
    setFullState({ autoLaunch: { supported: false, enabled: false } });
    A.ctx.renderSettings();
    assert.equal(A.el('settings-appearance-hd').textContent, '外观');
    assert.equal(alRow(), null, '该行应从 DOM 移除');
    assert.equal(A.byClass(A.el('settings-appearance'), 'switch').length, 0, '卡片内不残留开关');
    assert.ok(!A.text(A.el('settings-appearance')).includes('开机自动启动'));
    assert.deepEqual(A.el('settings-appearance').children.map((n) => n.id), ['theme-row'], '卡片里只剩「主题」');
  });

  await test('平台真值：win32 的 autoLaunch.get() 渲染「常规与外观」行，darwin 的 get() 完全不渲染', () => {
    const { createAutoLaunch } = require(SRC('main/autolaunch'));
    const app = {
      isPackaged: true, open: false,
      getLoginItemSettings: () => ({ openAtLogin: app.open, executableWillLaunchAtLogin: app.open }),
      setLoginItemSettings: (o) => { app.open = !!o.openAtLogin; },
    };
    const win32 = createAutoLaunch({ app, platform: 'win32', env: {}, execPath: 'C:\\Apps\\mem0.exe' });
    assert.deepEqual(win32.get(), { supported: true, enabled: false });
    setFullState({ autoLaunch: win32.get() });
    A.ctx.renderSettings();
    assert.ok(alRow(), 'win32：渲染开机自动启动行');
    assert.equal(A.el('settings-appearance-hd').textContent, '常规与外观');

    // darwin 分支连登录项都不碰：get() 返回 supported=false，界面必须完全不渲染该行
    const touch = () => { throw new Error('darwin 不得读写系统登录项'); };
    const mac = createAutoLaunch({ app: { isPackaged: true, getLoginItemSettings: touch, setLoginItemSettings: touch }, platform: 'darwin', env: {}, execPath: '/Applications/mem0.app' });
    assert.deepEqual(mac.get(), { supported: false, enabled: false });
    setFullState({ autoLaunch: mac.get() });
    A.ctx.renderSettings();
    assert.equal(alRow(), null, 'darwin：完全不渲染该行');
    assert.equal(A.el('settings-appearance-hd').textContent, '外观', 'macOS 标题保持「外观」');
    assert.deepEqual(A.el('settings-appearance').children.map((n) => n.id), ['theme-row']);
    assertNoBadText('设置页外观区（darwin 真值）');
  });

  await test('state 里没有 autoLaunch（旧状态 / 未接线）同样不渲染该行，标题「外观」', () => {
    setFullState();
    A.ctx.renderSettings();
    assert.equal(A.el('settings-appearance-hd').textContent, '外观');
    assert.equal(alRow(), null);
    assert.deepEqual(A.el('settings-appearance').children.map((n) => n.id), ['theme-row']);
  });

  await test('开启失败：开关回弹，toast 显示后端返回的原因', async () => {
    setFullState({ autoLaunch: { supported: true, enabled: false } });
    A.ctx.renderSettings();
    clearToasts();
    A.ctx.mem0.setAutoLaunch = async () => ({ supported: true, enabled: false, ok: false, reason: '仅在 Windows 安装版中生效' });
    const input = alInput();
    input.checked = true; // 模拟浏览器先把开关拨到开，再派发 change
    await input.dispatch('change', { target: input });
    assert.equal(input.checked, false, '失败后开关回弹到关闭');
    const toasts = A.byClass(A.ctx.document.body, 'toast');
    assert.equal(toasts.length, 1, '应弹出一条 toast');
    assert.equal(A.text(toasts[0]), '仅在 Windows 安装版中生效');
    assert.equal(A.el('settings-appearance-hd').textContent, '常规与外观', '失败不影响该行展示');
    assertNoBadText('设置页外观区（开启失败）');
  });

  await test('开启成功：开关保持勾选、无失败提示，state.autoLaunch 同步为开启', async () => {
    setFullState({ autoLaunch: { supported: true, enabled: false } });
    A.ctx.renderSettings();
    clearToasts();
    A.ctx.mem0.setAutoLaunch = async () => ({ supported: true, enabled: true, ok: true, reason: '' });
    const input = alInput();
    input.checked = true;
    await input.dispatch('change', { target: input });
    assert.equal(input.checked, true);
    assert.equal(A.byClass(A.ctx.document.body, 'toast').length, 0, '成功不弹提示');
    assert.deepEqual(A.plain(A.ev('state.autoLaunch')), { supported: true, enabled: true });
  });

  await test('该行零内联样式：DOM 无 style 属性 / 样式对象 / 内联事件，源码无 style="…" 与 insertAdjacentHTML', () => {
    setFullState({ autoLaunch: { supported: true, enabled: true } });
    A.ctx.renderSettings();
    const nodes = A.all(alRow());
    assert.ok(nodes.length >= 5, '应渲染出完整的一行');
    for (const n of nodes) {
      assert.equal('style' in n.attrs, false, `${n.tag} 不得写 style 属性`);
      assert.deepEqual(Object.keys(n.style || {}), [], `${n.tag} 不得用 el.style 赋值`);
      assert.ok(!Object.keys(n.attrs).some((k) => /^on/i.test(k)), `${n.tag} 不得写内联事件`);
    }
    const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const js = strip(read('src/renderer/app.js'));
    assert.doesNotMatch(js, /\bstyle\s*=\s*["']/);
    assert.doesNotMatch(js, /insertAdjacentHTML/);
    assert.doesNotMatch(js, /setAttribute\(\s*['"]style/);
    // 样式只写进现有 css：开关沿用 .switch，无新配色
    const css = read('src/renderer/style.css');
    assert.match(css, /\.switch\s*\{[^}]*width:\s*36px;\s*height:\s*21px/);
    assert.match(css, /\.switch input:checked \+ span\s*\{[^}]*background:\s*var\(--accent\)/);
  });

  // ======================================================================
  section('10e 设置页「AI 自动整理」双协议 / URL 预览 / 获取模型（vm 里真实 app.js + memory.js）');
  const aiBox = () => A.el('settings-ai');
  const aiNodes = (cls) => A.byClass(aiBox(), cls);
  const urlInput = () => aiNodes('ai-url-field')[0].children.find((n) => n.tag === 'input');
  const modelInput = () => aiNodes('ai-model-field')[0].children[1].children[0];
  const keyInput = () => aiNodes('ai-key-field')[0].children[1].children[0];
  const fetchBtn = () => aiNodes('ai-fetch-btn')[0];
  const presetPill = (label) => aiNodes('ai-preset-row')[0].children.find((b) => b.tag === 'button' && A.text(b) === label);
  const modePill = (label) => aiNodes('ai-mode-pills')[0].children.find((b) => A.text(b) === label);
  const modelPop = () => aiNodes('ai-model-pop')[0];
  const modelRows = () => A.byClass(modelPop(), 'mi');
  const previewText = () => aiNodes('ai-url-preview')[0].textContent;
  const aiState = (over = {}) => ({ ...baseState().ai, hasKey: true, keyHint: 'sk-••••3456', ...over });
  /** 与真实交互一致：先渲染设置页，再点一次预设胶囊（重置草稿 provider / 地址 / 模型） */
  const renderAi = async (ai = {}, presetLabel = 'OpenAI 兼容 / 中转') => {
    setFullState({ ai: aiState(ai) });
    A.ev('window.mem0Ext.renderAll()');
    const pill = presetPill(presetLabel);
    assert.ok(pill, `应有 ${presetLabel} 预设胶囊`);
    await pill.click();
    await modePill('Chat Completions').click(); // 归一化草稿协议，避免用例之间相互影响
    await tick2(); // 等只读档位解析落地
  };
  const typeIn = async (el, v) => { el.value = v; await el.dispatch('input', { target: el }); };
  const tick2 = () => new Promise((r) => setTimeout(r, 0));
  const stripJs = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // 推理档位（AC4.3）交互探针
  const effortBox = () => aiNodes('ai-effort')[0];
  const effortPills = () => A.byClass(effortBox(), 'ai-effort-pills')[0] || null;
  const effortPill = (label) => {
    const row = effortPills();
    return row ? row.children.find((b) => b.tag === 'button' && A.text(b) === label) || null : null;
  };
  const effortHint = () => A.byClass(effortBox(), 'ai-effort-hint')[0];
  const effortCustomBtn = () => A.all(effortBox()).find((n) => n.tag === 'button' && /^自定义档位/.test(A.text(n))) || null;
  const effortCustomInput = () => A.byClass(effortBox(), 'ai-effort-input')[0] || null;
  const setModel = async (id) => { await typeIn(modelInput(), id); await tick2(); };

  await test('接口地址同组渲染 Chat Completions / Responses 协议胶囊与等宽灰字 URL 预览（静态 HTML 不预置）', async () => {
    await renderAi();
    const pills = aiNodes('ai-mode-pills')[0];
    assert.ok(pills, '应有协议胶囊组');
    assert.deepEqual(pills.children.map((b) => A.text(b)), ['Chat Completions', 'Responses']);
    assert.equal(pills.attrs.role, 'group');
    assert.equal(pills.attrs['aria-label'], '接口协议');
    assert.ok(aiNodes('ai-url-field')[0].children[0].children.includes(pills), '胶囊与地址输入框同组');
    assert.ok(aiNodes('ai-url-preview')[0], '地址框下方应有 URL 预览');
    assert.equal(aiNodes('ai-url-preview')[0], aiNodes('ai-url-field')[0].children[2], '预览紧跟在地址输入框之后');
    assert.equal(modePill('Chat Completions')._cls.has('on'), true, '默认 chat_completions');
    assert.equal(previewText(), 'https://api.openai.com/v1/chat/completions');
    const html = read('src/renderer/index.html');
    assert.ok(!html.includes('Chat Completions'), '静态 HTML 不得预置协议胶囊');
    assert.ok(!html.includes('获取模型'), '静态 HTML 不得预置获取模型按钮');
    assert.doesNotMatch(html, /datalist/i);
    assertNoBadText('设置页 AI 区（初始）');
  });

  await test('URL 预览实时回显最终请求 URL，且与主进程 buildEndpoint 规则一致（含 # 锁定与 ?api-version=）', async () => {
    const cases = [
      ['https://api.deepseek.com', 'https://api.deepseek.com/v1/chat/completions'],
      ['https://api.deepseek.com/v1/', 'https://api.deepseek.com/v1/chat/completions'],
      ['https://host#', 'https://host/chat/completions'],
      ['https://host/custom/endpoint#', 'https://host/custom/endpoint'],
      ['https://host/v1/chat/completions', 'https://host/v1/chat/completions'],
      ['https://host/openai/deployments/d?api-version=2024-02-01', 'https://host/openai/deployments/d/chat/completions?api-version=2024-02-01'],
      ['http://127.0.0.1:11434', 'http://127.0.0.1:11434/v1/chat/completions'],
    ];
    await renderAi();
    for (const [input, expected] of cases) {
      await typeIn(urlInput(), input);
      assert.equal(previewText(), expected, input);
      assert.equal(previewText(), buildEndpoint(input, 'chat_completions'), `${input} 应与主进程同规则`);
    }
    await typeIn(urlInput(), 'not a url');
    assert.equal(previewText(), '接口地址无效，请填写 http(s) 开头的完整地址');
    assertNoBadText('设置页 AI 区（预览）');
  });

  await test('输入以 /responses 结尾的地址自动切到 Responses 胶囊；输入 /chat/completions 自动切回', async () => {
    await renderAi();
    assert.equal(modePill('Chat Completions')._cls.has('on'), true);
    await typeIn(urlInput(), 'https://relay.test/v1/responses');
    assert.equal(modePill('Responses')._cls.has('on'), true);
    assert.equal(modePill('Chat Completions')._cls.has('on'), false);
    assert.equal(previewText(), 'https://relay.test/v1/responses');
    await typeIn(urlInput(), 'https://relay.test/v1/chat/completions');
    assert.equal(modePill('Chat Completions')._cls.has('on'), true);
    assert.equal(previewText(), 'https://relay.test/v1/chat/completions');
    // 地址不含协议后缀时保持当前选择，绝不猜
    await modePill('Responses').click();
    await typeIn(urlInput(), 'https://relay.test/v2');
    assert.equal(modePill('Responses')._cls.has('on'), true);
    assert.equal(previewText(), 'https://relay.test/v2/responses');
    assertNoBadText('设置页 AI 区（协议对齐）');
  });

  await test('手点 Responses 胶囊立即改协议并同步 URL 预览；第三方中转地址不被盲目暗切', async () => {
    await renderAi();
    await modePill('Responses').click();
    assert.equal(modePill('Responses')._cls.has('on'), true);
    assert.equal(modePill('Responses').attrs['aria-pressed'], 'true');
    assert.equal(modePill('Chat Completions').attrs['aria-pressed'], 'false');
    assert.equal(previewText(), 'https://api.openai.com/v1/responses');
    await modePill('Chat Completions').click();
    assert.equal(previewText(), 'https://api.openai.com/v1/chat/completions');
  });

  await test('点 DeepSeek / Gemini Flash / 本地 Ollama 预设胶囊：切回 Chat Completions 并同步地址与模型', async () => {
    for (const [label, baseUrl] of [['DeepSeek', 'https://api.deepseek.com/v1'], ['Gemini Flash', 'https://generativelanguage.googleapis.com/v1beta/openai'], ['本地 Ollama（免 Key）', 'http://127.0.0.1:11434/v1']]) {
      await renderAi();
      await modePill('Responses').click();
      assert.equal(modePill('Responses')._cls.has('on'), true);
      await presetPill(label).click();
      assert.equal(modePill('Chat Completions')._cls.has('on'), true, `${label} 应切回 chat_completions`);
      assert.equal(urlInput().value, baseUrl, label);
      assert.equal(previewText(), `${baseUrl}/chat/completions`, label);
    }
    assertNoBadText('设置页 AI 区（预设胶囊）');
  });

  await test('模型输入框旁 [获取模型]：用现有 .pop.menu 浮层展示列表，可点选回填模型与协议', async () => {
    await renderAi();
    const btn = fetchBtn();
    assert.ok(btn, '应有 [获取模型] 按钮');
    assert.equal(btn.tag, 'button');
    assert.ok(btn._cls.has('btn'), '沿用现有 .btn 样式');
    assert.ok(modelPop()._cls.has('pop') && modelPop()._cls.has('menu'), '浮层必须是现有 .pop.menu');
    assert.ok(modelPop()._cls.has('hidden'), '默认收起');
    assert.equal(modelPop().attrs.role, 'listbox');
    await btn.click();
    await tick2();
    assert.equal(modelPop()._cls.has('hidden'), false, '获取成功后应展开浮层');
    assert.deepEqual(modelRows().map((r) => A.text(r)), ['mock-chat', 'mock-reasoner']);
    assert.equal(A.text(A.byClass(A.ctx.document.body, 'toast')[0]), '已获取 2 个模型');
    // 仅含 'openai' 端点类型 → 自动切回 chat_completions（AC2.3）
    await modePill('Responses').click();
    await btn.click();
    await tick2();
    assert.equal(modePill('Chat Completions')._cls.has('on'), true, '仅 openai 端点类型的列表应切回 chat_completions');
    await modelRows()[0].click();
    assert.equal(modelInput().value, 'mock-chat', '点选后回填模型输入框');
    assert.equal(modelPop()._cls.has('hidden'), true, '点选后收起浮层');
    assertNoBadText('设置页 AI 区（获取模型）');
  });

  await test('浮层内输入过滤：关键字筛选模型行，未命中显示空态；模型名仍可自由手输', async () => {
    await renderAi();
    await fetchBtn().click();
    await tick2();
    const filter = A.byClass(modelPop(), 'pop-inline-input')[0].children[0];
    assert.equal(filter.tag, 'input');
    await typeIn(filter, 'reason');
    assert.deepEqual(modelRows().map((r) => A.text(r)), ['mock-reasoner']);
    await typeIn(filter, 'zzz');
    assert.equal(modelRows().length, 0);
    assert.equal(A.text(aiNodes('ai-model-empty')[0]), '没有匹配的模型');
    await typeIn(filter, '');
    assert.equal(modelRows().length, 2);
    await typeIn(modelInput(), 'my-custom-model');
    assert.equal(modelInput().value, 'my-custom-model', '模型名可自由手输');
    assert.equal(modelInput().tag, 'input');
    assert.equal('list' in modelInput().attrs, false, '不得用原生 datalist 关联');
    assertNoBadText('设置页 AI 区（模型过滤）');
  });

  await test('获取模型失败：toast 展示后端错误，不展开浮层、不污染配置', async () => {
    await renderAi();
    clearToasts();
    let saved = 0;
    const realSave = A.ctx.mem0.saveAiConfig;
    A.ctx.mem0.saveAiConfig = async () => { saved++; return A.ctx.state; };
    A.ctx.mem0.fetchAiModels = async () => ({ ok: false, models: [], apiMode: 'chat_completions', error: 'HTTP 401 Unauthorized' });
    await fetchBtn().click();
    await tick2();
    assert.equal(modelPop()._cls.has('hidden'), true, '失败不展开浮层');
    assert.equal(A.text(A.byClass(A.ctx.document.body, 'toast')[0]), '获取模型失败：HTTP 401 Unauthorized');
    assert.equal(A.byClass(A.ctx.document.body, 'toast').length, 1);
    assert.equal(saved, 0, '获取模型绝不落盘配置');
    A.ctx.mem0.saveAiConfig = realSave;
    assertNoBadText('设置页 AI 区（获取失败）');
  });

  await test('Key placeholder：域名与已保存不同时提示「接口域名已变更，请输入对应 API Key」，同域恢复原提示', async () => {
    await renderAi({ baseUrl: 'https://saved.test/v1' });
    assert.equal(keyInput().placeholder, '接口域名已变更，请输入对应 API Key', '预设地址与已保存域名不同');
    await typeIn(urlInput(), 'https://saved.test/v1');
    const same = keyInput().placeholder;
    assert.match(same, /已保存 sk-••••3456，留空则沿用/);
    await typeIn(urlInput(), 'https://saved.test/v2');
    assert.equal(keyInput().placeholder, same, '同域名（仅路径变化）恢复原提示');
    await typeIn(urlInput(), 'https://other.test/v1');
    assert.equal(keyInput().placeholder, '接口域名已变更，请输入对应 API Key');
    await renderAi({ baseUrl: 'https://saved.test/v1', hasKey: false });
    await typeIn(urlInput(), 'https://other.test/v1');
    assert.equal(keyInput().placeholder, '粘贴 API Key（只加密保存在本机）');
    await renderAi({ baseUrl: 'http://127.0.0.1:11434/v1' }, '本地 Ollama（免 Key）');
    assert.equal(keyInput().placeholder, '本地模型无需 Key');
    assertNoBadText('设置页 AI 区（Key 提示）');
  });

  await test('局部 DOM 刷新：打字时 URL 预览与协议胶囊就地更新，<input> 节点不重建（保留焦点守卫）', async () => {
    await renderAi();
    const before = { url: urlInput(), model: modelInput(), key: keyInput(), pills: aiNodes('ai-mode-pills')[0], preview: aiNodes('ai-url-preview')[0] };
    const pop = modelPop();
    await typeIn(urlInput(), 'https://relay.test/v1/responses');
    assert.equal(urlInput(), before.url, '地址输入框节点必须原地保留');
    assert.equal(modelInput(), before.model, '模型输入框节点必须原地保留');
    assert.equal(keyInput(), before.key, 'Key 输入框节点必须原地保留');
    assert.equal(aiNodes('ai-mode-pills')[0], before.pills, '协议胶囊节点不重建');
    assert.equal(aiNodes('ai-url-preview')[0], before.preview, 'URL 预览节点不重建');
    assert.equal(modelPop(), pop, '模型浮层节点不重建');
    assert.equal(previewText(), 'https://relay.test/v1/responses');
    // 焦点守卫：正在输入时后台状态推送不重建设置区
    const box = aiBox();
    const count = A.all(box).length;
    box.contains = () => true;
    A.ctx.document.activeElement = { tagName: 'INPUT' };
    A.ev('window.mem0Ext.renderAll()');
    assert.equal(A.all(aiBox()).length, count, '输入框聚焦时后台推送不重建节点');
    assert.equal(urlInput(), before.url, '地址输入框仍是同一个节点');
    delete box.contains;
    A.ctx.document.activeElement = null;
  });

  await test('CSP：AI 设置区零内联样式 / 零 insertAdjacentHTML / 零 datalist，样式只写在现有 css', async () => {
    await renderAi();
    for (const n of A.all(aiBox())) {
      assert.equal('style' in n.attrs, false, `${n.tag} 不得写 style 属性`);
      assert.deepEqual(Object.keys(n.style || {}), [], `${n.tag} 不得用 el.style 赋值`);
      assert.ok(!Object.keys(n.attrs).some((k) => /^on/i.test(k)), `${n.tag} 不得写内联事件`);
    }
    const js = stripJs(read('src/renderer/memory.js'));
    assert.doesNotMatch(js, /\bstyle\s*=\s*["']/);
    assert.doesNotMatch(js, /insertAdjacentHTML/);
    assert.doesNotMatch(js, /setAttribute\(\s*['"]style/);
    assert.doesNotMatch(js, /\.style\./);
    assert.doesNotMatch(read('src/renderer/index.html'), /datalist/i);
    const css = read('src/renderer/memory-clean.css');
    assert.match(css, /\.ai-url-preview\s*\{[^}]*font-family:\s*var\(--font-mono\)/);
    assert.match(css, /\.ai-url-preview\s*\{[^}]*color:\s*var\(--muted\)/);
    assert.match(css, /\.ai-mode-pills\s*\{[^}]*display:\s*inline-flex/);
  });

  await test('全视图无裸 "null" / "undefined" / "false"：设置页（含浮层展开态）与记忆页', async () => {
    await renderAi();
    await fetchBtn().click();
    await tick2();
    assertNoBadText('设置页 AI 区（浮层展开）');
    setFullState({
      memories: [{ id: 'm1', group: '个人与职业背景', title: '背景一', body: '正文一', tags: [], sourceIds: [], originLabel: '手动录入', superseded: '', updatedAt: 1_700_000_000_000 }],
    });
    A.ev('window.mem0Ext.openMemory({ type: "group", id: "个人与职业背景" })');
    assertNoBadText('记忆页（AI 设置同屏）');
    A.ev('window.mem0Ext.renderAll()');
    assertNoBadText('设置页 AI 区（重绘后）');
  });

  // ======================================================================
  section('10f 设置页「推理档位」胶囊 / 折叠 / 自定义直通 / LRU 记忆（vm 里真实 app.js + memory.js）');
  const clearEffortMemory = () => A.ctx.localStorage.removeItem('mem0.aiEffortMemory');
  const effortLine = () => A.byClass(effortBox(), 'ai-effort-line')[0] || null;

  await test('有档位模型：胶囊行 [默认] + 原生档位 + [自定义…]，默认选中且提示行隐藏', async () => {
    clearEffortMemory();
    await renderAi();
    await setModel('gpt-5.2');
    const row = effortPills();
    assert.ok(row, '有档位模型应渲染胶囊行');
    assert.deepEqual(row.children.map((b) => A.text(b)), ['默认', 'none', 'low', 'medium', 'high', 'xhigh', '自定义…']);
    assert.equal(effortPill('默认')._cls.has('on'), true, '默认档位默认选中');
    assert.equal(effortPill('默认').attrs['aria-pressed'], 'true');
    assert.equal(effortPill('high')._cls.has('on'), false);
    assert.equal(effortHint()._cls.has('hidden'), true, '默认档位不显示高消耗提示');
    assertNoBadText('推理档位（有档位模型）');
  });

  await test('选 high / xhigh 显示淡提示「后台耗时与 Token 消耗更多」，选 medium / 默认隐藏，不阻拦保存', async () => {
    clearEffortMemory();
    await renderAi();
    await setModel('gpt-5.2');
    for (const level of ['high', 'xhigh']) {
      await effortPill(level).click();
      assert.equal(effortPill(level)._cls.has('on'), true, level);
      assert.equal(effortHint()._cls.has('hidden'), false, `${level} 应显示提示`);
      assert.match(A.text(effortHint()), /后台耗时与 Token 消耗更多/);
    }
    await effortPill('medium').click();
    assert.equal(effortHint()._cls.has('hidden'), true, 'medium 不提示');
    await effortPill('high').click();
    // 保存 payload 原样带上开放字符串档位（不阻拦、不裁剪）
    let savedCfg = null;
    const realTest = A.ctx.mem0.testAiConfig;
    A.ctx.mem0.testAiConfig = async (cfg) => { savedCfg = cfg; return { ok: true, latencyMs: 12, state: A.ctx.state }; };
    await aiNodes('ai-test-btn')[0].click();
    await tick2();
    A.ctx.mem0.testAiConfig = realTest;
    assert.ok(savedCfg, '应调用 testAiConfig 保存');
    assert.equal(savedCfg.reasoningEffort, 'high');
    assert.equal(savedCfg.model, 'gpt-5.2');
    assertNoBadText('推理档位（高消耗提示）');
  });

  await test('无档位 / 未知模型折叠为一行「推理档位：默认（不指定） [自定义档位 ▾]」，点开可手输任意字符串原样保存', async () => {
    clearEffortMemory();
    await renderAi();
    await setModel('mystery-model');
    assert.equal(effortPills(), null, '未知模型不渲染胶囊行');
    const line = effortLine();
    assert.ok(line, '应渲染折叠行');
    assert.match(A.text(line), /推理档位：默认（不指定）/);
    const toggle = effortCustomBtn();
    assert.ok(toggle, '应有 [自定义档位 ▾]');
    assert.equal(A.text(toggle), '自定义档位 ▾');
    assert.equal(effortCustomInput(), null, '默认收起');
    await toggle.click();
    const custom = effortCustomInput();
    assert.ok(custom, '点开后出现自定义输入框');
    assert.equal(custom.tag, 'input');
    assert.equal(A.text(effortCustomBtn()), '自定义档位 ▴');
    custom.value = 'Ultra';
    await custom.dispatch('input', { target: custom });
    assert.match(A.text(effortLine()), /推理档位：Ultra/, '输入时折叠行实时回显');
    assert.equal(effortHint()._cls.has('hidden'), false, 'ultra 同样提示');
    await custom.dispatch('change', { target: custom });
    const saved = JSON.parse(A.ctx.localStorage.getItem('mem0.aiEffortMemory'));
    const hit = saved.find((x) => x.k === 'openai::https://api.openai.com::mystery-model');
    assert.ok(hit, '自定义档位按 provider::origin::model 记忆');
    assert.equal(hit.v, 'Ultra', '原样保存，不改大小写');
    // 切到有档位模型：不支持的档位归零；切回来恢复记忆
    await setModel('gpt-5.2');
    assert.equal(effortPill('默认')._cls.has('on'), true, '切到不支持该档位的模型应归零');
    await setModel('mystery-model');
    assert.match(A.text(effortLine()), /推理档位：Ultra/, '切回原模型自动恢复记忆');
    assertNoBadText('推理档位（折叠 / 自定义）');
  });

  await test('档位记忆 LRU：键为 provider::origin::model，上限 50 条，命中刷新顺序', () => {
    const mem = A.ev('window.mem0Ext.effortMemory');
    assert.equal(mem.limit, 50);
    assert.equal(mem.key('openai', 'https://api.test/v1', 'gpt-5.2'), 'openai::https://api.test::gpt-5.2');
    assert.equal(mem.key('ollama', 'http://127.0.0.1:11434/v1', 'qwen3:8b'), 'ollama::http://127.0.0.1:11434::qwen3:8b');
    clearEffortMemory();
    for (let i = 0; i < 60; i++) mem.set(`k${i}`, `v${i}`);
    const list = JSON.parse(A.ctx.localStorage.getItem('mem0.aiEffortMemory'));
    assert.equal(list.length, 50, '超过 50 条只保留最近 50 条');
    assert.equal(mem.get('k0'), '', '最久未用的键被淘汰');
    assert.equal(mem.get('k59'), 'v59');
    mem.get('k10'); // 命中刷新为最近使用
    mem.set('k60', 'v60');
    assert.equal(mem.get('k10'), 'v10', '命中过的键不应被淘汰');
    assert.equal(mem.get('k11'), '', '新写入淘汰真正的 LRU 键');
    mem.set('k10', '');
    assert.equal(mem.get('k10'), '', '空串 = 删除记忆（默认档位）');
    clearEffortMemory();
  });

  await test('局部刷新：切档 / 换模型只更新 #ai-effort 子节点，模型 / 地址 / Key 输入框节点不重建', async () => {
    clearEffortMemory();
    await renderAi();
    await setModel('gpt-5.2');
    const before = { model: modelInput(), url: urlInput(), key: keyInput(), effort: effortBox() };
    await effortPill('high').click();
    assert.equal(effortPill('high')._cls.has('on'), true);
    assert.equal(modelInput(), before.model, '模型输入框节点原地保留');
    assert.equal(urlInput(), before.url, '地址输入框节点原地保留');
    assert.equal(keyInput(), before.key, 'Key 输入框节点原地保留');
    assert.equal(effortBox(), before.effort, '档位子节点原地保留');
    await setModel('gpt-5.2-codex');
    assert.equal(modelInput(), before.model, '换模型时模型输入框不重建');
    assert.equal(effortBox(), before.effort, '换模型时档位子节点不重建');
    assert.deepEqual(effortPills().children.map((b) => A.text(b)), ['默认', 'none', 'low', 'medium', 'high', 'xhigh', '自定义…']);
    assertNoBadText('推理档位（局部刷新）');
  });

  await test('推理档位零内联样式：DOM 无 style / 内联事件，样式只写在现有 css', async () => {
    clearEffortMemory();
    await renderAi();
    await setModel('gpt-5.2');
    for (const n of A.all(effortBox())) {
      assert.equal('style' in n.attrs, false, `${n.tag} 不得写 style 属性`);
      assert.deepEqual(Object.keys(n.style || {}), [], `${n.tag} 不得用 el.style 赋值`);
      assert.ok(!Object.keys(n.attrs).some((k) => /^on/i.test(k)), `${n.tag} 不得写内联事件`);
    }
    await effortPill('自定义…').click();
    for (const n of A.all(effortBox())) {
      assert.equal('style' in n.attrs, false, `${n.tag} 不得写 style 属性`);
      assert.ok(!Object.keys(n.attrs).some((k) => /^on/i.test(k)), `${n.tag} 不得写内联事件`);
    }
    const css = read('src/renderer/memory-clean.css');
    assert.match(css, /\.ai-effort-pills\s*\{[^}]*display:\s*inline-flex/);
    assert.match(css, /\.ai-effort-hint\s*\{[^}]*color:\s*var\(--muted\)/);
    assert.match(css, /\.ai-effort-input\s*\{[^}]*background:\s*var\(--surface2\)/);
    assert.ok(!read('src/renderer/index.html').includes('推理档位'), '静态 HTML 不预置档位行');
    assertNoBadText('推理档位（CSP）');
  });

  // ======================================================================
  section('10g T9a：执行记录开关 / 清理预览 / 已跳过列表 / 记录页状态条（vm 里真实 app.js + memory.js）');
  const t9aBox = () => A.el('settings-ai');
  const t9aAll = (cls) => A.byClass(t9aBox(), cls);
  const skipRow = () => A.all(t9aBox()).find((n) => n.id === 'skip-agent-logs-row') || null;
  const cleanupBtn = () => A.all(t9aBox()).find((n) => n.id === 'btn-cleanup-agent-tasks') || null;
  const renderT9a = async (over = {}) => {
    setFullState({ skipAgentLogs: true, ...over });
    A.ev('window.mem0Ext.renderAll()');
    await tick2();
  };
  const toastText = () => A.text(A.byClass(A.ctx.document.body, 'toast')[0] || A.ctx.document.createElement('div'));

  await test('设置页：「不抓取 AI 执行记录」开关 + 说明文案，默认开、可切换', async () => {
    await renderT9a();
    const row = skipRow();
    assert.ok(row, '应渲染 #skip-agent-logs-row');
    const txt = A.text(row);
    assert.ok(txt.includes('不抓取 AI 执行记录'), txt);
    assert.ok(txt.includes('AI 写任务单、另一个 AI 执行的对话不再备份；极短的寒暄对话照常备份但不做 AI 整理。'), txt);
    const input = row.children[1].children[0].children[0];
    assert.equal(input.attrs.type, 'checkbox');
    assert.equal(input.checked, true, '默认开启');
    input.checked = false;
    await input.dispatch('change', { target: input });
    assert.deepEqual(A.calls.skipAgentLogs, [false]);
    await renderT9a({ skipAgentLogs: false });
    assert.ok(!skipRow().children[1].children[0].children[0].checked, '关闭状态回显');
  });

  await test('清理预览：N=0 提示「没有找到 AI 执行记录」；有记录时弹预览、可取消勾选、全选/全不选', async () => {
    A.calls.previewCleanup = 0;
    A.ctx.mem0.previewAgentTaskCleanup = async () => { A.calls.previewCleanup++; return []; };
    await renderT9a();
    await cleanupBtn().click();
    await tick2();
    assert.equal(A.calls.previewCleanup, 1);
    await waitFor(() => A.byClass(A.ctx.document.body, 'toast').some((n) => A.text(n).includes('没有找到 AI 执行记录')));
    assert.equal(t9aAll('archive-settle-box').length, 0, 'N=0 不弹预览');

    const items = [
      { id: 'a1', source: 'claude-code', title: '执行记录一（很长的标题用来测试省略号）', firstLine: '首句一'.repeat(30), messageCount: 3, projectId: null, updatedAt: 1_800_000_000_000 },
      { id: 'a2', source: 'chatgpt-web', title: '执行记录二', firstLine: '首句二', messageCount: 5, projectId: 'p1', updatedAt: 1_800_000_100_000 },
    ];
    A.ctx.mem0.previewAgentTaskCleanup = async () => { A.calls.previewCleanup++; return items; };
    await cleanupBtn().click();
    await waitFor(() => t9aAll('archive-settle-box').length === 1);
    const box = t9aAll('archive-settle-box')[0];
    assert.ok(box, '应显示预览框');
    assert.ok(A.text(box).includes('将删除 2 条'));
    const rows = A.byClass(box, 'settle-row');
    assert.equal(rows.length, 2);
    assert.equal(A.byClass(box, 'cleanup-row-title').length, 2, '标题节点带省略号类');
    const cks = A.byClass(box, 'import-pv-ck');
    assert.equal(cks.length, 2);
    assert.equal(cks.every((x) => x.checked), true, '默认全选');
    const toggle = A.byClass(box, 'quiet-btn')[0];
    assert.equal(A.text(toggle), '全不选');
    await toggle.click();
    assert.equal(cks.every((x) => !x.checked), true, '全不选');
    assert.equal(A.text(toggle), '全选');
    cks[1].checked = true;
    await cks[1].dispatch('change', { target: cks[1] });
    assert.equal(A.text(toggle), '全选', '只勾一条时按钮仍为全选');
    await toggle.click();
    assert.equal(cks.every((x) => x.checked), true, '再点变全选');
    // 逐条取消勾选第一条，确认只提交剩下的
    cks[0].checked = false;
    await cks[0].dispatch('change', { target: cks[0] });
    const confirm = A.byClass(box, 'edit-foot')[0].children.find((b) => A.text(b) === '确认清理');
    await confirm.click();
    await tick2();
    assert.deepEqual(A.calls.cleanupAgentTasks[A.calls.cleanupAgentTasks.length - 1], ['a2']);
    await waitFor(() => A.byClass(A.ctx.document.body, 'toast').some((n) => A.text(n).includes('已清理 1 条，备份已保存')));
    assert.equal(t9aAll('archive-settle-box').length, 0, '确认后关闭预览');
    const css = read('src/renderer/memory-clean.css');
    assert.match(css, /\.cleanup-row-title \{[^}]*text-overflow:\s*ellipsis/);
    assert.match(css, /\.cleanup-ellipsis \{[^}]*text-overflow:\s*ellipsis/);
  });

  await test('已跳过列表：只显示自动跳过/已清理，标题/来源/首句/时间/原因齐全，可加载更多', async () => {
    A.calls.skippedList.length = 0;
    const first = [
      { id: 's1', source: 'claude-code', title: '自动跳过的执行记录', firstLine: '首句一', reason: 'auto_ingest', skippedAt: 1_800_000_000_000 },
    ];
    const more = [
      { id: 's2', source: 'chatgpt-web', title: '用户清理的执行记录', firstLine: '首句二', reason: 'manual_clean', skippedAt: 1_800_000_100_000 },
    ];
    A.ctx.mem0.listSkippedConversations = async (opts = {}) => {
      A.calls.skippedList.push(opts);
      return opts.offset ? { items: more, total: 2 } : { items: first, total: 2 };
    };
    await renderT9a();
    // 前面用例可能已用空列表完成过首帧加载；拨一下开关触发一次重新加载
    const sw = skipRow().children[1].children[0].children[0];
    await sw.dispatch('change', { target: sw });
    await waitFor(() => A.all(t9aBox()).some((n) => n.id === 'skipped-records' && A.byClass(n, 'skipped-row').length === 1));
    const skippedBox = () => A.all(t9aBox()).find((n) => n.id === 'skipped-records');
    const box = skippedBox();
    const text = A.text(box);
    for (const s of ['已跳过的执行记录', '自动跳过的执行记录', '自动跳过']) assert.ok(text.includes(s), s);
    const rows = A.byClass(box, 'skipped-row');
    assert.equal(rows.length, 1);
    assert.match(A.text(rows[0]), /首句一/);
    assert.match(A.text(rows[0]), /自动跳过/);
    const moreBtn = A.all(box).find((b) => b.tag === 'button' && A.text(b) === '加载更多');
    assert.ok(moreBtn, '总数 > 已加载时应显示加载更多');
    await moreBtn.click();
    await waitFor(() => A.byClass(skippedBox(), 'skipped-row').length === 2);
    assert.deepEqual(A.calls.skippedList.map((o) => o.offset), [0, 1]);
    const text2 = A.text(skippedBox());
    for (const s of ['用户清理的执行记录', '已清理']) assert.ok(text2.includes(s), s);
  });

  await test('已跳过列表：恢复抓取调用 IPC；网页来源提示需要在网页重新打开', async () => {
    A.calls.restoreSkipped.length = 0;
    A.ctx.mem0.listSkippedConversations = async () => ({
      items: [{ id: 's-web', source: 'chatgpt-web', title: '网页执行记录', firstLine: '首句', reason: 'auto_ingest', skippedAt: 1_800_000_000_000 }],
      total: 1,
    });
    A.ctx.mem0.restoreSkippedConversation = async (id) => { A.calls.restoreSkipped.push(id); return { restored: 'web', state: baseState() }; };
    await renderT9a();
    const sw = skipRow().children[1].children[0].children[0];
    await sw.dispatch('change', { target: sw });
    await waitFor(() => A.all(t9aBox()).some((n) => n.id === 'skipped-records' && A.byClass(n, 'skipped-row').length === 1));
    const skipped = A.all(t9aBox()).find((n) => n.id === 'skipped-records');
    const btn = A.all(skipped).find((b) => b.tag === 'button' && A.text(b) === '恢复抓取');
    assert.ok(btn, '每条 skipped 应有恢复抓取按钮');
    await btn.click();
    await waitFor(() => A.byClass(A.ctx.document.body, 'toast').some((n) => A.text(n).includes('需要在网页上重新打开这段对话')));
    assert.deepEqual(A.calls.restoreSkipped, ['s-web']);
  });

  await test('记录页状态条：默认隐藏短会话；显示/隐藏切换 aiKind；执行记录「去清理」/ 状态条打开清理预览', async () => {
    const listCalls = [];
    const row = (id, source, title) => ({
      id, source, title, updated_at: 1_800_000_000_000, created_at: 1_799_000_000_000,
      message_count: 4, project_id: null, summary: '', decisions_json: '[]', next_step: '',
      workspace: null, url: null, original_title: null, stripped_blocks: 0, ingest_method: 'local',
    });
    A.ctx.mem0.list = async (opts = {}) => { listCalls.push(opts); return [row('c1', 'claude-code', '普通会话')]; };
    A.ctx.mem0.conversationKindCounts = async () => ({ trivial: 3, agentTask: 2 });
    setFullState();
    await A.ctx.renderList();
    await tick2();
    let bar = A.byClass(A.el('list'), 'list-status-bar')[0];
    assert.ok(bar, '应渲染状态条');
    let txt = A.text(bar);
    assert.ok(txt.includes('已隐藏 3 条短会话'), txt);
    assert.ok(txt.includes('2 条执行记录待清理'), txt);
    assert.equal(listCalls[0].aiKind, 'visible', '默认只取普通会话');
    const showBtn = A.all(bar).find((b) => b.tag === 'button' && A.text(b) === '显示');
    assert.ok(showBtn);
    await showBtn.click();
    await tick2();
    assert.equal(listCalls[listCalls.length - 1].aiKind, 'with-trivial', '显示短会话时把 trivial 带上（agent_task 仍隐藏）');
    bar = A.byClass(A.el('list'), 'list-status-bar')[0];
    assert.ok(A.text(bar).includes('已显示 3 条短会话'), A.text(bar));
    const hideBtn = A.all(bar).find((b) => b.tag === 'button' && A.text(b) === '隐藏');
    assert.ok(hideBtn);
    // T10-2：行为变更——「去清理」与状态条本身都直接打开清理预览（不再是只跳设置页）
    A.calls.previewCleanup = 0;
    A.ctx.mem0.previewAgentTaskCleanup = async () => { A.calls.previewCleanup++; return [{
      id: 'at1', source: 'dimcode', title: '执行记录', firstLine: '首句', messageCount: 3, projectId: null, updatedAt: 1_800_000_000_000,
    }]; };
    const goBtn = A.all(bar).find((b) => b.tag === 'button' && A.text(b) === '去清理');
    assert.ok(goBtn);
    await goBtn.click();
    await tick2();
    assert.equal(A.calls.previewCleanup, 1, '去清理直接打开清理预览');
    assert.ok(A.byClass(t9aBox(), 'archive-settle-box').length, '设置页出现清理预览');
    A.ev("window.mem0Ext.renderAll()");
    const closePreview = async () => {
      const box = A.byClass(t9aBox(), 'archive-settle-box')[0];
      const cancel = box ? A.all(box).find((b) => b.tag === 'button' && A.text(b) === '取消') : null;
      if (cancel) { await cancel.click(); await tick2(); }
    };
    await closePreview();
    A.calls.previewCleanup = 0;
    await A.ctx.renderList();
    await tick2();
    bar = A.byClass(A.el('list'), 'list-status-bar')[0];
    const clickable = A.all(bar).find((n) => (n.className || '').includes('lsb-click'));
    assert.ok(clickable, '执行记录状态条本身应可点');
    await clickable.click();
    await tick2();
    assert.equal(A.calls.previewCleanup, 1, '点状态条同样打开清理预览');
    // 0/0 不渲染状态条
    A.ctx.mem0.conversationKindCounts = async () => ({ trivial: 0, agentTask: 0 });
    await A.ctx.renderList();
    await tick2();
    assert.equal(A.byClass(A.el('list'), 'list-status-bar').length, 0, '计数为 0 不显示状态条');
    const css = read('src/renderer/memory-clean.css');
    assert.match(css, /\.list-status-bar \{[^}]*background:\s*var\(--surface\)/);
    assert.match(css, /\.lsb-btn \{[^}]*color:\s*var\(--accent\)/);
  });

  await test('T10-2 提示：重判后首次出现 N>0 弹一次可点击 toast，点 toast 直接打开清理预览', async () => {
    A.calls.previewCleanup = 0;
    A.ctx.mem0.previewAgentTaskCleanup = async () => { A.calls.previewCleanup++; return []; };
    {
      const box = A.byClass(t9aBox(), 'archive-settle-box')[0];
      const cancel = box ? A.all(box).find((b) => b.tag === 'button' && A.text(b) === '取消') : null;
      if (cancel) { await cancel.click(); await tick2(); }
    }
    assert.equal(typeof A.subs.classifyNotice, 'function', 'app.js 应订阅 classify-notice');
    A.subs.classifyNotice({ version: 2, agentTask: 5 });
    await tick2();
    const toast = A.byClass(A.ctx.document.body, 'toast').find((n) => A.text(n).includes('发现 5 条 AI 执行记录，可一键清理'));
    assert.ok(toast, '应弹提示');
    assert.ok((toast.className || '').includes('toast-click'), 'toast 可点击');
    await toast.click();
    await tick2();
    assert.equal(A.calls.previewCleanup, 1, '点 toast 打开清理预览');
    A.subs.classifyNotice({ version: 2, agentTask: 0 });
    await tick2();
    assert.ok(!A.byClass(A.ctx.document.body, 'toast').some((n) => A.text(n).includes('可一键清理')), 'N=0 不弹');
    const css = read('src/renderer/memory-clean.css');
    assert.match(css, /\.toast-click \{ cursor: pointer; \}/);
  });

  // ======================================================================
  section('10h T9b-4：踩坑库按主标签分组 / 组头计数 / 默认 3 条 / 展开收起 / 搜索筛选平铺');
  const pitCard = (id, primaryTag, tags, updatedAt, title = `经验 ${id}`) => ({
    id, group: '踩坑与经验库', title, body: `正文 ${id}`,
    tags: tags || [primaryTag], primaryTag, sourceIds: [], originLabel: 'AI 自动沉淀',
    superseded: '', sortOrder: 1, createdAt: updatedAt, updatedAt,
  });
  const t9b4Memories = [
    pitCard('w1', 'Windows', ['Windows', 'PowerShell'], 1_700_000_000_100, 'Windows 第一条'),
    pitCard('w2', 'Windows', ['Windows'], 1_700_000_000_300, 'Windows 第二条'),
    pitCard('w3', 'Windows', ['Windows'], 1_700_000_000_200, 'Windows 第三条'),
    pitCard('w4', 'Windows', ['Windows'], 1_700_000_000_050, 'Windows 第四条'),
    pitCard('s1', 'SQLite', ['SQLite'], 1_700_000_000_090, 'SQLite 第一条'),
    pitCard('s2', 'SQLite', ['SQLite'], 1_700_000_000_080, 'SQLite 第二条'),
    pitCard('s3', 'SQLite', ['SQLite'], 1_700_000_000_070, 'SQLite 第三条'),
    pitCard('e1', 'Electron', ['Electron'], 1_700_000_000_060, 'Electron 第一条'),
    pitCard('e2', 'Electron', ['Electron'], 1_700_000_000_040, 'Electron 第二条'),
    // 主进程已经归一化：tags 里写的是别名，前端必须直接使用 primaryTag
    pitCard('o1', 'Node.js', ['nodejs'], 1_700_000_000_030, 'Node 第一条'),
    pitCard('x1', '其他', ['未知标签'], 1_700_000_000_020, '其他第一条'),
  ];
  const openPitfall = async (memories = t9b4Memories) => {
    setFullState({ memories });
    A.ev('window.mem0Ext.openMemory({ type: "group", id: "踩坑与经验库" })');
    await tick2();
  };
  const pitGroups = () => A.byClass(A.el('mem-track'), 'pitfall-group');
  const groupByName = (tag) => pitGroups().find((g) => A.text(A.byClass(g, 'pitfall-group-name')[0] || A.ctx.document.createElement('span')) === tag);

  await test('分组：主标签组头 + 张数，按张数倒序，「其他」最后；组内按 updatedAt 倒序', async () => {
    await openPitfall();
    const groups = pitGroups();
    assert.deepEqual(groups.map((g) => g.attrs['data-tag']), ['Windows', 'SQLite', 'Electron', 'Node.js', '其他'], '组按张数倒序且「其他」最后');
    assert.deepEqual(groups.map((g) => A.text(A.byClass(g, 'pitfall-group-cnt')[0])), ['4 张', '3 张', '2 张', '1 张', '1 张']);
    const win = groupByName('Windows');
    const titles = A.byClass(win, 'topic-title').map((n) => A.text(n));
    assert.deepEqual(titles, ['Windows 第二条', 'Windows 第三条', 'Windows 第一条'], '默认 3 条且按更新时间倒序');
    assert.equal(groups[groups.length - 1].attrs['data-tag'], '其他', '「其他」永远最后');
    assert.equal(groupByName('Node.js').attrs['data-tag'], 'Node.js', '直接使用主进程 primaryTag，而不是 tags[0]');
    assertNoBadText('踩坑库分组');
  });

  await test('默认 3 条：展开全部 N 条 → 显示全部，再点收起回到 3 条', async () => {
    await openPitfall();
    const win = groupByName('Windows');
    assert.equal(A.byClass(win, 'topic-card').length, 3, '默认每组只露前 3 条');
    const expand = A.byClass(win, 'pitfall-expand')[0];
    assert.ok(expand, '超过 3 条应有展开按钮');
    assert.equal(A.text(expand), '展开全部 4 条');
    await expand.click();
    await tick2();
    const win2 = groupByName('Windows');
    assert.equal(A.byClass(win2, 'topic-card').length, 4, '展开后显示全部');
    assert.equal(A.text(A.byClass(win2, 'pitfall-expand')[0]), '收起');
    await A.byClass(win2, 'pitfall-expand')[0].click();
    await tick2();
    assert.equal(A.byClass(groupByName('Windows'), 'topic-card').length, 3, '收起后恢复 3 条');
  });

  await test('标签筛选有值时直接平铺；搜索有值时也平铺（不再分组）', async () => {
    await openPitfall();
    const winPill = A.byClass(A.el('mem-track'), 'tag-pill').find((b) => A.text(b).startsWith('Windows'));
    assert.ok(winPill, '应有 Windows 标签胶囊');
    await winPill.click();
    await tick2();
    assert.equal(pitGroups().length, 0, '标签筛选时不分页分组');
    assert.equal(A.byClass(A.el('mem-track'), 'topic-card').length, 4, '平铺显示筛选结果');

    const allPill = A.byClass(A.el('mem-track'), 'tag-pill').find((b) => A.text(b).startsWith('全部'));
    await allPill.click();
    await tick2();
    assert.ok(pitGroups().length > 0, '回到「全部」恢复分组');

    const q = A.el('mem-q');
    q.value = 'Windows 第二条';
    await q.dispatch('input', { target: q });
    await new Promise((r) => setTimeout(r, 200));
    await tick2();
    assert.equal(pitGroups().length, 0, '搜索视图直接平铺');
    assert.ok(A.byClass(A.el('mem-track'), 'search-hit-card').length >= 1);
    q.value = '';
    await q.dispatch('input', { target: q });
    await new Promise((r) => setTimeout(r, 200));
    await tick2();
  });

  // ======================================================================
  section('10i T9b-5：踩坑库「整理踩坑库」面板 / 预览 / 逐批应用丢弃 / 备份恢复');
  const pcDraft = (status = 'ready') => ({
    batchId: 'run-1-b1', bucket: 'Windows', status, cardCount: 4, createdAt: 1_700_000_000_000,
    merge: [{ keepId: 'w1', keepTitle: '保留卡', mergeIds: ['w2'], mergeTitles: ['并入卡'], mergedBody: '合并正文', newTags: ['SQLite'] }],
    toProject: [{ id: 'w3', title: '移入卡', projectId: 'p1', projectName: '目标项目甲', decision: '现象 → 根因 → 解决' }],
    delete: [{ id: 'w4', title: '删除卡' }],
    conflicts: [{ id: 'ghost', from: 'delete', reason: 'id-not-in-batch' }],
  });
  const pcPreview = (over = {}) => ({
    ok: true, status: 'preview', runId: 'run-1', cardCount: 4, backupFile: '/tmp/backups/pitfall-2026.json',
    batchTotal: 1, processed: 1, buckets: [{ bucket: 'Windows', count: 4 }], notes: [],
    counts: { ready: 1, applied: 0, discarded: 0 }, drafts: [pcDraft()], ...over,
  });
  const pcPanel = () => A.byClass(A.el('mem-track'), 'pitfall-cleanup-panel')[0] || null;
  const pcAllButtons = () => {
    const root = pcPanel() || A.ctx.document.createElement('div');
    return A.byClass(root, 'btn').concat(A.byClass(root, 'quiet-btn'));
  };
  const pcButton = (label) => pcAllButtons().find((b) => A.text(b).trim() === label);

  await test('踩坑库顶部「整理踩坑库」：开始后显示备份信息、桶、合并/移入事项/删除预览与冲突提示', async () => {
    await openPitfall();
    A.calls.pitfallStart = 0;
    A.ctx.mem0.startPitfallCleanup = async () => {
      A.calls.pitfallStart++;
      return { ...pcPreview(), state: baseState({ memories: t9b4Memories }) };
    };
    const start = A.byClass(A.el('mem-track'), 'btn').find((b) => A.text(b).trim() === '整理踩坑库');
    assert.ok(start, '踩坑库顶部应有整理踩坑库按钮（btn sm）');
    await start.click();
    await tick2();
    assert.equal(A.calls.pitfallStart, 1);
    const panel = pcPanel();
    assert.ok(panel, '应出现整理面板');
    const txt = A.text(panel);
    for (const part of ['整理踩坑库', 'Windows', '合并 1 组', '移入事项 1 张', '目标项目甲', '删除 1 张', '删除卡', '已备份 4 张卡', 'pitfall-2026.json', '非法/冲突']) {
      assert.ok(txt.includes(part), `预览缺少：${part}`);
    }
    assert.ok(txt.includes('已移入事项的结论不会自动撤回'), '必须说明恢复/移入事项的边界');
    const toggle = A.byClass(panel, 'pb-toggle')[0];
    await toggle.click();
    await tick2();
    const txt2 = A.text(pcPanel());
    assert.ok(txt2.includes('并入卡'), '展开后应看到被并入卡标题');
    assert.ok(txt2.includes('→'), '应显示合并前标题 → 合并后标题');
    assert.ok(txt2.includes('保留卡'));
    assertNoBadText('踩坑库整理面板');
  });

  await test('逐批「应用这一批」调用 IPC；应用后状态变已应用且不再显示操作按钮', async () => {
    await openPitfall();
    A.calls.pitfallApply = [];
    A.calls.pitfallStart = 0;
    A.ctx.mem0.startPitfallCleanup = async () => ({ ...pcPreview(), state: baseState({ memories: t9b4Memories }) });
    await A.byClass(A.el('mem-track'), 'btn').find((b) => A.text(b).trim() === '整理踩坑库').click();
    await tick2();
    A.ctx.mem0.applyPitfallCleanupBatch = async (id) => {
      A.calls.pitfallApply.push(id);
      return {
        ok: true,
        preview: pcPreview({ drafts: [pcDraft('applied')], counts: { ready: 0, applied: 1, discarded: 0 } }),
        state: baseState({ memories: t9b4Memories }),
      };
    };
    const apply = pcButton('应用这一批');
    assert.ok(apply, '待应用批次应有「应用这一批」');
    await apply.click();
    await tick2();
    assert.deepEqual(A.calls.pitfallApply, ['run-1-b1']);
    const panel = pcPanel();
    assert.ok(A.text(panel).includes('已应用'));
    assert.equal(pcButton('应用这一批'), undefined, '已应用批次不再显示应用按钮');
  });

  await test('「丢弃」调用 IPC；「全部应用」传当前 runId；「从备份恢复」调恢复 IPC 且取消不报错', async () => {
    await openPitfall();
    A.calls.pitfallDiscard = [];
    A.calls.pitfallApplyAll = [];
    A.calls.pitfallRestore = 0;
    A.ctx.mem0.startPitfallCleanup = async () => ({
      ...pcPreview({ counts: { ready: 2, applied: 0, discarded: 0 } }),
      state: baseState({ memories: t9b4Memories }),
    });
    await A.byClass(A.el('mem-track'), 'btn').find((b) => A.text(b).trim() === '整理踩坑库').click();
    await tick2();
    A.ctx.mem0.discardPitfallCleanupBatch = async (id) => {
      A.calls.pitfallDiscard.push(id);
      return { ok: true, preview: pcPreview({ drafts: [pcDraft('discarded')], counts: { ready: 1, applied: 0, discarded: 1 } }), state: baseState({ memories: t9b4Memories }) };
    };
    await pcButton('丢弃').click();
    await tick2();
    assert.deepEqual(A.calls.pitfallDiscard, ['run-1-b1']);
    assert.ok(A.text(pcPanel()).includes('已丢弃'));

    A.ctx.mem0.applyAllPitfallCleanup = async (runId) => {
      A.calls.pitfallApplyAll.push(runId);
      return { ok: true, applied: 2, preview: pcPreview({ status: 'done', drafts: [pcDraft('applied')], counts: { ready: 0, applied: 1, discarded: 0 } }), state: baseState({ memories: t9b4Memories }) };
    };
    await pcButton('全部应用').click();
    await tick2();
    assert.deepEqual(A.calls.pitfallApplyAll, ['run-1']);

    for (const t of A.byClass(A.ctx.document.body, 'toast')) t.remove();
    A.ctx.mem0.restorePitfallBackup = async () => {
      A.calls.pitfallRestore++;
      return { ok: false, canceled: true };
    };
    await pcButton('从备份恢复').click();
    await tick2();
    assert.equal(A.calls.pitfallRestore, 1);
    assert.equal(A.byClass(A.ctx.document.body, 'toast').filter((n) => A.text(n).includes('恢复失败')).length, 0, '取消恢复不报错');
  });

  section('10j T10-3：记录页多选 / Shift 连选 / 分组全选 / 批量删除确认框');
  const msRowOf = (id, source, title, updatedAt, projectId = null) => ({
    id, source, title, updated_at: updatedAt, created_at: updatedAt - 1000, message_count: 4,
    project_id: projectId, summary: '', decisions_json: '[]', next_step: '', workspace: null, url: null,
    original_title: null, stripped_blocks: 0, ingest_method: 'local',
  });
  const msListCalls = [];
  // 日期分组按「今天 / 昨天」判断，夹具用本机当天 10:00 与昨天 23:00，避免跨天抖动
  const MS_T0 = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })();
  const MS_NOW = MS_T0 + 3600_000 * 10;
  const MS_YESTERDAY = MS_T0 - 3600_000;
  const msRows = () => [
    msRowOf('m1', 'claude-code', '会话一', MS_NOW, 'p1'),
    msRowOf('m2', 'claude-code', '会话二', MS_NOW - 60_000, 'p1'),
    msRowOf('m3', 'dimcode', '会话三', MS_NOW - 120_000, 'p2'),
    msRowOf('m4', 'dimcode', '会话四', MS_YESTERDAY, null),
  ];
  const msSetup = async () => {
    const rows = msRows();
    msListCalls.length = 0;
    A.calls.deleteConversations.length = 0;
    A.ctx.mem0.list = async (opts = {}) => {
      msListCalls.push(opts);
      if (opts.sources && opts.sources.length) return rows.filter((r) => opts.sources.includes(r.source));
      return rows;
    };
    A.ctx.mem0.search = async () => [];
    A.ctx.mem0.read = async (id) => { A.calls.read.push(id); return { id, messages: [] }; };
    A.ctx.mem0.conversationKindCounts = async () => ({ trivial: 0, agentTask: 0 });
    A.ctx.mem0.deleteConversations = async (ids, opts) => {
      A.calls.deleteConversations.push({ ids: ids.slice(), opts });
      return { deleted: ids.length, backupFile: 'deleted-test.json', projects: [], state: null };
    };
    setFullState({ projects: [projectOf({ id: 'p1', name: '事项甲' }), projectOf({ id: 'p2', name: '事项乙' })] });
    // 上一个用例若中途失败可能停在多选态：先退出，保证每个用例从普通列表开始
    const prevBar = msBar();
    const prevCancel = prevBar ? A.all(prevBar).find((b) => b.tag === 'button' && A.text(b) === '取消') : null;
    if (prevCancel) { await prevCancel.click(); await tick2(); }
    A.ev('show("records")');
    await tick2();
    return rows;
  };
  const msBar = () => A.byClass(A.el('list'), 'list-ms-bar')[0];
  const msBtns = (label) => A.all(msBar()).filter((b) => b.tag === 'button' && A.text(b).includes(label));
  const msRowEls = () => A.byClass(A.el('list'), 'li').filter((n) => (n.className || '').split(/\s+/).includes('ms'));
  const enterMs = async () => { await msBtns('多选')[0].click(); await tick2(); };

  await test('多选：默认只有「多选」按钮；进入后行前出现复选框，点行只勾选不打开详情，Shift 连选，取消退出', async () => {
    await msSetup();
    assert.ok(msBar(), '顶部应有多选工具条');
    assert.equal(A.text(msBar()).trim(), '多选');
    assert.equal(msRowEls().length, 0, '默认不是多选态');
    await enterMs();
    const txt = A.text(msBar());
    for (const s of ['已选 0 条', '全选当前列表', '取消', '删除所选']) assert.ok(txt.includes(s), s);
    assert.equal(msRowEls().length, 4, '每条前出现复选框');
    assert.equal(A.byClass(A.el('list'), 'ms-box').length, 4, '4 个行内复选框');
    const readsBefore = A.calls.read.length;
    await msRowEls()[0].click();
    await tick2();
    assert.equal(A.calls.read.length, readsBefore, '点击条目只勾选，不打开详情');
    assert.ok(A.text(msBar()).includes('已选 1 条'), A.text(msBar()));
    assert.ok((msRowEls()[0].className || '').includes('ms-on'), '已勾选高亮');
    const rowsNow = msRowEls();
    await rowsNow[2].dispatch('click', { shiftKey: true, target: rowsNow[2], stopPropagation() {} });
    await tick2();
    assert.ok(A.text(msBar()).includes('已选 3 条'), `Shift 连选 3 条：${A.text(msBar())}`);
    await msBtns('取消')[0].click();
    await tick2();
    assert.equal(A.text(msBar()).trim(), '多选', '取消后退出多选');
    assert.equal(msRowEls().length, 0);
    assertNoBadText('多选模式');
  });


  await test('分组全选：日期组头复选框半选态；「全选当前列表」= 列表全部；切换来源筛选保留已选', async () => {
    await msSetup();
    await enterMs();
    let heads = A.byClass(A.el('list'), 'grp-ms');
    assert.equal(heads.length, 2, '两个日期分组');
    assert.equal(A.byClass(heads[0], 'ms-grp-ck').length, 1, '组头有全选复选框');
    assert.ok(A.text(heads[0]).includes('全选本组'));
    await msRowEls()[0].click();
    await tick2();
    heads = A.byClass(A.el('list'), 'grp-ms');
    const ck1 = A.byClass(heads[0], 'ms-grp-ck')[0];
    assert.equal(ck1.checked, false);
    assert.equal(ck1.indeterminate, true, '本组只选了一部分 → 半选态');
    await ck1.click();
    await tick2();
    const ck1b = A.byClass(A.byClass(A.el('list'), 'grp-ms')[0], 'ms-grp-ck')[0];
    assert.equal(ck1b.checked, true, '点组头全选本组');
    assert.equal(ck1b.indeterminate, false);
    assert.ok(A.text(msBar()).includes('已选 3 条'), A.text(msBar()));
    const ck2 = A.byClass(A.byClass(A.el('list'), 'grp-ms')[1], 'ms-grp-ck')[0];
    assert.equal(ck2.checked, false, '别的分组不受影响');
    assert.equal(A.text(A.byClass(A.el('list'), 'grp-ms')[0]).includes('取消本组'), true);
    await msBtns('全选当前列表')[0].click();
    await tick2();
    assert.ok(A.text(msBar()).includes('已选 4 条'), A.text(msBar()));
    // 来源筛选：DimCode 下重新全选 = 当前筛选结果（含未展开分组里的行）
    msListCalls.length = 0;
    A.ev('state.stats.bySource = { "claude-code": 2, dimcode: 2 }');
    A.ev('renderFilter()');
    const dm = A.byClass(A.el('filter-menu'), 'mi').find((b) => A.text(b).includes('dimcode'));
    assert.ok(dm, '筛选菜单应有 dimcode');
    await dm.click();
    await tick2();
    assert.equal(msListCalls[msListCalls.length - 1].sources.join(','), 'dimcode', '按来源筛选');
    assert.equal(msRowEls().length, 2, '筛选后只剩 2 条');
    assert.ok(A.text(msBar()).includes('已选 4 条'), '切换筛选保留已选');
    await msBtns('全选当前列表')[0].click();
    await tick2();
    assert.ok(A.text(msBar()).includes('已选 2 条'), `筛选下全选 = 筛选结果全部：${A.text(msBar())}`);
    // 还原筛选，避免影响后续用例
    const allSrc = A.byClass(A.el('filter-menu'), 'mi').find((b) => A.text(b).includes('全部来源'));
    await allSrc.click();
    await tick2();
  });


  await test('删除所选：确认框写清条数与文件夹数、默认勾选「不再抓取」；删除后退出多选并刷新列表与 toast', async () => {
    await msSetup();
    await enterMs();
    await msRowEls()[0].click();
    await tick2();
    await msRowEls()[2].click();
    await tick2();
    assert.ok(A.text(msBar()).includes('已选 2 条'), A.text(msBar()));
    await msBtns('删除所选')[0].click();
    await tick2();
    let mask = A.byClass(A.ctx.document.body, 'modal-mask')[0];
    assert.ok(mask, '弹出确认框');
    const txt = A.text(mask);
    assert.ok(txt.includes('将删除 2 条（当前可见 2 条，其他筛选下 0 条），来自 2 个文件夹'), txt);
    assert.ok(txt.includes('以后这些会话有新消息也不再抓取'), txt);
    assert.ok(txt.includes('删除前会自动导出 JSON 备份'), txt);
    const never = A.byClass(mask, 'ms-never')[0];
    assert.ok(never, '有「不再抓取」选项');
    assert.equal(never.checked, true, '默认勾选');
    // 取消勾选 → 走 deleted 墓碑
    never.checked = false;
    const listBefore = msListCalls.length;
    const ok = A.all(mask).find((b) => b.tag === 'button' && A.text(b) === '删除');
    await ok.click();
    await tick2();
    await tick2();
    assert.equal(A.calls.deleteConversations.length, 1);
    assert.equal(A.calls.deleteConversations[0].opts.neverRecapture, false);
    assert.equal(A.calls.deleteConversations[0].ids.slice().sort().join(','), 'm1,m3');
    await waitFor(() => A.byClass(A.ctx.document.body, 'toast').some((n) => A.text(n).includes('已删除 2 条，备份：deleted-test.json')));
    assert.equal(A.byClass(A.ctx.document.body, 'modal-mask').length, 0, '确认后关闭确认框');
    assert.equal(A.text(msBar()).trim(), '多选', '删除后退出多选');
    assert.ok(msListCalls.length > listBefore, '删除后刷新列表');
    // 保留默认勾选 → 走 skipped(manual_delete)
    A.calls.deleteConversations.length = 0;
    await enterMs();
    await msRowEls()[1].click();
    await tick2();
    await msBtns('删除所选')[0].click();
    await tick2();
    mask = A.byClass(A.ctx.document.body, 'modal-mask')[0];
    assert.ok(A.text(mask).includes('将删除 1 条（当前可见 1 条，其他筛选下 0 条），来自 1 个文件夹'), A.text(mask));
    await A.all(mask).find((b) => b.tag === 'button' && A.text(b) === '删除').click();
    await tick2();
    await tick2();
    assert.equal(A.calls.deleteConversations[0].opts.neverRecapture, true, '勾选时写入 skipped');
    assertNoBadText('批量删除确认框');
  });

  await test('T10-fix P3/P10：确认框拆分「当前可见 / 其他筛选下」，只删可见的只删当前列表里的', async () => {
    await msSetup();
    await enterMs();
    await msBtns('全选当前列表')[0].click();
    await tick2();
    assert.ok(A.text(msBar()).includes('已选 4 条 / 可见 4 条'), `工具条：${A.text(msBar())}`);
    // 切到 dimcode（2 条）：已选保留 4 条，但当前可见只剩 2 条
    A.ev('state.stats.bySource = { "claude-code": 2, dimcode: 2 }');
    A.ev('renderFilter()');
    const dm = A.byClass(A.el('filter-menu'), 'mi').find((b) => A.text(b).includes('dimcode'));
    await dm.click();
    await tick2();
    assert.ok(A.text(msBar()).includes('已选 4 条 / 可见 2 条'), `切换筛选后工具条：${A.text(msBar())}`);
    await msBtns('删除所选')[0].click();
    await tick2();
    const mask = A.byClass(A.ctx.document.body, 'modal-mask')[0];
    assert.ok(mask, '弹出确认框');
    assert.ok(A.text(mask).includes('将删除 4 条（当前可见 2 条，其他筛选下 2 条）'), A.text(mask));
    assert.ok(A.text(mask).includes('来自 3 个文件夹'), '文件夹数按选中项自己的归属算');
    const visibleBtn = A.all(mask).find((b) => b.tag === 'button' && A.text(b).includes('只删可见的'));
    assert.ok(visibleBtn, '总数 ≠ 可见数时提供「只删可见的」');
    await visibleBtn.click();
    await tick2();
    await tick2();
    assert.equal(A.calls.deleteConversations.length, 1);
    assert.equal(A.calls.deleteConversations[0].ids.slice().sort().join(','), 'm3,m4', '只删当前筛选下可见的');
    const allSrc = A.byClass(A.el('filter-menu'), 'mi').find((b) => A.text(b).includes('全部来源'));
    await allSrc.click();
    await tick2();
  });

  await test('T10-fix P3：搜索 0 命中时工具条「可见 0」、删除按钮禁用', async () => {
    await msSetup();
    await enterMs();
    await msRowEls()[0].click();
    await tick2();
    A.ev('query = "zzzz-没有这个会话"');
    await A.ev('renderList()');
    await tick2();
    assert.ok(A.text(msBar()).includes('已选 1 条 / 可见 0 条'), `工具条：${A.text(msBar())}`);
    assert.equal(msBtns('删除所选')[0].disabled, true, '可见 0 条时删除按钮禁用');
    assert.equal(msBtns('删除所选').length, 1, '禁用但仍可见');
    A.ev('query = ""');
    await A.ev('renderList()');
    await tick2();
  });

  await test('「⋯」菜单：删除本组全部会话 = 勾选整组后直接弹确认框', async () => {
    await msSetup();
    const more = A.byClass(A.el('list'), 'li-more-btn')[0];
    assert.ok(more, '每条会话应有 ⋯ 按钮');
    await more.click();
    const menu = A.byClass(A.el('list'), 'li-more')[0];
    assert.ok(menu && !(menu.className || '').includes('hidden'), '点 ⋯ 打开菜单');
    const item = A.all(menu).find((b) => b.tag === 'button' && A.text(b).includes('删除本组全部会话'));
    assert.ok(item, '菜单项「删除本组全部会话」');
    await item.click();
    await tick2();
    const mask = A.byClass(A.ctx.document.body, 'modal-mask')[0];
    assert.ok(mask, '直接弹出确认框');
    assert.ok(A.text(mask).includes('将删除 3 条（当前可见 3 条，其他筛选下 0 条），来自 2 个文件夹'), A.text(mask));
    assert.ok(A.text(msBar()).includes('已选 3 条'), '等于勾选整组');
  });

  await test('离开记录页退出多选；再回来是普通列表（已选清空）', async () => {
    await msSetup();
    await enterMs();
    await msRowEls()[0].click();
    await tick2();
    assert.ok(A.text(msBar()).includes('已选 1 条'));
    A.ev('show("settings")');
    await tick2();
    A.ev('show("records")');
    await tick2();
    assert.equal(A.text(msBar()).trim(), '多选', '离开记录页后再回来已退出多选');
    assert.equal(msRowEls().length, 0);
    assert.equal(A.byClass(A.el('list'), 'ms-box').length, 0);
  });

  await test('T10-fix P12：同一规则版本只提示一次；窄栏工具条不换行（图标化 + 短文案）', async () => {
    const body = A.ctx.document.body;
    for (const t of A.byClass(body, 'toast')) t.remove();
    A.ctx.localStorage.removeItem('mem0.classifyNoticeVersion');
    A.subs.classifyNotice({ version: 9, agentTask: 3 });
    await tick2();
    assert.equal(A.byClass(body, 'toast').filter((n) => A.text(n).includes('发现 3 条')).length, 1, '首次提示');
    for (const t of A.byClass(body, 'toast')) t.remove();
    A.subs.classifyNotice({ version: 9, agentTask: 3 });
    await tick2();
    assert.equal(A.byClass(body, 'toast').filter((n) => A.text(n).includes('发现 3 条')).length, 0, '同一版本不重复弹');
    const css = read('src/renderer/memory-clean.css');
    assert.match(css, /\.list-ms-bar\.on \{ flex-wrap: nowrap; \}/);
    assert.match(css, /\.list-ms-bar\.ms-compact \.ms-lbl/);
    assert.match(css, /\.ms-count-short/);
  });

  section('11 主进程 / preload IPC 通道（SPEC 4.4 静态断言）');
  const indexSrc = read('src/main/index.js');
  const preloadSrc = read('src/preload/index.js');
  const ipcMethods = [
    ['state', 'state'], ['list', 'list'], ['search', 'search'], ['read', 'read'],
    ['updateConvMeta', 'updateConvMeta'], ['saveProject', 'saveProject'], ['deleteProject', 'deleteProject'], ['mergeProjects', 'mergeProjects'],
    ['saveMemory', 'saveMemory'], ['moveMemory', 'moveMemory'], ['deleteMemory', 'deleteMemory'],
    ['batchImportMemories', 'batchImportMemories'], ['splitImportText', 'splitImportText'],
    ['saveAiConfig', 'saveAiConfig'], ['testAiConfig', 'testAiConfig'], ['fetchAiModels', 'fetchAiModels'], ['resolveAiModelEfforts', 'resolveAiModelEfforts'], ['organizeOld', 'organizeOld'],
    ['setSkipAgentLogs', 'setSkipAgentLogs'], ['conversationKindCounts', 'conversationKindCounts'], ['previewAgentTaskCleanup', 'previewAgentTaskCleanup'],
    ['cleanupAgentTasks', 'cleanupAgentTasks'], ['listSkippedConversations', 'listSkippedConversations'], ['restoreSkippedConversation', 'restoreSkippedConversation'],
    ['deleteConversations', 'deleteConversations'],
    ['exportMemoryPack', 'exportMemoryPack'], ['importMemoryPack', 'importMemoryPack'],
    ['startPitfallCleanup', 'startPitfallCleanup'], ['pausePitfallCleanup', 'pausePitfallCleanup'],
    ['resumePitfallCleanup', 'resumePitfallCleanup'], ['pitfallCleanupState', 'pitfallCleanupState'],
    ['applyPitfallCleanupBatch', 'applyPitfallCleanupBatch'], ['discardPitfallCleanupBatch', 'discardPitfallCleanupBatch'],
    ['applyAllPitfallCleanup', 'applyAllPitfallCleanup'], ['listPitfallBackups', 'listPitfallBackups'],
    ['restorePitfallBackup', 'restorePitfallBackup'],
  ];
  await test('preload 在 window.mem0 下暴露全部 v4 方法', () => {
    for (const [method] of ipcMethods) {
      assert.match(preloadSrc, new RegExp(`\\b${method}:`), `preload 缺 ${method}`);
    }
    for (const [, channel] of ipcMethods) assert.ok(preloadSrc.includes(`'${channel}'`), channel);
  });
  await test('index.js 注册全部 v4 IPC 通道，且每条都包在 guard(...) 里', () => {
    for (const [, channel] of ipcMethods) {
      assert.ok(indexSrc.includes(`ipcMain.handle('${channel}', guard(`), `通道 ${channel} 未经过 guard`);
    }
  });
  await test('deleteConversations：guard 包裹、透传 { neverRecapture }、preload 暴露（T10-3）', () => {
    const line = indexSrc.split('\n').find((l) => l.includes("ipcMain.handle('deleteConversations'"));
    assert.ok(line, 'index.js 缺 deleteConversations 通道');
    assert.match(line, /guard\(/);
    assert.match(indexSrc, /store\.deleteConversations\(ids, \{ neverRecapture: !!o\.neverRecapture \}\)/);
    assert.match(preloadSrc, /deleteConversations:\s*\(ids, opts\)\s*=>\s*ipcRenderer\.invoke\('deleteConversations', ids, opts\)/);
  });

  await test('fetchAiModels 只读：guard 包裹、调用 aiOrganizer.fetchAiModels，且不调用 saveConfig', () => {
    const line = indexSrc.split('\n').find((l) => l.includes("ipcMain.handle('fetchAiModels'"));
    assert.ok(line, 'index.js 缺 fetchAiModels 通道');
    assert.match(line, /guard\(/);
    assert.match(line, /aiOrganizer\.fetchAiModels\(/);
    assert.ok(!line.includes('saveConfig'), 'fetchAiModels 不得调用 saveConfig');
    assert.match(preloadSrc, /fetchAiModels:\s*call\('fetchAiModels'\)/);
  });
  await test('resolveAiModelEfforts 只读：guard 包裹、调用 aiOrganizer.resolveModelEfforts，且不调用 saveConfig', () => {
    const line = indexSrc.split('\n').find((l) => l.includes("ipcMain.handle('resolveAiModelEfforts'"));
    assert.ok(line, 'index.js 缺 resolveAiModelEfforts 通道');
    assert.match(line, /guard\(/);
    assert.match(line, /aiOrganizer\.resolveModelEfforts\(/);
    assert.ok(!line.includes('saveConfig'), 'resolveAiModelEfforts 不得调用 saveConfig');
    assert.match(preloadSrc, /resolveAiModelEfforts:\s*call\('resolveAiModelEfforts'\)/);
  });
  await test('fullState 扩展 projects / memories / memoryGroups / ai（ai 来自 getPublicState）', () => {
    assert.match(indexSrc, /projects:\s*store\.listProjects\(/);
    assert.match(indexSrc, /memories:\s*store\.listMemories\(/);
    assert.match(indexSrc, /memoryGroups:\s*memoryGroupMeta\(\)/);
    assert.match(indexSrc, /ai:\s*aiOrganizer\s*\?\s*aiOrganizer\.getPublicState\(\)/);
    // getPublicState 是唯一出口：index.js 不得自行拼出 apiKey 字段
    assert.doesNotMatch(indexSrc, /\bapiKey\s*:/);
  });
  await test('autoLaunch 状态并入 state，读取 / 切换 IPC 均经 guard，preload 同步暴露', () => {
    assert.match(indexSrc, /autoLaunch:\s*autoLaunch\.get\(\)/);
    assert.match(indexSrc, /ipcMain\.handle\('getAutoLaunch',\s*guard\(/);
    assert.match(indexSrc, /ipcMain\.handle\('setAutoLaunch',\s*guard\(/);
    assert.match(preloadSrc, /getAutoLaunch:\s*call\('getAutoLaunch'\)/);
    assert.match(preloadSrc, /setAutoLaunch:\s*call\('setAutoLaunch'\)/);
  });
  await test('AiOrganizer 由主进程创建并 start / stop，MCP mutated 与整理完成都会推 changed', () => {
    assert.match(indexSrc, /new AiOrganizer\(\{\s*store,\s*electron\s*\}\)/);
    assert.match(indexSrc, /aiOrganizer\.start\(\)/);
    assert.match(indexSrc, /aiOrganizer\?\.stop\(\)/);
    assert.match(indexSrc, /ev\.on\('mutated',\s*\(\)\s*=>\s*push\('changed',\s*fullState\(\)\)\)/);
    assert.match(indexSrc, /organizer\.organizeConversation\s*=\s*async\s*\(id\)/);
    assert.match(indexSrc, /if \(result\) push\('changed', fullState\(\)\)/);
  });
  await test('记忆包导出 / 导入使用系统保存 / 打开对话框读写 JSON', () => {
    assert.match(indexSrc, /showSave\(\{/);
    assert.match(indexSrc, /showOpen\(\{/);
    assert.match(indexSrc, /fs\.writeFile\(picked\.filePath, JSON\.stringify\(pack, null, 2\), 'utf8'\)/);
    assert.match(indexSrc, /JSON\.parse\(await fs\.readFile\(picked\.filePaths\[0\], 'utf8'\)\)/);
  });

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`);
  try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
