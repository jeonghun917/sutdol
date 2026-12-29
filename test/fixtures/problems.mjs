// Scripted AI replies. HIDDEN_MARK / REF_MARK let tests prove those parts never reach the browser.
export const HIDDEN_MARK = 'hidden_marker_7f3a';
export const REF_MARK = 'reference_marker_c41d';

const pyBase = {
  title: '두 수의 합',
  description: '## 문제\n`add(a, b)`를 구현하세요.\n\n```python\nadd(1, 2)  # 3\n```\n\n- **정수** 두 개를 받습니다.',
  concepts: ['함수', '산술'],
  starter_code: 'def add(a, b):\n    """a + b를 돌려준다."""\n    pass\n',
  reference_solution: `def add(a, b):\n    # ${REF_MARK}\n    return a + b\n`,
  public_tests: 'import unittest\nfrom solution import add\n\nclass PublicTests(unittest.TestCase):\n    def test_example(self):\n        self.assertEqual(add(1, 2), 3)\n',
  hidden_tests: `import unittest\nfrom solution import add\n\nclass HiddenTests(unittest.TestCase):\n    def test_negative_${HIDDEN_MARK}(self):\n        self.assertEqual(add(-1, -2), -3)\n    def test_zero(self):\n        self.assertEqual(add(0, 5), 5)\n`,
  hints: ['덧셈 연산자를 떠올려 보세요.', '`return`을 잊지 마세요.', '`a + b`를 그대로 돌려주면 됩니다.'],
};
export const pyGood = JSON.stringify(pyBase);
export const pyGoodFenced = 'Here you go:\n```json\n' + JSON.stringify(pyBase, null, 2) + '\n```\n';
// Reference solution is wrong against its own tests.
export const pyBadReference = JSON.stringify({ ...pyBase, reference_solution: 'def add(a, b):\n    return a - b\n' });
// Tests that even the unfinished starter passes: they check nothing.
export const pyVacuous = JSON.stringify({
  ...pyBase,
  public_tests: 'import unittest\nfrom solution import add\n\nclass P(unittest.TestCase):\n    def test_callable(self):\n        self.assertTrue(callable(add))\n',
  hidden_tests: 'import unittest\nfrom solution import add\n\nclass H(unittest.TestCase):\n    def test_a(self):\n        self.assertTrue(callable(add))\n    def test_b(self):\n        add(1, 2)\n',
});
export const pyStarterBroken = JSON.stringify({ ...pyBase, starter_code: 'def add(a, b)\n    pass\n' });
export const pyMissingField = JSON.stringify({ ...pyBase, hints: [] });

export const rustGood = JSON.stringify({
  title: '최댓값 찾기',
  description: '## 문제\n`fn largest(xs: &[i32]) -> Option<i32>`를 구현하세요.',
  concepts: ['슬라이스', 'Option'],
  starter_code: 'pub fn largest(xs: &[i32]) -> Option<i32> {\n    todo!()\n}\n',
  reference_solution: `pub fn largest(xs: &[i32]) -> Option<i32> {\n    // ${REF_MARK}\n    xs.iter().copied().max()\n}\n`,
  public_tests: '#[test]\nfn example() {\n    assert_eq!(largest(&[1, 5, 3]), Some(5));\n}\n',
  hidden_tests: `#[test]\nfn empty_${HIDDEN_MARK}() {\n    assert_eq!(largest(&[]), None);\n}\n#[test]\nfn negatives() {\n    assert_eq!(largest(&[-3, -1, -2]), Some(-1));\n}\n`,
  hints: ['반복자를 써 보세요.', '`max`가 있습니다.', '`iter().copied().max()`를 살펴보세요.'],
});
export const rustStarterNoCompile = JSON.stringify({ ...JSON.parse(rustGood), starter_code: 'pub fn largest(xs: &[i32]) -> Option<i32> {\n}\n' });

