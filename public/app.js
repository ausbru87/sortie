'use strict';

const STATUS_LABEL = { todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' };
const STATUS_ORDER = ['todo', 'in_progress', 'blocked', 'done', 'cancelled'];
let STATE = { workstreams: [], milestones: [], tasks: [], risks: [], meta: {} };
let PROJECTS = [];
let CURRENT_SLUG = localStorage.getItem('tracker.project') || null;
let currentView = localStorage.getItem('tracker.view') === 'board' ? 'board' : 'list';

const $ = (sel) => document.querySelector(sel);
const el = (tag, attrs, ...kids) => {
  const n = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    if (k === 'class') n.className = attrs[k];
    else if (k === 'html') n.innerHTML = attrs[k];
    else n.setAttribute(k, attrs[k]);
  }
  for (const kid of kids) n.append(kid && kid.nodeType ? kid : document.createTextNode(kid == null ? '' : kid));
  return n;
};

// ---- Minimal Markdown renderer (headers, bold/italic, code, links, lists) ----
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function inlineMd(s) {
  let out = escapeHtml(s);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return out;
}

function mdToHtml(md) {
  const src = String(md == null ? '' : md).replace(/\r\n/g, '\n');
  if (!src.trim()) return '';
  const lines = src.split('\n');
  const html = [];
  let list = null; // 'ul' | 'ol' | null
  const closeList = () => {
    if (list) { html.push('</' + list + '>'); list = null; }
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { closeList(); continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      closeList();
      const level = h[1].length + 2; // start at h3 to fit inside the app
      html.push('<h' + level + '>' + inlineMd(h[2]) + '</h' + level + '>');
      continue;
    }
    const ul = /^[-*]\s+(.*)$/.exec(line);
    if (ul) {
      if (list !== 'ul') { closeList(); list = 'ul'; html.push('<ul>'); }
      html.push('<li>' + inlineMd(ul[1]) + '</li>');
      continue;
    }
    const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    if (ol) {
      if (list !== 'ol') { closeList(); list = 'ol'; html.push('<ol>'); }
      html.push('<li>' + inlineMd(ol[1]) + '</li>');
      continue;
    }
    closeList();
    html.push('<p>' + inlineMd(line) + '</p>');
  }
  closeList();
  return html.join('\n');
}

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch('/api/v1/' + path, opts);
  // 204 (DELETE) has no body, so tolerate an unparseable response.
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // v1 error envelope: { error: { code, message, details? } }. Field-level
    // validation problems are appended so the user sees which input was wrong.
    const e = data.error || {};
    const detail = Array.isArray(e.details) && e.details.length
      ? ' (' + e.details.map((d) => d.field + ': ' + d.message).join('; ') + ')'
      : '';
    throw new Error((e.message || res.statusText) + detail);
  }
  return data;
}

// Call an endpoint scoped to the currently selected project.
function papi(method, path, body) {
  return api(method, 'projects/' + encodeURIComponent(CURRENT_SLUG) + '/' + path, body);
}

async function refresh() {
  if (!CURRENT_SLUG) return;
  STATE = await papi('GET', 'state');
  render();
}

function wsName(id) { const w = STATE.workstreams.find((x) => x.id === id); return w ? w.id : (id || ''); }
function msName(id) { const m = STATE.milestones.find((x) => x.id === id); return m ? m.id : (id || ''); }

function pill(kind, value, label) {
  return el('span', { class: 'pill ' + kind + '-' + value }, label);
}

function tagPills(tags) {
  const wrap = el('div', { class: 'tagWrap' });
  (tags || []).forEach((t) => wrap.append(el('span', { class: 'tag' }, t)));
  return wrap;
}

function subtaskProgress(task) {
  const subs = task.subtasks || [];
  if (!subs.length) return null;
  const done = subs.filter((s) => s.done).length;
  return el('span', { class: 'subBadge' }, done + '/' + subs.length + ' subtasks');
}

