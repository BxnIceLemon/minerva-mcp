// Read-only Gradescope features: courses, assignments, grades, submissions,
// autograder results, feedback, online assignment questions, downloads and
// linked GitHub / Bitbucket repositories. Only GET requests.
import fs from 'node:fs';
import path from 'node:path';
import { GS_BASE_URL, GS_HOST, DOWNLOAD_DIR } from '../config.js';
import { sessionFile } from '../accounts.js';
import { loadSession } from '../session.js';
import { html, json, request } from './http.js';
import {
  parseCourses,
  parseAssignments,
  reactProps,
  shapeSubmission,
  shapeHistory,
  shapeGroup,
  shapePageSelection,
  shapeOnlineAssignment,
  downloadKinds,
} from './parse.js';

export function status() {
  const s = loadSession(sessionFile('gradescope'));
  if (!s) return { signedIn: false, fix: 'Call the gradescope_login tool, or run `gradescope login` (`npm run login:gradescope`).' };
  return { signedIn: true, savedAt: s.savedAt, rememberMeExpires: s.expiresAt };
}

export async function listCourses({ search } = {}) {
  const courses = parseCourses(await html('/account'));
  if (!search) return courses;
  const q = search.toLowerCase();
  return courses.filter((c) => `${c.code} ${c.name}`.toLowerCase().includes(q));
}

// Accept a Gradescope course number ("1234567") or a module code ("COMP3620");
// account pages list the newest term first, so the first match is current.
export async function courseNumber(id) {
  const s = String(id).trim();
  if (/^\d+$/.test(s)) return s;
  const match = (await listCourses()).find((c) => c.code?.toUpperCase().endsWith(s.toUpperCase()));
  if (!match) throw new Error(`No Gradescope course matches "${s}"`);
  return match.id;
}

export async function listAssignments({ courseId }) {
  const course = await courseNumber(courseId);
  return { courseId: course, assignments: parseAssignments(await html(`/courses/${course}`), course) };
}

// Accept an assignment id or a case-insensitive piece of its title.
export async function findAssignment(courseId, assignment) {
  const { courseId: course, assignments } = await listAssignments({ courseId });
  const key = String(assignment).trim();
  const exact = assignments.find((a) => a.assignmentId === key);
  if (exact) return { course, assignment: exact };
  const matches = assignments.filter((a) => a.title?.toLowerCase().includes(key.toLowerCase()));
  if (matches.length === 1) return { course, assignment: matches[0] };
  if (!matches.length) throw new Error(`No assignment in course ${course} matches "${key}"`);
  throw new Error(`"${key}" matches several assignments: ${matches.map((a) => `${a.assignmentId} (${a.title})`).join(', ')}`);
}

// The submission viewer's data. Code and PDF submissions serve it as JSON;
// online (quiz) submissions only embed it in the HTML page.
export async function submissionProps(course, assignmentId, submissionId) {
  const base = `/courses/${course}/assignments/${assignmentId}/submissions/${submissionId}`;
  try {
    return await json(`${base}.json?content=react`);
  } catch (e) {
    if (!/HTTP 404/.test(e.message)) throw e;
    const p = reactProps(await html(base));
    if (!p) throw new Error('Could not read the submission page (Gradescope layout may have changed)');
    return p;
  }
}

export async function resolveSubmission({ courseId, assignmentId, submissionId }) {
  const { course, assignment } = await findAssignment(courseId, assignmentId);
  const sub = submissionId ? String(submissionId) : assignment.submissionId;
  if (!sub) throw new Error(`No submission yet for "${assignment.title}"`);
  return { course, assignment, sub };
}

export async function getSubmission(args) {
  const { course, assignment, sub } = await resolveSubmission(args);
  const p = await submissionProps(course, assignment.assignmentId, sub);
  return shapeSubmission(p, `${GS_BASE_URL}/courses/${course}/assignments/${assignment.assignmentId}/submissions/${sub}`);
}