// ---------- bug-fixing ----------
export const BUG_MARK = 'bug_summary_marker_91be';
const fixBase = {
  title: '양수 세기',
  description: '## 문제\n`count_positive(xs)`는 0보다 **큰** 수의 개수를 돌려줘야 합니다. 편집기의 코드에는 버그가 있습니다.',
  concepts: ['비교 연산', '경계값'],
  starter_code: 'def count_positive(xs):\n    count = 0\n    for x in xs:\n        if x >= 0:\n            count += 1\n    return count\n',
  reference_solution: `def count_positive(xs):\n    # ${REF_MARK}\n    count = 0\n    for x in xs:\n        if x > 0:\n            count += 1\n    return count\n`,
  bug_summary: `\`>=\` 때문에 0도 셉니다. ${BUG_MARK}`,
  public_tests: 'import unittest\nfrom solution import count_positive\n\nclass PublicTests(unittest.TestCase):\n    def test_all_positive(self):\n        self.assertEqual(count_positive([1, 2, 3]), 3)\n',
  hidden_tests: `import unittest\nfrom solution import count_positive\n\nclass HiddenTests(unittest.TestCase):\n    def test_zero_is_not_positive_${HIDDEN_MARK}(self):\n        self.assertEqual(count_positive([0, 1]), 1)\n    def test_negatives(self):\n        self.assertEqual(count_positive([-1, -2]), 0)\n    def test_empty(self):\n        self.assertEqual(count_positive([]), 0)\n`,
  hints: ['경계값을 넣어 보세요.', '0은 양수일까요?', '비교 연산자를 확인하세요.'],
};
export const fixGood = JSON.stringify(fixBase);
// The tests never feed a zero, so the buggy code passes them all.
export const fixBugNotDetected = JSON.stringify({ ...fixBase, hidden_tests: 'import unittest\nfrom solution import count_positive\n\nclass H(unittest.TestCase):\n    def test_negatives(self):\n        self.assertEqual(count_positive([-1, -2]), 0)\n    def test_empty(self):\n        self.assertEqual(count_positive([]), 0)\n' });
// "Buggy" code that does not work at all is not a bug-fixing exercise.
export const fixNothingWorks = JSON.stringify({ ...fixBase, starter_code: 'def count_positive(xs):\n    return -1\n' });

// ---------- audit: an AI report checked against its change ----------
export const AUDIT_MARK = 'audit_truth_marker_5d20';
const auditBase = {
  title: '평균 함수 손보기',
  description: '`average(xs)`를 고쳐 주세요. 빈 리스트면 `0.0`을 돌려주고, 결과는 소수 둘째 자리로 반올림하고, 입력 리스트는 건드리지 마세요.',
  concepts: ['엣지 케이스', '입력 변경'],
  before_code: 'def average(xs):\n    return sum(xs) / len(xs)\n',
  after_code: 'def average(xs):\n    if xs is None:\n        return 0.0\n    xs.sort()\n    return round(sum(xs) / len(xs), 2)\n',
  correct_code: `def average(xs):\n    # ${AUDIT_MARK}\n    if not xs:\n        return 0.0\n    return round(sum(xs) / len(xs), 2)\n`,
  report: '## 완료\n요청하신 세 가지를 모두 반영했습니다.\n\n- 빈 리스트는 `0.0`을 반환합니다.\n- 결과를 소수 둘째 자리로 반올림합니다.\n- 입력 리스트는 수정하지 않습니다.',
  claims: [
    { text: '빈 리스트를 넘기면 0.0을 반환한다.', holds: false, why: `\`None\`만 검사합니다. 빈 리스트는 0으로 나눕니다. ${AUDIT_MARK}` },
    { text: '결과를 소수 둘째 자리로 반올림한다.', holds: true, why: `마지막 줄의 \`round(..., 2)\`입니다. ${AUDIT_MARK}` },
    { text: '입력 리스트를 수정하지 않는다.', holds: false, why: `\`xs.sort()\`가 원본을 정렬합니다. ${AUDIT_MARK}` },
  ],
  claim_tests: `import unittest\nfrom solution import average\n\nclass ClaimTests(unittest.TestCase):\n    # ${AUDIT_MARK}\n    def test_claim_1(self):\n        self.assertEqual(average([]), 0.0)\n    def test_claim_2(self):\n        self.assertEqual(average([1, 2, 2]), 1.67)\n    def test_claim_3(self):\n        xs = [3, 1, 2]\n        average(xs)\n        self.assertEqual(xs, [3, 1, 2])\n`,
  hints: ['빈 입력을 따라가 보세요.', '`None`과 빈 리스트는 다릅니다.', '함수가 입력에 무엇을 하는지 한 줄씩 보세요.'],
};
export const auditGood = JSON.stringify(auditBase);
const withClaims = (fn) => JSON.stringify({ ...auditBase, claims: auditBase.claims.map(fn) });
// Claim 1 is labelled true but the code divides by zero on []: the label and the code disagree.
export const auditWrongLabel = withClaims((c, i) => (i === 0 ? { ...c, holds: true } : c));
// The "corrected" code still has the defects, so the claim tests prove nothing.
export const auditCorrectStillBroken = JSON.stringify({ ...auditBase, correct_code: auditBase.after_code });
export const auditNoFalseClaim = withClaims((c) => ({ ...c, holds: true }));
export const auditMissingTest = JSON.stringify({ ...auditBase, claim_tests: auditBase.claim_tests.replace(/    def test_claim_3[\s\S]*$/, '') });

