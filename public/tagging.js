// Pure helpers for document import, tagging runs, local search, highlight slicing, and filtering.
// Kept DOM-free so both the browser app and Node unit tests can import it directly.

export const DOC_MAX_BATCH = 5;
export const DOC_MAX_BYTES = 1048576; // 1 MiB UTF-8
export const DOC_MAX_CHARS = 200000; // UTF-16 code units after normalization
export const DOC_TITLE_LIMIT = 120;
export const DOC_JSON_LIMIT = 2 * 1024 * 1024;
export const SEARCH_QUERY_LIMIT = 500;
export const SEARCH_DOC_LIMIT = 50;
export const CONCEPT_FILTER_MAX = 20;
export const MAX_CALLS_MIN = 1;
export const MAX_CALLS_MAX = 100;
export const DAILY_CALL_LIMIT_MIN = 1;
export const DAILY_CALL_LIMIT_MAX = 200;

export const UNCLASSIFIED_STATES = ['held', 'no_match', 'pending', 'failed', 'unprocessed'];

export const DOC_STATUS_LABELS = {
  stored: '로컬 저장',
  analyzing: '분석 중',
  ready: '준비됨',
  empty: '개념 없음',
  failed: '실패',
};

export const DOC_FORMAT_LABELS = {
  md: 'MD',
  txt: 'TXT',
  paste: '붙여넣기',
};

export const RUN_STATUS_LABELS = {
  queued: '대기 중',
  running: '실행 중',
  pausing: '일시정지 중',
  paused: '일시정지',
  done: '완료',
  partial: '부분 완료',
  failed: '실패',
  cancelled: '취소됨',
};

export const RUN_PHASE_LABELS = {
  extract: '개념 추출',
  classify: '문제 분류',
  publish: '결과 반영',
};

export const PROBLEM_TAG_STATE_LABELS = {
  linked: '연결됨',
  held: '보류',
  no_match: '해당 없음',
  pending: '대기 중',
  failed: '실패',
  unprocessed: '미처리',
};

export const TAG_ROLE_LABELS = {
  core: '핵심',
  application: '응용',
};

export const TAG_ORIGIN_LABELS = {
  auto: '자동',
  pin: '고정',
};

export const TAG_DECISION_LABELS = {
  applied: '적용됨',
  held: '보류',
  excluded: '제외됨',
};

export const PROBLEM_FIELD_LABELS = {
  title: '문제 제목',
  description: '문제 설명',
  stageDescription: '단계 설명',
};

export const CONCEPT_SCOPE_LABELS = {
  general: '공통',
  python: 'Python',
  rust: 'Rust',
};

export const MODEL_STATE_LABELS = {
  absent: '미설치',
  installing: '설치 중',
  ready: '준비됨',
  failed: '설치 오류',
  removing: '제거 중',
};

export const SEARCH_VECTOR_LABELS = {
  absent: '미생성',
  queued: '대기 중',
  building: '생성 중',
  ready: '준비됨',
  failed: '오류',
};

export const SEARCH_FALLBACK_LABELS = {
  MODEL_ABSENT: '키워드 전용 (의미 검색 모델 미설치)',
  VECTOR_PENDING: '키워드 전용 (일부 자료 벡터 준비 중)',
  VECTOR_ERROR: '키워드 전용 (의미 검색 일시 오류)',
  INDEX_PENDING: '검색 색인 준비 중',
};

export const RUN_ERROR_LABELS = {
  AUTH_REQUIRED: '선택한 AI 로그인이 필요합니다.',
  PROVIDER_LIMIT: '선택한 AI의 사용 한도에 도달했습니다. 다른 제공자로 자동 전환하지 않습니다.',
  PROVIDER_UNAVAILABLE: '선택한 AI에 연결할 수 없습니다.',
  PROVIDER_CHANGED: '앱의 AI 설정이 변경되어 작업이 일시정지되었습니다.',
  BUDGET_LIMIT: '이 작업의 호출 상한에 도달했습니다.',
  INVALID_OUTPUT: 'AI 응답 형식을 검증하지 못해 중단되었습니다.',
  STALE_INPUT: '처리 중 자료 또는 문제가 변경되어 일부 결과를 반영하지 못했습니다.',
  TOOLS_NOT_ISOLATED: '현재 선택한 AI는 도구 차단이 지원되지 않아 자료 분석에 사용할 수 없습니다.',
  STORAGE_ERROR: '로컬 저장소 처리 중 오류가 발생했습니다.',
};

