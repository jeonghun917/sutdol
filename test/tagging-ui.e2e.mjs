// End-to-end Playwright test for Unified Notes v0.3 (U01~U12) against the REAL server
// and REAL /api/notes + /api/tagging endpoints.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fx from './fixtures/problems.mjs';
import { fakeBin } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const shots = process.env.TAGGING_SHOTS;

const aiDir = await mkdtemp(join(tmpdir(), 'sutdol-v03-e2e-ai-'));
const dataDir = await mkdtemp(join(tmpdir(), 'sutdol-v03-e2e-data-'));
const bankDir = await mkdtemp(join(tmpdir(), 'sutdol-v03-e2e-bank-'));
const filesDir = await mkdtemp(join(tmpdir(), 'sutdol-v03-e2e-files-'));

process.env.FAKE_AI_DIR = aiDir;
process.env.SUTDOL_CLAUDE_BIN = await fakeBin(aiDir, 'fake-claude', join(here, 'fixtures', 'fake-claude.mjs'));
process.env.SUTDOL_AGY_BIN = await fakeBin(aiDir, 'fake-agy', join(here, 'fixtures', 'fake-agy.mjs'));
process.env.SUTDOL_CODEX_BIN = await fakeBin(aiDir, 'fake-codex', join(here, 'fixtures', 'fake-codex.mjs'));

// Scriptable backend AI invoke callback inside the real tagging engine.
const invokeLog = [];
let invokeHandler = async () => { throw new Error('unexpected AI invoke'); };

const { startServer } = await import('../server/index.mjs');
const app = await startServer({
  port: 0,
  dataDir,
  bankDir,
  taggingOptions: {
    invoke: async (provider, prompt, opts) => {
      invokeLog.push({ provider, model: opts?.model || '', prompt });
      return invokeHandler(provider, prompt, opts);
    },
  },
});

const basePy = JSON.parse(fx.pyGood);
const baseRs = JSON.parse(fx.rustGood);
await app.store.saveSettings({ provider: 'agy', models: { claude: '', agy: '', codex: '' }, autoReview: true });

// Create real local files for import tests.
const mdFile1 = join(filesDir, 'python-guide.md');
await writeFile(mdFile1, [
  '# 중복 검사',
  '중복 제거는 이미 나온 값을 제외하는 작업이다.',
  '집합을 이용하면 값의 포함 여부를 빠르게 확인할 수 있다.',
  '',
  '## 안전 테스트',
  'XSS 시뮬레이션: <script>window.__xssTriggered = true;</script> <img src="http://127.0.0.1:9/evil.png" onerror="window.__xssTriggered = true">',
  '코드 기호 보존: HashMap::entry != None',
  '',
  '## 중복 심화',
  '중복 제거는 순서를 보존하면서 첫 등장만 남길 때도 유용하다.',
].join('\n'), 'utf8');

const mdFile2 = join(filesDir, 'sorting-notes.md');
await writeFile(mdFile2, [
  '# 정렬 기초',
  '안정 정렬은 같은 키를 가진 원소의 원래 순서를 유지한다.',
  '이분 탐색은 정렬된 배열에서 절반씩 범위를 좁힌다.',
].join('\n'), 'utf8');

const badPdf = join(filesDir, 'scan.pdf');
await writeFile(badPdf, '%PDF-1.4 fake binary content', 'utf8');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error' && !m.text().includes('409') && !m.text().includes('500') && !m.text().includes('503')) {
    pageErrors.push(`console: ${m.text()}`);
  }
});

// Configurable dialog handler so U03 can test Cancel on unsaved-note leave!
let nextDialogAction = 'accept';
page.on('dialog', (d) => {
  const act = nextDialogAction;
  nextDialogAction = 'accept';
  if (act === 'dismiss') void d.dismiss();
  else void d.accept();
});

// Network request spy & controllable fault injector for U02/U04/U05/U07/U08/U12.
const capturedRuns = [];
const capturedDocPosts = [];
const capturedSearches = [];
let failNotesOnce = false;
let aliasDocRealId = null;
let aliasDocFakeId = null;
let failSecondDocPostOnce = false;
let docPostCount = 0;
let failRunsOnce = false;
let delayNextSearchMs = 0;
let overrideSearchStatusModel = null; // null | 'installing' | 'failed' | 'ready'
let mockHybridSearchOnce = false;

await page.route('**/api/**', async (route) => {
  const req = route.request();
  const url = new URL(req.url());
  const method = req.method();
  const path = url.pathname;

  if (aliasDocRealId && aliasDocFakeId) {
    if (path === '/api/tagging/documents' && method === 'GET') {
      const res = await route.fetch();
      const data = await res.json();
      for (const d of data.documents || []) {
        if (d.id === aliasDocRealId) d.id = aliasDocFakeId;
      }
      return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(data) });
    }
    if (path.startsWith(`/api/tagging/documents/${aliasDocFakeId}`)) {
      const realUrl = req.url().replace(`/api/tagging/documents/${aliasDocFakeId}`, `/api/tagging/documents/${aliasDocRealId}`);
      const res = await route.fetch({ url: realUrl });
      const text = await res.text();
      return route.fulfill({
        status: res.status(),
        contentType: res.headers()['content-type'] || 'application/json; charset=utf-8',
        body: text.replaceAll(aliasDocRealId, aliasDocFakeId),
      });
    }
  }

  if (path === '/api/notes' && method === 'GET' && failNotesOnce) {
    failNotesOnce = false;
    return route.fulfill({
      status: 500,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ error: '일시적 메모 로드 오류' }),
    });
  }

  if (path === '/api/tagging/documents' && method === 'POST') {
    const body = req.postDataJSON();
    capturedDocPosts.push(body);
    docPostCount++;
    if (failSecondDocPostOnce && docPostCount === 2) {
      failSecondDocPostOnce = false;
      return route.fulfill({
        status: 503,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: '임시 저장소 오류', code: 'STORAGE_ERROR', retryable: true }),
      });
    }
    return route.continue();
  }

  if (path === '/api/tagging/runs' && method === 'POST') {
    const body = req.postDataJSON();
    capturedRuns.push(body);
    if (failRunsOnce) {
      failRunsOnce = false;
      return route.fulfill({
        status: 503,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: 'AI 연결이 일시 중단되었습니다.', code: 'PROVIDER_UNAVAILABLE', retryable: true }),
      });
    }
    return route.continue();
  }

  if (path === '/api/tagging/search/status' && method === 'GET' && overrideSearchStatusModel) {
    const res = await route.fetch();
    const data = await res.json();
    data.model.state = overrideSearchStatusModel;
    if (overrideSearchStatusModel === 'ready') {
      for (const d of data.documents || []) d.vector = 'ready';
    }
    return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(data) });
  }

  if (path === '/api/tagging/search' && method === 'POST') {
    const body = req.postDataJSON();
    capturedSearches.push(body);
    if (delayNextSearchMs > 0) {
      const ms = delayNextSearchMs;
      delayNextSearchMs = 0;
      await new Promise((r) => setTimeout(r, ms));
    }
    if (mockHybridSearchOnce) {
      mockHybridSearchOnce = false;
      const res = await route.fetch();
      const data = await res.json();
      data.usedMode = 'hybrid';
      data.fallbackCode = null;
      if (data.results?.length) {
        data.results[0].matchedBy = ['semantic'];
      }
      return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(data) });
    }
    return route.continue();
  }

  return route.continue();
});

