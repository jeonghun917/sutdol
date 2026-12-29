// Pure helpers for linked notes, wiki-links, derivation payloads, Markdown export, and graph layout.
// Kept DOM-free so both the browser app and Node unit tests can import it directly.
import { md, esc } from './md.js';

export const SELECTION_LIMIT = 2000;
export const NOTE_TITLE_LIMIT = 100;
export const NOTE_BODY_LIMIT = 20000;
export const DERIVE_TOPIC_LIMIT = 200;
export const DERIVE_NOTE_LIMIT = 1000;
export const COMBINE_MIN = 2;
export const COMBINE_MAX = 5;

export const ID_RE = /^[a-z0-9]{6,40}$/;

export const SOURCE_LABELS = {
  solution: '내 코드',
  tests: '공개 테스트',
  reference: '정답 풀이',
  description: '문제 설명',
  report: 'AI의 완료 보고',
  before: '변경 전 코드',
  after: '변경 후 코드',
  correct: '올바른 구현',
  hint: '힌트',
  bug: '버그 해설',
  results: '결과 창',
  review: 'AI 리뷰',
  chat: 'AI 답변',
};

export const RELATION_LABELS = {
  quote: '인용',
  link: '링크',
  derived: '파생',
};

export const DERIVATION_MODE_LABELS = {
  selection: '선택에서 출제',
  problem: '문제에서 출제',
  note: '노트에서 출제',
  combine: '문제 합치기',
};

export const isValidSource = (source) => Object.hasOwn(SOURCE_LABELS, source);
export const refKey = (ref) => `${ref.type}:${ref.id}`;

/** Normalize a Monaco selection/range into positive 1-based integers with start strictly before end. */
export function normalizeMonacoRange(range) {
  if (!range || typeof range !== 'object') return null;
  let sl = Number(range.startLineNumber);
  let sc = Number(range.startColumn);
  let el = Number(range.endLineNumber);
  let ec = Number(range.endColumn);
  if (![sl, sc, el, ec].every((n) => Number.isInteger(n) && n >= 1)) return null;
  if (sl > el || (sl === el && sc > ec)) [sl, sc, el, ec] = [el, ec, sl, sc];
  if (sl === el && sc >= ec) return null;
  return { startLineNumber: sl, startColumn: sc, endLineNumber: el, endColumn: ec };
}

/** Validate a captured selection for memo or derivation (never silently truncates). */
export function validateSelection(sel) {
  if (!sel || typeof sel.text !== 'string' || !sel.text.trim()) {
    return { ok: false, error: '선택한 부분이 비어 있습니다.' };
  }
  if (!isValidSource(sel.source)) {
    return { ok: false, error: '선택한 출처를 읽지 못했습니다.' };
  }
  if (sel.text.length > SELECTION_LIMIT) {
    return { ok: false, error: '선택한 부분이 2,000자를 넘어요. 범위를 줄여 주세요.', limit: SELECTION_LIMIT, actual: sel.text.length };
  }
  return { ok: true };
}

/** Clean a label for [[type:id|label]]: non-empty, no newlines, pipes, or closing brackets. */
export function sanitizeLinkLabel(raw, fallback = '제목 없음') {
  const cleaned = String(raw ?? '').replace(/[\r\n|\]]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || fallback;
}

/**
 * Split Markdown text into spans labeled as `code: true` (fenced blocks and inline code) or `code: false`.
 * Keeps exact offsets so callers can rewrite non-code segments or inspect cursor context accurately.
 */
