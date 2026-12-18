'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auggie-ide-test-'));
const project = path.join(root, 'project');
const storage = path.join(root, 'state');
const fakeBin = path.join(root, 'fixture-bin');
const app = path.resolve(__dirname, '..');
const hostToken = 'integration-test-host-token';
let server, port;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function start() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PORT: '0', AUGGIE_IDE_DATA: storage, AUGGIE_IDE_WORKSPACE: project, AUGGIE_IDE_SHUTDOWN_TOKEN: hostToken, AUGGIE_COMMAND: 'auggie' };
    const pathKey = Object.keys(env).find(name => name.toUpperCase() === 'PATH') || 'PATH';
    env[pathKey] = fakeBin + path.delimiter + (env[pathKey] || '');
    server = spawn(process.execPath, [path.join(app, 'server.js')], {
      cwd: app, env, windowsHide: true
    });
    server.stdout.on('data', data => {
      const match = String(data).match(/127\.0\.0\.1:(\d+)/);
      if (match) { port = Number(match[1]); resolve(); }
    });
    server.stderr.on('data', data => process.stderr.write(data));
    server.on('error', reject);
    server.on('exit', code => { if (!port) reject(new Error('Server exited: ' + code)); });
  });
}

function request(route, body, allowed = true) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/' + route, method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'Content-Type': 'application/json', ...(allowed ? { 'X-Auggie-IDE': '1' } : {}) } }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => {
        const data = (response.headers['content-type'] || '').includes('json') ? JSON.parse(text) : text;
        resolve({ status: response.statusCode, data });
      });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function api(route, body) {
  const result = await request('api/' + route, body);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data;
}

async function until(predicate) {
  for (let i = 0; i < 120; i++) {
    const state = await api('state');
    const value = predicate(state);
    if (value) return value;
    await delay(50);
  }
  throw new Error('Timed out waiting for IDE state.');
}

async function shutdown() {
  if (!server || server.exitCode !== null) return;
  await delay(400); // allow queued persistence to flush before terminating on Windows
  const exited = new Promise(resolve => server.once('exit', resolve));
  server.kill();
  await exited;
}

