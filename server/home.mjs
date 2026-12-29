// What the home screen offers besides the learner's own problems: the categories shown as cards
// at the top and the featured items of the banner. The page draws whatever it is given, so a new
// category or an event is added here and nowhere else.
import { STEPS } from './curriculum.mjs';

/**
 * A category collects the curriculum steps of its `kinds`: the same units, seen through one kind
 * of work. Every step kind belongs to exactly one category (test/home.test.mjs).
 */
export const CATEGORIES = [
  { id: 'learn', title: '언어 학습', text: '단원을 따라 직접 구현하면서 문법과 개념을 익힙니다.', kinds: ['implement'], newKind: 'implement' },
  { id: 'fix', title: '버그 수정', text: '멀쩡해 보이는 코드를 읽고 숨은 버그를 찾아 고칩니다.', kinds: ['fix'], newKind: 'fix' },
  { id: 'review', title: 'AI 코딩 검토', text: 'AI의 완료 보고와 실제 변경을 비교해, 보고와 다르게 구현된 곳을 찾습니다.', kinds: ['audit'], newKind: 'audit' },
];

/**
 * Banner items, first one shown first. `action` is what the button does:
 *   { type: 'category', id }   open a category
 *   { type: 'next', id }       open the next problem of a category
 *   { type: 'new', kind }      open the new-problem form for a kind
 * `from` / `until` (ISO dates, both optional) bound an event: outside them the item is not sent.
 */
export const FEATURED = [
  {
    id: 'start', tag: '시작하기', title: '오늘의 한 문제부터',
    text: '진도표의 다음 문제는 미리 만들어져 있어서 기다리지 않고 바로 풀 수 있습니다.',
    button: '다음 문제 풀기', action: { type: 'next', id: 'learn' },
  },
  {
    id: 'review', tag: '추천', title: 'AI가 "다 했습니다"라고 할 때',
    text: '보고서에는 처리했다고 적혀 있는데 코드는 그렇지 않은 곳이 있습니다. diff를 읽고 찾아보세요.',
    button: 'AI 코딩 검토 열기', action: { type: 'category', id: 'review' },
  },
  {
    id: 'project', tag: '새 유형', title: '작은 프로그램을 단계별로 완성하기',
    text: '파일 하나짜리 프로그램을 3~5단계로 쌓아 갑니다. 앞 단계를 망가뜨리면 다음으로 넘어가지 못합니다.',
    button: '프로젝트 만들기', action: { type: 'new', kind: 'project' },
  },
  {
    id: 'split', tag: '새 유형', title: '긴 함수 하나를 여럿으로',
    text: '잘 돌아가지만 한 함수가 여러 일을 하는 코드를 받습니다. 동작은 그대로 두고, 따로 불러 쓸 수 있는 함수들로 나눕니다.',
    button: '함수 쪼개기 문제 만들기', action: { type: 'new', kind: 'split' },
  },
];

const day = (iso) => new Date(`${iso}T00:00:00`);
/** The featured items on show at `now`. */
export const featuredAt = (now = new Date(), items = FEATURED) =>
  items.filter((f) => (!f.from || now >= day(f.from)) && (!f.until || now < new Date(day(f.until).getTime() + 86_400_000)));

export const homeView = (now = new Date()) => ({ categories: CATEGORIES, featured: featuredAt(now) });

/** The category a curriculum step of this key ("short", "fix", …) is shown in. */
export const categoryOfStep = (key) => CATEGORIES.find((c) => c.kinds.includes(STEPS[key].kind))?.id ?? null;