export const TRANSFER_CONSENT_TEXT =
  '선택한 글 본문과 문제 제목·설명·기존 개념을 선택한 AI에 보냅니다. AI 사용량이 차감될 수 있습니다. 풀이 코드와 질문 기록은 보내지 않습니다.';

const utf8Encoder = new TextEncoder();

export function createUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Codex CLI does not isolate tools for untrusted document analysis; only document tagging has this restriction. */
export function isProviderIsolatedForTagging(provider) {
  return Boolean(provider) && provider !== 'codex';
}

export function isRunActiveStatus(status) {
  return status === 'queued' || status === 'running' || status === 'pausing';
}

export function isTaskActiveStatus(status) {
  return status === 'queued' || status === 'running';
}

/** Detect supported document format from filename; explicitly distinguish PDF and unsupported files. */
export function detectDocFormat(filename) {
  const name = String(filename || '').trim();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (ext === 'md' || ext === 'markdown') return { ok: true, format: 'md' };
  if (ext === 'txt') return { ok: true, format: 'txt' };
  if (ext === 'pdf') {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT',
      error: 'PDF 파일은 아직 지원하지 않습니다. UTF-8 Markdown(.md) 또는 일반 텍스트(.txt)를 사용하거나 텍스트를 붙여넣어 주세요.',
    };
  }
  return {
    ok: false,
    code: 'UNSUPPORTED_FORMAT',
    error: '지원하지 않는 파일 형식입니다. UTF-8 Markdown(.md) 또는 일반 텍스트(.txt)만 가져올 수 있습니다.',
  };
}

/** Suggest an editable title from a filename without storing any local path. */
export function deriveTitleFromFilename(filename) {
  const raw = String(filename || '').replace(/^.*[\\/]/, '').trim();
  const stripped = raw.replace(/\.(md|markdown|txt)$/i, '').trim() || raw || '제목 없는 자료';
  return stripped.slice(0, DOC_TITLE_LIMIT).trim() || '제목 없는 자료';
}

/** Decode raw UTF-8 bytes strictly (fatal: true) and reject NUL/replacement characters. */
export function decodeUtf8Bytes(bufferOrBytes) {
  const bytes = bufferOrBytes instanceof Uint8Array ? bufferOrBytes : new Uint8Array(bufferOrBytes || 0);
  if (bytes.byteLength > DOC_MAX_BYTES) {
    return {
      ok: false,
      code: 'DOCUMENT_TOO_LARGE',
      error: `파일 크기가 제한(1 MiB)을 넘었습니다. 현재 ${formatBytes(bytes.byteLength)}입니다.`,
    };
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      code: 'UNSUPPORTED_ENCODING',
      error: 'UTF-8 텍스트로 읽을 수 없는 파일입니다. UTF-8로 저장하거나 텍스트를 직접 붙여넣어 주세요.',
    };
  }
  if (/[\0\uFFFD]/.test(text)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_ENCODING',
      error: '읽을 수 없는 문자(NUL 또는 잘못된 인코딩)가 포함되어 있습니다.',
    };
  }
  return { ok: true, text };
}