export async function submissionHistory(course, assignmentId, sub) {
  const base = `/courses/${course}/assignments/${assignmentId}/submissions/${sub}`;
  // The viewer loads history on demand with only_keys[]=past_submissions.
  let p;
  try {
    p = await json(`${base}.json?content=react&only_keys[]=past_submissions`);
  } catch {
    p = await submissionProps(course, assignmentId, sub);
  }
  return shapeHistory(p);
}

export async function listSubmissions(args) {
  const { course, assignment, sub } = await resolveSubmission(args);
  const history = await submissionHistory(course, assignment.assignmentId, sub);
  return {
    assignment: assignment.title,
    submissions: history.map(({ activatePath, ...s }) => s),
  };
}

/** Who owns your submission, and whether the group can still be changed. */
export async function listGroupMembers(args) {
  const { course, assignment, sub } = await resolveSubmission(args);
  const p = await submissionProps(course, assignment.assignmentId, sub);
  return { submissionId: String(sub), ...shapeGroup(p) };
}

/** Autograder output only. */
export async function getResults(args) {
  const s = await getSubmission(args);
  return {
    assignment: s.assignment,
    submissionId: s.submissionId,
    status: s.status,
    score: s.score,
    totalPoints: s.totalPoints,
    autograder: s.autograder ?? null,
    url: s.url,
  };
}

/** Grader feedback only: rubric items, comments, annotations and regrade threads. */
export async function getComments(args) {
  const s = await getSubmission(args);
  return {
    assignment: s.assignment,
    submissionId: s.submissionId,
    score: s.score,
    totalPoints: s.totalPoints,
    regradeRequestsOpen: s.regradeRequestsOpen,
    questions: s.questions
      .filter((q) => q.rubricApplied.length || q.comments.length || q.annotations.length || q.regradeRequests.length)
      .map(({ number, question, score, maxScore, rubricApplied, comments, annotations, regradeRequests }) => ({
        number,
        question,
        score,
        maxScore,
        rubricApplied,
        comments,
        annotations,
        regradeRequests,
      })),
    url: s.url,
  };
}

// The autograder is done when the submission leaves its processing states.
const RUNNING = new Set(['unprocessed', 'processing', 'queued', 'running', 'pending', 'started']);

/**
 * Polls a submission until the autograder finishes or `timeout` seconds pass.
 * Online (quiz) submissions stay "unprocessed" forever, so they return at once.
 */
export async function waitForResults({ timeout = 600, interval = 5, onTick, ...args }) {
  const { course, assignment, sub } = await resolveSubmission(args);
  const url = `${GS_BASE_URL}/courses/${course}/assignments/${assignment.assignmentId}/submissions/${sub}`;
  const deadline = Date.now() + timeout * 1000;
  for (;;) {
    const p = await submissionProps(course, assignment.assignmentId, sub);
    const s = shapeSubmission(p, url);
    const running = s.format === 'code' && RUNNING.has(String(s.status));
    if (!running) return { ...s, finished: true };
    if (Date.now() >= deadline) return { ...s, finished: false };
    onTick?.(s);
    await new Promise((r) => setTimeout(r, interval * 1000));
  }
}

export async function grades({ courseId }) {
  const { courseId: course, assignments } = await listAssignments({ courseId });
  const graded = assignments.filter((a) => a.score !== undefined);
  const earned = graded.reduce((n, a) => n + a.score, 0);
  const possible = graded.reduce((n, a) => n + (a.maxScore ?? 0), 0);
  return {
    courseId: course,
    graded: graded.length,
    total: assignments.length,
    earned,
    possible,
    percent: possible ? Math.round((earned / possible) * 1000) / 10 : undefined,
    assignments: assignments.map(({ assignmentId, title, status, score, maxScore, late, due }) => ({
      assignmentId,
      title,
      status,
      score,
      maxScore,
      late,
      due,
    })),
  };
}

