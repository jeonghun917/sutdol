import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DOC_MAX_BYTES,
  DOC_MAX_CHARS,
  DOC_TITLE_LIMIT,
  UNCLASSIFIED_STATES,
  createUuid,
  isProviderIsolatedForTagging,
  detectDocFormat,
  deriveTitleFromFilename,
  decodeUtf8Bytes,
  validateDocumentInput,
  formatBytes,
  sliceHighlights,
  computeSectionHighlight,
  formatRunOneLine,
  formatTaggingError,
  formatMatchType,
  buildRunPayload,
  buildSearchPayload,
  intersectProblemList,
  hasActiveTagFilter,
  countActiveListFilters,
} from '../public/tagging.js';
import {
  unifiedRowKey,
  normalizeSearchText,
  findLocalMatchRange,
  buildLocalExcerpt,
  buildUnifiedRows,
  findDuplicateTitles,
  noteExplicitlyLinksProblem,
  filterNotesForProblem,
  searchNotesLocal,
  mergeDocumentSearchResults,
  buildUnifiedSearchView,
  buildClassificationConsentText,
} from '../public/unified-notes.js';

test('detectDocFormat accepts .md/.markdown/.txt and rejects .pdf and unknown extensions', () => {
  assert.deepEqual(detectDocFormat('notes.md'), { ok: true, format: 'md' });
  assert.deepEqual(detectDocFormat('GUIDE.MARKDOWN'), { ok: true, format: 'md' });
  assert.deepEqual(detectDocFormat('chapter1.txt'), { ok: true, format: 'txt' });
  const pdf = detectDocFormat('textbook.pdf');
  assert.equal(pdf.ok, false);
  assert.equal(pdf.code, 'UNSUPPORTED_FORMAT');
  assert.match(pdf.error, /PDF/);
  assert.equal(detectDocFormat('image.png').ok, false);
  assert.equal(detectDocFormat('noext').ok, false);
});

test('deriveTitleFromFilename strips path and extension without leaking local path', () => {
  assert.equal(deriveTitleFromFilename('C:\\Users\\me\\Python 자료구조.md'), 'Python 자료구조');
  assert.equal(deriveTitleFromFilename('/tmp/secret/guide.txt'), 'guide');
  assert.ok(deriveTitleFromFilename(`${'가'.repeat(200)}.md`).length <= DOC_TITLE_LIMIT);
});

test('decodeUtf8Bytes rejects invalid UTF-8, NUL bytes, and >1 MiB without silent truncation', () => {
  const ok = decodeUtf8Bytes(new TextEncoder().encode('# 제목\n😀 한글'));
  assert.equal(ok.ok, true);
  assert.equal(ok.text, '# 제목\n😀 한글');

  const badUtf8 = decodeUtf8Bytes(new Uint8Array([0xff, 0xfe, 0xfd]));
  assert.equal(badUtf8.ok, false);
  assert.equal(badUtf8.code, 'UNSUPPORTED_ENCODING');

  const nul = decodeUtf8Bytes(new TextEncoder().encode('hello\0world'));
  assert.equal(nul.ok, false);
  assert.equal(nul.code, 'UNSUPPORTED_ENCODING');

  const tooBig = decodeUtf8Bytes(new Uint8Array(DOC_MAX_BYTES + 1));
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.code, 'DOCUMENT_TOO_LARGE');
});

test('validateDocumentInput checks 0 chars, 200,000 char boundary, 1 MiB, title limit, and encoding', () => {
  assert.equal(validateDocumentInput({ title: '테스트', format: 'md', text: '   \n\t ' }).code, 'EMPTY_CONTENT');
  assert.equal(validateDocumentInput({ title: '', format: 'md', text: 'abc' }).code, 'INVALID_INPUT');
  assert.equal(validateDocumentInput({ title: 'x'.repeat(121), format: 'md', text: 'abc' }).code, 'DOCUMENT_TOO_LARGE');
  assert.equal(validateDocumentInput({ title: '테스트', format: 'pdf', text: 'abc' }).code, 'UNSUPPORTED_FORMAT');
  assert.equal(validateDocumentInput({ title: '테스트', format: 'paste', text: 'a'.repeat(DOC_MAX_CHARS) }).ok, true);
  assert.equal(validateDocumentInput({ title: '테스트', format: 'paste', text: 'a'.repeat(DOC_MAX_CHARS + 1) }).code, 'DOCUMENT_TOO_LARGE');
  // CRLF normalization counts toward the 200,000 UTF-16 code unit limit accurately.
  const bomCrlf = validateDocumentInput({ title: '테스트', format: 'md', text: '\uFEFF# 제목\r\n본문' });
  assert.equal(bomCrlf.ok, true);
  assert.equal(bomCrlf.charCount, 7);
});

