import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const tmp = () => mkdtemp(path.join(tmpdir(), "rea-core-"));

export const APP_FILES = {
  "package.json": JSON.stringify({ name: "demo-notes", version: "1.2.3", main: "main.js", dependencies: { lodash: "4.17.21", "@scope/pkg": "1.0.0" } }),
  "main.js": [
    "const { app, BrowserWindow, ipcMain, shell } = require('electron');",
    "const search = require('./lib/search');",
    "const name = process.env.PLUGIN; require(name);",
    "const win = new BrowserWindow({ webPreferences: { preload: 'preload.js', nodeIntegration: true, contextIsolation: false } });",
    "ipcMain.handle('notes:search', (e, q) => search.run(q));",
    "shell.openExternal('https://example.com');",
  ].join("\n"),
  "preload.js": "import { contextBridge, ipcRenderer } from 'electron';\ncontextBridge.exposeInMainWorld('notes', { search: (q) => ipcRenderer.invoke('notes:search', q) });\n",
  "lib/search.js": "const _ = require('lodash');\nmodule.exports = { run: (q) => _.filter([], q) };\n//# sourceMappingURL=search.js.map\n",
  "lib/unused.js": "export * from './search.js';\nconst lazy = () => import('./missing.js');\n",
};

export async function makeApp(dir, overrides = {}) {
  const files = { ...APP_FILES, ...overrides };
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, body);
  }
  return dir;
}

/** Build an ASAR (Chromium pickle layout) from a flat {path: string} map. */
export function buildAsar(files) {
  const root = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [rel, body] of Object.entries(files)) {
    const buf = Buffer.from(body);
    const parts = rel.split("/");
    let node = root;
    for (const p of parts.slice(0, -1)) node = node.files[p] ??= { files: {} };
    node.files[parts.at(-1)] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }
  const json = Buffer.from(JSON.stringify(root));
  const padded = Math.ceil(json.length / 4) * 4;
  const payload = 4 + padded;
  const head = Buffer.alloc(16 + padded);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(payload + 4, 4);
  head.writeUInt32LE(payload, 8);
  head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  return Buffer.concat([head, ...chunks]);
}
