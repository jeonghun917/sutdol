// Single owner of the v0.3 unified #side-notes sidebar:
// unified note+document list, single IME-safe search bar, "이 문제와 관련된 내용",
// hidden search options, header ⋯ menu, row ⋯ menu, and scroll/focus restoration.
import {
  UNIFIED_SEARCH_DEBOUNCE_MS,
  normalizeSearchText,
  buildUnifiedRows,
  findDuplicateTitles,
  filterNotesForProblem,
  mergeDocumentSearchResults,
  buildUnifiedSearchView,
} from './unified-notes.js';
import {
  sliceHighlights,
  buildSearchPayload,
  formatTaggingError,
  isRunActiveStatus,
} from './tagging.js';
import { formatDateShort } from './linked.js';

/** Reusable keyboard-accessible popup menu positioner & keyboard controller (excluded from Tab when hidden). */
export function positionPopMenu(menuEl, anchorBtn) {
  menuEl.hidden = false;
  const ar = anchorBtn.getBoundingClientRect();
  const mr = menuEl.getBoundingClientRect();
  const left = Math.max(8, Math.min(ar.left, innerWidth - mr.width - 8));
  const top = ar.bottom + 4 + mr.height <= innerHeight - 8
    ? ar.bottom + 4
    : Math.max(8, ar.top - mr.height - 4);
  menuEl.style.left = `${left}px`;
  menuEl.style.top = `${top}px`;
}

export function handlePopMenuKeydown(e, menuEl, closeFn) {
  const btns = [...menuEl.querySelectorAll('button[role="menuitem"]:not(:disabled)')];
  if (!btns.length) return;
  const idx = btns.indexOf(document.activeElement);
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeFn({ restoreFocus: true });
    return;
  }
  if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
    e.preventDefault();
    btns[(idx + 1 + btns.length) % btns.length]?.focus();
  } else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
    e.preventDefault();
    btns[(idx - 1 + btns.length) % btns.length]?.focus();
  } else if (e.key === 'Home') {
    e.preventDefault();
    btns[0]?.focus();
  } else if (e.key === 'End') {
    e.preventDefault();
    btns[btns.length - 1]?.focus();
  }
}

