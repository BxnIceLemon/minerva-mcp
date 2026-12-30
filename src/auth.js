// Sign-in flows shared by the CLIs and the MCP server. Each login first tries
// a silent refresh in a hidden window (the browser profile usually still has
// Microsoft's "Stay signed in" state), and only opens a visible window in the
// default browser when the user has to act. When the user does sign in, the
// other service is signed in silently right after (see alsoSignIn).
// Passwords and MFA are typed by the user in the browser, with two opt-in
// exceptions: a password saved in the system's credential store
// (src/password.js) is filled in, leaving only MFA; and in the terminal
// sign-in (src/sso.js) the user types them in the terminal and they go
// straight into Microsoft's and Duo's own forms in a hidden window.
import { BASE_URL, GS_BASE_URL, GS_HOST, GS_SSO_PATH } from './config.js';
import { saveSession, loadSession, minervaCookies, cookiesFor, bbRouterField } from './session.js';
import {
  sessionFile,
  currentAccount,
  accountExists,
  listAccounts,
  withAccount,
  isPending,
  startNewAccount,
  finishNewAccount,
  discardNewAccount,
} from './accounts.js';
import { launch, waitFor, plainCookies, chooseBrowser, hasDisplay, LOGIN_TIMEOUT_MS } from './browser.js';
import { driveSignIn, autofill } from './sso.js';
import { savedPassword, forgetPassword } from './password.js';

const SILENT_TIMEOUT_MS = 15 * 1000;
export const PASSWORD_REJECTED = 'Microsoft refused the saved password, so it was deleted. The user can save the new one with `npm run save-password` in the minerva-mcp folder.';
export const TERMINAL_COMMAND = { minerva: 'npm run login -- --terminal', gradescope: 'gradescope login --terminal' };
const FALLBACK_TTL_MS = 3 * 60 * 60 * 1000;

const services = {
  minerva: {
    label: 'Minerva',
    startUrl: `${BASE_URL}/ultra`,
    async check(context) {
      const r = await context.request.get(`${BASE_URL}/learn/api/public/v1/users/me`, {
        headers: { Accept: 'application/json' },
        failOnStatusCode: false,
      });
      return r.ok() ? r.json() : null;
    },
    async save(context, user) {
      // An account's folder only ever holds that person's sign-in.
      const account = currentAccount();
      const before = loadSession()?.userName;
      if (!isPending(account) && before && user.userName && before !== user.userName) {
        throw new Error(
          `Signed in as ${user.userName}, but this is the sign-in for account ${account}. ` +
            `Nothing was saved. To add ${user.userName}, sign in as a new account (--new-account, or newAccount: true).`,
        );
      }
      const cookies = minervaCookies(await context.cookies());
      const expiresSec = Number(bbRouterField(cookies, 'expires'));
      const expiresAt = new Date(expiresSec > 0 ? expiresSec * 1000 : Date.now() + FALLBACK_TTL_MS).toISOString();
      saveSession(
        {
          cookies: plainCookies(cookies),
          xsrf: bbRouterField(cookies, 'xsrf') ?? null,
          userId: user.id,
          userName: user.userName,
          displayName: [user.name?.given, user.name?.family].filter(Boolean).join(' ') || user.userName,
          savedAt: new Date().toISOString(),
          expiresAt,
        },
        sessionFile('minerva'),
      );
      return { userName: user.userName, expiresAt };
    },
  },
  gradescope: {
    label: 'Gradescope',
    // Leeds SSO: silent when Microsoft remembers you, otherwise the familiar
    // University sign-in page. Set GRADESCOPE_SSO_PATH='' for the plain login page.
    startUrl: GS_SSO_PATH ? `${GS_BASE_URL}${GS_SSO_PATH}` : `${GS_BASE_URL}/login`,
    async check(context) {
      const r = await context.request.get(`${GS_BASE_URL}/account`, { maxRedirects: 0, failOnStatusCode: false });
      return r.status() === 200 ? true : null;
    },
    async save(context) {
      const cookies = cookiesFor(await context.cookies(), GS_HOST);
      const remember = cookies.find((c) => c.name === 'signed_token' && c.expires > 0);
      const expiresAt = remember ? new Date(remember.expires * 1000).toISOString() : null;
      saveSession({ cookies: plainCookies(cookies), savedAt: new Date().toISOString(), expiresAt }, sessionFile('gradescope'));
      return { expiresAt };
    },
  },
};

async function attempt(svc, { headless, timeoutMs, onOpen, terminal }) {
  // A saved password is only used when the user asked to sign in, never by a
  // silent refresh: it would send Duo pushes nobody is expecting.
  const account = headless && !terminal ? null : currentAccount();
  const password = terminal?.username ? null : await savedPassword(account);
  let passwordRejected;
  const onRejected = async () => {
    passwordRejected = true;
    await forgetPassword(account).catch(() => {});
  };
  const { context, browser } = await launch({ headless });
  const stop = new AbortController();
  let failed;
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(svc.startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    if (!headless) onOpen?.(browser, { autofill: Boolean(password) });
    const fill = { password, onRejected, signal: stop.signal };
    if (terminal) {
      driveSignIn(page, terminal.io, { ...terminal, ...fill, username: terminal.username ?? (password ? account : undefined) }).catch((e) => (failed = e));
    } else if (password) {
      autofill(page, { ...fill, username: account }).catch(() => {});
    }
    const result = await waitFor(context, () => svc.check(context), timeoutMs, () => failed);
    if (failed) throw failed;
    if (!result) return { ok: false, browser, passwordRejected };
    return { ok: true, browser, passwordRejected, saved: await svc.save(context, result) };
  } finally {
    stop.abort();
    await context.close().catch(() => {});
  }
}

