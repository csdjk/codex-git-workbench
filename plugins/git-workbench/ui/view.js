/* git-workbench 右侧面板 · 界面层
   数据来自 window.gitWorkbenchApi / window.gitWorkbenchWrite；
   没有宿主桥接时（本地 devserver）回退到相对路径的 fetch。 */

const $ = (selector, root = document) => root.querySelector(/^[A-Za-z][\w-]*$/.test(selector) ? '#' + selector : selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const esc = value => String(value ?? '').replace(/[&<>"\r]/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#13;'}[ch]));
const pad = number => String(number).padStart(2, '0');
const basename = value => String(value).replace(/\\/g, '/').split('/').pop();

function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  el.textContent = text;
  return el;
}

/* ---------- 接口 ---------- */
async function api(route, params = {}) {
  if (window.gitWorkbenchApi) return window.gitWorkbenchApi(route, params);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    query.set(key, typeof value === 'object' ? JSON.stringify(value) : value);
  }
  const response = await fetch(route + '?' + query);
  if (!response.ok) throw new Error(await response.text() || '读取失败，请重新打开 Git 工作台');
  return response;
}
async function read(route, params) { return (await api(route, params)).json(); }
async function write(action, params = {}, options = {}) {
  if (window.gitWorkbenchWrite) return window.gitWorkbenchWrite(action, params, options);
  const response = await fetch('write', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({action, params}),
    signal: options.signal
  });
  if (!response.ok) throw new Error(await response.text() || '操作没有完成');
  return response.json();
}

/* ---------- 常量 ---------- */
const STATUS_LABEL = {A: '新增', M: '修改', D: '删除', R: '重命名', T: '类型变更', C: '复制'};
const STAGE_LABEL = {staged: '已暂存', unstaged: '未暂存', untracked: '未跟踪'};
const ICONS = {
  commits: '<circle cx="8" cy="8" r="2.6"/><path d="M2 8h3.4M10.6 8H14"/>',
  workspace: '<path d="M2 4.5h4l1.5 2H14v6H2z"/>',
  branches: '<circle cx="4.5" cy="3.6" r="1.8"/><circle cx="4.5" cy="12.4" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.4v5.2M11.5 7.8c0 2.6-3.2 2-7 3"/>',
  stash: '<path d="M2 5.5h12v8H2zM2 5.5l1-2.5h10l1 2.5M6.5 8.6h3"/>',
  stats: '<path d="M3.5 13V8.5M8 13V3M12.5 13V6.5"/>'
};
const TABS = [
  {id: 'commits', label: '提交'},
  {id: 'workspace', label: '工作区'},
  {id: 'branches', label: '分支'},
  {id: 'stash', label: '暂存'},
  {id: 'stats', label: '统计'}
];
const LANE = 9, NODE_Y = 21;
const MAX_LANES_WIDE = 12, MAX_LANES_NARROW = 6;
const EMPTY_FILTERS = {q: '', author: '', path: '', since: '', until: ''};
const requestId = {project: 0, list: 0, detail: 0, changes: 0, blame: 0, history: 0, expand: 0, status: 0, stashes: 0, stats: 0};

/* ---------- 状态 ---------- */
const state = {
  tab: 'commits',
  view: 'root',               // root | diff
  page: 'list',               // 提交 tab：list | detail | history
  refs: [], headSha: '',
  selected: '',
  // 提交列表
  commits: [], commitSkip: 0, moreCommits: false, commitsLoaded: false,
  listMessage: '', filtered: false,
  filters: {...EMPTY_FILTERS}, draft: {...EMPTY_FILTERS},
  // 提交详情
  detail: null, detailMessage: '', detailReturn: 'list',
  compareHead: false, filesTarget: null, files: [], filesMessage: '', bodyExpanded: false, bodyOverflow: false,
  // 文件历史
  history: {path: '', rev: '', revSubject: '', returnCommit: '', returnFrom: 'list', items: [], skip: 0, more: false, message: ''},
  // 差异页
  diff: null, diffMode: 'diff', diffRendered: false, patchStarted: false,
  blameLines: [], blameStart: 1, blameMore: false, blameLoaded: false,
  // 工作区
  status: null, statusMessage: '', statusLoaded: false, commitMessage: '',
  // 分支 / 暂存 展开的文件列表
  expanded: {},
  stashes: [], stashesMessage: '', stashesLoaded: false, stashMessage: '',
  newBranch: '', newTag: '',
  // 统计
  stats: null, statsMessage: '', statsLoaded: false,
  // 结果块与长任务
  result: null, task: null, choosing: false,
  renderedKey: '', renderedPanel: ''
};
let choices = [], projectRoot = '';
let checkingWorkspace = false, writesInFlight = 0;
const projectMessage = node('p', 'projectMessage', '');
projectMessage.setAttribute('role', 'status');

/* ---------- 小工具 ---------- */
function stamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value ?? '');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
const day = value => stamp(value).slice(0, 10);
const statHTML = (added, deleted) => `<span class="stat"><span class="add">+${added}</span> <span class="del">−${deleted}</span></span>`;
const badgeHTML = status => `<span class="badge" data-kind="${esc(status)}">${esc(STATUS_LABEL[status] || status)}</span>`;
const filePath = file => file.before ? `${esc(file.before)} → ${esc(file.path)}` : esc(file.path);
const lanes = () => matchMedia('(min-width:900px)').matches ? MAX_LANES_WIDE : MAX_LANES_NARROW;
function samePath(a, b) {
  const normalize = value => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return !!a && !!b && normalize(a) === normalize(b);
}
function pathsOf(items) {
  return items.flatMap(item => item.before ? [item.before, item.path] : [item.path]);
}

/* ---------- 拓扑轨道 ---------- */
function layoutGraph(commits) {
  // The common single chain needs no lane allocator or index.
  if (commits.every((commit, i) => commit.parents.length <= 1 && (!i || commits[i - 1].parents[0] === commit.id))) {
    return commits.map((commit, i) => ({commit, idx: 0, inLanes: i ? [commit.id] : [],
      outLanes: [commit.parents[0] || null], laneCount: 1, merges: [], branches: []}));
  }
  const rows = [], slots = [], free = [], positions = new Map();
  // A min-heap retains the original "first empty lane" rule without scanning
  // every lane. Occupied entries are discarded lazily when they reach the top.
  function release(index) {
    let child = free.length;
    free.push(index);
    while (child) {
      const parent = (child - 1) >> 1;
      if (free[parent] <= index) break;
      free[child] = free[parent];
      child = parent;
    }
    free[child] = index;
  }
  function vacant() {
    while (free.length && slots[free[0]] !== null) {
      const last = free.pop();
      if (!free.length) break;
      let parent = 0;
      while (parent * 2 + 1 < free.length) {
        let child = parent * 2 + 1;
        if (child + 1 < free.length && free[child + 1] < free[child]) ++child;
        if (free[child] >= last) break;
        free[parent] = free[child];
        parent = child;
      }
      free[parent] = last;
    }
    return free.length ? free[0] : slots.length;
  }
  function first(id) {
    const set = positions.get(id);
    return set ? Math.min(...set) : -1;
  }
  function put(index, id) {
    const previous = slots[index];
    if (previous === id) return;
    const old = positions.get(previous);
    if (old) { old.delete(index); if (!old.size) positions.delete(previous); }
    slots[index] = id;
    if (id === null) release(index);
    else {
      if (!positions.has(id)) positions.set(id, new Set());
      positions.get(id).add(index);
    }
  }
  for (const commit of commits) {
    const inLanes = slots.slice(0, MAX_LANES_WIDE);
    const incoming = first(commit.id);
    const idx = incoming < 0 ? vacant() : incoming;
    const merges = [...(positions.get(commit.id) || [])].filter(i => i !== idx).sort((a, b) => a - b);
    // Resolve parent lanes against the incoming state, before any mutation.
    const parents = commit.parents.map(first);
    for (const index of merges) put(index, null);
    put(idx, null);
    const branches = [];
    commit.parents.forEach((id, k) => {
      const lane = parents[k];
      if (lane >= 0 && lane !== idx) { merges.push(lane); return; }
      if (k === 0) put(idx, id);
      else { const next = vacant(); put(next, id); branches.push(next); }
    });
    rows.push({commit, idx, inLanes, outLanes: slots.slice(0, MAX_LANES_WIDE), laneCount: slots.length, merges, branches});
  }
  return rows;
}