export function splitCodeSegments(text) {
  const src = String(text ?? '');
  const segments = [];
  let pos = 0;
  let fenceChar = '';
  let fenceLen = 0;

  while (pos < src.length) {
    const lineEnd = src.indexOf('\n', pos);
    const nextPos = lineEnd === -1 ? src.length : lineEnd + 1;
    const line = src.slice(pos, lineEnd === -1 ? src.length : lineEnd);
    const rawLine = src.slice(pos, nextPos);

    if (fenceChar) {
      segments.push({ start: pos, end: nextPos, text: rawLine, code: true });
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*\\r?$`);
      if (closeRe.test(line)) { fenceChar = ''; fenceLen = 0; }
      pos = nextPos;
      continue;
    }

    const openFence = /^\s*(```+|~~~+)\s*[\w+#-]*\s*\r?$/.exec(line);
    if (openFence) {
      fenceChar = openFence[1][0];
      fenceLen = openFence[1].length;
      segments.push({ start: pos, end: nextPos, text: rawLine, code: true });
      pos = nextPos;
      continue;
    }

    // Inline code spans on a normal line (supports multi-backtick spans).
    let i = 0;
    let plainStart = 0;
    while (i < rawLine.length) {
      if (rawLine[i] !== '`') { i++; continue; }
      let ticks = 1;
      while (i + ticks < rawLine.length && rawLine[i + ticks] === '`') ticks++;
      const closer = '`'.repeat(ticks);
      const endTick = rawLine.indexOf(closer, i + ticks);
      if (endTick === -1) {
        i += ticks;
        continue;
      }
      if (i > plainStart) {
        segments.push({ start: pos + plainStart, end: pos + i, text: rawLine.slice(plainStart, i), code: false });
      }
      const codeEnd = endTick + ticks;
      segments.push({ start: pos + i, end: pos + codeEnd, text: rawLine.slice(i, codeEnd), code: true });
      i = codeEnd;
      plainStart = codeEnd;
    }
    if (plainStart < rawLine.length) {
      segments.push({ start: pos + plainStart, end: nextPos, text: rawLine.slice(plainStart), code: false });
    }
    pos = nextPos;
  }
  return segments;
}

const TYPED_LINK_RE = /\[\[(problem|note):([a-z0-9]{6,40})\|([^\r\n|\]]+)\]\]/g;
const ANY_WIKI_RE = /\[\[([^\r\n\]]+)\]\]/g;
const TYPED_INNER_RE = /^(problem|note):([a-z0-9]{6,40})\|([^\r\n|\]]+)$/;

/** Check whether the cursor is at an unclosed `[[query` outside code spans/fences. */
export function findAutocompleteTrigger(text, cursorPos) {
  const src = String(text ?? '');
  const caret = Math.max(0, Math.min(Number(cursorPos) || 0, src.length));
  const segs = splitCodeSegments(src.slice(0, caret));
  const last = segs.at(-1);
  if (!last || last.code) return null;
  const lineStart = src.lastIndexOf('\n', caret - 1) + 1;
  const chunkStart = Math.max(lineStart, last.start);
  const before = src.slice(chunkStart, caret);
  const openIdx = before.lastIndexOf('[[');
  if (openIdx === -1) return null;
  const query = before.slice(openIdx + 2);
  if (query.includes(']') || query.includes('\n') || query.includes('|')) return null;
  return { start: chunkStart + openIdx, end: caret, query };
}

/** Search problems and notes by title for `[[` autocomplete. Excludes self if `excludeKey` is given. */
export function searchLinkTargets(query, problems = [], notes = [], excludeKey = null) {
  const q = String(query ?? '').trim().toLowerCase();
  const items = [
    ...problems.map((p) => ({
      type: 'problem',
      id: p.id,
      key: `problem:${p.id}`,
      title: p.title || '',
      date: p.createdAt || '',
      meta: p.language === 'rust' ? 'Rust' : 'Python',
    })),
    ...notes.map((n) => ({
      type: 'note',
      id: n.id,
      key: `note:${n.id}`,
      title: n.title || '',
      date: n.updatedAt || n.createdAt || '',
      meta: '노트',
    })),
  ].filter((it) => it.key !== excludeKey && (!q || it.title.toLowerCase().includes(q)));

  items.sort((a, b) => {
    if (q) {
      const aExact = a.title.toLowerCase() === q ? 0 : a.title.toLowerCase().startsWith(q) ? 1 : 2;
      const bExact = b.title.toLowerCase() === q ? 0 : b.title.toLowerCase().startsWith(q) ? 1 : 2;
      if (aExact !== bExact) return aExact - bExact;
    }
    return b.date.localeCompare(a.date) || a.title.localeCompare(b.title, 'ko');
  });
  return items;
}

