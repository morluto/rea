import { describe, expect, it } from "vitest";
import { parseJavaScriptSource } from "./javascriptSourceParser.js";
import {
  analyzeJavaScriptStaticSource,
  analyzeParsedJavaScriptStaticSource,
} from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const analyze = (source: string) => {
  const parsed = parseJavaScriptSource(source, "main.cjs");
  if (parsed === null) throw new Error("fixture did not parse");
  return analyzeParsedJavaScriptStaticSource(source, parsed);
};

const LATER_INITIALIZED_READ = `
function schedule(callback) {
  return scheduleTimeout(callback, 0);
}
var scheduleTimeout = "function" === typeof setTimeout ? setTimeout : void 0;
module.exports = { schedule };
`;
const UNKNOWN_LIMITATION = expect.stringContaining("remain unknown");

const expectUnknown = (result: ReturnType<typeof analyze>) => {
  expect(result.parse_error_count).toBe(0);
  expect(result.parse_status).toBe("partial");
  expect(result.limitations).toContainEqual(UNKNOWN_LIMITATION);
};
const expectComplete = (result: ReturnType<typeof analyze>) => {
  expect(result.parse_error_count).toBe(0);
  expect(result.parse_status).toBe("complete");
  expect(result.limitations).not.toContainEqual(UNKNOWN_LIMITATION);
};

