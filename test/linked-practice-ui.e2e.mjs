// Contract-driven Playwright E2E verifying the linked-practice frontend flow.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fx from './fixtures/problems.mjs';
import { fakeBin } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const shots = process.env.LINKED_SHOTS;
const aiDir = await mkdtemp(join(tmpdir(), 'sutdol-lp-ai-'));
const dataDir = await mkdtemp(join(tmpdir(), 'sutdol-lp-data-'));
const bankDir = await mkdtemp(join(tmpdir(), 'sutdol-lp-bank-'));
process.env.FAKE_AI_DIR = aiDir;
process.env.SUTDOL_CLAUDE_BIN = await fakeBin(aiDir, 'fake-claude', join(here, 'fixtures', 'fake-claude.mjs'));
process.env.SUTDOL_AGY_BIN = await fakeBin(aiDir, 'fake-agy', join(here, 'fixtures', 'fake-agy.mjs'));
process.env.SUTDOL_CODEX_BIN = await fakeBin(aiDir, 'fake-codex', join(here, 'fixtures', 'fake-codex.mjs'));

const { startServer } = await import('../server/index.mjs');
const app = await startServer({ port: 0, dataDir, bankDir });

// In-memory contract simulator implementing Section 3 endpoints for frontend verification.
const notes = new Map();
let noteSeq = 0;
let derivedSeq = 0;
const derivedJobs = new Map();
const extraProblems = new Map();
const capturedDeriveBodies = [];
let nextNotePutError = null;
let nextDeriveError = null;
let nextDeriveJobError = null;
let forceDelayDeriveMs = 0;

function computeContractGraph(baseProblems) {
  const allProblems = [...baseProblems, ...extraProblems.values()];
  const probMap = new Map(allProblems.map((p) => [p.id, p]));
  const nodes = [
    ...allProblems.map((p) => ({ type: 'problem', id: p.id, title: p.title })),
    ...[...notes.values()].map((n) => ({ type: 'note', id: n.id, title: n.title })),
  ];
  const edges = [];
  for (const n of notes.values()) {
    if (n.origin && probMap.has(n.origin.problemId)) {
      edges.push({ from: { type: 'note', id: n.id }, to: { type: 'problem', id: n.origin.problemId }, relation: 'quote' });
    }
    for (const m of String(n.body || '').matchAll(/\[\[(problem|note):([a-z0-9]{6,40})\|([^\r\n|\]]+)\]\]/g)) {
      const targetExists = m[1] === 'problem' ? probMap.has(m[2]) : notes.has(m[2]);
      if (targetExists && !(m[1] === 'note' && m[2] === n.id)) {
        edges.push({ from: { type: 'note', id: n.id }, to: { type: m[1], id: m[2] }, relation: 'link' });
      }
    }
  }
  for (const p of allProblems) {
    if (!p.derivation?.sources) continue;
    for (const s of p.derivation.sources) {
      const targetExists = s.type === 'problem' ? probMap.has(s.id) : notes.has(s.id);
      if (targetExists) {
        edges.push({ from: { type: 'problem', id: p.id }, to: { type: s.type, id: s.id }, relation: 'derived' });
      }
    }
  }
  return { nodes, edges };
}

function hydrateNote(n, baseProblems) {
  const allProblems = [...baseProblems, ...extraProblems.values()];
  if (!n.origin) return { ...n, origin: null };
  const orig = allProblems.find((p) => p.id === n.origin.problemId);
  return {
    ...n,
    origin: {
      ...n.origin,
      title: orig ? orig.title : n.origin.title,
      missing: !orig,
    },
  };
}

