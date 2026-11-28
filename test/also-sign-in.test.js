// One sign-in by hand covers both services: the other one is signed in
// silently right after. Uses a fake sign-in, so no browser opens.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minerva-also-sign-in-'));
process.env.MINERVA_MCP_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));
const { alsoSignIn, setOtherLoginForTests } = await import('../src/auth.js');
after(() => setOtherLoginForTests());

test('after a sign-in by hand, the other service is signed in too', async () => {
  const calls = [];
  setOtherLoginForTests(async (s) => (calls.push(s), { signedIn: true }));
  const r = await alsoSignIn('minerva', { signedIn: true, mode: 'interactive', userName: 'u' });
  assert.deepEqual(calls, ['gradescope']);
  assert.deepEqual(r.alsoSignedIn, { service: 'gradescope', signedIn: true });
  assert.equal(r.userName, 'u');

  const g = await alsoSignIn('gradescope', { signedIn: true, mode: 'terminal' });
  assert.deepEqual(calls, ['gradescope', 'minerva']);
  assert.equal(g.alsoSignedIn.service, 'minerva');
});

test('a silent refresh or a failed sign-in does not touch the other service', async () => {
  let called = false;
  setOtherLoginForTests(async () => ((called = true), { signedIn: true }));
  const silent = { signedIn: true, mode: 'silent' };
  assert.equal(await alsoSignIn('minerva', silent), silent);
  const failed = { signedIn: false, mode: 'interactive' };
  assert.equal(await alsoSignIn('minerva', failed), failed);
  assert.equal(called, false);
});

test('when the other service fails, this sign-in still counts', async () => {
  setOtherLoginForTests(async () => {
    throw new Error('no browser');
  });
  const r = await alsoSignIn('minerva', { signedIn: true, mode: 'interactive' });
  assert.equal(r.signedIn, true);
  assert.deepEqual(r.alsoSignedIn, { service: 'gradescope', signedIn: false });

  setOtherLoginForTests(async () => ({ signedIn: false, needsUser: true }));
  assert.equal((await alsoSignIn('gradescope', { signedIn: true, mode: 'interactive' })).alsoSignedIn.signedIn, false);
});
