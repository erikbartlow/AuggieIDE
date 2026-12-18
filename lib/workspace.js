'use strict';

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const exec = promisify(execFile);

const ignored = new Set(['.git', '.auggie-ide', 'node_modules', '.venv', '__pycache__', 'dist', 'build', '.next', 'vendor']);
const fileLimit = 2 * 1024 * 1024;
const writes = new Map();
const relativeName = (value) => value.split(path.sep).join('/');
const version = (value) => crypto.createHash('sha256').update(value).digest('hex');

function ensureInside(root, target) {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('The path is outside the workspace.');
  }
  if (relative.split(path.sep).some(part => ['.git', '.auggie-ide'].includes(part.toLowerCase()))) {
    throw new Error('IDE data and Git internals are protected.');
  }
}

async function resolve(root, name, allowMissing = false) {
  if (typeof name !== 'string' || name.includes('\0')) throw new Error('Invalid path.');
  const absolute = path.resolve(root, name);
  ensureInside(root, absolute);
  let ancestor = absolute;
  while (true) {
    try {
      const real = await fs.realpath(ancestor);
      ensureInside(root, real);
      return absolute;
    } catch (error) {
      if (error.code !== 'ENOENT' || !allowMissing || ancestor === root) throw error;
      // Reject dangling symlinks as well as existing links outside the root.
      try {
        const stat = await fs.lstat(ancestor);
        if (stat.isSymbolicLink()) throw new Error('The path is a dangling symbolic link.');
      } catch (failure) {
        if (failure.code !== 'ENOENT') throw failure;
      }
      ancestor = path.dirname(ancestor);
    }
  }
}

async function openRoot(root) {
  const real = await fs.realpath(path.resolve(root));
  if (!(await fs.stat(real)).isDirectory()) throw new Error('Choose a directory.');
  return real;
}

async function list(root, folder = '') {
  const absolute = await resolve(root, folder);
  const entries = await fs.readdir(absolute, { withFileTypes: true });
  return entries.filter(entry => !['.git', '.auggie-ide'].includes(entry.name) && !entry.isSymbolicLink())
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .map(entry => ({ name: entry.name, path: relativeName(path.relative(root, path.join(absolute, entry.name))), directory: entry.isDirectory() }));
}

async function read(root, name) {
  const absolute = await resolve(root, name);
  const stat = await fs.stat(absolute);
  if (!stat.isFile() || stat.size > fileLimit) throw new Error('The editor supports text files up to 2 MB.');
  const data = await fs.readFile(absolute);
  if (data.includes(0)) throw new Error('This appears to be a binary file.');
  const content = data.toString('utf8');
  if (!Buffer.from(content, 'utf8').equals(data)) throw new Error('This file is not UTF-8 text.');
  return { content, version: version(data) };
}

async function write(root, name, content, expected) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > fileLimit) throw new Error('Invalid file contents or file exceeds 2 MB.');
  const filename = await resolve(root, name, true);
  const target = await fs.realpath(filename).catch(error => {
    if (error.code === 'ENOENT') return filename;
    throw error;
  });
  ensureInside(root, target);
  const previous = writes.get(target) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    await resolve(root, filename, true);
    let stat;
    try { stat = await fs.stat(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat && !stat.isFile()) throw new Error('The target is not a file.');
    if (expected !== undefined && (!stat || version(await fs.readFile(target)) !== expected)) {
      const error = new Error('The file changed on disk. Reload it before saving, or explicitly overwrite.');
      error.status = 409;
      throw error;
    }
    // Save to the same directory first, so a failed write cannot truncate the original.
    const temporary = path.join(path.dirname(target), '.auggie-edit-' + crypto.randomBytes(12).toString('hex'));
    try {
      await fs.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: stat ? stat.mode & 0o777 : 0o666 });
      if (stat) await fs.chmod(temporary, stat.mode & 0o777);
      await fs.rename(temporary, target);
    } finally { await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    return { version: version(content) };
  });
  writes.set(target, operation);
  try { return await operation; }
  finally { if (writes.get(target) === operation) writes.delete(target); }
}

