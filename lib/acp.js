'use strict';

const readline = require('readline');
const { launch, stop } = require('./processes');
const workspace = require('./workspace');

class AcpClient {
  constructor(settings, root, handlers) {
    this.handlers = handlers;
    this.root = root;
    this.serial = 0;
    this.pending = new Map();
    this.permissions = new Map();
    this.closed = false;
    this.child = launch(settings.command, settings.args, root, { env: settings.env || process.env });
    this.child.stdin.on('error', error => this.fail(error));
    this.child.on('error', error => this.fail(new Error('Unable to start Auggie: ' + error.message + '. Check the CLI launcher in Settings.')));
    this.child.on('close', (code, signal) => this.fail(new Error('Auggie disconnected (' + (signal || code) + ').')));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', text => handlers.log(text));
    readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on('line', line => this.receive(line));
  }

  send(message) {
    if (this.closed) throw new Error('The Auggie process is disconnected.');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  request(method, params, timeout = 90000) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('The Auggie process is disconnected.'));
      const id = ++this.serial;
      const timer = timeout ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(method + ' timed out. Check Auggie output and authentication.'));
      }, timeout) : null;
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  notify(method, params) { this.send({ method, params }); }

  async receive(line) {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch (_) { this.handlers.log(line + '\n'); return; }
    if (message.method && Object.prototype.hasOwnProperty.call(message, 'id')) {
      try {
        const result = await this.handleRequest(message.method, message.params || {}, message.id);
        if (!this.closed) this.send({ id: message.id, result });
      } catch (error) {
        if (!this.closed) this.send({ id: message.id, error: { code: error.rpcCode || -32603, message: error.message } });
      }
    } else if (message.method === 'session/update') {
      this.handlers.update(message.params);
    } else if (this.pending.has(message.id)) {
      const pending = this.pending.get(message.id);
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(Object.assign(new Error(message.error.message + (message.error.data ? ' — ' + JSON.stringify(message.error.data) : '')), { rpcCode: message.error.code }));
      else pending.resolve(message.result);
    }
  }

  async handleRequest(method, params, id) {
    if (method === 'session/request_permission') {
      return new Promise(resolve => {
        const key = String(id);
        this.permissions.set(key, { resolve, options: params.options || [] });
        this.handlers.permission(key, params);
      });
    }
    if (method === 'fs/read_text_file') {
      const file = await workspace.read(this.root, params.path);
      const lines = file.content.split(/\r?\n/);
      const start = Math.max(0, (params.line || 1) - 1);
      return { content: params.line || params.limit ? lines.slice(start, params.limit ? start + params.limit : undefined).join('\n') : file.content };
    }
    if (method === 'fs/write_text_file') {
      await workspace.write(this.root, params.path, params.content);
      this.handlers.fileChanged(params.path);
      return {};
    }
    throw Object.assign(new Error('Unsupported client method: ' + method), { rpcCode: -32601 });
  }

  answerPermission(key, option) {
    const pending = this.permissions.get(key);
    if (!pending) return false;
    if (option !== null && !pending.options.some(item => item.optionId === option)) throw new Error('Invalid permission option.');
    this.permissions.delete(key);
    pending.resolve({ outcome: option === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: option } });
    return true;
  }

  cancelPermissions() {
    for (const key of this.permissions.keys()) this.answerPermission(key, null);
  }

  async initialize(nativeFilesystem) {
    const result = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: nativeFilesystem ? { fs: { readTextFile: true, writeTextFile: true } } : {},
      clientInfo: { name: 'auggie-ide', title: 'Auggie IDE', version: '1.0.0' }
    });
    if (result.protocolVersion !== 1) throw new Error('Unsupported ACP protocol version: ' + result.protocolVersion);
    return result;
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.cancelPermissions();
    stop(this.child);
    this.handlers.close(error.message);
  }

  close() { this.fail(new Error('Auggie disconnected.')); }
}

module.exports = AcpClient;
