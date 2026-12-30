import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { analyzeCommonJsStaticFixture } from "../../../tests/fixtures/javascriptCommonJsAnalysis.js";

const ELECTRON = '45840:e=>{"use strict";e.exports=require("electron")}';
const WINDOW = "new s.BrowserWindow({});";
const LAZY = "globalThis.later=()=>n.e(7).then(n.bind(n,7));";
const RUNTIME =
  "n.m=m,n.c=c,n.n=e=>{var t=e&&e.__esModule?()=>e.default:()=>e;return n.d(t,{a:t}),t}," +
  "n.d=(e,t)=>{for(var r in t)n.o(t,r)&&!n.o(e,r)&&Object.defineProperty(e,r,{enumerable:!0,get:t[r]})}," +
  "n.f={},n.e=e=>Promise.all(Object.keys(n.f).reduce((t,r)=>(n.f[r](e,t),t),[]))," +
  'n.u=e=>e+".js",n.o=(e,t)=>Object.prototype.hasOwnProperty.call(e,t),l={57:1},' +
  "n.f.require=(e,t)=>{l[e]||(e=>{var t=e.modules,r=e.ids,i=e.runtime;for(var o in t)n.o(t,o)&&(n.m[o]=t[o]);" +
  'i&&i(n);for(var a=0;a<r.length;a++)l[r[a]]=1})(require("./"+n.u(e)))}';

const bundle = ({
  modules,
  runtime = RUNTIME,
  before = "",
  entry = "n(n.s=100)",
  cached = "if(void 0!==r)return r.exports;",
}: {
  readonly modules: readonly string[];
  readonly runtime?: string;
  readonly before?: string;
  readonly entry?: string;
  readonly cached?: string;
}): string =>
  `(()=>{var l,m={${[ELECTRON, ...modules].join(",")}},c={};` +
  `function n(e){var r=c[e];${cached}var t=c[e]={id:e,exports:{}};` +
  `return m[e].call(t.exports,t,t.exports,n),t.exports}${runtime};${before}${entry}})();`;

const entry = (body: string): string => `100:(e,t,n)=>{"use strict";${body}}`;

const windows = (source: string): number =>
  analyzeCommonJsStaticFixture(source).electron.browser_windows.filter(
    ({ loader_authority: authority }) => authority !== "candidate",
  ).length;

const windowsAfterChunk = (source: string): string[] => {
  const opened: string[] = [];
  const chunk = {
    ids: [7],
    modules: {
      7: () => undefined,
      45840: (module: { exports: unknown }) => {
        module.exports = {
          BrowserWindow: class {
            constructor() {
              opened.push("replaced");
            }
          },
        };
      },
    },
  };
  const context: Record<string, unknown> = {
    require: (id: string) =>
      id === "electron"
        ? {
            BrowserWindow: class {
              constructor() {
                opened.push("electron");
              }
            },
          }
        : id.startsWith("./")
          ? chunk
          : {},
  };
  runInNewContext(source, context);
  for (const name of ["later", "open"]) {
    const run = context[name];
    if (typeof run === "function") Reflect.apply(run, undefined, []);
  }
  return opened;
};

describe("Electron cached before a Webpack chunk can load", () => {
  it.each([
    ["the entry loads it first", [entry(`const s=n(45840);${WINDOW}${LAZY}`)]],
    [
      "other modules and helpers run before it",
      [
        '6928:e=>{e.exports=require("path")}',
        "20:(e,t,n)=>{n.d(t,{a:()=>1})}",
        entry(`var r=n(6928),i=n.n(r),o=n(20),s=n(45840);${WINDOW}${LAZY}`),
      ],
    ],
    [
      "a nested module loads it before the lazy module runs",
      [
        `30:(e,t,n)=>{const s=n(45840);globalThis.open=()=>{const s=n(45840);${WINDOW}}}`,
        `31:(e,t,n)=>{${LAZY}}`,
        entry("n(30);n(31);"),
      ],
    ],
    [
      "an earlier function reads its own arguments",
      [
        entry(
          `function count(){return arguments.length}count(1);const s=n(45840);${WINDOW}${LAZY}`,
        ),
      ],
    ],
    [
      "a chunk is requested after it in the same module",
      [entry(`var s=n(45840);n.e(7).then(n.bind(n,7));${WINDOW}`)],
    ],
  ])("keeps the window when %s", (_name, modules) => {
    const source = bundle({ modules });
    expect(windows(source)).toBe(1);
    expect(windowsAfterChunk(source)).toEqual(["electron"]);
  });

  it("keeps the window behind the unminified runtime", () => {
    const source = bundle({
      modules: [entry(`const s=n(45840);${WINDOW}${LAZY}`)],
      runtime:
        "n.m=m;n.c=c;(()=>{n.f={};n.e=(id)=>{return Promise.all(Object.keys(n.f).reduce((p,k)=>{n.f[k](id,p);return p;},[]));};})();" +
        "(()=>{n.o=(o,p)=>(Object.prototype.hasOwnProperty.call(o,p))})();" +
        "(()=>{var installed={792:1};var install=(chunk)=>{var more=chunk.modules;for(var id in more){if(n.o(more,id)){n.m[id]=more[id];}}if(chunk.runtime)chunk.runtime(n);};" +
        'n.f.require=(id,p)=>{if(!installed[id]){install(require("./"+id));}};})()',
      entry: "var exported=n(n.s=100);",
    });
    expect(windows(source)).toBe(1);
    expect(windowsAfterChunk(source)).toEqual(["electron"]);
  });
});