/**
 * Signs in to "minerva" or "gradescope".
 * - silent: try a hidden window first (default true)
 * - interactive: open a visible window if silent fails (default true)
 * - terminal: { io, username, mfa } to sign in from the terminal in a hidden
 *   window instead of a visible one (see src/sso.js)
 * Resolves to { signedIn, mode, browser, ... }; never throws for a login that
 * simply wasn't completed.
 */
export async function login(service, { silent = true, interactive = true, timeoutMs = LOGIN_TIMEOUT_MS, onOpen, terminal } = {}) {
  const svc = services[service];
  if (!svc) throw new Error(`Unknown service "${service}"`);
  const chosen = chooseBrowser();
  const browserInfo = { name: chosen.name, source: chosen.source, note: chosen.note };

  if (silent) {
    const r = await attempt(svc, { headless: true, timeoutMs: SILENT_TIMEOUT_MS }).catch(() => ({ ok: false }));
    if (r.ok) return { signedIn: true, service, mode: 'silent', browser: browserInfo, ...r.saved };
  }
  if (!interactive) {
    return { signedIn: false, service, needsUser: true, browser: browserInfo };
  }
  if (terminal) {
    const r = await attempt(svc, { headless: true, timeoutMs, terminal });
    if (r.ok) return { signedIn: true, service, mode: 'terminal', browser: browserInfo, passwordRejected: r.passwordRejected, ...r.saved };
    return { signedIn: false, service, mode: 'terminal', browser: browserInfo, passwordRejected: r.passwordRejected, reason: 'Sign-in was not completed in time.' };
  }
  if (!hasDisplay()) {
    return {
      signedIn: false,
      service,
      needsUser: true,
      browser: browserInfo,
      reason: `There is no display to open a sign-in window on. Sign in from a terminal instead: \`${TERMINAL_COMMAND[service]}\`.`,
    };
  }
  const r = await attempt(svc, { headless: false, timeoutMs, onOpen });
  if (r.ok) return { signedIn: true, service, mode: 'interactive', browser: browserInfo, passwordRejected: r.passwordRejected, ...r.saved };
  return { signedIn: false, service, mode: 'interactive', browser: browserInfo, passwordRejected: r.passwordRejected, reason: 'Sign-in was not completed (timed out or the window was closed).' };
}

/**
 * Signs in for one account. Without `account`, the current account is used
 * (AccountChoiceError when several are saved and none was chosen). With
 * `newAccount`, or when no account is saved yet, a new person signs in to
 * Minerva with a fresh browser profile and the account is named after their
 * Minerva username. Resolves like login(), plus `account`.
 */
export async function loginAccount(service, { account, newAccount = false, ...opts } = {}) {
  if (account && !accountExists(account)) {
    throw new Error(`No saved account "${account}". Saved: ${listAccounts().join(', ') || 'none'}. To add one, sign in as a new account.`);
  }
  if (newAccount || (!account && listAccounts().length === 0)) {
    if (service !== 'minerva') {
      throw new Error('A new account starts with a Minerva sign-in, which names it. Sign in to Minerva first, then to Gradescope for that account.');
    }
    const pending = startNewAccount();
    try {
      // A fresh profile has nothing to refresh silently.
      const r = await withAccount(pending, () => login('minerva', { ...opts, silent: false }));
      if (!r.signedIn) {
        discardNewAccount(pending);
        return r;
      }
      const name = finishNewAccount(pending, r.userName);
      const both = await withAccount(name, () => alsoSignIn('minerva', r));
      return { ...both, account: name, newAccount: true };
    } catch (e) {
      discardNewAccount(pending);
      throw e;
    }
  }
  const name = account ?? currentAccount();
  const r = await withAccount(name, async () => alsoSignIn(service, await login(service, opts)));
  return { ...r, account: name };
}

const OTHER = { minerva: 'gradescope', gradescope: 'minerva' };
let otherLogin = (service) => login(service, { interactive: false });

/** Tests only: replace the silent sign-in used for the other service. */
export function setOtherLoginForTests(fn) {
  otherLogin = fn ?? ((service) => login(service, { interactive: false }));
}

/**
 * Right after the user has signed in by hand, Microsoft's sign-in is fresh, so
 * the other service (Minerva or Gradescope) is signed in silently with it too:
 * one sign-in covers both. Runs inside the account (withAccount). Skipped when
 * nothing was signed in by hand; a failure there leaves this sign-in as it is.
 * Adds `alsoSignedIn: { service, signedIn }` to the result.
 */
export async function alsoSignIn(service, r) {
  if (!r?.signedIn || r.mode === 'silent' || !OTHER[service]) return r;
  const other = OTHER[service];
  const o = await otherLogin(other).catch(() => null);
  return { ...r, alsoSignedIn: { service: other, signedIn: Boolean(o?.signedIn) } };
}

export const LABELS = Object.fromEntries(Object.entries(services).map(([k, v]) => [k, v.label]));