test('isProviderIsolatedForTagging blocks codex and allows agy/claude', () => {
  assert.equal(isProviderIsolatedForTagging('agy'), true);
  assert.equal(isProviderIsolatedForTagging('claude'), true);
  assert.equal(isProviderIsolatedForTagging('codex'), false);
  assert.equal(isProviderIsolatedForTagging(''), false);
});

test('sliceHighlights merges overlaps, clamps bounds, and preserves verbatim text for safe DOM rendering', () => {
  const text = '<script>alert(1)</script> 중복 제거는 집합입니다.';
  const segs = sliceHighlights(text, [{ start: 26, end: 31 }, { start: 29, end: 32 }]);
  assert.deepEqual(segs, [
    { text: '<script>alert(1)</script> ', highlight: false },
    { text: '중복 제거는', highlight: true },
    { text: ' 집합입니다.', highlight: false },
  ]);
  assert.equal(segs.map((s) => s.text).join(''), text);
});

test('computeSectionHighlight converts global offsets and rejects quote mismatches', () => {
  const section = {
    start: 10,
    end: 50,
    text: '# 중복 검사\n중복 제거는 이미 나온 값을 제외한다.',
  };
  const ok = computeSectionHighlight(section, 18, 23, '중복 제거');
  assert.deepEqual(ok, { ok: true, relStart: 8, relEnd: 13 });

  const mismatch = computeSectionHighlight(section, 18, 23, '다른 인용');
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'quote_mismatch');

  const outOfBounds = computeSectionHighlight(section, 0, 5, null);
  assert.equal(outOfBounds.ok, false);
  assert.equal(outOfBounds.reason, 'out_of_bounds');
});

test('formatRunOneLine separates chunk extraction and problem classification denominators', () => {
  assert.equal(
    formatRunOneLine({ status: 'running', phase: 'extract', chunks: { done: 3, total: 8 }, problems: { processed: 0, total: 90, linked: 0 } }),
    '개념 추출 3/8',
  );
  assert.equal(
    formatRunOneLine({ status: 'running', phase: 'classify', chunks: { done: 8, total: 8 }, problems: { processed: 32, total: 90, linked: 14 } }),
    '기존 문제 32/90 확인 · 14개 연결',
  );
  assert.equal(
    formatRunOneLine({
      status: 'done',
      scope: 'all',
      problems: { processed: 90, linked: 26, held: 5, noMatch: 59, failed: 0, skipped: 0 },
    }),
    '90개 검토 · 26개 연결 · 5개 보류 · 59개 해당 없음',
  );
  assert.match(
    formatRunOneLine({ status: 'paused', errorCode: 'PROVIDER_CHANGED', calls: { used: 1, limit: 100 } }),
    /AI 변경됨/,
  );
});

test('formatTaggingError branches by structured code/status and never mislabels network failures', () => {
  assert.match(formatTaggingError({ status: 0, network: true }), /연결할 수 없습니다/);
  assert.match(formatTaggingError({ status: 409, code: 'TOOLS_NOT_ISOLATED' }), /Codex/);
  assert.match(formatTaggingError({ status: 409, code: 'VERSION_CHANGED' }), /새 버전/);
  assert.match(formatTaggingError({ status: 409, code: 'REVISION_CONFLICT' }), /변경/);
  assert.match(formatTaggingError({ status: 403 }), /새로고침/);
  assert.equal(formatMatchType(['lexical', 'semantic']), '키워드 · 의미');
  assert.equal(formatMatchType(['lexical']), '키워드 일치');
  assert.equal(formatMatchType(['semantic']), '의미상 유사');
  assert.equal(formatBytes(135391358, { exact: true }), '129.1 MB (135,391,358바이트)');
  assert.equal(formatBytes(null), '미확인');
});