/**
 * Inspect plain `[[제목]]` expressions outside code blocks/spans before saving a note.
 * - Exactly 1 exact title match -> automatically rewritten to `[[type:id|label]]`.
 * - Multiple exact title matches -> returned in `ambiguous` unless resolved via `choices[index]`.
 * - Zero matches or choice === 'plain' -> kept as plain text.
 */
export function resolvePlainWikiLinks(body, problems = [], notes = [], { excludeKey = null, choices = {} } = {}) {
  const src = String(body ?? '');
  const candidates = [
    ...problems.map((p) => ({ type: 'problem', id: p.id, key: `problem:${p.id}`, title: p.title || '', date: p.createdAt || '' })),
    ...notes.map((n) => ({ type: 'note', id: n.id, key: `note:${n.id}`, title: n.title || '', date: n.updatedAt || n.createdAt || '' })),
  ].filter((it) => it.key !== excludeKey);

  const byTitle = new Map();
  for (const c of candidates) {
    const k = c.title.trim();
    if (!k) continue;
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push(c);
  }

  const ambiguous = [];
  let occIndex = 0;
  const out = splitCodeSegments(src).map((seg) => {
    if (seg.code) return seg.text;
    return seg.text.replace(ANY_WIKI_RE, (full, inner) => {
      if (TYPED_INNER_RE.test(inner)) return full;
      const key = inner.trim();
      const matches = byTitle.get(key) || [];
      if (matches.length === 0) return full;
      if (matches.length === 1) {
        const m = matches[0];
        return `[[${m.type}:${m.id}|${sanitizeLinkLabel(m.title)}]]`;
      }
      const idx = occIndex++;
      const picked = choices[idx];
      if (picked === 'plain') return full;
      if (picked) {
        const chosen = matches.find((m) => m.key === picked);
        if (chosen) return `[[${chosen.type}:${chosen.id}|${sanitizeLinkLabel(chosen.title)}]]`;
      }
      ambiguous.push({ index: idx, raw: full, title: key, matches });
      return full;
    });
  }).join('');

  return { body: out, ambiguous };
}

/** Extract explicit typed wiki-link targets `[[type:id|label]]` outside code blocks/spans. */
export function extractTypedLinks(body) {
  const links = [];
  for (const seg of splitCodeSegments(body)) {
    if (seg.code) continue;
    for (const m of seg.text.matchAll(TYPED_LINK_RE)) {
      links.push({ type: m[1], id: m[2], label: m[3] });
    }
  }
  return links;
}

/**
 * Render note Markdown safely via `md()`, resolving typed `[[type:id|label]]` outside code blocks/spans
 * into safe interactive buttons showing the latest live title (or original label + "삭제됨" if missing).
 */
export function renderNoteMarkdown(body, { problems = [], notes = [], graphNodes = [] } = {}) {
  const src = String(body ?? '');
  const titleMap = new Map();
  for (const g of graphNodes) titleMap.set(refKey(g), g.title);
  for (const p of problems) titleMap.set(`problem:${p.id}`, p.title);
  for (const n of notes) titleMap.set(`note:${n.id}`, n.title);

  // Pick a placeholder prefix guaranteed not to exist in src.
  let prefix = 'SUTDOLWIKILINKTOKEN';
  while (src.includes(prefix)) prefix += 'X';

  const tokens = [];
  const replaced = splitCodeSegments(src).map((seg) => {
    if (seg.code) return seg.text;
    return seg.text.replace(TYPED_LINK_RE, (_full, type, id, label) => {
      const key = `${type}:${id}`;
      const liveTitle = titleMap.get(key);
      const missing = liveTitle === undefined;
      const display = missing ? label : liveTitle;
      const typeLabel = type === 'problem' ? '문제' : '노트';
      const html = missing
        ? `<span class="wiki-link missing" data-ref-type="${type}" data-ref-id="${id}" title="삭제된 ${typeLabel}"><span class="wiki-type">${typeLabel}</span>${esc(display)}<span class="wiki-deleted">삭제됨</span></span>`
        : `<button type="button" class="wiki-link" data-ref-type="${type}" data-ref-id="${id}" title="${typeLabel} 열기: ${esc(display)}"><span class="wiki-type">${typeLabel}</span>${esc(display)}</button>`;
      const tokenId = tokens.push(html) - 1;
      return `${prefix}${tokenId}END`;
    });
  }).join('');

  const html = md(replaced);
  if (!tokens.length) return html;
  return html.replace(new RegExp(`${prefix}(\\d+)END`, 'g'), (_m, idx) => tokens[Number(idx)] ?? '');
}

