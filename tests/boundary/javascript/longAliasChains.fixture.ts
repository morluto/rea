import assert from "node:assert/strict";

import { analyzeJavaScriptSemantics } from "../../../src/domain/javascript/javascriptSemanticAnalysis.js";
import { TYPESCRIPT_5_9_IMPORT_STAR } from "../../../src/domain/javascript/javascriptModuleInterop.fixture.js";
import { analyzeCommonJsSemanticFixture } from "../../fixtures/javascriptCommonJsAnalysis.js";
import { analyzeJavaScriptStaticSource } from "../../fixtures/javascriptStaticAnalysis.js";
import { runNamedChecks } from "../../support/runNamedChecks.js";

const chain = (first: string, links: number, suffix = "") =>
  [
    `const a0 = ${first};`,
    ...Array.from({ length: links }, (_, index) => {
      const name = `a${String(index + 1)}`;
      return `const ${name} = a${String(index)};${suffix && name + suffix}`;
    }),
  ].join("\n");

runNamedChecks({
  "global receiver": () => {
    const links = 1_500;
    const { electron } = analyzeJavaScriptStaticSource(`
      const { BrowserWindow } = require("electron");
      ${chain("globalThis", links, ".document;")}
      a${String(links)}.createWindow();
      const webPreferences = { nodeIntegration: true };
      function createWindow() { return new BrowserWindow({ webPreferences }); }
      createWindow();
    `);
    assert.partialDeepStrictEqual(electron.browser_windows[0], {
      web_preferences_status: "dynamic",
      web_preferences: [],
    });
  },
  "getter receiver": () => {
    const links = 500;
    const { callables } = analyzeJavaScriptSemantics(`
      export function result() {
        const shared = { x: 1, y: 1 };
        const box = { s: shared, get v() { ${chain("this", links)} return a${String(links)}.s; } };
        box.v.x = 2;
        return shared.x;
      }`);
    const site = callables.find(({ name }) => name === "result")
      ?.returnSites[0];
    assert.equal(site?.value.status, "unknown");
  },
  "wrapped module": () => {
    const spawns = (specifier: string, links: number) =>
      analyzeCommonJsSemanticFixture(`${TYPESCRIPT_5_9_IMPORT_STAR}
        ${chain(`__importStar(require("${specifier}"))`, links)}
        a${String(links)}.spawn("tool");`).childProcessSpawns.length;
    assert.equal(spawns("child_process", 1_000), 1);
    assert.equal(spawns("./local.js", 250), 0);
  },
});
