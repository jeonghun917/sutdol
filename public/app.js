import { md } from '/md.js';
import {
  SELECTION_LIMIT,
  DERIVE_TOPIC_LIMIT,
  DERIVE_NOTE_LIMIT,
  COMBINE_MIN,
  COMBINE_MAX,
  SOURCE_LABELS,
  DERIVATION_MODE_LABELS,
  normalizeMonacoRange,
  validateSelection,
  deriveDefaults,
  buildProblemRequest,
  checkLengthLimits,
} from '/linked.js';
import { createNotesUI } from '/notes-ui.js';
import { createGraphUI } from '/graph-ui.js';
import { createTaggingUI } from '/tagging-ui.js';
import { createUnifiedNotesUI } from '/unified-notes-ui.js';

const $ = (id) => document.getElementById(id);
const TOKEN = document.querySelector('meta[name=sutdol-token]').content;
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'html') n.innerHTML = v; // only ever fed md() output, which escapes its input
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid);
  return n;
};
// `dojo:` is the prefix from before the app was renamed: what was remembered then still counts.
const stored = (key, fallback) => localStorage.getItem(`sutdol:${key}`) ?? localStorage.getItem(`dojo:${key}`) ?? fallback;
const remember = (key, value) => localStorage.setItem(`sutdol:${key}`, value);

const initialSide = (() => {
  const s = stored('side', 'track');
  return s === 'track' || s === 'list' || s === 'notes' ? s : 'track';
})();

const S = {
  state: null, problem: null, tab: 'solution', view: null, // view: { kind: 'run' | 'submit', result }
  centerView: 'problem', // 'problem' | 'note' | 'graph'
  lastNonGraphSide: initialSide,
  problemSnap: null,
  notes: [],
  graph: null,
  settings: { provider: 'claude', models: { claude: '', agy: '', codex: '' }, autoReview: true },
  login: { provider: null, mode: 'browser', seq: 0, timer: null, data: null },
  busy: new Set(), editor: null, diff: null, models: {}, openSeq: 0, saveTimer: null, dirty: false,
  originDecorations: [],
  reviewing: null, reviewError: '',
  side: initialSide, trackLang: stored('trackLang', ''),
  category: stored('category', 'learn'),
  draft: { kind: 'implement', language: 'python', difficulty: 'beginner', size: 'normal', count: 1 },
  derivation: null, // { mode, sources, selection, notePreview } when #dlg-new has attached sources
  combineMode: false,
  combineIds: [],
  gen: null, // { done, total, stage, derived?, jobId?, spec? } while problems are being made
  genBanner: null, // { state: 'done' | 'error', problem?, message?, spec?, jobId?, status?, needsAuth?, provider? }
  askSel: null, // { text, source }: the part of the screen the next question is about
};

let notesUI = null;
let graphUI = null;
let taggingUI = null;
let unifiedNotesUI = null;

const TOPICS = {
  python: ['문자열', '리스트', '딕셔너리', '집합', '재귀', '정렬', '클래스', '제너레이터', '예외 처리', '이분 탐색', '스택/큐', '동적 계획법'],
  rust: ['소유권과 빌림', '구조체와 impl', 'enum과 match', 'Option/Result', '트레이트', '반복자', '제네릭', '라이프타임', 'String과 &str', 'Vec/HashMap', '에러 처리', '스마트 포인터'],
};
const KIND_HELP = {
  implement: '설명을 읽고 함수를 구현해 테스트를 통과시킵니다.',
  fix: '멀쩡해 보이지만 버그가 있는 코드를 받아 고칩니다.',
  audit: 'AI가 쓴 완료 보고와 실제 변경(diff)을 비교해, 보고와 다르게 구현된 곳을 찾습니다.',
  split: '잘 돌아가는 긴 함수를 받아, 동작은 그대로 두고 정해진 작은 함수들로 나눕니다. 숨은 테스트가 나눈 함수를 하나씩 따로 불러 봅니다.',
  pure: '한 번 부르면 맞지만, 두 번 부르거나 순서를 바꾸면 답이 달라지는 코드를 받습니다. 함수 밖에 남는 상태를 찾아 없앱니다.',
  extend: '잘 돌아가는 코드에 새 요구 하나를 넣습니다. 전에 되던 것은 그대로 되어야 합니다. 풀고 나면 왜 여러 곳을 고쳐야 했는지 돌아봅니다.',
  pin: '코드가 아니라 테스트를 씁니다. 내 테스트가 원래 코드에서는 통과하고, 몰래 바꿔 둔 여러 변형에서는 실패해야 합니다.',
  project: '파일 하나짜리 작은 프로그램을 단계별로 만듭니다. 단계의 테스트를 통과하면 다음 단계가 열리고, 내 코드 위에 계속 쌓습니다. 한 번에 하나만 만들며 2–5분 걸립니다.',
};
const KIND_TAG = { fix: '버그', audit: '검증', project: '프로젝트', split: '쪼개기', pure: '상태', extend: '요구 추가', pin: '테스트' };
const AFTER_TITLE = { fix: '버그 해설', extend: '돌아보기', pin: '테스트가 잡아야 했던 변형' };
const isProject = () => S.problem?.kind === 'project';
const STATUS_LABEL = { pass: '', fail: '실패', error: '오류', timeout: '시간 초과', not_run: '실행 안 됨' };
const MARK = { pass: '✓', fail: '✗', error: '✗', timeout: '⏱', not_run: '–' };
const GROUP_LABEL = { public: '공개 테스트', hidden: '숨은 테스트', mine: '내 테스트 (원래 코드에서)', mutants: '변형 잡기' };
const isAudit = () => S.problem?.kind === 'audit';

// ---------- server ----------
async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method, headers: { 'x-sutdol-token': TOKEN, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    const err = new Error('서버에 연결할 수 없습니다. 터미널에서 sutdol가 실행 중인지 확인하세요.');
    err.status = 0;
    err.network = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `요청 실패 (${res.status})`);
    err.status = res.status;
    err.code = data.code || null;
    err.retryable = Boolean(data.retryable);
    err.runId = data.runId || null;
    err.data = data;
    throw err;
  }
  return data;
}

async function pollJob(jobId, onStage = () => {}) {
  let netRetries = 0;
  for (;;) {
    let j;
    try {
      j = await api('GET', `/api/jobs/${jobId}`);
      netRetries = 0;
    } catch (e) {
      if (e.network && netRetries < 3) {
        netRetries++;
        onStage('서버 연결을 다시 확인하는 중…');
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }
      if (e.status === 404) loadState().catch(() => {});
      e.jobId = jobId;
      throw e;
    }
    if (j.status === 'done') return j.result;
    if (j.status === 'error') {
      const err = new Error(j.error || '작업에 실패했습니다.');
      err.status = 500;
      err.fromJob = true;
      throw err;
    }
    onStage(j.stage);
    await new Promise((r) => setTimeout(r, 700));
  }
}

async function job(start, onStage = () => {}) {
  const { jobId } = await start;
  return pollJob(jobId, onStage);
}

const ai = () => ({ provider: S.settings.provider, model: S.settings.models[S.settings.provider] || '' });

let toastTimer;
function toast(message, kindOrOpts = 'error') {
  const opts = typeof kindOrOpts === 'string' ? { kind: kindOrOpts } : (kindOrOpts || {});
  const kind = opts.kind || 'error';
  $('toast-text').textContent = message;
  const act = $('toast-action');
  if (opts.actionLabel && opts.onAction) {
    act.textContent = opts.actionLabel;
    act.onclick = () => { $('toast').hidden = true; opts.onAction(); };
    act.hidden = false;
  } else {
    act.hidden = true;
    act.onclick = null;
  }
  $('toast').className = kind === 'info' ? 'info' : '';
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 8000);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message); } };

function setBusy(key, on, text = '') {
  if (on) S.busy.add(key); else S.busy.delete(key);
  const grading = S.busy.has('run') || S.busy.has('submit');
  const onProblem = S.centerView === 'problem' && !!S.problem;
  $('btn-run').disabled = !onProblem || grading || isAudit();
  $('btn-submit').disabled = !onProblem || grading;
  if (on || !S.busy.size) $('busy').textContent = on ? text : '';
}

const looksLikeAuthError = (msg) => /not logged in|authentication required|please run \/login|login|로그인/i.test(String(msg || ''));

function pickDefaultProvider(providers, saved) {
  if (saved && providers[saved]) return saved;
  const entries = Object.entries(providers);
  return entries.find(([, p]) => p.available && p.loggedIn === true)?.[0]
    || entries.find(([, p]) => p.available)?.[0]
    || 'claude';
}

// ---------- state, sidebar, status ----------
async function loadState() {
  S.state = await api('GET', '/api/state');
  S.settings = {
    provider: pickDefaultProvider(S.state.providers, S.state.settings.provider),
    models: { claude: '', agy: '', codex: '', ...(S.state.settings.models || {}) },
    autoReview: S.state.settings.autoReview !== false,
  };
  if (!S.state.languages[S.trackLang]?.available) {
    S.trackLang = Object.entries(S.state.languages).find(([, l]) => l.available)?.[0] || Object.keys(S.state.languages)[0];
  }
  renderProviders();
  renderSide();
  notesUI?.onProblemsChanged();
  taggingUI?.onStateLoaded();
}

async function refreshProviders() {
  const data = await api('GET', '/api/providers');
  S.state.providers = data.providers;
  renderProviders();
  renderSide();
  notesUI?.onProblemsChanged();
  taggingUI?.onProviderOrSettingsChanged();
}

function providerLines({ actions = false, compact = false } = {}) {
  return Object.entries(S.state.providers).map(([key, p]) => {
    const dotClass = !p.available ? 'dot' : p.loggedIn === false ? 'dot warn' : 'dot on';
    const detail = !p.available
      ? `찾지 못함 — ${p.install}`
      : p.loggedIn === true
        ? `${p.version} · 로그인됨${p.account ? ` (${p.account})` : ''}`
        : p.loggedIn === false
          ? `${p.version} · 로그인 필요`
          : p.version;
    const btns = [];
    if (compact && p.available && p.loggedIn === false) {
      btns.push(el('button', { type: 'button', class: 'btn small warn', onclick: guard(() => openLogin(key)) }, '로그인'));
    } else if (actions && p.available) {
      if (p.loggedIn === false) {
        btns.push(el('button', { type: 'button', class: 'btn small primary', onclick: guard(() => openLogin(key)) }, '로그인'));
      } else if (p.loggedIn === true) {
        btns.push(el('button', { type: 'button', class: 'btn small', onclick: guard(() => openLogin(key)) }, '재로그인'));
        btns.push(el('button', {
          type: 'button', class: 'btn small',
          onclick: guard(async () => {
            if (!confirm(`${p.label}에서 로그아웃할까요?`)) return;
            const out = await api('POST', `/api/providers/${key}/logout`);
            S.state.providers = out.providers;
            renderProviders();
            renderSide();
            toast(`${p.label}에서 로그아웃했습니다.`, 'info');
          }),
        }, '로그아웃'));
      } else {
        btns.push(el('button', { type: 'button', class: 'btn small', onclick: guard(() => openLogin(key)) }, '로그인'));
      }
    }
    return el('div', { class: 'status-line', 'data-provider': key },
      el('span', { class: dotClass }),
      el('span', { class: 'status-text' }, el('strong', {}, p.label), ' ', el('small', {}, detail)),
      btns.length ? el('span', { class: 'status-actions' }, btns) : null);
  });
}
function toolLines() {
  return Object.entries(S.state.languages).map(([, l]) => el('div', { class: 'status-line' },
    el('span', { class: `dot ${l.available ? 'on' : ''}` }),
    el('span', {}, el('strong', {}, l.label), ' ', el('small', {}, l.available ? '실행 도구 있음' : '실행 도구를 찾지 못함'))));
}

const canGenerate = () => Object.values(S.state.providers).some((x) => x.available) && !S.gen;

function renderNewProviderAuth() {
  const box = $('new-provider-auth');
  const key = $('new-provider').value || S.settings.provider;
  const p = S.state?.providers?.[key];
  if (!p || !p.available || p.loggedIn !== false) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.replaceChildren(
    el('span', {}, `${p.label}에 로그인이 필요합니다.`),
    el('button', { type: 'button', class: 'btn small warn', onclick: guard(() => openLogin(key)) }, '지금 로그인'));
}

function renderProviders() {
  for (const sel of [$('sel-provider'), $('new-provider')]) {
    const keep = sel.id === 'new-provider' && $('dlg-new').open && S.state.providers[sel.value] ? sel.value : S.settings.provider;
    sel.replaceChildren(...Object.entries(S.state.providers).map(([k, p]) => {
      const text = !p.available ? `${p.label} (없음)` : p.loggedIn === false ? `${p.label} (로그인 필요)` : p.label;
      return el('option', { value: k, disabled: !p.available }, text);
    }));
    sel.value = keep;
  }
  $('welcome-status').replaceChildren(...providerLines({ compact: true }), ...toolLines());
  $('settings-status').replaceChildren(...providerLines({ actions: true }), ...toolLines());
  const p = S.state.providers[S.settings.provider];
  const needAuth = !!(p.available && p.loggedIn === false);
  $('btn-auth').hidden = !needAuth;
  if (needAuth) $('btn-auth').textContent = `${p.label} 로그인`;
  $('st-provider').textContent = !p.available ? `${p.label} 없음` : p.loggedIn === false ? `${p.label} · 로그인 필요` : `${p.label} ${p.version || ''}`.trim();
  renderNewProviderAuth();
  taggingUI?.onProviderOrSettingsChanged();
}

