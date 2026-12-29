import { app, BrowserWindow, shell } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PREFERRED_PORT = Number(process.env.PORT || 4477);
const SMOKE = process.env.SUTDOL_SMOKE_EXIT === '1';

let server = null;
let mainWindow = null;

function openExternalIfHttp(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
}

async function startLocalServer() {
  try {
    return await startServer({ port: PREFERRED_PORT, statusCacheMs: 30_000 });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    return startServer({ port: 0, statusCacheMs: 30_000 });
  }
}

async function runSmokeCheck(win) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const res = await win.webContents.executeJavaScript(`(() => ({
      ready: window.sutdolReady === true,
      title: document.title,
      workbench: !!document.querySelector('#workbench'),
      view: !!(document.querySelector('#editor-area:not([hidden])') || document.querySelector('#welcome:not([hidden])')),
    }))()`).catch(() => null);
    if (res?.ready) {
      if (res.title !== '숫돌' || !res.workbench || !res.view) {
        console.error('DESKTOP_SMOKE_FAIL', JSON.stringify(res));
        await closeServer();
        app.exit(1);
        return;
      }
      console.log('DESKTOP_SMOKE_OK');
      await closeServer();
      app.exit(0);
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  console.error('DESKTOP_SMOKE_FAIL timed out waiting for sutdolReady');
  await closeServer();
  app.exit(1);
}

async function closeServer() {
  if (!server) return;
  const s = server;
  server = null;
  await s.close().catch(() => {});
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 920,
    minHeight: 620,
    title: '숫돌',
    backgroundColor: '#1e1e1e',
    show: false,
    autoHideMenuBar: true,
    icon: join(HERE, 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalIfHttp(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (server && url.startsWith(server.url)) return;
    event.preventDefault();
    openExternalIfHttp(url);
  });

  if (!SMOKE) {
    win.once('ready-to-show', () => win.show());
  }

  win.once('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  if (SMOKE) {
    win.webContents.once('did-finish-load', () => {
      runSmokeCheck(win).catch(async (e) => {
        console.error('DESKTOP_SMOKE_FAIL', e.message || e);
        await closeServer();
        app.exit(1);
      });
    });
    win.webContents.once('did-fail-load', async (_e, code, desc) => {
      console.error('DESKTOP_SMOKE_FAIL load error', code, desc);
      await closeServer();
      app.exit(1);
    });
  }

  win.loadURL(server.url);
  mainWindow = win;
}

const gotLock = SMOKE || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', (event) => {
    if (!server) return;
    event.preventDefault();
    closeServer().finally(() => app.quit());
  });

  app.whenReady().then(async () => {
    server = await startLocalServer();
    createWindow();
  }).catch((e) => {
    console.error('Failed to start Sutdol:', e);
    app.exit(1);
  });
}