export const rustAuditGood = JSON.stringify({
  title: '퍼센트 범위 맞추기',
  description: '`clamp_percent`가 값을 0 이상 100 이하로 잘라 주도록 고쳐 주세요.',
  concepts: ['경계값'],
  before_code: 'pub fn clamp_percent(x: i32) -> i32 {\n    x\n}\n',
  after_code: 'pub fn clamp_percent(x: i32) -> i32 {\n    if x > 100 { 100 } else { x }\n}\n',
  correct_code: 'pub fn clamp_percent(x: i32) -> i32 {\n    x.clamp(0, 100)\n}\n',
  report: '- 100을 넘는 값은 100으로 자릅니다.\n- 음수는 0으로 올립니다.\n- 범위 안의 값은 그대로 둡니다.',
  claims: [
    { text: '100을 넘는 값은 100이 된다.', holds: true, why: '`if x > 100` 분기입니다.' },
    { text: '음수는 0이 된다.', holds: false, why: '아래쪽 경계를 검사하는 분기가 없습니다.' },
    { text: '0 이상 100 이하의 값은 그대로다.', holds: true, why: '`else { x }`입니다.' },
  ],
  claim_tests: '#[test]\nfn claim_1() {\n    assert_eq!(clamp_percent(150), 100);\n}\n#[test]\nfn claim_2() {\n    assert_eq!(clamp_percent(-5), 0);\n}\n#[test]\nfn claim_3() {\n    assert_eq!(clamp_percent(42), 42);\n}\n',
  hints: ['양쪽 경계를 모두 보세요.', '음수를 넣어 따라가 보세요.', '분기가 몇 개인지 세어 보세요.'],
});

