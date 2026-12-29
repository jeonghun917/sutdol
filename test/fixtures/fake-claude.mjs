#!/usr/bin/env node
// Stands in for `claude -p --output-format json` and `claude auth status/login/logout`.
// FAKE_AI_DIR holds replies.json (array of strings, served in order; the last repeats) and receives calls.jsonl.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const dir = process.env.FAKE_AI_DIR;
const readJson = (name, fallback) => {
  try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { return fallback; }
};
const writeJson = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
const recordAuth = () => appendFileSync(join(dir, 'auth-calls.jsonl'), JSON.stringify({ cli: 'claude', argv }) + '\n');

if (argv.includes('--version')) { console.log('9.9.9 (fake claude)'); process.exit(0); }

if (argv[0] === 'auth' && argv[1] === 'status') {
  const auth = readJson('auth.json', {});
  const loggedIn = auth.claude !== false;
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none', ...(loggedIn && auth.claudeAccount ? { email: auth.claudeAccount } : {}) }));
  process.exit(loggedIn ? 0 : 1);
}

if (argv[0] === 'auth' && argv[1] === 'logout') {
  recordAuth();
  const auth = readJson('auth.json', {});
  auth.claude = false;
  writeJson('auth.json', auth);
  console.log('Logged out');
  process.exit(0);
}

if (argv[0] === 'auth' && argv[1] === 'login') {
  recordAuth();
  const script = readJson('auth-script.json', {});
  const mode = script.mode || 'auto';
  const url = script.url || 'https://claude.ai/oauth/authorize?code=fake-claude';
  const wrap = script.ansi ? `\x1b[34m${url}\x1b[0m` : url;
  console.log(`Opening browser to sign in…\nIf the browser didn't open, visit:\n${wrap}`);
  if (mode === 'fail') {
    console.error(script.error || 'Login failed');
    process.exit(1);
  }
  if (mode === 'hang') {
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(1));
    process.stdin.on('close', () => process.exit(1));
    setInterval(() => {}, 60_000);
  } else if (mode === 'code') {
    process.stdout.write('Paste code here if prompted > ');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.once('close', () => process.exit(1));
    rl.once('line', (line) => {
      const expected = script.expectCode || 'GOOD-CODE';
      if (line.trim() === expected) {
        const auth = readJson('auth.json', {});
        auth.claude = true;
        writeJson('auth.json', auth);
        console.log('Login successful');
        process.exit(0);
      }
      console.error('Invalid code');
      process.exit(1);
    });
  } else {
    setTimeout(() => {
      const auth = readJson('auth.json', {});
      auth.claude = true;
      writeJson('auth.json', auth);
      console.log('Login successful');
      process.exit(0);
    }, script.delayMs ?? 120);
  }
} else {
  const prompt = readFileSync(0, 'utf8');
  const callsFile = join(dir, 'calls.jsonl');
  const n = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).length : 0;
  appendFileSync(callsFile, JSON.stringify({ cli: 'claude', argv, prompt, cwd: process.cwd() }) + '\n');
  const replies = readJson('replies.json', ['']);
  const reply = replies[Math.min(n, replies.length - 1)];
  if (reply === '__FAIL__') { console.log(JSON.stringify({ is_error: true, result: 'Not logged in · Please run /login' })); process.exit(1); }
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: reply }));
}