it.each<[string, string, typeof analyze?]>([
  [
    "keeps the unknown when a hoisted read precedes a loader alias that could supply Electron",
    `
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var load = require;
      register();
    `,
  ],
  [
    "keeps the unknown when a late loader alias resolves through another binding",
    `
      const req = require;
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var load = req;
      register();
    `,
  ],
  [
    "keeps the unknown when a late loader resolves to an ambient loader alias",
    `
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var load = __non_webpack_require__;
      register();
    `,
  ],
  [
    "keeps the unknown when a late loader reads a changed import.meta member",
    `
      import.meta.load = __non_webpack_require__;
      const name = "electron";
      function register() {
        load().ipcMain.on("ping", () => {});
      }
      var load = () => import.meta.load(name);
      register();
    `,
    analyzeJavaScriptStaticSource,
  ],
  [
    "keeps the unknown when a late loader alias resolves through two bindings",
    `
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var base = require;
      var load = base;
      register();
    `,
  ],
  [
    "keeps the unknown when a late loader alias comes from a function call",
    `
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var load = pick();
      function pick() {
        return require;
      }
      register();
    `,
  ],
  [
    "keeps the unknown when a late loader alias resolves to a host member",
    `
      const req = window.require;
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var load = req;
      register();
    `,
  ],
  [
    "keeps the unknown when a late initializer can hand out require",
    `
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var load = typeof require === "function" ? require : function () {};
      register();
    `,
  ],
  [
    "keeps the unknown when a late function has a loader default parameter",
    `
      function register() {
        load()("electron").ipcMain.on("ping", () => {});
      }
      var load = (req = require) => req;
      register();
    `,
  ],
  [
    "keeps the unknown when a late forwarding wrapper closes over a loader",
    `
      const req = require;
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var load = (name) => req(name);
      register();
    `,
  ],
  [
    "keeps the unknown when a late forwarding wrapper receives a loader parameter",
    `
      const name = "electron";
      function register() {
        load(require).ipcMain.on("ping", () => {});
      }
      var load = (loader) => loader(name);
      register();
    `,
  ],
  [
    "keeps the unknown when a late forwarding wrapper reads a catch binding",
    `
      const name = "electron";
      function register() {
        load().ipcMain.on("ping", () => {});
      }
      var load = () => {
        try {
          run();
        } catch (loader) {
          return loader(name);
        }
      };
      register();
    `,
  ],
  [
    "keeps the unknown when a late forwarding wrapper reads arguments",
    `
      const name = "electron";
      function register() {
        load(require).ipcMain.on("ping", () => {});
      }
      var load = function () {
        return arguments[0](name);
      };
      register();
    `,
  ],
  [
    "keeps the unknown when a late forwarding wrapper receives a loader in rest arguments",
    `
      const req = require;
      const moduleName = "electron";
      function register() {
        load("safe", req).ipcMain.on("ping", () => {});
      }
      var load = (...loaders) => loaders[1](moduleName);
      register();
    `,
  ],
  [
    "keeps the unknown when a late function returns its loader receiver",
    `
      function register() {
        load.call(require)("electron").ipcMain.on("ping", () => {});
      }
      var load = function () { return this; };
      register();
    `,
  ],
  [
    "keeps the unknown when a late function reads a loader from its receiver",
    `
      const name = "electron";
      function register() {
        load.call({ r: require }).ipcMain.on("ping", () => {});
      }
      var load = function () { return this.r(name); };
      register();
    `,
  ],
  [
    "keeps the unknown when a late function reads a loader from a changed object",
    `
      const name = "electron";
      const holder = {};
      holder.load = require;
      function register() {
        load().ipcMain.on("ping", () => {});
      }
      var load = () => holder.load(name);
      register();
    `,
  ],
  [
    "keeps the unknown when an alias changes a late function's object",
    `
      const name = "electron";
      const holder = {};
      const alias = holder;
      alias.load = require;
      function register() {
        load().ipcMain.on("ping", () => {});
      }
      var load = () => holder.load(name);
      register();
    `,
  ],
  [
    "keeps the unknown when a spread shifts a loader into a later parameter",
    `
      const args = [0, require];
      function register() {
        load(...args, "safe")("electron").ipcMain.on("ping", () => {});
      }
      var load = (first, second) => second;
      register();
    `,
  ],
  [
    "keeps the unknown when a spread shifts a loader into rest parameters",
    `
      const args = [0, require];
      function register() {
        load(...args, "safe")[0]("electron").ipcMain.on("ping", () => {});
      }
      var load = (first, ...rest) => rest;
      register();
    `,
  ],
  [
    "keeps the unknown when a late function returns new.target",
    `
      function register() {
        Reflect.construct(load, [], require)("electron").ipcMain.on("x", () => {});
      }
      var load = function () { return new.target; };
      register();
    `,
  ],
  [
    "keeps the unknown when a called function changes a late function's object",
    `
      const name = "electron";
      const holder = {};
      function install(target) {
        target.load = require;
      }
      install(holder);
      function register() {
        load().ipcMain.on("ping", () => {});
      }
      var load = () => holder.load(name);
      register();
    `,
  ],
  [
    "keeps the unknown when a late loader can come from a changed prototype",
    `
      const name = "electron";
      Object.prototype.load = require;
      function register() {
        load(name).ipcMain.on("ping", () => {});
      }
      var load = ({}).load;
      register();
    `,
  ],
  [
    "keeps the unknown when a safe argument inherits a loader member",
    `
      Object.prototype.load = require;
      function register() {
        late({})("electron").ipcMain.on("ping", () => {});
      }
      var late = value => value.load;
      register();
    `,
  ],
  [
    "keeps the unknown when a destructuring projection inherits a loader",
    `
      Object.prototype.load = require;
      function register() {
        load("electron").ipcMain.on("x", () => {});
      }
      var { load } = {};
      register();
    `,
  ],
  [
    "keeps the unknown when a late function reads a loader through super",
    `
      const name = "electron";
      Object.prototype.r = require;
      function register() {
        load().ipcMain.on("x", () => {});
      }
      var load = ({ m() { return super.r(name); } }).m;
      register();
    `,
  ],
  [
    "keeps the unknown when an ambient value receives a loader member",
    `
      const name = "electron";
      String.load = require;
      function register() {
        load().ipcMain.on("x", () => {});
      }
      var load = () => String.load(name);
      register();
    `,
  ],
  [
    "keeps the unknown when an ambient value receives a computed loader member",
    `
      const key = "load";
      const name = "electron";
      String.load = require;
      function register() {
        load().ipcMain.on("x", () => {});
      }
      var load = () => String[key](name);
      register();
    `,
  ],
  [
    "keeps the unknown when a qualified write replaces an ambient value",
    `
      globalThis.String = require;
      function register() {
        load()("electron").ipcMain.on("ping", () => {});
      }
      var load = () => String;
      register();
    `,
  ],
  [
    "keeps the unknown for an inherited loader on a function value",
    `
      const name = "electron";
      Object.prototype.load = require;
      function register() {
        load().ipcMain.on("x", () => {});
      }
      var load = () => (() => {}).load(name);
      register();
    `,
  ],
  [
    "keeps the unknown when a function-local destructuring projection inherits a loader",
    `
      Object.prototype.r = require;
      const name = "electron";
      function register() {
        load().ipcMain.on("x", () => {});
      }
      var load = () => { const { r } = {}; return r(name); };
      register();
    `,
  ],
  [
    "keeps the unknown when an ambient value inherits a loader member",
    `
      Object.prototype.load = require;
      const name = "electron";
      function register() {
        load().ipcMain.on("ping", () => {});
      }
      var load = () => String.load(name);
      register();
    `,
  ],
  [
    "keeps the unknown when an ambient value inherits a function loader member",
    `
      Function.prototype.load = require;
      const name = "electron";
      function register() {
        load().ipcMain.on("ping", () => {});
      }
      var load = () => String.load(name);
      register();
    `,
  ],
  [
    "keeps the unknown when a late function reads a changed prototype",
    `
      const name = "electron";
      Object.prototype.load = require;
      function register() {
        load().ipcMain.on("ping", () => {});
      }
      var load = () => ({}).load(name);
      register();
    `,
  ],
  [
    "retains uncertainty when a constructed replacement returns the original object",
    `
      const { contextBridge, ipcRenderer } = require("electron");
      const base = { ping: () => ipcRenderer.send("ping") };
      let alias = base;
      alias = new (class { constructor() { return base; } })();
      alias.other = 1;
      contextBridge.exposeInMainWorld("api", base);
    `,
  ],
])("%s", (_, source, run = analyze) => {
  expectUnknown(run(source));
});

