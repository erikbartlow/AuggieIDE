'use strict';

const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const windows = process.platform === 'win32';

function findExecutable(command, cwd, env = process.env) {
  const directPath = path.isAbsolute(command) || /[\\/]/.test(command);
  const pathValue = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] || '';
  const locations = directPath ? [cwd] : pathValue.split(path.delimiter).filter(Boolean);
  if (!directPath && /^auggie(?:\.(exe|cmd|bat))?$/i.test(command)) {
    const npmPrefix = env.npm_config_prefix || env.NPM_CONFIG_PREFIX;
    if (npmPrefix) locations.push(windows ? npmPrefix : path.join(npmPrefix, 'bin'));
    if (windows && env.APPDATA) locations.push(path.join(env.APPDATA, 'npm'));
    if (!windows && env.HOME) locations.push(path.join(env.HOME, '.local', 'bin'), path.join(env.HOME, '.npm-global', 'bin'));
  }
  const names = windows && !/\.(exe|cmd|bat|com)$/i.test(command)
    ? ['.exe', '.cmd', '.bat', '.com'].map(extension => command + extension)
    : [command];
  for (const location of locations) {
    for (const name of names) {
      const filename = path.resolve(location.replace(/^"|"$/g, ''), name);
      try {
        if (!fs.statSync(filename).isFile()) continue;
        if (!windows) fs.accessSync(filename, fs.constants.X_OK);
        return filename;
      } catch (_) { /* try the next location */ }
    }
  }
  return null;
}

function launch(command, args, cwd, extra = {}) {
  const target = findExecutable(command, cwd, extra.env || process.env) || command;
  const opts = { cwd, windowsHide: true, detached: !windows, stdio: 'pipe', ...extra };
  if (windows && /\.(cmd|bat)$/i.test(target)) {
    // Batch entry points require cmd.exe. Launcher settings are local trusted configuration.
    const quote = arg => '"' + String(arg).replace(/"/g, '""') + '"';
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + [target, ...args].map(quote).join(' ') + '"'], { ...opts, windowsVerbatimArguments: true });
  }
  return spawn(target, args, opts);
}

function stop(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (windows) {
    execFile('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => child.kill());
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch (_) { child.kill(); }
  }
}

function shell(command, cwd) {
  return windows
    ? launch('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', command], cwd)
    : launch(process.env.SHELL || '/bin/sh', ['-c', command], cwd);
}

module.exports = { launch, stop, shell, findExecutable };
