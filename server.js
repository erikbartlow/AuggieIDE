'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AcpClient = require('./lib/acp');
const workspace = require('./lib/workspace');
const { shell, stop } = require('./lib/processes');
const { resolveLauncher } = require('./lib/launcher');

const dataDir = path.resolve(process.env.AUGGIE_IDE_DATA || path.join(__dirname, '.auggie-ide'));
const dataFile = path.join(dataDir, 'state.json');
const publicDir = path.join(__dirname, 'public');
const id = () => crypto.randomBytes(12).toString('hex');
const now = () => new Date().toISOString();
const defaultSettings = { command: process.env.AUGGIE_COMMAND || 'auggie', args: ['--acp'], autoConnect: true };
const clients = new Map();
const connectionAttempts = new Map();
const terminals = new Map();
const watchers = new Set();
let state = { settings: defaultSettings, workspaces: [], sessions: [] };
try { state = { ...state, ...JSON.parse(fs.readFileSync(dataFile, 'utf8')) }; }
catch (error) { if (error.code !== 'ENOENT') throw error; }
state.settings = { ...defaultSettings, ...state.settings };
for (const session of state.sessions) {
  session.status = 'idle';
  session.connected = false;
  session.permissions = [];
  session.config = {};
  session.cliAvailable = null;
}
let publishTimer;
let saveTimer;

function save() {
  clearTimeout(saveTimer);
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = dataFile + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(state));
  fs.renameSync(temporary, dataFile);
}

function snapshot() {
  return { ...state, terminals: [...terminals.values()].map(({ child, ...rest }) => rest), platform: process.platform };
}

function publish() {
  clearTimeout(publishTimer);
  publishTimer = undefined;
  const payload = 'event: state\ndata: ' + JSON.stringify(snapshot()) + '\n\n';
  for (const response of watchers) response.write(payload);
}

function changed() {
  if (!publishTimer) publishTimer = setTimeout(publish, 50);
  if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = undefined; save(); }, 300);
}

function event(session, entry) {
  session.entries.push({ id: id(), time: now(), ...entry });
  session.updatedAt = now();
  changed();
}

function findWorkspace(workspaceId) {
  const project = state.workspaces.find(item => item.id === workspaceId);
  if (!project) throw new Error('Workspace not found.');
  return project;
}

function findSession(sessionId) {
  const session = state.sessions.find(item => item.id === sessionId);
  if (!session) throw new Error('Session not found.');
  return session;
}

function makeSession(project) {
  const session = { id: id(), workspaceId: project.id, title: 'New session', entries: [], permissions: [], config: {}, status: 'idle', connected: false, createdAt: now(), updatedAt: now() };
  state.sessions.unshift(session);
  changed();
  return session;
}

async function openWorkspace(root, agentCwd) {
  const real = await workspace.openRoot(root);
  let project = state.workspaces.find(item => item.root === real);
  if (!project) {
    project = { id: id(), name: path.basename(real) || real, root: real, agentCwd: agentCwd || '', createdAt: now() };
    state.workspaces.push(project);
    makeSession(project);
  } else if (agentCwd !== undefined && agentCwd !== project.agentCwd) {
    if (state.sessions.some(item => item.workspaceId === project.id && (clients.has(item.id) || item.agentId))) throw new Error('Use a new workspace or keep the original agent directory for existing sessions.');
    project.agentCwd = agentCwd;
  }
  changed();
  return project;
}

function configFrom(session, result) {
  if (!result) return;
  for (const key of ['configOptions', 'modes', 'models']) {
    if (result[key]) session.config[key] = result[key];
  }
  changed();
}

