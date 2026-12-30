#!/usr/bin/env node
// Gradescope command-line client. Reads work like the MCP tools; every action
// that changes something shows what it will do and asks before sending.
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import * as gs from './gradescope.js';
import { SessionError } from './client.js';
import { login } from './auth.js';
import { runLoginCli, loginOptions, chooseAccountCli, LOGIN_OPTIONS } from './login-cli.js';
import { listAccounts, accountInfo, selectAccount, currentAccount, AccountChoiceError } from './accounts.js';

const HELP = `Usage: gradescope <command> [options]

Account
  login                                   Sign in to Gradescope with your saved University
                                          username and password, or by typing them here
                                          the first time; you only approve Duo
      [--new-password] asks for the username and password again
      [--terminal] [--user NAME] [--mfa push|passcode|sms|call]
      --terminal does Duo in this terminal too, without a window
      (the default when there is no display)
  status                                  Show whether you are signed in

Browse
  courses [--search TEXT]                 List your courses
  assignments <course>                    Assignments with status, score and due dates
  upcoming [--days N]                     Work due this term in the next N days (default 14)
  grades <course>                         Scores for every assignment in a course

Submissions
  show <course> <assignment>              Full detail of your submission
  results <course> <assignment> [--wait]  Autograder test results (--wait polls until done)
  comments <course> <assignment>          Rubric items, grader comments and regrade threads
  history <course> <assignment>           All your submissions to an assignment
  members <course> <assignment>           Who is in your group submission
  pages <course> <assignment>             Which PDF pages are assigned to which question
  online <course> <assignment>            Questions, choices and your saved answers of an
      online assignment [--start-timer] (a timed one is refused until started)
  download <course> <assignment>          Save your submitted file to Downloads/minerva
      [--kind original|graded|code]       (never overwrites; adds " (1)")
  repos [--service github|bitbucket]      Repositories Gradescope can submit code from

Actions (ask for confirmation)
  submit <course> <assignment> <file...>  Upload files (code, PDF or document assignments)
      [--leaderboard NAME] [--wait] [--dry-run] [--yes]
      A .zip is unpacked and its files uploaded one by one, like the website
      does; --keep-zip uploads the .zip itself instead.
  submit <course> <assignment> --repo OWNER/NAME --branch BRANCH [--service bitbucket]
      Submit code from a GitHub (default) or Bitbucket repository connected
      to Gradescope [--leaderboard NAME] [--wait] [--dry-run] [--yes]
  answer <course> <assignment> <question=answer...>
      Save answers to an online assignment [--start-timer] [--dry-run] [--yes]
      e.g. 1.1="P -> P" 2=3 (choice 3) 3='["A","C"]' (select all)
      4='{"1":"x","2":"y"}' (several boxes)
  select-pages <course> <assignment> <question=pages...>
      Assign PDF pages to questions, e.g. 1.1=1-2 1.2=3 [--replace] [--dry-run] [--yes]
  activate <course> <assignment> <submission-id>
      Make an earlier submission the active one [--dry-run] [--yes]
  regrade <course> <assignment> <question> -m TEXT
      Ask for question <question> (e.g. 2.1) to be regraded [--dry-run] [--yes]
  add-member <course> <assignment> <person...>
      Add classmates (name, email or id) to your group [--dry-run] [--yes]
  remove-member <course> <assignment> <person|me>
      Remove someone from your group, or leave it with "me" [--dry-run] [--yes]

Options
  --account NAME    Use this saved account (or set MINERVA_ACCOUNT); with
                    several accounts you are asked which one otherwise
  --submission ID   Use a specific submission instead of your active one
  --timeout SECS    How long --wait polls (default 600)
  --json            Print raw JSON
  -h, --help        Show this help

<course> is a course number or module code (COMP3620). <assignment> is an
assignment id or a unique part of its title ("Perceptron").`;

