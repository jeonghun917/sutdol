import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as fx from './fixtures/problems.mjs';
import { setup } from './helpers.mjs';

const { app, api, job, script, calls, setAuth, scriptAuth, authCalls, close } = await setup({ statusCacheMs: 60_000 });
after(close);

const rawGet = (path, headers) => new Promise((ok, fail) => {
  http.get({ host: '127.0.0.1', port: app.port, path, headers }, (res) => {
    let data = ''; res.on('data', (d) => { data += d; }); res.on('end', () => ok({ status: res.statusCode, data }));
  }).on('error', fail);
});

async function waitLogin(provider, want = (l) => l.status !== 'running') {
  for (let i = 0; i < 100; i++) {
    const out = (await api('GET', `/api/providers/${provider}/login`)).body;
    if (want(out.login)) return out;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`login for ${provider} did not reach expected state`);
}

test('agy: generates a problem, reviews, and asks with --model, isolated cwd, and deny-all settings', async () => {
  await script(fx.pyGood);
  const j = await job(await api('POST', '/api/problems', { provider: 'agy', model: 'gemini-4-neon-high', language: 'python', difficulty: 'beginner', topic: '덧셈' }));
  assert.equal(j.status, 'done', j.error);
  const c = (await calls())[0];
  assert.equal(c.cli, 'agy');
  assert.ok(c.argv.includes('--input-format') && c.argv[c.argv.indexOf('--input-format') + 1] === 'stream-json');
  assert.ok(c.argv.includes('--output-format') && c.argv[c.argv.indexOf('--output-format') + 1] === 'stream-json');
  assert.ok(c.argv.includes('--disable-slash-commands'));
  assert.ok(!c.argv.includes('-p'), 'must not pass -p alongside --input-format stream-json');
  assert.deepEqual(c.argv.slice(-2), ['--model', 'gemini-4-neon-high']);
  assert.match(c.cwd, /sutdol-ai-.*[\\/]work$/);
  assert.equal(c.settings.toolPermission, 'strict');
  assert.ok(c.settings.permissions.deny.includes('command(*)'));
  assert.ok(c.settings.permissions.deny.includes('write_file(*)'));
  assert.ok(c.settings.permissions.deny.includes('read_file(*)'));

  const base = `/api/problems/${j.result.id}`;
  const sub = (await api('POST', `${base}/submit`, { code: 'def add(a, b):\n    return a + b\n' })).body;
  assert.equal(sub.ok, true);

  await script('## 총평\n좋습니다.');
  const rev = await job(await api('POST', `${base}/review`, { provider: 'agy', attemptId: sub.id }));
  assert.equal(rev.status, 'done', rev.error);
  assert.match(rev.result.review, /좋습니다/);

  await script('힌트입니다.');
  const ask = await job(await api('POST', `${base}/ask`, { provider: 'agy', code: 'def add(a, b):\n    return a + b\n', question: '간단히 설명해 주세요' }));
  assert.equal(ask.status, 'done', ask.error);
  assert.equal(ask.result.answer, '힌트입니다.');
});

test('agy: surfaces ERROR envelopes and non-string replies clearly', async () => {
  await script('__FAIL__');
  const fail = await job(await api('POST', '/api/problems', { provider: 'agy', language: 'python', difficulty: 'beginner' }));
  assert.equal(fail.status, 'error');
  assert.match(fail.error, /authentication required/);

  await script({ bad: 'shape' });
  const bad = await job(await api('POST', '/api/problems', { provider: 'agy', language: 'python', difficulty: 'beginner' }));
  assert.equal(bad.status, 'error');
  assert.match(bad.error, /bad.*shape/);
  assert.doesNotMatch(bad.error, /object Object/);
});

test('settings saves and returns models.agy', async () => {
  const saved = (await api('PUT', '/api/settings', {
    provider: 'agy',
    models: { claude: 'sonnet', agy: 'gemini-4-hydrogen-medium', codex: 'o3' },
    autoReview: false,
  })).body;
  assert.equal(saved.provider, 'agy');
  assert.deepEqual(saved.models, { claude: 'sonnet', agy: 'gemini-4-hydrogen-medium', codex: 'o3' });
  assert.equal(saved.autoReview, false);
  const st = (await api('GET', '/api/state')).body;
  assert.deepEqual(st.settings.models, saved.models);
});