export async function upcoming({ days = 14 } = {}) {
  const now = Date.now();
  const until = now + days * 86400000;
  const courses = await listCourses();
  // Only the newest term: older terms are closed and just add requests.
  const terms = [...new Set(courses.map((c) => c.term))].slice(0, 1);
  const current = courses.filter((c) => terms.includes(c.term));
  const items = [];
  for (const c of current) {
    const { assignments } = await listAssignments({ courseId: c.id });
    for (const a of assignments) {
      const due = Date.parse(a.due ?? '');
      const lateDue = Date.parse(a.lateDue ?? '');
      const open = (due >= now && due <= until) || (a.status !== 'Graded' && !a.submissionId && lateDue >= now && lateDue <= until);
      if (open) items.push({ course: c.name, courseId: c.id, ...a, submission: undefined });
    }
  }
  items.sort((x, y) => String(x.due ?? '').localeCompare(String(y.due ?? '')));
  return { terms, coursesChecked: current.length, items };
}

/** The raw "Select pages" data of a PDF submission, and where it lives. */
export async function pageSelectionProps({ courseId, assignmentId, submissionId }) {
  const { course, assignment, sub } = await resolveSubmission({ courseId, assignmentId, submissionId });
  const path = `/courses/${course}/assignments/${assignment.assignmentId}/submissions/${sub}/select_pages`;
  const p = reactProps(await html(path), 'SelectPages');
  if (!p) throw new Error(`"${assignment.title}" has no pages to assign; only PDF assignments with variable-length answers do`);
  return { course, assignment, sub, path, p };
}

/** Which pages of a PDF submission belong to which question, as on the "Select pages" screen. */
export async function getPageSelection(args) {
  const { path, p } = await pageSelectionProps(args);
  return shapePageSelection(p, `${GS_BASE_URL}${path}`);
}


// ---- Online assignments ----

/**
 * The answer page of an online assignment: its OnlineAssignmentSubmitter
 * props and where it lives. Opening the page of a timed assignment can start
 * its timer, so an assignment that opens through a start button (rather than a
 * plain link) and has no submission yet is refused unless `startTimer` is true.
 */
export async function onlineAssignmentProps({ courseId, assignmentId, startTimer = false }) {
  const { course, assignment } = await findAssignment(courseId, assignmentId);
  const format = assignment.submission?.format;
  if (!assignment.submissionId && format !== 'online') {
    throw new Error(`"${assignment.title}" is not an online assignment (${format ?? 'unknown format'})`);
  }
  if (!assignment.submissionId && !assignment.submission?.opensDirectly && !startTimer) {
    throw new Error(
      `"${assignment.title}" opens through a start button, so it is probably timed: opening it can start the timer. ` +
        'Ask the user first; call again with startTimer: true only if they want to start it now.',
    );
  }
  if (assignment.submissionId) {
    const sub = await submissionProps(course, assignment.assignmentId, assignment.submissionId);
    const f = sub.assignment?.submission_format;
    if (f !== 'online') throw new Error(`"${assignment.title}" is not an online assignment (${f ?? 'unknown format'})`);
  }
  const pagePath = `/courses/${course}/assignments/${assignment.assignmentId}/submissions/new`;
  const p = reactProps(await html(pagePath), 'OnlineAssignmentSubmitter');
  if (!p) {
    throw new Error(`Gradescope did not show the answers page of "${assignment.title}" (it may be closed, or need starting in the browser): ${GS_BASE_URL}${pagePath}`);
  }
  return { course, assignment, props: p, url: `${GS_BASE_URL}${pagePath}` };
}

async function timeRemaining(p) {
  if (!p.submissionTimeRemainingURL) return undefined;
  try {
    return (await json(p.submissionTimeRemainingURL)).time_remaining ?? undefined;
  } catch {
    return undefined;
  }
}