function allTags() {
  const set = new Set();
  STATE.tasks.forEach((t) => (t.tags || []).forEach((tag) => set.add(tag)));
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

function render() {
  const proj = PROJECTS.find((p) => p.slug === CURRENT_SLUG);
  $('#title').textContent = (proj && proj.name) || (STATE.meta && STATE.meta.title) || 'Project';
  if (STATE.meta && STATE.meta.subtitle) $('#subtitle').firstChild.textContent = STATE.meta.subtitle + ' ';
  else if ($('#subtitle').firstChild) $('#subtitle').firstChild.textContent = 'Project management tracker ';
  $('#updated').textContent = STATE.meta && STATE.meta.updatedAt ? '· updated ' + new Date(STATE.meta.updatedAt).toLocaleString() : '';

  renderCards();
  renderFilters();
  renderTasks();
  renderBoard();
  renderWorkstreams();
  renderMilestones();
  renderRisks();
  applyViewVisibility();
}

function renderCards() {
  const t = STATE.tasks;
  const done = t.filter((x) => x.status === 'done').length;
  const prog = t.filter((x) => x.status === 'in_progress').length;
  const blocked = t.filter((x) => x.status === 'blocked').length;
  const pct = t.length ? Math.round((done / t.length) * 100) : 0;
  const openRisks = STATE.risks.filter((r) => r.status !== 'closed').length;
  const cards = $('#cards');
  cards.innerHTML = '';
  const mk = (label, big, extra) => {
    const c = el('div', { class: 'card' }, el('div', { class: 'label' }, label), el('div', { class: 'big' }, String(big)));
    if (extra) c.append(extra);
    return c;
  };
  const bar = el('div', { class: 'progress' }, el('span', { style: 'width:' + pct + '%' }, ''));
  cards.append(
    mk('Tasks', t.length),
    mk('Done', done + ' (' + pct + '%)', bar),
    mk('In progress', prog),
    mk('Blocked', blocked),
    mk('Open risks', openRisks),
    mk('Workstreams', STATE.workstreams.length)
  );
}

function renderFilters() {
  const fw = $('#filterWs'), fm = $('#filterMilestone'), ft = $('#filterTag');
  const curW = fw.value, curM = fm.value, curT = ft.value;
  fw.innerHTML = '<option value="">All workstreams</option>';
  STATE.workstreams.forEach((w) => fw.append(el('option', { value: w.id }, w.id + ' · ' + w.name)));
  fm.innerHTML = '<option value="">All milestones</option>';
  STATE.milestones.forEach((m) => fm.append(el('option', { value: m.id }, m.id + ' · ' + m.name)));
  ft.innerHTML = '<option value="">All tags</option>';
  allTags().forEach((t) => ft.append(el('option', { value: t }, t)));
  fw.value = curW; fm.value = curM; ft.value = curT;
}

function filteredTasks() {
  const w = $('#filterWs').value, s = $('#filterStatus').value, m = $('#filterMilestone').value, tag = $('#filterTag').value;
  const q = ($('#search').value || '').toLowerCase();
  return STATE.tasks.filter((t) => {
    if (w && t.workstream !== w) return false;
    if (s && t.status !== s) return false;
    if (m && t.milestone !== m) return false;
    if (tag && !(t.tags || []).includes(tag)) return false;
    if (q) {
      const hay = (t.title + ' ' + (t.owner || '') + ' ' + (t.notes || '') + ' ' + (t.tags || []).join(' ')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function applyViewVisibility() {
  $('#listView').classList.toggle('hidden', currentView !== 'list');
  $('#boardView').classList.toggle('hidden', currentView !== 'board');
  document.querySelectorAll('.viewBtn').forEach((b) => b.classList.toggle('active', b.dataset.view === currentView));
}

function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

function applyThemeToggle() {
  const theme = currentTheme();
  document.querySelectorAll('#themeToggle button').forEach((b) => {
    b.classList.toggle('active', b.dataset.themeChoice === theme);
  });
}

function setTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('tracker.theme', theme);
  applyThemeToggle();
}

// ---- Project switching & management ----
async function loadProjects() {
  // v1 wraps collections in an envelope: { projects: [...] }.
  PROJECTS = (await api('GET', 'projects')).projects;
}

function renderProjectSwitcher() {
  const sel = $('#projectSwitcher');
  sel.innerHTML = '';
  PROJECTS.filter((p) => !p.archived || p.slug === CURRENT_SLUG).forEach((p) => {
    sel.append(el('option', { value: p.slug }, p.name + (p.archived ? ' (archived)' : '')));
  });
  sel.value = CURRENT_SLUG || '';
}

function renderCloneOptions() {
  const sel = $('#newProjectClone');
  if (!sel) return;
  sel.innerHTML = '';
  sel.append(el('option', { value: '' }, 'Start blank'));
  PROJECTS.forEach((p) => sel.append(el('option', { value: p.slug }, 'Copy structure from: ' + p.name)));
}

function renderProjectCards() {
  const wrap = $('#projectCards');
  wrap.innerHTML = '';
  if (!PROJECTS.length) {
    wrap.append(el('div', { class: 'muted' }, 'No projects yet — create one below.'));
    return;
  }
  PROJECTS.forEach((p) => {
    const nameInput = el('input', { type: 'text', value: p.name });
    nameInput.addEventListener('change', () => updateProjectField(p.slug, { name: nameInput.value.trim() || p.name }));

    const colorInput = el('input', { type: 'color', value: p.color || '#7511e2' });
    colorInput.addEventListener('change', () => updateProjectField(p.slug, { color: colorInput.value }));

    const openBtn = el('button', { type: 'button', class: 'primary' }, 'Open');
    openBtn.onclick = () => { switchProject(p.slug); $('#projectsDlg').close(); };

    const archiveBtn = el('button', { type: 'button', class: 'ghost' }, p.archived ? 'Unarchive' : 'Archive');
    archiveBtn.onclick = () => updateProjectField(p.slug, { archived: !p.archived });

    const delBtn = el('button', { type: 'button', class: 'linkish', style: 'color:var(--blocked)' }, 'Delete');
    delBtn.onclick = () => deleteProject(p);

    const stats = el('div', { class: 'muted projectStats' },
      p.total + ' tasks · ' + p.done + ' done · ' + p.openRisks + ' open risks' +
      (p.updatedAt ? ' · updated ' + new Date(p.updatedAt).toLocaleDateString() : ''));

    const top = el('div', { class: 'projectCardTop' }, colorInput, nameInput);
    if (p.archived) top.append(el('span', { class: 'hint' }, 'Archived'));

    wrap.append(el('div', { class: 'projectCard' + (p.slug === CURRENT_SLUG ? ' current' : '') },
      top,
      stats,
      el('div', { class: 'projectCardActions' }, openBtn, archiveBtn, delBtn)
    ));
  });
}

async function updateProjectField(slug, patch) {
  try {
    await api('PATCH', 'projects/' + slug, patch);
    await loadProjects();
    renderProjectSwitcher();
    renderProjectCards();
    renderCloneOptions();
    if (slug === CURRENT_SLUG) render();
  } catch (err) { alert(err.message); }
}

async function deleteProject(p) {
  if (!confirm('Permanently delete project "' + p.name + '" and all its data? This cannot be undone.')) return;
  try {
    await api('DELETE', 'projects/' + p.slug);
    await loadProjects();
    renderProjectCards();
    renderCloneOptions();
    if (p.slug === CURRENT_SLUG) {
      const next = PROJECTS.find((x) => !x.archived) || PROJECTS[0];
      if (next) {
        CURRENT_SLUG = next.slug;
        localStorage.setItem('tracker.project', CURRENT_SLUG);
        renderProjectSwitcher();
        await refresh();
      } else {
        CURRENT_SLUG = null;
        renderProjectSwitcher();
      }
    } else {
      renderProjectSwitcher();
    }
  } catch (err) { alert(err.message); }
}

async function createProject() {
  const nameInput = $('#newProjectName');
  const name = nameInput.value.trim();
  if (!name) { nameInput.focus(); return; }
  const cloneFrom = $('#newProjectClone').value || undefined;
  const color = $('#newProjectColor').value || undefined;
  try {
    const created = await api('POST', 'projects', { name, cloneFrom, color });
    nameInput.value = '';
    await loadProjects();
    renderProjectCards();
    renderCloneOptions();
    switchProject(created.slug);
    $('#projectsDlg').close();
  } catch (err) { alert(err.message); }
}

function switchProject(slug) {
  if (!slug || slug === CURRENT_SLUG) return;
  CURRENT_SLUG = slug;
  localStorage.setItem('tracker.project', slug);
  renderProjectSwitcher();
  refresh();
}

// Stop a click on interactive row/card controls from also opening the task dialog.
function stopClick(e) { e.stopPropagation(); }

// Ensure a status transition includes a reason if the target is 'cancelled'.
// Returns a patch object (status + cancelledReason if needed), or null if the
// user aborts the prompt. Reused by every inline status control.
function buildStatusPatch(newStatus, task) {
  if (newStatus !== 'cancelled') return { status: newStatus };
  const prior = (task && task.cancelledReason) || '';
  const reason = window.prompt('Why is "' + (task && task.title ? task.title : 'this task') + '" being cancelled?', prior);
  if (reason == null) return null; // user hit Cancel on the prompt
  const trimmed = reason.trim();
  if (!trimmed) { alert('A reason is required to cancel a task.'); return null; }
  return { status: 'cancelled', cancelledReason: trimmed };
}

function renderTasks() {
  const tb = $('#taskRows');
  tb.innerHTML = '';
  const rows = filteredTasks();
  if (!rows.length) {
    tb.append(el('tr', {}, el('td', { colspan: '9', class: 'muted' }, 'No tasks match the current filters.')));
    return;
  }
  rows.forEach((t) => {
    const titleCell = el('td', {}, el('div', { class: 'taskTitle' }, t.title));
    const sub = subtaskProgress(t);
    if (sub) titleCell.append(sub);
    if (t.status === 'cancelled' && t.cancelledReason) {
      titleCell.append(el('span', { class: 'cancelReason' }, 'Cancelled: ' + t.cancelledReason));
    }

    const actions = el('td', { class: 'right' });
    const edit = el('button', { class: 'linkish' }, 'Edit');
    edit.onclick = (e) => { stopClick(e); openTaskDialog(t); };
    const del = el('button', { class: 'linkish', style: 'margin-left:12px;color:var(--blocked)' }, 'Delete');
    del.onclick = async (e) => {
      stopClick(e);
      if (confirm('Delete task ' + t.id + '?')) { await papi('DELETE', 'tasks/' + t.id); refresh(); }
    };
    actions.append(edit, del);

    const statusSel = el('select', {});
    Object.keys(STATUS_LABEL).forEach((s) => {
      const o = el('option', { value: s }, STATUS_LABEL[s]);
      if (s === t.status) o.selected = true;
      statusSel.append(o);
    });
    statusSel.onclick = stopClick;
    statusSel.onchange = async () => {
      const patch = buildStatusPatch(statusSel.value, t);
      if (!patch) { statusSel.value = t.status; return; }
      await papi('PATCH', 'tasks/' + t.id, patch);
      refresh();
    };

    const row = el('tr', { class: 'clickableRow' + (t.status === 'cancelled' ? ' cancelled' : '') },
      titleCell,
      el('td', {}, tagPills(t.tags)),
      el('td', {}, wsName(t.workstream)),
      el('td', {}, msName(t.milestone)),
      el('td', {}, t.owner || ''),
      el('td', {}, t.due || ''),
      el('td', {}, pill('pri', t.priority || 'medium', (t.priority || 'medium'))),
      el('td', {}, statusSel),
      actions
    );
    row.onclick = () => openTaskDialog(t);
    tb.append(row);
  });
}

function renderBoard() {
  const board = $('#boardView');
  board.innerHTML = '';
  const rows = filteredTasks();
  STATUS_ORDER.forEach((status) => {
    const col = el('div', { class: 'boardCol', 'data-status': status });
    const items = rows.filter((t) => t.status === status);
    col.append(el('div', { class: 'boardColHead' },
      el('span', { class: 'dot dot-' + status }, ''),
      el('span', {}, STATUS_LABEL[status]),
      el('span', { class: 'boardColCount' }, String(items.length))
    ));
    const list = el('div', { class: 'boardColBody' });
    items.forEach((t) => list.append(boardCard(t)));
    col.append(list);

    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('dragover'); });
    col.addEventListener('dragleave', () => col.classList.remove('dragover'));
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('dragover');
      const id = e.dataTransfer.getData('text/plain');
      if (!id) return;
      const task = STATE.tasks.find((x) => x.id === id);
      if (!task || task.status === status) return;
      const patch = buildStatusPatch(status, task);
      if (!patch) return;
      await papi('PATCH', 'tasks/' + id, patch);
      refresh();
    });

    board.append(col);
  });
}

function boardCard(t) {
  const card = el('div', { class: 'boardCard' + (t.status === 'cancelled' ? ' cancelled' : ''), draggable: 'true' },
    el('div', { class: 'boardCardTitle' }, t.title),
    tagPills(t.tags)
  );
  const meta = el('div', { class: 'boardCardMeta' });
  meta.append(pill('pri', t.priority || 'medium', t.priority || 'medium'));
  if (t.owner) meta.append(el('span', { class: 'muted' }, t.owner));
  if (t.due) meta.append(el('span', { class: 'muted' }, t.due));
  card.append(meta);
  const sub = subtaskProgress(t);
  if (sub) card.append(sub);
  if (t.status === 'cancelled' && t.cancelledReason) {
    card.append(el('span', { class: 'cancelReason' }, 'Cancelled: ' + t.cancelledReason));
  }

  // Drag-and-drop between columns, plus a select as a reliable fallback
  // (drag gestures are not always available, e.g. touch or automated input).
  const moveSel = el('select', { class: 'boardCardMove' });
  STATUS_ORDER.forEach((s) => {
    const o = el('option', { value: s }, STATUS_LABEL[s]);
    if (s === t.status) o.selected = true;
    moveSel.append(o);
  });
  moveSel.onclick = stopClick;
  moveSel.onchange = async () => {
    const patch = buildStatusPatch(moveSel.value, t);
    if (!patch) { moveSel.value = t.status; return; }
    await papi('PATCH', 'tasks/' + t.id, patch);
    refresh();
  };
  card.append(moveSel);

  card.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', t.id);
    e.dataTransfer.effectAllowed = 'move';
    card.classList.add('dragging');
  });
  card.addEventListener('dragend', () => card.classList.remove('dragging'));
  card.onclick = () => openTaskDialog(t);
  return card;
}