const options = {
  ...LOGIN_OPTIONS,
  search: { type: 'string' },
  days: { type: 'string' },
  submission: { type: 'string' },
  leaderboard: { type: 'string' },
  'keep-zip': { type: 'boolean' },
  kind: { type: 'string' },
  service: { type: 'string' },
  repo: { type: 'string' },
  branch: { type: 'string' },
  'start-timer': { type: 'boolean' },
  message: { type: 'string', short: 'm' },
  timeout: { type: 'string' },
  wait: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  replace: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

class UsageError extends Error {}

const REPORT_ONLY = new Set(['status']);

function need(args, n, usage) {
  if (args.length < n) throw new UsageError(`Usage: gradescope ${usage}`);
}

function fmtDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function fmtScore(score, max) {
  if (score === undefined || score === null) return '-';
  return max !== undefined && max !== null ? `${score}/${max}` : String(score);
}

function table(rows, cols) {
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  const line = (r) => cols.map((c, i) => String(r[c] ?? '').padEnd(widths[i])).join('  ').trimEnd();
  return [line(Object.fromEntries(cols.map((c) => [c, c.toUpperCase()]))), ...rows.map(line)].join('\n');
}

async function confirm(question, yes) {
  if (yes) return true;
  if (!process.stdin.isTTY) throw new UsageError('Refusing to continue without a terminal to confirm in; pass --yes');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

// Shared flow for write actions: build the plan (a dry run), show it, ask,
// then send. --dry-run stops after showing; --json prints plans and results.
async function confirmed(o, planFn, runFn, { show, question, done }) {
  const plan = await planFn();
  if (o.json && o['dry-run']) return plan;
  if (!o.json) show(plan);
  if (o['dry-run']) return;
  if (!(await confirm(question, o.yes))) return console.log('Cancelled.');
  const r = await runFn();
  if (o.json) return r;
  console.log(done(r));
}

function fmtPages(list) {
  if (!list?.length) return 'none';
  const out = [];
  for (let i = 0; i < list.length; i++) {
    let j = i;
    while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
    out.push(j > i ? `${list[i]}-${list[j]}` : String(list[i]));
    i = j;
  }
  return out.join(', ');
}

function printPageSelection(r) {
  console.log(`${r.assignment}  (submission ${r.submissionId}, ${r.pdf.fileName}, ${r.pdf.pageCount} pages)`);
  if (!r.canChange) console.log("Gradescope no longer lets you change these pages.");
  for (const q of r.questions) {
    if (q.assignable) console.log(`  ${q.number.padEnd(5)} ${q.title}: ${fmtPages(q.pages)}`);
    else console.log(`${q.number} ${q.title}`);
  }
  if (r.unassignedQuestions.length) console.log(`Without pages: ${r.unassignedQuestions.join(', ')}`);
  if (r.unusedPages.length) console.log(`Pages not used: ${fmtPages(r.unusedPages)}`);
  console.log(r.url);
}

function printSubmission(s) {
  console.log(`${s.assignment}`);
  console.log(`Submission ${s.submissionId}, ${fmtDate(s.submittedAt)}${s.lateness ? ` (${s.lateness})` : ''}`);
  console.log(`Score: ${fmtScore(s.score, s.totalPoints)}${s.gradesVisible === false ? ' (grades not released)' : ''}`);
  for (const q of s.questions) {
    console.log(`  ${q.question}  ${fmtScore(q.score, q.maxScore)}`);
    for (const r of q.rubricApplied) console.log(`      rubric: ${r}`);
    for (const c of q.comments) console.log(`      comment: ${c}`);
  }
  if (s.autograder) printAutograder(s.autograder);
  console.log(s.url);
}

function printAutograder(ag) {
  console.log(`Autograder: ${ag.score ?? '-'}`);
  for (const t of ag.tests) {
    const mark = t.status === 'passed' ? '✓' : t.status === 'failed' ? '✗' : '•';
    console.log(`  ${mark} ${t.number ? `${t.number}. ` : ''}${t.name}  ${fmtScore(t.score, t.maxScore)}`);
    if (t.output) console.log(t.output.replace(/^/gm, '      '));
  }
  if (ag.output) console.log(`\n${ag.output}`);
  if (ag.stdout) console.log(`\nstdout:\n${ag.stdout}`);
}

const commands = {
  async login(_, o) {
    const opts = { ...loginOptions(o), ...(await chooseAccountCli(o, { login: true })) };
    if ((await runLoginCli('gradescope', opts)) !== 0) throw new Error('Login was not completed');
  },

  async status(_, o) {
    let account;
    try {
      account = currentAccount();
    } catch (e) {
      if (!(e instanceof AccountChoiceError)) throw e;
      const all = listAccounts().map((a) => ({ account: a, ...accountInfo(a).gradescope }));
      if (o.json) return all;
      for (const a of all) console.log(`${a.account}  ${a.signedIn ? `signed in (session saved ${fmtDate(a.savedAt)})` : 'not signed in'}`);
      return;
    }
    const s = { account, ...gs.status() };
    if (o.json) return s;
    console.log(s.signedIn ? `Signed in${account ? ` (account ${account})` : ''}, session saved ${fmtDate(s.savedAt)}` : `Not signed in. ${s.fix}`);
  },

  async courses(_, o) {
    const rows = await gs.listCourses({ search: o.search });
    if (o.json) return rows;
    console.log(table(rows.map((c) => ({ id: c.id, code: c.code, term: c.term, name: c.name })), ['id', 'code', 'term', 'name']));
  },

  async assignments(a, o) {
    need(a, 1, 'assignments <course>');
    const r = await gs.listAssignments({ courseId: a[0] });
    if (o.json) return r;
    console.log(
      table(
        r.assignments.map((x) => ({
          id: x.assignmentId,
          status: x.status,
          score: fmtScore(x.score, x.maxScore),
          due: fmtDate(x.due),
          title: x.title,
        })),
        ['id', 'status', 'score', 'due', 'title'],
      ),
    );
  },

  async upcoming(_, o) {
    const r = await gs.upcoming({ days: o.days ? Number(o.days) : undefined });
    if (o.json) return r;
    if (!r.items.length) return console.log('Nothing due.');
    console.log(
      table(
        r.items.map((x) => ({ due: fmtDate(x.due), status: x.status, course: x.course, assignment: x.title })),
        ['due', 'status', 'course', 'assignment'],
      ),
    );
  },

  async grades(a, o) {
    need(a, 1, 'grades <course>');
    const r = await gs.grades({ courseId: a[0] });
    if (o.json) return r;
    console.log(`${r.graded}/${r.total} graded, ${r.earned}/${r.possible}${r.percent !== undefined ? ` (${r.percent}%)` : ''}\n`);
    console.log(
      table(
        r.assignments.map((x) => ({ id: x.assignmentId, score: fmtScore(x.score, x.maxScore), status: x.status, title: x.title })),
        ['id', 'score', 'status', 'title'],
      ),
    );
  },

  async show(a, o) {
    need(a, 2, 'show <course> <assignment>');
    const s = await gs.getSubmission({ courseId: a[0], assignmentId: a[1], submissionId: o.submission });
    if (o.json) return s;
    printSubmission(s);
  },

  async results(a, o) {
    need(a, 2, 'results <course> <assignment> [--wait]');
    const args = { courseId: a[0], assignmentId: a[1], submissionId: o.submission };
    let r;
    if (o.wait) {
      r = await gs.waitForResults({
        ...args,
        timeout: o.timeout ? Number(o.timeout) : undefined,
        onTick: (s) => !o.json && process.stderr.write(`  autograder ${s.status}…\n`),
      });
      if (!r.finished && !o.json) console.log('Still running; try again later.');
    } else {
      r = await gs.getResults(args);
    }
    if (o.json) return r;
    console.log(`${r.assignment}\nSubmission ${r.submissionId}: ${r.status}, score ${fmtScore(r.score, r.totalPoints)}`);
    if (r.autograder) printAutograder(r.autograder);
    else console.log('No autograder results.');
    console.log(r.url);
  },

  async comments(a, o) {
    need(a, 2, 'comments <course> <assignment>');
    const r = await gs.getComments({ courseId: a[0], assignmentId: a[1], submissionId: o.submission });
    if (o.json) return r;
    console.log(`${r.assignment}  ${fmtScore(r.score, r.totalPoints)}  (regrade requests ${r.regradeRequestsOpen ? 'open' : 'closed'})`);
    if (!r.questions.length) console.log('No feedback yet.');
    for (const q of r.questions) {
      console.log(`\n${q.question}  ${fmtScore(q.score, q.maxScore)}`);
      for (const x of q.rubricApplied) console.log(`  rubric: ${x}`);
      for (const x of q.comments) console.log(`  comment: ${x}`);
      for (const x of q.annotations) console.log(`  annotation: ${x}`);
      for (const g of q.regradeRequests) {
        console.log(`  regrade (${g.status}, ${fmtDate(g.createdAt)})`);
        if (g.yourRequest) console.log(`    you: ${g.yourRequest}`);
        if (g.staffReply) console.log(`    staff: ${g.staffReply}`);
      }
    }
    console.log(`\n${r.url}`);
  },

  async history(a, o) {
    need(a, 2, 'history <course> <assignment>');
    const r = await gs.listSubmissions({ courseId: a[0], assignmentId: a[1], submissionId: o.submission });
    if (o.json) return r;
    console.log(r.assignment);
    console.log(
      table(
        r.submissions.map((s) => ({
          id: s.submissionId,
          submitted: fmtDate(s.submittedAt),
          active: s.active ? 'yes' : s.canActivate ? 'can activate' : '',
          score: fmtScore(s.score),
        })),
        ['id', 'submitted', 'active', 'score'],
      ),
    );
  },

  async members(a, o) {
    need(a, 2, 'members <course> <assignment>');
    const r = await gs.listGroupMembers({ courseId: a[0], assignmentId: a[1], submissionId: o.submission });
    if (o.json) return r;
    console.log(`${r.assignment}  (submission ${r.submissionId})`);
    console.log(`Group size limit: ${r.groupSize ?? 'none'}; members ${r.canUpdate ? 'can' : "can't"} be changed`);
    for (const m of r.members) console.log(`  ${m.name ?? m.userId}${m.you ? ' (you)' : ''}${m.uploader ? ' [uploader]' : ''}`);
  },

  async pages(a, o) {
    need(a, 2, 'pages <course> <assignment> [--submission ID]');
    const r = await gs.getPageSelection({ courseId: a[0], assignmentId: a[1], submissionId: o.submission });
    if (o.json) return r;
    printPageSelection(r);
  },

  async online(a, o) {
    need(a, 2, 'online <course> <assignment> [--start-timer]');
    const r = await gs.getOnlineAssignment({ courseId: a[0], assignmentId: a[1], startTimer: Boolean(o['start-timer']) });
    if (o.json) return r;
    console.log(`${r.assignment}  (due ${fmtDate(r.due)}${r.timeLimitMinutes ? `, ${r.timeLimitMinutes} min limit` : ''}${r.timeRemainingSeconds != null ? `, ${Math.floor(r.timeRemainingSeconds / 60)} min left` : ''})`);
    for (const g of r.groups) if (g.prompt) console.log(`\n## ${g.number} ${g.title ?? ''}\n${g.prompt}`);
    for (const q of r.questions) {
      console.log(`\n### ${q.number} ${q.title ?? ''}  (${q.points ?? '?'} pts${q.saved ? ', saved' : ''})`);
      if (q.prompt) console.log(q.prompt);
      for (const i of q.inputs) {
        console.log(`  answer ${i.input} [${i.kind}]: ${i.answer == null ? '-' : Array.isArray(i.answer) ? i.answer.join(' | ') : i.answer}`);
        if (i.choices) i.choices.forEach((c, n) => console.log(`      ${n + 1}. ${c}`));
      }
      if (q.explanation) console.log(`  explanation: ${q.explanation}`);
    }
    console.log(`\n${r.url}`);
  },

  async answer(a, o) {
    need(a, 3, 'answer <course> <assignment> <question=answer...> [--start-timer] [--dry-run] [--yes]');
    const answers = {};
    for (const spec of a.slice(2)) {
      const i = spec.indexOf('=');
      if (i < 1) throw new UsageError(`"${spec}" should look like 1.2=answer`);
      const raw = spec.slice(i + 1);
      let value = raw;
      if (/^\s*[[{]/.test(raw)) {
        try {
          value = JSON.parse(raw);
        } catch {
          throw new UsageError(`The answer for ${spec.slice(0, i)} starts like JSON but isn't valid JSON`);
        }
      }
      answers[spec.slice(0, i)] = value;
    }
    const args = { courseId: a[0], assignmentId: a[1], answers, startTimer: Boolean(o['start-timer']) };
    const fmt = (v) => (v == null || v === '' ? '-' : Array.isArray(v) ? v.join(' | ') : JSON.stringify(v));
    return confirmed(o, () => gs.answerOnline({ ...args, dryRun: true }), () => gs.answerOnline(args), {
      show: (p) => {
        console.log(`${p.assignment}  (due ${fmtDate(p.due)})`);
        for (const c of p.changes) for (const x of c.answers) console.log(`  ${c.question} answer ${x.answer} [${x.kind}]: ${fmt(x.from)} -> ${fmt(x.to)}`);
      },
      question: 'Save these answers on Gradescope? The course staff will see them.',
      done: (r) => `Saved: ${r.submissionUrl ?? r.url}`,
    });
  },

  async download(a, o) {
    need(a, 2, 'download <course> <assignment> [--kind original|graded|code]');
    const r = await gs.downloadSubmission({ courseId: a[0], assignmentId: a[1], submissionId: o.submission, kind: o.kind });
    if (o.json) return r;
    console.log(`Saved ${r.kind} (${r.bytes} bytes): ${r.path}`);
    if (r.otherKinds.length) console.log(`Also available: ${r.otherKinds.join(', ')} (--kind)`);
  },

  async repos(_, o) {
    const r = await gs.listRepositories({ service: o.service ?? 'github' });
    if (o.json) return r;
    if (!r.repositories.length) return console.log(`No ${r.service} repositories visible to Gradescope.`);
    console.log(table(r.repositories.map((x) => ({ repository: x.name, private: x.private ? 'yes' : '', updated: fmtDate(x.pushedAt ?? x.updatedAt) })), ['repository', 'private', 'updated']));
  },

  async 'select-pages'(a, o) {
    need(a, 3, 'select-pages <course> <assignment> <question=pages...> [--replace] [--dry-run] [--yes]');
    const pages = {};
    for (const spec of a.slice(2)) {
      const i = spec.lastIndexOf('=');
      if (i < 1) throw new UsageError(`"${spec}" should look like 1.2=3-4`);
      pages[spec.slice(0, i)] = spec.slice(i + 1);
    }
    const args = { courseId: a[0], assignmentId: a[1], submissionId: o.submission, pages, replace: Boolean(o.replace) };
    return confirmed(o, () => gs.selectPages({ ...args, dryRun: true }), () => gs.selectPages(args), {
      show: (p) => {
        console.log(`${p.assignment}  (submission ${p.submissionId}, ${p.pdf.fileName}, ${p.pdf.pageCount} pages)`);
        if (!p.changes.length) console.log('No change: the pages are already assigned like that.');
        for (const c of p.changes) console.log(`  ${c.question} ${c.title}: ${fmtPages(c.from)} -> ${fmtPages(c.to)}`);
        if (p.unassignedQuestions.length) console.log(`Still without pages: ${p.unassignedQuestions.join(', ')}`);
        if (p.unusedPages.length) console.log(`Pages not used: ${fmtPages(p.unusedPages)}`);
      },
      question: 'Save this page assignment?',
      done: (r) => (r.saved ? `Pages saved: ${r.url}` : r.reason),
    });
  },

  async activate(a, o) {
    need(a, 3, 'activate <course> <assignment> <submission-id> [--dry-run] [--yes]');
    const args = { courseId: a[0], assignmentId: a[1], submissionId: a[2] };
    return confirmed(o, () => gs.activateSubmission({ ...args, dryRun: true }), () => gs.activateSubmission(args), {
      show: (p) => {
        console.log(p.assignment);
        console.log(`Make active: ${p.activate.submissionId} from ${fmtDate(p.activate.submittedAt)} (score ${fmtScore(p.activate.score)})`);
        if (p.replaces) console.log(`Currently active: ${p.replaces.submissionId} from ${fmtDate(p.replaces.submittedAt)} (score ${fmtScore(p.replaces.score)})`);
      },
      question: 'Make this submission the active one?',
      done: (r) => `Submission ${r.activate.submissionId} is now active: ${r.url}`,
    });
  },

  async 'add-member'(a, o) {
    need(a, 3, 'add-member <course> <assignment> <person...> [--dry-run] [--yes]');
    const args = { courseId: a[0], assignmentId: a[1], members: a.slice(2), submissionId: o.submission };
    return confirmed(o, () => gs.addGroupMembers({ ...args, dryRun: true }), () => gs.addGroupMembers(args), {
      show: (p) => {
        console.log(`${p.assignment}  (group size limit: ${p.groupSize ?? 'none'})`);
        console.log(`Current members: ${p.currentMembers.join(', ')}`);
        console.log(`Adding: ${p.adding.join(', ')}`);
      },
      question: 'Add them to your group submission?',
      done: (r) => `Added ${r.adding.join(', ')}.`,
    });
  },

  async 'remove-member'(a, o) {
    need(a, 3, 'remove-member <course> <assignment> <person|me> [--dry-run] [--yes]');
    const args = { courseId: a[0], assignmentId: a[1], member: a.slice(2).join(' '), submissionId: o.submission };
    return confirmed(o, () => gs.removeGroupMember({ ...args, dryRun: true }), () => gs.removeGroupMember(args), {
      show: (p) => {
        console.log(p.assignment);
        console.log(p.leavingGroup ? 'You will leave this group and lose access to its submission.' : `Removing: ${p.removing}`);
        console.log(`Remaining: ${p.remainingMembers.join(', ')}`);
      },
      question: 'Go ahead?',
      done: (r) => (r.leavingGroup ? 'You left the group.' : `Removed ${r.removing}.`),
    });
  },

  async submit(a, o) {
    need(a, o.repo ? 2 : 3, 'submit <course> <assignment> <file...>|--repo OWNER/NAME --branch B [--leaderboard NAME] [--keep-zip] [--wait] [--dry-run] [--yes]');
    const args = o.repo
      ? { courseId: a[0], assignmentId: a[1], files: a.slice(2), repository: o.repo, branch: o.branch, service: o.service ?? 'github', leaderboardName: o.leaderboard }
      : { courseId: a[0], assignmentId: a[1], files: a.slice(2), leaderboardName: o.leaderboard, unzip: !o['keep-zip'] };
    const plan = await gs.submit({ ...args, dryRun: true });
    if (o.json && o['dry-run']) return plan;
    if (!o.json) {
      console.log(`Assignment: ${plan.assignment} (${plan.format})`);
      console.log(`Due: ${fmtDate(plan.due)}`);
      console.log(plan.replacesSubmission ? `Replaces your active submission ${plan.replacesSubmission}` : 'First submission');
      if (plan.from) console.log(`From ${plan.from.service}: ${plan.from.repository} @ ${plan.from.branch}`);
      if (plan.unzipped) console.log(`Unpacked ${plan.unzipped.join(', ')}; uploading ${plan.files.length} files:`);
      for (const f of plan.files ?? []) console.log(`  ${f.name}  ${f.bytes} bytes`);
      if (plan.leaderboardName) console.log(`Leaderboard name: ${plan.leaderboardName}`);
    }
    if (o['dry-run']) return;
    if (!(await confirm('Upload this submission to Gradescope?', o.yes))) return console.log('Cancelled.');
    const r = await gs.submit(args);
    if (!o.json) {
      console.log(`Submitted: ${r.url}`);
      if (r.needsPageSelection) {
        console.log('Gradescope needs pages assigned to questions before grading:');
        console.log(`  gradescope pages ${a[0]} ${r.submissionId ? `${a[1]} --submission ${r.submissionId}` : a[1]}`);
        console.log(`  gradescope select-pages ${a[0]} ${a[1]} 1.1=1-2 1.2=3 …  (or open the link above)`);
      }
    }
    if (o.wait && r.format === 'code') {
      return commands.results([a[0], a[1]], { ...o, submission: r.submissionId, wait: true });
    }
    if (o.json) return r;
  },

  async regrade(a, o) {
    need(a, 3, 'regrade <course> <assignment> <question> -m TEXT');
    if (!o.message) throw new UsageError('Give the request text with -m "..."');
    const args = { courseId: a[0], assignmentId: a[1], question: a[2], comment: o.message, submissionId: o.submission };
    const plan = await gs.requestRegrade({ ...args, dryRun: true });
    if (o.json && o['dry-run']) return plan;
    if (!o.json) {
      console.log(`${plan.assignment}\n${plan.question}  ${fmtScore(plan.score, plan.maxScore)}`);
      console.log(`Action: ${plan.action}\nMessage: ${plan.comment}`);
    }
    if (o['dry-run']) return;
    if (!(await confirm('Send this regrade request to the course staff?', o.yes))) return console.log('Cancelled.');
    const r = await gs.requestRegrade(args);
    if (o.json) return r;
    console.log(`Regrade request sent: ${r.url}`);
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
    console.error(`Unknown command "${cmd}". Run gradescope --help.`);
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
    console.error(e.message);
    return e instanceof UsageError ? 2 : 1;
  }
}

// On an expired session: refresh silently, and if that isn't enough and we're
// in a terminal, offer to sign in again. Returns true to retry.
async function recoverSession(o) {
  if (process.env.MINERVA_NO_AUTO_LOGIN === '1') return false;
  process.stderr.write('Gradescope session expired; refreshing…\n');
  const quiet = await login('gradescope', { interactive: false }).catch(() => ({ signedIn: false }));
  if (quiet.signedIn) return true;
  if (!process.stdin.isTTY) return false;
  const opts = { ...loginOptions(o), silent: false };
  if (!(await confirm(`Sign in to Gradescope again?`, false))) return false;
  return (await runLoginCli('gradescope', opts)) === 0;
}

process.exitCode = await main(process.argv.slice(2));
