// Document Import (local-first v0.3), Automatic Concept Classification, Reader-first Viewer,
// Problem List Concept Filters, Description ⋯ -> 연결된 개념, and Collapsed Settings UI controller.
// Uses real /api/tagging endpoints via app.js's api() and shares the existing top-bar AI selection.
// Sidebar rendering and search are owned exclusively by unified-notes-ui.js.
import {
  CONCEPT_FILTER_MAX,
  MAX_CALLS_MIN,
  MAX_CALLS_MAX,
  DAILY_CALL_LIMIT_MIN,
  DAILY_CALL_LIMIT_MAX,
  UNCLASSIFIED_STATES,
  DOC_STATUS_LABELS,
  DOC_FORMAT_LABELS,
  RUN_STATUS_LABELS,
  RUN_PHASE_LABELS,
  PROBLEM_TAG_STATE_LABELS,
  TAG_ROLE_LABELS,
  TAG_ORIGIN_LABELS,
  TAG_DECISION_LABELS,
  PROBLEM_FIELD_LABELS,
  CONCEPT_SCOPE_LABELS,
  MODEL_STATE_LABELS,
  RUN_ERROR_LABELS,
  createUuid,
  isProviderIsolatedForTagging,
  isRunActiveStatus,
  isTaskActiveStatus,
  detectDocFormat,
  deriveTitleFromFilename,
  decodeUtf8Bytes,
  validateDocumentInput,
  formatBytes,
  sliceHighlights,
  computeSectionHighlight,
  formatRunOneLine,
  formatTaggingError,
  buildRunPayload,
  intersectProblemList,
  hasActiveTagFilter,
  countActiveListFilters,
} from './tagging.js';
import { RUN_MAX_DOCS, buildClassificationConsentText } from './unified-notes.js';
import { positionPopMenu, handlePopMenuKeydown } from './unified-notes-ui.js';
import { formatDateShort } from './linked.js';

