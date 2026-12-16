// 看板前端：项目切换、列渲染、拖拽/按钮改状态、详情抽屉、SSE 实时刷新。
import { fmtDateTime, fmtClock } from './timefmt.js';
import { htmlSrcdoc } from './html-preview.js';

const COLUMNS = ['backlog', 'todo', 'in_progress', 'blocked', 'in_review', 'done'];
// 状态元数据：label 用于展示，desc 为列头说明文字；颜色由 CSS 按 data-col/data-status 渲染
const STATUS_META = {
  backlog: { label: '待规划', desc: '想法池 · 想清楚再排进待办' },
  todo: { label: '待办', desc: '已就绪 · Agent 从这里认领' },
  in_progress: { label: '进行中', desc: 'Agent 正在执行' },
  blocked: { label: '阻塞', desc: '卡住了 · 看评论里需要什么' },
  in_review: { label: '待验收', desc: '做完了 · 等你验收' },
  done: { label: '已完成', desc: '验收通过 · 只有你能放进这列' },
  canceled: { label: '已取消', desc: '不再执行' },
};
const STATUS_LABEL = Object.fromEntries(Object.entries(STATUS_META).map(([k, v]) => [k, v.label]));
const PRIORITY_LABEL = { low: '低', normal: '普通', high: '高' };
// 与服务端 TRANSITIONS 保持一致
const TRANSITIONS = {
  backlog: ['todo', 'canceled'],
  todo: ['in_progress', 'backlog', 'canceled'],
  in_progress: ['in_review', 'blocked', 'todo', 'backlog', 'canceled'],
  blocked: ['in_progress', 'todo', 'canceled'],
  in_review: ['done', 'in_progress', 'todo', 'backlog', 'canceled'],
  done: ['todo', 'backlog', 'canceled'],
  canceled: [],
};

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

// 轻量 markdown 渲染（评论正文用）：先整体转义防 XSS，再转换语法。
// 支持：围栏/行内代码、标题(# ~ ####)、无序/有序列表、**加粗**、*斜体*、http(s) 与站内 / 开头链接。
// 代码块/行内代码/链接先替换成占位符，避免被后续规则二次处理，结尾统一还原。
function md(src) {
  const raw = String(src ?? '');
  if (!raw.trim()) return esc(raw);
  const stash = [];
  const keep = (html) => { stash.push(html); return `\u0001${stash.length - 1}\u0002`; };
  let text = esc(raw);
  text = text.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (m, code) => keep(`<pre class="md-code"><code>${code.replace(/\n$/, '')}</code></pre>`));
  text = text.replace(/`([^`\n]+)`/g, (m, code) => keep(`<code class="md-inline">${code}</code>`));
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+|\/[^)\s]+)\)/g, (m, label, url) => keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`));
  const inline = (s) => s
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(\S(?:[^*\n]*\S)?)\*/g, '<em>$1</em>');
  const out = [];
  let list = null; // 'ul' | 'ol' | null
  const closeList = () => { if (list) { out.push(list === 'ul' ? '</ul>' : '</ol>'); list = null; } };
  const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isTableSep = (l) => /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/.test(l);
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // 表格：| 表头 | 行 + | --- | 分隔行，后续连续的 | … | 行为数据行
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      closeList();
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && isTableRow(lines[i]); i++) rows.push(cells(lines[i]));
      i--;
      out.push(`<table class="md-table"><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    const block = line.match(/^(\u0001\d+\u0002)\s*$/);
    if (block) { closeList(); out.push(stash[+line.trim().slice(1, -1)]); continue; } // 占位符独占一行 = 代码块
    const h = line.match(/^(#{1,4})\s+(.+)/);
    if (h) { closeList(); out.push(`<div class="md-h md-h${h[1].length}">${inline(h[2])}</div>`); continue; }
    const ul = line.match(/^\s*[-*]\s+(.+)/);
    if (ul) { if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(ul[1])}</li>`); continue; }
    const ol = line.match(/^\s*\d+[.)]\s+(.+)/);
    if (ol) { if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(ol[1])}</li>`); continue; }
    closeList();
    out.push(line.trim() === '' ? '<div class="md-gap"></div>' : `<div>${inline(line)}</div>`);
  }
  closeList();
  return out.join('').replace(/\u0001(\d+)\u0002/g, (m, i) => stash[+i]);
}

const state = {
  projects: [],
  projectIds: loadProjectIds(), // 多选项目筛选（[] = 全部项目），持久化在 localStorage
  projectPanelOpen: false, // 多选面板展开状态（SSE/项目重载重渲时保持）
  tasks: [],
  documents: [], // 全部交付文档的索引（内容按需打开时加载）
  archive: [], // 已完成且已归档的任务索引；只在归档库展示
  archiveSelected: new Set(),
  openArchiveTask: null,
  trash: [],
  trashSelected: new Set(),
  openDocument: null,
  documentVersionFilter: 'latest',
  runs: new Map(), // taskId -> {agent, pid, started_at}
  colToggles: {}, // 移动端手风琴：col -> true=固定展开 / false=固定折叠
  showCanceled: localStorage.getItem('taskboard_canceled') === '1',
  settings: { agents: ['codex', 'kimi', 'reasonix', 'dsh'] }, // 服务端全局设置，loadSettings 覆盖
  agentOptions: null, // 各 agent 可选的思考/权限档位，loadAgentOptions 覆盖（GET /api/agent-options）
  promptDefaults: null, // 内置执行 prompt 模板（首次打开设置页时拉取）
  openTaskId: null,
  openTask: null, // 抽屉中任务详情（含 version、comments）
  historyOpen: false, // 抽屉里「更早评论」折叠条的展开状态（SSE 重渲时保持；换任务时重置）
  selectMode: false, // 多选模式（合并融合入口）：卡片显示勾选框，点卡片 = 勾选而非开抽屉
  selected: new Set(), // 多选模式勾选的 taskId
  reviewSeen: {}, // 「待验收」已查看标记 {taskId: seen_at}，存服务端（review_seen 表），所有设备共享
};
localStorage.removeItem('taskboard_review_seen'); // 旧版本地缓存（localStorage 时代）一次性清理

let memoryTaskId = null;
let memoryReview = null;
let memoryPollTimer = null;
let memorySelected = new Set();
let memoryConfirmed = new Set();
let memorySelectionAnalysisId = null;
let memoryRestart = false;
let memoryLastError = '';
let memoryMirrorWarning = '';
let memoryAgentChoice = null;
let memoryModelChoice = '';

// 可参与合并融合的任务状态（与 server/db.mjs 的 MERGEABLE_STATUSES 保持一致；已取消/进行中除外）
const MERGEABLE_STATUSES = ['backlog', 'todo', 'blocked', 'in_review', 'done'];
function canSelectTask(t) { return t.status !== 'in_progress' && !state.runs.has(t.id); }

// ---------- Token 与 API ----------
function getToken() { return localStorage.getItem('taskboard_token') || ''; }

// 项目多选筛选的持久化（taskboard_projects，JSON 数组；[] = 全部项目）
function loadProjectIds() {
  try {
    const v = JSON.parse(localStorage.getItem('taskboard_projects') || '[]');
    return Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  } catch { return []; }
}
function saveProjectIds() {
  localStorage.setItem('taskboard_projects', JSON.stringify(state.projectIds));
}

// 「待验收」未查看标记：已查看状态存服务端（GET/POST review-seen，task_id → seen_at），
// 所有设备共享且随 SSE 实时同步；任务 updated_at 晚于 seen_at（重新交付/有更新）即重新视为未查看。
// 打开抽屉即标记：先本地乐观更新摘掉标记，再异步落库（失败不打扰，下次重载以服务端为准）
function markReviewSeen(id, task) {
  const t = task || state.tasks.find((x) => x.id === id);
  if (!t || t.status !== 'in_review') return;
  const seenAt = state.reviewSeen[id];
  if (seenAt && Date.parse(seenAt) >= Date.parse(t.updated_at)) return;
  state.reviewSeen[id] = new Date().toISOString();
  api(`/api/tasks/${id}/review-seen`, { method: 'POST' }).catch(() => { /* 静默：下次重载以服务端为准 */ });
  // 不整板重渲：只摘掉这张卡的未查看标记
  const card = document.querySelector(`.card[data-id="${id}"]`);
  if (card) {
    card.classList.remove('unseen');
    card.querySelector('.unseen-pill')?.remove();
  }
}

// 支持 ?token=xxx 与 #token=xxx 链接直接登录：写入 localStorage 后从地址栏抹掉
// （#token= 是分享链接格式：hash 不发给服务器，只能在这里读出；?token= 保留兼容旧链接）
(function adoptTokenFromUrl() {
  let t = new URLSearchParams(location.search).get('token');
  const hashMatch = location.hash.match(/[#&]token=([^&]+)/);
  if (!t && hashMatch) t = decodeURIComponent(hashMatch[1]);
  if (!t) return;
  localStorage.setItem('taskboard_token', t.trim());
  const url = new URL(location.href);
  url.searchParams.delete('token');
  if (hashMatch) {
    // 从 hash 中抹掉 token 参数，保留其余片段；抹完只剩 "#" 则清空
    const clean = url.hash.replace(/#token=[^&]*&?/, '#').replace(/&token=[^&]*/, '');
    url.hash = clean === '#' ? '' : clean;
  }
  history.replaceState(null, '', url);
})();

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401) {
    const t = await promptDlg('需要访问 Token（服务端设置或 TASKBOARD_TOKEN）：', token);
    if (t !== null) {
      localStorage.setItem('taskboard_token', t.trim());
      return api(path, { method, body });
    }
    throw new Error('未授权');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error?.message || `请求失败 (${res.status})`);
    err.code = data?.error?.code;
    err.current = data?.error?.current;
    throw err;
  }
  return data;
}

// type: 'info'（默认，中性深色）| 'error'（红色，仅真正的错误用，避免普通提示被误读成报错）
function toast(message, type = 'info') {
  const el = $('#toast');
  el.textContent = message;
  el.classList.remove('hidden');
  el.classList.toggle('error', type === 'error');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3500);
}

// 操作按钮防重复点击/抖动：请求期间禁用 + loading 动画，结束后恢复
async function withLoading(btn, fn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.classList.add('loading');
  try { await fn(); } finally {
    btn.disabled = false;
    btn.classList.remove('loading');
  }
}

// ---------- 自定义确认/输入对话框（替代原生 confirm/prompt，移动端风格统一） ----------
// confirm 语义 resolve(true/false)；带 input 时 resolve(输入串/null)
function showDialog({ message, okText = '确定', danger = false, input = null }) {
  return new Promise((resolve) => {
    const bd = $('#dlg-backdrop');
    const inputEl = $('#dlg-input');
    const okBtn = $('#dlg-ok');
    const cancelBtn = $('#dlg-cancel');
    const useInput = input !== null;
    $('#dlg-msg').textContent = message;
    okBtn.textContent = okText;
    okBtn.classList.toggle('danger', danger);
    inputEl.classList.toggle('hidden', !useInput);
    if (useInput) inputEl.value = input.value ?? '';
    const cleanup = (val) => {
      bd.classList.add('hidden');
      document.removeEventListener('keydown', onKey);
      okBtn.onclick = cancelBtn.onclick = null;
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') cleanup(useInput ? null : false);
      else if (e.key === 'Enter' && useInput && document.activeElement === inputEl) cleanup(inputEl.value);
    };
    okBtn.onclick = () => cleanup(useInput ? inputEl.value : true);
    cancelBtn.onclick = () => cleanup(useInput ? null : false);
    // 注意：点击背板不关闭（防止误触丢失选择），只能点按钮或 Esc
    document.addEventListener('keydown', onKey);
    bd.classList.remove('hidden');
    setTimeout(() => (useInput ? inputEl : okBtn).focus(), 50);
  });
}
const confirmDlg = (message, opts = {}) => showDialog({ ...opts, message });
const promptDlg = (message, value = '') => showDialog({ message, input: { value } });

// ---------- 数据加载 ----------
async function loadSettings() {
  state.settings = await api('/api/settings');
  syncAgentToggles();
}

// 各 agent 的模型/思考/权限清单由后端统一下发（GET /api/agent-options，读各家 CLI 本地配置）；
// 拉取失败（如旧版服务进程没这个接口）时用 AGENT_OPTIONS_FALLBACK 兜底，保证选项行不消失
async function loadAgentOptions() {
  state.agentOptions = await api('/api/agent-options');
}

async function loadProjects() {
  state.projects = await api('/api/projects');
  const before = state.projectIds.length;
  state.projectIds = state.projectIds.filter((id) => state.projects.some((p) => p.id === id));
  if (state.projectIds.length !== before) saveProjectIds(); // 项目被删则从筛选中剔除
  renderProjectSelect();
  renderSettingsProjects();
  await loadTasks();
}

async function loadTasks() {
  const qs = state.projectIds.length ? `project_id=${state.projectIds.join(',')}&` : '';
  // review-seen 单独容错：旧版服务进程（未重启）没这个接口时不拖垮整个看板加载，保持现有标记
  const [tasks, runs, reviewSeen, documents, trash, archive] = await Promise.all([
    api(`/api/tasks?${qs}include_canceled=1`),
    api('/api/runs'),
    api('/api/review-seen').catch(() => null),
    api('/api/documents').catch(() => null), // 旧版服务进程无文档接口时保持看板可用
    api('/api/tasks/trash').catch(() => null),
    api('/api/tasks/archive').catch(() => null),
  ]);
  state.tasks = tasks;
  state.runs = new Map(runs.map((r) => [r.task_id, r]));
  if (reviewSeen) state.reviewSeen = reviewSeen;
  if (documents) state.documents = documents;
  if (trash) state.trash = trash;
  if (archive) state.archive = archive;
  const visibleIds = new Set(tasks.map((t) => t.id));
  for (const id of state.selected) if (!visibleIds.has(id)) state.selected.delete(id);
  for (const id of state.trashSelected) if (!state.trash.some((t) => t.id === id)) state.trashSelected.delete(id);
  for (const id of state.archiveSelected) if (!state.archive.some((t) => t.id === id)) state.archiveSelected.delete(id);
  $('#documents-count').textContent = String(state.documents.length);
  $('#archive-count').textContent = String(state.archive.length);
  $('#trash-count').textContent = String(state.trash.length);
  renderBoard();
  updateBatchBar();
  if (!$('#trash-backdrop').classList.contains('hidden')) renderTrash();
  if (!$('#archive-backdrop').classList.contains('hidden')) renderArchive();
  scheduleRunsPoll();
  if (state.openTaskId != null) await refreshDrawer();
}

// 变更重载统一入口：SSE 广播与本地操作成功后的显式刷新都走这里，300ms 内合并为一次
// loadTasks——否则同一次变更（发评论/启动执行等）会被 SSE 和操作处理器各渲染一遍，
// renderBoard 是整板 innerHTML 重建，两遍连着来就是肉眼可见的「闪一下」
let reloadTimer = null;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    loadTasks().catch((err) => toast(err.message, 'error'));
  }, 300);
}

// 有任务在执行时，每 3s 轮询运行状态；集合有变化（开始/完结）才整板重渲，
// 没变化只就地刷新用时文字——避免重建 DOM 把卡片的 CSS 动画（缝线/吊牌）打断重启
let runsTimer = null;
function scheduleRunsPoll() {
  if (state.runs.size > 0) {
    if (!runsTimer) runsTimer = setInterval(refreshRuns, 3000);
  } else if (runsTimer) {
    clearInterval(runsTimer);
    runsTimer = null;
  }
}

function runsSignature(runs) {
  return [...runs.values()].map((r) => `${r.task_id}:${r.agent}:${r.started_at}`).sort().join('|');
}

// 只更新卡片上的「agent 名 + 用时」文字，不动 DOM 结构（计时器是本地推算的近似值，
// 任务完结触发整板重渲时自然刷新，见 refreshRuns）
function tickRunElapsed() {
  document.querySelectorAll('.run-agent-name[data-started]').forEach((el) => {
    el.textContent = `${el.dataset.agent} ${fmtElapsed(el.dataset.started)}`;
  });
}

async function refreshRuns() {
  try {
    const runs = await api('/api/runs');
    const next = new Map(runs.map((r) => [r.task_id, r]));
    const changed = runsSignature(next) !== runsSignature(state.runs);
    state.runs = next;
    if (changed) renderBoard();
    else tickRunElapsed();
    scheduleRunsPoll();
  } catch { /* 忽略瞬时网络错误，下轮再试 */ }
}

// ---------- 渲染 ----------
function visibleTasks(status) {
  const list = state.tasks.filter((t) => t.status === status);
  // 「待验收」列排序：未查看（updated_at > seen_at，与卡片「● 待查看」同一口径）的排最上，
  // 同组内按最近完成（updated_at）倒序，id 倒序兜底；其他列保持 id 升序
  if (status === 'in_review') {
    const unseen = (t) => {
      const seenAt = state.reviewSeen[t.id];
      return !seenAt || Date.parse(seenAt) < Date.parse(t.updated_at);
    };
    list.sort((a, b) => (unseen(b) - unseen(a))
      || Date.parse(b.updated_at) - Date.parse(a.updated_at)
      || b.id - a.id);
  }
  return list;
}

// 项目多选筛选控件：按钮显示摘要，面板内 checkbox 多选；「全部项目」= 清空选择
function renderProjectSelect() {
  const btn = $('#project-select-btn');
  const panel = $('#project-select-panel');
  const n = state.projectIds.length;
  btn.textContent = n === 0 ? '全部项目'
    : n === 1 ? (state.projects.find((p) => p.id === state.projectIds[0])?.name ?? '全部项目')
    : `${n} 个项目`;
  btn.setAttribute('aria-expanded', state.projectPanelOpen ? 'true' : 'false');
  panel.classList.toggle('hidden', !state.projectPanelOpen);
  if (!state.projectPanelOpen) return; // 收起时不必重建列表
  panel.innerHTML = `<label class="pms-item"><input type="checkbox" data-pms="all"${n === 0 ? ' checked' : ''}> 全部项目</label>`
    + state.projects.map((p) => (
      `<label class="pms-item"><input type="checkbox" data-pms="${p.id}"${state.projectIds.includes(p.id) ? ' checked' : ''}> ${esc(p.name)}</label>`
    )).join('');
}

function setProjectPanel(open) {
  state.projectPanelOpen = open;
  renderProjectSelect();
}

function toggleProjectFilter(v) {
  if (v === 'all') state.projectIds = [];
  else {
    const id = Number(v);
    const i = state.projectIds.indexOf(id);
    if (i >= 0) state.projectIds.splice(i, 1);
    else state.projectIds.push(id);
  }
  saveProjectIds();
  renderProjectSelect(); // 面板保持展开，可连续勾选多个
  loadTasks().catch((err) => toast(err.message, 'error'));
}

function fmtElapsed(startedAt) {
  const s = Math.max(0, Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000));
  const m = Math.floor(s / 60);
  return m ? `${m}:${String(s % 60).padStart(2, '0')}` : `0:${String(s).padStart(2, '0')}`;
}

// ISO（UTC）时间串 → 本地时区 'YYYY-MM-DD HH:mm'（任务详情/评论展示用，非法值原样返回）
function fmtLocal(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? '');
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 每张卡片一个确定性的伪随机倾斜角（按任务 id 取哈希，重渲时角度不跳变）
function cardTilt(id) {
  const h = (Math.imul(Number(id) || 0, 2654435761) >>> 0) % 1000;
  return ((h / 1000) * 5.6 - 2.8).toFixed(2); // -2.8° ~ +2.8°
}

function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function cardHtml(t) {
  const comments = t.comment_count ? `💬 ${t.comment_count}` : '';
  const documents = t.document_count ? `📄 ${t.document_count}` : '';
  const run = state.runs.get(t.id);
  // 执行中样式只认任务状态：状态已离开「进行中」的（提问进阻塞/已交付等），
  // 即使进程尚未退出也不再闪——残留的 run 只保留一个停止入口（防进程挂死时无法杀）
  const live = Boolean(run) && t.status === 'in_progress';
  // 停在「进行中」但没有活跃 run：执行中断/失联的残留态（服务端会自动回收回「待规划」，
  // 此处先给个可见标记，避免它伪装成普通卡片）
  const orphan = t.status === 'in_progress' && !run;
  const proj = state.projects.find((p) => p.id === t.project_id);
  const projPill = proj ? `<span class="pill">${esc(proj.name)}</span>` : '';
  // 上次执行异常退出的告警标记（新执行/正常结束由服务端清除）
  let failBadge = '';
  if (t.last_run && !live) {
    try {
      const lr = JSON.parse(t.last_run);
      if (lr && lr.code !== 0) {
        failBadge = `<span class="fail-tag" title="上次 ${esc(lr.agent || '')} 执行异常退出${lr.code != null ? `（码 ${lr.code}）` : ''}${lr.error ? `：${esc(lr.error)}` : ''}">⚠ 异常退出</span>`;
      }
    } catch { /* 坏值忽略 */ }
  }
  // 上一次执行选用的 agent + 模型/思考/权限摘要（tasks.exec_opts，按任务记忆，执行开始时由服务端写入）
  let execTag = '';
  if (t.exec_opts && !live) {
    try {
      const eo = JSON.parse(t.exec_opts);
      if (eo && eo.agent) {
        const parts = [eo.agent, eo.model, eo.effort, eo.permission].filter(Boolean);
        execTag = `<span class="exec-tag" title="上次执行：${esc(parts.join(' · '))}">⚙ ${esc(parts.join(' · '))}</span>`;
      }
    } catch { /* 坏值忽略 */ }
  }
  // 卡片级执行/删除按钮已移除（操作集中在任务详情抽屉）；
  // 仅保留：执行中卡片的 agent 名（点开输出弹框）与停止按钮，以及进程残留时的停止入口（防进程挂死时无法杀）
  const runBtn = live
    ? `<button class="run-agent-name run-open" data-output="${t.id}" data-agent="${esc(run.agent)}" data-started="${esc(run.started_at)}" title="点击查看实时输出">${run.agent} ${fmtElapsed(run.started_at)}</button><button class="run-btn running" data-stop="${t.id}" title="停止 ${run.agent}"><span class="stop-ic"></span></button>`
    : run
      ? `<button class="run-btn" data-stop="${t.id}" title="进程尚未退出（任务已「${STATUS_META[t.status].label}」），点击停止 ${run.agent}"><span class="stop-ic"></span></button>`
      : '';
  // 布局方案 C（docs/demos/cards2-layouts.html 选定）：标题最大独占头部（3 行 clamp，全文在 title 悬浮），
  // 标签行（胶带风胶囊，最多 3 个 + 「+N」）在标题下方，#序号/项目/优先级/💬评论数/🕐更新时间收成一排胶囊自动换行，
  // 底部行放执行摘要·告警·停止
  let tagsRow = '';
  let tags = [];
  try { tags = JSON.parse(t.tags || '[]'); } catch { tags = []; }
  if (!Array.isArray(tags)) tags = [];
  if (tags.length) {
    const shown = tags.slice(0, 3).map((x) => `<span class="tag-pill">#${esc(x)}</span>`).join('');
    const more = tags.length > 3 ? `<span class="tag-pill more">+${tags.length - 3}</span>` : '';
    tagsRow = `<div class="c-tags" title="${esc(tags.map((x) => `#${x}`).join(' '))}">${shown}${more}</div>`;
  }
  const runRow = (execTag || failBadge || runBtn)
    ? `<div class="c-run">${execTag}${failBadge}${runBtn}</div>` : '';
  // 多选模式：非执行中任务可勾选；合并资格在批量栏单独判断
  const selectable = state.selectMode && canSelectTask(t);
  const checked = selectable && state.selected.has(t.id);
  // 融合草案标记（merged_from 非空 = 待确认的合并草案）
  const draftPill = t.merged_from ? '<span class="pill merge-draft" title="融合草案：确认后源任务将取消">🧬 融合草案</span>' : '';
  // 「待验收」未查看标记：绿底上叠金色渐变 + 金图钉 + 胶囊，打开抽屉查看后恢复纯绿（markReviewSeen）
  const seenAt = state.reviewSeen[t.id];
  const unseen = t.status === 'in_review' && (!seenAt || Date.parse(seenAt) < Date.parse(t.updated_at));
  const unseenPill = unseen ? '<span class="pill unseen-pill" title="新交付待验收，尚未打开查看">● 待查看</span>' : '';
  return `
    <div class="card${live ? ' running' : ''}${failBadge ? ' run-failed' : ''}${selectable ? ' selectable' : ''}${checked ? ' selected' : ''}${unseen ? ' unseen' : ''}" draggable="${state.selectMode ? 'false' : 'true'}" data-id="${t.id}" style="--rot:${cardTilt(t.id)}deg">
      ${selectable ? `<span class="c-check" aria-hidden="true">${checked ? '✓' : ''}</span>` : ''}
      ${live ? '<span class="hang-tag">执行中</span>' : ''}
      ${orphan ? '<span class="orphan-tag" title="任务停在「进行中」但没有活跃执行进程（执行中断/失联），将自动收回「待规划」">⚠ 执行中断</span>' : ''}
      <div class="c-head"><span class="title" title="${esc(t.title)}">${esc(t.title)}</span></div>
      ${tagsRow}
      <div class="c-pills">
        <span class="pill">#${t.id}</span>
        ${unseenPill}
        ${draftPill}
        ${projPill}
        <span class="pill prio-${esc(t.priority)}">● ${esc(PRIORITY_LABEL[t.priority] || t.priority)}</span>
        ${comments ? `<span class="pill">${comments}</span>` : ''}
        ${documents ? `<span class="pill" title="${t.document_count} 份交付文档/页面">${documents}</span>` : ''}
        <span class="pill">🕐 ${esc(fmtLocal(t.updated_at))}</span>
      </div>
      ${runRow}
    </div>`;
}

