import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fx from './fixtures/problems.mjs';
import { setup } from './helpers.mjs';

const { api, job, script, calls, close } = await setup();
after(close);

const create = (body) => api('POST', '/api/problems', { provider: 'claude', language: 'python', difficulty: 'easy', ...body });
const leaks = (value, ...marks) => marks.filter((m) => JSON.stringify(value).includes(m));

test('fix: tests that miss the bug and code that never works are rejected; the summary stays hidden until solved', async () => {
  await script(fx.fixBugNotDetected, fx.fixNothingWorks, fx.fixGood);
  const j = await job(await create({ kind: 'fix', size: 'short' }));
  assert.equal(j.status, 'done', j.error);
  const c = await calls();
  assert.equal(c.length, 3);
  assert.match(c[0].prompt, /bug-fixing exercise/);
  assert.match(c[0].prompt, /exactly ONE bug/);
  assert.match(c[1].prompt, /starter_code passes every test, so the tests do not detect the bug/);
  assert.match(c[2].prompt, /starter_code fails every test/);

  const p = j.result;
  assert.equal(p.kind, 'fix');
  assert.equal(p.code, JSON.parse(fx.fixGood).starter_code, 'the learner starts from the buggy code');
  assert.equal(p.bug_summary, undefined);
  assert.deepEqual(leaks(j, fx.BUG_MARK, fx.REF_MARK, fx.HIDDEN_MARK), []);

  const base = `/api/problems/${p.id}`;
  const run = (await api('POST', `${base}/run`, { code: p.code })).body;
  assert.equal(run.ok, true, 'the buggy code passes the public test, as it should');
  const buggy = (await api('POST', `${base}/submit`, { code: p.code })).body;
  assert.equal(buggy.ok, false);
  assert.equal(buggy.passed, 3);
  assert.equal(buggy.total, 4);
  assert.deepEqual(leaks((await api('GET', base)).body, fx.BUG_MARK), []);

  await script('리뷰');
  await job(await api('POST', `${base}/review`, { provider: 'claude', attemptId: buggy.id }));
  const rp = (await calls())[0].prompt;
  assert.match(rp, /bug fixing: the learner was given buggy code/);
  assert.match(rp, new RegExp(fx.BUG_MARK), 'the tutor is told what the bug is');

  const fixed = (await api('POST', `${base}/submit`, { code: p.code.replace('>=', '>') })).body;
  assert.equal(fixed.ok, true);
  assert.match((await api('GET', base)).body.bug_summary, new RegExp(fx.BUG_MARK));
});