function renderGenStatus() {
  const box = $('gen-status');
  if (S.gen) {
    box.hidden = false;
    box.className = 'progress pad';
    const label = S.gen.derived
      ? `파생 문제 만드는 중${S.gen.stage ? ` — ${S.gen.stage}` : ''}`
      : `문제 만드는 중 (${Math.min(S.gen.done + 1, S.gen.total)}/${S.gen.total})${S.gen.stage ? ` — ${S.gen.stage}` : ''}`;
    box.textContent = label;
    return;
  }
  if (S.genBanner?.state === 'done') {
    const p = S.genBanner.problem;
    box.hidden = false;
    box.className = 'done pad';
    box.replaceChildren(
      el('div', { class: 'gen-row' },
        el('span', { class: 'gen-title', title: p.title }, `✓ ${p.title}`),
        el('button', {
          type: 'button', class: 'btn small primary',
          onclick: guard(async () => {
            S.genBanner = null;
            renderGenStatus();
            await openProblem(p.id);
          }),
        }, '열기'),
        el('button', {
          type: 'button', class: 'gen-dismiss', title: '닫기', 'aria-label': '알림 닫기',
          onclick: () => { S.genBanner = null; renderGenStatus(); },
        }, '×')));
    return;
  }
  if (S.genBanner?.state === 'error') {
    const b = S.genBanner;
    box.hidden = false;
    box.className = 'err pad';
    const actions = [];
    if (b.jobId && b.network) {
      actions.push(el('button', {
        type: 'button', class: 'btn small primary',
        onclick: guard(() => resumeDerivedJob(b.jobId, b.spec)),
      }, '상태 다시 확인'));
    }
    if (b.spec && !b.noRetry) {
      actions.push(el('button', {
        type: 'button', class: 'btn small primary',
        onclick: guard(() => startDerivedRequest(b.spec)),
      }, '다시 시도'));
    }
    if (b.needsAuth && b.provider) {
      actions.push(el('button', {
        type: 'button', class: 'btn small warn',
        onclick: guard(() => openLogin(b.provider)),
      }, '로그인'));
    }
    actions.push(el('button', {
      type: 'button', class: 'gen-dismiss', title: '닫기', 'aria-label': '오류 닫기',
      onclick: () => { S.genBanner = null; renderGenStatus(); },
    }, '×'));
    box.replaceChildren(
      el('div', { class: 'gen-msg' }, b.message),
      el('div', { class: 'gen-row' }, ...actions));
    return;
  }
  box.hidden = true;
  box.className = 'progress pad';
  box.replaceChildren();
}

function renderSide() {
  for (const b of document.querySelectorAll('.side-tabs button')) {
    b.classList.toggle('active', b.dataset.side === S.side);
    b.setAttribute('aria-selected', String(b.dataset.side === S.side));
  }
  $('side-track').hidden = S.side !== 'track';
  $('side-list').hidden = S.side !== 'list';
  $('side-notes').hidden = S.side !== 'notes';
  $('side-graph').hidden = S.side !== 'graph';
  renderGenStatus();
  const ok = canGenerate();
  $('btn-new').disabled = !ok;
  $('btn-first').disabled = !ok;
  renderList();
  renderTrack();
  if (S.side === 'notes') unifiedNotesUI?.render();
  if (S.side === 'graph') graphUI?.render();
}

const kindTag = (kind) => (KIND_TAG[kind] ? el('span', { class: 'kind-tag' }, KIND_TAG[kind]) : null);

let openMenuProblemId = null;
let openMenuProblemTrigger = null;
function hideProblemMenu({ restoreFocus = false } = {}) {
  const trigger = openMenuProblemTrigger;
  openMenuProblemId = null;
  openMenuProblemTrigger = null;
  $('problem-menu').hidden = true;
  for (const li of document.querySelectorAll('#problem-list li.menu-open')) li.classList.remove('menu-open');
  if (restoreFocus && trigger && trigger.isConnected) trigger.focus();
}
function closeOtherPopMenus(except = '') {
  if (except !== 'problem') hideProblemMenu();
  if (except !== 'problem-right') taggingUI?.closeProblemRightMenu();
  if (except !== 'un-header' && except !== 'un-row') unifiedNotesUI?.closeAllMenus();
}
function showProblemMenu(problem, anchorBtn) {
  closeOtherPopMenus('problem');
  openMenuProblemId = problem.id;
  openMenuProblemTrigger = anchorBtn;
  for (const li of document.querySelectorAll('#problem-list li.menu-open')) li.classList.remove('menu-open');
  anchorBtn.closest('li')?.classList.add('menu-open');
  const menu = $('problem-menu');
  menu.hidden = false;
  const ar = anchorBtn.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(ar.left, innerWidth - mr.width - 8));
  const top = ar.bottom + 4 + mr.height <= innerHeight - 8 ? ar.bottom + 4 : Math.max(8, ar.top - mr.height - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.querySelector('button')?.focus();
}

function toggleListCombine(problemId) {
  const idx = S.combineIds.indexOf(problemId);
  if (idx >= 0) {
    S.combineIds.splice(idx, 1);
  } else {
    if (S.combineIds.length >= COMBINE_MAX) return;
    S.combineIds.push(problemId);
  }
  renderList();
}

function renderList() {
  const existing = new Set(S.state.problems.map((p) => p.id));
  S.combineIds = S.combineIds.filter((id) => existing.has(id));
  if (S.state.problems.length < COMBINE_MIN && S.combineMode) {
    S.combineMode = false;
    S.combineIds = [];
  }

  $('list-bar').hidden = S.state.problems.length === 0;
  $('btn-combine-mode').hidden = S.combineMode;
  $('btn-combine-mode').disabled = S.state.problems.length < COMBINE_MIN || !canGenerate();
  $('btn-combine-mode').title = S.state.problems.length < COMBINE_MIN ? '서로 다른 문제 2개 이상이 있어야 합칠 수 있습니다.' : '여러 문제를 골라 하나의 과제로 합칩니다';
  $('combine-bar').hidden = !S.combineMode;
  $('combine-count').textContent = `${S.combineIds.length}/${COMBINE_MAX} 선택 (${COMBINE_MIN}–${COMBINE_MAX}개)`;
  $('btn-combine-go').disabled = S.combineIds.length < COMBINE_MIN || S.combineIds.length > COMBINE_MAX || !canGenerate();

  const visibleProblems = taggingUI ? taggingUI.getFilteredProblems(S.state.problems) : S.state.problems;
  const items = visibleProblems.map((p) => {
    const combineIdx = S.combineMode ? S.combineIds.indexOf(p.id) : -1;
    const disableSix = S.combineMode && combineIdx === -1 && S.combineIds.length >= COMBINE_MAX;
    const rowCls = [
      S.problem?.id === p.id && !S.combineMode ? 'active' : '',
      disableSix ? 'combine-disabled' : '',
      openMenuProblemId === p.id ? 'menu-open' : '',
    ].filter(Boolean).join(' ');

    return el('li', {
      class: rowCls, tabindex: 0, 'data-id': p.id,
      title: `${S.state.kinds[p.kind]} · ${S.state.difficulties[p.difficulty]} · ${p.concepts.join(', ')}`,
      onclick: (e) => {
        if (S.combineMode) {
          if (e.target.closest('input')) return;
          if (!disableSix) toggleListCombine(p.id);
          return;
        }
        guard(() => openProblem(p.id))();
      },
      onkeydown: (e) => {
        if (e.key !== 'Enter') return;
        if (S.combineMode) { if (!disableSix) toggleListCombine(p.id); }
        else guard(() => openProblem(p.id))();
      },
    },
    el('div', { class: 'p-row' },
      S.combineMode ? el('span', { class: 'combine-check' },
        el('input', {
          type: 'checkbox',
          checked: combineIdx >= 0,
          disabled: disableSix,
          'aria-label': `${p.title} 합치기 선택`,
          onchange: () => toggleListCombine(p.id),
        }),
        combineIdx >= 0 ? el('span', { class: 'combine-order' }, String(combineIdx + 1)) : null) : null,
      el('span', { class: `badge ${p.language}` }, p.language === 'rust' ? 'RS' : 'PY'),
      el('span', { class: 'p-title' }, p.title),
      kindTag(p.kind),
      el('span', { class: `p-state ${p.solved ? 'solved' : p.attempts ? 'tried' : ''}`, title: p.solved ? '해결' : p.attempts ? '도전 중' : '안 풀어 봄' }, p.solved ? '✓' : p.attempts ? '●' : ''),
      !S.combineMode ? el('button', {
        type: 'button', class: 'p-menu', title: '문제 메뉴', 'aria-label': `${p.title} 메뉴`,
        onclick: (e) => {
          e.stopPropagation();
          if (openMenuProblemId === p.id) hideProblemMenu();
          else showProblemMenu(p, e.currentTarget);
        },
      }, '⋯') : null,
      !S.combineMode ? el('button', {
        type: 'button', class: 'p-del', title: '문제 삭제', 'aria-label': `${p.title} 삭제`,
        onclick: guard(async (e) => {
          e.stopPropagation();
          hideProblemMenu();
          if (!confirm(`"${p.title}" 문제와 제출 기록을 삭제할까요?\n이미 저장된 메모와 파생 문제의 인용은 그대로 남습니다.`)) return;
          await api('DELETE', `/api/problems/${p.id}`);
          if (S.problem?.id === p.id) closeProblem();
          await loadState();
          if (notesUI?.isLoaded()) notesUI.ensureLoaded({ force: true }).catch(() => {});
          graphUI?.invalidate();
          taggingUI?.onProblemMutated();
        }),
      }, '×') : null),
    taggingUI?.renderProblemRowTags(p));
  });
  $('problem-list').replaceChildren(...items);
  $('list-empty').hidden = items.length > 0;
  $('list-empty').textContent = S.state.problems.length === 0 ? '아직 문제가 없습니다.' : '필터 조건에 맞는 문제가 없습니다.';
}

// ---------- categories and their tracks ----------
const category = (id = S.category) => S.state.home.categories.find((c) => c.id === id) || S.state.home.categories[0];
const categoryOfKind = (kind) => S.state.home.categories.find((c) => c.kinds.includes(kind));

/**
 * The curriculum seen through one category: its units in the given language, each with the steps
 * of the category's kinds and, per step, the problems made for it (newest first).
 */
function track(cat = category(), lang = S.trackLang) {
  return (S.state.curriculum[lang] || []).map((u) => {
    const steps = u.steps.map((s, i) => {
      const problems = S.state.problems.filter((p) => p.unit === u.id && p.step === i);
      const solved = problems.find((p) => p.solved);
      return { ...s, index: i, problems, solved: !!solved, problem: solved || problems[0] || null };
    }).filter((s) => cat.kinds.includes(s.kind));
    return { ...u, language: lang, steps, done: steps.every((s) => s.solved) };
  }).filter((u) => u.steps.length);
}

/** The first step not solved yet, in the first unit not finished. */
function nextStep(cat = category(), lang = S.trackLang) {
  for (const u of track(cat, lang)) {
    const s = u.steps.find((x) => !x.solved);
    if (s) return { unit: u, step: s };
  }
  return null;
}

/** Ask the AI for a problem for this step; `fresh` even when one was made ahead. */
const makeStep = (unit, index, fresh = false) => generate([{ language: unit.language, unit: unit.id, step: index, fresh, ...ai() }]);

/** A step whose problem was made ahead: no AI, no waiting, and it works while other problems are being made. */
async function openReady(unit, index) {
  const p = await job(api('POST', '/api/problems', { language: unit.language, unit: unit.id, step: index }));
  await loadState();
  await openProblem(p.id);
}

const canOpen = (step) => !!step.problem || step.ready || canGenerate();
async function goStep(unit, step) {
  if (step.problem) await openProblem(step.problem.id);
  else if (step.ready) await openReady(unit, step.index);
  else await makeStep(unit, step.index);
}

/** One step as a row: its state, a label, the problem's title, and "+" for one more from the AI. */
function stepRow(u, s, label = s.label) {
  return el('div', { class: `step ${s.solved ? 'solved' : s.problem ? 'tried' : ''}`, 'data-step': s.index },
    el('button', {
      class: 'step-main', disabled: !canOpen(s),
      title: s.problem ? s.problem.title : s.ready ? '눌러서 이 단계의 문제를 엽니다' : '눌러서 이 단계의 문제를 만듭니다',
      onclick: guard(() => goStep(u, s)),
    },
    el('span', { class: 's-mark' }, s.solved ? '✓' : s.problem ? '●' : '○'),
    el('span', { class: 's-label' }, label),
    s.problem ? el('span', { class: 's-title' }, `— ${s.problem.title}`) : null),
    s.problem ? el('button', {
      class: 'step-more', title: 'AI로 이 단계 문제 하나 더 만들기', 'aria-label': `${u.title} ${s.label} 문제 하나 더`, disabled: !canGenerate(),
      onclick: guard(() => makeStep(u, s.index, true)),
    }, '+') : null);
}
const languageSeg = (onPick) => Object.entries(S.state.languages).map(([k, l]) => el('button', {
  type: 'button', 'aria-pressed': String(S.trackLang === k), disabled: !l.available,
  onclick: () => { S.trackLang = k; remember('trackLang', k); onPick(); },
}, l.label));
const nextLabel = (next) => (next ? (next.step.problem ? '이어서 풀기 ▶' : '다음 문제 ▶') : '모두 완료');
/** "3/14 단원 완료", or for a category with one problem per unit "3/14 해결". */
function progressText(units) {
  const flat = units.every((u) => u.steps.length === 1);
  return `${units.filter((u) => u.done).length}/${units.length} ${flat ? '해결' : '단원 완료'}`;
}

