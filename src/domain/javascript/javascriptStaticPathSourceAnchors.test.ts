import { createRequire, wrap } from "node:module";
import { runInThisContext } from "node:vm";

import { expect, it } from "vitest";

import { analyzeCommonJsStaticFixture } from "../../../tests/fixtures/javascriptCommonJsAnalysis.js";

it.each([false, true])(
  "preserves only untouched authored CommonJS dirname vars: assigned=%s",
  (assigned) => {
    const setup = `const path=require('node:path/posix');var __dirname;${assigned ? '__dirname="relative";' : ""}`;
    const fixture = { exports: "" };
    const run = runInThisContext(
      wrap(`${setup}module.exports=path.join(__dirname,'preload.cjs');`),
    );
    run(
      fixture.exports,
      createRequire(import.meta.url),
      fixture,
      "/source/app/main.cjs",
      "/source/app",
    );
    expect(fixture.exports).toBe(
      assigned ? "relative/preload.cjs" : "/source/app/preload.cjs",
    );
    const analysis = analyzeCommonJsStaticFixture(
      `${setup}
      const {BrowserWindow, utilityProcess} = require('electron');
      new BrowserWindow({webPreferences:{preload:path.join(__dirname,'preload.cjs')}});
      utilityProcess.fork(path.join(__dirname,'worker.cjs'));`,
    );
    expect(analysis.electron.browser_windows).toMatchObject([
      { preload_path: assigned ? null : "preload.cjs" },
    ]);
    expect(analysis.electron.utility_processes).toMatchObject([
      { module_path: assigned ? null : "worker.cjs" },
    ]);
  },
);

it.each([false, true])(
  "preserves a decoded module URL through its real dirname owner: local=%s",
  (local) => {
    const analysis = analyzeCommonJsStaticFixture(`
      import path from 'node:path';import*as url from 'node:url';
      const helper={dirname:()=>'/other'};const{BrowserWindow}=require('electron');
      new BrowserWindow({webPreferences:{preload:path.resolve(runtimeBase,${local ? "helper" : "path"}.dirname(url.fileURLToPath(import.meta.url)),'preload.cjs')}});
    `);
    expect(analysis.electron.browser_windows).toMatchObject([
      {
        preload_path: local ? null : "preload.cjs",
        preload_resolution_context: local ? null : "filesystem-expression",
      },
    ]);
  },
);

it("does not use a URL string as a filesystem source-file anchor", () => {
  const analysis = analyzeCommonJsStaticFixture(
    `import path from 'node:path';const{BrowserWindow}=require('electron');new BrowserWindow({webPreferences:{preload:path.resolve(runtimeBase,path.dirname(import.meta.url),'decoy.cjs')}});`,
  );
  expect(analysis.electron.browser_windows).toMatchObject([
    { preload_path: null },
  ]);
});

it.each([false, true])(
  "proves the CommonJS filename dirname owner: local=%s",
  (local) => {
    const analysis = analyzeCommonJsStaticFixture(
      `const path=require('node:path');const helper={dirname:()=>'.'};const{BrowserWindow}=require('electron');new BrowserWindow({webPreferences:{preload:path.resolve(runtimeBase,${local ? "helper" : "path"}.dirname(__filename),'decoy.cjs')}});`,
    );
    expect(analysis.electron.browser_windows).toMatchObject([
      { preload_path: local ? null : "decoy.cjs" },
    ]);
  },
);

const analyzeModuleAnchorConsumers = (setup: string, expression: string) => {
  const analysis = analyzeCommonJsStaticFixture(`
    import path from "node:path";import{Worker}from "node:worker_threads";
    const{BrowserWindow,utilityProcess}=require("electron");${setup}
    new BrowserWindow({webPreferences:{preload:${expression}}});
    new BrowserWindow().loadFile(${expression});
    utilityProcess.fork(${expression});
    new Worker(${expression});
  `);
  expect(analysis.parse_error_count).toBe(0);
  return {
    preload: analysis.electron.browser_windows.map((w) => w.preload_path),
    renderer: analysis.role_paths
      .filter(({ role }) => role === "renderer")
      .map(({ path, path_base }) => [path, path_base ?? null]),
    utility: analysis.electron.utility_processes.map((u) => u.module_path),
    worker: analysis.references
      .filter(({ kind }) => kind === "worker")
      .map(({ specifier, path_base }) => [specifier, path_base ?? null]),
  };
};

const moduleAnchored = {
  preload: ["x.js", null],
  renderer: [["x.js", "source-directory"]],
  utility: ["x.js"],
  worker: [["x.js", "source-directory"]],
};

const moduleUnknown = {
  preload: [null, null],
  renderer: [],
  utility: [null],
  worker: [[null, null]],
};

it.each([
  ["", 'path.join(import.meta.dirname, "x.js")'],
  ["", 'path.resolve(runtimeBase, import.meta.dirname, "x.js")'],
  ["", 'import.meta.dirname + "/x.js"'],
  ["", '`${import.meta["dirname"]}/x.js`'],
  ["", 'path.join(path.dirname(import.meta.filename), "x.js")'],
  ["const __dirname=import.meta.dirname;", 'path.join(__dirname, "x.js")'],
  ["const file=import.meta.filename;", 'path.join(path.dirname(file), "x.js")'],
])("anchors %s%s at the module directory", (setup, expression) => {
  expect(analyzeModuleAnchorConsumers(setup, expression)).toEqual(
    moduleAnchored,
  );
});

it.each([
  ["", 'import.meta.dirname + "x.js"'],
  ["", 'path.join("prefix", import.meta.dirname, "x.js")'],
  ["", 'path.join(import.meta.filename, "x.js")'],
  ["", 'path.join(path.dirname(import.meta.dirname), "x.js")'],
  [
    'import.meta.dirname="/elsewhere";',
    'path.join(import.meta.dirname, "x.js")',
  ],
  [
    'Object.defineProperty(import.meta,"dirname",{value:"/elsewhere"});',
    'path.join(import.meta.dirname, "x.js")',
  ],
  [
    'Reflect.set(import.meta,"dirname","/elsewhere");',
    'path.join(import.meta.dirname, "x.js")',
  ],
  ["delete import.meta.dirname;", 'path.join(import.meta.dirname, "x.js")'],
  [
    'Object.assign(import.meta,{dirname:"/elsewhere"});',
    'path.join(import.meta.dirname, "x.js")',
  ],
  [
    'const meta=import.meta;meta.dirname="/elsewhere";',
    'path.join(import.meta.dirname, "x.js")',
  ],
  [
    'import.meta.filename="/elsewhere/main.js";',
    'path.join(path.dirname(import.meta.filename), "x.js")',
  ],
])("keeps %s%s unknown", (setup, expression) => {
  expect(analyzeModuleAnchorConsumers(setup, expression)).toEqual(
    moduleUnknown,
  );
});