/** Format a note for UTF-8 `.md` export: title, origin title/source, quoted lines with `> `, then body. */
export function formatNoteMarkdownExport(note, { liveOriginTitle } = {}) {
  const parts = [`# ${note.title || '제목 없음'}`];
  if (note.origin) {
    const origTitle = liveOriginTitle || note.origin.title || '원본 문제';
    const srcLabel = SOURCE_LABELS[note.origin.selection?.source] || note.origin.selection?.source || '';
    const stageLabel = note.origin.selection?.stage != null ? ` · ${note.origin.selection.stage + 1}단계` : '';
    const missingLabel = note.origin.missing ? ' (삭제됨)' : '';
    parts.push(`출처: ${origTitle}${missingLabel}${srcLabel ? ` · ${srcLabel}` : ''}${stageLabel}`);
    const quoteLines = String(note.origin.selection?.text ?? '').replace(/\r\n?/g, '\n').split('\n');
    parts.push(quoteLines.map((line) => `> ${line}`).join('\n'));
  }
  if (note.body) parts.push(note.body);
  return `${parts.join('\n\n')}\n`;
}

const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Sanitize a note title into a safe cross-platform `.md` filename. */
export function sanitizeExportFilename(title) {
  let base = String(title ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!base || WIN_RESERVED_RE.test(base)) base = base ? `${base}_note` : 'note';
  if (base.length > 80) base = base.slice(0, 80).replace(/[. ]+$/g, '') || 'note';
  return `${base}.md`;
}

/** Compute default generation form settings for each derivation entry point (Section 2.4). */
export function deriveDefaults({ mode, originProblem = null, firstProblem = null, currentDraft = {} }) {
  const fallback = {
    language: currentDraft.language || 'python',
    kind: currentDraft.kind || 'implement',
    difficulty: currentDraft.difficulty || 'beginner',
    size: currentDraft.size || 'normal',
  };
  if (mode === 'combine') {
    return {
      language: firstProblem?.language || fallback.language,
      kind: 'implement',
      difficulty: firstProblem?.difficulty || fallback.difficulty,
      size: 'normal',
    };
  }
  if (mode === 'note') {
    if (originProblem) {
      return {
        language: originProblem.language || fallback.language,
        kind: originProblem.kind || fallback.kind,
        difficulty: originProblem.difficulty || fallback.difficulty,
        size: originProblem.size || 'normal',
      };
    }
    return fallback;
  }
  if (originProblem) {
    return {
      language: originProblem.language || fallback.language,
      kind: originProblem.kind || fallback.kind,
      difficulty: originProblem.difficulty || fallback.difficulty,
      size: originProblem.size || 'normal',
    };
  }
  return fallback;
}

/** Build a `POST /api/problems` payload obeying Section 3.3 (never sends mode/unit/step/fresh/count on derivation). */
export function buildProblemRequest({ provider, model = '', language, kind, difficulty, size, topic = '', note = '', derivation = null }) {
  const base = { provider, model, language, kind, difficulty, size, topic, note };
  if (!derivation || !derivation.sources?.length) return base;
  const sources = derivation.sources.map((s) => (
    s.type === 'note'
      ? { type: 'note', id: s.id, revision: s.revision }
      : { type: 'problem', id: s.id }
  ));
  const payload = { ...base, derivation: { sources } };
  if (sources.length === 1 && sources[0].type === 'problem' && derivation.selection) {
    const sel = { source: derivation.selection.source, text: derivation.selection.text };
    if (derivation.selection.stage != null) sel.stage = derivation.selection.stage;
    const range = normalizeMonacoRange(derivation.selection.range);
    if (range) sel.range = range;
    payload.derivation.selection = sel;
  }
  return payload;
}

