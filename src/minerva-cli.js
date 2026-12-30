#!/usr/bin/env node
// Minerva command-line client for submitting to Ultra assignments. Like the
// gradescope command, a submission shows what it will send and asks first.
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import * as mv from './minerva.js';
import * as mvWrite from './minerva-write.js';
import { SessionError } from './client.js';
import { loadSession } from './session.js';
import { listAccounts, accountInfo, selectAccount, currentAccount, AccountChoiceError } from './accounts.js';
import { login } from './auth.js';
import { runLoginCli, loginOptions, chooseAccountCli, askHidden, LOGIN_OPTIONS } from './login-cli.js';
import { savePassword, forgetPassword } from './password.js';

const HELP = `Usage: minerva <command> [options]

Account
  login                                   Sign in to Minerva in a browser window
      [--terminal] [--user NAME] [--mfa push|passcode|sms|call]
      --terminal asks for your username, password and Duo in this terminal
      instead (the default when there is no display)
      [--new-account] signs in someone else and saves them as another account
  status                                  Show whether you are signed in
  accounts                                List saved accounts
  save-password                           Save this account's password in the system's
      credential store, so signing in only needs your second factor (Duo)
  forget-password                         Delete the saved password

Browse
  upcoming [--days N]                     Gradebook items due in the next N days (default 14)
  submissions <course> <assignment>       Settings of an assignment and your attempts on it

Actions (ask for confirmation)
  submit <course> <assignment> [file...] [-m TEXT] [--dry-run] [--yes]
      Submit files (and optional text) to an Ultra assignment as a new attempt

Options
  --account NAME    Use this saved account (or set MINERVA_ACCOUNT); with
                    several accounts you are asked which one otherwise
  --json            Print raw JSON
  -h, --help        Show this help

<course> is a course id (_123456_1) or module code (COMP3620). <assignment> is a
unique part of its title ("CW2"), or its content or column id.`;