function renderBoard() {
  const board = $('#board');
  const cols = state.showCanceled ? [...COLUMNS, 'canceled'] : COLUMNS;
  board.innerHTML = cols.map((s) => {
    const tasks = visibleTasks(s);
    return `
      <section class="column" data-col="${s}">
        <div class="column-header">
          <div class="col-main">
            <span class="chev">▾</span>
            <span class="name">${STATUS_META[s].label}</span>
            <span class="count">${tasks.length}</span>
            ${s === 'backlog' || s === 'todo' ? '<button class="add" title="新建任务">＋</button>' : ''}
          </div>
          <div class="column-caption">${STATUS_META[s].desc}</div>
        </div>
        <div class="column-list" data-col="${s}">${tasks.map(cardHtml).join('') || '<div class="empty-hint">暂无任务</div>'}</div>
      </section>`;
  }).join('');

  board.querySelectorAll('.column-header .add').forEach((btn) => {
    btn.onclick = () => openTaskForm(btn.closest('.column').dataset.col);
  });
  // 移动端手风琴：空列默认折叠，点列头切换；用户手动选择后固定
  board.querySelectorAll('.column').forEach((col) => {
    const s = col.dataset.col;
    const pinned = state.colToggles[s];
    const collapsed = pinned !== undefined ? !pinned : visibleTasks(s).length === 0;
    if (matchMedia('(max-width: 768px)').matches && collapsed) col.classList.add('collapsed');
    col.querySelector('.column-header').addEventListener('click', (e) => {
      if (e.target.closest('.add')) return;
      if (!matchMedia('(max-width: 768px)').matches) return;
      state.colToggles[s] = col.classList.toggle('collapsed') ? false : true;
    });
  });
  board.querySelectorAll('.card').forEach((card) => {
    card.onclick = () => {
      const id = Number(card.dataset.id);
      // 多选模式：点卡片 = 勾选/取消勾选；执行中任务先停止再清理
      if (state.selectMode) {
        const t = state.tasks.find((x) => x.id === id);
        if (!t || !canSelectTask(t)) {
          toast('执行中的任务请先停止，再移入回收站');
          return;
        }
        if (state.selected.has(id)) state.selected.delete(id);
        else state.selected.add(id);
        card.classList.toggle('selected', state.selected.has(id));
        const chk = card.querySelector('.c-check');
        if (chk) chk.textContent = state.selected.has(id) ? '✓' : '';
        updateBatchBar();
        return;
      }
      openDrawer(id);
    };
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', card.dataset.id);
      e.dataTransfer.effectAllowed = 'move';
    });
  });
  // 执行中卡片：点 agent 名/用时弹框看实时输出
  board.querySelectorAll('[data-output]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      openOutputView(Number(btn.dataset.output));
    };
  });
  board.querySelectorAll('[data-stop]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      if (!(await confirmDlg('停止正在执行的 Agent？', { okText: '停止', danger: true }))) return;
      withLoading(btn, async () => {
        try {
          await api(`/api/tasks/${btn.dataset.stop}/run`, { method: 'DELETE' });
          toast('已发送停止信号');
          scheduleReload();
        } catch (err) {
          toast(err.message, 'error');
          scheduleReload();
        }
      });
    };
  });
  board.querySelectorAll('.column').forEach((col) => {
    col.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (!col.classList.contains('drag-over')) col.classList.add('drag-over');
    });
    col.addEventListener('dragleave', (e) => {
      // 进入子元素也会触发 dragleave，只有真正离开整列才取消高亮
      if (!col.contains(e.relatedTarget)) col.classList.remove('drag-over');
    });
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('drag-over');
      const id = Number(e.dataTransfer.getData('text/plain'));
      const task = state.tasks.find((t) => t.id === id);
      const target = col.dataset.col;
      if (!task || task.status === target) return;
      // 「进行中」由执行自动认领：手动拖入会产生「in_progress 但无活跃 run」的残留任务
      // （卡片没有执行中样式却停在进行中列），直接拦下并提示走「执行」
      if (target === 'in_progress') {
        toast('「进行中」由执行自动认领：请打开任务点「执行」按钮');
        return;
      }
      await moveTask(task, target);
    });
  });
}

async function moveTask(task, target) {
  const oldStatus = task.status;
  task.status = target; // 乐观更新，立即渲染
  renderBoard();
  try {
    const updated = await api(`/api/tasks/${task.id}`, {
      method: 'PATCH',
      body: { version: task.version, status: target, by: 'user' },
    });
    Object.assign(task, updated); // 对齐 version 等字段；SSE 会再做全量对齐
  } catch (err) {
    task.status = oldStatus;
    renderBoard();
    toast(err.message, 'error');
    scheduleReload();
  }
}

// ---------- 多选与合并融合 ----------
// 多选模式开关：进入时禁止拖拽（cardHtml 里 draggable=false），退出时清空勾选
function toggleSelectMode(on = !state.selectMode) {
  state.selectMode = on;
  if (!on) state.selected.clear();
  $('#select-btn').classList.toggle('active', on);
  renderBoard();
  updateBatchBar();
}

function updateBatchBar() {
  const bar = $('#batch-bar');
  bar.classList.toggle('hidden', !state.selectMode);
  if (!state.selectMode) return;
  const n = state.selected.size;
  $('#batch-count').textContent = `已选 ${n} 个`;
  const selectedTasks = state.tasks.filter((t) => state.selected.has(t.id));
  const canMerge = n >= 2 && n <= 5 && selectedTasks.every((t) => MERGEABLE_STATUSES.includes(t.status));
  const mergeBtn = $('#batch-merge');
  mergeBtn.disabled = !canMerge;
  mergeBtn.title = canMerge
    ? '合并融合成一个新需求：先出草案，确认后原任务才取消'
    : '勾选 2~5 个非已取消、非进行中的任务后可合并融合';
  $('#batch-trash').disabled = n === 0;
}

async function submitTrash(btn) {
  const ids = [...state.selected].sort((a, b) => a - b);
  if (!ids.length) return;
  if (!(await confirmDlg(`把选中的 ${ids.length} 个任务移入回收站？之后可在回收站恢复。`, { okText: '移入回收站', danger: true }))) return;
  await withLoading(btn, async () => {
    try {
      await api('/api/tasks/batch-delete', { method: 'POST', body: { ids } });
      toggleSelectMode(false);
      toast(`已把 ${ids.length} 个任务移入回收站`);
      scheduleReload();
    } catch (err) {
      toast(err.message, 'error');
      scheduleReload();
    }
  });
}

// 合并融合第一步：POST /api/tasks/merge 建草案 + 服务端自动发起融合执行；成功则退出多选。
// 草案随融合执行进入「进行中」，看板上直接显示为执行中卡片，无需打开明细页
async function submitMerge(btn) {
  const ids = [...state.selected].sort((a, b) => a - b);
  if (ids.length < 2 || ids.length > 5) return toast('合并融合需要勾选 2~5 个任务', 'error');
  await withLoading(btn, async () => {
    try {
      const res = await api('/api/tasks/merge', { method: 'POST', body: { ids } });
      toggleSelectMode(false);
      scheduleReload();
      if (res.run_error) {
        toast(`融合草案 #${res.task.id} 已创建，但融合执行未启动（${res.run_error}），可在草案详情手动执行`, 'error');
      } else {
        toast(`融合草案 #${res.task.id} 已创建，融合执行中`);
      }
    } catch (err) {
      toast(err.message, 'error');
      scheduleReload();
    }
  });
}

// ---------- 详情抽屉 ----------
async function openDrawer(id) {
  state.openTaskId = id;
  state.historyOpen = false; // 换任务时历史评论回到默认折叠
  markReviewSeen(id); // 「待验收」卡片打开即摘掉未查看标记（卡片恢复纯绿）
  // 立即打开抽屉并显示图钉加载动画，避免点击卡片后「卡一下」的空白等待
  $('#drawer').innerHTML =
    '<div class="drawer-loading"><div class="load-note"></div><div class="load-text">正在打开任务…</div></div>';
  $('#drawer').classList.remove('hidden');
  $('#drawer-backdrop').classList.remove('hidden');
  await refreshDrawer();
}

function closeDrawer() {
  stopSpeak(); // 关抽屉时停止播报
  state.openTaskId = null;
  state.openTask = null;
  pendingFiles = []; // 未发送的附件随抽屉关闭丢弃
  $('#drawer').innerHTML = ''; // 同时丢弃残留输入，避免污染下一个打开的任务（见 openDrawer）
  $('#drawer').classList.add('hidden');
  $('#drawer-backdrop').classList.add('hidden');
}

// ---------- 已完成任务：整理项目记忆并由用户审核 ----------
function clearMemoryPoll() {
  if (memoryPollTimer) clearTimeout(memoryPollTimer);
  memoryPollTimer = null;
}

function memoryEnabledAgents() {
  return (state.settings.agents || []).filter((agent) => AGENT_OPTIONS_FALLBACK[agent] || state.agentOptions?.[agent]);
}

function memoryAgentOptions(agent) {
  return state.agentOptions?.[agent] || AGENT_OPTIONS_FALLBACK[agent] || { models: [], defaultModel: null };
}

function ensureMemoryAgentChoice() {
  const enabled = memoryEnabledAgents();
  if (!enabled.includes(memoryAgentChoice)) memoryAgentChoice = enabled[0] || null;
  const opts = memoryAgentChoice ? memoryAgentOptions(memoryAgentChoice) : { models: [] };
  if (!(opts.models || []).some((model) => model.id === memoryModelChoice)) memoryModelChoice = '';
}

function syncMemorySelection() {
  const analysis = memoryReview?.analysis;
  if (!analysis) {
    memorySelectionAnalysisId = null;
    memorySelected = new Set();
    memoryConfirmed = new Set();
    return;
  }
  const pendingSelectable = (memoryReview.candidates || [])
    .filter((candidate) => candidate.decision === 'pending' && candidate.relation !== 'duplicate')
    .map((candidate) => candidate.id);
  if (memorySelectionAnalysisId !== analysis.id) {
    memorySelectionAnalysisId = analysis.id;
    memorySelected = new Set(pendingSelectable);
    memoryConfirmed = new Set();
  } else {
    memorySelected = new Set([...memorySelected].filter((id) => pendingSelectable.includes(id)));
    const pendingIds = new Set((memoryReview.candidates || []).map((candidate) => candidate.id));
    memoryConfirmed = new Set([...memoryConfirmed].filter((id) => pendingIds.has(id)));
  }
}

function memoryRelationLabel(relation) {
  return {
    new: '新增',
    duplicate: '已存在',
    update: '补充',
    conflict: '冲突',
  }[relation] || relation;
}

function memoryDecisionLabel(decision) {
  return {
    pending: '待决定',
    accepted: '已纳入',
    skipped: '未纳入',
  }[decision] || decision;
}

function memoryExistingHtml() {
  const memories = memoryReview?.memories || [];
  if (!memories.length) {
    return `<div class="memory-column"><div class="memory-section-title">本项目已有记忆</div>
      <div class="memory-empty" style="min-height:120px">这个项目还没有记忆</div></div>`;
  }
  const targetIds = new Set((memoryReview?.candidates || [])
    .filter((candidate) => candidate.decision === 'pending')
    .map((candidate) => candidate.target_memory_id)
    .filter(Boolean));
  return `<div class="memory-column">
    <div class="memory-section-title">本项目已有记忆 · ${memories.length} 条（项目 #${memoryReview.task.project_id}）</div>
    <div class="memory-existing-list">${memories.map((memory) => {
      const heading = memory.summary.split('\n').find((line) => line.trim()) || `记忆 #${memory.id}`;
      return `<details class="memory-existing${memory.archived ? ' archived' : ''}"${targetIds.has(memory.id) ? ' open' : ''}>
        <summary class="memory-existing-head"><b>#${memory.id}</b><span>r${memory.revision}</span><span>${memory.archived ? '已归档' : '当前生效'}</span><span>${esc(heading.replace(/^#+\s*/, ''))}</span></summary>
        <pre>${esc(memory.summary)}</pre>
      </details>`;
    }).join('')}</div>
    <div class="memory-note">“补充/冲突”只覆盖这里列出的同项目记忆，不会读取或修改其他项目。</div>
  </div>`;
}

function memoryCandidateHtml(candidate) {
  const selectable = candidate.decision === 'pending' && candidate.relation !== 'duplicate';
  const checked = selectable && memorySelected.has(candidate.id);
  const target = candidate.target_memory_id
    ? (memoryReview.memories || []).find((memory) => memory.id === candidate.target_memory_id)
    : null;
  const targetText = target?.summary || candidate.target_summary_snapshot || '';
  return `<article class="memory-candidate rel-${esc(candidate.relation)}${candidate.decision !== 'pending' ? ' resolved' : ''}">
    <div class="memory-candidate-head">
      ${selectable
        ? `<input type="checkbox" data-memory-select="${candidate.id}" ${checked ? 'checked' : ''} aria-label="选择纳入${esc(candidate.title)}">`
        : '<span style="width:18px;flex:none"></span>'}
      <div class="memory-candidate-title">${esc(candidate.title)}</div>
      <span class="memory-relation rel-${esc(candidate.relation)}">${esc(memoryRelationLabel(candidate.relation))}</span>
    </div>
    <div class="memory-candidate-content">${esc(candidate.content)}</div>
    ${candidate.reason ? `<div class="memory-candidate-meta"><b>为什么保留：</b>${esc(candidate.reason)}</div>` : ''}
    ${candidate.evidence ? `<div class="memory-candidate-meta"><b>依据：</b>${esc(candidate.evidence)}</div>` : ''}
    ${candidate.target_memory_id ? `<details class="memory-target" open>
      <summary>将对照已有记忆 #${candidate.target_memory_id} · r${candidate.target_revision}</summary>
      <pre>${esc(targetText)}</pre>
      ${target && target.revision !== candidate.target_revision
        ? `<div class="memory-candidate-meta">⚠ 当前 revision 已变为 r${target.revision}，应用时会被并发保护拒绝，请重新整理。</div>` : ''}
    </details>` : ''}
    ${candidate.decision !== 'pending' ? `<div class="memory-decision">${esc(memoryDecisionLabel(candidate.decision))}</div>` : ''}
  </article>`;
}

function memoryStartPanelHtml() {
  ensureMemoryAgentChoice();
  const agents = memoryEnabledAgents();
  if (!agents.length) return '<div class="memory-empty">设置页没有启用任何 Agent，无法整理记忆。</div>';
  const opts = memoryAgentOptions(memoryAgentChoice);
  const models = opts.models || [];
  return `<div class="memory-start-panel">
    <h3>选择整理工具</h3>
    <div class="memory-form-grid">
      <div class="memory-control"><label for="memory-agent">Agent</label>
        <select id="memory-agent">${agents.map((agent) => `<option value="${esc(agent)}"${agent === memoryAgentChoice ? ' selected' : ''}>${esc(agent)}</option>`).join('')}</select>
      </div>
      <div class="memory-control${memoryAgentChoice === 'dsh' ? ' hidden' : ''}" id="memory-model-control"><label for="memory-model">模型</label>
        <select id="memory-model"><option value="">默认（${esc(opts.defaultModel || '读 CLI 配置')}）</option>
          ${models.map((model) => `<option value="${esc(model.id)}"${model.id === memoryModelChoice ? ' selected' : ''}>${esc(model.label || model.id)}</option>`).join('')}
        </select>
      </div>
      <button type="button" class="btn primary" data-memory-action="start">开始分析</button>
    </div>
    <div class="memory-note">点击后才会启动分析。Agent 会读取完整描述、全部评论、附件和交付文档，只读分析，不会修改任务或直接写入记忆。${memoryAgentChoice === 'kimi' ? ' Kimi 无按次只读参数，只读要求由 Prompt 约束。' : ''}</div>
  </div>`;
}

function memoryActionsHtml() {
  const candidates = memoryReview?.candidates || [];
  const pending = candidates.filter((candidate) => candidate.decision === 'pending');
  const selectable = pending.filter((candidate) => candidate.relation !== 'duplicate');
  const selected = selectable.filter((candidate) => memorySelected.has(candidate.id));
  const overwriteCount = selected.filter((candidate) => ['update', 'conflict'].includes(candidate.relation)).length;
  return `<div class="memory-actions">
    <span class="memory-count">已选 ${selected.length} 条${overwriteCount ? ` · 其中 ${overwriteCount} 条会覆盖旧记忆` : ''}</span>
    <button type="button" class="btn ghost" data-memory-action="select-all"${selectable.length ? '' : ' disabled'}>全选可纳入</button>
    <button type="button" class="btn ghost" data-memory-action="restart">重新整理</button>
    <span class="memory-spacer"></span>
    <button type="button" class="btn ghost" data-memory-action="skip-all"${pending.length ? '' : ' disabled'}>全部不纳入</button>
    <button type="button" class="btn primary" data-memory-action="apply"${selected.length && memoryReview.context_current ? '' : ' disabled'}>纳入选中 ${selected.length} 条</button>
  </div>`;
}

function renderMemoryReview() {
  const body = $('#memory-body');
  if (!body) return;
  const task = state.openTask;
  $('#memory-subtitle').textContent = task
    ? `#${task.id} ${task.title} · 项目 #${task.project_id}`
    : '从已完成任务提炼可复用知识，由你决定纳入哪些';
  if (!memoryReview) {
    body.innerHTML = memoryLastError
      ? `<div class="memory-error">${esc(memoryLastError)}</div>`
      : '<div class="memory-loading"><div class="memory-spinner"></div><strong>正在读取整理结果…</strong></div>';
    return;
  }
  const analysis = memoryReview.analysis;
  const status = analysis?.status || null;
  const running = status === 'running';
  const completed = status === 'completed';
  const terminal = ['failed', 'cancelled', 'interrupted'].includes(status);
  let html = `<div class="memory-intro">整理只生成候选；勾选并点击“纳入选中”后才写入。分析会考虑本项目已有记忆，自动区分新增、已存在、补充和冲突；补充/冲突覆盖前还会再确认一次。</div>`;
  if (memoryLastError) html += `<div class="memory-error">${esc(memoryLastError)}</div>`;
  if (memoryMirrorWarning) html += `<div class="memory-warning">${esc(memoryMirrorWarning)}</div>`;
  if (analysis?.error) html += `<div class="memory-error">上次整理未完成：${esc(analysis.error)}</div>`;

  if (running) {
    html += `<div class="memory-run-card">
      <div class="memory-spinner"></div>
      <div><strong>正在分析完整任务上下文</strong><div class="memory-note">${esc(analysis.agent)}${analysis.model ? ` · ${esc(analysis.model)}` : ''} · 已用时 ${fmtElapsed(analysis.created_at)}</div></div>
      <span class="memory-spacer"></span>
      <button type="button" class="btn danger" data-memory-action="cancel">取消分析</button>
    </div>`;
    html += `<div class="memory-column"><div class="memory-section-title">分析期间任务会临时锁定写操作</div>
      <div class="memory-note">关闭弹窗不会取消分析；稍后重新打开“整理记忆”可继续查看。分析完成后任务解锁，候选等待你审核。</div></div>`;
  }

  if (!analysis || terminal || (completed && memoryRestart)) {
    html += memoryStartPanelHtml();
  }

  if (completed && !memoryRestart) {
    if (!memoryReview.context_current) {
      html += '<div class="memory-warning">任务描述、评论或其他上下文在整理后发生了变化，本次候选不能应用。请重新整理。</div>';
    }
    const candidates = memoryReview.candidates || [];
    const candidateHtml = candidates.length
      ? candidates.map(memoryCandidateHtml).join('')
      : '<div class="memory-empty" style="min-height:150px">没有提炼出适合跨任务复用的记忆。你可以重新整理，或直接结束。</div>';
    html += `<div class="memory-layout">
      <div class="memory-column">
        <div class="memory-section-title">候选记忆 · ${candidates.length} 条</div>
        <div class="memory-candidate-list">${candidateHtml}</div>
      </div>
      ${memoryExistingHtml()}
    </div>`;
    html += memoryActionsHtml();
  } else if (!running) {
    html += `<div class="memory-layout"><div class="memory-column"><div class="memory-section-title">还没有候选</div>
      <div class="memory-note">点击“开始分析”后才会启动 Agent，不会自动消耗模型额度。</div></div>
      ${memoryExistingHtml()}</div>`;
  }
  body.innerHTML = html;
}

