// The problems made ahead for the curriculum: served without the AI, never leaking their answers,
// and every file shipped in bank/ fits the step it is named after.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as fx from './fixtures/problems.mjs';
import { setup } from './helpers.mjs';
import { createBank, allSteps, unfit } from '../server/bank.mjs';

const { app, api, job, script, calls, close, bankDir } = await setup();
after(close);

const made = (extra = {}) => ({ kind: 'implement', ...JSON.parse(fx.pyGood), title: '미리 만든 문제', ...extra });
// Written before the first request: the server reads its bank once.
await mkdir(join(bankDir, 'python'), { recursive: true });
await writeFile(join(bankDir, 'python', 'py-01-0.json'), JSON.stringify(made()));
await writeFile(join(bankDir, 'python', 'py-01-1.json'), '{ not json');
await writeFile(join(bankDir, 'python', 'py-01-2.json'), JSON.stringify(made())); // step 2 is a bug-fixing step
await writeFile(join(bankDir, 'python', 'py-02-0.json'), JSON.stringify(made({ hidden_tests: '' })));

const step = (body) => api('POST', '/api/problems', { language: 'python', unit: 'py-01', ...body });

test('the state says which steps have a problem ready; broken or ill-fitting files do not count', async () => {
  const { python } = (await api('GET', '/api/state')).body.curriculum;
  assert.deepEqual(python[0].steps.map((s) => s.ready), [true, false, false]);
  assert.equal(python[1].steps[0].ready, false, 'a file with a missing field is not offered');
});

test('a ready step opens without the AI, once, and keeps its answers on the server', async () => {
  await script('__FAIL__'); // any call to the AI would fail the job
  const first = await job(await step({ step: 0 })); // no provider named: none is needed
  assert.equal(first.status, 'done', first.error);
  assert.equal(first.result.title, '미리 만든 문제');
  assert.equal(first.result.provider, 'bank');
  assert.equal(first.result.unit, 'py-01');
  assert.equal(first.result.step, 0);
  assert.equal(first.result.code, JSON.parse(fx.pyGood).starter_code);
  const wire = JSON.stringify(first.result);
  assert.ok(!wire.includes(fx.HIDDEN_MARK) && !wire.includes(fx.REF_MARK), 'no hidden test or reference in what the browser gets');
  await assert.rejects(calls(), /ENOENT/, 'the AI was not called');

  const again = await job(await step({ step: 0 }));
  assert.equal(again.result.id, first.result.id, 'asking again opens the same problem instead of a copy');

  // it grades like any other problem
  const base = `/api/problems/${first.result.id}`;
  const right = (await api('POST', `${base}/submit`, { code: 'def add(a, b):\n    return a + b\n' })).body;
  assert.equal(right.ok, true);
});

test('"one more" asks the AI even when a problem is ready, and a step without one goes to the AI', async () => {
  await script(fx.pyGood);
  const more = await job(await step({ step: 0, fresh: true, provider: 'claude' }));
  assert.equal(more.status, 'done', more.error);
  assert.equal(more.result.title, '두 수의 합');
  assert.equal(more.result.provider, 'claude');
  assert.equal((await calls()).length, 1);

  assert.equal((await step({ step: 1 })).status, 400, 'no ready problem and no AI named');
  await script(fx.pyGood);
  const viaAi = await job(await step({ step: 1, provider: 'claude' }));
  assert.equal(viaAi.status, 'done', viaAi.error);
  assert.match((await calls())[0].prompt, /Curriculum unit/);
});

test('the bank directory is not served to the browser', async () => {
  const res = await fetch(`${app.url}/bank/python/py-01-0.json`);
  assert.equal(res.status, 404);
});

test('a curriculum problem is told to show the syntax it needs, and the first step to stay simple', async () => {
  await script(fx.pyGood);
  await job(await api('POST', '/api/problems', { language: 'python', unit: 'py-03', step: 0, provider: 'claude' }));
  const first = (await calls())[0].prompt;
  assert.match(first, /필요한 문법/);
  assert.match(first, /FIRST problem in this unit/);
  await script(fx.pyGood);
  await job(await api('POST', '/api/problems', { language: 'python', unit: 'py-03', step: 1, provider: 'claude' }));
  const second = (await calls())[0].prompt;
  assert.match(second, /필요한 문법/);
  assert.doesNotMatch(second, /FIRST problem in this unit/);
  await script(fx.pyGood);
  await job(await api('POST', '/api/problems', { language: 'python', difficulty: 'beginner', provider: 'claude' }));
  assert.doesNotMatch((await calls())[0].prompt, /필요한 문법/, 'only curriculum problems carry the syntax section');
});

// ---- the bank that ships with the app
const shipped = createBank();
const read = async (s) => { try { return JSON.parse(await readFile(shipped.file(s), 'utf8')); } catch { return null; } };

test('every curriculum step has a shipped problem that fits it', async () => {
  const missing = [];
  for (const s of allSteps()) {
    const p = await read(s);
    const name = `${s.language}/${s.unit.id}-${s.index}`;
    if (!p) { missing.push(name); continue; }
    assert.equal(unfit(s, p), null, name);
    assert.ok(!('generationTries' in p) && !('provider' in p) && !('model' in p), `${name}: no trace of how it was made`);
  }
  assert.deepEqual(missing, [], 'steps without a problem (run `npm run bank`)');
  assert.deepEqual(await shipped.strays(), [], 'files that match no step');
});

test('shipped problems of one language do not repeat a title', async () => {
  for (const language of ['python', 'rust']) {
    const titles = [];
    for (const s of allSteps().filter((x) => x.language === language)) { const p = await read(s); if (p) titles.push(p.title); }
    assert.deepEqual(titles.filter((t, i) => titles.indexOf(t) !== i), [], language);
  }
});

test('shipped implement and fix problems of the curriculum show the syntax they need', async () => {
  const without = [];
  for (const s of allSteps()) {
    const p = await read(s);
    if (p && p.kind !== 'audit' && !p.description.includes('필요한 문법')) without.push(`${s.language}/${s.unit.id}-${s.index}`);
  }
  assert.deepEqual(without, []);
});
