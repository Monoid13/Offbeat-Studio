// Consonance desktop app: the web app served from a private, secure app:// origin so the
// microphone, ES modules and web workers all work offline.
const { app, BrowserWindow, protocol, session, shell, ipcMain, systemPreferences } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const WEB = app.isPackaged ? path.join(__dirname, 'web') : path.join(__dirname, '..', 'app');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
};
const SMOKE = process.env.CONSONANCE_SMOKE === '1';

if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();

function serve() {
  protocol.handle('app', async (req) => {
    const { pathname } = new URL(req.url);
    const rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    const file = path.normalize(path.join(WEB, rel));
    if (!file.startsWith(WEB + path.sep)) return new Response('forbidden', { status: 403 });
    try {
      const body = await fs.readFile(file);
      return new Response(body, { headers: { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' } });
    } catch {
      return new Response('not found', { status: 404 });
    }
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1120,
    height: 900,
    minWidth: 380,
    minHeight: 500,
    title: 'Consonance',
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#f6f4ef',
    show: !SMOKE,
    webPreferences: {
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  win.setMenuBarVisibility(false);
  // links open in the normal browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://')) e.preventDefault();
  });
  win.loadURL('app://consonance/');
  return win;
}

// CONSONANCE_SMOKE=1: load the app, run the demo merge, print the result, exit (used by CI).
async function smokeTest(win) {
  const run = (js) => win.webContents.executeJavaScript(js, true);
  const waitFor = async (js, ms = 120000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await run(js)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`timed out waiting for: ${js}`);
  };
  try {
    await new Promise((r) => win.webContents.once('did-finish-load', r));
    if (process.env.CONSONANCE_SMOKE_RECORD === '1') {
      // record 4 s from the (fake) microphone and check the take is analysed
      await run("document.querySelector('#btn-record').click()");
      await new Promise((r) => setTimeout(r, 4000));
      const status = await run("document.querySelector('#status').textContent");
      if (status) throw new Error(`recording failed: ${status}`);
      await run("document.querySelector('#btn-stop').click()");
      await waitFor("document.querySelectorAll('.track').length === 1 && !document.querySelector('.track').classList.contains('analyzing')", 60000);
      console.log(`RECORD OK: ${await run("document.querySelector('.t-meta').textContent")}`);
    }
    await run("document.querySelector('#btn-demo').click()");
    await waitFor("document.querySelectorAll('.track').length >= 3 && !document.querySelector('#btn-merge').disabled && !document.querySelector('.track.analyzing')");
    await run("document.querySelector('#btn-merge').click()");
    await waitFor("!document.querySelector('#result').hidden");
    const stats = await run("document.querySelector('#stats').innerText.replace(/\\n/g, ' | ')");
    console.log(`SMOKE OK: ${stats}`);
    app.exit(0);
  } catch (err) {
    console.error(`SMOKE FAILED: ${err.message}`);
    app.exit(1);
  }
}

// The page asks before opening the microphone. macOS needs an explicit request (it shows the
// system prompt once); on Windows the privacy switch for desktop apps is checked.
ipcMain.handle('mic:request', async () => {
  try {
    if (process.platform === 'darwin') {
      const status = systemPreferences.getMediaAccessStatus('microphone');
      if (status === 'granted') return true;
      if (status === 'not-determined') return await systemPreferences.askForMediaAccess('microphone');
      return false; // denied or restricted: must be changed in System Settings
    }
    if (process.platform === 'win32') {
      return systemPreferences.getMediaAccessStatus('microphone') !== 'denied';
    }
  } catch { /* unknown: let the browser layer try */ }
  return true;
});

app.whenReady().then(() => {
  serve();
  const allowed = new Set(['media', 'clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed.has(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));
  const win = createWindow();
  if (SMOKE) smokeTest(win);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('second-instance', () => {
  const [win] = BrowserWindow.getAllWindows();
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