function railMarkup(row, shown, hidden) {
  const {idx, inLanes, outLanes, merges, branches} = row;
  const W = shown * LANE;
  const x = i => i * LANE + LANE / 2;
  const vis = i => i < shown;
  const top = [], bottom = [];
  if (vis(idx) && inLanes[idx] === row.commit.id) top.push(`M${x(idx)} 0V${NODE_Y}`);
  for (const j of merges) {
    if (vis(j) && vis(idx)) top.push(`M${x(j)} 0C${x(j)} ${NODE_Y * .5} ${x(idx)} ${NODE_Y * .5} ${x(idx)} ${NODE_Y}`);
  }
  for (let i = 0; i < shown; i++) {
    if (i === idx) continue;
    if (inLanes[i] && outLanes[i]) top.push(`M${x(i)} 0V${NODE_Y}`);
  }
  if (vis(idx) && outLanes[idx]) bottom.push(`M${x(idx)} 0V100`);
  for (const j of branches) {
    if (vis(j) && vis(idx)) bottom.push(`M${x(idx)} 0C${x(idx)} 50 ${x(j)} 50 ${x(j)} 100`);
  }
  for (let i = 0; i < shown; i++) {
    if (i === idx) continue;
    if (outLanes[i]) bottom.push(`M${x(i)} 0V100`);
  }
  const isMerge = row.commit.parents.length > 1;
  const nodeX = vis(idx) ? x(idx) : W + LANE / 2;
  const dot = `<i class="node${isMerge ? ' merge' : ''}" style="left:${nodeX}px"></i>`;
  return `<span class="rail-wrap" aria-hidden="true"><span class="rail">` +
    `<svg class="rail-top" width="${W}" height="${NODE_Y}" viewBox="0 0 ${W} ${NODE_Y}"><path d="${top.join('')}"/></svg>` +
    dot +
    `<svg class="rail-bottom" width="${W}" height="100" viewBox="0 0 ${W} 100" preserveAspectRatio="none"><path d="${bottom.join('')}"/></svg>` +
    `</span>${hidden > 0 ? `<span class="rail-more">+${hidden}</span>` : ''}</span>`;
}

function commitRowsHTML(items) {
  const rows = layoutGraph(items);
  const total = rows.reduce((max, row) => Math.max(max, row.laneCount), 0);
  const shown = Math.max(1, Math.min(total, lanes()));
  return rows.map(row => {
    const c = row.commit;
    const hidden = Math.max(0, row.laneCount - shown);
    const chips = (c.refs || []).map(ref =>
      `<span class="chip${ref.current ? ' current' : ''}${ref.kind === 'tag' ? ' tag' : ''}">${ref.current ? '当前 · ' : ''}${esc(ref.name)}</span>`).join('');
    const stat = c.stat ? statHTML(c.stat.added, c.stat.deleted) : '';
    return `<button class="row commit" data-act="commit" data-ref="${esc(c.id)}" aria-current="${state.selected === c.id}">` +
      railMarkup(row, shown, hidden) +
      `<span class="commit-body"><strong class="subject">${esc(c.subject || '（无提交说明）')}</strong>` +
      (chips ? `<span class="chips">${chips}</span>` : '') +
      `<span class="meta meta-line"><span><span class="hash">${esc(c.id.slice(0, 7))}</span> · ${esc(c.author)} · ${stamp(c.date)}</span>${stat}</span>` +
      `</span></button>`;
  }).join('');
}

function fileRowsHTML(files, act, attrs, extra) {
  return files.map((file, index) => {
    const stat = file.added === undefined && file.deleted === undefined ? '' : statHTML(file.added || 0, file.deleted || 0);
    const side = extra ? `<span class="row-actions">${extra(file, index)}</span>` : '';
    return `<div class="file-row"><button class="file-main" data-act="${act}" data-idx="${index}"${attrs ? ' ' + attrs(file, index) : ''}>` +
      badgeHTML(file.status) + `<span class="file">${filePath(file)}</span>${stat}</button>${side}</div>`;
  }).join('');
}

/* ---------- 顶部：项目切换与 tab ---------- */
function renderProjects() {
  $('projects').replaceChildren(projectMessage, ...choices.map(choice => {
    const item = node('button', 'choice', '');
    item.setAttribute('role', 'option');
    item.disabled = state.choosing;
    item.setAttribute('aria-selected', String(samePath(choice.path, projectRoot)));
    item.append(node('strong', '', choice.name), node('span', 'path', choice.path));
    item.onclick = () => choose(choice.index);
    return item;
  }));
}
function toggleProjects(open) {
  $('projects').hidden = !open;
  $('project').setAttribute('aria-expanded', String(open));
  if (open) $('projects').querySelector('[aria-selected=true]')?.focus({preventScroll: true});
}
function applyProject(project) {
  state.refs = project.refs || [];
  state.headSha = project.sha || state.refs.find(ref => ref.current)?.sha || '';
  choices = project.choices || [];
  projectRoot = project.root || '';
  $('project').textContent = project.name || '选择项目';
  document.title = 'Git 工作台 · ' + $('project').textContent;
  $('project').hidden = !choices.length;
  renderProjects();
}
function renderTabs() {
  $('tabs').innerHTML = TABS.map(tab =>
    `<button class="tab" role="tab" id="tab-${tab.id}" data-act="tab" data-idx="${tab.id}" aria-label="${tab.label}" title="${tab.label}" aria-controls="panel-${tab.id}">` +
    `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[tab.id]}</svg><span class="tab-text">${tab.label}</span></button>`
  ).join('');
}
function syncTabs() {
  for (const tab of TABS) {
    const button = $('tab-' + tab.id);
    const on = state.tab === tab.id;
    button.setAttribute('aria-selected', String(on));
    button.tabIndex = on ? 0 : -1;
    $('panel-' + tab.id).hidden = !on;
  }
}
function setTab(id, focus) {
  if (state.tab === id && state.view === 'root') { if (focus) $('tab-' + id).focus(); return; }
  stopDiffReads();
  state.tab = id;
  state.view = 'root';
  state.diff = null;
  state.diffRendered = false;
  syncTabs();
  renderPanel(true, true);
  ensureTabData(id);
  if (focus) $('tab-' + id).focus();
}

/* ---------- 渲染：结果块与长任务 ---------- */
function resultHTML() {
  let html = '';
  if (state.task) {
    html += `<div class="task" role="status"><span class="spinner" aria-hidden="true"></span>正在执行 ${esc(state.task.action)}…` +
      `<button class="btn" data-act="task-cancel">取消</button></div>`;
  }
  const r = state.result;
  if (r) {
    const output = r.output
      ? (r.ok ? `<details><summary>查看 Git 输出</summary><pre>${esc(r.output)}</pre></details>` : `<pre>${esc(r.output)}</pre>`)
      : '';
    html += `<div class="result ${r.ok ? 'ok' : 'fail'}" role="${r.ok ? 'status' : 'alert'}">` +
      `<strong>${r.ok ? '操作完成' : '操作失败'}</strong><p>${esc(r.detail)}</p>${output}</div>`;
  }
  return html;
}
function renderResult() { $('resultSlot').innerHTML = resultHTML(); }

/* ---------- 渲染：提交视图 ---------- */
function commitListHTML() {
  const d = state.draft;
  const body = state.commits.length
    ? commitRowsHTML(state.commits)
    : `<p class="empty" role="status">${esc(state.listMessage || '还没有提交')}</p>`;
  return `<div class="subhead"><div class="filters">` +
    `<label class="field"><span>搜索提交说明</span><input id="fQ" type="search" value="${esc(d.q)}"></label>` +
    `<label class="field"><span>作者</span><input id="fAuthor" type="text" value="${esc(d.author)}"></label>` +
    `<label class="field"><span>文件路径</span><input id="fPath" type="text" value="${esc(d.path)}"></label>` +
    `<label class="field"><span>起始日期</span><input id="fSince" type="date" value="${esc(d.since)}"></label>` +
    `<label class="field"><span>结束日期</span><input id="fUntil" type="date" value="${esc(d.until)}"></label>` +
    `<span class="filter-actions"><button class="btn primary" data-act="filter">筛选</button>` +
    `<button class="btn" data-act="filter-clear">清除</button></span></div>` +
    (state.filtered ? `<p class="hint" role="status">已筛选 ${state.commits.length} 条提交</p>` : '') +
    `</div><div class="scroll"><div id="commits">${body}</div>` +
    (state.moreCommits ? `<button class="btn more" data-act="more-commits">加载更早提交</button>` : '') +
    `</div>`;
}