function scheduleMemoryPoll() {
  clearMemoryPoll();
  if (!memoryReview || memoryReview.analysis?.status !== 'running') return;
  memoryPollTimer = setTimeout(async () => {
    memoryPollTimer = null;
    if (!memoryTaskId || $('#memory-backdrop').classList.contains('hidden')) return;
    try {
      const review = await api(`/api/tasks/${memoryTaskId}/memory-review`);
      if (review.analysis?.id !== memoryReview.analysis?.id || review.analysis?.status !== 'running') {
        memoryReview = review;
        syncMemorySelection();
        renderMemoryReview();
        scheduleMemoryPoll();
        scheduleReload();
      } else {
        memoryReview = review;
        renderMemoryReview();
        scheduleMemoryPoll();
      }
    } catch (err) {
      memoryLastError = err.message;
      renderMemoryReview();
    }
  }, 2000);
}

async function refreshMemoryReview() {
  if (!memoryTaskId) return;
  try {
    const review = await api(`/api/tasks/${memoryTaskId}/memory-review`);
    memoryReview = review;
    memoryLastError = '';
    syncMemorySelection();
    renderMemoryReview();
    scheduleMemoryPoll();
  } catch (err) {
    memoryLastError = err.message;
    renderMemoryReview();
  }
}

async function openMemoryReview(taskId) {
  memoryTaskId = taskId;
  memoryReview = null;
  memoryLastError = '';
  memoryMirrorWarning = '';
  memoryRestart = false;
  memorySelectionAnalysisId = null;
  memorySelected = new Set();
  memoryConfirmed = new Set();
  renderMemoryReview();
  $('#memory-backdrop').classList.remove('hidden');
  await refreshMemoryReview();
}

function closeMemoryReview() {
  clearMemoryPoll();
  $('#memory-backdrop').classList.add('hidden');
  memoryTaskId = null;
  memoryReview = null;
  memoryRestart = false;
  memoryLastError = '';
  memoryMirrorWarning = '';
}

async function startMemoryAnalysis(btn) {
  ensureMemoryAgentChoice();
  const agent = $('#memory-agent')?.value || memoryAgentChoice;
  if (!agent) return toast('没有可用的 Agent', 'error');
  const model = $('#memory-model')?.value || '';
  await withLoading(btn, async () => {
    try {
      const body = { agent };
      if (model) body.model = model;
      memoryReview = await api(`/api/tasks/${memoryTaskId}/memory-review/start`, { method: 'POST', body });
      memoryRestart = false;
      memoryLastError = '';
      memoryMirrorWarning = '';
      syncMemorySelection();
      renderMemoryReview();
      scheduleMemoryPoll();
      scheduleReload();
    } catch (err) {
      memoryLastError = err.message;
      renderMemoryReview();
    }
  });
}

async function applySelectedMemoryCandidates(btn) {
  const candidates = (memoryReview?.candidates || []).filter((candidate) => (
    candidate.decision === 'pending'
    && candidate.relation !== 'duplicate'
    && memorySelected.has(candidate.id)
  ));
  if (!candidates.length) return toast('先勾选要纳入的记忆');
  const overwrites = candidates.filter((candidate) => ['update', 'conflict'].includes(candidate.relation));
  if (overwrites.length) {
    const ok = await confirmDlg(
      `将覆盖 ${overwrites.length} 条已有记忆：\n${overwrites.map((candidate) => `#${candidate.target_memory_id} · ${candidate.title}`).join('\n')}\n\n覆盖后 revision 会加一，原内容被新知识替换。确认继续？`,
      { okText: '确认覆盖并纳入', danger: true },
    );
    if (!ok) return;
    for (const candidate of overwrites) memoryConfirmed.add(candidate.id);
  }
  await withLoading(btn, async () => {
    try {
      const result = await api(`/api/tasks/${memoryTaskId}/memory-review/apply`, {
        method: 'POST',
        body: {
          analysis_id: memoryReview.analysis.id,
          selected_ids: candidates.map((candidate) => candidate.id),
          confirmed_ids: candidates.filter((candidate) => memoryConfirmed.has(candidate.id)).map((candidate) => candidate.id),
        },
      });
      memoryReview = result.review;
      memoryMirrorWarning = result.mirror_warning || '';
      memoryLastError = '';
      syncMemorySelection();
      renderMemoryReview();
      scheduleReload();
      toast(`已纳入 ${result.applied} 条项目记忆`);
    } catch (err) {
      memoryLastError = err.message;
      renderMemoryReview();
    }
  });
}

async function skipAllMemoryCandidates(btn) {
  const pending = (memoryReview?.candidates || []).filter((candidate) => candidate.decision === 'pending');
  if (!pending.length) return toast('没有待处理的候选');
  const ok = await confirmDlg(`把本次 ${pending.length} 条候选全部标为“不纳入”？不会写入任何记忆。`, { okText: '全部不纳入' });
  if (!ok) return;
  await withLoading(btn, async () => {
    try {
      const result = await api(`/api/tasks/${memoryTaskId}/memory-review/skip-all`, {
        method: 'POST',
        body: { analysis_id: memoryReview.analysis.id },
      });
      memoryReview = result.review;
      memoryMirrorWarning = '';
      memoryLastError = '';
      syncMemorySelection();
      renderMemoryReview();
      toast('本次候选已全部跳过');
    } catch (err) {
      memoryLastError = err.message;
      renderMemoryReview();
    }
  });
}

async function cancelMemoryAnalysis(btn) {
  const ok = await confirmDlg('取消本次记忆整理？已生成的分析结果会丢弃，任务会解锁。', { okText: '取消分析', danger: true });
  if (!ok) return;
  await withLoading(btn, async () => {
    try {
      memoryReview = await api(`/api/tasks/${memoryTaskId}/memory-review/cancel`, { method: 'POST' });
      memoryLastError = '';
      syncMemorySelection();
      renderMemoryReview();
      scheduleMemoryPoll();
      scheduleReload();
      toast('记忆整理已取消');
    } catch (err) {
      memoryLastError = err.message;
      renderMemoryReview();
    }
  });
}

function bindMemoryReviewUi() {
  $('#memory-close').onclick = closeMemoryReview;
  $('#memory-backdrop').addEventListener('click', (event) => {
    if (event.target === $('#memory-backdrop')) closeMemoryReview();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('#memory-backdrop').classList.contains('hidden')) closeMemoryReview();
  });
  $('#memory-body').addEventListener('change', (event) => {
    const checkbox = event.target.closest('[data-memory-select]');
    if (checkbox) {
      const id = Number(checkbox.dataset.memorySelect);
      if (checkbox.checked) memorySelected.add(id);
      else memorySelected.delete(id);
      memoryConfirmed.delete(id);
      renderMemoryReview();
      return;
    }
    if (event.target.id === 'memory-agent') {
      memoryAgentChoice = event.target.value;
      memoryModelChoice = '';
      renderMemoryReview();
    } else if (event.target.id === 'memory-model') {
      memoryModelChoice = event.target.value;
    }
  });
  $('#memory-body').addEventListener('click', (event) => {
    const button = event.target.closest('[data-memory-action]');
    if (!button) return;
    const action = button.dataset.memoryAction;
    if (action === 'start') startMemoryAnalysis(button);
    else if (action === 'cancel') cancelMemoryAnalysis(button);
    else if (action === 'apply') applySelectedMemoryCandidates(button);
    else if (action === 'skip-all') skipAllMemoryCandidates(button);
    else if (action === 'restart') {
      memoryRestart = true;
      memoryLastError = '';
      memoryMirrorWarning = '';
      renderMemoryReview();
    } else if (action === 'select-all') {
      memorySelected = new Set((memoryReview?.candidates || [])
        .filter((candidate) => candidate.decision === 'pending' && candidate.relation !== 'duplicate')
        .map((candidate) => candidate.id));
      renderMemoryReview();
    }
  });
}

// ---------- 语音播报（免费、不烧 token；双链路） ----------
// 主链路：浏览器内置 Web Speech API（离线、手机本机发声）；
// 后备：浏览器不支持 speechSynthesis 时，服务端 Windows SAPI 离线合成 wav 逐句播放（server/tts.mjs）。
// 评论 markdown → 可朗读纯文本：围栏代码块不读，表格竖线变停顿，去掉语法符号
function mdToSpeech(src) {
  let text = String(src ?? '');
  text = text.replace(/```[\s\S]*?```/g, ' '); // 围栏代码块不朗读
  text = text.replace(/`([^`\n]+)`/g, '$1'); // 行内代码去反引号、保留内容
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+|\/[^)\s]+)\)/g, '$1'); // 链接只读文字
  text = text.replace(/^To resume this session:.*$/gm, ' '); // [runner] 尾部的续跑提示不读
  text = text.replace(/^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/gm, ' '); // 表格分隔行
  text = text.replace(/^\s*\|(.*)\|\s*$/gm, (m, inner) => // 表格行：单元格用顿号连读
    inner.split('|').map((c) => c.trim()).filter(Boolean).join('，'));
  text = text.replace(/^#{1,4}\s+/gm, ''); // 标题井号
  text = text.replace(/^\s*[-*]\s+/gm, ''); // 无序列表标记
  text = text.replace(/^\s*\d+[.)]\s+/gm, ''); // 有序列表标记
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1'); // 加粗
  text = text.replace(/\*([^*\n]+)\*/g, '$1'); // 斜体
  return text;
}

// 按句切分（中英文句读 + 换行），超长句再按逗号/顿号/冒号拆——
// 逐句 speak 既让停顿自然，也规避 Chrome 长 utterance 约 15s 被掐断的问题
function splitSpeech(text) {
  const out = [];
  for (const seg of String(text).match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || []) {
    const s = seg.trim();
    if (!s) continue;
    if (s.length <= 120) { out.push(s); continue; }
    for (const sub of s.match(/[^，,、：:]+[，,、：:]?/g) || []) {
      const t = sub.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

// 挑中文语音：优先自然/神经音源，选定后存 localStorage 保持稳定；列表未就绪时返回 null 用浏览器默认
function pickZhVoice() {
  const voices = speechSynthesis.getVoices();
  if (!voices.length) return null;
  const saved = localStorage.getItem('taskboard_tts_voice');
  if (saved) {
    const v = voices.find((x) => x.voiceURI === saved);
    if (v) return v;
  }
  const zh = voices.filter((v) => /^zh([-_]|$)/i.test(v.lang));
  const pool = zh.length ? zh : voices;
  const best = pool.find((v) => /natural|neural|xiaoxiao|siri|tingting|online/i.test(v.name)) || pool[0];
  if (best) localStorage.setItem('taskboard_tts_voice', best.voiceURI);
  return best || null;
}

const tts = { speaking: false, pending: 0, audio: null };

function setTtsBtn(speaking) {
  const btn = $('#tts-btn');
  if (btn) {
    btn.textContent = speaking ? '⏹ 停止' : '🔊 播报';
    btn.classList.toggle('speaking', speaking);
  }
}

function stopSpeak() {
  tts.speaking = false;
  tts.pending = 0;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  if (tts.audio) { tts.audio.pause(); tts.audio = null; } // 服务端后备链路正在播的音频
  setTtsBtn(false);
}

// 朗读一组评论里所有 Agent 发言；播报中再次点击 = 中断
function toggleSpeak(comments) {
  if (tts.speaking) { stopSpeak(); return; }
  const text = comments.filter((c) => c.author === 'agent').map((c) => mdToSpeech(c.body)).join('\n');
  const sentences = splitSpeech(text);
  if (!sentences.length) { toast('最新一轮没有可朗读的 Agent 回答'); return; }
  if ('speechSynthesis' in window) speakLocal(sentences);
  else speakServer(sentences); // 后备：浏览器不支持 speechSynthesis 时走服务端合成
}

// 主链路：浏览器内置 speechSynthesis（免费、离线、移动端本机发声）
function speakLocal(sentences) {
  speechSynthesis.cancel();
  const voice = pickZhVoice();
  const rate = Number(localStorage.getItem('taskboard_tts_rate')) || 1;
  tts.speaking = true;
  tts.pending = sentences.length;
  setTtsBtn(true);
  const done = () => {
    tts.pending -= 1;
    if (tts.pending <= 0) {
      tts.speaking = false;
      tts.pending = 0;
      setTtsBtn(false);
    }
  };
  for (const s of sentences) {
    const u = new SpeechSynthesisUtterance(s);
    if (voice) u.voice = voice;
    u.lang = voice?.lang || 'zh-CN';
    u.rate = rate;
    u.onend = done;
    u.onerror = done;
    speechSynthesis.speak(u);
  }
}

// 后备链路：浏览器不支持 speechSynthesis（部分安卓 WebView/小众浏览器）时，
// 逐句请求服务端（Windows SAPI）离线合成的 wav，用 <audio> 顺序播放
async function speakServer(sentences) {
  const rate = Number(localStorage.getItem('taskboard_tts_rate')) || 1;
  tts.speaking = true;
  setTtsBtn(true);
  for (const s of sentences) {
    if (!tts.speaking) break;
    try {
      const res = await fetch(`/api/tts${tokenQS()}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: s, rate }),
      });
      if (res.status === 501) {
        toast('浏览器不支持语音合成，服务端语音合成也不可用（仅 Windows 服务端支持）', 'error');
        break;
      }
      if (!res.ok) { toast(`语音合成失败（${res.status}）`, 'error'); break; }
      await playBlob(await res.blob());
    } catch {
      if (tts.speaking) toast('语音合成请求失败', 'error');
      break;
    }
  }
  tts.speaking = false;
  setTtsBtn(false);
}

function playBlob(blob) {
  return new Promise((resolve) => {
    const audio = new Audio(URL.createObjectURL(blob));
    tts.audio = audio;
    const done = () => {
      if (tts.audio === audio) tts.audio = null;
      URL.revokeObjectURL(audio.src);
      resolve();
    };
    audio.onended = done;
    audio.onerror = done;
    audio.onpause = done; // stopSpeak 触发的 pause 也要解除 await，让循环看到 speaking=false 退出
    audio.play().catch(done);
  });
}

// ---------- 图片灯箱（评论附图页面内查看） ----------
function openLightbox(src) {
  $('#lightbox img').src = src;
  $('#lightbox').classList.remove('hidden');
}

function closeLightbox() {
  $('#lightbox').classList.add('hidden');
  $('#lightbox img').removeAttribute('src');
}

async function refreshDrawer() {
  try {
    state.openTask = await api(`/api/tasks/${state.openTaskId}`);
  } catch {
    closeDrawer();
    return;
  }
  markReviewSeen(state.openTaskId, state.openTask); // 抽屉打开期间的更新也视为已查看
  renderDrawer();
}

// 抽屉评论框里还有未发送内容（文本或附图）时，先提交为评论再启动执行/问答——
// 否则执行启动成功会 closeDrawer，草稿被静悄悄丢掉，agent 也永远读不到它；
// 先落库再启动也保证了「评论 → 执行」的顺序。返回是否提交了评论。
async function flushDrawerComment(taskId) {
  if (state.openTask?.id !== taskId) return false;
  const el = document.getElementById('d-comment');
  if (!el) return false;
  const text = el.value.trim();
  if (!text && pendingFiles.length === 0) return false;
  await whenReadsDone(); // 附件还在读则等读完，保证执行启动时 agent 能读到完整评论
  if (pendingFiles.some((p) => p.reading)) { toast('附件读取超时，评论未提交'); return false; }
  await api(`/api/tasks/${taskId}/comments`, {
    method: 'POST',
    body: { author: 'user', body: text, images: pendingFiles },
  });
  pendingFiles = [];
  if (el.value.trim() === text) el.value = '';
  return true;
}

// ---------- 评论附件（图片内联缩略图 / 文件下载条目；粘贴/选择，合计 ≤6 个，图片 ≤8MB、文件 ≤15MB） ----------
let pendingFiles = []; // [{name, mime, size, data(dataURL)|null, reading}]，模块级：SSE 重渲染抽屉时不丢
const MAX_ATTACHMENTS = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
// 扩展名→mime（浏览器对 md 等常给空 type，以扩展名兜底）；白名单与 db.mjs 的 ATTACHMENT_MIME_EXT 保持一致
const FILE_EXT_MIME = {
  pdf: 'application/pdf',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', zip: 'application/zip',
};
const FILE_MIMES = new Set(Object.values(FILE_EXT_MIME));

function tokenQS() {
  const t = getToken();
  return t ? `?token=${encodeURIComponent(t)}` : '';
}

function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// 扩展名着色分组（PDF 红 / Word 蓝 / Excel 绿 / PPT 橙 / MD 灰…）
function extClass(ext) {
  const g = { pdf: 'pdf', doc: 'doc', docx: 'doc', xls: 'xls', xlsx: 'xls', csv: 'xls', ppt: 'ppt', pptx: 'ppt', md: 'md', txt: 'txt', zip: 'zip' }[ext];
  return g ? `ext-${g}` : '';
}

function addPendingFiles(files) {
  for (const f of files) {
    const ext = (f.name?.split('.').pop() || '').toLowerCase();
    let mime = (f.type || '').toLowerCase();
    if (!IMAGE_MIMES.has(mime) && FILE_EXT_MIME[ext]) mime = FILE_EXT_MIME[ext];
    const isImage = IMAGE_MIMES.has(mime);
    if (!isImage && !FILE_MIMES.has(mime)) {
      toast(`「${f.name || '粘贴的内容'}」类型不支持（图片 png/jpg/gif/webp；文件 pdf/doc/docx/xls/xlsx/ppt/pptx/md/txt/csv/zip）`);
      continue;
    }
    if (pendingFiles.length >= MAX_ATTACHMENTS) { toast(`最多 ${MAX_ATTACHMENTS} 个附件`); break; }
    const limit = isImage ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (f.size > limit) { toast(`「${f.name || '粘贴的图片'}」超过 ${limit / 1024 / 1024}MB，已跳过`); continue; }
    const item = { name: f.name || `pasted-${Date.now()}.png`, mime, size: f.size, data: null, reading: true };
    pendingFiles.push(item);
    renderPendingStrip();
    const reader = new FileReader();
    reader.onload = () => {
      // 统一重写 dataURL 的 mime 前缀：md 等文件浏览器 type 可能为空/不准，服务端按前缀校验
      item.data = `data:${mime};base64,${String(reader.result).split(',')[1]}`;
      item.reading = false;
      renderPendingStrip();
    };
    reader.onerror = () => {
      const i = pendingFiles.indexOf(item);
      if (i >= 0) pendingFiles.splice(i, 1);
      renderPendingStrip();
      toast(`「${item.name}」读取失败`);
    };
    reader.readAsDataURL(f);
  }
}