async function main() {
  fs.mkdirSync(project);
  fs.mkdirSync(fakeBin);
  if (process.platform === 'win32') {
    // npm commonly installs a POSIX shim next to its Windows .cmd shim.
    fs.writeFileSync(path.join(fakeBin, 'auggie'), '#!/bin/sh\nexit 1\n');
    fs.writeFileSync(path.join(fakeBin, 'auggie.cmd'), '@echo off\r\n"' + process.execPath + '" "' + path.join(__dirname, 'fixture-agent.js') + '" %*\r\n');
  } else {
    const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
    fs.writeFileSync(path.join(fakeBin, 'auggie'), '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(path.join(__dirname, 'fixture-agent.js')) + ' "$@"\n', { mode: 0o755 });
  }
  fs.writeFileSync(path.join(project, 'hello.txt'), 'Hello, é!\n');
  execFileSync('git', ['init', '-q'], { cwd: project });
  await start();
  const initial = await api('state');
  const workspaceId = initial.workspaces[0].id;
  const sessionId = initial.sessions[0].id;
  const ws = (route, body = {}) => api(route, { workspaceId, ...body });
  const session = (route, body = {}) => api('session/' + route, { id: sessionId, ...body });

  assert.ok((await request('')).data.includes('Auggie IDE'));
  assert.equal((await request('api/files/list', { workspaceId }, false)).status, 403);
  assert.equal((await request('api/files/read', { workspaceId, path: '../outside.txt' })).status, 400);
  assert.equal((await ws('files/list'))[0].name, 'hello.txt');
  const file = await ws('files/read', { path: 'hello.txt' });
  assert.equal(file.content, 'Hello, é!\n');
  await ws('files/write', { path: 'hello.txt', content: 'Edited file\n', version: file.version });
  assert.equal((await request('api/files/write', { workspaceId, path: 'hello.txt', content: 'stale', version: file.version })).status, 409);
  const latest = await ws('files/read', { path: 'hello.txt' });
  const simultaneous = await Promise.all([
    request('api/files/write', { workspaceId, path: 'hello.txt', content: 'Edited first\n', version: latest.version }),
    request('api/files/write', { workspaceId, path: 'hello.txt', content: 'Edited second\n', version: latest.version })
  ]);
  assert.deepEqual(simultaneous.map(result => result.status).sort(), [200, 409]);
  await ws('files/write', { path: 'hello.txt', content: 'Edited file\n' });
  assert.equal((await ws('files/search', { query: 'edited', mode: 'content' })).results[0].line, 1);
  await ws('files/create', { path: 'new.txt' });
  await ws('files/rename', { path: 'new.txt', destination: 'renamed.txt' });
  await ws('files/delete', { path: 'renamed.txt' });
  assert.ok((await ws('git/status')).available);
  assert.ok((await ws('git/diff', { path: 'hello.txt' })).diff.includes('+Edited file'));
  await ws('git/stage', { path: 'hello.txt' });
  assert.equal((await ws('git/status')).changes[0].index, 'A');
  assert.ok((await ws('git/diff', { path: 'hello.txt', staged: true })).diff.includes('+Edited file'));
  await ws('git/unstage', { path: 'hello.txt' });
  assert.equal((await ws('git/status')).changes[0].index, '?');
  await ws('terminal/run', { command: 'echo IDE-terminal-test' });
  await until(state => state.terminals[0] && !state.terminals[0].running && state.terminals[0].output.includes('IDE-terminal-test'));
  console.log('PASS workspace CRUD, search, Git diff/staging, terminal, API boundary');

  assert.equal(initial.settings.autoConnect, true);
  await api('settings', { command: 'auggie', args: ['--acp'], autoConnect: false });
  await session('connect', { automatic: true });
  assert.equal((await api('state')).sessions[0].status, 'idle');
  await api('settings', { command: 'auggie', args: ['--acp'], autoConnect: true });
  await session('connect', { automatic: true });
  const autoConnected = await until(state => state.sessions[0].connected && state.sessions[0]);
  assert.equal(autoConnected.cliSource, 'local');
  console.log('PASS automatic discovery and connection using an installed CLI launcher on PATH');
  await session('config', { configId: 'mode', value: 'work' });
  assert.equal((await api('state')).sessions[0].config.configOptions[0].currentValue, 'work');
  await session('prompt', { text: 'Edit the file', attachments: ['hello.txt'] });
  const permission = await until(state => state.sessions[0].permissions[0]);
  assert.equal((await request('api/session/prompt', { id: sessionId, text: 'Overlap' })).status, 400);
  await session('permission', { key: permission.key, option: 'allow' });
  const completed = await until(state => state.sessions[0].status === 'idle' && state.sessions[0].entries.find(entry => entry.kind === 'tool' && entry.tool.status === 'completed') && state.sessions[0]);
  assert.equal(completed.entries.find(entry => entry.kind === 'assistant').text, 'A streamed response.');
  assert.equal((await ws('files/read', { path: 'hello.txt' })).content, 'Written by ACP fixture\n');
  await session('prompt', { text: 'Cancel this turn' });
  await until(state => state.sessions[0].entries.find(entry => entry.kind === 'thought'));
  await session('cancel');
  await until(state => state.sessions[0].status === 'idle');
  await session('disconnect');
  const before = (await api('state')).sessions[0].entries.length;
  await shutdown();
  port = undefined;
  await start();
  assert.equal((await api('state')).sessions[0].entries.length, before);
  await session('connect', { automatic: true });
  const resumed = await until(state => state.sessions[0].connected && state.sessions[0]);
  assert.equal(resumed.entries.length, before);
  await session('disconnect');
  console.log('PASS ACP negotiation, config, streaming, permission, file write, cancellation, persistence and resume');

  await api('settings', { command: 'auggie-nonexistent-test-executable', args: ['--acp'] });
  await session('connect', { automatic: true });
  const unavailable = await until(state => state.sessions[0].status === 'idle' && state.sessions[0].cliAvailable === false && state.sessions[0]);
  assert.equal(unavailable.error, null);
  await session('connect');
  await until(state => state.sessions[0].status === 'idle' && state.sessions[0].error);
  console.log('PASS missing CLI recovery');
  assert.equal((await request('api/host/shutdown', { token: 'invalid' })).status, 403);
  const exited = new Promise(resolve => server.once('exit', resolve));
  await api('host/shutdown', { token: hostToken });
  assert.equal(await exited, 0);
  console.log('PASS authenticated desktop host shutdown');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await shutdown();
  // Only remove the directory created by this test, inside the OS temporary directory.
  if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('auggie-ide-test-')) fs.rmSync(root, { recursive: true, force: true });
});
