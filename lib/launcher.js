'use strict';

const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { findExecutable } = require('./processes');
const exec = promisify(execFile);
const windows = process.platform === 'win32';

function agentEnvironment() {
  const env = { ...process.env };
  // Use the private runtime when installed, so npm's Auggie launcher can run on
  // a supported Node version even where the user's system Node is older.
  if (Number(process.versions.node.split('.')[0]) >= 20) {
    const pathKey = Object.keys(env).find(name => name.toUpperCase() === 'PATH') || 'PATH';
    env[pathKey] = [path.dirname(process.execPath), env[pathKey]].filter(Boolean).join(path.delimiter);
  }
  return env;
}

async function defaultWslLauncher(project, settings, env) {
  const wsl = findExecutable('wsl.exe', project.root, env);
  if (!wsl) return null;
  const options = { cwd: project.root, env, windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 };
  try {
    const located = await exec(wsl, ['--exec', 'sh', '-lc', 'command -v auggie'], options);
    const remoteExecutable = located.stdout.trim().split(/\r?\n/).pop();
    if (!remoteExecutable || !remoteExecutable.startsWith('/')) return null;
    const mapped = project.agentCwd || (await exec(wsl, ['--exec', 'wslpath', '-a', '-u', project.root], options)).stdout.trim();
    if (!mapped.startsWith('/')) return null;
    return { command: wsl, args: ['--exec', remoteExecutable, ...settings.args], agentCwd: mapped, env, source: 'WSL' };
  } catch (_) {
    return null;
  }
}

async function resolveLauncher(settings, project) {
  const env = agentEnvironment();
  const executable = findExecutable(settings.command, project.root, env);
  if (executable) {
    const source = windows && /^wsl(?:\.exe)?$/i.test(path.basename(executable)) ? 'WSL' : 'local';
    let agentCwd = project.agentCwd || '';
    if (source === 'WSL' && !agentCwd) {
      // The default WSL launcher can map a Windows workspace automatically.
      // Custom distro arguments need the path supplied in workspace settings.
      const args = settings.args;
      if (args[0] === '--' || args[0] === '--exec') {
        const mapped = await exec(executable, ['--exec', 'wslpath', '-a', '-u', project.root],
          { cwd: project.root, env, windowsHide: true, timeout: 5000 });
        agentCwd = mapped.stdout.trim();
      } else {
        throw new Error('Set the Linux agent working directory for this WSL workspace.');
      }
    }
    return { command: executable, args: settings.args, agentCwd, env, source };
  }

  // Only fall back to the default WSL distribution for the standard launcher.
  // An explicitly configured executable must always be respected.
  if (windows && settings.command.toLowerCase() === 'auggie' && settings.args.includes('--acp')) {
    return defaultWslLauncher(project, settings, env);
  }
  return null;
}

module.exports = { resolveLauncher };