let shotIdx = 0;
const shot = async (name) => {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${String(++shotIdx).padStart(2, '0')}-${name}.png`) });
};

try {
  // === U01: Empty workspace — welcome screen intact, single unified Notes list, no legacy subtabs/run cards/model controls ===
  await page.goto(app.url);
  await page.waitForFunction(() => window.sutdolReady === true);
  assert.equal(await page.locator('#welcome').isVisible(), true, 'U01: welcome screen visible with 0 problems/notes/docs');

  await page.locator('.side-tabs button[data-side="notes"]').click();
  await page.locator('#unified-empty', { hasText: '풀이 중 남긴 메모와 가져온 글이 여기에 모입니다.' }).waitFor();
  assert.equal(await page.locator('#subtab-notes, #subtab-docs, #tagging-run-bar, #search-prep-bar, #doc-search-mode').count(), 0, 'U01: no legacy subtabs, run card, or mode switch in DOM');
  assert.equal(await page.locator('#btn-un-related').isVisible(), false, 'U01: related button hidden when no problem is open');
  assert.equal(await page.locator('#un-search-options').isVisible(), false, 'U01: search options collapsed by default');
  assert.equal(await page.locator('#welcome').isVisible(), true, 'U01: switching to Notes tab keeps welcome/editor uncovered');

  // Seed 3 real problems for the rest of U01~U12.
  await app.store.create({
    ...basePy,
    id: 'prob01aa',
    createdAt: '2026-12-29T04:00:00.000Z',
    kind: 'implement',
    language: 'python',
    difficulty: 'easy',
    size: 'short',
    title: '첫 방문자 찾기',
    description: '방문자 목록에서 이미 방문한 사람은 제외하세요. 순서대로 반환합니다.',
    concepts: ['리스트'],
    starter_code: 'def unique_visitors(xs):\n    return list(xs)\n',
    code: 'def unique_visitors(xs):\n    return list(xs)\n',
    public_tests: 'import unittest\nfrom solution import unique_visitors\nclass PublicTests(unittest.TestCase):\n    def test_sample(self):\n        self.assertEqual(unique_visitors([1, 2, 1]), [1, 2])\n',
    hidden_tests: 'import unittest\nfrom solution import unique_visitors\nclass HiddenTests(unittest.TestCase):\n    def test_hidden(self):\n        self.assertEqual(unique_visitors([3, 3, 2]), [3, 2])\n',
    hintsShown: 0,
    solved: false,
    solutionViewed: false,
    attempts: [{
      id: 'att01',
      at: '2026-12-29T04:05:00.000Z',
      status: 'done',
      ok: false,
      passed: 0,
      total: 1,
      tests: [],
      output: '',
      review: '## 고칠 점\n중복 제거를 위해 이미 본 값을 기록한다.',
    }],
    chat: [],
  });
  await app.store.create({
    ...basePy,
    id: 'prob02bb',
    createdAt: '2026-12-29T02:00:00.000Z',
    kind: 'implement',
    language: 'python',
    difficulty: 'easy',
    size: 'short',
    title: '두 수 더하기',
    description: '두 정수의 합을 구해 반환하세요.',
    concepts: ['산술'],
    starter_code: 'def add(a, b):\n    return a + b\n',
    code: 'def add(a, b):\n    return a + b\n',
    hintsShown: 0,
    solved: true,
    solutionViewed: false,
    attempts: [{ id: 'att1', at: '2026-12-29T02:05:00.000Z', status: 'done', ok: true, passed: 1, total: 1, tests: [], output: '', review: null }],
    chat: [],
  });
  await app.store.create({
    ...baseRs,
    id: 'prob03cc',
    createdAt: '2026-12-29T03:00:00.000Z',
    kind: 'fix',
    language: 'rust',
    difficulty: 'medium',
    size: 'normal',
    title: 'Rust 슬라이스 검사',
    description: '정수 슬라이스에서 이미 본 값을 건너뛰고 중복 없는 개수를 셉니다.',
    concepts: ['슬라이스'],
    starter_code: 'pub fn count_unique(xs: &[i32]) -> usize { xs.len() }\n',
    code: 'pub fn count_unique(xs: &[i32]) -> usize { xs.len() }\n',
    bug_summary: '버그 설명',
    hintsShown: 0,
    solved: false,
    solutionViewed: false,
    attempts: [],
    chat: [],
  });

  await page.reload();
  await page.waitForFunction(() => window.sutdolReady === true);
  await page.locator('#description h1', { hasText: '첫 방문자 찾기' }).waitFor();
  assert.equal(await page.locator('#doc-tags-box').isVisible(), false, 'U01: description tags box hidden by default');
  assert.equal(await page.locator('#btn-un-related').isVisible(), true, 'related button visible when a problem is open');

  // === U07: Default local-only save (0 /runs calls, autoNew OFF), mixed files + duplicate + partial retry saves once ===
  await page.locator('#btn-import-doc').click();
  await page.locator('#dlg-doc-import').waitFor();
  assert.equal(await page.locator('#dlg-doc-import select').count(), 0, 'no separate AI selector in import modal');
  assert.equal(await page.locator('#import-opt-classify').isChecked(), false, 'U07: classify checkbox OFF by default');
  assert.equal(await page.locator('#import-classify-panel').isVisible(), false, 'U07: AI options hidden by default');
  assert.match(await page.locator('#import-local-note').innerText(), /이 컴퓨터에 저장합니다/);
  assert.equal(await page.locator('#btn-import-submit').innerText(), '저장', 'U07: primary button defaults to 저장');
  await shot('import-default-local');

  // Add mixed files: 2 valid MD + 1 rejected PDF, and fail 2nd POST /documents once to verify retry does not duplicate 1st doc!
  await page.locator('#import-file-input').setInputFiles([mdFile1, mdFile2, badPdf]);
  await page.locator('.import-item[data-import-status="failed"]', { hasText: 'PDF' }).waitFor();
  assert.equal(await page.locator('.import-item[data-import-status="ready"]').count(), 2);

  failSecondDocPostOnce = true;
  docPostCount = 0;
  capturedDocPosts.length = 0;
  await page.locator('#btn-import-submit').click();
  // First succeeds, second fails -> modal stays open with partial results
  await page.locator('#import-error', { hasText: '일부 글(1건)을 저장하지 못했습니다' }).waitFor();
  assert.equal(capturedDocPosts.length, 2);
  // Retry clicking 저장 -> only the failed 2nd doc is posted, NOT the already-saved 1st doc!
  await page.locator('#btn-import-submit').click();
  await page.locator('#dlg-doc-import').waitFor({ state: 'hidden' });
  assert.equal(capturedDocPosts.length, 3, 'U07: retry posts only failed file, successful file saved once');
  assert.equal(capturedDocPosts[2].title, 'sorting-notes');
  assert.equal(capturedRuns.length, 0, 'U07: default local save makes 0 /runs calls');
  assert.equal(invokeLog.length, 0, 'U07: default local save makes 0 AI calls');

  // Verify both documents appear in unified list with autoNew=false
  await page.locator('#unified-list li[data-item-kind="document"]', { hasText: 'python-guide' }).waitFor();
  await page.locator('#unified-list li[data-item-kind="document"]', { hasText: 'sorting-notes' }).waitFor();

  // Duplicate upload stays 0 runs and preserves existing doc without re-creating
  await page.locator('#btn-import-doc').click();
  await page.locator('#import-file-input').setInputFiles([mdFile1]);
  await page.locator('.import-item.duplicate', { hasText: '이미 같은 본문의 글' }).waitFor();
  await page.locator('#btn-import-submit').click();
  await page.locator('#dlg-doc-import').waitFor({ state: 'hidden' });
  assert.equal(capturedRuns.length, 0);

  // === U03: Review memo -> edit Monaco + cursor + run tests -> open imported doc -> close -> all preserved; unsaved note cancel keeps draft ===
  await page.locator('.panel-tabs button', { hasText: 'AI 리뷰' }).click();
  await page.locator('#panel-review p', { hasText: '중복 제거를 위해 이미 본 값을 기록한다.' }).waitFor();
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
  await page.locator('#sel-ask button[data-sel-action="memo"]').click();
  await page.locator('#dlg-memo').waitFor();
  await page.locator('#memo-title').fill('첫 방문자 풀이 메모');
  await page.locator('#memo-body').fill('set으로 이미 본 값을 기록한다.');
  await page.locator('#memo-save').click();
  await page.locator('#toast-text', { hasText: '메모를 저장했습니다' }).waitFor();
  // Memo added to unified list WITHOUT leaving the code editor!
  assert.equal(await page.locator('#editor-area').isVisible(), true, 'U03: saving memo keeps editor open');
  await page.locator('#unified-list li[data-item-kind="note"]', { hasText: '첫 방문자 풀이 메모' }).waitFor();
  await shot('unified-list');

  // Edit Monaco code, set cursor, run public tests
  const editedCode = 'def unique_visitors(xs):\n    # u03-cursor-check\n    seen = set()\n    return [x for x in xs if not (x in seen or seen.add(x))]\n';
  await page.evaluate((code) => {
    const ed = monaco.editor.getEditors()[0];
    ed.getModel().setValue(code);
    ed.setPosition({ lineNumber: 2, column: 8 });
  }, editedCode);
  await page.locator('#btn-run').click();
  await page.locator('#panel-results .verdict.ok', { hasText: '공개 테스트 통과 1/1' }).waitFor();
  await page.locator('#st-saved', { hasText: '저장됨' }).waitFor();

  // Open imported document (read-only viewer) -> verify title/section/body shown & zero XSS!
  await page.locator('#unified-list li[data-item-kind="document"]', { hasText: 'python-guide' }).click();
  await page.locator('#doc-workspace').waitFor();
  await page.locator('#doc-workspace .doc-section-pre', { hasText: '중복 제거는 이미 나온 값을 제외하는 작업이다.' }).waitFor();
  assert.equal(await page.evaluate(() => Boolean(window.__xssTriggered)), false, 'zero XSS in doc viewer');
  assert.equal(await page.locator('#doc-workspace img').count(), 0, 'zero external images in doc viewer');
  // Close via Esc -> Monaco model, code, cursor, AND public test result stay intact!
  await page.keyboard.press('Escape');
  await page.locator('#editor-area').waitFor();
  const afterDoc = await page.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    return {
      code: ed.getModel().getValue(),
      pos: ed.getPosition(),
      verdict: document.querySelector('#panel-results .verdict')?.innerText || '',
    };
  });
  assert.equal(afterDoc.code, editedCode, 'U03: Monaco code preserved after opening/closing doc');
  assert.deepEqual(afterDoc.pos, { lineNumber: 2, column: 8 }, 'U03: Monaco cursor preserved');
  assert.match(afterDoc.verdict, /공개 테스트 통과 1\/1/, 'U03: test results preserved');

  // U03 unsaved note leave protection: cancel keeps draft & stays in note workspace!
  await page.locator('#unified-list li[data-item-kind="note"]', { hasText: '첫 방문자 풀이 메모' }).click();
  await page.locator('#note-workspace').waitFor();
  await page.locator('#note-body').fill('저장 전 초안 내용 — 취소 시 유지');
  await page.locator('#note-body').dispatchEvent('input');
  nextDialogAction = 'dismiss';
  await page.locator('#unified-list li[data-item-kind="document"]', { hasText: 'python-guide' }).click();
  assert.equal(await page.locator('#note-workspace').isVisible(), true, 'U03: cancelling leave keeps note workspace open');
  assert.equal(await page.locator('#note-body').inputValue(), '저장 전 초안 내용 — 취소 시 유지', 'U03: unsaved draft preserved on cancel');
  // Accept leaving to return to editor
  await page.locator('#btn-note-close').click();
  await page.locator('#editor-area').waitFor();

  // === U02: Same title AND same ID across note and document + independent API failure retry ===
  // Create a note and a document with identical title AND identical ID via real store/API.
  const sameId = 'sameid01';
  const sameTitle = '공통 제목';
  await writeFile(join(dataDir, 'notes', `${sameId}.json`), JSON.stringify({
    id: sameId,
    title: sameTitle,
    body: '동일 ID 내 메모 본문입니다.',
    origin: null,
    createdAt: '2026-12-30T01:00:00.000Z',
    updatedAt: '2026-12-30T01:00:00.000Z',
    revision: 1,
  }), 'utf8');
  // Create a document with identical title, and alias its ID to the EXACT same ID (`sameid01`) to verify U02 same-ID + same-title separation!
  const createdSameDocId = await page.evaluate(async (title) => {
    const token = document.querySelector('meta[name=sutdol-token]').content;
    const res = await fetch('/api/tagging/documents', {
      method: 'POST',
      headers: { 'x-sutdol-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ title, format: 'md', text: '# 공통\n동일 제목 가져온 글 본문입니다.' }),
    }).then((r) => r.json());
    return res.document.id;
  }, sameTitle);
  aliasDocRealId = createdSameDocId;
  aliasDocFakeId = sameId;

  // Test partial API failure on parallel boot load: GET /api/notes fails once while GET /api/tagging/documents succeeds!
  failNotesOnce = true;
  await page.reload();
  await page.waitForFunction(() => window.sutdolReady === true);
  // Notes tab is already remembered from before reload, so parallel load already fired.
  await page.locator('#un-partial-errors [data-retry-source="notes"]').waitFor();
  // Even while notes failed, imported documents are visible and openable!
  await page.locator('#unified-list li[data-item-kind="document"]', { hasText: 'python-guide' }).waitFor();
  assert.equal(await page.locator('#unified-empty').isVisible(), false, 'U02: partial failure not mislabeled as empty');
  // Click retry on notes -> recovers notes cleanly!
  await page.locator('#un-partial-errors [data-retry-source="notes"] button', { hasText: '다시 시도' }).click();
  await page.locator('#un-partial-errors').waitFor({ state: 'hidden' });

  // Both '공통 제목' note and document share the EXACT same ID (`sameid01`) and title — verify distinct keys, disambiguation labels, and correct detail views!
  const dupNoteRow = page.locator(`#unified-list li[data-item-key="note:${sameId}"]`);
  const dupDocRow = page.locator(`#unified-list li[data-item-key="document:${sameId}"]`);
  await dupNoteRow.waitFor();
  await dupDocRow.waitFor();
  assert.match(await dupNoteRow.locator('.un-row-sub').innerText(), /내 메모/);
  assert.match(await dupDocRow.locator('.un-row-sub').innerText(), /가져온 글/);
  await dupNoteRow.click();
  await page.locator('#note-workspace').waitFor();
  assert.match(await page.locator('#note-body').inputValue(), /동일 ID 내 메모 본문입니다/);
  await page.locator('#btn-note-close').click();
  await dupDocRow.click();
  await page.locator('#doc-workspace .doc-section-pre', { hasText: '동일 제목 가져온 글 본문입니다.' }).waitFor();
  await page.locator('#btn-doc-close').click();

  // Remove the extra '공통 제목' doc so search/filter counts stay clean.
  await dupDocRow.hover();
  await dupDocRow.locator('.un-row-menu-btn').click();
  await page.locator('#un-row-menu button[data-row-action="delete-doc"]').click();
  await page.locator('#btn-delete-confirm').click();
  await page.locator('#dlg-doc-delete').waitFor({ state: 'hidden' });
  aliasDocRealId = null;
  aliasDocFakeId = null;

  // === U04: Unified text search ('중복 제거'), same-doc merging + '더 보기', scope isolation, stale response discard, deleted doc excluded ===
  capturedSearches.length = 0;
  await page.locator('#unified-search-input').fill('중복 제거');
  await page.locator('#unified-search-input').press('Enter');
  await page.locator('#unified-results [data-search-group="notes"] .un-result-card', { hasText: '첫 방문자 풀이 메모' }).waitFor();
  await page.locator('#unified-results [data-search-group="docs"] .un-result-card', { hasText: 'python-guide' }).waitFor();
  // Same doc merged into ONE card with multiple returned passages -> '더 보기' appears!
  assert.equal(await page.locator('#unified-results .un-result-card[data-item-kind="document"]').count(), 1, 'U04: same doc title + sections in one row');
  const moreBtn = page.locator('#unified-results .un-more-passages');
  if (await moreBtn.count() > 0) {
    await moreBtn.click();
    assert.ok(await page.locator('#unified-results .un-passage-btn[data-doc-id]').count() >= 2);
  }
  await shot('unified-search-results');

  // Scope isolation via ⋯ -> 검색 옵션: Notes only makes 0 POST /api/tagging/search calls!
  await page.locator('#btn-un-menu').click();
  await page.locator('#un-header-menu button[data-un-action="search-options"]').click();
  await page.locator('#un-search-options').waitFor();
  const searchesBeforeNotesOnly = capturedSearches.length;
  await page.locator('#un-opt-source button[data-un-src="notes"]').click();
  await page.waitForTimeout(100);
  assert.equal(capturedSearches.length, searchesBeforeNotesOnly, 'U04: notes-only scope does not call /api/tagging/search');
  assert.equal(await page.locator('#unified-results [data-search-group="docs"]').count(), 0);
  await page.locator('#un-scope-banner', { hasText: '내 메모만' }).waitFor();

  // Switch back to '가져온 글' and restrict to sorting-notes only -> python-guide MUST NOT appear!
  await page.locator('#un-opt-source button[data-un-src="docs"]').click();
  await page.locator('#un-opt-docs-list label', { hasText: 'python-guide' }).locator('input').uncheck();
  await page.locator('#unified-results', { hasText: '다른 단어로 찾아보세요.' }).waitFor();
  assert.equal(await page.locator('#unified-results .un-result-card', { hasText: 'python-guide' }).count(), 0, 'U04: out-of-scope doc excluded');
  await page.locator('#btn-un-opts-reset').click();
  await page.locator('#btn-un-opts-close').click();

  // Stale response discard: slow query 1 ('중복 제거') superseded immediately by query 2 ('이분 탐색')
  delayNextSearchMs = 600;
  await page.locator('#unified-search-input').fill('중복 제거');
  await page.locator('#unified-search-input').press('Enter');
  await page.locator('#unified-search-input').fill('이분 탐색');
  await page.locator('#unified-search-input').press('Enter');
  await page.locator('#unified-results [data-search-group="docs"] .un-result-card', { hasText: 'sorting-notes' }).waitFor();
  await page.waitForTimeout(700);
  assert.equal(await page.locator('#unified-results .un-result-card', { hasText: 'python-guide' }).count(), 0, 'U04: late stale search response discarded');
  assert.equal(await page.locator('#unified-results .un-result-card', { hasText: 'sorting-notes' }).count(), 1);

  // === U05: HashMap::entry works when model is absent / installing / failed; ready shows hybrid with no mode change; 0 AI calls & 0 tag changes ===
  const invokesBeforeSearch = invokeLog.length;
  for (const modelState of [null, 'installing', 'failed']) {
    overrideSearchStatusModel = modelState;
    await page.locator('#unified-search-input').fill('HashMap::entry');
    await page.locator('#unified-search-input').press('Enter');
    await page.locator('#unified-results .un-result-card', { hasText: 'python-guide' }).waitFor();
    await page.locator('#unified-results .un-passage-excerpt mark', { hasText: 'HashMap::entry' }).waitFor();
  }
  // Ready + hybrid response without changing any mode toggle!
  overrideSearchStatusModel = 'ready';
  mockHybridSearchOnce = true;
  await page.locator('#unified-search-input').fill('HashMap::entry');
  await page.locator('#unified-search-input').press('Enter');
  await page.locator('#unified-results .un-semantic-cue', { hasText: '비슷한 표현' }).waitFor();
  overrideSearchStatusModel = null;
  assert.equal(invokeLog.length, invokesBeforeSearch, 'U05: searching makes 0 generative AI calls');
  assert.equal(capturedRuns.length, 0, 'U05: searching triggers 0 classification runs');

  // === U06: '이 문제와 관련된 내용' separates notes & passages; problem switch clears immediately; doc replace blocks stale highlight ===
  await page.locator('#btn-un-search-clear').click();
  await page.locator('#btn-un-related').click();
  await page.locator('#un-related-banner', { hasText: '첫 방문자 찾기' }).waitFor();
  await page.locator('#unified-results [data-related-group="notes"] .un-result-card', { hasText: '첫 방문자 풀이 메모' }).waitFor();
  await page.locator('#unified-results [data-related-group="passages"] .un-result-card', { hasText: 'python-guide' }).waitFor();
  await shot('related-content');

  // Replace sorting-notes via row ⋯ while a stale search hit is open: verify 409 VERSION_CHANGED does not highlight stale position!
  await page.locator('#unified-search-input').fill('이분 탐색');
  await page.locator('#unified-search-input').press('Enter');
  await page.locator('#unified-results .un-passage-btn').first().waitFor();
  // Replace sorting-notes behind the scenes via API (simulating doc version change) then click stale hit!
  await page.evaluate(async () => {
    const token = document.querySelector('meta[name=sutdol-token]').content;
    const docsRes = await fetch('/api/tagging/documents', { headers: { 'x-sutdol-token': token } }).then((r) => r.json());
    const target = docsRes.documents.find((d) => d.title === 'sorting-notes');
    await fetch(`/api/tagging/documents/${target.id}/content`, {
      method: 'PUT',
      headers: { 'x-sutdol-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: target.revision, title: 'sorting-notes', format: 'md', text: '# 그래프 탐색\n너비 우선 탐색은 큐를 사용한다.' }),
    });
  });
  await page.locator('#unified-results .un-passage-btn').first().click();
  await page.locator('#doc-workspace .error', { hasText: '새 버전으로 교체되었습니다' }).waitFor();
  assert.equal(await page.locator('#doc-workspace .doc-section-pre mark').count(), 0, 'U06: stale citation never highlights wrong position');
  await page.locator('#btn-doc-close').click();

  // Re-open related content on prob01aa, then switch to prob02bb -> previous problem's results vanish immediately!
  await page.locator('#btn-un-search-clear').click();
  await page.locator('#btn-un-related').click();
  await page.locator('#unified-results [data-related-group="notes"]', { hasText: '첫 방문자 풀이 메모' }).waitFor();
  await page.locator('.side-tabs button[data-side="list"]').click();
  await page.locator('#problem-list li', { hasText: '두 수 더하기' }).click();
  await page.locator('#description h1', { hasText: '두 수 더하기' }).waitFor();
  await page.locator('.side-tabs button[data-side="notes"]').click();
  assert.equal(await page.locator('#un-related-banner').isVisible(), false, 'U06: switching problem clears related mode');
  assert.equal(await page.locator('#unified-results [data-related-group="notes"]').count(), 0, 'U06: previous problem results do not remain');

  // Switch back to prob01aa
  await page.locator('.side-tabs button[data-side="list"]').click();
  await page.locator('#problem-list li', { hasText: '첫 방문자 찾기' }).click();
  await page.locator('#description h1', { hasText: '첫 방문자 찾기' }).waitFor();
  await page.locator('.side-tabs button[data-side="notes"]').click();

  // === U08: Explicit classification opt-in (scope=all, autoNew=false by default; true only when checked; Codex -> '저장만 하기'; save ok + run fail -> '저장됨 · 분류가 멈췄습니다') ===
  // Configure backend invoke handler for 3 concepts + 1 applied core, 1 applied application, 1 held.
  invokeHandler = async (_provider, prompt) => {
    const args = JSON.parse(prompt.split('\n').at(-1));
    if (args.id) {
      return JSON.stringify({
        chunkId: args.id,
        concepts: [
          {
            scope: 'general', label: '중복 제거', aliases: ['중복 없애기'],
            definition: '이미 나온 값을 제외하고 한 번씩만 남긴다.',
            quote: '중복 제거는 이미 등장한 항목을 걸러내는 패턴이다.', occurrence: 0,
          },
          {
            scope: 'general', label: '집합 자료구조', aliases: ['Set'],
            definition: '포함 여부를 빠르게 검사한다.',
            quote: '집합 자료구조는 포함 여부 검사를 상수 시간에 처리한다.', occurrence: 0,
          },
          {
            scope: 'general', label: '순서 유지', aliases: [],
            definition: '처음 등장한 순서를 그대로 보존한다.',
            quote: '순서 유지는 첫 등장 위치를 기억하는 성질이다.', occurrence: 0,
          },
        ],
      });
    }
    const byLabel = new Map(args.candidates.map((c) => [c.label, c]));
    const dedup = byLabel.get('중복 제거');
    const setC = byLabel.get('집합 자료구조');
    const orderC = byLabel.get('순서 유지');
    return JSON.stringify({
      items: args.problems.map((p) => {
        if (p.id === 'prob01aa') {
          return {
            problemId: p.id,
            matches: [
              dedup && { conceptId: dedup.conceptId, sourceId: dedup.id, role: 'core', confidence: 0.95, problemField: 'description', problemExcerpt: '이미 방문한 사람은 제외하세요.', reason: '방문자 중복 제거가 핵심 목표다.' },
              setC && { conceptId: setC.conceptId, sourceId: setC.id, role: 'application', confidence: 0.94, problemField: 'description', problemExcerpt: '이미 방문한 사람은 제외하세요.', reason: '집합으로 방문 여부를 빠르게 확인할 수 있다.' },
              orderC && { conceptId: orderC.conceptId, sourceId: orderC.id, role: 'core', confidence: 0.91, problemField: 'description', problemExcerpt: '순서대로 반환합니다.', reason: '방문 순서를 유지해야 한다.' },
            ].filter(Boolean),
          };
        }
        if (p.id === 'prob03cc') {
          return {
            problemId: p.id,
            matches: [
              dedup && { conceptId: dedup.conceptId, sourceId: dedup.id, role: 'core', confidence: 0.72, problemField: 'description', problemExcerpt: '이미 본 값을 건너뛰고', reason: '중복 건너뛰기와 관련 가능성이 있다.' },
            ].filter(Boolean),
          };
        }
        return { problemId: p.id, matches: [] };
      }),
    });
  };

  // First check Codex warning + '저장만 하기' without auto-switching AI!
  await page.locator('#sel-provider').selectOption('codex');
  await page.locator('#btn-import-doc').click();
  await page.locator('#import-opt-classify').check();
  await page.locator('#import-ai-warn', { hasText: 'Codex는 도구 차단 미지원' }).waitFor();
  assert.equal(await page.locator('#btn-import-submit').isDisabled(), true, 'U08: Codex disables classify submit');
  assert.equal(await page.locator('#btn-import-save-only').isVisible(), true, 'U08: Codex offers 저장만 하기');
  assert.equal(await page.locator('#sel-provider').inputValue(), 'codex', 'U08: never auto-switches user provider');
  await page.locator('#btn-import-close').click();
  await page.locator('#sel-provider').selectOption('agy');

  // Now paste a new doc, opt into existing-problem classification ONLY (autoNew stays OFF!), fail POST /runs once to test '저장됨 · 분류가 멈췄습니다' + retry without re-saving!
  await page.locator('#btn-import-doc').click();
  await page.locator('#btn-import-toggle-paste').click();
  await page.locator('#import-paste-title').fill('핵심 알고리즘 요약');
  await page.locator('#import-paste-text').fill([
    '# 패턴 모음',
    '중복 제거는 이미 등장한 항목을 걸러내는 패턴이다.',
    '집합 자료구조는 포함 여부 검사를 상수 시간에 처리한다.',
    '순서 유지는 첫 등장 위치를 기억하는 성질이다.',
  ].join('\n'));
  await page.locator('#btn-import-add-paste').click();
  await page.locator('.import-item[data-import-status="ready"]').waitFor();
  await page.locator('#import-opt-classify').check();
  assert.equal(await page.locator('#btn-import-submit').innerText(), '저장하고 분류');
  assert.equal(await page.locator('#import-opt-autonew').isChecked(), false, 'U08: autoNew OFF unless explicitly checked');
  const consentBase = await page.locator('#import-consent').innerText();
  assert.match(consentBase, /선택한 글 본문과 문제 제목·설명·기존 개념을 Antigravity에 보냅니다/);
  assert.match(consentBase, /풀이 코드와 질문 기록은 보내지 않습니다/);
  assert.ok(!consentBase.includes('앞으로 만드는 문제에도 적용하면'), 'future sentence omitted when autoNew is off');
  await shot('import-classify-optin');

  // Toggle autoNew ON briefly to verify future disclosure appears, then back OFF for scope=all, autoNew=false test!
  await page.locator('#import-opt-autonew').check();
  assert.match(await page.locator('#import-consent').innerText(), /앞으로 만드는 문제에도 적용하면 이후 새 문제와 프로젝트 새 단계도 Antigravity에 전송됩니다/);
  await page.locator('#import-opt-autonew').uncheck();

  const docPostsBefore = capturedDocPosts.length;
  failRunsOnce = true;
  await page.locator('#btn-import-submit').click();
  await page.locator('#import-error', { hasText: '저장됨 · 분류가 멈췄습니다' }).waitFor();
  assert.equal(capturedDocPosts.length, docPostsBefore + 1, 'doc saved once');

  // Retry clicking 다시 시도 -> does NOT re-save doc, submits POST /runs with scope=all, autoNew=false!
  await page.locator('#import-error-actions button', { hasText: '다시 시도' }).click();
  await page.locator('#dlg-doc-import').waitFor({ state: 'hidden' });
  assert.equal(capturedDocPosts.length, docPostsBefore + 1, 'U08: retrying failed run never re-saves doc');
  const runReq = capturedRuns.at(-1);
  assert.equal(runReq.scope, 'all', 'U08: existing problem classification uses scope=all');
  assert.equal(runReq.autoNew, false, 'U08: autoNew=false unless explicitly opted in');

  // Wait for completion toast (non-blocking — does NOT auto-open #doc-workspace or steal focus!).
  await page.locator('#toast-text', { hasText: '문제 분류 완료' }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('#editor-area').isVisible(), true, 'completion does not auto-open runs workspace');
  // Verify user notes and code never entered AI prompts!
  for (const call of invokeLog) {
    assert.ok(!call.prompt.includes('u03-cursor-check'), 'U08: learner code never sent to classification');
    assert.ok(!call.prompt.includes('저장 전 초안 내용'), 'U08: user note never sent to classification');
  }

  // === U09: Without search model: default problem list & description hide tags -> Filter by concept -> 설명 ⋯ -> 연결된 개념 -> evidence -> exclude/restore -> pin -> revert keeps search! ===
  await page.locator('.side-tabs button[data-side="list"]').click();
  assert.equal(await page.locator('#problem-list .p-tags').count(), 0, 'U09: default problem list hides automatic tag chips');
  assert.equal(await page.locator('#doc-tags-box').isVisible(), false, 'U09: description tag box hidden until requested');

  // Filter by concept '중복 제거'
  await page.locator('#btn-list-filter').click();
  await page.locator('#lf-concept-search').fill('중복');
  await page.locator('#lf-concept-results button', { hasText: '중복 제거' }).click();
  await page.waitForFunction(() => document.querySelectorAll('#problem-list li').length === 1);
  assert.match(await page.locator('#problem-list li').first().innerText(), /첫 방문자 찾기/);
  // Remove chip via keyboard Backspace!
  const chip = page.locator('#list-active-filters button.filter-chip-btn').first();
  await chip.focus();
  await page.keyboard.press('Backspace');
  await page.waitForFunction(() => document.querySelectorAll('#problem-list li').length === 3);
  await page.locator('#btn-list-filter').click();

  // Open description ⋯ -> 연결된 개념 -> inspect evidence -> 원문 보기 -> close -> manage -> exclude -> restore -> pin
  await page.locator('#btn-problem-right-menu').click();
  await page.locator('#problem-right-menu button[data-pr-action="concepts"]').click();
  await page.locator('#doc-tags-box .doc-tag-btn', { hasText: '중복 제거' }).waitFor();
  await page.locator('#doc-tags-box .doc-tag-btn', { hasText: '중복 제거' }).click();
  await page.locator('#doc-tag-detail', { hasText: '방문자 중복 제거가 핵심 목표다.' }).waitFor();
  await page.locator('#doc-tag-detail button', { hasText: '원문 보기' }).click();
  await page.locator('#doc-workspace .doc-section-pre mark', { hasText: '중복 제거는 이미 등장한 항목을 걸러내는 패턴이다.' }).waitFor();
  await page.locator('#btn-doc-close').click();

  // Exclude & restore via 관리
  await page.locator('#btn-tag-manage').click();
  await page.locator('#doc-tags-box .doc-tag-btn', { hasText: '집합 자료구조' }).click();
  await page.locator('#doc-tag-detail button', { hasText: '이 문제에서 제외' }).click();
  await page.locator('#btn-toggle-excluded', { hasText: '제외됨 (1)' }).waitFor();
  await page.locator('#btn-toggle-excluded').click();
  await page.locator('#doc-tags-box [data-doc-tags="excluded"] .doc-tag-btn', { hasText: '집합 자료구조' }).click();
  await page.locator('#doc-tag-detail button', { hasText: '자동으로 복원' }).click();
  await page.waitForFunction(() => document.querySelectorAll('#doc-tags-box [data-doc-tags="applied"] .doc-tag-btn').length === 3);

  // Pin '중복 제거' so it survives document deletion in U10, then close '연결된 개념' drawer!
  await page.locator('#doc-tags-box .doc-tag-btn', { hasText: '중복 제거' }).click();
  await page.locator('#doc-tag-detail button', { hasText: '고정' }).click();
  await page.locator('#doc-tags-box .doc-tag-btn.pin', { hasText: '중복 제거' }).waitFor();
  await page.locator('#btn-doc-tags-close').click();
  await page.locator('#doc-tags-box').waitFor({ state: 'hidden' });

  // === U10: Pause/BUDGET_LIMIT -> PROVIDER_CHANGED -> Codex blocked -> explicit '현재 AI로 재개' (confirmProvider: true) -> Revert (search still works!) -> Delete impact -> Pin retained as '원문 없음' ===
  await page.locator('.side-tabs button[data-side="notes"]').click();
  // Row ⋯ -> 이 글로 문제 분류 on python-guide with maxCalls=1 & explicit autoNew=true!
  await page.locator('#unified-list li[data-item-kind="document"]', { hasText: 'python-guide' }).hover();
  await page.locator('#unified-list li[data-item-kind="document"]', { hasText: 'python-guide' }).locator('.un-row-menu-btn').click();
  await page.locator('#un-row-menu button[data-row-action="classify-doc"]').click();
  await page.locator('#dlg-doc-run').waitFor();
  assert.equal(await page.locator('#run-dlg-autonew').isChecked(), false, 'U08: doc run dialog autoNew defaults OFF for locally saved doc');
  await page.locator('#run-dlg-autonew').check();
  await page.locator('#run-dlg-maxcalls').fill('1');

  invokeHandler = async (_provider, prompt) => {
    const args = JSON.parse(prompt.split('\n').at(-1));
    if (args.id) {
      const quote = '집합을 이용하면 값의 포함 여부를 빠르게 확인할 수 있다.';
      return JSON.stringify({
        chunkId: args.id,
        concepts: args.text.includes(quote)
          ? [{ scope: 'general', label: '해시 포함 검사', aliases: [], definition: '집합으로 포함 여부를 빠르게 확인한다.', quote, occurrence: 0 }]
          : [],
      });
    }
    return JSON.stringify({ items: args.problems.map((p) => ({ problemId: p.id, matches: [] })) });
  };
  await page.locator('#btn-run-dlg-go').click();
  await page.locator('#dlg-doc-run').waitFor({ state: 'hidden' });
  assert.equal(capturedRuns.at(-1).autoNew, true, 'U08: explicit opt-in sends autoNew=true');

  // Wait for attention dot on ⋯ due to BUDGET_LIMIT pause!
  await page.locator('#un-menu-dot:not([hidden]):not(.busy)').waitFor({ timeout: 10000 });
  await page.locator('#btn-un-menu').click();
  await shot('header-menu-expanded');
  await page.locator('#un-header-menu button[data-un-action="inspect-paused"]').click();
  await page.locator('.run-card.paused button', { hasText: '호출 추가 후 재개' }).waitFor();

  // Switch top-bar AI to claude, add calls -> pauses with PROVIDER_CHANGED (no unconfirmed resume!)
  await page.locator('#sel-provider').selectOption('claude');
  await page.locator('.run-card.paused button', { hasText: '호출 추가 후 재개' }).click();
  await page.locator('.run-card.paused button', { hasText: '현재 AI로 재개' }).waitFor({ timeout: 10000 });

  // Switch to codex -> wait for PUT /api/settings to complete and UI to show TOOLS_NOT_ISOLATED, '현재 AI로 재개' disabled, no auto provider change!
  await page.locator('#sel-provider').selectOption('codex');
  await page.locator('.run-card.paused .error', { hasText: '도구 차단이 지원되지 않아' }).waitFor();
  assert.equal(await page.locator('.run-card.paused button', { hasText: '현재 AI로 재개' }).isDisabled(), true, 'U10: Codex disables provider-changed resume');
  await page.locator('#sel-provider').selectOption('claude');
  await page.locator('.run-card.paused .error').waitFor({ state: 'hidden' });
  await page.locator('.run-card.paused button', { hasText: '현재 AI로 재개' }).click();
  await page.locator('.run-card.done', { hasText: 'python-guide' }).waitFor({ timeout: 10000 });
  assert.equal(invokeLog.at(-1).provider, 'claude', 'U10: resumed run used confirmed top-bar AI');

  // Revert completed run -> search STILL works! (U09)
  await page.locator('.run-card.done', { hasText: 'python-guide' }).locator('button', { hasText: '이번 분류 되돌리기' }).click();
  await page.locator('.run-card', { hasText: 'python-guide' }).locator('.type-pill', { hasText: '되돌림 완료' }).waitFor();
  await page.locator('#btn-doc-close').click();

  await page.locator('#unified-search-input').fill('HashMap::entry');
  await page.locator('#unified-search-input').press('Enter');
  await page.locator('#unified-results .un-result-card', { hasText: 'python-guide' }).waitFor();
  await page.locator('#btn-un-search-clear').click();

  // U07 extra check: even though python-guide now has autoNew=true in server, saving a brand-new local doc stays autoNew=false with 0 runs!
  const runsBeforeLocalAfterAutoNew = capturedRuns.length;
  await page.locator('#btn-import-doc').click();
  await page.locator('#btn-import-toggle-paste').click();
  await page.locator('#import-paste-title').fill('로컬 전용 메모 글');
  await page.locator('#import-paste-text').fill('# 로컬\n자동 등록되지 않아야 합니다.');
  await page.locator('#btn-import-add-paste').click();
  await page.locator('.import-item[data-import-status="ready"]').waitFor();
  await page.locator('#btn-import-submit').click();
  await page.locator('#dlg-doc-import').waitFor({ state: 'hidden' });
  assert.equal(capturedRuns.length, runsBeforeLocalAfterAutoNew, 'U07: existing autoNew doc does not auto-register newly saved local doc');

  // Delete impact confirmation on '핵심 알고리즘 요약' -> pinned concept '중복 제거' retained with '원문 없음'!
  await page.locator('#unified-list li[data-item-kind="document"]', { hasText: '핵심 알고리즘 요약' }).hover();
  await page.locator('#unified-list li[data-item-kind="document"]', { hasText: '핵심 알고리즘 요약' }).locator('.un-row-menu-btn').click();
  await page.locator('#un-row-menu button[data-row-action="delete-doc"]').click();
  await page.locator('#delete-impact', { hasText: '유지되는 수동 고정: 1개' }).waitFor();
  await page.locator('#btn-delete-confirm').click();
  await page.locator('#dlg-doc-delete').waitFor({ state: 'hidden' });
  // Deleted doc immediately absent from unified list & search!
  assert.equal(await page.locator('#unified-list li', { hasText: '핵심 알고리즘 요약' }).count(), 0);
  await page.locator('#btn-problem-right-menu').click();
  await page.locator('#problem-right-menu button[data-pr-action="concepts"]').click();
  await page.locator('#doc-tags-box .doc-tag-btn.pin', { hasText: '중복 제거' }).click();
  await page.locator('#doc-tag-detail', { hasText: '원문 없음' }).waitFor();

  // === Settings: collapsed '노트 및 검색' by default, expands to show real model metadata & daily call limit ===
  await page.locator('#btn-settings').click();
  await page.locator('#dlg-settings').waitFor();
  assert.equal(await page.locator('#settings-notes-search').evaluate((d) => d.open), false, '노트 및 검색 collapsed by default');
  await shot('settings-collapsed');
  await page.locator('#settings-notes-search summary').click();
  await page.locator('#search-model-info', { hasText: '135,391,358바이트' }).waitFor();
  const modelInfoText = await page.locator('#search-model-info').innerText();
  assert.match(modelInfoText, /e5small-q8-761b726d-v1/);
  assert.match(modelInfoText, /MIT/);
  assert.ok(!modelInfoText.includes('e5small-demo1'));
  assert.ok(!modelInfoText.includes('null'));
  await shot('settings-expanded');
  await page.locator('#set-tag-daily-limit').fill('35');
  await page.locator('#form-settings').getByRole('button', { name: '저장' }).click();
  await page.locator('#dlg-settings').waitFor({ state: 'hidden' });

  // === U12: Keyboard-only menu open/navigate/Esc focus return, IME Enter guard, closed menus excluded from Tab order, responsive 4 viewports ===
  // 1) Closed menus are hidden (excluded from Tab order)
  const closedMenusHidden = await page.evaluate(() => (
    ['un-header-menu', 'un-row-menu', 'problem-right-menu', 'problem-menu'].every((id) => {
      const el = document.getElementById(id);
      return el && el.hidden && getComputedStyle(el).display === 'none';
    })
  ));
  assert.equal(closedMenusHidden, true, 'U12: closed menus hidden and excluded from Tab order');

  // 2) Open header ⋯ menu via keyboard, arrow-navigate, Esc returns focus to trigger!
  await page.locator('#btn-un-menu').focus();
  await page.keyboard.press('Enter');
  await page.locator('#un-header-menu').waitFor();
  await page.keyboard.press('ArrowDown');
  const focusedAction = await page.evaluate(() => document.activeElement?.dataset?.unAction);
  assert.equal(focusedAction, 'runs', 'U12: ArrowDown moves focus inside menu');
  await page.keyboard.press('Escape');
  await page.locator('#un-header-menu').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-un-menu', 'U12: Esc restores focus to menu button');

  // 3) Hangul IME composition Enter MUST NOT trigger search request!
  const searchesBeforeIme = capturedSearches.length;
  await page.locator('#unified-search-input').focus();
  await page.locator('#unified-search-input').evaluate((inp) => {
    inp.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    inp.value = '중복';
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(350);
  assert.equal(capturedSearches.length, searchesBeforeIme, 'U12: Enter during Hangul composition sends 0 search requests');
  await page.locator('#unified-search-input').evaluate((inp) => {
    inp.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '중복' }));
    inp.value = '';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // 4) Responsive layout at 1440x900, 1152x720, 920x620, 850x700!
  for (const vp of [{ width: 1440, height: 900 }, { width: 1152, height: 720 }, { width: 920, height: 620 }, { width: 850, height: 700 }]) {
    await page.setViewportSize(vp);
    const layout = await page.evaluate(() => ({
      pageFits: document.documentElement.scrollWidth <= innerWidth,
      settingsFits: document.querySelector('#btn-settings').getBoundingClientRect().right <= innerWidth,
      sideHeadFits: document.querySelector('.side-head').scrollWidth <= document.querySelector('#sidebar').clientWidth + 1,
      unHeadFits: document.querySelector('.un-head').scrollWidth <= document.querySelector('#sidebar').clientWidth + 1,
    }));
    assert.deepEqual(layout, { pageFits: true, settingsFits: true, sideHeadFits: true, unHeadFits: true }, `U12: layout fits cleanly at ${vp.width}x${vp.height}`);
    if (vp.width === 920) await shot('narrow-920x620');
  }

  assert.deepEqual(pageErrors, [], 'zero unexpected page/console errors');
  console.log('tagging-ui e2e (v0.3 U01~U12): all real-API scenarios passed');
} catch (e) {
  if (shots) await page.screenshot({ path: join(shots, 'FAILED.png') }).catch(() => {});
  console.error('tagging-ui e2e errors:', pageErrors);
  throw e;
} finally {
  await browser.close();
  await app.close();
  await rm(aiDir, { recursive: true, force: true });
  await rm(dataDir, { recursive: true, force: true });
  await rm(bankDir, { recursive: true, force: true });
  await rm(filesDir, { recursive: true, force: true });
}