function handleUpdate(session, update, replay) {
  if (!update) return;
  const type = update.sessionUpdate;
  if (type === 'config_option_update') configFrom(session, update);
  else if (type === 'current_mode_update') {
    if (session.config.modes) session.config.modes.currentModeId = update.currentModeId;
  } else if (type === 'available_commands_update') session.config.commands = update.availableCommands;
  else if (type === 'usage_update') session.usage = update;
  else if (replay) return;
  else if (type === 'agent_message_chunk' || type === 'agent_thought_chunk' || type === 'user_message_chunk') {
    if (type === 'user_message_chunk') return;
    const kind = type === 'agent_thought_chunk' ? 'thought' : 'assistant';
    const content = update.content || {};
    const text = content.type === 'text' ? content.text : '[ ' + (content.type || 'content') + ' ]';
    const last = session.entries[session.entries.length - 1];
    if (last && last.kind === kind && last.turn === session.turn) last.text += text || '';
    else event(session, { kind, text: text || '', turn: session.turn });
  } else if (type === 'tool_call' || type === 'tool_call_update') {
    const existing = session.entries.find(entry => entry.kind === 'tool' && entry.tool.toolCallId === update.toolCallId && entry.turn === session.turn);
    if (existing) existing.tool = { ...existing.tool, ...update };
    else event(session, { kind: 'tool', tool: update, turn: session.turn });
  } else if (type === 'plan') session.plan = update.entries || [];
  else if (type === 'notice') event(session, { kind: 'info', text: update.message || JSON.stringify(update) });
  session.updatedAt = now();
  changed();
}

async function connect(session, automatic = false) {
  const existing = clients.get(session.id);
  if (existing && existing.ready) return existing.ready;
  const project = findWorkspace(session.workspaceId);
  session.status = 'connecting';
  session.error = null;
  session.log = '';
  session.config = {};
  session.cliAvailable = null;
  const attempt = { cancelled: false };
  connectionAttempts.set(session.id, attempt);
  changed();
  let replay = false;
  let client;
  try {
    const launcher = await resolveLauncher(state.settings, project);
    if (attempt.cancelled) throw new Error('Connection cancelled.');
    if (!launcher) {
      session.cliAvailable = false;
      session.status = 'idle';
      changed();
      if (automatic) return null;
      throw new Error('Auggie CLI was not found. Install Auggie or configure its executable in Settings.');
    }
    session.cliAvailable = true;
    session.cliSource = launcher.source;
    client = new AcpClient(launcher, project.root, {
      update: ({ update }) => handleUpdate(session, update, replay),
      log: text => { session.log = ((session.log || '') + text).slice(-16000); changed(); },
      permission: (key, params) => {
        const reported = session.entries.find(entry => entry.kind === 'tool' && entry.turn === session.turn && entry.tool.toolCallId === params.toolCall?.toolCallId);
        session.permissions.push({ key, ...params, toolCall: { ...reported?.tool, ...params.toolCall } });
        changed();
      },
      fileChanged: name => { session.lastFileChange = { path: name, time: now() }; changed(); },
      close: message => {
        if (clients.get(session.id) !== client) return;
        clients.delete(session.id);
        session.connected = false;
        session.permissions = [];
        session.status = 'idle';
        session.error = message;
        changed();
      }
    });
    clients.set(session.id, client);
    client.ready = (async () => {
      const info = await client.initialize(!launcher.agentCwd && launcher.source !== 'WSL');
      session.agentInfo = info.agentInfo || { name: 'Auggie' };
      session.authMethods = info.authMethods || [];
      const params = { cwd: launcher.agentCwd || project.root, mcpServers: [] };
      const agentLocation = launcher.source + ':' + params.cwd;
      let result;
      if (session.agentId && (!session.agentLocation || session.agentLocation === agentLocation) && info.agentCapabilities && info.agentCapabilities.loadSession) {
        replay = true;
        try { result = await client.request('session/load', { ...params, sessionId: session.agentId }); }
        finally { replay = false; }
      } else {
        result = await client.request('session/new', params);
        if (session.agentId && session.entries.some(entry => entry.kind === 'user')) {
          session.needsContext = true;
          event(session, { kind: 'info', text: 'The previous ACP session cannot be loaded with the current connection. Your next prompt will include the recent conversation as context.' });
        }
        session.agentId = result.sessionId;
      }
      if (!session.agentId) throw new Error('Auggie did not provide a session ID.');
      session.agentLocation = agentLocation;
      configFrom(session, result);
      session.connected = true;
      session.status = 'idle';
      changed();
      return client;
    })();
    return await client.ready;
  } catch (error) {
    if (client) client.close();
    session.status = 'idle';
    session.error = attempt.cancelled && automatic ? null : error.message;
    changed();
    throw error;
  } finally {
    if (connectionAttempts.get(session.id) === attempt) connectionAttempts.delete(session.id);
  }
}

