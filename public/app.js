'use strict';

const STATUS_LABEL = { todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' };
const STATUS_ORDER = ['todo', 'in_progress', 'blocked', 'done', 'cancelled'];
let STATE = { workstreams: [], milestones: [], tasks: [], risks: [], meta: {} };
let PROJECTS = [];
let CURRENT_SLUG = localStorage.getItem('tracker.project') || null;
let currentView = localStorage.getItem('tracker.view') === 'board' ? 'board' : 'list';
const expandedSubtasks = new Set();
let editingTags = [];      // tags selected in the open task dialog
let tagFilterText = '';
let tagShowAll = false;
const TAG_VISIBLE_CAP = 10;
let VOCAB = { tags: [] };  // tag vocabulary available to the current project
let PEOPLE = [];           // assignee roster
let editingOwners = [];    // assignees selected in the open task dialog
let SETTINGS = null;       // appearance settings, as returned by GET /settings
let CURRENT_USER = null;   // session user from /auth/me when multi-user is on
let AUTH_META = { authRequired: false, multiUser: false, setupAvailable: false };

const AUTH_TOKEN_KEY = 'tracker.authToken';

const $ = (sel) => document.querySelector(sel);

function getAuthToken() {
  try { return localStorage.getItem(AUTH_TOKEN_KEY) || ''; } catch { return ''; }
}
function setAuthToken(token) {
  try {
    if (token) localStorage.setItem(AUTH_TOKEN_KEY, token);
    else localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch { /* private mode */ }
}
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
  const token = getAuthToken();
  if (token) opts.headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch('/api/v1/' + path, opts);
  const onLogin = location.pathname === '/login' || location.pathname === '/login/';
  if (res.status === 401) {
    // A session can expire while the single-page app is still open. API
    // requests cannot redirect themselves through OIDC, so restart the login
    // flow here and return the user to the exact view they were using.
    // Never bounce /login → /login (settings/meta probes would loop forever).
    if (onLogin) {
      const data = await res.json().catch(() => ({}));
      const e = data.error || {};
      throw new Error(e.message || res.statusText || 'unauthorized');
    }
    setAuthToken('');
    CURRENT_USER = null;
    const returnTo = window.location.pathname + window.location.search + window.location.hash;
    window.location.assign('/login?redirect=' + encodeURIComponent(returnTo));
    return new Promise(() => {});
  }
  // 204 (DELETE) has no body, so tolerate an unparseable response.
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if ((res.status === 401 || res.status === 403) && AUTH_META.authRequired && !onLogin) {
      setAuthToken('');
      CURRENT_USER = null;
      const dest = '/login?redirect=' + encodeURIComponent(location.pathname + location.search);
      history.replaceState({}, '', dest);
      // Soft-route when the router is already wired; otherwise hard navigate.
      if (typeof route === 'function') route();
      else location.assign(dest);
    }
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
  await loadVocabulary();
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
  return el('span', { class: 'subBadge' }, done + '/' + subs.length + ' checks');
}

function allTags() {
  const set = new Set();
  STATE.tasks.forEach((t) => (t.tags || []).forEach((tag) => set.add(tag)));
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

function render() {
  const proj = PROJECTS.find((p) => p.slug === CURRENT_SLUG);
  $('#title').textContent = (proj && proj.name) || (STATE.meta && STATE.meta.title) || 'Sortie';
  if (STATE.meta && STATE.meta.subtitle) $('#subtitle').firstChild.textContent = STATE.meta.subtitle + ' ';
  else if ($('#subtitle').firstChild) $('#subtitle').firstChild.textContent = 'Sortie operations tracker ';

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
    mk('Objectives', t.length),
    mk('Done', done + ' (' + pct + '%)', bar),
    mk('In progress', prog),
    mk('Blocked', blocked),
    mk('Open hazards', openRisks),
    mk('Workstreams', STATE.workstreams.length)
  );
}

function renderFilters() {
  const fw = $('#filterWs'), fm = $('#filterMilestone'), ft = $('#filterTag');
  const curW = fw.value, curM = fm.value, curT = ft.value;
  fw.innerHTML = '<option value="">All tracks</option>';
  STATE.workstreams.forEach((w) => fw.append(el('option', { value: w.id, title: w.id + ' · ' + w.name }, w.id + ' · ' + w.name)));
  fm.innerHTML = '<option value="">All waypoints</option>';
  STATE.milestones.forEach((m) => fm.append(el('option', { value: m.id, title: m.id + ' · ' + m.name }, m.id + ' · ' + m.name)));
  ft.innerHTML = '<option value="">All tags</option>';
  allTags().forEach((t) => ft.append(el('option', { value: t }, t)));
  fw.value = curW; fm.value = curM; ft.value = curT;
  [fw, fm].forEach(syncSelectTitle);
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
    wrap.append(el('div', { class: 'muted' }, 'No sorties yet — create one below.'));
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
      p.total + ' objectives · ' + p.done + ' done · ' + p.openRisks + ' open hazards' +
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
  if (!confirm('Permanently delete sortie "' + p.name + '" and all its data? This cannot be undone.')) return;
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
  if (!slug) return;
  navigate('/p/' + encodeURIComponent(slug));
}

// Stop a click on interactive row/card controls from also opening the task dialog.
function stopClick(e) { e.stopPropagation(); }

// Ensure a status transition includes a reason if the target is 'cancelled'.
// Returns a patch object (status + cancelledReason if needed), or null if the
// user aborts the prompt. Reused by every inline status control.
function buildStatusPatch(newStatus, task) {
  if (newStatus !== 'cancelled') return { status: newStatus };
  const prior = (task && task.cancelledReason) || '';
  const reason = window.prompt('Why is "' + (task && task.title ? task.title : 'this objective') + '" being cancelled?', prior);
  if (reason == null) return null; // user hit Cancel on the prompt
  const trimmed = reason.trim();
  if (!trimmed) { alert('A reason is required to cancel an objective.'); return null; }
  return { status: 'cancelled', cancelledReason: trimmed };
}

function renderTasks() {
  const tb = $('#taskRows');
  tb.innerHTML = '';
  const hideDone = $('#hideDone') && $('#hideDone').checked;
  const rows = filteredTasks().filter((t) => !hideDone || t.status !== 'done');
  if (!rows.length) {
    const why = hideDone ? 'No objectives match the current filters (done objectives are hidden).'
                         : 'No objectives match the current filters.';
    tb.append(el('tr', {}, el('td', { colspan: '9', class: 'muted' }, why)));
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
    const del = el('button', { class: 'linkish rowDanger' }, 'Delete');
    del.onclick = async (e) => {
      stopClick(e);
      if (confirm('Delete objective ' + t.id + '?')) { await papi('DELETE', 'tasks/' + t.id); refresh(); }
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
  // Five empty columns is not an empty state. The list view already says this;
  // the board said nothing.
  if (!filteredTasks().length) {
    const bv = $('#boardView');
    bv.innerHTML = '';
    bv.append(el('div', { class: 'boardEmpty muted' }, 'No objectives match the current filters.'));
    return;
  }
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
    const row = el('tr', { class: 'clickableRow', tabindex: '0', title: 'Open ' + w.id },
      el('td', {}, w.id),
      el('td', {}, el('div', {}, w.name), el('div', { class: 'ws-owner' }, w.purpose)),
      el('td', {}, w.owner || 'TBD'),
      el('td', { class: 'right' }, countDone((t) => t.workstream === w.id))
    );
    row.onclick = () => openWorkstreamDialog(w);
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openWorkstreamDialog(w); } };
    tb.append(row);
  });
}

function renderMilestones() {
  const tb = $('#msRows');
  tb.innerHTML = '';
  STATE.milestones.forEach((m) => {
    const row = el('tr', { class: 'clickableRow', tabindex: '0', title: 'Open ' + m.id },
      el('td', {}, m.id),
      el('td', {}, el('div', {}, m.name), el('div', { class: 'ws-owner' }, m.exit)),
      el('td', {}, m.target || ''),
      el('td', { class: 'right' }, countDone((t) => t.milestone === m.id))
    );
    row.onclick = () => openMilestoneDialog(m);
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openMilestoneDialog(m); } };
    tb.append(row);
  });
}

function renderRisks() {
  const tb = $('#riskRows');
  tb.innerHTML = '';
  STATE.risks.forEach((r) => {
    const actions = el('td', { class: 'right' });
    const del = el('button', { class: 'linkish rowDanger' }, 'Delete');
    const statusSel = el('select', {});
    ['open', 'mitigating', 'closed'].forEach((s) => {
      const o = el('option', { value: s }, s);
      if (s === r.status) o.selected = true;
      statusSel.append(o);
    });
    statusSel.onchange = async () => { await papi('PATCH', 'risks/' + r.id, { status: statusSel.value }); refresh(); };
    // The row opens the risk; the inline status select and Delete must not also
    // trigger it.
    statusSel.onclick = stopClick;
    del.onclick = async (e) => {
      stopClick(e);
      if (confirm('Delete hazard ' + r.id + '?')) { await papi('DELETE', 'risks/' + r.id); refresh(); }
    };
    actions.append(del);
    const row = el('tr', { class: 'clickableRow', tabindex: '0', title: 'Open ' + r.id },
      el('td', {}, r.id),
      el('td', {}, r.risk),
      el('td', {}, pill('pri', r.impact || 'medium', r.impact || 'medium')),
      el('td', { class: 'muted' }, r.mitigation || ''),
      el('td', {}, statusSel),
      actions
    );
    row.onclick = () => openRiskDialog(r);
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRiskDialog(r); } };
    tb.append(row);
  });
}