function renderTrack() {
  const cat = category();
  const units = track();
  const flat = units.every((u) => u.steps.length === 1);
  $('track-category').replaceChildren(...S.state.home.categories.map((c) => el('option', { value: c.id }, c.title)));
  $('track-category').value = cat.id;
  $('track-language').replaceChildren(...languageSeg(renderSide));
  const next = nextStep();
  $('track-progress').textContent = progressText(units);
  $('btn-next').textContent = nextLabel(next);
  // Opening an existing or ready-made problem needs no AI, so the button works even while one is being made.
  $('btn-next').disabled = !next || !canOpen(next.step);
  $('btn-start-track').textContent = next ? (next.step.problem ? '이어서 풀기 ▶' : '진도표 따라 시작') : '모두 완료';
  $('btn-start-track').disabled = !next || !canOpen(next.step);
  $('units').replaceChildren(...units.map((u, n) => {
    const current = next?.unit.id === u.id;
    const cls = `unit ${u.done ? 'done' : ''} ${current ? 'current' : ''}`;
    // One problem per unit: the unit is the row. Otherwise the unit folds its steps.
    if (flat) return el('div', { class: `${cls} flat`, 'data-unit': u.id }, stepRow(u, u.steps[0], `${n + 1}. ${u.title}`));
    return el('details', { class: cls, open: current || S.problem?.unit === u.id, 'data-unit': u.id },
      el('summary', {},
        el('span', { class: 'u-mark' }, u.done ? '✓' : String(n + 1)),
        el('span', { class: 'u-title' }, u.title),
        el('span', { class: 'u-count' }, `${u.steps.filter((s) => s.solved).length}/${u.steps.length}`)),
      el('div', { class: 'u-body' },
        el('p', { class: 'u-summary' }, `${u.summary} · ${S.state.difficulties[u.difficulty]}`),
        u.steps.map((s) => stepRow(u, s))));
  }));
}

// ---------- centre screen ----------
/** What the centre shows: the open problem, welcome view, or an explicitly opened note/graph workspace. */
function showScreen() {
  const onProblem = S.centerView === 'problem';
  const open = onProblem && !!S.problem;
  $('welcome').hidden = !(onProblem && !S.problem);
  $('editor-area').hidden = !open;
  $('right').hidden = !open;
  document.querySelector('.splitter.vertical').hidden = !open;
  $('note-workspace').hidden = S.centerView !== 'note';
  $('graph-workspace').hidden = S.centerView !== 'graph';
  $('doc-workspace').hidden = S.centerView !== 'doc';
}

function setCenterView(view) {
  if (S.centerView === view) {
    showScreen();
    setBusy('view', false);
    return;
  }
  if (S.centerView === 'problem' && S.problem) {
    const rightScroll = document.querySelector('#right .right-scroll');
    S.problemSnap = {
      id: S.problem.id,
      tab: S.tab,
      editorState: S.tab !== 'diff' ? S.editor?.saveViewState() : null,
      diffState: S.tab === 'diff' ? S.diff?.saveViewState() : null,
      rightScroll: rightScroll ? rightScroll.scrollTop : 0,
    };
  }
  if (S.centerView === 'note') notesUI?.captureCurrentDraft();
  hideOffer();
  hideProblemMenu();
  S.centerView = view;
  if (view === 'problem' && S.side === 'graph') {
    S.side = S.lastNonGraphSide || 'track';
    renderSide();
  }
  showScreen();
  setBusy('view', false);
  if (view === 'problem' && S.problem) {
    requestAnimationFrame(() => {
      if (S.centerView !== 'problem' || !S.problem) return;
      if (S.tab === 'diff') {
        S.diff?.layout();
        if (S.problemSnap?.id === S.problem.id && S.problemSnap.diffState) S.diff?.restoreViewState(S.problemSnap.diffState);
      } else {
        S.editor?.layout();
        if (S.problemSnap?.id === S.problem.id && S.problemSnap.editorState) S.editor?.restoreViewState(S.problemSnap.editorState);
      }
      const rightScroll = document.querySelector('#right .right-scroll');
      if (rightScroll && S.problemSnap?.id === S.problem.id) rightScroll.scrollTop = S.problemSnap.rightScroll;
    });
  }
}

// ---------- making problems ----------
/**
 * Make the given problems one after another. The first one opens as soon as it is ready; the rest
 * keep being made in the background. Rejects only if the first fails; later failures show a toast.
 */
async function generate(specs) {
  if (S.gen) throw new Error('이미 문제를 만드는 중입니다. 끝난 뒤에 다시 눌러 주세요.');
  S.gen = { done: 0, total: specs.length, stage: '' };
  renderSide();
  const one = async (spec) => {
    const p = await job(api('POST', '/api/problems', spec), (stage) => {
      S.gen.stage = stage;
      renderSide();
      if (stage) $('new-progress').textContent = `${stage} (${spec.kind === 'project' ? '프로젝트는 보통 2–5분' : '보통 20초–2분'})`;
    });
    S.gen.done++;
    S.gen.stage = '';
    await loadState();
    graphUI?.invalidate();
    return p;
  };
  let first;
  try {
    first = await one(specs[0]);
  } catch (e) {
    S.gen = null;
    renderSide();
    throw e;
  }
  const rest = (async () => {
    try {
      for (const spec of specs.slice(1)) await one(spec);
    } catch (e) {
      toast(`나머지 문제 만들기 실패 (${S.gen.done}/${S.gen.total}개 완성): ${e.message}`);
    } finally {
      S.gen = null;
      renderSide();
    }
  })();
  if (specs.length === 1) await rest;
  await openProblem(first.id);
  return first;
}

async function finishDerivedJob(jobId, spec) {
  S.gen = { done: 0, total: 1, stage: '', derived: true, jobId, spec };
  S.genBanner = null;
  renderSide();
  try {
    const p = await pollJob(jobId, (stage) => {
      if (S.gen) { S.gen.stage = stage; renderGenStatus(); }
    });
    S.gen = null;
    await loadState();
    graphUI?.invalidate();
    // Stay on the current screen and never steal focus.
    S.genBanner = { state: 'done', problem: p };
    renderSide();
    return p;
  } catch (err) {
    S.gen = null;
    if (looksLikeAuthError(err.message)) refreshProviders().catch(() => {});
    S.genBanner = {
      state: 'error',
      message: err.message,
      spec,
      jobId: err.jobId || jobId,
      network: !!err.network,
      status: err.status,
      needsAuth: looksLikeAuthError(err.message),
      provider: spec.provider,
    };
    renderSide();
    return null;
  }
}

async function resumeDerivedJob(jobId, spec) {
  if (S.gen) { toast('이미 문제를 만드는 중입니다. 끝난 뒤에 다시 눌러 주세요.'); return; }
  await finishDerivedJob(jobId, spec);
}

async function startDerivedRequest(spec) {
  if (S.gen) { toast('이미 문제를 만드는 중입니다. 끝난 뒤에 다시 눌러 주세요.'); return null; }
  const prov = S.state?.providers?.[spec.provider];
  if (!prov?.available) {
    S.genBanner = { state: 'error', message: '선택한 AI CLI를 찾을 수 없습니다. 설정을 확인해 주세요.', spec, noRetry: true };
    renderSide();
    return null;
  }
  if (prov.loggedIn === false) {
    S.genBanner = { state: 'error', message: `${prov.label}에 로그인이 필요합니다.`, spec, needsAuth: true, provider: spec.provider };
    renderSide();
    return null;
  }
  if (!S.state?.languages?.[spec.language]?.available) {
    S.genBanner = { state: 'error', message: `${S.state?.languages?.[spec.language]?.label || spec.language} 실행 도구가 이 컴퓨터에 없습니다.`, spec, noRetry: true };
    renderSide();
    return null;
  }
  // Reserve S.gen synchronously so rapid double-clicks only submit once.
  S.gen = { done: 0, total: 1, stage: '요청 전송 중…', derived: true, spec };
  S.genBanner = null;
  renderSide();
  let jobId;
  try {
    ({ jobId } = await api('POST', '/api/problems', spec));
  } catch (err) {
    S.gen = null;
    if (err.status === 404) {
      loadState().catch(() => {});
      if (notesUI?.isLoaded()) notesUI.ensureLoaded({ force: true }).catch(() => {});
      graphUI?.invalidate();
    }
    if (looksLikeAuthError(err.message)) refreshProviders().catch(() => {});
    S.genBanner = {
      state: 'error',
      message: err.message,
      spec,
      status: err.status,
      noRetry: err.status === 400 || err.status === 404 || err.status === 413,
      needsAuth: looksLikeAuthError(err.message),
      provider: spec.provider,
    };
    renderSide();
    return null;
  }
  return finishDerivedJob(jobId, spec);
}

async function startDirectDerivation(sel) {
  const v = validateSelection(sel);
  if (!v.ok) { toast(v.error); return; }
  if (S.gen) { toast('이미 문제를 만드는 중입니다. 끝난 뒤에 다시 눌러 주세요.'); return; }
  const defaults = deriveDefaults({
    mode: 'selection',
    originProblem: {
      language: sel.problemLanguage,
      kind: sel.problemKind,
      difficulty: sel.problemDifficulty,
      size: sel.problemSize,
    },
    currentDraft: S.draft,
  });
  const selection = { source: sel.source, text: sel.text };
  if (sel.stage != null) selection.stage = sel.stage;
  if (sel.range) selection.range = sel.range;
  const spec = buildProblemRequest({
    ...ai(),
    ...defaults,
    topic: '',
    note: '',
    derivation: {
      sources: [{ type: 'problem', id: sel.problemId }],
      selection,
    },
  });
  await startDerivedRequest(spec);
}

async function fetchOriginDetail(problemId) {
  if (S.problem?.id === problemId) return S.problem;
  try {
    return await api('GET', `/api/problems/${problemId}`);
  } catch {
    return S.state?.problems?.find((p) => p.id === problemId) || null;
  }
}

function renderNewDerivation() {
  const box = $('new-derivation');
  const d = S.derivation;
  if (!d || !d.sources?.length) {
    box.hidden = true;
    box.replaceChildren();
    $('new-title').textContent = '새 문제';
    return;
  }
  box.hidden = false;
  $('new-title').textContent = DERIVATION_MODE_LABELS[d.mode] || '파생 문제';
  const showOrder = d.sources.length > 1;
  const rows = d.sources.map((src, idx) => el('div', { class: 'derive-chip-row' },
    showOrder ? el('span', { class: 'combine-order' }, String(idx + 1)) : null,
    el('span', { class: `type-pill ${src.type}` }, src.type === 'note' ? '노트' : '문제'),
    el('span', { class: 'd-title', title: src.title }, src.title || src.id),
    el('button', {
      type: 'button', class: 'd-remove', title: '원본 제거', 'aria-label': `${src.title || src.id} 제거`,
      onclick: () => removeDerivationSource(idx),
    }, '×')));

  const kids = [
    el('div', { class: 'derive-box-head' },
      el('span', {}, showOrder ? `합칠 문제 (${d.sources.length}개)` : '첨부된 원본'),
      el('span', { class: 'muted' }, '개수는 1개로 고정됩니다')),
    el('div', { class: 'derive-chip-list' }, ...rows),
  ];

  if (d.selection) {
    const srcLabel = SOURCE_LABELS[d.selection.source] || d.selection.source;
    const stagePart = d.selection.stage != null ? ` · ${d.selection.stage + 1}단계` : '';
    kids.push(
      el('div', { class: 'muted' }, `선택 출처 · ${srcLabel}${stagePart}`),
      el('pre', { class: 'derive-quote' }, d.selection.text));
  }

  if (d.notePreview) {
    kids.push(
      el('div', { class: 'derive-scope-note' }, '저장된 이 노트 1개(제목·본문·인용)만 출제에 전송됩니다. 연결된 다른 문서는 포함되지 않습니다.'));
    if (d.notePreview.quote) {
      kids.push(el('pre', { class: 'derive-quote' }, d.notePreview.quote));
    }
    if (d.notePreview.body) {
      kids.push(el('pre', { class: 'derive-quote' }, d.notePreview.body));
    }
  }
  box.replaceChildren(...kids);
}

function removeDerivationSource(index) {
  if (!S.derivation) return;
  const removed = S.derivation.sources.splice(index, 1)[0];
  if (removed && S.derivation.selection) S.derivation.selection = null;
  if (removed?.type === 'note') S.derivation.notePreview = null;
  if (!S.derivation.sources.length) {
    // Removing the last source reverts to normal free creation while keeping topic and note intact.
    S.derivation = null;
  } else {
    const s = S.derivation.sources;
    S.derivation.mode = s.length > 1 ? 'combine' : s[0].type === 'note' ? 'note' : S.derivation.selection ? 'selection' : 'problem';
  }
  renderNewForm();
}