function detailHTML() {
  const d = state.detail;
  const back = `<button class="back" data-act="detail-back">← 提交历史</button>`;
  if (!d) {
    return `<div class="subhead">${back}</div><div class="scroll">` +
      `<p class="empty" role="status">${esc(state.detailMessage || '正在读取提交…')}</p></div>`;
  }
  const parents = d.parents.length
    ? d.parents.map(p => `<button class="btn link mono" data-act="commit" data-ref="${esc(p)}">${esc(p.slice(0, 7))}</button>`).join('')
    : '<span class="meta">没有父提交（根提交）</span>';
  const body = d.body
    ? `<p class="body${state.bodyExpanded ? '' : ' collapsed'}" id="commitBody">${esc(d.body)}</p>` +
      `<button class="btn link" id="bodyToggle" data-act="toggle-body">${state.bodyExpanded ? '收起说明' : '展开全部说明'}</button>`
    : '';
  const side = state.compareHead ? null : (file, index) => (
    `<button class="btn link" data-act="file-history" data-idx="${index}">历史</button>` +
    `<button class="btn link" data-act="file-blame" data-idx="${index}">blame</button>`);
  return `<div class="subhead">${back}` +
    `<h1 class="detail-title">${esc(d.subject || '（无提交说明）')}</h1>` +
    `<div class="hashline"><span class="hash mono">${esc(d.id)}</span><button class="btn" data-act="copy-hash">复制哈希</button></div>` +
    `<dl class="kv"><dt>作者</dt><dd>${esc(d.author)} &lt;${esc(d.email)}&gt;</dd>` +
    `<dt>提交者</dt><dd>${esc(d.committer)} &lt;${esc(d.committerEmail)}&gt;</dd>` +
    `<dt>提交时间</dt><dd>${stamp(d.committerDate || d.date)}</dd></dl>` +
    body +
    `<div class="parents"><span>父提交</span>${parents}</div>` +
    `<div class="detail-actions"><button class="btn" data-act="compare-head" aria-pressed="${state.compareHead}">与当前分支对比</button>` +
    `<button class="btn danger" data-act="reset-hard">重置到此提交</button></div></div>` +
    `<div class="scroll"><div id="files">${fileRowsHTML(state.files, 'file', null, side)}</div>` +
    `<p class="empty" role="status">${esc(state.filesMessage)}</p></div>`;
}

function historyHTML() {
  const h = state.history;
  const body = h.items.length
    ? commitRowsHTML(h.items)
    : `<p class="empty" role="status">${esc(h.message || '没有匹配的提交')}</p>`;
  return `<div class="subhead"><button class="back" data-act="history-back">← 变更文件</button>` +
    `<h1 class="detail-title">${esc(h.path)}</h1>` +
    `<span class="meta"><span class="hash">${esc(h.rev.slice(0, 7))}</span> · ${esc(h.revSubject)}</span></div>` +
    `<div class="scroll"><div id="history">${body}</div>` +
    (h.more ? `<button class="btn more" data-act="history-more">加载更早提交</button>` : '') +
    `</div>`;
}

/* ---------- 渲染：差异页 ---------- */
function diffPageHTML() {
  const d = state.diff;
  const switcher = d.canBlame
    ? `<div class="detail-actions"><span class="segmented" role="group" aria-label="查看方式">` +
      `<button data-act="mode" data-idx="diff">差异</button>` +
      `<button data-act="mode" data-idx="blame">blame</button></span></div>`
    : '';
  return `<div class="subhead"><button class="back" data-act="diff-back">← 变更文件</button>` +
    `<h1 class="detail-title">${esc(d.title)}</h1>` +
    `<span class="meta">${d.meta}</span>${switcher}</div>` +
    `<div class="scroll" id="diffScroll">` +
    `<div id="patchWrap"><pre id="patch"></pre><button class="btn more" id="moreLines" data-act="more-lines" hidden>显示更多行</button></div>` +
    `<div id="blameWrap" hidden><div id="blame"></div><button class="btn more" id="moreBlame" data-act="more-blame" hidden>加载更多行</button>` +
    `<p class="empty" id="blameMessage" role="status"></p></div>` +
    `<p class="empty" id="patchMessage" role="status"></p></div>`;
}
function syncDiffMode() {
  const panel = $('panel-' + state.tab);
  const diff = state.diffMode === 'diff';
  const patchWrap = $('#patchWrap', panel), blameWrap = $('#blameWrap', panel);
  if (!patchWrap || !blameWrap) return;
  patchWrap.hidden = !diff;
  blameWrap.hidden = diff;
  for (const button of $$('[data-act="mode"]', panel)) {
    button.setAttribute('aria-pressed', String(button.dataset.idx === state.diffMode));
  }
}

/* ---------- 渲染：工作区 ---------- */
function workspaceGroupHTML(title, items, kind) {
  if (!items.length) return '';
  const rowActions = {
    staged: `<button class="btn link" data-act="ws-unstage" data-path="%P" data-stage="%S">取消暂存</button>`,
    unstaged: `<button class="btn link" data-act="ws-stage" data-path="%P" data-stage="%S">暂存</button>` +
      `<button class="btn link" data-act="ws-discard" data-path="%P" data-stage="%S">丢弃更改</button>`,
    untracked: `<button class="btn link" data-act="ws-stage" data-path="%P" data-stage="%S">暂存</button>` +
      `<button class="btn link" data-act="ws-discard" data-path="%P" data-stage="%S">丢弃更改</button>`
  }[kind];
  const rows = items.map(file => {
    const attrs = `data-path="${esc(file.path)}" data-stage="${kind}"`;
    return `<div class="file-row"><button class="file-main" data-act="ws-diff" ${attrs}>` +
      badgeHTML(file.status || 'A') + `<span class="file">${filePath(file)}</span></button>` +
      `<span class="row-actions"><button class="btn link" data-act="ws-diff" ${attrs}>查看差异</button>` +
      rowActions.replace(/%[PS]/g, token => token === '%P' ? esc(file.path) : kind) + `</span></div>`;
  }).join('');
  const extra = kind === 'unstaged'
    ? ` · <button class="btn link" data-act="ws-discard-all">丢弃全部未提交更改</button>` : '';
  return `<section class="group"><div class="group-head"><h2>${title}</h2>` +
    `<span class="count">${items.length} 个文件${extra}</span></div>${rows}</section>`;
}

function workspaceHTML() {
  const s = state.status;
  if (!s) return `<div class="scroll"><p class="empty" role="status">${esc(state.statusMessage)}</p></div>`;
  const b = s.branch;
  const head = `<div class="subhead"><div class="ws-head"><span class="ws-branch"><strong>${esc(b.head)}</strong>` +
    `<span class="stat"><span class="add">↑${b.ahead}</span> <span class="del">↓${b.behind}</span></span></span>` +
    `<span class="ws-actions"><button class="btn" data-act="git" data-idx="fetch">获取</button>` +
    `<button class="btn" data-act="git" data-idx="pull">拉取</button>` +
    `<button class="btn" data-act="git" data-idx="push">推送</button></span></div></div>`;
  const conflicts = s.conflicts || [];
  const total = s.staged.length + s.unstaged.length + s.untracked.length + conflicts.length;
  const clean = '<p class="empty" role="status">工作区干净</p>';
  if (!total && !state.commitMessage && document.activeElement?.id !== 'commitMessage') return head + `<div class="scroll">${clean}</div>`;
  const blocked = !total || conflicts.length ? ' disabled' : '';
  const conflict = conflicts.length
    ? `<div class="conflict" role="status"><strong>有 ${conflicts.length} 个文件存在冲突</strong>` +
      `<p>${conflicts.map(item => esc(item.path)).join('、')}</p>` +
      `<p>请先在终端或编辑器中解决冲突</p></div>` : '';
  return head + `<div class="scroll">` + conflict +
    `<div class="commit-box"><label class="field"><span>提交说明</span>` +
    `<textarea id="commitMessage">${esc(state.commitMessage)}</textarea></label>` +
    `<div class="actions"><button class="btn primary" data-act="ws-commit"${blocked}>提交</button>` +
    `<button class="btn" data-act="ws-stage-all"${blocked}>全部暂存</button></div></div>` + (total ? '' : clean) +
    workspaceGroupHTML('已暂存', s.staged, 'staged') +
    workspaceGroupHTML('未暂存', s.unstaged, 'unstaged') +
    workspaceGroupHTML('未跟踪', s.untracked, 'untracked') +
    `</div>`;
}

/* ---------- 渲染：分支 ---------- */
function expandedHTML(key) {
  const entry = state.expanded[key];
  if (!entry) return '';
  const body = entry.files && entry.files.length
    ? fileRowsHTML(entry.files, 'exp-file', () => `data-key="${esc(key)}"`)
    : `<p class="empty" role="status">${esc(entry.message)}</p>`;
  return `<div class="expand">${body}</div>`;
}

