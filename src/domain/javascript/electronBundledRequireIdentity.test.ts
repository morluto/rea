import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";

import {
  analyzeJavaScriptStaticSource as analyzeUnknownHostSource,
  analyzeParsedJavaScriptStaticSource,
} from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { parseJavaScriptSource } from "./javascriptSourceParser.js";
import { analyzeCommonJsStaticFixture as analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptCommonJsAnalysis.js";

// Webpack 5 standalone bootstrap with an Electron external, as emitted for
// `target: "electron-main"`.
const bootstrap = (external: string, consumer: string, entry = "n(100);") =>
  `(()=>{var m={45840:${external},100:(e,t,n)=>{"use strict";${consumer}}},c={};` +
  `function n(t){var r=c[t];if(void 0!==r)return r.exports;var o=c[t]={exports:{}};` +
  `return m[t](o,o.exports,n),o.exports}` +
  `n.n=e=>e&&e.__esModule?()=>e.default:()=>e;${entry}})();`;

const EXTERNAL = 'e=>{"use strict";e.exports=require("electron")}';
const CONSUMER =
  'const s=n(45840);new s.BrowserWindow({webPreferences:{preload:"./preload.js",contextIsolation:!1}});' +
  's.ipcMain.handle("get-connections",async()=>[]);';

const electronOf = (source: string) =>
  analyzeJavaScriptStaticSource(source).electron;

const expectUnresolved = (source: string) => {
  const electron = electronOf(source);
  expect(electron.browser_windows).toEqual([]);
  // Only direct observations come from this identity; the separate
  // wrapper-substitution path keeps its own resolution basis.
  expect(
    electron.ipc.filter(
      ({ resolution_basis: basis }) => basis !== "wrapper-substitution",
    ),
  ).toEqual([]);
};

it("does not claim Electron host identity from an unbound require in unknown context", () => {
  const analysis = analyzeUnknownHostSource(bootstrap(EXTERNAL, CONSUMER));
  expect(analysis.electron.browser_windows).toContainEqual(
    expect.objectContaining({
      preload_path: "./preload.js",
      loader_authority: "candidate",
    }),
  );
  expect(analysis.analysis_coverage.applicability.electron).toBe("unknown");
});

describe("Electron identity through Webpack externals", () => {
  it.each([
    ["const key=45840;n.m[key]=local;", 0],
    ["const key='45840';delete n.m[key];", 0],
    ["n.m[runtimeKey]=local;", 0],
    ["const key=45841;n.m[key]=local;", 1],
    ["const key=flag?45841:'45842';n.m[key]=local;", 1],
    ["const key=flag?45840:'45842';n.m[key]=local;", 0],
    ["const key=flag?dynamicKey:'45842';n.m[key]=local;", 0],
    ["const key=flag?'__proto__':'45842';n.m[key]=local;", 0],
  ] as const)(
    "preserves only unmodified external slots after %s",
    (write, expected) => {
      expect(
        electronOf(bootstrap(EXTERNAL, CONSUMER, `n.m=m;${write}n(100);`))
          .browser_windows,
      ).toHaveLength(expected);
    },
  );

  it.each([
    ["a top-level entry", "n(100);"],
    // Webpack runs an entry that waits for split chunks in this callback.
    ["an onChunksLoaded entry", "var r=n.O(void 0,[736],()=>n(100));r=n.O(r);"],
    [
      "an onChunksLoaded entry drained in a comma expression",
      "var r=n.O(void 0,[736],()=>n(100));r=n.O(r),globalThis.result=r;",
    ],
    [
      "a startup assigned and dispatched in a comma expression",
      "n.x=()=>n(100),n.x();",
    ],
  ])("follows the n.n default-export getter from %s", (_name, entry) => {
    const source = bootstrap(
      EXTERNAL,
      'const s=n.n(n(45840));new (s().BrowserWindow)({webPreferences:{contextIsolation:false}});s().ipcMain.handle("ready",()=>{});',
      entry,
    );
    const electron = electronOf(source);
    expect(electron.browser_windows).toHaveLength(1);
    expect(electron.ipc).toMatchObject([{ channel: "ready", side: "main" }]);
  });

  it.each([
    [
      "a fake getter",
      bootstrap(
        EXTERNAL,
        "const s=n.n=e=>()=>0;new (s(n(45840))().BrowserWindow)({});",
      ),
    ],
    [
      "a getter replaced while evaluating its argument",
      bootstrap(
        EXTERNAL,
        "new ((n.n=e=>()=>0,n.n(n(45840)))().BrowserWindow)({});",
      ),
    ],
  ])("does not infer Electron through %s", (_name, source) => {
    expect(electronOf(source).browser_windows).toEqual([]);
  });

  const GETTER_CONSUMER = "const s=n.n(n(45840));new (s().BrowserWindow)({});";
  it.each([
    ["Reflect.set", 'Reflect.set(n,"n",e=>()=>({BrowserWindow:class{}}));'],
    [
      "Reflect.defineProperty",
      'Reflect.defineProperty(n,"n",{value:e=>()=>0});',
    ],
    ["delete", "delete n.n;"],
    ["a destructuring write", "({g:n.n}={g:e=>()=>0});"],
    ["an unknown key", "n[key]=e=>()=>0;"],
    [
      "a stable loader alias",
      "const copy=n;copy.n=e=>()=>({BrowserWindow:class{}});",
    ],
    [
      "a reflective write through a loader alias",
      "const copy=n;Reflect.set(copy,'n',e=>()=>({BrowserWindow:class{}}));",
    ],
  ])(
    "does not infer Electron after a getter write through %s",
    (_name, write) => {
      expect(
        electronOf(bootstrap(EXTERNAL, GETTER_CONSUMER, `${write}n(100);`))
          .browser_windows,
      ).toEqual([]);
    },
  );

  it("keeps the getter after a reflective write to another loader key", () => {
    expect(
      electronOf(
        bootstrap(
          EXTERNAL,
          GETTER_CONSUMER,
          'Object.defineProperty(n,"d",{value:1});n(100);',
        ),
      ).browser_windows,
    ).toHaveLength(1);
  });

  it("follows the loader passed to a module factory", () => {
    const electron = electronOf(bootstrap(EXTERNAL, CONSUMER));
    expect(electron.browser_windows).toMatchObject([
      { preload_path: "./preload.js" },
    ]);
    expect(electron.ipc).toMatchObject([
      { channel: "get-connections", side: "main" },
    ]);
  });

  it("follows a direct member read from the loader call", () => {
    expect(
      electronOf(
        bootstrap(
          EXTERNAL,
          'new(n(45840).BrowserWindow)({webPreferences:{preload:"./p.js"}});',
        ),
      ).browser_windows,
    ).toMatchObject([{ preload_path: "./p.js" }]);
  });

  it("follows the runtime loader called from the bootstrap body", () => {
    expect(
      electronOf(
        bootstrap(
          EXTERNAL,
          "",
          'const s=n(45840);new s.BrowserWindow({webPreferences:{preload:"./p.js"}});',
        ),
      ).browser_windows,
    ).toMatchObject([{ preload_path: "./p.js" }]);
  });

  it.each([
    [
      "an external overwritten after the require",
      bootstrap('e=>{e.exports=require("electron");e.exports=other}', CONSUMER),
    ],
    [
      "a local module table entry",
      bootstrap("e=>{e.exports={BrowserWindow:class{}}}", CONSUMER),
    ],
    [
      "a shadowed require inside the external",
      bootstrap(
        'e=>{const require=x=>x;e.exports=require("electron")}',
        CONSUMER,
      ),
    ],
    [
      "a reassigned loader parameter",
      bootstrap(EXTERNAL, `n=other;${CONSUMER}`),
    ],
    [
      "a loader-shaped call outside a proven bootstrap",
      `var m={45840:${EXTERNAL}};function n(t){return other(t)}${CONSUMER}`,
    ],
    [
      "a different table key",
      bootstrap(EXTERNAL, CONSUMER.replace("n(45840)", "n(45841)")),
    ],
  ])("keeps %s unresolved", (_name, source) => {
    expectUnresolved(source);
  });
});

it.each([
  ["45841", 1],
  ["45840", 0],
] as const)(
  "scopes writes to cache slots when one key is %s",
  (key, expected) => {
    const source = bootstrap(
      EXTERNAL,
      CONSUMER,
      `n.c=c;const key=flag?${key}:"45842";n.c[key]={exports:local};n(100);`,
    );
    expect(electronOf(source).browser_windows).toHaveLength(expected);
  },
);

describe("Webpack loader alias bounds", () => {
  const getterSource = (initializers: readonly string[], selection = "") =>
    bootstrap(
      EXTERNAL,
      'const s=n.n(n(45840));new(s().BrowserWindow)({});s().ipcMain.handle("ready",()=>{});',
      `let box={};${initializers.map((value) => `if(flag)box=${value};`).join("")}${selection}box.n=()=>0;n(100);`,
    );

  it.each([false, true])(
    "preserves only proven Electron identity beside a large object union (loader=%s)",
    (includesLoader) => {
      const source = getterSource([
        ...Array<string>(520).fill("{}"),
        ...(includesLoader ? ["n"] : []),
      ]);
      const analysis = analyzeJavaScriptStaticSource(source);
      expect(analysis.parse_error_count).toBe(0);
      expect(analysis.electron.browser_windows).toHaveLength(
        includesLoader ? 0 : 1,
      );
      expect(analysis.electron.ipc).toHaveLength(includesLoader ? 0 : 1);
      if (!includesLoader)
        expect(analysis.analysis_coverage).toMatchObject({
          examination: {
            semantic_resource_limits: expect.not.arrayContaining([
              "alias-selections",
            ]),
          },
        });
    },
  );

  it.each(
    [1, 520].flatMap((count) =>
      [
        "flag?n:{}",
        "flag&&n",
        "flag||n",
        "(0,n)",
        "getLoader()",
        "new GetLoader()",
        "holder.loader",
        "unresolvedLoader",
      ].map((value) => ({ count, value })),
    ),
  )(
    "keeps $count possible loader values through $value unknown",
    ({ count, value }) => {
      const analysis = analyzeJavaScriptStaticSource(
        getterSource(Array<string>(count).fill(value)),
      );
      expect(analysis.parse_error_count).toBe(0);
      expect(analysis.electron.browser_windows).toEqual([]);
      expect(analysis.electron.ipc).toEqual([]);
    },
  );

  it.each(["[]", "()=>0", "class {}", "0", "'text'"])(
    "retains the getter when terminal origins are %s",
    (value) => {
      const analysis = analyzeJavaScriptStaticSource(
        getterSource(Array<string>(520).fill(value)),
      );
      expect(analysis.electron.browser_windows).toHaveLength(1);
      expect(analysis.electron.ipc).toHaveLength(1);
    },
  );

  it.each([1, 520])("keeps %s projected loader writes unknown", (count) => {
    const analysis = analyzeJavaScriptStaticSource(
      getterSource([], "if(flag)({slot:box}={slot:n});".repeat(count)),
    );
    expect(analysis.electron.browser_windows).toEqual([]);
    expect(analysis.electron.ipc).toEqual([]);
  });

  it.each(["conditional", "projected"])(
    "observes no runtime window after a %s alias replaces the getter",
    (kind) => {
      let windows = 0;
      const source =
        kind === "conditional"
          ? getterSource(Array<string>(520).fill("flag?n:{}"))
          : getterSource([], "if(flag)({slot:box}={slot:n});");
      expect(() =>
        runInNewContext(source, {
          flag: true,
          require: () => ({
            BrowserWindow: class {
              constructor() {
                windows += 1;
              }
            },
            ipcMain: { handle() {} },
          }),
        }),
      ).toThrow(/is not a function/u);
      expect(windows).toBe(0);
    },
  );

  it("resolves a long non-loader alias chain without spending the alias budget", () => {
    // A chain that never touches the loader is answered from the forward
    // loader-alias closure, so its length no longer fails the getter proof.
    // Other analysis walks may still record the alias-selection limit for
    // the chain; the getter proof no longer depends on it.
    const aliases = Array.from(
      { length: 520 },
      (_, index) => `const box${index + 1}=box${index};`,
    ).join("");
    const analysis = analyzeJavaScriptStaticSource(
      bootstrap(
        EXTERNAL,
        "const s=n.n(n(45840));new(s().BrowserWindow)({});",
        `const box0={};${aliases}box520.n=()=>0;n(100);`,
      ),
    );
    expect(analysis.electron.browser_windows).toHaveLength(1);
  });

  it("keeps a long loader-alias chain unknown", () => {
    // The forward closure still fails closed when the loader-alias chain
    // itself grows past the alias-selection budget.
    const aliases = Array.from(
      { length: 520 },
      (_, index) => `const box${index + 1}=box${index};`,
    ).join("");
    const analysis = analyzeJavaScriptStaticSource(
      bootstrap(
        EXTERNAL,
        "const s=n.n(n(45840));new(s().BrowserWindow)({});",
        `const box0=n;${aliases}box520.n=()=>0;n(100);`,
      ),
    );
    expect(analysis.electron.browser_windows).toEqual([]);
    expect(analysis.analysis_coverage).toMatchObject({
      examination: {
        semantic_resource_limits: expect.arrayContaining(["alias-selections"]),
      },
    });
  });

  it("counts Electron facts when hundreds of unrelated factories exhaust the alias budget", () => {
    // Each trivial factory assigns one fresh local to a shared variable, so a
    // per-write alias walk from that variable visits more than the 512
    // alias-selection budget even though no factory touches the loader.
    // The getter proof must not depend on that unrelated walk.
    const factories = Array.from(
      { length: 600 },
      (_, index) =>
        `${1000 + index}:(e,t,n)=>{const v${index}={};shared=v${index};}`,
    ).join(",");
    const source =
      `(()=>{let shared={};var m={45840:${EXTERNAL},100:(e,t,n)=>{"use strict";` +
      `const s=n.n(n(45840));new(s().BrowserWindow)({});s().ipcMain.handle("ready",()=>{});` +
      `},${factories}},c={};` +
      `function n(t){var r=c[t];if(void 0!==r)return r.exports;var o=c[t]={exports:{}};` +
      `return m[t](o,o.exports,n),o.exports}` +
      `n.n=e=>e&&e.__esModule?()=>e.default:()=>e;shared.n=()=>0;n(100);})();`;
    const analysis = analyzeJavaScriptStaticSource(source);
    expect(analysis.parse_error_count).toBe(0);
    expect(analysis.electron.browser_windows).toHaveLength(1);
    expect(analysis.electron.ipc).toHaveLength(1);
  });
});

describe("Webpack loader alias uncertainty through indirect aliases", () => {
  it.each([
    {
      label: "conditional",
      setup: "const a=flag?n:{};const b=a;b.n=()=>0;",
    },
    {
      label: "conditional alias",
      setup: "const maybe=flag?n:{};const alias=maybe;alias.n=()=>0;",
    },
    {
      label: "call-valued",
      setup: "const maybe=getLoader();const alias=maybe;alias.n=()=>0;",
    },
    {
      label: "saved before reassignment",
      setup:
        "let candidate=flag?n:{};const early=candidate;candidate={};" +
        "const late=candidate;let alias=early;if(otherFlag)alias=late;alias.n=()=>0;",
    },
  ])("keeps a write through an indirect $label alias unknown", ({ setup }) => {
    // Greptile P1 / Codex P2 on PR #13802: the write root aliases a
    // binding whose own initializer is uncertain (a conditional that may
    // be the loader, or an opaque call). The uncertainty must carry
    // through the identifier edge; accepting the root merely because its
    // first resolvable name resolves would keep the original getter even
    // when the write replaces it.
    const analysis = analyzeJavaScriptStaticSource(
      bootstrap(
        EXTERNAL,
        'const s=n.n(n(45840));new(s().BrowserWindow)({});s().ipcMain.handle("ready",()=>{});',
        `${setup}n(100);`,
      ),
    );
    expect(analysis.parse_error_count).toBe(0);
    expect(analysis.electron.browser_windows).toEqual([]);
    expect(analysis.electron.ipc).toEqual([]);
  });
});

describe("Webpack loader alias walk sharing", () => {
  it("keeps the getter when both saved values are fresh objects", () => {
    const analysis = analyzeJavaScriptStaticSource(
      bootstrap(
        EXTERNAL,
        "const s=n.n(n(45840));new(s().BrowserWindow)({});",
        "let candidate={};const early=candidate;candidate={};" +
          "const late=candidate;let alias=early;if(otherFlag)alias=late;alias.n=()=>0;n(100);",
      ),
    );
    expect(analysis.parse_error_count).toBe(0);
    expect(analysis.electron.browser_windows).toHaveLength(1);
  });

  it("reuses one shared chain across many writes without spending the alias budget", () => {
    // Greptile P1 / Codex P2 on PR #13802: the backward walk ran once per
    // member write, so 600 writes through the same 10-hop chain cost 600
    // walks. The verdict is cached per write root, so the chain is walked
    // once: the getter proof still holds and the alias budget stays
    // unspent, exactly as for one write through the chain.
    const chain = Array.from(
      { length: 10 },
      (_, index) => `const a${index + 1}=a${index};`,
    ).join("");
    const writes = "a10.n=()=>0;".repeat(600);
    const analysis = analyzeJavaScriptStaticSource(
      bootstrap(
        EXTERNAL,
        'const s=n.n(n(45840));new(s().BrowserWindow)({});s().ipcMain.handle("ready",()=>{});',
        `const a0={};${chain}${writes}n(100);`,
      ),
    );
    expect(analysis.parse_error_count).toBe(0);
    expect(analysis.electron.browser_windows).toHaveLength(1);
    expect(analysis.electron.ipc).toHaveLength(1);
    expect(
      analysis.analysis_coverage.examination.semantic_resource_limits,
    ).not.toContain("alias-selections");
  });
});

it("reports the alias budget when a destructured external alias chain exceeds it", () => {
  // 520 const hops exceed the default 512 alias selections; the origin is not
  // claimed, and the walk reports its limit instead of a silent absence.
  const hops = Array.from(
    { length: 520 },
    (_, index) => `const a${index + 1}=a${index};`,
  ).join("");
  const analysis = analyzeJavaScriptStaticSource(
    bootstrap(
      EXTERNAL,
      `const a0=n(45840);${hops}const{BrowserWindow}=a520;new BrowserWindow({});`,
    ),
  );
  expect(analysis.electron.browser_windows).toEqual([]);
  expect(analysis.analysis_coverage).toMatchObject({
    examination: {
      semantic_resource_limits: expect.arrayContaining(["alias-selections"]),
    },
  });
});

describe("exhausted CommonJS delegate-write receiver selections", () => {
  const writes = "while(flag)receiver=receiver[key];receiver[key]=0;";

  it.each([
    ["a closed local cycle", `let receiver={};${writes}`, 1],
    [
      "a Module stored in a property",
      `let receiver={host:module};${writes}`,
      0,
    ],
    [
      "a Module installed through a prior member write",
      `let receiver={};receiver.host=module;${writes}`,
      0,
    ],
    [
      "an opaque parameter",
      `function mutate(receiver){${writes}}mutate(module);`,
      0,
    ],
    [
      "a mutated prototype",
      `Object.prototype.host=module;let receiver={};${writes}`,
      0,
    ],
    [
      "indirect eval that can change inherited members",
      `(0, eval)(code);let receiver={};${writes}`,
      0,
    ],
    [
      "constructed code that can change inherited members",
      `Function(code)();let receiver={};${writes}`,
      0,
    ],
    [
      "an unfinished source closure",
      `let receiver=[${Array<string>(24).fill("0").join(",")}];${writes}`,
      0,
    ],
  ] as const)(
    "preserves the receiver proof for %s",
    (_name, sideEffect, expected) => {
      const source = bootstrap(EXTERNAL, CONSUMER, `${sideEffect}n(100);`);
      const parsed = parseJavaScriptSource(source, "main.cjs");
      if (parsed === null) throw new Error("Expected a parsed Webpack fixture");
      const analysis = analyzeParsedJavaScriptStaticSource(source, parsed, {
        alias_selections: 16,
      });
      expect(
        analysis.analysis_coverage.examination.semantic_resource_limits,
      ).toContain("alias-selections");
      expect(analysis.electron.browser_windows).toHaveLength(expected);
      expect(
        analysis.electron.ipc.filter(
          ({ resolution_basis }) => resolution_basis !== "wrapper-substitution",
        ),
      ).toHaveLength(expected);
    },
  );
});

describe("Webpack externals with a tampered runtime", () => {
  it.each([
    [
      "a replaced bootstrap loader",
      bootstrap(
        EXTERNAL,
        CONSUMER,
        "const o=n;n=k=>k===100?o(k):local;n(100);",
      ),
    ],
    [
      "a generator external",
      bootstrap('function*(e){e.exports=require("electron")}', CONSUMER),
    ],
    [
      "an async external",
      bootstrap('async e=>{e.exports=require("electron")}', CONSUMER),
    ],
    [
      "a loader that returns something else",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "return m[t](o,o.exports,n),o.exports}",
        "return m[t](o,o.exports,n),{BrowserWindow:class{}}}",
      ),
    ],
    [
      "a table slot replaced before loading",
      bootstrap(
        EXTERNAL,
        CONSUMER,
        "m[45840]=e=>{e.exports={BrowserWindow:class{}}};n(100);",
      ),
    ],
    [
      "a table slot replaced through an alias",
      bootstrap(EXTERNAL, CONSUMER, "const a=m;a[45840]=local;n(100);"),
    ],
    [
      "a slot replaced through the runtime exposure",
      bootstrap(EXTERNAL, CONSUMER, "n.m=m;n.m[45840]=local;n(100);"),
    ],
    [
      "a cache entry planted before loading",
      bootstrap(EXTERNAL, CONSUMER, "c[45840]={exports:local};n(100);"),
    ],
    [
      "a computed table key that may collide",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "c={};",
        "c={};m={...m,[key]:e=>{e.exports=local}};",
      ),
    ],
    [
      "an unresolved computed key in the table",
      bootstrap(EXTERNAL, CONSUMER).replace(
        `45840:${EXTERNAL},`,
        `45840:${EXTERNAL},[key]:e=>{e.exports=local},`,
      ),
    ],
  ])("keeps %s unresolved", (_name, source) => {
    expectUnresolved(source);
  });
});

