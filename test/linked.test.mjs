import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeMonacoRange,
  validateSelection,
  findAutocompleteTrigger,
  searchLinkTargets,
  resolvePlainWikiLinks,
  renderNoteMarkdown,
  formatNoteMarkdownExport,
  sanitizeExportFilename,
  deriveDefaults,
  buildProblemRequest,
  checkLengthLimits,
  buildGraphView,
  computeGraphLayout,
} from '../public/linked.js';

const here = dirname(fileURLToPath(import.meta.url));
const examples = JSON.parse(await readFile(join(here, 'fixtures', 'linked-examples.json'), 'utf8'));

test('normalizeMonacoRange validates positive 1-based ranges and normalizes backwards selections', () => {
  assert.deepEqual(
    normalizeMonacoRange({ startLineNumber: 4, startColumn: 10, endLineNumber: 2, endColumn: 3 }),
    { startLineNumber: 2, startColumn: 3, endLineNumber: 4, endColumn: 10 },
  );
  assert.equal(normalizeMonacoRange({ startLineNumber: 2, startColumn: 5, endLineNumber: 2, endColumn: 5 }), null);
  assert.equal(normalizeMonacoRange({ startLineNumber: 0, startColumn: 1, endLineNumber: 2, endColumn: 3 }), null);
});

test('validateSelection preserves exact limit and never silently truncates', () => {
  assert.equal(validateSelection({ source: 'review', text: 'a'.repeat(2000) }).ok, true);
  const over = validateSelection({ source: 'review', text: 'a'.repeat(2001) });
  assert.equal(over.ok, false);
  assert.equal(over.error, '선택한 부분이 2,000자를 넘어요. 범위를 줄여 주세요.');
  assert.equal(validateSelection({ source: 'review', text: '   \n\t  ' }).ok, false);
  assert.equal(validateSelection({ source: 'note', text: 'not an ask source' }).ok, false);
});

test('findAutocompleteTrigger triggers on [[ outside code blocks and inline code', () => {
  assert.deepEqual(findAutocompleteTrigger('참고 [[빈도', 7), { start: 3, end: 7, query: '빈도' });
  assert.equal(findAutocompleteTrigger('`[[빈도`', 6), null);
  assert.equal(findAutocompleteTrigger('```\n[[빈도', 8), null);
  assert.equal(findAutocompleteTrigger('[[problem:prob01|빈도]]', 21), null);
});

test('searchLinkTargets excludes self and distinguishes duplicate titles by type and date', () => {
  const problems = [{ id: 'prob01', title: '중복 제거', createdAt: '2026-12-28T01:00:00.000Z', language: 'python' }];
  const notes = [
    { id: 'note01', title: '중복 제거', updatedAt: '2026-12-29T08:00:00.000Z' },
    { id: 'note02', title: '중복 제거', updatedAt: '2026-12-27T08:00:00.000Z' },
  ];
  const out = searchLinkTargets('중복', problems, notes, 'note:note02');
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((x) => x.key), ['note:note01', 'problem:prob01']);
});

test('resolvePlainWikiLinks auto-converts unique matches, reports ambiguous matches, and skips code', () => {
  const problems = [
    { id: 'prob01', title: '중복 제거', createdAt: '2026-12-28T01:00:00.000Z' },
    { id: 'prob02', title: '빈도 세기', createdAt: '2026-12-28T02:00:00.000Z' },
  ];
  const notes = [
    { id: 'note01', title: '중복 제거', updatedAt: '2026-12-29T08:00:00.000Z' },
  ];
  const body = '단일 [[빈도 세기]], 모호 [[중복 제거]], 없음 [[없는 제목]], 코드 `[[빈도 세기]]`\n```\n[[빈도 세기]]\n```';
  const first = resolvePlainWikiLinks(body, problems, notes);
  assert.match(first.body, /\[\[problem:prob02\|빈도 세기\]\]/);
  assert.match(first.body, /`\[\[빈도 세기\]\]`/);
  assert.match(first.body, /```\n\[\[빈도 세기\]\]\n```/);
  assert.match(first.body, /\[\[없는 제목\]\]/);
  assert.equal(first.ambiguous.length, 1);
  assert.equal(first.ambiguous[0].matches.length, 2);

  const chosen = resolvePlainWikiLinks(body, problems, notes, { choices: { 0: 'note:note01' } });
  assert.equal(chosen.ambiguous.length, 0);
  assert.match(chosen.body, /\[\[note:note01\|중복 제거\]\]/);

  const keptPlain = resolvePlainWikiLinks(body, problems, notes, { choices: { 0: 'plain' } });
  assert.equal(keptPlain.ambiguous.length, 0);
  assert.match(keptPlain.body, /모호 \[\[중복 제거\]\]/);
});