function branchesHTML() {
  const refs = state.refs;
  if (!refs.length) return `<div class="scroll"><p class="empty" role="status">没有分支</p></div>`;
  const local = refs.filter(ref => ref.kind === 'head');
  const remote = refs.filter(ref => ref.kind === 'remote');
  const tags = refs.filter(ref => ref.kind === 'tag');
  const localRows = local.map(ref => {
    const key = 'br:' + ref.name;
    const upstream = ref.upstream
      ? `<span class="meta">上游 ${esc(ref.upstream)} · <span class="add">↑${ref.ahead ?? 0}</span> <span class="del">↓${ref.behind ?? 0}</span></span>`
      : `<span class="meta">没有上游分支</span>`;
    const main = ref.current
      ? `<span class="branch-main"><span class="branch-name"><strong>${esc(ref.short)}</strong><span class="chip current">当前</span></span>${upstream}</span>`
      : `<button class="branch-main" data-act="br-switch" data-ref="${esc(ref.name)}">` +
        `<span class="branch-name"><strong>${esc(ref.short)}</strong></span>${upstream}</button>`;
    const actions = ref.current ? '' :
      `<span class="row-actions">` +
      `<button class="btn link" data-act="br-switch" data-ref="${esc(ref.name)}">切换</button>` +
      `<button class="btn link" data-act="br-compare" data-ref="${esc(ref.name)}" aria-expanded="${!!state.expanded[key]}">与当前分支对比</button>` +
      `<button class="btn link" data-act="br-merge" data-ref="${esc(ref.name)}">合并到当前分支</button>` +
      `<button class="btn link" data-act="br-delete" data-ref="${esc(ref.short)}">删除</button></span>`;
    return `<div class="branch-row">${main}${actions}</div>` + expandedHTML(key);
  }).join('');
  const remoteRows = remote.map(ref => {
    const key = 'br:' + ref.name;
    return `<div class="branch-row"><span class="branch-main"><span class="branch-name"><strong>${esc(ref.short)}</strong></span></span>` +
      `<span class="row-actions"><button class="btn link" data-act="br-switch" data-ref="${esc(ref.name)}">切换</button></span></div>` +
      expandedHTML(key);
  }).join('');
  const tagRows = tags.map(ref =>
    `<div class="branch-row"><span class="branch-main"><span class="branch-name"><strong>${esc(ref.short)}</strong></span>` +
    `<span class="meta">${esc(ref.date)}</span></span>` +
    `<span class="row-actions"><button class="btn link" data-act="tag-delete" data-ref="${esc(ref.short)}">删除</button></span></div>`
  ).join('');
  return `<div class="scroll">` +
    `<section class="group"><div class="group-head"><h2>本地分支</h2><span class="count">${local.length} 个</span></div>${localRows}</section>` +
    `<section class="group"><div class="group-head"><h2>远端分支</h2><span class="count">${remote.length} 个</span></div>${remoteRows}</section>` +
    `<section class="group"><div class="group-head"><h2>标签</h2><span class="count">${tags.length} 个</span></div>${tagRows}</section>` +
    `<div class="create"><label class="field"><span>新建分支</span><input id="newBranch" type="text" value="${esc(state.newBranch)}"></label>` +
    `<button class="btn" data-act="br-create">新建分支</button></div>` +
    `<div class="create"><label class="field"><span>新建标签</span><input id="newTag" type="text" value="${esc(state.newTag)}"></label>` +
    `<button class="btn" data-act="tag-create">新建标签</button></div></div>`;
}

/* ---------- 渲染：暂存 ---------- */
function stashHTML() {
  const rows = state.stashes.map(item => {
    const key = 'stash:' + item.ref;
    return `<div class="stash-row"><button class="stash-main" data-act="stash-view" data-ref="${esc(item.ref)}" aria-expanded="${!!state.expanded[key]}">` +
      `<span class="mono">${esc(item.ref)}</span> ${esc(item.message)}<span class="meta">${stamp(item.date)}</span></button>` +
      `<span class="row-actions"><button class="btn link" data-act="stash-view" data-ref="${esc(item.ref)}">查看内容</button>` +
      `<button class="btn link" data-act="stash-pop" data-ref="${esc(item.ref)}">恢复</button>` +
      `<button class="btn link" data-act="stash-apply" data-ref="${esc(item.ref)}">应用</button>` +
      `<button class="btn link" data-act="stash-drop" data-ref="${esc(item.ref)}">删除</button></span></div>` +
      expandedHTML(key);
  }).join('');
  const body = state.stashes.length
    ? `<section class="group">${rows}</section>`
    : `<p class="empty" role="status">${esc(state.stashesMessage || '还没有暂存的更改')}</p>`;
  return `<div class="scroll">${body}` +
    `<div class="create"><input class="input" id="stashMessage" type="text" placeholder="说明（可留空）" aria-label="存入当前更改" value="${esc(state.stashMessage)}">` +
    `<button class="btn" data-act="stash-push">存入当前更改</button></div></div>`;
}

/* ---------- 渲染：统计 ---------- */
function statsHTML() {
  const s = state.stats;
  if (!s) return `<div class="scroll"><p class="empty" role="status">${esc(state.statsMessage)}</p></div>`;
  if (!s.total && !s.contributors.length) return `<div class="scroll"><p class="empty" role="status">没有提交记录</p></div>`;
  const top = Math.max(1, ...s.contributors.map(person => person.count));
  const rank = s.contributors.map(person =>
    `<div class="rank"><span class="name">${esc(person.name)}</span><span class="count">${person.count} 次提交</span>` +
    `<span class="bar"><i style="width:${Math.round(person.count / top * 100)}%"></i></span></div>`).join('');
  const peak = Math.max(1, ...s.months.map(month => month.count));
  const months = s.months.map(month =>
    `<div class="month"><span class="num">${month.count}</span>` +
    `<span class="col"><i style="height:${Math.round(month.count / peak * 100)}%"></i></span>` +
    `<span class="label">${Number(month.date.slice(5))} 月</span></div>`).join('');
  return `<div class="scroll"><section class="block"><h2>贡献者</h2>${rank}</section>` +
    `<section class="block"><h2>最近 90 天提交</h2><div class="months">${months}</div>` +
    `<p class="hint">最近 90 天共 ${s.total} 次提交</p></section></div>`;
}

/* ---------- 总渲染 ---------- */
function panelHTML() {
  if (state.view === 'diff') return diffPageHTML();
  if (state.tab === 'workspace') return workspaceHTML();
  if (state.tab === 'branches') return branchesHTML();
  if (state.tab === 'stash') return stashHTML();
  if (state.tab === 'stats') return statsHTML();
  if (state.page === 'detail') return detailHTML();
  if (state.page === 'history') return historyHTML();
  return commitListHTML();
}
function scrollKey() {
  return [state.tab, state.view, state.page, state.diff ? state.diff.key : '', state.diffMode].join('|');
}
function focusSig() {
  const active = document.activeElement;
  if (!active || active === document.body || !active.closest('.panel')) return null;
  return active.id ? {id: active.id} : {data: {...active.dataset}};
}
function focusNode(signature, root = document) {
  if (signature.id) {
    const element = document.getElementById(signature.id);
    return root.contains(element) ? element : null;
  }
  const entries = Object.entries(signature.data || {});
  return entries.length ? $$('[data-act]', root).find(element => entries.every(([key, value]) => element.dataset[key] === value)) : null;
}

function renderPanel(resetScroll, force) {
  if (state.view === 'diff' && state.diffRendered && !force) return;
  const panel = $('panel-' + state.tab);
  const sig = focusSig();
  const previous = state.renderedPanel ? $('.scroll', $('panel-' + state.renderedPanel)) : null;
  if (previous && state.renderedKey) scrollMemory.set(state.renderedKey, previous.scrollTop);
  // Views are rebuilt from state when selected; retaining hidden diff markup
  // would leave duplicate IDs that can intercept later DOM queries.
  for (const tab of TABS) if (tab.id !== state.tab) $('panel-' + tab.id).replaceChildren();
  panel.innerHTML = panelHTML();
  state.diffRendered = state.view === 'diff';
  state.renderedPanel = state.tab;
  state.renderedKey = scrollKey();
  if (state.view === 'diff') syncDiffMode();
  const next = $('.scroll', panel);
  if (next) next.scrollTop = resetScroll ? 0 : (scrollMemory.get(state.renderedKey) || 0);
  if (sig) focusNode(sig, panel)?.focus({preventScroll: true});
  if (state.page === 'detail' && state.view === 'root' && state.tab === 'commits') measureBody();
}
const scrollMemory = new Map();

// A background read can refresh its cache without rebuilding an unrelated view.
function renderSection(tab, page) {
  if (state.tab === tab && state.view === 'root' && (!page || state.page === page)) renderPanel(false);
}

function measureBody() {
  const body = $('#commitBody'), toggle = $('#bodyToggle');
  if (!body || !toggle) return;
  const overflow = state.bodyExpanded || body.scrollHeight > body.clientHeight + 1;
  toggle.hidden = !overflow;
  state.bodyOverflow = overflow;
}

function renderAll(resetScroll) {
  syncTabs();
  renderPanel(resetScroll, false);
  renderResult();
}

