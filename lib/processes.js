'use strict';

const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const windows = process.platform === 'win32';

function executable(command) {
  if (!windows || /\.(exe|cmd|bat|com)$/i.test(command)) return command;
  const locations = /[\\/]/.test(command) ? [''] : (process.env.PATH || '').split(path.delimiter);
  for (const location of locations) {
    for (const extension of ['.exe', '.cmd', '.bat', '.com']) {
      const filename = path.join(location.replace(/^"|"$/g, ''), command + extension);
      if (fs.existsSync(filename)) return filename;
    }
  }
  return command;
}

function launch(command, args, cwd, extra = {}) {
  const target = executable(command);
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

module.exports = { launch, stop, shell };
