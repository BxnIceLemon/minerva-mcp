// Saved passwords and filling them in, with a fake store and a fake page.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { savePassword, savedPassword, forgetPassword, setStoreForTests } from '../src/password.js';
import { autofill } from '../src/sso.js';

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

test('a refused password is reported and not tried again', async () => {
  let rejected = 0;
  const wrong = screen({ password: true, msError: 'Your account or password is incorrect.' });
  const log = await play([screen({ password: true }), wrong, screen({ password: true })], { onRejected: () => rejected++ });
  assert.equal(rejected, 1);
  assert.equal(log.filter((l) => l.includes('made-up')).length, 1);
});

test('the password is never typed into another site', async () => {
  for (const host of ['login.microsoftonline.com.example.org', 'example.org', 'evil-login.microsoftonline.com']) {
    assert.deepEqual(await play([screen({ host, username: true }), screen({ host, password: true })]), []);
  }
});

test('passwords are kept per account, and an unreadable store counts as none', async () => {
  const store = new Map();
  after(() => setStoreForTests(async () => { throw new Error('closed'); }));
  setStoreForTests(async (a) => ({
    setPassword: async (p) => void store.set(a, p),
    getPassword: async () => store.get(a) ?? null,
    deletePassword: async () => store.delete(a),
  }));
  await savePassword('one', 'made-up');
  assert.equal(await savedPassword('one'), 'made-up');
  assert.equal(await savedPassword('two'), null);
  assert.equal(await savedPassword(null), null);
  assert.equal(await forgetPassword('one'), true);
  assert.equal(await forgetPassword('one'), false);
  setStoreForTests(async () => { throw new Error('no store'); });
  assert.equal(await savedPassword('one'), null);
  await assert.rejects(savePassword('one', 'x'), /credential store: no store/);
});