function countDone(pred) {
  const list = STATE.tasks.filter(pred);
  const done = list.filter((t) => t.status === 'done').length;
  return list.length ? done + '/' + list.length : '0/0';
}

function renderWorkstreams() {
  const tb = $('#wsRows');
  tb.innerHTML = '';
  STATE.workstreams.forEach((w) => {
    tb.append(el('tr', {},
      el('td', {}, w.id),
      el('td', {}, el('div', {}, w.name), el('div', { class: 'ws-owner' }, w.purpose)),
      el('td', {}, w.owner || 'TBD'),
      el('td', { class: 'right' }, countDone((t) => t.workstream === w.id))
    ));
  });
}

function renderMilestones() {
  const tb = $('#msRows');
  tb.innerHTML = '';
  STATE.milestones.forEach((m) => {
    tb.append(el('tr', {},
      el('td', {}, m.id),
      el('td', {}, el('div', {}, m.name), el('div', { class: 'ws-owner' }, m.exit)),
      el('td', {}, m.target || ''),
      el('td', { class: 'right' }, countDone((t) => t.milestone === m.id))
    ));
  });
}

function renderRisks() {
  const tb = $('#riskRows');
  tb.innerHTML = '';
  STATE.risks.forEach((r) => {
    const actions = el('td', { class: 'right' });
    const del = el('button', { class: 'linkish', style: 'color:var(--blocked)' }, 'Delete');
    del.onclick = async () => { if (confirm('Delete risk ' + r.id + '?')) { await papi('DELETE', 'risks/' + r.id); refresh(); } };
    const statusSel = el('select', {});
    ['open', 'mitigating', 'closed'].forEach((s) => {
      const o = el('option', { value: s }, s);
      if (s === r.status) o.selected = true;
      statusSel.append(o);
    });
    statusSel.onchange = async () => { await papi('PATCH', 'risks/' + r.id, { status: statusSel.value }); refresh(); };
    actions.append(del);
    tb.append(el('tr', {},
      el('td', {}, r.id),
      el('td', {}, r.risk),
      el('td', {}, pill('pri', r.impact || 'medium', r.impact || 'medium')),
      el('td', { class: 'muted' }, r.mitigation || ''),
      el('td', {}, statusSel),
      actions
    ));
  });
}

