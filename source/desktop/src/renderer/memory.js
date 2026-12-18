'use strict';
/* global mem0, icon, h, $, $$, state, av, srcName, nf, shortTime, fullTime, highlight, renderBody, flashCopied,
   show, openConversation, renderAll, renderList, query, openPops, closePop, fitMenuToWindow */
/**
 * mem0 0.6.0：记忆页、推进事项、记录页事项/备注、首页「正在推进」、设置页 AI 自动整理。
 * 全部数据经 window.mem0.* 异步 IPC 读写 SQLite；不含任何演示数据（空库就是 0 卡 0 事项）。
 * CSP：不写内联样式属性、内联事件或拼接 HTML，动态样式只走 el.style 或 class。
 */
(function () {
  const PITFALL = '踩坑与经验库';
  const NEW_PROJECT = '__new_project__';
  const ui = {
    recMode: localStorage.getItem('mem0.recMode') === 'project' ? 'project' : 'time',
    collapsedGroups: new Set(),
    memSel: { type: 'group', id: null },
    memQuery: '',
    showArchived: false,
    tagFilter: '全部',
    editing: null, // 正在编辑的卡片 id / 'new' / 'project'
    pasteOpen: false,
    pasteDrafts: null,
    settling: false,
    cleanupOpen: false,
    cleanupItems: [],
    cleanupSelected: new Set(),
    skippedItems: [],
    skippedTotal: 0,
    skippedLoaded: false,
    skippedLoading: false,
    showSuperseded: new Set(),
    pitfallExpanded: new Set(), // 踩坑库按主标签分组后，哪些组点了「展开全部」
    pitfallCleanupOpen: false,
    pitfallCleanupData: null,
    pitfallCleanupBusy: false,
    pitfallCleanupExpanded: new Set(),
    pitfallCleanupTimer: null,
    sessOpen: false,
    sumOpen: new Set(),
    sumEdit: null, // 记录页正在编辑标题与摘要的会话 id（与记忆页 editing 分开，互不阻塞刷新）
  };

  // ---------- 小工具 ----------
  const groups = () => (state && state.memoryGroups) || [];
  const memories = () => (state && state.memories) || [];
  const projects = () => (state && state.projects) || [];
  const activeProjects = () => projects().filter((p) => !p.archived).sort((a, b) => b.updatedAt - a.updatedAt);
  const projectById = (id) => projects().find((p) => p.id === id) || null;
  const groupMeta = (id) => groups().find((g) => g.id === id) || { id, icon: 'bulb', copyLabel: '复制本页' };
  const parseList = (v) => { if (Array.isArray(v)) return v; try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch { return []; } };
  const lines = (text) => String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const setState = (s) => { if (s && typeof s === 'object' && s.stats) { state = s; renderAll(); } }; // eslint-disable-line no-global-assign
  const btn = (cls, label, onclick, ico) => h('button', { class: cls, type: 'button', onclick }, ico ? icon(ico) : null, label);
  const field = (label, input) => h('label', { class: 'field' }, h('span', {}, label), input);
  const input = (value, placeholder) => { const el = h('input', { type: 'text', placeholder: placeholder || '' }); el.value = value || ''; return el; };
  const textarea = (value, placeholder, rows) => { const el = h('textarea', { placeholder: placeholder || '', rows: String(rows || 3) }); el.value = value || ''; return el; };

  let toastTimer = null;
  function toast(msg, undoFn) {
    const old = document.querySelector('.toast');
    if (old) old.remove();
    clearTimeout(toastTimer);
    const el = h('div', { class: 'toast', role: 'status' }, h('span', {}, msg),
      undoFn ? h('button', { class: 'toast-undo', type: 'button', onclick: () => { clearTimeout(toastTimer); el.remove(); undoFn(); } }, '撤销') : null);
    document.body.append(el);
    toastTimer = setTimeout(() => el.remove(), undoFn ? 5000 : 2200);
  }

  /** 点外部 / Esc 关闭的小浮层（复用 app.js 的 openPops）；place 用于需要按视口夹取的菜单 */
  function popover(anchorWrap, pop, place) {
    const reflow = () => { try { if (place && !pop.classList.contains('hidden')) place(pop, anchorWrap); } catch { /* 位置算不出来时保持 CSS 默认 */ } };
    const ctl = {
      root: anchorWrap,
      _reflow: null,
      open() {
        pop.classList.remove('hidden'); anchorWrap.classList.add('pop-open'); openPops.add(ctl);
        if (place) {
          if (!ctl._reflow) { ctl._reflow = reflow; window.addEventListener('resize', reflow); window.addEventListener('scroll', reflow, true); }
          reflow();
        }
      },
      close() {
        pop.classList.add('hidden'); anchorWrap.classList.remove('pop-open'); openPops.delete(ctl);
        if (ctl._reflow) { window.removeEventListener('resize', reflow); window.removeEventListener('scroll', reflow, true); ctl._reflow = null; }
      },
      toggle() { if (pop.classList.contains('hidden')) ctl.open(); else ctl.close(); },
    };
    pop.classList.add('hidden');
    return ctl;
  }
  // 所有 .mi 行固定 3 个子元素（勾选 / 图标 / 文字），与 style.css 的 3 列网格一一对应；
  // 没有图标也保留空的 .lg-ico 占位，文字统一进 col 3，禁止再按容器局部改 grid-template-columns。
  const menuItem = (label, onclick, ico, on) => h('button', { class: `mi ${on ? 'on' : ''}`, type: 'button', onclick, title: String(label) },
    h('span', { class: 'ck' }, on ? icon('check') : null),
    h('span', { class: 'lg-ico' }, !on && ico ? icon(ico) : null),
    h('span', { class: 'mi-main' }, h('span', { class: 'mi-label' }, label)));

  async function guarded(fn, okMsg) {
    try { const r = await fn(); if (okMsg) toast(okMsg); return r; } catch (e) { toast(`操作失败：${(e && e.message) || e}`); return null; }
  }

  // ---------- 记录页：按时间 / 按事项 ----------
  function syncModeSeg() { $$('#rec-mode-seg button').forEach((b) => b.classList.toggle('on', b.dataset.rmode === ui.recMode)); }
  $$('#rec-mode-seg button').forEach((b) => b.addEventListener('click', () => {
    ui.recMode = b.dataset.rmode === 'project' ? 'project' : 'time';
    localStorage.setItem('mem0.recMode', ui.recMode);
    syncModeSeg(); renderList();
  }));
  syncModeSeg();

  function liSub(r) {
    const sum = String(r.summary || '').trim();
    const p = r.project_id && ui.recMode === 'time' ? projectById(r.project_id) : null;
    if (!sum && !p) return null;
    return h('div', { class: 'li-sub' },
      p ? h('span', { class: 'mini-pill' }, icon('folder'), p.name) : null,
      sum ? h('span', { class: 'li-sub-txt' }, sum) : null);
  }

  function projectGroups(rows, rowOf) {
    const by = new Map();
    for (const r of rows) {
      const k = r.project_id && projectById(r.project_id) ? r.project_id : '';
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(r);
    }
    const order = [...projects().filter((p) => by.has(p.id)).sort((a, b) => (a.archived - b.archived) || (b.updatedAt - a.updatedAt)).map((p) => p.id)];
    if (by.has('')) order.push('');
    return order.map((k) => {
      const p = k ? projectById(k) : null;
      const collapsed = ui.collapsedGroups.has(k);
      const ids = by.get(k).map((r) => r.id);
      const hd = h('button', { class: `pgrp-hd ${k ? '' : 'unassigned'} ${collapsed ? 'collapsed' : ''}`, type: 'button',
        onclick: () => { if (ui.collapsedGroups.has(k)) ui.collapsedGroups.delete(k); else ui.collapsedGroups.add(k); renderList(); } },
      icon(k ? 'folder' : 'inbox', 'f-ico'), h('span', { class: 'pgrp-name' }, p ? p.name : '未归入事项'),
      h('span', { class: 'pgrp-cnt' }, String(by.get(k).length)), icon('down', 'pgrp-chev'));
      // T10-3：多选模式下组头加「全选本组」复选框（半选态由 app.js 计算）；折叠组也整组可选
      const box = window.mem0Ms && window.mem0Ms.groupBox ? window.mem0Ms.groupBox(ids) : null;
      return h('div', { class: 'pgrp-wrap' },
        h('div', { class: 'pgrp-hdrow' }, box, hd),
        collapsed ? null : h('div', { class: 'pgrp-items' }, ...by.get(k).map((r) => rowOf(r, ids))));
    });
  }
  function listCount(n) { const el = $('#rec-count-hint'); if (el) el.textContent = n ? `${nf.format(n)} 个` : ''; }

  // ---------- 记录页详情：事项胶囊 / 改标题 / 摘要卡 / 降噪提示 ----------
  async function updateMeta(conv, patch, msg) {
    const r = await guarded(() => mem0.updateConvMeta(conv.id, patch), msg);
    if (!r) return;
    setState(r.state);
    renderList();
    openConversation(conv.id, []);
  }

  function projectChip(conv) {
    const p = conv.project_id ? projectById(conv.project_id) : null;
    const wrap = h('span', { class: 'chip-wrap' });
    const newIn = input('', '新事项名称');
    const pop = h('div', { class: 'pop menu chip-pop' },
      ...activeProjects().map((x) => menuItem(x.name, () => { ctl.close(); updateMeta(conv, { projectId: x.id }, `已归入「${x.name}」`); }, 'folder', p && p.id === x.id)),
      p ? menuItem('移出事项', () => { ctl.close(); updateMeta(conv, { projectId: null }, '已移出事项'); }, 'close') : null,
      h('div', { class: 'sep', role: 'separator' }),
      h('div', { class: 'pop-inline-input' }, newIn, h('button', { type: 'button', onclick: async () => {
        const name = newIn.value.trim(); if (!name) return;
        ctl.close();
        const r = await guarded(() => mem0.saveProject({ name, state: '推进中', workspace: conv.workspace || null }));
        if (r && r.project) updateMeta(conv, { projectId: r.project.id }, `已新建并归入「${name}」`);
      } }, '新建')));
    const ctl = popover(wrap, pop, (node, anchor) => fitMenuToWindow(node, anchor, { width: 300 }));
    wrap.append(h('button', { class: `meta-chip ${p ? '' : 'empty'}`, type: 'button', title: p ? `归入推进事项：${p.name}` : '归入推进事项', onclick: () => ctl.toggle() },
      icon('folder'), h('span', { class: 'meta-chip-txt' }, p ? p.name : '归入事项'), icon('down', 'chev-d')), pop);
    return wrap;
  }

  function hasNote(conv) {
    return Boolean(String(conv.summary || '').trim() || parseList(conv.decisions_json).length || String(conv.next_step || '').trim());
  }
  const isEditing = (conv) => ui.sumEdit === conv.id;
  function toggleEdit(conv) { ui.sumEdit = isEditing(conv) ? null : conv.id; openConversation(conv.id, []); }

  // 会话摘要（对齐 v4 .sum-card）：无摘要整块不渲染；有摘要默认单行收起，点开可展开 / 编辑
  // 手动改标题 / 摘要 / 归属只在库里静默置 *_locked，界面不出现任何锁标或说明
  function summaryCard(conv) {
    const sum = String(conv.summary || '').trim();
    const decisions = parseList(conv.decisions_json);
    const next = String(conv.next_step || '').trim();
    if (isEditing(conv)) {
      const tIn = input(conv.title || '', '会话标题');
      const pSel = h('select', {}, h('option', { value: '' }, '不关联事项'),
        ...projects().filter((x) => !x.archived || x.id === conv.project_id).map((x) => h('option', { value: x.id }, x.name)));
      pSel.value = conv.project_id || '';
      const sIn = textarea(sum, '可选：一两句话说清这次对话做了什么；留空则不显示会话摘要', 3);
      const dIn = textarea(decisions.join('\n'), '可选，每行一条拍板结论', 3);
      const nIn = input(next, '可选，无待办可留空');
      const save = () => {
        const title = tIn.value.trim();
        if (!title) { toast('会话标题不能为空'); return; }
        const patch = { summary: sIn.value.trim(), decisions: lines(dIn.value), nextStep: nIn.value.trim() };
        if (title !== (conv.title || '')) patch.title = title;
        if ((pSel.value || null) !== (conv.project_id || null)) patch.projectId = pSel.value || null;
        ui.sumEdit = null;
        if (patch.summary || patch.decisions.length || patch.nextStep) ui.sumOpen.add(conv.id); else ui.sumOpen.delete(conv.id);
        updateMeta(conv, patch, '已保存会话信息');
      };
      return h('section', { class: 'sum-card', 'aria-label': '编辑标题与会话摘要' },
        h('div', { class: 'sum-hd' }, icon('spark', 'sum-hd-ico'), h('span', { class: 'sum-hd-title' }, '编辑会话标题与摘要')),
        h('div', { class: 'edit-form' },
          h('div', { class: 'edit-row2' }, field('会话标题', tIn), field('关联事项', pSel)),
          field('会话摘要（留空则不显示）', sIn), field('关键结论（每行一条，可选）', dIn), field('下一步待办（可选）', nIn),
          h('div', { class: 'edit-foot' },
            btn('btn', '取消', () => { ui.sumEdit = null; openConversation(conv.id, []); }),
            btn('btn pri', '保存', save))));
    }
    if (!sum && !decisions.length && !next) return null;
    const open = ui.sumOpen.has(conv.id);
    const toggleOpen = () => { if (open) ui.sumOpen.delete(conv.id); else ui.sumOpen.add(conv.id); openConversation(conv.id, []); };
    if (!open) {
      return h('section', { class: 'sum-card collapsed', 'aria-label': '会话摘要（默认收起，点击展开）', onclick: toggleOpen },
        h('div', { class: 'sum-hd' }, icon('spark', 'sum-hd-ico'), h('span', { class: 'sum-hd-title' }, '会话摘要'),
          h('span', { class: 'sum-collapse-preview' }, sum || decisions[0] || `待办：${next}`),
          h('div', { class: 'sum-actions' }, btn('quiet-btn', '展开', (e) => { e.stopPropagation(); toggleOpen(); }, 'down'))));
    }
    return h('section', { class: 'sum-card', 'aria-label': '会话摘要' },
      h('div', { class: 'sum-hd' }, icon('spark', 'sum-hd-ico'), h('span', { class: 'sum-hd-title' }, '会话摘要'),
        h('div', { class: 'sum-actions' },
          btn('quiet-btn', '编辑', (e) => { e.stopPropagation(); toggleEdit(conv); }, 'edit'),
          btn('quiet-btn', '收起', (e) => { e.stopPropagation(); toggleOpen(); }, 'up'))),
      sum ? h('p', { class: 'sum-body' }, sum) : null,
      decisions.length || next ? h('div', { class: 'sum-points' },
        ...decisions.map((d) => h('div', { class: 'sum-pt' }, icon('check'), h('span', {}, d))),
        next ? h('div', { class: 'sum-pt next' }, icon('arrowRight'), h('span', {}, `待办：${next}`)) : null) : null);
  }

  function denoiseBar(conv) {
    const stripped = Number(conv.stripped_blocks) || 0;
    return stripped > 0 ? h('div', { class: 'denoise-bar' }, icon('filter'), h('span', {}, `入库时已自动剥离 ${nf.format(stripped)} 处工具回显、思考过程与系统注入，完整保留下方问答正文`)) : null;
  }

  /** 记录页详情所需的 v4 部件，由 app.js 组装进头部 / meta 行 / 正文上方 */
  function detailParts(conv) {
    return {
      hasNote: hasNote(conv),
      editing: isEditing(conv),
      toggleEdit: () => toggleEdit(conv),
      projectChip: projectChip(conv),
      summaryCard: summaryCard(conv),
      denoiseBar: denoiseBar(conv),
    };
  }

  // ---------- 首页：正在推进 ----------
  function renderHomeProjects() {
    const list = $('#home-projects');
    const hd = $('#home-projects-hd');
    if (!list) return;
    const act = activeProjects().slice(0, 3);
    if (hd) hd.classList.toggle('hidden', !act.length);
    fill(list, ...act.map((p) => h('div', { class: 'card clickable work-card', onclick: () => openMemory({ type: 'project', id: p.id }) },
      h('div', { class: 'work-top' }, h('span', { class: 'work-title' }, p.name), p.state ? h('span', { class: 'state-pill accent' }, p.state) : null, icon('chevron', 'chev')),
      p.progress ? h('div', { class: 'work-prog' }, p.progress) : null,
      h('div', { class: 'work-foot' }, p.nextStep ? h('span', {}, `下一步：${p.nextStep}`) : h('span', {}, `更新于 ${fullTime(p.updatedAt)}`)))));
  }
  const allProjBtn = $('#btn-all-projects');
  if (allProjBtn) allProjBtn.addEventListener('click', () => { const p = activeProjects()[0]; openMemory(p ? { type: 'project', id: p.id } : { type: 'group', id: null }); });

  // ---------- 记忆页 ----------
  function openMemory(sel) {
    ui.memSel = sel; ui.memQuery = ''; ui.editing = null; ui.pasteOpen = false; ui.settling = false; ui.sessOpen = false;
    const q = $('#mem-q'); if (q) q.value = '';
    show('memory');
  }
  function selectNav(sel) { ui.memSel = sel; ui.editing = null; ui.pasteOpen = false; ui.pasteDrafts = null; ui.settling = false; ui.sessOpen = false; renderMemory(); }

  const memQ = $('#mem-q');
  let memDebounce = null;
  if (memQ) memQ.addEventListener('input', (e) => { clearTimeout(memDebounce); memDebounce = setTimeout(() => { ui.memQuery = e.target.value.trim(); renderMemory(); }, 150); });

  function renderMemory() {
    if (!state || !$('#mem-nav')) return;
    if (ui.memSel.type === 'project' && !projectById(ui.memSel.id)) ui.memSel = { type: 'group', id: null };
    if (ui.memSel.type === 'group' && !groups().some((g) => g.id === ui.memSel.id)) ui.memSel = { type: 'group', id: groups()[0] ? groups()[0].id : null };
    renderNav();
    renderDetail();
  }

  function renderNav() {
    const searching = !!ui.memQuery;
    const sel = ui.memSel;
    const out = [h('div', { class: 'mem-sec-hd' }, h('span', {}, '关于我与经验'))];
    for (const g of groups()) {
      const cnt = memories().filter((m) => m.group === g.id).length;
      out.push(h('button', { class: `mnav-btn ${!searching && sel.type === 'group' && sel.id === g.id ? 'on' : ''}`, type: 'button', onclick: () => selectNav({ type: 'group', id: g.id }) },
        icon(g.icon), h('span', { class: 'mnav-txt' }, g.id), h('span', { class: `mnav-cnt ${cnt ? '' : 'zero'}` }, String(cnt))));
    }
    out.push(h('div', { class: 'mem-sec-hd' }, h('span', {}, '推进事项'), btn('mem-sec-add', '新建', () => selectNav({ type: 'new-project' }), 'plus')));
    const act = activeProjects();
    const arch = projects().filter((p) => p.archived).sort((a, b) => b.updatedAt - a.updatedAt);
    if (!act.length && !arch.length) out.push(h('div', { class: 'sub mnav-empty' }, '还没有推进事项'));
    const projBtn = (p) => h('button', { class: `mnav-btn ${!searching && sel.type === 'project' && sel.id === p.id ? 'on' : ''}`, type: 'button', onclick: () => selectNav({ type: 'project', id: p.id }) },
      h('span', { class: `mnav-dot ${p.archived ? 'archived' : ''}` }), h('span', { class: 'mnav-txt' }, p.name));
    out.push(...act.map(projBtn));
    if (arch.length) {
      const open = ui.showArchived || (sel.type === 'project' && arch.some((p) => p.id === sel.id));
      out.push(h('button', { class: 'mnav-arch-toggle', type: 'button', onclick: () => { ui.showArchived = !open; renderNav(); } }, icon(open ? 'down' : 'chevron'), h('span', {}, `已结项归档 (${arch.length})`)));
      if (open) out.push(...arch.map(projBtn));
    }
    fill($('#mem-nav'), ...out);
  }

  function renderDetail() {
    const track = $('#mem-track');
    if (ui.memQuery) fill(track, ...searchView());
    else if (ui.memSel.type === 'new-project') fill(track, ...newProjectView());
    else if (ui.memSel.type === 'project') fill(track, ...projectView(projectById(ui.memSel.id)));
    else fill(track, ...groupView(ui.memSel.id || (groups()[0] && groups()[0].id)));
  }

  function flash(selector) {
    requestAnimationFrame(() => {
      const el = document.querySelector(selector);
      if (!el) return;
      el.scrollIntoView({ block: 'center' });
      el.classList.add('card-flash');
      setTimeout(() => el.classList.remove('card-flash'), 1400);
    });
  }

  // ----- 搜索 -----
  function searchView() {
    const terms = ui.memQuery.split(/\s+/).filter(Boolean);
    const low = terms.map((t) => t.toLowerCase());
    const hit = (hay) => { const s = String(hay || '').toLowerCase(); return low.every((t) => s.includes(t)); };
    const cards = memories().filter((m) => hit([m.group, m.title, m.body, ...(m.tags || []), m.superseded].join(' ')));
    const projs = projects().filter((p) => hit([p.name, p.state, p.progress, ...(p.decisions || []), ...(p.rejected || []), p.nextStep, p.workspace].join(' ')));
    const total = cards.length + projs.length;
    const out = [h('div', { class: 'mem-head' },
      h('div', { class: 'mem-head-left' }, h('h1', {}, '搜索结果'), h('span', { class: `state-pill ${total ? 'accent' : ''}` }, `命中 ${total} 项`)),
      h('div', { class: 'mem-head-acts' }, btn('btn sm', '清空返回', () => { ui.memQuery = ''; $('#mem-q').value = ''; renderMemory(); }, 'close')))];
    if (!total) { out.push(h('div', { class: 'empty' }, `没有包含「${ui.memQuery}」的记忆卡或推进事项`)); return out; }
    const card = (onclick, ...kids) => h('div', { class: 'search-hit-card', role: 'button', tabindex: '0', onclick,
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onclick(); } } }, ...kids);
    if (cards.length) {
      out.push(h('div', { class: 'search-sec-hd' }, h('span', {}, `关于我与经验 (${cards.length})`)));
      out.push(h('div', { class: 'search-hit-list' }, ...cards.map((m) => card(() => {
        ui.memQuery = ''; $('#mem-q').value = ''; ui.tagFilter = '全部';
        selectNav({ type: 'group', id: m.group }); flash(`.topic-card[data-mid="${CSS.escape(m.id)}"]`);
      },
      h('div', { class: 'search-hit-top' }, h('span', { class: 'mini-pill neutral' }, icon(groupMeta(m.group).icon), m.group),
        h('span', { class: 'search-hit-title' }, highlight(m.title, terms)), ...(m.tags || []).map((t) => h('span', { class: 'topic-tag' }, t)),
        h('span', { class: 'search-hit-jump' }, '直达模块 ›')),
      h('div', { class: 'topic-body' }, renderBody(m.body || '', terms, true))))));
    }
    if (projs.length) {
      out.push(h('div', { class: 'search-sec-hd' }, h('span', {}, `推进事项 (${projs.length})`)));
      out.push(h('div', { class: 'search-hit-list' }, ...projs.map((p) => card(() => {
        ui.memQuery = ''; $('#mem-q').value = ''; if (p.archived) ui.showArchived = true;
        selectNav({ type: 'project', id: p.id }); flash('.brief-card');
      },
      h('div', { class: 'search-hit-top' }, h('span', { class: 'search-hit-title' }, highlight(p.name, terms)),
        p.state ? h('span', { class: `state-pill ${p.archived ? '' : 'accent'}` }, p.archived ? `已结项 · ${p.state}` : p.state) : null,
        h('span', { class: 'search-hit-jump' }, '查看事项 ›')),
      p.workspace ? h('div', { class: 'search-hit-ws' }, p.workspace) : null,
      p.progress ? h('p', { class: 'brief-prog' }, highlight(p.progress, terms)) : null))));
    }
    return out;
  }

  // ----- 常驻分组 -----
  function groupMd(gid, list) {
    return [`# ${gid}`, ...list.map((m) => `\n## ${m.title}${(m.tags || []).length ? `\n\n标签：${m.tags.join('、')}` : ''}\n\n${m.body || ''}`)].join('\n');
  }

  function cardEditor(gid, m) {
    const tIn = input(m ? m.title : '', '卡片标题，例如：Windows 下 node:sqlite 读纳秒列报错');
    const bIn = textarea(m ? m.body : '', '正文，支持 Markdown', 5);
    const tags = new Set(m ? m.tags || [] : []);
    const isPitfall = gid === PITFALL;
    const tagRow = isPitfall ? tagPicker(tags) : null;
    const tagsIn = isPitfall ? null : input((m ? m.tags || [] : []).join('、'), '标签，用顿号或逗号分隔（可选）');
    const save = async () => {
      const title = tIn.value.trim();
      if (!title) { tIn.focus(); return; }
      const tagList = isPitfall ? [...tags] : tagsIn.value.split(/[、,，\s]+/).map((s) => s.trim()).filter(Boolean);
      const r = await guarded(() => mem0.saveMemory({ id: m ? m.id : undefined, group: gid, title, body: bIn.value, tags: tagList, sourceIds: m ? m.sourceIds : [], originLabel: m ? m.originLabel : '手动录入' }), m ? '已保存' : '已新增卡片');
      if (!r) return;
      ui.editing = null; setState(r.state); renderMemory();
      if (r.id) flash(`.topic-card[data-mid="${CSS.escape(r.id)}"]`);
    };
    return h('div', { class: m ? 'edit-form mt0' : 'prof-add-box' },
      m ? null : h('div', { class: 'paste-bar' }, h('span', { class: 'paste-bar-title' }, icon('plus'), `新增到「${gid}」`)),
      h('div', { class: 'edit-form mt0' }, field('标题', tIn), field('正文', bIn), isPitfall ? field('标签', tagRow) : field('标签', tagsIn),
        h('div', { class: 'edit-foot' }, btn('btn', '取消', () => { ui.editing = null; renderDetail(); }), btn('btn pri', '保存', save))));
  }

  function tagPicker(tags) {
    const meta = groupMeta(PITFALL);
    const all = [...new Set([...(meta.presetTags || []), ...memories().filter((x) => x.group === PITFALL).flatMap((x) => x.tags || []), ...tags])];
    const row = h('div', { class: 'tag-pick-row' });
    const custom = h('input', { class: 'tag-custom-in', type: 'text', placeholder: '自定义标签，回车添加' });
    const draw = () => fill(row, ...all.map((t) => h('button', { class: `tag-pick-chip ${tags.has(t) ? 'on' : ''}`, type: 'button',
      onclick: () => { if (tags.has(t)) tags.delete(t); else tags.add(t); draw(); } }, t)), custom);
    custom.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const t = custom.value.trim(); if (!t) return;
      if (!all.includes(t)) all.push(t);
      tags.add(t); custom.value = ''; draw(); custom.focus();
    });
    draw();
    return row;
  }

  async function removeCard(m) {
    const r = await guarded(() => mem0.deleteMemory(m.id));
    if (!r) return;
    const snap = r.memory && r.memory.id ? r.memory : r;
    setState(r.state); renderMemory();
    toast(`已删除「${m.title}」`, async () => {
      const back = await guarded(() => mem0.saveMemory({
        id: snap.id || m.id, group: snap.group || m.group, title: snap.title || m.title, body: snap.body, tags: snap.tags,
        sourceIds: snap.sourceIds, originLabel: snap.originLabel, superseded: snap.superseded,
        sortOrder: snap.sortOrder, createdAt: snap.createdAt,
      }), '已恢复');
      if (back) { setState(back.state); renderMemory(); }
    });
  }
  async function moveCard(m, patch, msg) {
    const r = await guarded(() => mem0.moveMemory(m.id, patch), msg);
    if (r) { setState(r.state); renderMemory(); flash(`.topic-card[data-mid="${CSS.escape(m.id)}"]`); }
  }

  function sourceJump(m) {
    const ids = (m.sourceIds || []).filter(Boolean);
    if (!ids.length) return null;
    if (ids.length === 1) return btn('src-jump', '查看来源会话', () => jumpToConversation(ids[0]), 'arrowRight');
    const wrap = h('span', { class: 'rel-inline' });
    const pop = h('div', { class: 'pop menu src-pop pop-up' }, ...ids.map((id, i) => menuItem(`来源会话 ${i + 1}`, () => { ctl.close(); jumpToConversation(id); }, 'chat')));
    const ctl = popover(wrap, pop);
    wrap.append(btn('src-jump', `${ids.length} 个来源会话`, () => ctl.toggle(), 'arrowRight'), pop);
    return wrap;
  }
  function jumpToConversation(id) { show('records'); openConversation(id, []); }

  function topicCard(m, scopeIds, idx) {
    if (ui.editing === m.id) return h('div', { class: 'topic-card', 'data-mid': m.id }, cardEditor(m.group, m));
    const moveWrap = h('span', { class: 'rel-inline' });
    const movePop = h('div', { class: 'pop menu src-pop pop-right' },
      ...groups().filter((g) => g.id !== m.group).map((g) => menuItem(`移到「${g.id}」`, () => { moveCtl.close(); moveCard(m, { targetGroup: g.id }, `已移到「${g.id}」`); }, g.icon)));
    const moveCtl = popover(moveWrap, movePop);
    moveWrap.append(h('button', { class: 'card-act-btn ico-only', type: 'button', title: '移到其它分组', onclick: () => moveCtl.toggle() }, icon('swap')), movePop);
    const supOpen = ui.showSuperseded.has(m.id);
    return h('div', { class: 'topic-card', 'data-mid': m.id },
      h('div', { class: 'topic-hd' },
        h('div', { class: 'topic-hd-left' }, h('span', { class: 'topic-title' }, m.title), ...(m.tags || []).map((t) => h('span', { class: 'topic-tag' }, t))),
        h('div', { class: 'topic-acts' },
          h('button', { class: 'card-act-btn ico-only', type: 'button', title: '上移', disabled: idx === 0, onclick: () => moveCard(m, { delta: -1, scopeIds }) }, icon('arrowUp')),
          h('button', { class: 'card-act-btn ico-only', type: 'button', title: '下移', disabled: idx === scopeIds.length - 1, onclick: () => moveCard(m, { delta: 1, scopeIds }) }, icon('down')),
          moveWrap,
          h('button', { class: 'card-act-btn ico-only', type: 'button', title: '编辑', onclick: () => { ui.editing = m.id; renderDetail(); } }, icon('edit')),
          h('button', { class: 'card-act-btn ico-only danger', type: 'button', title: '删除', onclick: () => removeCard(m) }, icon('trash')))),
      h('div', { class: 'topic-body' }, renderBody(m.body || '', [], true)),
      h('div', { class: 'topic-foot' },
        h('span', {}, m.originLabel || '手动录入'), h('span', { class: 'dotsep' }, '·'), h('span', {}, `更新于 ${fullTime(m.updatedAt)}`),
        sourceJump(m),
        m.superseded ? h('button', { class: 'superseded-toggle', type: 'button', onclick: () => { if (supOpen) ui.showSuperseded.delete(m.id); else ui.showSuperseded.add(m.id); renderDetail(); } }, icon('clock'), supOpen ? '收起旧版' : '查看旧版') : null),
      m.superseded && supOpen ? h('div', { class: 'topic-superseded-box' }, `旧版：${m.superseded}`) : null);
  }

  /**
   * 踩坑库分组：主标签由主进程 listMemories 统一给出（避免前端维护第二份枚举/别名表）。
   * 组按张数倒序，「其他」永远最后；组内按 updatedAt 倒序。
   */
  function pitfallGroupBuckets(list) {
    const map = new Map();
    for (const m of list) {
      const tag = m.primaryTag || '其他';
      if (!map.has(tag)) map.set(tag, []);
      map.get(tag).push(m);
    }
    const buckets = [...map.entries()].map(([tag, cards]) => [
      tag,
      cards.slice().sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)),
    ]);
    return buckets.sort((a, b) => {
      if (a[0] === '其他' && b[0] !== '其他') return 1;
      if (b[0] === '其他' && a[0] !== '其他') return -1;
      if (b[1].length !== a[1].length) return b[1].length - a[1].length;
      return String(a[0]).localeCompare(String(b[0]), 'zh');
    });
  }

  /** 踩坑库分组视图：每组默认 3 条，可展开/收起；复用现有 topicCard 与配色。 */
  function pitfallGroupedView(list) {
    const out = [];
    for (const [tag, cards] of pitfallGroupBuckets(list)) {
      const expanded = ui.pitfallExpanded.has(tag);
      const visible = expanded ? cards : cards.slice(0, 3);
      const scopeIds = cards.map((m) => m.id);
      out.push(h('section', { class: 'pitfall-group', 'data-tag': tag },
        h('div', { class: 'pitfall-group-hd' },
          h('span', { class: 'pitfall-group-name' }, tag),
          h('span', { class: 'pitfall-group-cnt' }, `${cards.length} 张`)),
        h('div', { class: 'topic-list' }, ...visible.map((m, i) => topicCard(m, scopeIds, i))),
        cards.length > 3
          ? h('button', {
            class: 'quiet-btn pitfall-expand',
            type: 'button',
            onclick: () => {
              if (ui.pitfallExpanded.has(tag)) ui.pitfallExpanded.delete(tag);
              else ui.pitfallExpanded.add(tag);
              renderDetail();
            },
          }, expanded ? '收起' : `展开全部 ${cards.length} 条`)
          : null));
    }
    return out;
  }

  // ----- T9b-5：整理旧踩坑库（备份 / 后台草稿 / 预览逐批应用 / 从备份恢复） -----
  function pitfallCleanupStatusText(d) {
    const data = d || {};
    const counts = data.counts || {};
    const ready = Number(counts.ready) || 0;
    const total = Number(data.batchTotal) || (Array.isArray(data.drafts) ? data.drafts.length : 0);
    const done = Number(data.processed) || (Array.isArray(data.drafts) ? data.drafts.length : 0);
    if (data.status === 'running') return `整理中 · ${done}/${total || '?'} 批`;
    if (data.status === 'paused') return '已暂停 · 可继续整理';
    if (data.status === 'preview') return `待预览 · ${ready} 批可应用`;
    if (data.status === 'done') return '已完成';
    if (data.status === 'empty') return '没有可整理的踩坑卡';
    if (data.status === 'aborted') return '已中止';
    if (data.status === 'unconfigured') return '未配置 AI';
    return '尚未开始';
  }

  function stopPitfallCleanupPoll() {
    if (ui.pitfallCleanupTimer) { clearTimeout(ui.pitfallCleanupTimer); ui.pitfallCleanupTimer = null; }
  }

  async function fetchPitfallCleanup() {
    try { return await mem0.pitfallCleanupState(); } catch { return null; }
  }

  function schedulePitfallCleanupPoll() {
    stopPitfallCleanupPoll();
    if (!ui.pitfallCleanupOpen) return;
    const d = ui.pitfallCleanupData;
    if (!d || d.status !== 'running') return;
    ui.pitfallCleanupTimer = setTimeout(async () => {
      const next = await fetchPitfallCleanup();
      if (next) ui.pitfallCleanupData = next;
      if (ui.pitfallCleanupOpen) renderDetail();
      schedulePitfallCleanupPoll();
    }, 1200);
  }

  async function startPitfallCleanup() {
    if (ui.pitfallCleanupBusy) return;
    ui.pitfallCleanupBusy = true;
    ui.pitfallCleanupOpen = true;
    ui.pitfallCleanupData = { status: 'running', drafts: [], counts: {}, notes: [], batchTotal: 0, processed: 0 };
    renderDetail();
    try {
      const r = await mem0.startPitfallCleanup();
      if (r && r.state) setState(r.state);
      if (r) ui.pitfallCleanupData = r;
      if (r && r.ok === false && r.error) toast(r.error);
      else if (r && r.status === 'empty') toast('没有可整理的踩坑卡');
      else toast('已开始整理踩坑库，可随时停止并预览');
    } catch (e) {
      toast(`操作失败：${(e && e.message) || e}`);
    } finally {
      ui.pitfallCleanupBusy = false;
      if (ui.pitfallCleanupOpen) renderDetail();
      schedulePitfallCleanupPoll();
    }
  }

  async function pausePitfallCleanup() {
    try {
      const r = await mem0.pausePitfallCleanup();
      if (r && r.state) setState(r.state);
      if (r) ui.pitfallCleanupData = r;
      toast('已请求暂停，当前批次结束后进入预览');
    } catch (e) {
      toast(`操作失败：${(e && e.message) || e}`);
    }
    if (ui.pitfallCleanupOpen) renderDetail();
    schedulePitfallCleanupPoll();
  }

  async function resumePitfallCleanup() {
    if (ui.pitfallCleanupBusy) return;
    ui.pitfallCleanupBusy = true;
    try {
      const r = await mem0.resumePitfallCleanup();
      if (r && r.state) setState(r.state);
      if (r) ui.pitfallCleanupData = r;
      if (r && r.ok === false && r.error) toast(r.error);
      else toast('继续整理踩坑库');
    } catch (e) {
      toast(`操作失败：${(e && e.message) || e}`);
    } finally {
      ui.pitfallCleanupBusy = false;
      if (ui.pitfallCleanupOpen) renderDetail();
      schedulePitfallCleanupPoll();
    }
  }

  async function applyPitfallCleanupBatch(batchId, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await mem0.applyPitfallCleanupBatch(batchId);
      if (r && r.state) setState(r.state);
      if (r && r.preview) ui.pitfallCleanupData = r.preview;
      if (r && r.stale) toast('该批卡片已被修改，本批未应用；请重新整理');
      else if (r && r.ok) toast('已应用这一批');
      else toast('这一批未应用');
    } catch (e) {
      toast(`操作失败：${(e && e.message) || e}`);
    }
    if (ui.pitfallCleanupOpen) renderDetail();
  }

  async function discardPitfallCleanupBatch(batchId, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await mem0.discardPitfallCleanupBatch(batchId);
      if (r && r.state) setState(r.state);
      if (r && r.preview) ui.pitfallCleanupData = r.preview;
      toast('已丢弃这一批');
    } catch (e) {
      toast(`操作失败：${(e && e.message) || e}`);
    }
    if (ui.pitfallCleanupOpen) renderDetail();
  }

  async function applyAllPitfallCleanup(btn) {
    if (btn) btn.disabled = true;
    const runId = ui.pitfallCleanupData && ui.pitfallCleanupData.runId;
    try {
      const r = await mem0.applyAllPitfallCleanup(runId);
      if (r && r.state) setState(r.state);
      if (r && r.preview) ui.pitfallCleanupData = r.preview;
      if (r && r.stale) toast(`已应用 ${r.applied} 批，${r.stale} 批因卡片被修改未应用`);
      else if (r && r.failed) toast(`已应用 ${r.applied} 批，${r.failed} 批失败`);
      else toast(`已应用 ${r && r.applied ? r.applied : 0} 批`);
    } catch (e) {
      toast(`操作失败：${(e && e.message) || e}`);
    }
    if (ui.pitfallCleanupOpen) renderDetail();
  }

  async function restorePitfallBackup() {
    try {
      const r = await mem0.restorePitfallBackup();
      if (!r) return;
      if (r.state) setState(r.state);
      if (r.canceled) return;
      if (r.ok) {
        ui.pitfallCleanupOpen = true;
        toast(`已从备份恢复 ${r.restored} 张踩坑卡`);
      } else {
        toast(r.error || '恢复失败');
      }
    } catch (e) {
      toast(`操作失败：${(e && e.message) || e}`);
    }
    if (ui.pitfallCleanupOpen) renderDetail();
  }

  function pitfallCleanupPanel() {
    const d = ui.pitfallCleanupData || { status: 'idle', drafts: [], counts: {}, notes: [] };
    const drafts = Array.isArray(d.drafts) ? d.drafts : [];
    const counts = d.counts || {};
    const totals = {
      ready: Number(counts.ready) || drafts.filter((x) => x.status === 'ready').length,
      applied: Number(counts.applied) || 0,
      discarded: Number(counts.discarded) || 0,
    };
    const backupName = d.backupFile ? String(d.backupFile).split(/[\\/]/).pop() : '';
    const acts = [];
    if (d.status === 'running') acts.push(btn('quiet-btn', '停止并预览', pausePitfallCleanup, 'clock'));
    if (d.status === 'paused') acts.push(btn('btn sm', '继续整理', resumePitfallCleanup, 'refresh'));
    if (totals.ready > 0) acts.push(btn('btn sm', '全部应用', (e) => applyAllPitfallCleanup(e.currentTarget)));
    acts.push(btn('quiet-btn', '从备份恢复', restorePitfallBackup, 'undo'));
    acts.push(btn('quiet-btn', '关闭', () => { ui.pitfallCleanupOpen = false; stopPitfallCleanupPoll(); renderDetail(); }, 'close'));

    const children = [
      h('div', { class: 'pc-head' },
        h('div', { class: 'pc-head-left' },
          h('span', { class: 'pc-title' }, '整理踩坑库'),
          h('span', { class: `state-pill ${d.status === 'running' ? 'accent' : ''}` }, pitfallCleanupStatusText(d))),
        h('div', { class: 'pc-acts' }, ...acts)),
      h('div', { class: 'pc-meta' },
        backupName ? `已备份 ${Number(d.cardCount) || 0} 张卡：${backupName}` : '开始前会先导出完整记忆包备份，回读校验通过才继续。',
        h('span', { class: 'pc-restore-note' }, '从备份恢复只覆盖「踩坑与经验库」分组；已移入事项的结论不会自动撤回。')),
    ];
    if (d.error) children.push(h('div', { class: 'pc-error' }, d.error));
    for (const note of Array.isArray(d.notes) ? d.notes : []) children.push(h('div', { class: 'pc-note' }, note));
    if (!drafts.length) {
      children.push(h('div', { class: 'empty pc-empty' }, d.status === 'idle'
        ? '点「整理踩坑库」开始：先备份，再按主标签分桶，逐批生成合并/移入事项/删除草稿，确认后才写库。'
        : (d.status === 'running' ? '正在分桶与生成第一批草稿…' : '本轮没有待处理批次。')));
      children.push(h('div', { class: 'pc-foot' }, h('span', { class: 'pc-hint' }, '整理只动「踩坑与经验库」；不会删除任何会话或事项。')));
      return h('div', { class: 'pitfall-cleanup-panel' }, ...children);
    }
    for (const batch of drafts) children.push(pitfallCleanupBatchCard(batch, totals));
    children.push(h('div', { class: 'pc-foot' }, h('span', { class: 'pc-hint' }, `待应用 ${totals.ready} 批 · 已应用 ${totals.applied} 批 · 已丢弃 ${totals.discarded} 批`)));
    return h('div', { class: 'pitfall-cleanup-panel' }, ...children);
  }

  function pitfallCleanupBatchCard(draft, totals) {
    const ready = draft.status === 'ready';
    const statusLabel = draft.status === 'applied' ? '已应用' : draft.status === 'discarded' ? '已丢弃' : '待应用';
    const expanded = ui.pitfallCleanupExpanded.has(draft.batchId);
    const parts = [h('div', { class: 'pb-head' },
      h('span', { class: 'pb-bucket' }, draft.bucket || '其他'),
      h('span', { class: 'pb-count' }, `${Number(draft.cardCount) || 0} 张`),
      h('span', { class: `pb-status ${draft.status}` }, statusLabel))];
    const merge = Array.isArray(draft.merge) ? draft.merge : [];
    if (merge.length) {
      parts.push(h('button', {
        class: 'quiet-btn pb-toggle',
        type: 'button',
        onclick: () => {
          if (ui.pitfallCleanupExpanded.has(draft.batchId)) ui.pitfallCleanupExpanded.delete(draft.batchId);
          else ui.pitfallCleanupExpanded.add(draft.batchId);
          renderDetail();
        },
      }, expanded ? '收起合并明细' : `合并 ${merge.length} 组`));
      if (expanded) {
        parts.push(h('div', { class: 'pb-merge' }, ...merge.map((m) => h('div', { class: 'pb-merge-item' },
          h('span', { class: 'pb-before' }, (m.mergeTitles || []).join('、') || '（无并入卡）'),
          h('span', { class: 'pb-arrow' }, ' → '),
          h('span', { class: 'pb-after' }, m.keepTitle || '（保留卡）')))));
      }
    }
    const toProject = Array.isArray(draft.toProject) ? draft.toProject : [];
    if (toProject.length) {
      parts.push(h('div', { class: 'pb-project' },
        h('div', { class: 'pb-sec' }, `移入事项 ${toProject.length} 张`),
        ...toProject.map((t) => h('div', { class: 'pb-row' }, `${t.title || t.id} → ${t.projectName || t.projectId || ''}`))));
    }
    const dels = Array.isArray(draft.delete) ? draft.delete : [];
    if (dels.length) {
      parts.push(h('div', { class: 'pb-delete' },
        h('div', { class: 'pb-sec' }, `删除 ${dels.length} 张`),
        ...dels.map((x) => h('div', { class: 'pb-row' }, x.title || x.id))));
    }
    if (Array.isArray(draft.conflicts) && draft.conflicts.length) {
      parts.push(h('div', { class: 'pb-conflicts' }, `另有 ${draft.conflicts.length} 条非法/冲突 id 已丢弃（merge > toProject > delete 优先）`));
    }
    if (ready) {
      parts.push(h('div', { class: 'pb-foot' },
        btn('btn sm', '应用这一批', (e) => applyPitfallCleanupBatch(draft.batchId, e.currentTarget)),
        btn('quiet-btn', '丢弃', (e) => discardPitfallCleanupBatch(draft.batchId, e.currentTarget))));
    }
    return h('div', { class: 'pitfall-batch', 'data-batch': draft.batchId, 'data-status': draft.status }, ...parts);
  }

  function groupView(gid) {
    if (!gid) return [h('div', { class: 'empty' }, '记忆分组未就绪')];
    const meta = groupMeta(gid);
    const all = memories().filter((m) => m.group === gid);
    const isPitfall = gid === PITFALL;
    const tagCounts = new Map();
    if (isPitfall) for (const m of all) for (const t of m.tags || []) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    if (isPitfall && ui.tagFilter !== '全部' && !tagCounts.has(ui.tagFilter)) ui.tagFilter = '全部';
    const shown = isPitfall && ui.tagFilter !== '全部' ? all.filter((m) => (m.tags || []).includes(ui.tagFilter)) : all;
    const copyBtn = h('button', { class: 'head-copy-btn', type: 'button', disabled: !all.length }, icon('copy'), meta.copyLabel || '复制本页');
    copyBtn.addEventListener('click', async () => { await mem0.copy(groupMd(gid, all)); copyBtn.classList.add('done'); setTimeout(() => copyBtn.classList.remove('done'), 1400); });
    const out = [h('div', { class: 'mem-head' },
      h('div', { class: 'mem-head-left' }, h('h1', {}, gid), h('span', { class: 'state-pill' }, `${all.length} 张卡片`)),
      h('div', { class: 'mem-head-acts' },
        isPitfall ? h('button', { class: 'btn sm', type: 'button', onclick: startPitfallCleanup }, icon('spark'), '整理踩坑库') : null,
        isPitfall ? h('button', { class: 'quiet-btn', type: 'button', onclick: restorePitfallBackup }, icon('undo'), '从备份恢复') : null,
        h('button', { class: `btn sm ${ui.pasteOpen ? 'active' : ''}`, type: 'button', onclick: () => { ui.pasteOpen = !ui.pasteOpen; ui.pasteDrafts = null; ui.editing = null; renderDetail(); } }, icon('import'), '粘贴导入'),
        h('button', { class: `btn sm ${ui.editing === 'new' ? 'active' : ''}`, type: 'button', onclick: () => { ui.editing = ui.editing === 'new' ? null : 'new'; ui.pasteOpen = false; renderDetail(); } }, icon('plus'), '新增卡片'),
        copyBtn))];
    if (isPitfall && ui.pitfallCleanupOpen) out.push(pitfallCleanupPanel());
    if (isPitfall && tagCounts.size) {
      const pill = (t, n) => h('button', { class: `tag-pill ${ui.tagFilter === t ? 'on' : ''}`, type: 'button', onclick: () => { ui.tagFilter = t; renderDetail(); } }, t, h('span', { class: 'tag-pill-cnt' }, String(n)));
      out.push(h('div', { class: 'tag-filter-bar' }, pill('全部', all.length), ...[...tagCounts].sort((a, b) => b[1] - a[1]).map(([t, n]) => pill(t, n))));
    }
    if (ui.pasteOpen) out.push(pastePanel(gid));
    if (ui.editing === 'new') out.push(cardEditor(gid, null));
    if (!all.length && ui.editing !== 'new' && !ui.pasteOpen) {
      out.push(h('div', { class: 'empty' }, isPitfall
        ? '还没有经验卡。开启 AI 自动整理后，排障结论会自动沉淀到这里；也可以手动新增或粘贴导入。'
        : '还没有卡片。可以手动新增，或把已有的说明文档粘贴导入。'));
    }
    const scopeIds = shown.map((m) => m.id);
    if (shown.length) {
      // 搜索已有独立平铺视图；标签筛选有值时也直接平铺，只有「全部」才按主标签分组
      if (isPitfall && ui.tagFilter === '全部') out.push(...pitfallGroupedView(shown));
      else out.push(h('div', { class: 'topic-list' }, ...shown.map((m, i) => topicCard(m, scopeIds, i))));
    }
    return out;
  }

  // ----- 粘贴导入（AI 拆卡，失败/未启用时本地确定性拆分） -----
  function pastePanel(gid) {
    const raw = h('textarea', { class: 'paste-raw-in', placeholder: '把一段说明、笔记或 Markdown 粘贴到这里，按空行、标题或列表项拆成多张卡片，确认后再写入。' });
    const splitBtn = h('button', { class: 'btn pri', type: 'button' }, '拆成卡片预览');
    const sample = () => { raw.value = '## 回复风格\n先给结论，再给理由；代码改动附上验证命令。\n\n## 开发环境\nWindows 11 + PowerShell，Node 24，包管理用 npm。\n\n## 排障习惯\n先复现再修，修完补一条回归测试。'; };
    splitBtn.addEventListener('click', async () => {
      const text = raw.value.trim(); if (!text) { raw.focus(); return; }
      splitBtn.disabled = true; splitBtn.textContent = state.ai && state.ai.enabled ? 'AI 拆卡中…' : '拆分中…';
      const drafts = await guarded(() => mem0.splitImportText(text, gid));
      splitBtn.disabled = false; splitBtn.textContent = '拆成卡片预览';
      ui.pasteDrafts = (Array.isArray(drafts) ? drafts : []).map((d) => ({ on: true, title: d.title || '', body: d.body || '', target: d.target || gid }));
      if (!ui.pasteDrafts.length) toast('没有拆出可用的卡片');
      renderDetail();
    });
    const box = h('div', { class: 'paste-import-box' },
      h('div', { class: 'paste-bar' }, h('span', { class: 'paste-bar-title' }, icon('import'), '粘贴导入'),
        h('span', { class: 'paste-bar-acts' }, btn('btn sm', '填入示例文本', sample), btn('btn sm', '关闭', () => { ui.pasteOpen = false; ui.pasteDrafts = null; renderDetail(); }, 'close'))));
    if (!ui.pasteDrafts) { box.append(raw, h('div', { class: 'paste-split-row' }, splitBtn)); return box; }
    const targets = [...groups().map((g) => [g.id, g.id]), [NEW_PROJECT, '新建推进事项']];
    const list = h('div', { class: 'import-pv-list' }, ...ui.pasteDrafts.map((d) => {
      const ck = h('input', { class: 'import-pv-ck', type: 'checkbox', checked: d.on });
      const tIn = h('input', { class: 'import-pv-title', type: 'text' }); tIn.value = d.title;
      const bIn = h('textarea', { class: 'import-pv-body', rows: '3' }); bIn.value = d.body;
      const sel = h('select', { class: 'inbox-sel' }, ...targets.map(([v, l]) => { const o = h('option', { value: v }, l); if (v === d.target) o.selected = true; return o; }));
      const card = h('div', { class: `import-pv-card ${d.on ? '' : 'off'}` }, h('div', { class: 'import-pv-top' }, ck, tIn, sel), bIn);
      ck.addEventListener('change', () => { d.on = ck.checked; card.classList.toggle('off', !d.on); });
      tIn.addEventListener('input', () => { d.title = tIn.value; });
      bIn.addEventListener('input', () => { d.body = bIn.value; });
      sel.addEventListener('change', () => { d.target = sel.value; });
      return card;
    }));
    const commit = async () => {
      const items = ui.pasteDrafts.filter((d) => d.on && (d.title.trim() || d.body.trim())).map((d) => ({ target: d.target, title: d.title.trim(), body: d.body }));
      if (!items.length) { toast('没有勾选要导入的卡片'); return; }
      const r = await guarded(() => mem0.batchImportMemories(items));
      if (!r) return;
      ui.pasteOpen = false; ui.pasteDrafts = null;
      setState(r.state); renderMemory();
      toast(`已导入 ${r.importedMemories || 0} 张卡片${r.importedProjects ? `、${r.importedProjects} 个事项` : ''}`);
    };
    box.append(list, h('div', { class: 'paste-split-row' }, btn('btn', '重新粘贴', () => { ui.pasteDrafts = null; renderDetail(); }), btn('btn pri', '确认导入', commit)));
    return box;
  }

  // ----- 推进事项 -----
  function projectForm(p, onDone) {
    const nIn = input(p ? p.name : '', '例如：个人主页改版');
    const sIn = input(p ? p.state : '推进中', '推进中 / 卡住 / 待验收');
    const wIn = input(p ? p.workspace || '' : '', '可选：本机工作区目录，匹配的会话会自动归入');
    const prIn = textarea(p ? p.progress : '', '目前做到哪了', 3);
    const dIn = textarea(p ? (p.decisions || []).join('\n') : '', '已拍板的结论，一行一条', 3);
    const rIn = textarea(p ? (p.rejected || []).join('\n') : '', '试过但否决的方案，一行一条', 2);
    const xIn = input(p ? p.nextStep : '', '下一步要做什么');
    const save = async () => {
      const name = nIn.value.trim(); if (!name) { nIn.focus(); return; }
      const r = await guarded(() => mem0.saveProject({ id: p ? p.id : undefined, name, state: sIn.value.trim() || '推进中', workspace: wIn.value.trim() || null,
        progress: prIn.value.trim(), decisions: lines(dIn.value), rejected: lines(rIn.value), nextStep: xIn.value.trim(), archived: p ? p.archived : false }), p ? '已保存' : '已新建事项');
      if (r && r.project) { setState(r.state); onDone(r.project); }
    };
    return h('div', { class: 'brief-card' }, h('div', { class: 'edit-form mt0' },
      h('div', { class: 'edit-row2 edit-row-asym' }, field('状态', sIn), field('名称', nIn)),
      field('工作区目录', wIn), field('当前进展', prIn), field('已拍板结论', dIn), field('已否决方案', rIn), field('下一步', xIn),
      h('div', { class: 'edit-foot' }, btn('btn', '取消', () => onDone(null)), btn('btn pri', '保存', save))));
  }

  function newProjectView() {
    return [h('div', { class: 'mem-head' }, h('div', { class: 'mem-head-left' }, h('h1', {}, '新建推进事项'))),
      projectForm(null, (proj) => { if (proj) selectNav({ type: 'project', id: proj.id }); else selectNav({ type: 'group', id: groups()[0] && groups()[0].id }); })];
  }

  function briefMd(p) {
    const out = [`# ${p.name}`, '', `状态：${p.state || ''}${p.archived ? '（已结项）' : ''}`];
    if (p.workspace) out.push(`工作区：${p.workspace}`);
    if (p.progress) out.push('', '## 当前进展', p.progress);
    if ((p.decisions || []).length) out.push('', '## 已拍板结论', ...p.decisions.map((d) => `- ${d}`));
    if ((p.rejected || []).length) out.push('', '## 已否决方案', ...p.rejected.map((d) => `- ${d}`));
    if (p.nextStep) out.push('', '## 下一步', p.nextStep);
    return out.join('\n');
  }

  async function setArchived(p, archived, settleCards) {
    const r = await guarded(() => mem0.saveProject({ id: p.id, name: p.name, state: p.state, workspace: p.workspace, progress: p.progress, decisions: p.decisions, rejected: p.rejected, nextStep: p.nextStep, archived, settleCards }),
      archived ? `「${p.name}」已结项${settleCards && settleCards.length ? `，沉淀 ${settleCards.length} 张卡片` : ''}` : '已恢复为推进中');
    if (r) { ui.settling = false; if (archived) ui.showArchived = true; setState(r.state); renderMemory(); }
  }

  function settleBox(p) {
    const picks = [...(p.decisions || []).map((t) => ({ t, on: true, group: PITFALL })), ...(p.rejected || []).map((t) => ({ t: `已否决：${t}`, on: false, group: PITFALL }))];
    const boxes = [];
    const allChecked = () => picks.length > 0 && picks.every((x) => x.on);
    let toggleBtn = null;
    // 文案按当前实际状态：全部已勾 →「全不选」，否则 →「全选」
    const syncToggle = () => { if (toggleBtn) fill(toggleBtn, allChecked() ? '全不选' : '全选'); };
    const toggleAll = () => {
      const next = !allChecked();
      picks.forEach((x, i) => { x.on = next; if (boxes[i]) boxes[i].checked = next; });
      syncToggle();
    };
    toggleBtn = picks.length ? h('button', { class: 'quiet-btn', type: 'button', onclick: toggleAll }, '全选') : null;
    const rows = picks.map((x, i) => {
      const ck = h('input', { class: 'import-pv-ck', type: 'checkbox', checked: x.on });
      boxes[i] = ck;
      const sel = h('select', { class: 'inbox-sel' }, ...groups().map((g) => { const o = h('option', { value: g.id }, g.id); if (g.id === x.group) o.selected = true; return o; }));
      ck.addEventListener('change', () => { x.on = ck.checked; syncToggle(); });
      sel.addEventListener('change', () => { x.group = sel.value; });
      return h('div', { class: 'settle-row' }, h('div', { class: 'settle-row-main' }, ck, h('span', { class: 'settle-row-txt', onclick: () => { ck.checked = !ck.checked; x.on = ck.checked; syncToggle(); } }, x.t)),
        h('div', { class: 'settle-row-extra' }, h('span', { class: 'sub' }, '存到'), sel));
    });
    syncToggle();
    const confirm = () => setArchived(p, true, picks.filter((x) => x.on).map((x) => ({ group: x.group, title: x.t.slice(0, 80), body: `${x.t}\n\n（来自推进事项「${p.name}」结项沉淀）`, originLabel: '结项沉淀' })));
    return h('div', { class: 'archive-settle-box' },
      h('div', { class: 'settle-hd' }, icon('archive'), '结项前，顺手把结论沉淀成长期卡片？', toggleBtn ? h('div', { class: 'sum-actions' }, toggleBtn) : null),
      picks.length ? h('div', { class: 'settle-list' }, ...rows) : h('div', { class: 'sub' }, '这个事项还没有拍板结论，直接结项即可。'),
      h('div', { class: 'edit-foot' }, btn('btn', '取消', () => { ui.settling = false; renderDetail(); }), btn('btn', '只结项不沉淀', () => setArchived(p, true, [])), btn('btn pri', '确认结项', confirm)));
  }

  function sessionsFold(p) {
    const bar = h('div', { class: 'psess-fold-bar' }, h('div', { class: 'psess-fold-hd' }, h('span', { class: 'psess-fold-summary' }, '正在读取关联会话…')));
    mem0.list({ projectId: p.id, limit: 300 }).then((rows) => {
      if (!bar.isConnected && rows === undefined) return;
      const srcs = [...new Set(rows.map((r) => r.source))].slice(0, 4);
      const hd = h('div', { class: 'psess-fold-hd' },
        h('div', { class: 'psess-fold-left' }, h('span', { class: 'av-stack' }, ...srcs.map((s) => av(s, 'xs'))),
          h('span', { class: 'psess-fold-summary' }, rows.length ? `${rows.length} 个关联会话 · ${srcs.map(srcName).join('、')}` : '还没有关联会话：在「记录」页把会话归入这个事项，或填写工作区目录自动归入')),
        rows.length ? h('div', { class: 'psess-fold-acts' },
          btn('quiet-btn', ui.sessOpen ? '收起' : '展开', () => { ui.sessOpen = !ui.sessOpen; renderDetail(); }, ui.sessOpen ? 'up' : 'down'),
          btn('quiet-btn', '在记录页查看', () => { localStorage.setItem('mem0.recMode', 'project'); ui.recMode = 'project'; syncModeSeg(); show('records'); }, 'chat')) : null);
      fill(bar, ...[hd, ui.sessOpen && rows.length ? h('div', { class: 'psess-mini-list' }, ...rows.map((r) => h('div', { class: 'psess-mini-row' }, av(r.source, 'xs'),
        h('button', { class: 'psess-mini-title', type: 'button', onclick: () => jumpToConversation(r.id) }, r.title || '(无标题)'),
        h('span', { class: 'psess-mini-meta' }, shortTime(r.updated_at))))) : null].filter(Boolean));
    }).catch(() => {});
    return bar;
  }

  // 合并确认用：结论归一化（trim + 去末尾句号/分号）后统计目标 + 源的去重总数
  const mergeTextKey = (v) => String(v == null ? '' : v).trim().replace(/[。；;.]+$/, '').trim();
  function mergedDecisionTotal(target, source) {
    const seen = new Set();
    for (const v of [...(target.decisions || []), ...(source.decisions || [])]) {
      const k = mergeTextKey(v);
      if (k && !seen.has(k)) seen.add(k);
    }
    return seen.size;
  }

  /** 合并确认前精确统计源事项名下会话数（list 单页上限 500，分页取完） */
  async function countProjectConversations(projectId) {
    let total = 0;
    let offset = 0;
    for (;;) {
      const chunk = await mem0.list({ projectId, limit: 500, offset });
      if (!Array.isArray(chunk) || !chunk.length) break;
      total += chunk.length;
      if (chunk.length < 500 || total > 100000) break;
      offset += chunk.length;
    }
    return total;
  }

  function projectView(p) {
    if (!p) return [h('div', { class: 'empty' }, '这个事项已被删除')];
    if (ui.editing === 'project') return [h('div', { class: 'mem-head' }, h('div', { class: 'mem-head-left' }, h('h1', {}, `编辑「${p.name}」`))), projectForm(p, () => { ui.editing = null; renderMemory(); })];
    const copyBtn = h('button', { class: 'head-copy-btn', type: 'button' }, icon('copy'), '复制简报');
    copyBtn.addEventListener('click', async () => { await mem0.copy(briefMd(p)); copyBtn.classList.add('done'); setTimeout(() => copyBtn.classList.remove('done'), 1400); });
    const del = async () => {
      if (!window.confirm(`删除推进事项「${p.name}」？关联的会话会保留，只是不再归入任何事项。`)) return;
      const r = await guarded(() => mem0.deleteProject(p.id), '已删除事项');
      if (r) { setState(r.state); selectNav({ type: 'group', id: groups()[0] && groups()[0].id }); }
    };
    // 「合并到…」：只列其他未结项事项，按更新时间倒序；确认前算好会话数与结论数
    const mergeTargets = activeProjects().filter((x) => x.id !== p.id);
    const mergeWrap = h('span', { class: 'chip-wrap' });
    const runMerge = async (target) => {
      let count = 0;
      try { count = await countProjectConversations(p.id); } catch { count = 0; }
      const merged = mergedDecisionTotal(p, target);
      let msg = `把「${p.name}」合并到「${target.name}」？将迁移 ${count} 个会话、合并 ${merged} 条结论，原事项会被删除，操作不可撤销。`;
      const wsKey = (v) => String(v || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (p.workspace && target.workspace && wsKey(p.workspace) !== wsKey(target.workspace)) msg += ' 将保留目标事项的工作区。';
      if (!window.confirm(msg)) return;
      const r = await guarded(() => mem0.mergeProjects(p.id, target.id));
      if (r) { setState(r.state); selectNav({ type: 'project', id: target.id }); toast(`已合并到「${target.name}」`); }
    };
    const mergePop = h('div', { class: 'pop menu chip-pop pop-right' },
      mergeTargets.length ? mergeTargets.map((x) => menuItem(x.name, () => { mergeCtl.close(); runMerge(x); }, 'folder')) : h('div', { class: 'gh' }, '没有其他未结项事项'));
    const mergeCtl = popover(mergeWrap, mergePop, (node, anchor) => fitMenuToWindow(node, anchor, { width: 320 }));
    mergeWrap.append(btn('btn sm', '合并到…', () => mergeCtl.toggle(), 'arrowRight'), mergePop);
    const wsBtn = p.workspace ? h('button', { class: 'ws-copy-btn', type: 'button', title: '复制路径' }, icon('copy'), '复制') : null;
    if (wsBtn) wsBtn.addEventListener('click', flashCopied(wsBtn, p.workspace));
    const out = [h('div', { class: 'mem-head tight-mb' },
      h('div', { class: 'mem-head-left' }, h('h1', {}, p.name), h('span', { class: `state-pill ${p.archived ? '' : 'accent'}` }, p.archived ? `已结项 · ${p.state || ''}` : (p.state || '推进中'))),
      h('div', { class: 'mem-head-acts' },
        btn('btn sm', '编辑', () => { ui.editing = 'project'; renderDetail(); }, 'edit'),
        p.archived ? btn('btn sm', '恢复推进', () => setArchived(p, false)) : btn(`btn sm ${ui.settling ? 'active' : ''}`, '结项', () => { ui.settling = !ui.settling; renderDetail(); }, 'archive'),
        p.archived ? null : mergeWrap,
        btn('btn sm', '删除', del, 'trash'), copyBtn)),
    h('div', { class: 'proj-meta-line' }, h('span', {}, `更新于 ${fullTime(p.updatedAt)}`),
      p.workspace ? h('span', { class: 'dotsep' }, '·') : null, p.workspace ? h('code', { class: 'proj-ws-code', title: p.workspace }, p.workspace) : null, wsBtn)];
    if (ui.settling && !p.archived) out.push(settleBox(p));
    const empty = !p.progress && !(p.decisions || []).length && !(p.rejected || []).length && !p.nextStep;
    out.push(h('div', { class: 'brief-card' },
      h('div', { class: 'brief-sec-lbl' }, '当前进展'),
      h('p', { class: 'brief-prog' }, p.progress || (empty ? '还没有写进展。点「编辑」补上，或开启 AI 自动整理后由关联会话自动更新。' : '—')),
      (p.decisions || []).length ? h('div', { class: 'brief-sec' }, h('div', { class: 'brief-sec-lbl' }, '已拍板结论'), ...p.decisions.map((d) => h('div', { class: 'sum-pt' }, icon('check'), h('span', {}, d)))) : null,
      (p.rejected || []).length ? h('div', { class: 'brief-sec' }, h('div', { class: 'brief-sec-lbl' }, '已否决方案'), ...p.rejected.map((d) => h('div', { class: 'sum-pt rejected' }, icon('ban'), h('span', {}, d)))) : null,
      p.nextStep ? h('div', { class: 'brief-sec' }, h('div', { class: 'brief-sec-lbl' }, '下一步'), h('div', { class: 'sum-pt next' }, icon('arrowRight'), h('span', {}, p.nextStep))) : null));
    out.push(sessionsFold(p));
    return out;
  }

  // ---------- 设置页：AI 自动整理 ----------
  const aiDraft = {
    provider: null, baseUrl: '', model: '', apiKey: '', apiMode: 'chat_completions',
    reasoningEffort: '', efforts: null, effortsModel: '', effortsKey: '', // 当前模型的原生档位（null 未知 / [] 显式无档位）
    effortOpen: false, // 无档位模型的「自定义档位」是否展开
    effortsCache: new Map(), // `${provider}::${origin}::${model}` → efforts
    showKey: false, testing: false, testMsg: '',
    models: null, modelsLoading: false, modelFilter: '', // [获取模型] 的本次草稿缓存，绝不落库
  };
  /** 推理档位本地记忆（AC4.3）：按 `${provider}::${origin}::${model}` 记，LRU 上限 50 条 */
  const AI_EFFORT_MEMORY_KEY = 'mem0.aiEffortMemory';
  const AI_EFFORT_MEMORY_LIMIT = 50;
  /** 选这些档位时提示后台耗时与 Token 消耗更多（只提示，不阻拦） */
  const AI_HIGH_EFFORTS = ['high', 'xhigh', 'max', 'ultra'];
  const PRESETS = [
    { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', needKey: true },
    { id: 'gemini', label: 'Gemini Flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', needKey: true },
    { id: 'openai', label: 'OpenAI 兼容 / 中转', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', needKey: true },
    { id: 'ollama', label: '本地 Ollama（免 Key）', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', needKey: false },
  ];

  /* AI_ENDPOINT_PURE_BEGIN
   * 接口地址纯函数：与主进程 src/main/ai-organizer.js 的 buildEndpoint / buildModelsUrl / apiModeFromBaseUrl 同规则。
   * 渲染层是 sandbox: true 的隔离环境（preload 无法 require），这里保留一份等价实现供 URL 预览与协议对齐实时调用；
   * test/independent.js 用同一组用例校验两处结果一致，防止规则漂移。
   */
  const AI_MODES = ['chat_completions', 'responses'];
  const AI_MODE_SUFFIX = { chat_completions: '/chat/completions', responses: '/responses' };
  /** 仅支持 Chat Completions 的内置预设：点这些胶囊必定切回 chat_completions（AC2.3） */
  const AI_CHAT_ONLY_PRESETS = ['deepseek', 'gemini', 'ollama'];

  function aiMode(mode, fallback) {
    if (AI_MODES.includes(mode)) return mode;
    return AI_MODES.includes(fallback) ? fallback : 'chat_completions';
  }
  /** 解析接口地址（new URL() 之前剥离末尾 `#` 锁定标记），非法地址返回 null */
  function aiParseBase(baseUrl) {
    let s = String(baseUrl == null ? '' : baseUrl).trim();
    if (!s) return null;
    const locked = /#$/.test(s);
    if (locked) s = s.slice(0, -1).trim();
    if (!s) return null;
    let u;
    try { u = new URL(s); } catch { return null; }
    if (!/^https?:$/i.test(u.protocol)) return null;
    u.hash = '';
    return { locked, url: u, path: u.pathname.replace(/\/+$/, '') };
  }
  /** 剥离路径末尾已有的 /chat/completions 或 /responses */
  function aiStripSuffix(path) {
    const p = String(path == null ? '' : path);
    if (/\/chat\/completions$/i.test(p)) return p.slice(0, -AI_MODE_SUFFIX.chat_completions.length);
    if (/\/responses$/i.test(p)) return p.slice(0, -AI_MODE_SUFFIX.responses.length);
    return p;
  }
  /** 最终请求 URL：末尾 `#` 锁定 / 裸域名补 /v1 / 已有路径先剥协议后缀再补当前后缀 */
  function aiEndpointUrl(baseUrl, mode) {
    const suffix = AI_MODE_SUFFIX[aiMode(mode)];
    const parsed = aiParseBase(baseUrl);
    if (!parsed) return '';
    const isRoot = !parsed.path || parsed.path === '/';
    if (parsed.locked) {
      if (isRoot) parsed.url.pathname = suffix;
    } else if (isRoot) {
      parsed.url.pathname = `/v1${suffix}`;
    } else {
      parsed.url.pathname = `${aiStripSuffix(parsed.path)}${suffix}`;
    }
    return parsed.url.toString();
  }
  /** 站点同源（协议 + 主机 + 端口），非法地址返回空串 */
  function aiOrigin(baseUrl) {
    const parsed = aiParseBase(baseUrl);
    return parsed ? parsed.url.origin : '';
  }
  /** 按地址后缀自动对齐协议：/responses → responses，/chat/completions → chat，其它保持当前模式 */
  function aiModeFromUrl(baseUrl, fallback) {
    const current = aiMode(fallback);
    const parsed = aiParseBase(baseUrl);
    if (!parsed) return current;
    if (/\/responses$/i.test(parsed.path)) return 'responses';
    if (/\/chat\/completions$/i.test(parsed.path)) return 'chat_completions';
    return current;
  }
  /** 预设胶囊：DeepSeek / Gemini Flash / 本地 Ollama 切回 chat_completions，其它预设保持 */
  function aiModeForPreset(id, fallback) {
    return AI_CHAT_ONLY_PRESETS.includes(String(id == null ? '' : id)) ? 'chat_completions' : aiMode(fallback);
  }
  /** 模型自带端点类型对齐：仅 openai-response → responses，仅 openai → chat，未返回类型绝不猜 */
  function aiModeFromModelTypes(types, fallback) {
    const list = (Array.isArray(types) ? types : [])
      .map((t) => String(t == null ? '' : t).trim().toLowerCase()).filter(Boolean);
    const hasChat = list.includes('openai');
    const hasResponses = list.includes('openai-response');
    if (hasResponses && !hasChat) return 'responses';
    if (hasChat && !hasResponses) return 'chat_completions';
    return aiMode(fallback);
  }
  /* AI_ENDPOINT_PURE_END */

  /* AI_EFFORT_MEMORY_BEGIN
   * 推理档位记忆（AC4.3）：按 `${provider}::${origin}::${model}` 记忆用户选过的档位，
   * LRU 上限 50 条；只存本机 localStorage，绝不写数据库与主进程配置。
   */
  function aiEffortKey(provider, baseUrl, model) {
    return `${String(provider == null ? '' : provider)}::${aiOrigin(baseUrl)}::${String(model == null ? '' : model).trim()}`;
  }
  function aiEffortMemoryLoad() {
    try {
      const raw = localStorage.getItem(AI_EFFORT_MEMORY_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((x) => x && typeof x.k === 'string' && typeof x.v === 'string');
    } catch {
      return [];
    }
  }
  function aiEffortMemorySave(list) {
    try { localStorage.setItem(AI_EFFORT_MEMORY_KEY, JSON.stringify(list.slice(-AI_EFFORT_MEMORY_LIMIT))); } catch { /* 存储不可用时只影响记忆，不影响使用 */ }
  }
  /** 读取记忆（命中即刷新 LRU 顺序）；没有记录返回空串 */
  function aiEffortMemoryGet(key) {
    if (!key) return '';
    const list = aiEffortMemoryLoad();
    const i = list.findIndex((x) => x.k === key);
    if (i < 0) return '';
    const [hit] = list.splice(i, 1);
    list.push(hit);
    aiEffortMemorySave(list);
    return hit.v;
  }
  /** 写入记忆（空串 = 删除该模型的记忆），超过 50 条淘汰最久未用的 */
  function aiEffortMemorySet(key, value) {
    if (!key) return;
    const list = aiEffortMemoryLoad().filter((x) => x.k !== key);
    if (value) list.push({ k: key, v: String(value) });
    aiEffortMemorySave(list);
  }
  /* AI_EFFORT_MEMORY_END */

  function aiCfg() {
    const ai = (state && state.ai) || {};
    if (aiDraft.provider === null) {
      aiDraft.provider = ai.provider || 'deepseek';
      aiDraft.baseUrl = ai.baseUrl || '';
      aiDraft.model = ai.model || '';
      aiDraft.apiMode = aiMode(ai.apiMode);
      aiDraft.reasoningEffort = typeof ai.reasoningEffort === 'string' ? ai.reasoningEffort : '';
      // 已保存的档位作为该模型的初始记忆，避免首次渲染被 LRU 归零
      if (aiDraft.reasoningEffort) {
        aiEffortMemorySet(aiEffortKey(aiDraft.provider, aiDraft.baseUrl, aiDraft.model), aiDraft.reasoningEffort);
      }
    }
    const preset = PRESETS.find((x) => x.id === aiDraft.provider) || PRESETS[0];
    return { ai, preset };
  }
  function draftPayload(extra) {
    const { preset } = aiCfg();
    const cfg = {
      provider: aiDraft.provider, baseUrl: aiDraft.baseUrl || preset.baseUrl, model: aiDraft.model || preset.model,
      apiMode: aiMode(aiDraft.apiMode), reasoningEffort: String(aiDraft.reasoningEffort || ''), ...extra,
    };
    if (aiDraft.apiKey.trim()) cfg.apiKey = aiDraft.apiKey.trim();
    return cfg;
  }

  // ---------- 推理档位：胶囊行 / 折叠行 / 自定义直通 / 局部刷新（AC4.3） ----------
  let aiEffortBox = null; // 独立子节点：打字时只 fill 它，不重建任何 <input>
  let aiEffortHint = null;
  let aiEffortCur = null;
  let aiEffortInput = null;
  let aiEffortSeq = 0; // 异步解析序号：模型快速切换时只认最后一次结果

  function effortKeyFor(modelId) {
    const { preset } = aiCfg();
    return aiEffortKey(aiDraft.provider, aiDraft.baseUrl || preset.baseUrl, modelId || aiDraft.model || preset.model);
  }
  /** 从 [获取模型] 的本次结果里取档位：undefined = 列表里没有该模型，null = 明确未知 */
  function modelEffortsFromList(modelId) {
    const list = Array.isArray(aiDraft.models) ? aiDraft.models : [];
    const hit = list.find((m) => m && String(m.id || '') === modelId);
    if (!hit) return undefined;
    return Array.isArray(hit.efforts) ? hit.efforts.slice() : null;
  }
  function rememberEffort() {
    const id = String(aiDraft.model || '').trim();
    if (!id) return;
    aiEffortMemorySet(effortKeyFor(id), String(aiDraft.reasoningEffort || ''));
  }
  /** 恢复记忆：模型有原生档位而记忆值不在其中时归零，防止残留档位触发 400 */
  function applyEffortMemory(key, efforts) {
    const remembered = aiEffortMemoryGet(key);
    // null = 未知（允许任意自定义字符串）；[] = 显式无档位（只接受默认空串）
    const known = Array.isArray(efforts);
    const native = known ? efforts.map((x) => String(x).toLowerCase()) : null;
    aiDraft.reasoningEffort = remembered && (!known || native.includes(remembered.toLowerCase())) ? remembered : '';
  }
  const effortIsHigh = (value) => AI_HIGH_EFFORTS.includes(String(value || '').toLowerCase());
  function syncEffortHint() {
    if (aiEffortHint) aiEffortHint.classList.toggle('hidden', !effortIsHigh(aiDraft.reasoningEffort));
  }
  function effortPill(label, on, onclick) {
    return h('button', { class: `tag-pill ${on ? 'on' : ''}`, type: 'button', 'aria-pressed': on ? 'true' : 'false', onclick }, label);
  }
  function effortCustomInput() {
    const customIn = h('input', { class: 'ai-effort-input', type: 'text', placeholder: '输入任意档位字符串，留空为默认', autocomplete: 'off', spellcheck: 'false' });
    customIn.value = String(aiDraft.reasoningEffort || '');
    aiEffortInput = customIn;
    customIn.addEventListener('input', () => {
      aiDraft.reasoningEffort = customIn.value;
      if (aiEffortCur) fill(aiEffortCur, customIn.value || '默认（不指定）');
      syncEffortHint();
    });
    customIn.addEventListener('change', () => { aiDraft.reasoningEffort = customIn.value; rememberEffort(); syncEffortHint(); });
    customIn.addEventListener('keydown', (e) => {
      if (!e || e.key !== 'Enter') return;
      aiDraft.reasoningEffort = customIn.value;
      rememberEffort();
      renderEffort();
    });
    return customIn;
  }
  /** 只重绘 #ai-effort 子节点；焦点在自定义输入框内时只更新提示行，绝不打断输入 */
  function renderEffort() {
    if (!aiEffortBox) return;
    if (aiEffortBox.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') { syncEffortHint(); return; }
    const effort = String(aiDraft.reasoningEffort || '');
    const efforts = Array.isArray(aiDraft.efforts) ? aiDraft.efforts : null;
    const hasLevels = !!(efforts && efforts.length);
    const hint = h('div', { class: `ai-effort-hint${effortIsHigh(effort) ? '' : ' hidden'}` }, '该档位后台耗时与 Token 消耗更多，可按需选择。');
    aiEffortHint = hint;
    aiEffortCur = null;
    aiEffortInput = null;
    const choose = (value) => {
      aiDraft.reasoningEffort = value;
      aiDraft.effortOpen = false;
      rememberEffort();
      renderEffort();
    };
    const rows = [];
    if (hasLevels) {
      const pills = [effortPill('默认', effort === '', () => choose(''))];
      for (const level of efforts) {
        const value = String(level);
        pills.push(effortPill(value, effort.toLowerCase() === value.toLowerCase(), () => choose(value)));
      }
      const customOn = !!aiDraft.effortOpen;
      pills.push(effortPill('自定义…', customOn, () => {
        aiDraft.effortOpen = true;
        renderEffort();
        if (aiEffortInput) aiEffortInput.focus();
      }));
      rows.push(h('div', { class: 'ai-effort-line' },
        h('span', { class: 'ai-effort-lbl' }, '推理档位'),
        h('div', { class: 'ai-effort-pills' }, ...pills)));
    } else {
      const cur = h('span', { class: 'ai-effort-cur' }, effort || '默认（不指定）');
      aiEffortCur = cur;
      rows.push(h('div', { class: 'ai-effort-line' },
        h('span', { class: 'ai-effort-lbl' }, '推理档位：'),
        cur,
        effortPill(aiDraft.effortOpen ? '自定义档位 ▴' : '自定义档位 ▾', false, () => {
          aiDraft.effortOpen = !aiDraft.effortOpen;
          renderEffort();
          if (aiDraft.effortOpen && aiEffortInput) aiEffortInput.focus();
        })));
    }
    if (aiDraft.effortOpen) rows.push(effortCustomInput());
    rows.push(hint);
    fill(aiEffortBox, ...rows);
  }

  /** 解析当前模型的原生档位（列表缓存 → 只读 IPC → 未知 null），并恢复该模型的记忆档位 */
  async function syncEffortsFor(modelId) {
    const { preset } = aiCfg();
    const id = String(modelId || aiDraft.model || '').trim();
    const key = aiEffortKey(aiDraft.provider, aiDraft.baseUrl || preset.baseUrl, id || preset.model);
    const seq = ++aiEffortSeq;
    if (!id) {
      aiDraft.efforts = null; aiDraft.effortsModel = ''; aiDraft.effortsKey = '';
      aiDraft.reasoningEffort = ''; aiDraft.effortOpen = false;
      renderEffort();
      return;
    }
    const cached = aiDraft.effortsCache.get(key);
    let efforts;
    if (cached !== undefined) {
      efforts = cached;
    } else {
      const fromList = modelEffortsFromList(id);
      if (fromList !== undefined) {
        efforts = fromList;
        aiDraft.effortsCache.set(key, efforts);
      } else {
        // 未命中缓存：先按「未知」折叠，绝不沿用上一个模型的档位
        if (aiDraft.effortsModel !== id || aiDraft.effortsKey !== key) {
          aiDraft.efforts = null; aiDraft.effortsModel = id; aiDraft.effortsKey = key;
          aiDraft.reasoningEffort = ''; aiDraft.effortOpen = false;
          renderEffort();
        }
        let r = null;
        try { r = await mem0.resolveAiModelEfforts(draftPayload({}), id); } catch { r = null; }
        if (seq !== aiEffortSeq) return;
        efforts = r && r.ok === true && Array.isArray(r.efforts) ? r.efforts.slice() : null;
        aiDraft.effortsCache.set(key, efforts);
      }
    }
    if (seq !== aiEffortSeq) return;
    aiDraft.efforts = efforts;
    aiDraft.effortsModel = id;
    aiDraft.effortsKey = key;
    aiDraft.effortOpen = false;
    applyEffortMemory(key, efforts);
    renderEffort();
  }

  // ---------- 设置页：不抓取 AI 执行记录 / 清理执行记录 / 已跳过列表 ----------
  const skipReasonLabel = (reason) => (reason === 'manual_clean' ? '已清理' : reason === 'manual_delete' ? '已删除' : '自动跳过');

  async function loadSkippedConversations(offset = 0) {
    if (!state || !mem0.listSkippedConversations || ui.skippedLoading) return;
    ui.skippedLoading = true;
    try {
      const r = await mem0.listSkippedConversations({ limit: 20, offset });
      const items = Array.isArray(r) ? r : (r && Array.isArray(r.items) ? r.items : []);
      const total = r && Number.isFinite(Number(r.total)) ? Number(r.total) : offset + items.length;
      ui.skippedItems = offset ? [...ui.skippedItems, ...items] : items;
      ui.skippedTotal = total;
      ui.skippedLoaded = true;
    } catch (e) {
      toast(`加载已跳过记录失败：${(e && e.message) || e}`);
    } finally {
      ui.skippedLoading = false;
    }
    if (state) renderSettingsAi();
  }

  async function openCleanupPreview() {
    if (ui.cleanupOpen) return;
    const list = await guarded(() => mem0.previewAgentTaskCleanup());
    if (!list) return;
    if (!list.length) { toast('没有找到 AI 执行记录'); return; }
    ui.cleanupItems = list.map((x) => ({ ...x, on: true }));
    ui.cleanupOpen = true;
    renderSettingsAi();
  }

  function cleanupPreviewBox() {
    const picks = ui.cleanupItems;
    const boxes = [];
    let toggleBtn = null;
    const allChecked = () => picks.length > 0 && picks.every((x) => x.on);
    const syncToggle = () => { if (toggleBtn) fill(toggleBtn, allChecked() ? '全不选' : '全选'); };
    const toggleAll = () => {
      const next = !allChecked();
      picks.forEach((x, i) => { x.on = next; if (boxes[i]) boxes[i].checked = next; });
      syncToggle();
    };
    toggleBtn = h('button', { class: 'quiet-btn', type: 'button', onclick: toggleAll }, '全选');
    const rows = picks.map((x, i) => {
      const ck = h('input', { class: 'import-pv-ck', type: 'checkbox', checked: x.on });
      boxes[i] = ck;
      ck.addEventListener('change', () => { x.on = ck.checked; syncToggle(); });
      return h('div', { class: 'settle-row' },
        h('div', { class: 'settle-row-main' }, ck,
          h('div', { class: 'cleanup-row-main' },
            h('div', { class: 'cleanup-row-title', title: x.title || '(无标题)' }, x.title || '(无标题)'),
            h('div', { class: 'cleanup-row-sub' }, `${srcName(x.source)} · ${x.firstLine || '（无首句）'}`))),
        h('div', { class: 'settle-row-extra' }, h('span', { class: 'sub' }, `${fullTime(x.updatedAt)} · ${nf.format(x.messageCount)} 条消息`)));
    });
    syncToggle();
    const confirm = async () => {
      const ids = picks.filter((x) => x.on).map((x) => x.id);
      if (!ids.length) { toast('没有选择要清理的记录'); return; }
      const r = await guarded(() => mem0.cleanupAgentTasks(ids));
      if (!r) return;
      ui.cleanupOpen = false;
      ui.cleanupItems = [];
      if (!r.deleted) toast('没有找到 AI 执行记录');
      else toast(`已清理 ${r.deleted} 条，备份已保存`);
      if (r.state) setState(r.state);
      ui.skippedLoaded = false;
      await loadSkippedConversations(0);
      renderSettingsAi();
    };
    return h('div', { class: 'archive-settle-box' },
      h('div', { class: 'settle-hd' }, icon('archive'), `将删除 ${picks.length} 条`, h('div', { class: 'sum-actions' }, toggleBtn)),
      h('div', { class: 'settle-list' }, ...rows),
      h('div', { class: 'edit-foot' },
        btn('btn', '取消', () => { ui.cleanupOpen = false; ui.cleanupItems = []; renderSettingsAi(); }),
        btn('btn pri', '确认清理', confirm)));
  }

  async function restoreSkipped(x) {
    const r = await guarded(() => mem0.restoreSkippedConversation(x.id));
    if (!r) return;
    if (r.state) setState(r.state);
    if (r.restored === 'web') toast('需要在网页上重新打开这段对话');
    else if (r.restored === 'backup') toast('已从备份恢复');
    else toast('已恢复，正在重新扫描');
    ui.skippedLoaded = false;
    await loadSkippedConversations(0);
    renderSettingsAi();
  }

  function skippedListBox() {
    const items = ui.skippedItems;
    const canMore = ui.skippedLoaded && items.length < ui.skippedTotal;
    const rows = items.map((x) => h('div', { class: 'grow skipped-row' },
      h('div', { class: 'grow-main' },
        h('div', { class: 'nm cleanup-row-title', title: x.title || '(无标题)' }, x.title || '(无标题)'),
        h('div', { class: 'ds cleanup-ellipsis', title: x.firstLine || '' }, x.firstLine || '（无首句）')),
      h('div', { class: 'end skipped-end' },
        h('span', { class: `badge ${x.reason === 'manual_clean' || x.reason === 'manual_delete' ? 'warn' : ''}` }, skipReasonLabel(x.reason)),
        h('span', { class: 'sub' }, fullTime(x.skippedAt)),
        btn('btn sm', '恢复抓取', () => restoreSkipped(x), 'refresh'))));
    return h('div', { class: 'group', id: 'skipped-records' },
      h('div', { class: 'grow' },
        h('div', { class: 'grow-main' },
          h('div', { class: 'nm' }, '已跳过的执行记录'),
          h('div', { class: 'ds' }, '采集时自动跳过、你确认清理或批量删除的执行记录；恢复后按普通会话重新抓取。'))),
      ...rows,
      items.length ? null : h('div', { class: 'grow' }, h('div', { class: 'grow-main' }, h('div', { class: 'ds' }, ui.skippedLoaded ? '没有已跳过的执行记录' : '正在读取…'))),
      canMore ? h('div', { class: 'grow' }, h('div', { class: 'grow-main' }), h('div', { class: 'end' }, btn('btn sm', '加载更多', () => loadSkippedConversations(items.length), 'down'))) : null);
  }

  function jumpToCleanup() {
    show('settings');
    const b = $('#btn-cleanup-agent-tasks');
    if (b) { b.scrollIntoView({ block: 'center' }); b.focus({ preventScroll: true }); }
  }

  /** T10-2：记录页状态条 / 重判提示点进来：切到设置页并直接打开现有清理预览 */
  async function openAgentTaskCleanup() {
    show('settings');
    await openCleanupPreview();
  }

  function renderSettingsAi() {
    const box = $('#settings-ai');
    if (!box || !state) return;
    if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // 正在输入时不重绘，避免丢光标
    const { ai, preset } = aiCfg();
    const sw = h('label', { class: 'switch', title: '开启 AI 自动整理' }, h('input', { type: 'checkbox', checked: !!ai.enabled, 'aria-label': '开启 AI 自动整理' }), h('span'));
    sw.firstChild.addEventListener('change', async (e) => {
      const s = await guarded(() => mem0.saveAiConfig(draftPayload({ enabled: e.target.checked })), e.target.checked ? '已开启 AI 自动整理' : '已关闭 AI 自动整理');
      setState(s);
    });
    const head = h('div', { class: 'grow' },
      h('div', { class: 'grow-main' }, h('div', { class: 'nm' }, '后台静默整理新会话',
        h('span', { class: `badge ${ai.statusOk ? 'ok' : ai.enabled && !ai.statusOk ? 'warn' : ''}` }, ai.statusText || (ai.enabled ? '已开启' : '未开启'))),
      h('div', { class: 'ds' }, '会话停更 5 分钟后，用你配置的轻量模型补标题、摘要和事项进展，排障结论自动存进「踩坑与经验库」。不会改动你手动改过的标题与归属，也不会写入个人背景、协作准则与环境三个分组。')),
      h('div', { class: 'end' }, sw));
    const pill = (x) => h('button', { class: `tag-pill ${aiDraft.provider === x.id ? 'on' : ''}`, type: 'button',
      onclick: () => {
        aiDraft.provider = x.id; aiDraft.baseUrl = x.baseUrl; aiDraft.model = x.model; aiDraft.testMsg = '';
        aiDraft.apiMode = aiModeForPreset(x.id, aiDraft.apiMode); // DeepSeek / Gemini Flash / 本地 Ollama 切回 chat_completions
        aiDraft.models = null; aiDraft.modelFilter = '';
        renderSettingsAi();
      } }, x.label);
    const urlIn = input(aiDraft.baseUrl || preset.baseUrl, preset.baseUrl);
    const modelIn = input(aiDraft.model || preset.model, preset.model);
    const keyIn = h('input', { type: aiDraft.showKey ? 'text' : 'password', autocomplete: 'off', spellcheck: 'false' });
    keyIn.value = aiDraft.apiKey; keyIn.disabled = !preset.needKey;
    // 协议胶囊 + URL 预览：独立子节点，打字只更新它们，不重建 <input>（AC2.4）
    const modePill = (m, label) => h('button', { class: 'tag-pill', type: 'button', 'aria-pressed': 'false',
      onclick: () => { aiDraft.apiMode = aiMode(m, aiDraft.apiMode); syncDerived(); } }, label);
    const modePills = { chat_completions: modePill('chat_completions', 'Chat Completions'), responses: modePill('responses', 'Responses') };
    const modeRow = h('div', { class: 'ai-mode-pills', id: 'ai-mode-pills', role: 'group', 'aria-label': '接口协议' },
      modePills.chat_completions, modePills.responses);
    const urlPreview = h('div', { class: 'ai-url-preview', id: 'ai-url-preview' });
    urlIn.setAttribute('id', 'ai-base-url'); modelIn.setAttribute('id', 'ai-model-name');
    const urlField = h('div', { class: 'field ai-url-field' },
      h('div', { class: 'ai-url-hd' }, h('label', { for: 'ai-base-url' }, '接口地址'), modeRow), urlIn, urlPreview);
    // [获取模型]：现有 .pop.menu 浮层承载完整列表，支持输入过滤与自由手输（禁用原生 datalist）
    const modelFilter = h('input', { type: 'text', placeholder: '输入关键字过滤模型', autocomplete: 'off', spellcheck: 'false' });
    modelFilter.value = aiDraft.modelFilter;
    const modelList = h('div', { class: 'ai-model-list' });
    const modelPop = h('div', { class: 'pop menu ai-model-pop', role: 'listbox', 'aria-label': '模型列表' },
      h('div', { class: 'pop-inline-input' }, modelFilter), modelList);
    const fetchBtn = h('button', { class: 'btn ai-fetch-btn', type: 'button', disabled: aiDraft.modelsLoading }, aiDraft.modelsLoading ? '获取中…' : '获取模型');
    const modelWrap = h('div', { class: 'ai-model-wrap' }, modelIn, fetchBtn, modelPop);
    const modelCtl = popover(modelWrap, modelPop, fitMenuToWindow);
    const pickModel = (m) => {
      const id = String((m && m.id) || '').trim();
      if (!id) return;
      aiDraft.model = id; modelIn.value = id;
      aiDraft.apiMode = aiModeFromModelTypes(m && m.endpointTypes, aiDraft.apiMode); // 端点类型反推，未返回类型不猜
      modelCtl.close();
      syncDerived();
      syncEffortsFor(id); // 切模型：恢复该模型记忆档位，不支持则归零
    };
    const renderModelList = () => {
      const q = String(aiDraft.modelFilter || '').trim().toLowerCase();
      const all = Array.isArray(aiDraft.models) ? aiDraft.models : [];
      const rows = (q ? all.filter((m) => String((m && m.id) || '').toLowerCase().includes(q)) : all).slice(0, 300);
      if (!rows.length) {
        fill(modelList, h('div', { class: 'ai-model-empty' }, all.length ? '没有匹配的模型' : '还没有模型列表，点「获取模型」拉取'));
        return;
      }
      fill(modelList, ...rows.map((m) => {
        const on = m.id === (aiDraft.model || preset.model);
        return h('button', { class: `mi ${on ? 'on' : ''}`, type: 'button', title: m.id, onclick: () => pickModel(m) },
          h('span', { class: 'ck' }, on ? icon('check') : null),
          h('span', { class: 'lg-ico' }),
          h('span', { class: 'mi-main' }, h('span', { class: 'src-name' }, m.id)));
      }));
    };
    /** Key 输入框 placeholder：草稿域名与已保存域名不同则提示重新输入（AC3.2 前端部分） */
    const keyPlaceholder = () => {
      if (!preset.needKey) return '本地模型无需 Key';
      const draftOrigin = aiOrigin(aiDraft.baseUrl || preset.baseUrl);
      const savedOrigin = aiOrigin(ai.baseUrl);
      const changed = Boolean(draftOrigin && savedOrigin && draftOrigin !== savedOrigin);
      if (ai.hasKey && changed) return '接口域名已变更，请输入对应 API Key';
      return ai.hasKey ? `已保存 ${ai.keyHint || ''}，留空则沿用` : '粘贴 API Key（只加密保存在本机）';
    };
    /** 局部刷新协议胶囊 / URL 预览 / Key placeholder（打字路径上不重建任何 <input>） */
    const syncDerived = () => {
      const mode = aiMode(aiDraft.apiMode);
      aiDraft.apiMode = mode;
      for (const [k, b] of Object.entries(modePills)) {
        const on = k === mode;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      const url = aiEndpointUrl(aiDraft.baseUrl || preset.baseUrl, mode);
      urlPreview.textContent = url || '接口地址无效，请填写 http(s) 开头的完整地址';
      urlPreview.setAttribute('title', url || '');
      keyIn.placeholder = keyPlaceholder();
    };
    urlIn.addEventListener('input', () => {
      aiDraft.baseUrl = urlIn.value.trim();
      aiDraft.apiMode = aiModeFromUrl(aiDraft.baseUrl, aiDraft.apiMode); // 输入地址时自动对齐协议
      syncDerived();
    });
    modelIn.addEventListener('input', () => {
      aiDraft.model = modelIn.value.trim();
      syncEffortsFor(aiDraft.model); // 手输模型同样按记忆恢复或归零
    });
    keyIn.addEventListener('input', () => { aiDraft.apiKey = keyIn.value; });
    modelFilter.addEventListener('input', () => { aiDraft.modelFilter = modelFilter.value; renderModelList(); });
    fetchBtn.addEventListener('click', async () => {
      if (aiDraft.modelsLoading) return;
      aiDraft.modelsLoading = true; fetchBtn.disabled = true; fetchBtn.textContent = '获取中…';
      let r = null;
      try { r = await mem0.fetchAiModels(draftPayload({})); } catch (e) { r = { ok: false, error: (e && e.message) || String(e) }; }
      aiDraft.modelsLoading = false; fetchBtn.disabled = false; fetchBtn.textContent = '获取模型';
      if (!r || r.ok !== true) { toast(`获取模型失败：${(r && r.error) || '未知错误'}`); return; }
      // 只读结果：地址推导在前，/models 的 supported_endpoint_types 反推在后（AC2.3）
      aiDraft.models = (Array.isArray(r.models) ? r.models : []).filter((m) => m && String(m.id || '').trim());
      aiDraft.apiMode = aiMode(r.apiMode, aiDraft.apiMode);
      syncDerived(); renderModelList(); modelCtl.open(); modelFilter.focus();
      syncEffortsFor(aiDraft.model || preset.model); // 列表自带档位优先，避免再发只读探测
      toast(`已获取 ${aiDraft.models.length} 个模型`);
    });
    syncDerived(); // 首帧即回显最终请求 URL 与当前协议胶囊
    renderModelList();
    const eye = h('button', { class: 'ai-eye-btn', type: 'button', onclick: () => { aiDraft.showKey = !aiDraft.showKey; keyIn.type = aiDraft.showKey ? 'text' : 'password'; eye.textContent = aiDraft.showKey ? '隐藏' : '显示'; } }, aiDraft.showKey ? '隐藏' : '显示');
    const testBtn = h('button', { class: 'btn ai-test-btn', type: 'button', disabled: aiDraft.testing }, aiDraft.testing ? '测试中…' : '测试并保存');
    testBtn.addEventListener('click', async () => {
      aiDraft.testing = true; aiDraft.testMsg = ''; renderSettingsAi();
      const r = await guarded(() => mem0.testAiConfig(draftPayload({})));
      aiDraft.testing = false;
      if (r) {
        aiDraft.testMsg = r.ok ? `连接正常 · ${r.latencyMs}ms` : `连接失败：${r.error || '未知错误'}`;
        if (r.ok) aiDraft.apiKey = '';
        setState(r.state);
      }
      renderSettingsAi();
    });
    // 推理档位：独立子节点，打字 / 切档只 fill 这里，不重建任何 <input>（AC4.3）
    const effortBox = h('div', { class: 'ai-effort', id: 'ai-effort' });
    aiEffortBox = effortBox;
    const cfgBox = h('div', { class: 'ai-cfg-box' },
      h('div', { class: 'ai-preset-row' }, h('span', { class: 'ai-preset-lbl' }, '模型服务'), ...PRESETS.map(pill)),
      h('div', { class: 'edit-row2' }, urlField, h('div', { class: 'field ai-model-field' }, h('label', { for: 'ai-model-name' }, '模型'), modelWrap)),
      effortBox,
      h('div', { class: 'ai-key-row' }, h('label', { class: 'field ai-key-field' }, h('span', {}, 'API Key'), h('div', { class: 'ai-key-wrap' }, keyIn, preset.needKey ? eye : null)), testBtn),
      aiDraft.testMsg ? h('div', { class: 'sub' }, aiDraft.testMsg) : null,
      ai.hasKey && preset.needKey ? h('div', { class: 'sub' }, btn('text-btn', '清除已保存的 Key', async () => { const s = await guarded(() => mem0.saveAiConfig(draftPayload({ clearKey: true })), '已清除 Key'); setState(s); })) : null);
    // 左侧文案与右侧按钮绑定同一个 unorganizedCount，杜绝「没有待整理」却显示「整理 20 个」
    const n = Math.max(0, Number(ai.unorganizedCount) || 0);
    const batch = Math.min(n, 20);
    const oldLabel = ai.organizing ? '整理中…' : (n ? `整理旧对话 (${nf.format(batch)})` : '全部已整理');
    const oldBtn = h('button', { class: 'btn', type: 'button', 'data-unorganized': String(n), disabled: !n || !ai.enabled || Boolean(ai.organizing) }, oldLabel);
    oldBtn.addEventListener('click', async () => {
      if (!n) return;
      oldBtn.disabled = true; oldBtn.textContent = '整理中…';
      const r = await guarded(() => mem0.organizeOld({ limit: batch }));
      if (r) { toast(`已整理 ${r.organized || 0} 个，剩余 ${r.remaining || 0} 个`); setState(r.state); }
      renderSettingsAi();
    });
    const oldDesc = n
      ? `还有 ${nf.format(n)} 个历史会话待整理${n > batch ? `，每次整理 ${nf.format(batch)} 个` : ''}。后台会自动慢慢整理（每分钟最多 5 个，新会话优先），也可以手动整理。${ai.enabled ? '' : '先开启 AI 自动整理。'}`
      : '没有待整理的历史会话';
    const old = h('div', { class: 'grow' },
      h('div', { class: 'grow-main' }, h('div', { class: 'nm' }, '历史旧会话'), h('div', { class: 'ds', 'data-unorganized': String(n) }, oldDesc)),
      h('div', { class: 'end' }, oldBtn));
    const skipSwitchInput = h('input', { type: 'checkbox', checked: state.skipAgentLogs !== false, 'aria-label': '不抓取 AI 执行记录' });
    skipSwitchInput.addEventListener('change', async () => {
      const s = await guarded(() => mem0.setSkipAgentLogs(!!skipSwitchInput.checked));
      if (s) { setState(s); ui.skippedLoaded = false; loadSkippedConversations(0); }
      else skipSwitchInput.checked = state.skipAgentLogs !== false;
    });
    const skipRow = h('div', { class: 'grow', id: 'skip-agent-logs-row' },
      h('div', { class: 'grow-main' },
        h('div', { class: 'nm' }, '不抓取 AI 执行记录'),
        h('div', { class: 'ds' }, 'AI 写任务单、另一个 AI 执行的对话不再备份；极短的寒暄对话照常备份但不做 AI 整理。')),
      h('div', { class: 'end' }, h('label', { class: 'switch', title: '不抓取 AI 执行记录' }, skipSwitchInput, h('span'))));
    const cleanupBtn = btn('btn danger', '清理 AI 执行记录', () => openCleanupPreview());
    cleanupBtn.id = 'btn-cleanup-agent-tasks';
    const cleanupRow = h('div', { class: 'grow' },
      h('div', { class: 'grow-main' },
        h('div', { class: 'nm' }, '清理 AI 执行记录'),
        h('div', { class: 'ds' }, '删除已识别的执行记录，删除前自动导出 JSON 备份；事项、踩坑卡与记忆不受影响。')),
      h('div', { class: 'end' }, cleanupBtn));
    fill(box, head, cfgBox, old, skipRow, cleanupRow, ui.cleanupOpen ? cleanupPreviewBox() : null, skippedListBox());
    if (!ui.skippedLoaded && !ui.skippedLoading) loadSkippedConversations(0);
    syncEffortsFor(aiDraft.model || preset.model); // 首帧解析档位并按记忆恢复
  }

  async function packAction(fn, okMsg) {
    const r = await guarded(fn);
    if (!r || r.canceled) return;
    if (r.state) setState(r.state);
    toast(okMsg(r));
  }
  const exp = $('#btn-export-mem');
  if (exp) exp.addEventListener('click', () => packAction(() => mem0.exportMemoryPack(), (r) => `已导出记忆包${r.counts ? `（${r.counts.memories || 0} 张卡片、${r.counts.projects || 0} 个事项）` : ''}`));
  const imp = $('#btn-import-mem');
  if (imp) imp.addEventListener('click', () => packAction(() => mem0.importMemoryPack(), (r) => `已导入 ${r.importedMemories || 0} 张卡片、${r.importedProjects || 0} 个事项`));

  // ---------- 汇总 ----------
  function renderExtAll() {
    renderHomeProjects();
    renderSettingsAi();
    if (!document.querySelector('#view-memory.on')) return;
    // 后台推送（新会话入库等）不打断正在填写的表单：编辑中只刷新左侧目录
    const a = document.activeElement;
    const typing = a && a.closest && a.closest('#mem-track') && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName);
    if (typing || ui.editing || ui.pasteOpen || ui.settling) renderNav(); else renderMemory();
  }

  window.mem0Ext = {
    recMode: () => ui.recMode,
    liSub,
    projectGroups,
    listCount,
    detailParts,
    jumpToCleanup,
    openAgentTaskCleanup,
    renderMemory,
    renderAll: renderExtAll,
    openMemory,
    /** 推理档位记忆（AC4.3）：供单测校验 LRU 上限与键格式，不参与业务渲染 */
    effortMemory: { key: aiEffortKey, get: aiEffortMemoryGet, set: aiEffortMemorySet, limit: AI_EFFORT_MEMORY_LIMIT },
  };
  if (state) renderExtAll();
})();
