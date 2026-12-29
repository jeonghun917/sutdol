// A real server on a free port with the AI CLIs replaced by the scripted fakes in test/fixtures.
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';

/** Return an executable path for a fake CLI fixture (a .cmd shim on Windows). */
export async function fakeBin(dir, name, scriptPath) {
  if (!IS_WIN) return scriptPath;
  const cmd = join(dir, `${name}.cmd`);
  await writeFile(cmd, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
  return cmd;
}

export async function setup({ statusCacheMs = 0 } = {}) {
  const aiDir = await mkdtemp(join(tmpdir(), 'sutdol-fake-ai-'));
  const dataDir = await mkdtemp(join(tmpdir(), 'sutdol-data-'));
  process.env.FAKE_AI_DIR = aiDir;
  process.env.SUTDOL_CLAUDE_BIN = await fakeBin(aiDir, 'fake-claude', join(here, 'fixtures', 'fake-claude.mjs'));
  process.env.SUTDOL_AGY_BIN = await fakeBin(aiDir, 'fake-agy', join(here, 'fixtures', 'fake-agy.mjs'));
  process.env.SUTDOL_CODEX_BIN = await fakeBin(aiDir, 'fake-codex', join(here, 'fixtures', 'fake-codex.mjs'));
  const { startServer } = await import('../server/index.mjs');
  // An empty bank unless the test fills it: curriculum steps go to the (fake) AI as before.
  const bankDir = await mkdtemp(join(tmpdir(), 'sutdol-bank-'));
  const app = await startServer({ port: 0, dataDir, bankDir, statusCacheMs });

  /** Queue the AI's next replies (the last one repeats) and forget earlier calls. */
  const script = async (...replies) => { await rm(join(aiDir, 'calls.jsonl'), { force: true }); await writeFile(join(aiDir, 'replies.json'), JSON.stringify(replies)); };
  const calls = async () => (await readFile(join(aiDir, 'calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const setAuth = async (obj) => { await writeFile(join(aiDir, 'auth.json'), JSON.stringify(obj)); };
  const scriptAuth = async (obj) => { await rm(join(aiDir, 'auth-calls.jsonl'), { force: true }); await writeFile(join(aiDir, 'auth-script.json'), JSON.stringify(obj)); };
  const authCalls = async () => {
    try { return (await readFile(join(aiDir, 'auth-calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };
  async function api(method, path, body, headers) {
    const res = await fetch(app.url + path, {
      method, headers: { 'x-sutdol-token': app.token, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  async function job(start) {
    assert.equal(start.status, 200, JSON.stringify(start.body));
    for (let i = 0; i < 600; i++) {
      const j = (await api('GET', `/api/jobs/${start.body.jobId}`)).body;
      if (j.status !== 'running') return j;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('job did not finish');
  }
  const close = async () => { await app.close(); await rm(aiDir, { recursive: true, force: true }); await rm(dataDir, { recursive: true, force: true }); await rm(bankDir, { recursive: true, force: true }); };
  return { app, api, job, script, calls, setAuth, scriptAuth, authCalls, close, dataDir, bankDir, aiDir };
}