test('provider status reports auth state and accounts; logout invalidates cached state', async () => {
  await setAuth({ claude: true, claudeAccount: 'dev@example.com', agy: false, codex: true, codexAccount: 'coder@example.com' });
  const fresh = (await api('GET', '/api/providers')).body.providers;
  assert.equal(fresh.claude.loggedIn, true);
  assert.equal(fresh.claude.account, 'dev@example.com');
  assert.equal(fresh.agy.loggedIn, false);
  assert.equal(fresh.agy.account, null);
  assert.equal(fresh.codex.loggedIn, true);
  assert.equal(fresh.codex.account, 'coder@example.com');

  // Prime cache with GET /api/state, then log out claude and verify /api/state immediately reflects loggedIn=false.
  assert.equal((await api('GET', '/api/state')).body.providers.claude.loggedIn, true);
  const out = (await api('POST', '/api/providers/claude/logout')).body;
  assert.equal(out.ok, true);
  assert.equal(out.providers.claude.loggedIn, false);
  assert.deepEqual((await authCalls())[0], { cli: 'claude', argv: ['auth', 'logout'] });
  assert.equal((await api('GET', '/api/state')).body.providers.claude.loggedIn, false);
});

test('browser login strips ANSI escapes, extracts https URL, and updates status for all 3 providers', async () => {
  await setAuth({ claude: false, agy: false, codex: false });
  for (const [provider, expectedArgv, expectedUrl] of [
    ['claude', ['auth', 'login', '--claudeai'], 'https://claude.ai/oauth/authorize?code=fake-claude'],
    ['agy', ['login'], 'https://accounts.google.com/o/oauth2/auth?state=fake-agy'],
    ['codex', ['login'], 'https://auth.openai.com/device?fake=codex'],
  ]) {
    await scriptAuth({ mode: 'auto', ansi: true, delayMs: 120 });
    const started = (await api('POST', `/api/providers/${provider}/login`, { mode: 'browser' })).body;
    assert.equal(started.status, 'running');
    const done = await waitLogin(provider);
    assert.equal(done.login.status, 'done', done.login.error);
    assert.equal(done.login.url, expectedUrl);
    assert.doesNotMatch(done.login.output, /\x1b\[/);
    assert.equal(done.providers[provider].loggedIn, true);
    assert.deepEqual((await authCalls())[0], { cli: provider, argv: expectedArgv });
  }
});

test('code login accepts valid code, rejects empty/oversized code, and errors on wrong code', async () => {
  await setAuth({ claude: false, agy: false, codex: false });
  await scriptAuth({ mode: 'code', expectCode: 'VALID-123' });
  const start = (await api('POST', '/api/providers/agy/login', { mode: 'code' })).body;
  assert.equal(start.status, 'running');
  assert.equal(start.needsCode, true);

  assert.equal((await api('POST', '/api/providers/agy/login/input', { code: '   ' })).status, 400);
  assert.equal((await api('POST', '/api/providers/agy/login/input', { code: 'x'.repeat(513) })).status, 400);
  assert.equal((await api('POST', '/api/providers/agy/login/input', { code: 'VALID-123' })).status, 200);
  const done = await waitLogin('agy');
  assert.equal(done.login.status, 'done', done.login.error);
  assert.equal(done.providers.agy.loggedIn, true);
  assert.deepEqual((await authCalls())[0], { cli: 'agy', argv: ['login', '--no-browser'] });

  await scriptAuth({ mode: 'code', expectCode: 'RIGHT' });
  await api('POST', '/api/providers/claude/login', { mode: 'browser' });
  await api('POST', '/api/providers/claude/login/input', { code: 'WRONG' });
  const failed = await waitLogin('claude');
  assert.equal(failed.login.status, 'error');
  assert.match(failed.login.error, /Invalid code/);
});

test('cancelling a hanging login terminates the session', async () => {
  await setAuth({ agy: false });
  await scriptAuth({ mode: 'hang' });
  const start = (await api('POST', '/api/providers/agy/login', { mode: 'browser' })).body;
  assert.equal(start.status, 'running');
  const cancelled = (await api('POST', '/api/providers/agy/login/cancel')).body;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await api('GET', '/api/providers/agy/login')).body.login.status, 'cancelled');
});

test('provider auth endpoints enforce token, Host, and valid provider names', async () => {
  assert.equal((await api('GET', '/api/providers', undefined, { 'x-sutdol-token': 'bad' })).status, 403);
  assert.equal((await rawGet('/api/providers', { host: 'evil.example', 'x-sutdol-token': app.token })).status, 403);
  assert.equal((await api('POST', '/api/providers/gemini/login', {})).status, 400);
  assert.equal((await api('GET', '/api/providers/gemini/login')).status, 400);
  assert.equal((await api('POST', '/api/providers/gemini/logout')).status, 400);
  assert.equal((await api('POST', '/api/providers/claude/login/input', { code: 'abc' })).status, 400);
});
