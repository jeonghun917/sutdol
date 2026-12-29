// Runs a solution against test files, per language, in a throwaway directory.
// Result shape (same for every language):
//   { ok, status: 'done'|'compile_error'|'timeout'|'error', tests: [{ name, group, status, message }],
//     passed, total, output }
// test.status: 'pass' | 'fail' | 'error' | 'timeout' | 'not_run'
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { run, probe } from './proc.mjs';

const IS_WIN = process.platform === 'win32';
export const RUN_LIMIT_MS = Number(process.env.SUTDOL_RUN_LIMIT_MS || 10_000);
const COMPILE_LIMIT_MS = 120_000;

const PY_RUNNER = `
import sys, json, time, unittest, traceback
out = open(sys.argv[1], "a", encoding="utf-8")
def emit(row):
    out.write(json.dumps(row) + "\\n"); out.flush()
class Result(unittest.TestResult):
    def __init__(self):
        super().__init__(); self.cur = None
    def _failed_import(self, test):
        return type(test).__name__ == "_FailedTest"
    def _name(self, test):
        if self._failed_import(test): return "(import)"
        return getattr(test, "_testMethodName", None) or str(test)
    def _group(self, test):
        if self._failed_import(test): return test._testMethodName
        return type(test).__module__ if hasattr(test, "_testMethodName") else str(test)
    def startTest(self, test):
        super().startTest(test)
        self.cur = {"name": self._name(test), "group": self._group(test), "status": "pass", "message": ""}
        emit({"start": self.cur["name"], "group": self.cur["group"]})
    def _bad(self, test, status, err):
        # _exc_info_to_string drops unittest's own frames, leaving the test line and the learner's code.
        msg = self._exc_info_to_string(err, test) if isinstance(err, tuple) else str(err)
        if self.cur is None:
            emit({"name": str(test), "group": self._group(test), "status": status, "message": msg})
            return
        if self.cur["status"] == "pass": self.cur["status"] = status
        self.cur["message"] += msg
    def addFailure(self, test, err): super().addFailure(test, err); self._bad(test, "fail", err)
    def addError(self, test, err): super().addError(test, err); self._bad(test, "error", err)
    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test); self._bad(test, "fail", "unexpected success")
    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            self._bad(test, "fail" if issubclass(err[0], test.failureException) else "error", err)
    def stopTest(self, test):
        super().stopTest(test)
        if self.cur is not None: emit(self.cur)
        self.cur = None
suite = unittest.TestSuite()
for mod in sys.argv[2:]:
    # loadTestsFromName turns only ImportError into a failed test; a SyntaxError in the
    # solution would otherwise kill the runner with no rows at all.
    try:
        suite.addTests(unittest.defaultTestLoader.loadTestsFromName(mod))
    except BaseException:
        emit({"name": "(import)", "group": mod, "status": "error", "message": traceback.format_exc()})
suite.run(Result())
out.close()
`;

let pythonCmd;
/** The Python 3 launcher on this machine, or null. */
export async function findPython() {
  if (pythonCmd !== undefined) return pythonCmd;
  const candidates = process.env.SUTDOL_PYTHON ? [process.env.SUTDOL_PYTHON] : ['python3', 'python', 'py'];
  for (const c of candidates) {
    if (await probe(c, ['--version'], /Python 3\./)) return (pythonCmd = c);
  }
  return (pythonCmd = null);
}

let rustcOk;
export async function findRustc() {
  if (rustcOk !== undefined) return rustcOk;
  return (rustcOk = (await probe('rustc', ['--version'], /rustc \d/)) ? 'rustc' : null);
}

export async function toolchains() {
  return { python: !!(await findPython()), rust: !!(await findRustc()) };
}

const summarize = (status, tests, output) => {
  const passed = tests.filter((t) => t.status === 'pass').length;
  const total = tests.length;
  return { ok: status === 'done' && total > 0 && passed === total, status, tests, passed, total, output };
};

const clip = (s, n = 6000) => (s.length > n ? s.slice(0, n) + '\n… (잘림)' : s);

