import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, cp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../server/index.mjs';
import { allSteps, createBank } from '../server/bank.mjs';
import { profile } from '../server/tagging/embedding.mjs';
import { encoder } from '../server/tagging/embedding.mjs';
import { database, parse, chunks } from '../server/tagging/base.mjs';
import { setup as fakeCLI } from './helpers.mjs';
import { pyGood, REF_MARK, HIDDEN_MARK } from './fixtures/problems.mjs';
const examples = JSON.parse(await readFile(new URL('./fixtures/tagging-examples.json', import.meta.url)));
const input = examples.previewRequest;

async function setup(t, invoke = () => assert.fail('unexpected AI')) {
  const dataDir = await mkdtemp(join(tmpdir(), 'sutdol-tag-'));
  const launch = () => startServer({ port: 0, dataDir, taggingOptions: { invoke } });
  let app = await launch();
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  async function api(path, body, method = body ? 'POST' : 'GET', expected = 200) {
    const res = await fetch(app.url + '/api/tagging/' + path, {
      method,
      headers: { 'x-sutdol-token': app.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, expected, path + ': ' + JSON.stringify(result));
    return result;
  }
  async function poll(path) {
    for (let i = 0; i < 400; i++) {
      const v = await api(path);
      if (!['running', 'queued', 'pausing'].includes(v.status)) return v;
      await delay(40);
    }
    assert.fail('timeout ' + path);
  }
  return {
    app,
    dataDir,
    api,
    poll,
    restart: async () => {
      await app.close();
      app = await launch();
    },
  };
}
function problem(id, description) {
  return {
    ...JSON.parse(pyGood),
    id,
    title: id,
    description,
    language: 'python',
    kind: 'implement',
    concepts: ['반복'],
    createdAt: new Date().toISOString(),
    code: 'USER_PRIVATE',
    chat: ['CHAT_SECRET'],
    attempts: [],
  };
}
test('unified search keeps literal code offsets and invalidates pages only within scope', async (t) => {
  let calls = 0;
  const { api, app, restart } = await setup(t, () => { calls++; });
  await app.store.create(problem('prob01', 'HashMap::entry를 사용하세요.'));
  for (const title of ['첫 번째', '두 번째']) {
    const { document } = await api('documents', { ...input, title, text: title + ' 😀 HashMap::entry' });
    assert.equal(document.autoNew, false);
  }
  await restart();
  const docs = (await api('documents')).documents;
  const body = { query: 'hashmap::ENTRY', documentIds: docs.map((d) => d.id), limit: 1 };
  const first = await api('search', body);
  assert.equal(first.total, 2);
  const hit = first.results[0];
  const [mark] = hit.highlights;
  assert.equal(hit.excerpt.slice(mark.start, mark.end), 'HashMap::entry');
  assert.equal((await api('search', { problemId: 'prob01' })).total, 2);
  assert.equal((await api('search', { query: 'USER_PRIVATE' })).total, 0);
  await api('documents', { ...input, title: '다른 글', text: 'HashMap::entry' });
  const next = { ...body, cursor: first.nextCursor };
  assert.equal((await api('search', next)).results.length, 1);
  const d = docs[0];
  await api('documents/' + d.id + '/options', { revision: d.revision, title: '변경', autoNew: false }, 'PUT');
  assert.equal((await api('search', next, 'POST', 409)).code, 'CURSOR_STALE');
  assert.equal((await api('runs')).runs.length, 0);
  assert.equal(calls, 0);
});

test('turning off future classification during a backfill survives publication and restart', async (t) => {
  const { api, app, poll, restart } = await setup(t, async (_, prompt) => {
    const args = JSON.parse(prompt.split('\n').at(-1));
    if (args.id) return JSON.stringify({ ...examples.extractReply, chunkId: args.id });
    return JSON.stringify({ items: args.problems.map((p) => ({ problemId: p.id, matches: [] })) });
  });
  await app.store.saveSettings({ provider: 'agy', models: { agy: '' } });
  await app.store.create(problem('prob01', '이미 방문한 사람은 제외하세요.'));
  const { document: d } = await api('documents', input);
  const { runId } = await api('runs', {
    requestId: 'backfill', documents: [{ id: d.id, revision: d.revision }],
    scope: 'all', autoNew: true, maxCalls: 1,
  });
  const path = 'runs/' + runId;
  assert.equal((await poll(path)).errorCode, 'BUDGET_LIMIT');
  await api('documents/' + d.id + '/options', { revision: d.revision, title: d.title, autoNew: false }, 'PUT');
  await api(path + '/resume', { additionalCalls: 1 });
  assert.equal((await poll(path)).status, 'done');
  await restart();
  assert.equal((await api('documents')).documents[0].autoNew, false);
});

test('an in-flight automatic response cannot reactivate a document after opt-out', async (t) => {
  const { api, app, poll } = await setup(t, async (_, prompt) => {
    const args = JSON.parse(prompt.split('\n').at(-1));
    if (args.id) return JSON.stringify({ ...examples.extractReply, chunkId: args.id });
    const [doc] = (await api('documents')).documents;
    await api('documents/' + doc.id + '/options', {
      revision: doc.revision, title: doc.title, autoNew: false,
    }, 'PUT');
    return JSON.stringify({ items: args.problems.map((p) => ({ problemId: p.id, matches: [] })) });
  });
  await app.store.saveSettings({ provider: 'agy', models: { agy: '' } });
  const { document: d } = await api('documents', input);
  const { runId } = await api('runs', {
    requestId: 'initial', documents: [{ id: d.id, revision: d.revision }],
    scope: 'extract_only', autoNew: true,
  });
  assert.equal((await poll('runs/' + runId)).status, 'done');
  await app.store.create(problem('prob01', '방문자를 기록하세요.'));
  await database(app.store).update((c) => {
    c.pending = [{ id: 'prob01', doc: d.id, after: 0 }];
  });
  let auto;
  for (let i = 0; i < 120 && !auto; i++) {
    await delay(50);
    auto = (await api('runs')).runs.find((r) => r.automatic);
  }
  assert.ok(auto);
  assert.equal((await poll('runs/' + auto.id)).status, 'cancelled');
  assert.equal((await api('documents')).documents[0].autoNew, false);
  assert.equal((await api('problems/query', {})).items[0].state, 'unprocessed');
});

test('local import, code syntax, exact source positions, rename, replacement, deletion', async (t) => {
  const { api, restart } = await setup(t);
  const md = {
    ...input,
    text: '\uFEFF---\r\nsecret: hidden\r\n---\r\n# 첫 장\r\n😀 HashMap::entry\r\n~~~\n# code\n~~~\n## 다음 장\n정리',
  };
  const prev = await api('preview', md);
  assert.equal(prev.sections.length, 2);
  assert.equal((await api('documents')).documents.length, 0);
  const d = (await api('documents', md)).document;
  assert.equal((await api('documents', { ...md, title: 'duplicate' })).created, false);
  await restart();
  const hit = await api('search', { query: 'HashMap::entry' });
  assert.equal(hit.fallbackCode, 'MODEL_ABSENT');
  assert.equal(hit.results.length, 1);
  const h = hit.results[0],
    section = await api('documents/' + d.id + '/versions/' + h.versionId + '/sections/' + h.sectionId);
  assert.equal(section.text.slice(h.excerptStart - section.start, h.excerptEnd - section.start), h.excerpt);
  assert.equal((await api('search', { query: 'hidden' })).total, 0);
  assert.equal((await api('search', { query: 'entry', documentIds: [] })).total, 0);
  await api('documents', { ...md, text: 'x'.repeat(200001) }, 'POST', 413);
  await api('documents', { ...md, format: 'pdf' }, 'POST', 400);
  await api('documents/' + d.id + '/options', { revision: 1, title: '이름 변경', autoNew: false }, 'PUT');
  await api('documents/' + d.id + '/content', { ...input, revision: 2 }, 'PUT');
  assert.equal((await api('search', { query: 'entry' })).total, 0);
  await api('documents/' + d.id, { revision: 2 }, 'DELETE', 409);
  await api('documents/' + d.id, { revision: 3 }, 'DELETE');
  assert.equal((await api('search', { query: '집합' })).total, 0);
});
test('new bank problem queues classification once and revert restores previous results', async (t) => {
  let calls = 0;
  const { api, poll, app } = await setup(t, async (_, prompt) => {
    calls++;
    const a = JSON.parse(prompt.split('\n').at(-1));
    if (a.id) return JSON.stringify({ ...examples.extractReply, chunkId: a.id });
    return JSON.stringify({ items: a.problems.map((p) => ({ problemId: p.id, matches: [] })) });
  });
  await app.store.saveSettings({ provider: 'agy', models: { agy: '' } });
  const { document } = await api('documents', input);
  const { runId } = await api('runs', {
    requestId: 'preload',
    documents: [{ id: document.id, revision: 1 }],
    scope: 'extract_only',
    autoNew: true,
  });
  assert.equal((await poll('runs/' + runId)).status, 'done');
  for (let k = 0; k < 2; k++) {
    const res = await fetch(app.url + '/api/problems', {
      method: 'POST',
      headers: { 'x-sutdol-token': app.token },
      body: JSON.stringify({ language: 'python', unit: 'py-01', step: 0 }),
    });
    assert.equal(res.status, 200);
    const { jobId } = await res.json();
    for (let i = 0; i < 100; i++) {
      const job = await (
        await fetch(app.url + '/api/jobs/' + jobId, { headers: { 'x-sutdol-token': app.token } })
      ).json();
      if (job.status === 'done') break;
      await delay(30);
    }
  }
  await database(app.store).update((c) => {
    assert.equal(c.pending.length, 1);
    c.pending[0].after = 0;
  });
  let auto;
  for (let i = 0; i < 120 && !auto; i++) {
    await delay(50);
    auto = (await api('runs')).runs.find((r) => r.automatic);
  }
  assert.equal((await poll('runs/' + auto.id)).problems.noMatch, 1);
  assert.equal(calls, 2);
  await api('runs/' + auto.id + '/revert', { requestId: 'rollback' });
  assert.equal((await api('problems/query', {})).items[0].state, 'unprocessed');
});

test('backfill the entire installed bank in an isolated store with bounded classification batches', async (t) => {
  const seen = new Set();
  const { api, app, poll } = await setup(t, async (_, prompt) => {
    const args = JSON.parse(prompt.split('\n').at(-1));
    if (args.id) return JSON.stringify({ ...examples.extractReply, chunkId: args.id });
    assert.ok(prompt.length <= 24000 && args.problems.length <= 8);
    const source = args.candidates[0];
    return JSON.stringify({
      items: args.problems.map((p) => {
        assert.ok(!seen.has(p.id));
        seen.add(p.id);
        const quote = p.description.match(/중복/)?.[0];
        const matches = quote ? [{
          ...examples.classifyReply.items[0].matches[0],
          sourceId: source.id, conceptId: source.conceptId, problemExcerpt: quote,
        }] : [];
        return { problemId: p.id, matches };
      }),
    });
  });
  const bank = createBank();
  const steps = allSteps();
  for (const step of steps) {
    const p = await bank.get(step.language, step.unit.id, step.index);
    await app.store.create({ ...p, id: app.store.newId(), language: step.language, createdAt: new Date().toISOString() });
  }
  const { document } = await api('documents', input);
  const { runId } = await api('runs', {
    provider: 'agy', scope: 'all', documents: [{id:document.id,revision:1}], requestId:'whole-bank'
  });
  const r = await poll('runs/' + runId);
  t.diagnostic(JSON.stringify({counts:r.problems, calls:r.calls}));
  assert.equal(r.status, 'done');
  assert.equal(seen.size, steps.length);
  assert.equal(r.problems.processed, steps.length);
  assert.ok(r.problems.linked > 0 && r.problems.noMatch > 0);
});

test('chunks never cut a surrogate pair', () => {
  const v = parse({ ...input, text: 'a'.repeat(799) + '😀'.repeat(600) });
  assert.ok(
    chunks(v).every((p) => !/[\uDC00-\uDFFF]/.test(v.text[p.start]) && !/[\uDC00-\uDFFF]/.test(v.text[p.end])),
  );
});
test('real CLI adapter, no model switching on exhausted quota, invalid quotes never published', async (t) => {
  const h = await fakeCLI();
  t.after(h.close);
  const send = async (path, b) => {
    const r = await h.api(b ? 'POST' : 'GET', '/api/tagging/' + path, b);
    assert.equal(r.status, 200);
    return r.body;
  };
  const settings = { provider: 'agy', models: { agy: 'example-model' } };
  await h.app.store.saveSettings(settings);
  const d = (await send('documents', input)).document;
  const request = { requestId: 'try01', scope: 'all', documents: [{ id: d.id, revision: 1 }] };
  await h.script('__FAIL__');
  const { runId } = await send('runs', request);
  const wait = async () => {
    for (let n = 0; n < 200; n++) {
      const r = await send('runs/' + runId);
      if (!['running', 'queued'].includes(r.status)) return r;
      await delay(40);
    }
    assert.fail('timeout');
  };
  assert.equal((await wait()).errorCode, 'AUTH_REQUIRED');
  const calls = await h.calls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cli, 'agy');
  assert.ok(calls[0].argv.includes('example-model'));
  const chunkId = JSON.parse(calls[0].prompt.split('\n').at(-1)).id;
  await h.app.store.saveSettings({ ...settings, models: { agy: 'second' } });
  await send('runs/' + runId + '/resume', {});
  assert.equal((await wait()).errorCode, 'PROVIDER_CHANGED');
  assert.equal((await h.calls()).length, 1);
  await h.script(
    JSON.stringify({ chunkId, concepts: [{ ...examples.extractReply.concepts[0], quote: 'not in original' }] }),
  );
  await send('runs/' + runId + '/resume', { confirmProvider: true });
  assert.equal((await wait()).errorCode, 'INVALID_OUTPUT');
  assert.equal((await h.calls()).length, 2);
  assert.equal((await send('concepts/query', {})).total, 0);
});
test('backfill, limited budget, user override, evidence and local-only isolation', async (t) => {
  const prompts = [];
  const { api, app, poll, restart } = await setup(t, async (provider, prompt, { model }) => {
    prompts.push({ provider, prompt, model });
    const args = JSON.parse(prompt.split('\n').at(-1));
    if (args.id) return JSON.stringify({ ...examples.extractReply, chunkId: args.id });
    const s = args.candidates[0];
    const reply = structuredClone(examples.classifyReply);
    Object.assign(reply.items[0].matches[0], { conceptId: s.conceptId, sourceId: s.id });
    return JSON.stringify(reply);
  });
  await app.store.saveSettings({ provider: 'agy', models: { agy: 'chosen' } });
  await app.store.create(problem('prob01', '이미 방문한 사람은 제외하세요.'));
  await app.store.create(problem('prob02', '두 수를 더하세요.'));
  const before = await app.store.get('prob01');
  await api('documents', { ...input, text: 'LOCAL_ONLY_PRIVATE' });
  const d = (await api('documents', input)).document;
  const body = {
    requestId: 'run-1',
    documents: [{ id: d.id, revision: 1 }],
    scope: 'all',
    autoNew: true,
    maxCalls: 1,
  };
  const { runId } = await api('runs', body);
  assert.equal((await api('runs', body)).runId, runId);
  assert.equal((await poll('runs/' + runId)).errorCode, 'BUDGET_LIMIT');
  await api('runs/' + runId + '/resume', { additionalCalls: 1 });
  const run = await poll('runs/' + runId);
  assert.equal(run.status, 'done', JSON.stringify(run));
  assert.equal(run.problems.linked, 1);
  assert.equal(run.problems.noMatch, 1);
  for (const p of prompts) {
    assert.equal(p.provider, 'agy');
    assert.equal(p.model, 'chosen');
    for (const mark of ['LOCAL_ONLY_PRIVATE', 'USER_PRIVATE', 'CHAT_SECRET', REF_MARK, HIDDEN_MARK])
      assert.ok(!p.prompt.includes(mark));
  }
  assert.equal(prompts.length, 2);
  assert.deepEqual(await app.store.get('prob01'), before);
  await restart();
  const row = await api('problems/prob01');
  assert.equal(row.details[0].evidence[0].source.quote, examples.extractReply.concepts[0].quote);
  const conceptId = row.tags[0].conceptId;
  assert.equal((await api('problems/query', { conceptIds: [conceptId] })).total, 1);
  const path = 'problems/prob01/concepts/' + conceptId;
  await api(path, { action: 'exclude', revision: 0 }, 'PUT');
  assert.equal((await api('problems/prob01')).tags.length, 0);
  await api(path, { action: 'pin', role: 'core', revision: 0 }, 'PUT', 409);
  await api(path, { action: 'pin', role: 'core', revision: 1 }, 'PUT');
  const impact = await api('documents/' + d.id + '/impact');
  assert.equal(impact.retainedPins, 1);
  await api('documents/' + d.id, { revision: impact.revision }, 'DELETE');
  const pinned = await api('problems/prob01');
  assert.equal(pinned.tags[0].origin, 'pin');
  assert.deepEqual(pinned.details[0].evidence, []);
});
test(
  'real offline multilingual E5, Unicode and token overflow, removal',
  { skip: !process.env.SUTDOL_TEST_MODEL },
  async (t) => {
    const { api, app, dataDir, poll, restart } = await setup(t);
    const engine = encoder(process.env.SUTDOL_TEST_MODEL);
    try {
      const parts = await engine.embed('HashMap::entry '.repeat(200));
      assert.ok(parts.length > 1 && parts[1].from < parts[0].to);
      assert.ok(parts.every((p) => p.vector.length === 384 && Math.abs(Math.hypot(...p.vector) - 1) < 1e-5));
    } finally {
      await engine.close();
    }
    await cp(process.env.SUTDOL_TEST_MODEL, join(dataDir, 'tagging', 'models', profile.profileId), {
      recursive: true,
    });
    await database(app.store).update((c) => {
      c.model = true;
    });
    const d = (await api('documents', input)).document;
    await api('documents', { ...input, title: '날씨', text: '오늘은 비가 내리고 내일 아침 기온은 영하입니다.' });
    await api('documents', { ...input, title: '긴 문서', text: '😀'.repeat(310) + ' 기온은 따뜻합니다.' });
    for (const key of (await api('search/status')).activeTaskIds) {
      const task = await poll('search/tasks/' + key);
      assert.equal(task.status, 'done', JSON.stringify(task));
    }
    await restart();
    const res = await api('search', { query: 'How can I remove duplicate values from a list?' });
    assert.equal(res.usedMode, 'hybrid', JSON.stringify(res));
    assert.equal(res.results[0].documentId, d.id);
    assert.ok(res.results[0].matchedBy.includes('semantic'));
    assert.equal(
      (await api('search', { query: '기온', documentIds: [d.id] })).results.some((r) => r.documentId !== d.id),
      false,
    );
    const remove = await api('search/model', {
      requestId: 'remove1',
      profileId: profile.profileId,
      action: 'remove',
    });
    assert.equal((await poll('search/tasks/' + remove.taskId)).status, 'done');
    assert.equal((await api('search', { query: '집합' })).usedMode, 'keyword');
  },
);