test('buildRunPayload, buildSearchPayload, and createUuid match API contract', () => {
  const uuid = createUuid();
  assert.match(uuid, /^[0-9a-f-]{36}$/i);

  const runReq = buildRunPayload({
    requestId: uuid,
    documents: [{ id: 'book01', revision: 1 }],
    scope: 'all',
    autoNew: true,
    provider: 'agy',
    model: '',
    maxCalls: 50,
  });
  assert.deepEqual(runReq, {
    requestId: uuid,
    documents: [{ id: 'book01', revision: 1 }],
    scope: 'all',
    autoNew: true,
    maxCalls: 50,
    provider: 'agy',
    model: '',
  });

  // Preserves explicit empty documentIds array (S04: never widens empty scope to all).
  const emptyScope = buildSearchPayload({ query: '집합', documentIds: [], mode: 'auto' });
  assert.deepEqual(emptyScope, { mode: 'auto', limit: 10, query: '집합', documentIds: [] });

  const related = buildSearchPayload({ problemId: 'prob01', documentIds: null, mode: 'keyword', limit: 5 });
  assert.deepEqual(related, { mode: 'keyword', limit: 5, problemId: 'prob01' });
  assert.equal('query' in related, false);
  assert.equal('documentIds' in related, false);
});

test('intersectProblemList combines language, kind, solve state, and server IDs with no duplicates', () => {
  const problems = [
    { id: 'p1', language: 'python', kind: 'implement', solved: true, attempts: 1 },
    { id: 'p2', language: 'rust', kind: 'fix', solved: false, attempts: 2 },
    { id: 'p3', language: 'python', kind: 'fix', solved: false, attempts: 0 },
    { id: 'p1', language: 'python', kind: 'implement', solved: true, attempts: 1 }, // duplicate guard
  ];
  assert.deepEqual(
    intersectProblemList(problems, { lang: 'python', kind: 'all', solve: 'all' }, new Set(['p1', 'p2'])).map((p) => p.id),
    ['p1'],
  );
  assert.deepEqual(
    intersectProblemList(problems, { lang: 'all', kind: 'fix', solve: 'untried' }, null).map((p) => p.id),
    ['p3'],
  );
  assert.deepEqual(
    intersectProblemList(problems, { lang: 'all', kind: 'all', solve: 'all' }, new Set()).map((p) => p.id),
    [],
  );
  assert.equal(hasActiveTagFilter({ conceptIds: [], states: UNCLASSIFIED_STATES, documentId: '' }), true);
  assert.equal(hasActiveTagFilter({ conceptIds: [], states: [], documentId: '' }), false);
  assert.equal(countActiveListFilters({ lang: 'python', kind: 'fix', solve: 'all', tagMode: 'unclassified', conceptIds: ['c1', 'c2'], documentId: '' }), 5);
});

test('buildUnifiedRows keeps same title and ID distinct across note and document and sorts deterministically', () => {
  const rows = buildUnifiedRows(
    [
      { id: 'same01', title: '공통 제목', updatedAt: '2026-12-30T01:00:00.000Z', revision: 2 },
      { id: 'note02', title: '예전 메모', createdAt: '2026-12-28T01:00:00.000Z', revision: 1 },
    ],
    [
      { id: 'same01', title: '공통 제목', updatedAt: '2026-12-30T01:00:00.000Z', revision: 1 },
      { id: 'doc002', title: '최신 강의록', updatedAt: '2026-12-30T02:00:00.000Z', revision: 1 },
    ],
  );
  assert.deepEqual(rows.map((r) => r.key), [
    unifiedRowKey('document', 'doc002'),
    unifiedRowKey('document', 'same01'),
    unifiedRowKey('note', 'same01'),
    unifiedRowKey('note', 'note02'),
  ]);
  const dups = findDuplicateTitles(rows);
  assert.equal(dups.has(normalizeSearchText('공통 제목')), true);
  assert.equal(dups.has(normalizeSearchText('최신 강의록')), false);
});

test('normalizeSearchText and findLocalMatchRange preserve code symbols and normalize whitespace/case', () => {
  assert.equal(normalizeSearchText('  HashMap::entry   != None  '), 'hashmap::entry != none');
  const text = 'Rust에서 HashMap::entry != None 패턴을 쓴다.';
  const r = findLocalMatchRange(text, 'hashmap::entry !=   none');
  assert.ok(r);
  assert.equal(text.slice(r.start, r.end), 'HashMap::entry != None');
  const ex = buildLocalExcerpt(text, r);
  assert.match(ex.text, /HashMap::entry != None/);
  assert.equal(ex.highlights.length, 1);
});