test('renderNoteMarkdown renders live titles, marks missing targets, skips code, and escapes raw HTML', () => {
  const html = renderNoteMarkdown(
    '링크 [[problem:prob01|옛 제목]] 과 [[note:note99|지워진 메모]] 그리고 `[[problem:prob01|코드]]` <script>alert(1)</script>',
    { problems: [{ id: 'prob01', title: '최신 제목' }], notes: [] },
  );
  assert.match(html, /data-ref-type="problem" data-ref-id="prob01"/);
  assert.match(html, /최신 제목/);
  assert.ok(!html.includes('옛 제목'));
  assert.match(html, /wiki-link missing[\s\S]*지워진 메모[\s\S]*삭제됨/);
  assert.match(html, /<code>\[\[problem:prob01\|코드\]\]<\/code>/);
  assert.ok(!/<script>/.test(html));
});

test('formatNoteMarkdownExport and sanitizeExportFilename follow UTF-8 export contract', () => {
  const mdOut = formatNoteMarkdownExport({
    title: '집합 조회',
    body: '본문 첫 줄\n본문 둘째 줄',
    origin: {
      problemId: 'prob01',
      title: '중복 제거',
      missing: false,
      selection: { source: 'review', text: '첫째 줄\n  둘째 줄', stage: 1 },
    },
  }, { liveOriginTitle: '중복 제거 (최신)' });
  assert.equal(
    mdOut,
    '# 집합 조회\n\n출처: 중복 제거 (최신) · AI 리뷰 · 2단계\n\n> 첫째 줄\n>   둘째 줄\n\n본문 첫 줄\n본문 둘째 줄\n',
  );
  assert.equal(sanitizeExportFilename('집합: <조회> / 테스트?.'), '집합_ _조회_ _ 테스트_.md');
  assert.equal(sanitizeExportFilename('CON'), 'CON_note.md');
  assert.equal(sanitizeExportFilename('   '), 'note.md');
});

test('buildProblemRequest matches examples.json contract payloads exactly', () => {
  const direct = buildProblemRequest({
    provider: 'agy', model: '', language: 'python', kind: 'implement', difficulty: 'easy', size: 'short',
    topic: '', note: '',
    derivation: {
      sources: [{ type: 'problem', id: 'prob01' }],
      selection: { source: 'review', text: '이미 본 값은 집합에 기록해 보세요.' },
    },
  });
  assert.deepEqual(direct, examples.directRequest);

  const custom = buildProblemRequest({
    provider: 'agy', model: '', language: 'python', kind: 'implement', difficulty: 'easy', size: 'short',
    topic: '', note: '빈 입력을 포함하고 순서를 유지하게 해 줘.',
    derivation: {
      sources: [{ type: 'problem', id: 'prob01' }],
      selection: { source: 'review', text: '이미 본 값은 집합에 기록해 보세요.' },
    },
  });
  assert.deepEqual(custom, examples.customRequest);

  const noteReq = buildProblemRequest({
    provider: 'agy', model: '', language: 'python', kind: 'implement', difficulty: 'easy', size: 'short',
    topic: '', note: '',
    derivation: { sources: [{ type: 'note', id: 'note01', revision: 1 }] },
  });
  assert.deepEqual(noteReq, examples.noteProblemRequest);

  const combineReq = buildProblemRequest({
    provider: 'agy', model: '', language: 'python', kind: 'implement', difficulty: 'easy', size: 'normal',
    topic: '', note: '첫 등장 순서대로 각 값과 횟수를 반환하게 해 줘.',
    derivation: { sources: [{ type: 'problem', id: 'prob01' }, { type: 'problem', id: 'prob02' }] },
  });
  assert.deepEqual(combineReq, examples.combineRequest);

  // Free creation omits derivation completely.
  const freeReq = buildProblemRequest({
    provider: 'agy', model: '', language: 'python', kind: 'implement', difficulty: 'easy', size: 'normal',
    topic: '리스트', note: '', derivation: null,
  });
  assert.equal('derivation' in freeReq, false);
});