function cancel(session) {
  const client = clients.get(session.id);
  if (session.status === 'connecting') {
    const attempt = connectionAttempts.get(session.id);
    if (attempt) attempt.cancelled = true;
    if (client) client.close();
    else {
      session.status = 'cancelling';
      changed();
    }
    return;
  }
  if (!client) return;
  if (session.status !== 'running' && session.status !== 'cancelling') return;
  session.status = 'cancelling';
  client.notify('session/cancel', { sessionId: session.agentId });
  client.cancelPermissions();
  session.permissions = [];
  for (const entry of session.entries) {
    if (entry.kind === 'tool' && ['pending', 'in_progress'].includes(entry.tool.status)) entry.tool.status = 'cancelled';
  }
  changed();
}

async function prompt(session, text, attachments) {
  if (session.status !== 'idle') throw new Error('This session is busy.');
  const files = Array.isArray(attachments) ? attachments : [];
  // Reserve the turn before awaiting the connection so simultaneous sends cannot overlap.
  session.status = 'connecting';
  changed();
  const previous = session.entries.filter(entry => entry.kind === 'user' || entry.kind === 'assistant');
  session.turn = id();
  if (!previous.some(entry => entry.kind === 'user')) session.title = text.trim().replace(/\s+/g, ' ').slice(0, 65);
  event(session, { kind: 'user', text, attachments: files, turn: session.turn });
  try {
    const client = await connect(session);
    session.status = 'running';
    session.error = null;
    session.plan = [];
    changed();
    let instruction = text;
    if (session.needsContext) instruction = 'Previous conversation for context:\n' + previous.map(entry => entry.kind + ': ' + entry.text).join('\n').slice(-30000) + '\n\nNew request:\n' + text;
    if (files.length) instruction += '\n\nWorkspace files to consider:\n' + files.map(file => '- ' + file).join('\n');
    const result = await client.request('session/prompt', { sessionId: session.agentId, prompt: [{ type: 'text', text: instruction }] }, 0);
    session.needsContext = false;
    if (result && result.stopReason && result.stopReason !== 'end_turn') event(session, { kind: 'info', text: 'Turn finished: ' + result.stopReason.replace(/_/g, ' ') });
  } catch (error) {
    session.error = error.message;
    event(session, { kind: 'error', text: error.message });
  } finally {
    session.status = 'idle';
    session.permissions = [];
    changed();
  }
}

async function setConfig(session, body) {
  if (!session.connected || !clients.has(session.id)) throw new Error('Connect the session first.');
  const client = clients.get(session.id);
  const params = { sessionId: session.agentId };
  if (body.kind === 'mode') {
    await client.request('session/set_mode', { ...params, modeId: body.value });
    session.config.modes.currentModeId = body.value;
  } else if (body.kind === 'model') {
    try { await client.request('session/set_model', { ...params, modelId: body.value }); }
    catch (error) { if (error.rpcCode !== -32601) throw error; await client.request('_session/set_model', { ...params, modelId: body.value }); }
    session.config.models.currentModelId = body.value;
  } else {
    configFrom(session, await client.request('session/set_config_option', { ...params, configId: body.configId, value: body.value, ...(typeof body.value === 'boolean' ? { type: 'boolean' } : {}) }));
  }
  changed();
}

function terminalFor(project) {
  if (!terminals.has(project.id)) terminals.set(project.id, { workspaceId: project.id, output: '', running: false, command: '' });
  return terminals.get(project.id);
}

function runCommand(project, command) {
  const terminal = terminalFor(project);
  if (terminal.running) {
    terminal.child.stdin.write(command + '\n');
    return;
  }
  terminal.output = (terminal.output + '\n> ' + command + '\n').slice(-250000);
  terminal.running = true;
  terminal.command = command;
  const child = shell(command, project.root);
  terminal.child = child;
  const append = text => { terminal.output = (terminal.output + text).slice(-250000); changed(); };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', append); child.stderr.on('data', append);
  child.stdin.on('error', error => append('\n' + error.message + '\n'));
  child.on('error', error => append(error.message + '\n'));
  child.on('close', (code, signal) => {
    terminal.running = false;
    delete terminal.child;
    append('\n[Process exited: ' + (signal || code) + ']\n');
  });
  changed();
}