// 等所有「读取中」的附件读完（提交/执行前冲刷评论时调用，本地读取一般瞬间完成）
function whenReadsDone(timeoutMs = 15000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    (function poll() {
      if (!pendingFiles.some((p) => p.reading) || Date.now() - t0 > timeoutMs) resolve();
      else setTimeout(poll, 50);
    })();
  });
}

function renderPendingStrip() {
  const strip = $('#img-strip');
  if (!strip) return;
  strip.classList.toggle('hidden', pendingFiles.length === 0);
  strip.innerHTML = pendingFiles.map((it, i) => {
    const del = `<button type="button" class="img-del" data-img-del="${i}" title="移除">×</button>`;
    if (it.reading) {
      return `<span class="img-thumb file-thumb reading"><span class="ft-meta"><span class="nm">读取中…</span><span class="sz">${esc(it.name)}</span></span></span>`;
    }
    if (it.mime.startsWith('image/')) {
      return `<span class="img-thumb"><img src="${it.data}" alt="${esc(it.name)}">${del}</span>`;
    }
    const ext = (it.name.split('.').pop() || 'file').toLowerCase();
    return `<span class="img-thumb file-thumb">
      <span class="file-ext ${extClass(ext)}">${esc(ext)}</span>
      <span class="ft-meta"><span class="nm" title="${esc(it.name)}">${esc(it.name)}</span><span class="sz">${fmtSize(it.size)}</span></span>${del}</span>`;
  }).join('');
  strip.querySelectorAll('[data-img-del]').forEach((btn) => {
    btn.onclick = () => { pendingFiles.splice(Number(btn.dataset.imgDel), 1); renderPendingStrip(); };
  });
}

// 带上传进度条的 POST（附件大请求体用，fetch 拿不到上传进度）：返回解析后的 JSON
function apiUpload(path, body, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    xhr.setRequestHeader('content-type', 'application/json');
    const token = getToken();
    if (token) xhr.setRequestHeader('authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      let data = null;
      try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { /* 非 JSON 响应 */ }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
      const err = new Error(data?.error?.message || `请求失败 (${xhr.status})`);
      err.code = data?.error?.code;
      reject(err);
    };
    xhr.onerror = () => reject(new Error('网络错误，上传失败'));
    xhr.send(JSON.stringify(body));
  });
}

// 执行输出弹框：从任务卡片上点开，3s 轮询全量输出缓冲，自动滚底（用户上翻则不打扰）
let outputTaskId = null;
let outputTimer = null;
let outputStick = true;

// reasonix 输出是 stream-json 事件流（v1.25.0 实测）：message（agent 完整发言）、
// tool_dispatch（带 args 且非 partial/refreshed = 工具调用开始）、tool_result（工具结果，
// 含 output/durationMs）、末尾 {"type":"result"} 结果行。reasoning/text 增量块、turn_*、
// stream_attempt、usage、tool_progress 等只作过程心跳，不展示；
// stdout/stderr 混刷的 warning:/INFO 日志（同一条会重复多次）照常滤掉
const RX_NOISE = /^(warning: |\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} (INFO|WARN|WARNING|ERROR|DEBUG)\b)/;
// codex 的 rust 日志与 stdin 提示（--json 模式下混进 stderr 的噪音）
const CX_NOISE = /^(Reading additional input from stdin|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s)/;

// codex --json 的单个事件行转成可读文本（无法识别的返回 null）
function codexEventText(l) {
  let j;
  try { j = JSON.parse(l); } catch { return null; } // 截断的半行 JSON，丢弃
  if (j.type === 'item.completed' && j.item) {
    const it = j.item;
    switch (it.type) {
      case 'agent_message': return typeof it.text === 'string' ? it.text : null;
      case 'error': return `⚠ ${it.message || '错误'}`;
      case 'command_execution': {
        const cmd = typeof it.command === 'string' ? it.command.replace(/\s+/g, ' ').trim() : '';
        return cmd ? `▸ ${cmd.length > 200 ? `${cmd.slice(0, 200)}…` : cmd}` : null;
      }
      case 'file_change': {
        const n = Array.isArray(it.changes) ? it.changes.length : 0;
        return n ? `✓ 文件变更（${n} 处）` : null;
      }
      case 'mcp_tool_call': return it.tool ? `▸ ${it.server || 'mcp'}/${it.tool}` : null;
      case 'web_search': return it.query ? `▸ 搜索 ${it.query}` : null;
      default: return null; // reasoning / todo_list / 其他类型不展示
    }
  }
  if (j.type === 'error') return `⚠ ${j.message || '错误'}`;
  return null; // thread.started / turn.started / turn.completed 等心跳事件不展示
}

// tool.args 是 JSON 字符串：提取最典型的参数（命令/路径），提取不了就截断原文
function rxToolArgs(tool) {
  let args = tool.args;
  if (typeof args === 'string') {
    try {
      const p = JSON.parse(args);
      args = p.command ?? p.file_path ?? p.path ?? p.url ?? p.pattern ?? args;
    } catch { /* 半截 JSON 直接截断 */ }
  }
  args = String(args ?? '').replace(/\s+/g, ' ').trim();
  return args.length > 120 ? `${args.slice(0, 120)}…` : args;
}

// dsh 结束时会把最终答复再打一遍 stdout，与进度上报的最后一条发言同文且相邻，去掉尾部重复块
function dedupeDshTail(lines) {
  const n = lines.length;
  for (let k = Math.floor(n / 2); k >= 1; k--) {
    let same = true;
    for (let i = 0; i < k; i++) {
      if (lines[n - k + i] !== lines[n - 2 * k + i]) { same = false; break; }
    }
    if (same) return lines.slice(0, n - k);
  }
  return lines;
}

function formatRunOutput(agent, raw) {
  const lines = stripAnsi(raw).split('\n');
  if (agent === 'dsh') return dedupeDshTail(lines.filter((l) => !l.startsWith('dsh-usage: '))).join('\n').trim();
  if (agent === 'codex') {
    const out = [];
    for (const l of lines) {
      let text = null;
      if (l.startsWith('{')) text = codexEventText(l);
      else if (!CX_NOISE.test(l)) text = l; // 非 JSON 行：banner / 旧版文本输出等，保留（噪音除外）
      if (text === null || !text.trim()) continue;
      const last = out[out.length - 1];
      if (last && last.text === text) last.n++;
      else out.push({ text, n: 1 });
    }
    return out.map((e) => (e.n > 1 ? `${e.text}（×${e.n}）` : e.text)).join('\n').trim();
  }
  if (agent !== 'reasonix') return lines.join('\n').trim();
  const out = [];
  for (const l of lines) {
    let text = null;
    if (l.startsWith('{')) {
      try {
        const j = JSON.parse(l);
        if (j.type === 'result') {
          // 末尾结果行与最后一条 message 通常同文，避免重复显示
          const r = j.result ?? null;
          text = r && out[out.length - 1]?.text !== r ? r : null;
        }
        else if (j.kind === 'message') text = typeof j.text === 'string' ? j.text : null;
        else if (j.kind === 'tool_dispatch') {
          const t = j.tool;
          if (t?.name && t.args != null && !t.partial && !t.refreshed) text = `▸ ${t.name} ${rxToolArgs(t)}`;
        } else if (j.kind === 'tool_result') {
          const t = j.tool;
          if (t?.name) {
            let o = typeof t.output === 'string' ? t.output.replace(/\s+/g, ' ').trim() : '';
            if (o.length > 200) o = `${o.slice(0, 200)}…`;
            text = `✓ ${t.name}${t.durationMs != null ? `（${t.durationMs}ms）` : ''}${o ? ` ${o}` : ''}`;
          }
        }
        // 其余事件 kind 不展示
      } catch { /* 截断的半行 JSON，按噪音丢弃 */ }
      if (text === null) continue; // 未识别的 JSON 事件行（对象字段不可读），丢弃
    }
    if (text === null) {
      if (RX_NOISE.test(l)) continue;
      text = l;
    }
    if (!text.trim()) continue;
    const last = out[out.length - 1];
    if (last && last.text === text) last.n++;
    else out.push({ text, n: 1 });
  }
  return out.map((e) => (e.n > 1 ? `${e.text}（×${e.n}）` : e.text)).join('\n').trim();
}

async function refreshOutputView() {
  if (outputTaskId == null) return;
  const taskId = outputTaskId;
  const run = state.runs.get(taskId);
  let output = run?.output_tail || '';
  try {
    const d = await api(`/api/tasks/${taskId}/run/output`);
    output = d.output || output;
  } catch {
    // 进程刚好退出：接口 404，用 runs 列表尾部兜底；连 runs 都没有就是已结束
    if (!run) {
      $('#output-term').textContent = '执行已结束。';
      clearInterval(outputTimer);
      outputTimer = null;
      return;
    }
  }
  if (outputTaskId !== taskId) return; // 等待期间弹框已关闭/切换
  const term = $('#output-term');
  term.textContent = formatRunOutput(run?.agent, output) || '运行中，暂无可显示输出…';
  if (outputStick) term.scrollTop = term.scrollHeight;
}

function openOutputView(taskId) {
  const run = state.runs.get(taskId);
  outputTaskId = taskId;
  outputStick = true;
  $('#output-title').textContent = `任务 #${taskId} 执行输出${run ? ` · ${run.agent}${run.mode ? ` (${run.mode})` : ''} ${fmtElapsed(run.started_at)}` : ''}`;
  $('#output-backdrop').classList.remove('hidden');
  refreshOutputView();
  clearInterval(outputTimer);
  outputTimer = setInterval(refreshOutputView, 3000);
}

function closeOutputView() {
  outputTaskId = null;
  clearInterval(outputTimer);
  outputTimer = null;
  $('#output-backdrop').classList.add('hidden');
}

// ---------- 交付文档库与 Markdown / HTML 阅读器 ----------
function documentPreviewUrl(id, version) {
  const url = new URL('/html-preview.html', location.origin);
  url.searchParams.set('id', String(id));
  if (version) url.searchParams.set('v', String(version));
  const token = getToken();
  if (token) url.hash = `token=${encodeURIComponent(token)}`;
  return url.toString();
}

function documentCardHtml(doc) {
  const latest = doc.versions?.[0];
  const html = doc.kind === 'html';
  const info = `<span class="document-stamp${html ? ' html' : ''}">${html ? 'HTML' : 'MD'}</span>
    <span class="document-card-info"><span class="document-card-title">${esc(doc.title)}</span><span class="document-card-meta"><span class="document-version-badge">v${doc.latest_version}</span>${esc(fmtLocal(doc.updated_at))}${latest ? ` · ${esc(fmtSize(latest.size))}` : ''}</span></span>`;
  if (html) {
    return `<div class="task-doc-card html-doc-card">
      <a class="document-html-open" href="${esc(documentPreviewUrl(doc.id))}" target="_blank" rel="noopener noreferrer" title="在新窗口打开 HTML 页面">${info}<span class="document-card-open">在新窗口打开 ↗</span></a>
      <button type="button" class="document-card-details" data-open-document="${doc.id}" title="预览、源码与历史版本" aria-label="查看 ${esc(doc.title)} 的预览、源码与历史版本">查看</button>
    </div>`;
  }
  return `<button type="button" class="task-doc-card" data-open-document="${doc.id}">${info}<span class="document-card-open">查看 →</span></button>`;
}

function openDocumentsLibrary() {
  const project = $('#documents-project');
  const selected = project.value;
  project.innerHTML = '<option value="">全部项目</option>'
    + state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  project.value = state.projects.some((p) => String(p.id) === selected) ? selected : '';
  renderDocumentsLibrary();
  $('#documents-backdrop').classList.remove('hidden');
  setTimeout(() => $('#documents-search').focus({ preventScroll: true }), 50);
}

function closeDocumentsLibrary() {
  $('#documents-backdrop').classList.add('hidden');
  $('#documents-btn').focus({ preventScroll: true });
}

function openTrash() {
  const project = $('#trash-project');
  const selectedProject = project.value;
  project.innerHTML = '<option value="">全部项目</option>'
    + state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  project.value = state.projects.some((p) => String(p.id) === selectedProject) ? selectedProject : '';
  const status = $('#trash-status');
  const selectedStatus = status.value;
  status.innerHTML = '<option value="">全部状态</option>'
    + [...COLUMNS, 'canceled'].map((s) => `<option value="${s}">${esc(STATUS_META[s].label)}</option>`).join('');
  status.value = [...COLUMNS, 'canceled'].includes(selectedStatus) ? selectedStatus : '';
  renderTrash();
  $('#trash-backdrop').classList.remove('hidden');
  setTimeout(() => $('#trash-search').focus({ preventScroll: true }), 50);
}

function closeTrash() {
  $('#trash-backdrop').classList.add('hidden');
  state.trashSelected.clear();
  $('#trash-btn').focus({ preventScroll: true });
}

// ---------- 归档库：独立只读历史，不混入主看板 ----------
function openArchive() {
  const project = $('#archive-project');
  const selectedProject = project.value;
  project.innerHTML = '<option value="">全部项目</option>'
    + state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  project.value = state.projects.some((p) => String(p.id) === selectedProject) ? selectedProject : '';
  renderArchive();
  $('#archive-backdrop').classList.remove('hidden');
  setTimeout(() => $('#archive-search').focus({ preventScroll: true }), 50);
}

function closeArchive() {
  $('#archive-backdrop').classList.add('hidden');
  state.archiveSelected.clear();
  $('#archive-btn').focus({ preventScroll: true });
}

function filteredArchive() {
  const q = $('#archive-search').value.trim().toLowerCase();
  const projectId = Number($('#archive-project').value) || null;
  return state.archive.filter((t) => {
    if (projectId && t.project_id !== projectId) return false;
    return !q || `#${t.id} ${t.title}`.toLowerCase().includes(q);
  });
}

function renderArchive() {
  const rows = filteredArchive();
  const selectedCount = state.archiveSelected.size;
  $('#archive-total').textContent = `${state.archive.length} 个任务`;
  $('#archive-selected').textContent = `已选 ${selectedCount} 个`;
  $('#archive-restore-selected').disabled = selectedCount === 0;
  $('#archive-trash-selected').disabled = selectedCount === 0;
  const allSelected = rows.length > 0 && rows.every((t) => state.archiveSelected.has(t.id));
  $('#archive-select-all').textContent = allSelected ? '取消全选当前结果' : '全选当前结果';
  $('#archive-select-all').disabled = rows.length === 0;
  $('#archive-list').innerHTML = rows.length ? rows.map((t) => {
    const projectName = t.project_name || state.projects.find((p) => p.id === t.project_id)?.name || `项目 ${t.project_id}`;
    return `
      <div class="archive-row">
        <label class="trash-check" title="选择 #${t.id} ${esc(t.title)}"><input type="checkbox" data-archive-select="${t.id}"${state.archiveSelected.has(t.id) ? ' checked' : ''}></label>
        <button type="button" class="archive-main" data-archive-open="${t.id}">
          <strong>#${t.id} ${esc(t.title)}</strong>
          <span>${esc(projectName)} · 归档于 ${esc(fmtLocal(t.archived_at))} · ${t.comment_count || 0} 条评论 · ${t.document_count || 0} 份交付</span>
        </button>
        <div class="archive-row-actions">
          <button class="btn ghost" data-archive-restore="${t.id}">恢复</button>
          <button class="btn danger" data-archive-trash="${t.id}">移入回收站</button>
        </div>
      </div>`;
  }).join('') : '<div class="documents-empty">归档库是空的<br><small>已完成任务不会自动归档；可在验收时选择「验收并归档」，或在已完成详情里「仅归档」</small></div>';
}

let archiveDetailReturnFocus = null;
let archiveDetailRequestSeq = 0;

function openArchiveTask(id, trigger) {
  const requestSeq = ++archiveDetailRequestSeq;
  archiveDetailReturnFocus = trigger || document.activeElement;
  state.openArchiveTask = null;
  $('#archive-detail-title').textContent = '正在读取归档任务…';
  $('#archive-detail-subtitle').textContent = `#${id}`;
  $('#archive-detail-meta').innerHTML = '';
  $('#archive-detail-scroll').innerHTML = '<div class="document-loading" role="status"><strong>正在读取历史记录</strong><span>评论、附件与交付文档加载完成后即可查看</span></div>';
  $('#archive-detail-note').textContent = '归档任务只读；恢复后可继续修改或重新规划。';
  $('#archive-detail-restore').disabled = true;
  $('#archive-detail-trash').disabled = true;
  $('#archive-detail-backdrop').classList.remove('hidden');
  $('#archive-detail-close').focus({ preventScroll: true });
  api(`/api/tasks/${id}`).then((task) => {
    if (requestSeq !== archiveDetailRequestSeq) return;
    state.openArchiveTask = task;
    renderArchiveDetail(task);
  }).catch((err) => {
    if (requestSeq !== archiveDetailRequestSeq) return;
    closeArchiveDetail();
    toast(err.message, 'error');
  });
}

function closeArchiveDetail() {
  archiveDetailRequestSeq += 1;
  $('#archive-detail-backdrop').classList.add('hidden');
  $('#archive-detail-scroll').innerHTML = '';
  state.openArchiveTask = null;
  const target = archiveDetailReturnFocus;
  archiveDetailReturnFocus = null;
  if (target?.isConnected) target.focus({ preventScroll: true });
}

function archiveCommentHtml(c, task) {
  const linkedDocument = c.document_id ? (task.documents || []).find((d) => d.id === c.document_id) : null;
  const isMemoryCheck = c.author === 'agent' && c.body.trimStart().startsWith('[memory-check]');
  const imgHtml = [];
  const fileHtml = [];
  for (const it of c.images || []) {
    const att = typeof it === 'string'
      ? { path: it, name: it.split('/').pop(), mime: /\.(png|jpe?g|gif|webp)$/i.test(it) ? 'image/' : '' }
      : it;
    const src = `/api/attachments/${att.path}${tokenQS()}`;
    if ((att.mime || '').startsWith('image/')) {
      imgHtml.push(`<img class="comment-img" src="${src}" alt="${esc(att.name || '附图')}" loading="lazy">`);
    } else {
      const ext = (att.name.split('.').pop() || 'file').toLowerCase();
      fileHtml.push(`<a class="file-card" href="${src}" download title="下载 ${esc(att.name)}">
        <span class="file-ext ${extClass(ext)}">${esc(ext)}</span>
        <span class="file-meta"><span class="file-name">${esc(att.name)}</span><span class="file-sub">${fmtSize(att.size)}</span></span>
        <span class="file-dl">⬇</span></a>`);
    }
  }
  return `
    <div class="comment archive-comment${isMemoryCheck ? ' memory-check' : ''}${c.author === 'system' ? ' from-system' : ''}">
      <div class="who">
        <span class="author ${esc(c.author)}">${c.author === 'agent' ? 'Agent' : c.author === 'system' ? '系统' : '用户'}</span>
        ${isMemoryCheck ? '<span class="memory-badge">🧠 记忆核对</span>' : ''}
        <span>${esc(fmtLocal(c.created_at))}</span>
      </div>
      <div class="body">${md(c.body)}</div>
      ${imgHtml.length ? `<div class="comment-imgs">${imgHtml.join('')}</div>` : ''}
      ${fileHtml.length ? `<div class="comment-files">${fileHtml.join('')}</div>` : ''}
      ${linkedDocument ? `<div class="comment-documents">${documentCardHtml(linkedDocument)}</div>` : ''}
    </div>`;
}

function renderArchiveDetail(task) {
  $('#archive-detail-title').textContent = `#${task.id} ${task.title}`;
  $('#archive-detail-subtitle').textContent = `${task.project_name || `项目 ${task.project_id}`} · 已完成任务 · 归档后只读`;
  const tags = (() => {
    try { return Array.isArray(JSON.parse(task.tags || '[]')) ? JSON.parse(task.tags || '[]') : []; }
    catch { return []; }
  })();
  $('#archive-detail-meta').innerHTML = [
    '<span class="archive-status">✓ 已完成</span>',
    `<span>归档于 ${esc(fmtLocal(task.archived_at))}</span>`,
    `<span>版本 ${task.version}</span>`,
    ...tags.map((tag) => `<span class="archive-tag">#${esc(tag)}</span>`),
  ].join('');
  const description = task.description?.trim()
    ? `<div class="archive-markdown">${md(task.description)}</div>`
    : '<div class="archive-empty-note">未填写任务描述</div>';
  const comments = task.comments?.length
    ? task.comments.map((c) => archiveCommentHtml(c, task)).join('')
    : '<div class="archive-empty-note">暂无评论记录</div>';
  const documents = task.documents?.length
    ? `<div class="task-doc-list">${task.documents.map(documentCardHtml).join('')}</div>`
    : '<div class="archive-empty-note">没有登记交付文档或页面</div>';
  $('#archive-detail-scroll').innerHTML = `
    <section class="archive-section">
      <div class="archive-section-head"><h3>任务说明</h3></div>
      ${description}
    </section>
    <section class="archive-section">
      <div class="archive-section-head"><h3>历史评论</h3><span>${task.comments?.length || 0} 条</span></div>
      <div class="archive-comments">${comments}</div>
    </section>
    <section class="archive-section">
      <div class="archive-section-head"><h3>交付文档与页面</h3><span>${task.documents?.length || 0} 份</span></div>
      ${documents}
    </section>`;
  $('#archive-detail-note').textContent = '归档任务只读；恢复后回到主看板「已完成」列。';
  $('#archive-detail-restore').disabled = false;
  $('#archive-detail-trash').disabled = false;
  $('#archive-detail-scroll').querySelectorAll('.comment-img').forEach((img) => {
    img.onclick = () => openLightbox(img.src);
  });
  $('#archive-detail-close').focus({ preventScroll: true });
}