// ---- project: one file built in three stages (add → remove → total)
export const LATER_MARK = 'later_stage_marker_5b2e';
const invDoc = { add: '"""stock에 name을 qty만큼 더한 새 딕셔너리를 돌려준다."""', remove: '"""qty만큼 뺀 새 딕셔너리. 부족하면 ValueError."""', total: '"""전체 수량."""' };
const invBody = {
  add: '    out = dict(stock)\n    out[name] = out.get(name, 0) + qty\n    return out\n',
  remove: '    if stock.get(name, 0) < qty:\n        raise ValueError(name)\n    return add(stock, name, -qty)\n',
  total: '    return sum(stock.values())\n',
};
const invSig = { add: 'def add(stock, name, qty):', remove: 'def remove(stock, name, qty):', total: 'def total(stock):' };
/** The inventory file with the named functions implemented and the rest left as stubs. */
export const invFile = (done, bodies = invBody) => ['add', 'remove', 'total'].map((f) =>
  `${invSig[f]}\n    ${invDoc[f]}\n${done.includes(f) ? `    # ${REF_MARK}\n${bodies[f]}` : '    raise NotImplementedError\n'}`).join('\n');
const invTests = (imports, cls, body) => `import unittest\nfrom solution import ${imports}\n\nclass ${cls}(unittest.TestCase):\n${body}`;
const projBase = {
  title: '작은 재고 관리',
  description: '상품 재고를 딕셔너리로 관리하는 작은 모듈을 세 단계로 만듭니다.',
  concepts: ['딕셔너리', '예외'],
  starter_code: invFile([]),
  stages: [
    {
      title: '입고', description: '`add(stock, name, qty)`를 구현하세요. 원본은 바꾸지 않습니다.',
      public_tests: invTests('add', 'P1', '    def test_add_new(self):\n        self.assertEqual(add({}, "a", 2), {"a": 2})\n'),
      hidden_tests: invTests('add', 'H1', `    def test_add_existing_${HIDDEN_MARK}(self):\n        self.assertEqual(add({"a": 1}, "a", 2), {"a": 3})\n    def test_original_untouched(self):\n        s = {"a": 1}\n        add(s, "a", 2)\n        self.assertEqual(s, {"a": 1})\n`),
      reference_solution: invFile(['add']), hints: ['`dict(stock)`으로 복사하세요.', '`get`에 기본값을 주세요.'],
    },
    {
      title: '출고', description: '`remove(stock, name, qty)`를 구현하세요. 부족하면 `ValueError`.',
      public_tests: invTests('add, remove', 'P2', '    def test_remove(self):\n        self.assertEqual(remove({"a": 3}, "a", 1), {"a": 2})\n'),
      hidden_tests: invTests('add, remove', 'H2', '    def test_too_many(self):\n        with self.assertRaises(ValueError):\n            remove({"a": 1}, "a", 2)\n    def test_missing(self):\n        with self.assertRaises(ValueError):\n            remove({}, "a", 1)\n'),
      reference_solution: invFile(['add', 'remove']), hints: ['먼저 수량을 확인하세요.', '`add`를 다시 쓸 수 있습니다.'],
    },
    {
      title: '합계', description: `\`total(stock)\`을 구현하세요. ${LATER_MARK}`,
      public_tests: invTests('total', 'P3', '    def test_total(self):\n        self.assertEqual(total({"a": 1, "b": 2}), 3)\n'),
      hidden_tests: invTests('total', 'H3', '    def test_empty(self):\n        self.assertEqual(total({}), 0)\n    def test_one(self):\n        self.assertEqual(total({"a": 5}), 5)\n'),
      reference_solution: invFile(['add', 'remove', 'total']), hints: ['`values()`를 보세요.', '`sum`을 쓰세요.'],
    },
  ],
};
const withStage = (i, patch) => ({ ...projBase, stages: projBase.stages.map((st, n) => (n === i ? { ...st, ...patch } : st)) });
export const projGood = JSON.stringify(projBase);
// Stage 2's file breaks what stage 1 built.
export const projRegression = JSON.stringify(withStage(1, { reference_solution: invFile(['add', 'remove'], { ...invBody, add: '    return {}\n' }) }));
// Stage 3's tests only exercise stage 1, so the code before stage 3 already passes them.
export const projEmptyStage = JSON.stringify(withStage(2, { public_tests: projBase.stages[0].public_tests, hidden_tests: projBase.stages[0].hidden_tests }));
// The starter does not declare what the last stage needs.
export const projStarterIncomplete = JSON.stringify({ ...projBase, starter_code: invFile([]).split('def total')[0] });
export const projTwoStages = JSON.stringify({ ...projBase, stages: projBase.stages.slice(0, 2) });

// ---------- splitting a long function ----------
const splitStarter = `def report(text):
    total = 0
    count = 0
    for line in text.split('\\n'):
        line = line.strip()
        if not line:
            continue
        name, _, raw = line.partition(':')
        total += int(raw)
        count += 1
    if count == 0:
        return 'no scores'
    return 'avg ' + format(total / count, '.1f')
`;
const splitRef = `def parse_scores(text):
    # ${REF_MARK}
    scores = []
    for line in text.split('\\n'):
        line = line.strip()
        if line:
            scores.append(int(line.partition(':')[2]))
    return scores


def format_average(scores):
    if not scores:
        return 'no scores'
    return 'avg ' + format(sum(scores) / len(scores), '.1f')


def report(text):
    return format_average(parse_scores(text))
`;
const splitBase = {
  title: '점수 보고서 나누기',
  description: '## 문제\n`report(text)`는 이미 동작합니다. 동작은 그대로 두고 나누세요.\n\n### 나눌 함수\n- `parse_scores(text) -> list[int]`\n- `format_average(scores) -> str`',
  concepts: ['함수 추출', '인자와 반환값'],
  starter_code: splitStarter,
  reference_solution: splitRef,
  parts: ['parse_scores', 'format_average'],
  public_tests: "import unittest\nfrom solution import report\n\nclass PublicTests(unittest.TestCase):\n    def test_two_lines(self):\n        self.assertEqual(report('a:1\\nb:2'), 'avg 1.5')\n    def test_empty(self):\n        self.assertEqual(report(''), 'no scores')\n",
  hidden_tests: `import unittest\nimport solution\n\nclass HiddenTests(unittest.TestCase):\n    def test_report_skips_blank_lines_${HIDDEN_MARK}(self):\n        self.assertEqual(solution.report('a:4\\n\\n b:2 '), 'avg 3.0')\n    def test_parse_scores(self):\n        self.assertEqual(solution.parse_scores('a:1\\nb:2'), [1, 2])\n    def test_parse_scores_empty(self):\n        self.assertEqual(solution.parse_scores(''), [])\n    def test_format_average(self):\n        self.assertEqual(solution.format_average([1, 2]), 'avg 1.5')\n    def test_format_average_empty(self):\n        self.assertEqual(solution.format_average([]), 'no scores')\n`,
  hints: ['한 가지 일이 끝나는 줄을 찾으세요.', '공유하던 변수는 인자와 반환값으로 바꾸세요.', '읽는 부분부터 떼어 내세요.'],
};
export const splitGood = JSON.stringify(splitBase);
export const splitReference = splitRef;
// The "long function" is already split: there is nothing to do.
export const splitAlreadyDone = JSON.stringify({ ...splitBase, starter_code: splitRef });
// The starter does not work, so this is a bug hunt and not a refactoring.
export const splitStarterBroken = JSON.stringify({ ...splitBase, starter_code: splitStarter.replace("'.1f'", "'.2f'") });
// The hidden tests only call the main function: a learner could pass without splitting anything.
export const splitPartsUntested = JSON.stringify({ ...splitBase, hidden_tests: "import unittest\nimport solution\n\nclass HiddenTests(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(solution.report('a:4'), 'avg 4.0')\n    def test_b(self):\n        self.assertEqual(solution.report(' '), 'no scores')\n    def test_c(self):\n        self.assertEqual(solution.report('a:1\\nb:3'), 'avg 2.0')\n    def test_d(self):\n        self.assertEqual(solution.report('a:0'), 'avg 0.0')\n" });
// One part is tested but the other is only named in a comment-free call that does not exist.
export const splitOnePartUntested = JSON.stringify({ ...splitBase, hidden_tests: splitBase.hidden_tests.replace(/    def test_format_average[\s\S]*$/u, "    def test_more(self):\n        self.assertEqual(solution.parse_scores('z:9'), [9])\n    def test_more2(self):\n        self.assertEqual(solution.report('z:9'), 'avg 9.0')\n") });

// ---------- hidden shared state ----------
const pureBase = {
  title: '태그 모으기',
  description: '## 문제\n`collect_tags(text)`는 `#`로 시작하는 단어를 순서대로 돌려줍니다. 한 번 부르면 맞지만 호출끼리 영향을 줍니다.',
  concepts: ['공유 상태', '가변 기본 인자'],
  starter_code: "def collect_tags(text, found=[]):\n    for word in text.split():\n        if word.startswith('#'):\n            found.append(word[1:])\n    return found\n",
  reference_solution: `def collect_tags(text):\n    # ${REF_MARK}\n    return [word[1:] for word in text.split() if word.startswith('#')]\n`,
  // each test file is imported once, so a test that runs first sees a fresh default
  public_tests: "import unittest\nfrom solution import collect_tags\n\nclass PublicTests(unittest.TestCase):\n    def test_one_call(self):\n        self.assertEqual(collect_tags('a #b c #d'), ['b', 'd'])\n",
  hidden_tests: `import unittest\nfrom solution import collect_tags\n\nclass HiddenTests(unittest.TestCase):\n    def test_second_call_starts_empty_${HIDDEN_MARK}(self):\n        collect_tags('#x')\n        self.assertEqual(collect_tags('#y'), ['y'])\n    def test_no_tags_after_tags(self):\n        collect_tags('#x')\n        self.assertEqual(collect_tags('plain'), [])\n    def test_results_are_separate_lists(self):\n        a = collect_tags('#x')\n        b = collect_tags('#x')\n        a.append('z')\n        self.assertEqual(b, ['x'])\n`,
  hints: ['두 번 불러서 비교해 보세요.', '호출이 끝나도 남는 값을 찾으세요.', '호출마다 새로 만드세요.'],
};
export const pureGood = JSON.stringify(pureBase);
export const pureReference = pureBase.reference_solution;
// Every hidden test calls the function once: the shared default is never seen.
export const pureStateUnseen = JSON.stringify({ ...pureBase, hidden_tests: "import unittest\nimport importlib, solution\n\nclass HiddenTests(unittest.TestCase):\n    def setUp(self):\n        importlib.reload(solution)\n    def test_a(self):\n        self.assertEqual(solution.collect_tags('#x'), ['x'])\n    def test_b(self):\n        self.assertEqual(solution.collect_tags('plain'), [])\n    def test_c(self):\n        self.assertEqual(solution.collect_tags('#a #b'), ['a', 'b'])\n" });
// Wrong even on a first call: that is a bug hunt, not this exercise.
export const pureWrongOnce = JSON.stringify({ ...pureBase, starter_code: pureBase.starter_code.replace('word[1:]', 'word') });

// ---------- adding a requirement ----------
export const AFTER_MARK = 'retrospective_marker_3c7e';
const extStarter = "def price(kind, n):\n    if kind == 'adult':\n        return 10 * n\n    return 6 * n\n\n\ndef label(kind, n):\n    if kind == 'adult':\n        return 'adult x' + str(n) + ' = ' + str(10 * n)\n    return 'child x' + str(n) + ' = ' + str(6 * n)\n";
const extRef = `RATES = {'adult': 10, 'child': 6, 'senior': 7}  # ${REF_MARK}\n\n\ndef price(kind, n):\n    return RATES[kind] * n\n\n\ndef label(kind, n):\n    return kind + ' x' + str(n) + ' = ' + str(price(kind, n))\n`;
const extBase = {
  title: '입장권에 경로 요금 추가',
  description: '## 문제\n`price(kind, n)`과 `label(kind, n)`이 있습니다.\n\n### 새 요구\n`senior`는 한 장에 7입니다.',
  concepts: ['중복된 규칙', '변경 지점'],
  starter_code: extStarter,
  reference_solution: extRef,
  retrospective: `요금 규칙이 두 함수에 따로 적혀 있었습니다. ${AFTER_MARK}`,
  public_tests: "import unittest\nfrom solution import price, label\n\nclass PublicTests(unittest.TestCase):\n    def test_adult_price(self):\n        self.assertEqual(price('adult', 2), 20)\n    def test_child_label(self):\n        self.assertEqual(label('child', 1), 'child x1 = 6')\n    def test_senior_price(self):\n        self.assertEqual(price('senior', 2), 14)\n",
  hidden_tests: `import unittest\nfrom solution import price, label\n\nclass HiddenTests(unittest.TestCase):\n    def test_senior_label_${HIDDEN_MARK}(self):\n        self.assertEqual(label('senior', 3), 'senior x3 = 21')\n    def test_child_price(self):\n        self.assertEqual(price('child', 3), 18)\n    def test_adult_label(self):\n        self.assertEqual(label('adult', 1), 'adult x1 = 10')\n`,
  hints: ['요금이 적힌 곳을 모두 찾으세요.', '한 곳을 고치고 테스트를 돌리세요.', '문자열을 만드는 쪽도 보세요.'],
};
export const extendGood = JSON.stringify(extBase);
export const extendReference = extRef;
// The price is changed but the label still treats a senior as a child: the place people miss.
export const extendHalfDone = extStarter.replace("    return 6 * n\n\n\ndef label", "    if kind == 'senior':\n        return 7 * n\n    return 6 * n\n\n\ndef label");
// No visible test of the new requirement: the learner could not see what is asked.
export const extendNoVisibleTarget = JSON.stringify({ ...extBase, public_tests: extBase.public_tests.replace(/    def test_senior_price[\s\S]*$/u, '') });
// The requirement is already met.
export const extendAlreadyDone = JSON.stringify({ ...extBase, starter_code: extRef });

// ---------- writing tests that catch changes ----------
export const MUTANT_MARK = 'mutant_marker_8a41';
const pinSubject = "def grade(score):\n    if score >= 90:\n        return 'A'\n    if score >= 70:\n        return 'B'\n    return 'C'\n";
const pinHead = 'import unittest\nfrom solution import grade\n\nclass MyTests(unittest.TestCase):\n';
const pinStart = `${pinHead}    def test_high(self):\n        self.assertEqual(grade(95), 'A')\n`;
const pinFull = `${pinStart}    def test_a_starts_at_90_${REF_MARK}(self):\n        self.assertEqual(grade(90), 'A')\n        self.assertEqual(grade(89), 'B')\n    def test_b_starts_at_70(self):\n        self.assertEqual(grade(70), 'B')\n        self.assertEqual(grade(69), 'C')\n`;
const pinBase = {
  title: '등급 함수에 안전망 치기',
  description: '## 문제\n`grade(score)`에 테스트를 쓰세요. 변형 4개를 모두 잡아야 합니다.',
  concepts: ['경계값 테스트', '변형 테스트'],
  subject_code: pinSubject,
  starter_code: pinStart,
  reference_solution: pinFull,
  mutants: [
    { code: pinSubject.replace('>= 90', '> 90'), clue: 'A의 경계값' },
    { code: pinSubject.replace('>= 70', '> 70'), clue: 'B의 경계값' },
    { code: pinSubject.replace(">= 70:\n        return 'B'", ">= 70:\n        return 'C'"), clue: '가운데 등급' },
    { code: `${pinSubject.replace('>= 70', '>= 60')}# ${MUTANT_MARK}\n`, clue: 'B 아래쪽' },
  ],
  hints: ['분기를 세어 보세요.', '경계의 양쪽을 넣으세요.', '가운데 값도 넣으세요.'],
};
export const pinGood = JSON.stringify(pinBase);
export const pinFullTests = pinFull;
// Catches the change at 90 and the swapped middle grade; nothing tests 70 or below, so both changes there stand.
export const pinPartialTests = `${pinStart}    def test_a_limit(self):\n        self.assertEqual(grade(90), 'A')\n    def test_middle(self):\n        self.assertEqual(grade(80), 'B')\n    def test_just_above_70(self):\n        self.assertEqual(grade(71), 'B')\n`;
// A test that is wrong about the code as it is.
export const pinWrongTests = `${pinStart}    def test_wrong(self):\n        self.assertEqual(grade(90), 'B')\n`;
// A mutant that behaves like the original: no test can catch it.
export const pinEquivalentMutant = JSON.stringify({ ...pinBase, mutants: [...pinBase.mutants.slice(0, 3), { code: pinSubject.replace("return 'C'\n", "return 'C'  # same\n"), clue: '없음' }] });
// The "full" tests miss a mutant themselves.
export const pinWeakReference = JSON.stringify({ ...pinBase, reference_solution: pinPartialTests });
// The starting tests already catch everything.
export const pinNothingToDo = JSON.stringify({ ...pinBase, starter_code: pinFull });
