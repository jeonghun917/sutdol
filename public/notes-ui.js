// Notes UI: quick selection memo modal, sidebar notes list, full Markdown note workspace,
// `[[` wiki-link autocomplete & pre-save disambiguation, 409 conflict resolution, and .md export.
import {
  NOTE_TITLE_LIMIT,
  NOTE_BODY_LIMIT,
  SOURCE_LABELS,
  RELATION_LABELS,
  sanitizeLinkLabel,
  findAutocompleteTrigger,
  searchLinkTargets,
  resolvePlainWikiLinks,
  renderNoteMarkdown,
  formatNoteMarkdownExport,
  sanitizeExportFilename,
  checkLengthLimits,
  formatDateShort,
  refKey,
} from './linked.js';

export function createNotesUI(ctx) {
  const {
    $, el, S, api, toast, guard, openProblem, applyOriginJump, openDeriveFromNote,
    setCenterView, invalidateGraph, ensureGraph, onNotesChanged, onWorkspaceClosed,
  } = ctx;

  // In-memory state owned by the notes controller.
  let loaded = false;
  let loading = false;
  let loadError = '';
  let loadSeq = 0;
  let activeNoteId = null; // string note id, or '__new__' for a brand-new standalone note
  let mode = 'edit'; // 'edit' | 'preview'
  let conflictState = null; // { message } when 409 occurs on activeNoteId
  let pendingDisambig = null; // { target: 'memo' | 'note', items, choices }
  let memoOrigin = null; // snapshotted selection when #dlg-memo is open
  let savingMemo = false;
  let savingNote = false;

  // Draft map preserves unsaved edits across view/note switches (key: noteId or '__new__').
  const drafts = new Map();

  // Shared `[[` autocomplete state.
  let ac = null; // { textarea, trigger, items, activeIndex, excludeKey }

  const liveProblemTitle = (id, fallback = '') => S.state?.problems?.find((p) => p.id === id)?.title || fallback;
  const sortNotesDesc = (list) => [...list].sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')) || String(a.id || '').localeCompare(String(b.id || '')));
  const findNote = (id) => S.notes.find((n) => n.id === id) || null;
  const notifySidebar = () => { onNotesChanged?.(); };

  async function copyText(text, okMsg = '내용을 복사했습니다.') {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg, 'info');
    } catch {
      // Fallback when clipboard permission is unavailable.
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      try { document.execCommand('copy'); toast(okMsg, 'info'); } catch { toast('복사에 실패했습니다. 직접 선택해 복사해 주세요.'); }
      ta.remove();
    }
  }

  function upsertNote(note) {
    const idx = S.notes.findIndex((n) => n.id === note.id);
    if (idx >= 0) S.notes[idx] = note;
    else S.notes.unshift(note);
    S.notes = sortNotesDesc(S.notes);
  }

  async function ensureLoaded({ force = false } = {}) {
    if (loaded && !force) return S.notes;
    if (loading && !force) return S.notes;
    const seq = ++loadSeq;
    loading = true;
    loadError = '';
    notifySidebar();
    try {
      const data = await api('GET', '/api/notes');
      if (seq !== loadSeq) return S.notes;
      S.notes = sortNotesDesc(Array.isArray(data?.notes) ? data.notes : []);
      loaded = true;
      loadError = '';
      notifySidebar();
      if (S.centerView === 'note' && activeNoteId && activeNoteId !== '__new__') renderWorkspace();
      return S.notes;
    } catch (e) {
      if (seq !== loadSeq) return S.notes;
      loadError = e.message || '메모를 불러오지 못했습니다.';
      notifySidebar();
      throw e;
    } finally {
      if (seq === loadSeq) {
        loading = false;
        notifySidebar();
      }
    }
  }

  function renderSidebar() {
    notifySidebar();
  }

  // ---------- wiki-link autocomplete ----------
  function closeSuggest() {
    ac = null;
    const box = $('wiki-suggest');
    box.hidden = true;
    box.replaceChildren();
  }

  function positionSuggest(textarea) {
    const box = $('wiki-suggest');
    // Place inside the active modal dialog so it stays above dialog top-layer backdrop.
    const dlg = textarea.closest('dialog');
    const host = dlg || document.body;
    if (box.parentElement !== host) host.append(box);
    const r = textarea.getBoundingClientRect();
    box.hidden = false;
    const br = box.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, innerWidth - br.width - 8));
    const below = r.bottom + 4;
    const top = below + br.height <= innerHeight - 8 ? below : Math.max(8, r.top - br.height - 4);
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  }

  function applySuggestItem(item) {
    if (!ac) return;
    const { textarea, trigger } = ac;
    const token = `[[${item.type}:${item.id}|${sanitizeLinkLabel(item.title)}]]`;
    const val = textarea.value;
    textarea.value = val.slice(0, trigger.start) + token + val.slice(trigger.end);
    const caret = trigger.start + token.length;
    textarea.setSelectionRange(caret, caret);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    closeSuggest();
    textarea.focus();
  }

  function renderSuggest() {
    if (!ac) { closeSuggest(); return; }
    const box = $('wiki-suggest');
    if (!ac.items.length) {
      box.replaceChildren(el('div', { class: 'muted pad' }, '일치하는 문제나 노트가 없습니다.'));
      positionSuggest(ac.textarea);
      return;
    }
    box.replaceChildren(...ac.items.slice(0, 12).map((it, idx) => el('button', {
      type: 'button',
      role: 'option',
      class: idx === ac.activeIndex ? 'active' : '',
      'aria-selected': String(idx === ac.activeIndex),
      onmousedown: (e) => { e.preventDefault(); applySuggestItem(it); },
    },
    el('span', { class: `type-pill ${it.type}` }, it.type === 'problem' ? '문제' : '노트'),
    el('span', { class: 'ws-title' }, it.title),
    el('span', { class: 'ws-date' }, formatDateShort(it.date)))));
    positionSuggest(ac.textarea);
  }

  function updateSuggest(textarea, excludeKey = null) {
    const trigger = findAutocompleteTrigger(textarea.value, textarea.selectionStart);
    if (!trigger) { closeSuggest(); return; }
    if (!loaded && !loading) {
      ensureLoaded().then(() => {
        if (document.activeElement === textarea) updateSuggest(textarea, excludeKey);
      }).catch(() => {});
    }
    const items = searchLinkTargets(trigger.query, S.state?.problems || [], S.notes, excludeKey);
    ac = { textarea, trigger, items, activeIndex: 0, excludeKey };
    renderSuggest();
  }

  function handleSuggestKeydown(e, textarea) {
    if (!ac || ac.textarea !== textarea) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSuggest();
      return true;
    }
    if (!ac.items.length) return false;
    const max = Math.min(ac.items.length, 12);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      ac.activeIndex = (ac.activeIndex + 1) % max;
      renderSuggest();
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      ac.activeIndex = (ac.activeIndex - 1 + max) % max;
      renderSuggest();
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      applySuggestItem(ac.items[ac.activeIndex]);
      return true;
    }
    return false;
  }

  // ---------- ambiguous plain [[title]] disambiguation ----------
  function renderDisambig(container, target) {
    if (!pendingDisambig || pendingDisambig.target !== target || !pendingDisambig.items.length) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }
    container.hidden = false;
    const kids = [
      el('p', {}, '같은 제목의 문서가 여러 개 있습니다. 연결할 대상을 고르거나 일반 텍스트로 남겨 두고 다시 저장하세요.'),
      ...pendingDisambig.items.map((item) => {
        const groupName = `disambig-${target}-${item.index}`;
        const chosen = pendingDisambig.choices[item.index] || 'plain';
        return el('div', { class: 'disambig-item' },
          el('strong', {}, item.raw),
          ...item.matches.map((m) => el('label', {},
            el('input', {
              type: 'radio', name: groupName, value: m.key, checked: chosen === m.key,
              onchange: () => { pendingDisambig.choices[item.index] = m.key; },
            }),
            el('span', { class: `type-pill ${m.type}` }, m.type === 'problem' ? '문제' : '노트'),
            el('span', {}, m.title),
            el('span', { class: 'muted' }, formatDateShort(m.date)))),
          el('label', {},
            el('input', {
              type: 'radio', name: groupName, value: 'plain', checked: chosen === 'plain',
              onchange: () => { pendingDisambig.choices[item.index] = 'plain'; },
            }),
            el('span', { class: 'muted' }, '링크 없이 일반 텍스트로 남기기')));
      }),
    ];
    container.replaceChildren(...kids);
  }

  function clearDisambig(target) {
    if (pendingDisambig?.target === target) pendingDisambig = null;
    const box = target === 'memo' ? $('memo-disambig') : $('note-disambig');
    box.hidden = true;
    box.replaceChildren();
  }

  // ---------- error helpers ----------
  function showScopedError(errEl, actionsEl, err, getCopyPayload) {
    errEl.textContent = err.message || String(err);
    errEl.hidden = false;
    actionsEl.replaceChildren();
    actionsEl.hidden = true;
    if (err.status === 403) {
      actionsEl.hidden = false;
      actionsEl.replaceChildren(
        el('button', { type: 'button', class: 'btn small', onclick: () => copyText(getCopyPayload(), '입력한 내용을 복사했습니다.') }, '입력 내용 복사'),
        el('button', { type: 'button', class: 'btn small primary', onclick: () => location.reload() }, '페이지 새로고침'));
    }
  }

  // ---------- quick selection memo modal (#dlg-memo) ----------
  function openMemoModal(selection) {
    memoOrigin = selection;
    clearDisambig('memo');
    closeSuggest();
    $('memo-error').hidden = true;
    $('memo-error-actions').hidden = true;
    $('memo-error-actions').replaceChildren();
    const srcLabel = SOURCE_LABELS[selection.source] || selection.source;
    const stagePart = selection.stage != null ? ` · ${selection.stage + 1}단계` : '';
    $('memo-origin-label').textContent = `출처: ${selection.problemTitle || liveProblemTitle(selection.problemId, '원본 문제')} · ${srcLabel}${stagePart}`;
    $('memo-quote').textContent = selection.text;
    $('memo-title').value = '';
    $('memo-body').value = '';
    $('dlg-memo').showModal();
    $('memo-body').focus();
  }

  async function submitMemo(e) {
    if (e) e.preventDefault();
    if (savingMemo || !memoOrigin) return;
    closeSuggest();
    $('memo-error').hidden = true;
    $('memo-error-actions').hidden = true;
    $('memo-error-actions').replaceChildren();

    const rawTitle = $('memo-title').value.trim();
    const rawBody = $('memo-body').value;

    const lengthErr = checkLengthLimits([
      { field: 'title', label: '제목', value: rawTitle, limit: NOTE_TITLE_LIMIT },
      { field: 'body', label: '본문', value: rawBody, limit: NOTE_BODY_LIMIT },
    ]);
    if (lengthErr) {
      $('memo-error').textContent = lengthErr.message;
      $('memo-error').hidden = false;
      $(lengthErr.field === 'title' ? 'memo-title' : 'memo-body').focus();
      return;
    }

    // Ensure notes are loaded when body contains [[ so plain links can be resolved accurately.
    if (rawBody.includes('[[') && !loaded) {
      await ensureLoaded().catch(() => {});
    }

    const choices = pendingDisambig?.target === 'memo' ? pendingDisambig.choices : {};
    const resolved = resolvePlainWikiLinks(rawBody, S.state?.problems || [], S.notes, { choices });
    if (resolved.ambiguous.length) {
      pendingDisambig = {
        target: 'memo',
        items: resolved.ambiguous,
        choices: Object.fromEntries(resolved.ambiguous.map((it) => [it.index, 'plain'])),
      };
      renderDisambig($('memo-disambig'), 'memo');
      return;
    }

    const bodyToSend = resolved.body;
    const selPayload = { source: memoOrigin.source, text: memoOrigin.text };
    if (memoOrigin.stage != null) selPayload.stage = memoOrigin.stage;
    if (memoOrigin.range) selPayload.range = memoOrigin.range;
    const payload = {
      ...(rawTitle ? { title: rawTitle } : {}),
      body: bodyToSend,
      origin: { problemId: memoOrigin.problemId, selection: selPayload },
    };

    savingMemo = true;
    $('memo-save').disabled = true;
    try {
      const created = await api('POST', '/api/notes', payload);
      upsertNote(created);
      clearDisambig('memo');
      $('dlg-memo').close();
      memoOrigin = null;
      renderSidebar();
      invalidateGraph();
      toast('메모를 저장했습니다.', {
        kind: 'info',
        actionLabel: '열기',
        onAction: guard(() => openNote(created.id)),
      });
    } catch (err) {
      showScopedError($('memo-error'), $('memo-error-actions'), err, () => [rawTitle, rawBody].filter(Boolean).join('\n\n'));
      if (err.status === 400) $('memo-body').focus();
      else if (err.status === 404) ctx.loadState().catch(() => {});
    } finally {
      savingMemo = false;
      $('memo-save').disabled = false;
    }
  }

  // ---------- note workspace (#note-workspace) ----------
  function captureCurrentDraft() {
    if (S.centerView !== 'note' || !activeNoteId) return;
    const title = $('note-title').value;
    const body = $('note-body').value;
    if (activeNoteId === '__new__') {
      if (title.trim() || body) drafts.set('__new__', { title, body, revision: 0 });
      else drafts.delete('__new__');
      return;
    }
    const base = findNote(activeNoteId);
    if (!base) return;
    if (title !== base.title || body !== base.body) {
      drafts.set(activeNoteId, { title, body, revision: base.revision });
    } else {
      drafts.delete(activeNoteId);
    }
  }

  function hasUnsavedChanges(id = activeNoteId) {
    if (!id) return false;
    if (id === '__new__') return !!($('note-title').value.trim() || $('note-body').value);
    const base = findNote(id);
    if (!base) return false;
    return $('note-title').value !== base.title || $('note-body').value !== base.body;
  }

  /** Guard leaving an open note with unsaved edits; Cancel keeps user on the editor with draft intact. */
  function confirmLeaveUnsavedNote() {
    if (S.centerView !== 'note' || !activeNoteId || !hasUnsavedChanges()) {
      captureCurrentDraft();
      return true;
    }
    const ok = confirm('저장하지 않은 노트 내용이 있습니다. 저장하지 않고 이동할까요?\n(확인을 누르면 임시 초안을 남기고 이동하며, 취소를 누르면 현재 편집 화면에 머뭅니다.)');
    if (!ok) return false;
    captureCurrentDraft();
    return true;
  }

  async function openNote(id, { reload = false } = {}) {
    if (S.centerView === 'note' && activeNoteId !== id && !confirmLeaveUnsavedNote()) return false;
    captureCurrentDraft();
    closeSuggest();
    clearDisambig('note');
    conflictState = null;

    if (!loaded) await ensureLoaded().catch(() => {});
    let note = findNote(id);
    if (!note || reload) {
      note = await api('GET', `/api/notes/${id}`);
      upsertNote(note);
    }
    activeNoteId = note.id;
    mode = 'edit';
    setCenterView('note');
    loadDraftIntoInputs(note);
    renderWorkspace();
    notifySidebar();
    ensureGraph().then(() => { if (S.centerView === 'note' && activeNoteId === note.id) renderBacklinks(note); }).catch(() => {});
    return true;
  }

  function openNewStandaloneNote() {
    if (S.centerView === 'note' && activeNoteId !== '__new__' && !confirmLeaveUnsavedNote()) return false;
    captureCurrentDraft();
    closeSuggest();
    clearDisambig('note');
    conflictState = null;
    activeNoteId = '__new__';
    mode = 'edit';
    setCenterView('note');
    const draft = drafts.get('__new__');
    $('note-title').value = draft ? draft.title : '';
    $('note-body').value = draft ? draft.body : '';
    renderWorkspace();
    notifySidebar();
    $('note-body').focus();
    return true;
  }

  function loadDraftIntoInputs(note) {
    const draft = drafts.get(note.id);
    if (draft) {
      $('note-title').value = draft.title;
      $('note-body').value = draft.body;
    } else {
      $('note-title').value = note.title || '';
      $('note-body').value = note.body || '';
    }
  }

  function renderOriginCard(note) {
    const box = $('note-origin');
    if (!note?.origin) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;
    const orig = note.origin;
    const liveTitle = orig.missing ? orig.title : liveProblemTitle(orig.problemId, orig.title);
    const srcLabel = SOURCE_LABELS[orig.selection?.source] || orig.selection?.source || '';
    const stagePart = orig.selection?.stage != null ? ` · ${orig.selection.stage + 1}단계` : '';
    box.replaceChildren(
      el('div', { class: 'note-origin-head' },
        el('div', { class: 'row' },
          el('span', { class: 'type-pill problem' }, '원본'),
          el('strong', {}, liveTitle || '원본 문제'),
          srcLabel ? el('span', { class: 'muted' }, `· ${srcLabel}${stagePart}`) : null,
          orig.missing ? el('span', { class: 'type-pill missing' }, '삭제됨') : null),
        el('button', {
          type: 'button',
          class: 'btn small',
          disabled: !!orig.missing,
          onclick: guard(async () => {
            if (!confirmLeaveUnsavedNote()) return;
            await openProblem(orig.problemId);
            applyOriginJump(orig.selection, liveTitle);
          }),
        }, orig.missing ? '원본 삭제됨' : '원본으로 이동')),
      el('pre', { class: 'origin-quote' }, orig.selection?.text || ''));
  }

  function renderBacklinks(note) {
    const sec = $('note-backlinks');
    const list = $('note-backlink-list');
    if (!note || !note.id) {
      sec.hidden = true;
      list.replaceChildren();
      return;
    }
    sec.hidden = false;
    const graph = S.graph;
    if (!graph) {
      list.replaceChildren(el('p', { class: 'muted' }, '연결 정보를 불러오는 중…'));
      return;
    }
    const targetKey = `note:${note.id}`;
    const incomingMap = new Map();
    for (const e of graph.edges || []) {
      if (!e?.from || !e?.to) continue;
      if (refKey(e.to) !== targetKey) continue;
      const fromKey = refKey(e.from);
      if (fromKey === targetKey) continue;
      if (!incomingMap.has(fromKey)) incomingMap.set(fromKey, { ref: e.from, relations: [] });
      if (!incomingMap.get(fromKey).relations.includes(e.relation)) incomingMap.get(fromKey).relations.push(e.relation);
    }
    if (!incomingMap.size) {
      list.replaceChildren(el('p', { class: 'muted' }, '이 노트를 참조하는 문서가 아직 없습니다.'));
      return;
    }
    const nodeTitles = new Map((graph.nodes || []).map((n) => [refKey(n), n.title]));
    const rows = [...incomingMap.values()].map(({ ref, relations }) => {
      const k = refKey(ref);
      const title = ref.type === 'problem'
        ? liveProblemTitle(ref.id, nodeTitles.get(k) || ref.id)
        : (findNote(ref.id)?.title || nodeTitles.get(k) || ref.id);
      const relLabel = relations.map((r) => RELATION_LABELS[r] || r).join(' · ');
      return el('div', { class: 'backlink-row' },
        el('span', { class: `type-pill ${ref.type}` }, ref.type === 'problem' ? '문제' : '노트'),
        el('button', {
          type: 'button',
          class: 'derive-src-btn',
          onclick: guard(() => (ref.type === 'problem' ? openProblem(ref.id) : openNote(ref.id))),
        }, title),
        el('span', { class: 'graph-rel-tag' }, relLabel));
    });
    list.replaceChildren(...rows);
  }

  function renderPreview() {
    const html = renderNoteMarkdown($('note-body').value, {
      problems: S.state?.problems || [],
      notes: S.notes,
      graphNodes: S.graph?.nodes || [],
    });
    $('note-preview').innerHTML = html || '<p class="muted">본문이 비어 있습니다.</p>';
  }

  function renderWorkspace() {
    const isNew = activeNoteId === '__new__';
    const note = isNew ? null : findNote(activeNoteId);

    // Tab bar: show currently open problem (if any) so user can return cleanly.
    const probTab = $('note-tab-problem');
    if (S.problem) {
      probTab.hidden = false;
      probTab.textContent = S.problem.title;
    } else {
      probTab.hidden = true;
    }
    const dirtyMark = hasUnsavedChanges() ? '● ' : '';
    $('note-tab-current').textContent = isNew ? `${dirtyMark}새 노트` : `${dirtyMark}${note?.title || '노트'}`;

    // Conflict banner (409).
    const conflictBox = $('note-conflict');
    if (conflictState) {
      conflictBox.hidden = false;
      $('note-conflict-msg').textContent = conflictState.message;
    } else {
      conflictBox.hidden = true;
    }

    renderOriginCard(note);

    // Edit/Preview toggles.
    $('btn-note-mode-edit').setAttribute('aria-pressed', String(mode === 'edit'));
    $('btn-note-mode-preview').setAttribute('aria-pressed', String(mode === 'preview'));
    $('note-edit-pane').hidden = mode !== 'edit';
    $('note-preview-pane').hidden = mode !== 'preview';
    if (mode === 'preview') renderPreview();

    $('btn-note-derive').disabled = isNew || !note;
    $('btn-note-export').disabled = isNew || !note;
    $('btn-note-delete').disabled = isNew || !note;

    const bodyLen = $('note-body').value.length;
    const metaParts = [`${bodyLen.toLocaleString('ko-KR')}/${NOTE_BODY_LIMIT.toLocaleString('ko-KR')}자`];
    if (note) metaParts.push(`r${note.revision}`, `수정 ${formatDateShort(note.updatedAt)}`);
    $('note-meta-info').textContent = metaParts.join(' · ');

    renderDisambig($('note-disambig'), 'note');
    renderBacklinks(note);
  }

  async function saveActiveNote() {
    if (savingNote || !activeNoteId) return;
    closeSuggest();
    $('note-error').hidden = true;
    $('note-error-actions').hidden = true;
    $('note-error-actions').replaceChildren();

    const isNew = activeNoteId === '__new__';
    const base = isNew ? null : findNote(activeNoteId);
    const rawTitle = $('note-title').value.trim();
    const rawBody = $('note-body').value;

    const lengthErr = checkLengthLimits([
      { field: 'title', label: '제목', value: rawTitle, limit: NOTE_TITLE_LIMIT },
      { field: 'body', label: '본문', value: rawBody, limit: NOTE_BODY_LIMIT },
    ]);
    if (lengthErr) {
      $('note-error').textContent = lengthErr.message;
      $('note-error').hidden = false;
      $(lengthErr.field === 'title' ? 'note-title' : 'note-body').focus();
      return;
    }

    // Standalone notes require non-empty body.
    if ((isNew || !base?.origin) && !rawBody.trim()) {
      $('note-error').textContent = '독립 노트는 본문을 입력해야 합니다.';
      $('note-error').hidden = false;
      if (mode !== 'edit') { mode = 'edit'; renderWorkspace(); }
      $('note-body').focus();
      return;
    }

    if (rawBody.includes('[[') && !loaded) await ensureLoaded().catch(() => {});
    const excludeKey = isNew ? null : `note:${activeNoteId}`;
    const choices = pendingDisambig?.target === 'note' ? pendingDisambig.choices : {};
    const resolved = resolvePlainWikiLinks(rawBody, S.state?.problems || [], S.notes, { excludeKey, choices });
    if (resolved.ambiguous.length) {
      pendingDisambig = {
        target: 'note',
        items: resolved.ambiguous,
        choices: Object.fromEntries(resolved.ambiguous.map((it) => [it.index, 'plain'])),
      };
      renderWorkspace();
      return;
    }

    const bodyToSend = resolved.body;
    savingNote = true;
    $('btn-note-save').disabled = true;
    try {
      let saved;
      if (isNew) {
        saved = await api('POST', '/api/notes', { ...(rawTitle ? { title: rawTitle } : {}), body: bodyToSend });
        drafts.delete('__new__');
        activeNoteId = saved.id;
      } else {
        saved = await api('PUT', `/api/notes/${base.id}`, { title: rawTitle, body: bodyToSend, revision: base.revision });
        drafts.delete(base.id);
      }
      upsertNote(saved);
      conflictState = null;
      clearDisambig('note');
      $('note-title').value = saved.title;
      $('note-body').value = saved.body;
      renderWorkspace();
      renderSidebar();
      invalidateGraph();
      toast('노트를 저장했습니다.', 'info');
    } catch (err) {
      if (err.status === 409) {
        conflictState = { message: err.message || '다른 곳에서 수정한 노트입니다. 최신본을 확인해 주세요.' };
        renderWorkspace();
      } else if (err.status === 404) {
        showScopedError($('note-error'), $('note-error-actions'), err, () => [rawTitle, rawBody].filter(Boolean).join('\n\n'));
        await ensureLoaded({ force: true }).catch(() => {});
      } else {
        showScopedError($('note-error'), $('note-error-actions'), err, () => [rawTitle, rawBody].filter(Boolean).join('\n\n'));
        if (err.status === 400) $('note-body').focus();
      }
    } finally {
      savingNote = false;
      $('btn-note-save').disabled = false;
    }
  }

  async function reloadLatestOnConflict() {
    if (!activeNoteId || activeNoteId === '__new__') return;
    const latest = await api('GET', `/api/notes/${activeNoteId}`);
    upsertNote(latest);
    drafts.delete(activeNoteId);
    conflictState = null;
    $('note-error').hidden = true;
    $('note-title').value = latest.title || '';
    $('note-body').value = latest.body || '';
    renderWorkspace();
    renderSidebar();
    toast('최신 노트를 불러왔습니다.', 'info');
  }

  function exportNoteObj(note) {
    if (!note) return;
    const liveTitle = note.origin && !note.origin.missing ? liveProblemTitle(note.origin.problemId, note.origin.title) : note.origin?.title;
    const text = formatNoteMarkdownExport(note, { liveOriginTitle: liveTitle });
    const filename = sanitizeExportFilename(note.title);
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`${filename} 파일을 내보냈습니다.`, 'info');
  }

  function exportActiveNote() {
    const note = activeNoteId && activeNoteId !== '__new__' ? findNote(activeNoteId) : null;
    exportNoteObj(note);
  }

  function exportNoteById(id) {
    const note = findNote(id);
    if (note) exportNoteObj(note);
  }

  async function deriveNoteById(id) {
    const note = findNote(id);
    if (!note) return;
    if (S.centerView === 'note' && activeNoteId === id && hasUnsavedChanges()) {
      toast('저장되지 않은 변경이 있습니다. 먼저 노트를 저장한 뒤 출제해 주세요.');
      return;
    }
    await openDeriveFromNote(note);
  }

  async function deleteNoteById(id) {
    const note = findNote(id);
    if (!note) return;
    if (!confirm(`"${note.title}" 노트를 삭제할까요? 삭제해도 이 노트에서 만든 파생 문제와 원본 문제는 남습니다.`)) return;
    try {
      await api('DELETE', `/api/notes/${note.id}`, { revision: note.revision });
      S.notes = S.notes.filter((n) => n.id !== note.id);
      drafts.delete(note.id);
      if (activeNoteId === note.id) {
        activeNoteId = null;
        conflictState = null;
        if (S.centerView === 'note') setCenterView('problem');
      }
      notifySidebar();
      invalidateGraph();
      toast('노트를 삭제했습니다.', 'info');
    } catch (err) {
      if (S.centerView === 'note' && activeNoteId === note.id) {
        if (err.status === 409) {
          conflictState = { message: err.message || '다른 곳에서 수정한 노트입니다. 최신본을 확인해 주세요.' };
          renderWorkspace();
        } else {
          showScopedError($('note-error'), $('note-error-actions'), err, () => [$('note-title').value, $('note-body').value].filter(Boolean).join('\n\n'));
          if (err.status === 404) await ensureLoaded({ force: true }).catch(() => {});
        }
      } else {
        toast(err.message || '노트를 삭제하지 못했습니다.');
        if (err.status === 404 || err.status === 409) await ensureLoaded({ force: true }).catch(() => {});
      }
    }
  }

  async function deleteActiveNote() {
    if (!activeNoteId || activeNoteId === '__new__') return;
    await deleteNoteById(activeNoteId);
  }

  function closeNoteWorkspace() {
    if (!confirmLeaveUnsavedNote()) return;
    closeSuggest();
    setCenterView('problem');
    notifySidebar();
    onWorkspaceClosed?.('note');
  }

  function wire() {
    $('btn-note-close').onclick = closeNoteWorkspace;
    $('note-tab-problem').onclick = closeNoteWorkspace;
    $('btn-note-mode-edit').onclick = () => { mode = 'edit'; renderWorkspace(); $('note-body').focus(); };
    $('btn-note-mode-preview').onclick = () => { closeSuggest(); mode = 'preview'; renderWorkspace(); };
    $('btn-note-save').onclick = guard(saveActiveNote);
    $('btn-note-export').onclick = exportActiveNote;
    $('btn-note-delete').onclick = guard(deleteActiveNote);
    $('btn-note-reload').onclick = guard(reloadLatestOnConflict);
    $('btn-note-copy-draft').onclick = () => {
      const content = [$('note-title').value.trim(), $('note-body').value].filter(Boolean).join('\n\n');
      copyText(content, '내 내용을 복사했습니다.');
    };
    $('btn-note-derive').onclick = guard(async () => {
      const note = activeNoteId && activeNoteId !== '__new__' ? findNote(activeNoteId) : null;
      if (!note) return;
      if (hasUnsavedChanges()) {
        toast('저장되지 않은 변경이 있습니다. 먼저 노트를 저장한 뒤 출제해 주세요.');
        return;
      }
      await openDeriveFromNote(note);
    });

    const onNoteInput = () => {
      captureCurrentDraft();
      clearDisambig('note');
      const isNew = activeNoteId === '__new__';
      const note = isNew ? null : findNote(activeNoteId);
      const dirtyMark = hasUnsavedChanges() ? '● ' : '';
      $('note-tab-current').textContent = isNew ? `${dirtyMark}새 노트` : `${dirtyMark}${note?.title || '노트'}`;
      const bodyLen = $('note-body').value.length;
      const metaParts = [`${bodyLen.toLocaleString('ko-KR')}/${NOTE_BODY_LIMIT.toLocaleString('ko-KR')}자`];
      if (note) metaParts.push(`r${note.revision}`, `수정 ${formatDateShort(note.updatedAt)}`);
      $('note-meta-info').textContent = metaParts.join(' · ');
    };
    $('note-title').addEventListener('input', onNoteInput);
    $('note-body').addEventListener('input', () => {
      onNoteInput();
      updateSuggest($('note-body'), activeNoteId && activeNoteId !== '__new__' ? `note:${activeNoteId}` : null);
    });
    $('note-body').addEventListener('click', () => updateSuggest($('note-body'), activeNoteId && activeNoteId !== '__new__' ? `note:${activeNoteId}` : null));
    $('note-body').addEventListener('keydown', (e) => {
      if (handleSuggestKeydown(e, $('note-body'))) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); guard(saveActiveNote)(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); guard(saveActiveNote)(); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeNoteWorkspace(); }
    });
    $('note-title').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); guard(saveActiveNote)(); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeNoteWorkspace(); }
    });

    // Handle Escape / Ctrl+Enter at workspace level (including preview mode).
    $('note-workspace').addEventListener('keydown', (e) => {
      if (ac) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        guard(saveActiveNote)();
      } else if (e.key === 'Escape' && !e.target.closest('dialog')) {
        e.preventDefault();
        closeNoteWorkspace();
      }
    });

    // Clicks on rendered wiki-links inside preview.
    $('note-preview').addEventListener('click', guard(async (e) => {
      const btn = e.target.closest('button.wiki-link');
      if (!btn) return;
      const type = btn.dataset.refType;
      const id = btn.dataset.refId;
      if (!confirmLeaveUnsavedNote()) return;
      if (type === 'problem') await openProblem(id);
      else if (type === 'note') await openNote(id);
    }));

    // Quick memo modal wiring.
    $('form-memo').addEventListener('submit', submitMemo);
    $('memo-cancel').onclick = () => { closeSuggest(); $('dlg-memo').close(); memoOrigin = null; };
    $('dlg-memo').addEventListener('cancel', () => { closeSuggest(); memoOrigin = null; });
    $('memo-body').addEventListener('input', () => {
      clearDisambig('memo');
      updateSuggest($('memo-body'), null);
    });
    $('memo-body').addEventListener('click', () => updateSuggest($('memo-body'), null));
    $('memo-body').addEventListener('keydown', (e) => {
      if (handleSuggestKeydown(e, $('memo-body'))) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submitMemo(); }
    });
    $('memo-title').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submitMemo(); }
    });

    // Close autocomplete when clicking outside.
    document.addEventListener('mousedown', (e) => {
      if (!ac) return;
      if (e.target.closest('#wiki-suggest') || e.target === ac.textarea) return;
      closeSuggest();
    });
  }

  return {
    wire,
    ensureLoaded,
    renderSidebar,
    renderWorkspace,
    openNote,
    openNewStandaloneNote,
    openMemoModal,
    captureCurrentDraft,
    confirmLeaveUnsavedNote,
    hasUnsavedChanges,
    hasDraft: (id) => drafts.has(id),
    exportNoteById,
    deriveNoteById,
    deleteNoteById,
    getActiveNoteId: () => activeNoteId,
    getLoadState: () => ({ loaded, loading, error: loadError }),
    isLoaded: () => loaded,
    refreshBacklinks: () => {
      if (S.centerView === 'note' && activeNoteId && activeNoteId !== '__new__') {
        const note = findNote(activeNoteId);
        if (note) renderBacklinks(note);
        if (mode === 'preview') renderPreview();
      }
    },
    onProblemsChanged: () => {
      if (loaded) notifySidebar();
      if (S.centerView === 'note') renderWorkspace();
    },
  };
}