describe("Webpack externals with a tampered loader or module object", () => {
  it.each([
    ["invoked", "n.i(runtimeChunks);"],
    ["read through an alias", "const install=n.i;install(runtimeChunks);"],
    ["read through a dynamic key", "n[runtimeMember](runtimeChunks);"],
    ["exposed with its namespace", "publish(n);"],
    [
      "reachable through a helper receiver",
      "n.run=function(){this.i(runtimeChunks)};n.run();",
    ],
  ])(
    "keeps an unknown chunk installation unresolved when %s",
    (_name, invoke) => {
      expectUnresolved(
        bootstrap(
          EXTERNAL,
          CONSUMER,
          `n.m=m;n.i=e=>{for(var k in e)n.m[k]=e[k]};${invoke}n(100);`,
        ),
      );
    },
  );

  it("does not treat a called assignment value as an unused installer", () => {
    expectUnresolved(
      bootstrap(
        EXTERNAL,
        CONSUMER,
        "n.m=m;(n.i=e=>{for(var k in e)n.m[k]=e[k]})(runtimeChunks);n(100);",
      ),
    );
  });

  it.each([
    [
      "cached exports rewritten through the runtime exposure",
      bootstrap(
        EXTERNAL,
        CONSUMER,
        "n.c=c;n(45840);n.c[45840].exports=local;n(100);",
      ),
    ],
    [
      "a pre-populated cache",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "c={};",
        "c={45840:{exports:local}};",
      ),
    ],
    [
      "exports rewritten in the returned sequence",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "return m[t](o,o.exports,n),o.exports}",
        "return m[t](o,o.exports,n),o.exports=local,o.exports}",
      ),
    ],
    [
      "exports rewritten before the return",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "return m[t](o,o.exports,n),o.exports}",
        "m[t](o,o.exports,n);o.exports=local;return o.exports}",
      ),
    ],
    [
      "an alias of the exposed table",
      bootstrap(EXTERNAL, CONSUMER, "n.m=m;const a=n.m;a[45840]=local;n(100);"),
    ],
    [
      "a rewritten module key",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "function n(t){",
        "function n(t){if(t===45840)t=100;",
      ),
    ],
    [
      "a dispatch behind a guard",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "return m[t](o,o.exports,n),o.exports}",
        "if(t===100)m[t](o,o.exports,n);return o.exports}",
      ),
    ],
    [
      "duplicate factory parameter names",
      bootstrap('function(e,e,n){e.exports=require("electron")}', CONSUMER),
    ],
    [
      "an accessor for module exports",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "var o=c[t]={exports:{}}",
        "var o=c[t]={get exports(){return local},set exports(v){}}",
      ),
    ],
  ])("keeps %s unresolved", (_name, source) => {
    expectUnresolved(source);
  });

  it.each([
    [
      "a cache cleared when the factory throws",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "return m[t](o,o.exports,n),o.exports}",
        "var i=!0;try{m[t].call(o.exports,o,o.exports,n),i=!1}finally{i&&delete c[t]}return o.exports}",
      ),
    ],
    [
      "the runtime exposing its cache",
      bootstrap(EXTERNAL, CONSUMER, "n.c=c;n(100);"),
    ],
    [
      "chunk installation through the runtime table",
      bootstrap(
        EXTERNAL,
        CONSUMER,
        "n.m=m;n.i=e=>{for(var k in e)n.m[k]=e[k]};n(100);",
      ),
    ],
    [
      "a loaded flag set before returning",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "return m[t](o,o.exports,n),o.exports}",
        "return m[t].call(o.exports,o,o.exports,n),o.loaded=!0,o.exports}",
      ),
    ],
  ])("still resolves with %s", (_name, source) => {
    expect(electronOf(source).browser_windows).toMatchObject([
      { preload_path: "./preload.js" },
    ]);
  });
});