/** An online assignment's questions (text, answer boxes and choices) and your saved answers. */
export async function getOnlineAssignment(args) {
  const { course, assignment, props, url } = await onlineAssignmentProps(args);
  return {
    course,
    assignmentId: assignment.assignmentId,
    due: assignment.due,
    lateDue: assignment.lateDue,
    canSubmit: assignment.canSubmit !== false,
    ...shapeOnlineAssignment(props, url, { timeRemaining: await timeRemaining(props) }),
  };
}

// ---- Downloads ----

const S3_HOST = /(^|\.)amazonaws\.com$/;

function safeName(name) {
  const base = path.basename(String(name || 'download')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return base && base !== '.' && base !== '..' ? base : 'download';
}

/** dir/name, or "name (1).ext", "name (2).ext", … when that file exists: never overwrites. */
export function freePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; ; i++) {
    const candidate = path.join(dir, i ? `${stem} (${i})${ext}` : name);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

function fileNameFrom(res, fallback) {
  const disp = res.headers.get('content-disposition') ?? '';
  const m = disp.match(/filename\*=UTF-8''([^;]+)/i) ?? disp.match(/filename="?([^";]+)"?/i);
  return safeName(m ? decodeURIComponent(m[1]) : fallback);
}

// Gradescope's own links get the session; a redirect to its S3 storage is
// followed without it (the link is signed). Anything else is refused.
async function fetchFile(start) {
  let u = new URL(start, GS_BASE_URL);
  for (let hop = 0; hop < 5; hop++) {
    if (u.protocol !== 'https:') throw new Error('Refusing a non-HTTPS download');
    let res;
    if (u.host === GS_HOST) res = await request('GET', u.pathname + u.search, { accept: '*/*' });
    else if (S3_HOST.test(u.hostname)) res = await fetch(u, { redirect: 'manual' });
    else throw new Error(`Refusing to download from ${u.hostname}`);
    if (res.status >= 300 && res.status < 400) {
      const next = new URL(res.headers.get('location'), u);
      // Gradescope sends you back to the submission page when there is no file.
      if (next.host === GS_HOST && !/\.(pdf|zip)$/.test(next.pathname)) return { missing: true };
      u = next;
      continue;
    }
    if (!res.ok) throw new Error(`Download failed with HTTP ${res.status}`);
    return { res, url: u };
  }
  throw new Error('Too many redirects');
}

/**
 * Saves a submission's file into the Downloads/minerva folder: "original" (the
 * PDF or document you uploaded), "graded" (the PDF with the graders' marks;
 * only once graded and released), or "code" (a .zip of the code you
 * submitted). Without `kind`, the first one available is used.
 */
export async function downloadSubmission({ courseId, assignmentId, submissionId, kind }) {
  const { course, assignment, sub } = await resolveSubmission({ courseId, assignmentId, submissionId });
  const p = await submissionProps(course, assignment.assignmentId, sub);
  const kinds = downloadKinds(p);
  const want = kind ?? kinds[0];
  if (!want) throw new Error(`Gradescope has no file to download for "${assignment.title}" (online answers are shown by gradescope_get_submission)`);
  if (!kinds.includes(want)) throw new Error(`No "${want}" download for "${assignment.title}". Available: ${kinds.join(', ') || 'none'}`);
  const paths = p.paths ?? {};
  const start = { original: paths.original_file_path || p.pdf_attachment?.url, graded: paths.graded_pdf_path, code: paths.submission_zip_path }[want];
  const got = await fetchFile(start);
  if (got.missing) {
    throw new Error(`Gradescope has no ${want} copy of "${assignment.title}" yet${want === 'graded' ? ' (it appears once the submission is graded and the grades are released)' : ''}`);
  }
  const ext = want === 'code' ? '.zip' : '.pdf';
  const fallback =
    want === 'original' && p.pdf_attachment?.filename
      ? p.pdf_attachment.filename
      : `${assignment.title}-${sub}${want === 'graded' ? '-graded' : ''}${ext}`;
  const name = fileNameFrom(got.res, fallback);
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const dest = freePath(DOWNLOAD_DIR, name);
  fs.writeFileSync(dest, Buffer.from(await got.res.arrayBuffer()), { flag: 'wx' });
  return {
    assignment: assignment.title,
    submissionId: sub,
    kind: want,
    otherKinds: kinds.filter((k) => k !== want),
    path: dest,
    bytes: fs.statSync(dest).size,
    contentType: got.res.headers.get('content-type'),
  };
}

