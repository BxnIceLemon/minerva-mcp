// Saved credentials and filling them in, with a fake store and a fake page.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-password-test-'));
process.env.MINERVA_MCP_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));
const { saveCredentials, savedCredentials, forgetCredentials, setStoreForTests } = await import('../src/password.js');
const { loginAccount } = await import('../src/auth.js');
const { autofill, CredentialsRejected } = await import('../src/sso.js');

const SERVICES = ['minerva', 'gradescope'];
const HOST = 'login.microsoftonline.com';
const screen = (over) => ({ host: HOST, title: '', text: '', proofs: [], msNumber: '', msError: '', duoCode: '', ...over });

// Shows each screen for two polls, then aborts.
async function play(screens, opts = {}) {
  const queue = screens.flatMap((s) => [s, s]);
  const stop = new AbortController();
  const log = [];
  const page = {
    evaluate: async () => {
      if (queue.length === 1) stop.abort();
      return queue.shift();
    },
    fill: async (sel, v) => log.push(`${sel}=${v}`),
    click: async (sel) => log.push(sel),
    waitForTimeout: async () => {},
  };
  await autofill(page, { username: 'ab12cd', password: 'made-up', signal: stop.signal, ...opts });
  return log;
}

test('fills username and password once each, and leaves Duo alone', async () => {
  const duo = screen({ host: 'api-0000aaaa.duosecurity.com', text: 'Enter a passcode', duoPasscode: true });
  assert.deepEqual(await play([screen({ username: true }), screen({ password: true }), screen({ external: true }), duo, screen({ kmsi: true })]), [
    'input[name=loginfmt]=ab12cd@leeds.ac.uk',
    '#idSIButton9',
    'input[name=passwd]=made-up',
    '#idSIButton9',
    '#idSIButton9',
    '#idSIButton9',
  ]);
});

test('a refused username or password ends the sign-in after one try', async () => {
  const wrong = screen({ password: true, msError: 'Your account or password is incorrect.' });
  await assert.rejects(play([screen({ password: true }), wrong, screen({ password: true })]), CredentialsRejected);
  const unknown = screen({ username: true, msError: 'This username may be incorrect.' });
  await assert.rejects(play([screen({ username: true }), unknown]), CredentialsRejected);
});

test('the password is never typed into another site', async () => {
  for (const host of ['login.microsoftonline.com.example.org', 'example.org', 'evil-login.microsoftonline.com']) {
    assert.deepEqual(await play([screen({ host, username: true }), screen({ host, password: true })]), []);
  }
});

function fakeStore() {
  const store = new Map();
  setStoreForTests(async (key) => ({
    setPassword: async (p) => void store.set(key, p),
    getPassword: async () => store.get(key) ?? null,
    deletePassword: async () => store.delete(key),
  }));
  return store;
}
const broken = async () => {
  throw new Error('no store');
};
after(() => setStoreForTests(broken));

test('credentials are kept per account, and an unreadable store counts as none', async () => {
  const store = fakeStore();
  const c = { username: 'someone', password: 'pä ss"1\\' };
  await saveCredentials('one', c);
  assert.deepEqual(await savedCredentials('one'), c);
  assert.equal(await savedCredentials('two'), null);
  assert.equal(await savedCredentials(null), null);
  store.set('ab12cd', 'only-a-password');
  assert.deepEqual(await savedCredentials('ab12cd'), { username: 'ab12cd', password: 'only-a-password' });
  assert.equal(await forgetCredentials('one'), true);
  assert.equal(await forgetCredentials('one'), false);
  setStoreForTests(broken);
  assert.equal(await savedCredentials('one'), null);
  await assert.rejects(saveCredentials('one', c), /credential store: no store/);
});

test('without saved credentials no browser opens: they have to be typed in the terminal', async () => {
  fakeStore();
  fs.mkdirSync(path.join(home, 'accounts', 'ab12cd'), { recursive: true });
  for (const service of SERVICES) {
    const r = await loginAccount(service, { account: 'ab12cd', silent: false, onOpen: () => assert.fail('opened a window') });
    assert.equal(r.signedIn, false);
    assert.equal(r.needsCredentials, true);
  }
  assert.equal((await loginAccount(SERVICES[0], { newAccount: true })).needsCredentials, true);
  assert.deepEqual(fs.readdirSync(path.join(home, 'accounts')), ['ab12cd'], 'no half-made account is left behind');
  assert.ok(!fs.existsSync(path.join(home, 'accounts', 'ab12cd', 'browser-profile')));
});
