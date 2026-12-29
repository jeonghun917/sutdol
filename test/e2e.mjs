// Drives the real page in Chromium against the real server, with scripted AI replies
// (the fake CLIs in test/fixtures). Everything else is real: Monaco, python3, rustc.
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
const shots = process.env.E2E_SHOTS;
const aiDir = await mkdtemp(join(tmpdir(), 'sutdol-e2e-ai-'));
const dataDir = await mkdtemp(join(tmpdir(), 'sutdol-e2e-data-'));
process.env.FAKE_AI_DIR = aiDir;
process.env.SUTDOL_CLAUDE_BIN = await fakeBin(aiDir, 'fake-claude', join(here, 'fixtures', 'fake-claude.mjs'));
process.env.SUTDOL_AGY_BIN = await fakeBin(aiDir, 'fake-agy', join(here, 'fixtures', 'fake-agy.mjs'));
process.env.SUTDOL_CODEX_BIN = await fakeBin(aiDir, 'fake-codex', join(here, 'fixtures', 'fake-codex.mjs'));
// The bank holds one ready-made problem, for the second step of the first Python unit.
const bankDir = await mkdtemp(join(tmpdir(), 'sutdol-e2e-bank-'));
await mkdir(join(bankDir, 'python'), { recursive: true });
await writeFile(join(bankDir, 'python', 'py-01-1.json'), JSON.stringify({ kind: 'implement', ...JSON.parse(fx.pyGood), title: '미리 만든 문제' }));
const { startServer } = await import('../server/index.mjs');
const app = await startServer({ port: 0, dataDir, bankDir });
const script = async (...replies) => { await rm(join(aiDir, 'calls.jsonl'), { force: true }); await writeFile(join(aiDir, 'replies.json'), JSON.stringify(replies)); };
const calls = async () => (await readFile(join(aiDir, 'calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: shots ? 2 : 1 });
const problems = [];
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}\n${(e.stack || '').split('\n').slice(0, 6).join('\n')} @step ${step}`));
page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
page.on('requestfailed', (r) => problems.push(`requestfailed: ${r.url()}`));
page.on('response', (r) => { if (r.status() >= 400) problems.push(`http ${r.status()}: ${r.url()}`); });
page.on('dialog', (d) => d.accept());
let step = 0;
const shot = async (name) => { if (shots) { await mkdir(shots, { recursive: true }); await page.screenshot({ path: join(shots, `${String(++step).padStart(2, '0')}-${name}.png`) }); } };
const typeSolution = async (code) => {
  // Replace the whole file the way a learner pastes: focus by click, select all, paste.
  // Not keyboard.insertText: Monaco treats that as typing and auto-closes brackets and re-indents,
  // so the editor would end up holding different code from what the test meant to enter.
  await page.locator('#editor .monaco-editor').first().click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.evaluate((text) => monaco.editor.getEditors()[0].trigger('keyboard', 'paste', { text }), code);
  assert.equal(await editorText(), code, 'the editor holds exactly the code the test entered');
};
const editorText = () => page.evaluate(() => monaco.editor.getEditors()[0].getModel().getValue());

try {
  await page.goto(app.url);
  await page.waitForFunction(() => window.sutdolReady === true);
  // A new learner sees the clean IDE welcome screen with CLI/tool status and sidebar track.
  assert.equal(await page.locator('#welcome').isVisible(), true);
  assert.equal(await page.locator('#editor-area').isVisible(), false);
  const fits = () => page.evaluate(() => ({
    page: document.documentElement.scrollWidth <= innerWidth,
    settings: document.querySelector('#btn-settings').getBoundingClientRect().right <= innerWidth,
  }));
  assert.deepEqual(await fits(), { page: true, settings: true });
  // The sidebar holds the track of one category (언어 학습 first); the plain list is its other tab.
  assert.equal(await page.locator('#track-category').inputValue(), 'learn');
  assert.match(await page.locator('#track-progress').innerText(), /0\/14 단원 완료/);
  await page.locator('.side-tabs button', { hasText: '문제' }).click();
  await page.getByText('아직 문제가 없습니다.').waitFor();
  assert.match(await page.locator('#welcome-status').innerText(), /Claude Code\s+9\.9\.9 \(fake claude\)/);
  await shot('welcome');

  // --- create a Python problem; the first AI reply is bad and must be retried behind the scenes
  await script(fx.pyBadReference, fx.pyGood);
  await page.locator('#btn-new').click();
  await page.locator('#new-language button', { hasText: 'Python' }).click();
  await page.locator('#new-difficulty button', { hasText: '입문' }).click();
  await page.locator('#new-chips button', { hasText: '리스트' }).click();
  assert.equal(await page.locator('#new-topic').inputValue(), '리스트');
  await shot('new-problem-dialog');
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#tabs .tab.active', { hasText: 'solution.py' }).waitFor();
  assert.equal(await page.locator('#dlg-new').evaluate((d) => d.open), false);
  assert.equal((await calls()).length, 2, 'bad first reply was retried');
  assert.match((await calls())[0].prompt, /Topic: 리스트/);
  assert.match(await page.locator('#description').innerText(), /두 수의 합/);
  assert.match(await page.locator('#description').innerHTML(), /<pre><code>add\(1, 2\)/);
  assert.equal(await editorText(), JSON.parse(fx.pyGood).starter_code);
  assert.equal(await page.locator('#problem-list li').count(), 1);
  const html = await page.content();
  assert.ok(!html.includes(fx.HIDDEN_MARK) && !html.includes(fx.REF_MARK), 'hidden parts are not in the page');
  await shot('problem-open');

  // --- run the untouched starter: public test fails, message is visible
  await page.getByRole('button', { name: '▶ 실행' }).click();
  await page.locator('#panel-results .verdict.bad').waitFor();
  assert.match(await page.locator('#panel-results').innerText(), /공개 테스트 0\/1 통과/);
  assert.match(await page.locator('#panel-results').innerText(), /AssertionError: None != 3/);

  // --- a solution that only satisfies the public example: run is green, grading is not
  await typeSolution('def add(a, b):\n    return 3 if (a, b) == (1, 2) else 0\n');
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.locator('#panel-results .verdict.ok').waitFor();
  assert.match(await page.locator('#panel-results').innerText(), /공개 테스트 통과 1\/1/);
  await script('## 총평\n숨은 테스트에서 **틀렸습니다**.\n\n## 고칠 점\n`add(-1, -2)`를 생각해 보세요.');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await page.locator('#panel-results .verdict.bad').waitFor();
  assert.match(await page.locator('#panel-results').innerText(), /채점 1\/3 통과/);
  assert.match(await page.locator('#panel-results').innerText(), /숨은 테스트/);
  assert.match(await page.locator('#st-result').innerText(), /최근 제출 1\/3/);
  assert.equal(await page.locator('#problem-list .p-state.tried').count(), 1);
  await shot('graded-wrong');
  // the automatic review arrives in its tab
  await page.locator('.panel-tabs button', { hasText: 'AI 리뷰' }).click();
  await page.locator('#panel-review strong', { hasText: '틀렸습니다' }).waitFor();
  assert.match((await calls())[0].prompt, /1\/3 passed/);
  await shot('review');

  // --- correct solution: solved everywhere
  await typeSolution('def add(a, b):\n    return a + b\n');
  await script('## 총평\n정확합니다.');
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok').waitFor();
  assert.match(await page.locator('#panel-results').innerText(), /통과! 3\/3/);
  assert.match(await page.locator('#st-result').innerText(), /✓ 해결 · 제출 2회/);
  assert.equal(await page.locator('#problem-list .p-state.solved').count(), 1);
  await shot('graded-right');

  // --- hints open one at a time; the question box sends the current code
  await page.getByRole('button', { name: /힌트 보기 \(0\/3\)/ }).click();
  await page.locator('#hint-list li').first().waitFor();
  assert.equal(await page.locator('#hint-list li').count(), 1);
  await script('`return`을 확인해 보세요.');
  await page.locator('.panel-tabs button', { hasText: '질문' }).click();
  // Enter sends; Shift+Enter breaks the line; the Enter that ends a Hangul composition does neither
  await page.locator('#ask-input').click();
  await page.keyboard.type('왜 None이');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('나오죠?');
  assert.equal(await page.locator('#ask-input').inputValue(), '왜 None이\n나오죠?');
  await page.locator('#ask-input').evaluate((t) => t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })));
  assert.equal(await page.locator('#chat .q').count(), 0, 'nothing is sent while a syllable is being composed');
  await page.keyboard.press('Enter');
  await page.locator('#chat .md code', { hasText: 'return' }).waitFor();
  assert.equal(await page.locator('#ask-input').inputValue(), '');
  const askCall = (await calls()).at(-1);
  assert.match(askCall.prompt, /왜 None이\n나오죠\?/);
  assert.match(askCall.prompt, /return a \+ b/);

  // --- drag over a part of the description: a button offers to ask about just that part
  const noLigatures = async (selector) => assert.equal(
    await page.locator(selector).first().evaluate((e) => getComputedStyle(e).fontVariantLigatures), 'none', `${selector} draws code character by character`);
  await noLigatures('#description code');
  await noLigatures('#description pre code');
  await noLigatures('#chat .q');
  await noLigatures('#ask-input');
  assert.equal(await page.locator('#sel-ask').isVisible(), false);
  const word = await page.locator('#description code').first().boundingBox();
  await page.mouse.move(word.x + 1, word.y + word.height / 2);
  await page.mouse.down();
  await page.mouse.move(word.x + word.width - 1, word.y + word.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.locator('#sel-ask').waitFor();
  assert.deepEqual(
    await page.locator('#sel-ask button[data-sel-action]').allInnerTexts(),
    ['질문하기', '메모', '바로 출제', '요청 추가'],
    'selection menu offers all four actions in spec order',
  );
  await shot('select-to-ask');
  await page.locator('#sel-ask button[data-sel-action="ask"]').click();
  assert.equal(await page.locator('#sel-ask').isVisible(), false);
  assert.equal(await page.locator('#ask-quote-label').innerText(), '선택한 부분 · 문제 설명');
  assert.equal(await page.locator('#ask-quote-text').innerText(), 'add(a, b)');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'ask-input', 'the cursor is in the question box');
  await script('`add`는 함수 이름입니다.');
  await page.keyboard.press('Enter'); // no question typed: the default one goes out
  await page.locator('#chat .md.a', { hasText: '함수 이름' }).waitFor();
  const selCall = (await calls()).at(-1);
  assert.match(selCall.prompt, /selected, in the problem description\n```\nadd\(a, b\)\n```/);
  assert.match(selCall.prompt, /선택한 부분이 무슨 뜻인지 설명해 주세요/);
  assert.match(selCall.prompt, /Earlier in this conversation\nLearner: 왜 None이\n나오죠\?/);
  assert.equal(await page.locator('#chat .q-sel pre').innerText(), 'add(a, b)');
  assert.equal(await page.locator('#ask-quote').isVisible(), false, 'the quote is used up');
  await shot('asked-about-selection');

  // --- the same from the editor: double-click a word, press the button; and the quote can be dropped
  await page.locator('#editor .view-line').first().dblclick({ position: { x: 12, y: 8 } });
  await page.locator('#sel-ask').waitFor();
  await page.locator('#sel-ask button[data-sel-action="ask"]').click();
  assert.equal(await page.locator('#ask-quote-label').innerText(), '선택한 부분 · 내 코드');
  assert.equal(await page.locator('#ask-quote-text').innerText(), 'def');
  await page.locator('#ask-quote-clear').click();
  assert.equal(await page.locator('#ask-quote').isVisible(), false);
  // the editor's own menu entry (Alt+Q) does the same with a keyboard selection
  await page.evaluate(() => {
    const ed = monaco.editor.getEditors().find((e) => e.getModel()?.getValue().includes('def add'));
    ed.setSelection(new monaco.Range(2, 5, 2, 11));
    ed.trigger('test', 'sutdol.askSelection');
  });
  assert.equal(await page.locator('#ask-quote-text').innerText(), 'return');
  await page.locator('#ask-input').fill('이게 뭐죠?');
  await script('값을 돌려줍니다.');
  await page.getByRole('button', { name: '보내기' }).click();
  await page.locator('#chat .md.a', { hasText: '값을 돌려줍니다' }).waitFor();
  assert.match((await calls()).at(-1).prompt, /selected, in the learner's code\n```\nreturn\n```/);
  // a plain click anywhere takes the offer away, and Esc restores focus to the editor
  await page.locator('#editor .view-line').first().dblclick({ position: { x: 12, y: 8 } });
  await page.locator('#sel-ask').waitFor();
  await page.locator('#sel-ask button[data-sel-action="ask"]').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.selAction), 'memo', 'arrow key moves selection menu focus');
  await page.keyboard.press('Escape');
  await page.locator('#sel-ask').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('#editor')), true, 'Esc returns focus to Monaco editor');

  await page.locator('#editor .view-line').first().dblclick({ position: { x: 12, y: 8 } });
  await page.locator('#sel-ask').waitFor();
  await page.locator('#description h1').click();
  await page.locator('#sel-ask').waitFor({ state: 'hidden' });

  // F05: opening custom derivation attaches source + quote, locks count to 1, and removing source reverts cleanly while keeping condition
  await page.locator('#editor .view-line').first().dblclick({ position: { x: 12, y: 8 } });
  await page.locator('#sel-ask').waitFor();
  await page.locator('#sel-ask button[data-sel-action="custom"]').click();
  await page.locator('#new-derivation').waitFor();
  assert.equal(await page.locator('#new-count button', { hasText: '3개' }).isDisabled(), true);
  await page.locator('#new-note').fill('빈 입력 처리만');
  await page.locator('#new-derivation .d-remove').click();
  await page.locator('#new-derivation').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#new-count button', { hasText: '3개' }).isDisabled(), false, 'removing last source unlocks multi-count');
  assert.equal(await page.locator('#new-note').inputValue(), '빈 입력 처리만', 'removing last source preserves condition');
  await page.locator('#new-note').fill('');
  await page.locator('#new-cancel').click();

  // --- the answer appears only after asking for it
  assert.equal(await page.locator('#tabs .tab').count(), 2);
  await page.getByRole('button', { name: '정답 보기' }).click();
  await page.locator('#tabs .tab.active', { hasText: '정답 풀이' }).waitFor();
  assert.match(await editorText(), new RegExp(fx.REF_MARK));
  await page.locator('#tabs .tab', { hasText: 'test_public.py' }).click();
  assert.match(await editorText(), /class PublicTests/);
  await page.locator('#tabs .tab', { hasText: 'solution.py' }).click();

  // --- edits survive a reload (autosave), and the same problem reopens
  await typeSolution('def add(a, b):\n    return a + b  # saved\n');
  await page.locator('#st-saved', { hasText: '저장됨' }).waitFor();
  await page.reload();
  await page.waitForFunction(() => window.sutdolReady === true);
  await page.locator('#tabs .tab.active', { hasText: 'solution.py' }).waitFor();
  assert.match(await editorText(), /# saved/);
  assert.match(await page.locator('#panel-results').innerText(), /통과! 3\/3/);
  assert.equal(await page.locator('#hint-list li').count(), 1);
  assert.equal(await page.locator('#tabs .tab').count(), 3, 'revealed answer stays revealed');

  // --- Rust through Codex: compile error is shown as such, then solved
  await script(fx.rustGood);
  await page.getByRole('button', { name: '+ 새 문제' }).click();
  await page.locator('#new-language button', { hasText: 'Rust' }).click();
  await page.locator('#new-provider').selectOption('codex');
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#tabs .tab.active', { hasText: 'solution.rs' }).waitFor();
  assert.equal((await calls())[0].cli, 'codex');
  assert.equal(await page.locator('#problem-list li').count(), 2);
  await page.getByRole('button', { name: '설정' }).click();
  await page.locator('#set-auto-review').uncheck();
  await page.locator('#form-settings').getByRole('button', { name: '저장' }).click();
  await typeSolution('pub fn largest(xs: &[i32]) -> Option<i32> {\n    xs.iter().copied().max(\n}\n');
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.bad', { hasText: '컴파일 오류' }).waitFor();
  assert.match(await page.locator('#panel-results').innerText(), /solution\.rs:/);
  assert.match(await page.locator('#st-result').innerText(), /최근 제출 컴파일 오류/);
  await shot('rust-compile-error');
  await typeSolution('pub fn largest(xs: &[i32]) -> Option<i32> {\n    xs.iter().copied().max()\n}\n');
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok').waitFor();
  assert.match(await page.locator('#panel-results').innerText(), /통과! 3\/3/);
  // auto review is off: the review tab offers the button and no AI call was made for these two submits
  await page.locator('.panel-tabs button', { hasText: 'AI 리뷰' }).click();
  await page.getByRole('button', { name: 'AI 리뷰 받기' }).waitFor();
  assert.equal((await calls()).length, 1, 'only the generation call');
  await shot('rust-solved');

  // --- Antigravity (agy) provider + in-app logout & login
  await script(JSON.stringify({ ...JSON.parse(fx.pyGood), title: 'agy 테스트 문제' }));
  await page.getByRole('button', { name: '+ 새 문제' }).click();
  await page.locator('#new-language button', { hasText: 'Python' }).click();
  await page.locator('#new-provider').selectOption('agy');
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#tabs .tab.active', { hasText: 'solution.py' }).waitFor();
  assert.equal((await calls())[0].cli, 'agy');
  // switch active provider to agy, log out in settings, see header login button, and log back in via code mode
  await page.locator('#sel-provider').selectOption('agy');
  await page.getByRole('button', { name: '설정' }).click();
  await page.locator('#settings-status .status-line[data-provider="agy"] button', { hasText: '로그아웃' }).click();
  await page.locator('#btn-auth', { hasText: 'Antigravity 로그인' }).waitFor();
  await page.locator('#form-settings').getByRole('button', { name: '저장' }).click();
  await writeFile(join(aiDir, 'auth-script.json'), JSON.stringify({ mode: 'code', expectCode: 'E2E-CODE' }));
  await page.locator('#btn-auth').click();
  await page.locator('#dlg-login #login-code').waitFor();
  await page.locator('#login-code').fill('E2E-CODE');
  await page.getByRole('button', { name: '코드 전송' }).click();
  await page.locator('#login-status.ok', { hasText: 'Antigravity 로그인 완료' }).waitFor();
  await page.locator('#login-close').click();
  await page.locator('#btn-auth').waitFor({ state: 'hidden' });
  await page.locator('#problem-list li', { hasText: 'agy 테스트 문제' }).hover();
  await page.locator('#problem-list li', { hasText: 'agy 테스트 문제' }).locator('.p-del').click();
  await page.waitForFunction(() => document.querySelectorAll('#problem-list li').length === 2);

  // --- switching problems keeps each one's code; deleting removes it
  await page.locator('#problem-list li', { hasText: '두 수의 합' }).click();
  await page.locator('#tabs .tab.active', { hasText: 'solution.py' }).waitFor();
  assert.match(await editorText(), /# saved/);
  await page.locator('#problem-list li', { hasText: '최댓값 찾기' }).hover();
  await page.locator('#problem-list li', { hasText: '최댓값 찾기' }).locator('.p-del').click();
  await page.waitForFunction(() => document.querySelectorAll('#problem-list li').length === 1);

  // --- a failing AI call tells the learner what the CLI said
  await script('__FAIL__');
  await page.getByRole('button', { name: '+ 새 문제' }).click();
  await page.locator('#new-provider').selectOption('claude');
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#new-error', { hasText: 'Not logged in' }).waitFor();
  await shot('ai-error');

  await page.locator('#new-cancel').click();

  // === bug fixing: the editor starts with the buggy code; the explanation appears once fixed
  const listCount = () => page.locator('#problem-list li').count();
  const before = await listCount();
  await script(fx.fixGood);
  await page.getByRole('button', { name: '+ 새 문제' }).click();
  await page.locator('#new-kind button', { hasText: '버그 고치기' }).click();
  assert.match(await page.locator('#new-kind-help').innerText(), /버그가 있는 코드/);
  await page.locator('#new-language button', { hasText: 'Python' }).click();
  await page.locator('#new-size button', { hasText: '짧게' }).click();
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#description h1', { hasText: '양수 세기' }).waitFor();
  assert.match((await calls())[0].prompt, /exactly ONE bug/);
  assert.equal(await editorText(), JSON.parse(fx.fixGood).starter_code);
  assert.equal(await page.locator('#bug-box').isVisible(), false);
  assert.equal(await page.locator('#problem-list li.active .kind-tag').innerText(), '버그');
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.bad', { hasText: '채점 3/4 통과' }).waitFor();
  assert.ok(!(await page.content()).includes(fx.BUG_MARK), 'the bug explanation is not in the page before solving');
  await typeSolution(JSON.parse(fx.fixGood).starter_code.replace('>=', '>'));
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok', { hasText: '통과! 4/4' }).waitFor();
  await page.locator('#bug-box', { hasText: fx.BUG_MARK }).waitFor();
  assert.match(await editorText(), /if x > 0/, 'solving does not overwrite the editor');
  await shot('bug-fixed');

  // === audit: an AI report against its diff
  await script(fx.auditGood);
  await page.getByRole('button', { name: '+ 새 문제' }).click();
  await page.locator('#new-kind button', { hasText: 'AI 보고 검증' }).click();
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#tabs .tab.active', { hasText: '변경 내용 (diff)' }).waitFor();
  await page.locator('#diff .monaco-diff-editor').waitFor();
  const diffSides = () => page.evaluate(() => { const m = monaco.editor.getDiffEditors()[0].getModel(); return [m.original.getValue(), m.modified.getValue()]; });
  assert.deepEqual(await diffSides(), [JSON.parse(fx.auditGood).before_code, JSON.parse(fx.auditGood).after_code]);
  await page.waitForFunction(() => monaco.editor.getDiffEditors()[0].getLineChanges()?.length > 0);
  assert.match(await page.locator('#report').innerText(), /요청하신 세 가지를 모두 반영했습니다/);
  assert.match(await page.locator('#description').innerText(), /개발자의 요청/);
  assert.equal(await page.locator('#tab-results').innerText(), '판정');
  assert.equal(await page.getByRole('button', { name: '▶ 실행' }).isDisabled(), true);
  assert.equal(await page.locator('.claim').count(), 3);
  assert.ok(!(await page.content()).includes(fx.AUDIT_MARK), 'the truth is not in the page');
  await shot('audit-open');
  // cannot grade until every claim has a verdict
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#toast', { hasText: '모든 주장에 사실/거짓을 골라 주세요' }).waitFor();
  // believe the whole report: one right, and it does not say which
  for (const n of [1, 2, 3]) await page.locator(`.claim[data-claim="${n}"] .seg button`, { hasText: '사실' }).click();
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.bad', { hasText: '3개 중 1개를 맞게 판정했습니다' }).waitFor();
  assert.equal(await page.locator('.truth').count(), 0);
  assert.equal(await page.locator('.claim.right, .claim.wrong').count(), 0);
  assert.ok(!(await page.content()).includes(fx.AUDIT_MARK));
  // change two verdicts, give a reason; they are saved as a draft and survive a reload
  await page.locator('.claim[data-claim="1"] .seg button', { hasText: '거짓' }).click();
  await page.locator('.claim[data-claim="1"] textarea').fill('None만 검사하고 빈 리스트는 안 본다');
  await page.locator('.claim[data-claim="3"] .seg button', { hasText: '거짓' }).click();
  await page.locator('#st-saved', { hasText: '저장됨' }).waitFor();
  await page.reload();
  await page.waitForFunction(() => window.sutdolReady === true);
  await page.locator('#tabs .tab.active', { hasText: '변경 내용 (diff)' }).waitFor();
  assert.equal(await page.locator('.claim[data-claim="1"] textarea').inputValue(), 'None만 검사하고 빈 리스트는 안 본다');
  assert.deepEqual(await page.locator('.claim .seg button[aria-pressed=true]').allInnerTexts(), ['거짓', '사실', '거짓']);
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok', { hasText: '모든 주장을 맞게 판정했습니다 (3/3)' }).waitFor();
  assert.equal(await page.locator('.claim.right').count(), 3);
  assert.match(await page.locator('.claim[data-claim="1"]').innerText(), /실제: 거짓[\s\S]*내 근거: None만 검사[\s\S]*test_claim_1[\s\S]*실패[\s\S]*ZeroDivisionError/);
  assert.match(await page.locator('.claim[data-claim="2"]').innerText(), /실제: 사실[\s\S]*test_claim_2[\s\S]*통과/);
  await page.locator('#tabs .tab', { hasText: '올바른 구현' }).click();
  assert.match(await editorText(), /if not xs/);
  assert.equal(await page.locator('#diff').isVisible(), false);
  await page.locator('#tabs .tab', { hasText: '변경 내용 (diff)' }).click();
  assert.equal(await page.locator('#diff').isVisible(), true);
  assert.equal(await page.locator('#problem-list li.active .p-state.solved').count(), 1);
  await shot('audit-solved');
  // going back to a code problem brings the editor back, with that problem's code
  await page.locator('#problem-list li', { hasText: '양수 세기' }).click();
  await page.locator('#tabs .tab.active', { hasText: 'solution.py' }).waitFor();
  assert.equal(await page.locator('#editor').isVisible(), true);
  assert.equal(await page.locator('#diff').isVisible(), false);
  assert.match(await editorText(), /if x > 0/);
  assert.equal(await page.locator('#tab-results').innerText(), '테스트 결과');
  assert.equal(await page.getByRole('button', { name: '▶ 실행' }).isDisabled(), false);

  // === several short problems at once: the first opens, the rest arrive in the background
  await script(fx.pyGood);
  await page.getByRole('button', { name: '+ 새 문제' }).click();
  await page.locator('#new-kind button', { hasText: '구현' }).click();
  await page.locator('#new-size button', { hasText: '짧게' }).click();
  await page.locator('#new-count button', { hasText: '3개' }).click();
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#description h1', { hasText: '두 수의 합' }).waitFor();
  await page.waitForFunction((n) => document.querySelectorAll('#problem-list li').length === n && document.querySelector('#gen-status').hidden, before + 2 + 3);
  assert.equal((await calls()).length, 3);
  assert.match((await calls())[2].prompt, /Exactly one function/, 'every problem of the set is short');

  // === project: one file, stage after stage; each stage is graded against all stages so far
  await script(fx.projGood);
  await page.getByRole('button', { name: '+ 새 문제' }).click();
  await page.locator('#new-kind button', { hasText: '프로젝트' }).click();
  await page.locator('#new-language button', { hasText: 'Python' }).click();
  await page.locator('#new-size button', { hasText: '짧게 (3단계)' }).click();
  assert.equal(await page.locator('#new-count button', { hasText: '3개' }).isDisabled(), true, 'one project at a time');
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#description h1', { hasText: '작은 재고 관리' }).waitFor();
  assert.match((await calls())[0].prompt, /built in 3 stages/);
  assert.equal(await page.locator('.stages h3').innerText(), '단계 1/3');
  assert.deepEqual(await page.locator('.stage').evaluateAll((n) => n.map((e) => e.className)), ['stage current', 'stage later', 'stage later']);
  assert.ok(!(await page.content()).includes(fx.LATER_MARK), 'the text of a later stage is not in the page');
  assert.match(await page.locator('#st-lang').innerText(), /프로젝트 1\/3단계/);
  await script('리뷰입니다.');
  await typeSolution(fx.invFile(['add']));
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok', { hasText: '1단계 통과! 3/3 — 다음 단계가 열렸습니다' }).waitFor();
  await page.locator('.stage.current', { hasText: '2. 출고' }).waitFor();
  assert.equal(await page.locator('.stages h3').innerText(), '단계 2/3');
  assert.equal(await page.locator('#btn-hint').innerText(), '힌트 보기 (0/2)');
  await page.locator('#tabs .tab', { hasText: 'test_public.py' }).click();
  assert.match(await page.evaluate(() => monaco.editor.getEditors()[0].getModel().getValue()), /class P2/, 'the tests tab shows the new stage');
  await page.locator('#tabs .tab', { hasText: 'solution.py' }).click();
  // doing stage 2 while breaking stage 1 fails, and the result says which stage broke
  await typeSolution(fx.invFile(['add', 'remove'], { add: '    return dict(stock)\n', remove: '    if stock.get(name, 0) < qty:\n        raise ValueError(name)\n    out = dict(stock)\n    out[name] -= qty\n    return out\n' }));
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.bad').waitFor();
  assert.match(await page.locator('#panel-results').innerText(), /1단계 · 숨은 테스트[\s\S]*✗/);
  assert.equal(await page.locator('.stages h3').innerText(), '단계 2/3');
  await shot('project-regression');
  await typeSolution(fx.invFile(['add', 'remove']));
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok', { hasText: '2단계 통과!' }).waitFor();
  await typeSolution(fx.invFile(['add', 'remove', 'total']));
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok', { hasText: '프로젝트 완성! 9/9' }).waitFor();
  assert.equal(await page.locator('.stages h3').innerText(), '단계 3/3 · 완성');
  assert.equal(await page.locator('.stage.done').count(), 3);
  assert.match(await page.locator('#st-result').innerText(), /✓ 해결/);
  await page.locator('.side-tabs button', { hasText: '문제' }).click();
  assert.equal(await page.locator('#problem-list li.active .p-state.solved').count(), 1);
  await shot('project-done');

  // === splitting a long function: the code works already; it is solved only when the parts exist and work alone
  await script(fx.splitGood);
  await page.locator('#btn-new').click();
  await page.locator('#new-kind button', { hasText: '함수 쪼개기' }).click();
  assert.match(await page.locator('#new-kind-help').innerText(), /하나씩 따로 불러/);
  await page.locator('#new-language button', { hasText: 'Python' }).click();
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#description h1', { hasText: '점수 보고서 나누기' }).waitFor();
  assert.match(await page.locator('#st-lang').innerText(), /함수 쪼개기/);
  await page.getByRole('button', { name: '▶ 실행' }).click();
  await page.locator('#panel-results .verdict.ok').waitFor();
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.bad').waitFor();
  assert.match(await page.locator('#panel-results').innerText(), /parse_scores/);
  assert.match(await page.locator('#st-result').innerText(), /3\/7/, 'the behaviour tests pass, the tests of the parts do not');
  await typeSolution(fx.splitReference);
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok').waitFor();
  assert.match(await page.locator('#st-result').innerText(), /✓ 해결/);
  await page.locator('.side-tabs button', { hasText: '문제' }).click();
  assert.equal(await page.locator('#problem-list li.active .kind-tag').innerText(), '쪼개기');
  await shot('split-solved');

  // === writing tests: the editor holds the learner's tests, the read-only tab the code they are about
  await script(fx.pinGood);
  await page.locator('#btn-new').click();
  await page.locator('#new-kind button', { hasText: '안전망 테스트 쓰기' }).click();
  assert.match(await page.locator('#new-kind-help').innerText(), /코드가 아니라 테스트를/);
  await page.locator('#new-size button', { hasText: '짧게' }).click();
  await page.getByRole('button', { name: '문제 만들기', exact: true }).click();
  await page.locator('#description h1', { hasText: '등급 함수에 안전망 치기' }).waitFor();
  assert.deepEqual(await page.locator('#tabs .tab').allInnerTexts(), ['test_mine.py', 'solution.py (읽기 전용)']);
  assert.equal(await editorText(), JSON.parse(fx.pinGood).starter_code);
  await page.locator('#tabs .tab', { hasText: 'solution.py' }).click();
  await page.locator('#editor .view-lines', { hasText: 'def grade(score)' }).waitFor();
  await page.locator('#tabs .tab', { hasText: 'test_mine.py' }).click();
  await page.getByRole('button', { name: '▶ 실행' }).click();
  await page.locator('#panel-results .verdict.ok', { hasText: '내 테스트 통과 1/1 — 이제 ✓ 채점을 눌러 변형을 잡는지 보세요' }).waitFor();
  assert.match(await page.locator('#panel-results').innerText(), /내 테스트 \(원래 코드에서\)/);
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.bad').waitFor();
  const pinResults = await page.locator('#panel-results').innerText();
  assert.match(pinResults, /변형 잡기/);
  assert.match(pinResults, /변형 2[\s\S]*B의 경계값/);
  assert.equal(await page.locator('#bug-box').isVisible(), false, 'the altered versions stay unseen');
  await typeSolution(fx.pinFullTests);
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok').waitFor();
  await page.locator('#bug-box').waitFor();
  assert.equal(await page.locator('#bug-title').innerText(), '테스트가 잡아야 했던 변형');
  assert.match(await page.locator('#bug-summary').innerText(), /변형 4 — B 아래쪽/);
  await shot('pin-solved');

  // === curriculum: next step is made for the unit, and solving it advances the track
  await page.locator('.side-tabs button', { hasText: '진도표' }).click();
  assert.equal(await page.locator('.unit').count(), 14);
  assert.equal(await page.locator('.unit.current .u-title').innerText(), '값, 변수, 산술');
  // a title longer than the sidebar: the step label must stay on one line next to it
  await script(JSON.stringify({ ...JSON.parse(fx.pyGood), title: '두 수의 합을 구해서 돌려주는 함수를 처음부터 끝까지 만들어 보기' }));
  await page.getByRole('button', { name: '다음 문제 ▶' }).click();
  await page.locator('.unit.current .step[data-step="0"].tried').waitFor();
  assert.equal(await page.locator('#welcome').isVisible(), false);
  const labelHeight = (i) => page.locator(`.unit.current .step[data-step="${i}"] .s-label`).evaluate((e) => e.getBoundingClientRect().height);
  assert.equal(await labelHeight(0), await labelHeight(1), 'a long problem title does not wrap the step label');
  const trackCall = (await calls())[0].prompt;
  assert.match(trackCall, /Curriculum unit: "값, 변수, 산술"/);
  assert.match(trackCall, /this is the first unit/);
  assert.match(await page.locator('.unit.current .step[data-step="0"]').innerText(), /짧은 구현\s*— 두 수의 합/);
  await page.getByRole('button', { name: '이어서 풀기 ▶' }).waitFor();
  await typeSolution('def add(a, b):\n    return a + b\n');
  await page.getByRole('button', { name: '✓ 채점' }).click();
  await page.locator('#panel-results .verdict.ok').waitFor();
  await page.locator('.unit.current .step[data-step="0"].solved').waitFor();
  assert.equal(await page.locator('.unit.current .u-count').innerText(), '1/2', '언어 학습 shows the unit\'s two implement steps, not its fix step');
  assert.equal(await page.locator('.unit.current .step').count(), 2);
  // --- the next step has a problem made ahead: it opens at once, without the AI
  await script('__FAIL__');
  assert.equal(await page.locator('.unit.current .step[data-step="1"] .step-main').getAttribute('title'), '눌러서 이 단계의 문제를 엽니다');
  await page.getByRole('button', { name: '다음 문제 ▶' }).click();
  await page.locator('#description h1', { hasText: '미리 만든 문제' }).waitFor();
  await assert.rejects(calls(), /ENOENT/, 'no AI call for a ready-made problem');
  await page.locator('.unit.current .step[data-step="1"].tried').waitFor();
  // the Rust track is separate
  await page.locator('#track-language button', { hasText: 'Rust' }).click();
  assert.equal(await page.locator('.unit').count(), 16);
  assert.match(await page.locator('#track-progress').innerText(), /0\/16 단원 완료/);
  await shot('curriculum');
  await page.locator('#track-language button', { hasText: 'Python' }).click();

  // === sidebar category switching keeps the IDE open
  await page.locator('#track-category').selectOption('review');
  assert.equal(await page.locator('#units .unit.flat').count(), 10);
  assert.match(await page.locator('#track-progress').innerText(), /0\/10 해결/);
  await page.locator('#track-category').selectOption('fix');
  await script(fx.fixGood);
  await page.locator('#units .unit.flat.current .step-main').click();
  await page.locator('#units .unit.flat.current .step[data-step="2"].tried').waitFor();
  await page.locator('#description h1', { hasText: '양수 세기' }).waitFor();
  assert.match((await calls())[0].prompt, /Curriculum unit: "값, 변수, 산술"/);
  assert.equal(await page.locator('#track-category').inputValue(), 'fix');

  // reloading opens right back into the IDE (even when localStorage was cleared)
  await page.evaluate(() => { localStorage.clear(); localStorage.setItem('dojo:side', 'list'); });
  await page.reload();
  await page.waitForFunction(() => window.sutdolReady === true);
  assert.equal(await page.locator('.side-tabs button.active').innerText(), '문제');
  assert.equal(await page.locator('#editor-area').isVisible(), true);
  assert.equal(await page.title(), '숫돌');
  assert.equal(await page.locator('.brand').innerText(), '숫돌');

  assert.deepEqual(problems, [], 'no page errors, console errors or failed requests');
  console.log('e2e: all steps passed');
} catch (e) {
  if (shots) await page.screenshot({ path: join(shots, 'FAILED.png') }).catch(() => {});
  console.error('page problems:', problems);
  throw e;
} finally {
  await browser.close();
  await app.close();
  await rm(aiDir, { recursive: true, force: true });
  await rm(dataDir, { recursive: true, force: true });
  await rm(bankDir, { recursive: true, force: true });
}