async function restoreArchive(ids, btn) {
  if (!ids.length) return;
  await withLoading(btn, async () => {
    try {
      await api('/api/tasks/batch-unarchive', { method: 'POST', body: { ids } });
      for (const id of ids) state.archiveSelected.delete(id);
      if (state.openArchiveTask && ids.includes(state.openArchiveTask.id)) closeArchiveDetail();
      toast(`已恢复 ${ids.length} 个任务到「已完成」`);
      await loadTasks();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

async function trashArchived(ids, btn) {
  if (!ids.length) return;
  const message = ids.length === 1
    ? `把归档任务 #${ids[0]} 移入回收站？之后仍可从回收站恢复。`
    : `把选中的 ${ids.length} 个归档任务移入回收站？之后仍可从回收站恢复。`;
  if (!(await confirmDlg(message, { okText: '移入回收站', danger: true }))) return;
  await withLoading(btn, async () => {
    try {
      await api('/api/tasks/batch-delete', { method: 'POST', body: { ids } });
      for (const id of ids) state.archiveSelected.delete(id);
      if (state.openArchiveTask && ids.includes(state.openArchiveTask.id)) closeArchiveDetail();
      toast(`已将 ${ids.length} 个归档任务移入回收站`);
      await loadTasks();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

function filteredTrash() {
  const q = $('#trash-search').value.trim().toLowerCase();
  const projectId = Number($('#trash-project').value) || null;
  const status = $('#trash-status').value;
  return state.trash.filter((t) => {
    if (projectId && t.project_id !== projectId) return false;
    if (status && t.status !== status) return false;
    return !q || `#${t.id} ${t.title}`.toLowerCase().includes(q);
  });
}

function renderTrash() {
  const rows = filteredTrash();
  const selectedCount = state.trashSelected.size;
  $('#trash-total').textContent = `${state.trash.length} 个任务`;
  $('#trash-selected').textContent = `已选 ${selectedCount} 个`;
  $('#trash-restore-selected').disabled = selectedCount === 0;
  $('#trash-purge-selected').disabled = selectedCount === 0;
  $('#trash-empty').disabled = state.trash.length === 0;
  const allSelected = rows.length > 0 && rows.every((t) => state.trashSelected.has(t.id));
  $('#trash-select-all').textContent = allSelected ? '取消全选当前结果' : '全选当前结果';
  $('#trash-select-all').disabled = rows.length === 0;
  $('#trash-list').innerHTML = rows.length ? rows.map((t) => `
    <div class="trash-row">
      <label class="trash-check" title="选择 #${t.id} ${esc(t.title)}"><input type="checkbox" data-trash-select="${t.id}"${state.trashSelected.has(t.id) ? ' checked' : ''}></label>
      <div class="trash-main"><strong>#${t.id} ${esc(t.title)}</strong><span>${esc(t.project_name || state.projects.find((p) => p.id === t.project_id)?.name || `项目 ${t.project_id}`)} · 原状态：${esc(STATUS_META[t.status]?.label || t.status)} · 删除于 ${esc(fmtLocal(t.deleted_at))}</span></div>
      <div class="trash-row-actions"><button class="btn ghost" data-trash-restore="${t.id}">恢复</button><button class="btn danger" data-trash-purge="${t.id}">彻底删除</button></div>
    </div>`).join('') : '<div class="documents-empty">回收站是空的<br><small>任务移入回收站后可在这里恢复或彻底删除</small></div>';
}

async function restoreTrash(ids, btn) {
  if (!ids.length) return;
  await withLoading(btn, async () => {
    try {
      await api('/api/tasks/batch-restore', { method: 'POST', body: { ids } });
      for (const id of ids) state.trashSelected.delete(id);
      toast(`已恢复 ${ids.length} 个任务`);
      await loadTasks();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

async function purgeTrash(ids, btn, { empty = false } = {}) {
  if (!ids.length && !empty) return;
  const count = empty ? state.trash.length : ids.length;
  if (!count) return;
  const message = empty
    ? `确定清空回收站？将永久删除全部 ${count} 个任务及其评论、附件和交付快照，此操作不可恢复。`
    : `确定彻底删除选中的 ${count} 个任务？评论、附件和交付快照将一并永久删除，此操作不可恢复。`;
  if (!(await confirmDlg(message, { okText: empty ? '清空回收站' : '彻底删除', danger: true }))) return;
  await withLoading(btn, async () => {
    try {
      await api(empty ? '/api/tasks/trash-empty' : '/api/tasks/batch-purge', { method: 'POST', body: empty ? undefined : { ids } });
      state.trashSelected.clear();
      toast(empty ? '回收站已清空' : `已彻底删除 ${count} 个任务`);
      await loadTasks();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

function renderDocumentsLibrary() {
  const q = $('#documents-search').value.trim().toLowerCase();
  const projectId = Number($('#documents-project').value) || null;
  const rows = [];
  for (const doc of state.documents) {
    if (projectId && doc.project_id !== projectId) continue;
    const haystack = `${doc.title} ${doc.task_title} ${doc.project_name} ${doc.source_path}`.toLowerCase();
    if (q && !haystack.includes(q)) continue;
    const versions = state.documentVersionFilter === 'all' ? doc.versions : doc.versions.slice(0, 1);
    for (const version of versions) rows.push({ doc, version });
  }
  $('#documents-total').textContent = `${rows.length} ${state.documentVersionFilter === 'all' ? '个版本' : '份文档'}`;
  $('#documents-list').innerHTML = rows.length ? rows.map(({ doc, version }) => `
    <button type="button" class="document-library-row" data-open-document="${doc.id}" data-document-version="${version.version}">
      <span class="document-stamp${doc.kind === 'html' ? ' html' : ''}">${doc.kind === 'html' ? 'HTML' : 'MD'}</span>
      <span class="document-library-main"><strong>${esc(doc.title)}</strong><span>#${doc.task_id} ${esc(doc.task_title)}</span></span>
      <span class="document-library-project">${esc(doc.project_name)}</span>
      <span class="document-library-time">${esc(fmtLocal(version.created_at))}<span>v${version.version} · ${version.version === doc.latest_version ? '最新' : '历史'}</span></span>
      <span class="document-library-arrow">→</span>
    </button>`).join('') : '<div class="documents-empty">还没有匹配的交付文档或页面<br><small>Agent 登记 Markdown / HTML 后会出现在这里</small></div>';
}

function renderDocumentReader() {
  const doc = state.openDocument;
  if (!doc) return;
  setDocumentLoading(false);
  const selected = doc.selected_version;
  const html = doc.kind === 'html';
  $('#document-title').textContent = doc.title;
  $('#document-subtitle').textContent = `#${doc.task_id} ${doc.task_title} · ${doc.project_name}`;
  $('#document-source').textContent = doc.source_path;
  $('#document-stamp').textContent = html ? 'HTML' : 'MD';
  $('#document-stamp').classList.toggle('html', html);
  $('#document-version').innerHTML = doc.versions.map((v) => `<option value="${v.version}"${v.version === selected.version ? ' selected' : ''}>v${v.version} · ${esc(fmtLocal(v.created_at))}${v.version === doc.latest_version ? ' · 最新版' : ''}</option>`).join('');
  $('#document-version-note').textContent = `${selected.version === doc.latest_version ? '最新版' : '历史版本'} · v${selected.version} · ${fmtSize(selected.size)} · 登记于 ${fmtLocal(selected.created_at)}${html ? ' · 沙箱预览，禁止访问看板登录态' : ''}`;
  $('#document-rendered').textContent = html ? '预览' : '阅读';
  $('#document-raw').textContent = html ? '源码' : '原文';
  $('#document-download').textContent = html ? '下载 HTML' : '下载 Markdown';
  $('#document-open-preview').classList.toggle('hidden', !html);
  if (html) {
    $('#document-open-preview').href = documentPreviewUrl(doc.id, selected.version);
    $('#document-preview').title = `HTML 交付页面：${doc.title} v${selected.version}`;
    $('#document-preview').srcdoc = htmlSrcdoc(doc.content);
  } else {
    $('#document-open-preview').removeAttribute('href');
    $('#document-preview').srcdoc = '';
    $('#document-content').innerHTML = md(doc.content);
  }
  $('#document-raw-content').textContent = doc.content;
  $('#document-scroll').classList.toggle('is-html', html);
  setDocumentReaderMode('rendered');
}

function setDocumentReaderMode(mode) {
  const raw = mode === 'raw';
  const html = state.openDocument?.kind === 'html';
  $('#document-content').classList.toggle('hidden', raw || html);
  $('#document-preview').classList.toggle('hidden', raw || !html);
  $('#document-raw-content').classList.toggle('hidden', !raw);
  $('#document-rendered').classList.toggle('active', !raw);
  $('#document-raw').classList.toggle('active', raw);
  $('#document-scroll').scrollTop = 0;
}

let documentReturnFocus = null;
let documentRequestSeq = 0;

function setDocumentLoading(loading) {
  const reader = $('#document-backdrop .document-reader');
  reader.setAttribute('aria-busy', String(loading));
  reader.querySelectorAll('.document-reader-tools button, .document-reader-tools select, .document-reader-foot button').forEach((el) => { el.disabled = loading; });
}

function showDocumentLoading() {
  state.openDocument = null;
  $('#document-title').textContent = '正在读取交付文档…';
  $('#document-subtitle').textContent = '';
  $('#document-source').textContent = '';
  $('#document-stamp').textContent = '…';
  $('#document-stamp').classList.remove('html');
  $('#document-version').innerHTML = '';
  $('#document-version-note').textContent = '正在读取快照，网络较慢时请稍候';
  $('#document-content').innerHTML = '<div class="document-loading" role="status"><strong>正在打开文档</strong><span>内容加载完成后即可阅读，无需重复点击</span></div>';
  $('#document-preview').classList.add('hidden');
  $('#document-preview').srcdoc = '';
  $('#document-raw-content').classList.add('hidden');
  $('#document-raw-content').textContent = '';
  $('#document-content').classList.remove('hidden');
  $('#document-open-preview').classList.add('hidden');
  setDocumentLoading(true);
}

async function openDocument(id, version) {
  const requestSeq = ++documentRequestSeq;
  if (!documentReturnFocus || $('#document-backdrop').classList.contains('hidden')) documentReturnFocus = document.activeElement;
  showDocumentLoading();
  $('#document-backdrop').classList.remove('hidden');
  $('#document-scroll').scrollTop = 0;
  $('#document-close').focus({ preventScroll: true });
  try {
    const qs = version ? `?version=${encodeURIComponent(version)}` : '';
    const doc = await api(`/api/documents/${id}${qs}`);
    if (requestSeq !== documentRequestSeq) return;
    state.openDocument = doc;
    renderDocumentReader();
    $('#document-scroll').scrollTop = 0;
    const url = new URL(location.href);
    const params = new URLSearchParams(url.hash.slice(1));
    params.set('document', String(id));
    params.set('v', String(doc.selected_version.version));
    url.hash = params.toString();
    history.replaceState(null, '', url);
    $('#document-close').focus({ preventScroll: true });
  } catch (err) {
    if (requestSeq !== documentRequestSeq) return;
    closeDocument();
    toast(err.message, 'error');
  }
}

function closeDocument() {
  documentRequestSeq += 1;
  $('#document-backdrop').classList.add('hidden');
  $('#document-preview').srcdoc = ''; // 停掉历史 HTML 里的脚本/动画
  state.openDocument = null;
  const url = new URL(location.href);
  const params = new URLSearchParams(url.hash.slice(1));
  params.delete('document');
  params.delete('v');
  url.hash = params.toString();
  history.replaceState(null, '', url);
  if (documentReturnFocus?.isConnected) documentReturnFocus.focus({ preventScroll: true });
  documentReturnFocus = null;
}

async function copyDocumentText(text, message) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(message);
}

function openDocumentFromHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  const id = Number(params.get('document'));
  if (!Number.isInteger(id) || id < 1) return;
  const version = Number(params.get('v')) || undefined;
  if (state.openDocument?.id === id && state.openDocument?.selected_version.version === version) return;
  openDocument(id, version);
}

function renderDrawer() {
  const t = state.openTask;
  if (!t) return;
  // 保留未提交的输入：SSE/轮询触发 renderDrawer 会重建 innerHTML，
  // 不抢救草稿的话，用户正在打的评论/答复/标题/描述会被清空
  const draftIds = ['d-comment', 'd-title', 'd-desc', 'd-priority'];
  const drafts = {};
  for (const id of draftIds) {
    const el = document.getElementById(id);
    if (el) drafts[id] = el.value;
  }
  const focusedId = document.activeElement?.id;
  const sel = focusedId && draftIds.includes(focusedId)
    ? [document.activeElement.selectionStart, document.activeElement.selectionEnd]
    : null;
  // 标签编辑草稿抢救：chips 是 DOM 态，重渲前读出暂存、渲染后回填（与上方文本草稿同思路）
  const tagBox = document.getElementById('d-tags');
  const tagDraft = tagBox ? [...tagBox.querySelectorAll('.d-tag')].map((el) => el.dataset.tag) : null;
  // 滚动位置抢救：与草稿同理——重渲重建 innerHTML 后滚动容器都是新元素、scrollTop 归零，
  // 用户还在看下面的内容就被踢回顶部。记录三个滚动容器（桌面 .d-comments-scroll/.d-props、
  // 移动端 .d-cols）的 scrollTop，渲染后回填；评论流若本来就贴底（距底 <24px，与输出弹框
  // outputStick 同阈值）则渲染后跟进新底部，不错过新评论
  const SCROLL_SAVED = ['.d-comments-scroll', '.d-props', '.d-cols'];
  const scrollTops = {};
  for (const css of SCROLL_SAVED) {
    const el = $('#drawer').querySelector(css);
    if (el) scrollTops[css] = el.scrollTop;
  }
  const commentsScrollEl = $('#drawer').querySelector('.d-comments-scroll');
  const stickBottom = commentsScrollEl
    ? commentsScrollEl.scrollHeight - commentsScrollEl.scrollTop - commentsScrollEl.clientHeight < 24
    : false;
  let taskTags = [];
  try { taskTags = JSON.parse(t.tags || '[]'); } catch { taskTags = []; }
  if (!Array.isArray(taskTags)) taskTags = [];
  const curTags = tagDraft ?? taskTags;
  const targets = TRANSITIONS[t.status] || [];
  const moveBtns = targets.filter((s) => s !== 'done').map((s) => (
    `<button class="btn ghost drawer-state-btn${s === 'canceled' ? ' danger' : ''}" data-move="${s}" data-target="${s}">→ ${STATUS_META[s].label}</button>`
  )).join('');
  const transitionHtml = moveBtns
    ? `<div class="drawer-state-grid">${moveBtns}</div>`
    : '<div class="drawer-action-empty">当前状态没有可用的流转操作</div>';
  const acceptBtn = targets.includes('done')
    ? `<div class="accept-actions">
        <button class="btn accept-btn" data-accept="only">✓ 仅验收</button>
        <button class="btn accept-btn accept-archive-btn" data-accept="archive">📦 验收并归档</button>
      </div>` : '';
  const doneActionButtons = [];
  if (t.status === 'done' && !t.archived_at && !t.deleted_at) {
    doneActionButtons.push('<button class="btn drawer-utility-btn memory-only-btn" id="d-memory"><span>🧠</span><span><b>整理记忆</b><small>审核可复用的项目知识</small></span></button>');
    doneActionButtons.push('<button class="btn drawer-utility-btn archive-only-btn" id="d-archive"><span>📦</span><span><b>仅归档</b><small>移出看板，保留历史</small></span></button>');
  }
  const doneActionsHtml = doneActionButtons.length
    ? `<div class="drawer-utility-grid">${doneActionButtons.join('')}</div>` : '';
  const delBtn = t.status !== 'in_progress' && !state.runs.has(t.id) && !t.deleted_at
    ? '<button class="btn ghost drawer-danger-link" id="d-del">🗑 移入回收站</button>' : '';
  // 融合草案（merged_from 非空且未取消）：确认/放弃大多走隐式信号——执行本任务=确认（源任务自动取消）、
  // 取消本任务=放弃（源任务保留）；下面两个显式按钮是不执行/不动状态时的快捷操作
  let mergeDraftHtml = '';
  try {
    const mf = t.merged_from ? JSON.parse(t.merged_from) : null;
    if (Array.isArray(mf) && mf.length && t.status !== 'canceled') {
      mergeDraftHtml = `<div class="d-sec">合并融合</div>
        <div class="settings-hint">本任务由 ${mf.map((s) => `#${s.id}`).join(' ')} 合并而来的草案。验收融合结果后直接「▶ 执行」即确认合并（源任务自动取消，不可恢复）；觉得融合的不行就取消本任务，源任务自动保留。也可以手动：</div>
        <div class="row status-actions drawer-merge-actions">
          <button class="btn primary" id="d-merge-confirm">✓ 确认合并</button>
          <button class="btn ghost" id="d-merge-cancel">✕ 放弃合并</button>
        </div>`;
    }
  } catch { /* merged_from 坏值忽略 */ }
  // 执行/停止入口（与卡片按钮同一套逻辑）：终态不显示；放在评论输入区，发布评论后顺手点。
  // 有 exec_opts 记忆（且 agent 仍启用）时用 split button（docs/demos/composer-actions.html 方案 C）：
  // 主区「▶ 执行 · agent」直接用上次参数拉起，▾ 展开「💬 问答 / ⚙ 更换工具/参数」；
  // 无记忆则保留原来的「执行 / 问答」（开面板）
  const drawerRun = state.runs.get(t.id);
  let runCtl = '';
  let runMenu = '';
  if (drawerRun) {
    runCtl = '<button class="btn danger" id="d-stop">■ 停止执行</button>';
  } else if (!['done', 'canceled'].includes(t.status)) {
    const eo = sanitizeExecOpts((() => { try { return t.exec_opts ? JSON.parse(t.exec_opts) : null; } catch { return null; } })());
    if (eo?.agent && state.settings.agents.includes(eo.agent)) {
      const eoDesc = [eo.agent, eo.model, eo.effort, eo.permission].filter(Boolean).join(' · ');
      runCtl = `<span class="split-run">
          <button class="btn primary" id="d-quick-exec" title="用上次的参数直接执行：${esc(eoDesc)}">▶ 执行 · ${esc(eo.agent)}</button>
          <button class="btn primary" id="d-run-menu-btn" title="更多：问答 / 更换工具或参数">▾</button>
        </span>`;
      runMenu = `<div class="run-menu hidden" id="d-run-menu">`
        + (QA_STATUSES.includes(t.status)
          ? `<button type="button" class="run-menu-item" id="d-quick-qa">💬 问答 · ${esc(eo.agent)}<small>只讨论不实现，用上次的参数</small></button>` : '')
        + `<button type="button" class="run-menu-item" id="d-exec">⚙ 更换工具/参数…<small>打开选择面板，改 agent / 模型 / 思考 / 权限</small></button>`
        + `</div>`;
    } else {
      runCtl = '<button class="btn primary" id="d-exec">▶ 执行 / 问答</button>';
    }
  }

  const commentHtml = (c) => {
    const linkedDocument = c.document_id ? (t.documents || []).find((d) => d.id === c.document_id) : null;
    const isQuestion = c.author === 'agent' && c.body.trimStart().startsWith('[提问]');
    const isMemoryCheck = c.author === 'agent' && c.body.trimStart().startsWith('[memory-check]');
    // 上下文压缩护栏的系统提示（预警/达到停止阈值/历史压缩提示）：红框醒目，普通系统通知仍是灰字虚框
    const isCompaction = c.author === 'system' && c.body.includes('压缩');
    // 附件分流渲染：图片内联缩略图（点开灯箱），文件渲染为可下载的纸条文件卡。
    // 历史数据是纯路径字符串（只有图片），按扩展名推断
    const LEGACY_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
    const imgHtml = [];
    const fileHtml = [];
    for (const it of c.images || []) {
      const att = typeof it === 'string'
        ? { path: it, name: it.split('/').pop(), mime: LEGACY_IMAGE_EXT.has((it.split('.').pop() || '').toLowerCase()) ? 'image/' : '' }
        : it;
      const src = `/api/attachments/${att.path}${tokenQS()}`;
      if ((att.mime || '').startsWith('image/')) {
        imgHtml.push(`<img class="comment-img" src="${src}" alt="${esc(att.name || '附图')}" loading="lazy">`);
      } else {
        const ext = (att.name.split('.').pop() || 'file').toLowerCase();
        fileHtml.push(`<a class="file-card" href="${src}" download title="下载 ${esc(att.name)}">
          <span class="file-ext ${extClass(ext)}">${esc(ext)}</span>
          <span class="file-meta"><span class="file-name">${esc(att.name)}</span><span class="file-sub">${fmtSize(att.size)}</span></span>
          <span class="file-dl">⬇</span></a>`);
      }
    }
    return `
    <div class="comment${isQuestion ? ' question' : ''}${isMemoryCheck ? ' memory-check' : ''}${isCompaction ? ' compaction' : ''}${c.author === 'user' ? ' from-user' : ''}${c.author === 'system' ? ' from-system' : ''}">
      <div class="who"><span class="author ${esc(c.author)}">${c.author === 'agent' ? 'Agent' : c.author === 'system' ? '系统' : '用户'}</span>${isQuestion ? '<span class="q-badge">等你答复</span>' : ''}${isMemoryCheck ? '<span class="memory-badge">🧠 记忆核对</span>' : ''}${isCompaction ? '<span class="comp-badge">⚠ 上下文压缩</span>' : ''}<span>${esc(fmtLocal(c.created_at))}</span></div>
      <div class="body">${md(c.body)}</div>
      ${imgHtml.length ? `<div class="comment-imgs">${imgHtml.join('')}</div>` : ''}
      ${fileHtml.length ? `<div class="comment-files">${fileHtml.join('')}</div>` : ''}
      ${linkedDocument ? `<div class="comment-documents">${documentCardHtml(linkedDocument)}</div>` : ''}
    </div>`;
  };

  // 最新一轮：最后一次用户输入到最后的 Agent 回答（还没有用户评论时取最后一条）
  const lastUserIdx = t.comments.reduce((acc, c, i) => (c.author === 'user' ? i : acc), -1);
  const roundStart = lastUserIdx >= 0 ? lastUserIdx : Math.max(0, t.comments.length - 1);
  const latestRound = t.comments.slice(roundStart);
  const history = t.comments.slice(0, roundStart);
  // 未答复的 [提问]：最后一条 agent 提问之后没有用户评论、当前无运行会话、非终态
  const lastQIdx = t.comments.reduce((acc, c, i) => (
    c.author === 'agent' && c.body.trimStart().startsWith('[提问]') ? i : acc
  ), -1);
  const showReply = lastQIdx >= 0
    && !t.comments.slice(lastQIdx + 1).some((c) => c.author === 'user')
    && !state.runs.get(t.id)
    && !['done', 'canceled'].includes(t.status);
  // 答复入口已合并到底部评论框（答复模式，见下方 composer）：存在未答复 [提问] 时，
  // 唯一输入框提交 = 发评论 + 自动续跑，不再在提问下方渲染第二个输入框
  const renderRange = (list) => list.map(commentHtml).join('');
  const ttsBtn = latestRound.some((c) => c.author === 'agent' && c.body.trim())
    ? ' <button type="button" class="tts-btn" id="tts-btn" title="朗读最新一轮的 Agent 回答（再次点击中断）">🔊 播报</button>'
    : '';
  // 历史评论默认折叠：只显示「最新一轮」，更早评论收进折叠条，点击展开按原顺序显示；
  // 展开状态存 state.historyOpen，SSE/轮询重渲时保持
  const histHtml = history.length
    ? `<button type="button" class="hist-toggle" id="hist-toggle">${state.historyOpen ? '▾ 收起更早评论' : `▸ 查看更早评论 · ${history.length} 条`}</button>
       <div id="hist-list"${state.historyOpen ? '' : ' class="hidden"'}>${renderRange(history)}</div>`
    : '';
  const commentsHtml = t.comments.length
    ? `<div class="latest-round"><div class="lr-tag">◆ 最新一轮${ttsBtn}</div>${renderRange(latestRound)}</div>${histHtml}`
    : '<div style="color:var(--text-dim)">暂无评论</div>';

  // 上下文大小：优先用最近执行从 agent 输出解析到的会话用量（tasks.usage，codex/reasonix 有，kimi 无）；
  // 没有则用任务内容（描述+全部评论）粗估。两种都标注统计来源；数值以 k 为单位（<1000 原样）。
  const fmtK = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const usage = (() => { try { return t.usage ? JSON.parse(t.usage) : null; } catch { return null; } })();
  const contextLine = usage && Number.isFinite(usage.tokens)
    ? `上下文：~${fmtK(usage.tokens)} tokens（来源：${usage.agent || 'agent'} 会话输出）`
    : (() => {
        const chars = (t.description || '').length + t.comments.reduce((n, c) => n + c.body.length, 0);
        return chars
          ? `上下文：${fmtK(chars)} 字符 ≈ ${fmtK(Math.ceil(chars / 2))} tokens（来源：任务描述+评论，估算）`
          : '上下文：0（任务描述+评论为空）';
      })();

  // 最近一次执行选用的 agent + 模型/思考/权限（tasks.exec_opts，按任务记忆）
  const execOpts = (() => { try { return t.exec_opts ? JSON.parse(t.exec_opts) : null; } catch { return null; } })();
  const execLine = execOpts?.agent
    ? `最近执行：${[execOpts.agent, execOpts.model, execOpts.effort, execOpts.permission].filter(Boolean).join(' · ')}${execOpts.at ? `（${fmtLocal(execOpts.at)}）` : ''}`
    : '';
  const taskDocuments = t.documents || [];
  const taskDocumentsHtml = taskDocuments.length ? `
    <div class="d-sec">交付文档与页面 ${taskDocuments.length}</div>
    <div class="task-doc-list">${taskDocuments.map(documentCardHtml).join('')}</div>
    <div class="document-source-note">「在新窗口打开」直接打开 HTML，「查看」进入预览、源码与历史版本。快照随任务保存，源文件仍在项目目录。</div>` : '';

  // 布局：左侧属性栏 + 右侧评论流（demo C 选定方向）；执行输出不在详情里，走卡片上的弹框
  $('#drawer').innerHTML = `
    <div class="drawer-head">
      <span class="id">#${t.id}</span>
      <span class="d-head-title">${esc(t.title)}</span>
      <span class="status-name" data-status="${t.status}">${STATUS_META[t.status].label}</span>
      <button class="close" title="关闭">×</button>
    </div>
    <div class="d-cols">
      <div class="d-props">
        <div class="d-sec">属性</div>
        <label>标题</label>
        <input id="d-title" value="${esc(t.title)}" maxlength="200">
        <label>描述</label>
        <textarea id="d-desc" rows="8">${esc(t.description)}</textarea>
        <label>优先级</label>
        <select id="d-priority">
          ${Object.entries(PRIORITY_LABEL).map(([k, v]) => `<option value="${k}"${k === t.priority ? ' selected' : ''}>${v}</option>`).join('')}
        </select>
        <label>标签</label>
        <div class="d-tags" id="d-tags">
          ${curTags.map((x) => `<span class="d-tag" data-tag="${esc(x)}">#${esc(x)}<button type="button" class="d-tag-x" title="删除标签">×</button></span>`).join('')}
          <input id="d-tag-input" placeholder="回车或逗号添加" maxlength="20">
        </div>
        <div class="drawer-save-row"><span>修改后统一保存</span><button class="btn primary" id="d-save">保存修改</button></div>
        ${taskDocumentsHtml}
        <div class="d-sec">状态与操作</div>
        <div class="drawer-action-panel">
          <div class="drawer-action-block">
            <div class="drawer-action-caption">流转到</div>
            ${transitionHtml}
          </div>
          ${acceptBtn ? `<div class="drawer-action-block drawer-primary-block"><div class="drawer-action-caption">完成验收</div>${acceptBtn}</div>` : ''}
          ${doneActionsHtml ? `<div class="drawer-action-block"><div class="drawer-action-caption">完成后的管理</div>${doneActionsHtml}</div>` : ''}
          ${delBtn ? `<div class="drawer-danger-row">${delBtn}</div>` : ''}
        </div>
        ${mergeDraftHtml}
        <div class="version-info">version ${t.version}${t.thread_id ? ` · thread ${esc(t.thread_id)}` : ''} · 更新于 ${esc(fmtLocal(t.updated_at))}</div>
        ${execLine ? `<div class="version-info">${esc(execLine)}</div>` : ''}
        <div class="version-info">${esc(contextLine)}</div>
      </div>
      <div class="d-comments-col">
        <div class="d-comments-scroll">${commentsHtml}</div>
        <div class="d-composer">
          <form id="comment-form"${showReply ? ' class="reply-mode"' : ''}>
            ${showReply ? '<label class="reply-hint">↩ 正在答复 Agent 的提问：提交后自动续跑会话（只想记录评论可先忽略，提问会保留）</label>' : ''}
            <textarea id="d-comment" rows="4" placeholder="${showReply ? '答复 Agent 的提问…（提交后自动续跑会话；可粘贴截图，或点 📎 添加图片/文件）' : '写评论…（验收意见、补充说明；可粘贴截图，或点 📎 添加图片/文件）'}"></textarea>
            <div id="img-strip" class="img-strip hidden"></div>
            <div id="upload-bar" class="upload-bar hidden"><div class="upload-fill"></div><span class="upload-pct"></span></div>
            <div class="row comment-actions">
              <button type="button" class="btn ghost" id="img-btn" title="添加图片或文件（也可直接粘贴截图）">📎</button>
              <input type="file" id="img-input" accept="image/png,image/jpeg,image/gif,image/webp,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.md,.txt,.csv,.zip" multiple hidden>
              <button type="submit" class="btn primary">${showReply ? '答复并继续' : '发表评论'}</button>
              ${runCtl}
            </div>
            ${runMenu}
          </form>
        </div>
      </div>
    </div>
  `;

  // 恢复草稿与焦点（渲染前抢救的）
  for (const [id, v] of Object.entries(drafts)) {
    const el = document.getElementById(id);
    if (el) el.value = v;
  }
  // 回填滚动位置（渲染前抢救的）；评论流贴底则跟进新底部
  for (const [css, top] of Object.entries(scrollTops)) {
    const el = $('#drawer').querySelector(css);
    if (el) el.scrollTop = top;
  }
  if (stickBottom) {
    const el = $('#drawer').querySelector('.d-comments-scroll');
    if (el) el.scrollTop = el.scrollHeight;
  }
  if (focusedId) {
    const el = document.getElementById(focusedId);
    if (el) {
      // preventScroll：focus 默认会把焦点元素滚动进可视区（比如底部的评论框/答复框），
      // 会把刚回填的滚动位置又冲掉——这就是修复后仍「乱跳」的来源
      el.focus({ preventScroll: true });
      if (sel && el.setSelectionRange) {
        try { el.setSelectionRange(sel[0], sel[1]); } catch { /* number 等类型不支持，忽略 */ }
      }
    }
  }

  $('#drawer .close').onclick = closeDrawer;
  // 🔊 语音播报：朗读最新一轮 Agent 回答（再次点击中断）
  $('#tts-btn')?.addEventListener('click', () => toggleSpeak(latestRound));
  // 历史评论折叠条：展开/收起（状态存 state.historyOpen，重渲时保持）
  $('#hist-toggle')?.addEventListener('click', () => {
    state.historyOpen = !state.historyOpen;
    $('#hist-list').classList.toggle('hidden', !state.historyOpen);
    $('#hist-toggle').textContent = state.historyOpen ? '▾ 收起更早评论' : `▸ 查看更早评论 · ${history.length} 条`;
  });
  // 评论附图：页面内灯箱查看（不开新页）
  $('#drawer').querySelectorAll('.comment-img').forEach((img) => {
    img.onclick = () => openLightbox(img.src);
  });
  // 标签编辑：× 删除；输入框按 Enter 或逗号加入（即时去重/超限提示；本地 DOM 态，「保存修改」才提交）
  const drawerTagList = () => [...$('#d-tags').querySelectorAll('.d-tag')].map((el) => el.dataset.tag);
  const addDrawerTag = (raw) => {
    const name = raw.trim();
    if (!name) return;
    const cur = drawerTagList();
    if (cur.includes(name)) { toast(`标签「${name}」已存在`, 'error'); return; }
    if (name.length > 20) { toast('单个标签最多 20 字符', 'error'); return; }
    if (cur.length >= 8) { toast('标签最多 8 个', 'error'); return; }
    const chip = document.createElement('span');
    chip.className = 'd-tag';
    chip.dataset.tag = name;
    chip.innerHTML = `#${esc(name)}<button type="button" class="d-tag-x" title="删除标签">×</button>`;
    chip.querySelector('.d-tag-x').onclick = () => chip.remove();
    $('#d-tags').insertBefore(chip, $('#d-tag-input'));
  };
  $('#d-tags').querySelectorAll('.d-tag-x').forEach((btn) => {
    btn.onclick = () => btn.closest('.d-tag').remove();
  });
  const tagInput = $('#d-tag-input');
  tagInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addDrawerTag(tagInput.value.replace(/,$/, ''));
      tagInput.value = '';
    }
  });
  tagInput.addEventListener('input', () => {
    if (/[,，]/.test(tagInput.value)) {
      tagInput.value.split(/[,，]/).forEach((x) => addDrawerTag(x));
      tagInput.value = '';
    }
  });
  $('#d-save').onclick = () => withLoading($('#d-save'), async () => {
    try {
      // 输入框里未回车的内容也算一个待加标签，保存时一并收进
      addDrawerTag(tagInput.value);
      tagInput.value = '';
      const updated = await api(`/api/tasks/${t.id}`, {
        method: 'PATCH',
        body: {
          version: t.version,
          title: $('#d-title').value.trim(),
          description: $('#d-desc').value,
          priority: $('#d-priority').value,
          tags: drawerTagList(),
          by: 'user',
        },
      });
      state.openTask = { ...state.openTask, ...updated };
      toast('已保存');
      scheduleReload();
    } catch (err) {
      toast(err.message, 'error');
      await refreshDrawer();
    }
  });
  $('#drawer').querySelectorAll('[data-move]').forEach((btn) => {
    btn.onclick = () => withLoading(btn, async () => {
      try {
        await api(`/api/tasks/${t.id}`, {
          method: 'PATCH',
          body: { version: state.openTask.version, status: btn.dataset.move, by: 'user' },
        });
        // 取消后任务从看板隐藏（默认不显示已取消列），留着抽屉就是对着一个看板上看不到的任务
        if (btn.dataset.move === 'canceled') closeDrawer();
        scheduleReload();
      } catch (err) {
        toast(err.message, 'error');
        scheduleReload();
      }
    });
  });
  $('#drawer').querySelectorAll('[data-accept]').forEach((btn) => {
    btn.onclick = () => withLoading(btn, async () => {
      const archiveAfter = btn.dataset.accept === 'archive';
      try {
        await api(`/api/tasks/${t.id}`, {
          method: 'PATCH',
          body: { version: state.openTask.version, status: 'done', by: 'user' },
        });
        if (archiveAfter) {
          try {
            await api(`/api/tasks/${t.id}/archive`, { method: 'POST' });
            toast('已验收并归档 📦');
          } catch (err) {
            toast(`已验收，但归档失败：${err.message}`, 'error');
            closeDrawer();
            scheduleReload();
            return;
          }
        } else {
          toast('已验收 ✓');
        }
        closeDrawer(); // 验收 = 任务完结，关掉明细页回看板
        scheduleReload();
      } catch (err) {
        toast(err.message, 'error');
        scheduleReload();
      }
    });
  });
  $('#d-archive')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    confirmDlg(`归档任务 #${t.id}？归档后只读，可从归档库恢复到「已完成」。`, { okText: '仅归档' }).then((ok) => {
      if (!ok) return;
      withLoading(btn, async () => {
        try {
          await api(`/api/tasks/${t.id}/archive`, { method: 'POST' });
          toast('任务已归档 📦');
          closeDrawer();
        } catch (err) {
          toast(err.message, 'error');
        }
        scheduleReload();
      });
    });
  });
  $('#d-memory')?.addEventListener('click', () => openMemoryReview(t.id));
  // 抽屉内执行/停止：复用卡片的执行面板与停止接口
  $('#d-exec')?.addEventListener('click', () => openRunSheet(t.id));
  // 融合草案：确认合并（源任务全部取消，不可恢复）/ 放弃合并（草案取消，源任务不动）
  $('#d-merge-confirm')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    confirmDlg('确认合并生效？源任务将全部置为「已取消」，此操作不可恢复', { okText: '确认合并', danger: true }).then((ok) => {
      if (!ok) return;
      withLoading(btn, async () => {
        try {
          await api(`/api/tasks/${t.id}/merge-confirm`, { method: 'POST' });
          toast('合并已生效，源任务已取消');
          scheduleReload();
          closeDrawer();
        } catch (err) {
          toast(err.message, 'error');
          scheduleReload();
          refreshDrawer();
        }
      });
    });
  });
  $('#d-merge-cancel')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    confirmDlg('放弃这次合并？草案任务将取消，源任务不受影响', { okText: '放弃合并' }).then((ok) => {
      if (!ok) return;
      withLoading(btn, async () => {
        try {
          await api(`/api/tasks/${t.id}/merge-cancel`, { method: 'POST' });
          toast('已放弃合并，源任务保持原状');
          scheduleReload();
          closeDrawer();
        } catch (err) {
          toast(err.message, 'error');
          scheduleReload();
          refreshDrawer();
        }
      });
    });
  });
  $('#d-del')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    confirmDlg(`把任务 #${t.id} 移入回收站？之后可在回收站恢复。`, { okText: '移入回收站', danger: true }).then((ok) => {
      if (!ok) return;
      withLoading(btn, async () => {
        try {
          await api(`/api/tasks/${t.id}`, { method: 'DELETE' });
          toast('任务已移入回收站');
          closeDrawer();
        } catch (err) {
          toast(err.message, 'error');
        }
        scheduleReload();
      });
    });
  });
  $('#d-stop')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    confirmDlg('停止正在执行的 Agent？', { okText: '停止', danger: true }).then((ok) => {
      if (!ok) return;
      withLoading(btn, async () => {
        try {
          await api(`/api/tasks/${t.id}/run`, { method: 'DELETE' });
          toast('已发送停止信号');
        } catch (err) {
          toast(err.message, 'error');
        }
        scheduleReload();
      });
    });
  });
  // 快捷执行/问答：有 exec_opts 记忆时不弹选择面板，直接用上次的 agent + 模型/思考/权限拉起
  const quickRun = (btn, mode) => {
    let eo = null;
    try { eo = JSON.parse(t.exec_opts || 'null'); } catch { /* 坏值忽略 */ }
    eo = sanitizeExecOpts(eo);
    if (!eo?.agent) { openRunSheet(t.id); return; } // 兜底：记忆坏了走选择面板
    withLoading(btn, async () => {
      const body = { agent: eo.agent, mode };
      if (eo.model) body.model = eo.model;
      if (eo.effort) body.effort = eo.effort;
      if (eo.permission) body.permission = eo.permission;
      try {
        // 评论框里有未发送的内容先落库（保证 agent 启动即可读到、且不被关抽屉丢掉）
        const flushed = await flushDrawerComment(t.id);
        await api(`/api/tasks/${t.id}/execute`, { method: 'POST', body });
        // 与选择面板发起一致：启动成功后关掉明细页，回到看板看运行卡片
        if (state.openTask?.id === t.id) closeDrawer();
        toast(`${flushed ? '已提交评论，' : ''}已启动 ${eo.agent} ${mode === 'qa' ? '问答' : '执行'}任务 #${t.id}`);
      } catch (err) {
        toast(err.message, 'error');
      }
      scheduleReload();
    });
  };
  $('#d-quick-exec')?.addEventListener('click', (e) => quickRun(e.currentTarget, 'execute'));
  $('#d-quick-qa')?.addEventListener('click', (e) => quickRun(e.currentTarget, 'qa'));
  // split button 的 ▾：展开/收起「问答 / 更换」菜单；点菜单项或页面其它处收起
  $('#d-run-menu-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#d-run-menu');
    menu.classList.toggle('hidden');
    if (!menu.classList.contains('hidden')) {
      setTimeout(() => document.addEventListener('click', () => menu.classList.add('hidden'), { once: true }), 0);
    }
  });
  $('#d-run-menu')?.addEventListener('click', () => $('#d-run-menu').classList.add('hidden'));
  // 评论附件：textarea 直接粘贴截图（粘贴只收图片），或点 📎 选择图片/文件
  $('#d-comment').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.items || [])]
      .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
      .map((it) => it.getAsFile());
    if (files.length) { e.preventDefault(); addPendingFiles(files); }
  });
  $('#img-btn').onclick = () => $('#img-input').click();
  $('#img-input').onchange = (e) => { addPendingFiles([...e.target.files]); e.target.value = ''; };
  renderPendingStrip(); // 抽屉重渲染后恢复未发送的附件
  $('#comment-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]');
    withLoading(btn, async () => {
      const body = $('#d-comment').value.trim();
      if (!body && pendingFiles.length === 0) return;
      await whenReadsDone();
      if (pendingFiles.some((p) => p.reading)) { toast('附件读取超时，请重试', 'error'); return; }
      const bar = $('#upload-bar');
      const showProgress = (pct) => {
        if (!bar) return;
        bar.classList.remove('hidden');
        bar.querySelector('.upload-fill').style.width = `${Math.round(pct * 100)}%`;
        bar.querySelector('.upload-pct').textContent = `上传中 ${Math.round(pct * 100)}%`;
      };
      try {
        // XHR 带真实上传进度（附件大请求体时不再「卡住」无反馈）；失败不丢草稿与待发送附件
        await apiUpload(`/api/tasks/${t.id}/comments`, { author: 'user', body, images: pendingFiles }, showProgress);
        pendingFiles = [];
        // 清空已发送的文本：否则 300ms 后的重渲（scheduleReload/SSE）会把它当未发送草稿
        // 抢救恢复回输入框，看起来像没保存成功，还会被重复提交。
        // 请求期间用户又打了字（值变了）则不动，保留新输入
        const cmt = $('#d-comment');
        if (cmt && cmt.value.trim() === body) cmt.value = '';
        // 答复模式（有未答复的 [提问]）：评论提交后自动续跑——阻塞中的提问续跑执行，待规划/待办续跑问答。
        // 融合草案（merged_from 非空）一律用 merge 模式续跑：走 execute 会触发隐式确认把源任务取消，
        // 答复融合提问不等于确认合并
        if (showReply && body) {
          const mode = state.openTask.merged_from ? 'merge'
            : ['backlog', 'todo'].includes(state.openTask.status) ? 'qa' : 'execute';
          const threadAgent = (state.openTask.thread_id || '').split(':')[0];
          const agent = state.settings.agents.includes(threadAgent) ? threadAgent : state.settings.agents[0];
          await api(`/api/tasks/${t.id}/execute`, { method: 'POST', body: { agent, mode } });
          toast(`已提交答复，${agent} 继续中`);
        }
        scheduleReload();
      } catch (err) {
        toast(err.message, 'error');
        scheduleReload();
      } finally {
        if (bar) {
          bar.classList.add('hidden');
          bar.querySelector('.upload-fill').style.width = '0';
          bar.querySelector('.upload-pct').textContent = '';
        }
      }
    });
  };
}

