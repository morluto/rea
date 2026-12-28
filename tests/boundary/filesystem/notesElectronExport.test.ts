import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("preserves earlier downloads when exporting Electron notes again", async () => {
  const downloads = await createTestTempDirectory("rea-notes-downloads-");
  const main = new URL(
    "../../../website/public/examples/notes-electron/main.js",
    import.meta.url,
  );
  const load = createRequire(main);
  const handlers = new Map<string, () => string>();
  const electron = {
    app: {
      getPath: (name: string) => {
        expect(name).toBe("downloads");
        return downloads;
      },
      whenReady: () => new Promise<void>(() => {}),
    },
    ipcMain: { handle: handlers.set.bind(handlers) },
  };
  runInNewContext(await readFile(main, "utf8"), {
    require: (name: string) => (name === "electron" ? electron : load(name)),
  });
  const exportCsv = handlers.get("notes:export")!;
  const original = join(downloads, "notes.csv");
  const csv = 'id,title\n1,"First note"\n';
  expect(exportCsv()).toBe(original);
  expect(await readFile(original, "utf8")).toBe(csv);

  await writeFile(original, "My own notes\n");
  const second = exportCsv();
  const third = exportCsv();
  expect(await readFile(original, "utf8")).toBe("My own notes\n");
  expect(second).toBe(join(downloads, "notes (1).csv"));
  expect(third).toBe(join(downloads, "notes (2).csv"));
  expect(await readFile(second, "utf8")).toBe(csv);
  expect(await readFile(third, "utf8")).toBe(csv);
});
