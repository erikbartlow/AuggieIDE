'use strict';

const $ = id => document.getElementById(id);
const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const basename = value => String(value).split(/[\\/]/).pop();
const key = (prefix, value) => prefix + ':' + value;
const stored = name => localStorage.getItem('auggie-' + name);
const store = (name, value) => localStorage.setItem('auggie-' + name, value);
let state = { workspaces: [], sessions: [], settings: {}, terminals: [] };
let projectId = stored('workspace');
let sessionId = stored('session');
let currentPanel = 'files';
let tree = new Map();
let expanded = new Set(['']);
let treeSelection = '';
let git = { available: false, changes: [] };
let tabsByProject = new Map();
let selectedByProject = new Map();
let attachments = new Set();
const drafts = new Map();
let quickPurpose = 'open';
let quickSequence = 0;
let searchSequence = 0;
let toastTimer;
let lastRendered = new Map();
let lastStatus;
let lastFileChange;
let lastProject;
let sending = false;
const autoConnectAttempted = new Set();
let commandHistory = [];
let historyPosition = 0;
let actionFile;
const project = () => state.workspaces.find(item => item.id === projectId);
const session = () => state.sessions.find(item => item.id === sessionId);
const tabs = () => {
  if (!tabsByProject.has(projectId)) tabsByProject.set(projectId, new Map());
  return tabsByProject.get(projectId);
};
const activeTab = () => tabs().get(selectedByProject.get(projectId));

function toast(message, error = false) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').className = 'toast' + (error ? ' error' : '');
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, error ? 7500 : 3500);
}