/* ---------- 读取 ---------- */
function activeFilter() {
  const out = {};
  for (const [key, value] of Object.entries(state.filters)) if (value) out[key] = value;
  return out;
}

async function loadCommits(reset) {
  const ticket = ++requestId.list;
  if (reset) {
    state.commitSkip = 0;
    state.commits = [];
    state.moreCommits = false;
    state.commitsLoaded = false;
    state.listMessage = '正在读取提交…';
    renderSection('commits', 'list');
  }
  try {
    const page = await read('commits', {skip: state.commitSkip, filter: activeFilter()});
    if (ticket !== requestId.list) return;
    state.commits = state.commits.concat(page.items);
    state.commitSkip += page.items.length;
    state.moreCommits = page.more;
    state.commitsLoaded = true;
    state.listMessage = state.commits.length ? '' : (state.filtered ? '没有匹配的提交' : '还没有提交');
  } catch (error) {
    if (ticket !== requestId.list) return;
    state.commitsLoaded = true;
    state.moreCommits = false;
    state.listMessage = error.message;
  }
  renderSection('commits', 'list');
}

async function loadSection(tab, key, initial, params) {
  const ticket = ++requestId[key];
  state[key] = initial;
  state[key + 'Message'] = '';
  state[key + 'Loaded'] = false;
  renderSection(tab);
  try {
    const value = await read(key, params);
    if (ticket !== requestId[key]) return;
    state[key] = value;
  } catch (error) {
    if (ticket !== requestId[key]) return;
    state[key + 'Message'] = error.message;
  }
  state[key + 'Loaded'] = true;
  renderSection(tab);
}

const loadStatus = () => loadSection('workspace', 'status', null);
const loadStashes = () => loadSection('stash', 'stashes', []);
const loadStats = () => loadSection('stats', 'stats', null, {ref: ''});

function workspaceVisible() {
  return projectRoot && !document.hidden && state.tab === 'workspace' && state.view === 'root'
    && !state.choosing && !writesInFlight && !dialogCfg && $('projects').hidden;
}

function paintWorkspaceUpdate() {
  // Keep the live textarea in the document, including an active IME composition.
  const editor = document.activeElement;
  if (editor?.id !== 'commitMessage') { renderPanel(false); return; }
  const panel = $('panel-workspace');
  const scroll = $('.scroll', panel);
  const top = scroll.scrollTop;
  const next = document.createElement('template');
  next.innerHTML = workspaceHTML();
  const box = editor.closest('.commit-box');
  const fresh = $('.commit-box', next.content);
  if (!fresh) { renderPanel(false); return; }
  $('.subhead', panel).replaceWith($('.subhead', next.content));
  for (const child of [...scroll.children]) if (child !== box) child.remove();
  box.querySelector('.actions').replaceWith(fresh.querySelector('.actions'));
  const conflict = $('.conflict', next.content);
  if (conflict) box.before(conflict);
  fresh.remove();
  scroll.append(...$('.scroll', next.content).children);
  scroll.scrollTop = top;
}

async function checkWorkspace() {
  if (checkingWorkspace || !workspaceVisible() || !state.statusLoaded) return;
  checkingWorkspace = true;
  const ticket = requestId.status;
  const current = () => ticket === requestId.status && workspaceVisible();
  try {
    const next = await read('status');
    if (!current() || JSON.stringify(next) === JSON.stringify(state.status)) return;
    if (JSON.stringify(next.branch) !== JSON.stringify(state.status?.branch)) {
      const project = await read('refresh');
      if (!current()) return;
      applyProject(project);
      state.commitsLoaded = false;
      state.statsLoaded = false;
      state.expanded = {};
    }
    state.status = next;
    state.statusMessage = '';
    paintWorkspaceUpdate();
  } catch { /* Keep the last displayed status and retry on the next visible check. */ }
  finally { checkingWorkspace = false; }
}

function ensureTabData(id) {
  if (id === 'commits' && !state.commitsLoaded) loadCommits(true);
  if (id === 'workspace') {
    if (!state.statusLoaded) loadStatus();
    else checkWorkspace();
  }
  if (id === 'stash' && !state.stashesLoaded) loadStashes();
  if (id === 'stats' && !state.statsLoaded) loadStats();
}

async function openCommit(id, from) {
  state.page = 'detail';
  state.detailReturn = from || 'list';
  state.selected = id;
  state.detail = null;
  state.detailMessage = '正在读取提交…';
  state.compareHead = false;
  state.filesTarget = null;
  state.files = [];
  state.filesMessage = '正在读取文件…';
  state.bodyExpanded = false;
  state.view = 'root';
  renderPanel(true, true);
  const ticket = ++requestId.detail;
  try {
    const detail = await read('commit', {id});
    if (ticket !== requestId.detail) return;
    state.detail = detail;
    state.detailMessage = '';
    const target = {kind: 'commit', id: detail.id, parent: 0};
    const files = await read('files', {target});
    if (ticket !== requestId.detail) return;
    state.files = files;
    state.filesTarget = target;
    state.filesMessage = files.length ? '' : '这次对比没有文件变更';
  } catch (error) {
    if (ticket !== requestId.detail) return;
    if (state.detail) state.filesMessage = error.message;
    else state.detailMessage = error.message;
  }
  renderSection('commits', 'detail');
}

async function toggleCompareHead() {
  const detail = state.detail;
  if (!detail) return;
  state.compareHead = !state.compareHead;
  state.files = [];
  state.filesMessage = '正在读取文件…';
  renderSection('commits', 'detail');
  const ticket = ++requestId.detail;
  const target = state.compareHead
    ? {kind: 'range', a: detail.id, b: state.headSha || 'HEAD', three: false}
    : {kind: 'commit', id: detail.id, parent: 0};
  try {
    const files = await read('files', {target});
    if (ticket !== requestId.detail) return;
    state.files = files;
    state.filesTarget = target;
    state.filesMessage = files.length ? '' : '这次对比没有文件变更';
  } catch (error) {
    if (ticket === requestId.detail) state.filesMessage = error.message;
  }
  renderSection('commits', 'detail');
}

async function loadHistory(reset) {
  const h = state.history;
  const ticket = ++requestId.history;
  if (reset) {
    h.items = [];
    h.skip = 0;
    h.more = false;
    h.message = '正在读取提交…';
    renderSection('commits', 'history');
  }
  try {
    const page = await read('file-history', {path: h.path, ref: '', skip: h.skip});
    if (ticket !== requestId.history) return;
    h.items = h.items.concat(page.items);
    h.skip += page.items.length;
    h.more = page.more;
    h.message = h.items.length ? '' : '没有匹配的提交';
  } catch (error) {
    if (ticket === requestId.history) h.message = error.message;
  }
  renderSection('commits', 'history');
}

async function toggleExpand(key, target, label) {
  const tab = state.tab;
  if (state.expanded[key]) {
    delete state.expanded[key];
    renderSection(tab);
    return;
  }
  const entry = {target, label: label || '', files: null, message: '正在读取文件…', token: ++requestId.expand};
  state.expanded[key] = entry;
  renderSection(tab);
  try {
    const files = await read('files', {target});
    if (state.expanded[key] !== entry) return;
    entry.files = files;
    entry.message = files.length ? '' : '这次对比没有文件变更';
  } catch (error) {
    if (state.expanded[key] !== entry) return;
    entry.files = [];
    entry.message = error.message;
  }
  renderSection(tab);
}

/* ---------- 差异页：patch 流式读取与 blame ---------- */
let reader = null, buffer = '', finished = true;

function diffNode(selector) {
  return state.view === 'diff' ? $(selector, $('panel-' + state.tab)) : null;
}

function stopDiffReads() {
  // Invalidate pending results before cancellation resolves any outstanding read.
  ++requestId.changes;
  ++requestId.blame;
  reader?.cancel().catch(() => {});
  reader = null;
  buffer = '';
  finished = true;
}

function diffLine(line) {
  let cls = '';
  if (line.startsWith('@@')) cls = 'hunk';
  else if (line.startsWith('+++ ') || line.startsWith('--- ')) cls = 'info';
  else if (line[0] === '+') cls = 'insert';
  else if (line[0] === '-') cls = 'delete';
  else if (line.startsWith('Binary files ')) return node('span', 'line info', '二进制文件已变更');
  return node('span', 'line ' + cls, line);
}