// Seed real problems directly in the isolated test store so Monaco/run/submit/review work for real.
const baseA = JSON.parse(fx.pyGood);
const prob1 = {
  id: 'prob01aa', createdAt: '2026-12-28T08:00:00.000Z', kind: 'implement', language: 'python', difficulty: 'easy', size: 'short',
  topic: '집합', unit: null, step: null, provider: 'agy', title: '중복 제거',
  description: '순서를 유지하며 중복을 제거하세요.', concepts: ['집합', '리스트'],
  starter_code: 'def dedup(xs):\n    return list(xs)\n',
  code: 'def dedup(xs):\n    seen = set()\n    return [x for x in xs if not (x in seen or seen.add(x))]\n',
  reference_solution: baseA.reference_solution, public_tests: baseA.public_tests, hidden_tests: baseA.hidden_tests,
  hints: baseA.hints, hintsShown: 0, solved: false, solutionViewed: false,
  attempts: [{
    id: 'att01', at: '2026-12-28T08:05:00.000Z', status: 'done', ok: false, passed: 1, total: 2, tests: [], output: '',
    review: '## 고칠 점\n이미 본 값은 집합에 기록해 보세요.',
  }],
  chat: [],
};
const prob2 = {
  id: 'prob02bb', createdAt: '2026-12-28T09:00:00.000Z', kind: 'implement', language: 'rust', difficulty: 'medium', size: 'normal',
  topic: '빈도', unit: null, step: null, provider: 'agy', title: '빈도 세기',
  description: '각 값의 빈도를 세어 반환하세요.', concepts: ['해시맵'],
  starter_code: 'pub fn freq() {}\n', code: 'pub fn freq() {}\n',
  reference_solution: 'pub fn freq() {}\n', public_tests: '', hidden_tests: '',
  hints: ['힌트'], hintsShown: 0, solved: false, solutionViewed: false, attempts: [], chat: [],
};
const probDup = {
  id: 'prob03cc', createdAt: '2026-12-28T10:00:00.000Z', kind: 'implement', language: 'python', difficulty: 'easy', size: 'short',
  topic: '중복', unit: null, step: null, provider: 'agy', title: '공통 제목',
  description: '공통 제목 문제 설명.', concepts: ['기초'],
  starter_code: 'def f():\n    pass\n', code: 'def f():\n    pass\n',
  reference_solution: 'def f():\n    return 1\n', public_tests: '', hidden_tests: '',
  hints: [], hintsShown: 0, solved: false, solutionViewed: false, attempts: [], chat: [],
};
const proj = {
  ...JSON.parse(fx.projGood),
  id: 'proj04dd', createdAt: '2026-12-28T11:00:00.000Z', kind: 'project', language: 'python', difficulty: 'easy', size: 'short',
  topic: '재고', unit: null, step: null, provider: 'agy', hints: [],
  code: JSON.parse(fx.projGood).starter_code, stage: 1,
  stageStart: [JSON.parse(fx.projGood).starter_code, JSON.parse(fx.projGood).starter_code],
  solutionStage: -1, hintsShown: 0, solved: false, solutionViewed: false, attempts: [], chat: [],
};
// Extra problems for testing 5/6 combine limit.
const extraSeedIds = ['prob05ee', 'prob06ff', 'prob07gg'];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('409') && !m.text().includes('403') && !m.text().includes('404')) pageErrors.push(`console: ${m.text()}`); });
page.on('dialog', (d) => d.accept());