function seg(container, options, key) {
  container.replaceChildren(...options.map(([value, label, disabled]) => el('button', {
    type: 'button', 'aria-pressed': String(S.draft[key] === value), disabled, 'data-value': String(value),
    onclick: () => { S.draft[key] = value; renderNewForm(); },
  }, label)));
}
function renderNewForm() {
  const langs = Object.entries(S.state.languages);
  if (!S.state.languages[S.draft.language]?.available) S.draft.language = langs.find(([, l]) => l.available)?.[0] || S.draft.language;
  renderNewDerivation();
  seg($('new-kind'), Object.entries(S.state.kinds).map(([k, label]) => [k, label, false]), 'kind');
  $('new-kind-help').textContent = KIND_HELP[S.draft.kind];
  seg($('new-language'), langs.map(([k, l]) => [k, l.available ? l.label : `${l.label} (도구 없음)`, !l.available]), 'language');
  seg($('new-difficulty'), Object.entries(S.state.difficulties).map(([k, label]) => [k, label, false]), 'difficulty');
  const project = S.draft.kind === 'project';
  const singleOnly = project || !!S.derivation;
  seg($('new-size'), Object.entries(S.state.sizes).map(([k, label]) => [k, project ? `${label} (${S.state.projectStages[k]}단계)` : label, false]), 'size');
  if (singleOnly) S.draft.count = 1;
  seg($('new-count'), [1, 3, 5].map((n) => [n, `${n}개`, singleOnly && n !== 1]), 'count');
  $('new-chips').replaceChildren(...TOPICS[S.draft.language].map((t) => el('button', { type: 'button', onclick: () => { $('new-topic').value = t; } }, t)));
}
function resetNewDialogErrors() {
  $('new-error').hidden = true;
  $('new-error-actions').hidden = true;
  $('new-error-actions').replaceChildren();
  $('new-progress').hidden = true;
}
function openNew(kind) {
  S.derivation = null;
  if (typeof kind === 'string' && S.state.kinds[kind]) S.draft.kind = kind;
  resetNewDialogErrors();
  $('new-provider').value = S.settings.provider;
  renderNewForm();
  renderNewProviderAuth();
  $('dlg-new').showModal();
}
function openDerivedDialog({ mode, sources, selection = null, notePreview = null, originProblem = null, firstProblem = null, focusNote = false }) {
  const defaults = deriveDefaults({ mode, originProblem, firstProblem, currentDraft: S.draft });
  Object.assign(S.draft, defaults, { count: 1 });
  S.derivation = { mode, sources, selection, notePreview };
  $('new-topic').value = '';
  $('new-note').value = '';
  resetNewDialogErrors();
  $('new-provider').value = S.settings.provider;
  renderNewForm();
  renderNewProviderAuth();
  $('dlg-new').showModal();
  if (focusNote) $('new-note').focus();
}
async function openDeriveFromProblem(problemId) {
  const origin = await fetchOriginDetail(problemId);
  if (!origin) { toast('문제를 찾을 수 없습니다.'); return; }
  openDerivedDialog({
    mode: 'problem',
    sources: [{ type: 'problem', id: origin.id, title: origin.title }],
    originProblem: origin,
  });
}
async function openDeriveFromNote(note) {
  const originProblem = note.origin && !note.origin.missing
    ? await fetchOriginDetail(note.origin.problemId)
    : null;
  openDerivedDialog({
    mode: 'note',
    sources: [{ type: 'note', id: note.id, title: note.title, revision: note.revision }],
    notePreview: { quote: note.origin?.selection?.text || '', body: note.body || '' },
    originProblem,
  });
}
function openCombineProblems(ids) {
  const list = ids
    .map((id) => S.state.problems.find((p) => p.id === id))
    .filter(Boolean);
  if (list.length < COMBINE_MIN || list.length > COMBINE_MAX) {
    toast(`서로 다른 문제 ${COMBINE_MIN}–${COMBINE_MAX}개를 선택해 주세요.`);
    return;
  }
  openDerivedDialog({
    mode: 'combine',
    sources: list.map((p) => ({ type: 'problem', id: p.id, title: p.title })),
    firstProblem: list[0],
    focusNote: true,
  });
}

async function copyNewInputs() {
  const text = [$('new-topic').value.trim(), $('new-note').value].filter(Boolean).join('\n\n');
  try {
    await navigator.clipboard.writeText(text);
    toast('입력한 조건을 복사했습니다.', 'info');
  } catch {
    toast('복사에 실패했습니다. 입력창에서 직접 복사해 주세요.');
  }
}

async function createProblems(e) {
  e.preventDefault();
  if (S.gen) return;
  resetNewDialogErrors();

  const topic = $('new-topic').value;
  const noteText = $('new-note').value;
  const lenErr = checkLengthLimits([
    { field: 'topic', label: '주제', value: topic, limit: DERIVE_TOPIC_LIMIT },
    { field: 'note', label: '요청 사항', value: noteText, limit: DERIVE_NOTE_LIMIT },
  ]);
  if (lenErr) {
    $('new-error').textContent = lenErr.message;
    $('new-error').hidden = false;
    $(lenErr.field === 'topic' ? 'new-topic' : 'new-note').focus();
    return;
  }

  const provider = $('new-provider').value;
  const model = S.settings.models[provider] || '';

  // Derived creation path: submit single problem, keep current screen and never steal focus on completion.
  if (S.derivation?.sources?.length) {
    const prov = S.state.providers[provider];
    if (!prov?.available || prov.loggedIn === false) {
      $('new-error').textContent = !prov?.available ? '선택한 AI CLI를 찾을 수 없습니다.' : `${prov.label}에 로그인이 필요합니다.`;
      $('new-error').hidden = false;
      renderNewProviderAuth();
      return;
    }
    const spec = buildProblemRequest({
      provider, model,
      kind: S.draft.kind, language: S.draft.language, difficulty: S.draft.difficulty, size: S.draft.size,
      topic, note: noteText,
      derivation: S.derivation,
    });
    $('new-go').disabled = true;
    $('new-progress').hidden = false;
    $('new-progress').textContent = 'AI에 요청하는 중…';
    let jobId;
    try {
      ({ jobId } = await api('POST', '/api/problems', spec));
    } catch (err) {
      $('new-error').textContent = err.message;
      $('new-error').hidden = false;
      const acts = $('new-error-actions');
      acts.replaceChildren();
      acts.hidden = true;
      if (err.status === 400) {
        $('new-note').focus();
      } else if (err.status === 403) {
        acts.hidden = false;
        acts.replaceChildren(
          el('button', { type: 'button', class: 'btn small', onclick: copyNewInputs }, '입력 내용 복사'),
          el('button', { type: 'button', class: 'btn small primary', onclick: () => location.reload() }, '페이지 새로고침'));
      } else if (err.status === 404) {
        loadState().catch(() => {});
        if (notesUI?.isLoaded()) notesUI.ensureLoaded({ force: true }).catch(() => {});
        graphUI?.invalidate();
      } else if (err.status === 409) {
        acts.hidden = false;
        const src = S.derivation?.sources?.[0];
        acts.replaceChildren(
          el('button', {
            type: 'button', class: 'btn small primary',
            onclick: guard(async () => {
              if (src?.type === 'note') {
                const latest = await api('GET', `/api/notes/${src.id}`);
                if (notesUI?.isLoaded()) await notesUI.ensureLoaded({ force: true }).catch(() => {});
                src.revision = latest.revision;
                src.title = latest.title;
                if (S.derivation.notePreview) {
                  S.derivation.notePreview = { quote: latest.origin?.selection?.text || '', body: latest.body || '' };
                }
                resetNewDialogErrors();
                renderNewForm();
                toast('최신 노트로 갱신했습니다. 내용을 확인한 뒤 다시 제출하세요.', 'info');
              } else {
                await loadState();
                if (S.problem && src?.id === S.problem.id) await openProblem(S.problem.id);
                toast('최신 상태를 불러왔습니다. 필요한 부분을 다시 선택해 주세요.', 'info');
              }
            }),
          }, '최신 상태 확인'));
      } else if (looksLikeAuthError(err.message)) {
        refreshProviders().catch(() => {});
      }
      return;
    } finally {
      $('new-go').disabled = false;
      $('new-progress').hidden = true;
    }
    S.combineMode = false;
    S.combineIds = [];
    S.derivation = null;
    $('dlg-new').close();
    $('new-topic').value = '';
    $('new-note').value = '';
    finishDerivedJob(jobId, spec);
    return;
  }

  // Standard free creation path (preserved unchanged).
  $('new-go').disabled = true;
  $('new-progress').hidden = false;
  $('new-progress').textContent = 'AI에 요청하는 중…';
  const spec = {
    provider, model,
    kind: S.draft.kind, language: S.draft.language, difficulty: S.draft.difficulty, size: S.draft.size,
    topic, note: noteText,
  };
  try {
    await generate(Array.from({ length: S.draft.count }, () => spec));
    $('dlg-new').close();
    $('new-topic').value = '';
    $('new-note').value = '';
  } catch (err) {
    $('new-error').textContent = err.message;
    $('new-error').hidden = false;
    if (looksLikeAuthError(err.message)) refreshProviders().catch(() => {});
    if (!$('dlg-new').open) toast(`문제 만들기 실패: ${err.message}`);
  } finally {
    $('new-go').disabled = false;
    $('new-progress').hidden = true;
  }
}

// ---------- status ----------
const attemptLabel = (a) => (a.status === 'compile_error' ? '컴파일 오류' : a.total ? `${a.passed}/${a.total}` : '실행 오류');

function renderStatus() {
  const p = S.problem;
  $('title-problem').textContent = p ? `— ${p.title}` : '';
  $('st-lang').textContent = p ? `${S.state.languages[p.language].label} · ${S.state.kinds[p.kind]}${p.kind === 'project' ? ` ${p.stage + 1}/${p.stages.length}단계` : ''} · ${S.state.difficulties[p.difficulty]}` : '';
  const last = p?.attempts.at(-1);
  $('st-result').textContent = !p ? '' : p.solved ? `✓ 해결 · 제출 ${p.attempts.length}회` : last ? `최근 제출 ${attemptLabel(last)} · 제출 ${p.attempts.length}회` : '아직 제출 안 함';
}

// ---------- editor ----------
function fileTabs() {
  const p = S.problem;
  if (p.kind === 'audit') {
    const tabs = [['diff', '변경 내용 (diff)'], ['after', '변경 후 전체'], ['before', '변경 전 전체']];
    if (p.solution != null) tabs.push(['reference', '올바른 구현']);
    return tabs;
  }
  const tabs = [['solution', p.file], ['tests', `${p.readonly_file || (p.language === 'rust' ? 'public_tests.rs' : 'test_public.py')} (읽기 전용)`]];
  if (p.solution != null) tabs.push(['reference', '정답 풀이 (읽기 전용)']);
  return tabs;
}
function renderTabs() {
  hideOffer();
  $('tabs').replaceChildren(...fileTabs().map(([key, label]) => el('button', {
    class: `tab ${S.tab === key ? 'active' : ''}`, role: 'tab', 'aria-selected': String(S.tab === key), 'data-tab': key,
    onclick: () => { S.tab = key; renderTabs(); },
  }, label)));
  const diff = S.tab === 'diff';
  $('diff').hidden = !diff;
  $('editor').hidden = diff;
  if (diff) {
    S.diff.setModel({ original: S.models.before, modified: S.models.after });
  } else {
    S.editor.setModel(S.models[S.tab]);
    S.editor.updateOptions({ readOnly: S.tab !== 'solution' });
  }
}

/** Save what the learner has entered: the code, or for an audit the verdicts and reasons. */
async function flushSave() {
  clearTimeout(S.saveTimer);
  if (!S.dirty || !S.problem) return;
  const p = S.problem;
  S.dirty = false;
  $('st-saved').textContent = '저장 중…';
  try {
    if (p.kind === 'audit') await api('PUT', `/api/problems/${p.id}/draft`, { verdicts: p.verdicts, notes: p.notes });
    else await api('PUT', `/api/problems/${p.id}/code`, { code: S.models.solution.getValue() });
    if (!S.dirty) $('st-saved').textContent = '저장됨';
  } catch (e) {
    S.dirty = true;
    $('st-saved').textContent = '저장 실패';
    throw e;
  }
}
function touch() {
  if (S.originDecorations.length) clearOriginBanner();
  S.dirty = true;
  $('st-saved').textContent = '';
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(guard(flushSave), 700);
}

function setModels(p) {
  S.diff.setModel(null);
  S.editor.setModel(null);
  for (const m of Object.values(S.models)) m.dispose();
  const model = (text) => monaco.editor.createModel(text, p.monaco);
  if (p.kind === 'audit') {
    S.models = { before: model(p.before_code), after: model(p.after_code) };
  } else {
    S.models = { solution: model(p.code), tests: model(p.public_tests) };
    S.models.solution.onDidChangeContent(touch);
  }
  if (p.solution != null) S.models.reference = model(p.solution);
}