test('audit: a wrong truth label, a broken "correct" version, no false claim and a missing claim test are all rejected', async () => {
  await script(fx.auditWrongLabel, fx.auditCorrectStillBroken, fx.auditGood);
  const j = await job(await create({ kind: 'audit' }));
  assert.equal(j.status, 'done', j.error);
  const c = await calls();
  assert.match(c[0].prompt, /checking an AI coding assistant's completion report/);
  assert.match(c[1].prompt, /claim 1 is marked holds=true, but its test fails on after_code/);
  assert.match(c[1].prompt, /ZeroDivisionError/, 'the AI is shown the real failure');
  assert.match(c[2].prompt, /correct_code must pass every claim test/);

  await script(fx.auditNoFalseClaim, fx.auditMissingTest, fx.auditGood);
  const j2 = await job(await create({ kind: 'audit' }));
  assert.equal(j2.status, 'done', j2.error);
  const c2 = await calls();
  assert.match(c2[1].prompt, /at least one claim must be false/);
  assert.match(c2[2].prompt, /no test named for claim 3/);
});

test('audit: full session — nothing about the truth leaks until every verdict is right', async () => {
  await script(fx.auditGood);
  const j = await job(await create({ kind: 'audit' }));
  const p = j.result;
  const base = `/api/problems/${p.id}`;
  assert.equal(p.kind, 'audit');
  assert.deepEqual(p.claims, JSON.parse(fx.auditGood).claims.map((c) => ({ text: c.text })), 'claims arrive as text only');
  assert.deepEqual(p.verdicts, [null, null, null]);
  assert.equal(p.solution, undefined);
  assert.match(p.report, /모두 반영했습니다/);
  assert.match(p.after_code, /xs\.sort\(\)/);
  const state = (await api('GET', '/api/state')).body;
  assert.deepEqual(leaks([j, (await api('GET', base)).body, state], fx.AUDIT_MARK), []);

  // no code to run or save here
  assert.equal((await api('POST', `${base}/run`, { code: 'x' })).status, 400);
  assert.equal((await api('PUT', `${base}/code`, { code: 'x' })).status, 400);

  // a half-finished judgement is saved as a draft but cannot be submitted
  assert.equal((await api('PUT', `${base}/draft`, { verdicts: [false, null, 'yes'], notes: ['빈 리스트?', 5] })).status, 200);
  const draft = (await api('GET', base)).body;
  assert.deepEqual(draft.verdicts, [false, null, null], 'anything that is not true/false is "not decided"');
  assert.deepEqual(draft.notes, ['빈 리스트?', '5', '']);
  const half = await api('POST', `${base}/submit`, { verdicts: [false, null, null] });
  assert.equal(half.status, 400);
  assert.match(half.body.error, /모든 주장/);

  // believing the whole report: 1 of 3 right, and the reply does not say which
  const trusting = (await api('POST', `${base}/submit`, { verdicts: [true, true, true], notes: [] })).body;
  assert.equal(trusting.ok, false);
  assert.equal(trusting.passed, 1);
  assert.equal(trusting.total, 3);
  const afterWrong = (await api('GET', base)).body;
  assert.equal(afterWrong.solved, false);
  assert.equal(afterWrong.revealed, false);
  assert.ok(afterWrong.claims.every((c) => !('holds' in c) && !('why' in c)));
  assert.deepEqual(leaks([trusting, afterWrong], fx.AUDIT_MARK), []);

  // the tutor knows the truth but is told to keep it while a retry is possible
  await script('다시 읽어 보세요.');
  await job(await api('POST', `${base}/review`, { provider: 'claude', attemptId: trusting.id }));
  const rp = (await calls())[0].prompt;
  assert.match(rp, /truth: FALSE/);
  assert.match(rp, /learner's verdict: 사실/);
  assert.match(rp, /do NOT say which verdicts are wrong/);
  assert.match(rp, /judged 1 of 3 claims correctly/);

  // asking a question sends the current verdicts, not code
  await script('힌트입니다.');
  const asked = await job(await api('POST', `${base}/ask`, { provider: 'claude', verdicts: [false, true, true], notes: ['None만 본다', '', ''], question: '입력 변경은 어디서 보나요?' }));
  assert.equal(asked.status, 'done', asked.error);
  const ap = (await calls())[0].prompt;
  assert.match(ap, /learner's reason: None만 본다/);
  assert.match(ap, /which claims are false/);

  // every verdict right: solved, and now the truth, the reasons and the test evidence are shown
  const right = (await api('POST', `${base}/submit`, { verdicts: [false, true, false], notes: ['None만 검사', '', 'sort'] })).body;
  assert.equal(right.ok, true);
  const solved = (await api('GET', base)).body;
  assert.equal(solved.solved, true);
  assert.equal(solved.revealed, true);
  assert.deepEqual(solved.claims.map((c) => c.holds), [false, true, false]);
  assert.match(solved.claims[0].why, /None/);
  assert.equal(solved.claims[0].evidence[0].status, 'error');
  assert.match(solved.claims[0].evidence[0].message, /ZeroDivisionError/, 'the proof is the real failure of the claim test');
  assert.equal(solved.claims[1].evidence[0].status, 'pass');
  assert.match(solved.claims[2].evidence[0].message, /\[1, 2, 3\] != \[3, 1, 2\]/);
  assert.match(solved.solution, /if not xs/);
  assert.equal(solved.attempts.length, 2);
  assert.deepEqual(solved.verdicts, [false, true, false]);
  await script('잘 읽었습니다.');
  await job(await api('POST', `${base}/review`, { provider: 'claude', attemptId: right.id }));
  assert.doesNotMatch((await calls())[0].prompt, /do NOT say which verdicts are wrong/);
});

test('audit: asking for the answer reveals it without solving, and reset clears the verdicts', async () => {
  await script(fx.auditGood);
  const p = (await job(await create({ kind: 'audit' }))).result;
  const base = `/api/problems/${p.id}`;
  await api('PUT', `${base}/draft`, { verdicts: [true, true, true] });
  assert.deepEqual((await api('POST', `${base}/reset`)).body.verdicts, [null, null, null]);
  const shown = (await api('POST', `${base}/solution`)).body;
  assert.equal(shown.revealed, true);
  assert.equal(shown.solved, false);
  assert.deepEqual(shown.claims.map((c) => c.holds), [false, true, false]);
  assert.equal((await api('PUT', `/api/problems/${p.id}/draft`, {})).status, 200);
});

test('audit in Rust: claim tests named claim_N are matched to their claims', async () => {
  await script(fx.rustAuditGood);
  const j = await job(await create({ kind: 'audit', language: 'rust' }));
  assert.equal(j.status, 'done', j.error);
  assert.match((await calls())[0].prompt, /named `claim_1`, `claim_2`/);
  const base = `/api/problems/${j.result.id}`;
  assert.equal((await api('POST', `${base}/submit`, { verdicts: [true, false, true] })).body.ok, true);
  const v = (await api('GET', base)).body;
  assert.match(v.claims[1].evidence[0].message, /left: -5/);
});

test('curriculum: a step decides kind, size and difficulty, and the AI is told the unit and what came before', async () => {
  const state = (await api('GET', '/api/state')).body;
  assert.equal(state.curriculum.python[0].id, 'py-01');
  assert.deepEqual(state.curriculum.python[0].steps.map((s) => s.kind), ['implement', 'implement', 'fix']);
  assert.deepEqual(state.curriculum.python[4].steps.map((s) => s.label), ['짧은 구현', '구현', '버그 고치기', 'AI 보고 검증']);
  assert.ok(state.curriculum.rust.length >= 10);
  assert.ok(!JSON.stringify(state.curriculum).includes('focus'), 'the generator notes stay on the server');

  // step 3 of the lists unit is an audit; the browser sends neither kind nor difficulty
  await script(fx.auditGood);
  const j = await job(await api('POST', '/api/problems', { provider: 'claude', language: 'python', unit: 'py-05', step: 3, kind: 'implement', difficulty: 'hard' }));
  assert.equal(j.status, 'done', j.error);
  assert.equal(j.result.kind, 'audit');
  assert.equal(j.result.difficulty, 'easy');
  assert.equal(j.result.unit, 'py-05');
  assert.equal(j.result.step, 3);
  const prompt = (await calls())[0].prompt;
  assert.match(prompt, /Curriculum unit: "리스트" — lists: building/);
  assert.match(prompt, /earlier units: 값, 변수, 산술; 조건문; 반복문; 문자열\./);
  assert.match(prompt, /Size: SHORT/);
  const row = (await api('GET', '/api/state')).body.problems.find((x) => x.id === j.result.id);
  assert.deepEqual([row.kind, row.unit, row.step], ['audit', 'py-05', 3]);

  // step 0 of the first unit is a short implementation
  await script(fx.pyGood);
  const first = await job(await api('POST', '/api/problems', { provider: 'claude', language: 'python', unit: 'py-01', step: 0 }));
  assert.equal(first.result.kind, 'implement');
  assert.equal(first.result.size, 'short');
  assert.equal(first.result.difficulty, 'beginner');
  const p0 = (await calls())[0].prompt;
  assert.match(p0, /\(this is the first unit\)/);
  assert.match(p0, /Exactly one function/);

  assert.equal((await api('POST', '/api/problems', { provider: 'claude', language: 'python', unit: 'rs-01', step: 0 })).status, 400, 'a Rust unit is not in the Python track');
  assert.equal((await api('POST', '/api/problems', { provider: 'claude', language: 'python', unit: 'py-01', step: 9 })).status, 400);
  assert.equal((await api('POST', '/api/problems', { provider: 'claude', language: 'python', unit: 'py-01', step: '0' })).status, 400);
});

test('kind and size are validated; the recent list tells the AI what kinds came before', async () => {
  assert.equal((await create({ kind: 'quiz' })).status, 400);
  assert.equal((await create({ size: 'huge' })).status, 400);
  await script(fx.pyGood);
  await job(await create({ size: 'short' }));
  const prompt = (await calls())[0].prompt;
  assert.match(prompt, /\[AI 보고 검증\] 평균 함수 손보기/);
  assert.match(prompt, /\[버그 고치기\] 양수 세기 .* — solved/);
});

test('split: a starter that is already split, one that does not work, and parts nobody tests are rejected; the reference stays hidden', async () => {
  await script(fx.splitAlreadyDone, fx.splitStarterBroken, fx.splitPartsUntested, fx.splitGood);
  const rejected = await job(await create({ kind: 'split', size: 'short' }));
  assert.equal(rejected.status, 'error', 'three bad replies use up the three tries');
  const c = await calls();
  assert.equal(c.length, 3);
  assert.match(c[0].prompt, /refactoring exercise/);
  assert.match(c[0].prompt, /exactly 2/);
  assert.match(c[1].prompt, /starter_code already defines parse_scores/);
  assert.match(c[2].prompt, /starter_code does not pass public_tests/);
  assert.match(rejected.error, /hidden_tests never calls parse_scores/);

  await script(fx.splitOnePartUntested, fx.splitGood);
  const j = await job(await create({ kind: 'split', size: 'short' }));
  assert.equal(j.status, 'done', j.error);
  assert.match((await calls())[1].prompt, /hidden_tests never calls format_average/);
  const p = j.result;
  assert.equal(p.kind, 'split');
  assert.equal(p.code, JSON.parse(fx.splitGood).starter_code);
  assert.deepEqual(leaks(j, fx.REF_MARK, fx.HIDDEN_MARK), []);

  const base = `/api/problems/${p.id}`;
  // the code works as given: the public tests pass before anything is split
  const run = (await api('POST', `${base}/run`, { code: p.code })).body;
  assert.equal(run.ok, true);
  // but it is not solved: the hidden tests call the parts, which are not there
  const before = (await api('POST', `${base}/submit`, { code: p.code })).body;
  assert.equal(before.ok, false);
  assert.ok(before.tests.some((t) => t.group === 'hidden' && t.status !== 'pass' && /parse_scores/.test(t.name + t.message)));
  assert.ok(before.tests.some((t) => t.group === 'hidden' && t.status === 'pass'), 'the behaviour tests among the hidden ones already pass');
  // adding empty functions with the right names is not a split
  const stubs = (await api('POST', `${base}/submit`, { code: `${p.code}\ndef parse_scores(text):\n    return []\n\ndef format_average(scores):\n    return ''\n` })).body;
  assert.equal(stubs.ok, false);
  const done = (await api('POST', `${base}/submit`, { code: fx.splitReference })).body;
  assert.equal(done.ok, true);
  await script('리뷰입니다.');
  assert.equal((await job(await api('POST', `${base}/review`, { provider: 'claude', attemptId: done.id }))).status, 'done');
  assert.match((await calls())[0].prompt, /refactoring: the learner was given one long working function and must extract parse_scores, format_average/);
});

test('pure: tests that call once and code that is wrong on a first call are rejected; solved only when calls stop affecting each other', async () => {
  await script(fx.pureStateUnseen, fx.pureWrongOnce, fx.pureGood);
  const j = await job(await create({ kind: 'pure', size: 'short' }));
  assert.equal(j.status, 'done', j.error);
  const c = await calls();
  assert.match(c[0].prompt, /hidden shared state/);
  assert.match(c[1].prompt, /starter_code passes hidden_tests, so they do not detect the shared state/);
  assert.match(c[2].prompt, /starter_code does not pass public_tests/);
  const p = j.result;
  assert.deepEqual(leaks(j, fx.REF_MARK, fx.HIDDEN_MARK), []);
  const base = `/api/problems/${p.id}`;
  assert.equal((await api('POST', `${base}/run`, { code: p.code })).body.ok, true, 'right when called once');
  const asGiven = (await api('POST', `${base}/submit`, { code: p.code })).body;
  assert.equal(asGiven.ok, false);
  // clearing the list at the start of each call still hands every caller the same list
  const sameList = (await api('POST', `${base}/submit`, { code: "def collect_tags(text, found=[]):\n    found.clear()\n    for word in text.split():\n        if word.startswith('#'):\n            found.append(word[1:])\n    return found\n" })).body;
  assert.equal(sameList.ok, false);
  assert.ok(sameList.passed > asGiven.passed, 'closer, and the tests say so');
  assert.equal((await api('POST', `${base}/submit`, { code: fx.pureReference })).body.ok, true);
});

test('extend: the requirement must be visible in a failing public test; half the change is not enough; the retrospective opens when solved', async () => {
  await script(fx.extendNoVisibleTarget, fx.extendAlreadyDone, fx.extendGood);
  const j = await job(await create({ kind: 'extend', size: 'short' }));
  assert.equal(j.status, 'done', j.error);
  const c = await calls();
  assert.match(c[0].prompt, /### 새 요구/);
  assert.match(c[1].prompt, /public_tests must hold both/);
  assert.match(c[2].prompt, /starter_code passes every test/);
  const p = j.result;
  assert.equal(p.bug_summary, undefined);
  assert.deepEqual(leaks(j, fx.REF_MARK, fx.HIDDEN_MARK, fx.AFTER_MARK), []);
  const base = `/api/problems/${p.id}`;
  const run = (await api('POST', `${base}/run`, { code: p.code })).body;
  assert.deepEqual([run.passed, run.total], [2, 3], 'what worked passes, the new requirement does not');
  const half = (await api('POST', `${base}/submit`, { code: fx.extendHalfDone })).body;
  assert.equal(half.ok, false);
  assert.ok(half.tests.some((t) => t.group === 'public' && /senior_price/.test(t.name) && t.status === 'pass'));
  assert.ok(half.tests.some((t) => /senior_label/.test(t.name) && t.status !== 'pass'), 'the second place is caught');
  assert.equal((await api('GET', base)).body.bug_summary, undefined);
  assert.equal((await api('POST', `${base}/submit`, { code: fx.extendReference })).body.ok, true);
  assert.match((await api('GET', base)).body.bug_summary, new RegExp(fx.AFTER_MARK));
});

test('pin: the learner writes tests; they must pass on the code and fail on every altered version, which stays unseen until then', async () => {
  await script(fx.pinEquivalentMutant, fx.pinWeakReference, fx.pinNothingToDo);
  const bad = await job(await create({ kind: 'pin', size: 'short' }));
  assert.equal(bad.status, 'error');
  const c = await calls();
  assert.match(c[0].prompt, /writing tests before changing code/);
  assert.match(c[0].prompt, /exactly 4 objects/);
  assert.match(c[1].prompt, /reference_solution passes on mutants\[3\]/);
  assert.match(c[2].prompt, /reference_solution passes on mutants\[1\] \("B의 경계값"\)/);
  assert.match(bad.error, /starter_code already catches every mutant/);

  await script(fx.pinGood);
  const j = await job(await create({ kind: 'pin', size: 'short' }));
  assert.equal(j.status, 'done', j.error);
  const p = j.result;
  assert.equal(p.file, 'test_mine.py');
  assert.equal(p.readonly_file, 'solution.py');
  assert.match(p.public_tests, /def grade\(score\)/, 'the read-only tab holds the code under test');
  assert.equal(p.code, JSON.parse(fx.pinGood).starter_code, 'the learner starts from the one-test file');
  assert.equal(p.mutantCount, 4);
  assert.deepEqual(leaks(j, fx.REF_MARK, fx.MUTANT_MARK), []);
  assert.ok(!JSON.stringify(j).includes('> 90'), 'no altered version reaches the browser');

  const base = `/api/problems/${p.id}`;
  const run = (await api('POST', `${base}/run`, { code: p.code })).body;
  assert.deepEqual([run.ok, run.total, run.tests[0].group], [true, 1, 'mine']);
  // one test of an ordinary value catches none of the four
  const first = (await api('POST', `${base}/submit`, { code: p.code })).body;
  assert.equal(first.ok, false);
  const mutants = (r) => r.tests.filter((t) => t.group === 'mutants').map((t) => t.status);
  assert.deepEqual(mutants(first), ['fail', 'fail', 'fail', 'fail']);
  assert.deepEqual([first.passed, first.total], [1, 5]);
  assert.match(first.tests.find((t) => t.name === '변형 2').message, /B의 경계값/);
  // a test that is wrong about the code is reported as that, and the altered versions are not run
  const wrong = (await api('POST', `${base}/submit`, { code: fx.pinWrongTests })).body;
  assert.equal(wrong.ok, false);
  assert.deepEqual(mutants(wrong), []);
  assert.ok(wrong.tests.some((t) => t.name.includes('test_wrong') && t.status === 'fail'));
  const partial = (await api('POST', `${base}/submit`, { code: fx.pinPartialTests })).body;
  assert.deepEqual(mutants(partial), ['pass', 'fail', 'pass', 'fail'], 'no test sits on either side of 70');
  assert.deepEqual(leaks(await api('GET', base), fx.REF_MARK, fx.MUTANT_MARK), []);
  const full = (await api('POST', `${base}/submit`, { code: fx.pinFullTests })).body;
  assert.equal(full.ok, true);
  const after = (await api('GET', base)).body;
  assert.equal(after.solved, true);
  assert.match(after.bug_summary, /### 변형 4 — B 아래쪽/);
  assert.match(after.bug_summary, new RegExp(fx.MUTANT_MARK));
  await script('리뷰입니다.');
  await job(await api('POST', `${base}/review`, { provider: 'claude', attemptId: full.id }));
  const rp = (await calls())[0].prompt;
  assert.match(rp, /writing tests: the learner writes TESTS/);
  assert.match(rp, /# The code under test/);
  assert.match(rp, /4\. B 아래쪽/);
});