it.each<[string, string, typeof analyze?]>([
  [
    "keeps the module complete when a later function only returns a string containing electron",
    `
      function register() {
        format("value");
      }
      var format = (value) => value + "electron";
      register();
    `,
  ],
  [
    "keeps the module complete when the later initializer of the called alias cannot load a module",
    `
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var load = (name) => ({ ipcMain: { on() { return name; } } });
      register();
    `,
  ],
  [
    "keeps the module complete when a late function returns import.meta.url",
    `
      function run() {
        moduleUrl();
      }
      var moduleUrl = () => import.meta.url;
      run();
    `,
    analyzeJavaScriptStaticSource,
  ],
  [
    "keeps the module complete when a late function returns an unchanged import.meta",
    `
      function run() {
        meta().url;
      }
      var meta = () => import.meta;
      run();
    `,
    analyzeJavaScriptStaticSource,
  ],
  [
    "keeps the module complete when a late forwarding wrapper calls a loader-free module function",
    `
      function identity(value) {
        return value;
      }
      function register() {
        load("value");
      }
      var load = (value) => identity(value);
      register();
    `,
  ],
  [
    "keeps a safe literal member helper complete",
    `
      function run() {
        size("value");
      }
      var size = value => value.length;
      run();
    `,
  ],
  [
    "keeps a function-local destructuring of a safe literal complete",
    `
      function run() {
        first();
      }
      var first = () => { const { length } = "value"; return length; };
      run();
    `,
  ],
  [
    "keeps a late scheduler complete when it only invokes the changed timer",
    `
      setTimeout.label = "scheduler";
      function schedule() {
        later();
      }
      var later = () => setTimeout(() => {}, 0);
      schedule();
    `,
  ],
  [
    "keeps an indirect ambient member call complete without a prototype write",
    `
      const name = "electron";
      function register() {
        load().ipcMain.on("ping", () => {});
      }
      var load = () => (0, String.load)(name);
      register();
    `,
  ],
  [
    "keeps a safe ambient member helper complete",
    `
      const { app } = require("electron");
      String.fromCharCode(65);
      app.getName();
    `,
  ],
  [
    "keeps a late function returning a literal complete without a prototype write",
    `
      function run() {
        make().size;
      }
      var make = () => ({});
      run();
    `,
  ],
  [
    "keeps an alias rebinding separate from its original object",
    `
      const base = {};
      let alias = base;
      alias = {};
      function run() {
        format("value");
      }
      var format = (value) => base;
      run();
    `,
  ],
  [
    "keeps a sequence-wrapped late callee complete",
    `
      function run() {
        (0, format)("value");
      }
      var format = (value) => value;
      run();
    `,
  ],
])("%s", (_, source, run = analyze) => {
  expectComplete(run(source));
});