function clearOriginBanner() {
  $('origin-banner').hidden = true;
  $('origin-banner').replaceChildren();
  if (S.originDecorations.length) {
    for (const [ed] of editors()) {
      try { ed.deltaDecorations(S.originDecorations, []); } catch { /* ignore */ }
    }
    S.originDecorations = [];
  }
}

function showOriginBanner(message, quoteText) {
  const box = $('origin-banner');
  box.hidden = false;
  box.replaceChildren(...[
    el('div', { class: 'origin-banner-head' },
      el('span', {}, message),
      el('button', {
        type: 'button', class: 'gen-dismiss', title: '닫기', 'aria-label': '인용 안내 닫기',
        onclick: clearOriginBanner,
      }, '×')),
    quoteText ? el('pre', { class: 'origin-quote' }, quoteText) : null,
  ].filter(Boolean));
}

/** Highlight an origin selection only when the current model/range matches verbatim; never jump to a wrong line or revert project progress. */
function applyOriginJump(selection, originTitle = '') {
  clearOriginBanner();
  if (!selection || !S.problem) return;
  const p = S.problem;
  const srcLabel = SOURCE_LABELS[selection.source] || selection.source;

  if (p.kind === 'project' && selection.stage != null && selection.stage !== p.stage) {
    showOriginBanner(
      `${originTitle ? `${originTitle} · ` : ''}${selection.stage + 1}단계에서 저장한 인용입니다 (현재 ${p.stage + 1}단계 진행 유지).`,
      selection.text,
    );
    return;
  }

  const editorSources = new Set(['solution', 'tests', 'reference', 'correct', 'before', 'after']);
  if (editorSources.has(selection.source)) {
    let targetEditor = S.editor;
    let targetModel = null;
    if (p.kind === 'audit' && (selection.source === 'before' || selection.source === 'after')) {
      S.tab = 'diff';
      renderTabs();
      targetEditor = selection.source === 'before' ? S.diff.getOriginalEditor() : S.diff.getModifiedEditor();
      targetModel = selection.source === 'before' ? S.models.before : S.models.after;
    } else {
      const tabKey = selection.source === 'correct' ? 'reference' : selection.source;
      targetModel = S.models[tabKey] || null;
      if (targetModel) {
        S.tab = tabKey;
        renderTabs();
        targetEditor = S.editor;
      }
    }
    const range = normalizeMonacoRange(selection.range);
    if (targetModel && range) {
      const lineCount = targetModel.getLineCount();
      if (range.endLineNumber <= lineCount && range.endColumn <= targetModel.getLineMaxColumn(range.endLineNumber)) {
        const currentText = targetModel.getValueInRange(range);
        if (currentText === selection.text) {
          targetEditor.revealRangeInCenter(range);
          targetEditor.setSelection(range);
          S.originDecorations = targetEditor.deltaDecorations([], [{ range, options: { inlineClassName: 'origin-highlight' } }]);
          targetEditor.focus();
          return;
        }
      }
    }
    showOriginBanner(`원본(${srcLabel})의 해당 위치 내용이 달라졌거나 확인할 수 없어 저장된 인용을 표시합니다.`, selection.text);
    return;
  }

  if (selection.source === 'results' || selection.source === 'review' || selection.source === 'chat') {
    const panelName = selection.source === 'chat' ? 'ask' : selection.source;
    showPanel(panelName);
    const panelEl = $(panelName === 'ask' ? 'chat' : `panel-${panelName}`);
    if (!panelEl || !panelEl.innerText.includes(selection.text.trim())) {
      showOriginBanner(`원본(${srcLabel}) 기록이 바뀌어 저장된 인용을 표시합니다.`, selection.text);
    }
    return;
  }

  const rightMap = { description: 'description', report: 'report', hint: 'hint-list', bug: 'bug-summary' };
  const targetId = rightMap[selection.source];
  const targetEl = targetId ? $(targetId) : null;
  if (targetEl && !targetEl.closest('[hidden]') && targetEl.innerText.includes(selection.text.trim())) {
    targetEl.scrollIntoView({ block: 'nearest' });
  } else {
    showOriginBanner(`원본(${srcLabel})에서 저장된 인용을 표시합니다.`, selection.text);
  }
}

async function openProblem(id) {
  if (S.centerView === 'note' && notesUI && !notesUI.confirmLeaveUnsavedNote()) return;
  const seq = ++S.openSeq;
  await flushSave();
  const p = await api('GET', `/api/problems/${id}`);
  if (seq !== S.openSeq) return; // a later click won
  S.problem = p;
  S.centerView = 'problem';
  if (S.side === 'graph') S.side = S.lastNonGraphSide || 'track';
  S.tab = p.kind === 'audit' ? 'diff' : 'solution';
  S.reviewing = null;
  S.reviewError = '';
  clearOriginBanner();
  remember('last', p.id);
  const last = p.attempts.at(-1);
  S.view = last ? { kind: 'submit', result: last } : null;
  // the sidebar follows the problem: a curriculum problem shows its own category and language
  if (p.unit && categoryOfKind(p.kind)) { S.category = categoryOfKind(p.kind).id; S.trackLang = p.language; remember('category', S.category); remember('trackLang', S.trackLang); }
  showScreen();
  setModels(p);
  $('tab-results').textContent = p.kind === 'audit' ? '판정' : '테스트 결과';
  showPanel('results');
  renderTabs();
  renderProblem();
  renderResults();
  renderReview();
  S.askSel = null;
  hideOffer();
  hideProblemMenu();
  renderQuote();
  renderChat();
  renderSide();
  renderStatus();
  notesUI?.onProblemsChanged();
  taggingUI?.onProblemOpened(p);
  unifiedNotesUI?.onProblemChanged();
  $('st-saved').textContent = '';
  setBusy('open', false);
  if (p.kind !== 'audit') S.editor.focus();
}

function closeProblem() {
  S.openSeq++;
  S.problem = null;
  S.dirty = false;
  clearOriginBanner();
  remember('last', ''); // a reload reopens a problem only while one is open
  showScreen();
  renderList();
  renderStatus();
  notesUI?.onProblemsChanged();
  taggingUI?.onProblemClosed();
  unifiedNotesUI?.onProblemChanged();
  setBusy('open', false);
}

function renderDerivationBox(p) {
  const box = $('derivation-box');
  const content = $('derivation-content');
  const d = p.derivation;
  if (!d) {
    box.hidden = true;
    content.replaceChildren();
    return;
  }
  box.hidden = false;
  const kids = [];
  if (d.mode) {
    kids.push(el('div', { class: 'row' }, el('span', { class: 'chip' }, DERIVATION_MODE_LABELS[d.mode] || d.mode)));
  }
  if (d.sources?.length) {
    kids.push(el('ul', { class: 'derive-src-list' }, ...d.sources.map((src) => {
      const liveTitle = src.type === 'problem'
        ? (S.state?.problems?.find((x) => x.id === src.id)?.title || src.title)
        : (S.notes.find((x) => x.id === src.id)?.title || src.title);
      return el('li', { class: 'derive-src-item' },
        el('span', { class: `type-pill ${src.type}` }, src.type === 'note' ? '노트' : '문제'),
        src.missing
          ? el('span', { class: 'derive-src-missing' }, liveTitle || src.id)
          : el('button', {
            type: 'button', class: 'derive-src-btn',
            onclick: guard(async () => {
              if (src.type === 'problem') {
                await openProblem(src.id);
                if (d.selection && d.sources.length === 1) applyOriginJump(d.selection, liveTitle);
              } else {
                await notesUI.openNote(src.id);
              }
            }),
          }, liveTitle || src.id),
        src.missing ? el('span', { class: 'type-pill missing' }, '삭제됨') : null);
    })));
  }
  if (d.selection) {
    const srcLabel = SOURCE_LABELS[d.selection.source] || d.selection.source;
    const stagePart = d.selection.stage != null ? ` · ${d.selection.stage + 1}단계` : '';
    kids.push(
      el('div', { class: 'muted' }, `인용 출처 · ${srcLabel}${stagePart}`),
      el('pre', { class: 'derive-quote' }, d.selection.text));
  }
  if (d.request) {
    kids.push(
      el('div', { class: 'muted' }, '추가 조건'),
      el('div', { class: 'derive-req' }, d.request));
  }
  content.replaceChildren(el('div', { class: 'derive-meta' }, ...kids));
}

function renderProblem() {
  const p = S.problem;
  $('problem-meta').replaceChildren(
    el('span', { class: 'chip' }, S.state.languages[p.language].label),
    el('span', { class: 'chip' }, S.state.kinds[p.kind]),
    el('span', { class: 'chip' }, S.state.difficulties[p.difficulty]),
    ...p.concepts.map((c) => el('span', { class: 'chip' }, c)));
  const title = `<h1>${md(p.title).replace(/^<p>|<\/p>$/g, '')}</h1>`;
  $('description').innerHTML = p.kind === 'audit' ? `${title}<h3 class="label">개발자의 요청</h3>${md(p.description)}` : title + md(p.description);
  if (p.kind === 'project') $('description').append(stageList(p));
  $('report-box').hidden = p.kind !== 'audit';
  if (p.kind === 'audit') $('report').innerHTML = md(p.report);
  $('bug-box').hidden = !p.bug_summary;
  if (p.bug_summary) { $('bug-title').textContent = AFTER_TITLE[p.kind] || AFTER_TITLE.fix; $('bug-summary').innerHTML = md(p.bug_summary); }
  renderDerivationBox(p);
  renderHints();
}
/** A project's stages: the current one open with its task, earlier ones folded, later ones as titles only. */
function stageList(p) {
  return el('div', { class: 'stages' },
    el('h3', { class: 'label' }, p.solved ? `단계 ${p.stages.length}/${p.stages.length} · 완성` : `단계 ${p.stage + 1}/${p.stages.length}`),
    p.stages.map((st, i) => {
      const state = i < p.stage || p.solved ? 'done' : i === p.stage ? 'current' : 'later';
      const head = [el('span', { class: 's-mark' }, state === 'done' ? '✓' : state === 'current' ? '▶' : '○'), el('span', {}, `${i + 1}. ${st.title}`)];
      if (st.description == null) return el('div', { class: `stage ${state}` }, el('div', { class: 'stage-head' }, head));
      return el('details', { class: `stage ${state}`, open: i === p.stage, 'data-stage': i },
        el('summary', { class: 'stage-head' }, head), el('div', { class: 'md', html: md(st.description) }));
    }));
}
function renderHints() {
  const p = S.problem;
  $('hint-list').replaceChildren(...p.hints.map((h) => el('li', { html: md(h) })));
  $('btn-hint').disabled = p.hints.length >= p.hintCount;
  $('btn-hint').textContent = p.hints.length >= p.hintCount ? '힌트 모두 봄' : `힌트 보기 (${p.hints.length}/${p.hintCount})`;
  $('btn-solution').textContent = p.kind === 'audit' ? '해설 보기' : '정답 보기';
  $('btn-solution').disabled = p.kind === 'audit' ? p.revealed : p.solution != null;
  $('btn-reset').textContent = p.kind === 'audit' ? '판정 지우기' : p.kind === 'project' ? '이 단계 처음으로' : '처음 코드로';
  $('btn-reset').disabled = p.kind === 'audit' && p.revealed;
}

// ---------- results ----------
function testRow(t) {
  const head = [el('span', { class: 'mark' }, MARK[t.status] || '?'), el('span', {}, t.name), el('span', { class: 'label' }, STATUS_LABEL[t.status] ?? t.status)];
  if (!t.message) return el('div', { class: `t ${t.status}` }, el('div', { class: 'sum' }, head));
  return el('details', { class: `t ${t.status} has-msg`, open: true }, el('summary', { class: 'sum' }, head), el('pre', { class: 'out' }, t.message));
}

