import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as fx from './fixtures/problems.mjs';
import { setup } from './helpers.mjs';

const { app, api, job, script, calls, close } = await setup();
after(close);

const rawGet = (path, headers) => new Promise((ok, fail) => {
  http.get({ host: '127.0.0.1', port: app.port, path, headers }, (res) => {
    let data = ''; res.on('data', (d) => { data += d; }); res.on('end', () => ok({ status: res.statusCode, data }));
  }).on('error', fail);
});
const newProblem = (extra = {}) => api('POST', '/api/problems', { provider: 'claude', language: 'python', difficulty: 'beginner', ...extra });

test('the page gets the token; the API refuses calls without it or with a foreign Host', async () => {
  const page = await rawGet('/');
  assert.equal(page.status, 200);
  assert.ok(page.data.includes(app.token));
  assert.ok(!page.data.includes('__SUTDOL_TOKEN__'));
  assert.equal((await api('GET', '/api/state', undefined, { 'x-sutdol-token': '' })).status, 403);
  assert.equal((await api('GET', '/api/state', undefined, { 'x-sutdol-token': 'x'.repeat(48) })).status, 403);
  assert.equal((await api('POST', '/api/problems', {}, { 'x-sutdol-token': 'nope' })).status, 403);
  // DNS rebinding: right token would not be known, but even the page itself must not be served to a foreign Host.
  assert.equal((await rawGet('/', { host: 'evil.example:' + app.port })).status, 403);
  assert.equal((await rawGet('/api/state', { host: 'evil.example', 'x-sutdol-token': app.token })).status, 403);
});

test('static files cannot escape their directory', async () => {
  for (const p of ['/..%2fpackage.json', '/%2e%2e/package.json', '/vs/..%2f..%2f..%2f..%2fpackage.json', '/vs/%2e%2e/%2e%2e/package.json']) {
    const r = await rawGet(p);
    assert.ok(r.status === 403 || r.status === 404, `${p} -> ${r.status}`);
    assert.ok(!r.data.includes('"monaco-editor"'), p);
  }
  assert.equal((await rawGet('/vs/loader.js')).status, 200);
});

test('state reports CLIs, toolchains and difficulties', async () => {
  const s = (await api('GET', '/api/state')).body;
  assert.equal(s.providers.claude.available, true);
  assert.equal(s.providers.claude.loggedIn, true);
  assert.equal(s.providers.agy.available, true);
  assert.equal(s.providers.agy.loggedIn, true);
  assert.match(s.providers.agy.version, /fake agy/);
  assert.match(s.providers.codex.version, /fake/);
  assert.equal(s.languages.python.available, true);
  assert.equal(s.languages.rust.available, true);
  assert.equal(s.difficulties.beginner, '입문');
});