async function api(route, data) {
  const response = await fetch('/api/' + route, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auggie-IDE': '1' }, body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'Request failed.'), { status: response.status });
  return result;
}

const wsApi = (route, data = {}) => api(route, { workspaceId: projectId, ...data });
const sessionApi = (route, data = {}) => api('session/' + route, { id: sessionId, ...data });
const attempt = operation => async (...args) => { try { return await operation(...args); } catch (error) { toast(error.message, true); } };

function setHtml(id, html) {
  if (lastRendered.get(id) === html) return false;
  lastRendered.set(id, html);
  $(id).innerHTML = html;
  return true;
}

function timeLabel(value) {
  if (!value) return '';
  const date = new Date(value);
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function rememberDraft() {
  if (sessionId) drafts.set(sessionId, { prompt: $('prompt').value, attachments: [...attachments] });
}

function activateSession(value) {
  if (sessionId !== value) {
    rememberDraft();
    sessionId = value;
    const draft = drafts.get(value);
    $('prompt').value = draft ? draft.prompt : '';
    attachments = new Set(draft ? draft.attachments : []);
    lastStatus = undefined;
    lastFileChange = undefined;
    lastRendered.delete('chat');
    renderAttachments();
  }
  if (value) store('session', value);
}

function activateProject(value, preferredSession) {
  if (projectId !== value || lastProject !== value) {
    projectId = value;
    store('workspace', value);
    tree = new Map();
    expanded = new Set(['']);
    treeSelection = '';
    git = { available: false, changes: [] };
    commandHistory = [];
    historyPosition = 0;
    $('terminal-command').value = '';
    $('search-query').value = '';
    $('search-results').innerHTML = '';
    lastProject = value;
    const available = state.sessions.filter(item => item.workspaceId === value);
    if (!preferredSession) preferredSession = available.find(item => item.id === sessionId)?.id || available[0]?.id;
    activateSession(preferredSession);
    refreshWorkspace();
    renderEditor();
  } else if (preferredSession) activateSession(preferredSession);
  renderState();
}

function renderState() {
  if (!project()) {
    if (!state.workspaces.length) return;
    projectId = state.workspaces[0].id;
  }
  if (lastProject !== projectId) { activateProject(projectId); return; }
  const item = project();
  if (!session() || session().workspaceId !== projectId) {
    activateSession(state.sessions.find(record => record.workspaceId === projectId)?.id);
  }
  const current = session();
  $('top-project').textContent = item.name;
  $('top-project').title = item.root;
  $('explorer-root').textContent = item.name.toUpperCase();
  $('explorer-root').title = item.root;
  $('status-workspace').textContent = item.root;
  $('session-title').textContent = current?.title || 'New session';
  const filter = $('session-search').value.toLowerCase();
  setHtml('workspaces', state.workspaces.map(record => '<button class="workspace-item ' + (record.id === projectId ? 'active' : '') + '" data-workspace="' + esc(record.id) + '" title="' + esc(record.root) + '"><span class="side-icon">◇</span><span class="item-label">' + esc(record.name) + '</span></button>').join(''));
  const sessions = state.sessions.filter(record => record.workspaceId === projectId && record.title.toLowerCase().includes(filter)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  setHtml('sessions', sessions.length ? sessions.map(record => '<button class="session-item ' + (record.id === sessionId ? 'active' : '') + '" data-session="' + esc(record.id) + '" title="' + esc(record.title) + '"><span class="side-icon">▱</span><span class="item-label">' + esc(record.title) + '</span>' + (record.status !== 'idle' ? '<span class="running-dot"></span>' : '<span class="session-time">' + esc(timeLabel(record.updatedAt)) + '</span>') + '</button>').join('') : '<div class="empty-small">No sessions found</div>');
  const busy = current && current.status !== 'idle';
  $('connection').className = 'connection' + (current?.connected ? ' connected' : '') + (busy ? ' busy' : '');
  $('connection-text').textContent = current?.status === 'connecting' ? 'Connecting…' : current?.connected ? 'Auggie connected' : current?.cliAvailable === false ? 'Auggie CLI unavailable' : 'Connect Auggie';
  $('connection').title = current?.connected ? 'Disconnect this Auggie session' : 'Start the configured Auggie CLI';
  $('status-agent').textContent = current?.connected ? 'Auggie connected' : 'Auggie disconnected';
  const usage = current?.usage;
  const context = usage?.size ? ' · ' + Math.round(usage.used / usage.size * 100) + '% context' : '';
  $('composer-status').textContent = (busy ? (current.status === 'cancelling' ? 'Stopping Auggie…' : 'Auggie is working') : current?.connected ? (current.cliSource === 'WSL' ? 'Ready · WSL' : 'Ready') : current?.cliAvailable === false ? 'Install or configure Auggie' : 'Local workspace') + context;
  $('composer-status').title = usage?.size ? usage.used.toLocaleString() + ' / ' + usage.size.toLocaleString() + ' tokens' : '';
  $('send').disabled = busy || sending || !$('prompt').value.trim();
  $('stop-agent').hidden = !busy;
  $('stop-agent').disabled = current?.status === 'cancelling';
  $('rename-session').disabled = !current;
  $('delete-session').disabled = !current || busy;
  $('export-session').disabled = !current;
  renderChat(current);
  renderConfig(current);
  renderPlan(current);
  renderPermissions(current);
  renderTerminal();
  renderGit();
  if (current && ((lastStatus && lastStatus !== 'idle' && current.status === 'idle') || current.lastFileChange?.time !== lastFileChange)) {
    if (lastStatus || current.lastFileChange) { refreshWorkspace(); checkEditorDisk(); }
  }
  lastStatus = current?.status;
  lastFileChange = current?.lastFileChange?.time;
  if (current && state.settings.autoConnect !== false && !window.auggieHostOpeningWorkspace && !autoConnectAttempted.has(current.id)) {
    autoConnectAttempted.add(current.id);
    if (!current.connected && current.status === 'idle') {
      api('session/connect', { id: current.id, automatic: true }).catch(error => {
        autoConnectAttempted.delete(current.id);
        toast(error.message, true);
      });
    }
  }
}

function inline(text) {
  return esc(text).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
}

function markdown(text) {
  const sections = String(text || '').split(/```/);
  return sections.map((section, index) => {
    if (index % 2) {
      const code = section.replace(/^[\w+.-]*\r?\n/, '');
      return '<pre><code>' + esc(code.replace(/\n$/, '')) + '</code></pre>';
    }
    return section.split(/\n{2,}/).filter(block => block.trim()).map(block => {
      const lines = block.split('\n');
      if (lines.every(line => /^\s*[-*]\s+/.test(line))) return '<ul>' + lines.map(line => '<li>' + inline(line.replace(/^\s*[-*]\s+/, '')) + '</li>').join('') + '</ul>';
      if (lines.every(line => /^\s*\d+\.\s+/.test(line))) return '<ol>' + lines.map(line => '<li>' + inline(line.replace(/^\s*\d+\.\s+/, '')) + '</li>').join('') + '</ol>';
      return '<p>' + lines.map(line => /^#{1,6} /.test(line) ? '<strong>' + inline(line.replace(/^#+ /, '')) + '</strong>' : inline(line)).join('<br>') + '</p>';
    }).join('');
  }).join('');
}

const ideas = [
  ['⌕', 'Explore the codebase', 'Understand architecture and key files', 'Explore this codebase and explain its architecture and key components.'],
  ['◇', 'Build a feature', 'Plan and implement a change', 'Help me plan and implement a new feature in this workspace. Start by asking what I want to build.'],
  ['⑂', 'Review changes', 'Inspect the current working tree', 'Review the current Git changes for correctness, risks, and possible improvements.'],
  ['▣', 'Fix a bug', 'Investigate and test a fix', 'Help me investigate a bug. First review the relevant code and ask for the symptoms if needed.']
];

function toolDetails(tool) {
  const content = (tool.content || []).map(block => {
    if (block.type === 'content') return block.content?.text || JSON.stringify(block.content);
    if (block.type === 'diff') return block.path + '\n--- BEFORE\n' + (block.oldText || '') + '\n+++ AFTER\n' + (block.newText || '');
    return JSON.stringify(block, null, 2);
  });
  const locations = (tool.locations || []).map(location => location.path + (location.line ? ':' + location.line : ''));
  const raw = tool.rawInput === undefined ? '' : JSON.stringify(tool.rawInput, null, 2);
  const output = tool.rawOutput === undefined ? '' : JSON.stringify(tool.rawOutput, null, 2);
  return [...locations, raw, ...content, output].filter(Boolean).join('\n\n');
}

function renderChat(current) {
  const chat = $('chat');
  const scroll = $('chat-scroll');
  const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
  const open = new Set([...chat.querySelectorAll('details[open]')].map(element => element.dataset.entry));
  const entries = current?.entries || [];
  let html;
  if (!entries.length) {
    html = '<div class="welcome"><div class="welcome-mark">✳</div><h2>What are we building?</h2><p>Work with Auggie in <strong>' + esc(project()?.name) + '</strong>. Explore your project, implement features, and review code in one place.</p><div class="suggestions">' + ideas.map((idea, index) => '<button class="suggestion" data-idea="' + index + '"><span>' + idea[0] + '</span><strong>' + idea[1] + '</strong><small>' + idea[2] + '</small></button>').join('') + '</div></div>';
  } else {
    html = entries.map(entry => {
      if (entry.kind === 'user') return '<article class="entry user"><div class="entry-meta"><span>You</span><span>' + esc(timeLabel(entry.time)) + '</span></div>' + esc(entry.text) + (entry.attachments?.length ? '<div class="attachments">' + entry.attachments.map(file => '<span class="attachment">' + esc(file) + '</span>').join('') + '</div>' : '') + '</article>';
      if (entry.kind === 'assistant') return '<article class="entry assistant"><div class="agent-label"><span class="agent-avatar">✳</span>Auggie</div><div class="message-body">' + markdown(entry.text) + '</div></article>';
      if (entry.kind === 'thought') return '<details class="entry thought" data-entry="' + esc(entry.id) + '"><summary>Reasoning</summary><div class="tool-body">' + esc(entry.text) + '</div></details>';
      if (entry.kind === 'tool') {
        const tool = entry.tool;
        return '<details class="entry tool" data-entry="' + esc(entry.id) + '"><summary><span>⌘</span><span class="tool-title">' + esc(tool.title || tool.kind || 'Tool call') + '</span><span class="tool-status ' + esc(tool.status || '') + '">' + esc((tool.status || '').replace(/_/g, ' ')) + '</span></summary><div class="tool-body">' + (toolDetails(tool) ? '<pre>' + esc(toolDetails(tool)) + '</pre>' : 'No additional details.') + '</div></details>';
      }
      return '<div class="entry ' + (entry.kind === 'error' ? 'error' : 'info') + '">' + esc(entry.text) + '</div>';
    }).join('');
  }
  if (current?.error) html += '<div class="entry error">' + esc(current.error) + '<br><button class="secondary" data-action="settings">CLI settings</button>' + (current.log ? '<details><summary>CLI output</summary><pre class="tool-body">' + esc(current.log) + '</pre></details>' : '') + '</div>';
  if (current && current.status !== 'idle') html += '<div class="activity"><span class="dot"></span>' + (current.status === 'connecting' ? 'Connecting to Auggie…' : current.status === 'cancelling' ? 'Stopping…' : 'Auggie is working…') + '</div>';
  if (setHtml('chat', html)) {
    for (const element of chat.querySelectorAll('details[data-entry]')) element.open = open.has(element.dataset.entry);
    if (atBottom) scroll.scrollTop = scroll.scrollHeight;
  }
}

function optionsHtml(options, current) {
  return options.flatMap(option => option.options ? option.options : [option]).map(option => {
    const value = option.value ?? option.id ?? option.modelId;
    return '<option value="' + esc(value) + '"' + (value === current ? ' selected' : '') + ' title="' + esc(option.description || '') + '">' + esc(option.name || value) + '</option>';
  }).join('');
}

function renderConfig(current) {
  const config = current?.config || {};
  let html = (config.configOptions || []).filter(option => option.type === 'select' || option.type === 'boolean').map(option => {
    const choices = option.type === 'boolean' ? [{ value: 'false', name: 'Off' }, { value: 'true', name: 'On' }] : option.options || [];
    const value = option.type === 'boolean' ? String(option.currentValue) : option.currentValue;
    return '<select data-config="' + esc(option.id) + '" data-type="' + esc(option.type) + '" title="' + esc(option.name + (option.description ? ': ' + option.description : '')) + '" aria-label="' + esc(option.name) + '">' + optionsHtml(choices, value) + '</select>';
  }).join('');
  if (!(config.configOptions || []).some(option => option.category === 'mode') && config.modes) html += '<select data-kind="mode" aria-label="Agent mode" title="Agent mode">' + optionsHtml(config.modes.availableModes || [], config.modes.currentModeId) + '</select>';
  if (!(config.configOptions || []).some(option => option.category === 'model') && config.models) html += '<select data-kind="model" aria-label="Agent model" title="Agent model">' + optionsHtml(config.models.availableModels || [], config.models.currentModelId) + '</select>';
  if (!html) html = '<span class="muted" style="font-size:11px">' + (current?.connected ? 'Auggie default' : 'Auggie CLI') + '</span>';
  if (config.commands?.length) html += '<select id="slash-commands" aria-label="Slash commands" title="Available slash commands"><option value="">Commands</option>' + config.commands.map(command => '<option value="' + esc(command.name) + '">' + esc('/' + command.name) + '</option>').join('') + '</select>';
  setHtml('config-options', html);
}

function renderPlan(current) {
  const plan = current?.plan || [];
  $('plan').hidden = !plan.length;
  if (!plan.length) return;
  const wasOpen = $('plan').querySelector('details')?.open;
  const completed = plan.filter(item => item.status === 'completed').length;
  if (setHtml('plan', '<details><summary>Plan · ' + completed + '/' + plan.length + ' complete</summary><ul>' + plan.map(item => '<li class="' + esc(item.status) + '">' + (item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '◐' : '○') + ' ' + esc(item.content) + '</li>').join('') + '</ul></details>') && wasOpen) $('plan').querySelector('details').open = true;
}

function renderPermissions(current) {
  setHtml('permissions', (current?.permissions || []).map(request => '<div class="permission-card"><h3>Permission requested</h3><p>' + esc(request.toolCall?.title || 'Auggie needs your approval.') + '</p><pre>' + esc(toolDetails(request.toolCall || {})) + '</pre><div class="permission-actions">' + (request.options || []).map(option => '<button class="' + (option.kind?.startsWith('allow') ? 'primary' : 'secondary') + '" data-permission="' + esc(request.key) + '" data-option="' + esc(option.optionId) + '">' + esc(option.name) + '</button>').join('') + '</div></div>').join(''));
}

function renderAttachments() {
  setHtml('attachments', [...attachments].map(file => '<span class="attachment">▤ ' + esc(file) + '<button type="button" data-remove-attachment="' + esc(file) + '" aria-label="Remove attachment">×</button></span>').join(''));
}

async function createSession(autoConnect = true) {
  const record = await api('session/new', { workspaceId: projectId });
  state = await api('state');
  activateSession(record.id);
  if (autoConnect === false) autoConnectAttempted.add(record.id);
  renderState();
  $('layout').classList.remove('sidebar-visible');
  $('prompt').focus();
}

async function sendPrompt() {
  const text = $('prompt').value.trim();
  if (!text || sending || (session() && session().status !== 'idle')) return;
  if (!session()) await createSession(false);
  sending = true;
  $('send').disabled = true;
  try {
    await sessionApi('prompt', { text, attachments: [...attachments] });
    $('prompt').value = '';
    attachments.clear();
    renderAttachments();
    state = await api('state');
    renderState();
  } finally {
    sending = false;
    $('send').disabled = !$('prompt').value.trim() || session()?.status !== 'idle';
  }
}

function showWorkbench() { $('layout').classList.remove('workbench-hidden'); }
function toggleWorkbench() {
  $('layout').classList.toggle('workbench-hidden');
  store('workbench', $('layout').classList.contains('workbench-hidden') ? 'hidden' : 'visible');
}

function selectPanel(panel) {
  currentPanel = panel;
  for (const button of document.querySelectorAll('[data-panel]')) button.classList.toggle('active', button.dataset.panel === panel);
  for (const name of ['files', 'search', 'changes']) $(name === 'files' ? 'file-panel' : name + '-panel').hidden = panel !== name;
  if (panel === 'search') $('search-query').focus();
  if (panel === 'changes') refreshGit();
}

function fileIcon(filename, directory) {
  if (directory) return '<span class="file-icon folder">▰</span>';
  const ext = filename.split('.').pop().toLowerCase();
  const labels = { js: 'JS', mjs: 'JS', ts: 'TS', tsx: 'TS', jsx: 'JS', json: '{}', css: '#', html: '<>', py: 'PY', md: 'M↓', yml: 'Y', yaml: 'Y', txt: 'T', sh: '$', ps1: '$', cs: 'C#', go: 'GO', rs: 'RS' };
  return '<span class="file-icon ' + esc(ext) + '">' + esc(labels[ext] || '▤') + '</span>';
}

async function loadFolder(folder) {
  const selectedProject = projectId;
  try {
    const list = await wsApi('files/list', { path: folder });
    if (selectedProject !== projectId) return;
    tree.set(folder, list);
    renderTree();
  } catch (error) { if (selectedProject === projectId) toast(error.message, true); }
}

function renderTree() {
  function branch(folder, depth) {
    return (tree.get(folder) || []).map(file => {
      const open = expanded.has(file.path);
      return '<div class="tree-row ' + (treeSelection === file.path ? 'selected' : '') + '" data-tree="' + esc(file.path) + '" data-directory="' + file.directory + '" style="padding-left:' + (5 + depth * 10) + 'px" title="' + esc(file.path) + '"><span class="tree-chevron">' + (file.directory ? (open ? '⌄' : '›') : '') + '</span>' + fileIcon(file.name, file.directory) + '<button class="tree-label" style="text-align:left;padding:0" data-open-tree="' + esc(file.path) + '">' + esc(file.name) + '</button><span class="tree-actions"><button data-file-actions="' + esc(file.path) + '" title="File actions" aria-label="File actions">⋯</button></span></div>' + (file.directory && open ? branch(file.path, depth + 1) : '');
    }).join('');
  }
  setHtml('file-tree', tree.has('') ? branch('', 0) || '<div class="empty-small">This folder is empty.</div>' : '<div class="empty-small">Loading files…</div>');
}

async function refreshGit() {
  if (!project()) return;
  const selectedProject = projectId;
  try {
    const result = await wsApi('git/status');
    if (selectedProject !== projectId) return;
    git = result;
    renderGit();
  } catch (error) { if (projectId === selectedProject) toast(error.message, true); }
}

async function refreshWorkspace() {
  if (!project()) return;
  await Promise.all([...expanded].map(folder => loadFolder(folder)).concat(refreshGit()));
}

function renderGit() {
  const count = git.changes.length;
  $('change-count').textContent = count;
  $('change-count').hidden = !count;
  $('top-branch').textContent = git.available ? '⑂ ' + git.branch : 'Local';
  $('status-branch').textContent = git.available ? git.branch + (count ? ' · ' + count + ' changed' : ' · clean') : 'No Git';
  $('commit-form').hidden = !git.available;
  if (!git.available) { setHtml('git-changes', '<div class="empty-small">' + esc(git.reason || 'No Git repository.') + '</div>'); return; }
  const staged = git.changes.filter(change => change.index !== ' ' && change.index !== '?');
  const unstaged = git.changes.filter(change => change.worktree !== ' ');
  const group = (list, title, isStaged) => '<div class="change-group">' + title + ' (' + list.length + ')</div>' + list.map(change => {
    const status = isStaged ? change.index : change.worktree;
    return '<div class="change-row" title="' + esc(change.path) + '"><span class="change-letter ' + esc(status) + '">' + esc(status) + '</span><button class="change-name" data-diff="' + esc(change.path) + '" data-staged="' + isStaged + '">' + esc(basename(change.path)) + '</button><button class="change-action" data-git-action="' + (isStaged ? 'unstage' : 'stage') + '" data-path="' + esc(change.path) + '" title="' + (isStaged ? 'Unstage' : 'Stage') + '">' + (isStaged ? '−' : '+') + '</button></div>';
  }).join('');
  setHtml('git-changes', count ? group(staged, 'Staged', true) + group(unstaged, 'Changes', false) : '<div class="empty-small">Working tree is clean.</div>');
}

function language(filename) {
  const extension = filename.split('.').pop().toLowerCase();
  return ({ js:'JavaScript', mjs:'JavaScript', cjs:'JavaScript', ts:'TypeScript', tsx:'TypeScript', jsx:'JavaScript', json:'JSON', css:'CSS', html:'HTML', py:'Python', md:'Markdown', yml:'YAML', yaml:'YAML', ps1:'PowerShell', sh:'Shell', cs:'C#', java:'Java', rs:'Rust', go:'Go' })[extension] || 'Plain text';
}

function highlight(text, filename) {
  if (text.length > 250000 || ['Plain text', 'Markdown'].includes(language(filename))) return esc(text);
  const tokens = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|class|return|if|else|for|while|switch|case|new|async|await|try|catch|throw|import|export|from|default|extends|super|this|true|false|null|undefined|def|self|None|True|False|with|in|as|pass|print|public|private|static|void|int|string|break|continue)\b|\b\d+(?:\.\d+)?\b/g;
  let html = '', end = 0;
  for (const match of text.matchAll(tokens)) {
    html += esc(text.slice(end, match.index));
    const value = match[0];
    const kind = /^(\/\/|\/\*|#)/.test(value) ? 'comment' : /^["'`]/.test(value) ? 'string' : /^\d/.test(value) ? 'number' : 'keyword';
    html += '<span class="tok-' + kind + '">' + esc(value) + '</span>';
    end = match.index + value.length;
  }
  return html + esc(text.slice(end));
}

function renderTabs() {
  const selected = selectedByProject.get(projectId);
  setHtml('editor-tabs', [...tabs()].map(([id, tab]) => '<div class="editor-tab ' + (id === selected ? 'active' : '') + '" data-tab="' + esc(id) + '" title="' + esc(tab.path) + '"><span>' + esc(tab.diff ? '⑂ ' : '') + esc(basename(tab.path)) + (tab.diff ? (tab.staged ? ' (staged)' : ' (diff)') : '') + '</span><button data-close-tab="' + esc(id) + '" title="Close tab" aria-label="Close tab">' + (tab.dirty ? '●' : '×') + '</button></div>').join(''));
}

function renderEditor() {
  renderTabs();
  const tab = activeTab();
  $('editor-empty').hidden = !!tab;
  $('editor-view').hidden = !tab;
  if (!tab) return;
  $('editor-path').textContent = tab.path;
  $('editor-path').title = tab.path;
  $('editor-language').textContent = tab.diff ? 'Git diff' : language(tab.path);
  $('editor-save').hidden = !!tab.diff;
  $('editor-surface').hidden = !!tab.diff;
  $('diff-view').hidden = !tab.diff;
  $('editor-notice').hidden = !tab.conflict;
  $('editor-notice').textContent = tab.conflict ? 'File changed on disk. Reload or save to resolve.' : '';
  if (tab.diff) {
    $('diff-view').innerHTML = (tab.content || 'No changes.').split('\n').map(line => '<span class="diff-line ' + (line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : line.startsWith('@@') ? 'diff-hunk' : '') + '">' + esc(line) + '</span>').join('');
    return;
  }
  const code = $('code');
  if (code.value !== tab.content) { code.value = tab.content; code.scrollTop = 0; code.scrollLeft = 0; }
  renderCode();
}

function renderCode() {
  const tab = activeTab();
  const code = $('code');
  if (!tab || tab.diff) return;
  $('highlight').innerHTML = highlight(code.value, tab.path) + '\n';
  $('line-numbers').textContent = Array.from({ length: code.value.split('\n').length }, (_, index) => index + 1).join('\n');
  syncCodeScroll();
  cursorPosition();
  $('editor-save').disabled = !tab.dirty;
}

function syncCodeScroll() {
  $('highlight').scrollTop = $('code').scrollTop;
  $('highlight').scrollLeft = $('code').scrollLeft;
  $('line-numbers').scrollTop = $('code').scrollTop;
}

function cursorPosition() {
  const code = $('code');
  const before = code.value.slice(0, code.selectionStart);
  $('cursor-position').textContent = 'Ln ' + before.split('\n').length + ', Col ' + (before.length - before.lastIndexOf('\n'));
}

function selectTab(id) {
  selectedByProject.set(projectId, id);
  const tab = activeTab();
  if (tab) treeSelection = tab.path;
  renderTree();
  renderEditor();
}

async function openFile(filename, line) {
  const selectedProject = projectId;
  showWorkbench();
  const id = key('file', filename);
  if (!tabs().has(id)) {
    const file = await wsApi('files/read', { path: filename });
    if (selectedProject !== projectId) return;
    const content = file.content.replace(/\r\n/g, '\n');
    tabs().set(id, { path: filename, content, original: content, crlf: file.content.includes('\r\n'), version: file.version, dirty: false });
  }
  selectTab(id);
  if (line) {
    const code = $('code');
    const lines = code.value.split('\n');
    const start = lines.slice(0, Math.max(0, line - 1)).join('\n').length + (line > 1 ? 1 : 0);
    code.setSelectionRange(start, start + (lines[line - 1] || '').length);
    code.scrollTop = Math.max(0, (line - 4) * 20);
    code.focus();
    syncCodeScroll();
    cursorPosition();
  }
}

async function openDiff(filename, staged) {
  const selectedProject = projectId;
  showWorkbench();
  const id = key(staged ? 'staged' : 'diff', filename);
  const result = await wsApi('git/diff', { path: filename, staged });
  if (selectedProject !== projectId) return;
  tabs().set(id, { path: filename, content: result.diff, diff: true, staged });
  selectTab(id);
}

function closeTab(id) {
  const tab = tabs().get(id);
  if (tab?.dirty && !confirm('Discard unsaved changes to ' + tab.path + '?')) return;
  tabs().delete(id);
  if (selectedByProject.get(projectId) === id) selectedByProject.set(projectId, [...tabs().keys()].pop());
  renderEditor();
}

async function saveFile() {
  const tab = activeTab();
  if (!tab || tab.diff || !tab.dirty) return;
  const text = tab.content;
  const content = tab.crlf ? text.replace(/\n/g, '\r\n') : text;
  let result;
  try { result = await wsApi('files/write', { path: tab.path, content, version: tab.version }); }
  catch (error) {
    if (error.status !== 409) throw error;
    tab.conflict = true; renderEditor();
    if (!confirm('The file changed on disk. Overwrite it with your editor contents?')) return;
    result = await wsApi('files/write', { path: tab.path, content });
  }
  tab.version = result.version;
  tab.original = text;
  tab.dirty = tab.content !== text;
  tab.conflict = false;
  renderEditor(); refreshGit(); toast('Saved ' + tab.path);
}

async function reloadFile(force = false) {
  const tab = activeTab();
  if (!tab) return;
  if (tab.diff) { await openDiff(tab.path, tab.staged); return; }
  if (tab.dirty && !force && !confirm('Reload and discard unsaved changes?')) return;
  const file = await wsApi('files/read', { path: tab.path });
  tab.content = file.content.replace(/\r\n/g, '\n');
  tab.original = tab.content;
  tab.crlf = file.content.includes('\r\n');
  tab.version = file.version;
  tab.dirty = false; tab.conflict = false;
  if (activeTab() === tab) renderEditor();
}

async function checkEditorDisk() {
  const selectedProject = projectId;
  const selectedTabs = tabs();
  for (const tab of selectedTabs.values()) {
    if (tab.diff) continue;
    try {
      const file = await wsApi('files/read', { path: tab.path });
      if (selectedProject !== projectId) return;
      if (file.version === tab.version) continue;
      if (tab.dirty) tab.conflict = true;
      else {
        tab.content = file.content.replace(/\r\n/g, '\n');
        tab.original = tab.content;
        tab.crlf = file.content.includes('\r\n');
        tab.version = file.version;
        tab.conflict = false;
      }
      if (activeTab() === tab) renderEditor();
    } catch (_) { /* A deleted or renamed file can remain open for inspection. */ }
  }
}

function targetFolder() {
  if (expanded.has(treeSelection) || tree.get(treeSelection) || [...tree.values()].some(entries => entries.some(entry => entry.path === treeSelection && entry.directory))) return treeSelection;
  return treeSelection.includes('/') ? treeSelection.slice(0, treeSelection.lastIndexOf('/')) : '';
}

async function newFile(directory) {
  const folder = targetFolder();
  const filename = prompt(directory ? 'New folder path' : 'New file path', folder ? folder + '/' : '');
  if (!filename) return;
  await wsApi('files/create', { path: filename, directory });
  const parent = filename.includes('/') ? filename.slice(0, filename.lastIndexOf('/')) : '';
  expanded.add(parent);
  await refreshWorkspace();
  if (!directory) await openFile(filename);
}

function fileActions(filename, directory) {
  actionFile = { filename, directory };
  $('file-action-title').textContent = directory ? 'Folder actions' : 'File actions';
  $('file-action-path').textContent = filename;
  $('file-action-attach').hidden = directory;
  $('file-actions-dialog').showModal();
}

async function performFileAction(action) {
  if (!actionFile) return;
  const { filename, directory } = actionFile;
  $('file-actions-dialog').close();
  if (action === 'attach' && !directory) return attachFile(filename);
  if (action === 'rename') {
    const destination = prompt('Rename to (workspace-relative path)', filename);
    if (!destination || destination === filename) return;
    await wsApi('files/rename', { path: filename, destination });
    for (const [tabId, tab] of [...tabs()]) {
      if (tab.path !== filename && !tab.path.startsWith(filename + '/')) continue;
      const newPath = destination + tab.path.slice(filename.length);
      const newId = key(tab.diff ? tab.staged ? 'staged' : 'diff' : 'file', newPath);
      tabs().delete(tabId); tab.path = newPath; tabs().set(newId, tab);
      if (selectedByProject.get(projectId) === tabId) selectedByProject.set(projectId, newId);
    }
    treeSelection = destination;
    expanded = new Set([...expanded].filter(value => value !== filename && !value.startsWith(filename + '/')));
    expanded.add('');
    tree.clear();
    await refreshWorkspace(); renderEditor();
  } else if (action === 'delete') {
    if (!confirm('Delete ' + filename + '? Only empty folders can be deleted.')) return;
    await wsApi('files/delete', { path: filename });
    for (const [tabId, tab] of tabs()) {
      if (tab.path === filename && !tab.dirty) closeTab(tabId);
      else if (tab.path === filename) tab.conflict = true;
    }
    treeSelection = ''; refreshWorkspace(); renderEditor();
  }
}

function attachFile(filename) {
  attachments.add(filename);
  renderAttachments();
  $('prompt').focus();
  toast('Added ' + filename + ' to the prompt');
}

let quickTimer;
function openQuick(purpose = 'open') {
  quickPurpose = purpose;
  $('quick-title').textContent = purpose === 'attach' ? 'Add workspace context' : 'Find a file';
  $('quick-query').value = '';
  $('quick-results').innerHTML = '<div class="empty-small">Type a file name to search.</div>';
  $('quick-dialog').showModal();
  $('quick-query').focus();
}

async function searchQuick() {
  const query = $('quick-query').value.trim();
  const sequence = ++quickSequence;
  if (!query) { $('quick-results').innerHTML = '<div class="empty-small">Type a file name to search.</div>'; return; }
  const result = await wsApi('files/search', { query, mode: 'files' });
  if (sequence !== quickSequence) return;
  $('quick-results').innerHTML = result.results.length ? result.results.map(file => '<button class="quick-row" data-quick-file="' + esc(file.path) + '"><strong>' + esc(basename(file.path)) + '</strong><span>' + esc(file.path) + '</span></button>').join('') : '<div class="empty-small">No files found.</div>';
}

async function runSearch() {
  const sequence = ++searchSequence;
  $('search-results').innerHTML = '<div class="empty-small">Searching…</div>';
  const result = await wsApi('files/search', { query: $('search-query').value.trim(), mode: $('search-mode').value });
  if (sequence !== searchSequence) return;
  $('search-results').innerHTML = result.results.length ? '<div class="empty-small">' + result.results.length + (result.truncated ? '+' : '') + ' results</div>' + result.results.map(file => '<button class="search-result" data-search-file="' + esc(file.path) + '" data-line="' + (file.line || 0) + '" title="' + esc(file.path) + '"><strong>' + esc(basename(file.path)) + (file.line ? ':' + file.line : '') + '</strong><small>' + esc(file.text || file.path) + '</small></button>').join('') : '<div class="empty-small">No matches found.</div>';
}

function renderTerminal() {
  const terminal = state.terminals?.find(item => item.workspaceId === projectId);
  $('terminal-shell').textContent = state.platform === 'win32' ? 'PowerShell' : 'Shell';
  $('terminal-stop').disabled = !terminal?.running;
  const output = $('terminal-output');
  const text = (terminal?.output || 'Auggie IDE command console\n' + (project()?.root || '') + '\n').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  if (output.textContent !== text) {
    const atBottom = output.scrollHeight - output.clientHeight - output.scrollTop < 40;
    output.textContent = text;
    if (atBottom) output.scrollTop = output.scrollHeight;
  }
  $('terminal-command').placeholder = terminal?.running ? 'Send input to the running command…' : 'Run a command in this workspace…';
}

function openSettings() {
  $('cli-command').value = state.settings.command || 'auggie';
  $('cli-args').value = JSON.stringify(state.settings.args || ['--acp']);
  $('cli-auto-connect').checked = state.settings.autoConnect !== false;
  $('settings-dialog').showModal();
}

function exportSession() {
  const current = session();
  if (!current) return;
  const text = '# ' + current.title + '\n\n' + current.entries.map(entry => '## ' + entry.kind + '\n\n' + (entry.text || toolDetails(entry.tool || {})) + '\n').join('\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = current.title.replace(/[^a-z0-9-]+/gi, '-').slice(0, 60) + '.md'; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function bind(id, event, handler) { $(id).addEventListener(event, attempt(handler)); }
function click(id, handler) { bind(id, 'click', handler); }
function submit(id, handler) { bind(id, 'submit', async event => { event.preventDefault(); await handler(event); }); }

click('new-session', createSession);
click('toggle-sidebar', () => $('layout').classList.toggle('sidebar-visible'));
click('open-workspace', () => { $('workspace-path').value = ''; $('workspace-agent-path').value = ''; $('workspace-dialog').showModal(); $('workspace-path').focus(); });
click('settings', openSettings);
click('file-action-attach', () => performFileAction('attach'));
click('file-action-rename', () => performFileAction('rename'));
click('file-action-delete', () => performFileAction('delete'));
click('toggle-workbench', toggleWorkbench);
click('workbench-close', toggleWorkbench);
click('quick-open', () => openQuick());
click('editor-find', () => openQuick());
click('attach', () => openQuick('attach'));
click('editor-attach', () => { if (activeTab()) attachFile(activeTab().path); });
click('refresh-workspace', async () => { await refreshWorkspace(); await checkEditorDisk(); toast('Workspace refreshed'); });
click('toggle-theme', () => {
  const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  store('theme', theme);
  window.chrome?.webview?.postMessage({ type: 'themeChanged', theme });
});
click('session-search-toggle', () => { $('session-search').hidden = !$('session-search').hidden; if (!$('session-search').hidden) $('session-search').focus(); else { $('session-search').value = ''; renderState(); } });
bind('session-search', 'input', renderState);
click('connection', async () => {
  if (!session()) await createSession(false);
  if (session().connected) { if (session().status !== 'idle' && !confirm('Disconnect a running Auggie session?')) return; await sessionApi('disconnect'); }
  else if (session().status === 'idle') await sessionApi('connect');
});
click('stop-agent', () => sessionApi('cancel'));
click('rename-session', async () => { const title = prompt('Session name', session()?.title || ''); if (title?.trim()) await sessionApi('rename', { title }); });
click('delete-session', async () => {
  if (!session() || !confirm('Remove this session from the IDE history?')) return;
  await sessionApi('delete');
  state = await api('state');
  activateSession(state.sessions.find(item => item.workspaceId === projectId)?.id);
  renderState();
});
click('export-session', exportSession);
submit('prompt-form', sendPrompt);
bind('prompt', 'input', () => { $('send').disabled = !$('prompt').value.trim() || sending || (session() && session().status !== 'idle'); });
bind('prompt', 'keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); return sendPrompt(); } });
submit('workspace-form', async () => {
  const data = await api('workspace/open', { root: $('workspace-path').value.trim(), agentCwd: $('workspace-agent-path').value.trim() || undefined });
  state = await api('state');
  $('workspace-dialog').close();
  activateProject(data.id);
});
submit('settings-form', async () => {
  state.settings = await api('settings', { command: $('cli-command').value, args: JSON.parse($('cli-args').value), autoConnect: $('cli-auto-connect').checked });
  $('settings-dialog').close(); toast('CLI settings saved');
  autoConnectAttempted.delete(sessionId);
  renderState();
});
for (const button of document.querySelectorAll('.dialog-close')) button.addEventListener('click', () => button.closest('dialog').close());
for (const button of document.querySelectorAll('[data-panel]')) button.addEventListener('click', () => selectPanel(button.dataset.panel));
bind('quick-query', 'input', () => { clearTimeout(quickTimer); quickTimer = setTimeout(attempt(searchQuick), 170); });
bind('quick-query', 'keydown', async event => {
  if (event.key === 'Enter') { event.preventDefault(); $('quick-results').querySelector('button')?.click(); }
  else if (event.key === 'ArrowDown') { event.preventDefault(); $('quick-results').querySelector('button')?.focus(); }
});
submit('search-form', runSearch);
click('new-file', () => newFile(false));
click('new-folder', () => newFile(true));
click('editor-save', saveFile);
click('editor-reload', () => reloadFile());
bind('code', 'input', () => {
  const tab = activeTab();
  if (!tab || tab.diff) return;
  tab.content = $('code').value;
  tab.dirty = tab.content !== tab.original;
  renderTabs(); renderCode();
});
bind('code', 'scroll', syncCodeScroll);
bind('code', 'click', cursorPosition);
bind('code', 'keyup', cursorPosition);
bind('code', 'keydown', event => {
  const code = $('code');
  if (event.key === 'Tab') {
    event.preventDefault();
    const start = code.selectionStart, end = code.selectionEnd;
    code.setRangeText('    ', start, end, 'end');
    code.dispatchEvent(new Event('input'));
  }
  if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey) {
    const line = code.value.slice(0, code.selectionStart).split('\n').pop();
    const indentation = line.match(/^\s*/)[0] + (/[{[:(]\s*$/.test(line) ? '    ' : '');
    if (indentation) { event.preventDefault(); code.setRangeText('\n' + indentation, code.selectionStart, code.selectionEnd, 'end'); code.dispatchEvent(new Event('input')); }
  }
});
submit('commit-form', async () => { const message = $('commit-message').value.trim(); if (message) { await wsApi('git/commit', { message }); $('commit-message').value = ''; await refreshGit(); toast('Commit created'); } });
click('terminal-toggle', () => { $('terminal').classList.toggle('collapsed'); $('terminal-chevron').textContent = $('terminal').classList.contains('collapsed') ? '›' : '⌄'; });
click('terminal-clear', () => wsApi('terminal/clear'));
click('terminal-stop', () => wsApi('terminal/stop'));
submit('terminal-form', async () => {
  const command = $('terminal-command').value;
  if (!command.trim() && !state.terminals?.find(item => item.workspaceId === projectId)?.running) return;
  await wsApi('terminal/run', { command });
  commandHistory.push(command); historyPosition = commandHistory.length;
  $('terminal-command').value = '';
});
bind('terminal-command', 'keydown', event => {
  if (event.key.toLowerCase() === 'd' && event.ctrlKey) { event.preventDefault(); return wsApi('terminal/eof'); }
  if (event.key === 'ArrowUp' && historyPosition > 0) { event.preventDefault(); $('terminal-command').value = commandHistory[--historyPosition]; }
  if (event.key === 'ArrowDown') { event.preventDefault(); historyPosition = Math.min(commandHistory.length, historyPosition + 1); $('terminal-command').value = commandHistory[historyPosition] || ''; }
});
document.addEventListener('change', attempt(async event => {
  if (event.target.id === 'slash-commands') { $('prompt').value = '/' + event.target.value + ' '; event.target.value = ''; $('prompt').focus(); $('prompt').dispatchEvent(new Event('input')); return; }
  if (event.target.dataset.config || event.target.dataset.kind) {
    const control = event.target;
    try { await sessionApi('config', { configId: control.dataset.config, kind: control.dataset.kind, value: control.dataset.type === 'boolean' ? control.value === 'true' : control.value }); }
    catch (error) { lastRendered.delete('config-options'); renderConfig(session()); throw error; }
  }
}));
document.addEventListener('click', attempt(async event => {
  const element = event.target.closest('[data-workspace],[data-session],[data-idea],[data-action],[data-remove-attachment],[data-permission],[data-quick-file],[data-search-file],[data-open-tree],[data-tree],[data-file-actions],[data-close-tab],[data-tab],[data-diff],[data-git-action]');
  if (!element) return;
  const data = element.dataset;
  if (data.workspace) { activateProject(data.workspace); $('layout').classList.remove('sidebar-visible'); }
  else if (data.session) { activateSession(data.session); renderState(); $('layout').classList.remove('sidebar-visible'); }
  else if (data.idea !== undefined) { $('prompt').value = ideas[Number(data.idea)][3]; $('prompt').focus(); $('prompt').dispatchEvent(new Event('input')); }
  else if (data.action === 'settings') openSettings();
  else if (data.removeAttachment) { attachments.delete(data.removeAttachment); renderAttachments(); }
  else if (data.permission !== undefined) await sessionApi('permission', { key: data.permission, option: data.option });
  else if (data.quickFile) { $('quick-dialog').close(); if (quickPurpose === 'attach') attachFile(data.quickFile); else await openFile(data.quickFile); }
  else if (data.searchFile) await openFile(data.searchFile, Number(data.line));
  else if (data.fileActions) await fileActions(data.fileActions, element.closest('[data-tree]').dataset.directory === 'true');
  else if (data.openTree || data.tree) {
    const row = element.closest('[data-tree]');
    const filename = row.dataset.tree;
    treeSelection = filename;
    if (row.dataset.directory === 'true') {
      if (expanded.has(filename)) expanded.delete(filename);
      else { expanded.add(filename); await loadFolder(filename); }
      renderTree();
    } else await openFile(filename);
  } else if (data.closeTab) closeTab(data.closeTab);
  else if (data.tab) selectTab(data.tab);
  else if (data.diff) await openDiff(data.diff, data.staged === 'true');
  else if (data.gitAction) { await wsApi('git/' + data.gitAction, { path: data.path }); await refreshGit(); }
}));
document.addEventListener('keydown', attempt(async event => {
  if (!(event.ctrlKey || event.metaKey)) return;
  const k = event.key.toLowerCase();
  if (k === 's') { event.preventDefault(); await saveFile(); }
  else if (k === 'p') { event.preventDefault(); if (!$('quick-dialog').open) openQuick(); }
  else if (k === 'n' && !event.shiftKey) { event.preventDefault(); await createSession(); }
  else if (k === 'f' && document.activeElement === $('code')) {
    event.preventDefault(); const term = prompt('Find in file', $('code').value.slice($('code').selectionStart, $('code').selectionEnd));
    if (term) { const code = $('code'); let index = code.value.indexOf(term, code.selectionEnd); if (index < 0) index = code.value.indexOf(term); if (index >= 0) { code.setSelectionRange(index, index + term.length); code.scrollTop = Math.max(0, (code.value.slice(0, index).split('\n').length - 4) * 20); syncCodeScroll(); cursorPosition(); } else toast('No match found.'); }
  }
}));
window.addEventListener('beforeunload', event => {
  if ([...tabsByProject.values()].some(map => [...map.values()].some(tab => tab.dirty))) { event.preventDefault(); event.returnValue = ''; }
});

// The desktop shell uses the same UI and state as the browser. Only the
// embedded WebView2 environment exposes native file dialogs and menu commands.
if (window.chrome?.webview) {
  const host = window.chrome.webview;
  $('browse-workspace').hidden = false;
  click('browse-workspace', () => host.postMessage({ type: 'pickWorkspace', path: $('workspace-path').value || project()?.root || '' }));
  host.addEventListener('message', event => {
    if (event.data?.type === 'workspacePicked' && typeof event.data.path === 'string') {
      $('workspace-path').value = event.data.path;
      $('workspace-path').focus();
    }
  });
  window.auggieDesktop = Object.freeze({
    command(name) {
      const commands = {
        openWorkspace: 'open-workspace', newSession: 'new-session', findFile: 'quick-open',
        saveFile: 'editor-save', exportSession: 'export-session', settings: 'settings',
        toggleWorkbench: 'toggle-workbench', toggleTheme: 'toggle-theme'
      };
      const id = commands[name];
      if (id && !$(id).disabled && !document.querySelector('dialog[open]')) $(id).click();
    },
    async openWorkspace(root) {
      try {
        const data = await api('workspace/open', { root });
        state = await api('state');
        activateProject(data.id);
      } finally {
        window.auggieHostOpeningWorkspace = false;
        renderState();
      }
    },
    closeState() {
      return {
        unsaved: [...tabsByProject.values()].reduce((total, map) => total + [...map.values()].filter(tab => tab.dirty).length, 0),
        active: state.sessions.filter(item => item.status !== 'idle').length + (state.terminals || []).filter(item => item.running).length
      };
    }
  });
}

const splitter = $('splitter');
splitter.addEventListener('pointerdown', event => { splitter.setPointerCapture(event.pointerId); splitter.classList.add('dragging'); });
splitter.addEventListener('pointermove', event => {
  if (!splitter.hasPointerCapture(event.pointerId)) return;
  const width = Math.max(365, Math.min(window.innerWidth - 570, window.innerWidth - event.clientX));
  document.documentElement.style.setProperty('--workbench', width + 'px');
  store('workbench-width', width);
});
splitter.addEventListener('pointerup', () => splitter.classList.remove('dragging'));
splitter.addEventListener('lostpointercapture', () => splitter.classList.remove('dragging'));

document.documentElement.dataset.theme = stored('theme') || 'dark';
window.chrome?.webview?.postMessage({ type: 'themeChanged', theme: document.documentElement.dataset.theme });
if (stored('workbench-width')) document.documentElement.style.setProperty('--workbench', stored('workbench-width') + 'px');
if (stored('workbench') === 'hidden' || (!stored('workbench') && window.innerWidth < 900)) $('layout').classList.add('workbench-hidden');
renderTree(); renderEditor(); renderAttachments();
api('state').then(data => { state = data; renderState(); }).catch(error => toast(error.message, true));
const events = new EventSource('/api/events');
events.addEventListener('state', event => {
  state = JSON.parse(event.data);
  $('status-server').innerHTML = '<span class="local-dot"></span> IDE ready';
  renderState();
});
events.onerror = () => { $('status-server').textContent = 'IDE reconnecting…'; };
setInterval(() => { if (project() && !document.hidden) { checkEditorDisk(); refreshWorkspace(); } }, 9000);