const options = {
  ...LOGIN_OPTIONS,
  days: { type: 'string' },
  message: { type: 'string', short: 'm' },
  'dry-run': { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

class UsageError extends Error {}

const REPORT_ONLY = new Set(['status', 'accounts']);

function need(args, n, usage) {
  if (args.length < n) throw new UsageError(`Usage: minerva ${usage}`);
}

function fmtDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

async function confirm(question, yes) {
  if (yes) return true;
  if (!process.stdin.isTTY) throw new UsageError('Refusing to continue without a terminal to confirm in; pass --yes');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

const commands = {
  async 'save-password'() {
    const account = currentAccount();
    if (!account) throw new Error('Sign in once first (minerva login), so there is an account to save it for.');
    if (!process.stdin.isTTY) throw new UsageError('Run this in a terminal, so the password can be typed without showing it.');
    const password = await askHidden(`University password for ${account} (hidden): `);
    if (!password) throw new Error('Nothing entered; nothing was saved.');
    if ((await askHidden('Again: ')) !== password) throw new Error('The two entries differ; nothing was saved.');
    await savePassword(account, password);
    console.log(`Saved for ${account} in this system's credential store. Delete it with: npm run forget-password -- --account ${account}`);
  },

  async 'forget-password'() {
    const account = currentAccount();
    console.log(account && (await forgetPassword(account)) ? `Deleted the saved password for ${account}.` : 'No password was saved.');
  },

  async login(_, o) {
    const opts = { ...loginOptions(o), ...(await chooseAccountCli(o, { login: true })) };
    if ((await runLoginCli('minerva', opts)) !== 0) throw new Error('Login was not completed');
  },

  async status(_, o) {
    let account;
    try {
      account = currentAccount();
    } catch (e) {
      if (!(e instanceof AccountChoiceError)) throw e;
      return commands.accounts(_, o);
    }
    const s = loadSession();
    if (o.json) return s ? { account, signedIn: true, userName: s.userName, expiresAt: s.expiresAt } : { account, signedIn: false };
    console.log(s ? `Signed in as ${s.userName ?? 'unknown'} (account ${account}); session valid until about ${fmtDate(s.expiresAt)}` : 'Not signed in. Run: minerva login');
  },

  async accounts(_, o) {
    const all = listAccounts().map(accountInfo);
    if (o.json) return all;
    if (!all.length) return console.log('No saved accounts. Run: minerva login');
    for (const a of all) {
      const m = a.minerva.signedIn ? `Minerva until ${fmtDate(a.minerva.expiresAt)}` : 'Minerva not signed in';
      const g = a.gradescope.signedIn ? 'Gradescope signed in' : 'Gradescope not signed in';
      console.log(`${a.account}${a.displayName && a.displayName !== a.account ? `  ${a.displayName}` : ''}  ${m}; ${g}`);
    }
  },

  async upcoming(_, o) {
    const r = await mv.upcomingDeadlines({ days: o.days ? Number(o.days) : 14 });
    if (o.json) return r;
    if (!r.items.length) return console.log('Nothing due.');
    for (const i of r.items) console.log(`${fmtDate(i.due)}  ${i.item}  (${i.course})${i.status ? `  [${i.status}]` : ''}`);
  },

  async submissions(args, o) {
    need(args, 2, 'submissions <course> <assignment>');
    const r = await mvWrite.listSubmissions({ courseId: args[0], assignment: args[1] });
    if (o.json) return r;
    console.log(`${r.title}  due ${fmtDate(r.due)}`);
    console.log(`Attempts allowed: ${r.attemptsAllowed > 0 ? r.attemptsAllowed : 'unlimited'}; files ${r.allowFiles ? 'allowed' : 'not allowed'}, text ${r.allowText ? 'allowed' : 'not allowed'}`);
    if (!r.attempts.length) return console.log('No attempts yet.');
    for (const a of r.attempts) {
      const files = a.files?.length ? `  ${a.files.join(', ')}` : '';
      console.log(`  ${a.attemptId}  ${a.status}  ${fmtDate(a.submittedAt ?? a.started)}${a.grade ? `  grade ${a.grade}` : ''}${files}`);
    }
  },

  async submit(args, o) {
    need(args, 2, 'submit <course> <assignment> [file...] [-m TEXT]');
    const [courseId, assignment, ...files] = args;
    const req = { courseId, assignment, files, text: o.message };
    const plan = await mvWrite.submit({ ...req, dryRun: true });
    if (o.json && o['dry-run']) return plan;
    if (!o.json) {
      console.log(`Submit to "${plan.assignment}" (due ${fmtDate(plan.due)})${plan.late ? ' — LATE' : ''}`);
      console.log(`Attempt ${plan.attempt} of ${plan.attemptsAllowed}${plan.continuesDraft ? `, continuing draft ${plan.continuesDraft}` : ''}`);
      for (const f of plan.files) console.log(`  ${f.name}  ${fmtBytes(f.bytes)}`);
      if (plan.text) console.log(`  text: ${plan.text.length > 80 ? `${plan.text.slice(0, 80)}…` : plan.text}`);
    }
    if (o['dry-run']) return;
    if (!(await confirm('Submit this? Course staff will see it.', o.yes))) return console.log('Cancelled.');
    const r = await mvWrite.submit(req);
    if (o.json) return r;
    console.log(`Submitted attempt ${r.attemptId} at ${fmtDate(r.submittedAt)}${r.receiptId ? ` (receipt ${r.receiptId})` : ''}`);
  },
};

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true });
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const [cmd, ...rest] = parsed.positionals;
  if (parsed.values.help || !cmd || cmd === 'help') {
    console.log(HELP);
    return 0;
  }
  const fn = commands[cmd];
  if (!fn) {
    console.error(`Unknown command "${cmd}". Run minerva --help.`);
    return 2;
  }
  // Every command works on one saved account. login picks its own (it can
  // add a new one); status and accounts only report.
  if (cmd !== 'login' && (!REPORT_ONLY.has(cmd) || parsed.values.account)) {
    try {
      const { account } = await chooseAccountCli(parsed.values);
      if (account) selectAccount(account);
    } catch (e) {
      console.error(e.message);
      return 2;
    }
  }
  const runOnce = async () => {
    const out = await fn(rest, parsed.values);
    if (parsed.values.json && out !== undefined) console.log(JSON.stringify(out, null, 2));
    return 0;
  };
  try {
    try {
      return await runOnce();
    } catch (e) {
      if (!(e instanceof SessionError) || cmd === 'login' || !(await recoverSession(parsed.values))) throw e;
      return await runOnce();
    }
  } catch (e) {
    console.error(e instanceof SessionError ? `${e.message.replace(/Call the minerva_login tool, or run `npm run login` in the minerva-mcp folder\./, 'Run: minerva login')}` : e.message);
    return e instanceof UsageError ? 2 : 1;
  }
}

// On an expired session: refresh silently, and if that isn't enough and we're
// in a terminal, offer to sign in again. Returns true to retry.
async function recoverSession(o) {
  if (process.env.MINERVA_NO_AUTO_LOGIN === '1') return false;
  process.stderr.write('Minerva session expired; refreshing…\n');
  const quiet = await login('minerva', { interactive: false }).catch(() => ({ signedIn: false }));
  if (quiet.signedIn) return true;
  if (!process.stdin.isTTY) return false;
  const opts = { ...loginOptions(o), silent: false };
  const where = opts.terminal ? 'here in the terminal' : 'in your browser';
  if (!(await confirm(`Sign in to Minerva again ${where}?`, false))) return false;
  return (await runLoginCli('minerva', opts)) === 0;
}

process.exitCode = await main(process.argv.slice(2));
