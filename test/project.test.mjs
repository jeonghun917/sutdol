// Projects: one file built in stages. Each stage is graded against every stage so far,
// and nothing of a later stage (its text, tests or reference) reaches the browser early.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fx from './fixtures/problems.mjs';
import { setup } from './helpers.mjs';

const { api, job, script, calls, close } = await setup();
after(close);

const newProject = (extra = {}) => api('POST', '/api/problems', { provider: 'claude', kind: 'project', size: 'short', language: 'python', difficulty: 'easy', ...extra });
const { invFile } = fx;

test('a project whose stages do not hold together is rejected with the stage and the reason', async () => {
  for (const [bad, reason] of [
    [fx.projRegression, /stage 2: its reference_solution does not pass the tests of stages 1\.\.2/],
    [fx.projEmptyStage, /stage 3: the reference_solution of stage 2 already passes every test of this stage/],
    [fx.projStarterIncomplete, /starter_code does not load\/compile with the tests of all stages/],
    [fx.projTwoStages, /"stages" must be an array of exactly 3 objects/],
  ]) {
    await script(bad, fx.projGood);
    const j = await job(await newProject());
    assert.equal(j.status, 'done', j.error);
    assert.match((await calls())[1].prompt, reason);
  }
  assert.match((await calls())[0].prompt, /built in 3 stages/);
  await script(fx.projGood);
  await job(await newProject({ size: 'normal' }));
  assert.match((await calls())[0].prompt, /built in 5 stages/);
});

test('full project: stage by stage, regressions caught, later stages kept back', async () => {
  await script(fx.projGood);
  const made = await job(await newProject());
  assert.equal(made.status, 'done', made.error);
  let v = made.result;
  const base = `/api/problems/${v.id}`;
  const view = async () => (await api('GET', base)).body;
  const submit = async (code) => (await api('POST', `${base}/submit`, { code })).body;

  assert.equal(v.kind, 'project');
  assert.equal(v.stage, 0);
  assert.deepEqual(v.stages.map((s) => Object.keys(s).join()), ['title,description', 'title', 'title']);
  assert.equal(v.code, invFile([]));
  assert.match(v.public_tests, /class P1/);
  for (const secret of [fx.HIDDEN_MARK, fx.REF_MARK, fx.LATER_MARK, 'class P2', 'class H1']) assert.ok(!JSON.stringify(v).includes(secret), secret);
  const listed = (await api('GET', '/api/state')).body.problems.find((p) => p.id === v.id);
  assert.deepEqual([listed.kind, listed.stage, listed.stageCount], ['project', 0, 3]);

  // stage 1: run shows this stage's public test only; a wrong answer stays on the stage
  const run = (await api('POST', `${base}/run`, { code: invFile(['add']) })).body;
  assert.deepEqual(run.tests.map((t) => t.group), ['s1_public']);
  const wrong = await submit(invFile([]));
  assert.equal(wrong.ok, false);
  assert.equal((await view()).stage, 0);

  // hints and the answer belong to the stage
  assert.equal((await api('POST', `${base}/hint`)).body.hints[0], '`dict(stock)`으로 복사하세요.');
  assert.match((await api('POST', `${base}/solution`)).body.solution, /out\.get\(name, 0\)/);

  const one = await submit(invFile(['add']));
  assert.deepEqual([one.ok, one.advanced, one.stage, one.total], [true, true, 0, 3]);
  v = await view();
  assert.deepEqual([v.stage, v.solved, v.hints.length, v.solution, v.solutionViewed], [1, false, 0, undefined, false], 'a new stage starts without hints or answer');
  assert.match(v.public_tests, /class P2/);
  assert.equal(v.stages[1].description.includes('ValueError'), true);
  assert.ok(!JSON.stringify(v).includes(fx.LATER_MARK));

  // stage 2: code that does this stage but breaks stage 1 does not pass
  const broke = await submit(invFile(['add', 'remove'], { add: '    return dict(stock)\n', remove: '    if stock.get(name, 0) < qty:\n        raise ValueError(name)\n    out = dict(stock)\n    out[name] -= qty\n    return out\n' }));
  assert.equal(broke.ok, false);
  assert.ok(broke.tests.some((t) => t.group.startsWith('s1_') && t.status !== 'pass'), 'the failure is in an earlier stage');
  assert.ok(broke.tests.filter((t) => t.group.startsWith('s2_')).every((t) => t.status === 'pass'));
  assert.equal((await view()).stage, 1);

  // the tutor is told which stage this is and gets that stage's reference
  await script('리뷰');
  const rj = await job(await api('POST', `${base}/review`, { provider: 'claude', attemptId: broke.id }));
  assert.equal(rj.status, 'done', rj.error);
  const rp = (await calls())[0].prompt;
  assert.match(rp, /stage 2 of 3: 출고/);
  assert.match(rp, /return add\(stock, name, -qty\)/);
  assert.doesNotMatch(rp, /sum\(stock\.values\(\)\)/, 'not the reference of a later stage');

  // reset goes back to what the learner had when the stage opened, not to the empty starter
  await api('PUT', `${base}/code`, { code: 'garbage' });
  assert.equal((await api('POST', `${base}/reset`)).body.code, invFile(['add']));

  const two = await submit(invFile(['add', 'remove']));
  assert.deepEqual([two.ok, two.advanced, two.total], [true, true, 6]);
  const three = await submit(invFile(['add', 'remove', 'total']));
  assert.deepEqual([three.ok, three.advanced, three.total], [true, undefined, 9]);
  v = await view();
  assert.deepEqual([v.stage, v.solved], [2, true]);
  assert.equal(v.solution, undefined, 'the last reference still only on request');
});