export function createUnifiedNotesUI(ctx) {
  const {
    $, el, S, api, guard, notesUI, taggingUI, openSettingsToNotesSearch, closeOtherMenus,
  } = ctx;

  // ---------- state ----------
  let tabMode = 'list'; // 'list' | 'search' | 'related'
  let query = '';
  let composing = false;
  let debounceTimer = null;
  let searchSeq = 0;

  // Search execution state
  let searchLoading = false;
  let searchError = '';
  let serverSearchRes = null;

  // Related-to-current-problem state
  let relatedProblemId = null;
  let relatedProblemTitle = '';
  let relatedLoading = false;
  let relatedError = '';
  let relatedDocRes = null;

  // Hidden search options (opened only from header ⋯ -> 검색 옵션)
  let optionsOpen = false;
  let sourceFilter = 'all'; // 'all' | 'notes' | 'docs'
  let docScopeAll = true;
  const selectedDocIds = new Set();
  let keywordOnly = false;

  // Expanded "더 보기" passage cards by documentId
  const expandedPassages = new Set();

  // Scroll & focus memory across opening/closing #note-workspace or #doc-workspace
  let savedScrollTop = 0;
  let savedFocus = null; // { kind: 'row'|'title'|'passage', key, sectionId? }

  // Open pop-menu tracking
  let headerMenuTrigger = null;
  let rowMenuState = null; // { row, trigger }

  // ---------- helpers ----------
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

  function syncScopeWithDocuments() {
    const docs = taggingUI.getDocuments();
    const validIds = new Set(docs.map((d) => d.id));
    for (const id of [...selectedDocIds]) {
      if (!validIds.has(id)) selectedDocIds.delete(id);
    }
    if (docScopeAll) {
      selectedDocIds.clear();
      for (const d of docs) selectedDocIds.add(d.id);
    }
  }

  /** Return null for "all active docs", or strict string[] (empty array => 0 docs, never widens). */
  function allowedDocumentIds() {
    const docs = taggingUI.getDocuments();
    if (docScopeAll) return null;
    return docs.filter((d) => selectedDocIds.has(d.id)).map((d) => d.id);
  }

  function hasNonDefaultOptions() {
    return sourceFilter !== 'all' || !docScopeAll || keywordOnly;
  }

  function activeItemKey() {
    if (S.centerView === 'note') {
      const nid = notesUI.getActiveNoteId();
      if (nid && nid !== '__new__') return `note:${nid}`;
    }
    if (S.centerView === 'doc') {
      const did = taggingUI.getActiveDocumentId();
      if (did) return `document:${did}`;
    }
    return null;
  }

  function rememberSidebarPosition(focusRef = null) {
    const scrollEl = $('unified-scroll');
    if (scrollEl) savedScrollTop = scrollEl.scrollTop;
    savedFocus = focusRef;
  }

  function restoreAfterWorkspaceClose() {
    if (S.side !== 'notes') return;
    render();
    requestAnimationFrame(() => {
      const scrollEl = $('unified-scroll');
      if (scrollEl) scrollEl.scrollTop = savedScrollTop;
      if (!savedFocus) return;
      let target = null;
      if (savedFocus.kind === 'row') {
        target = $('unified-list')?.querySelector(`li[data-item-key="${CSS.escape(savedFocus.key)}"]`);
      } else if (savedFocus.kind === 'title') {
        target = $('unified-results')?.querySelector(`button.un-title-btn[data-item-key="${CSS.escape(savedFocus.key)}"]`);
      } else if (savedFocus.kind === 'passage') {
        target = $('unified-results')?.querySelector(
          `button.un-passage-btn[data-doc-id="${CSS.escape(savedFocus.docId)}"][data-section-id="${CSS.escape(savedFocus.sectionId)}"]`,
        );
      }
      if (target && !target.closest('[hidden]')) target.focus();
    });
  }

  // ---------- menus ----------
  function closeHeaderMenu({ restoreFocus = false } = {}) {
    const menu = $('un-header-menu');
    const trigger = headerMenuTrigger;
    headerMenuTrigger = null;
    if (menu) menu.hidden = true;
    $('btn-un-menu')?.setAttribute('aria-expanded', 'false');
    if (restoreFocus && trigger) trigger.focus();
  }

  function closeRowMenu({ restoreFocus = false } = {}) {
    const menu = $('un-row-menu');
    const prev = rowMenuState;
    rowMenuState = null;
    if (menu) menu.hidden = true;
    for (const li of document.querySelectorAll('#unified-list li.menu-open')) li.classList.remove('menu-open');
    for (const b of document.querySelectorAll('#unified-list .un-row-menu-btn[aria-expanded="true"], #btn-doc-viewer-menu[aria-expanded="true"]')) {
      b.setAttribute('aria-expanded', 'false');
    }
    if (restoreFocus && prev?.trigger && prev.trigger.isConnected) prev.trigger.focus();
  }

  function closeAllMenus() {
    closeHeaderMenu();
    closeRowMenu();
  }

  function openHeaderMenu(anchorBtn) {
    const menu = $('un-header-menu');
    if (!menu.hidden) {
      closeHeaderMenu({ restoreFocus: true });
      return;
    }
    closeOtherMenus?.('un-header');
    closeRowMenu();
    headerMenuTrigger = anchorBtn;
    anchorBtn.setAttribute('aria-expanded', 'true');

    const runs = taggingUI.getRuns();
    const activeRun = runs.find((r) => isRunActiveStatus(r.status));
    const pausedRun = !activeRun ? runs.find((r) => r.status === 'paused') : null;
    const revertRun = runs.find((r) => r.canRevert);

    const items = [
      el('button', {
        type: 'button', role: 'menuitem', 'data-un-action': 'search-options',
        onclick: () => {
          closeHeaderMenu();
          optionsOpen = !optionsOpen;
          renderSearchOptions();
          if (optionsOpen) $('un-opt-source')?.querySelector('button')?.focus();
        },
      }, optionsOpen ? '검색 옵션 닫기' : '검색 옵션'),
      el('button', {
        type: 'button', role: 'menuitem', 'data-un-action': 'runs',
        onclick: guard(async () => {
          closeHeaderMenu();
          rememberSidebarPosition(null);
          await taggingUI.openRunsWorkspace();
        }),
      }, '분류 기록'),
    ];

    if (activeRun && activeRun.status !== 'pausing') {
      items.push(el('button', {
        type: 'button', role: 'menuitem', 'data-un-action': 'pause-run',
        onclick: guard(async () => {
          closeHeaderMenu();
          await taggingUI.pauseRun(activeRun.id);
        }),
      }, '진행 중인 분류 일시정지'));
    } else if (pausedRun) {
      if (pausedRun.errorCode === 'PROVIDER_CHANGED' || pausedRun.errorCode === 'BUDGET_LIMIT' || pausedRun.errorCode === 'AUTH_REQUIRED') {
        const label = pausedRun.errorCode === 'PROVIDER_CHANGED'
          ? '분류 재개 확인 (AI 변경됨)'
          : pausedRun.errorCode === 'BUDGET_LIMIT'
            ? '호출 한도 확인 및 재개'
            : '로그인 확인 후 재개';
        items.push(el('button', {
          type: 'button', role: 'menuitem', 'data-un-action': 'inspect-paused',
          onclick: guard(async () => {
            closeHeaderMenu();
            await taggingUI.openRunsWorkspace(pausedRun.id);
          }),
        }, label));
      } else {
        items.push(el('button', {
          type: 'button', role: 'menuitem', 'data-un-action': 'resume-run',
          onclick: guard(async () => {
            closeHeaderMenu();
            await taggingUI.resumeRun(pausedRun.id, {});
          }),
        }, '일시정지된 분류 재개'));
      }
    }

    if (revertRun) {
      items.push(el('button', {
        type: 'button', role: 'menuitem', 'data-un-action': 'revert-run',
        onclick: guard(async () => {
          closeHeaderMenu();
          await taggingUI.revertRun(revertRun.id);
        }),
      }, '최근 분류 되돌리기'));
    }

    items.push(
      el('div', { class: 'pop-sep', role: 'separator' }),
      el('button', {
        type: 'button', role: 'menuitem', 'data-un-action': 'budget-settings',
        onclick: () => {
          closeHeaderMenu();
          openSettingsToNotesSearch();
        },
      }, '분류 예산 및 검색 설정'),
    );

    menu.replaceChildren(...items);
    positionPopMenu(menu, anchorBtn);
    menu.querySelector('button[role="menuitem"]:not(:disabled)')?.focus();
  }

  function openRowMenu(row, anchorBtn) {
    const menu = $('un-row-menu');
    if (rowMenuState?.row.key === row.key && !menu.hidden) {
      closeRowMenu({ restoreFocus: true });
      return;
    }
    closeOtherMenus?.('un-row');
    closeHeaderMenu();
    rowMenuState = { row, trigger: anchorBtn };
    anchorBtn.setAttribute('aria-expanded', 'true');
    anchorBtn.closest('li')?.classList.add('menu-open');

    const items = [];
    if (row.kind === 'document') {
      const doc = taggingUI.getDocumentById(row.id);
      items.push(
        el('button', {
          type: 'button', role: 'menuitem', 'data-row-action': 'open-doc',
          onclick: guard(async () => {
            closeRowMenu();
            rememberSidebarPosition({ kind: 'row', key: row.key });
            await taggingUI.openDocumentDetail(row.id);
          }),
        }, '원문 보기'),
        el('button', {
          type: 'button', role: 'menuitem', 'data-row-action': 'classify-doc',
          onclick: () => {
            closeRowMenu();
            if (doc) taggingUI.openRunDialog([doc], { isPendingReplace: Boolean(doc.pendingVersionId) });
          },
        }, '이 글로 문제 분류'),
        el('button', {
          type: 'button', role: 'menuitem', 'data-row-action': 'options-doc',
          onclick: () => {
            closeRowMenu();
            if (doc) taggingUI.openDocOptionsDialog(doc);
          },
        }, '이후 적용 설정'),
        el('button', {
          type: 'button', role: 'menuitem', 'data-row-action': 'replace-doc',
          onclick: () => {
            closeRowMenu();
            if (doc) taggingUI.openReplaceDialog(doc);
          },
        }, '원문 교체'),
        el('div', { class: 'pop-sep', role: 'separator' }),
        el('button', {
          type: 'button', role: 'menuitem', class: 'pop-danger', 'data-row-action': 'delete-doc',
          onclick: guard(async () => {
            closeRowMenu();
            if (doc) await taggingUI.openDeleteDialog(doc);
          }),
        }, '삭제'),
      );
    } else {
      items.push(
        el('button', {
          type: 'button', role: 'menuitem', 'data-row-action': 'open-note',
          onclick: guard(async () => {
            closeRowMenu();
            rememberSidebarPosition({ kind: 'row', key: row.key });
            await notesUI.openNote(row.id);
          }),
        }, '열기'),
        el('button', {
          type: 'button', role: 'menuitem', 'data-row-action': 'derive-note',
          onclick: guard(async () => {
            closeRowMenu();
            await notesUI.deriveNoteById(row.id);
          }),
        }, '이 노트로 출제'),
        el('button', {
          type: 'button', role: 'menuitem', 'data-row-action': 'export-note',
          onclick: () => {
            closeRowMenu();
            notesUI.exportNoteById(row.id);
          },
        }, '.md 내보내기'),
        el('div', { class: 'pop-sep', role: 'separator' }),
        el('button', {
          type: 'button', role: 'menuitem', class: 'pop-danger', 'data-row-action': 'delete-note',
          onclick: guard(async () => {
            closeRowMenu();
            await notesUI.deleteNoteById(row.id);
          }),
        }, '삭제'),
      );
    }

    menu.replaceChildren(...items);
    positionPopMenu(menu, anchorBtn);
    menu.querySelector('button[role="menuitem"]:not(:disabled)')?.focus();
  }

  // ---------- attention dot ----------
  function renderAttentionDot() {
    const dot = $('un-menu-dot');
    const btn = $('btn-un-menu');
    if (!dot || !btn) return;
    const runs = taggingUI.getRuns();
    const needsAction = runs.some((r) => r.status === 'paused' || r.status === 'failed');
    const active = runs.some((r) => isRunActiveStatus(r.status));
    if (needsAction) {
      dot.hidden = false;
      dot.className = 'un-menu-dot';
      btn.setAttribute('aria-label', '노트 관리 메뉴 (조치가 필요한 문제 분류 작업 있음)');
      btn.title = '노트 관리 · 조치가 필요한 분류 작업이 있습니다';
    } else if (active) {
      dot.hidden = false;
      dot.className = 'un-menu-dot busy';
      btn.setAttribute('aria-label', '노트 관리 메뉴 (문제 분류 진행 중)');
      btn.title = '노트 관리 · 문제 분류 진행 중';
    } else {
      dot.hidden = true;
      dot.className = 'un-menu-dot';
      btn.setAttribute('aria-label', '노트 관리 메뉴');
      btn.title = '노트 관리';
    }
  }

  // ---------- search options panel & active scope banner ----------
  function renderSearchOptions() {
    const panel = $('un-search-options');
    panel.hidden = !optionsOpen;

    for (const b of document.querySelectorAll('#un-opt-source button')) {
      b.setAttribute('aria-pressed', String(b.dataset.unSrc === sourceFilter));
    }
    $('un-opt-keyword-only').checked = keywordOnly;

    const docs = taggingUI.getDocuments();
    const docsWrap = $('un-opt-docs-wrap');
    docsWrap.hidden = sourceFilter === 'notes';

    const list = $('un-opt-docs-list');
    if (!docs.length) {
      list.replaceChildren(el('span', { class: 'muted' }, '가져온 글이 없습니다.'));
    } else {
      list.replaceChildren(...docs.map((d) => {
        const checked = docScopeAll || selectedDocIds.has(d.id);
        return el('label', { class: 'doc-scope-item' },
          el('input', {
            type: 'checkbox',
            checked,
            onchange: (e) => {
              if (docScopeAll) {
                docScopeAll = false;
                selectedDocIds.clear();
                for (const x of docs) selectedDocIds.add(x.id);
              }
              if (e.target.checked) selectedDocIds.add(d.id);
              else selectedDocIds.delete(d.id);
              if (selectedDocIds.size === docs.length) docScopeAll = true;
              onScopeOptionChanged();
            },
          }),
          el('span', { title: d.title }, d.title));
      }));
    }

    renderScopeBanner();
  }

  function renderScopeBanner() {
    const banner = $('un-scope-banner');
    const label = $('un-scope-label');
    if (!hasNonDefaultOptions()) {
      banner.hidden = true;
      label.textContent = '';
      return;
    }
    const parts = [];
    if (sourceFilter === 'notes') parts.push('내 메모만');
    else if (sourceFilter === 'docs') parts.push('가져온 글만');
    if (sourceFilter !== 'notes' && !docScopeAll) {
      const total = taggingUI.getDocuments().length;
      parts.push(selectedDocIds.size === 0 ? '대상 글 없음' : `글 ${selectedDocIds.size}/${total}`);
    }
    if (keywordOnly) parts.push('단어만 찾기');
    banner.hidden = false;
    label.textContent = parts.join(' · ');
  }

  function resetSearchOptions() {
    sourceFilter = 'all';
    docScopeAll = true;
    syncScopeWithDocuments();
    keywordOnly = false;
    onScopeOptionChanged();
  }

  function onScopeOptionChanged() {
    renderSearchOptions();
    if (tabMode === 'search') void runTextSearch();
    else if (tabMode === 'related') void runRelatedSearch();
    else render();
  }

  // ---------- search & related execution ----------
  function clearSearchAndRelated() {
    clearTimeout(debounceTimer);
    searchSeq++;
    query = '';
    searchLoading = false;
    searchError = '';
    serverSearchRes = null;
    relatedProblemId = null;
    relatedProblemTitle = '';
    relatedLoading = false;
    relatedError = '';
    relatedDocRes = null;
    tabMode = 'list';
    expandedPassages.clear();
    const input = $('unified-search-input');
    if (input) input.value = '';
    render();
  }

  async function runTextSearch() {
    clearTimeout(debounceTimer);
    const trimmed = query.trim();
    if (!trimmed) {
      clearSearchAndRelated();
      return;
    }
    if (trimmed.length > 500) {
      tabMode = 'search';
      searchLoading = false;
      searchError = '검색어는 최대 500자까지 입력할 수 있습니다.';
      serverSearchRes = null;
      render();
      return;
    }

    tabMode = 'search';
    relatedProblemId = null;
    relatedProblemTitle = '';
    relatedDocRes = null;
    relatedError = '';
    expandedPassages.clear();

    const mySeq = ++searchSeq;
    searchError = '';
    const docs = taggingUI.getDocuments();
    const allowedIds = allowedDocumentIds();
    const shouldQueryServer = sourceFilter !== 'notes'
      && docs.length > 0
      && (allowedIds === null || allowedIds.length > 0);

    if (!shouldQueryServer) {
      serverSearchRes = null;
      searchLoading = false;
      render();
      return;
    }

    searchLoading = true;
    render();

    const payload = buildSearchPayload({
      query: trimmed,
      documentIds: allowedIds,
      mode: keywordOnly ? 'keyword' : 'auto',
      limit: 20,
    });

    try {
      const res = await api('POST', '/api/tagging/search', payload);
      if (mySeq !== searchSeq) return; // discard stale response
      serverSearchRes = res;
      searchError = '';
    } catch (e) {
      if (mySeq !== searchSeq) return;
      serverSearchRes = null;
      searchError = formatTaggingError(e);
      if (e.code === 'DOCUMENT_MISSING') void taggingUI.loadDocuments({ silent: true });
    } finally {
      if (mySeq === searchSeq) {
        searchLoading = false;
        render();
      }
    }
  }

  async function runRelatedSearch() {
    if (!S.problem) return;
    clearTimeout(debounceTimer);
    const mySeq = ++searchSeq;
    tabMode = 'related';
    query = '';
    const input = $('unified-search-input');
    if (input) input.value = '';
    serverSearchRes = null;
    searchError = '';
    searchLoading = false;
    relatedProblemId = S.problem.id;
    relatedProblemTitle = S.problem.title || '';
    relatedError = '';
    relatedDocRes = null;
    expandedPassages.clear();

    // Make sure notes and documents are loaded.
    if (!notesUI.isLoaded()) void notesUI.ensureLoaded().catch(() => {});

    const docs = taggingUI.getDocuments();
    const allowedIds = allowedDocumentIds();
    const shouldQueryServer = sourceFilter !== 'notes'
      && docs.length > 0
      && (allowedIds === null || allowedIds.length > 0);

    if (!shouldQueryServer) {
      relatedLoading = false;
      render();
      return;
    }

    relatedLoading = true;
    render();

    const payload = buildSearchPayload({
      problemId: relatedProblemId,
      documentIds: allowedIds,
      mode: keywordOnly ? 'keyword' : 'auto',
      limit: 20,
    });

    try {
      const res = await api('POST', '/api/tagging/search', payload);
      if (mySeq !== searchSeq || S.problem?.id !== relatedProblemId) return;
      relatedDocRes = res;
      relatedError = '';
    } catch (e) {
      if (mySeq !== searchSeq) return;
      relatedDocRes = null;
      relatedError = formatTaggingError(e);
      if (e.code === 'DOCUMENT_MISSING') void taggingUI.loadDocuments({ silent: true });
    } finally {
      if (mySeq === searchSeq) {
        relatedLoading = false;
        render();
      }
    }
  }

  // ---------- rendering ----------
  function renderPartialErrors() {
    const box = $('un-partial-errors');
    const nState = notesUI.getLoadState();
    const dState = taggingUI.getDocumentsLoadState();
    const rows = [];
    if (nState.error) {
      rows.push(el('div', { class: 'un-retry-row', 'data-retry-source': 'notes' },
        el('span', {}, `메모 불러오기 실패: ${nState.error}`),
        el('button', {
          type: 'button', class: 'btn small',
          onclick: guard(() => notesUI.ensureLoaded({ force: true })),
        }, '다시 시도')));
    }
    if (dState.error) {
      rows.push(el('div', { class: 'un-retry-row', 'data-retry-source': 'documents' },
        el('span', {}, `가져온 글 불러오기 실패: ${dState.error}`),
        el('button', {
          type: 'button', class: 'btn small',
          onclick: guard(() => taggingUI.loadDocuments({ silent: false })),
        }, '다시 시도')));
    }
    box.hidden = rows.length === 0;
    box.replaceChildren(...rows);
  }

  function renderNoteResultCard(hit, dupTitles) {
    const isDup = dupTitles.has(normalizeSearchText(hit.title));
    const subLabel = isDup ? `내 메모 · ${formatDateShort(hit.updatedAt)}` : '';
    const openThis = guard(async () => {
      rememberSidebarPosition({ kind: 'title', key: hit.key });
      await notesUI.openNote(hit.id);
    });
    const snipEl = hit.snippet?.text
      ? el('button', {
        type: 'button',
        class: 'un-passage-btn',
        'data-note-id': hit.id,
        onclick: openThis,
      },
      hit.matchSource === 'quote' ? el('div', { class: 'un-passage-path' }, el('span', {}, '인용문')) : null,
      (() => {
        const div = el('div', { class: 'un-passage-excerpt' });
        div.append(renderHighlightedNodes(hit.snippet.text, hit.snippet.highlights));
        return div;
      })())
      : null;

    return el('div', { class: 'un-result-card', 'data-item-key': hit.key, 'data-item-kind': 'note' },
      el('div', { class: 'un-result-head' },
        el('button', {
          type: 'button',
          class: 'un-title-btn',
          'data-item-key': hit.key,
          title: `${hit.title} (내 메모 · 편집 가능)`,
          'aria-label': `${hit.title} (내 메모 · 편집 가능)`,
          onclick: openThis,
        },
        el('span', { class: 'un-row-icon', 'aria-hidden': 'true' }, '✎'),
        el('span', { class: 'un-title-text' }, hit.title))),
      subLabel ? el('div', { class: 'un-row-sub' }, subLabel) : null,
      snipEl);
  }

  function renderDocResultCard(group, dupTitles, { fromRelated = false } = {}) {
    const isDup = dupTitles.has(normalizeSearchText(group.title));
    const subLabel = isDup ? `가져온 글 · ${formatDateShort(group.updatedAt)}` : '';
    const expanded = expandedPassages.has(group.id);
    const visiblePassages = expanded ? group.passages : group.passages.slice(0, 1);
    const hiddenCount = Math.max(0, group.passages.length - 1);

    const openDoc = guard(async () => {
      rememberSidebarPosition({ kind: 'title', key: group.key });
      await taggingUI.openDocumentDetail(group.id);
    });

    const passageBtns = visiblePassages.map((hit) => {
      const semanticOnly = Array.isArray(hit.matchedBy)
        && hit.matchedBy.includes('semantic')
        && !hit.matchedBy.includes('lexical');
      const excerptEl = el('div', { class: 'un-passage-excerpt' });
      excerptEl.append(renderHighlightedNodes(hit.excerpt, hit.highlights));
      return el('button', {
        type: 'button',
        class: 'un-passage-btn',
        'data-doc-id': hit.documentId,
        'data-section-id': hit.sectionId,
        onclick: guard(async () => {
          rememberSidebarPosition({ kind: 'passage', docId: hit.documentId, sectionId: hit.sectionId });
          await taggingUI.openSectionReader({
            documentId: hit.documentId,
            versionId: hit.versionId,
            sectionId: hit.sectionId,
            title: hit.title || group.title,
            globalStart: hit.excerptStart,
            globalEnd: hit.excerptEnd,
            quote: hit.excerpt,
            fromSearch: !fromRelated,
            fromRelated,
          });
        }),
      },
      el('div', { class: 'un-passage-path' },
        el('span', {}, (hit.headingPath || ['본문']).join(' › ')),
        semanticOnly ? el('span', { class: 'un-semantic-cue' }, '비슷한 표현') : null),
      excerptEl);
    });

    const moreBtn = hiddenCount > 0
      ? el('button', {
        type: 'button',
        class: 'un-more-passages',
        'aria-expanded': String(expanded),
        onclick: () => {
          if (expanded) expandedPassages.delete(group.id);
          else expandedPassages.add(group.id);
          render();
        },
      }, expanded ? '접기' : `더 보기 (${hiddenCount}개 더)`)
      : null;

    return el('div', { class: 'un-result-card', 'data-item-key': group.key, 'data-item-kind': 'document' },
      el('div', { class: 'un-result-head' },
        el('button', {
          type: 'button',
          class: 'un-title-btn',
          'data-item-key': group.key,
          title: `${group.title} (가져온 글 · 원문 읽기 전용)`,
          'aria-label': `${group.title} (가져온 글 · 원문 읽기 전용)`,
          onclick: openDoc,
        },
        el('span', { class: 'un-row-icon', 'aria-hidden': 'true' }, '▤'),
        el('span', { class: 'un-title-text' }, group.title))),
      subLabel ? el('div', { class: 'un-row-sub' }, subLabel) : null,
      ...passageBtns,
      moreBtn);
  }

  function renderUnifiedList() {
    const listEl = $('unified-list');
    const resultsEl = $('unified-results');
    const emptyEl = $('unified-empty');
    resultsEl.hidden = true;
    resultsEl.replaceChildren();

    const notes = sourceFilter === 'docs' ? [] : (S.notes || []);
    const allDocs = taggingUI.getDocuments();
    const allowedIds = allowedDocumentIds();
    const docs = sourceFilter === 'notes'
      ? []
      : (allowedIds === null ? allDocs : allDocs.filter((d) => allowedIds.includes(d.id)));

    const rows = buildUnifiedRows(notes, docs);
    const dupTitles = findDuplicateTitles(rows);
    const curActive = activeItemKey();

    if (!rows.length) {
      listEl.hidden = true;
      listEl.replaceChildren();
      const nState = notesUI.getLoadState();
      const dState = taggingUI.getDocumentsLoadState();
      if (nState.error || dState.error) {
        emptyEl.hidden = true;
      } else if ((nState.loading || dState.loading) && !nState.loaded && !dState.loaded) {
        emptyEl.hidden = false;
        emptyEl.textContent = '불러오는 중…';
      } else {
        emptyEl.hidden = false;
        emptyEl.textContent = hasNonDefaultOptions()
          ? '선택한 범위에 표시할 항목이 없습니다.'
          : '풀이 중 남긴 메모와 가져온 글이 여기에 모입니다.';
      }
      return;
    }

    emptyEl.hidden = true;
    listEl.hidden = false;
    listEl.replaceChildren(...rows.map((row) => {
      const isNote = row.kind === 'note';
      const hasDraft = isNote && notesUI.hasDraft(row.id);
      const isDup = dupTitles.has(normalizeSearchText(row.title));
      const accLabel = isNote
        ? `${row.title} (내 메모 · 편집 가능)`
        : `${row.title} (가져온 글 · 원문 읽기 전용)`;
      const openRow = guard(async () => {
        rememberSidebarPosition({ kind: 'row', key: row.key });
        if (isNote) {
          await notesUI.openNote(row.id);
        } else {
          await taggingUI.openDocumentDetail(row.id);
        }
      });
      return el('li', {
        class: [curActive === row.key ? 'active' : '', rowMenuState?.row.key === row.key ? 'menu-open' : ''].filter(Boolean).join(' '),
        tabindex: 0,
        'data-item-key': row.key,
        'data-item-kind': row.kind,
        'data-item-id': row.id,
        title: accLabel,
        'aria-label': accLabel,
        onclick: (e) => {
          if (e.target.closest('.un-row-menu-btn')) return;
          void openRow();
        },
        onkeydown: (e) => {
          if (e.target.closest('.un-row-menu-btn')) return;
          if (e.key === 'Enter') { e.preventDefault(); void openRow(); }
        },
      },
      el('div', { class: 'un-row-main' },
        el('span', { class: 'un-row-icon', 'aria-hidden': 'true' }, isNote ? '✎' : '▤'),
        el('span', { class: 'un-row-title' }, `${hasDraft ? '● ' : ''}${row.title}`),
        el('button', {
          type: 'button',
          class: 'un-row-menu-btn',
          title: '항목 메뉴',
          'aria-label': `${row.title} 작업 메뉴`,
          'aria-haspopup': 'menu',
          'aria-expanded': String(rowMenuState?.row.key === row.key),
          onclick: (e) => {
            e.stopPropagation();
            openRowMenu(row, e.currentTarget);
          },
        }, '⋯')),
      isDup ? el('div', { class: 'un-row-sub' }, `${isNote ? '내 메모' : '가져온 글'} · ${formatDateShort(row.updatedAt)}`) : null);
    }));
  }

  function renderTextSearchView() {
    const listEl = $('unified-list');
    const resultsEl = $('unified-results');
    const emptyEl = $('unified-empty');
    listEl.hidden = true;
    listEl.replaceChildren();
    emptyEl.hidden = true;
    resultsEl.hidden = false;

    const docs = taggingUI.getDocuments();
    const allRows = buildUnifiedRows(S.notes || [], docs);
    const dupTitles = findDuplicateTitles(allRows);
    const allowedIds = allowedDocumentIds();

    const view = buildUnifiedSearchView({
      notes: S.notes || [],
      documents: docs,
      query,
      serverHits: serverSearchRes?.results || [],
      source: sourceFilter,
      allowedDocIds: allowedIds,
    });

    const blocks = [];
    if (searchLoading) {
      blocks.push(el('div', { class: 'progress', style: 'font-size:12px' }, '찾는 중…'));
    }
    if (searchError) {
      blocks.push(el('div', { class: 'un-retry-row' },
        el('span', {}, searchError),
        el('button', { type: 'button', class: 'btn small', onclick: () => { void runTextSearch(); } }, '다시 시도')));
    }

    if (view.exactTitle.length) {
      blocks.push(el('section', { class: 'un-group', 'data-search-group': 'exact' },
        el('div', { class: 'un-group-title' }, '제목 일치'),
        ...view.exactTitle.map((item) => (
          item.kind === 'note' ? renderNoteResultCard(item, dupTitles) : renderDocResultCard(item, dupTitles)
        ))));
    }
    if (view.noteMatches.length) {
      blocks.push(el('section', { class: 'un-group', 'data-search-group': 'notes' },
        el('div', { class: 'un-group-title' }, '내 메모'),
        ...view.noteMatches.map((item) => renderNoteResultCard(item, dupTitles))));
    }
    if (view.docMatches.length) {
      blocks.push(el('section', { class: 'un-group', 'data-search-group': 'docs' },
        el('div', { class: 'un-group-title' }, '가져온 글'),
        ...view.docMatches.map((item) => renderDocResultCard(item, dupTitles))));
    }

    if (!searchLoading && !searchError && view.totalCount === 0) {
      const modelReady = taggingUI.getSearchStatus()?.model?.state === 'ready';
      const showSettingsLink = sourceFilter !== 'notes' && docs.length > 0 && !modelReady;
      const noScopeDocs = sourceFilter === 'docs' && allowedIds !== null && allowedIds.length === 0;
      blocks.push(el('div', { class: 'un-empty-search' },
        el('span', { class: 'muted' }, noScopeDocs ? '선택한 대상 글이 없습니다.' : '다른 단어로 찾아보세요.'),
        showSettingsLink
          ? el('button', {
            type: 'button', class: 'un-link-btn',
            onclick: () => openSettingsToNotesSearch(),
          }, '비슷한 표현도 찾기 설정 열기')
          : null));
    }

    resultsEl.replaceChildren(...blocks);
  }

  function renderRelatedView() {
    const listEl = $('unified-list');
    const resultsEl = $('unified-results');
    const emptyEl = $('unified-empty');
    listEl.hidden = true;
    listEl.replaceChildren();
    emptyEl.hidden = true;
    resultsEl.hidden = false;

    const docs = taggingUI.getDocuments();
    const allRows = buildUnifiedRows(S.notes || [], docs);
    const dupTitles = findDuplicateTitles(allRows);
    const allowedIds = allowedDocumentIds();

    const linkedNotes = sourceFilter === 'docs'
      ? []
      : filterNotesForProblem(S.notes || [], relatedProblemId).map((row) => {
        const raw = (S.notes || []).find((n) => n.id === row.id);
        const previewText = raw?.body || raw?.origin?.selection?.text || '';
        return {
          ...row,
          matchSource: raw?.body ? 'body' : 'quote',
          snippet: previewText ? { text: previewText.replace(/\s+/g, ' ').trim().slice(0, 140), highlights: [] } : { text: '', highlights: [] },
        };
      });

    const docMerged = sourceFilter === 'notes'
      ? { exactTitle: [], matched: [] }
      : mergeDocumentSearchResults({
        documents: docs,
        query: '',
        serverHits: relatedDocRes?.results || [],
        allowedDocIds: allowedIds,
        includeTitleMatch: false,
      });
    const docGroups = [...docMerged.exactTitle, ...docMerged.matched];

    const blocks = [];
    if (relatedLoading) {
      blocks.push(el('div', { class: 'progress', style: 'font-size:12px' }, '관련 내용을 찾는 중…'));
    }
    if (relatedError) {
      blocks.push(el('div', { class: 'un-retry-row' },
        el('span', {}, relatedError),
        el('button', { type: 'button', class: 'btn small', onclick: () => { void runRelatedSearch(); } }, '다시 시도')));
    }

    if (linkedNotes.length) {
      blocks.push(el('section', { class: 'un-group', 'data-related-group': 'notes' },
        el('div', { class: 'un-group-title' }, '이 문제에 남긴 메모'),
        ...linkedNotes.map((item) => renderNoteResultCard(item, dupTitles))));
    }
    if (docGroups.length) {
      blocks.push(el('section', { class: 'un-group', 'data-related-group': 'passages' },
        el('div', { class: 'un-group-title' }, '관련 문단'),
        ...docGroups.map((item) => renderDocResultCard(item, dupTitles, { fromRelated: true }))));
    }

    if (!relatedLoading && !relatedError && !linkedNotes.length && !docGroups.length) {
      const modelReady = taggingUI.getSearchStatus()?.model?.state === 'ready';
      const showSettingsLink = sourceFilter !== 'notes' && docs.length > 0 && !modelReady;
      blocks.push(el('div', { class: 'un-empty-search' },
        el('span', { class: 'muted' }, '이 문제와 관련된 메모나 문단이 없습니다.'),
        showSettingsLink
          ? el('button', {
            type: 'button', class: 'un-link-btn',
            onclick: () => openSettingsToNotesSearch(),
          }, '비슷한 표현도 찾기 설정 열기')
          : null));
    }

    resultsEl.replaceChildren(...blocks);
  }

  function render() {
    syncScopeWithDocuments();
    renderAttentionDot();
    renderPartialErrors();

    const input = $('unified-search-input');
    if (input && input.value !== query && document.activeElement !== input) {
      input.value = query;
    }
    $('btn-un-search-clear').hidden = !query && tabMode !== 'search';

    const relBtn = $('btn-un-related');
    const relBanner = $('un-related-banner');
    if (!S.problem) {
      relBtn.hidden = true;
      relBanner.hidden = true;
    } else if (tabMode === 'related') {
      relBtn.hidden = true;
      relBanner.hidden = false;
      $('un-related-label').textContent = `관련 내용 · ${relatedProblemTitle || S.problem.title}`;
    } else {
      relBtn.hidden = false;
      relBtn.classList.remove('active');
      relBanner.hidden = true;
    }

    renderSearchOptions();

    if (tabMode === 'search') renderTextSearchView();
    else if (tabMode === 'related') renderRelatedView();
    else renderUnifiedList();
  }

  // ---------- lifecycle hooks ----------
  function ensureBothLoaded() {
    void notesUI.ensureLoaded().catch(() => {});
    void taggingUI.ensureDocumentsLoaded().catch(() => {});
    void taggingUI.loadRuns({ silent: true }).catch(() => {});
    void taggingUI.loadSearchStatus({ silent: true }).catch(() => {});
  }

  function onProblemChanged() {
    // Immediately clear any previous problem's related results (U06).
    if (tabMode === 'related' || relatedProblemId) {
      searchSeq++;
      relatedProblemId = null;
      relatedProblemTitle = '';
      relatedLoading = false;
      relatedError = '';
      relatedDocRes = null;
      if (tabMode === 'related') tabMode = 'list';
    }
    render();
  }

  function onDocumentsChanged() {
    syncScopeWithDocuments();
    // Filter out any deleted documents from cached search/related results immediately (U04).
    const validIds = new Set(taggingUI.getDocuments().map((d) => d.id));
    if (serverSearchRes?.results) {
      serverSearchRes = {
        ...serverSearchRes,
        results: serverSearchRes.results.filter((h) => validIds.has(h.documentId)),
      };
    }
    if (relatedDocRes?.results) {
      relatedDocRes = {
        ...relatedDocRes,
        results: relatedDocRes.results.filter((h) => validIds.has(h.documentId)),
      };
    }
    render();
  }

  function openRelatedForCurrentProblem() {
    if (!S.problem) return;
    if (S.side !== 'notes') {
      S.side = 'notes';
      S.lastNonGraphSide = 'notes';
      ctx.renderSide();
    }
    ensureBothLoaded();
    void runRelatedSearch();
  }

  function rerunLastSearch() {
    if (tabMode === 'search' && query.trim()) void runTextSearch();
    else if (tabMode === 'related' && S.problem) void runRelatedSearch();
  }

  // ---------- event wiring ----------
  function wire() {
    $('btn-new-note').onclick = () => {
      closeAllMenus();
      rememberSidebarPosition(null);
      notesUI.openNewStandaloneNote();
    };
    $('btn-import-doc').onclick = () => {
      closeAllMenus();
      taggingUI.openImportDialog();
    };
    $('btn-un-menu').onclick = (e) => {
      e.stopPropagation();
      openHeaderMenu(e.currentTarget);
    };

    const searchInput = $('unified-search-input');
    searchInput.addEventListener('compositionstart', () => { composing = true; });
    searchInput.addEventListener('compositionend', () => {
      composing = false;
      query = searchInput.value;
      clearTimeout(debounceTimer);
      if (query.trim()) {
        tabMode = 'search';
        relatedProblemId = null;
        debounceTimer = setTimeout(() => { void runTextSearch(); }, UNIFIED_SEARCH_DEBOUNCE_MS);
        render();
      } else {
        clearSearchAndRelated();
      }
    });
    searchInput.addEventListener('input', () => {
      query = searchInput.value;
      if (tabMode === 'related') {
        relatedProblemId = null;
        relatedDocRes = null;
        relatedError = '';
        tabMode = query.trim() ? 'search' : 'list';
      }
      $('btn-un-search-clear').hidden = !query;
      if (composing) return;
      clearTimeout(debounceTimer);
      if (query.trim()) {
        tabMode = 'search';
        debounceTimer = setTimeout(() => { void runTextSearch(); }, UNIFIED_SEARCH_DEBOUNCE_MS);
        render();
      } else {
        clearSearchAndRelated();
      }
    });
    searchInput.addEventListener('keydown', (e) => {
      // Never submit search while Hangul / IME composition is in progress (U12).
      if (e.key === 'Enter' && !composing && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        query = searchInput.value;
        if (query.trim()) void runTextSearch();
        else clearSearchAndRelated();
      } else if (e.key === 'Escape') {
        if (query || tabMode !== 'list') {
          e.preventDefault();
          clearSearchAndRelated();
        } else if (optionsOpen) {
          e.preventDefault();
          optionsOpen = false;
          renderSearchOptions();
        }
      }
    });
    $('btn-un-search-clear').onclick = () => {
      clearSearchAndRelated();
      searchInput.focus();
    };
    $('btn-un-related').onclick = () => { void runRelatedSearch(); };
    $('btn-un-related-clear').onclick = () => {
      clearSearchAndRelated();
      $('btn-un-related')?.focus();
    };
    $('btn-un-scope-reset').onclick = resetSearchOptions;
    $('btn-un-opts-reset').onclick = resetSearchOptions;
    $('btn-un-opts-close').onclick = () => {
      optionsOpen = false;
      renderSearchOptions();
      $('btn-un-menu')?.focus();
    };

    for (const b of document.querySelectorAll('#un-opt-source button')) {
      b.onclick = () => {
        sourceFilter = b.dataset.unSrc;
        onScopeOptionChanged();
      };
    }
    $('btn-un-docs-all').onclick = () => {
      docScopeAll = true;
      syncScopeWithDocuments();
      onScopeOptionChanged();
    };
    $('btn-un-docs-none').onclick = () => {
      docScopeAll = false;
      selectedDocIds.clear();
      onScopeOptionChanged();
    };
    $('un-opt-keyword-only').onchange = (e) => {
      keywordOnly = e.target.checked;
      onScopeOptionChanged();
    };

    // Keyboard navigation inside both pop-menus.
    $('un-header-menu').addEventListener('keydown', (e) => handlePopMenuKeydown(e, $('un-header-menu'), closeHeaderMenu));
    $('un-row-menu').addEventListener('keydown', (e) => handlePopMenuKeydown(e, $('un-row-menu'), closeRowMenu));

    document.addEventListener('mousedown', (e) => {
      if (!$('un-header-menu').hidden && !e.target.closest('#un-header-menu') && !e.target.closest('#btn-un-menu')) {
        closeHeaderMenu();
      }
      if (!$('un-row-menu').hidden && !e.target.closest('#un-row-menu') && !e.target.closest('.un-row-menu-btn') && !e.target.closest('#btn-doc-viewer-menu')) {
        closeRowMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('un-header-menu').hidden) {
          e.preventDefault();
          closeHeaderMenu({ restoreFocus: true });
        } else if (!$('un-row-menu').hidden) {
          e.preventDefault();
          closeRowMenu({ restoreFocus: true });
        }
      }
    });
  }

  return {
    wire,
    render,
    ensureBothLoaded,
    onProblemChanged,
    onDocumentsChanged,
    onRunsChanged: renderAttentionDot,
    onSearchStatusChanged: () => { if (tabMode === 'search' || tabMode === 'related') render(); },
    restoreAfterWorkspaceClose,
    openRelatedForCurrentProblem,
    openDocManageMenu: (doc, triggerBtn) => openRowMenu({ key: `document:${doc.id}`, kind: 'document', id: doc.id, title: doc.title }, triggerBtn),
    rerunLastSearch,
    closeAllMenus,
    clearSearchAndRelated,
  };
}