/** Check text length limits without truncating. Returns null if ok, else `{ field, limit, actual, message }`. */
export function checkLengthLimits(checks) {
  for (const { field, label, value, limit } of checks) {
    const actual = String(value ?? '').length;
    if (actual > limit) {
      return {
        field,
        limit,
        actual,
        message: `${label}이(가) 제한(${limit.toLocaleString('ko-KR')}자)을 넘었습니다. 현재 ${actual.toLocaleString('ko-KR')}자입니다.`,
      };
    }
  }
  return null;
}

/**
 * Filter and aggregate graph data without mutating the original response.
 * Combines multiple relations between the same directed `(from, to)` pair, handles cycles safely,
 * supports 1-hop neighborhood around `focusKey`, type filtering, and title search.
 */
export function buildGraphView(graph, { focusKey = null, scope = 'all', typeFilter = 'all', query = '', liveTitles = null } = {}) {
  const rawNodes = graph?.nodes || [];
  const rawEdges = graph?.edges || [];

  const nodeMap = new Map();
  for (const n of rawNodes) {
    const key = refKey(n);
    const live = liveTitles?.get(key);
    nodeMap.set(key, { type: n.type, id: n.id, key, title: live ?? n.title ?? '' });
  }

  // Deduplicate (from, to, relation), ignore self-links and dangling endpoints, aggregate by (from, to).
  const edgePairMap = new Map();
  const seenTriple = new Set();
  for (const e of rawEdges) {
    if (!e?.from || !e?.to) continue;
    const fromKey = refKey(e.from);
    const toKey = refKey(e.to);
    if (fromKey === toKey || !nodeMap.has(fromKey) || !nodeMap.has(toKey)) continue;
    const triple = `${fromKey}->${toKey}:${e.relation}`;
    if (seenTriple.has(triple)) continue;
    seenTriple.add(triple);
    const pairKey = `${fromKey}->${toKey}`;
    if (!edgePairMap.has(pairKey)) {
      edgePairMap.set(pairKey, { fromKey, toKey, from: { type: e.from.type, id: e.from.id }, to: { type: e.to.type, id: e.to.id }, relations: [] });
    }
    edgePairMap.get(pairKey).relations.push(e.relation);
  }

  const allEdges = [...edgePairMap.values()].map((e) => ({
    ...e,
    label: e.relations.map((r) => RELATION_LABELS[r] || r).join(' · '),
  }));

  // Full adjacency for inspector (outgoing = 원본·참조, incoming = 백링크).
  const outgoing = new Map();
  const incoming = new Map();
  for (const key of nodeMap.keys()) { outgoing.set(key, []); incoming.set(key, []); }
  for (const e of allEdges) {
    outgoing.get(e.fromKey).push({ target: nodeMap.get(e.toKey), relations: e.relations, label: e.label });
    incoming.get(e.toKey).push({ source: nodeMap.get(e.fromKey), relations: e.relations, label: e.label });
  }

  // Determine visible node keys by scope.
  let visibleKeys;
  const hasFocus = focusKey && nodeMap.has(focusKey);
  if (scope === 'neighbors' && hasFocus) {
    visibleKeys = new Set([focusKey]);
    for (const e of allEdges) {
      if (e.fromKey === focusKey) visibleKeys.add(e.toKey);
      if (e.toKey === focusKey) visibleKeys.add(e.fromKey);
    }
  } else {
    visibleKeys = new Set(nodeMap.keys());
  }

  const q = String(query ?? '').trim().toLowerCase();
  const nodes = [...visibleKeys]
    .map((k) => nodeMap.get(k))
    .filter((n) => (typeFilter === 'all' || n.type === typeFilter) && (!q || n.title.toLowerCase().includes(q)))
    .sort((a, b) => a.key.localeCompare(b.key));

  const kept = new Set(nodes.map((n) => n.key));
  const edges = allEdges.filter((e) => kept.has(e.fromKey) && kept.has(e.toKey));

  return { nodes, edges, nodeMap, outgoing, incoming, hasFocus };
}