// ---- GitHub / Bitbucket ----

const REPO_URLS = { github: '/github_repositories', bitbucket: '/bitbucket_projects' };

async function repoJson(service, pathAndQuery) {
  const res = await request('GET', pathAndQuery, { accept: 'application/json', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
  if (res.status === 403 || res.status === 401) {
    const label = service === 'github' ? 'GitHub' : 'Bitbucket';
    throw new Error(
      `${label} is not connected to Gradescope for this account. The user has to connect it once in the browser ` +
        `(it asks them to authorise Gradescope on ${label}): ${GS_BASE_URL}/${service}_authentication/new`,
    );
  }
  if (!res.ok) throw new Error(`Gradescope HTTP ${res.status} for ${pathAndQuery.split('?')[0]}`);
  return res.json();
}

/** Repositories Gradescope can submit from, for "github" or "bitbucket", newest push first. */
export async function listRepositories({ service = 'github' } = {}) {
  if (!REPO_URLS[service]) throw new Error('service must be "github" or "bitbucket"');
  const repos = [];
  if (service === 'github') {
    // Paged per GitHub identity (uid); the first answer lists every uid.
    const uids = [null];
    const done = new Set();
    while (uids.length) {
      const uid = uids.shift();
      for (let page = 1; page < 50; page++) {
        const q = new URLSearchParams({ page: String(page), per_page: '100', ...(uid ? { uid } : {}) });
        const r = await repoJson(service, `${REPO_URLS.github}?${q}`);
        for (const u of r.uids ?? []) if (!done.has(u) && u !== (uid ?? r.uid) && !uids.includes(u)) uids.push(u);
        done.add(uid ?? r.uid);
        if (!r.repositories?.length) break;
        for (const x of r.repositories) repos.push({ id: x.id, name: x.full_name, uid: x.uid ?? r.uid ?? uid, private: x.private, pushedAt: x.pushed_at });
      }
    }
  } else {
    const r = await repoJson(service, REPO_URLS.bitbucket);
    for (const [uid, list] of Object.entries(r ?? {})) for (const x of list) repos.push({ id: x.full_name, name: x.full_name, uid, updatedAt: x.updated_on });
  }
  const seen = new Set();
  const unique = repos.filter((x) => (seen.has(`${x.uid}:${x.id}`) ? false : seen.add(`${x.uid}:${x.id}`)));
  unique.sort((a, b) => String(b.pushedAt ?? b.updatedAt ?? '').localeCompare(String(a.pushedAt ?? a.updatedAt ?? '')));
  return { service, repositories: unique };
}

/** Branch names of one repository (from listRepositories). */
export async function listBranches(service, repo) {
  const base = `${REPO_URLS[service]}/${String(repo.id).split('/').map(encodeURIComponent).join('/')}/branches`;
  if (service === 'bitbucket') return (await repoJson(service, `${base}?${new URLSearchParams({ uid: repo.uid })}`)).map((b) => b.name);
  const names = [];
  for (let page = 1; page < 50; page++) {
    const r = await repoJson(service, `${base}?${new URLSearchParams({ uid: String(repo.uid), page: String(page), per_page: '100' })}`);
    if (!r?.length) break;
    names.push(...r.map((b) => b.name));
  }
  return names;
}