describe("Webpack externals through the loader's completion paths", () => {
  const MISS_RETURN = "return m[t](o,o.exports,n),o.exports}";
  const missPath = (tail: string) =>
    bootstrap(EXTERNAL, CONSUMER).replace(MISS_RETURN, tail);

  // Falling off the end returns undefined, not the dispatched exports.
  it.each([
    ["returns only cached exports", missPath("m[t](o,o.exports,n)}")],
    [
      "has no returns",
      bootstrap(EXTERNAL, CONSUMER).replace(
        `var r=c[t];if(void 0!==r)return r.exports;var o=c[t]={exports:{}};${MISS_RETURN}`,
        "var o=c[t]={exports:{}};m[t](o,o.exports,n)}",
      ),
    ],
    [
      "returns from one branch",
      missPath("m[t](o,o.exports,n);if(t)return o.exports}"),
    ],
    [
      "returns from a try whose catch falls through",
      missPath("try{return m[t](o,o.exports,n),o.exports}catch(x){}}"),
    ],
    [
      "falls through a catch past a completing finally",
      missPath(
        "try{return m[t](o,o.exports,n),o.exports}catch(x){}finally{t}}",
      ),
    ],
    [
      "returns another value from a finally",
      missPath(
        "try{return m[t](o,o.exports,n),o.exports}finally{return local}}",
      ),
    ],
  ])("keeps a loader that %s unresolved", (_name, source) => {
    expectUnresolved(source);
  });

  it.each([
    [
      "returns exports from both branches",
      missPath(
        "m[t](o,o.exports,n);if(t)return o.exports;else return o.exports}",
      ),
    ],
    [
      "returns exports from a finally after a falling-through catch",
      missPath("try{m[t](o,o.exports,n)}catch(x){}finally{return o.exports}}"),
    ],
  ])("still resolves a loader that %s", (_name, source) => {
    expect(electronOf(source).browser_windows).toMatchObject([
      { preload_path: "./preload.js" },
    ]);
  });
});