async function pump(ticket) {
  if (ticket !== requestId.changes || state.view !== 'diff') return;
  const patch = diffNode('#patch'), message = diffNode('#patchMessage'), more = diffNode('#moreLines');
  if (!patch) return;
  more.hidden = true;
  const block = document.createDocumentFragment();
  let count = 0;
  while (count < 350) {
    let end = buffer.indexOf('\n');
    if (end < 0 && !finished) {
      const next = await reader.read();
      if (ticket !== requestId.changes) return;
      finished = next.done;
      buffer += next.value || '';
      continue;
    }
    if (end < 0 && !buffer.length) break;
    if (end < 0) end = buffer.length;
    block.append(diffLine(buffer.slice(0, end)));
    count++;
    buffer = buffer.slice(end + 1);
  }
  if (ticket !== requestId.changes || !patch.isConnected) return;
  patch.append(block);
  if (message) message.textContent = patch.childElementCount ? '' : '没有文本差异';
  if (more) more.hidden = finished && !buffer.length;
}

async function loadPatch() {
  const ticket = ++requestId.changes;
  reader?.cancel().catch(() => {});
  reader = null;
  buffer = '';
  finished = false;
  state.patchStarted = true;
  const patch = diffNode('#patch'), message = diffNode('#patchMessage'), more = diffNode('#moreLines');
  if (!patch) return;
  patch.replaceChildren();
  more.hidden = true;
  message.textContent = '正在读取差异…';
  try {
    const response = await api('patch', {target: state.diff.target, file: state.diff.index});
    if (ticket !== requestId.changes) { await response.body?.cancel?.(); return; }
    reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    await pump(ticket);
  } catch (error) {
    const message = diffNode('#patchMessage');
    if (ticket === requestId.changes && message) message.textContent = error.message;
  }
}

function renderBlame() {
  const box = diffNode('#blame'), more = diffNode('#moreBlame'), message = diffNode('#blameMessage');
  if (!box) return;
  box.innerHTML = state.blameLines.map(line =>
    `<div class="blame-line"><span class="blame-meta">${esc(line.author)} · ${day(line.date)} · <span class="hash">${esc(line.sha.slice(0, 7))}</span></span>` +
    `<span class="blame-code">${esc(line.text)}</span></div>`).join('');
  if (more) more.hidden = !state.blameMore;
  if (message) message.textContent = '';
}

async function loadBlame(reset) {
  const ticket = ++requestId.blame;
  if (reset) {
    state.blameLines = [];
    state.blameStart = 1;
    state.blameMore = false;
    state.blameLoaded = false;
  }
  const message = diffNode('#blameMessage');
  if (message) message.textContent = '';
  try {
    const page = await read('blame', {path: state.diff.path, ref: state.diff.rev || '', start: state.blameStart, count: 200});
    if (ticket !== requestId.blame) return;
    state.blameLines = state.blameLines.concat(page.lines);
    state.blameStart += page.lines.length;
    state.blameMore = page.more;
  } catch (error) {
    if (ticket !== requestId.blame) return;
    const message = diffNode('#blameMessage');
    if (message) message.textContent = error.message;
  }
  state.blameLoaded = true;
  renderBlame();
}

function openDiff(config) {
  stopDiffReads();
  state.view = 'diff';
  state.diff = config;
  state.diffMode = config.mode || 'diff';
  state.blameLines = [];
  state.blameStart = 1;
  state.blameMore = false;
  state.blameLoaded = false;
  state.patchStarted = false;
  state.diffRendered = false;
  renderPanel(true, true);
  if (state.diffMode === 'blame') loadBlame(true);
  else loadPatch();
}

function setDiffMode(mode) {
  if (state.diffMode === mode) return;
  state.diffMode = mode;
  state.renderedKey = scrollKey();
  syncDiffMode();
  if (mode === 'blame') { if (!state.blameLoaded) loadBlame(true); }
  else if (!state.patchStarted) loadPatch();
}

/* ---------- 确认弹层 ---------- */
let dialogCfg = null, dialogTrigger = null;

function openDialog(cfg, trigger) {
  dialogCfg = cfg;
  dialogTrigger = trigger || document.activeElement;
  $('dlgTitle').textContent = cfg.title;
  $('dlgDesc').textContent = cfg.desc;
  const field = $('dialogField');
  field.hidden = !cfg.word;
  if (cfg.word) {
    field.querySelector('span').textContent = `输入「${cfg.word}」以确认`;
    $('dialogInput').value = '';
  }
  const ok = $('dialogOk');
  ok.textContent = cfg.ok || '确认';
  ok.className = 'btn ' + (cfg.word ? 'danger' : 'primary');
  ok.disabled = !!cfg.word;
  $('scrim').hidden = false;
  $('dialogCancel').focus();
}
function closeDialog() {
  $('scrim').hidden = true;
  dialogCfg = null;
  const trigger = dialogTrigger;
  dialogTrigger = null;
  trigger?.focus?.();
}
$('dialogInput').addEventListener('input', event => {
  if (dialogCfg) $('dialogOk').disabled = event.target.value.trim() !== dialogCfg.word;
});
$('scrim').addEventListener('keydown', event => {
  if (event.key === 'Escape') { event.preventDefault(); closeDialog(); return; }
  if (event.key !== 'Tab') return;
  const focusable = $$('button:not(:disabled), input:not(:disabled)', $('dialog')).filter(el => !el.closest('[hidden]'));
  const first = focusable[0], last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});
$('scrim').addEventListener('mousedown', event => { if (event.target === $('scrim')) closeDialog(); });

/* ---------- 写操作 ---------- */
function plan(kind, arg) {
  switch (kind) {
    case 'checkout': return {
      title: '切换分支', desc: `将切换到 ${arg.name}。`, ok: '确认',
      steps: [['checkout', {ref: arg.ref}]], done: `已切换到 ${arg.name}。`
    };
    case 'create-branch': return {
      title: '新建分支', desc: `将新建分支 ${arg}。`, ok: '确认',
      steps: [['create-branch', {name: arg}]], done: '已新建分支。',
      after: () => { state.newBranch = ''; }
    };
    case 'create-tag': return {
      title: '新建标签', desc: `将新建标签 ${arg}。`, ok: '确认',
      steps: [['create-tag', {name: arg}]], done: '已新建标签。',
      after: () => { state.newTag = ''; }
    };
    case 'merge': return {
      title: '合并到当前分支', desc: `将把 ${arg.name} 合并到当前分支。`, ok: '确认',
      steps: [['merge', {ref: arg.ref}]], done: `已将 ${arg.name} 合并到当前分支。`
    };
    case 'stage': return {
      title: '暂存', desc: `将暂存 ${arg.paths.length} 个文件。`, ok: '确认',
      steps: [['stage', {paths: arg.paths}]], done: `已暂存 ${arg.paths.length} 个文件。`
    };
    case 'unstage': return {
      title: '取消暂存', desc: `将取消暂存 ${arg.paths.length} 个文件。`, ok: '确认',
      steps: [['unstage', {paths: arg.paths}]], done: `已取消暂存 ${arg.paths.length} 个文件。`
    };
    case 'stage-all': return {
      title: '全部暂存', desc: '将暂存全部更改。', ok: '确认',
      steps: [['stage-all', {}]], done: '已暂存全部更改。'
    };
    case 'commit': return {
      title: '提交', desc: '将用当前说明创建提交。', ok: '确认',
      steps: [['commit', {message: arg}]], done: '已创建提交。',
      after: () => { state.commitMessage = ''; }
    };
    case 'stash-push': return {
      title: '存入当前更改', desc: '将把当前更改存入暂存。', ok: '确认',
      steps: [['stash-push', arg ? {message: arg} : {}]], done: '已存入当前更改。',
      after: () => { state.stashMessage = ''; }
    };
    case 'stash-pop': return {
      title: '恢复', desc: `将恢复 ${arg} 并删除该记录。`, ok: '确认',
      steps: [['stash-pop', {ref: arg}]], done: '已恢复暂存并删除记录。'
    };
    case 'stash-apply': return {
      title: '应用', desc: `将应用 ${arg}，记录保留。`, ok: '确认',
      steps: [['stash-apply', {ref: arg}]], done: '已应用暂存，记录保留。'
    };
    case 'fetch': return {
      title: '获取', desc: '将从远端获取最新引用。', ok: '确认',
      steps: [['fetch', {}]], done: '获取已完成。', network: true
    };
    case 'pull': return {
      title: '拉取', desc: '将拉取并合并远端更改。', ok: '确认',
      steps: [['pull', {}]], done: '拉取已完成。', network: true
    };
    case 'push': return {
      title: '推送', desc: '将推送本地提交到远端。', ok: '确认',
      steps: [['push', {}]], done: '推送已完成。', network: true
    };
    case 'delete-branch': return {
      title: '删除分支', desc: `将删除分支 ${arg} 及其尚未合并的提交，此操作无法撤销。`,
      ok: `删除分支 ${arg}`, word: arg,
      steps: [['delete-branch', {name: arg}]], done: '删除分支已完成。'
    };
    case 'delete-tag': return {
      title: '删除标签', desc: `将删除标签 ${arg}，此操作无法撤销。`,
      ok: `删除标签 ${arg}`, word: arg,
      steps: [['delete-tag', {name: arg}]], done: '删除标签已完成。'
    };
    case 'stash-drop': return {
      title: '删除暂存', desc: `将删除 ${arg}，其中的更改将无法恢复。`,
      ok: '删除暂存', word: arg,
      steps: [['stash-drop', {ref: arg}]], done: '删除暂存已完成。'
    };
    case 'reset': return {
      title: '重置到此提交', desc: `将把当前分支重置到 ${arg}，并丢弃其后的所有提交与工作区更改。`,
      ok: '重置并丢弃其后的更改', word: arg.slice(0, 7),
      steps: [['reset', {mode: 'hard', ref: arg}]], done: '重置到此提交已完成。'
    };
    case 'discard': return {
      title: '丢弃更改', desc: `将丢弃 ${arg.path} 中尚未暂存的更改，此操作无法撤销。`,
      ok: '丢弃更改', word: basename(arg.path),
      steps: [['discard', arg.untracked ? {paths: [arg.path], untracked: true} : {paths: arg.paths}]],
      done: '丢弃更改已完成。'
    };
    case 'discard-all': return {
      title: '丢弃全部未提交更改', desc: `将丢弃 ${arg.count} 个文件中尚未暂存的更改，此操作无法撤销。`,
      ok: '丢弃全部未提交更改', word: '丢弃',
      steps: arg.steps, done: '丢弃全部未提交更改已完成。'
    };
    default: return null;
  }
}

