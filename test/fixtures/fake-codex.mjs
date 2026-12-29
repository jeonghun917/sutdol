#!/usr/bin/env node
// Stands in for `codex exec ... -o <file> -` and `codex login/logout`.
import { readFileSync, appendFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const dir = process.env.FAKE_AI_DIR;
const readJson = (name, fallback) => {
  try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { return fallback; }
};
const writeJson = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
const recordAuth = () => appendFileSync(join(dir, 'auth-calls.jsonl'), JSON.stringify({ cli: 'codex', argv }) + '\n');

if (argv.includes('--version')) { console.log('codex-cli 9.9.9 (fake)'); process.exit(0); }

if (argv[0] === 'login' && argv[1] === 'status') {
  const auth = readJson('auth.json', {});
  const loggedIn = auth.codex !== false;
  if (loggedIn) {
    console.log(auth.codexAccount ? `Logged in using ChatGPT (${auth.codexAccount})` : 'Logged in using ChatGPT');
    process.exit(0);
  }
  console.log('Not logged in');
  process.exit(1);
}

if (argv[0] === 'logout') {
  recordAuth();
  const auth = readJson('auth.json', {});
  auth.codex = false;
  writeJson('auth.json', auth);
  console.log('Logged out');
  process.exit(0);
}

if (argv[0] === 'login') {
  recordAuth();
  const script = readJson('auth-script.json', {});
  const mode = script.mode || (argv.includes('--device-auth') ? 'code' : 'auto');
  const url = script.url || 'https://auth.openai.com/device?fake=codex';
  const wrap = script.ansi ? `\x1b[32m${url}\x1b[0m` : url;
  console.log(`Follow this link to sign in:\n${wrap}`);
  if (mode === 'fail') {
    console.error(script.error || 'Codex login failed');
    process.exit(1);
  }
  if (mode === 'hang') {
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(1));
    process.stdin.on('close', () => process.exit(1));
    setInterval(() => {}, 60_000);
  } else if (mode === 'code') {
    process.stdout.write('Enter code to continue: ');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.once('close', () => process.exit(1));
    rl.once('line', (line) => {
      const expected = script.expectCode || 'GOOD-CODE';
      if (line.trim() === expected) {
        const auth = readJson('auth.json', {});
        auth.codex = true;
        writeJson('auth.json', auth);
        console.log('Successfully logged in');
        process.exit(0);
      }
      console.error('Invalid device code');
      process.exit(1);
    });
  } else {
    setTimeout(() => {
      const auth = readJson('auth.json', {});
      auth.codex = true;
      writeJson('auth.json', auth);
      console.log('Successfully logged in');
      process.exit(0);
    }, script.delayMs ?? 120);
  }
} else {
  const prompt = readFileSync(0, 'utf8');
  const callsFile = join(dir, 'calls.jsonl');
  const n = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).length : 0;
  appendFileSync(callsFile, JSON.stringify({ cli: 'codex', argv, prompt, cwd: process.cwd() }) + '\n');
  const replies = readJson('replies.json', ['']);
  const out = argv[argv.indexOf('-o') + 1];
  if (argv[0] !== 'exec' || argv.at(-1) !== '-' || !out) { console.error('error: unexpected argument'); process.exit(2); }
  writeFileSync(out, replies[Math.min(n, replies.length - 1)]);
  console.log('noise on stdout that must not be read as the reply');
}