/** Validate a document input before sending to /preview, /documents, or /content (never silently truncates). */
export function validateDocumentInput({ title, format, text }) {
  if (!['md', 'txt', 'paste'].includes(format)) {
    return { ok: false, code: 'UNSUPPORTED_FORMAT', error: 'Markdown(.md), 일반 텍스트(.txt), 또는 붙여넣기만 지원합니다.' };
  }
  const cleanTitle = String(title ?? '').trim();
  if (!cleanTitle) {
    return { ok: false, code: 'INVALID_INPUT', field: 'title', error: '자료 제목을 입력해 주세요.' };
  }
  if (cleanTitle.includes('\0')) {
    return { ok: false, code: 'INVALID_INPUT', field: 'title', error: '제목에 사용할 수 없는 문자가 있습니다.' };
  }
  if (cleanTitle.length > DOC_TITLE_LIMIT) {
    return {
      ok: false,
      code: 'DOCUMENT_TOO_LARGE',
      field: 'title',
      error: `제목은 최대 ${DOC_TITLE_LIMIT}자까지 입력할 수 있습니다. 현재 ${cleanTitle.length}자입니다.`,
    };
  }
  if (typeof text !== 'string' || /[\0\uFFFD]/.test(text)) {
    return { ok: false, code: 'UNSUPPORTED_ENCODING', field: 'text', error: 'UTF-8 텍스트 본문만 사용할 수 있습니다.' };
  }
  const byteLength = utf8Encoder.encode(text).byteLength;
  if (byteLength > DOC_MAX_BYTES) {
    return {
      ok: false,
      code: 'DOCUMENT_TOO_LARGE',
      field: 'text',
      error: `본문 크기가 1 MiB 제한을 넘었습니다. 현재 ${formatBytes(byteLength)}입니다.`,
    };
  }
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) {
    return { ok: false, code: 'EMPTY_CONTENT', field: 'text', error: '본문이 비어 있습니다.' };
  }
  if (normalized.length > DOC_MAX_CHARS) {
    return {
      ok: false,
      code: 'DOCUMENT_TOO_LARGE',
      field: 'text',
      error: `본문 길이가 ${DOC_MAX_CHARS.toLocaleString('ko-KR')}자 제한을 넘었습니다. 현재 ${normalized.length.toLocaleString('ko-KR')}자입니다.`,
    };
  }
  const jsonBytes = utf8Encoder.encode(JSON.stringify({ title: cleanTitle, format, text })).byteLength;
  if (jsonBytes > DOC_JSON_LIMIT) {
    return {
      ok: false,
      code: 'BODY_TOO_LARGE',
      field: 'text',
      error: `전송 크기가 2 MiB 제한을 넘었습니다. 현재 ${formatBytes(jsonBytes)}입니다.`,
    };
  }
  return { ok: true, title: cleanTitle, format, text, charCount: normalized.length, byteLength };
}