function gitOutput(result) {
  return [result.stderr, result.stdout].map(text => (text || '').trim()).filter(Boolean).join('\n');
}
function failureDetail(result) {
  if (result.timedOut) return 'Git 命令超时。';
  const parts = [`git 返回退出码 ${result.code}。`];
  if (result.conflicts && result.conflicts.length) parts.push(`有 ${result.conflicts.length} 个文件存在冲突。`);
  return parts.join('');
}

async function run(cfg) {
  ++requestId.status;
  ++writesInFlight;
  try { await runSteps(cfg); } finally { --writesInFlight; }
}

async function runSteps(cfg) {
  const project = requestId.project;
  const controller = new AbortController();
  const action = cfg.steps[0][0];
  if (cfg.network) {
    state.task = {action, controller};
    state.result = null;
    renderResult();
  }
  const results = [];
  let error = null;
  try {
    for (const [name, params] of cfg.steps) results.push(await write(name, params, {signal: controller.signal}));
  } catch (issue) { error = issue; }
  if (project !== requestId.project) return;
  state.task = null;
  if (error) {
    state.result = error.name === 'AbortError'
      ? {ok: false, detail: `已请求取消 ${action}。操作可能已部分完成，请刷新检查仓库和远端状态。`}
      : {ok: false, detail: error.message || '操作没有完成'};
    renderResult();
    return;
  }
  const failed = results.find(item => !item.ok);
  const outputs = results.map(gitOutput).filter(Boolean).join('\n');
  const last = results[results.length - 1];
  if (last && last.project) applyProject(last.project);
  if (!failed && cfg.after) cfg.after();
  state.result = failed
    ? {ok: false, detail: failureDetail(failed), output: outputs}
    : {ok: true, detail: cfg.done, output: outputs};
  renderResult();
  const refresh = [...new Set(results.flatMap(item => item.refresh || []))];
  const jobs = [];
  if (refresh.includes('status')) jobs.push(loadStatus());
  if (refresh.includes('stashes')) jobs.push(loadStashes());
  if (refresh.includes('commits')) jobs.push(loadCommits(true));
  if (state.tab === 'stats') jobs.push(loadStats());
  await Promise.all(jobs);
  if (project === requestId.project) renderAll(false);
}

function confirm(kind, arg, trigger) {
  const cfg = plan(kind, arg);
  if (cfg) openDialog(cfg, trigger);
}

/* ---------- 动作 ---------- */
function applyFilters() {
  state.filters = {...state.draft};
  state.filtered = Object.values(state.filters).some(Boolean);
  loadCommits(true);
}
function clearFilters() {
  state.filters = {...EMPTY_FILTERS};
  state.draft = {...EMPTY_FILTERS};
  state.filtered = false;
  loadCommits(true);
}

