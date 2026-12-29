// The built-in tracks. A unit is done when every step has a solved problem.
// `focus` is written for the AI that sets the problem; `title` and `summary` are for the learner.

// What a step asks the generator for.
export const STEPS = {
  short: { label: '짧은 구현', kind: 'implement', size: 'short' },
  implement: { label: '구현', kind: 'implement', size: 'normal' },
  fix: { label: '버그 고치기', kind: 'fix', size: 'short' },
  audit: { label: 'AI 보고 검증', kind: 'audit', size: 'short' },
};

const EARLY = ['short', 'short', 'fix'];
const FULL = ['short', 'implement', 'fix', 'audit'];

const unit = (id, title, summary, difficulty, focus, steps = FULL) => ({ id, title, summary, difficulty, focus, steps });

export const TRACKS = {
  python: [
    unit('py-01', '값, 변수, 산술', '숫자와 문자열 값, 변수, 연산자, 함수의 반환', 'beginner', 'numbers, strings as values, variables, arithmetic and comparison operators, integer vs true division, writing a function that returns a value', EARLY),
    unit('py-02', '조건문', 'if / elif / else, 불리언 논리', 'beginner', 'if/elif/else, boolean logic, chained comparisons, early return', EARLY),
    unit('py-03', '반복문', 'for, while, range, 누적 패턴', 'beginner', 'for and while loops, range, accumulator patterns, break/continue', EARLY),
    unit('py-04', '문자열', '인덱싱, 슬라이싱, 메서드, 포매팅', 'beginner', 'string indexing and slicing, common str methods, f-strings, iterating characters', ['short', 'implement', 'fix']),
    unit('py-05', '리스트', '만들기, 순회, 변경, 복사와 별칭', 'easy', 'lists: building, indexing, slicing, mutation vs copy, aliasing, enumerate, zip'),
    unit('py-06', '딕셔너리와 집합', '키-값 조회, 세기, 묶기, 집합 연산', 'easy', 'dict lookup/get/setdefault, counting and grouping, iteration over items, set operations'),
    unit('py-07', '함수 깊게', '기본값 인자, 키워드 인자, 가변 인자, 스코프', 'easy', 'default and keyword arguments, *args/**kwargs, mutable default pitfall, scope, functions as values'),
    unit('py-08', '컴프리헨션과 정렬', '리스트·딕셔너리 컴프리헨션, sorted와 key', 'easy', 'list/dict/set comprehensions, sorted with key and reverse, multi-key sorting with tuples, min/max with key'),
    unit('py-09', '예외 처리', 'raise, try/except, 사용자 정의 예외', 'easy', 'raising and catching exceptions, specific except clauses, custom exception classes, not swallowing errors'),
    unit('py-10', '클래스', '속성, 메서드, 특수 메서드, 데이터 클래스', 'medium', 'classes, __init__, instance vs class attributes, __repr__/__eq__, properties, dataclasses'),
    unit('py-11', '이터레이터와 제너레이터', 'yield, 지연 계산, itertools', 'medium', 'generators and yield, the iterator protocol, lazy pipelines, itertools basics'),
    unit('py-12', '재귀', '기저 조건, 분할, 메모이제이션', 'medium', 'recursion with clear base cases, divide and conquer, recursion over nested data, memoization'),
    unit('py-13', '스택, 큐, 탐색', 'deque, 이분 탐색, BFS/DFS', 'medium', 'stack and queue with list/deque, binary search with correct boundaries, BFS and DFS on small graphs or grids'),
    unit('py-14', '종합', '여러 개념을 묶은 작은 설계', 'hard', 'a small design combining classes, collections, error handling and iteration; efficiency matters'),
  ],
  rust: [
    unit('rs-01', '변수, 타입, 함수', 'let, mut, 기본 타입, 함수와 표현식', 'beginner', 'let and mut, integer and float types, casts with as, functions, expressions vs statements', EARLY),
    unit('rs-02', '제어 흐름', 'if, loop, while, for, 범위', 'beginner', 'if as an expression, loop/while/for, ranges, early return', EARLY),
    unit('rs-03', '소유권과 이동', '이동, 복사, clone', 'easy', 'ownership, move vs Copy, clone, passing and returning owned values', EARLY),
    unit('rs-04', '참조와 빌림', '&T와 &mut T, 빌림 규칙', 'easy', 'shared and mutable references, borrowing rules, functions taking &T and &mut T', ['short', 'implement', 'fix']),
    unit('rs-05', 'String, &str, 슬라이스', '문자열과 슬라이스 다루기', 'easy', 'String vs &str, slices &[T], chars and bytes, building strings, UTF-8 pitfalls'),
    unit('rs-06', '구조체와 impl', '필드, 메서드, 연관 함수', 'easy', 'structs, impl blocks, &self / &mut self / self methods, associated functions, derive'),
    unit('rs-07', 'enum과 match', '데이터를 가진 열거형, 패턴 매칭', 'easy', 'enums with data, exhaustive match, if let, pattern binding and guards'),
    unit('rs-08', 'Option과 Result', '없음과 실패 다루기, ? 연산자', 'easy', 'Option and Result, map/and_then/unwrap_or, the ? operator, no unwrap on fallible input'),
    unit('rs-09', 'Vec과 HashMap', '컬렉션과 entry API', 'easy', 'Vec operations, HashMap and the entry API, HashSet, iteration with borrowing'),
    unit('rs-10', '반복자와 클로저', 'map, filter, fold, collect', 'medium', 'iterator adapters and consumers, closures and captures, collect into different containers, laziness'),
    unit('rs-11', '트레이트', '정의, 구현, 기본 메서드, 트레이트 객체', 'medium', 'defining and implementing traits, default methods, trait bounds, dyn Trait vs generics'),
    unit('rs-12', '제네릭', '제네릭 함수와 타입, 바운드', 'medium', 'generic functions and structs, trait bounds and where clauses, associated types'),
    unit('rs-13', '라이프타임', '참조를 돌려주는 함수와 구조체', 'medium', 'lifetime annotations on functions and structs holding references, elision rules'),
    unit('rs-14', '에러 타입 설계', '사용자 정의 에러, From, 변환', 'medium', 'custom error enums, Display and std::error::Error, From conversions with ?, error context'),
    unit('rs-15', '스마트 포인터', 'Box, Rc, RefCell', 'hard', 'Box for recursive types, Rc and Weak, RefCell interior mutability, when each is appropriate'),
    unit('rs-16', '종합', '여러 개념을 묶은 작은 설계', 'hard', 'a small design combining traits, generics, collections, iterators and error handling; efficiency matters'),
  ],
};

/** The unit plus the titles of the units before it (what the learner may be assumed to know). */
export function unitContext(language, unitId) {
  const track = TRACKS[language] || [];
  const index = track.findIndex((u) => u.id === unitId);
  if (index === -1) return null;
  return { unit: track[index], earlier: track.slice(0, index).map((u) => u.title) };
}

/** For the browser: no `focus` text needed there. `ready` holds the "language/unit-step" keys that have a problem made ahead. */
export const curriculumView = (ready = new Set()) => Object.fromEntries(Object.entries(TRACKS).map(([lang, units]) => [lang,
  units.map((u) => ({
    id: u.id, title: u.title, summary: u.summary, difficulty: u.difficulty,
    steps: u.steps.map((s, i) => ({ key: s, label: STEPS[s].label, kind: STEPS[s].kind, ready: ready.has(`${lang}/${u.id}-${i}`) })),
  }))]));