async function runPython(dir, code, groups) {
  const py = await findPython();
  if (!py) return summarize('error', [], 'Python 3을 찾지 못했습니다. python3을 설치하거나 SUTDOL_PYTHON을 지정하세요.');
  await writeFile(join(dir, 'solution.py'), code);
  await writeFile(join(dir, '_sutdol_runner.py'), PY_RUNNER);
  const mods = [];
  for (const [group, src] of Object.entries(groups)) {
    await writeFile(join(dir, `test_${group}.py`), src);
    mods.push(`test_${group}`);
  }
  const r = await run(py, ['-B', '_sutdol_runner.py', 'results.jsonl', ...mods], { cwd: dir, timeoutMs: RUN_LIMIT_MS });
  if (r.spawnError) return summarize('error', [], r.spawnError);
  let lines = [];
  try { lines = (await readFile(join(dir, 'results.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* runner died before writing */ }
  const tests = [];
  let open = null;
  for (const row of lines) {
    if (row.start) { open = row; continue; }
    open = null;
    tests.push({
      name: row.name, group: String(row.group).replace(/^test_/, ''),
      status: row.status, message: clip(row.message || ''),
    });
  }
  const output = clip((r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim());
  if (r.timedOut) {
    tests.push({
      name: open ? open.start : '(실행)', group: open ? String(open.group).replace(/^test_/, '') : '',
      status: 'timeout', message: `시간 초과: ${RUN_LIMIT_MS / 1000}초 안에 끝나지 않았습니다. 무한 루프가 없는지 확인하세요.`,
    });
    return summarize('timeout', tests, output);
  }
  if (!tests.length) return summarize('error', [], output || `테스트가 하나도 실행되지 않았습니다 (종료 코드 ${r.code}).`);
  return summarize('done', tests, output);
}

async function runRust(dir, code, groups) {
  if (!(await findRustc())) return summarize('error', [], 'rustc를 찾지 못했습니다. https://rustup.rs 에서 Rust를 설치하세요.');
  await writeFile(join(dir, 'solution.rs'), code);
  let main = '#![allow(dead_code, unused)]\ninclude!("solution.rs");\n';
  for (const [group, src] of Object.entries(groups)) {
    await writeFile(join(dir, `${group}_tests.rs`), src);
    main += `#[cfg(test)] mod ${group}_tests { use super::*; include!("${group}_tests.rs"); }\n`;
  }
  await writeFile(join(dir, 'main.rs'), main);
  const bin = IS_WIN ? 'sutdol_tests.exe' : 'sutdol_tests';
  const c = await run('rustc', ['--edition', '2021', '--test', '--color', 'never', '-C', 'debuginfo=0', '-o', bin, 'main.rs'],
    { cwd: dir, timeoutMs: COMPILE_LIMIT_MS });
  if (c.spawnError) return summarize('error', [], c.spawnError);
  if (c.code !== 0) {
    return summarize('compile_error', [], clip(c.timedOut ? '컴파일 시간 초과' : c.stderr.trim(), 12000));
  }
  const exe = join(dir, bin);
  const listed = await run(exe, ['--list', '--format', 'terse'], { cwd: dir, timeoutMs: 15_000 });
  const names = listed.stdout.split('\n').map((l) => /^(.+): test$/.exec(l.trim())?.[1]).filter(Boolean);
  // A learner's shell may export RUST_BACKTRACE=1; a panic message should stay the few lines that matter.
  const r = await run(exe, ['--test-threads=1', '--color', 'never'], { cwd: dir, timeoutMs: RUN_LIMIT_MS, env: { RUST_BACKTRACE: '0' } });
  const status = new Map();
  for (const m of r.stdout.matchAll(/^test (\S+)(?: - should panic)? \.\.\. (ok|FAILED|ignored)/gm)) status.set(m[1], m[2]);
  const messages = new Map();
  for (const m of r.stdout.matchAll(/^---- (\S+) stdout ----\n([\s\S]*?)(?=\n---- \S+ stdout ----\n|\n\nfailures:\n|$(?![\s\S]))/gm)) {
    messages.set(m[1], m[2].replace(/note: run with `RUST_BACKTRACE=1`.*\n?/g, '').trim());
  }
  // With one thread, the first listed test without a verdict is the one that hung or killed the process.
  let culpritSeen = false;
  const died = !r.timedOut && r.code !== 0 && r.code !== 101;
  const tests = names.map((full) => {
    const [mod, ...rest] = full.split('::');
    const base = { name: rest.join('::') || full, group: mod.replace(/_tests$/, '') };
    const s = status.get(full);
    if (s === 'ok' || s === 'ignored') return { ...base, status: 'pass', message: '' };
    if (s === 'FAILED') return { ...base, status: 'fail', message: clip(messages.get(full) || '') };
    if (!culpritSeen && (r.timedOut || died)) {
      culpritSeen = true;
      if (r.timedOut) return { ...base, status: 'timeout', message: `시간 초과: ${RUN_LIMIT_MS / 1000}초 안에 끝나지 않았습니다. 무한 루프가 없는지 확인하세요.` };
      return { ...base, status: 'error', message: clip(`테스트 도중 프로세스가 죽었습니다 (종료 코드 ${r.code}).\n${r.stderr.trim()}`) };
    }
    return { ...base, status: 'not_run', message: '' };
  });
  const warnings = c.stderr.trim();
  const output = clip(warnings);
  if (r.timedOut) return summarize('timeout', tests, output);
  if (!tests.length) return summarize('error', [], clip((r.stdout + r.stderr).trim()) || '테스트가 하나도 없습니다.');
  return summarize('done', tests, output);
}

export const LANGUAGES = {
  python: { label: 'Python', file: 'solution.py', monaco: 'python', run: runPython },
  rust: { label: 'Rust', file: 'solution.rs', monaco: 'rust', run: runRust },
};

/** groups: { public: source, hidden: source } — any subset. */
export async function runTests(language, code, groups) {
  const lang = LANGUAGES[language];
  if (!lang) throw new Error(`지원하지 않는 언어: ${language}`);
  const dir = await mkdtemp(join(tmpdir(), 'sutdol-'));
  try {
    const result = await lang.run(dir, code, groups);
    // Tracebacks name files by the throwaway directory; show them as the learner knows them.
    const real = await realpath(dir).catch(() => dir);
    const scrub = (text) => [real, dir].reduce((t, d) => t.split(d + sep).join(''), text);
    return { ...result, output: scrub(result.output), tests: result.tests.map((t) => ({ ...t, message: scrub(t.message) })) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