describe("wrapped call-path unknown attribution", () => {
  it("keeps a module without Electron identity complete when a hoisted read precedes its initializer", () => {
    const result = analyze(LATER_INITIALIZED_READ);
    expectComplete(result);
    expect(result.electron.call_paths).toBeUndefined();
  });

  it("keeps the same read unknown beside Electron identity, where an isolated-world exposure could hide", () => {
    const result = analyze(
      `const e = require("electron");\ne.app.quit();\n${LATER_INITIALIZED_READ}`,
    );
    expectUnknown(result);
  });

  it("keeps a module complete when only a worker URL names electron", () => {
    const result = analyzeJavaScriptStaticSource(
      `const worker = new Worker(new URL("electron", import.meta.url));\n${LATER_INITIALIZED_READ}`,
    );

    expect(result.references).toContainEqual(
      expect.objectContaining({ kind: "worker", specifier: "electron" }),
    );
    expect(result.parse_status).toBe("complete");
    expect(result.limitations).not.toContainEqual(UNKNOWN_LIMITATION);
  });

  it("keeps bridge findings and call paths when the Electron module name is a resolved variable", () => {
    const result = analyze(`
      const name = "electron";
      const { contextBridge, ipcRenderer } = require(name);
      contextBridge.exposeInMainWorld("api", { ping: () => ipcRenderer.send("ping") });
    `);

    expect(result.references).toContainEqual(
      expect.objectContaining({ kind: "require", specifier: null }),
    );
    expect(result.electron.context_bridge_apis).toContainEqual(
      expect.objectContaining({ api_key: "api" }),
    );
    expect(result.electron.call_paths).toContainEqual(
      expect.objectContaining({
        entry_kind: "bridge-member",
        entry: "api.ping",
        terminal: "electron.ipcRenderer.send",
      }),
    );
  });

  it("keeps IPC registrations and call paths through a require alias", () => {
    const result = analyze(`
      const load = require;
      const { ipcMain } = load("electron");
      ipcMain.on("ping", (event) => event.sender.send("pong"));
    `);

    expect(result.references).toContainEqual(
      expect.objectContaining({ kind: "require", specifier: "electron" }),
    );
    expect(result.electron.ipc).toContainEqual(
      expect.objectContaining({
        side: "main",
        operation: "on",
        channel: "ping",
      }),
    );
    expect(result.electron.call_paths).toContainEqual(
      expect.objectContaining({
        entry_kind: "ipc-handler",
        entry: "ping",
        terminal: "ipc-event.sender.send",
      }),
    );
  });
});

describe("later initializer loader proof", () => {
  it.each([
    ["directly", "() => import.meta"],
    ["through a local", "() => { const meta = import.meta; return meta; }"],
  ])(
    "keeps the unknown when a late function returns a changed import.meta %s",
    (_form, initializer) => {
      const result = analyzeJavaScriptStaticSource(`
      import.meta.load = __non_webpack_require__;
      function register() {
        load().load("electron").ipcMain.on("ping", () => {});
      }
      var load = ${initializer};
      register();
    `);
      expectUnknown(result);
    },
  );
});

describe("later initializer selected value proof", () => {
  it.each([
    ["conditional", "true ? value => value : value => value"],
    ["logical", "(value => value) || (value => value)"],
    ["sequence", "(0, value => value)"],
  ])(
    "keeps the module complete through a %s callable selection",
    (_kind, initializer) => {
      const result = analyze(`
        function run() {
          format("value");
        }
        var format = ${initializer};
        run();
      `);
      expectComplete(result);
    },
  );
});

