// Online assignments (question text, answer boxes, saving answers) and
// submission downloads, with hand-written fixtures. No network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shapeContent, onlineQuestions, shapeOnlineAssignment, planOnlineAnswers, shapeSubmission, downloadKinds, parseAssignments } from '../src/gradescope/parse.js';
import { freePath } from '../src/gradescope/read.js';

const choices = (...v) => v.map((value) => ({ value }));
const outline = [
  {
    id: 10,
    type: 'QuestionGroup',
    title: 'Part A',
    index: 1,
    weight: '3.0',
    content: [{ type: 'text', value: 'Read this first.' }],
    children: [
      { id: 11, type: 'OnlineQuestion', title: 'Define it', index: 1, weight: '1.0', content: [{ type: 'text', value: 'What is X?' }, { type: 'free_response_input' }, { type: 'explanation', value: 'X is Y.' }] },
      { id: 12, type: 'OnlineQuestion', title: 'Pick one', index: 2, weight: '1.0', content: [{ type: 'radio_input', choices: choices('Red', 'Green', 'Blue') }] },
      { id: 13, type: 'OnlineQuestion', title: 'Pick all', index: 3, weight: '1.0', content: [{ type: 'select_all_input', choices: choices('A', 'B', 'C') }] },
    ],
  },
  { id: 20, type: 'OnlineQuestion', title: 'Two boxes', index: 2, weight: '2.0', content: [{ type: 'text', value: 'Name and number:' }, { type: 'text_input' }, { type: 'text_input' }] },
  { id: 30, type: 'OnlineQuestion', title: 'Upload', index: 3, weight: '1.0', content: [{ type: 'file_upload_input' }] },
];
const props = {
  title: 'Quiz 1',
  outline,
  outlineHash: 'hash1',
  ownerId: 99,
  submitAssignmentURL: '/courses/1/assignments/2/submissions',
  answers: { 20: { 0: 'Ada', 1: '7' } },
  questionSubmissions: { 20: { id: 5 } },
  showExplanations: true,
  timeLimit: null,
};

test('content becomes a prompt with answer markers, boxes with choices, and saved answers', () => {
  const c = shapeContent(outline[0].children[0].content, { 0: 'my text' });
  assert.equal(c.prompt, 'What is X?\n\n[answer 1]');
  assert.deepEqual(c.inputs, [{ input: 1, kind: 'free_response', choices: undefined, answer: 'my text' }]);
  assert.equal(c.explanation, undefined);
  assert.equal(shapeContent(outline[0].children[0].content, {}, { explanations: true }).explanation, 'X is Y.');
  assert.deepEqual(shapeContent(outline[0].children[1].content).inputs[0].choices, ['Red', 'Green', 'Blue']);
});

test('questions are numbered from the outline, with their groups', () => {
  const { questions, groups } = onlineQuestions(outline);
  assert.deepEqual(questions.map((q) => q.number), ['1.1', '1.2', '1.3', '2', '3']);
  assert.equal(questions[0].group.number, '1');
  assert.equal(groups[0].title, 'Part A');
});

test('the answer page is shaped with saved answers, and explanations only once answered', () => {
  const r = shapeOnlineAssignment(props, 'https://example.test/q', { timeRemaining: 120 });
  assert.equal(r.assignment, 'Quiz 1');
  assert.equal(r.timeRemainingSeconds, 120);
  assert.equal(r.groups[0].prompt, 'Read this first.');
  const two = r.questions.find((q) => q.number === '2');
  assert.equal(two.saved, true);
  assert.deepEqual(two.inputs.map((i) => i.answer), ['Ada', '7']);
  assert.equal(r.questions[0].explanation, undefined);
});

test('answers are checked and sent per question, keeping saved boxes', () => {
  const plan = planOnlineAnswers(props, { 1.1: 'X is a thing', 'Pick one': 2, 1.3: ['c', 'A'], 2: { 2: '8' } });
  const sent = JSON.parse(plan.request.questions);
  assert.deepEqual(sent, { 11: { 0: 'X is a thing' }, 12: { 0: 'Green' }, 13: { 0: ['C', 'A'] }, 20: { 0: 'Ada', 1: '8' } });
  assert.equal(plan.request.owner_id, '99');
  assert.equal(plan.request.outline_hash, 'hash1');
  assert.deepEqual(plan.changes.find((c) => c.question === '2').answers, [{ answer: 2, kind: 'short_answer', from: '7', to: '8' }]);
});

test('bad answers are refused before anything is sent', () => {
  assert.throws(() => planOnlineAnswers(props, {}), /at least one answer/);
  assert.throws(() => planOnlineAnswers(props, { 9: 'x' }), /No question matches "9"/);
  assert.throws(() => planOnlineAnswers(props, { 1.2: 'Purple' }), /not one of the choices/);
  assert.throws(() => planOnlineAnswers(props, { 1.2: ['Red'] }), /one choice/);
  assert.throws(() => planOnlineAnswers(props, { 1.1: ['x'] }), /must be text/);
  assert.throws(() => planOnlineAnswers(props, { 2: 'Ada' }), /2 answer boxes/);
  assert.throws(() => planOnlineAnswers(props, { 2: { 3: 'x' } }), /no answer box 3/);
  assert.throws(() => planOnlineAnswers(props, { 3: 'file.pdf' }), /file upload/);
  assert.throws(() => planOnlineAnswers(props, { 'Pick': 'Red' }), /several questions/);
});

test('submissions of online assignments show the question text and your answers', () => {
  const s = shapeSubmission(
    {
      assignment: { title: 'Quiz 1', submission_format: 'online' },
      questions: [{ id: 12, full_index: '1.2', title: 'Pick one', weight: '1', content: outline[0].children[1].content }],
      question_submissions: [{ id: 7, question_id: 12, score: '1', answers: { 0: 'Blue' } }],
      paths: { graded_pdf_path: '/x.pdf' },
    },
    'u',
  );
  assert.equal(s.questions[0].answers[0].answer, 'Blue');
  assert.equal(s.questions[0].prompt, '[answer 1]');
  assert.deepEqual(s.downloads, []);
});

test('downloads offered per format', () => {
  assert.deepEqual(downloadKinds({ assignment: { submission_format: 'variable_length' }, paths: { original_file_path: 'https://s3', graded_pdf_path: '/g.pdf' } }), ['original', 'graded']);
  assert.deepEqual(downloadKinds({ assignment: { submission_format: 'code' }, paths: { submission_zip_path: '/s.zip', graded_pdf_path: '/g.pdf' } }), ['code']);
  assert.deepEqual(downloadKinds({ assignment: { submission_format: 'online' }, paths: { graded_pdf_path: '/g.pdf' } }), []);
});

test('a download never overwrites an existing file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-free-path-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(freePath(dir, 'a.pdf'), path.join(dir, 'a.pdf'));
  fs.writeFileSync(path.join(dir, 'a.pdf'), '');
  fs.writeFileSync(path.join(dir, 'a (1).pdf'), '');
  assert.equal(freePath(dir, 'a.pdf'), path.join(dir, 'a (2).pdf'));
});

test('online assignments that open from a plain link are marked as opening directly', () => {
  const html = `<table id="assignments-student-table"><tbody><tr>
    <th class="table--primaryLink"><a href="/courses/1/assignments/2/submissions/new">Quiz</a></th>
    <td class="submissionStatus"><div class="submissionStatus--text">No Submission</div></td></tr></tbody></table>`;
  const [row] = parseAssignments(html, '1');
  assert.deepEqual(row.submission, { format: 'online', opensDirectly: true });
});
