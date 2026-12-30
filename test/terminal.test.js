// The script a sign-in window runs, and how the command reports back.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { terminalScript } from '../src/terminal.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-terminal-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('the shell script passes arguments and settings through untouched', { skip: process.platform === 'win32' }, () => {
  const show = path.join(dir, 'show.js');
  fs.writeFileSync(show, 'console.log(JSON.stringify([process.argv.slice(2), process.env.MINERVA_X, process.env.OTHER_SECRET]))');
  const odd = `it's $HOME "q" \`id\` & ; \\`;
  const script = terminalScript('linux', [show, odd], { MINERVA_X: odd, OTHER_SECRET: 'x' });
  const file = path.join(dir, 'run.sh');
  fs.writeFileSync(file, script);
  assert.ok(!script.includes('OTHER_SECRET'), 'only this project\'s settings are written');
  const out = spawnSync('sh', [file], { encoding: 'utf8', env: { PATH: process.env.PATH, TERM: 'dumb' } }).stdout;
  assert.deepEqual(JSON.parse(out.trim().split('\n').pop()), [[odd, odd].slice(0, 1), odd, null]);
});

test('the Windows script quotes arguments and refuses what it cannot quote', () => {
  const s = terminalScript('win32', ['C:\\a b\\login.js', '100%'], { MINERVA_X: 'a&b' }, 'C:\\node.exe');
  assert.match(s, /set "MINERVA_X=a&b"\r\n/);
  assert.match(s, /"C:\\node\.exe" "C:\\a b\\login\.js" "100%%" & exit\r\n/);
  assert.throws(() => terminalScript('win32', ['a"b'], {}), /quote/);
});

test('a sign-in command reports its outcome even when it cannot ask', () => {
  const result = path.join(dir, 'result.json');
  const r = spawnSync(process.execPath, ['src/login.js', '--new-account', '--result', result], {
    encoding: 'utf8',
    env: { ...process.env, MINERVA_MCP_HOME: path.join(dir, 'home') },
    input: '',
  });
  assert.equal(r.status, 1);
  const out = JSON.parse(fs.readFileSync(result, 'utf8'));
  assert.equal(out.signedIn, false);
  assert.match(out.reason, /in a terminal/);
});