function renderResults() {
  if (isAudit()) { renderJudge(); return; }
  const panel = $('panel-results');
  const v = S.view;
  if (!v) {
    panel.replaceChildren(el('p', { class: 'muted' }, '▶ 실행은 공개 테스트만, ✓ 채점은 숨은 테스트까지 돌립니다. (Ctrl+Enter / Ctrl+Shift+Enter)'));
    return;
  }
  const r = v.result;
  const kids = [];
  if (r.status === 'compile_error') {
    kids.push(el('div', { class: 'verdict bad' }, '컴파일 오류'), el('pre', { class: 'out wide' }, r.output));
  } else if (r.status === 'error' && !r.total) {
    kids.push(el('div', { class: 'verdict bad' }, '실행 오류'), el('pre', { class: 'out wide' }, r.output));
  } else {
    const pin = S.problem.kind === 'pin'; // there the tests are the learner's own, and submitting adds the altered versions
    const what = v.kind === 'run' ? (pin ? '내 테스트' : '공개 테스트') : '채점';
    const text = r.ok ? (v.kind === 'run' ? `${what} 통과 ${r.passed}/${r.total} — 이제 ✓ 채점을 눌러 ${pin ? '변형을 잡는지 보세요' : '보세요'}`
      : r.advanced ? `${r.stage + 1}단계 통과! ${r.passed}/${r.total} — 다음 단계가 열렸습니다` : r.stage != null ? `프로젝트 완성! ${r.passed}/${r.total}` : `통과! ${r.passed}/${r.total}`)
      : `${what} ${r.passed}/${r.total} 통과${r.status === 'timeout' ? ' · 시간 초과' : ''}`;
    kids.push(el('div', { class: `verdict ${r.ok ? 'ok' : 'bad'}` }, el('span', {}, text),
      el('span', { class: 'meter', role: 'img', 'aria-label': `${r.passed}/${r.total}` }, el('i', { style: `width:${r.total ? (100 * r.passed) / r.total : 0}%` }))));
    for (const g of ['public', 'hidden', 'mine', 'mutants']) {
      const tests = r.tests.filter((t) => t.group === g);
      if (!tests.length) continue;
      kids.push(el('div', { class: 'group-name' }, GROUP_LABEL[g]), ...tests.map(testRow));
    }
    // a project's groups are per stage: s1_public, s1_hidden, s2_public, …
    const staged = [...new Set(r.tests.map((t) => t.group).filter((g) => /^s\d+_(public|hidden)$/.test(g)))];
    for (const g of staged) {
      const [, n, kind] = /^s(\d+)_(public|hidden)$/.exec(g);
      kids.push(el('div', { class: 'group-name' }, `${n}단계 · ${GROUP_LABEL[kind]}`), ...r.tests.filter((t) => t.group === g).map(testRow));
    }
    const other = r.tests.filter((t) => !Object.hasOwn(GROUP_LABEL, t.group) && !staged.includes(t.group));
    if (other.length) kids.push(...other.map(testRow));
    if (r.output) kids.push(el('details', {}, el('summary', { class: 'group-name' }, '출력 (print / 컴파일러 경고)'), el('pre', { class: 'out wide' }, r.output)));
  }
  panel.replaceChildren(...kids);
}

// ---------- audit: judging the claims ----------
const word = (v) => (v ? '사실' : '거짓');

function renderJudge() {
  const p = S.problem;
  const last = p.attempts.at(-1);
  const kids = [];
  if (p.revealed) {
    const right = p.claims.filter((c, i) => p.verdicts[i] === c.holds).length;
    kids.push(el('div', { class: `verdict ${p.solved ? 'ok' : 'bad'}` },
      p.solved ? `모든 주장을 맞게 판정했습니다 (${p.claims.length}/${p.claims.length})` : `해설을 열었습니다 — 지금 판정은 ${right}/${p.claims.length} 맞음`));
  } else if (last) {
    kids.push(el('div', { class: 'verdict bad' }, el('span', {}, `${last.total}개 중 ${last.passed}개를 맞게 판정했습니다`),
      el('span', { class: 'meter', role: 'img', 'aria-label': `${last.passed}/${last.total}` }, el('i', { style: `width:${(100 * last.passed) / last.total}%` }))),
    el('p', { class: 'muted' }, '어느 판정이 틀렸는지는 알려 주지 않습니다. diff를 다시 읽고 판정을 바꿔 채점해 보세요.'));
  } else {
    kids.push(el('p', { class: 'muted' }, '보고의 주장마다, 변경된 코드가 실제로 그렇게 동작하는지 판정하세요. 다 고른 뒤 ✓ 채점 (Ctrl+Shift+Enter).'));
  }
  p.claims.forEach((c, i) => {
    const v = p.verdicts[i];
    const pick = (value) => el('button', {
      type: 'button', 'aria-pressed': String(v === value), 'data-value': String(value), disabled: p.revealed,
      onclick: () => { p.verdicts[i] = value; touch(); renderJudge(); },
    }, word(value));
    const row = el('div', { class: `claim ${p.revealed ? (v === c.holds ? 'right' : 'wrong') : ''}`, 'data-claim': i + 1 },
      el('div', { class: 'claim-top' },
        el('div', { class: 'claim-text' }, el('span', { class: 'n' }, `${i + 1}.`), c.text),
        el('div', { class: 'seg', role: 'group', 'aria-label': `주장 ${i + 1} 판정` }, pick(true), pick(false))));
    if (v === false && !p.revealed) {
      const note = el('textarea', { rows: 2, placeholder: '근거: 코드의 어느 부분이 보고와 어떻게 다른가요? (선택, AI 리뷰가 읽습니다)', 'aria-label': `주장 ${i + 1}이 거짓인 근거` });
      note.value = p.notes[i] || '';
      note.addEventListener('input', () => { p.notes[i] = note.value; touch(); });
      row.append(note);
    }
    if (p.revealed) {
      row.append(el('div', { class: 'truth' },
        '실제: ', el('b', { class: c.holds ? 't-true' : 't-false' }, word(c.holds)),
        el('span', { class: 'yours' }, v === null ? '(판정 안 함)' : `내 판정: ${word(v)} ${v === c.holds ? '✓' : '✗'}`)),
      el('div', { class: 'md', html: md(c.why) }));
      if (p.notes[i]) row.append(el('p', { class: 'muted' }, `내 근거: ${p.notes[i]}`));
      for (const t of c.evidence) {
        row.append(el('p', { class: 'evidence-label' }, `이 주장을 검사하는 테스트 ${t.name} 을 변경 후 코드에 돌린 결과: ${t.status === 'pass' ? '통과' : '실패'}`));
        if (t.message) row.append(el('pre', { class: 'out' }, t.message));
      }
    }
    kids.push(row);
  });
  $('panel-results').replaceChildren(...kids);
}

function showPanel(name) {
  hideOffer();
  for (const b of document.querySelectorAll('.panel-tabs button')) b.classList.toggle('active', b.dataset.panel === name);
  for (const n of ['results', 'review', 'ask']) $(`panel-${n}`).hidden = n !== name;
  // Judging claims and reading prose need more room than a list of tests; a height the learner dragged wins.
  if (!S.bottomDragged) $('bottom').style.height = isAudit() || name !== 'results' ? '46%' : '';
}

const currentCode = () => S.models.solution.getValue();
/** What goes to the server with a submit or a question: code, or the verdicts. */
const currentWork = () => (isAudit() ? { verdicts: S.problem.verdicts, notes: S.problem.notes } : { code: currentCode() });

/** Take a fresh view from the server (after solving, revealing or resetting) and redraw. */
function refreshProblem(view) {
  const p = S.problem;
  Object.assign(p, view);
  if (p.kind === 'project') {
    if (S.models.tests.getValue() !== p.public_tests) S.models.tests.setValue(p.public_tests);
    if (p.solution == null && S.models.reference) {
      if (S.tab === 'reference') S.tab = 'solution';
      S.editor.setModel(null);
      S.models.reference.dispose();
      delete S.models.reference;
    }
  }
  if (p.solution != null && !S.models.reference) S.models.reference = monaco.editor.createModel(p.solution, p.monaco);
  renderTabs();
  renderProblem();
  renderResults();
  renderStatus();
}

async function grade(kind) {
  if (!S.problem || S.busy.has('run') || S.busy.has('submit')) return;
  const p = S.problem;
  const id = p.id;
  if (p.kind === 'audit') {
    if (kind === 'run') return;
    if (p.revealed) throw new Error('해설이 열린 문제는 다시 채점하지 않습니다.');
    if (p.verdicts.includes(null)) { showPanel('results'); throw new Error('모든 주장에 사실/거짓을 골라 주세요.'); }
  }
  clearTimeout(S.saveTimer);
  S.dirty = false;
  setBusy(kind, true, kind === 'run' ? '공개 테스트 실행 중…' : '채점 중…');
  showPanel('results');
  try {
    const result = await api('POST', `/api/problems/${id}/${kind}`, currentWork());
    if (S.problem?.id !== id) return;
    $('st-saved').textContent = '저장됨';
    S.view = { kind, result };
    if (kind === 'submit') {
      p.attempts.push(result);
      if (result.ok && p.kind !== 'project') p.solved = true; // a project is solved when its last stage is
      // Solving unlocks what the server kept back: the truth of each claim, the bug summary.
      if (result.ok && p.kind !== 'implement') {
        const view = await api('GET', `/api/problems/${id}`);
        if (S.problem?.id !== id) return;
        if (p.kind !== 'audit') delete view.code; // keep what is in the editor
        refreshProblem(view);
      }
      const row = S.state.problems.find((x) => x.id === id);
      if (row) { row.attempts++; row.solved = p.solved; if (p.kind === 'project') row.stage = p.stage; }
      renderSide();
      renderStatus();
      renderReview();
      if (result.advanced) taggingUI?.onProblemMutated();
    }
    renderResults();
    if (kind === 'submit' && S.settings.autoReview && result.status !== 'compile_error' && result.total) requestReview(result.id);
  } finally {
    setBusy(kind, false);
  }
}

// ---------- review ----------
function renderReview() {
  const panel = $('panel-review');
  const last = S.problem?.attempts.at(-1);
  if (!last) { panel.replaceChildren(el('p', { class: 'muted' }, isAudit() ? '채점하면 AI가 판정과 근거를 읽고 리뷰합니다.' : '채점하면 AI가 코드를 읽고 리뷰합니다.')); return; }
  if (S.reviewing?.attemptId === last.id) {
    panel.replaceChildren(el('p', { class: 'progress' }, S.reviewing.stage || 'AI가 읽는 중…'));
    return;
  }
  if (last.review) {
    panel.replaceChildren(el('div', { class: 'md', html: md(last.review) }));
    return;
  }
  panel.replaceChildren(
    el('p', { class: 'muted' }, `최근 제출(${attemptLabel(last)})에 대한 리뷰가 아직 없습니다.`),
    S.reviewError ? el('p', { class: 'error' }, S.reviewError) : null,
    el('div', { class: 'row' },
      el('button', { type: 'button', class: 'btn primary', id: 'btn-review', onclick: () => requestReview(last.id) }, 'AI 리뷰 받기'),
      S.reviewError && looksLikeAuthError(S.reviewError)
        ? el('button', { type: 'button', class: 'btn warn', onclick: guard(() => openLogin(S.settings.provider)) }, '로그인하기')
        : null));
}

async function requestReview(attemptId) {
  const id = S.problem.id;
  S.reviewing = { attemptId, stage: '' };
  S.reviewError = '';
  renderReview();
  try {
    const out = await job(api('POST', `/api/problems/${id}/review`, { ...ai(), attemptId }), (stage) => {
      if (S.reviewing?.attemptId === attemptId) { S.reviewing.stage = stage; if (S.problem?.id === id) renderReview(); }
    });
    if (S.problem?.id !== id) return;
    const a = S.problem.attempts.find((x) => x.id === attemptId);
    if (a) a.review = out.review;
  } catch (e) {
    if (S.problem?.id === id) S.reviewError = e.message;
    if (looksLikeAuthError(e.message)) refreshProviders().catch(() => {});
  } finally {
    if (S.reviewing?.attemptId === attemptId) S.reviewing = null;
    if (S.problem?.id === id) renderReview();
  }
}

// ---------- ask ----------
// SOURCE_LABELS and SELECTION_LIMIT are imported from /linked.js so ask, memo, and derivation share the exact same allowlist.

function renderQuote() {
  const q = S.askSel;
  $('ask-quote').hidden = !q;
  if (q) {
    $('ask-quote-label').textContent = `선택한 부분 · ${SOURCE_LABELS[q.source]}`;
    $('ask-quote-text').textContent = q.text;
  }
  $('ask-input').placeholder = q
    ? '이 부분에서 무엇이 궁금한가요? 비워 두고 Enter를 누르면 뜻을 설명해 달라고 보냅니다.'
    : '막힌 부분을 물어보세요. Enter로 보내고, Shift+Enter로 줄을 바꿉니다.';
}
const growInput = () => { const t = $('ask-input'); t.style.height = 'auto'; t.style.height = `${Math.min(t.scrollHeight, 140)}px`; };

/** Make the next question be about this part of the screen and put the cursor in the question box. */
function askAbout(sel) {
  const text = sel.text.slice(0, SELECTION_LIMIT);
  if (!text.trim() || !S.problem) return;
  S.askSel = { text, source: sel.source };
  hideOffer();
  showPanel('ask');
  renderQuote();
  $('ask-input').focus();
}

const bubble = (question, selection) => el('div', { class: 'q' },
  selection ? el('div', { class: 'q-sel' }, el('span', {}, SOURCE_LABELS[selection.source] || '선택한 부분'), el('pre', {}, selection.text)) : null,
  question);
function renderChat(pending) {
  const kids = [];
  for (const c of S.problem?.chat || []) kids.push(bubble(c.question, c.selection), el('div', { class: 'md a', html: md(c.answer) }));
  if (pending) kids.push(bubble(pending.question, pending.selection), pending.error ? el('p', { class: 'error' }, pending.error) : el('p', { class: 'progress' }, pending.stage || 'AI가 답을 쓰는 중…'));
  if (!kids.length) kids.push(el('p', { class: 'muted' }, '풀다가 막히면 물어보세요. 정답 대신 방향을 알려 줍니다. 모르는 부분을 마우스로 끌어서 선택하면 그 부분만 물어볼 수 있습니다.'));
  $('chat').replaceChildren(...kids);
  // Show the last question at the top with its answer under it: an answer is read from its first line.
  const lastQ = [...$('chat').querySelectorAll('.q')].at(-1);
  $('chat').scrollTop = lastQ ? lastQ.offsetTop - $('chat').offsetTop - 4 : 0;
}