// ---------- 项目表单（新建/编辑，路径行动态增删） ----------
function pathRow(value = '') {
  const row = document.createElement('div');
  row.className = 'path-row';
  row.innerHTML = `<input value="${esc(value)}" placeholder="/Users/you/repo" maxlength="500"><button type="button" class="btn ghost del" title="删除该路径">×</button>`;
  row.querySelector('.del').onclick = () => row.remove();
  return row;
}

function openProjectForm(project = null) {
  $('#pf-title').textContent = project ? `编辑项目 #${project.id}` : '新建项目';
  $('#pf-id').value = project?.id ?? '';
  $('#pf-name').value = project?.name ?? '';
  $('#pf-maindir').value = project?.main_dir ?? '';
  const box = $('#pf-paths');
  box.innerHTML = '';
  const paths = project?.paths?.length ? project.paths : [''];
  paths.forEach((p) => box.appendChild(pathRow(p)));
  $('#project-backdrop').classList.remove('hidden');
  setTimeout(() => $('#pf-name').focus(), 50);
}

function closeProjectForm() {
  $('#project-backdrop').classList.add('hidden');
}

// ---------- 设置页 ----------
function syncAgentToggles() {
  document.querySelectorAll('[data-agent-toggle]').forEach((cb) => {
    cb.checked = state.settings.agents.includes(cb.dataset.agentToggle);
  });
}

