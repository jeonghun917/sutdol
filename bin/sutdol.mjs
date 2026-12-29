#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { startServer } from '../server/index.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
if (args.includes('--help') || args.includes('-h')) {
  console.log(`sutdol [--port 4477] [--data <dir>] [--no-open]

Opens a local coding practice page. Problems come from the Claude Code, Antigravity (agy), or Codex CLI
you are logged in to on this computer; grading runs real tests here.`);
  process.exit(0);
}

const port = Number(flag('--port') ?? process.env.PORT ?? 4477);
let app;
try {
  app = await startServer({ port, dataDir: flag('--data'), statusCacheMs: 30_000 });
} catch (e) {
  console.error(e.code === 'EADDRINUSE'
    ? `포트 ${port}가 이미 쓰이고 있습니다. 이미 실행 중이거나, --port 로 다른 포트를 지정하세요.`
    : e.message);
  process.exit(1);
}
console.log(`sutdol: ${app.url}  (데이터: ${app.store.dir})\nCtrl+C로 종료`);

if (!args.includes('--no-open')) {
  const [cmd, cmdArgs] = process.platform === 'darwin' ? ['open', [app.url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', app.url]]
      : ['xdg-open', [app.url]];
  try { spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* no browser opener; the URL is printed */ }
}