test('deriveDefaults implements Section 2.4 rules', () => {
  assert.deepEqual(
    deriveDefaults({ mode: 'combine', firstProblem: { language: 'rust', difficulty: 'medium', kind: 'fix', size: 'short' } }),
    { language: 'rust', kind: 'implement', difficulty: 'medium', size: 'normal' },
  );
  assert.deepEqual(
    deriveDefaults({ mode: 'note', originProblem: null, currentDraft: { language: 'python', kind: 'fix', difficulty: 'hard', size: 'short' } }),
    { language: 'python', kind: 'fix', difficulty: 'hard', size: 'short' },
  );
  assert.deepEqual(
    deriveDefaults({ mode: 'note', originProblem: { language: 'rust', kind: 'pure', difficulty: 'easy', size: 'short' } }),
    { language: 'rust', kind: 'pure', difficulty: 'easy', size: 'short' },
  );
});

test('checkLengthLimits reports limit and actual count without truncating', () => {
  const err = checkLengthLimits([{ field: 'note', label: '요청 사항', value: 'x'.repeat(1005), limit: 1000 }]);
  assert.ok(err);
  assert.equal(err.limit, 1000);
  assert.equal(err.actual, 1005);
  assert.match(err.message, /1,000자.*1,005자/);
});

test('buildGraphView and computeGraphLayout aggregate multi-relations, survive cycles, and stay deterministic', () => {
  const raw = {
    nodes: [
      ...examples.graphResponse.nodes,
      { type: 'note', id: 'note02', title: '순환 노트' },
      { type: 'problem', id: 'prob99', title: '고립 문제' },
    ],
    edges: [
      ...examples.graphResponse.edges,
      // Multi-relation on same (note01 -> prob01)
      { from: { type: 'note', id: 'note01' }, to: { type: 'problem', id: 'prob01' }, relation: 'link' },
      // Cycle: note01 <-> note02
      { from: { type: 'note', id: 'note01' }, to: { type: 'note', id: 'note02' }, relation: 'link' },
      { from: { type: 'note', id: 'note02' }, to: { type: 'note', id: 'note01' }, relation: 'link' },
      // Self-loop & deleted target (must be excluded)
      { from: { type: 'note', id: 'note01' }, to: { type: 'note', id: 'note01' }, relation: 'link' },
      { from: { type: 'note', id: 'note01' }, to: { type: 'problem', id: 'deleted01' }, relation: 'link' },
    ],
  };

  const full = buildGraphView(raw, { scope: 'all' });
  const multi = full.edges.find((e) => e.fromKey === 'note:note01' && e.toKey === 'problem:prob01');
  assert.deepEqual(multi.relations, ['quote', 'link']);
  assert.equal(multi.label, '인용 · 링크');
  assert.ok(!full.edges.some((e) => e.fromKey === e.toKey));
  assert.ok(!full.edges.some((e) => e.toKey === 'problem:deleted01'));

  const hop1 = buildGraphView(raw, { focusKey: 'problem:prob01', scope: 'neighbors' });
  assert.equal(hop1.nodes.some((n) => n.key === 'problem:prob99'), false);
  assert.equal(hop1.nodes.some((n) => n.key === 'note:note01'), true);
  assert.equal(hop1.nodes.some((n) => n.key === 'problem:prob03'), true);

  // Filtering does not mutate raw input.
  const onlyNotes = buildGraphView(raw, { scope: 'all', typeFilter: 'note' });
  assert.ok(onlyNotes.nodes.every((n) => n.type === 'note'));
  assert.equal(raw.nodes.length, 6);

  // Deterministic coordinates.
  const layoutA = computeGraphLayout(full.nodes, full.edges, 'problem:prob01');
  const layoutB = computeGraphLayout(full.nodes, full.edges, 'problem:prob01');
  assert.deepEqual([...layoutA.entries()], [...layoutB.entries()]);
});
