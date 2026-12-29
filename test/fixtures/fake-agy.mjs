#!/usr/bin/env node
// Stands in for `agy` (Antigravity CLI): stream-json headless mode + login/logout/status.
// FAKE_AI_DIR holds replies.json, auth.json, auth-script.json, and receives calls.jsonl and auth-calls.jsonl.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const dir = process.env.FAKE_AI_DIR;
const readJson = (name, fallback) => {
  try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { return fallback; }
};
const writeJson = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
const recordAuth = (extra = {}) => appendFileSync(join(dir, 'auth-calls.jsonl'), JSON.stringify({ cli: 'agy', argv, ...extra }) + '\n');

if (argv.includes('--version')) {
  console.log('1.6.3 (fake agy)');
  process.exit(0);
}

if (argv[0] === 'login' && argv.includes('--status')) {
  const auth = readJson('auth.json', {});
  const loggedIn = auth.agy !== false;
  if (loggedIn) {
    console.log(auth.agyAccount ? `Signed in as ${auth.agyAccount}` : 'Signed in');
    process.exit(0);
  }
  console.log('Not signed in');
  process.exit(1);
}

if (argv[0] === 'logout') {
  recordAuth();
  const auth = readJson('auth.json', {});
  auth.agy = false;
  writeJson('auth.json', auth);
  console.log('Signed out');
  process.exit(0);
}

if (argv[0] === 'login') {
  recordAuth();
  const script = readJson('auth-script.json', {});
  const mode = script.mode || (argv.includes('--no-browser') ? 'code' : 'auto');
  const url = script.url || 'https://accounts.google.com/o/oauth2/auth?state=fake-agy';
  const wrap = script.ansi ? `\x1b[36m${url}\x1b[0m` : url;
  console.log(`Open this URL to sign in:\n${wrap}`);
  if (mode === 'fail') {
    console.error(script.error || 'Authentication failed');
    process.exit(1);
  }
  if (mode === 'hang') {
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(1));
    process.stdin.on('close', () => process.exit(1));
    setInterval(() => {}, 60_000);
  } else if (mode === 'code') {
    process.stdout.write('Paste authorization code here: ');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.once('close', () => process.exit(1));
    rl.once('line', (line) => {
      const expected = script.expectCode || 'GOOD-CODE';
      if (line.trim() === expected) {
        const auth = readJson('auth.json', {});
        auth.agy = true;
        writeJson('auth.json', auth);
        console.log('Login successful');
        process.exit(0);
      }
      console.error('Invalid authorization code');
      process.exit(1);
    });
  } else {
    setTimeout(() => {
      const auth = readJson('auth.json', {});
      auth.agy = true;
      writeJson('auth.json', auth);
      console.log('Login successful');
      process.exit(0);
    }, script.delayMs ?? 120);
  }
} else {
  const inIdx = argv.indexOf('--input-format');
  const outIdx = argv.indexOf('--output-format');
  const setIdx = argv.indexOf('--settings');
  if (inIdx === -1 || argv[inIdx + 1] !== 'stream-json'
    || outIdx === -1 || argv[outIdx + 1] !== 'stream-json'
    || !argv.includes('--disable-slash-commands')
    || setIdx === -1 || !argv[setIdx + 1]) {
    console.error('error: unexpected arguments for headless agy');
    process.exit(2);
  }
  const settingsPath = resolve(process.cwd(), argv[setIdx + 1]);
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  const raw = readFileSync(0, 'utf8').trim();
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const msg = JSON.parse(lines[0]);
  if (msg.event !== 'user' || typeof msg.message?.content !== 'string') {
    console.error('error: invalid stream-json input');
    process.exit(1);
  }
  const prompt = msg.message.content;
  const callsFile = join(dir, 'calls.jsonl');
  const n = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).length : 0;
  appendFileSync(callsFile, JSON.stringify({ cli: 'agy', argv, prompt, cwd: process.cwd(), settings }) + '\n');
  const replies = readJson('replies.json', ['']);
  const reply = replies[Math.min(n, replies.length - 1)];
  console.log(JSON.stringify({ event: 'init', conversation_id: 'fake-conv', init: { cwd: process.cwd() } }));
  if (reply === '__FAIL__') {
    console.log(JSON.stringify({
      event: 'result',
      result: { conversation_id: 'fake-conv', status: 'ERROR', response: '', error: 'authentication required: not logged in' },
    }));
    process.exit(1);
  }
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: 'fake-conv', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: typeof reply === 'string' ? reply : '' },
  }));
  console.log(JSON.stringify({
    event: 'result',
    result: { conversation_id: 'fake-conv', status: 'SUCCESS', response: reply },
  }));
}