// 执行提示词模板：覆盖值优先，否则展示内置默认；只在打开设置页时填充，避免 SSE 覆盖编辑中内容
async function renderPromptSettings() {
  if (!state.promptDefaults) {
    try { state.promptDefaults = await api('/api/prompt-defaults'); } catch { return; }
  }
  $('#prompt-new').value = state.settings.prompt_new || state.promptDefaults.new;
  $('#prompt-resume').value = state.settings.prompt_resume || state.promptDefaults.resume;
  $('#prompt-qa').value = state.settings.prompt_qa || state.promptDefaults.qa;
  $('#prompt-merge').value = state.settings.prompt_merge || state.promptDefaults.merge;
  $('#auto-claim-prompt').value = state.promptDefaults.auto_claim || '';
}

function openSettings() {
  renderSettingsProjects();
  syncAgentToggles();
  renderPromptSettings();
  $('#notify-webhook').value = state.settings.notify_webhook || '';
  $('#genispace-key').value = state.settings.genispace_key || '';
  $('#board').classList.add('hidden');
  $('#settings-page').classList.remove('hidden');
}

function closeSettings() {
  $('#settings-page').classList.add('hidden');
  $('#board').classList.remove('hidden');
}

function renderSettingsProjects() {
  const box = $('#settings-projects');
  if (!box) return;
  box.innerHTML = state.projects.map((p) => `
    <div class="sp-row">
      <div class="sp-info">
        <div class="sp-name">${esc(p.name)}</div>
        <div class="sp-paths">主目录：${esc(p.main_dir || `~/${p.name}（默认）`)}</div>
        <div class="sp-paths" title="${esc((p.paths || []).join('\n'))}">查找范围：${p.paths?.length ? esc(p.paths.join('，')) : '未配置'}</div>
      </div>
      <button class="btn ghost" data-edit-project="${p.id}">编辑</button>
      <button class="btn ghost danger" data-del-project="${p.id}" title="删除项目（仅限没有任何任务，含回收站）">删除</button>
    </div>`).join('') || '<div style="color:var(--text-dim)">暂无项目</div>';
}

// ---------- 立即执行 / 问答 ----------
let runTaskId = null;
let runMode = 'execute'; // execute=实现任务；qa=问答（只讨论不实现）
let runAgent = null; // 弹框里当前选中的执行工具（先选工具，再出对应可用的模型/思考/权限选项）
const QA_STATUSES = ['backlog', 'todo', 'blocked']; // 问答只允许这三个状态发起

// 思考/权限档位的显示名（值来自 GET /api/agent-options；reasonix 模式名直接用原名）
const EFFORT_LABELS = { low: '低', medium: '中', high: '高', xhigh: '极高' };
const PERMISSION_LABELS = {
  'read-only': '只读',
  'workspace-write': '工作区可写',
  'danger-full-access': '完全开放',
  'approve-for-me': '自动评审（工作区可写）',
  yolo: 'YOLO（跳过审批，无沙箱）',
  bypassPermissions: 'bypassPermissions（YOLO）',
};
// agent-options 接口不可用（如旧版服务进程）时的回退档位——server/runner.mjs 的 AGENT_OPTIONS 副本，改动时两处同步
const AGENT_OPTIONS_FALLBACK = {
  codex: { efforts: ['low', 'medium', 'high', 'xhigh'], permissions: ['workspace-write', 'danger-full-access', 'approve-for-me', 'yolo'], models: [], defaultModel: null },
  kimi: { efforts: [], permissions: [], models: [], defaultModel: null },
  reasonix: { efforts: ['low', 'medium', 'high'], permissions: ['manual', 'ask', 'auto', 'acceptEdits', 'dontAsk', 'plan', 'bypassPermissions', 'yolo'], models: [], defaultModel: null },
  dsh: { efforts: [], permissions: ['read-only', 'workspace-write', 'danger-full-access', 'yolo'], models: [], defaultModel: null },
};

function fillSelect(sel, values, labels, defaultText) {
  const prev = sel.value;
  sel.innerHTML = `<option value="">${esc(defaultText)}</option>`
    + values.map((v) => `<option value="${esc(v)}">${esc(labels[v] || v)}</option>`).join('');
  sel.value = values.includes(prev) ? prev : ''; // 之前的值在新清单里就保留，否则回默认
}

// 清洗按任务记忆的 exec_opts（tasks.exec_opts）：权限/思考档后续可能下线（如 codex read-only，只读沙箱
// 无法写回看板、执行注定失败），旧记忆里的失效档位直接丢弃，回后端默认，而不是带着去发起再被 400 拒绝
function sanitizeExecOpts(eo) {
  if (!eo?.agent) return null;
  const opts = state.agentOptions?.[eo.agent] || AGENT_OPTIONS_FALLBACK[eo.agent];
  if (opts) {
    if (eo.permission && !opts.permissions.includes(eo.permission)) delete eo.permission;
    if (eo.effort && opts.efforts.length && !opts.efforts.includes(eo.effort)) delete eo.effort;
  }
  return eo;
}

// 选中执行工具：按钮高亮 + 按该工具的清单联动重建模型/思考/权限选项（kimi 思考/权限不生效则整行隐藏）
function selectRunAgent(agent) {
  runAgent = agent;
  document.querySelectorAll('.run-agent').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.agent === agent);
  });
  const opts = state.agentOptions?.[agent] || AGENT_OPTIONS_FALLBACK[agent];
  const modelSel = $('#run-model');
  // dsh 的模型在 dsh 自己的设置里配（headless 无 model 参数），看板侧隐藏模型行
  $('#run-model-row').classList.toggle('hidden', agent === 'dsh');
  const prevModel = modelSel.value;
  modelSel.innerHTML = `<option value="">默认（${esc(opts.defaultModel || '读 CLI 配置')}）</option>`
    + (opts.models || []).map((mo) => `<option value="${esc(mo.id)}">${esc(mo.label || mo.id)}</option>`).join('');
  modelSel.value = (opts.models || []).some((mo) => mo.id === prevModel) ? prevModel : '';
  $('#run-effort-row').classList.toggle('hidden', opts.efforts.length === 0);
  fillSelect($('#run-effort'), opts.efforts, EFFORT_LABELS, '默认');
  $('#run-permission-row').classList.toggle('hidden', opts.permissions.length === 0);
  fillSelect($('#run-permission'), opts.permissions, PERMISSION_LABELS,
    agent === 'reasonix' ? '默认（ask）' : '默认（工作区可写）');
  syncRunGo();
}

function syncRunGo() {
  const label = runAgent ? runAgent[0].toUpperCase() + runAgent.slice(1) : '';
  $('#run-go').textContent = runMode === 'qa' ? `💬 用 ${label} 开始问答` : `▶ 用 ${label} 开始执行`;
  $('#run-go').disabled = !runAgent;
}

function openRunSheet(taskId) {
  runTaskId = taskId;
  runMode = 'execute';
  const t = state.tasks.find((x) => x.id === taskId);
  $('#run-task-title').textContent = t ? `#${t.id} ${t.title}` : `#${taskId}`;
  // 状态不允许问答时藏起问答页签
  document.querySelector('[data-rmode="qa"]').classList.toggle('hidden', !(t && QA_STATUSES.includes(t.status)));
  // 只显示设置页启用的 Agent 按钮
  document.querySelectorAll('.run-agent').forEach((btn) => {
    btn.classList.toggle('hidden', !state.settings.agents.includes(btn.dataset.agent));
  });
  // 回填该任务上一次执行的选择（按任务记忆，tasks.exec_opts）；没执行过则用第一个启用的 Agent + 全默认
  let last = null;
  try { last = JSON.parse(t?.exec_opts || 'null'); } catch { /* 坏值忽略 */ }
  const agent = last?.agent && state.settings.agents.includes(last.agent) ? last.agent : state.settings.agents[0];
  selectRunAgent(agent);
  if (last?.model) {
    const sel = $('#run-model');
    // 上次用的模型不在当前清单里（自定义过/配置变了）：补一个选项让它能显示并回填
    if (![...sel.options].some((o) => o.value === last.model)) {
      sel.insertAdjacentHTML('beforeend', `<option value="${esc(last.model)}">${esc(last.model)}（上次使用）</option>`);
    }
    sel.value = last.model;
  }
  if (last?.effort) $('#run-effort').value = last.effort; // 不在当前工具档位里的会回默认
  if (last?.permission) $('#run-permission').value = last.permission;
  syncRunMode();
  $('#run-backdrop').classList.remove('hidden');
}

function syncRunMode() {
  const t = state.tasks.find((x) => x.id === runTaskId);
  document.querySelectorAll('[data-rmode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.rmode === runMode);
  });
  $('#run-backdrop h2').textContent = runMode === 'qa' ? '问答（只讨论不实现）' : '立即执行';
  syncRunGo();
  const hint = $('#run-hint');
  if (runMode === 'qa') {
    hint.textContent = '通过评论来回问答，澄清需求 / 规则 / 验收标准；结论由 Agent 写回任务描述，状态不动';
    hint.classList.remove('hidden');
  } else if (t && !(t.description || '').includes('验收标准')) {
    hint.textContent = '💡 描述中没有「验收标准」，开发类任务建议先切到「问答」明确（Agent 发现缺失也会进阻塞来问你）';
    hint.classList.remove('hidden');
  } else {
    hint.classList.add('hidden');
  }
}

function closeRunSheet() {
  $('#run-backdrop').classList.add('hidden');
}

// ---------- 公网分享（cloudflared 隧道） ----------
let shareTimer = null;

async function refreshShare() {
  let s;
  try { s = await api('/api/tunnel'); } catch (err) { return toast(err.message, 'error'); }
  const statusText = {
    stopped: '未开启',
    starting: '隧道启动中…',
    running: '🟢 运行中',
    error: `启动失败：${s.error || '未知错误'}`,
  }[s.state] || s.state;
  $('#share-status').textContent = `状态：${statusText}`
    + (!s.live && s.url && s.state !== 'starting' ? '（下方是上次使用的域名，已失效）' : '');
  $('#share-url').textContent = s.url || '（尚未生成）';
  $('#share-lan').textContent = s.lanUrl || '（未获取到局域网地址）';
  $('#share-token').textContent = s.token || '（未设置）';
  const active = s.state === 'running' || s.state === 'starting';
  $('#share-start').classList.toggle('hidden', active);
  $('#share-stop').classList.toggle('hidden', !active);
  $('#share-regen').classList.toggle('hidden', s.state !== 'running');
  const copyBtn = $('#share-copy');
  // 只用活着的公网域名拼链接；隧道停止/重启中 s.url 是已失效的旧域名，落到局域网地址
  const linkUrl = (s.live ? s.url : null) || s.lanUrl || null;
  copyBtn.dataset.link = linkUrl ? (s.token ? `${linkUrl}/#token=${encodeURIComponent(s.token)}` : linkUrl) : '';
  copyBtn.disabled = !linkUrl;
  clearInterval(shareTimer);
  shareTimer = s.state === 'starting' ? setInterval(refreshShare, 1000) : null;
}

function openShare() {
  $('#share-backdrop').classList.remove('hidden');
  refreshShare();
}

function closeShare() {
  $('#share-backdrop').classList.add('hidden');
  clearInterval(shareTimer);
  shareTimer = null;
}

// ---------- 额度胶囊（DeepSeek / Kimi，顶栏常驻；Codex 不再展示） ----------
const QUOTA_POLL_MS = 30 * 60 * 1000;

function qpCard(name, inner) {
  return `<div class="qp-card"><div class="qp-name">${name}</div>${inner}</div>`;
}

// 用量百分比分级：≥80% 琥珀警示、≥95% 红色告急
function quotaPctClass(pct) {
  return pct >= 95 ? 'bad' : pct >= 80 ? 'warn' : '';
}

// genispace 算力余额的大数格式化：96804 → 9.7万
function fmtQuotaTokens(n) {
  if (n == null || !Number.isFinite(n)) return null;
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

function quotaPillSeg(pct) {
  if (pct == null) return '<span class="qp-bad">--</span>';
  const cls = quotaPctClass(pct);
  return `<span${cls ? ` class="qp-${cls}"` : ''}>${Math.round(pct)}%</span>`;
}

// Kimi 额度：复刻官方「用量进度」布局（Code 用量百分比进度条 + 重置时间）
function usageRow(label, used, limit, resetISO) {
  const pct = limit > 0 ? (used / limit) * 100 : 0;
  // 接口给的是 UTC，按本机时区渲染（否则比北京时间少 8 小时）
  const at = fmtDateTime(resetISO);
  const reset = at ? `${at} 后重置` : '';
  const cls = quotaPctClass(pct);
  return `
    <div class="usage-row">
      <div class="usage-label"><span>${label} <b>${pct.toFixed(2)}%</b></span><span class="usage-reset">${esc(reset)}</span></div>
      <div class="usage-bar"><i${cls ? ` class="${cls}"` : ''} style="width:${Math.min(100, pct).toFixed(2)}%"></i></div>
    </div>`;
}

function renderQuota(data) {
  const d = data.deepseek || {};
  const k = data.kimi || {};
  const g = data.genispace || {};
  // 胶囊：💰 ¥余额 · 5H xx% · 7D yy% · ⚡算力余额（移动端 CSS 压缩为 💰 44.59 · 46% · 33% · 9.7万）
  const parts = ['<span>💰</span>'];
  parts.push(d.ok ? `<span><span class="qp-yen">¥</span>${esc(d.balance)}</span>` : '<span class="qp-bad">--</span>');
  const wPct = k.ok && k.window && k.window.limit > 0 ? (k.window.used / k.window.limit) * 100 : null;
  const dPct = k.ok && k.weekly && k.weekly.limit > 0 ? (k.weekly.used / k.weekly.limit) * 100 : null;
  parts.push('<span class="qp-sep">·</span>', '<span class="qp-label">5H</span>' + quotaPillSeg(wPct));
  parts.push('<span class="qp-sep">·</span>', '<span class="qp-label">7D</span>' + quotaPillSeg(dPct));
  const gTokens = g.ok ? fmtQuotaTokens(g.tokens) : null;
  parts.push('<span class="qp-sep">·</span>', gTokens != null
    ? `<span>⚡${esc(gTokens)}</span>`
    : '<span class="qp-bad">--</span>');
  $('#quota-pill').innerHTML = parts.join('');
  // 浮层明细
  const cards = [];
  cards.push(d.ok
    ? qpCard('DeepSeek · Reasonix', `<div class="qp-main">¥ ${esc(d.balance)}</div><div class="qp-sub">钱包余额</div>`)
    : qpCard('DeepSeek · Reasonix', `<div class="qp-err">${esc(d.error || '不可用')}</div>`));
  if (k.ok) {
    const rows = [];
    if (k.window) rows.push(usageRow(`${k.window.minutes / 60} 小时用量`, k.window.used, k.window.limit, k.window.reset_time));
    if (k.weekly) rows.push(usageRow('7 天用量', k.weekly.used, k.weekly.limit, k.weekly.reset_time));
    if (k.extra_balance != null) rows.push(`<div class="qp-sub">Extra Usage：¥ ${esc(k.extra_balance)}</div>`);
    cards.push(qpCard(`Kimi${k.plan ? ` · ${esc(k.plan.replace('LEVEL_', ''))}` : ''}`, rows.join('') || '<div class="qp-sub">无数据</div>'));
  } else {
    cards.push(qpCard('Kimi', `<div class="qp-err">${esc(k.error || '不可用')}</div>`));
  }
  if (g.ok) {
    const rows = [];
    if (g.tokens != null) rows.push(`<div class="qp-main">⚡ ${esc(fmtQuotaTokens(g.tokens))}</div><div class="qp-sub">算力余额 · ${esc(g.tokens.toLocaleString())} tokens</div>`);
    if (g.tokens_used != null) rows.push(`<div class="qp-sub">累计用量 ${esc(g.tokens_used.toLocaleString())} tokens</div>`);
    if (g.usage_total != null) rows.push(`<div class="qp-sub">累计用量 ${esc(g.usage_total)}</div>`);
    cards.push(qpCard('Genispace · Codex', rows.join('') || '<div class="qp-sub">无数据</div>'));
  } else {
    cards.push(qpCard('Genispace · Codex', `<div class="qp-err">${esc(g.error || '不可用')}</div>`));
  }
  const updated = fmtClock(data.fetched_at);
  $('#quota-pop').innerHTML = cards.join('') +
    `<div class="qp-foot"><span class="qp-time">${updated ? `${updated} 更新 · ` : ''}每 30 分钟自动刷新</span>` +
    '<button class="btn" id="quota-refresh" type="button" title="强制刷新额度">↻ 刷新</button></div>';
  $('#quota-refresh').onclick = (e) => withLoading(e.currentTarget, () => loadQuota(true));
}

async function loadQuota(refresh = false) {
  try {
    renderQuota(await api(`/api/quota${refresh ? '?refresh=1' : ''}`));
  } catch (err) {
    // 胶囊保留上一次成功数据，错误只在浮层里提示
    $('#quota-pop').innerHTML = `<div class="qp-hint">${esc(err.message)}</div>`;
  }
}

function setQuotaPop(open) {
  $('#quota-pop').classList.toggle('hidden', !open);
  $('#quota-pill').setAttribute('aria-expanded', String(open));
}

// ---------- 新建任务弹窗 ----------
function openTaskForm(status = 'todo') {
  $('#tf-status').value = status;
  $('#task-form-title').textContent = `新建任务 → ${STATUS_LABEL[status] || status}`;
  const sel = $('#tf-project');
  sel.innerHTML = state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  // 当前筛选恰好是单项目则默认该项目，否则默认第一个
  sel.value = String(state.projectIds.length === 1 ? state.projectIds[0] : state.projects[0]?.id ?? '');
  $('#tf-title-input').value = '';
  $('#tf-desc').value = '';
  $('#modal-backdrop').classList.remove('hidden');
  setTimeout(() => $('#tf-title-input').focus(), 50);
}

function closeTaskForm() {
  $('#modal-backdrop').classList.add('hidden');
}

// ---------- 主题 ----------
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('taskboard_theme', theme);
  $('#theme-btn').textContent = theme === 'light' ? '🌙 切换为暗色' : '☀️ 切换为亮色';
  document.querySelector('meta[name="theme-color"]')
    .setAttribute('content', theme === 'light' ? '#c89866' : '#4a3524');
}

// ---------- SSE ----------
// 服务器每 15s 发一次 {"type":"ping"} 心跳。SSE 连接可能静默僵死——不触发错误、
// 事件却再也收不到（手机端/隧道空闲超时尤其常见），因此靠前端的 lastEvent 活性判断 +
// 看门狗主动重连。超过 SSE_STALE_MS 无任何事件（含心跳）即视为僵死。
// 注意：cloudflared 快速隧道会把 GET 的 SSE 响应整体缓冲到连接关闭才下发（cloudflared#1449，
// 表现为手机端「连接总是断开」），POST 的流式响应不受影响——所以这里不用 EventSource
//（只能 GET），改用 fetch(POST) + ReadableStream 手动解析事件流；服务端 /api/events 不校验方法。
let sseAbort = null;
let sseLastEventAt = 0;
let sseSettingsTimer = null;
const SSE_STALE_MS = 45_000;