export function createTaggingUI(ctx) {
  const {
    $, el, S, api, ai, toast, guard, loadState, refreshProviders, openLogin,
    openProblem, setCenterView, renderList, renderSide,
    onDocumentsChanged, onRunsChanged, onSearchStatusChanged,
    onWorkspaceClosed, rerunLastSearch, openRelatedForCurrentProblem,
    closeOtherMenus, confirmLeaveUnsavedNote,
  } = ctx;

  // ---------- state ----------
  let initialized = false;
  let available = true;
  let documents = [];
  let docsLoaded = false;
  let docsLoading = false;
  let docsLoadError = '';
  let taggingSettings = { revision: 1, autoEnabled: true, dailyCallLimit: 20 };
  let runs = [];
  let searchStatus = null; // { model, documents, activeTaskIds }
  const activeSearchTasks = new Map(); // taskId -> task

  // Polling timers (strictly separated: tagging runs vs local search/model tasks).
  let runPollTimer = null;
  let searchPollTimer = null;
  let runPollFailCount = 0;
  const knownActiveRunIds = new Set();

  // Problem list concept summaries & filters.
  const problemTagMap = new Map(); // problemId -> { problemId, state, tags, heldCount }
  const conceptLabelMap = new Map(); // conceptId -> label
  let listFilterOpen = false;
  const listFilter = {
    lang: 'all',
    kind: 'all',
    solve: 'all',
    tagMode: 'all',
    states: [],
    conceptIds: [],
    match: 'all', // 'all' (AND) | 'any' (OR)
    documentId: '',
  };
  let serverFilteredIds = null; // Set<string> | null
  let listQuerySeq = 0;
  let listFilterError = '';
  let conceptPickerSeq = 0;

  // Open problem description ⋯ -> 연결된 개념 (hidden by default!)
  let problemDetailSeq = 0;
  let currentProblemDetail = null; // GET /api/tagging/problems/:pid
  let problemTagsDrawerOpen = false;
  let problemTagManageOpen = false;
  let selectedTagConceptId = null;
  let lastTagTriggerBtn = null;
  let showHeldList = false;
  let showExcludedList = false;
  let addTagOpen = false;
  let addTagRole = 'core';
  let addTagSearchSeq = 0;
  let addTagResults = [];
  let problemTagError = '';
  let rightMenuTrigger = null;

  // Center #doc-workspace state (navigation stack: doc <-> section <-> concept <-> runs).
  const docNavStack = [];
  let docView = null; // { mode: 'doc'|'section'|'concept'|'runs', ... }
  let docViewSeq = 0;
  let activeDocDetail = null;
  let activeDocConcepts = [];
  let activeDocSectionIdx = 0;
  let activeDocSectionData = null;
  let activeSectionData = null;
  let activeSectionHighlight = null; // { globalStart, globalEnd, quote }
  let activeConceptData = null;
  let activeConceptProblems = [];
  let expandedRunItemsId = null;
  let expandedRunItemsOutcome = 'failed';
  let expandedRunItemsPage = null;

  // Import dialog state (#dlg-doc-import).
  let importItems = []; // { key, title, format, text, status: 'pending'|'ready'|'failed', preview, error, code, savedDoc?, saveCreated? }
  let importSeq = 0;
  let importBusy = false;
  let importReplaceKey = null;
  let importRunRequestId = null;

  // Options / Replace / Delete / Run dialog state.
  let optionsTargetDoc = null;
  let replaceTargetDoc = null;
  let deleteTargetDoc = null;
  let deleteImpact = null;
  let runDialogDocs = [];
  let runDialogRequestId = null;
  let runDialogIsPendingReplace = false;

  // Settings model action idempotency.
  let settingsModelRequestId = null;
  let settingsModelActionKey = '';

  // ---------- shared AI helpers (NO separate AI selector!) ----------
  function currentSharedAI() {
    const cur = ai();
    const provInfo = S.state?.providers?.[cur.provider] || null;
    const label = provInfo?.label || cur.provider || 'AI 미선택';
    const modelText = cur.model ? cur.model : 'CLI 기본값';
    const isolated = isProviderIsolatedForTagging(cur.provider);
    const availableCli = Boolean(provInfo?.available);
    const loggedOut = provInfo?.loggedIn === false;
    return {
      provider: cur.provider,
      model: cur.model || '',
      label,
      modelText,
      isolated,
      available: availableCli,
      loggedOut,
      canTag: availableCli && !loggedOut && isolated,
    };
  }

  function providerLabelOf(key) {
    return S.state?.providers?.[key]?.label || key || 'AI';
  }

  function docTitleOf(id) {
    return documents.find((d) => d.id === id)?.title || id;
  }

  function problemTitleOf(id) {
    return S.state?.problems?.find((p) => p.id === id)?.title || id;
  }

  function renderHighlightedNodes(text, ranges) {
    const frag = document.createDocumentFragment();
    for (const seg of sliceHighlights(text, ranges)) {
      if (seg.highlight) {
        const mark = document.createElement('mark');
        mark.textContent = seg.text;
        frag.append(mark);
      } else {
        frag.append(document.createTextNode(seg.text));
      }
    }
    return frag;
  }

  async function copyText(text, okMsg = '입력 내용을 복사했습니다.') {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg, 'info');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      try { document.execCommand('copy'); toast(okMsg, 'info'); } catch { toast('복사에 실패했습니다.'); }
      ta.remove();
    }
  }

  function renderErrorActions(container, err, { onRetry = null, copyPayload = null, onReloadState = null, onOpenRuns = null } = {}) {
    container.replaceChildren();
    const btns = [];
    if (err?.status === 403 || err?.code === 'TOKEN_INVALID') {
      if (copyPayload) {
        btns.push(el('button', { type: 'button', class: 'btn small', onclick: () => copyText(copyPayload()) }, '입력 내용 복사'));
      }
      btns.push(el('button', { type: 'button', class: 'btn small primary', onclick: () => location.reload() }, '페이지 새로고침'));
    } else if (err?.code === 'REVISION_CONFLICT' && onReloadState) {
      btns.push(el('button', { type: 'button', class: 'btn small primary', onclick: guard(onReloadState) }, '최신 상태 불러오기'));
    } else if (err?.code === 'RUN_ACTIVE') {
      btns.push(el('button', { type: 'button', class: 'btn small primary', onclick: guard(() => {
        if ($('dlg-doc-import').open) $('dlg-doc-import').close();
        if ($('dlg-doc-run').open) $('dlg-doc-run').close();
        return openRunsWorkspace(err.runId);
      }) }, '진행 중인 분류 보기'));
    } else if ((err?.retryable || err?.network) && onRetry) {
      btns.push(el('button', { type: 'button', class: 'btn small primary', onclick: guard(onRetry) }, '다시 시도'));
    }
    if (onOpenRuns && err?.code !== 'RUN_ACTIVE') {
      btns.push(el('button', { type: 'button', class: 'btn small', onclick: guard(onOpenRuns) }, '분류 기록 보기'));
    }
    container.hidden = btns.length === 0;
    if (btns.length) container.replaceChildren(...btns);
  }

  // ---------- server sync ----------
  async function loadDocuments({ silent = false } = {}) {
    docsLoading = true;
    docsLoadError = '';
    try {
      const data = await api('GET', '/api/tagging/documents');
      available = true;
      docsLoaded = true;
      docsLoadError = '';
      documents = Array.isArray(data?.documents) ? data.documents : [];
      if (data?.settings) taggingSettings = data.settings;
      renderListDocFilterOptions();
      onDocumentsChanged?.();
      if (S.centerView === 'doc' && docView?.mode === 'doc' && docView.documentId) {
        if (!documents.some((d) => d.id === docView.documentId)) {
          activeDocDetail = null;
          renderDocWorkspace();
        }
      }
      if (Array.isArray(data?.activeRunIds) && data.activeRunIds.length > 0) {
        scheduleRunPoll(true);
      }
      return data;
    } catch (e) {
      if (e.status === 404 || e.network) available = false;
      docsLoadError = formatTaggingError(e);
      onDocumentsChanged?.();
      if (!silent) return null;
      return null;
    } finally {
      docsLoading = false;
      onDocumentsChanged?.();
    }
  }

  async function ensureDocumentsLoaded() {
    if (docsLoaded) return documents;
    if (docsLoading) return documents;
    await loadDocuments({ silent: false });
    return documents;
  }

  function notifyRunTransition(prevStatus, latest) {
    if (!isRunActiveStatus(prevStatus)) return;
    if (latest.status === 'done' || latest.status === 'partial') {
      toast(`문제 분류 완료 · ${formatRunOneLine(latest)}`, {
        kind: 'info',
        actionLabel: '기록 보기',
        onAction: guard(() => openRunsWorkspace(latest.id)),
      });
    } else if (latest.status === 'paused' || latest.status === 'failed') {
      toast(`분류가 멈췄습니다 · ${formatRunOneLine(latest)}`, {
        kind: 'error',
        actionLabel: '상세',
        onAction: guard(() => openRunsWorkspace(latest.id)),
      });
    }
  }

  async function loadRuns({ silent = false } = {}) {
    try {
      const data = await api('GET', '/api/tagging/runs');
      const prevStatusById = new Map(runs.map((r) => [r.id, r.status]));
      const prevActive = new Set(knownActiveRunIds);
      runs = Array.isArray(data?.runs) ? data.runs : [];
      knownActiveRunIds.clear();
      let finishedNow = false;
      for (const r of runs) {
        if (isRunActiveStatus(r.status)) {
          knownActiveRunIds.add(r.id);
        } else if (prevActive.has(r.id)) {
          const prev = prevStatusById.get(r.id) || 'running';
          notifyRunTransition(prev, r);
          if (r.status === 'done' || r.status === 'partial') finishedNow = true;
        }
      }
      onRunsChanged?.();
      if (S.centerView === 'doc' && docView?.mode === 'runs') renderDocWorkspace();
      if (finishedNow) await onRunFinishedRefresh();
      if (knownActiveRunIds.size > 0) scheduleRunPoll();
      else stopRunPoll();
      return runs;
    } catch (e) {
      if (!silent) toast(formatTaggingError(e));
      return null;
    }
  }

  async function loadSearchStatus({ silent = false } = {}) {
    try {
      const data = await api('GET', '/api/tagging/search/status');
      searchStatus = data;
      onSearchStatusChanged?.();
      if ($('dlg-settings').open) renderSettingsSearchModel();
      if (Array.isArray(data?.activeTaskIds) && data.activeTaskIds.length > 0) {
        scheduleSearchTaskPoll();
      } else {
        activeSearchTasks.clear();
        stopSearchTaskPoll();
      }
      return data;
    } catch (e) {
      if (!silent && $('dlg-settings').open) {
        $('search-model-error').textContent = formatTaggingError(e);
        $('search-model-error').hidden = false;
      }
      return null;
    }
  }

  async function onRunFinishedRefresh() {
    await loadDocuments({ silent: true });
    await refreshProblemListTags();
    if (S.problem) await loadCurrentProblemTags(S.problem.id);
    if (S.centerView === 'doc' && docView?.mode === 'doc' && docView.documentId) {
      await openDocumentDetail(docView.documentId, { push: false }).catch(() => {});
    }
  }

  // ---------- dedicated tagging Run poller (never uses /api/jobs pollJob!) ----------
  function runPollIntervalMs() {
    if (document.hidden) return 5000;
    const expanded = S.side === 'notes' || (S.centerView === 'doc' && docView?.mode === 'runs');
    return expanded ? 1500 : 5000;
  }

  function stopRunPoll() {
    clearTimeout(runPollTimer);
    runPollTimer = null;
  }

  function scheduleRunPoll(immediate = false) {
    stopRunPoll();
    runPollTimer = setTimeout(() => { void pollActiveRuns(); }, immediate ? 50 : runPollIntervalMs());
  }

  async function pollActiveRuns() {
    runPollTimer = null;
    const activeIds = runs.filter((r) => isRunActiveStatus(r.status)).map((r) => r.id);
    if (!activeIds.length) {
      await loadRuns({ silent: true });
      return;
    }
    let stillActive = false;
    let needsPostDoneRefresh = false;
    let hadError = false;
    for (const id of activeIds) {
      try {
        const latest = await api('GET', `/api/tagging/runs/${id}`);
        runPollFailCount = 0;
        const idx = runs.findIndex((r) => r.id === id);
        const prevStatus = idx >= 0 ? runs[idx].status : null;
        if (idx >= 0) runs[idx] = latest;
        else runs.unshift(latest);
        if (isRunActiveStatus(latest.status)) {
          stillActive = true;
          knownActiveRunIds.add(id);
        } else {
          knownActiveRunIds.delete(id);
          notifyRunTransition(prevStatus, latest);
          if (isRunActiveStatus(prevStatus) && (latest.status === 'done' || latest.status === 'partial')) {
            needsPostDoneRefresh = true;
          }
          if (latest.status === 'paused' && latest.errorCode === 'AUTH_REQUIRED') {
            refreshProviders().catch(() => {});
          }
        }
      } catch (e) {
        hadError = true;
        runPollFailCount++;
        if (e.status === 404) {
          knownActiveRunIds.delete(id);
          await loadRuns({ silent: true });
        }
      }
    }
    onRunsChanged?.();
    if (S.centerView === 'doc' && docView?.mode === 'runs') renderDocWorkspace();
    if (needsPostDoneRefresh) await onRunFinishedRefresh();
    if (stillActive) {
      scheduleRunPoll();
    } else if (hadError && runPollFailCount <= 4) {
      // Back off on transient polling failure; NEVER retry POST /runs.
      runPollTimer = setTimeout(() => { void pollActiveRuns(); }, 5000);
    }
  }

  // ---------- dedicated Search Task poller (separate from tagging runs!) ----------
  function stopSearchTaskPoll() {
    clearTimeout(searchPollTimer);
    searchPollTimer = null;
  }

  function scheduleSearchTaskPoll(immediate = false) {
    stopSearchTaskPoll();
    searchPollTimer = setTimeout(() => { void pollActiveSearchTasks(); }, immediate ? 50 : 1500);
  }

  async function pollActiveSearchTasks() {
    searchPollTimer = null;
    const ids = searchStatus?.activeTaskIds || [];
    if (!ids.length) return;
    let stillActive = false;
    let anyFinished = false;
    for (const id of ids) {
      try {
        const t = await api('GET', `/api/tagging/search/tasks/${id}`);
        activeSearchTasks.set(id, t);
        if (isTaskActiveStatus(t.status)) stillActive = true;
        else anyFinished = true;
      } catch {
        anyFinished = true;
      }
    }
    if ($('dlg-settings').open) renderSettingsSearchModel();
    if (anyFinished) {
      await loadSearchStatus({ silent: true });
    } else if (stillActive) {
      scheduleSearchTaskPoll();
    }
  }

  // ---------- Problem List Concept Filtering ----------
  function currentFilterStates() {
    if (listFilter.tagMode === 'all') return [];
    if (listFilter.tagMode === 'unclassified') return UNCLASSIFIED_STATES;
    return [listFilter.tagMode];
  }

  function buildListQueryBody(problemIds = null, cursor = null) {
    const body = {
      conceptIds: [...listFilter.conceptIds],
      match: listFilter.match,
      states: currentFilterStates(),
      limit: 200,
    };
    if (problemIds != null && problemIds.length <= 500) body.problemIds = problemIds;
    if (listFilter.documentId) body.documentId = listFilter.documentId;
    if (cursor) body.cursor = cursor;
    return body;
  }

  async function refreshProblemListTags() {
    const problems = S.state?.problems || [];
    if (!problems.length) {
      problemTagMap.clear();
      serverFilteredIds = null;
      listFilterError = '';
      renderListFilterUI();
      renderList();
      return;
    }
    const mySeq = ++listQuerySeq;
    listFilterError = '';
    const activeServerFilter = hasActiveTagFilter({
      conceptIds: listFilter.conceptIds,
      states: currentFilterStates(),
      documentId: listFilter.documentId,
    });

    async function fetchAllPages(bodyFactory) {
      const collected = [];
      let cursor = null;
      let staleRetries = 0;
      for (;;) {
        try {
          const res = await api('POST', '/api/tagging/problems/query', bodyFactory(cursor));
          if (mySeq !== listQuerySeq) return null;
          collected.push(...(res.items || []));
          if (!res.nextCursor) break;
          cursor = res.nextCursor;
        } catch (e) {
          if (e.code === 'CURSOR_STALE' && staleRetries < 2) {
            staleRetries++;
            collected.length = 0;
            cursor = null;
            continue;
          }
          throw e;
        }
      }
      return collected;
    }

    try {
      const localIds = problems.slice(0, 500).map((p) => p.id);
      const summaryItems = await fetchAllPages((cursor) => ({
        problemIds: localIds,
        conceptIds: [],
        match: 'all',
        states: [],
        limit: 200,
        ...(cursor ? { cursor } : {}),
      }));
      if (summaryItems === null) return;
      problemTagMap.clear();
      for (const item of summaryItems) {
        problemTagMap.set(item.problemId, item);
        for (const t of item.tags || []) conceptLabelMap.set(t.conceptId, t.label);
      }

      if (activeServerFilter) {
        const matchedItems = await fetchAllPages((cursor) => buildListQueryBody(localIds, cursor));
        if (matchedItems === null) return;
        serverFilteredIds = new Set(matchedItems.map((it) => it.problemId));
      } else {
        serverFilteredIds = null;
      }
      renderListFilterUI();
      renderList();
    } catch (e) {
      if (mySeq !== listQuerySeq) return;
      if (activeServerFilter) listFilterError = formatTaggingError(e);
      renderListFilterUI();
      renderList();
    }
  }

  function getFilteredProblems(allProblems) {
    return intersectProblemList(allProblems, listFilter, serverFilteredIds);
  }

  function addConceptFilter(conceptId, label) {
    if (label) conceptLabelMap.set(conceptId, label);
    if (!listFilter.conceptIds.includes(conceptId)) {
      if (listFilter.conceptIds.length >= CONCEPT_FILTER_MAX) {
        toast(`개념 필터는 최대 ${CONCEPT_FILTER_MAX}개까지 선택할 수 있습니다.`);
        return;
      }
      listFilter.conceptIds.push(conceptId);
    }
    if (S.side !== 'list') {
      S.side = 'list';
      S.lastNonGraphSide = 'list';
      renderSide();
    }
    renderListFilterUI();
    void refreshProblemListTags();
  }

  function removeConceptFilter(conceptId, focusFallback = false) {
    const idx = listFilter.conceptIds.indexOf(conceptId);
    if (idx < 0) return;
    listFilter.conceptIds.splice(idx, 1);
    renderListFilterUI();
    void refreshProblemListTags();
    if (focusFallback) {
      requestAnimationFrame(() => {
        const chips = [...$('list-active-filters').querySelectorAll('button.filter-chip-btn')];
        if (chips[idx]) chips[idx].focus();
        else if (chips.at(-1)) chips.at(-1).focus();
        else $('btn-list-filter')?.focus();
      });
    }
  }

  function resetListFilters() {
    listFilter.lang = 'all';
    listFilter.kind = 'all';
    listFilter.solve = 'all';
    listFilter.tagMode = 'all';
    listFilter.states = [];
    listFilter.conceptIds = [];
    listFilter.match = 'all';
    listFilter.documentId = '';
    serverFilteredIds = null;
    listFilterError = '';
    $('lf-concept-search').value = '';
    $('lf-concept-results').hidden = true;
    renderListFilterUI();
    void refreshProblemListTags();
  }

  function renderListDocFilterOptions() {
    const sel = $('lf-doc');
    if (!sel) return;
    const prev = listFilter.documentId;
    sel.replaceChildren(
      el('option', { value: '' }, '전체 글'),
      ...documents.map((d) => el('option', { value: d.id }, d.title)),
    );
    if (prev && documents.some((d) => d.id === prev)) sel.value = prev;
    else {
      listFilter.documentId = '';
      sel.value = '';
    }
  }

  function renderListFilterUI() {
    const filterCount = countActiveListFilters(listFilter);
    const btn = $('btn-list-filter');
    if (btn) {
      btn.textContent = filterCount > 0 ? `필터 (${filterCount})` : '필터';
      btn.setAttribute('aria-expanded', String(listFilterOpen));
      btn.classList.toggle('primary', filterCount > 0);
    }
    const panel = $('list-filter-panel');
    if (panel) panel.hidden = !listFilterOpen;

    if ($('lf-lang')) $('lf-lang').value = listFilter.lang;
    const kindSel = $('lf-kind');
    if (kindSel && S.state?.kinds) {
      if (kindSel.options.length <= 1) {
        kindSel.replaceChildren(
          el('option', { value: 'all' }, '전체'),
          ...Object.entries(S.state.kinds).map(([k, label]) => el('option', { value: k }, label)),
        );
      }
      kindSel.value = listFilter.kind;
    }
    if ($('lf-solve')) $('lf-solve').value = listFilter.solve;
    if ($('lf-tag-state')) $('lf-tag-state').value = listFilter.tagMode;
    if ($('lf-doc')) $('lf-doc').value = listFilter.documentId;
    for (const b of document.querySelectorAll('#lf-match button')) {
      b.setAttribute('aria-pressed', String(b.dataset.match === listFilter.match));
    }

    const chipsBox = $('list-active-filters');
    const chips = [];
    for (const cid of listFilter.conceptIds) {
      const label = conceptLabelMap.get(cid) || cid;
      chips.push(el('button', {
        type: 'button',
        class: 'filter-chip-btn',
        'data-filter-cid': cid,
        'aria-label': `개념 필터 제거: ${label}`,
        title: `${label} 필터 제거 (Enter 또는 Delete)`,
        onclick: () => removeConceptFilter(cid, true),
        onkeydown: (e) => {
          if (e.key === 'Backspace' || e.key === 'Delete') {
            e.preventDefault();
            removeConceptFilter(cid, true);
          }
        },
      }, el('span', {}, label), el('span', { 'aria-hidden': 'true' }, '×')));
    }
    if (listFilter.conceptIds.length > 1) {
      chips.push(el('button', {
        type: 'button',
        class: 'btn small',
        title: '여러 개념 필터 결합 방식 전환 (AND / OR)',
        onclick: () => {
          listFilter.match = listFilter.match === 'all' ? 'any' : 'all';
          renderListFilterUI();
          void refreshProblemListTags();
        },
      }, listFilter.match === 'all' ? 'AND' : 'OR'));
    }
    if (listFilter.tagMode !== 'all') {
      const label = listFilter.tagMode === 'unclassified'
        ? '미분류'
        : (PROBLEM_TAG_STATE_LABELS[listFilter.tagMode] || listFilter.tagMode);
      chips.push(el('button', {
        type: 'button',
        class: 'filter-chip-btn',
        'aria-label': `분류 상태 필터 제거: ${label}`,
        onclick: () => {
          listFilter.tagMode = 'all';
          renderListFilterUI();
          void refreshProblemListTags();
          $('btn-list-filter')?.focus();
        },
      }, el('span', {}, `분류: ${label}`), el('span', { 'aria-hidden': 'true' }, '×')));
    }
    if (listFilter.documentId) {
      const label = docTitleOf(listFilter.documentId);
      chips.push(el('button', {
        type: 'button',
        class: 'filter-chip-btn',
        'aria-label': `글 필터 제거: ${label}`,
        onclick: () => {
          listFilter.documentId = '';
          renderListFilterUI();
          void refreshProblemListTags();
          $('btn-list-filter')?.focus();
        },
      }, el('span', {}, `글: ${label}`), el('span', { 'aria-hidden': 'true' }, '×')));
    }
    chipsBox.hidden = chips.length === 0;
    chipsBox.replaceChildren(...chips);

    const errBox = $('list-filter-error');
    errBox.hidden = !listFilterError;
    errBox.textContent = listFilterError;

    const total = S.state?.problems?.length || 0;
    const shown = getFilteredProblems(S.state?.problems || []).length;
    $('lf-status').textContent = filterCount > 0 ? `${shown}/${total}개 표시` : `${total}개`;
  }

  /**
   * v0.3 rule (unified-notes.md §6): automatic tag chips in the problem list are HIDDEN by default
   * so the default list stays clean and compact. Only show matched/state cues when a classification filter is active.
   */
  function renderProblemRowTags(problem) {
    const activeFilter = hasActiveTagFilter({
      conceptIds: listFilter.conceptIds,
      states: currentFilterStates(),
      documentId: listFilter.documentId,
    });
    if (!activeFilter) return null;
    const row = problemTagMap.get(problem.id);
    if (!row) return null;
    const tags = row.tags || [];
    const showUnclassified = tags.length === 0 && listFilter.tagMode !== 'all';
    if (!tags.length && !showUnclassified) return null;
    const kids = [];
    for (const t of tags.slice(0, 2)) {
      kids.push(el('button', {
        type: 'button',
        class: `p-tag-btn ${t.origin === 'pin' ? 'pin' : ''}`,
        'data-concept-id': t.conceptId,
        title: `${t.label} (${TAG_ROLE_LABELS[t.role] || t.role} · ${TAG_ORIGIN_LABELS[t.origin] || t.origin}) — 눌러서 같은 개념 필터`,
        onclick: (e) => {
          e.stopPropagation();
          addConceptFilter(t.conceptId, t.label);
        },
      }, t.label));
    }
    if (tags.length > 2) {
      kids.push(el('span', { class: 'p-tag-more', title: tags.slice(2).map((t) => t.label).join(', ') }, `+${tags.length - 2}`));
    }
    if (showUnclassified) {
      const stLabel = PROBLEM_TAG_STATE_LABELS[row.state] || row.state;
      kids.push(el('span', { class: 'p-tag-state' }, `미분류 · ${stLabel}`));
    }
    return el('div', { class: 'p-tags' }, ...kids);
  }

  // ---------- Problem Description ⋯ Menu & User-Opened "연결된 개념" Detail ----------
  function closeProblemRightMenu({ restoreFocus = false } = {}) {
    const menu = $('problem-right-menu');
    const trigger = rightMenuTrigger;
    rightMenuTrigger = null;
    if (menu) menu.hidden = true;
    $('btn-problem-right-menu')?.setAttribute('aria-expanded', 'false');
    if (restoreFocus && trigger) trigger.focus();
  }

  function openProblemRightMenu(anchorBtn) {
    if (!S.problem) return;
    const menu = $('problem-right-menu');
    if (!menu.hidden) {
      closeProblemRightMenu({ restoreFocus: true });
      return;
    }
    closeOtherMenus?.('problem-right');
    rightMenuTrigger = anchorBtn;
    anchorBtn.setAttribute('aria-expanded', 'true');

    const summary = problemTagMap.get(S.problem.id);
    const appliedCount = currentProblemDetail
      ? (currentProblemDetail.details || []).filter((d) => d.decision === 'applied').length
      : (summary?.tags?.length || 0);
    const conceptLabel = appliedCount > 0 ? `연결된 개념 (${appliedCount})` : '연결된 개념';

    menu.replaceChildren(
      el('button', {
        type: 'button', role: 'menuitem', 'data-pr-action': 'concepts',
        onclick: guard(async () => {
          closeProblemRightMenu();
          problemTagsDrawerOpen = !problemTagsDrawerOpen;
          if (problemTagsDrawerOpen && S.problem) {
            await loadCurrentProblemTags(S.problem.id, { forceFetch: true });
          } else {
            renderProblemTagsBox();
          }
          if (problemTagsDrawerOpen) {
            $('doc-tags-box')?.querySelector('button')?.focus();
          }
        }),
      }, problemTagsDrawerOpen ? '연결된 개념 닫기' : conceptLabel),
      el('button', {
        type: 'button', role: 'menuitem', 'data-pr-action': 'related',
        onclick: () => {
          closeProblemRightMenu();
          openRelatedForCurrentProblem?.();
        },
      }, '이 문제와 관련된 내용 보기'),
    );
    positionPopMenu(menu, anchorBtn);
    menu.querySelector('button[role="menuitem"]')?.focus();
  }

  async function loadCurrentProblemTags(problemId, { forceFetch = false } = {}) {
    const mySeq = ++problemDetailSeq;
    problemTagError = '';

    const summary = problemTagMap.get(problemId);
    const shouldFetch = forceFetch
      || documents.length > 0
      || (summary && (summary.tags?.length > 0 || summary.heldCount > 0 || summary.state !== 'unprocessed'));

    if (!shouldFetch) {
      currentProblemDetail = null;
      renderProblemTagsBox();
      return;
    }

    try {
      const data = await api('GET', `/api/tagging/problems/${problemId}`);
      if (mySeq !== problemDetailSeq || S.problem?.id !== problemId) return;
      currentProblemDetail = data;
      for (const d of data.details || []) conceptLabelMap.set(d.conceptId, d.label);
      renderProblemTagsBox();
    } catch (e) {
      if (mySeq !== problemDetailSeq || S.problem?.id !== problemId) return;
      currentProblemDetail = null;
      if (e.status !== 404) problemTagError = formatTaggingError(e);
      renderProblemTagsBox();
    }
  }

  async function applyProblemOverride(problemId, conceptId, payload) {
    problemTagError = '';
    try {
      await api('PUT', `/api/tagging/problems/${problemId}/concepts/${conceptId}`, payload);
      await loadCurrentProblemTags(problemId, { forceFetch: true });
      if (payload.action === 'exclude') {
        selectedTagConceptId = null;
      } else if (currentProblemDetail?.details?.some((d) => d.conceptId === conceptId)) {
        selectedTagConceptId = conceptId;
      }
      renderProblemTagsBox();
      await refreshProblemListTags();
      await loadDocuments({ silent: true });
      const msg = payload.action === 'pin'
        ? '개념을 수동 고정했습니다.'
        : payload.action === 'exclude'
          ? '이 문제에서 개념을 제외했습니다.'
          : '개념을 자동 판정으로 복원했습니다.';
      toast(msg, 'info');
    } catch (e) {
      if (e.code === 'REVISION_CONFLICT') {
        problemTagError = '다른 곳에서 이 개념의 수동 결정이 변경되었습니다. 최신 상태를 불러왔습니다.';
        await loadCurrentProblemTags(problemId, { forceFetch: true });
        renderProblemTagsBox();
        return;
      }
      problemTagError = formatTaggingError(e);
      renderProblemTagsBox();
    }
  }

  function renderTagEvidenceCard(detail, problemId) {
    const isPin = detail.origin === 'pin';
    const isExcluded = detail.decision === 'excluded';
    const rev = detail.overrideRevision ?? 0;

    const manageActions = [];
    if (isExcluded) {
      manageActions.push(el('button', {
        type: 'button', class: 'btn small primary',
        onclick: guard(() => applyProblemOverride(problemId, detail.conceptId, { action: 'auto', revision: rev })),
      }, '자동으로 복원'));
      manageActions.push(el('button', {
        type: 'button', class: 'btn small',
        onclick: guard(() => applyProblemOverride(problemId, detail.conceptId, { action: 'pin', role: detail.role || 'core', revision: rev })),
      }, '고정'));
    } else if (isPin) {
      const otherRole = detail.role === 'core' ? 'application' : 'core';
      manageActions.push(el('button', {
        type: 'button', class: 'btn small',
        onclick: guard(() => applyProblemOverride(problemId, detail.conceptId, { action: 'pin', role: otherRole, revision: rev })),
      }, `${TAG_ROLE_LABELS[otherRole]}으로 변경`));
      manageActions.push(el('button', {
        type: 'button', class: 'btn small',
        onclick: guard(() => applyProblemOverride(problemId, detail.conceptId, { action: 'auto', revision: rev })),
      }, '자동으로 복원'));
      manageActions.push(el('button', {
        type: 'button', class: 'btn small warn',
        onclick: guard(() => applyProblemOverride(problemId, detail.conceptId, { action: 'exclude', revision: rev })),
      }, '이 문제에서 제외'));
    } else {
      manageActions.push(el('button', {
        type: 'button', class: 'btn small primary',
        onclick: guard(() => applyProblemOverride(problemId, detail.conceptId, { action: 'pin', role: detail.role || 'core', revision: rev })),
      }, '고정'));
      if (detail.decision === 'held') {
        const altRole = detail.role === 'core' ? 'application' : 'core';
        manageActions.push(el('button', {
          type: 'button', class: 'btn small',
          onclick: guard(() => applyProblemOverride(problemId, detail.conceptId, { action: 'pin', role: altRole, revision: rev })),
        }, `${TAG_ROLE_LABELS[altRole]}으로 고정`));
      }
      manageActions.push(el('button', {
        type: 'button', class: 'btn small warn',
        onclick: guard(() => applyProblemOverride(problemId, detail.conceptId, { action: 'exclude', revision: rev })),
      }, '이 문제에서 제외'));
    }

    const evidenceNodes = [];
    const evList = Array.isArray(detail.evidence) ? detail.evidence : [];
    if (!evList.length) {
      evidenceNodes.push(el('div', { class: 'muted' }, isPin ? '원문 없음 (삭제된 글 또는 수동 고정)' : '표시할 원문 근거가 없습니다.'));
    } else {
      for (const ev of evList) {
        const src = ev.source || {};
        const docTitle = docTitleOf(src.documentId);
        const fieldLabel = PROBLEM_FIELD_LABELS[ev.problemField] || ev.problemField || '문제 근거';
        evidenceNodes.push(el('div', { class: 'doc-evidence-item' },
          el('div', { class: 'row between' },
            el('strong', {}, docTitle),
            src.documentId && src.versionId && src.sectionId
              ? el('button', {
                type: 'button', class: 'btn small',
                onclick: guard(() => openSectionReader({
                  documentId: src.documentId,
                  versionId: src.versionId,
                  sectionId: src.sectionId,
                  title: docTitle,
                  globalStart: src.start,
                  globalEnd: src.end,
                  quote: src.quote,
                })),
              }, '원문 보기')
              : el('span', { class: 'muted' }, '원문 없음')),
          src.quote ? el('pre', { class: 'doc-evidence-quote' }, src.quote) : null,
          ev.problemExcerpt ? el('div', {}, el('span', { class: 'muted' }, `${fieldLabel}: `), ev.problemExcerpt) : null,
          ev.reason ? el('div', { class: 'muted' }, `근거: ${ev.reason}`) : null));
      }
    }

    const primaryRow = el('div', { class: 'row' },
      el('button', {
        type: 'button', class: 'btn small',
        onclick: () => addConceptFilter(detail.conceptId, detail.label),
      }, '같은 개념 필터'),
      !problemTagManageOpen
        ? el('button', {
          type: 'button', class: 'btn small',
          onclick: () => { problemTagManageOpen = true; renderProblemTagsBox(); },
        }, '고정·제외 관리')
        : null);

    return el('div', {
      id: 'doc-tag-detail',
      class: 'doc-tag-detail',
      tabindex: -1,
      onkeydown: (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          selectedTagConceptId = null;
          renderProblemTagsBox();
          lastTagTriggerBtn?.focus();
        }
      },
    },
    el('div', { class: 'row between' },
      el('div', { class: 'row' },
        el('strong', {}, detail.label),
        el('span', { class: 'type-pill' }, TAG_ROLE_LABELS[detail.role] || detail.role),
        el('span', { class: 'type-pill' }, TAG_ORIGIN_LABELS[detail.origin] || detail.origin),
        el('span', { class: 'type-pill' }, TAG_DECISION_LABELS[detail.decision] || detail.decision)),
      el('button', {
        type: 'button', class: 'gen-dismiss', title: '상세 닫기', 'aria-label': '개념 상세 닫기',
        onclick: () => {
          selectedTagConceptId = null;
          renderProblemTagsBox();
          lastTagTriggerBtn?.focus();
        },
      }, '×')),
    ...evidenceNodes,
    primaryRow,
    problemTagManageOpen ? el('div', { class: 'row', 'data-tag-manage-actions': 'true' }, ...manageActions) : null);
  }

  async function searchActiveConceptsForPin(query) {
    const mySeq = ++addTagSearchSeq;
    try {
      const res = await api('POST', '/api/tagging/concepts/query', { q: query || '', limit: 30 });
      if (mySeq !== addTagSearchSeq) return;
      addTagResults = res.items || [];
      for (const c of addTagResults) conceptLabelMap.set(c.id, c.label);
      renderPinPickerResults();
    } catch (e) {
      if (mySeq !== addTagSearchSeq) return;
      const box = $('doc-pin-results');
      if (box) box.replaceChildren(el('p', { class: 'error' }, formatTaggingError(e)));
    }
  }

  function renderPinPickerResults() {
    const box = $('doc-pin-results');
    if (!box || !S.problem) return;
    const pid = S.problem.id;
    if (!addTagResults.length) {
      box.replaceChildren(el('div', { class: 'muted' }, '활성 개념이 없습니다. 먼저 가져온 글로 문제 분류를 실행하세요.'));
      return;
    }
    const existingMap = new Map((currentProblemDetail?.details || []).map((d) => [d.conceptId, d]));
    box.replaceChildren(...addTagResults.map((c) => {
      const existing = existingMap.get(c.id);
      const rev = existing?.overrideRevision ?? 0;
      const scopeLabel = CONCEPT_SCOPE_LABELS[c.scope] || c.scope;
      return el('button', {
        type: 'button',
        onclick: guard(async () => {
          addTagOpen = false;
          await applyProblemOverride(pid, c.id, { action: 'pin', role: addTagRole, revision: rev });
        }),
      },
      el('span', {}, `${c.label} (${scopeLabel})`),
      el('span', { class: 'muted' }, `${c.problemCount ?? 0}문제`));
    }));
  }

  function renderProblemTagsBox() {
    const box = $('doc-tags-box');
    if (!box) return;
    // v0.3 rule (unified-notes.md §6): hidden by default until user opens via 설명 ⋯ -> 연결된 개념!
    if (!S.problem || !problemTagsDrawerOpen) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;

    const detail = currentProblemDetail;
    const details = detail?.details || [];
    const applied = details.filter((d) => d.decision === 'applied');
    const held = details.filter((d) => d.decision === 'held');
    const excluded = details.filter((d) => d.decision === 'excluded');
    const pid = S.problem.id;
    const stateLabel = detail?.state ? (PROBLEM_TAG_STATE_LABELS[detail.state] || detail.state) : '';

    const headBtns = [
      el('button', {
        type: 'button', class: 'btn small', id: 'btn-tag-manage',
        'aria-expanded': String(problemTagManageOpen),
        onclick: () => {
          problemTagManageOpen = !problemTagManageOpen;
          if (!problemTagManageOpen) {
            addTagOpen = false;
            showHeldList = false;
            showExcludedList = false;
          }
          renderProblemTagsBox();
        },
      }, problemTagManageOpen ? '관리 닫기' : '관리'),
      el('button', {
        type: 'button', class: 'gen-dismiss', id: 'btn-doc-tags-close',
        title: '연결된 개념 닫기', 'aria-label': '연결된 개념 닫기',
        onclick: () => {
          problemTagsDrawerOpen = false;
          selectedTagConceptId = null;
          renderProblemTagsBox();
          $('btn-problem-right-menu')?.focus();
        },
      }, '×'),
    ];

    const kids = [
      el('div', { class: 'doc-tags-head' },
        el('span', { class: 'doc-tags-title' }, '연결된 개념'),
        el('div', { class: 'row' }, ...headBtns)),
    ];

    if (problemTagError) {
      kids.push(el('p', { class: 'error', style: 'margin:0' }, problemTagError));
    }

    if (applied.length > 0) {
      kids.push(el('div', { class: 'doc-tags-row', 'data-doc-tags': 'applied' }, ...applied.map((t) => el('button', {
        type: 'button',
        class: `doc-tag-btn ${t.origin === 'pin' ? 'pin' : ''} ${selectedTagConceptId === t.conceptId ? 'active' : ''}`,
        'data-concept-id': t.conceptId,
        'aria-expanded': String(selectedTagConceptId === t.conceptId),
        onclick: (e) => {
          lastTagTriggerBtn = e.currentTarget;
          selectedTagConceptId = selectedTagConceptId === t.conceptId ? null : t.conceptId;
          renderProblemTagsBox();
        },
      },
      el('span', {}, t.label),
      el('span', { class: 'doc-tag-meta' }, `${TAG_ROLE_LABELS[t.role] || t.role}·${TAG_ORIGIN_LABELS[t.origin] || t.origin}`)))));
    } else {
      kids.push(el('div', { class: 'muted', style: 'font-size:12px' },
        `연결된 개념 없음${stateLabel ? ` · ${stateLabel}` : ''}`));
    }

    // Management controls: manual add, held candidates, excluded items — revealed ONLY via "관리".
    if (problemTagManageOpen) {
      const mBtns = [
        el('button', {
          type: 'button', class: 'btn small', id: 'btn-add-problem-tag',
          onclick: () => {
            addTagOpen = !addTagOpen;
            renderProblemTagsBox();
            if (addTagOpen) {
              void searchActiveConceptsForPin('');
              $('doc-pin-search')?.focus();
            }
          },
        }, addTagOpen ? '수동 추가 닫기' : '+ 개념 수동 추가'),
      ];
      if (held.length > 0) {
        mBtns.push(el('button', {
          type: 'button', class: 'btn small', id: 'btn-toggle-held',
          'aria-expanded': String(showHeldList),
          onclick: () => { showHeldList = !showHeldList; renderProblemTagsBox(); },
        }, `보류 후보 (${held.length})`));
      }
      if (excluded.length > 0) {
        mBtns.push(el('button', {
          type: 'button', class: 'btn small', id: 'btn-toggle-excluded',
          'aria-expanded': String(showExcludedList),
          onclick: () => { showExcludedList = !showExcludedList; renderProblemTagsBox(); },
        }, `제외됨 (${excluded.length})`));
      }
      kids.push(el('div', { class: 'row', id: 'doc-tag-manage-bar' }, ...mBtns));
    }

    if (problemTagManageOpen && showHeldList && held.length > 0) {
      kids.push(el('div', { class: 'doc-tags-row', 'data-doc-tags': 'held' },
        el('span', { class: 'muted', style: 'font-size:11px' }, '보류:'),
        ...held.map((t) => el('button', {
          type: 'button',
          class: `doc-tag-btn held ${selectedTagConceptId === t.conceptId ? 'active' : ''}`,
          'data-concept-id': t.conceptId,
          onclick: (e) => {
            lastTagTriggerBtn = e.currentTarget;
            selectedTagConceptId = selectedTagConceptId === t.conceptId ? null : t.conceptId;
            renderProblemTagsBox();
          },
        }, t.label, el('span', { class: 'doc-tag-meta' }, TAG_ROLE_LABELS[t.role] || t.role)))));
    }

    if (problemTagManageOpen && showExcludedList && excluded.length > 0) {
      kids.push(el('div', { class: 'doc-tags-row', 'data-doc-tags': 'excluded' },
        el('span', { class: 'muted', style: 'font-size:11px' }, '제외됨:'),
        ...excluded.map((t) => el('button', {
          type: 'button',
          class: `doc-tag-btn excluded ${selectedTagConceptId === t.conceptId ? 'active' : ''}`,
          'data-concept-id': t.conceptId,
          onclick: (e) => {
            lastTagTriggerBtn = e.currentTarget;
            selectedTagConceptId = selectedTagConceptId === t.conceptId ? null : t.conceptId;
            renderProblemTagsBox();
          },
        }, t.label))));
    }

    const activeDetail = selectedTagConceptId ? details.find((d) => d.conceptId === selectedTagConceptId) : null;
    if (activeDetail) {
      kids.push(renderTagEvidenceCard(activeDetail, pid));
    }

    if (problemTagManageOpen && addTagOpen) {
      kids.push(el('div', { class: 'doc-pin-picker' },
        el('div', { class: 'row between' },
          el('span', {}, '활성 개념 검색 후 수동 고정'),
          el('div', { class: 'seg compact', role: 'group', 'aria-label': '고정 역할' },
            el('button', {
              type: 'button', 'aria-pressed': String(addTagRole === 'core'),
              onclick: () => { addTagRole = 'core'; renderProblemTagsBox(); },
            }, '핵심'),
            el('button', {
              type: 'button', 'aria-pressed': String(addTagRole === 'application'),
              onclick: () => { addTagRole = 'application'; renderProblemTagsBox(); },
            }, '응용'))),
        el('input', {
          id: 'doc-pin-search', type: 'text', placeholder: '개념 이름 또는 별칭 검색',
          'aria-label': '고정할 활성 개념 검색', autocomplete: 'off',
          oninput: (e) => { void searchActiveConceptsForPin(e.target.value); },
        }),
        el('div', { id: 'doc-pin-results', class: 'lf-concept-results' })));
    }

    box.replaceChildren(...kids);
    if (problemTagManageOpen && addTagOpen) renderPinPickerResults();
  }

  // ---------- Center #doc-workspace (Reader-first Document Viewer, Section Reader, Concept Detail, Runs) ----------
  function pushDocView(nextView, { push = true } = {}) {
    if (push && docView && S.centerView === 'doc') {
      docNavStack.push(docView);
    }
    docView = nextView;
    setCenterView('doc');
    onDocumentsChanged?.();
    renderDocWorkspace();
  }

  function closeDocWorkspace() {
    docNavStack.length = 0;
    docView = null;
    setCenterView('problem');
    onDocumentsChanged?.();
    onWorkspaceClosed?.('doc');
  }

  function goBackDocWorkspace() {
    const prev = docNavStack.pop();
    if (!prev) {
      closeDocWorkspace();
      return;
    }
    docView = prev;
    if (prev.mode === 'doc') void openDocumentDetail(prev.documentId, { push: false });
    else if (prev.mode === 'concept') void openConceptDetail(prev.conceptId, { push: false });
    else if (prev.mode === 'runs') void openRunsWorkspace(prev.focusRunId, { push: false });
    else renderDocWorkspace();
  }

  async function loadDocInlineSection(doc, idx, expectedSeq) {
    const sec = doc.sections?.[idx];
    if (!sec) {
      activeDocSectionData = null;
      return;
    }
    activeDocSectionIdx = idx;
    activeDocSectionData = null;
    renderDocWorkspace();
    try {
      const data = await api('GET', `/api/tagging/documents/${doc.id}/versions/${doc.currentVersionId}/sections/${sec.id}`);
      if (expectedSeq !== docViewSeq) return;
      activeDocSectionData = data;
      renderDocWorkspace();
    } catch (e) {
      if (expectedSeq !== docViewSeq) return;
      activeDocSectionData = { error: formatTaggingError(e) };
      renderDocWorkspace();
    }
  }

  async function openDocumentDetail(documentId, { push = true } = {}) {
    if (S.centerView === 'note' && confirmLeaveUnsavedNote && !confirmLeaveUnsavedNote()) return;
    const mySeq = ++docViewSeq;
    activeDocDetail = null;
    activeDocConcepts = [];
    activeDocSectionIdx = 0;
    activeDocSectionData = null;
    pushDocView({ mode: 'doc', documentId, loading: true, error: '' }, { push });
    try {
      const [doc, conceptsRes] = await Promise.all([
        api('GET', `/api/tagging/documents/${documentId}`),
        api('POST', '/api/tagging/concepts/query', { documentId, limit: 200 }),
      ]);
      if (mySeq !== docViewSeq) return;
      activeDocDetail = doc;
      activeDocConcepts = conceptsRes.items || [];
      for (const c of activeDocConcepts) conceptLabelMap.set(c.id, c.label);
      docView = { mode: 'doc', documentId, loading: false, error: '' };
      if (doc.sections?.length) {
        const first = doc.sections[0];
        const secData = await api('GET', `/api/tagging/documents/${doc.id}/versions/${doc.currentVersionId}/sections/${first.id}`).catch((e) => ({ error: formatTaggingError(e) }));
        if (mySeq !== docViewSeq) return;
        activeDocSectionData = secData;
      }
      renderDocWorkspace();
    } catch (e) {
      if (mySeq !== docViewSeq) return;
      docView = { mode: 'doc', documentId, loading: false, error: formatTaggingError(e), errorObj: e };
      if (e.code === 'DOCUMENT_MISSING' || e.status === 404) void loadDocuments({ silent: true });
      renderDocWorkspace();
    }
  }

  async function openSectionReader({
    documentId, versionId, sectionId, title, globalStart = null, globalEnd = null,
    quote = null, fromSearch = false, fromRelated = false,
  }, { push = true } = {}) {
    if (S.centerView === 'note' && confirmLeaveUnsavedNote && !confirmLeaveUnsavedNote()) return;
    const mySeq = ++docViewSeq;
    activeSectionData = null;
    activeSectionHighlight = globalStart != null && globalEnd != null ? { globalStart, globalEnd, quote } : null;
    pushDocView({
      mode: 'section', documentId, versionId, sectionId,
      title: title || docTitleOf(documentId), fromSearch, fromRelated, loading: true, error: '',
    }, { push });
    try {
      const sec = await api('GET', `/api/tagging/documents/${documentId}/versions/${versionId}/sections/${sectionId}`);
      if (mySeq !== docViewSeq) return;
      activeSectionData = sec;
      docView = { ...docView, loading: false, error: '' };
      renderDocWorkspace();
      requestAnimationFrame(() => {
        const mark = $('doc-workspace-body')?.querySelector('.doc-section-pre mark');
        if (mark) mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
    } catch (e) {
      if (mySeq !== docViewSeq) return;
      docView = { ...docView, loading: false, error: formatTaggingError(e), errorObj: e };
      if (e.code === 'DOCUMENT_MISSING' || e.status === 404) void loadDocuments({ silent: true });
      renderDocWorkspace();
    }
  }

  async function openConceptDetail(conceptId, { push = true } = {}) {
    if (S.centerView === 'note' && confirmLeaveUnsavedNote && !confirmLeaveUnsavedNote()) return;
    const mySeq = ++docViewSeq;
    activeConceptData = null;
    activeConceptProblems = [];
    pushDocView({ mode: 'concept', conceptId, loading: true, error: '' }, { push });
    try {
      const [concept, probRes] = await Promise.all([
        api('GET', `/api/tagging/concepts/${conceptId}`),
        api('POST', '/api/tagging/problems/query', { conceptIds: [conceptId], match: 'all', states: [], limit: 200 }),
      ]);
      if (mySeq !== docViewSeq) return;
      activeConceptData = concept;
      conceptLabelMap.set(concept.id, concept.label);
      activeConceptProblems = probRes.items || [];
      docView = { mode: 'concept', conceptId, loading: false, error: '' };
      renderDocWorkspace();
    } catch (e) {
      if (mySeq !== docViewSeq) return;
      docView = { mode: 'concept', conceptId, loading: false, error: formatTaggingError(e), errorObj: e };
      renderDocWorkspace();
    }
  }

  async function openRunsWorkspace(focusRunId = null, { push = true } = {}) {
    if (S.centerView === 'note' && confirmLeaveUnsavedNote && !confirmLeaveUnsavedNote()) return;
    const mySeq = ++docViewSeq;
    expandedRunItemsId = null;
    expandedRunItemsPage = null;
    pushDocView({ mode: 'runs', focusRunId, loading: true, error: '' }, { push });
    try {
      await loadRuns({ silent: true });
      if (mySeq !== docViewSeq) return;
      docView = { mode: 'runs', focusRunId, loading: false, error: '' };
      renderDocWorkspace();
    } catch (e) {
      if (mySeq !== docViewSeq) return;
      docView = { mode: 'runs', focusRunId, loading: false, error: formatTaggingError(e) };
      renderDocWorkspace();
    }
  }

  function renderDocWorkspace() {
    const probTab = $('doc-tab-problem');
    if (S.problem) {
      probTab.hidden = false;
      probTab.textContent = S.problem.title;
    } else {
      probTab.hidden = true;
    }
    $('btn-doc-back').hidden = docNavStack.length === 0;

    const body = $('doc-workspace-body');
    if (!docView) {
      $('doc-tab-current').textContent = '가져온 글';
      body.replaceChildren();
      return;
    }

    if (docView.loading) {
      $('doc-tab-current').textContent = docView.mode === 'runs' ? '분류 기록' : '불러오는 중…';
      body.replaceChildren(el('p', { class: 'progress' }, '불러오는 중…'));
      return;
    }

    if (docView.error) {
      $('doc-tab-current').textContent = '오류';
      const acts = [];
      if (docView.errorObj?.code === 'VERSION_CHANGED') {
        if (docView.fromSearch || docView.fromRelated) {
          acts.push(el('button', {
            type: 'button', class: 'btn small primary',
            onclick: () => { closeDocWorkspace(); rerunLastSearch?.(); },
          }, '최신 버전으로 다시 찾기'));
        }
        if (docView.documentId) {
          acts.push(el('button', {
            type: 'button', class: 'btn small',
            onclick: guard(() => openDocumentDetail(docView.documentId, { push: false })),
          }, '최신 원문 열기'));
        }
      }
      body.replaceChildren(
        el('div', { class: 'doc-card' },
          el('p', { class: 'error' }, docView.error),
          acts.length ? el('div', { class: 'row' }, ...acts) : null));
      return;
    }

    if (docView.mode === 'doc') renderDocDetailBody(body);
    else if (docView.mode === 'section') renderSectionReaderBody(body);
    else if (docView.mode === 'concept') renderConceptDetailBody(body);
    else if (docView.mode === 'runs') renderRunsBody(body);
  }

  /** Reader-first document viewer: prioritizes Title, Sections, and read-only Body text (unified-notes.md §3). */
  function renderDocDetailBody(body) {
    const doc = activeDocDetail;
    if (!doc) {
      body.replaceChildren(el('p', { class: 'muted' }, '글이 삭제되었거나 찾을 수 없습니다.'));
      return;
    }
    $('doc-tab-current').textContent = doc.title;

    const sections = doc.sections || [];
    const curSec = sections[activeDocSectionIdx] || sections[0] || null;
    const curHeading = curSec ? (curSec.headingPath || ['본문']).join(' › ') : '본문';

    let bodyNode;
    if (!curSec) {
      bodyNode = el('p', { class: 'muted' }, '표시할 절이 없습니다.');
    } else if (!activeDocSectionData) {
      bodyNode = el('p', { class: 'progress' }, '본문을 불러오는 중…');
    } else if (activeDocSectionData.error) {
      bodyNode = el('p', { class: 'error' }, activeDocSectionData.error);
    } else {
      // Safe text-only rendering: zero raw HTML execution, zero external image/script loads.
      bodyNode = el('pre', { class: 'doc-section-pre' }, activeDocSectionData.text || '');
    }

    const headerCard = el('div', { class: 'doc-card' },
      el('div', { class: 'doc-reader-head' },
        el('div', { class: 'row' },
          el('h2', {}, doc.title),
          el('span', { class: 'type-pill' }, '원문 읽기 전용'),
          el('span', { class: 'type-pill' }, DOC_FORMAT_LABELS[doc.format] || doc.format),
          doc.pendingVersionId ? el('span', { class: 'type-pill' }, '교체 대기') : null),
        el('button', {
          type: 'button',
          class: 'btn icon small un-menu-trigger',
          id: 'btn-doc-viewer-menu',
          title: '글 관리',
          'aria-label': '글 관리 메뉴',
          'aria-haspopup': 'menu',
          'aria-expanded': 'false',
          onclick: (e) => {
            e.stopPropagation();
            ctx.openDocManageMenu?.(doc, e.currentTarget);
          },
        }, '⋯')),
      doc.pendingVersionId
        ? el('div', { class: 'conflict-box' },
          el('p', {}, '새 버전 교체본이 대기 중입니다. 전체 문제 분류가 성공하면 새 버전으로 교체되며, 그전까지 이전 버전이 유지됩니다.'),
          el('div', { class: 'row' },
            el('button', {
              type: 'button', class: 'btn small primary',
              onclick: () => openRunDialog([doc], { isPendingReplace: true }),
            }, '교체본 분류 실행')))
        : null,
      sections.length > 1
        ? el('div', { class: 'doc-sec-tabs', role: 'tablist', 'aria-label': '절 목록' },
          ...sections.map((s, idx) => el('button', {
            type: 'button',
            role: 'tab',
            class: `doc-sec-tab ${idx === activeDocSectionIdx ? 'active' : ''}`,
            'aria-selected': String(idx === activeDocSectionIdx),
            onclick: () => { void loadDocInlineSection(doc, idx, docViewSeq); },
          }, `${s.ordinal + 1}. ${(s.headingPath || ['본문']).join(' › ')}`)))
        : null,
      el('div', { class: 'doc-breadcrumb' },
        el('span', {}, curHeading),
        curSec ? el('span', { class: 'muted' }, `· ${(curSec.end - curSec.start).toLocaleString('ko-KR')}자`) : null),
      bodyNode);

    const kids = [headerCard];

    if (activeDocConcepts.length > 0) {
      kids.push(el('details', { class: 'doc-card doc-concepts-details' },
        el('summary', {}, `이 글에서 추출된 개념 (${activeDocConcepts.length})`),
        el('ul', { class: 'doc-concept-list', style: 'margin-top:8px' }, ...activeDocConcepts.map((c) => el('li', {},
          el('button', {
            type: 'button', class: 'doc-section-btn',
            onclick: guard(() => openConceptDetail(c.id)),
          },
          el('div', {},
            el('strong', {}, c.label),
            ' ',
            el('span', { class: 'type-pill' }, CONCEPT_SCOPE_LABELS[c.scope] || c.scope),
            c.definition ? el('div', { class: 'muted', style: 'font-size:12px;margin-top:2px' }, c.definition) : null),
          el('span', { class: 'muted' }, `문제 ${c.problemCount ?? 0}`)))))));
    }

    body.replaceChildren(...kids);
  }

  function renderSectionReaderBody(body) {
    const sec = activeSectionData;
    if (!sec) {
      body.replaceChildren(el('p', { class: 'muted' }, '절 내용을 불러오지 못했습니다.'));
      return;
    }
    const heading = (sec.headingPath || ['본문']).join(' › ');
    $('doc-tab-current').textContent = `${docView.title} · ${heading}`;

    let mismatchNotice = null;
    let ranges = [];
    if (activeSectionHighlight) {
      const check = computeSectionHighlight(
        sec,
        activeSectionHighlight.globalStart,
        activeSectionHighlight.globalEnd,
        activeSectionHighlight.quote,
      );
      if (check.ok) {
        ranges = [{ start: check.relStart, end: check.relEnd }];
      } else {
        mismatchNotice = el('div', { class: 'conflict-box' },
          el('p', {}, '인용 위치가 최신 원문과 일치하지 않아 강조를 생략했습니다. 최신 원문을 확인해 주세요.'),
          el('div', { class: 'row' },
            el('button', {
              type: 'button', class: 'btn small primary',
              onclick: guard(() => openDocumentDetail(docView.documentId, { push: false })),
            }, '최신 원문 보기')));
      }
    }

    const pre = el('pre', { class: 'doc-section-pre' });
    pre.append(renderHighlightedNodes(sec.text, ranges));

    const breadcrumb = el('div', { class: 'doc-breadcrumb' },
      el('button', {
        type: 'button',
        onclick: guard(() => openDocumentDetail(docView.documentId)),
      }, docView.title),
      el('span', {}, '›'),
      el('span', {}, heading),
      el('span', { class: 'type-pill' }, '원문 읽기 전용'));

    body.replaceChildren(
      el('div', { class: 'doc-card' },
        breadcrumb,
        mismatchNotice,
        pre));
  }

  function renderConceptDetailBody(body) {
    const c = activeConceptData;
    if (!c) {
      body.replaceChildren(el('p', { class: 'muted' }, '개념을 찾을 수 없습니다.'));
      return;
    }
    $('doc-tab-current').textContent = `개념 · ${c.label}`;

    const headCard = el('div', { class: 'doc-card' },
      el('div', { class: 'row between' },
        el('div', { class: 'row' },
          el('h3', { style: 'font-size:16px' }, c.label),
          el('span', { class: 'type-pill' }, CONCEPT_SCOPE_LABELS[c.scope] || c.scope),
          c.status === 'orphan' ? el('span', { class: 'type-pill missing' }, '원문 없음') : null),
        el('button', {
          type: 'button', class: 'btn small primary',
          onclick: () => addConceptFilter(c.id, c.label),
        }, '문제 목록에서 필터')),
      c.definition ? el('p', { style: 'margin:0' }, c.definition) : null,
      c.aliases?.length ? el('div', { class: 'muted' }, `별칭: ${c.aliases.join(', ')}`) : null);

    const sourcesCard = el('div', { class: 'doc-card' },
      el('h3', {}, `출처 절 (${c.sources?.length || 0})`),
      c.sources?.length
        ? el('div', { style: 'display:flex;flex-direction:column;gap:8px' }, ...c.sources.map((src) => el('div', { class: 'doc-evidence-item' },
          el('div', { class: 'row between' },
            el('strong', {}, docTitleOf(src.documentId)),
            el('button', {
              type: 'button', class: 'btn small',
              onclick: guard(() => openSectionReader({
                documentId: src.documentId,
                versionId: src.versionId,
                sectionId: src.sectionId,
                title: docTitleOf(src.documentId),
                globalStart: src.start,
                globalEnd: src.end,
                quote: src.quote,
              })),
            }, '원문 보기')),
          el('pre', { class: 'doc-evidence-quote' }, src.quote))))
        : el('p', { class: 'muted', style: 'margin:0' }, '원문 출처가 없습니다.'));

    const probMap = new Map((S.state?.problems || []).map((p) => [p.id, p]));
    const probsCard = el('div', { class: 'doc-card' },
      el('h3', {}, `연결된 문제 (${activeConceptProblems.length})`),
      activeConceptProblems.length
        ? el('ul', { class: 'doc-problem-list' }, ...activeConceptProblems.map((row) => {
          const p = probMap.get(row.problemId);
          const tag = row.tags?.find((t) => t.conceptId === c.id);
          return el('li', {}, el('button', {
            type: 'button', class: 'doc-section-btn',
            onclick: guard(() => openProblem(row.problemId)),
          },
          el('div', { class: 'row' },
            p ? el('span', { class: `badge ${p.language}` }, p.language === 'rust' ? 'RS' : 'PY') : null,
            el('span', {}, p?.title || row.problemId)),
          tag ? el('span', { class: 'muted' }, `${TAG_ROLE_LABELS[tag.role] || tag.role} · ${TAG_ORIGIN_LABELS[tag.origin] || tag.origin}`) : null));
        }))
        : el('p', { class: 'muted', style: 'margin:0' }, '이 개념이 적용된 문제가 아직 없습니다.'));

    body.replaceChildren(headCard, sourcesCard, probsCard);
  }

  // ---------- Run actions (Pause, Resume, Cancel, Retry, Revert, Items) ----------
  async function pauseRun(runId) {
    await api('POST', `/api/tagging/runs/${runId}/pause`, {});
    await loadRuns({ silent: true });
    toast('분류 일시정지를 요청했습니다. 진행 중인 호출이 끝나면 멈춥니다.', 'info');
  }

  async function resumeRun(runId, payload = {}) {
    try {
      await api('POST', `/api/tagging/runs/${runId}/resume`, payload);
      await loadRuns({ silent: true });
      scheduleRunPoll(true);
      toast('문제 분류 작업을 재개했습니다.', 'info');
    } catch (e) {
      toast(formatTaggingError(e));
      await loadRuns({ silent: true });
    }
  }

  async function cancelRun(runId) {
    if (!confirm('진행 중이거나 일시정지된 분류 작업을 취소할까요? 미공개 중간 결과는 폐기됩니다.')) return;
    try {
      await api('POST', `/api/tagging/runs/${runId}/cancel`, {});
      await loadRuns({ silent: true });
      await loadDocuments({ silent: true });
      toast('분류 작업을 취소했습니다.', 'info');
    } catch (e) {
      toast(formatTaggingError(e));
      await loadRuns({ silent: true });
    }
  }

  async function retryRun(runId) {
    const reqId = createUuid();
    try {
      const started = await api('POST', `/api/tagging/runs/${runId}/retry`, { requestId: reqId });
      await loadRuns({ silent: true });
      scheduleRunPoll(true);
      toast(`실패 항목 재시도를 시작했습니다 (${started.status}).`, 'info');
    } catch (e) {
      toast(formatTaggingError(e));
    }
  }

  async function revertRun(runId) {
    if (!confirm('이 작업이 만든 자동 분류만 되돌릴까요?\n원문 글, 검색 기능, 수동 고정·제외, 이후 다른 분류 결과는 그대로 유지됩니다.')) return;
    const reqId = createUuid();
    try {
      const res = await api('POST', `/api/tagging/runs/${runId}/revert`, { requestId: reqId });
      await loadRuns({ silent: true });
      await onRunFinishedRefresh();
      toast(`분류를 되돌렸습니다 (${res.revertedPairs}개 되돌림 · ${res.protectedPairs}개 보호됨).`, 'info');
    } catch (e) {
      toast(formatTaggingError(e));
      await loadRuns({ silent: true });
    }
  }

  async function loadRunItems(runId, outcome = 'failed', cursor = null) {
    expandedRunItemsId = runId;
    expandedRunItemsOutcome = outcome;
    const body = { limit: 50 };
    if (outcome && outcome !== 'all') body.outcomes = [outcome];
    if (cursor) body.cursor = cursor;
    try {
      expandedRunItemsPage = await api('POST', `/api/tagging/runs/${runId}/items`, body);
    } catch (e) {
      if (e.code === 'CURSOR_STALE' && cursor) return loadRunItems(runId, outcome, null);
      toast(formatTaggingError(e));
    }
    renderDocWorkspace();
  }

  function renderRunCard(r) {
    const curAi = currentSharedAI();
    const docNames = (r.documents || []).map((d) => docTitleOf(d.id)).join(', ');
    const statusText = RUN_STATUS_LABELS[r.status] || r.status;
    const phaseText = RUN_PHASE_LABELS[r.phase] || r.phase;
    const oneLine = formatRunOneLine(r);

    const actionBtns = [];
    if (r.status === 'queued' || r.status === 'running') {
      actionBtns.push(el('button', { type: 'button', class: 'btn small', onclick: guard(() => pauseRun(r.id)) }, '일시정지'));
      actionBtns.push(el('button', { type: 'button', class: 'btn small warn', onclick: guard(() => cancelRun(r.id)) }, '취소'));
    } else if (r.status === 'pausing') {
      actionBtns.push(el('span', { class: 'muted' }, '현재 호출 완료 후 정지됩니다…'));
    } else if (r.status === 'paused') {
      actionBtns.push(el('button', { type: 'button', class: 'btn small warn', onclick: guard(() => cancelRun(r.id)) }, '작업 취소'));
    }
    if (r.status === 'failed' || r.status === 'partial') {
      actionBtns.push(el('button', { type: 'button', class: 'btn small primary', onclick: guard(() => retryRun(r.id)) }, '실패 항목 재시도'));
    }
    if (r.canRevert) {
      actionBtns.push(el('button', { type: 'button', class: 'btn small warn', onclick: guard(() => revertRun(r.id)) }, '이번 분류 되돌리기'));
    }
    actionBtns.push(el('button', {
      type: 'button', class: 'btn small',
      onclick: guard(() => {
        if (expandedRunItemsId === r.id) {
          expandedRunItemsId = null;
          expandedRunItemsPage = null;
          renderDocWorkspace();
        } else {
          return loadRunItems(r.id, r.problems?.failed ? 'failed' : r.problems?.held ? 'held' : 'all');
        }
      }),
    }, expandedRunItemsId === r.id ? '항목 닫기' : '세부 항목'));

    let pauseBox = null;
    if (r.status === 'paused') {
      if (r.errorCode === 'PROVIDER_CHANGED') {
        const oldAi = `${providerLabelOf(r.provider)}${r.model ? ` (${r.model})` : ''}`;
        const newAi = `${curAi.label} (${curAi.modelText})`;
        pauseBox = el('div', { class: 'run-resume-box' },
          el('div', {}, `상단 AI 설정이 변경되어 다음 호출 전에 멈췄습니다. (기존: ${oldAi} → 현재: ${newAi})`),
          el('div', { class: 'muted' }, '재개하면 남은 글과 문제가 새로 선택한 AI에 전송됩니다. 자동으로 다른 제공자에 보내지 않습니다.'),
          !curAi.isolated ? el('p', { class: 'error', style: 'margin:0' }, RUN_ERROR_LABELS.TOOLS_NOT_ISOLATED) : null,
          el('div', { class: 'row' },
            el('button', {
              type: 'button', class: 'btn small primary',
              disabled: !curAi.canTag,
              onclick: guard(() => resumeRun(r.id, { confirmProvider: true })),
            }, '현재 AI로 재개')));
      } else if (r.errorCode === 'BUDGET_LIMIT') {
        const addInput = el('input', {
          type: 'number', min: '1', max: '100', step: '1', value: '20',
          'aria-label': '추가 호출 횟수', style: 'width:80px',
        });
        pauseBox = el('div', { class: 'run-resume-box' },
          el('div', {}, `이 작업의 호출 한도(${r.calls?.used ?? 0}/${r.calls?.limit ?? 0}회)에 도달했습니다.`),
          el('div', { class: 'row' },
            el('span', { class: 'muted' }, '추가 호출 (1–100):'),
            addInput,
            el('button', {
              type: 'button', class: 'btn small primary',
              onclick: guard(() => {
                const add = Number.parseInt(addInput.value, 10);
                if (!Number.isInteger(add) || add < 1 || add > 100) {
                  toast('추가 호출은 1~100 사이 정수로 입력하세요.');
                  return;
                }
                return resumeRun(r.id, { additionalCalls: add });
              }),
            }, '호출 추가 후 재개')));
      } else if (r.errorCode === 'AUTH_REQUIRED') {
        pauseBox = el('div', { class: 'run-resume-box' },
          el('div', {}, `${providerLabelOf(r.provider)} 로그인이 필요합니다.`),
          el('div', { class: 'row' },
            el('button', { type: 'button', class: 'btn small warn', onclick: guard(() => openLogin(r.provider)) }, `${providerLabelOf(r.provider)} 로그인`),
            el('button', { type: 'button', class: 'btn small primary', onclick: guard(() => resumeRun(r.id, {})) }, '재개')));
      } else {
        const reason = r.errorCode ? (RUN_ERROR_LABELS[r.errorCode] || r.errorCode) : '사용자가 일시정지했습니다.';
        pauseBox = el('div', { class: 'run-resume-box' },
          el('div', {}, reason),
          el('div', { class: 'row' },
            el('button', { type: 'button', class: 'btn small primary', onclick: guard(() => resumeRun(r.id, {})) }, '계속하기')));
      }
    }

    let itemsBox = null;
    if (expandedRunItemsId === r.id && expandedRunItemsPage) {
      const outcomes = [['all', '전체'], ['failed', '실패'], ['held', '보류'], ['linked', '연결'], ['skipped', '건너뜀']];
      const rows = expandedRunItemsPage.items || [];
      itemsBox = el('div', { style: 'display:flex;flex-direction:column;gap:6px;padding-top:6px;border-top:1px solid var(--border)' },
        el('div', { class: 'seg compact' }, ...outcomes.map(([val, label]) => el('button', {
          type: 'button', 'aria-pressed': String(expandedRunItemsOutcome === val),
          onclick: guard(() => loadRunItems(r.id, val)),
        }, label))),
        rows.length
          ? el('table', { class: 'run-items-table' },
            el('thead', {}, el('tr', {}, el('th', {}, '종류'), el('th', {}, '대상'), el('th', {}, '결과'), el('th', {}, '오류'))),
            el('tbody', {}, ...rows.map((it) => el('tr', {},
              el('td', {}, it.kind === 'chunk' ? '조각' : '문제'),
              el('td', {}, it.kind === 'problem' ? problemTitleOf(it.targetId) : it.targetId),
              el('td', {}, it.outcome || '-'),
              el('td', {}, it.errorCode || '-')))))
          : el('p', { class: 'muted', style: 'margin:0' }, '해당 조건의 항목이 없습니다.'),
        expandedRunItemsPage.nextCursor
          ? el('button', {
            type: 'button', class: 'btn small',
            onclick: guard(() => loadRunItems(r.id, expandedRunItemsOutcome, expandedRunItemsPage.nextCursor)),
          }, '다음 페이지')
          : null);
    }

    return el('div', { class: `run-card ${r.status}`, 'data-run-id': r.id },
      el('div', { class: 'row between' },
        el('div', { class: 'row' },
          el('strong', {}, docNames || r.id),
          el('span', { class: 'type-pill' }, statusText),
          r.automatic ? el('span', { class: 'type-pill note' }, '자동') : null,
          r.revertedAt ? el('span', { class: 'type-pill missing' }, '되돌림 완료') : null),
        el('span', { class: 'muted' }, formatDateShort(r.updatedAt || r.createdAt))),
      el('div', {}, oneLine),
      el('div', { class: 'run-stats' },
        el('span', {}, `단계: ${phaseText}`),
        el('span', {}, `추출 조각: ${r.chunks?.done ?? 0}/${r.chunks?.total ?? 0}`),
        r.scope !== 'extract_only' ? el('span', {}, `문제: ${r.problems?.processed ?? 0}/${r.problems?.total ?? 0}`) : el('span', {}, '개념 추출 전용'),
        el('span', {}, `이번 실행 호출: ${r.calls?.used ?? 0}/${r.calls?.limit ?? 0}회`),
        el('span', {}, `AI: ${providerLabelOf(r.provider)}${r.model ? ` (${r.model})` : ''}`)),
      r.status === 'failed' && r.errorCode ? el('p', { class: 'error', style: 'margin:0' }, RUN_ERROR_LABELS[r.errorCode] || r.errorCode) : null,
      pauseBox,
      el('div', { class: 'row' }, ...actionBtns),
      itemsBox);
  }

  function renderRunsBody(body) {
    $('doc-tab-current').textContent = '분류 기록';
    const top = el('div', { class: 'row between' },
      el('h3', { style: 'margin:0;font-size:15px;color:var(--fg-strong)' }, `문제 분류 기록 (${runs.length})`),
      el('button', { type: 'button', class: 'btn small', onclick: guard(() => loadRuns()) }, '새로고침'));
    if (!runs.length) {
      body.replaceChildren(top, el('p', { class: 'muted' }, '아직 실행된 문제 분류 작업이 없습니다.'));
      return;
    }
    body.replaceChildren(top, ...runs.map(renderRunCard));
  }

  // ---------- Import Modal (#dlg-doc-import, v0.3 Local-First Default!) ----------
  function resetImportModal() {
    importSeq++;
    importItems = [];
    importBusy = false;
    importReplaceKey = null;
    importRunRequestId = null;
    $('import-paste-box').hidden = true;
    $('btn-import-toggle-paste').setAttribute('aria-expanded', 'false');
    $('import-paste-title').value = '';
    $('import-paste-text').value = '';
    $('import-paste-error').hidden = true;
    $('import-results').hidden = true;
    $('import-results').replaceChildren();
    $('import-progress').hidden = true;
    $('import-error').hidden = true;
    $('import-error-actions').hidden = true;
    $('import-error-actions').replaceChildren();
    // v0.3 defaults: local-only save, classification OFF, future auto-apply OFF!
    $('import-opt-classify').checked = false;
    $('import-opt-autonew').checked = false;
    $('import-opt-maxcalls').value = '100';
  }

  function openImportDialog({ openFilePicker = false, openPaste = false } = {}) {
    resetImportModal();
    if (openPaste) {
      $('import-paste-box').hidden = false;
      $('btn-import-toggle-paste').setAttribute('aria-expanded', 'true');
    }
    renderImportModal();
    $('dlg-doc-import').showModal();
    if (openPaste) $('import-paste-title').focus();
    else if (openFilePicker) $('import-file-input').click();
  }

  async function addFilesToImport(fileList, replaceKey = null) {
    const files = [...(fileList || [])];
    if (!files.length) return;
    $('import-error').hidden = true;
    const mySeq = importSeq;

    for (const file of files) {
      if (mySeq !== importSeq) return;
      const itemKey = replaceKey || createUuid();
      const fmtCheck = detectDocFormat(file.name);
      const suggestedTitle = deriveTitleFromFilename(file.name);
      let entry;

      if (!fmtCheck.ok) {
        entry = {
          key: itemKey, title: suggestedTitle, format: 'unknown', text: '',
          status: 'failed', preview: null, error: fmtCheck.error, code: fmtCheck.code,
        };
      } else {
        const buf = await file.arrayBuffer();
        const decoded = decodeUtf8Bytes(buf);
        if (!decoded.ok) {
          entry = {
            key: itemKey, title: suggestedTitle, format: fmtCheck.format, text: '',
            status: 'failed', preview: null, error: decoded.error, code: decoded.code,
          };
        } else {
          const valid = validateDocumentInput({ title: suggestedTitle, format: fmtCheck.format, text: decoded.text });
          if (!valid.ok) {
            entry = {
              key: itemKey, title: suggestedTitle, format: fmtCheck.format, text: decoded.text,
              status: 'failed', preview: null, error: valid.error, code: valid.code,
            };
          } else {
            entry = {
              key: itemKey, title: valid.title, format: valid.format, text: valid.text,
              status: 'pending', preview: null, error: '', code: null,
            };
          }
        }
      }

      if (replaceKey) {
        const idx = importItems.findIndex((x) => x.key === replaceKey);
        if (idx >= 0) importItems[idx] = entry;
        else importItems.push(entry);
        replaceKey = null;
      } else {
        importItems.push(entry);
      }
      renderImportModal();

      if (entry.status === 'pending') {
        await runLocalPreviewForItem(entry, mySeq);
      }
    }
  }

  async function addPastedToImport() {
    $('import-paste-error').hidden = true;
    $('import-error').hidden = true;
    const rawTitle = $('import-paste-title').value;
    const rawText = $('import-paste-text').value;
    const valid = validateDocumentInput({ title: rawTitle, format: 'paste', text: rawText });
    if (!valid.ok) {
      $('import-paste-error').textContent = valid.error;
      $('import-paste-error').hidden = false;
      $(valid.field === 'title' ? 'import-paste-title' : 'import-paste-text').focus();
      return;
    }
    const entry = {
      key: createUuid(), title: valid.title, format: 'paste', text: valid.text,
      status: 'pending', preview: null, error: '', code: null,
    };
    importItems.push(entry);
    $('import-paste-title').value = '';
    $('import-paste-text').value = '';
    renderImportModal();
    await runLocalPreviewForItem(entry, importSeq);
  }

  async function runLocalPreviewForItem(entry, expectedSeq) {
    try {
      const prev = await api('POST', '/api/tagging/preview', {
        title: entry.title,
        format: entry.format,
        text: entry.text,
      });
      if (expectedSeq !== importSeq) return;
      entry.status = 'ready';
      entry.preview = prev;
      entry.error = '';
      entry.code = null;
    } catch (e) {
      if (expectedSeq !== importSeq) return;
      entry.status = 'failed';
      entry.preview = null;
      entry.error = formatTaggingError(e);
      entry.code = e.code || null;
    }
    renderImportModal();
  }

  function renderImportModal() {
    $('import-count-label').textContent = `${importItems.length}개`;
    const listBox = $('import-items');
    listBox.replaceChildren(...importItems.map((it) => {
      const isDup = Boolean(it.preview?.duplicateId);
      const cls = `import-item ${it.status === 'failed' ? 'failed' : isDup ? 'duplicate' : ''}`;
      const head = el('div', { class: 'import-item-head' },
        el('span', { class: 'type-pill' }, DOC_FORMAT_LABELS[it.format] || it.format),
        it.status === 'failed'
          ? el('strong', { style: 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, it.title)
          : el('input', {
            type: 'text', value: it.title, maxlength: '120', 'aria-label': '글 제목',
            disabled: importBusy,
            oninput: (e) => { it.title = e.target.value; },
          }),
        it.status === 'failed'
          ? el('button', {
            type: 'button', class: 'btn small', disabled: importBusy,
            onclick: () => {
              importReplaceKey = it.key;
              $('import-replace-input').value = '';
              $('import-replace-input').click();
            },
          }, '교체')
          : null,
        el('button', {
          type: 'button', class: 'btn small', disabled: importBusy,
          onclick: () => {
            importItems = importItems.filter((x) => x.key !== it.key);
            importRunRequestId = null;
            renderImportModal();
          },
        }, '제외'));

      const bodyKids = [];
      if (it.status === 'pending') {
        bodyKids.push(el('div', { class: 'progress' }, '미리보기 확인 중…'));
      } else if (it.status === 'failed') {
        bodyKids.push(el('div', { class: 'error' }, it.error));
      } else if (it.preview) {
        const secs = (it.preview.sections || []).map((s) => (s.headingPath || ['본문']).join(' › '));
        bodyKids.push(el('div', { class: 'muted' },
          `${it.preview.charCount.toLocaleString('ko-KR')}자 · 미리보기 절 ${secs.length}개`));
        if (secs.length) {
          bodyKids.push(el('div', { class: 'import-sections' }, ...secs.map((s) => el('span', { class: 'chip' }, s))));
        }
        if (isDup) {
          bodyKids.push(el('div', { style: 'color:var(--warn)' },
            `이미 같은 본문의 글(${docTitleOf(it.preview.duplicateId)})이 저장되어 있어 중복 저장·자동 재분류를 건너뜁니다.`));
        }
        for (const w of it.preview.warnings || []) {
          bodyKids.push(el('div', { style: 'color:var(--warn)' }, String(w)));
        }
      }
      return el('div', { class: cls, 'data-import-status': it.status }, head, ...bodyKids);
    }));

    const readyItems = importItems.filter((it) => it.status === 'ready');
    const newReadyItems = readyItems.filter((it) => !it.preview?.duplicateId);
    const pendingCount = importItems.filter((it) => it.status === 'pending').length;

    const classifyOn = $('import-opt-classify').checked;
    const autoNewOn = $('import-opt-autonew').checked;
    const curAi = currentSharedAI();

    $('import-local-note').hidden = classifyOn;
    $('import-classify-panel').hidden = !classifyOn;

    const submitBtn = $('btn-import-submit');
    const saveOnlyBtn = $('btn-import-save-only');

    if (!classifyOn) {
      submitBtn.textContent = '저장';
      submitBtn.disabled = importBusy || pendingCount > 0 || readyItems.length === 0;
      saveOnlyBtn.hidden = true;
      return;
    }

    // Classification opted in: show AI name, target doc count, existing problem scope, call limit, and exact consent copy.
    $('import-ai-line').textContent = `사용할 AI (상단 설정): ${curAi.label} · ${curAi.modelText}`;
    const samplePrev = readyItems[0]?.preview;
    const probCount = samplePrev?.existingProblems ?? (S.state?.problems?.length || 0);
    const classifyCount = Math.min(newReadyItems.length, RUN_MAX_DOCS);
    const overflowCount = Math.max(0, newReadyItems.length - RUN_MAX_DOCS);
    const scopeParts = [
      `분류 대상 글 ${classifyCount}개`,
      `기존 저장 문제 ${probCount}개 (미열람 기본 문제 은행 제외)`,
    ];
    if (overflowCount > 0) {
      scopeParts.push(`초과 ${overflowCount}개는 먼저 저장되며 저장 후 각 글의 ⋯ 메뉴에서 따로 분류할 수 있습니다`);
    }
    $('import-summary').textContent = scopeParts.join(' · ');

    const aiWarn = $('import-ai-warn');
    if (!curAi.isolated) {
      aiWarn.hidden = false;
      aiWarn.replaceChildren(
        el('span', {}, 'Codex는 도구 차단 미지원으로 문제 분류에 사용할 수 없습니다. 자동으로 다른 제공자에 보내지 않습니다. 상단 AI를 바꾸거나 ‘저장만 하기’를 이용하세요.'));
    } else if (!curAi.available) {
      aiWarn.hidden = false;
      aiWarn.replaceChildren(
        el('span', {}, `${curAi.label} CLI를 찾을 수 없습니다. ‘저장만 하기’로 먼저 저장할 수 있습니다.`));
    } else if (curAi.loggedOut) {
      aiWarn.hidden = false;
      aiWarn.replaceChildren(
        el('span', {}, `${curAi.label} 로그인이 필요합니다.`),
        el('button', { type: 'button', class: 'btn small warn', onclick: guard(() => openLogin(curAi.provider)) }, '로그인'));
    } else {
      aiWarn.hidden = true;
      aiWarn.replaceChildren();
    }

    $('import-consent').textContent = buildClassificationConsentText(curAi.label, { autoNew: autoNewOn });

    submitBtn.textContent = '저장하고 분류';
    submitBtn.disabled = importBusy || pendingCount > 0 || newReadyItems.length === 0 || !curAi.canTag;

    // Show "저장만 하기" whenever classification is selected and AI is blocked/unavailable (or items can still be saved locally).
    const showSaveOnly = !curAi.canTag || newReadyItems.length === 0;
    saveOnlyBtn.hidden = !showSaveOnly;
    saveOnlyBtn.disabled = importBusy || pendingCount > 0 || readyItems.length === 0;
  }

  async function submitImport({ withClassification }) {
    if (importBusy) return;
    const readyItems = importItems.filter((it) => it.status === 'ready');
    if (!readyItems.length) return;

    for (const it of readyItems) {
      const clean = String(it.title || '').trim();
      if (!clean || clean.length > 120) {
        $('import-error').textContent = '모든 글의 제목은 1~120자여야 합니다.';
        $('import-error').hidden = false;
        return;
      }
      it.title = clean;
    }

    importBusy = true;
    $('import-error').hidden = true;
    $('import-error-actions').hidden = true;
    $('import-progress').hidden = false;
    $('import-progress').textContent = '이 컴퓨터에 저장하는 중…';
    renderImportModal();

    const saveRows = [];
    const createdForRun = [];

    try {
      // Save each valid document once; already-saved items (on run retry) are never re-posted.
      for (const it of readyItems) {
        if (it.savedDoc) {
          saveRows.push({ title: it.title, ok: true, created: it.saveCreated, doc: it.savedDoc });
          if (it.saveCreated) createdForRun.push({ id: it.savedDoc.id, revision: it.savedDoc.revision, title: it.savedDoc.title });
          continue;
        }
        try {
          const res = await api('POST', '/api/tagging/documents', {
            title: it.title,
            format: it.format,
            text: it.text,
          });
          it.savedDoc = res.document;
          it.saveCreated = Boolean(res.created);
          saveRows.push({ title: it.title, ok: true, created: res.created, doc: res.document });
          if (res.created) createdForRun.push({ id: res.document.id, revision: res.document.revision, title: res.document.title });
        } catch (e) {
          saveRows.push({ title: it.title, ok: false, error: formatTaggingError(e) });
        }
      }

      const resBox = $('import-results');
      resBox.hidden = false;
      resBox.replaceChildren(...saveRows.map((r) => el('div', {},
        r.ok
          ? (r.created ? `✓ ${r.title} — 컴퓨터에 저장됨 (바로 검색 가능)` : `• ${r.title} — 기존 동일 글 유지`)
          : `✗ ${r.title} — 저장 실패: ${r.error}`)));

      await loadDocuments({ silent: true });
      await loadSearchStatus({ silent: true });

      if (!withClassification) {
        const savedCount = saveRows.filter((r) => r.ok && r.created).length;
        const dupCount = saveRows.filter((r) => r.ok && !r.created).length;
        const failCount = saveRows.filter((r) => !r.ok).length;
        if (failCount === 0) {
          $('dlg-doc-import').close();
          toast(
            savedCount > 0
              ? `글 ${savedCount}개를 이 컴퓨터에 저장했습니다.${dupCount ? ` (중복 ${dupCount}건 유지)` : ''}`
              : '이미 저장된 동일 글입니다.',
            'info',
          );
        } else {
          $('import-error').textContent = `일부 글(${failCount}건)을 저장하지 못했습니다.`;
          $('import-error').hidden = false;
        }
        return;
      }

      if (!createdForRun.length) {
        $('import-error').textContent = '새로 저장된 글이 없어 문제 분류를 시작하지 않았습니다. 기존 글은 목록의 ⋯ → 이 글로 문제 분류에서 실행하세요.';
        $('import-error').hidden = false;
        return;
      }

      // Refresh latest top-bar AI settings before POST /runs (never silently switches AI).
      const prevProvider = S.settings.provider;
      const prevModel = S.settings.models[prevProvider] || '';
      const freshState = await api('GET', '/api/state').catch(() => null);
      const serverProv = freshState?.settings?.provider || prevProvider;
      const serverModel = freshState?.settings?.provider
        ? (freshState.settings.models?.[serverProv] || '')
        : prevModel;
      if (serverProv !== prevProvider || serverModel !== prevModel) {
        await loadState().catch(() => {});
        const latestAi = currentSharedAI();
        importRunRequestId = null;
        $('import-error').textContent = `저장됨 · 분류가 멈췄습니다. 상단 AI 설정이 ${latestAi.label} (${latestAi.modelText})로 변경되었습니다. 확인 후 다시 눌러 주세요.`;
        $('import-error').hidden = false;
        renderImportModal();
        return;
      }
      const latestAi = currentSharedAI();
      if (!latestAi.canTag) {
        $('import-error').textContent = `저장됨 · 분류가 멈췄습니다. ${!latestAi.isolated ? RUN_ERROR_LABELS.TOOLS_NOT_ISOLATED : `${latestAi.label} 상태를 확인해 주세요.`}`;
        $('import-error').hidden = false;
        renderImportModal();
        return;
      }

      const maxCalls = Number.parseInt($('import-opt-maxcalls').value, 10);
      if (!Number.isInteger(maxCalls) || maxCalls < MAX_CALLS_MIN || maxCalls > MAX_CALLS_MAX) {
        $('import-error').textContent = `호출 한도는 ${MAX_CALLS_MIN}~${MAX_CALLS_MAX} 사이 정수여야 합니다.`;
        $('import-error').hidden = false;
        return;
      }

      // Enforce 1~5 document batch limit per classification run.
      const runDocs = createdForRun.slice(0, RUN_MAX_DOCS);
      const overflowDocs = createdForRun.slice(RUN_MAX_DOCS);
      const autoNew = $('import-opt-autonew').checked;
      if (!importRunRequestId) importRunRequestId = createUuid();

      $('import-progress').textContent = '문제 분류 작업을 등록하는 중…';
      const runPayload = buildRunPayload({
        requestId: importRunRequestId,
        documents: runDocs,
        scope: 'all',
        autoNew,
        provider: latestAi.provider,
        model: latestAi.model,
        maxCalls,
      });

      try {
        await api('POST', '/api/tagging/runs', runPayload);
        importRunRequestId = null;
        $('dlg-doc-import').close();
        await loadRuns({ silent: true });
        await loadDocuments({ silent: true });
        scheduleRunPoll(true);
        const overflowMsg = overflowDocs.length > 0
          ? ` 나머지 ${overflowDocs.length}개는 저장 후 각 글의 ⋯에서 따로 분류하세요.`
          : '';
        toast(`저장하고 문제 분류를 시작했습니다. 풀이를 계속할 수 있습니다.${overflowMsg}`, 'info');
      } catch (e) {
        // Explicit "저장됨 · 분류가 멈췄습니다" without re-saving or blocking solving!
        $('import-error').textContent = `저장됨 · 분류가 멈췄습니다: ${formatTaggingError(e)}`;
        $('import-error').hidden = false;
        if (e.code === 'REVISION_CONFLICT') {
          importRunRequestId = null;
          await loadState().catch(() => {});
          await loadDocuments({ silent: true });
          for (const it of readyItems) {
            if (it.savedDoc) {
              const fresh = documents.find((d) => d.id === it.savedDoc.id);
              if (fresh) it.savedDoc = fresh;
            }
          }
        }
        renderErrorActions($('import-error-actions'), e, {
          onRetry: () => submitImport({ withClassification: true }),
          onReloadState: async () => {
            await loadState();
            await loadDocuments({ silent: true });
            renderImportModal();
          },
          onOpenRuns: () => {
            $('dlg-doc-import').close();
            return openRunsWorkspace();
          },
        });
      }
    } finally {
      importBusy = false;
      $('import-progress').hidden = true;
      renderImportModal();
    }
  }

  // ---------- Document Options Modal (#dlg-doc-options: Rename + 이후 적용 설정) ----------
  function renderDocOptionsModal() {
    const doc = optionsTargetDoc;
    if (!doc) return;
    const canAutoNew = Boolean(doc.provider);
    const check = $('doc-opt-autonew');
    check.disabled = !canAutoNew;
    const help = $('doc-opt-help');
    const consent = $('doc-opt-consent');
    const actions = $('doc-opt-actions');
    const curAi = currentSharedAI();

    if (!canAutoNew) {
      check.checked = false;
      help.textContent = '이 글은 아직 컴퓨터에만 저장되어 있습니다. 이후 새 문제 자동 적용을 켜려면 먼저 이 글로 문제 분류를 1회 실행해야 합니다.';
      consent.hidden = true;
      actions.hidden = false;
      actions.replaceChildren(el('button', {
        type: 'button', class: 'btn small primary',
        onclick: () => {
          const target = optionsTargetDoc;
          $('dlg-doc-options').close();
          if (target) openRunDialog([target]);
        },
      }, '이 글로 문제 분류'));
    } else {
      help.textContent = '제목과 앞으로 만드는 문제에 대한 자동 분류 적용 여부를 설정합니다. 기존 문제는 다시 분류하지 않습니다.';
      actions.hidden = true;
      actions.replaceChildren();
      if (check.checked) {
        consent.hidden = false;
        consent.textContent = `앞으로 만드는 문제와 프로젝트 새 단계의 제목·설명·기존 개념이 ${curAi.label}에 전송됩니다. 풀이 코드와 질문 기록은 보내지 않습니다.`;
      } else {
        consent.hidden = true;
      }
    }
  }

  function openDocOptionsDialog(doc) {
    optionsTargetDoc = doc;
    $('doc-opt-title').value = doc.title || '';
    $('doc-opt-autonew').checked = Boolean(doc.autoNew);
    $('doc-opt-error').hidden = true;
    renderDocOptionsModal();
    $('dlg-doc-options').showModal();
    $('doc-opt-title').focus();
  }

  async function submitDocOptions(e) {
    e.preventDefault();
    if (!optionsTargetDoc) return;
    $('doc-opt-error').hidden = true;
    const nextTitle = $('doc-opt-title').value.trim();
    if (!nextTitle || nextTitle.length > 120) {
      $('doc-opt-error').textContent = '제목은 1~120자로 입력하세요.';
      $('doc-opt-error').hidden = false;
      return;
    }
    const nextAutoNew = optionsTargetDoc.provider ? $('doc-opt-autonew').checked : false;
    $('btn-doc-opt-save').disabled = true;
    try {
      const updated = await api('PUT', `/api/tagging/documents/${optionsTargetDoc.id}/options`, {
        revision: optionsTargetDoc.revision,
        title: nextTitle,
        autoNew: nextAutoNew,
      });
      if (activeDocDetail?.id === updated.id) activeDocDetail = { ...activeDocDetail, ...updated };
      $('dlg-doc-options').close();
      await loadDocuments({ silent: true });
      if (S.centerView === 'doc' && docView?.documentId === updated.id) renderDocWorkspace();
      toast('설정을 저장했습니다.', 'info');
    } catch (err) {
      $('doc-opt-error').textContent = formatTaggingError(err);
      $('doc-opt-error').hidden = false;
      if (err.code === 'REVISION_CONFLICT') {
        await loadDocuments({ silent: true });
        optionsTargetDoc = documents.find((d) => d.id === optionsTargetDoc.id) || optionsTargetDoc;
      }
    } finally {
      $('btn-doc-opt-save').disabled = false;
    }
  }

  // ---------- Replace Document Modal (#dlg-doc-replace) ----------
  function openReplaceDialog(doc) {
    replaceTargetDoc = doc;
    $('replace-doc-title').textContent = `대상 글: ${doc.title} (r${doc.revision})`;
    $('replace-title').value = doc.title;
    $('replace-format').value = doc.format || 'md';
    $('replace-text').value = '';
    $('replace-note').textContent = doc.provider
      ? '분류에 사용된 글입니다. 교체본을 저장하면 대기 버전으로 보관되며, 전체 문제 분류가 성공할 때 기존 버전과 한 번에 교체됩니다.'
      : '컴퓨터에만 저장된 글입니다. 새 본문을 저장하면 즉시 교체되고 검색 색인이 갱신됩니다.';
    $('replace-error').hidden = true;
    $('replace-error-actions').hidden = true;
    $('dlg-doc-replace').showModal();
    $('replace-text').focus();
  }

  async function submitReplace(e) {
    e.preventDefault();
    if (!replaceTargetDoc) return;
    $('replace-error').hidden = true;
    $('replace-error-actions').hidden = true;

    const valid = validateDocumentInput({
      title: $('replace-title').value,
      format: $('replace-format').value,
      text: $('replace-text').value,
    });
    if (!valid.ok) {
      $('replace-error').textContent = valid.error;
      $('replace-error').hidden = false;
      return;
    }

    $('btn-replace-submit').disabled = true;
    try {
      const res = await api('PUT', `/api/tagging/documents/${replaceTargetDoc.id}/content`, {
        revision: replaceTargetDoc.revision,
        title: valid.title,
        format: valid.format,
        text: valid.text,
      });
      $('dlg-doc-replace').close();
      await loadDocuments({ silent: true });
      await loadSearchStatus({ silent: true });
      if (S.centerView === 'doc' && docView?.documentId === replaceTargetDoc.id) {
        await openDocumentDetail(replaceTargetDoc.id, { push: false });
      }
      if (!res.changed) {
        toast('기존 본문과 동일한 내용입니다.', 'info');
      } else if (res.document?.pendingVersionId) {
        toast('교체본이 대기 버전으로 저장되었습니다. 전체 분류가 성공하면 반영됩니다.', 'info');
        openRunDialog([res.document], { isPendingReplace: true });
      } else {
        toast('원문을 새 버전으로 교체했습니다.', 'info');
      }
    } catch (err) {
      $('replace-error').textContent = formatTaggingError(err);
      $('replace-error').hidden = false;
      renderErrorActions($('replace-error-actions'), err, {
        copyPayload: () => $('replace-text').value,
        onReloadState: async () => {
          const fresh = await api('GET', `/api/tagging/documents/${replaceTargetDoc.id}`);
          replaceTargetDoc = fresh;
          $('replace-doc-title').textContent = `대상 글: ${fresh.title} (r${fresh.revision})`;
          $('replace-error').hidden = true;
          $('replace-error-actions').hidden = true;
          toast('최신 버전을 불러왔습니다. 내용을 확인한 뒤 다시 저장하세요.', 'info');
        },
      });
    } finally {
      $('btn-replace-submit').disabled = false;
    }
  }

  // ---------- Delete Impact Modal (#dlg-doc-delete) ----------
  async function openDeleteDialog(doc) {
    deleteTargetDoc = doc;
    deleteImpact = null;
    $('delete-doc-title').textContent = `"${doc.title}" 글을 삭제할까요?`;
    $('delete-impact').replaceChildren(el('span', { class: 'progress' }, '삭제 영향을 계산하는 중…'));
    $('delete-error').hidden = true;
    $('btn-delete-confirm').disabled = true;
    $('dlg-doc-delete').showModal();
    try {
      deleteImpact = await api('GET', `/api/tagging/documents/${doc.id}/impact`);
      renderDeleteImpact();
      $('btn-delete-confirm').disabled = false;
    } catch (e) {
      $('delete-impact').replaceChildren();
      $('delete-error').textContent = formatTaggingError(e);
      $('delete-error').hidden = false;
    }
  }

  function renderDeleteImpact() {
    if (!deleteImpact) return;
    $('delete-impact').replaceChildren(
      el('div', {}, `사라질 자동 연결: ${deleteImpact.removedAutoTags}개`),
      el('div', {}, `다른 글 출처로 유지되는 연결: ${deleteImpact.retainedByOtherSources}개`),
      el('div', {}, `유지되는 수동 고정: ${deleteImpact.retainedPins}개`),
      deleteImpact.affectedRuns?.length
        ? el('div', { style: 'color:var(--warn)' }, `영향받는 진행·대기 작업: ${deleteImpact.affectedRuns.length}건 (삭제 시 취소됩니다)`)
        : el('div', { class: 'muted' }, '영향받는 진행 중 작업 없음'));
  }

  async function submitDelete(e) {
    e.preventDefault();
    if (!deleteTargetDoc || !deleteImpact) return;
    $('delete-error').hidden = true;
    $('btn-delete-confirm').disabled = true;
    try {
      const res = await api('DELETE', `/api/tagging/documents/${deleteTargetDoc.id}`, {
        revision: deleteImpact.revision,
      });
      const deletedId = deleteTargetDoc.id;
      documents = documents.filter((d) => d.id !== deletedId);
      onDocumentsChanged?.();
      $('dlg-doc-delete').close();
      deleteTargetDoc = null;
      deleteImpact = null;
      await loadDocuments({ silent: true });
      await loadRuns({ silent: true });
      await loadSearchStatus({ silent: true });
      await refreshProblemListTags();
      if (S.problem) await loadCurrentProblemTags(S.problem.id);
      if (S.centerView === 'doc' && docView?.documentId === deletedId) closeDocWorkspace();
      toast(`글을 삭제했습니다 (자동 연결 ${res.removedAutoTags}개 해제 · 고정 ${res.retainedPins}개 유지).`, 'info');
    } catch (err) {
      if (err.code === 'REVISION_CONFLICT') {
        $('delete-error').textContent = '삭제 영향이 변경되었습니다. 최신 영향 수치를 다시 확인해 주세요.';
        $('delete-error').hidden = false;
        deleteImpact = await api('GET', `/api/tagging/documents/${deleteTargetDoc.id}/impact`).catch(() => null);
        renderDeleteImpact();
      } else {
        $('delete-error').textContent = formatTaggingError(err);
        $('delete-error').hidden = false;
      }
    } finally {
      $('btn-delete-confirm').disabled = !deleteImpact;
    }
  }

  // ---------- Run / Classify Dialog (#dlg-doc-run) ----------
  function openRunDialog(docs, { isPendingReplace = false } = {}) {
    runDialogDocs = docs.slice(0, RUN_MAX_DOCS);
    runDialogRequestId = null;
    runDialogIsPendingReplace = isPendingReplace;
    $('run-dlg-title').textContent = isPendingReplace ? '교체본 문제 분류' : '이 글로 문제 분류';
    const probCount = S.state?.problems?.length || 0;
    $('run-dlg-target').textContent = `대상 글: ${runDialogDocs.map((d) => d.title).join(', ')} · 기존 저장 문제 ${probCount}개`;
    const scopeSel = $('run-dlg-scope');
    scopeSel.value = 'all';
    scopeSel.disabled = isPendingReplace;
    // Preserve existing autoNew if already enabled on this single doc; otherwise default OFF!
    $('run-dlg-autonew').checked = runDialogDocs.length === 1 ? Boolean(runDialogDocs[0].autoNew) : false;
    $('run-dlg-maxcalls').value = '100';
    $('run-dlg-error').hidden = true;
    $('run-dlg-error-actions').hidden = true;
    renderRunDialogAI();
    $('dlg-doc-run').showModal();
  }

  function renderRunDialogAI() {
    const curAi = currentSharedAI();
    $('run-dlg-ai-line').textContent = `사용할 AI (상단 설정): ${curAi.label} · ${curAi.modelText}`;
    $('run-dlg-consent').textContent = buildClassificationConsentText(curAi.label, {
      autoNew: $('run-dlg-autonew').checked,
    });
    const warn = $('run-dlg-ai-warn');
    if (!curAi.isolated) {
      warn.hidden = false;
      warn.replaceChildren(el('span', {}, RUN_ERROR_LABELS.TOOLS_NOT_ISOLATED));
    } else if (!curAi.available) {
      warn.hidden = false;
      warn.replaceChildren(el('span', {}, `${curAi.label} CLI를 찾을 수 없습니다.`));
    } else if (curAi.loggedOut) {
      warn.hidden = false;
      warn.replaceChildren(
        el('span', {}, `${curAi.label} 로그인이 필요합니다.`),
        el('button', { type: 'button', class: 'btn small warn', onclick: guard(() => openLogin(curAi.provider)) }, '로그인'));
    } else {
      warn.hidden = true;
      warn.replaceChildren();
    }
    $('btn-run-dlg-go').disabled = !curAi.canTag;
  }

  async function submitRunDialog(e) {
    e.preventDefault();
    if (!runDialogDocs.length) return;
    $('run-dlg-error').hidden = true;
    $('run-dlg-error-actions').hidden = true;

    const prevProvider = S.settings.provider;
    const prevModel = S.settings.models[prevProvider] || '';
    const freshState = await api('GET', '/api/state').catch(() => null);
    const serverProv = freshState?.settings?.provider || prevProvider;
    const serverModel = freshState?.settings?.provider
      ? (freshState.settings.models?.[serverProv] || '')
      : prevModel;
    if (serverProv !== prevProvider || serverModel !== prevModel) {
      await loadState().catch(() => {});
      const curAi = currentSharedAI();
      renderRunDialogAI();
      $('run-dlg-error').textContent = `상단 AI 설정이 ${curAi.label} (${curAi.modelText})로 변경되었습니다. 확인 후 다시 눌러 주세요.`;
      $('run-dlg-error').hidden = false;
      return;
    }
    const curAi = currentSharedAI();
    if (!curAi.canTag) {
      renderRunDialogAI();
      return;
    }

    const maxCalls = Number.parseInt($('run-dlg-maxcalls').value, 10);
    if (!Number.isInteger(maxCalls) || maxCalls < MAX_CALLS_MIN || maxCalls > MAX_CALLS_MAX) {
      $('run-dlg-error').textContent = `호출 한도는 ${MAX_CALLS_MIN}~${MAX_CALLS_MAX} 사이 정수여야 합니다.`;
      $('run-dlg-error').hidden = false;
      return;
    }

    if (!runDialogRequestId) runDialogRequestId = createUuid();
    const payload = buildRunPayload({
      requestId: runDialogRequestId,
      documents: runDialogDocs,
      scope: runDialogIsPendingReplace ? 'all' : $('run-dlg-scope').value,
      autoNew: $('run-dlg-autonew').checked,
      provider: curAi.provider,
      model: curAi.model,
      maxCalls,
    });

    $('btn-run-dlg-go').disabled = true;
    try {
      await api('POST', '/api/tagging/runs', payload);
      runDialogRequestId = null;
      $('dlg-doc-run').close();
      await loadRuns({ silent: true });
      await loadDocuments({ silent: true });
      scheduleRunPoll(true);
      toast('문제 분류 작업을 시작했습니다.', 'info');
    } catch (err) {
      $('run-dlg-error').textContent = formatTaggingError(err);
      $('run-dlg-error').hidden = false;
      if (err.code === 'REVISION_CONFLICT') {
        runDialogRequestId = null;
        await loadDocuments({ silent: true });
        runDialogDocs = runDialogDocs.map((d) => documents.find((x) => x.id === d.id) || d);
      }
      renderErrorActions($('run-dlg-error-actions'), err, {
        onRetry: () => submitRunDialog({ preventDefault() {} }),
        onReloadState: async () => {
          await loadState();
          await loadDocuments({ silent: true });
          runDialogDocs = runDialogDocs.map((d) => documents.find((x) => x.id === d.id) || d);
          renderRunDialogAI();
          $('run-dlg-error').hidden = true;
          $('run-dlg-error-actions').hidden = true;
        },
      });
    } finally {
      renderRunDialogAI();
    }
  }

  // ---------- Collapsed Settings: 노트 및 검색 (비슷한 표현도 찾기 + 자동 문제 분류) ----------
  function renderSettingsTagging() {
    $('set-tag-auto').checked = taggingSettings.autoEnabled !== false;
    $('set-tag-daily-limit').value = String(taggingSettings.dailyCallLimit ?? 20);
    $('settings-tagging-error').hidden = true;
  }

  function renderSettingsSearchModel() {
    const badge = $('search-model-badge');
    const info = $('search-model-info');
    const prog = $('search-model-progress');
    const errEl = $('search-model-error');
    const acts = $('search-model-actions');

    if (!searchStatus?.model) {
      badge.textContent = '미연결';
      info.replaceChildren(el('span', { class: 'muted' }, '검색 상태를 불러오지 못했습니다.'));
      prog.hidden = true;
      acts.replaceChildren();
      return;
    }

    const m = searchStatus.model;
    const stateLabel = MODEL_STATE_LABELS[m.state] || m.state;
    badge.textContent = stateLabel;
    badge.className = `type-pill ${m.state === 'ready' ? 'note' : m.state === 'failed' ? 'missing' : ''}`;

    const docs = searchStatus.documents || [];
    const vecReady = docs.filter((d) => d.vector === 'ready').length;
    const vecPendingOrFailed = docs.filter((d) => d.vector !== 'ready');

    info.replaceChildren(...[
      el('div', {}, `프로필: ${m.profileId || '미확인'}`),
      el('div', {}, `다운로드 크기: ${formatBytes(m.bytes, { exact: true })}`),
      el('div', {}, `출처: ${m.source || '미확인'}`),
      el('div', {}, `라이선스: ${m.license || '미확인'}`),
      m.state === 'ready' && docs.length > 0
        ? el('div', {}, `검색 색인 준비: ${vecReady}/${docs.length}개 글`)
        : null,
      el('div', { class: 'muted' }, '설치 시 공개 모델 파일만 받습니다. 설치하지 않아도 단어 검색과 문제 분류는 정상 동작합니다.'),
    ].filter(Boolean));

    const runningTask = [...activeSearchTasks.values()].find((t) => isTaskActiveStatus(t.status));
    if (runningTask) {
      prog.hidden = false;
      if (runningTask.kind === 'install') {
        const pct = runningTask.total > 0 ? Math.min(100, Math.round((runningTask.processed / runningTask.total) * 100)) : 0;
        prog.textContent = `모델 다운로드 및 검증 중… ${formatBytes(runningTask.processed)} / ${formatBytes(runningTask.total)} (${pct}%)`;
      } else if (runningTask.kind === 'remove') {
        prog.textContent = '모델을 제거하는 중…';
      } else {
        prog.textContent = `검색 준비 중… ${runningTask.processed}/${runningTask.total} 구간`;
      }
    } else {
      prog.hidden = true;
      prog.textContent = '';
    }

    const buttons = [];
    if (m.state === 'installing' || m.state === 'removing' || runningTask) {
      if (runningTask) {
        buttons.push(el('button', {
          type: 'button', class: 'btn small warn', id: 'btn-search-task-cancel',
          onclick: guard(async () => {
            errEl.hidden = true;
            await api('POST', `/api/tagging/search/tasks/${runningTask.id}/cancel`, {});
            await loadSearchStatus({ silent: true });
            toast('작업을 취소했습니다.', 'info');
          }),
        }, '취소'));
      }
    } else if (m.state === 'absent' || m.state === 'failed') {
      buttons.push(el('button', {
        type: 'button', class: 'btn small primary', id: 'btn-search-model-install',
        disabled: !m.installable,
        title: m.installable ? '비슷한 표현도 찾기 모델을 설치합니다' : '현재 환경에서 설치할 수 있는 모델 프로필이 아닙니다',
        onclick: guard(() => startSearchModelAction('install', m.profileId)),
      }, '비슷한 표현도 찾기 설치'));
    } else if (m.state === 'ready') {
      if (vecPendingOrFailed.length > 0) {
        buttons.push(el('button', {
          type: 'button', class: 'btn small', id: 'btn-search-reindex-vector',
          onclick: guard(() => startVectorReindex(vecPendingOrFailed.map((d) => d.documentId))),
        }, `미완료 글 색인 (${vecPendingOrFailed.length})`));
      }
      buttons.push(el('button', {
        type: 'button', class: 'btn small warn', id: 'btn-search-model-remove',
        onclick: guard(async () => {
          if (!confirm('‘비슷한 표현도 찾기’ 모델을 제거할까요?\n가져온 글, 단어 검색, 이미 저장한 문제 분류는 그대로 유지됩니다.')) return;
          await startSearchModelAction('remove', m.profileId);
        }),
      }, '모델 제거'));
    }
    acts.replaceChildren(...buttons);
  }

  async function startSearchModelAction(action, profileId) {
    const errEl = $('search-model-error');
    errEl.hidden = true;
    const key = `${action}:${profileId}`;
    if (settingsModelActionKey !== key || !settingsModelRequestId) {
      settingsModelActionKey = key;
      settingsModelRequestId = createUuid();
    }
    try {
      await api('POST', '/api/tagging/search/model', {
        requestId: settingsModelRequestId,
        action,
        profileId,
      });
      settingsModelRequestId = null;
      settingsModelActionKey = '';
      await loadSearchStatus({ silent: true });
      scheduleSearchTaskPoll(true);
    } catch (e) {
      errEl.textContent = formatTaggingError(e);
      errEl.hidden = false;
      if (e.code === 'BUSY' || e.code === 'REVISION_CONFLICT') settingsModelRequestId = null;
    }
  }

  async function startVectorReindex(documentIds) {
    const errEl = $('search-model-error');
    errEl.hidden = true;
    try {
      await api('POST', '/api/tagging/search/index', {
        requestId: createUuid(),
        documentIds: documentIds.slice(0, 50),
        parts: 'vector',
      });
      await loadSearchStatus({ silent: true });
      scheduleSearchTaskPoll(true);
      toast('검색 색인을 시작했습니다.', 'info');
    } catch (e) {
      errEl.textContent = formatTaggingError(e);
      errEl.hidden = false;
    }
  }

  async function onSettingsOpened({ expandNotesSearch = false } = {}) {
    const details = $('settings-notes-search');
    if (details) details.open = Boolean(expandNotesSearch);
    renderSettingsTagging();
    $('search-model-error').hidden = true;
    await Promise.all([
      loadDocuments({ silent: true }),
      loadSearchStatus({ silent: true }),
    ]);
    renderSettingsTagging();
    renderSettingsSearchModel();
  }

  async function saveTaggingSettingsIfChanged() {
    if (!available) return;
    const nextAuto = $('set-tag-auto').checked;
    const nextLimit = Number.parseInt($('set-tag-daily-limit').value, 10);
    if (!Number.isInteger(nextLimit) || nextLimit < DAILY_CALL_LIMIT_MIN || nextLimit > DAILY_CALL_LIMIT_MAX) {
      throw new Error(`자동 분류 일일 호출 한도는 ${DAILY_CALL_LIMIT_MIN}~${DAILY_CALL_LIMIT_MAX} 사이 정수여야 합니다.`);
    }
    if (nextAuto === taggingSettings.autoEnabled && nextLimit === taggingSettings.dailyCallLimit) return;
    try {
      taggingSettings = await api('PUT', '/api/tagging/settings', {
        revision: taggingSettings.revision,
        autoEnabled: nextAuto,
        dailyCallLimit: nextLimit,
      });
    } catch (e) {
      if (e.code === 'REVISION_CONFLICT') {
        await loadDocuments({ silent: true });
        taggingSettings = await api('PUT', '/api/tagging/settings', {
          revision: taggingSettings.revision,
          autoEnabled: nextAuto,
          dailyCallLimit: nextLimit,
        });
        return;
      }
      throw e;
    }
  }

  // ---------- Event Wiring ----------
  function wire() {
    // Problem description ⋯ menu
    $('btn-problem-right-menu').onclick = (e) => {
      e.stopPropagation();
      openProblemRightMenu(e.currentTarget);
    };
    $('problem-right-menu').addEventListener('keydown', (e) => handlePopMenuKeydown(e, $('problem-right-menu'), closeProblemRightMenu));
    document.addEventListener('mousedown', (e) => {
      if (!$('problem-right-menu').hidden && !e.target.closest('#problem-right-menu') && !e.target.closest('#btn-problem-right-menu')) {
        closeProblemRightMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('problem-right-menu').hidden) {
        e.preventDefault();
        closeProblemRightMenu({ restoreFocus: true });
      }
    });

    // Problem list filter panel
    $('btn-list-filter').onclick = () => {
      listFilterOpen = !listFilterOpen;
      renderListFilterUI();
      if (listFilterOpen) renderListDocFilterOptions();
    };
    $('lf-lang').onchange = () => { listFilter.lang = $('lf-lang').value; renderListFilterUI(); renderList(); };
    $('lf-kind').onchange = () => { listFilter.kind = $('lf-kind').value; renderListFilterUI(); renderList(); };
    $('lf-solve').onchange = () => { listFilter.solve = $('lf-solve').value; renderListFilterUI(); renderList(); };
    $('lf-tag-state').onchange = () => {
      listFilter.tagMode = $('lf-tag-state').value;
      renderListFilterUI();
      void refreshProblemListTags();
    };
    $('lf-doc').onchange = () => {
      listFilter.documentId = $('lf-doc').value;
      renderListFilterUI();
      void refreshProblemListTags();
    };
    for (const b of document.querySelectorAll('#lf-match button')) {
      b.onclick = () => {
        listFilter.match = b.dataset.match;
        renderListFilterUI();
        if (listFilter.conceptIds.length) void refreshProblemListTags();
      };
    }
    $('btn-list-filter-reset').onclick = resetListFilters;

    const conceptSearchInput = $('lf-concept-search');
    const queryConceptsForFilter = async () => {
      const q = conceptSearchInput.value.trim();
      const mySeq = ++conceptPickerSeq;
      const box = $('lf-concept-results');
      try {
        const res = await api('POST', '/api/tagging/concepts/query', { q, limit: 30 });
        if (mySeq !== conceptPickerSeq) return;
        const items = res.items || [];
        for (const c of items) conceptLabelMap.set(c.id, c.label);
        box.hidden = false;
        if (!items.length) {
          box.replaceChildren(el('div', { class: 'muted', style: 'padding:4px' }, '일치하는 개념이 없습니다.'));
          return;
        }
        box.replaceChildren(...items.map((c) => el('button', {
          type: 'button',
          onclick: () => {
            addConceptFilter(c.id, c.label);
            conceptSearchInput.value = '';
            box.hidden = true;
          },
        }, el('span', {}, c.label), el('span', { class: 'muted' }, `${c.problemCount ?? 0}`))));
      } catch (e) {
        if (mySeq !== conceptPickerSeq) return;
        box.hidden = false;
        box.replaceChildren(el('div', { class: 'error', style: 'padding:4px' }, formatTaggingError(e)));
      }
    };
    conceptSearchInput.addEventListener('focus', () => { void queryConceptsForFilter(); });
    conceptSearchInput.addEventListener('input', () => { void queryConceptsForFilter(); });

    // Center #doc-workspace controls
    $('btn-doc-close').onclick = closeDocWorkspace;
    $('doc-tab-problem').onclick = closeDocWorkspace;
    $('btn-doc-back').onclick = goBackDocWorkspace;
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && S.centerView === 'doc' && !document.querySelector('dialog[open]')
          && $('un-header-menu').hidden && $('un-row-menu').hidden && $('problem-right-menu').hidden) {
        e.preventDefault();
        closeDocWorkspace();
      }
    });

    // Import dialog events
    const importDlg = $('dlg-doc-import');
    const dropzone = $('import-dropzone');
    $('btn-import-pick').onclick = () => {
      $('import-file-input').value = '';
      $('import-file-input').click();
    };
    $('import-file-input').onchange = (e) => { void addFilesToImport(e.target.files); };
    $('import-replace-input').onchange = (e) => {
      if (e.target.files?.length && importReplaceKey) {
        const key = importReplaceKey;
        importReplaceKey = null;
        void addFilesToImport([e.target.files[0]], key);
      }
    };
    $('btn-import-toggle-paste').onclick = () => {
      const box = $('import-paste-box');
      box.hidden = !box.hidden;
      $('btn-import-toggle-paste').setAttribute('aria-expanded', String(!box.hidden));
      if (!box.hidden) $('import-paste-title').focus();
    };
    $('btn-import-add-paste').onclick = () => { void addPastedToImport(); };
    $('import-opt-classify').onchange = () => {
      if (!$('import-opt-classify').checked) $('import-opt-autonew').checked = false;
      renderImportModal();
    };
    $('import-opt-autonew').onchange = () => renderImportModal();
    $('btn-import-save-only').onclick = () => { void submitImport({ withClassification: false }); };
    $('form-doc-import').addEventListener('submit', (e) => {
      e.preventDefault();
      void submitImport({ withClassification: $('import-opt-classify').checked });
    });
    $('btn-import-close').onclick = () => { importDlg.close(); };
    importDlg.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    importDlg.addEventListener('dragleave', (e) => {
      if (e.target === importDlg || e.target === dropzone) dropzone.classList.remove('dragover');
    });
    importDlg.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      if (e.dataTransfer?.files?.length) void addFilesToImport(e.dataTransfer.files);
    });

    // Document options dialog
    $('doc-opt-autonew').onchange = () => renderDocOptionsModal();
    $('btn-doc-opt-cancel').onclick = () => $('dlg-doc-options').close();
    $('form-doc-options').addEventListener('submit', submitDocOptions);

    // Replace dialog events
    $('btn-replace-pick').onclick = () => {
      $('replace-file-input').value = '';
      $('replace-file-input').click();
    };
    $('replace-file-input').onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      $('replace-error').hidden = true;
      const fmt = detectDocFormat(file.name);
      if (!fmt.ok) {
        $('replace-error').textContent = fmt.error;
        $('replace-error').hidden = false;
        return;
      }
      const decoded = decodeUtf8Bytes(await file.arrayBuffer());
      if (!decoded.ok) {
        $('replace-error').textContent = decoded.error;
        $('replace-error').hidden = false;
        return;
      }
      $('replace-format').value = fmt.format;
      $('replace-text').value = decoded.text;
    };
    $('btn-replace-cancel').onclick = () => $('dlg-doc-replace').close();
    $('form-doc-replace').addEventListener('submit', submitReplace);

    // Delete impact dialog events
    $('btn-delete-cancel').onclick = () => $('dlg-doc-delete').close();
    $('form-doc-delete').addEventListener('submit', submitDelete);

    // Run dialog events
    $('run-dlg-autonew').onchange = () => renderRunDialogAI();
    $('btn-run-dlg-cancel').onclick = () => $('dlg-doc-run').close();
    $('form-doc-run').addEventListener('submit', submitRunDialog);

    // Resync runs & search tasks when window returns to foreground.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        void loadRuns({ silent: true });
        void loadSearchStatus({ silent: true });
      }
    });
  }

  // ---------- Lifecycle hooks called by app.js ----------
  async function init() {
    await loadDocuments({ silent: true });
    await Promise.all([
      loadRuns({ silent: true }),
      loadSearchStatus({ silent: true }),
    ]);
    initialized = true;
    await refreshProblemListTags();
    if (S.problem) await loadCurrentProblemTags(S.problem.id);
  }

  function onStateLoaded() {
    renderListFilterUI();
    if ($('dlg-doc-import').open) renderImportModal();
    if ($('dlg-doc-run').open) renderRunDialogAI();
    if ($('dlg-doc-options').open) renderDocOptionsModal();
    if (initialized) void refreshProblemListTags();
  }

  function onProblemOpened(problem) {
    closeProblemRightMenu();
    problemTagsDrawerOpen = false;
    problemTagManageOpen = false;
    selectedTagConceptId = null;
    showHeldList = false;
    showExcludedList = false;
    addTagOpen = false;
    renderProblemTagsBox();
    if (S.centerView === 'doc') renderDocWorkspace();
    if (initialized) void loadCurrentProblemTags(problem.id);
  }

  function onProblemClosed() {
    closeProblemRightMenu();
    currentProblemDetail = null;
    problemTagsDrawerOpen = false;
    problemTagManageOpen = false;
    selectedTagConceptId = null;
    renderProblemTagsBox();
  }

  function onProblemMutated() {
    void refreshProblemListTags();
    if (S.problem) void loadCurrentProblemTags(S.problem.id);
    void loadRuns({ silent: true });
  }

  function onProviderOrSettingsChanged() {
    if ($('dlg-doc-import').open) renderImportModal();
    if ($('dlg-doc-run').open) renderRunDialogAI();
    if ($('dlg-doc-options').open) renderDocOptionsModal();
    onRunsChanged?.();
    if (S.centerView === 'doc' && docView?.mode === 'runs') renderDocWorkspace();
    if (runs.some((r) => isRunActiveStatus(r.status) || r.status === 'paused')) {
      void loadRuns({ silent: true });
    }
  }

  function onSideTabChanged() {
    if (knownActiveRunIds.size > 0) scheduleRunPoll();
  }

  return {
    wire,
    init,
    loadDocuments,
    ensureDocumentsLoaded,
    loadRuns,
    loadSearchStatus,
    onStateLoaded,
    onProblemOpened,
    onProblemClosed,
    onProblemMutated,
    onProviderOrSettingsChanged,
    onSideTabChanged,
    onSettingsOpened,
    saveTaggingSettingsIfChanged,
    getFilteredProblems,
    renderProblemRowTags,
    renderListFilterUI,
    getDocuments: () => documents,
    getDocumentById: (id) => documents.find((d) => d.id === id) || null,
    getDocumentsLoadState: () => ({ loaded: docsLoaded, loading: docsLoading, error: docsLoadError }),
    getRuns: () => runs,
    getSearchStatus: () => searchStatus,
    getActiveDocumentId: () => (docView?.mode === 'doc' || docView?.mode === 'section' ? docView.documentId : null),
    openImportDialog,
    openDocumentDetail,
    openSectionReader,
    openRunsWorkspace,
    openRunDialog,
    openDocOptionsDialog,
    openReplaceDialog,
    openDeleteDialog,
    pauseRun,
    resumeRun,
    revertRun,
    closeProblemRightMenu,
  };
}