async function sendQuestion() {
  const selection = S.askSel;
  const question = $('ask-input').value.trim() || (selection ? '선택한 부분이 무슨 뜻인지 설명해 주세요.' : '');
  if (!question || !S.problem || S.busy.has('ask')) return;
  const id = S.problem.id;
  const pending = { question, selection, stage: '' };
  S.busy.add('ask');
  $('ask-send').disabled = true;
  $('ask-input').value = '';
  S.askSel = null;
  renderQuote();
  growInput();
  renderChat(pending);
  try {
    const entry = await job(api('POST', `/api/problems/${id}/ask`, { ...ai(), ...currentWork(), question, ...(selection ? { selection } : {}) }), (stage) => {
      pending.stage = stage;
      if (S.problem?.id === id) renderChat(pending);
    });
    if (S.problem?.id === id) { S.problem.chat.push(entry); renderChat(); }
  } catch (e) {
    if (S.problem?.id === id) {
      renderChat({ question, selection, error: e.message });
      $('ask-input').value = question;
      if (!S.askSel) S.askSel = selection;
      renderQuote();
      growInput();
    }
  } finally {
    S.busy.delete('ask');
    $('ask-send').disabled = false;
  }
}

// ---------- selection menu (ask / memo / direct derive / custom derive) ----------
// Dragging over text anywhere a learner reads (the editor, the description, a test result, an answer)
// captures a snapshot of the selection and offers a small floating menu at the pointer.
let offered = null;
function hideOffer({ restoreFocus = false } = {}) {
  const prev = offered;
  offered = null;
  $('sel-ask').hidden = true;
  if (restoreFocus && prev) {
    if (prev.editor) prev.editor.focus();
    else if (prev.prevFocus && typeof prev.prevFocus.focus === 'function') prev.prevFocus.focus();
  }
}
function offer(sel, x, y) {
  offered = sel;
  const menu = $('sel-ask');
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x + 6, innerWidth - r.width - 8))}px`;
  menu.style.top = `${y + 14 + r.height > innerHeight - 8 ? Math.max(8, y - r.height - 10) : y + 14}px`;
}
/** The tab the main editor shows, as a source the server knows. */
const editorSource = () => (isAudit() && S.tab === 'reference' ? 'correct' : S.tab);
const editors = () => [[S.editor, editorSource], [S.diff.getOriginalEditor(), () => 'before'], [S.diff.getModifiedEditor(), () => 'after']];
const editorSelection = (editor) => {
  const range = editor.getSelection();
  return editor.getModel() && range && !range.isEmpty() ? editor.getModel().getValueInRange(range) : '';
};

function makeSelectionSnapshot({ text, source, range = null, editor = null }) {
  const p = S.problem;
  if (!p) return null;
  const normRange = normalizeMonacoRange(range);
  return {
    problemId: p.id,
    problemTitle: p.title,
    problemLanguage: p.language,
    problemKind: p.kind,
    problemDifficulty: p.difficulty,
    problemSize: p.size || 'normal',
    source,
    text, // preserved verbatim (indentation, newlines, quotes)
    ...(p.kind === 'project' ? { stage: p.stage } : {}),
    ...(normRange ? { range: normRange } : {}),
    editor,
    prevFocus: document.activeElement,
  };
}

function captureEditorSnapshot(editor, sourceFn) {
  if (!S.problem || S.centerView !== 'problem') return null;
  const model = editor.getModel();
  const range = editor.getSelection();
  if (!model || !range || range.isEmpty()) return null;
  const text = model.getValueInRange(range);
  if (!text.trim()) return null;
  return makeSelectionSnapshot({ text, source: sourceFn(), range, editor });
}

/** What is selected where the pointer was released: in one of the editors, or within a single [data-ask] panel. */
function selectionAt(target) {
  if (!S.problem || S.centerView !== 'problem' || !(target instanceof Element)) return null;
  if (target.closest('dialog, #note-workspace, #graph-workspace, #doc-workspace')) return null;
  for (const [editor, source] of editors()) {
    if (!editor.getDomNode()?.contains(target)) continue;
    return captureEditorSnapshot(editor, source);
  }
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  const boxOf = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest('[data-ask]');
  const startBox = boxOf(r.startContainer);
  const endBox = boxOf(r.endContainer);
  // Ignore selections spanning multiple panels or outside readable panels.
  if (!startBox || startBox !== endBox) return null;
  const text = sel.toString();
  if (!text.trim()) return null;
  return makeSelectionSnapshot({ text, source: startBox.dataset.ask });
}

function runSelectionAction(action, snap) {
  if (!snap) return;
  if (action === 'ask') {
    askAbout(snap);
    return;
  }
  const v = validateSelection(snap);
  if (!v.ok) {
    hideOffer();
    toast(v.error);
    return;
  }
  hideOffer();
  if (action === 'memo') {
    notesUI.openMemoModal(snap);
  } else if (action === 'direct') {
    guard(() => startDirectDerivation(snap))();
  } else if (action === 'custom') {
    const selPayload = { source: snap.source, text: snap.text };
    if (snap.stage != null) selPayload.stage = snap.stage;
    if (snap.range) selPayload.range = snap.range;
    openDerivedDialog({
      mode: 'selection',
      sources: [{ type: 'problem', id: snap.problemId, title: snap.problemTitle }],
      selection: selPayload,
      originProblem: {
        language: snap.problemLanguage,
        kind: snap.problemKind,
        difficulty: snap.problemDifficulty,
        size: snap.problemSize,
      },
      focusNote: true,
    });
  }
}

function wireSelection() {
  const menu = $('sel-ask');
  const menuButtons = () => [...menu.querySelectorAll('button[data-sel-action]')];

  document.addEventListener('mouseup', (e) => {
    if (e.target.closest?.('#sel-ask') || e.button !== 0) return;
    const { target, clientX, clientY } = e;
    // after the click has settled: a plain click clears a selection only once mouseup is over
    setTimeout(() => { const sel = selectionAt(target); if (sel) offer(sel, clientX, clientY); else hideOffer(); }, 0);
  });
  document.addEventListener('scroll', (e) => {
    if (e.target instanceof Element && e.target.closest('#sel-ask')) return;
    hideOffer();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (menu.hidden) return;
    const inMenu = !!e.target.closest?.('#sel-ask');
    if (e.key === 'Escape') {
      e.preventDefault();
      hideOffer({ restoreFocus: true });
      return;
    }
    if (inMenu) {
      const btns = menuButtons();
      const idx = btns.indexOf(document.activeElement);
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault();
        btns[(idx + 1 + btns.length) % btns.length]?.focus();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
        e.preventDefault();
        btns[(idx - 1 + btns.length) % btns.length]?.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        btns[0]?.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        btns[btns.length - 1]?.focus();
      }
      return;
    }
    if (['Alt', 'Control', 'Shift', 'Meta'].includes(e.key)) return;
    if (e.key === 'Tab' && !e.shiftKey && !e.target.closest?.('#editor, #diff, #ask-form')) {
      e.preventDefault();
      menuButtons()[0]?.focus();
      return;
    }
    if (!e.target.closest?.('#ask-form')) hideOffer();
  }, true);

  // Keep the selection intact until click runs.
  menu.addEventListener('mousedown', (e) => e.preventDefault());
  menu.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sel-action]');
    if (!btn || !offered) return;
    runSelectionAction(btn.dataset.selAction, offered);
  });

  for (const [editor, source] of editors()) {
    editor.addAction({
      id: 'sutdol.askSelection', label: '선택한 부분 질문하기', precondition: 'editorHasSelection',
      contextMenuGroupId: 'navigation', contextMenuOrder: 0, keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyQ],
      run: (ed) => askAbout({ text: editorSelection(ed), source: source() }),
    });
    editor.addAction({
      id: 'sutdol.memoSelection', label: '선택한 부분 메모', precondition: 'editorHasSelection',
      contextMenuGroupId: 'navigation', contextMenuOrder: 1,
      run: (ed) => { const snap = captureEditorSnapshot(ed, source); if (snap) runSelectionAction('memo', snap); },
    });
    editor.addAction({
      id: 'sutdol.directDeriveSelection', label: '선택한 부분 바로 출제', precondition: 'editorHasSelection',
      contextMenuGroupId: 'navigation', contextMenuOrder: 2,
      run: (ed) => { const snap = captureEditorSnapshot(ed, source); if (snap) runSelectionAction('direct', snap); },
    });
    editor.addAction({
      id: 'sutdol.customDeriveSelection', label: '선택한 부분 요청 추가 출제', precondition: 'editorHasSelection',
      contextMenuGroupId: 'navigation', contextMenuOrder: 3,
      run: (ed) => { const snap = captureEditorSnapshot(ed, source); if (snap) runSelectionAction('custom', snap); },
    });
  }
}

// ---------- settings & login ----------
async function saveSettings() {
  S.settings = await api('PUT', '/api/settings', S.settings);
  renderProviders();
  taggingUI?.onProviderOrSettingsChanged();
}

function stopLoginPoll() {
  clearTimeout(S.login.timer);
  S.login.timer = null;
}

function renderLogin() {
  const { provider, data } = S.login;
  const p = S.state?.providers?.[provider];
  const label = p?.label || provider || 'AI';
  $('login-title').textContent = `${label} 로그인`;
  const statusEl = $('login-status');
  const status = data?.status || 'idle';
  statusEl.className = status === 'running' ? 'progress' : status === 'done' ? 'ok' : 'muted';
  statusEl.textContent = status === 'running'
    ? (data.mode === 'code' ? '브라우저에서 인증한 뒤 받은 코드를 붙여넣으세요.' : '브라우저에서 로그인을 완료하는 중…')
    : status === 'done'
      ? `✓ ${label} 로그인 완료`
      : status === 'cancelled'
        ? '로그인을 취소했습니다.'
        : status === 'error'
          ? '로그인에 실패했습니다.'
          : '로그인을 시작하는 중…';
  $('login-url-box').hidden = !data?.url || status === 'done';
  if (data?.url) $('login-url').href = data.url;
  const showCode = status === 'running' && (data.needsCode || data.mode === 'code' || !!data.url);
  $('login-code-form').hidden = !showCode;
  $('login-log').hidden = !data?.output?.trim();
  $('login-log').textContent = data?.output?.trim() || '';
  $('login-error').hidden = !data?.error;
  $('login-error').textContent = data?.error || '';
  $('login-mode-switch').hidden = !(status === 'running' && data.mode === 'browser' && p?.supportsCodeMode);
  $('login-retry').hidden = !(status === 'error' || status === 'cancelled');
  $('login-cancel').hidden = status !== 'running';
  $('login-close').hidden = status === 'running';
}

async function pollLogin(seq) {
  if (seq !== S.login.seq || !S.login.provider) return;
  const provider = S.login.provider;
  try {
    const out = await api('GET', `/api/providers/${provider}/login`);
    if (seq !== S.login.seq) return;
    S.login.data = out.login;
    if (out.providers) {
      S.state.providers = out.providers;
      renderProviders();
      renderSide();
    }
    renderLogin();
    if (out.login.status === 'running') {
      S.login.timer = setTimeout(() => pollLogin(seq), 500);
    } else if (out.login.status === 'done') {
      stopLoginPoll();
      await refreshProviders();
    }
  } catch (e) {
    if (seq !== S.login.seq) return;
    S.login.data = { ...(S.login.data || {}), status: 'error', error: e.message };
    renderLogin();
  }
}

async function openLogin(provider, mode = 'browser') {
  stopLoginPoll();
  const seq = ++S.login.seq;
  S.login.provider = provider;
  S.login.mode = mode;
  S.login.data = { provider, mode, status: 'running', url: null, output: '', needsCode: mode === 'code', error: null };
  $('login-code').value = '';
  renderLogin();
  if (!$('dlg-login').open) $('dlg-login').showModal();
  try {
    const data = await api('POST', `/api/providers/${provider}/login`, { mode });
    if (seq !== S.login.seq) return;
    S.login.data = data;
    renderLogin();
    if (data.status === 'running') S.login.timer = setTimeout(() => pollLogin(seq), 500);
    else if (data.status === 'done') await refreshProviders();
  } catch (e) {
    if (seq !== S.login.seq) return;
    S.login.data = { provider, mode, status: 'error', error: e.message };
    renderLogin();
  }
}

async function submitLoginCode(e) {
  e.preventDefault();
  const code = $('login-code').value.trim();
  if (!code || !S.login.provider) return;
  $('login-send-code').disabled = true;
  try {
    const data = await api('POST', `/api/providers/${S.login.provider}/login/input`, { code });
    $('login-code').value = '';
    S.login.data = data;
    renderLogin();
  } catch (err) {
    $('login-error').textContent = err.message;
    $('login-error').hidden = false;
  } finally {
    $('login-send-code').disabled = false;
  }
}

async function cancelAndCloseLogin() {
  stopLoginPoll();
  const provider = S.login.provider;
  const wasRunning = S.login.data?.status === 'running';
  S.login.seq++;
  if (provider && wasRunning) {
    await api('POST', `/api/providers/${provider}/login/cancel`).catch(() => {});
  }
  if ($('dlg-login').open) $('dlg-login').close();
}

// ---------- splitters ----------
function splitters() {
  for (const s of document.querySelectorAll('.splitter')) {
    s.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      s.setPointerCapture(e.pointerId);
      s.classList.add('dragging');
      const right = s.dataset.split === 'right';
      const target = right ? $('right') : $('bottom');
      const start = right ? e.clientX : e.clientY;
      const size = right ? target.offsetWidth : target.offsetHeight;
      const move = (ev) => {
        const delta = start - (right ? ev.clientX : ev.clientY);
        const max = right ? window.innerWidth - 520 : $('center').offsetHeight - 140;
        target.style[right ? 'width' : 'height'] = `${Math.max(right ? 220 : 60, Math.min(max, size + delta))}px`;
      };
      if (!right) S.bottomDragged = true;
      const up = () => { s.classList.remove('dragging'); s.removeEventListener('pointermove', move); s.removeEventListener('pointerup', up); };
      s.addEventListener('pointermove', move);
      s.addEventListener('pointerup', up);
    });
  }
}

// ---------- boot ----------
// Monaco cancels its own pending work (a delayed highlight, a hover) when a model is swapped or
// disposed, and rejects that work's promise with an error named "Canceled" that nothing awaits.
// That is the editor tidying up, not a failure: only this one name is let through quietly.
window.addEventListener('unhandledrejection', (e) => { if (e.reason?.name === 'Canceled') e.preventDefault(); });

function wire() {
  $('btn-run').onclick = guard(() => grade('run'));
  $('btn-submit').onclick = guard(() => grade('submit'));
  $('btn-new').onclick = openNew;
  $('btn-first').onclick = () => openNew();
  $('track-category').onchange = () => { S.category = $('track-category').value; remember('category', S.category); renderSide(); };
  const next = guard(async () => { const n = nextStep(); if (n) await goStep(n.unit, n.step); });
  $('btn-next').onclick = next;
  $('btn-start-track').onclick = next;
  for (const b of document.querySelectorAll('.side-tabs button')) {
    b.onclick = guard(async () => {
      const nextSide = b.dataset.side;
      if (nextSide === 'graph' && S.centerView === 'note' && notesUI && !notesUI.confirmLeaveUnsavedNote()) return;
      S.side = nextSide;
      if (nextSide === 'track' || nextSide === 'list' || nextSide === 'notes') {
        S.lastNonGraphSide = nextSide;
        remember('side', nextSide);
      }
      renderSide();
      taggingUI?.onSideTabChanged(nextSide);
      if (nextSide === 'notes') {
        unifiedNotesUI?.ensureBothLoaded();
      } else if (nextSide === 'graph') {
        const center = S.centerView === 'note' && notesUI.getActiveNoteId() && notesUI.getActiveNoteId() !== '__new__'
          ? { type: 'note', id: notesUI.getActiveNoteId() }
          : S.problem ? { type: 'problem', id: S.problem.id } : null;
        await graphUI.openGraph({ center });
      }
    });
  }
  $('btn-combine-mode').onclick = () => {
    if (S.state.problems.length < COMBINE_MIN) return;
    hideProblemMenu();
    S.combineMode = true;
    S.combineIds = [];
    renderList();
  };
  $('btn-combine-cancel').onclick = () => {
    S.combineMode = false;
    S.combineIds = [];
    renderList();
  };
  $('btn-combine-go').onclick = () => {
    openCombineProblems(S.combineIds);
  };
  $('problem-menu').addEventListener('click', guard(async (e) => {
    const btn = e.target.closest('button[data-pm-action]');
    if (!btn || !openMenuProblemId) return;
    const pid = openMenuProblemId;
    const action = btn.dataset.pmAction;
    hideProblemMenu();
    if (action === 'derive') await openDeriveFromProblem(pid);
    else if (action === 'graph') {
      S.side = 'graph';
      renderSide();
      await graphUI.openGraph({ center: { type: 'problem', id: pid } });
    }
  }));
  $('problem-menu').addEventListener('keydown', (e) => {
    const btns = [...$('problem-menu').querySelectorAll('button')];
    const idx = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'Tab') {
      e.preventDefault();
      btns[(idx + (e.shiftKey ? -1 : 1) + btns.length) % btns.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      btns[(idx - 1 + btns.length) % btns.length]?.focus();
    }
  });
  document.addEventListener('mousedown', (e) => {
    if ($('problem-menu').hidden) return;
    if (e.target.closest('#problem-menu') || e.target.closest('.p-menu')) return;
    hideProblemMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('problem-menu').hidden) {
      e.preventDefault();
      hideProblemMenu({ restoreFocus: true });
    }
  });
  $('new-cancel').onclick = () => $('dlg-new').close();
  $('form-new').addEventListener('submit', createProblems);
  $('btn-auth').onclick = guard(() => openLogin(S.settings.provider));
  $('btn-refresh-providers').onclick = guard(async () => {
    $('btn-refresh-providers').disabled = true;
    try { await refreshProviders(); } finally { $('btn-refresh-providers').disabled = false; }
  });
  $('new-provider').onchange = renderNewProviderAuth;
  $('login-code-form').addEventListener('submit', submitLoginCode);
  $('login-copy-url').onclick = guard(async () => {
    const url = S.login.data?.url;
    if (!url) return;
    await navigator.clipboard.writeText(url);
    toast('로그인 링크를 복사했습니다.', 'info');
  });
  $('login-mode-switch').onclick = guard(() => openLogin(S.login.provider, 'code'));
  $('login-retry').onclick = guard(() => openLogin(S.login.provider, S.login.mode));
  $('login-cancel').onclick = guard(cancelAndCloseLogin);
  $('login-close').onclick = () => { stopLoginPoll(); S.login.seq++; $('dlg-login').close(); };
  $('dlg-login').addEventListener('cancel', (e) => {
    e.preventDefault();
    guard(cancelAndCloseLogin)();
  });
  const openSettingsModal = ({ expandNotesSearch = false } = {}) => {
    $('set-model-claude').value = S.settings.models.claude || '';
    $('set-model-agy').value = S.settings.models.agy || '';
    $('set-model-codex').value = S.settings.models.codex || '';
    $('set-auto-review').checked = S.settings.autoReview;
    $('dlg-settings').showModal();
    refreshProviders().catch(() => {});
    taggingUI?.onSettingsOpened({ expandNotesSearch }).catch(() => {});
    if (expandNotesSearch) {
      requestAnimationFrame(() => {
        $('settings-notes-search')?.scrollIntoView({ block: 'nearest' });
        $('settings-notes-search')?.querySelector('summary')?.focus();
      });
    }
  };
  S.openSettingsModal = openSettingsModal;
  $('btn-settings').onclick = () => openSettingsModal({ expandNotesSearch: false });
  $('form-settings').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const saveBtn = $('form-settings').querySelector('button[type="submit"]');
    if (saveBtn) saveBtn.disabled = true;
    try {
      S.settings.models = {
        claude: $('set-model-claude').value.trim(),
        agy: $('set-model-agy').value.trim(),
        codex: $('set-model-codex').value.trim(),
      };
      S.settings.autoReview = $('set-auto-review').checked;
      await saveSettings();
      await taggingUI?.saveTaggingSettingsIfChanged();
      $('dlg-settings').close();
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }));
  $('sel-provider').onchange = guard(async () => { S.settings.provider = $('sel-provider').value; await saveSettings(); });
  for (const b of document.querySelectorAll('.panel-tabs button')) b.onclick = () => showPanel(b.dataset.panel);
  $('btn-hint').onclick = guard(async () => {
    Object.assign(S.problem, await api('POST', `/api/problems/${S.problem.id}/hint`));
    renderHints();
  });
  $('btn-solution').onclick = guard(async () => {
    const audit = isAudit();
    if (!confirm(audit ? '어느 주장이 거짓인지 해설을 볼까요? 열면 이 문제는 더 채점할 수 없습니다.' : '정답 풀이를 볼까요? 먼저 힌트와 질문을 써 보는 것을 권합니다.')) return;
    await flushSave();
    const view = await api('POST', `/api/problems/${S.problem.id}/solution`);
    if (!audit) { delete view.code; S.tab = 'reference'; } // keep what is in the editor
    refreshProblem(view);
  });
  $('btn-reset').onclick = guard(async () => {
    const audit = isAudit();
    if (!confirm(audit ? '고른 판정과 근거를 모두 지울까요?' : '지금 코드를 지우고 처음 코드로 되돌릴까요?')) return;
    clearTimeout(S.saveTimer);
    S.dirty = false;
    const view = await api('POST', `/api/problems/${S.problem.id}/reset`);
    if (audit) { refreshProblem(view); return; }
    S.models.solution.setValue(view.code);
    S.tab = 'solution';
    renderTabs();
  });
  $('ask-form').addEventListener('submit', (e) => { e.preventDefault(); sendQuestion(); });
  // Enter sends, Shift+Enter breaks the line. An Enter that only finishes composing a Hangul syllable does neither.
  $('ask-input').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    sendQuestion();
  });
  $('ask-input').addEventListener('input', growInput);
  $('ask-quote-clear').onclick = () => { S.askSel = null; renderQuote(); $('ask-input').focus(); };
  wireSelection();
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.target.closest('dialog, #ask-form, #note-workspace, #graph-workspace, #doc-workspace')) return;
    if (S.centerView !== 'problem') return;
    e.preventDefault();
    guard(() => grade(e.shiftKey ? 'submit' : 'run'))();
  }, true);
  window.addEventListener('beforeunload', () => {
    if (!S.dirty || !S.problem) return;
    // keepalive lets the last edit reach the server while the tab closes
    const p = S.problem;
    const [path, body] = p.kind === 'audit' ? ['draft', { verdicts: p.verdicts, notes: p.notes }] : ['code', { code: currentCode() }];
    fetch(`/api/problems/${p.id}/${path}`, { method: 'PUT', keepalive: true, headers: { 'x-sutdol-token': TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  });
  splitters();
}

window.require.config({ paths: { vs: '/vs' } });
window.require(['vs/editor/editor.main'], guard(async () => {
  const common = { theme: 'vs-dark', automaticLayout: true, fontSize: 14, minimap: { enabled: false }, scrollBeyondLastLine: false };
  S.editor = monaco.editor.create($('editor'), { ...common, tabSize: 4, insertSpaces: true, renderWhitespace: 'selection', model: null });
  S.diff = monaco.editor.createDiffEditor($('diff'), { ...common, readOnly: true, originalEditable: false, renderSideBySide: true, ignoreTrimWhitespace: false,
    diffWordWrap: 'on', wordWrap: 'on' }); // a defect must not hide past the edge of a pane
  notesUI = createNotesUI({
    $, el, S, api, toast, guard, loadState, openProblem, applyOriginJump, openDeriveFromNote, setCenterView,
    invalidateGraph: () => graphUI?.invalidate(),
    ensureGraph: (opts) => graphUI?.ensureLoaded(opts) ?? Promise.resolve(null),
    onNotesChanged: () => unifiedNotesUI?.render(),
    onWorkspaceClosed: () => unifiedNotesUI?.restoreAfterWorkspaceClose(),
  });
  graphUI = createGraphUI({
    $, el, S, api, toast, guard, openProblem, openNote: (id) => notesUI.openNote(id),
    openDeriveFromProblem, openDeriveFromNote, openCombineProblems, setCenterView,
    onGraphUpdated: () => notesUI?.refreshBacklinks(),
  });
  taggingUI = createTaggingUI({
    $, el, S, api, ai, toast, guard, loadState, refreshProviders, openLogin,
    openProblem, setCenterView, renderList, renderSide,
    onDocumentsChanged: () => unifiedNotesUI?.onDocumentsChanged(),
    onRunsChanged: () => unifiedNotesUI?.onRunsChanged(),
    onSearchStatusChanged: () => unifiedNotesUI?.onSearchStatusChanged(),
    onWorkspaceClosed: () => unifiedNotesUI?.restoreAfterWorkspaceClose(),
    rerunLastSearch: () => unifiedNotesUI?.rerunLastSearch(),
    openRelatedForCurrentProblem: () => unifiedNotesUI?.openRelatedForCurrentProblem(),
    openDocManageMenu: (doc, triggerBtn) => unifiedNotesUI?.openDocManageMenu(doc, triggerBtn),
    closeOtherMenus: (except) => closeOtherPopMenus(except),
    confirmLeaveUnsavedNote: () => notesUI.confirmLeaveUnsavedNote(),
  });
  unifiedNotesUI = createUnifiedNotesUI({
    $, el, S, api, guard, notesUI, taggingUI, renderSide,
    openSettingsToNotesSearch: () => S.openSettingsModal?.({ expandNotesSearch: true }),
    closeOtherMenus: (except) => closeOtherPopMenus(except),
  });
  wire();
  notesUI.wire();
  graphUI.wire();
  taggingUI.wire();
  unifiedNotesUI.wire();
  await loadState();
  const lastId = stored('last', '');
  const initial = (lastId && S.state.problems.find((p) => p.id === lastId))
    || S.state.problems.find((p) => !p.solved)
    || S.state.problems[0];
  if (initial) await openProblem(initial.id);
  if (S.side === 'notes') unifiedNotesUI.ensureBothLoaded();
  await taggingUI.init().catch(() => {});
  unifiedNotesUI.render();
  window.sutdolReady = true;
}));