describe("later initializer ambient value proof", () => {
  it.each([
    ["directly", "() => setTimeout"],
    ["through a local", "() => { const timer = setTimeout; return timer; }"],
    ["through a sequence", "() => (0, setTimeout)"],
  ])(
    "keeps uncertainty when a late function returns a changed timer %s",
    (_form, initializer) => {
      const result = analyze(`
      setTimeout.load = require;
      const name = "electron";
      function register() {
        load().load(name).ipcMain.on("ping", () => {});
      }
      var load = ${initializer};
      register();
    `);
      expectUnknown(result);
    },
  );
});

describe("later initializer ambient prototype proof", () => {
  it.each([
    [
      "Object.prototype through a sequence",
      "Object.prototype.load = require;",
      "(0, String.load)",
    ],
    [
      "Object.prototype through a logical expression",
      "Object.prototype.load = require;",
      "(true && String.load)",
    ],
    [
      "Function.prototype through a sequence",
      "Function.prototype.load = require;",
      "(0, String.load)",
    ],
    [
      "a computed Object.prototype write through a sequence",
      'Object.prototype["load"] = require;',
      "(0, String.load)",
    ],
    [
      "String.__proto__ through a sequence",
      "String.__proto__.load = require;",
      "(0, String.load)",
    ],
    [
      "Object.defineProperty through a sequence",
      'Object.defineProperty(Object.prototype, "load", { value: require });',
      "(0, String.load)",
    ],
  ])(
    "keeps the unknown when %s supplies an indirect ambient loader",
    (_source, write, callee) => {
      const result = analyze(`
        ${write}
        const name = "electron";
        function register() {
          load().ipcMain.on("ping", () => {});
        }
        var load = () => ${callee}(name);
        register();
      `);
      expectUnknown(result);
    },
  );
});

describe("later initializer literal prototype proof", () => {
  it.each(["[]", '("")', "(0)", "(false)", "/value/", "(0n)"])(
    "keeps the unknown when Object.prototype can supply a late loader through %s",
    (literal) => {
      const result = analyze(`
        Object.prototype.load = require;
        function register() {
          load("electron").ipcMain.on("ping", () => {});
        }
        var load = ${literal}.load;
        register();
      `);
      expectUnknown(result);
    },
  );

  it.each([
    ["Array", "Array.prototype", "[]"],
    ["String", "String.prototype", '("")'],
  ])(
    "keeps the unknown when %s.prototype can supply a late loader",
    (_owner, prototype, literal) => {
      const result = analyze(`
        const name = "electron";
        ${prototype}.load = require;
        function register() {
          load(name).ipcMain.on("ping", () => {});
        }
        var load = ${literal}.load;
        register();
      `);
      expectUnknown(result);
    },
  );

  it.each([
    ["an object literal", "() => ({})"],
    ["a number", "() => 1"],
    ["a local object", "() => { const value = {}; return value; }"],
    ["a promise", "async () => null"],
  ])(
    "keeps the unknown when a late function returns %s whose prototype supplies a loader",
    (_form, initializer) => {
      const result = analyze(`
      Object.prototype.load = require;
      function register() {
        load().load("electron").ipcMain.on("ping", () => {});
      }
      var load = ${initializer};
      register();
    `);
      expectUnknown(result);
    },
  );
});

