// Opens a terminal window in front of the user that runs one of this
// project's sign-in commands, and waits for its result. The MCP server uses it
// to have the user type their username and password: the server itself has no
// terminal, and never sees what is typed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { hasDisplay } from './browser.js';

const WAIT_MS = 10 * 60 * 1000;
const ENV = /^(MINERVA|GRADESCOPE)_[A-Z0-9_]+$/;
const LINUX_TERMINALS = [
  ['x-terminal-emulator', '-e'],
  ['gnome-terminal', '--'],
  ['konsole', '-e'],
  ['xfce4-terminal', '-x'],
  ['xterm', '-e'],
];

/** The script the window runs: this project's settings, then node with `args`. */
export function terminalScript(platform, args, env = process.env, node = process.execPath) {
  const vars = Object.entries(env).filter(([k]) => ENV.test(k));
  if (platform === 'win32') {
    const safe = (v) => {
      if (/["\r\n]/.test(v)) throw new Error('Cannot pass a quote or line break to the sign-in window');
      return v.replace(/%/g, '%%');
    };
    return [
      '@echo off',
      'chcp 65001 >nul',
      ...vars.map(([k, v]) => `set "${k}=${safe(v)}"`),
      `${[node, ...args].map((a) => `"${safe(a)}"`).join(' ')} & exit`,
      '',
    ].join('\r\n');
  }
  const q = (v) => `'${v.replace(/'/g, `'\\''`)}'`;
  return ['#!/bin/sh', 'clear', ...vars.map(([k, v]) => `export ${k}=${q(v)}`), `exec ${[node, ...args].map(q).join(' ')}`, ''].join('\n');
}

function opener(file) {
  if (process.platform === 'darwin') return ['/usr/bin/open', ['-a', 'Terminal', file]];
  if (process.platform === 'win32') return ['cmd.exe', ['/d', '/s', '/c', `"start "Sign in" "${file}""`], { windowsVerbatimArguments: true }];
  if (!hasDisplay()) return null;
  const dirs = (process.env.PATH ?? '').split(path.delimiter);
  const found = LINUX_TERMINALS.find(([bin]) => dirs.some((d) => d && fs.existsSync(path.join(d, bin))));
  return found && [found[0], [found[1], 'sh', file]];
}

/**
 * Runs `node ...args --result FILE` in a new terminal window. Resolves to what
 * the command wrote to FILE (see runLoginCli), or null when no window could be
 * opened. `onOpen` is called once it is open.
 */
export async function runInTerminal(args, { onOpen, waitMs = WAIT_MS } = {}) {
  // SSH_CONNECTION: a window would open on a screen the user isn't at.
  if (process.env.SSH_CONNECTION) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sign-in-')); // only this user can open it
  try {
    const result = path.join(dir, 'result.json');
    const file = path.join(dir, process.platform === 'win32' ? 'sign-in.cmd' : 'sign-in.command');
    fs.writeFileSync(file, terminalScript(process.platform, [...args, '--result', result]), { mode: 0o700 });
    const how = opener(file);
    if (!how) return null;
    const child = spawn(how[0], how[1], { detached: true, stdio: 'ignore', ...how[2] });
    const opened = await new Promise((resolve) => {
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        // `open` fails at once when it can't; a terminal just keeps running.
        if (process.platform === 'darwin') child.once('exit', (code) => resolve(code === 0));
        else resolve(true);
      });
    });
    child.unref();
    if (!opened) return null;
    onOpen?.();
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(result)) return JSON.parse(fs.readFileSync(result, 'utf8'));
      await new Promise((r) => setTimeout(r, 500));
    }
    return { signedIn: false, reason: 'The sign-in window was not completed in time.' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
