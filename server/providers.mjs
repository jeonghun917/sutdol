// Talks to the learner's own subscription through the CLI they are logged in to.
// Nothing here holds a key: `claude -p`, `agy`, and `codex exec` use the login already on this machine.
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, probe, killTree } from './proc.mjs';

const IS_WIN = process.platform === 'win32';
// On Windows the CLIs are often .cmd shims, which Node only starts through a shell.
// Every argument below is therefore a plain token; prompts go through stdin, never argv.
const needsShell = (cmd) => IS_WIN && !/\.exe$/i.test(cmd);
const AI_LIMIT_MS = Number(process.env.SUTDOL_AI_LIMIT_MS || 6 * 60_000);
const MODEL_RE = /^[\w.:\-[\]]{1,80}$/;
const LOGIN_OUTPUT_CAP = 32 * 1024;
const LOGIN_LIMIT_MS = () => Number(process.env.SUTDOL_LOGIN_LIMIT_MS || 5 * 60_000);

const BIN_ENV = {
  claude: 'SUTDOL_CLAUDE_BIN',
  agy: 'SUTDOL_AGY_BIN',
  codex: 'SUTDOL_CODEX_BIN',
};
const extraArgs = (name) => (process.env[name] || '').split(/\s+/).filter(Boolean);

const agyFallbackPath = () => (IS_WIN
  ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
  : join(homedir(), '.local', 'bin', 'agy'));

const canRunFile = (path) => access(path, IS_WIN ? constants.F_OK : constants.X_OK).then(() => true, () => false);

export const PROVIDERS = {
  claude: {
    label: 'Claude Code',
    install: 'https://claude.com/claude-code 설치 후 터미널에서 `claude`를 한 번 실행해 로그인하세요.',
    supportsCodeMode: false,
  },
  agy: {
    label: 'Antigravity',
    install: IS_WIN
      ? 'PowerShell에서 `irm https://antigravity.google/cli/install.ps1 | iex` 로 설치하세요.'
      : '터미널에서 `curl -fsSL https://antigravity.google/cli/install.sh | bash` 로 설치하세요.',
    supportsCodeMode: true,
  },
  codex: {
    label: 'Codex',
    install: '`npm i -g @openai/codex` 설치 후 로그인하세요.',
    supportsCodeMode: true,
  },
};

const stripAnsi = (text) => String(text || '')
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  .replace(/\r\n/g, '\n')
  .replace(/\r/g, '\n');

const extractEmail = (text) => /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(text)?.[0] || null;