describe("Electron that a Webpack chunk can replace", () => {
  it.each([
    [
      "the chunk is requested first",
      bundle({
        modules: [entry(`n.e(7);const s=n(45840);${WINDOW}`)],
      }),
    ],
    [
      "a hoisted function requests the chunk first",
      bundle({
        modules: [
          entry(`load();const s=n(45840);${WINDOW}function load(){n.e(7)}`),
        ],
      }),
    ],
    [
      "a function expression requests the chunk first",
      bundle({
        modules: [entry(`const go=()=>n.e(7);go();const s=n(45840);${WINDOW}`)],
      }),
    ],
    [
      "an earlier module requests the chunk",
      bundle({
        modules: [
          "30:(e,t,n)=>{n.e(7)}",
          entry(`n(30);const s=n(45840);${WINDOW}`),
        ],
      }),
    ],
    [
      "an earlier module lazily loads one that requests the chunk",
      bundle({
        modules: [
          "30:(e,t,n)=>{n.e(7)}",
          "31:(e,t,n)=>{t.go=()=>n(30)}",
          entry(`n(31).go();const s=n(45840);${WINDOW}`),
        ],
      }),
    ],
    [
      "it is loaded lazily only",
      bundle({
        modules: [
          entry(`globalThis.open=()=>{const s=n(45840);${WINDOW}};n.e(7);`),
        ],
      }),
    ],
    [
      "an earlier module passes the loader on",
      bundle({
        modules: [
          "30:(e,t,n)=>{(e=>e.e(7))(n)}",
          entry(`n(30);const s=n(45840);${WINDOW}`),
        ],
      }),
    ],
    [
      "an earlier module reads the loader through arguments",
      bundle({
        modules: [
          "30:function(){arguments[2].e(7)}",
          entry(`n(30);const s=n(45840);${WINDOW}`),
        ],
      }),
    ],
    [
      "an arrow function reads the factory arguments",
      bundle({
        modules: [
          "30:function(){(()=>arguments[2].e(7))()}",
          entry(`n(30);const s=n(45840);${WINDOW}`),
        ],
      }),
    ],
    [
      "the entry calls a runtime helper that requests the chunk",
      bundle({
        modules: [entry(`n.go();const s=n(45840);${WINDOW}`)],
        runtime: `${RUNTIME},n.go=()=>n.e(7)`,
      }),
    ],
    [
      "the entry calls a runtime function by its closure name",
      bundle({
        modules: [entry(`request();const s=n(45840);${WINDOW}`)],
        runtime: `${RUNTIME};var request=()=>n.e(7)`,
      }),
    ],
    [
      "the bootstrap installs a chunk before the entry",
      bundle({
        modules: [entry(`const s=n(45840);${WINDOW}`)],
        before: "n.e(7);",
      }),
    ],
    [
      "the loader ignores its cache",
      bundle({
        modules: [
          entry(
            `n(45840);globalThis.open=()=>{const s=n(45840);${WINDOW}};${LAZY}`,
          ),
        ],
        cached: "",
      }),
    ],
  ])("does not claim the window when %s", (_name, source) => {
    expect(windowsAfterChunk(source)).toEqual(["replaced"]);
    expect(windows(source)).toBe(0);
  });

  it.each([
    [
      "the load is conditional",
      entry(
        `globalThis.flag&&n(45840);globalThis.open=()=>{const s=n(45840);${WINDOW}};${LAZY}`,
      ),
    ],
    [
      "the module may return before the load",
      entry(
        `if(!globalThis.flag){globalThis.open=()=>{const s=n(45840);${WINDOW}};n.e(7);return}n(45840);`,
      ),
    ],
  ])("does not claim the window when %s", (_name, module) => {
    const source = bundle({ modules: [module] });
    expect(windowsAfterChunk(source)).toEqual(["replaced"]);
    expect(windows(source)).toBe(0);
  });
});