let shotIdx = 0;
const shot = async (name) => {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${String(++shotIdx).padStart(2, '0')}-${name}.png`) });
};

const jsonRes = (route, status, obj) => route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(obj) });

let currentBaseProblems = async () => await app.store.list();

await page.route('**/api/**', async (route) => {
  const req = route.request();
  const url = new URL(req.url());
  const method = req.method();
  const path = url.pathname;

  if (path === '/api/state' && method === 'GET') {
    const res = await route.fetch();
    const data = await res.json();
    const extras = [...extraProblems.values()].map((p) => ({
      id: p.id, createdAt: p.createdAt, kind: p.kind, language: p.language, difficulty: p.difficulty, title: p.title,
      unit: null, step: null, concepts: p.concepts || [], solved: false, attempts: 0, best: 0,
    }));
    data.problems = [...extras, ...data.problems];
    return jsonRes(route, 200, data);
  }

  if (path.startsWith('/api/problems/') && method === 'GET') {
    const id = path.slice('/api/problems/'.length);
    if (extraProblems.has(id)) {
      const p = extraProblems.get(id);
      const base = await currentBaseProblems();
      const all = [...base, ...extraProblems.values()];
      const pCopy = {
        ...p,
        derivation: p.derivation ? {
          ...p.derivation,
          sources: p.derivation.sources.map((s) => ({
            ...s,
            title: s.type === 'problem' ? (all.find((x) => x.id === s.id)?.title || s.title) : (notes.get(s.id)?.title || s.title),
            missing: s.type === 'problem' ? !all.some((x) => x.id === s.id) : !notes.has(s.id),
          })),
        } : undefined,
      };
      return jsonRes(route, 200, pCopy);
    }
    return route.continue();
  }

  if (path === '/api/notes' && method === 'GET') {
    const base = await currentBaseProblems();
    const list = [...notes.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((n) => hydrateNote(n, base));
    return jsonRes(route, 200, { notes: list });
  }

  if (path === '/api/notes' && method === 'POST') {
    const body = req.postDataJSON();
    const base = await currentBaseProblems();
    const all = [...base, ...extraProblems.values()];
    const rawBody = String(body.body ?? '');
    if (!body.origin && !rawBody.trim()) return jsonRes(route, 400, { error: '독립 노트는 본문이 필요합니다.' });
    let title = String(body.title ?? '').trim();
    if (!title) {
      const firstLine = (rawBody.split('\n').find((l) => l.trim()) || body.origin?.selection?.text?.split('\n').find((l) => l.trim()) || '제목 없음').trim();
      title = firstLine.slice(0, 60);
    }
    const id = `note${String(++noteSeq).padStart(4, '0')}`;
    const now = new Date(Date.now() + noteSeq * 1000).toISOString();
    let origin = null;
    if (body.origin) {
      const orig = all.find((p) => p.id === body.origin.problemId);
      if (!orig) return jsonRes(route, 404, { error: '원본 문제를 찾을 수 없습니다.' });
      origin = { problemId: orig.id, title: orig.title, selection: body.origin.selection, missing: false };
    }
    const saved = { id, title, body: rawBody, origin, revision: 1, createdAt: now, updatedAt: now };
    notes.set(id, saved);
    return jsonRes(route, 200, hydrateNote(saved, base));
  }

  const noteMatch = /^\/api\/notes\/([a-z0-9]+)$/.exec(path);
  if (noteMatch) {
    const id = noteMatch[1];
    const base = await currentBaseProblems();
    const existing = notes.get(id);
    if (method === 'GET') {
      if (!existing) return jsonRes(route, 404, { error: '노트를 찾을 수 없습니다.' });
      return jsonRes(route, 200, hydrateNote(existing, base));
    }
    if (method === 'PUT') {
      if (nextNotePutError) {
        const err = nextNotePutError;
        nextNotePutError = null;
        return jsonRes(route, err.status, { error: err.error });
      }
      if (!existing) return jsonRes(route, 404, { error: '노트를 찾을 수 없습니다.' });
      const body = req.postDataJSON();
      if (body.revision !== existing.revision) {
        return jsonRes(route, 409, { error: '다른 곳에서 수정한 노트입니다. 최신본을 확인해 주세요.' });
      }
      const updated = {
        ...existing,
        title: String(body.title ?? '').trim() || existing.title,
        body: String(body.body ?? ''),
        revision: existing.revision + 1,
        updatedAt: new Date(Date.now() + (++noteSeq) * 1000).toISOString(),
      };
      notes.set(id, updated);
      return jsonRes(route, 200, hydrateNote(updated, base));
    }
    if (method === 'DELETE') {
      if (!existing) return jsonRes(route, 404, { error: '노트를 찾을 수 없습니다.' });
      const body = req.postDataJSON();
      if (body.revision !== existing.revision) return jsonRes(route, 409, { error: '다른 곳에서 수정한 노트입니다.' });
      notes.delete(id);
      return jsonRes(route, 200, { ok: true });
    }
  }

  if (path === '/api/graph' && method === 'GET') {
    const base = await currentBaseProblems();
    return jsonRes(route, 200, computeContractGraph(base));
  }

  if (path === '/api/problems' && method === 'POST') {
    const body = req.postDataJSON();
    if (body.derivation) {
      capturedDeriveBodies.push(body);
      if (nextDeriveError) {
        const err = nextDeriveError;
        nextDeriveError = null;
        return jsonRes(route, err.status, { error: err.error });
      }
      const srcs = body.derivation.sources || [];
      if (srcs.length === 1 && srcs[0].type === 'note') {
        const n = notes.get(srcs[0].id);
        if (!n) return jsonRes(route, 404, { error: '원본 노트를 찾을 수 없습니다.' });
        if (srcs[0].revision !== n.revision) return jsonRes(route, 409, { error: '노트가 변경되었습니다. 최신 노트를 확인해 주세요.' });
      }
      const jobId = `djob${String(++derivedSeq).padStart(6, '0')}`;
      const base = await currentBaseProblems();
      const all = [...base, ...extraProblems.values()];
      const mode = body.derivation.selection ? 'selection'
        : srcs[0].type === 'note' ? 'note'
          : srcs.length > 1 ? 'combine' : 'problem';
      const newId = `drv${String(derivedSeq).padStart(5, '0')}`;
      const titleMap = {
        selection: '집합 조회 연습',
        note: '노트 파생 과제',
        combine: '순서별 빈도',
        problem: '중복 제거 변형',
      };
      const newProb = {
        id: newId, createdAt: new Date(Date.now() + derivedSeq * 1000).toISOString(),
        kind: body.kind, language: body.language, difficulty: body.difficulty, size: body.size,
        topic: body.topic || '', unit: null, step: null, provider: body.provider,
        title: titleMap[mode] || '파생 문제',
        description: '파생된 문제 설명입니다.', concepts: ['파생'], monaco: body.language === 'rust' ? 'rust' : 'python',
        file: body.language === 'rust' ? 'solution.rs' : 'solution.py',
        starter_code: 'def solve(xs):\n    pass\n', public_tests: 'import unittest\n', code: 'def solve(xs):\n    pass\n',
        hints: [], hintCount: 0, solved: false, solutionViewed: false, revealed: false, attempts: [], chat: [],
        derivation: {
          mode,
          sources: srcs.map((s) => ({
            ...s,
            title: s.type === 'problem' ? (all.find((x) => x.id === s.id)?.title || s.id) : (notes.get(s.id)?.title || s.id),
            missing: false,
          })),
          selection: body.derivation.selection || null,
          request: body.note || '',
        },
      };
      const failErr = nextDeriveJobError;
      nextDeriveJobError = null;
      const delay = forceDelayDeriveMs;
      forceDelayDeriveMs = 0;
      derivedJobs.set(jobId, { readyAt: Date.now() + delay, problem: newProb, error: failErr });
      return jsonRes(route, 200, { jobId });
    }
    return route.continue();
  }

  const jobMatch = /^\/api\/jobs\/(djob[0-9]+)$/.exec(path);
  if (jobMatch && method === 'GET') {
    const entry = derivedJobs.get(jobMatch[1]);
    if (!entry) return jsonRes(route, 404, { error: '작업을 찾을 수 없습니다.' });
    if (Date.now() < entry.readyAt) {
      return jsonRes(route, 200, { status: 'running', stage: '문제 생성 중', result: null, error: null });
    }
    if (entry.error) {
      return jsonRes(route, 200, { status: 'error', stage: '', result: null, error: entry.error });
    }
    extraProblems.set(entry.problem.id, entry.problem);
    return jsonRes(route, 200, { status: 'done', stage: '', result: entry.problem, error: null });
  }

  return route.continue();
});

try {
  // === 1. Empty state: welcome stays intact, yet user can create a standalone note ===
  await page.goto(app.url);
  await page.waitForFunction(() => window.sutdolReady === true);
  assert.equal(await page.locator('#welcome').isVisible(), true);
  await page.locator('.side-tabs button[data-side="notes"]').click();
  assert.equal(await page.locator('#welcome').isVisible(), true, 'opening notes sidebar keeps welcome visible');
  await page.locator('#btn-new-note').click();
  await page.locator('#note-workspace').waitFor();
  assert.equal(await page.locator('#welcome').isVisible(), false);
  // Empty standalone note is rejected
  await page.locator('#btn-note-save').click();
  await page.locator('#note-error', { hasText: '독립 노트는 본문을 입력해야 합니다' }).waitFor();
  await page.locator('#note-title').fill('공통 제목');
  await page.locator('#note-body').fill('첫 독립 메모 본문입니다.');
  // Ctrl+Enter saves note without throwing or calling grade
  await page.locator('#note-body').press('ControlOrMeta+Enter');
  await page.locator('#toast-text', { hasText: '노트를 저장했습니다' }).waitFor();
  await page.locator('#btn-note-close').click();
  assert.equal(await page.locator('#welcome').isVisible(), true, 'closing note workspace returns to welcome');

  // === 2. Seed problems and reload into problem-solving workbench ===
  await app.store.create(prob1);
  await app.store.create(prob2);
  await app.store.create(probDup);
  await app.store.create(proj);
  for (let i = 0; i < extraSeedIds.length; i++) {
    await app.store.create({ ...probDup, id: extraSeedIds[i], title: `추가 문제 ${i + 1}`, createdAt: `2026-12-27T0${i}:00:00.000Z` });
  }
  await page.evaluate(() => localStorage.setItem('sutdol:last', 'prob01aa'));
  await page.reload();
  await page.waitForFunction(() => window.sutdolReady === true);
  await page.locator('#description h1', { hasText: '중복 제거' }).waitFor();

  // === 3. Selection from AI review -> Memo modal -> quote-only save -> toast Open ===
  await page.locator('.panel-tabs button', { hasText: 'AI 리뷰' }).click();
  await page.locator('#panel-review p', { hasText: '이미 본 값은 집합에 기록해 보세요.' }).waitFor();
  await page.evaluate(() => {
    const p = document.querySelector('#panel-review p');
    const r = document.createRange();
    r.selectNodeContents(p);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
    const rect = p.getBoundingClientRect();
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: rect.left + 40, clientY: rect.top + 8 }));
  });
  await page.locator('#sel-ask').waitFor();
  await shot('selection-menu-review');
  await page.locator('#sel-ask button[data-sel-action="memo"]').click();
  await page.locator('#dlg-memo').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'memo-body', 'memo modal focuses body');
  assert.equal(await page.locator('#memo-quote').innerText(), '이미 본 값은 집합에 기록해 보세요.');
  await shot('memo-modal');
  // Quote-only save succeeds and keeps user on current problem
  await page.locator('#memo-save').click();
  await page.locator('#toast-text', { hasText: '메모를 저장했습니다' }).waitFor();
  assert.equal(await page.locator('#editor-area').isVisible(), true, 'saving memo keeps current problem open');
  assert.equal(await page.locator('#toast-action').innerText(), '열기');

  // === 4. Make unsaved code edits in Monaco, then click toast '열기' to open note, edit with [[ autocomplete, disambiguate, preview, export, 409 conflict, close -> unsaved code restored ===
  await page.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    ed.setPosition({ lineNumber: 2, column: 5 });
    ed.getModel().setValue('def dedup(xs):\n    seen = set()  # unsaved\n    return list(xs)\n');
  });
  await page.locator('#toast-action').click();
  await page.locator('#note-workspace').waitFor();
  await page.locator('#note-origin', { hasText: '중복 제거' }).waitFor();
  await shot('note-workspace-edit');

  // Type [[ to test autocomplete and insert [[problem:prob02bb|빈도 세기]]
  await page.locator('#note-body').fill('순서는 리스트로 유지. [[');
  await page.locator('#note-body').dispatchEvent('input');
  await page.locator('#wiki-suggest').waitFor();
  await page.locator('#note-body').type('빈도');
  await page.locator('#wiki-suggest button', { hasText: '빈도 세기' }).waitFor();
  await page.keyboard.press('Enter');
  assert.match(await page.locator('#note-body').inputValue(), /\[\[problem:prob02bb\|빈도 세기\]\]/);

  // Add an ambiguous plain [[공통 제목]] + inline code link + raw HTML script
  await page.locator('#note-body').fill(
    `${await page.locator('#note-body').inputValue()} [[공통 제목]] \`[[problem:prob02bb|코드]]\` <script>alert(1)</script>`,
  );
  await page.locator('#note-body').dispatchEvent('input');
  await page.locator('#btn-note-save').click();
  await page.locator('#note-disambig').waitFor();
  // Choose the problem candidate for [[공통 제목]] and save again
  await page.locator('#note-disambig input[value="problem:prob03cc"]').check();
  await page.locator('#btn-note-save').click();
  await page.locator('#note-disambig').waitFor({ state: 'hidden' });
  await page.locator('#toast-text', { hasText: '노트를 저장했습니다' }).waitFor();
  assert.match(await page.locator('#note-body').inputValue(), /\[\[problem:prob03cc\|공통 제목\]\]/);

  // Preview renders safe links and blocks raw script
  await page.locator('#btn-note-mode-preview').click();
  assert.equal(await page.locator('#btn-note-mode-preview').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#btn-note-mode-edit').getAttribute('aria-pressed'), 'false');
  await page.locator('#note-preview button.wiki-link', { hasText: '빈도 세기' }).waitFor();
  assert.ok(!(await page.locator('#note-preview').innerHTML()).includes('<script>'));
  assert.match(await page.locator('#note-preview').innerHTML(), /<code>\[\[problem:prob02bb\|코드\]\]<\/code>/);
  await page.waitForTimeout(160);
  await shot('note-workspace-preview');

  // Export .md download matches spec order
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#btn-note-export').click(),
  ]);
  const dlPath = await download.path();
  const exported = await readFile(dlPath, 'utf8');
  assert.match(exported, /^# 이미 본 값은 집합에 기록해 보세요\.\n\n출처: 중복 제거 · AI 리뷰\n\n> 이미 본 값은 집합에 기록해 보세요\./);

  // 409 revision conflict preserves draft, provides reload & copy, never auto-overwrites
  await page.locator('#btn-note-mode-edit').click();
  await page.locator('#note-body').fill('충돌 중에도 보존되어야 할 내 초안');
  await page.locator('#note-body').dispatchEvent('input');
  nextNotePutError = { status: 409, error: '다른 곳에서 수정한 노트입니다. 최신본을 확인해 주세요.' };
  await page.locator('#btn-note-save').click();
  await page.locator('#note-conflict').waitFor();
  assert.equal(await page.locator('#note-body').inputValue(), '충돌 중에도 보존되어야 할 내 초안', '409 preserves user draft');
  await page.locator('#btn-note-reload').click();
  await page.locator('#note-conflict').waitFor({ state: 'hidden' });
  assert.match(await page.locator('#note-body').inputValue(), /\[\[problem:prob02bb\|빈도 세기\]\]/);

  // 403 token error keeps input copyable and offers reload
  await page.locator('#note-body').fill('토큰 오류 시 복사할 초안');
  await page.locator('#note-body').dispatchEvent('input');
  nextNotePutError = { status: 403, error: '토큰이 없거나 틀렸습니다. 페이지를 새로고침하세요.' };
  await page.locator('#btn-note-save').click();
  await page.locator('#note-error-actions button', { hasText: '입력 내용 복사' }).waitFor();
  await page.locator('#note-body').fill('복구 후 본문 [[problem:prob02bb|빈도 세기]]');
  await page.locator('#note-body').dispatchEvent('input');
  await page.locator('#btn-note-save').click();
  await page.locator('#toast-text', { hasText: '노트를 저장했습니다' }).waitFor();

  // Closing note workspace restores problem and unsaved Monaco code!
  await page.locator('#btn-note-close').click();
  await page.locator('#editor-area').waitFor();
  const restoredCode = await page.evaluate(() => monaco.editor.getEditors()[0].getModel().getValue());
  assert.match(restoredCode, /# unsaved/, 'closing note workspace restores unsaved Monaco code');

  // === 5. Over-2,000-char selection rejected with exact message (no silent truncation) ===
  await page.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    ed.getModel().setValue(`# ${'x'.repeat(2050)}\n`);
    ed.setSelection(new monaco.Range(1, 1, 1, 2053));
    ed.trigger('test', 'sutdol.memoSelection');
  });
  await page.locator('#toast-text', { hasText: '선택한 부분이 2,000자를 넘어요. 범위를 줄여 주세요.' }).waitFor();
  // Restore clean code for next steps
  await page.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    ed.getModel().setValue('def dedup(xs):\n    seen = set()\n    return [x for x in xs if not (x in seen or seen.add(x))]\n');
  });

  // === 6. Direct derivation (바로 출제): double-click dedup, stays on other problem, no focus steal, #gen-status Open ===
  forceDelayDeriveMs = 900;
  await page.locator('.panel-tabs button', { hasText: 'AI 리뷰' }).click();
  await page.evaluate(() => {
    const p = document.querySelector('#panel-review p');
    const r = document.createRange();
    r.selectNodeContents(p);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
    const rect = p.getBoundingClientRect();
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: rect.left + 30, clientY: rect.top + 8 }));
  });
  await page.locator('#sel-ask button[data-sel-action="direct"]').click();
  // Try triggering a second direct derivation via Monaco action while S.gen is active: must be blocked!
  await page.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    ed.setSelection(new monaco.Range(2, 5, 2, 17));
    ed.trigger('test', 'sutdol.directDeriveSelection');
  });
  assert.equal(capturedDeriveBodies.length, 1, 'duplicate direct derivation blocked while S.gen is active');
  assert.deepEqual(capturedDeriveBodies[0].derivation, {
    sources: [{ type: 'problem', id: 'prob01aa' }],
    selection: { source: 'review', text: '이미 본 값은 집합에 기록해 보세요.' },
  });
  assert.equal('unit' in capturedDeriveBodies[0], false);
  assert.equal('count' in capturedDeriveBodies[0], false);

  // Switch to another problem and focus ask input while generation completes: must NOT jump or steal focus!
  await page.locator('.side-tabs button[data-side="list"]').click();
  await page.locator('#problem-list li', { hasText: '빈도 세기' }).click();
  await page.locator('#description h1', { hasText: '빈도 세기' }).waitFor();
  await page.locator('.panel-tabs button', { hasText: '질문' }).click();
  await page.locator('#ask-input').focus();
  await page.locator('#gen-status.done button', { hasText: '열기' }).waitFor();
  assert.equal(await page.locator('#description h1').innerText(), '빈도 세기', 'stays on current problem after derived completion');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'ask-input', 'completion does not steal focus');

  // Clicking '열기' opens derived problem and shows #derivation-box
  await page.locator('#gen-status.done button', { hasText: '열기' }).click();
  await page.locator('#description h1', { hasText: '집합 조회 연습' }).waitFor();
  await page.locator('#derivation-box', { hasText: '중복 제거' }).waitFor();
  await page.locator('#derivation-box', { hasText: '이미 본 값은 집합에 기록해 보세요.' }).waitFor();

  // === 7. Failed derivation shows reason and retry works with exact same payload ===
  nextDeriveJobError = '검증에 실패했습니다.';
  await page.locator('#problem-list li', { hasText: '중복 제거' }).hover();
  await page.locator('#problem-list li', { hasText: '중복 제거' }).locator('.p-menu').click();
  await page.locator('#problem-menu button[data-pm-action="derive"]').click();
  await page.locator('#dlg-new').waitFor();
  await page.locator('#new-note').fill('재시도 테스트 조건');
  await page.locator('#new-go').click();
  await page.locator('#gen-status.err', { hasText: '검증에 실패했습니다.' }).waitFor();
  await page.locator('#gen-status.err button', { hasText: '다시 시도' }).click();
  await page.locator('#gen-status.done button', { hasText: '열기' }).waitFor();
  assert.equal(capturedDeriveBodies.at(-1).note, '재시도 테스트 조건');

  // === 8. Derive from Note shows explicit 1-note scope notice and handles 409 ===
  await page.locator('.side-tabs button[data-side="notes"]').click();
  await page.locator('#unified-list li[data-item-kind="note"]', { hasText: '이미 본 값은' }).click();
  await page.locator('#note-workspace').waitFor();
  await page.locator('#btn-note-derive').click();
  await page.locator('#dlg-new').waitFor();
  await page.locator('#new-derivation .derive-scope-note', { hasText: '저장된 이 노트 1개' }).waitFor();
  assert.equal(capturedDeriveBodies.at(-1).derivation.sources[0].type, 'problem');
  await page.locator('#new-go').click();
  // The prior retry's completion banner may still be visible during the new POST.
  await page.locator('#gen-status.done .gen-title', { hasText: '노트 파생 과제' }).waitFor();
  const noteReq = capturedDeriveBodies.at(-1);
  assert.equal(noteReq.derivation.sources[0].type, 'note');
  assert.equal(typeof noteReq.derivation.sources[0].revision, 'number');
  assert.equal('selection' in noteReq.derivation, false, 'note derivation omits selection');

  // === 9. Problem Combine (2-5 limit, 6th checkbox disabled, cross-language) ===
  await page.locator('.side-tabs button[data-side="list"]').click();
  await page.locator('#btn-combine-mode').click();
  const boxes = page.locator('#problem-list li input[type="checkbox"]');
  const countBoxes = await boxes.count();
  assert.ok(countBoxes >= 6, 'at least 6 problems available to test 5-item cap');
  for (let i = 0; i < 5; i++) await boxes.nth(i).check();
  assert.equal(await boxes.nth(5).isDisabled(), true, 'sixth problem selection is disabled');
  assert.match(await page.locator('#combine-count').innerText(), /5\/5 선택/);
  // Uncheck down to 2 (중복 제거 + 빈도 세기) and combine
  await page.locator('#btn-combine-cancel').click();
  await page.locator('#btn-combine-mode').click();
  await page.locator('#problem-list li', { hasText: '중복 제거' }).first().locator('input[type="checkbox"]').check();
  await page.locator('#problem-list li', { hasText: '빈도 세기' }).first().locator('input[type="checkbox"]').check();
  await page.locator('#btn-combine-go').click();
  await page.locator('#dlg-new').waitFor();
  assert.equal(await page.locator('#new-derivation .derive-chip-row').count(), 2);
  await page.locator('#new-note').fill('첫 등장 순서대로 값과 횟수 반환');
  await page.locator('#new-go').click();
  await page.locator('#gen-status.done button', { hasText: '열기' }).waitFor();
  const combineReq = capturedDeriveBodies.at(-1);
  assert.equal(combineReq.derivation.sources.length, 2);
  assert.equal(combineReq.kind, 'implement');
  assert.equal(combineReq.size, 'normal');

  // === 10. Connection Graph: neighbors/all, filter, search, inspector, keyboard list, Ctrl+click combine ===
  await page.locator('.side-tabs button[data-side="graph"]').click();
  await page.locator('#graph-workspace').waitFor();
  await page.locator('#graph-svg .graph-node').first().waitFor();
  await page.locator('#btn-graph-scope-all').click();
  assert.equal(await page.locator('#btn-graph-scope-all').getAttribute('aria-pressed'), 'true');
  await page.waitForTimeout(160);
  await shot('graph-workspace');
  // Inspector must never render literal "null" for note nodes
  assert.ok(!(await page.locator('#graph-inspector').innerText()).includes('null'), 'graph inspector has no literal null text');
  // Select a problem node and check inspector shows outgoing/incoming
  await page.locator('#graph-svg .graph-node[data-node-key="problem:prob01aa"]').click();
  await page.locator('#graph-inspector h3', { hasText: '중복 제거' }).waitFor();
  await page.locator('#graph-inspector h4', { hasText: /백링크 \(\d+\)/ }).waitFor();
  // Filter notes only, verify problem nodes hidden then restore all
  await page.locator('#graph-filter button[data-gfilter="note"]').click();
  assert.equal(await page.locator('#graph-svg .graph-node.problem').count(), 0);
  await page.locator('#graph-filter button[data-gfilter="all"]').click();
  assert.ok(await page.locator('#graph-svg .graph-node.problem').count() > 0);
  // Ctrl+click on a note is NOT added to combine; Ctrl+click on 2 problems opens combine bar
  const firstNoteKey = await page.locator('#graph-svg .graph-node.note').first().getAttribute('data-node-key');
  await page.locator(`#graph-svg .graph-node[data-node-key="${firstNoteKey}"]`).click({ modifiers: ['Control'] });
  assert.equal(await page.locator('#graph-combine-bar').isVisible(), false, 'notes cannot join problem combine');
  await page.locator('#graph-svg .graph-node[data-node-key="problem:prob01aa"]').click({ modifiers: ['Control'] });
  await page.locator('#graph-svg .graph-node[data-node-key="problem:prob02bb"]').click({ modifiers: ['Control'] });
  await page.locator('#graph-combine-bar').waitFor();
  assert.equal(await page.locator('#btn-graph-combine').isDisabled(), false);
  await page.locator('#btn-graph-close').click();

  // === 11. Restart/reload + Origin jump: exact Monaco highlight, modified mismatch banner, and past project stage banner ===
  notes.set('notecode1', {
    id: 'notecode1', title: '코드 범위 메모', body: 'Monaco 범위 강조 검증',
    origin: {
      problemId: 'prob01aa', title: '중복 제거',
      selection: { source: 'solution', text: '    seen = set()', range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 17 } },
      missing: false,
    },
    revision: 1, createdAt: '2026-12-29T08:50:00.000Z', updatedAt: '2026-12-29T08:50:00.000Z',
  });
  notes.set('notemismatch', {
    id: 'notemismatch', title: '변경된 코드 메모', body: '불일치 시 배너 검증',
    origin: {
      problemId: 'prob01aa', title: '중복 제거',
      selection: { source: 'solution', text: 'old_deleted_code()', range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 19 } },
      missing: false,
    },
    revision: 1, createdAt: '2026-12-29T08:55:00.000Z', updatedAt: '2026-12-29T08:55:00.000Z',
  });
  notes.set('noteproj1', {
    id: 'noteproj1', title: '1단계 메모', body: '과거 단계 인용',
    origin: { problemId: 'proj04dd', title: proj.title, selection: { source: 'description', text: '1단계 저장 인용', stage: 0 }, missing: false },
    revision: 1, createdAt: '2026-12-29T09:00:00.000Z', updatedAt: '2026-12-29T09:00:00.000Z',
  });
  // Reload simulates app restart (F03) and re-fetches /api/notes when opening Notes tab
  await page.reload();
  await page.waitForFunction(() => window.sutdolReady === true);
  await page.locator('.side-tabs button[data-side="notes"]').click();
  // Exact match highlights range without showing mismatch banner
  await page.locator('#unified-list li[data-item-kind="note"]', { hasText: '코드 범위 메모' }).click();
  await page.locator('#note-origin button', { hasText: '원본으로 이동' }).click();
  await page.locator('#description h1', { hasText: '중복 제거' }).waitFor();
  assert.equal(await page.locator('#origin-banner').isVisible(), false, 'exact range match highlights without mismatch banner');
  // Mismatched text shows saved quote banner instead of jumping to wrong line
  await page.locator('#unified-list li[data-item-kind="note"]', { hasText: '변경된 코드 메모' }).click();
  await page.locator('#note-origin button', { hasText: '원본으로 이동' }).click();
  await page.locator('#origin-banner', { hasText: 'old_deleted_code()' }).waitFor();
  // Past project stage shows banner without rolling back stage
  await page.locator('#unified-list li[data-item-kind="note"]', { hasText: '1단계 메모' }).click();
  await page.locator('#note-origin button', { hasText: '원본으로 이동' }).click();
  await page.locator('#origin-banner', { hasText: '1단계에서 저장한 인용입니다 (현재 2단계 진행 유지)' }).waitFor();
  assert.match(await page.locator('#st-lang').innerText(), /프로젝트 2\/3단계/, 'project stage is not rolled back');

  // === 12. Delete note with confirmation ===
  await page.locator('#unified-list li[data-item-kind="note"]', { hasText: '변경된 코드 메모' }).click();
  await page.locator('#btn-note-delete').click();
  await page.locator('#toast-text', { hasText: '노트를 삭제했습니다' }).waitFor();
  assert.equal(await page.locator('#unified-list li[data-item-kind="note"]', { hasText: '변경된 코드 메모' }).count(), 0);

  // === 13. Responsive layout checks: narrow sidebar (850px), Electron min (920px), 125% zoom (1152x720) ===
  for (const vp of [{ width: 1440, height: 900 }, { width: 1152, height: 720 }, { width: 920, height: 620 }, { width: 850, height: 700 }]) {
    await page.setViewportSize(vp);
    const layout = await page.evaluate(() => ({
      pageFits: document.documentElement.scrollWidth <= innerWidth,
      settingsFits: document.querySelector('#btn-settings').getBoundingClientRect().right <= innerWidth,
      sideHeadFits: document.querySelector('.side-head').scrollWidth <= document.querySelector('#sidebar').clientWidth + 1,
    }));
    assert.deepEqual(layout, { pageFits: true, settingsFits: true, sideHeadFits: true }, `layout fits cleanly at ${vp.width}x${vp.height}`);
  }

  assert.deepEqual(pageErrors, [], 'zero unexpected page/console errors');
  console.log('linked-practice-ui e2e: all scenarios passed');
} finally {
  await browser.close();
  await app.close();
  await rm(aiDir, { recursive: true, force: true });
  await rm(dataDir, { recursive: true, force: true });
  await rm(bankDir, { recursive: true, force: true });
}
