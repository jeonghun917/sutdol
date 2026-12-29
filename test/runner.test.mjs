import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.SUTDOL_RUN_LIMIT_MS = '3000';
const { runTests } = await import('../server/runner.mjs');

const by = (r) => Object.fromEntries(r.tests.map((t) => [`${t.group}.${t.name}`, t.status]));

const PY_PUBLIC = `
import unittest
from solution import add
class T(unittest.TestCase):
    def test_small(self):
        self.assertEqual(add(1, 2), 3)
    def test_sub(self):
        for a, b in [(0, 5), (2, 3)]:
            with self.subTest(a=a):
                self.assertEqual(add(a, b), a + b)
`;
const PY_HIDDEN = `
import unittest
from solution import add
class H(unittest.TestCase):
    def test_neg(self):
        self.assertEqual(add(-1, -2), -3)
`;

test('python: correct solution passes every group', async () => {
  const r = await runTests('python', 'def add(a, b):\n    return a + b\n', { public: PY_PUBLIC, hidden: PY_HIDDEN });
  assert.equal(r.ok, true);
  assert.deepEqual(by(r), { 'public.test_small': 'pass', 'public.test_sub': 'pass', 'hidden.test_neg': 'pass' });
});

test('python: wrong answer fails with the assertion in the message, subtest failure counts once', async () => {
  const r = await runTests('python', 'def add(a, b):\n    return a * b\n', { public: PY_PUBLIC, hidden: PY_HIDDEN });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'done');
  assert.deepEqual(by(r), { 'public.test_small': 'fail', 'public.test_sub': 'fail', 'hidden.test_neg': 'fail' });
  assert.equal(r.total, 3);
  assert.match(r.tests[0].message, /AssertionError: 2 != 3/);
  assert.doesNotMatch(r.tests[0].message, /unittest[\\/]case\.py/, 'unittest internals are not shown to the learner');
  assert.match(r.tests[0].message, /File "test_public\.py", line \d+/, 'files are named as the learner knows them, without the temp directory');
  assert.doesNotMatch(JSON.stringify(r), /sutdol-\w{6}/);
});

test('python: exception in the solution is an error, not a pass', async () => {
  const r = await runTests('python', 'def add(a, b):\n    raise ValueError("boom")\n', { public: PY_PUBLIC });
  assert.equal(r.ok, false);
  assert.equal(r.tests[0].status, 'error');
  assert.match(r.tests[0].message, /ValueError: boom/);
});

test('python: syntax error is reported per test file and shows the error', async () => {
  const r = await runTests('python', 'def add(a, b)\n    return a + b\n', { public: PY_PUBLIC, hidden: PY_HIDDEN });
  assert.equal(r.ok, false);
  assert.equal(r.passed, 0);
  assert.deepEqual(by(r), { 'public.(import)': 'error', 'hidden.(import)': 'error' });
  assert.match(r.tests[0].message, /SyntaxError/);
});

test('python: infinite loop times out and names the hung test', async () => {
  const r = await runTests('python', 'def add(a, b):\n    if a < 0:\n        while True: pass\n    return a + b\n', { public: PY_PUBLIC, hidden: PY_HIDDEN });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'timeout');
  assert.deepEqual(by(r), { 'public.test_small': 'pass', 'public.test_sub': 'pass', 'hidden.test_neg': 'timeout' });
});

test('python: prints from the solution come back as output', async () => {
  const r = await runTests('python', 'def add(a, b):\n    print("dbg", a)\n    return a + b\n', { public: PY_PUBLIC });
  assert.equal(r.ok, true);
  assert.match(r.output, /dbg 1/);
});

const RS_PUBLIC = `
#[test]
fn small() { assert_eq!(add(1, 2), 3); }
#[test]
fn zero() { assert_eq!(add(0, 0), 0); }
`;
const RS_HIDDEN = `
#[test]
fn neg() { assert_eq!(add(-1, -2), -3); }
#[test]
#[should_panic]
fn overflow_panics() { add(i32::MAX, 1); }
`;

test('rust: correct solution passes every group, should_panic included', async () => {
  const r = await runTests('rust', 'use std::collections::HashMap;\npub fn add(a: i32, b: i32) -> i32 { a.checked_add(b).unwrap() }\n', { public: RS_PUBLIC, hidden: RS_HIDDEN });
  assert.equal(r.status, 'done', r.output);
  assert.deepEqual(by(r), { 'public.small': 'pass', 'public.zero': 'pass', 'hidden.neg': 'pass', 'hidden.overflow_panics': 'pass' });
  assert.equal(r.ok, true);
});

test('rust: wrong answer fails with left/right in the message', async () => {
  const r = await runTests('rust', 'fn add(a: i32, b: i32) -> i32 { a.checked_mul(b).unwrap() }\n', { public: RS_PUBLIC, hidden: RS_HIDDEN });
  assert.equal(r.ok, false);
  const s = by(r);
  assert.equal(s['public.small'], 'fail');
  assert.equal(s['public.zero'], 'pass');
  assert.equal(s['hidden.neg'], 'fail');
  const small = r.tests.find((t) => t.name === 'small');
  assert.match(small.message, /left: 2/);
  assert.match(small.message, /right: 3/);
  assert.doesNotMatch(small.message, /---- /, 'one failure block must not swallow the next');
});

test('rust: a backtrace setting in the environment does not flood the failure message', async () => {
  const before = process.env.RUST_BACKTRACE;
  process.env.RUST_BACKTRACE = '1';
  try {
    const r = await runTests('rust', 'fn add(a: i32, b: i32) -> i32 { a - b }\n', { public: RS_PUBLIC });
    const small = r.tests.find((t) => t.name === 'small');
    assert.equal(small.status, 'fail');
    assert.match(small.message, /left: -1/);
    assert.doesNotMatch(small.message, /stack backtrace|rustc\/|call_once/);
    assert.ok(small.message.split('\n').length <= 8, small.message);
  } finally {
    if (before === undefined) delete process.env.RUST_BACKTRACE; else process.env.RUST_BACKTRACE = before;
  }
});

test('rust: compile error is reported with the compiler text and the learner file name', async () => {
  const r = await runTests('rust', 'fn add(a: i32, b: i32) -> i32 { a + }\n', { public: RS_PUBLIC });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'compile_error');
  assert.equal(r.total, 0);
  assert.match(r.output, /solution\.rs:1/);
});

test('rust: infinite loop times out, later tests are not_run', async () => {
  const r = await runTests('rust', 'fn add(a: i32, b: i32) -> i32 { if a < 0 { loop {} } a + b }\n', { public: RS_PUBLIC, hidden: 'fn helper() {}\n#[test]\nfn a_neg() { assert_eq!(add(-1, -2), -3); }\n#[test]\nfn b_after() { assert_eq!(add(1, 1), 2); }\n' });
  assert.equal(r.status, 'timeout');
  assert.equal(r.ok, false);
  const s = by(r);
  assert.equal(s['hidden.a_neg'], 'timeout');
  assert.equal(s['hidden.b_after'], 'not_run');
});

test('rust: todo!() starter compiles and fails', async () => {
  const r = await runTests('rust', 'fn add(a: i32, b: i32) -> i32 { todo!() }\n', { public: RS_PUBLIC });
  assert.equal(r.status, 'done', r.output);
  assert.equal(r.passed, 0);
});

test('unknown language is refused', async () => {
  await assert.rejects(runTests('cobol', '', {}), /지원하지 않는 언어/);
});