function handleSseFrame(frame) {
  let type = null;
  for (const line of frame.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try { type = JSON.parse(line.slice(5).trim())?.type || 'change'; } catch { type = 'change'; /* 解析失败按变更处理 */ }
  }
  if (type === null) return; // retry: 等非数据帧
  sseLastEventAt = Date.now();
  if (type === 'ping') return; // 心跳只刷新活性时间，不触发重载
  // 任务/评论/项目变更：走统一去抖重载（与本地操作后的显式刷新合并，防同一次变更重渲两遍）
  scheduleReload();
  clearTimeout(sseSettingsTimer);
  sseSettingsTimer = setTimeout(() => loadSettings().catch(() => { /* 设置拉取失败沿用本地状态 */ }), 300);
}

async function connectEvents() {
  if (sseAbort) { sseAbort.abort(); sseAbort = null; } // 幂等：重复调用先断掉旧连接
  const ac = new AbortController();
  sseAbort = ac;
  const headers = {};
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch('/api/events', { method: 'POST', headers, signal: ac.signal });
    if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
  } catch {
    if (sseAbort === ac) sseAbort = null;
    if (!ac.signal.aborted) setTimeout(connectEvents, 3000);
    return;
  }
  sseLastEventAt = Date.now();
  // 重连成功（非首次连接）：断连期间服务器广播的 change 事件不会重放，补一次全量重载。
  // 手机端锁屏/切后台会挂起连接，期间的「执行完成 → 待验收」等变更全靠重连这次补拉
  if (connectEvents.connected) scheduleReload();
  connectEvents.connected = true;
  // 手动解析 SSE 帧：按空行分帧，帧内取 data: 行
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('events stream closed');
      sseLastEventAt = Date.now();
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        handleSseFrame(frame);
      }
    }
  } catch {
    if (sseAbort === ac) sseAbort = null;
    if (!ac.signal.aborted) setTimeout(connectEvents, 3000);
  }
}

// 心跳看门狗：前台状态下每 10s 检查一次，连接僵死立即重连（不等 TCP 超时，可能是分钟级）
setInterval(() => {
  if (document.hidden || !sseAbort) return;
  if (Date.now() - sseLastEventAt > SSE_STALE_MS) connectEvents();
}, 10_000);

// 页面从后台/锁屏回到前台：补拉一次 + 连接可能已僵死，超期立即重连
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  scheduleReload();
  if (!sseAbort || Date.now() - sseLastEventAt > SSE_STALE_MS) connectEvents();
});

// ---------- 入口 ----------
function init() {
  bindMemoryReviewUi();
  $('#toggle-canceled').checked = state.showCanceled;
  $('#toggle-canceled').onchange = (e) => {
    state.showCanceled = e.target.checked;
    localStorage.setItem('taskboard_canceled', e.target.checked ? '1' : '0');
    renderBoard();
  };
  // Agent 启用开关：乐观更新 + 服务端持久化；至少保留一个
  document.querySelectorAll('[data-agent-toggle]').forEach((cb) => {
    cb.onchange = async () => {
      const agents = [...document.querySelectorAll('[data-agent-toggle]')]
        .filter((x) => x.checked)
        .map((x) => x.dataset.agentToggle);
      if (agents.length === 0) {
        cb.checked = true;
        toast('至少需要启用一个 Agent');
        return;
      }
      const prev = state.settings.agents;
      state.settings.agents = agents;
      try {
        state.settings = await api('/api/settings', { method: 'PATCH', body: { agents } });
      } catch (err) {
        state.settings.agents = prev;
        toast(err.message, 'error');
      }
      syncAgentToggles();
    };
  });
  // 项目多选筛选：点按钮开合面板；checkbox 变更委托处理（面板 innerHTML 会重建，事件绑在容器上）；
  // 点面板外任意处或按 Esc 收起
  $('#project-select-btn').onclick = (e) => {
    e.stopPropagation();
    setProjectPanel(!state.projectPanelOpen);
  };
  $('#project-select-panel').addEventListener('change', (e) => {
    const v = e.target.dataset?.pms;
    if (v != null) toggleProjectFilter(v);
  });
  document.addEventListener('click', (e) => {
    if (state.projectPanelOpen && !e.target.closest('#project-select')) setProjectPanel(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.projectPanelOpen) setProjectPanel(false);
  });
  $('#settings-btn').onclick = openSettings;
  // 交付文档：顶栏文档库、评论/任务文档卡共用一个阅读器；链接 hash 可跨设备打开同一版本
  $('#documents-btn').onclick = openDocumentsLibrary;
  $('#documents-close').onclick = closeDocumentsLibrary;
  $('#documents-search').addEventListener('input', renderDocumentsLibrary);
  $('#documents-project').addEventListener('change', renderDocumentsLibrary);
  document.querySelectorAll('[data-doc-versions]').forEach((btn) => {
    btn.onclick = () => {
      state.documentVersionFilter = btn.dataset.docVersions;
      document.querySelectorAll('[data-doc-versions]').forEach((b) => b.classList.toggle('active', b === btn));
      renderDocumentsLibrary();
    };
  });
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-open-document]');
    if (!btn) return;
    e.preventDefault();
    openDocument(Number(btn.dataset.openDocument), Number(btn.dataset.documentVersion) || undefined);
  });
  $('#document-close').onclick = closeDocument;
  $('#document-version').onchange = (e) => openDocument(state.openDocument.id, Number(e.target.value));
  $('#document-rendered').onclick = () => setDocumentReaderMode('rendered');
  $('#document-raw').onclick = () => setDocumentReaderMode('raw');
  $('#document-copy-link').onclick = () => {
    const doc = state.openDocument;
    if (!doc) return;
    const html = doc.kind === 'html';
    copyDocumentText(
      html ? documentPreviewUrl(doc.id, doc.selected_version.version) : location.href,
      html ? 'HTML 页面链接已复制' : '文档链接已复制',
    );
  };
  $('#document-copy-path').onclick = () => copyDocumentText(state.openDocument.source_path, '源文件路径已复制');
  $('#document-download').onclick = () => {
    const doc = state.openDocument;
    if (!doc) return;
    const html = doc.kind === 'html';
    const blob = new Blob([doc.content], { type: html ? 'text/html;charset=utf-8' : 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${doc.title.replace(/[\\/:*?"<>|]/g, '_')}.${html ? 'html' : 'md'}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(html ? 'HTML 页面已下载' : 'Markdown 文档已下载');
  };
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#document-backdrop').classList.contains('hidden')) closeDocument();
    else if (!$('#archive-detail-backdrop').classList.contains('hidden')) closeArchiveDetail();
    else if (!$('#archive-backdrop').classList.contains('hidden')) closeArchive();
    else if (!$('#documents-backdrop').classList.contains('hidden')) closeDocumentsLibrary();
    else if (!$('#trash-backdrop').classList.contains('hidden')) closeTrash();
  });
  window.addEventListener('hashchange', openDocumentFromHash);
  // 多选模式（合并融合）：顶栏 ☑ 开关；批量栏的合并/退出
  $('#select-btn').onclick = () => toggleSelectMode();
  $('#batch-exit').onclick = () => toggleSelectMode(false);
  $('#batch-merge').onclick = (e) => submitMerge(e.currentTarget);
  $('#batch-trash').onclick = (e) => submitTrash(e.currentTarget);
  $('#trash-btn').onclick = openTrash;
  $('#trash-close').onclick = closeTrash;
  $('#trash-search').addEventListener('input', renderTrash);
  $('#trash-project').addEventListener('change', renderTrash);
  $('#trash-status').addEventListener('change', renderTrash);
  $('#trash-select-all').onclick = () => {
    const rows = filteredTrash();
    const allSelected = rows.length > 0 && rows.every((t) => state.trashSelected.has(t.id));
    for (const t of rows) {
      if (allSelected) state.trashSelected.delete(t.id);
      else state.trashSelected.add(t.id);
    }
    renderTrash();
  };
  $('#trash-restore-selected').onclick = (e) => restoreTrash([...state.trashSelected], e.currentTarget);
  $('#trash-purge-selected').onclick = (e) => purgeTrash([...state.trashSelected], e.currentTarget);
  $('#trash-empty').onclick = (e) => purgeTrash([], e.currentTarget, { empty: true });
  $('#trash-list').addEventListener('change', (e) => {
    const checkbox = e.target.closest('[data-trash-select]');
    if (!checkbox) return;
    const id = Number(checkbox.dataset.trashSelect);
    if (checkbox.checked) state.trashSelected.add(id);
    else state.trashSelected.delete(id);
    renderTrash();
  });
  $('#trash-list').addEventListener('click', (e) => {
    const restore = e.target.closest('[data-trash-restore]');
    const purge = e.target.closest('[data-trash-purge]');
    if (restore) restoreTrash([Number(restore.dataset.trashRestore)], restore);
    if (purge) purgeTrash([Number(purge.dataset.trashPurge)], purge);
  });
  // 归档库：独立只读历史；恢复到已完成或移入回收站后才重新进入可写生命周期
  $('#archive-btn').onclick = openArchive;
  $('#archive-close').onclick = closeArchive;
  $('#archive-search').addEventListener('input', renderArchive);
  $('#archive-project').addEventListener('change', renderArchive);
  $('#archive-select-all').onclick = () => {
    const rows = filteredArchive();
    const allSelected = rows.length > 0 && rows.every((t) => state.archiveSelected.has(t.id));
    for (const t of rows) {
      if (allSelected) state.archiveSelected.delete(t.id);
      else state.archiveSelected.add(t.id);
    }
    renderArchive();
  };
  $('#archive-restore-selected').onclick = (e) => restoreArchive([...state.archiveSelected], e.currentTarget);
  $('#archive-trash-selected').onclick = (e) => trashArchived([...state.archiveSelected], e.currentTarget);
  $('#archive-list').addEventListener('change', (e) => {
    const checkbox = e.target.closest('[data-archive-select]');
    if (!checkbox) return;
    const id = Number(checkbox.dataset.archiveSelect);
    if (checkbox.checked) state.archiveSelected.add(id);
    else state.archiveSelected.delete(id);
    renderArchive();
  });
  $('#archive-list').addEventListener('click', (e) => {
    const open = e.target.closest('[data-archive-open]');
    const restore = e.target.closest('[data-archive-restore]');
    const trash = e.target.closest('[data-archive-trash]');
    if (open) openArchiveTask(Number(open.dataset.archiveOpen), open);
    if (restore) restoreArchive([Number(restore.dataset.archiveRestore)], restore);
    if (trash) trashArchived([Number(trash.dataset.archiveTrash)], trash);
  });
  $('#archive-detail-close').onclick = closeArchiveDetail;
  $('#archive-detail-restore').onclick = (e) => {
    const task = state.openArchiveTask;
    if (task) restoreArchive([task.id], e.currentTarget);
  };
  $('#archive-detail-trash').onclick = (e) => {
    const task = state.openArchiveTask;
    if (task) trashArchived([task.id], e.currentTarget);
  };
  $('#settings-close').onclick = closeSettings;
  // 额度胶囊：顶栏常驻，hover/点按展开明细浮层，启动自动拉取 + 每 30 分钟静默刷新
  const quotaWrap = $('#quota-pill-wrap');
  $('#quota-pill').onclick = (e) => {
    e.stopPropagation();
    setQuotaPop($('#quota-pop').classList.contains('hidden'));
  };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#quota-pill-wrap')) setQuotaPop(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setQuotaPop(false);
  });
  if (matchMedia('(hover: hover)').matches) {
    quotaWrap.addEventListener('mouseenter', () => setQuotaPop(true));
    quotaWrap.addEventListener('mouseleave', () => setQuotaPop(false));
  }
  loadQuota();
  setInterval(() => loadQuota(), QUOTA_POLL_MS);
  // 切回页面时对齐一次数据（移动端浏览器挂起 SSE 期间的变更兜底）
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) loadTasks().catch(() => { /* 忽略瞬时错误 */ });
  });
  // 公网分享对话框
  // 公网分享按钮只在本机访问（localhost/127/::1）时显示——隧道那端就是手机，不需要分享入口
  const isLocalAccess = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
  $('#share-btn').classList.toggle('hidden', !isLocalAccess);
  $('#share-btn').onclick = openShare;
  $('#share-close').onclick = closeShare;
  // 所有对话框：点击背板（其他区域）不自动关闭，只能点按钮或 Esc，防误触
  $('#share-start').onclick = (e) => withLoading(e.currentTarget, async () => {
    try { await api('/api/tunnel/start', { method: 'POST' }); } catch (err) { toast(err.message, 'error'); }
    refreshShare();
  });
  $('#share-regen').onclick = (e) => withLoading(e.currentTarget, async () => {
    try { await api('/api/tunnel/restart', { method: 'POST' }); } catch (err) { toast(err.message, 'error'); }
    setTimeout(refreshShare, 800); // 等旧进程退出、新进程进入 starting
  });
  $('#share-stop').onclick = (e) => withLoading(e.currentTarget, async () => {
    try { await api('/api/tunnel/stop', { method: 'POST' }); } catch (err) { toast(err.message, 'error'); }
    setTimeout(refreshShare, 500);
  });
  $('#share-copy').onclick = (e) => withLoading(e.currentTarget, async () => {
    const link = $('#share-copy').dataset.link;
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      const ta = $('#share-url');
      const range = document.createRange();
      range.selectNodeContents(ta);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('copy');
      sel.removeAllRanges();
    }
    toast('完整链接已复制');
  });
  // 提示词模板：与默认相同或留空 = 清除覆盖（服务端回退内置模板）
  const tplOrNull = (id, def) => {
    const v = $(id).value;
    return !v.trim() || v === def ? null : v;
  };
  $('#auto-claim-copy').onclick = (e) => withLoading(e.currentTarget, async () => {
    const text = $('#auto-claim-prompt').value;
    if (!text) return toast('提示词加载中，请稍候');
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 非安全上下文降级：选中原样复制
      $('#auto-claim-prompt').select();
      document.execCommand('copy');
    }
    toast('已复制，去贴给常驻 Agent 会话');
  });
  $('#prompt-save').onclick = (e) => withLoading(e.currentTarget, async () => {
    if (!state.promptDefaults) return toast('模板加载中，请稍候');
    try {
      state.settings = await api('/api/settings', {
        method: 'PATCH',
        body: {
          prompt_new: tplOrNull('#prompt-new', state.promptDefaults.new),
          prompt_resume: tplOrNull('#prompt-resume', state.promptDefaults.resume),
          prompt_qa: tplOrNull('#prompt-qa', state.promptDefaults.qa),
          prompt_merge: tplOrNull('#prompt-merge', state.promptDefaults.merge),
        },
      });
      toast('提示词模板已保存');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#prompt-reset').onclick = (e) => withLoading(e.currentTarget, async () => {
    if (!state.promptDefaults) return toast('模板加载中，请稍候');
    try {
      state.settings = await api('/api/settings', {
        method: 'PATCH',
        body: { prompt_new: null, prompt_resume: null, prompt_qa: null, prompt_merge: null },
      });
      $('#prompt-new').value = state.promptDefaults.new;
      $('#prompt-resume').value = state.promptDefaults.resume;
      $('#prompt-qa').value = state.promptDefaults.qa;
      $('#prompt-merge').value = state.promptDefaults.merge;
      toast('已恢复内置模板');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  // 完成通知 Webhook：留空 = 清除（不通知）
  $('#notify-save').onclick = (e) => withLoading(e.currentTarget, async () => {
    try {
      state.settings = await api('/api/settings', {
        method: 'PATCH',
        body: { notify_webhook: $('#notify-webhook').value.trim() || null },
      });
      toast('通知配置已保存');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  // Genispace API Key：留空 = 清除（恢复从 CC Switch 自动发现）
  $('#genispace-save').onclick = (e) => withLoading(e.currentTarget, async () => {
    try {
      state.settings = await api('/api/settings', {
        method: 'PATCH',
        body: { genispace_key: $('#genispace-key').value.trim() || null },
      });
      toast('Genispace Key 已保存');
      loadQuota(true); // 余额立即刷新
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#sp-new-project').onclick = () => openProjectForm();
  $('#settings-projects').onclick = (e) => {
    const btn = e.target.closest('[data-edit-project]');
    if (btn) {
      const p = state.projects.find((x) => x.id === Number(btn.dataset.editProject));
      if (p) openProjectForm(p);
      return;
    }
    const delBtn = e.target.closest('[data-del-project]');
    if (!delBtn) return;
    const p = state.projects.find((x) => x.id === Number(delBtn.dataset.delProject));
    confirmDlg(`确定删除项目「${p?.name ?? delBtn.dataset.delProject}」？项目必须没有任何任务（含回收站），此操作不可恢复`, { okText: '删除', danger: true })
      .then((ok) => {
        if (!ok) return;
        withLoading(delBtn, async () => {
          try {
            await api(`/api/projects/${delBtn.dataset.delProject}`, { method: 'DELETE' });
            toast('项目已删除');
            await loadProjects();
          } catch (err) {
            toast(err.message, 'error'); // 有未取消任务时服务端 422，message 会说明
          }
        });
      });
  };
  $('#pf-add-path').onclick = () => $('#pf-paths').appendChild(pathRow());
  $('#pf-cancel').onclick = closeProjectForm;
  $('#project-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]');
    withLoading(btn, async () => {
      const id = $('#pf-id').value;
      const paths = [...document.querySelectorAll('#pf-paths input')]
        .map((i) => i.value.trim())
        .filter(Boolean);
      const name = $('#pf-name').value.trim();
      const main_dir = $('#pf-maindir').value.trim();
      try {
        if (id) {
          await api(`/api/projects/${id}`, { method: 'PATCH', body: { name, paths, main_dir } });
        } else {
          await api('/api/projects', { method: 'POST', body: { name, paths, main_dir } });
        }
        closeProjectForm();
        await loadProjects();
        toast('项目已保存');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  };
  // 抽屉也只靠 × 按钮关闭（点背板不关闭）
  // 灯箱：点击任意处或 Esc 关闭
  $('#lightbox').onclick = closeLightbox;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#lightbox').classList.contains('hidden')) closeLightbox();
  });
  // 执行输出弹框：×/Esc 关闭；上翻时停止自动滚底
  $('#output-close').onclick = closeOutputView;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#output-backdrop').classList.contains('hidden')) closeOutputView();
  });
  $('#output-term').addEventListener('scroll', (e) => {
    const term = e.target;
    outputStick = term.scrollHeight - term.scrollTop - term.clientHeight < 24;
  });
  // 视口跨断点时重算手风琴折叠（用户手动选择仍保留）
  matchMedia('(max-width: 768px)').addEventListener('change', () => renderBoard());
  applyTheme(localStorage.getItem('taskboard_theme') || 'light');
  $('#theme-btn').onclick = () => {
    applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
  };
  $('#run-cancel').onclick = closeRunSheet;
  document.querySelectorAll('[data-rmode]').forEach((b) => {
    b.onclick = () => { runMode = b.dataset.rmode; syncRunMode(); };
  });
  document.querySelectorAll('.run-agent').forEach((btn) => {
    btn.onclick = () => selectRunAgent(btn.dataset.agent); // 先选工具，选项联动，再点「开始」
  });
  $('#run-go').onclick = () => withLoading($('#run-go'), async () => {
    if (!runAgent) return;
    const agent = runAgent;
    const taskId = runTaskId;
    const body = { agent, mode: runMode };
    const model = $('#run-model').value;
    const effort = $('#run-effort').value;
    const permission = $('#run-permission').value;
    if (model) body.model = model;
    if (effort) body.effort = effort;
    if (permission) body.permission = permission;
    try {
      // 从任务明细发起且评论框里有未发送内容：先提交为评论再启动（保证 agent 能读到、草稿不丢）
      const flushed = await flushDrawerComment(taskId);
      await api(`/api/tasks/${taskId}/execute`, { method: 'POST', body });
      closeRunSheet();
      // 从任务明细发起的执行：启动成功后顺手关掉明细页，回到看板看运行卡片
      if (state.openTask?.id === taskId) closeDrawer();
      toast(`${flushed ? '已提交评论，' : ''}已启动 ${agent} ${runMode === 'qa' ? '问答' : '执行'}任务 #${taskId}`);
    } catch (err) {
      toast(err.message, 'error');
    }
    scheduleReload();
  });
  $('#tf-cancel').onclick = closeTaskForm;
  $('#task-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]');
    withLoading(btn, async () => {
      try {
        await api('/api/tasks', {
          method: 'POST',
          body: {
            project_id: Number($('#tf-project').value),
            title: $('#tf-title-input').value.trim(),
            description: $('#tf-desc').value,
            status: $('#tf-status').value || 'todo',
            priority: $('#tf-priority').value,
          },
        });
        closeTaskForm();
        scheduleReload();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  };

  loadAgentOptions().catch(() => { state.agentOptions = null; /* 弹框回退到内置档位副本 */ });
  loadSettings()
    .catch(() => { /* 首次拉取失败用默认（全部启用） */ })
    .then(async () => {
      await loadProjects().catch((err) => toast(err.message, 'error'));
      openDocumentFromHash();
    });
  connectEvents();
}

init();
