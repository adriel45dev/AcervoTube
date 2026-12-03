'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const extractor = require('./youtube/extractor');
const { buildOptions, publicOption } = require('./youtube/formats');
const { JobManager } = require('./jobs');
const { JsonFile, Library } = require('./store');
const ffmpeg = require('./ffmpeg');
const account = require('./account');

// Versão portátil: biblioteca, configurações e cookies ficam ao lado do .exe.
if (process.env.PORTABLE_EXECUTABLE_DIR) {
  app.setPath('userData', path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'AcervoTube-dados'));
}

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let settings;
let library;
let jobs;
/** videoId -> { info, options } — URLs ficam só no processo principal. */
const analyzed = new Map();
const INFO_TTL = 4 * 3600e3; // URLs do googlevideo expiram em ~6h

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 920,
    minHeight: 620,
    backgroundColor: '#0e0f13',
    autoHideMenuBar: true,
    title: 'AcervoTube',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function libraryView() {
  return library.list().map((i) => {
    const exists = fs.existsSync(i.filePath);
    return {
      ...i,
      exists,
      fileUrl: exists ? pathToFileURL(i.filePath).href : null,
      thumbUrl: i.thumbPath && fs.existsSync(i.thumbPath) ? pathToFileURL(i.thumbPath).href : null,
    };
  });
}

function registerIpc() {
  ipcMain.handle('app:state', () => ({
    outputDir: settings.data.outputDir,
    ffmpeg: ffmpeg.available(),
    jobs: jobs.list(),
  }));

  ipcMain.handle('settings:chooseDir', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Pasta do acervo',
      defaultPath: settings.data.outputDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return settings.data.outputDir;
    settings.data.outputDir = r.filePaths[0];
    settings.save();
    return settings.data.outputDir;
  });

  ipcMain.handle('settings:openDir', () => {
    fs.mkdirSync(settings.data.outputDir, { recursive: true });
    return shell.openPath(settings.data.outputDir);
  });

  ipcMain.handle('yt:analyze', async (_e, url) => {
    try {
      const info = await extractor.extract(url);
      const options = buildOptions(info, ffmpeg.available());
      if (!options.length) throw new Error('Nenhum formato compatível encontrado para este vídeo.');
      analyzed.set(info.videoId, { info, options, at: Date.now() });
      return {
        ok: true,
        video: {
          videoId: info.videoId,
          title: info.title,
          author: info.author,
          lengthSeconds: info.lengthSeconds,
          thumbnail: info.thumbnail,
          source: info.source,
          alreadySaved: library.list().some((i) => i.videoId === info.videoId),
        },
        options: options.map(publicOption),
      };
    } catch (e) {
      return { ok: false, error: e.message, needsLogin: !!e.needsLogin };
    }
  });

  ipcMain.handle('account:status', () => account.status().catch(() => ({ loggedIn: false })));
  ipcMain.handle('account:login', () => account.login(win));
  ipcMain.handle('account:logout', () => account.logout());
  ipcMain.handle('account:import', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Importar cookies do YouTube',
      filters: [{ name: 'cookies.txt (formato Netscape)', extensions: ['txt'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    try {
      return { ok: true, ...(await account.importCookies(r.filePaths[0])) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('dl:start', async (_e, { videoId, optionId }) => {
    let entry = analyzed.get(videoId);
    if (entry && Date.now() - entry.at > INFO_TTL) {
      // URLs provavelmente expiradas: reanalisa e procura a mesma opção.
      try {
        const info = await extractor.extract(videoId);
        entry = { info, options: buildOptions(info, ffmpeg.available()), at: Date.now() };
        analyzed.set(videoId, entry);
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }
    if (!entry) return { ok: false, error: 'Analise o vídeo novamente.' };
    const option = entry.options.find((o) => o.id === optionId);
    if (!option) return { ok: false, error: 'Formato indisponível. Analise o vídeo novamente.' };
    fs.mkdirSync(settings.data.outputDir, { recursive: true });
    return { ok: true, job: jobs.start({ info: entry.info, option, outputDir: settings.data.outputDir }) };
  });

  ipcMain.handle('dl:cancel', (_e, id) => jobs.cancel(id));
  ipcMain.handle('dl:dismiss', (_e, id) => jobs.dismiss(id));

  ipcMain.handle('lib:list', () => libraryView());
  ipcMain.handle('lib:open', (_e, id) => {
    const i = library.get(id);
    return i ? shell.openPath(i.filePath) : 'não encontrado';
  });
  ipcMain.handle('lib:reveal', (_e, id) => {
    const i = library.get(id);
    if (i) shell.showItemInFolder(i.filePath);
  });
  ipcMain.handle('lib:remove', async (_e, { id, deleteFile }) => {
    const i = library.remove(id);
    if (i && deleteFile) {
      await shell.trashItem(i.filePath).catch(() => fs.promises.rm(i.filePath, { force: true }));
    }
    if (i?.thumbPath && !library.list().some((x) => x.videoId === i.videoId)) {
      fs.rm(i.thumbPath, { force: true }, () => {});
    }
    return libraryView();
  });
  ipcMain.handle('lib:openYoutube', (_e, videoId) => {
    if (/^[\w-]{11}$/.test(videoId)) shell.openExternal(`https://www.youtube.com/watch?v=${videoId}`);
  });
}

app.whenReady().then(() => {
  const userData = app.getPath('userData');
  settings = new JsonFile(path.join(userData, 'settings.json'), {
    outputDir: path.join(app.getPath('videos'), 'AcervoTube'),
  });
  library = new Library(userData);
  const ses = extractor.ses();
  jobs = new JobManager({
    fetch: (url, init) => ses.fetch(url, init),
    library,
    thumbsDir: path.join(userData, 'thumbs'),
  });
  jobs.on('update', (job) => send('dl:update', job));
  jobs.on('library-changed', () => send('lib:changed'));

  registerIpc();
  createWindow();

  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
});

app.on('window-all-closed', () => app.quit());
