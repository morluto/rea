import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";

it.for([
  {
    shape: "one constant-channel send",
    preload: `const PING = "ping";
      contextBridge.exposeInMainWorld("api",{sendPing:()=>ipcRenderer.send(PING)});`,
    counts: { operations: 2, renderer_transmissions: 1 },
    dynamic: 0,
  },
  {
    shape: "two constant-channel sends",
    preload: `const PING = "ping";
      contextBridge.exposeInMainWorld("api",{
        sendPing:()=>ipcRenderer.send(PING),
        sendAgain:()=>ipcRenderer.send(PING),
      });`,
    counts: { operations: 3, renderer_transmissions: 2 },
    dynamic: 0,
  },
  {
    shape: "a helper-forwarded channel",
    preload: `const forward = (ch, v) => ipcRenderer.send(ch, v);
      contextBridge.exposeInMainWorld("api",{forwarded:()=>forward("ping")});`,
    counts: { operations: 3, renderer_transmissions: 2 },
    dynamic: 1,
  },
])(
  "counts each renderer IPC observation once for $shape",
  async ({ preload, counts, dynamic }) => {
    const root = await createTestTempDirectory("rea-electron-ipc-constant-");
    await Promise.all([
      writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "ipc-const",
          version: "1.0.0",
          main: "main.js",
        }),
      ),
      writeFile(
        join(root, "main.js"),
        `const {app,BrowserWindow,ipcMain}=require("electron");
         ipcMain.on("ping",()=>{});
         app.whenReady().then(()=>new BrowserWindow({webPreferences:{preload:"./preload.js"}}));`,
      ),
      writeFile(
        join(root, "preload.js"),
        `const {contextBridge,ipcRenderer}=require("electron");
         ${preload}`,
      ),
      writeFile(join(root, "index.html"), "<!doctype html><html></html>\n"),
    ]);

    const application = await analyzeJavaScriptFixtureResult(root);
    expect(application.summary.ipc).toMatchObject({
      ...counts,
      dynamic_channel_operations: dynamic,
    });
  },
);
