import { app, BrowserWindow, shell } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let localServer;

async function openWindow() {
  const { startServer } = await import(pathToFileURL(path.join(app.getAppPath(), 'server', 'index.mjs')).href);
  const userData = app.getPath('userData');
  localServer = await startServer({
    host: '127.0.0.1',
    port: process.env.ELECTRON_RENDERER_URL ? 3001 : 0,
    configPath: path.join(userData, 'buildpos-config.json'),
    dataDir: path.join(userData, 'files'),
    staticDir: path.join(app.getAppPath(), 'dist'),
    desktop: true,
  });
  const window = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1040,
    minHeight: 690,
    backgroundColor: '#f2f0e8',
    icon: path.join(app.getAppPath(), 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    title: 'BuildPOS Kenya',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const renderer = process.env.ELECTRON_RENDERER_URL || localServer.url;
  await window.loadURL(renderer);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(openWindow).catch(error => {
  console.error('BuildPOS failed to start:', error);
  app.quit();
});
app.on('window-all-closed', () => { localServer?.close?.(); if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) openWindow(); });
