import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CATEGORIES, FEATURED, featuredAt, homeView, categoryOfStep } from '../server/home.mjs';
import { STEPS, TRACKS } from '../server/curriculum.mjs';
import { isKind } from '../server/problems.mjs';

test('every curriculum step is shown in exactly one category', () => {
  for (const [key, step] of Object.entries(STEPS)) {
    assert.equal(CATEGORIES.filter((c) => c.kinds.includes(step.kind)).length, 1, key);
    assert.ok(categoryOfStep(key));
  }
  for (const c of CATEGORIES) {
    assert.ok(isKind(c.newKind), c.id);
    for (const [language, units] of Object.entries(TRACKS)) {
      assert.ok(units.some((u) => u.steps.some((s) => c.kinds.includes(STEPS[s].kind))), `${c.id} has something to show in ${language}`);
    }
  }
  assert.equal(new Set(CATEGORIES.map((c) => c.id)).size, CATEGORIES.length);
});

test('every featured item has a button that leads somewhere real', () => {
  assert.ok(FEATURED.length > 0);
  for (const f of FEATURED) {
    for (const field of ['id', 'tag', 'title', 'text', 'button']) assert.ok(typeof f[field] === 'string' && f[field], `${f.id}.${field}`);
    const a = f.action;
    if (a.type === 'new') assert.ok(isKind(a.kind), f.id);
    else if (a.type === 'category' || a.type === 'next') assert.ok(CATEGORIES.some((c) => c.id === a.id), f.id);
    else assert.fail(`${f.id}: unknown action ${a.type}`);
  }
  assert.equal(new Set(FEATURED.map((f) => f.id)).size, FEATURED.length);
});

test('an event is featured only between its dates, both days included', () => {
  const items = [{ id: 'always' }, { id: 'event', from: '2027-01-10', until: '2027-01-12' }, { id: 'ended', until: '2026-01-01' }, { id: 'later', from: '2030-01-01' }];
  const ids = (iso) => featuredAt(new Date(iso), items).map((f) => f.id);
  assert.deepEqual(ids('2027-01-09T23:59:00'), ['always']);
  assert.deepEqual(ids('2027-01-10T00:00:00'), ['always', 'event']);
  assert.deepEqual(ids('2027-01-12T23:59:00'), ['always', 'event']);
  assert.deepEqual(ids('2027-01-13T00:00:00'), ['always']);
  assert.deepEqual(homeView().categories.map((c) => c.title), ['언어 학습', '버그 수정', 'AI 코딩 검토']);
});