// ---- Dialogs ----
function fillSelect(sel, items, first) {
  sel.innerHTML = '';
  sel.append(el('option', { value: '' }, first));
  items.forEach((i) => sel.append(el('option', { value: i.id }, i.id + ' · ' + i.name)));
}

let editingTaskId = null;
let editingSubtasks = [];

function renderSubtaskList() {
  const wrap = $('#subtaskList');
  wrap.innerHTML = '';
  const done = editingSubtasks.filter((s) => s.done).length;
  $('#subtaskCount').textContent = editingSubtasks.length ? '(' + done + '/' + editingSubtasks.length + ' done)' : '';
  if (!editingSubtasks.length) {
    wrap.append(el('div', { class: 'muted subtaskEmpty' }, 'No subtasks yet.'));
    return;
  }
  editingSubtasks.forEach((s, idx) => {
    const cb = el('input', { type: 'checkbox' });
    cb.checked = !!s.done;
    cb.onchange = () => { s.done = cb.checked; renderSubtaskList(); };
    const text = el('span', { class: 'subtaskText' + (s.done ? ' done' : '') }, s.text);
    const rm = el('button', { type: 'button', class: 'linkish' }, 'Remove');
    rm.onclick = () => { editingSubtasks.splice(idx, 1); renderSubtaskList(); };
    wrap.append(el('div', { class: 'subtaskRow' }, cb, text, rm));
  });
}

