// Pure DOM-free helpers for v0.3 unified notes list, local text matching,
// result grouping/merging, related-problem note filtering, and classification consent copy.

export const UNIFIED_SEARCH_DEBOUNCE_MS = 250;
export const RUN_MAX_DOCS = 5;

/** Build a stable unified sidebar row key that never collides across note vs document IDs. */
export const unifiedRowKey = (kind, id) => `${kind}:${id}`;

/** Normalize search query / text for local matching: NFKC, case-insensitive, whitespace collapsed, code symbols preserved. */
export function normalizeSearchText(raw) {
  return String(raw ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Normalize raw text while keeping a character index map back to the original UTF-16 string
 * so highlights can be sliced safely without losing exact code symbols or surrogate pairs.
 */
function buildNormalizedIndexMap(raw) {
  const src = String(raw ?? '');
  let norm = '';
  const map = []; // norm index -> original UTF-16 start index
  const endMap = []; // norm index -> original UTF-16 end index
  let inSpace = false;
  let started = false;
  for (let i = 0; i < src.length; ) {
    const cp = src.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const ch = src.slice(i, i + step);
    if (/\s/.test(ch)) {
      if (started && !inSpace) {
        norm += ' ';
        map.push(i);
        endMap.push(i + step);
        inSpace = true;
      } else if (inSpace && endMap.length) {
        endMap[endMap.length - 1] = i + step;
      }
      i += step;
      continue;
    }
    started = true;
    inSpace = false;
    const lowered = ch.normalize('NFKC').toLowerCase();
    for (let j = 0; j < lowered.length; j++) {
      norm += lowered[j];
      map.push(i);
      endMap.push(i + step);
    }
    i += step;
  }
  while (norm.endsWith(' ')) {
    norm = norm.slice(0, -1);
    map.pop();
    endMap.pop();
  }
  return { norm, map, endMap };
}

/** Find first case/whitespace-insensitive match of query in raw text, returning original UTF-16 [start, end) or null. */
export function findLocalMatchRange(raw, query) {
  const q = normalizeSearchText(query);
  if (!q) return null;
  const src = String(raw ?? '');
  if (!src) return null;
  const { norm, map, endMap } = buildNormalizedIndexMap(src);
  const idx = norm.indexOf(q);
  if (idx === -1) return null;
  const start = map[idx];
  const end = endMap[idx + q.length - 1];
  if (start == null || end == null || end <= start) return null;
  return { start, end };
}

/** Extract a concise excerpt around a local match range with excerpt-relative highlight offsets. */
export function buildLocalExcerpt(raw, range, maxLen = 140) {
  const src = String(raw ?? '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return { text: '', highlights: [] };
  if (!range) {
    const clean = src.replace(/\s+/g, ' ').trim();
    return { text: clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean, highlights: [] };
  }
  let start = Math.max(0, range.start - 40);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(src[start])) start--;
  let end = Math.min(src.length, Math.max(range.end + 60, start + maxLen));
  if (end < src.length && /[\uDC00-\uDFFF]/.test(src[end])) end--;
  const prefix = start > 0 ? '…' : '';
  const suffix = end < src.length ? '…' : '';
  const slice = src.slice(start, end);
  const hStart = prefix.length + Math.max(0, range.start - start);
  const hEnd = prefix.length + Math.min(slice.length, range.end - start);
  return {
    text: `${prefix}${slice}${suffix}`,
    highlights: hEnd > hStart ? [{ start: hStart, end: hEnd }] : [],
  };
}

/**
 * Build unified list rows `{ key, kind, id, title, updatedAt, revision }` from separate note and document caches.
 * Never merges a note and a document even when they share the exact same title and ID.
 * Sorted by `updatedAt || createdAt` descending, tie-broken deterministically by `key`.
 */
export function buildUnifiedRows(notes = [], documents = []) {
  const rows = [];
  for (const n of Array.isArray(notes) ? notes : []) {
    if (!n || !n.id) continue;
    rows.push({
      key: unifiedRowKey('note', n.id),
      kind: 'note',
      id: n.id,
      title: n.title || '제목 없음',
      updatedAt: n.updatedAt || n.createdAt || '',
      revision: n.revision ?? 1,
    });
  }
  for (const d of Array.isArray(documents) ? documents : []) {
    if (!d || !d.id) continue;
    rows.push({
      key: unifiedRowKey('document', d.id),
      kind: 'document',
      id: d.id,
      title: d.title || '제목 없음',
      updatedAt: d.updatedAt || d.createdAt || '',
      revision: d.revision ?? 1,
    });
  }
  rows.sort((a, b) => (
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    || a.key.localeCompare(b.key)
  ));
  return rows;
}

/** Return the set of normalized titles that appear more than once across the unified rows. */
export function findDuplicateTitles(rows = []) {
  const counts = new Map();
  for (const r of rows) {
    const k = normalizeSearchText(r.title);
    if (!k) continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const dups = new Set();
  for (const [k, n] of counts.entries()) {
    if (n > 1) dups.add(k);
  }
  return dups;
}

/** Check whether a note is explicitly linked to a given problem (origin quote or `[[problem:<id>|...]]` link). */
export function noteExplicitlyLinksProblem(note, problemId) {
  if (!note || !problemId) return false;
  if (note.origin?.problemId === problemId) return true;
  if (String(note.body || '').includes(`[[problem:${problemId}|`)) return true;
  return false;
}

/** Filter notes explicitly linked to a problem, ordered by updatedAt/createdAt desc then key. */
export function filterNotesForProblem(notes = [], problemId) {
  if (!problemId) return [];
  return buildUnifiedRows(
    (notes || []).filter((n) => noteExplicitlyLinksProblem(n, problemId)),
    [],
  );
}

/**
 * Search notes locally across title, body, and origin quote (case/whitespace-insensitive, code symbols preserved).
 * Returns `{ exactTitle: NoteHit[], matched: NoteHit[] }`.
 */
export function searchNotesLocal(notes = [], query) {
  const q = normalizeSearchText(query);
  if (!q) return { exactTitle: [], matched: [] };
  const rows = buildUnifiedRows(notes, []);
  const noteById = new Map((notes || []).map((n) => [n.id, n]));
  const exactTitle = [];
  const matched = [];

  for (const row of rows) {
    const note = noteById.get(row.id);
    if (!note) continue;
    const normTitle = normalizeSearchText(row.title);
    const isExactTitle = normTitle === q;
    const titleRange = findLocalMatchRange(row.title, q);
    const bodyRange = findLocalMatchRange(note.body || '', q);
    const quoteText = note.origin?.selection?.text || '';
    const quoteRange = findLocalMatchRange(quoteText, q);

    if (!isExactTitle && !titleRange && !bodyRange && !quoteRange) continue;

    let snippet = { text: '', highlights: [] };
    let matchSource = 'title';
    if (bodyRange) {
      snippet = buildLocalExcerpt(note.body || '', bodyRange);
      matchSource = 'body';
    } else if (quoteRange) {
      snippet = buildLocalExcerpt(quoteText, quoteRange);
      matchSource = 'quote';
    } else if (note.body || quoteText) {
      snippet = buildLocalExcerpt(note.body || quoteText, null);
    }

    const hit = {
      key: row.key,
      kind: 'note',
      id: row.id,
      title: row.title,
      updatedAt: row.updatedAt,
      revision: row.revision,
      exactTitle: isExactTitle,
      matchSource,
      snippet,
    };
    if (isExactTitle) exactTitle.push(hit);
    else matched.push(hit);
  }
  return { exactTitle, matched };
}

/**
 * Group and merge document title matches with server passage hits from `POST /api/tagging/search`.
 * - Applies allowed `documentIds` filter (null = all active docs, [] = none) to BOTH title and passage hits.
 * - Filters out any deleted documents absent from `documents`.
 * - Combines title match + passage hits for the same `documentId` into ONE document item.
 * - Preserves server passage ordering; never fabricates extra passages beyond what the server returned.
 * Returns `{ exactTitle: DocSearchGroup[], matched: DocSearchGroup[] }`.
 */
export function mergeDocumentSearchResults({
  documents = [],
  query = '',
  serverHits = [],
  allowedDocIds = null, // null => all active docs; string[] => strict allowlist (empty => 0 docs)
  includeTitleMatch = true,
} = {}) {
  const q = normalizeSearchText(query);
  const allowedSet = allowedDocIds === null ? null : new Set(allowedDocIds);
  const activeDocs = (documents || []).filter((d) => d && d.id && (allowedSet === null || allowedSet.has(d.id)));
  const activeById = new Map(activeDocs.map((d) => [d.id, d]));

  const groupOrder = [];
  const groups = new Map();

  const ensureGroup = (doc) => {
    let g = groups.get(doc.id);
    if (!g) {
      const normTitle = normalizeSearchText(doc.title);
      g = {
        key: unifiedRowKey('document', doc.id),
        kind: 'document',
        id: doc.id,
        title: doc.title || '제목 없음',
        updatedAt: doc.updatedAt || doc.createdAt || '',
        revision: doc.revision ?? 1,
        exactTitle: Boolean(includeTitleMatch && q && normTitle === q),
        titleMatched: false,
        passages: [],
      };
      groups.set(doc.id, g);
      groupOrder.push(g);
    }
    return g;
  };

  // First add server passage hits in exact server rank order, strictly filtering to live & allowed docs.
  for (const hit of Array.isArray(serverHits) ? serverHits : []) {
    if (!hit || !hit.documentId) continue;
    const doc = activeById.get(hit.documentId);
    if (!doc) continue;
    const g = ensureGroup(doc);
    g.passages.push(hit);
  }

  // Then merge local title matches within the exact same allowed scope.
  if (includeTitleMatch && q) {
    const sortedDocs = buildUnifiedRows([], activeDocs);
    for (const row of sortedDocs) {
      const doc = activeById.get(row.id);
      if (!doc) continue;
      const range = findLocalMatchRange(row.title, q);
      if (!range) continue;
      const g = ensureGroup(doc);
      g.titleMatched = true;
      if (normalizeSearchText(row.title) === q) g.exactTitle = true;
    }
  }

  const exactTitle = [];
  const matched = [];
  for (const g of groupOrder) {
    if (g.exactTitle) exactTitle.push(g);
    else matched.push(g);
  }
  return { exactTitle, matched };
}

/**
 * Assemble complete unified text-search view model without comparing scores across notes and documents:
 * 1. Exact title matches (notes + documents, kept separate by key).
 * 2. 내 메모 (remaining matched notes).
 * 3. 가져온 글 (remaining matched documents, merged per documentId).
 */
export function buildUnifiedSearchView({
  notes = [],
  documents = [],
  query = '',
  serverHits = [],
  source = 'all', // 'all' | 'notes' | 'docs'
  allowedDocIds = null,
} = {}) {
  const noteRes = source === 'docs' ? { exactTitle: [], matched: [] } : searchNotesLocal(notes, query);
  const docRes = source === 'notes'
    ? { exactTitle: [], matched: [] }
    : mergeDocumentSearchResults({ documents, query, serverHits, allowedDocIds, includeTitleMatch: true });

  const exactTitle = [...noteRes.exactTitle, ...docRes.exactTitle].sort((a, b) => (
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    || a.key.localeCompare(b.key)
  ));
  return {
    exactTitle,
    noteMatches: noteRes.matched,
    docMatches: docRes.matched,
    totalCount: exactTitle.length + noteRes.matched.length + docRes.matched.length,
  };
}

/**
 * Build the exact v0.3 classification transfer consent sentence (unified-notes.md §4).
 * Never mentions remaining credits; adds the future-problems disclosure only when `autoNew` is checked.
 */
export function buildClassificationConsentText(aiName, { autoNew = false } = {}) {
  const label = String(aiName || '').trim() || '선택한 AI';
  const base = `선택한 글 본문과 문제 제목·설명·기존 개념을 ${label}에 보냅니다. AI 사용량이 차감될 수 있습니다. 풀이 코드와 질문 기록은 보내지 않습니다.`;
  if (autoNew) {
    return `${base} 앞으로 만드는 문제에도 적용하면 이후 새 문제와 프로젝트 새 단계도 ${label}에 전송됩니다.`;
  }
  return base;
}