async function copyHash() {
  const id = state.detail?.id;
  if (!id) return;
  try {
    try {
      await navigator.clipboard.writeText(id);
    } catch {
      const area = node('textarea', '', id);
      area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
      document.body.append(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      if (!ok) throw new Error('操作没有完成');
    }
    state.result = {ok: true, detail: '完整哈希已复制到剪贴板。'};
  } catch (error) {
    state.result = {ok: false, detail: error.message || '操作没有完成'};
  }
  renderResult();
}

function openFileDiff(index, mode) {
  const file = state.files[index];
  if (!file) return;
  const detail = state.detail;
  openDiff({
    key: 'detail:' + detail.id + ':' + index,
    title: file.before ? `${file.before} → ${file.path}` : file.path,
    meta: `<span class="hash">${esc(detail.id.slice(0, 7))}</span> · ${esc(detail.subject || '（无提交说明）')}`,
    target: state.filesTarget || {kind: 'commit', id: detail.id, parent: 0},
    index,
    path: file.path,
    rev: detail.id,
    canBlame: true,
    mode,
    backTo: 'detail',
    backFocus: {data: {act: 'file', idx: String(index)}}
  });
}

function openWorktreeDiff(stage, path) {
  const label = STAGE_LABEL[stage] || stage;
  openDiff({
    key: `worktree:${stage}:${path}`,
    title: path,
    meta: esc(label),
    target: {kind: 'worktree', stage, path},
    index: 0,
    path,
    rev: '',
    canBlame: false,
    backTo: 'root',
    backFocus: {data: {act: 'ws-diff', stage, path}}
  });
}

function openExpandedDiff(key, index) {
  const entry = state.expanded[key];
  const file = entry?.files?.[index];
  if (!file) return;
  openDiff({
    key: `expand:${key}:${index}`,
    title: file.before ? `${file.before} → ${file.path}` : file.path,
    meta: esc(entry.label || ''),
    target: entry.target,
    index,
    path: file.path,
    rev: '',
    canBlame: false,
    backTo: 'root',
    backFocus: {data: {act: 'exp-file', key, idx: String(index)}}
  });
}

function closeDiff() {
  const back = state.diff;
  stopDiffReads();
  state.view = 'root';
  state.diff = null;
  state.diffRendered = false;
  renderPanel(false, true);
  if (back?.backFocus) focusNode(back.backFocus, $('panel-' + state.tab))?.focus({preventScroll: true});
}

function discardAllPlan() {
  const s = state.status;
  if (!s) return null;
  const tracked = pathsOf(s.unstaged);
  const untracked = s.untracked.map(item => item.path);
  const steps = [];
  if (tracked.length) steps.push(['discard', {paths: tracked}]);
  if (untracked.length) steps.push(['discard', {paths: untracked, untracked: true}]);
  if (!steps.length) return null;
  return {count: s.unstaged.length + s.untracked.length, steps};
}

function fileFromRow(el) {
  const stage = el.dataset.stage;
  const path = el.dataset.path;
  const group = state.status?.[stage] || [];
  const file = group.find(item => item.path === path);
  return {stage, path, file};
}

function handle(act, el) {
  const idx = el.dataset.idx;
  const ref = el.dataset.ref;
  switch (act) {
    case 'tab': setTab(idx, false); break;
    case 'commit': openCommit(ref, state.page === 'history' ? 'history' : 'list'); break;
    case 'detail-back':
      if (state.detailReturn === 'history') { state.page = 'history'; state.view = 'root'; renderPanel(true, true); }
      else { state.page = 'list'; state.view = 'root'; renderPanel(true, true); }
      break;
    case 'history-back':
      state.page = 'detail';
      state.view = 'root';
      if (!state.detail || state.detail.id !== state.history.returnCommit) {
        openCommit(state.history.returnCommit, state.history.returnFrom);
      } else {
        state.selected = state.detail.id;
        renderPanel(true, true);
      }
      break;
    case 'more-commits': loadCommits(false); break;
    case 'history-more': loadHistory(false); break;
    case 'filter': applyFilters(); break;
    case 'filter-clear': clearFilters(); break;
    case 'toggle-body': state.bodyExpanded = !state.bodyExpanded; renderPanel(false); break;
    case 'copy-hash': copyHash(); break;
    case 'compare-head': toggleCompareHead(); break;
    case 'reset-hard': if (state.detail) confirm('reset', state.detail.id, el); break;
    case 'file': openFileDiff(Number(idx), 'diff'); break;
    case 'file-blame': openFileDiff(Number(idx), 'blame'); break;
    case 'file-history': {
      const file = state.files[Number(idx)];
      if (!file) break;
      state.history = {
        path: file.path, rev: state.detail.id, revSubject: state.detail.subject || '（无提交说明）',
        returnCommit: state.detail.id, returnFrom: state.detailReturn,
        items: [], skip: 0, more: false, message: ''
      };
      state.page = 'history';
      state.view = 'root';
      renderPanel(true, true);
      loadHistory(true);
      break;
    }
    case 'diff-back': closeDiff(); break;
    case 'mode': setDiffMode(idx); break;
    case 'more-lines': {
      const ticket = requestId.changes;
      pump(ticket).catch(error => {
        const message = diffNode('#patchMessage');
        if (ticket === requestId.changes && message) message.textContent = error.message;
      });
      break;
    }
    case 'more-blame': loadBlame(false); break;
    case 'git': confirm(idx, null, el); break;
    case 'task-cancel': state.task?.controller.abort(); break;
    case 'ws-diff': {
      const {stage, path} = fileFromRow(el);
      if (stage && path) openWorktreeDiff(stage, path);
      break;
    }
    case 'ws-stage': {
      const {path, file} = fileFromRow(el);
      if (path) confirm('stage', {paths: file?.before ? [file.before, path] : [path]}, el);
      break;
    }
    case 'ws-unstage': {
      const {path, file} = fileFromRow(el);
      if (path) confirm('unstage', {paths: file?.before ? [file.before, path] : [path]}, el);
      break;
    }
    case 'ws-discard': {
      const {stage, path, file} = fileFromRow(el);
      if (!path) break;
      confirm('discard', {
        path,
        paths: file?.before ? [file.before, path] : [path],
        untracked: stage === 'untracked'
      }, el);
      break;
    }
    case 'ws-discard-all': {
      const arg = discardAllPlan();
      if (arg) confirm('discard-all', arg, el);
      break;
    }
    case 'ws-commit': confirm('commit', state.commitMessage.trim(), el); break;
    case 'ws-stage-all': confirm('stage-all', null, el); break;
    case 'br-switch': {
      const found = state.refs.find(item => item.name === ref);
      if (found) confirm('checkout', {ref: found.name, name: found.short}, el);
      break;
    }
    case 'br-compare': {
      const key = 'br:' + ref;
      const found = state.refs.find(item => item.name === ref);
      toggleExpand(key, {kind: 'range', a: state.headSha || 'HEAD', b: found?.sha || ref, three: true}, found ? found.short : ref);
      break;
    }
    case 'br-merge': {
      const found = state.refs.find(item => item.name === ref);
      if (found) confirm('merge', {ref: found.name, name: found.short}, el);
      break;
    }
    case 'br-delete': confirm('delete-branch', ref, el); break;
    case 'tag-delete': confirm('delete-tag', ref, el); break;
    case 'br-create': if (state.newBranch.trim()) confirm('create-branch', state.newBranch.trim(), el); break;
    case 'tag-create': if (state.newTag.trim()) confirm('create-tag', state.newTag.trim(), el); break;
    case 'exp-file': openExpandedDiff(el.dataset.key, Number(idx)); break;
    case 'stash-view': {
      const key = 'stash:' + ref;
      const item = state.stashes.find(item => item.ref === ref);
      toggleExpand(key, {kind: 'stash', ref: item?.sha || ref}, ref);
      break;
    }
    case 'stash-pop': confirm('stash-pop', ref, el); break;
    case 'stash-apply': confirm('stash-apply', ref, el); break;
    case 'stash-drop': confirm('stash-drop', ref, el); break;
    case 'stash-push': confirm('stash-push', state.stashMessage.trim(), el); break;
    case 'dialog-cancel': closeDialog(); break;
    case 'dialog-ok': {
      const cfg = dialogCfg;
      closeDialog();
      if (cfg) run(cfg);
      break;
    }
    default: break;
  }
}

/* ---------- 事件 ---------- */
document.addEventListener('click', event => {
  const el = event.target.closest('[data-act]');
  if (el) { handle(el.dataset.act, el); return; }
  if (!$('projects').hidden && !$('projects').contains(event.target) && !$('project').contains(event.target)) toggleProjects(false);
});
document.addEventListener('input', event => {
  const id = event.target.id;
  if (id === 'fQ') state.draft.q = event.target.value;
  else if (id === 'fAuthor') state.draft.author = event.target.value;
  else if (id === 'fPath') state.draft.path = event.target.value;
  else if (id === 'fSince') state.draft.since = event.target.value;
  else if (id === 'fUntil') state.draft.until = event.target.value;
  else if (id === 'commitMessage') state.commitMessage = event.target.value;
  else if (id === 'newBranch') state.newBranch = event.target.value;
  else if (id === 'newTag') state.newTag = event.target.value;
  else if (id === 'stashMessage') state.stashMessage = event.target.value;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('projects').hidden) {
    toggleProjects(false);
    $('project').focus({preventScroll: true});
    return;
  }
  if (event.key === 'Enter' && event.target.closest?.('.filters')) { event.preventDefault(); applyFilters(); }
});
$('project').onclick = () => toggleProjects($('projects').hidden);
$('tabs').addEventListener('keydown', event => {
  const keys = {ArrowLeft: -1, ArrowRight: 1, Home: 0, End: TABS.length - 1};
  if (!(event.key in keys)) return;
  event.preventDefault();
  const current = TABS.findIndex(tab => tab.id === state.tab);
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? TABS.length - 1
    : (current + keys[event.key] + TABS.length) % TABS.length;
  setTab(TABS[next].id, true);
});
matchMedia('(min-width:900px)').addEventListener('change', () => renderPanel(false));

/* ---------- 启动 ---------- */
function resetData() {
  // A project switch invalidates every pending read, including cache-only reads.
  for (const key of Object.keys(requestId)) ++requestId[key];
  stopDiffReads();
  state.headSha = '';
  state.commits = []; state.commitSkip = 0; state.moreCommits = false; state.commitsLoaded = false;
  state.listMessage = ''; state.filtered = false;
  state.filters = {...EMPTY_FILTERS}; state.draft = {...EMPTY_FILTERS};
  state.detail = null; state.detailMessage = ''; state.files = []; state.filesTarget = null; state.filesMessage = '';
  state.compareHead = false; state.bodyExpanded = false; state.selected = '';
  state.history = {path: '', rev: '', revSubject: '', returnCommit: '', returnFrom: 'list', items: [], skip: 0, more: false, message: ''};
  state.status = null; state.statusMessage = ''; state.statusLoaded = false; state.commitMessage = '';
  state.stashes = []; state.stashesMessage = ''; state.stashesLoaded = false; state.stashMessage = '';
  state.stats = null; state.statsMessage = ''; state.statsLoaded = false;
  state.expanded = {};
  state.newBranch = ''; state.newTag = '';
  state.result = null; state.task = null;
  state.view = 'root'; state.page = 'list'; state.diff = null; state.diffRendered = false;
  state.tab = 'commits';
  scrollMemory.clear();
  state.renderedKey = '';
  renderAll(true);
}

async function boot() {
  const project = requestId.project;
  syncTabs();
  try {
    await loadStatus();
  } catch { /* 状态读取失败时仍进入提交视图 */ }
  if (project !== requestId.project) return;
  const s = state.status;
  const dirty = !!s && (s.staged.length + s.unstaged.length + s.untracked.length + (s.conflicts || []).length) > 0;
  state.tab = dirty ? 'workspace' : 'commits';
  state.view = 'root';
  state.diff = null;
  state.diffRendered = false;
  syncTabs();
  renderPanel(true, true);
  renderResult();
  ensureTabData(state.tab);
}

async function choose(index) {
  // Choosing changes the service session; only one owner may submit at a time.
  if (state.choosing) return;
  state.choosing = true;
  ++requestId.status;
  projectMessage.textContent = '正在打开项目…';
  renderProjects();
  try {
    const project = await read('choose', {index});
    projectMessage.textContent = '';
    toggleProjects(false);
    resetData();
    applyProject(project);
    await boot();
  } catch (error) {
    projectMessage.textContent = error.message;
  } finally {
    state.choosing = false;
    renderProjects();
  }
}

renderTabs();
syncTabs();
renderPanel(true, true);
renderResult();
try {
  const project = await read('project');
  applyProject(project);
  if (project.name) {
    await boot();
  } else {
    state.listMessage = choices.length ? '选择要查看的项目' : '本机没有可用的项目';
    renderPanel(true, true);
    if (choices.length) toggleProjects(true);
  }
} catch (error) {
  state.listMessage = error.message;
  renderPanel(true, true);
}
window.addEventListener('focus', checkWorkspace);
document.addEventListener('visibilitychange', checkWorkspace);
setInterval(checkWorkspace, 5000);
if (!window.gitWorkbenchApi) setInterval(() => fetch('alive').catch(() => {}), 300000);