function extractUrl(text) {
  const matches = text.match(/https:\/\/[^\s"'<>)\]]+/g);
  if (!matches || !matches.length) return null;
  return matches[matches.length - 1].replace(/[.,;:!?]+$/, '');
}

async function resolveBin(provider) {
  const override = process.env[BIN_ENV[provider]];
  if (override) {
    const shell = needsShell(override);
    const version = await probe(override, ['--version'], /./, shell);
    return version ? { cmd: override, shell, version } : null;
  }
  const defaultShell = needsShell(provider);
  const version = await probe(provider, ['--version'], /./, defaultShell);
  if (version) return { cmd: provider, shell: defaultShell, version };
  if (provider === 'agy') {
    const fallback = agyFallbackPath();
    if (await canRunFile(fallback)) {
      const shell = needsShell(fallback);
      const fbVersion = await probe(fallback, ['--version'], /./, shell);
      if (fbVersion) return { cmd: fallback, shell, version: fbVersion };
    }
  }
  return null;
}

export async function locateBin(provider) {
  const override = process.env[BIN_ENV[provider]];
  if (override) return { cmd: override, shell: needsShell(override) };
  if (provider === 'agy') {
    const defaultShell = needsShell('agy');
    const version = await probe('agy', ['--version'], /./, defaultShell);
    if (version) return { cmd: 'agy', shell: defaultShell };
    const fallback = agyFallbackPath();
    if (await canRunFile(fallback)) return { cmd: fallback, shell: needsShell(fallback) };
  }
  return { cmd: provider, shell: needsShell(provider) };
}

async function checkAuth(provider, bin) {
  if (provider === 'claude') {
    const r = await run(bin.cmd, ['auth', 'status', '--json'], { timeoutMs: 10_000, shell: bin.shell });
    try {
      const out = JSON.parse(r.stdout);
      if (typeof out?.loggedIn === 'boolean') {
        return { loggedIn: out.loggedIn, account: out.loggedIn ? (out.email || null) : null };
      }
    } catch { /* fall through */ }
    return { loggedIn: null, account: null };
  }
  if (provider === 'agy') {
    const r = await run(bin.cmd, ['login', '--status'], { timeoutMs: 10_000, shell: bin.shell });
    const text = stripAnsi(`${r.stdout}\n${r.stderr}`);
    if (r.code === 0) return { loggedIn: true, account: extractEmail(text) };
    if (r.code === 1 && !/unknown (command|flag|subcommand)/i.test(text)) return { loggedIn: false, account: null };
    return { loggedIn: null, account: null };
  }
  if (provider === 'codex') {
    const r = await run(bin.cmd, ['login', 'status'], { timeoutMs: 10_000, shell: bin.shell });
    const text = stripAnsi(`${r.stdout}\n${r.stderr}`);
    if (r.code === 0) return { loggedIn: true, account: extractEmail(text) };
    if (r.code === 1 && !/unknown (command|flag|subcommand)|unrecognized/i.test(text)) return { loggedIn: false, account: null };
    return { loggedIn: null, account: null };
  }
  return { loggedIn: null, account: null };
}

export async function providerStatus() {
  const entries = await Promise.all(Object.keys(PROVIDERS).map(async (key) => {
    const bin = await resolveBin(key);
    if (!bin) {
      return [key, { ...PROVIDERS[key], available: false, version: null, loggedIn: false, account: null }];
    }
    const auth = await checkAuth(key, bin);
    return [key, { ...PROVIDERS[key], available: true, version: bin.version, ...auth }];
  }));
  return Object.fromEntries(entries);
}

const tail = (s, n = 1500) => (s.length > n ? '…' + s.slice(-n) : s);

function failure(provider, r, detail) {
  if (r.spawnError || r.code === 127 || /not recognized as an internal|command not found|ENOENT/.test(r.stderr)) {
    return new Error(`${PROVIDERS[provider].label} CLI를 실행하지 못했습니다. ${PROVIDERS[provider].install}`);
  }
  if (r.timedOut) return new Error(`${PROVIDERS[provider].label} 응답이 ${Math.round(AI_LIMIT_MS / 60000)}분 안에 오지 않았습니다.`);
  return new Error(`${PROVIDERS[provider].label} 호출 실패 (종료 코드 ${r.code}): ${tail((detail || r.stderr || r.stdout).trim())}`);
}

async function askClaude(prompt, model, cwd, bin) {
  const args = [
    '-p', '--output-format', 'json',
    '--tools', bin.shell ? '""' : '', // text only: the tutor never touches files
    '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config',
    ...(model ? ['--model', model] : []),
    ...extraArgs('SUTDOL_CLAUDE_ARGS'),
  ];
  const r = await run(bin.cmd, args, { cwd, input: prompt, timeoutMs: AI_LIMIT_MS, shell: bin.shell });
  let out;
  try { out = JSON.parse(r.stdout); } catch { throw failure('claude', r); }
  if (out.is_error || typeof out.result !== 'string') {
    const detail = typeof out.result === 'string' ? out.result : out.result == null ? r.stderr : JSON.stringify(out.result);
    throw failure('claude', r, detail);
  }
  return out.result;
}

const AGY_SETTINGS = {
  agentMode: '',
  toolPermission: 'strict',
  permissions: {
    deny: [
      'read_file(*)',
      'write_file(*)',
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'mcp(*)',
    ],
  },
};

async function askAgy(prompt, model, cwd, bin) {
  const workDir = join(cwd, 'work');
  await mkdir(workDir);
  await writeFile(join(cwd, 'settings.json'), JSON.stringify(AGY_SETTINGS, null, 2));
  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--disable-slash-commands',
    '--settings', '../settings.json',
    ...(model ? ['--model', model] : []),
    ...extraArgs('SUTDOL_AGY_ARGS'),
  ];
  const input = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
  const r = await run(bin.cmd, args, { cwd: workDir, input, timeoutMs: AI_LIMIT_MS, shell: bin.shell });
  let res = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    if (obj?.event === 'result' && obj.result && typeof obj.result === 'object') res = obj.result;
    else if (typeof obj?.status === 'string' && ('response' in obj || 'error' in obj)) res = obj;
  }
  if (!res) throw failure('agy', r);
  if (r.code !== 0 || res.status !== 'SUCCESS' || typeof res.response !== 'string') {
    const detail = (typeof res.error === 'string' && res.error)
      ? res.error
      : (typeof res.response === 'string' && res.response)
        ? res.response
        : res.response != null
          ? JSON.stringify(res.response)
          : r.stderr;
    throw failure('agy', r, detail);
  }
  return res.response;
}