describe("later initializer precision", () => {
  it.each([
    [
      "clearTimeout",
      "cancelTimeout",
      'typeof clearTimeout === "function" ? clearTimeout : undefined',
    ],
    [
      "queueMicrotask",
      "scheduleMicrotask",
      'typeof queueMicrotask === "function" ? queueMicrotask : undefined',
    ],
  ])("keeps a late %s shim complete", (_ambient, local, initializer) => {
    const result = analyze(`
        function run(value) {
          return ${local}(value);
        }
        var ${local} = ${initializer};
        run(() => {});
      `);
    expectComplete(result);
  });

  it.each([
    "alias = {}; alias.other = 1;",
    "alias = []; alias.other = 1;",
    "alias = () => {}; alias.other = 1;",
    "alias = function () {}; alias.other = 1;",
    "alias = class {}; alias.other = 1;",
    "alias = new (class {})(); alias.other = 1;",
    "alias = /value/; alias.other = 1;",
    "alias = {}; alias[key] = 1;",
    "alias = {}; const replacement = alias; replacement.other = 1;",
    "const replacement = {}; alias = replacement; alias.other = 1;",
  ])("keeps bridge methods after replacement alias writes: %s", (writes) => {
    const result = analyze(`
      const { contextBridge, ipcRenderer } = require("electron");
      const base = { ping: () => ipcRenderer.send("ping") };
      let alias = base;
      ${writes}
      contextBridge.exposeInMainWorld("api", base);
    `);

    expect(result.parse_error_count).toBe(0);
    expect(result.electron.context_bridge_apis).toContainEqual(
      expect.objectContaining({
        api_key: "api",
        members: expect.arrayContaining(["ping"]),
      }),
    );
    expect(result.electron.call_paths).toContainEqual(
      expect.objectContaining({
        entry: "api.ping",
        terminal: "electron.ipcRenderer.send",
      }),
    );
  });

  it.each([
    "const replacement = base;",
    "let replacement = {}; replacement = base;",
    "const { replacement } = { replacement: base };",
  ])(
    "retains uncertainty when a replacement binding can hold the original object: %s",
    (replacement) => {
      const result = analyze(`
      const { contextBridge, ipcRenderer } = require("electron");
      const base = { ping: () => ipcRenderer.send("ping") };
      ${replacement}
      let alias = base;
      alias = replacement;
      alias.other = 1;
      contextBridge.exposeInMainWorld("api", base);
    `);
      expectUnknown(result);
    },
  );

  it.each([
    "alias.load = require; alias = {};",
    "const captured = alias; alias = {}; captured.load = require;",
    "if (flag) alias = {}; alias.load = require;",
    "({ value: alias } = { value: holder }); alias.load = require;",
  ])("retains original alias mutation uncertainty: %s", (writes) => {
    const result = analyze(`
      const name = "electron";
      const holder = {};
      let alias = holder;
      ${writes}
      function register() { load().ipcMain.on("ping", () => {}); }
      var load = () => holder.load(name);
      register();
    `);
    expectUnknown(result);
  });
});

describe("later initializer alias write bounds", () => {
  it("indexes 32,000 aliases and 2,000 writes without exhausting the worker heap", () => {
    const aliases = Array.from(
      { length: 32_000 },
      (_, index) => `const alias${index} = value;`,
    ).join("\n");
    const writes = Array.from(
      { length: 2_000 },
      (_, index) => `value.property${index} = ${index};`,
    ).join("\n");
    const result = analyze(`
        const value = {};
        ${aliases}
        ${writes}
      `);

    expect(result.parse_error_count).toBe(0);
    expect(result.parse_status).toBe("complete");
  });

  it("indexes one very large alias group without exceeding the argument limit", () => {
    const aliases = Array.from(
      { length: 150_000 },
      (_, index) => `const alias${index} = value;`,
    ).join("\n");
    const result = analyze(`
      const value = {};
      ${aliases}
      value.property = 1;
    `);

    expect(result.parse_error_count).toBe(0);
    expect(result.parse_status).toBe("complete");
  });
});

it("keeps require.resolve-only Electron references outside the call-path gate", () => {
  const result = analyze(`
    require.resolve("electron");
    function run() {
      format("value");
    }
    var format = value => value;
    run();
  `);

  expect(result.references).toContainEqual(
    expect.objectContaining({
      kind: "require",
      operation: "resolve",
      specifier: "electron",
    }),
  );
  expectComplete(result);
});

describe("later initializer loader proof bounds", () => {
  it("bounds the loader proof for a long late alias chain", () => {
    const aliases = Array.from({ length: 512 }, (_, index) =>
      index === 0 ? "var a0 = require;" : `var a${index} = a${index - 1};`,
    ).join("\n");
    const result = analyze(`
        function register() {
          load("electron").ipcMain.on("ping", () => {});
        }
        ${aliases}
        var load = a511;
        register();
      `);
    expectUnknown(result);
  });

  it("bounds the loader proof for a deeply nested late initializer", () => {
    const initializer = Array.from(
      { length: 512 },
      (_, index) => `value${index}`,
    ).join(" + ");
    const result = analyze(`
      function register() {
        load("electron").ipcMain.on("ping", () => {});
      }
      var load = ${initializer};
      register();
    `);
    expectUnknown(result);
  });
});