function addSubtaskFromInput() {
  const input = $('#subtaskInput');
  const text = input.value.trim();
  if (!text) return;
  editingSubtasks.push({ id: null, text, done: false });
  input.value = '';
  renderSubtaskList();
}

function setDescTab(tab) {
  const isPreview = tab === 'preview';
  $('#descWriteTab').classList.toggle('active', !isPreview);
  $('#descPreviewTab').classList.toggle('active', isPreview);
  $('#taskDesc').classList.toggle('hidden', isPreview);
  $('#descPreview').classList.toggle('hidden', !isPreview);
  if (isPreview) {
    const html = mdToHtml($('#taskDesc').value);
    $('#descPreview').innerHTML = html || '<p class="muted">Nothing to preview yet.</p>';
  }
}

function openTaskDialog(task) {
  const dlg = $('#taskDlg');
  const f = $('#taskForm');
  fillSelect($('#taskWs'), STATE.workstreams, '(none)');
  fillSelect($('#taskMs'), STATE.milestones, '(none)');
  editingTaskId = task ? task.id : null;
  editingSubtasks = task && Array.isArray(task.subtasks) ? task.subtasks.map((s) => Object.assign({}, s)) : [];
  $('#taskDlgTitle').textContent = task ? 'Task ' + task.id : 'Add task';
  f.reset();
  if (task) {
    f.title.value = task.title || '';
    f.workstream.value = task.workstream || '';
    f.milestone.value = task.milestone || '';
    f.owner.value = task.owner || '';
    f.due.value = task.due || '';
    f.priority.value = task.priority || 'medium';
    f.status.value = task.status || 'todo';
    f.notes.value = task.notes || '';
    f.tags.value = (task.tags || []).join(', ');
    $('#cancelledReason').value = task.cancelledReason || '';
  } else {
    $('#cancelledReason').value = '';
  }
  setDescTab('write');
  renderSubtaskList();
  syncCancelledReasonVisibility();
  dlg.showModal();
}

