// One place that starts child processes: time limit, output cap, whole-tree kill.
import { spawn, spawnSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';
const OUTPUT_CAP = 256 * 1024;

export function killTree(child) {
  if (!child.pid) return;
  if (IS_WIN) {
    try {
      const r = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      if (!r.error && r.status === 0) return;
    } catch { /* fall back to direct kill */ }
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch { /* fall back to direct kill */ }
  }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

/**
 * Run a command to completion. Never rejects: a spawn failure comes back as
 * { code: null, spawnError }. Arguments must be plain tokens: with `shell`
 * (needed for .cmd shims on Windows) they are not quoted.
 */
export function run(cmd, args, { cwd, input, timeoutMs = 10_000, env, shell = false } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd, shell, detached: !IS_WIN, windowsHide: true,
        env: env ? { ...process.env, ...env } : process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: e.message });
      return;
    }
    let stdout = '', stderr = '', timedOut = false, done = false;
    const add = (cur, chunk) => (cur.length >= OUTPUT_CAP ? cur : (cur + chunk).slice(0, OUTPUT_CAP));
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout = add(stdout, d); });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr = add(stderr, d); });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const finish = (code, spawnError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, spawnError });
    };
    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => { /* child exited before reading stdin */ });
    child.stdin.end(input ?? '');
  });
}

/** True when `cmd --version` (or the given args) exits 0 and matches. */
export async function probe(cmd, args = ['--version'], match = /./, shell = false) {
  const r = await run(cmd, args, { timeoutMs: 15_000, shell });
  const text = (r.stdout + r.stderr).trim();
  return r.code === 0 && match.test(text) ? text.split('\n')[0] : null;
}