test('buildUnifiedSearchView merges same-document title+passages, isolates scopes, filters deleted docs, and puts exact titles first', () => {
  const notes = [
    {
      id: 'n1', title: '중복 제거', body: '메모 본문', updatedAt: '2026-12-30T01:00:00.000Z',
      origin: { problemId: 'p1', selection: { text: '이미 본 값을 기록한다' } },
    },
    {
      id: 'n2', title: '풀이 메모', body: '집합으로 해결', updatedAt: '2026-12-30T02:00:00.000Z',
      origin: { problemId: 'p1', selection: { text: '중복 제거 패턴' } },
    },
  ];
  const docs = [
    { id: 'd1', title: '중복 제거 강의록', updatedAt: '2026-12-30T03:00:00.000Z', revision: 1 },
    { id: 'd2', title: '정렬 요약', updatedAt: '2026-12-29T03:00:00.000Z', revision: 1 },
  ];
  const serverHits = [
    { documentId: 'd1', versionId: 'v1', sectionId: 's1', title: '중복 제거 강의록', headingPath: ['중복'], excerpt: '중복 제거 1', excerptStart: 0, excerptEnd: 7, highlights: [], matchedBy: ['lexical'] },
    { documentId: 'd1', versionId: 'v1', sectionId: 's2', title: '중복 제거 강의록', headingPath: ['심화'], excerpt: '중복 제거 2', excerptStart: 20, excerptEnd: 27, highlights: [], matchedBy: ['semantic'] },
    { documentId: 'deleted99', versionId: 'v9', sectionId: 's9', title: '삭제된 글', headingPath: ['삭제'], excerpt: '중복 제거', excerptStart: 0, excerptEnd: 5, highlights: [], matchedBy: ['lexical'] },
  ];

  const all = buildUnifiedSearchView({ notes, documents: docs, query: '중복 제거', serverHits, source: 'all', allowedDocIds: null });
  assert.deepEqual(all.exactTitle.map((x) => x.key), ['note:n1']);
  assert.deepEqual(all.noteMatches.map((x) => x.key), ['note:n2']);
  assert.equal(all.noteMatches[0].matchSource, 'quote');
  assert.deepEqual(all.docMatches.map((x) => x.key), ['document:d1']);
  assert.equal(all.docMatches[0].passages.length, 2, 'same doc title and two sections merged into one group');

  // Strict scope: only d2 allowed -> d1 must NOT appear in title OR passage hits!
  const scoped = mergeDocumentSearchResults({ documents: docs, query: '중복 제거', serverHits, allowedDocIds: ['d2'] });
  assert.equal(scoped.exactTitle.length, 0);
  assert.equal(scoped.matched.length, 0);

  // Empty allowedDocIds never widens to all!
  const emptyScope = mergeDocumentSearchResults({ documents: docs, query: '중복 제거', serverHits, allowedDocIds: [] });
  assert.equal(emptyScope.exactTitle.length, 0);
  assert.equal(emptyScope.matched.length, 0);

  // Notes-only search excludes documents completely
  const notesOnly = buildUnifiedSearchView({ notes, documents: docs, query: '중복 제거', serverHits, source: 'notes', allowedDocIds: null });
  assert.equal(notesOnly.docMatches.length, 0);
  assert.equal(notesOnly.exactTitle.length, 1);
  assert.equal(notesOnly.noteMatches.length, 1);
});

test('filterNotesForProblem matches explicit origin and wiki-link only, and consent copy matches v0.3 spec', () => {
  const notes = [
    { id: 'n1', title: '원본 인용', body: '', origin: { problemId: 'p1', selection: { text: 'a' } }, updatedAt: '2026-12-30T01:00:00.000Z' },
    { id: 'n2', title: '위키 링크', body: '참고 [[problem:p1|첫 방문자]]', origin: null, updatedAt: '2026-12-30T02:00:00.000Z' },
    { id: 'n3', title: '무관한 메모', body: 'p1 텍스트만 있음', origin: null, updatedAt: '2026-12-30T03:00:00.000Z' },
  ];
  assert.equal(noteExplicitlyLinksProblem(notes[0], 'p1'), true);
  assert.equal(noteExplicitlyLinksProblem(notes[1], 'p1'), true);
  assert.equal(noteExplicitlyLinksProblem(notes[2], 'p1'), false);
  assert.deepEqual(filterNotesForProblem(notes, 'p1').map((r) => r.id), ['n2', 'n1']);

  const baseConsent = buildClassificationConsentText('Antigravity', { autoNew: false });
  assert.equal(
    baseConsent,
    '선택한 글 본문과 문제 제목·설명·기존 개념을 Antigravity에 보냅니다. AI 사용량이 차감될 수 있습니다. 풀이 코드와 질문 기록은 보내지 않습니다.',
  );
  assert.ok(!baseConsent.includes('크레딧'));
  const futureConsent = buildClassificationConsentText('Antigravity', { autoNew: true });
  assert.match(futureConsent, /앞으로 만드는 문제에도 적용하면 이후 새 문제와 프로젝트 새 단계도 Antigravity에 전송됩니다/);
});