async function bodyOf(request) {
  if (!request.headers['content-type'] || !request.headers['content-type'].startsWith('application/json')) throw Object.assign(new Error('Expected JSON request.'), { status: 415 });
  const chunks = [];
  let size = 0;
  for await (const piece of request) {
    size += piece.length;
    if (size > 4 * 1024 * 1024) throw Object.assign(new Error('Request is too large.'), { status: 413 });
    chunks.push(piece);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function json(response, data, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function api(request, response, url) {
  const route = url.pathname;
  if (request.method === 'GET' && route === '/api/state') return json(response, snapshot());
  if (request.method === 'GET' && route === '/api/events') {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    watchers.add(response);
    response.write('event: state\ndata: ' + JSON.stringify(snapshot()) + '\n\n');
    const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), 20000);
    response.on('close', () => { clearInterval(heartbeat); watchers.delete(response); });
    return;
  }
  if (request.method !== 'POST' || request.headers['x-auggie-ide'] !== '1') return json(response, { error: 'Invalid API request.' }, 403);
  const body = await bodyOf(request);
  if (route === '/api/host/shutdown') {
    if (!process.env.AUGGIE_IDE_SHUTDOWN_TOKEN || body.token !== process.env.AUGGIE_IDE_SHUTDOWN_TOKEN) return json(response, { error: 'Invalid desktop host token.' }, 403);
    json(response, { ok: true });
    setTimeout(shutdown, 25);
    return;
  }
  if (route === '/api/workspace/open') return json(response, await openWorkspace(body.root, body.agentCwd));
  if (route === '/api/settings') {
    if (typeof body.command !== 'string' || !body.command.trim() || !Array.isArray(body.args) || body.args.some(arg => typeof arg !== 'string')) throw new Error('Enter a CLI executable and an array of arguments.');
    if (body.autoConnect !== undefined && typeof body.autoConnect !== 'boolean') throw new Error('Auto-connect must be a boolean.');
    const command = body.command.trim();
    const changedLauncher = command !== state.settings.command || JSON.stringify(body.args) !== JSON.stringify(state.settings.args);
    if (changedLauncher && (clients.size || connectionAttempts.size)) throw new Error('Disconnect active sessions before changing the CLI launcher.');
    state.settings = { command, args: body.args, autoConnect: body.autoConnect ?? state.settings.autoConnect };
    if (changedLauncher) {
      for (const session of state.sessions) session.cliAvailable = null;
    }
    changed(); return json(response, state.settings);
  }
  if (route.startsWith('/api/session/')) {
    if (route === '/api/session/new') return json(response, makeSession(findWorkspace(body.workspaceId)));
    const session = findSession(body.id);
    switch (route) {
      case '/api/session/connect':
        if (body.automatic === true && (!state.settings.autoConnect || session.status !== 'idle' || session.connected)) break;
        if (session.status !== 'idle') throw new Error('The session is busy.');
        connect(session, body.automatic === true).catch(() => {}); break;
      case '/api/session/disconnect':
        if (clients.has(session.id)) clients.get(session.id).close();
        session.error = null; break;
      case '/api/session/prompt':
        if (session.status !== 'idle') throw new Error('The session is busy.');
        if (typeof body.text !== 'string' || !body.text.trim()) throw new Error('Enter a prompt.');
        if (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.some(file => typeof file !== 'string'))) throw new Error('Invalid file attachments.');
        // Validate attachment paths before accepting the asynchronous operation.
        for (const file of body.attachments || []) await workspace.resolve(findWorkspace(session.workspaceId).root, file);
        if (session.status !== 'idle') throw new Error('The session is busy.');
        prompt(session, body.text.trim(), body.attachments).catch(error => { session.status = 'idle'; session.error = error.message; changed(); }); break;
      case '/api/session/cancel': cancel(session); break;
      case '/api/session/permission': {
        const client = clients.get(session.id);
        if (!client || !client.answerPermission(body.key, body.option)) throw new Error('The permission request has expired.');
        session.permissions = session.permissions.filter(item => item.key !== body.key); break;
      }
      case '/api/session/config': await setConfig(session, body); break;
      case '/api/session/rename':
        if (typeof body.title !== 'string' || !body.title.trim()) throw new Error('Session title cannot be empty.');
        session.title = body.title.trim().slice(0, 120); break;
      case '/api/session/delete':
        if (session.status !== 'idle') throw new Error('Stop the session before removing it.');
        if (clients.has(session.id)) clients.get(session.id).close();
        state.sessions = state.sessions.filter(item => item.id !== session.id); break;
      default: return json(response, { error: 'Unknown session operation.' }, 404);
    }
    changed(); return json(response, { ok: true });
  }
  const project = findWorkspace(body.workspaceId);
  const root = project.root;
  switch (route) {
    case '/api/files/list': return json(response, await workspace.list(root, body.path || ''));
    case '/api/files/read': return json(response, await workspace.read(root, body.path));
    case '/api/files/write': return json(response, await workspace.write(root, body.path, body.content, body.version));
    case '/api/files/create': await workspace.create(root, body.path, body.directory); break;
    case '/api/files/rename': await workspace.rename(root, body.path, body.destination); break;
    case '/api/files/delete': await workspace.remove(root, body.path); break;
    case '/api/files/search': return json(response, await workspace.search(root, body.query, body.mode));
    case '/api/git/status': return json(response, await workspace.gitStatus(root));
    case '/api/git/diff': return json(response, { diff: await workspace.diff(root, body.path, body.staged) });
    case '/api/git/stage':
      await workspace.requireGitRoot(root);
      await workspace.resolve(root, body.path, true);
      await workspace.git(root, ['add', '--', body.path]); break;
    case '/api/git/unstage':
      await workspace.requireGitRoot(root);
      await workspace.resolve(root, body.path, true);
      await workspace.git(root, ['reset', '--', body.path]); break;
    case '/api/git/commit':
      await workspace.requireGitRoot(root);
      if (typeof body.message !== 'string' || !body.message.trim()) throw new Error('Enter a commit message.');
      await workspace.git(root, ['commit', '-m', body.message.trim()]); break;
    case '/api/terminal/run':
      if (typeof body.command !== 'string' || (!body.command.trim() && !terminalFor(project).running)) throw new Error('Enter a command.');
      runCommand(project, body.command); break;
    case '/api/terminal/eof':
      if (terminalFor(project).running) terminalFor(project).child.stdin.end();
      break;
    case '/api/terminal/stop': stop(terminalFor(project).child); break;
    case '/api/terminal/clear': terminalFor(project).output = ''; break;
    default: return json(response, { error: 'Unknown endpoint.' }, 404);
  }
  changed(); return json(response, { ok: true });
}

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const server = http.createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  try {
    const host = request.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host) || (request.headers.origin && request.headers.origin !== 'http://' + host)) return json(response, { error: 'Local connections only.' }, 403);
    const url = new URL(request.url, 'http://' + host);
    if (url.pathname.startsWith('/api/')) return await api(request, response, url);
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!['index.html', 'style.css', 'app.js'].includes(name)) return json(response, { error: 'Not found.' }, 404);
    response.writeHead(200, { 'Content-Type': types[path.extname(name)], 'Cache-Control': 'no-cache' });
    fs.createReadStream(path.join(publicDir, name)).pipe(response);
  } catch (error) {
    if (!response.headersSent) json(response, { error: error.message }, error.status || 400);
    else response.end();
  }
});

async function start() {
  if (!state.workspaces.length) await openWorkspace(process.env.AUGGIE_IDE_WORKSPACE || process.cwd());
  server.listen(Number(process.env.PORT || 4317), '127.0.0.1', () => {
    console.log('Auggie IDE running at http://127.0.0.1:' + server.address().port);
  });
}

function shutdown() {
  for (const client of clients.values()) client.close();
  for (const terminal of terminals.values()) stop(terminal.child);
  save();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
if (require.main === module) start().catch(error => { console.error(error); process.exitCode = 1; });