async function askCodex(prompt, model, cwd, bin) {
  const args = [
    'exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--color', 'never',
    '-o', 'last-message.txt',
    ...(model ? ['-m', model] : []),
    ...extraArgs('SUTDOL_CODEX_ARGS'),
    '-',
  ];
  const r = await run(bin.cmd, args, { cwd, input: prompt, timeoutMs: AI_LIMIT_MS, shell: bin.shell });
  let text = null;
  try { text = await readFile(join(cwd, 'last-message.txt'), 'utf8'); } catch { /* no reply written */ }
  if (r.code !== 0 || !text || !text.trim()) throw failure('codex', r);
  return text;
}

const ASK_FN = { claude: askClaude, agy: askAgy, codex: askCodex };

/** One prompt in, the model's text out. Runs in an empty directory so no project files or CLAUDE.md leak in. */
export async function ask(provider, prompt, { model } = {}) {
  if (!PROVIDERS[provider]) throw new Error(`알 수 없는 AI: ${provider}`);
  if (model && !MODEL_RE.test(model)) throw new Error('모델 이름에 쓸 수 없는 문자가 있습니다.');
  const bin = await locateBin(provider);
  const cwd = await mkdtemp(join(tmpdir(), 'sutdol-ai-'));
  try {
    return await ASK_FN[provider](prompt, model || '', cwd, bin);
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

const loginArgs = (provider, mode) => {
  if (provider === 'claude') return ['auth', 'login', '--claudeai'];
  if (provider === 'agy') return mode === 'code' ? ['login', '--no-browser'] : ['login'];
  return mode === 'code' ? ['login', '--device-auth'] : ['login'];
};
const logoutArgs = (provider) => (provider === 'claude' ? ['auth', 'logout'] : ['logout']);

const httpError = (status, message) => Object.assign(new Error(message), { status });

export function createAuthManager({ onChange } = {}) {
  const sessions = new Map();

  const snapshot = (rec) => ({
    id: rec.id,
    provider: rec.provider,
    mode: rec.mode,
    status: rec.status,
    url: rec.url,
    output: rec.output,
    needsCode: rec.needsCode,
    error: rec.error,
    startedAt: rec.startedAt,
    finishedAt: rec.finishedAt,
  });

  const get = (provider) => (sessions.has(provider) ? snapshot(sessions.get(provider)) : { provider, status: 'idle' });
  const all = () => Object.fromEntries(Object.keys(PROVIDERS).map((k) => [k, get(k)]));

  function cancel(provider) {
    const rec = sessions.get(provider);
    if (rec && rec.status === 'running') {
      rec.cancelled = true;
      clearTimeout(rec.timer);
      rec.status = 'cancelled';
      rec.finishedAt = new Date().toISOString();
      if (rec.child) {
        try { rec.child.stdin?.destroy(); } catch { /* ignore */ }
        killTree(rec.child);
      }
      onChange?.();
    }
    return get(provider);
  }

  async function start(provider, { mode = 'browser' } = {}) {
    if (!PROVIDERS[provider]) throw httpError(400, `알 수 없는 AI: ${provider}`);
    if (mode !== 'browser' && mode !== 'code') throw httpError(400, '알 수 없는 로그인 방식입니다.');
    const effectiveMode = provider === 'claude' ? 'browser' : mode;
    const existing = sessions.get(provider);
    if (existing?.status === 'running') {
      if (existing.mode === effectiveMode) return snapshot(existing);
      cancel(provider);
    }
    const bin = await resolveBin(provider);
    if (!bin) throw httpError(400, `${PROVIDERS[provider].label} CLI를 찾지 못했습니다. ${PROVIDERS[provider].install}`);

    const rec = {
      id: randomBytes(6).toString('hex'),
      provider,
      mode: effectiveMode,
      status: 'running',
      url: null,
      raw: '',
      output: '',
      needsCode: effectiveMode === 'code',
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      cancelled: false,
      timedOut: false,
      child: null,
      timer: null,
    };
    sessions.set(provider, rec);

    let child;
    try {
      child = spawn(bin.cmd, loginArgs(provider, effectiveMode), {
        detached: !IS_WIN,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: bin.shell,
      });
    } catch (e) {
      rec.status = 'error';
      rec.error = e.message || String(e);
      rec.finishedAt = new Date().toISOString();
      onChange?.();
      return snapshot(rec);
    }
    rec.child = child;

    const append = (chunk) => {
      if (rec.raw.length >= LOGIN_OUTPUT_CAP) return;
      rec.raw = (rec.raw + chunk).slice(0, LOGIN_OUTPUT_CAP);
      rec.output = stripAnsi(rec.raw);
      const found = extractUrl(rec.output);
      if (found) rec.url = found;
      if (!rec.needsCode && /paste|code|인증|입력|device|enter/i.test(rec.output)) rec.needsCode = true;
    };
    child.stdout.setEncoding('utf8').on('data', append);
    child.stderr.setEncoding('utf8').on('data', append);
    child.stdin.on('error', () => { /* child exited before stdin write */ });

    const limitMs = LOGIN_LIMIT_MS();
    rec.timer = setTimeout(() => {
      if (rec.status !== 'running') return;
      rec.timedOut = true;
      killTree(child);
    }, limitMs);
    rec.timer.unref?.();

    const finish = (code, spawnError) => {
      if (rec.status !== 'running') return;
      clearTimeout(rec.timer);
      rec.finishedAt = new Date().toISOString();
      if (rec.cancelled) {
        rec.status = 'cancelled';
      } else if (rec.timedOut) {
        rec.status = 'error';
        rec.error = '로그인 시간이 초과되었습니다. 다시 시도해 주세요.';
      } else if (spawnError) {
        rec.status = 'error';
        rec.error = spawnError;
      } else if (code === 0) {
        rec.status = 'done';
      } else {
        rec.status = 'error';
        rec.error = tail(rec.output.trim(), 800) || `로그인에 실패했습니다 (종료 코드 ${code}).`;
      }
      onChange?.();
    };
    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code) => finish(code));
    return snapshot(rec);
  }

  function sendInput(provider, code) {
    if (!PROVIDERS[provider]) throw httpError(400, `알 수 없는 AI: ${provider}`);
    const rec = sessions.get(provider);
    if (!rec || rec.status !== 'running' || !rec.child?.stdin || rec.child.stdin.destroyed) {
      throw httpError(400, '진행 중인 로그인 세션이 없습니다.');
    }
    const clean = String(code ?? '').replace(/[\r\n]+/g, '').trim();
    if (!clean) throw httpError(400, '인증 코드를 입력하세요.');
    if (clean.length > 512) throw httpError(400, '인증 코드가 너무 깁니다.');
    rec.child.stdin.write(clean + '\n');
    return snapshot(rec);
  }

  async function logout(provider) {
    if (!PROVIDERS[provider]) throw httpError(400, `알 수 없는 AI: ${provider}`);
    cancel(provider);
    const bin = await resolveBin(provider);
    if (!bin) throw httpError(400, `${PROVIDERS[provider].label} CLI를 찾지 못했습니다. ${PROVIDERS[provider].install}`);
    const r = await run(bin.cmd, logoutArgs(provider), { timeoutMs: 15_000, shell: bin.shell });
    if (r.code !== 0) {
      const detail = stripAnsi(`${r.stderr}\n${r.stdout}`).trim();
      throw new Error(`${PROVIDERS[provider].label} 로그아웃 실패 (종료 코드 ${r.code}): ${tail(detail, 500)}`);
    }
    sessions.delete(provider);
    onChange?.();
    return { ok: true };
  }

  function closeAll() {
    for (const key of sessions.keys()) cancel(key);
  }

  return { start, get, all, sendInput, cancel, logout, closeAll };
}

/** Pull the JSON object out of a reply that may be fenced or have stray prose around it. */
export function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('JSON 객체가 없습니다.');
  return JSON.parse(text.slice(start, end + 1));
}