/** Format byte sizes clearly with exact byte count for model downloads and size errors. */
export function formatBytes(bytes, { exact = false } = {}) {
  if (bytes == null || !Number.isFinite(Number(bytes))) return '미확인';
  const n = Number(bytes);
  let short;
  if (n < 1024) short = `${n.toLocaleString('ko-KR')} B`;
  else if (n < 1024 * 1024) short = `${(n / 1024).toFixed(1)} KB`;
  else short = `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return exact ? `${short} (${n.toLocaleString('ko-KR')}바이트)` : short;
}

/**
 * Split text into safe non-overlapping plain/highlighted segments from [start, end) ranges.
 * Consumers render each segment via textContent / TextNode so raw HTML is never executed.
 */
export function sliceHighlights(text, ranges = []) {
  const src = String(text ?? '');
  if (!src) return [];
  const valid = (Array.isArray(ranges) ? ranges : [])
    .map((r) => ({
      start: Math.max(0, Math.min(src.length, Number(r?.start) || 0)),
      end: Math.max(0, Math.min(src.length, Number(r?.end) || 0)),
    }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (!valid.length) return [{ text: src, highlight: false }];

  // Merge overlapping ranges so text is never duplicated.
  const merged = [];
  for (const r of valid) {
    const prev = merged.at(-1);
    if (prev && r.start <= prev.end) prev.end = Math.max(prev.end, r.end);
    else merged.push({ ...r });
  }

  const out = [];
  let cursor = 0;
  for (const r of merged) {
    if (r.start > cursor) out.push({ text: src.slice(cursor, r.start), highlight: false });
    out.push({ text: src.slice(r.start, r.end), highlight: true });
    cursor = r.end;
  }
  if (cursor < src.length) out.push({ text: src.slice(cursor), highlight: false });
  return out;
}

/**
 * Convert global document offsets [globalStart, globalEnd) into section-local offsets and
 * optionally verify that the sliced text matches the expected citation quote verbatim.
 */
export function computeSectionHighlight(section, globalStart, globalEnd, expectedQuote = null) {
  if (!section || typeof section.text !== 'string' || !Number.isInteger(section.start)) {
    return { ok: false, reason: 'invalid_section' };
  }
  if (!Number.isInteger(globalStart) || !Number.isInteger(globalEnd) || globalEnd <= globalStart) {
    return { ok: false, reason: 'invalid_range' };
  }
  const relStart = globalStart - section.start;
  const relEnd = globalEnd - section.start;
  if (relStart < 0 || relEnd > section.text.length || relEnd <= relStart) {
    return { ok: false, reason: 'out_of_bounds' };
  }
  if (typeof expectedQuote === 'string' && expectedQuote.length > 0) {
    const actual = section.text.slice(relStart, relEnd);
    if (actual !== expectedQuote) {
      return { ok: false, reason: 'quote_mismatch', actual };
    }
  }
  return { ok: true, relStart, relEnd };
}

/** Format a concise one-line status string for the sidebar tagging run bar (separating chunk vs problem denominators). */
export function formatRunOneLine(run) {
  if (!run) return '';
  if (run.status === 'queued') return '태깅 대기 중…';
  if (run.status === 'pausing') return '일시정지 중… (현재 호출 완료 대기)';
  if (run.status === 'running') {
    if (run.phase === 'extract') {
      return run.chunks?.total
        ? `개념 추출 ${run.chunks.done}/${run.chunks.total}`
        : '개념 추출 준비 중…';
    }
    if (run.phase === 'classify') {
      const p = run.problems || { processed: 0, total: 0, linked: 0 };
      return `기존 문제 ${p.processed}/${p.total} 확인 · ${p.linked}개 연결`;
    }
    return '결과 반영 중…';
  }
  if (run.status === 'paused') {
    const reason = run.errorCode === 'PROVIDER_CHANGED'
      ? 'AI 변경됨'
      : run.errorCode === 'BUDGET_LIMIT'
        ? `호출 상한 ${run.calls?.used ?? 0}/${run.calls?.limit ?? 0}`
        : run.errorCode === 'AUTH_REQUIRED'
          ? '로그인 필요'
          : run.errorCode === 'PROVIDER_LIMIT'
            ? '제공자 한도'
            : run.errorCode === 'PROVIDER_UNAVAILABLE'
              ? 'AI 연결 오류'
              : '수동 정지';
    return `일시정지 · ${reason}`;
  }
  if (run.status === 'done' || run.status === 'partial') {
    if (run.scope === 'extract_only') {
      return `사전 추출 완료 · ${run.chunks?.done ?? 0}개 구간`;
    }
    const p = run.problems || { processed: 0, linked: 0, held: 0, noMatch: 0, failed: 0, skipped: 0 };
    const parts = [
      `${p.processed}개 검토`,
      `${p.linked}개 연결`,
      `${p.held}개 보류`,
      `${p.noMatch}개 해당 없음`,
    ];
    if (p.failed > 0) parts.push(`${p.failed}개 실패`);
    if (p.skipped > 0) parts.push(`${p.skipped}개 건너뜀`);
    return parts.join(' · ');
  }
  if (run.status === 'failed') {
    const reason = RUN_ERROR_LABELS[run.errorCode] || '작업에 실패했습니다.';
    return `실패 · ${reason}`;
  }
  if (run.status === 'cancelled') return '취소됨';
  return RUN_STATUS_LABELS[run.status] || String(run.status || '');
}

/** Map structured server error { status, code, message } to clear user guidance without string-matching codes. */
export function formatTaggingError(err) {
  if (!err) return '알 수 없는 오류가 발생했습니다.';
  if (err.network || err.status === 0) {
    return '서버에 연결할 수 없습니다. 로컬 저장 여부와 서버 실행 상태를 확인하세요.';
  }
  switch (err.code) {
    case 'UNSUPPORTED_FORMAT':
      return err.message || '지원하지 않는 형식입니다. Markdown(.md) 또는 텍스트(.txt)를 사용하세요.';
    case 'UNSUPPORTED_ENCODING':
      return err.message || 'UTF-8 인코딩으로 읽을 수 없는 파일입니다. 다른 파일을 고르거나 텍스트를 붙여넣으세요.';
    case 'EMPTY_CONTENT':
      return err.message || '내용이 비어 있습니다.';
    case 'DOCUMENT_TOO_LARGE':
    case 'BODY_TOO_LARGE':
      return err.message || '파일 또는 요청 크기가 허용 제한을 넘었습니다.';
    case 'REVISION_CONFLICT':
      return err.message || '다른 변경이 있었습니다. 최신 상태를 확인한 뒤 다시 시도하세요.';
    case 'DUPLICATE_TARGET':
      return '다른 자료와 동일한 내용입니다. 중복 자료로 교체할 수 없습니다.';
    case 'BUSY':
      return '다른 쓰기 작업이 진행 중입니다. 잠시 후 다시 시도하세요.';
    case 'RUN_ACTIVE':
      return '이 자료에 이미 진행 중이거나 일시정지된 태깅 작업이 있습니다.';
    case 'CURSOR_STALE':
      return '목록이 변경되어 첫 페이지부터 다시 불러옵니다.';
    case 'NOT_REVERSIBLE':
      return '보관 기간이 지났거나 이미 되돌린 작업입니다.';
    case 'VERSION_CHANGED':
      return '자료가 새 버전으로 교체되었습니다. 최신 결과로 다시 확인하세요.';
    case 'MODEL_REQUIRED':
      return '설정에서 로컬 의미 검색 모델을 먼저 설치해야 합니다.';
    case 'TOOLS_NOT_ISOLATED':
      return '현재 선택한 AI(Codex)는 도구 차단이 지원되지 않아 자료 자동 분석에 사용할 수 없습니다. 상단에서 Antigravity 또는 Claude Code를 선택하세요.';
    case 'PROVIDER_UNAVAILABLE':
      return err.message || '선택한 AI를 사용할 수 없습니다. 상단 AI 설정과 로그인 상태를 확인하세요.';
    case 'DOCUMENT_MISSING':
      return '자료를 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.';
    case 'PROBLEM_MISSING':
      return '문제를 찾을 수 없습니다. 목록을 새로고침했습니다.';
    case 'RUN_MISSING':
      return '태깅 작업을 찾을 수 없습니다.';
    case 'SECTION_MISSING':
      return '해당 절을 찾을 수 없습니다. 자료가 교체되었을 수 있습니다.';
    case 'MODEL_DOWNLOAD':
      return '로컬 의미 검색 모델 다운로드에 실패했습니다. 네트워크 연결을 확인한 뒤 다시 시도하세요.';
    case 'MODEL_INTEGRITY':
      return '모델 파일 검증에 실패했습니다. 기존 키워드 검색은 계속 사용할 수 있습니다.';
    case 'MODEL_RUNTIME':
      return '로컬 임베딩 실행에 실패했습니다. 키워드 검색으로 계속 사용할 수 있습니다.';
    case 'STORAGE_ERROR':
      return err.message || '저장소 처리에 실패했습니다. 디스크 공간과 권한을 확인하세요.';
    case 'TOKEN_INVALID':
      return '세션 토큰이 만료되었습니다. 입력 내용을 복사한 뒤 페이지를 새로고침하세요.';
    default:
      if (err.status === 403) return '세션 토큰이 만료되었습니다. 입력 내용을 복사한 뒤 페이지를 새로고침하세요.';
      return err.message || `요청에 실패했습니다 (${err.status || '오류'}).`;
  }
}

/** Format matchedBy array into human-readable non-color match badge text (never shows similarity percentages). */
export function formatMatchType(matchedBy = []) {
  const list = Array.isArray(matchedBy) ? matchedBy : [];
  const hasLex = list.includes('lexical');
  const hasSem = list.includes('semantic');
  if (hasLex && hasSem) return '키워드 · 의미';
  if (hasLex) return '키워드 일치';
  if (hasSem) return '의미상 유사';
  return '검색 결과';
}

/** Build a POST /api/tagging/runs payload sharing the top-bar AI selection. */
export function buildRunPayload({
  requestId,
  documents,
  scope = 'all',
  autoNew = false,
  provider,
  model = '',
  maxCalls = 100,
  problemIds,
}) {
  const payload = {
    requestId,
    documents: documents.map((d) => ({ id: d.id, revision: d.revision })),
    scope,
    autoNew: Boolean(autoNew),
    maxCalls: Math.max(MAX_CALLS_MIN, Math.min(MAX_CALLS_MAX, Number(maxCalls) || 100)),
  };
  if (provider) {
    payload.provider = provider;
    payload.model = String(model || '');
  }
  if (scope === 'selected' && Array.isArray(problemIds)) {
    payload.problemIds = [...new Set(problemIds)];
  }
  return payload;
}

/** Build a POST /api/tagging/search payload (strictly one of query or problemId; preserves empty documentIds). */
export function buildSearchPayload({ query, problemId, documentIds = null, mode = 'auto', limit = 10, cursor = null }) {
  const payload = {
    mode: mode === 'keyword' ? 'keyword' : 'auto',
    limit: Math.max(1, Math.min(20, Number(limit) || 10)),
  };
  if (problemId != null) {
    payload.problemId = String(problemId);
  } else {
    payload.query = String(query ?? '').trim();
  }
  if (documentIds != null) {
    payload.documentIds = [...new Set(documentIds)];
  }
  if (cursor) payload.cursor = cursor;
  return payload;
}

/**
 * Intersect local problem filters (language, kind, solve state) with server-side tag query IDs.
 * Preserves problem list ordering and guarantees zero duplicate rows.
 */
export function intersectProblemList(allProblems = [], localFilter = {}, serverMatchedIds = null) {
  const seen = new Set();
  const out = [];
  for (const p of allProblems) {
    if (!p || seen.has(p.id)) continue;
    if (localFilter.lang && localFilter.lang !== 'all' && p.language !== localFilter.lang) continue;
    if (localFilter.kind && localFilter.kind !== 'all' && p.kind !== localFilter.kind) continue;
    if (localFilter.solve === 'solved' && !p.solved) continue;
    if (localFilter.solve === 'tried' && (p.solved || !p.attempts)) continue;
    if (localFilter.solve === 'untried' && (p.solved || p.attempts > 0)) continue;
    if (serverMatchedIds !== null && !serverMatchedIds.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

/** Whether any server-side tagging filter is currently active on the problem list. */
export function hasActiveTagFilter(filter = {}) {
  return Boolean(
    (filter.conceptIds && filter.conceptIds.length > 0)
    || (filter.states && filter.states.length > 0)
    || filter.documentId,
  );
}

/** Whether any filter (local or tagging) is currently active on the problem list. */
export function countActiveListFilters(filter = {}) {
  let n = 0;
  if (filter.lang && filter.lang !== 'all') n++;
  if (filter.kind && filter.kind !== 'all') n++;
  if (filter.solve && filter.solve !== 'all') n++;
  if (filter.tagMode && filter.tagMode !== 'all') n++;
  if (filter.conceptIds?.length) n += filter.conceptIds.length;
  if (filter.documentId) n++;
  return n;
}