async function create(root, name, directory) {
  const target = await resolve(root, name, true);
  if (directory) await fs.mkdir(target);
  else await fs.writeFile(target, '', { flag: 'wx' });
}

async function rename(root, name, destination) {
  const source = await resolve(root, name);
  const target = await resolve(root, destination, true);
  if (source === root || target === root) throw new Error('Cannot rename the workspace.');
  try {
    await fs.lstat(target);
    throw new Error('A file or folder already exists at that destination.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await fs.rename(source, target);
}

async function remove(root, name) {
  const target = await resolve(root, name);
  if (target === root) throw new Error('Cannot delete the workspace.');
  const stat = await fs.lstat(target);
  if (stat.isDirectory()) await fs.rmdir(target);
  else await fs.unlink(target);
}

async function search(root, query, mode) {
  if (!query || typeof query !== 'string') return { results: [], truncated: false };
  const needle = query.toLowerCase();
  const results = [];
  const pending = [''];
  let scanned = 0;
  while (pending.length && results.length < 250 && scanned < 6000) {
    const folder = pending.pop();
    let entries;
    try { entries = await list(root, folder); } catch (_) { continue; }
    for (const entry of entries) {
      if (ignored.has(entry.name)) continue;
      if (results.length >= 250 || scanned >= 6000) break;
      if (entry.directory) { pending.push(entry.path); continue; }
      scanned++;
      if (mode === 'files') {
        if (entry.path.toLowerCase().includes(needle)) results.push({ path: entry.path });
        continue;
      }
      try {
        const file = await read(root, entry.path);
        const lines = file.content.split(/\r?\n/);
        for (let i = 0; i < lines.length && results.length < 250; i++) {
          if (lines[i].toLowerCase().includes(needle)) results.push({ path: entry.path, line: i + 1, text: lines[i].trim().slice(0, 200) });
        }
      } catch (_) { /* skip unreadable and binary files */ }
    }
  }
  return { results, truncated: pending.length > 0 || results.length >= 250 || scanned >= 6000 };
}

async function git(root, args) {
  const { stdout } = await exec('git', ['--literal-pathspecs', '-c', 'color.ui=false', ...args], { cwd: root, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  return stdout;
}

async function requireGitRoot(root) {
  const gitRoot = await openRoot((await git(root, ['rev-parse', '--show-toplevel'])).trim());
  if (path.relative(gitRoot, root)) throw new Error('Open the Git repository root to use source control.');
}

async function gitStatus(root) {
  let raw;
  try {
    await requireGitRoot(root);
    raw = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  } catch (e) { return { available: false, reason: e.code === 'ENOENT' ? 'Git was not found.' : e.message.startsWith('Open the Git') ? e.message : 'No Git repository in this workspace.', changes: [] }; }
  const changes = [];
  const parts = raw.split('\0').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i].slice(0, 2);
    const name = parts[i].slice(3);
    const original = /[RC]/.test(status) ? parts[++i] : undefined;
    if (name.startsWith('.auggie-ide/')) continue;
    changes.push({ path: name, original, index: status[0], worktree: status[1] });
  }
  const branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => git(root, ['symbolic-ref', '--short', 'HEAD']).catch(() => 'HEAD'))).trim();
  return { available: true, branch, changes };
}

async function diff(root, name, staged) {
  await requireGitRoot(root);
  await resolve(root, name, true);
  const output = await git(root, ['diff', '--no-ext-diff', '--no-color', ...(staged ? ['--cached'] : []), '--', name]);
  if (output || staged) return output;
  const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '--', name]);
  if (!untracked.trim()) return '';
  const file = await read(root, name);
  return '+++ ' + name + '\n' + file.content.split('\n').map(line => '+' + line).join('\n');
}

module.exports = { resolve, openRoot, list, read, write, create, rename, remove, search, git, gitStatus, diff, requireGitRoot };
