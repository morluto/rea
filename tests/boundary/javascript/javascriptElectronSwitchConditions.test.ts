import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../support/javascriptApplicationFixture.js";
import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";

it("retains a switch selection on Electron bridge paths", async () => {
  const root = await createTestTempDirectory("rea-electron-switch-");
  await writeFixtureFiles(root, {
    "package.json": JSON.stringify({
      name: "switch",
      version: "1",
      main: "main.js",
    }),
    "main.js": `const { BrowserWindow, ipcMain } = require("electron");
        ipcMain.handle("ping", () => "pong");
        new BrowserWindow({ webPreferences: { preload: "preload.js" } });`,
    "preload.js": `const { contextBridge, ipcRenderer } = require("electron");
        switch (process.platform) {
          case "win32":
            contextBridge.exposeInMainWorld("api", { ping: () => ipcRenderer.invoke("ping") });
        }`,
  });
  const result = await analyzeJavaScriptFixtureResult(root);
  const edges = result.graph.edges.filter(
    (edge) =>
      edge.evidence.extractor.operation === "trace-electron-wrapper-path",
  );
  expect(edges.length).toBeGreaterThan(0);
  for (const edge of edges)
    expect(edge.properties.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          expression: '((process.platform) === ("win32"))',
        }),
      ]),
    );
});