function syncCancelledReasonVisibility() {
  const field = $('#cancelledReasonField');
  const ta = $('#cancelledReason');
  const showing = $('#taskStatus').value === 'cancelled';
  field.classList.toggle('hidden', !showing);
  ta.required = showing;
}

let editingRiskId = null;
function openRiskDialog(risk) {
  const dlg = $('#riskDlg');
  const f = $('#riskForm');
  editingRiskId = risk ? risk.id : null;
  $('#riskDlgTitle').textContent = risk ? 'Edit risk ' + risk.id : 'Add risk';
  f.reset();
  dlg.showModal();
}

function wire() {
  $('#addTask').onclick = () => openTaskDialog(null);
  $('#addRisk').onclick = () => openRiskDialog(null);
  ['#filterWs', '#filterStatus', '#filterMilestone', '#filterTag'].forEach((s) =>
    $(s).addEventListener('change', () => { renderTasks(); renderBoard(); })
  );
  $('#search').addEventListener('input', () => { renderTasks(); renderBoard(); });

  document.querySelectorAll('.viewBtn').forEach((b) => b.addEventListener('click', () => {
    currentView = b.dataset.view;
    localStorage.setItem('tracker.view', currentView);
    applyViewVisibility();
  }));

  document.querySelectorAll('#themeToggle button').forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.themeChoice)));
  applyThemeToggle();

  $('#taskStatus').addEventListener('change', syncCancelledReasonVisibility);

  $('#projectSwitcher').addEventListener('change', (e) => switchProject(e.target.value));
  $('#manageProjectsBtn').addEventListener('click', () => {
    renderProjectCards();
    renderCloneOptions();
    $('#projectsDlg').showModal();
  });
  $('#createProjectBtn').addEventListener('click', createProject);
  $('#newProjectName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); createProject(); }
  });

  $('#descWriteTab').addEventListener('click', () => setDescTab('write'));
  $('#descPreviewTab').addEventListener('click', () => setDescTab('preview'));

  $('#subtaskAddBtn').addEventListener('click', addSubtaskFromInput);
  $('#subtaskInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addSubtaskFromInput(); }
  });

  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault();
    b.closest('dialog').close();
  }));

  $('#taskForm').addEventListener('submit', async (e) => {
    const f = e.target;
    const status = f.status.value;
    const payload = {
      title: f.title.value.trim(),
      workstream: f.workstream.value,
      milestone: f.milestone.value,
      owner: f.owner.value.trim(),
      due: f.due.value.trim(),
      priority: f.priority.value,
      status,
      notes: f.notes.value.trim(),
      tags: f.tags.value.split(',').map((t) => t.trim()).filter(Boolean),
      subtasks: editingSubtasks,
    };
    if (status === 'cancelled') {
      const reason = $('#cancelledReason').value.trim();
      if (!reason) {
        e.preventDefault();
        alert('A cancellation reason is required.');
        $('#cancelledReason').focus();
        return;
      }
      payload.cancelledReason = reason;
    }
    try {
      if (editingTaskId) await papi('PATCH', 'tasks/' + editingTaskId, payload);
      else await papi('POST', 'tasks', payload);
      refresh();
    } catch (err) { alert(err.message); }
  });

  $('#riskForm').addEventListener('submit', async (e) => {
    const f = e.target;
    const payload = {
      risk: f.risk.value.trim(),
      impact: f.impact.value,
      status: f.status.value,
      mitigation: f.mitigation.value.trim(),
    };
    try {
      if (editingRiskId) await papi('PATCH', 'risks/' + editingRiskId, payload);
      else await papi('POST', 'risks', payload);
      refresh();
    } catch (err) { alert(err.message); }
  });
}

async function init() {
  wire();
  await loadProjects();
  renderProjectCards();
  renderCloneOptions();

  if (!PROJECTS.length) {
    renderProjectSwitcher();
    $('#projectsDlg').showModal();
    document.querySelector('main').prepend(
      el('div', { class: 'card', id: 'emptyStateCard' }, 'No projects yet. Create one to get started — the dialog is open for you.')
    );
    return;
  }

  if (!CURRENT_SLUG || !PROJECTS.some((p) => p.slug === CURRENT_SLUG)) {
    const firstActive = PROJECTS.find((p) => !p.archived) || PROJECTS[0];
    CURRENT_SLUG = firstActive.slug;
    localStorage.setItem('tracker.project', CURRENT_SLUG);
  }
  renderProjectSwitcher();
  await refresh();
}

init().catch((err) => {
  document.querySelector('main').prepend(el('div', { class: 'card', style: 'border-color:var(--blocked)' }, 'Failed to load: ' + err.message));
});