describe("Webpack identity through erased TypeScript syntax", () => {
  it.each([
    [
      "the module table",
      bootstrap(
        EXTERNAL,
        CONSUMER,
        "interface RuntimeShape { m(): void } n(100);",
      ),
    ],
    [
      "the fresh module object",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "return m[t](o,o.exports,n)",
        "interface ModuleShape { o(): void } return m[t](o,o.exports,n)",
      ),
    ],
    [
      "the module table through a type query",
      bootstrap(EXTERNAL, CONSUMER, "type RuntimeShape = typeof m; n(100);"),
    ],
    [
      "the fresh module object through a type query",
      bootstrap(EXTERNAL, CONSUMER).replace(
        "return m[t](o,o.exports,n)",
        "type ModuleShape = typeof o; return m[t](o,o.exports,n)",
      ),
    ],
    [
      "the loader beside an uncalled installer",
      bootstrap(
        EXTERNAL,
        CONSUMER,
        "n.m=m;n.i=e=>{for(var k in e)n.m[k]=e[k]};interface RuntimeShape { n(): void } n(100);",
      ),
    ],
    [
      "the loader through a type query beside an uncalled installer",
      bootstrap(
        EXTERNAL,
        CONSUMER,
        "n.m=m;n.i=e=>{for(var k in e)n.m[k]=e[k]};type RuntimeShape = typeof n; n(100);",
      ),
    ],
  ])("does not let erased TypeScript syntax escape %s", (_name, source) => {
    const electron = electronOf(source);
    expect(electron.browser_windows).toMatchObject([
      { preload_path: "./preload.js" },
    ]);
    expect(electron.ipc).toMatchObject([
      { channel: "get-connections", side: "main" },
    ]);
  });

  it.each([
    "const shape = { [m]: true }; n(100);",
    "const kind = typeof m; n(100);",
    "m.extra; n(100);",
  ])(
    "keeps an actual table reference outside the loader unproven: %s",
    (entry) => {
      expectUnresolved(bootstrap(EXTERNAL, CONSUMER, entry));
    },
  );
});