/**
 * Deterministic, stable 2D coordinates for graph nodes.
 * Same inputs always produce identical positions; handles cycles, disconnected components, and empty graphs.
 */
export function computeGraphLayout(nodes, edges, focusKey = null) {
  const pos = new Map();
  if (!nodes.length) return pos;
  if (nodes.length === 1) {
    pos.set(nodes[0].key, { x: 0, y: 0 });
    return pos;
  }

  const sorted = [...nodes].sort((a, b) => a.key.localeCompare(b.key));
  const byKey = new Map(sorted.map((n) => [n.key, n]));

  // Undirected adjacency for deterministic BFS layering.
  const adj = new Map(sorted.map((n) => [n.key, new Set()]));
  for (const e of edges) {
    if (adj.has(e.fromKey) && adj.has(e.toKey)) {
      adj.get(e.fromKey).add(e.toKey);
      adj.get(e.toKey).add(e.fromKey);
    }
  }

  // Radial layout around focus node when centered.
  if (focusKey && byKey.has(focusKey)) {
    const visited = new Set([focusKey]);
    const rings = [[focusKey]];
    let frontier = [focusKey];
    while (frontier.length) {
      const next = [];
      for (const cur of frontier) {
        const nbrs = [...(adj.get(cur) || [])].sort();
        for (const nb of nbrs) {
          if (!visited.has(nb)) { visited.add(nb); next.push(nb); }
        }
      }
      if (next.length) rings.push(next);
      frontier = next;
    }
    const rest = sorted.map((n) => n.key).filter((k) => !visited.has(k));
    if (rest.length) rings.push(rest);

    pos.set(focusKey, { x: 0, y: 0 });
    for (let r = 1; r < rings.length; r++) {
      const ring = rings[r];
      const radius = Math.max(220 * r, (ring.length * 225) / (2 * Math.PI));
      ring.forEach((key, idx) => {
        const angle = -Math.PI / 2 + (2 * Math.PI * idx) / ring.length;
        pos.set(key, { x: Math.round(Math.cos(angle) * radius), y: Math.round(Math.sin(angle) * radius) });
      });
    }
    return pos;
  }

  // Full view without a center: group connected components deterministically and arrange cleanly.
  const visited = new Set();
  const components = [];
  for (const n of sorted) {
    if (visited.has(n.key)) continue;
    const comp = [];
    const queue = [n.key];
    visited.add(n.key);
    while (queue.length) {
      const cur = queue.shift();
      comp.push(cur);
      for (const nb of [...(adj.get(cur) || [])].sort()) {
        if (!visited.has(nb)) { visited.add(nb); queue.push(nb); }
      }
    }
    components.push(comp);
  }

  // Larger connected components first, isolated nodes arranged neatly in rows below.
  const connected = components.filter((c) => c.length > 1).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  const isolated = components.filter((c) => c.length === 1).map((c) => c[0]);

  let cursorX = 0;
  let maxRowY = 0;
  for (const comp of connected) {
    const radius = comp.length === 2 ? 140 : Math.max(175, (comp.length * 225) / (2 * Math.PI));
    const cx = cursorX + radius;
    const cy = radius;
    comp.forEach((key, idx) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * idx) / comp.length;
      pos.set(key, { x: Math.round(cx + Math.cos(angle) * radius), y: Math.round(cy + Math.sin(angle) * radius) });
    });
    cursorX += radius * 2 + 240;
    maxRowY = Math.max(maxRowY, radius * 2 + 120);
  }

  if (isolated.length) {
    const cols = Math.max(2, Math.min(4, Math.ceil(Math.sqrt(isolated.length))));
    const baseY = connected.length ? maxRowY + 40 : 0;
    isolated.forEach((key, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      pos.set(key, { x: col * 220, y: baseY + row * 96 });
    });
  }

  // Center coordinates around (0, 0) for convenient fit-to-screen.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pos.values()) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  for (const [k, p] of pos.entries()) {
    pos.set(k, { x: Math.round(p.x - midX), y: Math.round(p.y - midY) });
  }
  return pos;
}

/** Format an ISO UTC timestamp compactly in local time for UI disambiguation (YYYY-MM-DD HH:mm). */
export function formatDateShort(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
