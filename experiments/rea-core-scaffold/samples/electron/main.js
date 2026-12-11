const { app, BrowserWindow, ipcMain } = require('electron');
ipcMain.handle('notes:search', (_event, query) => ({ query, matches: [] }));
function createWindow() { return new BrowserWindow({ webPreferences: { preload: './preload.js', contextIsolation: true, nodeIntegration: false } }); }
app.whenReady().then(createWindow);