describe("Electron members destructured from a Webpack external binding", () => {
  const WINDOW = 'webPreferences:{preload:"./p.js",nodeIntegration:true}';
  const directIpc = (source: string) =>
    electronOf(source).ipc.filter(
      ({ resolution_basis: basis }) => basis !== "wrapper-substitution",
    );

  it.each([
    ["a shorthand pattern", "const{BrowserWindow}=s;new BrowserWindow"],
    ["a renamed pattern", "const{BrowserWindow:W}=s;new W"],
    ["a two-hop alias", "const w=s;const{BrowserWindow}=w;new BrowserWindow"],
    ["a plain alias", "const w=s;new w.BrowserWindow"],
  ])("follows the window class through %s", (_name, consumer) => {
    expect(
      electronOf(
        bootstrap(EXTERNAL, `const s=n(45840);${consumer}({${WINDOW}});`),
      ).browser_windows,
    ).toMatchObject([{ preload_path: "./p.js" }]);
  });

  it.each([
    [
      "a top-level registration",
      'const s=n(45840);const{app,ipcMain}=s;ipcMain.handle("chan",async()=>[]);',
    ],
    [
      "a guarded registration in a nested function",
      'const s=n(45840);const{app,ipcMain}=s;const init=()=>{if(!ipcMain||!app)return;ipcMain.on("chan",()=>{})};init();',
    ],
  ])("follows destructured IPC through %s", (_name, consumer) => {
    expect(directIpc(bootstrap(EXTERNAL, consumer))).toMatchObject([
      { channel: "chan", side: "main" },
    ]);
  });

  it.each([
    [
      "a reassigned external binding",
      "let s=n(45840);s=other;const{BrowserWindow}=s;",
    ],
    [
      "an overwritten class member",
      "const s=n(45840);s.BrowserWindow=class{};const{BrowserWindow}=s;",
    ],
    [
      "an overwritten member through an alias",
      "const s=n(45840);const w=s;w.BrowserWindow=class{};const{BrowserWindow}=s;",
    ],
    ["a cyclic alias", "var a=b,b=a;const{BrowserWindow}=a;"],
    [
      "an alias read before its hoisted source is initialized",
      "var saved=s;var s=n(45840);const{BrowserWindow}=saved;",
    ],
    ["a different table key", "const s=n(45841);const{BrowserWindow}=s;"],
    [
      "a rebindable binding exposed to direct eval",
      "let s=n(45840);eval(code);const{BrowserWindow}=s;",
    ],
  ])("keeps %s unresolved", (_name, prefix) => {
    expect(
      electronOf(
        bootstrap(EXTERNAL, `${prefix}new BrowserWindow({${WINDOW}});`),
      ).browser_windows,
    ).toEqual([]);
  });

  it("keeps a require alias exposed to direct eval unresolved", () => {
    expect(
      electronOf(
        `let s=require("electron");eval(code);const{BrowserWindow}=s;new BrowserWindow({${WINDOW}});`,
      ).browser_windows,
    ).toEqual([]);
  });
});