test('a rejected problem is sent back to the AI with the reason, and the fixed one is accepted', async () => {
  await script(fx.pyBadReference, fx.pyGood);
  const j = await job(await newProblem({ topic: '덧셈' }));
  assert.equal(j.status, 'done', j.error);
  const c = await calls();
  assert.equal(c.length, 2);
  assert.match(c[0].prompt, /Topic: 덧셈/);
  assert.match(c[1].prompt, /reference_solution does not pass the tests/);
  // The prompt travels on stdin; argv holds only fixed flags, with tools off, in an empty directory.
  assert.deepEqual(c[0].argv, ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config']);
  assert.notEqual(c[0].cwd, process.cwd());
  assert.match(c[0].cwd, /sutdol-ai-/);
});

test('the browser never receives the reference solution or the hidden tests', async () => {
  await script(fx.pyGood);
  const j = await job(await newProblem());
  const viaJob = JSON.stringify(j);
  const viaGet = JSON.stringify((await api('GET', `/api/problems/${j.result.id}`)).body);
  const viaState = JSON.stringify((await api('GET', '/api/state')).body);
  for (const text of [viaJob, viaGet, viaState]) {
    assert.ok(!text.includes(fx.HIDDEN_MARK), 'hidden test source leaked');
    assert.ok(!text.includes(fx.REF_MARK), 'reference solution leaked');
  }
  assert.equal(j.result.hints.length, 0);
  assert.equal(j.result.hintCount, 3);
  assert.equal(j.result.code, j.result.starter_code);
  // Failing a hidden test shows its name and assertion, still not the test source or the reference.
  const sub = (await api('POST', `/api/problems/${j.result.id}/submit`, { code: 'def add(a, b):\n    return abs(a) + abs(b)\n' })).body;
  assert.equal(sub.ok, false);
  assert.ok(!JSON.stringify(sub).includes(fx.REF_MARK));
});

test('tests that check nothing, a starter that does not load, and missing fields are all rejected', async () => {
  await script(fx.pyVacuous);
  const vac = await job(await newProblem());
  assert.equal(vac.status, 'error');
  assert.match(vac.error, /검증을 3번 통과하지 못했습니다/);
  const c = await calls();
  assert.equal(c.length, 3);
  assert.match(c[2].prompt, /starter_code already passes every test/);

  await script(fx.pyStarterBroken, fx.pyMissingField, fx.pyGood);
  const j = await job(await newProblem());
  assert.equal(j.status, 'done', j.error);
  const c2 = await calls();
  assert.match(c2[1].prompt, /starter_code does not load\/compile/);
  assert.match(c2[2].prompt, /field "hints" must be a non-empty array/);
});

test('a reply wrapped in prose and a code fence still parses; plain garbage is retried', async () => {
  await script('I cannot do JSON today, sorry.', fx.pyGoodFenced);
  const j = await job(await newProblem());
  assert.equal(j.status, 'done', j.error);
  assert.match((await calls())[1].prompt, /not valid JSON/);
});

test('a CLI that is not logged in surfaces its own message', async () => {
  await script('__FAIL__');
  const j = await job(await newProblem());
  assert.equal(j.status, 'error');
  assert.match(j.error, /Not logged in/);
});

test('a reply that is not text is shown as it came, not as [object Object]', async () => {
  await script({ unexpected: 'shape' });
  const j = await job(await newProblem());
  assert.equal(j.status, 'error');
  assert.match(j.error, /unexpected.*shape/);
  assert.doesNotMatch(j.error, /object Object/);
});

test('full session: run, wrong submit, right submit, review, hints, ask, solution, reset, delete', async () => {
  await script(fx.pyGood);
  const p = (await job(await newProblem())).result;
  const base = `/api/problems/${p.id}`;

  const run = (await api('POST', `${base}/run`, { code: p.starter_code })).body;
  assert.equal(run.ok, false);
  assert.deepEqual(run.tests.map((t) => t.group), ['public'], 'run uses only the public tests');

  // Passes the public example but not the hidden cases: run is green, submit is not.
  const sneaky = 'def add(a, b):\n    return 3 if (a, b) == (1, 2) else 0\n';
  assert.equal((await api('POST', `${base}/run`, { code: sneaky })).body.ok, true);
  const wrong = (await api('POST', `${base}/submit`, { code: sneaky })).body;
  assert.equal(wrong.ok, false);
  assert.equal(wrong.passed, 1);
  assert.equal(wrong.total, 3);
  assert.equal((await api('GET', base)).body.solved, false);

  const right = (await api('POST', `${base}/submit`, { code: 'def add(a, b):\n    return a + b\n' })).body;
  assert.equal(right.ok, true);
  assert.equal(right.passed, 3);

  await script('## 총평\n정확합니다.');
  const rev = await job(await api('POST', `${base}/review`, { provider: 'codex', attemptId: right.id }));
  assert.equal(rev.status, 'done', rev.error);
  assert.match(rev.result.review, /정확합니다/);
  const rc = (await calls())[0];
  assert.equal(rc.cli, 'codex');
  assert.deepEqual(rc.argv, ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--color', 'never', '-o', 'last-message.txt', '-']);
  assert.match(rc.prompt, /3\/3 passed/);
  assert.match(rc.prompt, /return a \+ b/);

  assert.equal((await api('POST', `${base}/review`, { provider: 'claude', attemptId: 'nope' })).status, 404);

  assert.deepEqual((await api('POST', `${base}/hint`)).body.hints.length, 1);
  await api('POST', `${base}/hint`); await api('POST', `${base}/hint`);
  assert.equal((await api('POST', `${base}/hint`)).body.hints.length, 3, 'hints stop at the last one');

  await script('슬라이스를 떠올려 보세요.');
  const asked = await job(await api('POST', `${base}/ask`, { provider: 'claude', model: 'sonnet', code: 'x = 1', question: '어떻게 시작하죠?' }));
  assert.equal(asked.result.answer, '슬라이스를 떠올려 보세요.');
  const ac = (await calls())[0];
  assert.deepEqual(ac.argv.slice(-2), ['--model', 'sonnet']);
  assert.match(ac.prompt, /어떻게 시작하죠\?/);

  // a question about a part the learner selected: that part and the earlier turn go to the tutor
  await script('`as`는 형변환입니다.');
  const sel = await job(await api('POST', `${base}/ask`, { provider: 'claude', code: 'x = 1', question: '', selection: { text: 'a + b', source: 'description' } }));
  assert.equal(sel.status, 'done', sel.error);
  assert.equal(sel.result.question, '선택한 부분이 무슨 뜻인지 설명해 주세요.', 'an empty question about a selection gets a default');
  assert.deepEqual(sel.result.selection, { text: 'a + b', source: 'description' });
  const sc = (await calls())[0].prompt;
  assert.match(sc, /selected, in the problem description\n```\na \+ b\n```/);
  assert.match(sc, /Earlier in this conversation\nLearner: 어떻게 시작하죠\?\nTutor: 슬라이스를 떠올려 보세요\./);
  assert.equal((await api('POST', `${base}/ask`, { provider: 'claude', code: 'x', question: '?', selection: { text: 'x', source: 'somewhere' } })).status, 400);
  assert.equal((await api('POST', `${base}/ask`, { provider: 'claude', code: 'x', question: '?', selection: { text: '   ', source: 'solution' } })).status, 400);
  assert.equal((await api('POST', `${base}/ask`, { provider: 'claude', code: 'x', question: '' })).status, 400, 'no question and no selection');
  await script('ok');
  const long = await job(await api('POST', `${base}/ask`, { provider: 'claude', code: 'x', question: '?', selection: { text: 'y'.repeat(5000), source: 'solution' } }));
  assert.equal(long.result.selection.text.length, 2000, 'a huge selection is cut');

  const view = (await api('GET', base)).body;
  assert.equal(view.chat.length, 3);
  assert.equal(view.solved, true);
  assert.equal(view.attempts.length, 2);
  assert.match(view.attempts[1].review, /정확합니다/);
  assert.equal(view.solution, undefined);
  assert.match((await api('POST', `${base}/solution`)).body.solution, new RegExp(fx.REF_MARK));
  assert.match((await api('GET', base)).body.solution, new RegExp(fx.REF_MARK));

  await api('PUT', `${base}/code`, { code: 'draft' });
  assert.equal((await api('GET', base)).body.code, 'draft');
  assert.equal((await api('POST', `${base}/reset`)).body.code, p.starter_code);

  const listed = (await api('GET', '/api/state')).body.problems.find((x) => x.id === p.id);
  assert.equal(listed.solved, true);
  assert.equal(listed.best, 1);
  assert.equal((await api('DELETE', base)).status, 200);
  assert.equal((await api('GET', base)).status, 404);
});

test('a model name with shell characters is refused before any CLI starts', async () => {
  await script(fx.pyGood);
  const j = await job(await newProblem({ model: 'x; rm -rf /' }));
  assert.equal(j.status, 'error');
  assert.match(j.error, /모델 이름/);
  await assert.rejects(calls(), /ENOENT/);
});

test('rust: generated through codex, graded, and a starter that does not compile is rejected', async () => {
  await script(fx.rustStarterNoCompile, fx.rustGood);
  const j = await job(await newProblem({ provider: 'codex', language: 'rust', difficulty: 'easy' }));
  assert.equal(j.status, 'done', j.error);
  assert.match((await calls())[1].prompt, /starter_code does not load\/compile/);
  assert.equal(j.result.file, 'solution.rs');
  const base = `/api/problems/${j.result.id}`;
  const bad = (await api('POST', `${base}/submit`, { code: 'pub fn largest(xs: &[i32]) -> Option<i32> { xs.first().copied() }\n' })).body;
  assert.equal(bad.ok, false);
  const good = (await api('POST', `${base}/submit`, { code: 'pub fn largest(xs: &[i32]) -> Option<i32> { xs.iter().copied().max() }\n' })).body;
  assert.equal(good.ok, true);
  assert.equal(good.total, 3);
});

test('bad requests get clear refusals', async () => {
  assert.equal((await newProblem({ language: 'cobol' })).status, 400);
  assert.equal((await newProblem({ difficulty: 'impossible' })).status, 400);
  assert.equal((await newProblem({ provider: 'gemini' })).status, 400);
  assert.equal((await api('GET', '/api/problems/doesnotexist1')).status, 404);
  assert.equal((await api('POST', '/api/problems/doesnotexist1/run', { code: '' })).status, 404);
  assert.equal((await api('GET', '/api/nope')).status, 404);
});