// ---- Dialogs ----
function fillSelect(sel, items, first) {
  sel.innerHTML = '';
  sel.append(el('option', { value: '' }, first));
  items.forEach((i) => {
    const label = i.id + ' · ' + i.name;
    sel.append(el('option', { value: i.id, title: label }, label));
  });
  // A long name is wider than the control and gets clipped when the select is
  // closed. Dropping the id prefix would not help -- the longest name alone
  // still overflows -- so surface the whole value on hover instead.
  syncSelectTitle(sel);
  if (!sel.dataset.titleSync) {
    sel.addEventListener('change', () => syncSelectTitle(sel));
    sel.dataset.titleSync = '1';
  }
}

function syncSelectTitle(sel) {
  const opt = sel.options[sel.selectedIndex];
  sel.title = opt && opt.value ? opt.text : '';
}

let editingTaskId = null;
let editingSubtasks = [];

function renderSubtaskList() {
  const wrap = $('#subtaskList');
  wrap.innerHTML = '';
  const done = editingSubtasks.filter((s) => s.done).length;
  $('#subtaskCount').textContent = editingSubtasks.length ? '(' + done + '/' + editingSubtasks.length + ' done)' : '';
  if (!editingSubtasks.length) {
    wrap.append(el('div', { class: 'muted subtaskEmpty' }, 'No checks yet.'));
    return;
  }
  editingSubtasks.forEach((s, idx) => {
    const open = expandedSubtasks.has(s.id || String(idx));
    const key = s.id || String(idx);

    const cb = el('input', { type: 'checkbox', title: 'Done' });
    cb.checked = !!s.done;
    cb.onchange = () => { s.done = cb.checked; renderSubtaskList(); };

    // Collapsed: one line, ellipsed. Expanded: edit the title and the detail.
    // Long subtasks used to wrap the row into a paragraph and drag the
    // checkbox and Remove button out of alignment with it.
    const toggle = el('button', {
      type: 'button',
      class: 'subtaskToggle' + (open ? ' isOpen' : ''),
      title: open ? 'Collapse' : 'Expand',
      'aria-expanded': open ? 'true' : 'false',
    }, '\u203A');
    toggle.onclick = () => {
      if (open) expandedSubtasks.delete(key); else expandedSubtasks.add(key);
      renderSubtaskList();
    };

    const rm = el('button', { type: 'button', class: 'linkish subtaskRemove' }, 'Remove');
    rm.onclick = () => {
      editingSubtasks.splice(idx, 1);
      expandedSubtasks.delete(key);
      renderSubtaskList();
    };

    const head = el('div', { class: 'subtaskHead' }, cb);
    if (open) {
      const title = el('input', { type: 'text', class: 'subtaskTitleInput', maxlength: '500', value: '' });
      title.value = s.text || '';
      title.oninput = () => { s.text = title.value; };
      head.append(title);
    } else {
      const span = el('span', { class: 'subtaskText' + (s.done ? ' done' : ''), title: s.text }, s.text);
      span.onclick = () => { expandedSubtasks.add(key); renderSubtaskList(); };
      head.append(span);
      if (s.notes) head.append(el('span', { class: 'subtaskHasNotes', title: 'Has a description' }, '\u00B6'));
    }
    head.append(toggle, rm);

    const row = el('div', { class: 'subtaskRow' + (open ? ' isOpen' : '') }, head);
    if (open) {
      const notes = el('textarea', {
        class: 'subtaskNotes', rows: '3', maxlength: '2000',
        placeholder: 'Description (optional) — detail that does not belong in the title',
      });
      notes.value = s.notes || '';
      notes.oninput = () => { s.notes = notes.value; };
      row.append(notes);
    } else if (s.notes) {
      row.append(el('div', { class: 'subtaskNotesPeek' }, s.notes));
    }
    wrap.append(row);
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
  expandedSubtasks.clear();
  $('#taskDlgTitle').textContent = task ? 'Objective ' + task.id : 'Add objective';
  f.reset();
  hideInlineCreates();
  hideRegistryAdds();
  if (task) {
    f.title.value = task.title || '';
    f.workstream.value = task.workstream || '';
    f.milestone.value = task.milestone || '';
    syncSelectTitle($('#taskWs'));
    syncSelectTitle($('#taskMs'));
    f.due.value = task.due || '';
    f.priority.value = task.priority || 'medium';
    f.status.value = task.status || 'todo';
    f.notes.value = task.notes || '';
    $('#cancelledReason').value = task.cancelledReason || '';
  } else {
    $('#cancelledReason').value = '';
  }
  editingTags = task && Array.isArray(task.tags) ? task.tags.slice() : [];
  editingOwners = task ? splitOwner(task.owner) : [];
  renderOwnerPicker();
  tagFilterText = '';
  tagShowAll = false;
  if ($('#tagFilter')) $('#tagFilter').value = '';
  renderMoveTargets();
  renderTagPicker();
  setDescTab('write');
  renderSubtaskList();
  syncCancelledReasonVisibility();
  // Create stays compact so Save is never below the fold; edit opens details.
  setTaskDetailsOpen(!!task);
  dlg.showModal();
  if (!task) f.title.focus();
}

function setTaskDetailsOpen(open) {
  const form = $('#taskForm');
  const btn = $('#taskDetailsToggle');
  const bar = form && form.querySelector('.dlg-detailsBar');
  if (!form || !btn) return;
  form.classList.toggle('is-compact', !open);
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  btn.textContent = open ? 'Hide details' : 'More details';
  // Editing always shows the full form; hide the disclosure chrome.
  if (bar) bar.classList.toggle('hidden', !!editingTaskId);
}

function hideInlineCreates() {
  ['#taskWsCreate', '#taskMsCreate'].forEach((sel) => {
    const n = $(sel);
    if (n) n.classList.add('hidden');
  });
  ['#taskWsNew', '#taskMsNew'].forEach((sel) => {
    const n = $(sel);
    if (n) n.setAttribute('aria-expanded', 'false');
  });
  ['#taskWsCreateName', '#taskMsCreateName'].forEach((sel) => {
    const n = $(sel);
    if (n) n.value = '';
  });
}

function hideRegistryAdds() {
  const person = $('#taskPersonAdd');
  const tag = $('#taskTagAdd');
  if (person) person.classList.add('hidden');
  if (tag) tag.classList.add('hidden');
  const pt = $('#taskPersonAddToggle');
  const tt = $('#taskTagAddToggle');
  if (pt) pt.textContent = 'Add person';
  if (tt) tt.textContent = 'New tag';
}

function toggleInlineCreate(kind) {
  const isWs = kind === 'workstreams';
  const panel = $(isWs ? '#taskWsCreate' : '#taskMsCreate');
  const btn = $(isWs ? '#taskWsNew' : '#taskMsNew');
  const input = $(isWs ? '#taskWsCreateName' : '#taskMsCreateName');
  if (!panel || !btn) return;
  const opening = panel.classList.contains('hidden');
  hideInlineCreates();
  if (opening) {
    panel.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    if (input) input.focus();
  }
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
  $('#riskDlgTitle').textContent = risk ? 'Hazard ' + risk.id : 'Add hazard';
  f.reset();
  // Populate when editing. This was missing: the dialog reset the form and then
  // showed it blank, so the edit path could only ever have blanked the record.
  if (risk) {
    f.risk.value = risk.risk || '';
    f.impact.value = risk.impact || 'medium';
    f.status.value = risk.status || 'open';
    f.mitigation.value = risk.mitigation || '';
  }
  dlg.showModal();
}

let editingWsId = null;

function openWorkstreamDialog(w) {
  const dlg = $('#wsDlg');
  const f = $('#wsForm');
  editingWsId = w.id;
  $('#wsDlgTitle').textContent = 'Workstream ' + w.id;
  f.reset();
  f.name.value = w.name || '';
  f.owner.value = w.owner || '';
  f.purpose.value = w.purpose || '';

  // Show what is actually in this workstream, so the dialog answers "how is it
  // going" as well as "what is it called".
  const mine = STATE.tasks.filter((t) => t.workstream === w.id);
  const stats = $('#wsStats');
  stats.innerHTML = '';
  groupStatChips(mine).forEach((c) => stats.append(c));
  const wsDone = w.status === 'complete';
  $('#wsComplete').textContent = wsDone ? 'Reopen' : 'Mark complete';
  if (wsDone) stats.append(el('span', { class: 'dlgStat tone-ok' }, 'complete'));
  $('#wsGoTasks').disabled = mine.length === 0;
  $('#wsGoTasks').textContent = mine.length
    ? 'Go to track objectives'
    : 'No objectives in this track';
  dlg.showModal();
}


// Creating a task used to require the workstream or milestone to already
// exist, with no way to make one without abandoning the dialog.
async function createGroupInline(kind) {
  const isWs = kind === 'workstreams';
  const panel = $(isWs ? '#taskWsCreate' : '#taskMsCreate');
  const input = $(isWs ? '#taskWsCreateName' : '#taskMsCreateName');
  const name = (input && input.value || '').trim();
  if (!name) {
    if (!panel || panel.classList.contains('hidden')) toggleInlineCreate(kind);
    else input.focus();
    return;
  }
  try {
    const made = await papi('POST', kind, { name });
    STATE = await papi('GET', 'state');
    const sel = $(isWs ? '#taskWs' : '#taskMs');
    fillSelect(sel, isWs ? STATE.workstreams : STATE.milestones, '(none)');
    sel.value = made.id;
    syncSelectTitle(sel);
    renderFilters();
    hideInlineCreates();
  } catch (err) { alert(err.message); }
}

// Mark a workstream or milestone complete, optionally closing what is still
// open inside it.
async function completeGroup(kind, id, label) {
  const field = kind === 'workstreams' ? 'workstream' : 'milestone';
  const mine = STATE.tasks.filter((t) => t[field] === id);
  const open = mine.filter((t) => t.status !== 'done' && t.status !== 'cancelled');

  let closeTasks = false;
  if (open.length) {
    const answer = confirm(
      'Mark ' + label + ' "' + id + '" complete?\n\n' +
      open.length + ' objective' + (open.length === 1 ? ' is' : 's are') + ' still open.\n\n' +
      'OK  — also mark ' + (open.length === 1 ? 'it' : 'them') + ' done\n' +
      'Cancel — complete the ' + label + ' and leave ' + (open.length === 1 ? 'it' : 'them') + ' open');
    closeTasks = answer;
  } else if (!confirm('Mark ' + label + ' "' + id + '" complete?\n\nEverything in it is already closed.')) {
    return;
  }
  try {
    const r = await papi('POST', kind + '/' + id + '/complete', { closeTasks });
    $(kind === 'workstreams' ? '#wsDlg' : '#msDlg').close();
    await refresh();
    alert('Marked complete.' +
      (r.closed.length ? '\n\nClosed ' + r.closed.length + ' objective(s): ' + r.closed.join(', ') : '') +
      (r.stillOpen.length ? '\n\nStill open: ' + r.stillOpen.join(', ') : ''));
  } catch (err) { alert(err.message); }
}

// The one button is Complete or Reopen depending on current status.
async function toggleGroupComplete(kind, id, label, btnSel, dlgSel) {
  if ($(btnSel).textContent === 'Reopen') {
    try {
      await papi('PATCH', kind + '/' + id, { status: 'active' });
      $(dlgSel).close();
      await refresh();
    } catch (err) { alert(err.message); }
    return;
  }
  await completeGroup(kind, id, label);
}

// Counts for a workstream/milestone dialog. Cancelled is shown explicitly:
// completing treats it as closed, so omitting it made the dialog say "7 of 8
// done" and then "everything is already closed" in the same breath.
function groupStatChips(tasks) {
  const n = (st) => tasks.filter((t) => t.status === st).length;
  const open = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled').length;
  const chips = [el('span', { class: 'dlgStat' }, tasks.length + ' objective' + (tasks.length === 1 ? '' : 's')),
                 el('span', { class: 'dlgStat' }, n('done') + ' done')];
  if (n('cancelled')) chips.push(el('span', { class: 'dlgStat' }, n('cancelled') + ' cancelled'));
  if (n('blocked')) chips.push(el('span', { class: 'dlgStat tone-blocked' }, n('blocked') + ' blocked'));
  chips.push(el('span', { class: 'dlgStat' + (open ? '' : ' tone-ok') }, open + ' open'));
  return chips;
}

let editingMsId = null;

function openMilestoneDialog(m) {
  const dlg = $('#msDlg');
  const f = $('#msForm');
  editingMsId = m.id;
  $('#msDlgTitle').textContent = 'Milestone ' + m.id;
  f.reset();
  f.name.value = m.name || '';
  f.target.value = m.target || '';
  f.exit.value = m.exit || '';

  const mine = STATE.tasks.filter((t) => t.milestone === m.id);
  const stats = $('#msStats');
  stats.innerHTML = '';
  groupStatChips(mine).forEach((c) => stats.append(c));
  const msDone = m.status === 'complete';
  $('#msComplete').textContent = msDone ? 'Reopen' : 'Mark complete';
  if (msDone) stats.append(el('span', { class: 'dlgStat tone-ok' }, 'complete'));
  $('#msGoTasks').disabled = mine.length === 0;
  $('#msGoTasks').textContent = mine.length ? 'Go to waypoint objectives' : 'No objectives in this waypoint';
  dlg.showModal();
}

function goToMilestoneTasks(id) {
  $('#filterMilestone').value = id;
  renderTasks();
  renderBoard();
  $('#tasksSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Filter the task list to one workstream and take the user there.
function goToWorkstreamTasks(id) {
  $('#filterWs').value = id;
  renderTasks();
  renderBoard();
  $('#tasksSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function wire() {
  $('#addTask').onclick = () => openTaskDialog(null);
  $('#addRisk').onclick = () => openRiskDialog(null);
  ['#filterWs', '#filterStatus', '#filterMilestone', '#filterTag'].forEach((s) =>
    $(s).addEventListener('change', () => { syncSelectTitle($(s)); renderTasks(); renderBoard(); })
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
  $('#taskDetailsToggle').addEventListener('click', () => {
    setTaskDetailsOpen($('#taskForm').classList.contains('is-compact'));
  });
  $('#taskPersonAddToggle').addEventListener('click', () => {
    const panel = $('#taskPersonAdd');
    const open = panel.classList.toggle('hidden') === false;
    $('#taskPersonAddToggle').textContent = open ? 'Hide' : 'Add person';
    if (open) $('#newPersonName').focus();
  });
  $('#taskTagAddToggle').addEventListener('click', () => {
    const panel = $('#taskTagAdd');
    const open = panel.classList.toggle('hidden') === false;
    $('#taskTagAddToggle').textContent = open ? 'Hide' : 'New tag';
    if (open) $('#newTagName').focus();
  });
  $('#taskWsCreateOk').addEventListener('click', () => createGroupInline('workstreams'));
  $('#taskMsCreateOk').addEventListener('click', () => createGroupInline('milestones'));
  $('#taskWsCreateCancel').addEventListener('click', hideInlineCreates);
  $('#taskMsCreateCancel').addEventListener('click', hideInlineCreates);
  $('#taskWsCreateName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); createGroupInline('workstreams'); }
    if (e.key === 'Escape') { e.preventDefault(); hideInlineCreates(); }
  });
  $('#taskMsCreateName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); createGroupInline('milestones'); }
    if (e.key === 'Escape') { e.preventDefault(); hideInlineCreates(); }
  });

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

  $('#taskMoveBtn').addEventListener('click', () => transferTask('move'));
  $('#taskCopyBtn').addEventListener('click', () => transferTask('copy'));

  $('#tagFilter').addEventListener('input', (e) => { tagFilterText = e.target.value; renderTagPicker(); });
  $('#tagShowAll').addEventListener('click', () => { tagShowAll = !tagShowAll; renderTagPicker(); });

  $('#newPersonAdd').addEventListener('click', addPersonFromPicker);
  $('#newPersonName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addPersonFromPicker(); }
  });

  $('#hideDone').checked = localStorage.getItem('tracker.hideDone') === '1';
  $('#hideDone').addEventListener('change', (e) => {
    localStorage.setItem('tracker.hideDone', e.target.checked ? '1' : '0');
    renderTasks();
  });

  $('#newTagAdd').addEventListener('click', addTagFromPicker);
  $('#newTagName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addTagFromPicker(); }
  });

  $('#subtaskAddBtn').addEventListener('click', addSubtaskFromInput);
  $('#subtaskInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addSubtaskFromInput(); }
  });

  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault();
    b.closest('dialog').close();
  }));

  // Click the backdrop to dismiss, discarding edits. A <dialog>'s ::backdrop is
  // not a separate element -- clicks on it report the dialog itself as the
  // target, while anything inside reports a descendant. close() does not submit
  // the form, so nothing is saved, which matches Escape's existing behaviour.
  document.querySelectorAll('dialog').forEach((dlg) => {
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  });

  $('#taskForm').addEventListener('submit', async (e) => {
    const f = e.target;
    const status = f.status.value;
    const payload = {
      title: f.title.value.trim(),
      workstream: f.workstream.value,
      milestone: f.milestone.value,
      owner: editingOwners.join(OWNER_SEP),
      due: f.due.value.trim(),
      priority: f.priority.value,
      status,
      notes: f.notes.value.trim(),
      tags: editingTags.slice(),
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

  $('#wsForm').addEventListener('submit', async (e) => {
    const f = e.target;
    const payload = {
      name: f.name.value.trim(),
      owner: editingOwners.join(OWNER_SEP),
      purpose: f.purpose.value.trim(),
    };
    try {
      await papi('PATCH', 'workstreams/' + editingWsId, payload);
      refresh();
    } catch (err) { alert(err.message); }
  });

  $('#taskWsNew').addEventListener('click', () => toggleInlineCreate('workstreams'));
  $('#taskMsNew').addEventListener('click', () => toggleInlineCreate('milestones'));
  $('#wsComplete').addEventListener('click', () => toggleGroupComplete('workstreams', editingWsId, 'workstream', '#wsComplete', '#wsDlg'));
  $('#msComplete').addEventListener('click', () => toggleGroupComplete('milestones', editingMsId, 'milestone', '#msComplete', '#msDlg'));

  $('#msForm').addEventListener('submit', async (e) => {
    const f = e.target;
    try {
      await papi('PATCH', 'milestones/' + editingMsId, {
        name: f.name.value.trim(), target: f.target.value.trim(), exit: f.exit.value.trim(),
      });
      refresh();
    } catch (err) { alert(err.message); }
  });
  $('#msGoTasks').addEventListener('click', () => {
    const id = editingMsId;
    $('#msDlg').close();
    goToMilestoneTasks(id);
  });
  $('#msDelete').addEventListener('click', async () => {
    const id = editingMsId;
    if (!confirm('Delete waypoint ' + id + '?')) return;
    try {
      await papi('DELETE', 'milestones/' + id);
      $('#msDlg').close();
      refresh();
    } catch (err) { alert(err.message); }
  });

  $('#wsGoTasks').addEventListener('click', () => {
    const id = editingWsId;
    $('#wsDlg').close();
    goToWorkstreamTasks(id);
  });

  $('#wsDelete').addEventListener('click', async () => {
    const id = editingWsId;
    if (!confirm('Delete track ' + id + '?')) return;
    try {
      await papi('DELETE', 'workstreams/' + id);
      $('#wsDlg').close();
      refresh();
    } catch (err) {
      // The API refuses with 409 still_referenced while tasks point at it, and
      // names them. Surface that instead of a bare failure.
      alert(err.message);
    }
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

// ---------------------------------------------------------------------------
// Appearance: accent colour and the classification banner
//
// Server-held, because both are statements about the deployment rather than a
// per-person preference -- if this instance is marked CUI, it is marked CUI on
// every screen that opens it, not just the one that set it.
//
// The applied values are also mirrored into localStorage and replayed by the
// bootstrap in index.html, so a returning browser paints the right accent and
// the banner immediately instead of flashing an unmarked page first. The cache
// is a head start, never the source of truth: this reconciles it against the
// server on every load.
// ---------------------------------------------------------------------------

const ACCENT_PRESETS = ['#2f6feb', '#7511e2', '#0d9488', '#b45309', '#be123c', '#64748b'];

function applySettings(payload) {
  SETTINGS = payload;
  const root = document.documentElement;
  const { accent, classification } = payload.resolved;

  if (accent && accent !== payload.defaults.accent) {
    root.style.setProperty('--accent', accent);
    // The attribute is what switches on the derived hover/soft mixes in CSS,
    // so the stock palette keeps its hand-tuned values untouched.
    root.setAttribute('data-accent', '');
  } else {
    root.style.removeProperty('--accent');
    root.removeAttribute('data-accent');
  }

  const bar = $('#classBanner');
  const on = payload.settings.classification.enabled;
  document.body.classList.toggle('hasClassBanner', on);
  bar.textContent = on ? classification.banner : '';
  bar.style.setProperty('--class-bg', classification.color);
  bar.style.setProperty('--class-fg', classification.text);

  try { localStorage.setItem('tracker.settings', JSON.stringify(payload)); } catch { /* private mode */ }
}

async function loadSettings() {
  try {
    applySettings(await api('GET', 'settings'));
  } catch (err) {
    // An appearance preference is not worth blocking the app over, but a
    // banner that silently fails to appear is worth saying out loud.
    console.warn('settings unavailable, using defaults:', err.message);
  }
}

async function init() {
  wire();
  wireRouter();
  wireAdmin();
  wireAppearance();
  wireAuth();
  await loadAuthMeta();
  // Consume OIDC token before any authenticated fetch.
  const bootQ = new URLSearchParams(location.search);
  if ((location.pathname === '/login' || location.pathname === '/login/') && bootQ.get('token')) {
    setAuthToken(bootQ.get('token'));
  }
  if (getAuthToken()) await ensureSession();
  if (!(AUTH_META.authRequired && !CURRENT_USER &&
        location.pathname !== '/login' && location.pathname !== '/login/')) {
    await loadSettings();
    await loadProjects();
    renderProjectCards();
    renderCloneOptions();
    renderProjectSwitcher();
  }
  await route();
}

init().catch((err) => {
  document.querySelector('main').prepend(el('div', { class: 'card', style: 'border-color:var(--blocked)' }, 'Failed to load: ' + err.message));
});

// ---------------------------------------------------------------------------
// Routing
//
// Two views in one document: "/" is the dashboard, "/p/<slug>" is a project.
// Real URLs (not hashes) so a project can be linked and bookmarked; the server
// serves index.html for both shapes.
// ---------------------------------------------------------------------------

function slugFromPath(pathname) {
  const m = /^\/p\/([a-z0-9-]+)\/?$/.exec(pathname || '');
  return m ? m[1] : null;
}

function navigate(path, replace) {
  if (location.pathname + location.search === path && !replace) return;
  history[replace ? 'replaceState' : 'pushState']({}, '', path);
  route();
}

function showView(name) {
  $('#loginView').classList.toggle('hidden', name !== 'login');
  $('#homeView').classList.toggle('hidden', name !== 'home');
  $('#projectView').classList.toggle('hidden', name !== 'project');
  $('#adminView').classList.toggle('hidden', name !== 'admin');
  $('#docsView').classList.toggle('hidden', name !== 'docs');
  // The switcher and per-project controls are meaningless off a project page.
  $('.projectSwitch').classList.toggle('hidden', name !== 'project');
  const onLogin = name === 'login';
  const authed = Boolean(CURRENT_USER);
  const isAdmin = Boolean(CURRENT_USER && CURRENT_USER.role === 'admin');
  // Login is brand + form only — no settings, theme toggle, or sign-in chrome.
  $('#themeToggle').classList.toggle('hidden', onLogin);
  $('#accountMenu').classList.toggle('hidden', onLogin || !authed);
  $('#settingsLink').classList.toggle('hidden', onLogin || authed || AUTH_META.authRequired);
  $('#loginLink').classList.toggle('hidden', onLogin || authed || !AUTH_META.authRequired);
  $('#accountOrgLink').classList.toggle('hidden', !isAdmin);
  if (authed) {
    const label = CURRENT_USER.displayName || CURRENT_USER.username;
    $('#authUserLabel').textContent = label;
    $('#accountMenuMeta').textContent = '@' + CURRENT_USER.username;
  }
  closeAccountMenu();
}

async function ensureSession() {
  const token = getAuthToken();
  if (!token) {
    CURRENT_USER = null;
    return null;
  }
  try {
    const me = await api('GET', 'auth/me');
    CURRENT_USER = me.user;
    return CURRENT_USER;
  } catch (_) {
    setAuthToken('');
    CURRENT_USER = null;
    return null;
  }
}

async function loadAuthMeta() {
  try {
    const meta = await api('GET', 'meta');
    AUTH_META = {
      authRequired: Boolean(meta.authRequired),
      multiUser: Boolean(meta.multiUser),
      setupAvailable: Boolean(meta.setupAvailable),
    };
  } catch (_) {
    AUTH_META = { authRequired: false, multiUser: false, setupAvailable: false };
  }
  try {
    const providers = await api('GET', 'auth/providers');
    AUTH_META.providers = providers.providers || [];
    AUTH_META.setupAvailable = Boolean(providers.setupAvailable);
    AUTH_META.authRequired = Boolean(providers.authRequired);
    AUTH_META.multiUser = Boolean(providers.multiUser);
  } catch (_) { /* providers optional when server is older */ }
}

function closeAccountMenu() {
  const panel = $('#accountMenuPanel');
  const btn = $('#accountMenuBtn');
  if (panel) panel.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function toggleAccountMenu() {
  const panel = $('#accountMenuPanel');
  const btn = $('#accountMenuBtn');
  if (!panel || !btn) return;
  const open = panel.classList.toggle('hidden') === false;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function readyRoomStorageKey() {
  return 'tracker.readyRoom.' + (CURRENT_USER && CURRENT_USER.username || '');
}

async function openReadyRoom() {
  if (!CURRENT_USER) return;
  closeAccountMenu();
  await loadProjects();
  let slug = '';
  try { slug = localStorage.getItem(readyRoomStorageKey()) || ''; } catch { /* private mode */ }
  if (slug && PROJECTS.some((p) => p.slug === slug && !p.archived)) {
    navigate('/p/' + slug);
    return;
  }
  // Prefer an existing Ready Room the user already owns (after storage wipe / new device).
  const named = PROJECTS.find((p) =>
    !p.archived && /^ready-room/.test(p.slug) &&
    (p.name === 'Ready Room' || p.name.indexOf('Ready Room') !== -1));
  if (named) {
    try { localStorage.setItem(readyRoomStorageKey(), named.slug); } catch { /* */ }
    navigate('/p/' + named.slug);
    return;
  }
  try {
    const made = await api('POST', 'projects', {
      name: 'Ready Room · ' + (CURRENT_USER.displayName || CURRENT_USER.username),
      color: '#3d5a4c',
    });
    try { localStorage.setItem(readyRoomStorageKey(), made.slug); } catch { /* */ }
    await loadProjects();
    navigate('/p/' + made.slug);
  } catch (err) {
    alert(err.message);
  }
}

function wireAuth() {
  const form = $('#loginForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#loginError');
    errEl.classList.add('hidden');
    const username = $('#loginUsername').value.trim();
    const password = $('#loginPassword').value;
    const setup = AUTH_META.setupAvailable;
    try {
      const path = setup ? 'auth/setup' : 'auth/login';
      const body = await api('POST', path, { username, password });
      setAuthToken(body.token);
      CURRENT_USER = body.user;
      AUTH_META.setupAvailable = false;
      AUTH_META.authRequired = true;
      AUTH_META.multiUser = true;
      const q = new URLSearchParams(location.search);
      const redirect = q.get('redirect') || '/';
      navigate(redirect.startsWith('/') && !redirect.startsWith('//') ? redirect : '/', true);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
  $('#accountMenuBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAccountMenu();
  });
  $('#readyRoomBtn').addEventListener('click', () => { openReadyRoom(); });
  $('#accountDocsLink').addEventListener('click', () => closeAccountMenu());
  $('#accountAppearanceLink').addEventListener('click', () => closeAccountMenu());
  $('#accountOrgLink').addEventListener('click', () => closeAccountMenu());
  document.addEventListener('click', (e) => {
    const menu = $('#accountMenu');
    if (menu && !menu.contains(e.target)) closeAccountMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAccountMenu();
  });
  $('#logoutBtn').addEventListener('click', async () => {
    closeAccountMenu();
    try { await api('POST', 'auth/logout'); } catch (_) { /* ignore */ }
    setAuthToken('');
    CURRENT_USER = null;
    navigate('/login', true);
  });
}

async function renderLogin() {
  showView('login');
  $('#title').textContent = 'SORTIE';
  if ($('#subtitle').firstChild) $('#subtitle').firstChild.textContent = 'Sign in ';
  document.title = 'SORTIE — sign in';

  // OIDC callback lands here with ?token=...
  const q = new URLSearchParams(location.search);
  if (q.get('token')) {
    setAuthToken(q.get('token'));
    const redirect = q.get('redirect') || '/';
    history.replaceState({}, '', '/login');
    await ensureSession();
    navigate(redirect.startsWith('/') && !redirect.startsWith('//') ? redirect : '/', true);
    return;
  }

  const setup = AUTH_META.setupAvailable;
  $('#loginEyebrow').textContent = setup ? 'Create admin' : 'Sign in';
  $('#loginTitle').textContent = setup ? 'Set up SORTIE' : 'Welcome back';
  $('#loginSub').textContent = setup
    ? 'This instance has no users yet. Create the first admin account.'
    : 'Use your username and password, or continue with SSO.';
  $('#loginSubmit').textContent = setup ? 'Create admin' : 'Sign in';

  const sso = (AUTH_META.providers || []).find((p) => p.id !== 'password');
  const ssoBox = $('#loginSso');
  if (sso) {
    ssoBox.classList.remove('hidden');
    const redirect = q.get('redirect') || '/';
    $('#oidcStartBtn').textContent = 'Continue with ' + (sso.name || 'SSO');
    $('#oidcStartBtn').href = '/api/v1/auth/oidc/start?redirect=' + encodeURIComponent(redirect);
  } else {
    ssoBox.classList.add('hidden');
  }
}

async function route() {
  if (location.pathname === '/login' || location.pathname === '/login/') {
    await renderLogin();
    return;
  }

  if (AUTH_META.authRequired && !CURRENT_USER) {
    navigate('/login?redirect=' + encodeURIComponent(location.pathname + location.search), true);
    return;
  }

  if (location.pathname === '/admin' || location.pathname === '/admin/') {
    if (!CURRENT_USER && AUTH_META.multiUser) {
      navigate('/login?redirect=' + encodeURIComponent(location.pathname + location.hash), true);
      return;
    }
    showView('admin');
    $('#title').textContent = 'Sorties';
    if ($('#subtitle').firstChild) $('#subtitle').firstChild.textContent = 'Settings ';
    document.title = 'Sorties — settings';
    await renderAdmin();
    focusAdminSection(location.hash);
    return;
  }

  if (location.pathname === '/docs' || location.pathname === '/docs/') {
    showView('docs');
    $('#title').textContent = 'Sorties';
    if ($('#subtitle').firstChild) $('#subtitle').firstChild.textContent = 'Handbook ';
    document.title = 'Sorties — docs';
    return;
  }

  const slug = slugFromPath(location.pathname);

  if (!slug) {
    showView('home');
    $('#title').textContent = 'Sorties';
    if ($('#subtitle').firstChild) $('#subtitle').firstChild.textContent = 'Every sortie, and what needs attention ';
    document.title = 'Sorties';
    await renderHome();
    return;
  }

  if (!PROJECTS.some((p) => p.slug === slug)) {
    history.replaceState({}, '', '/');
    showView('home');
    await renderHome('No sortie called "' + slug + '".');
    return;
  }

  CURRENT_SLUG = slug;
  localStorage.setItem('tracker.project', slug);
  showView('project');
  renderProjectSwitcher();
  await refresh();
  openFromQuery();
}

// A deep link carries ?task=T22 or ?risk=R6. Open it once the project's state
// is loaded, then drop the parameter so closing the dialog does not leave the
// URL claiming something is open.
function openFromQuery() {
  const q = new URLSearchParams(location.search);
  const taskId = q.get('task');
  const riskId = q.get('risk');
  if (!taskId && !riskId) return;
  history.replaceState({}, '', location.pathname);

  if (taskId) {
    const t = STATE.tasks.find((x) => x.id === taskId);
    if (t) return openTaskDialog(t);
    return alert('Objective ' + taskId + ' is no longer in this sortie.');
  }
  const r = STATE.risks.find((x) => x.id === riskId);
  if (r) return openRiskDialog(r);
  alert('Hazard ' + riskId + ' is no longer in this sortie.');
}

function wireRouter() {
  window.addEventListener('popstate', () => { route(); });

  // Let modified clicks (new tab, download) behave natively.
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-route]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(a.getAttribute('href'));
  });

  $('#homeLink').addEventListener('click', (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate('/');
  });

  $('#homeNewProject').addEventListener('click', () => {
    $('#projectsDlg').showModal();
    const name = $('#newProjectName');
    if (name) name.focus();
  });
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

const RUNWAY_DAYS = 14;

function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }

function daysBetween(aISO, bISO) {
  return Math.round((new Date(bISO + 'T00:00:00') - new Date(aISO + 'T00:00:00')) / 86400000);
}

function fmtDay(iso) {
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function relDue(iso, today) {
  const n = daysBetween(today, iso);
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n < 0) return Math.abs(n) + 'd late';
  return 'in ' + n + 'd';
}

// A stat tile. `tone` drives the value colour so the numbers that matter read
// first without needing an icon or a chart.
function statTile(label, value, tone) {
  return el('div', { class: 'statTile' },
    el('div', { class: 'statValue' + (tone ? ' tone-' + tone : '') }, String(value)),
    el('div', { class: 'statLabel' }, label));
}

function taskLine(item, today, kind) {
  const late = item.due && item.due < today;
  // Deep-link to the item itself. Linking only to the project meant clicking a
  // specific risk dumped you on the project page with no indication which one
  // you had asked for.
  const href = '/p/' + item.slug + '?' + (kind === 'risk' ? 'risk=' : 'task=') + encodeURIComponent(item.id);
  return el('a', { class: 'attnRow', href, 'data-route': '1', title: 'Open ' + item.id + ' in ' + item.project },
    el('span', { class: 'attnDot', style: 'background:' + (item.color || 'var(--accent)') }),
    el('span', { class: 'attnId' }, item.id),
    el('span', { class: 'attnTitle' }, item.title || item.risk || ''),
    el('span', { class: 'attnProject' }, item.project),
    el('span', { class: 'attnMeta' + (late ? ' tone-late' : '') },
      item.due ? relDue(item.due, today) : (item.impact ? item.impact + ' impact' : ''))
  );
}

function attentionBlock(title, payload, today, emptyCopy, kind) {
  const box = el('div', { class: 'attnBlock' });
  const head = el('div', { class: 'attnHead' },
    el('span', { class: 'eyebrow' }, title),
    el('span', { class: 'attnCount' }, String(payload.total)));
  box.append(head);
  if (!payload.total) {
    box.append(el('p', { class: 'attnEmpty' }, emptyCopy));
    return box;
  }
  payload.items.forEach((it) => box.append(taskLine(it, today, kind)));
  if (payload.total > payload.items.length) {
    box.append(el('p', { class: 'attnMore' }, 'and ' + (payload.total - payload.items.length) + ' more'));
  }
  return box;
}

// The runway: every dated open task placed on a 14-day grid, with everything
// already late collected in a bucket to the left of "today". This is the one
// view that answers "what is actually coming at me" without reading a table.
function renderRunway(ov) {
  const wrap = $('#homeRunway');
  wrap.innerHTML = '';

  const dated = [];
  for (const it of ov.attention.overdue.items) dated.push(it);
  for (const it of ov.attention.dueSoon.items) dated.push(it);

  const days = [];
  for (let i = 0; i < RUNWAY_DAYS; i++) days.push(addDays(ov.today, i));

  const inWindow = dated.filter((t) => t.due >= ov.today && t.due <= days[days.length - 1]);
  const lateCount = ov.totals.overdue;

  if (!lateCount && !inWindow.length) {
    wrap.append(el('div', { class: 'runway runwayEmpty' },
      el('span', { class: 'eyebrow' }, 'Next ' + RUNWAY_DAYS + ' days'),
      el('p', { class: 'attnEmpty' }, 'Nothing due in the next ' + RUNWAY_DAYS + ' days.')));
    return;
  }

  const grid = el('div', { class: 'runwayGrid' });
  grid.style.gridTemplateColumns = 'auto repeat(' + RUNWAY_DAYS + ', 1fr)';

  const lateCell = el('div', { class: 'runwayLate' + (lateCount ? ' has' : '') },
    el('div', { class: 'runwayLateNum' }, String(lateCount)),
    el('div', { class: 'runwayLateLabel' }, 'late'));
  grid.append(lateCell);

  days.forEach((d, i) => {
    const col = el('div', { class: 'runwayCol' + (i === 0 ? ' isToday' : '') });
    const marks = el('div', { class: 'runwayMarks' });
    inWindow.filter((t) => t.due === d).forEach((t) => {
      marks.append(el('a', {
        class: 'runwayMark pri-' + (t.priority || 'medium'),
        href: '/p/' + t.slug + '?task=' + encodeURIComponent(t.id),
        'data-route': '1',
        title: t.id + ' · ' + t.title + ' · ' + t.project + ' · due ' + d,
      }));
    });
    col.append(marks);
    col.append(el('div', { class: 'runwayDay' }, i === 0 ? 'today' : (i % 2 === 0 ? fmtDay(d).replace(/^\w+ /, '') : '')));
    grid.append(col);
  });

  wrap.append(el('div', { class: 'runway' },
    el('div', { class: 'runwayHead' },
      el('span', { class: 'eyebrow' }, 'Next ' + RUNWAY_DAYS + ' days'),
      el('span', { class: 'runwayLegend' }, 'one mark per dated open objective')),
    grid));
}

function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00');
  d.setDate(d.getDate() + n);
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function projectTile(p) {
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  const bar = el('div', { class: 'progress' }, el('div', { class: 'progressFill', style: 'width:' + pct + '%' }));
  const flags = el('div', { class: 'tileFlags' });
  if (p.overdue) flags.append(el('span', { class: 'flag tone-late' }, p.overdue + ' late'));
  if (p.blocked) flags.append(el('span', { class: 'flag tone-blocked' }, p.blocked + ' blocked'));
  if (p.openRisks) flags.append(el('span', { class: 'flag' }, plural(p.openRisks, 'hazard')));
  if (!flags.childNodes.length) flags.append(el('span', { class: 'flag tone-ok' }, 'on track'));

  return el('a', { class: 'projectTile' + (p.archived ? ' isArchived' : ''), href: '/p/' + p.slug, 'data-route': '1' },
    el('div', { class: 'tileTop' },
      el('span', { class: 'tileSwatch', style: 'background:' + (p.color || 'var(--accent)') }),
      el('span', { class: 'tileName' }, p.name),
      p.archived ? el('span', { class: 'tileArchived' }, 'archived') : ''),
    el('div', { class: 'tileNums' },
      el('span', { class: 'tileBig' }, p.done + '/' + p.total),
      el('span', { class: 'tilePct' }, pct + '%')),
    bar,
    flags
  );
}

async function renderHome(notice) {
  const ov = await api('GET', 'overview?horizonDays=' + RUNWAY_DAYS + '&limit=8');

  // Headline states the situation instead of greeting the user.
  const t = ov.totals;
  const head = $('#homeHeadline');
  const sub = $('#homeSubline');
  if (!t.projects) {
    head.textContent = 'No sorties yet';
    sub.textContent = 'Create one to start tracking work.';
  } else if (t.overdue) {
    head.textContent = plural(t.overdue, 'objective') + ' overdue';
    sub.textContent = plural(t.open, 'objective') + ' open across ' + plural(t.projects, 'sortie') + '.';
  } else if (t.blocked) {
    head.textContent = 'Nothing overdue, ' + plural(t.blocked, 'objective') + ' blocked';
    sub.textContent = plural(t.open, 'objective') + ' open across ' + plural(t.projects, 'sortie') + '.';
  } else {
    head.textContent = 'Nothing overdue';
    sub.textContent = plural(t.open, 'objective') + ' open across ' + plural(t.projects, 'sortie') + '.';
  }
  if (notice) sub.textContent = notice + ' ' + sub.textContent;

  const stats = $('#homeStats');
  stats.innerHTML = '';
  stats.append(
    statTile('Sorties', t.projects),
    statTile('Open objectives', t.open),
    statTile('Overdue', t.overdue, t.overdue ? 'late' : 'ok'),
    statTile('Blocked', t.blocked, t.blocked ? 'blocked' : 'ok'),
    statTile('Open hazards', t.openRisks, t.openRisks ? 'warn' : 'ok'),
    statTile('Done', t.done, 'ok')
  );

  renderRunway(ov);

  const attn = $('#homeAttention');
  attn.innerHTML = '';
  const cols = el('div', { class: 'attnGrid' });
  cols.append(attentionBlock('Overdue', ov.attention.overdue, ov.today, 'Nothing is late.', 'task'));
  cols.append(attentionBlock('Due in ' + RUNWAY_DAYS + ' days', ov.attention.dueSoon, ov.today, 'Nothing due soon.', 'task'));
  cols.append(attentionBlock('Blocked', ov.attention.blocked, ov.today, 'Nothing is blocked.', 'task'));
  cols.append(attentionBlock('Open hazards', ov.attention.risks, ov.today, 'No open hazards.', 'risk'));
  attn.append(cols);

  const grid = $('#homeProjectGrid');
  grid.innerHTML = '';
  if (!ov.projects.length) {
    grid.append(el('p', { class: 'attnEmpty' }, 'No sorties yet. Create one to start tracking work.'));
  } else {
    ov.projects.forEach((p) => grid.append(projectTile(p)));
  }
}

// ---------------------------------------------------------------------------
// Tags
//
// The vocabulary is closed: a task can only carry tags registered globally or
// in its project. So the dialog offers the vocabulary rather than a text box --
// you cannot typo a tag into existence any more, which is what produced 44
// distinct tags across 67 tasks with 18 used exactly once.
// ---------------------------------------------------------------------------


// A tag's namespace is the part before the first colon. Rendering the prefix
// recessed means "si:sosi" parses as category + name at a glance, without
// needing a separate column or a legend.
function tagParts(name) {
  const i = String(name).indexOf(':');
  if (i <= 0) return { ns: null, label: String(name) };
  return { ns: String(name).slice(0, i), label: String(name).slice(i + 1) };
}

function tagChipContent(name) {
  const { ns, label } = tagParts(name);
  if (!ns) return [document.createTextNode(name)];
  return [el('span', { class: 'chipNs' }, ns + ':'), document.createTextNode(label)];
}

/** Group tags by namespace; un-namespaced ones come last under a null key. */
function groupByNamespace(tags) {
  const groups = new Map();
  tags.forEach((t) => {
    const ns = tagParts(t.name).ns;
    if (!groups.has(ns)) groups.set(ns, []);
    groups.get(ns).push(t);
  });
  return [...groups.entries()].sort((a, b) => {
    if (a[0] === null) return 1;          // plain tags last
    if (b[0] === null) return -1;
    return a[0].localeCompare(b[0]);
  });
}

const MAX_TAGS = 4;

async function loadVocabulary() {
  try {
    VOCAB = await papi('GET', 'tags');
  } catch (err) {
    VOCAB = { tags: [] };
    console.warn('could not load tag vocabulary:', err.message);
  }
  try {
    PEOPLE = (await api('GET', 'people')).people;
  } catch (err) {
    PEOPLE = [];
    console.warn('could not load the assignee roster:', err.message);
  }
}

// Assignees are a registry, not free text, and the field is routinely plural.
// The stored value is a canonical sorted join, which the server produces -- we
// just send the set.
const OWNER_SEP = ' + ';
const splitOwner = (v) => String(v || '').split(/\s*\+\s*/).map((x) => x.trim()).filter(Boolean);

function renderOwnerPicker() {
  const wrap = $('#taskOwnerPicker');
  if (!wrap) return;
  wrap.innerHTML = '';
  const count = $('#ownerCount');
  if (count) count.textContent = editingOwners.length ? editingOwners.length + ' selected' : 'unassigned';

  if (!PEOPLE.length) {
    wrap.append(el('span', { class: 'muted' }, 'Nobody registered yet. Add someone below.'));
    return;
  }
  const chosen = new Set(editingOwners.map((x) => x.toLowerCase()));
  PEOPLE.forEach((p) => {
    const on = chosen.has(p.name.toLowerCase());
    const chip = el('button', {
      type: 'button',
      class: 'tagChip' + (on ? ' isOn' : ''),
      title: (p.description ? p.description + ' — ' : '') + p.tasks + ' objective' + (p.tasks === 1 ? '' : 's'),
    }, p.name);
    chip.onclick = () => {
      if (on) editingOwners = editingOwners.filter((x) => x.toLowerCase() !== p.name.toLowerCase());
      else editingOwners.push(p.name);
      renderOwnerPicker();
    };
    wrap.append(chip);
  });
}

async function addPersonFromPicker() {
  const input = $('#newPersonName');
  const name = input.value.trim();
  if (!name) { input.focus(); return; }
  try {
    await api('POST', 'people', { name });
    input.value = '';
    await loadVocabulary();
    editingOwners.push(name);
    renderOwnerPicker();
  } catch (err) { alert(err.message); }
}

function renderTagPicker() {
  const wrap = $('#taskTagPicker');
  if (!wrap) return;
  wrap.innerHTML = '';
  const count = $('#taskTagCount');
  if (count) {
    count.textContent = editingTags.length + '/' + MAX_TAGS;
    count.classList.toggle('atLimit', editingTags.length >= MAX_TAGS);
  }

  const chosenKeys = new Set(editingTags.map((t) => t.toLowerCase()));
  const all = VOCAB.tags || [];
  if (!all.length) {
    wrap.append(el('span', { class: 'muted' }, 'No tags defined yet. Add one below.'));
    $('#tagShowAll').classList.add('hidden');
    return;
  }

  const q = tagFilterText.trim().toLowerCase();
  const matches = q ? all.filter((t) => t.name.toLowerCase().includes(q)) : all;

  // Always show what is selected, whatever the cap or filter -- hiding a
  // selected tag would make the n/4 counter look wrong.
  let shown;
  if (q || tagShowAll) {
    shown = matches;
  } else {
    const selected = all.filter((t) => chosenKeys.has(t.name.toLowerCase()));
    const rest = matches.filter((t) => !chosenKeys.has(t.name.toLowerCase())).slice(0, TAG_VISIBLE_CAP);
    const seen = new Set();
    shown = [...selected, ...rest].filter((t) => !seen.has(t.name) && seen.add(t.name));
  }

  groupByNamespace(shown).forEach(([ns, items]) => {
    // Always emit the label cell, even when empty, so wrapped chips stay in
    // their column instead of sliding under the label.
    const group = el('div', { class: 'tagGroup' });
    group.append(el('span', { class: 'tagGroupLabel' }, ns || '·'));
    const chips = el('div', { class: 'tagGroupChips' });
    items.forEach((t) => {
      const on = chosenKeys.has(t.name.toLowerCase());
      const full = !on && editingTags.length >= MAX_TAGS;
      const chip = el('button', {
        type: 'button',
        class: 'tagChip' + (on ? ' isOn' : '') + (t.scope === 'global' ? ' isGlobal' : '') + (full ? ' isFull' : ''),
        title: (t.description ? t.description + ' — ' : '') +
          (t.scope === 'global' ? 'available to all sorties' : 'this sortie only') +
          ' · used by ' + t.uses + ' objective' + (t.uses === 1 ? '' : 's'),
      });
      tagChipContent(t.name).forEach((n) => chip.append(n));
      if (full) chip.disabled = true;
      chip.onclick = () => {
        if (on) editingTags = editingTags.filter((x) => x.toLowerCase() !== t.name.toLowerCase());
        else if (editingTags.length < MAX_TAGS) editingTags.push(t.name);
        renderTagPicker();
      };
      chips.append(chip);
    });
    group.append(chips);
    wrap.append(group);
  });

  if (q && !shown.length) wrap.append(el('span', { class: 'muted' }, 'No tag matches “' + tagFilterText.trim() + '”.'));

  const more = $('#tagShowAll');
  const hidden = all.length - shown.length;
  if (q) {
    more.classList.add('hidden');
  } else if (tagShowAll) {
    more.classList.remove('hidden');
    more.textContent = 'Show fewer';
  } else if (hidden > 0) {
    more.classList.remove('hidden');
    more.textContent = 'Show all ' + all.length + ' tags (' + hidden + ' more)';
  } else {
    more.classList.add('hidden');
  }
}

async function addTagFromPicker() {
  const input = $('#newTagName');
  const name = input.value.trim();
  if (!name) { input.focus(); return; }
  const scope = $('#newTagScope').value;
  try {
    // Global tags are shared, so they are registered once at the top level;
    // project tags live in the project document.
    if (scope === 'global') await api('POST', 'tags', { name });
    else await papi('POST', 'tags', { name });
    input.value = '';
    await loadVocabulary();
    if (editingTags.length < MAX_TAGS) editingTags.push(name);
    renderTagPicker();
  } catch (err) {
    alert(err.message);
  }
}

// ---------------------------------------------------------------------------
// Moving a task to another project
//
// Ids, workstreams, milestones and tags are all project-scoped, so a transfer
// is never a straight copy: the server re-points what it can by name and drops
// what it cannot. It reports both, and we tell the user rather than letting
// them discover a silently emptied field later.
// ---------------------------------------------------------------------------

function renderMoveTargets() {
  const sel = $('#taskMoveTarget');
  const wrap = $('#taskMoveWrap');
  if (!sel || !wrap) return;
  const others = PROJECTS.filter((p) => p.slug !== CURRENT_SLUG && !p.archived);
  // Nothing to move to, and no task yet to move: hide the whole control.
  wrap.classList.toggle('hidden', others.length === 0 || !editingTaskId);
  sel.innerHTML = '';
  others.forEach((p) => sel.append(el('option', { value: p.slug }, p.name)));
}

async function transferTask(mode) {
  const target = $('#taskMoveTarget').value;
  if (!editingTaskId || !target) return;
  const targetName = PROJECTS.find((p) => p.slug === target)?.name || target;
  const verb = mode === 'copy' ? 'Copy' : 'Move';
  if (!confirm(`${verb} ${editingTaskId} to "${targetName}"?`)) return;
  try {
    const r = await papi('POST', 'tasks/' + editingTaskId + '/transfer', { target, mode });
    const lost = [];
    if (r.report.clearedWorkstream) lost.push(`workstream "${r.report.clearedWorkstream}"`);
    if (r.report.clearedMilestone) lost.push(`milestone "${r.report.clearedMilestone}"`);
    if (r.report.droppedTags.length) lost.push(`tags ${r.report.droppedTags.join(', ')}`);
    $('#taskDlg').close();
    if (mode === 'move') await refresh(); else await refresh();
    alert(
      `${verb === 'Copy' ? 'Copied' : 'Moved'} to "${targetName}" as ${r.task.id}.` +
      (lost.length ? `\n\nNot carried over (they do not exist there): ${lost.join('; ')}.` : '')
    );
  } catch (err) {
    alert(err.message);
  }
}

// ---------------------------------------------------------------------------
// Administration
//
// Adding a tag was possible from the task dialog, but deleting, renaming,
// promoting and demoting were API-only. Both scopes live on one page because
// promote/demote is a transfer between them.
// ---------------------------------------------------------------------------

let adminSlug = null;

function adminActions(actions) {
  const td = el('td', { class: 'right adminActions' });
  actions.forEach(([label, fn, danger]) => {
    const b = el('button', { class: 'linkish' + (danger ? ' rowDanger' : '') }, label);
    b.onclick = fn;
    td.append(b);
  });
  return td;
}

/** Wrap an admin mutation so the API's refusal text reaches the user. */
async function adminDo(fn) {
  try { await fn(); await renderAdmin(); } catch (err) { alert(err.message); }
}

function tagRow(t, scope) {
  const path = scope === 'global'
    ? 'tags/' + encodeURIComponent(t.name)
    : 'projects/' + adminSlug + '/tags/' + encodeURIComponent(t.name);
  // `method` may carry a query string ("DELETE?force=true"); split it back out.
  const call = (methodAndQuery, body) => {
    const [method, query] = String(methodAndQuery).split('?');
    return api(method, path + (query ? '?' + query : ''), body);
  };

  const actions = [
    ['Rename', () => {
      const next = prompt('Rename "' + t.name + '" to:\n\nEvery task carrying it is retagged. Renaming onto an existing tag merges the two.', t.name);
      if (next && next.trim() && next.trim() !== t.name) adminDo(() => call('PATCH', { name: next.trim() }));
    }],
    ['Describe', () => {
      const next = prompt('Description for "' + t.name + '":', t.description || '');
      if (next !== null) adminDo(() => call('PATCH', { description: next.trim() }));
    }],
  ];
  if (scope === 'project') {
    actions.push(['Promote', () => {
      if (confirm('Make "' + t.name + '" available to every project?')) adminDo(() => call('PATCH', { scope: 'global' }));
    }]);
  } else {
    actions.push(['Demote', () => {
      if (!adminSlug) return alert('Choose a project below first — a demoted tag has to land somewhere.');
      if (confirm('Move "' + t.name + '" out of the universal list and into "' + adminSlug + '" only?'))
        adminDo(() => call('PATCH', { scope: 'project', slug: adminSlug }));
    }]);
  }
  actions.push(['Delete', () => {
    // In use, deleting cascades: say exactly what it will do rather than
    // refusing and leaving the user to work out the route.
    const n = t.uses;
    const msg = n
      ? 'Delete "' + t.name + '"?\n\nIt is on ' + n + ' task' + (n === 1 ? '' : 's') +
        '. The tag will be removed from ' + (n === 1 ? 'that task' : 'those tasks') + ' and then deleted.\n\n' +
        'The task' + (n === 1 ? '' : 's') + ' will not be deleted.'
      : 'Delete "' + t.name + '"?\n\nNothing is using it.';
    if (confirm(msg)) adminDo(() => call('DELETE' + (n ? '?force=true' : '')));
  }, true]);

  const chip = el('span', { class: 'tagChip isOn adminChip' });
  tagChipContent(t.name).forEach((n) => chip.append(n));
  return el('tr', {},
    el('td', {}, chip),
    el('td', { class: 'muted' }, t.description || ''),
    el('td', { class: 'right adminNum' }, String(t.uses)),
    adminActions(actions));
}

// A category header row per namespace, so a long vocabulary is scannable by
// the dimension the colon already encodes.
function appendGrouped(tbody, tags, scope) {
  groupByNamespace(tags).forEach(([ns, items]) => {
    const total = items.reduce((n, t) => n + t.uses, 0);
    tbody.append(el('tr', { class: 'adminGroup' },
      el('td', { colspan: '3' },
        el('span', { class: 'adminGroupName' }, ns ? ns + ':' : 'uncategorised'),
        el('span', { class: 'adminGroupMeta' }, items.length + ' tag' + (items.length === 1 ? '' : 's'))),
      el('td', { class: 'right adminGroupMeta' }, total + ' use' + (total === 1 ? '' : 's'))));
    items.forEach((t) => tbody.append(tagRow(t, scope)));
  });
}

function isInstanceAdmin() {
  return Boolean(CURRENT_USER && CURRENT_USER.role === 'admin');
}

function focusAdminSection(hash) {
  const id = (hash || '').replace(/^#/, '');
  if (id === 'organization') {
    const org = $('#adminOrgBlock');
    if (org && !org.classList.contains('hidden')) org.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (id === 'appearance') {
    const a = $('#adminAppearanceSection');
    if (a) a.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

async function renderAdmin() {
  if (!PROJECTS.length) await loadProjects();
  if (!adminSlug || !PROJECTS.some((p) => p.slug === adminSlug)) {
    adminSlug = CURRENT_SLUG || (PROJECTS.find((p) => !p.archived) || PROJECTS[0] || {}).slug || null;
  }

  const admin = isInstanceAdmin();
  $('#adminOrgBlock').classList.toggle('hidden', !admin);
  $('#adminClassRow').classList.toggle('hidden', !admin);
  $('#adminClassPreviewRow').classList.toggle('hidden', !admin);
  $('#adminPageTitle').textContent = admin ? 'Organization & Appearance' : 'Appearance';
  $('#adminPageSub').textContent = admin
    ? 'Your accent, plus instance-wide users, membership, tags and assignees.'
    : 'Your accent color. Organization settings are limited to instance admins.';
  $('#adminAppearanceScope').textContent = CURRENT_USER ? 'your account' : 'this instance';
  $('#adminAccentHelp').textContent = CURRENT_USER
    ? 'Buttons, links, tags and the mark. Saved for your account only.'
    : 'Buttons, links, tags and the mark. Stored on the server for this instance.';

  renderAppearance();
  if (!admin) return;

  await renderAdminUsersAndMembers();

  const sel = $('#adminProject');
  sel.innerHTML = '';
  PROJECTS.forEach((p) => sel.append(el('option', { value: p.slug }, p.name)));
  sel.value = adminSlug || '';

  // Universal tags
  const globals = await api('GET', 'tags');
  $('#adminGlobalCount').textContent = globals.total + ' universal';
  const gt = $('#adminGlobalTags');
  gt.innerHTML = '';
  if (!globals.tags.length) gt.append(el('tr', {}, el('td', { colspan: '4', class: 'muted' }, 'No universal tags.')));
  appendGrouped(gt, globals.tags, 'global');

  // Project tags — only this project's own, since the globals are listed above.
  const pt = $('#adminProjectTags');
  pt.innerHTML = '';
  if (adminSlug) {
    const vocab = await api('GET', 'projects/' + adminSlug + '/tags');
    const own = vocab.tags.filter((t) => t.scope === 'project');
    if (!own.length) pt.append(el('tr', {}, el('td', { colspan: '4', class: 'muted' }, 'No tags scoped to this sortie.')));
    appendGrouped(pt, own, 'project');
  }

  // Assignees
  const roster = await api('GET', 'people');
  $('#adminPeopleCount').textContent = roster.total + ' registered';
  const pl = $('#adminPeople');
  pl.innerHTML = '';
  if (!roster.people.length) pl.append(el('tr', {}, el('td', { colspan: '3', class: 'muted' }, 'Nobody registered.')));
  roster.people.forEach((p) => pl.append(el('tr', {},
    el('td', {}, p.name),
    el('td', { class: 'right adminNum' }, String(p.tasks)),
    adminActions([['Remove', () => {
      // Same shape as deleting a tag in use: say what it will do, then do it.
      const n = p.tasks;
      const msg = n
        ? 'Remove "' + p.name + '" from the roster?\n\nThey are assigned to ' + n + ' task' +
          (n === 1 ? '' : 's') + '. They will be unassigned from ' + (n === 1 ? 'it' : 'them') +
          ' and then removed.\n\nAnyone sharing those tasks stays assigned, and no task is deleted.'
        : 'Remove "' + p.name + '" from the roster?\n\nThey hold no tasks.';
      if (confirm(msg)) {
        adminDo(() => api('DELETE', 'people/' + encodeURIComponent(p.name) +
                                    (n ? '?force=true' : '')));
      }
    }, true]]))));
}

async function renderAdminUsersAndMembers() {
  const multi = Boolean(AUTH_META.multiUser);
  if (!multi || !isInstanceAdmin()) return;

  let users = [];
  try {
    users = (await api('GET', 'users')).users || [];
  } catch (err) {
    users = [];
    console.warn('could not list users:', err.message);
  }
  $('#adminUsersCount').textContent = users.length + ' account' + (users.length === 1 ? '' : 's');
  const tb = $('#adminUsers');
  tb.innerHTML = '';
  if (!users.length) {
    tb.append(el('tr', {}, el('td', { colspan: '3', class: 'muted' }, 'No users yet.')));
  }
  users.forEach((u) => {
    const label = u.displayName && u.displayName !== u.username
      ? u.displayName + ' (' + u.username + ')'
      : u.username;
    const self = CURRENT_USER && CURRENT_USER.id === u.id;
    const actions = [];
    if (!self) {
      actions.push(['Delete', () => {
        if (confirm('Delete user "' + u.username + '"?\n\nTheir sortie memberships are removed.')) {
          adminDo(() => api('DELETE', 'users/' + encodeURIComponent(u.id)));
        }
      }, true]);
    }
    tb.append(el('tr', {},
      el('td', {}, label + (self ? ' · you' : '')),
      el('td', {}, u.role),
      actions.length ? adminActions(actions) : el('td', { class: 'right muted' }, '—')));
  });

  const memberUser = $('#adminMemberUser');
  memberUser.innerHTML = '';
  memberUser.append(el('option', { value: '' }, 'Select user…'));
  users.forEach((u) => {
    memberUser.append(el('option', { value: u.username },
      (u.displayName || u.username) + ' (' + u.username + ')'));
  });

  const mb = $('#adminMembers');
  mb.innerHTML = '';
  if (!adminSlug) {
    mb.append(el('tr', {}, el('td', { colspan: '3', class: 'muted' }, 'No sortie selected.')));
    return;
  }
  try {
    const { members } = await api('GET', 'projects/' + adminSlug + '/members');
    if (!members.length) {
      mb.append(el('tr', {}, el('td', { colspan: '3', class: 'muted' }, 'No members yet.')));
      return;
    }
    members.forEach((m) => {
      const label = m.displayName && m.displayName !== m.username
        ? m.displayName + ' (' + m.username + ')'
        : m.username;
      const roleSel = el('select', { class: 'adminRoleSelect', title: 'Project role' });
      ['owner', 'editor', 'viewer'].forEach((r) => {
        roleSel.append(el('option', { value: r }, r));
      });
      roleSel.value = m.role;
      roleSel.onchange = () => {
        adminDo(() => api('PATCH', 'projects/' + adminSlug + '/members/' + encodeURIComponent(m.userId), {
          role: roleSel.value,
        }));
      };
      mb.append(el('tr', {},
        el('td', {}, label),
        el('td', {}, roleSel),
        adminActions([['Remove', () => {
          if (confirm('Remove "' + m.username + '" from this sortie?')) {
            adminDo(() => api('DELETE', 'projects/' + adminSlug + '/members/' + encodeURIComponent(m.userId)));
          }
        }, true]])));
    });
  } catch (err) {
    mb.append(el('tr', {}, el('td', { colspan: '3', class: 'muted' }, err.message)));
  }
}

/** Paint the Appearance controls from SETTINGS. */
function renderAppearance() {
  if (!SETTINGS) return;
  const { accent } = SETTINGS.settings;
  const c = SETTINGS.settings.classification;

  $('#setAccent').value = accent;
  $('#accentHex').textContent = accent;
  $('#accentReset').classList.toggle('hidden', accent === SETTINGS.defaults.accent);

  const box = $('#accentSwatches');
  box.innerHTML = '';
  ACCENT_PRESETS.forEach((hex) => {
    const b = el('button', {
      type: 'button',
      class: 'swatch' + (hex === accent ? ' active' : ''),
      style: 'background:' + hex,
      title: hex === SETTINGS.defaults.accent ? hex + ' (default)' : hex,
      'aria-label': 'Use accent ' + hex,
    });
    b.onclick = () => saveSettings({ accent: hex });
    box.append(b);
  });

  const lvl = $('#setClassLevel');
  lvl.innerHTML = '';
  SETTINGS.levels.forEach((l) => lvl.append(el('option', { value: l.id }, l.label)));
  lvl.value = c.level;
  $('#setClassOn').checked = c.enabled;
  $('#setClassCaveat').value = c.caveat;

  const pv = $('#classPreview');
  pv.className = 'classPreview' + (c.enabled ? '' : ' off');
  if (c.enabled) {
    pv.textContent = SETTINGS.resolved.classification.banner;
    pv.style.background = SETTINGS.resolved.classification.color;
    pv.style.color = SETTINGS.resolved.classification.text;
  } else {
    pv.textContent = 'Off — no marking is shown.';
    pv.style.background = '';
    pv.style.color = '';
  }
}

async function saveSettings(patch) {
  try {
    applySettings(await api('PATCH', 'settings', patch));
    renderAppearance();
  } catch (err) {
    alert(err.message);
    renderAppearance();   // snap the controls back to what the server kept
  }
}

function wireAppearance() {
  // "change", not "input": a colour picker fires continuously while the
  // cursor is dragged, and each one would be a write.
  $('#setAccent').addEventListener('change', (e) => saveSettings({ accent: e.target.value }));
  // Live locally while dragging, so the whole page previews the colour.
  $('#setAccent').addEventListener('input', (e) => {
    document.documentElement.style.setProperty('--accent', e.target.value);
    document.documentElement.setAttribute('data-accent', '');
    $('#accentHex').textContent = e.target.value;
  });
  $('#accentReset').addEventListener('click', () => saveSettings({ accent: '' }));

  $('#setClassOn').addEventListener('change', (e) =>
    saveSettings({ classification: { enabled: e.target.checked } }));
  $('#setClassLevel').addEventListener('change', (e) =>
    saveSettings({ classification: { level: e.target.value } }));
  const caveat = $('#setClassCaveat');
  const saveCaveat = () => {
    if (!SETTINGS) return;
    if (caveat.value.trim().toUpperCase() === SETTINGS.settings.classification.caveat) return;
    saveSettings({ classification: { caveat: caveat.value } });
  };
  caveat.addEventListener('blur', saveCaveat);
  caveat.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); caveat.blur(); } });
}

function wireAdmin() {
  $('#adminProject').addEventListener('change', (e) => { adminSlug = e.target.value; renderAdmin(); });
  const add = (inputId, run) => {
    const go = () => {
      const v = $(inputId).value.trim();
      if (!v) return $(inputId).focus();
      adminDo(async () => { await run(v); $(inputId).value = ''; });
    };
    return go;
  };
  const gTag = add('#adminNewGlobalTag', (name) => api('POST', 'tags', { name }));
  const pTag = add('#adminNewProjectTag', (name) => {
    if (!adminSlug) throw new Error('Choose a sortie first.');
    return api('POST', 'projects/' + adminSlug + '/tags', { name });
  });
  const person = add('#adminNewPerson', (name) => api('POST', 'people', { name }));

  $('#adminAddGlobalTag').addEventListener('click', gTag);
  $('#adminAddProjectTag').addEventListener('click', pTag);
  $('#adminAddPerson').addEventListener('click', person);
  [['#adminNewGlobalTag', gTag], ['#adminNewProjectTag', pTag], ['#adminNewPerson', person]]
    .forEach(([id, fn]) => $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); fn(); }
    }));

  $('#adminAddUser').addEventListener('click', () => {
    const username = $('#adminNewUsername').value.trim();
    const password = $('#adminNewPassword').value;
    const displayName = $('#adminNewDisplayName').value.trim();
    const role = $('#adminNewUserRole').value;
    if (!username) return $('#adminNewUsername').focus();
    if (!password) return $('#adminNewPassword').focus();
    adminDo(async () => {
      await api('POST', 'users', { username, password, displayName: displayName || undefined, role });
      $('#adminNewUsername').value = '';
      $('#adminNewPassword').value = '';
      $('#adminNewDisplayName').value = '';
      $('#adminNewUserRole').value = 'member';
    });
  });
  $('#adminAddMember').addEventListener('click', () => {
    if (!adminSlug) return alert('Choose a sortie first.');
    const username = $('#adminMemberUser').value;
    const role = $('#adminMemberRole').value;
    if (!username) return $('#adminMemberUser').focus();
    adminDo(() => api('POST', 'projects/' + adminSlug + '/members', { username, role }));
  });
}
