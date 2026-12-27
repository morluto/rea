import { expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { analyzeCommonJsStaticFixture } from "../../../tests/fixtures/javascriptCommonJsAnalysis.js";

it.each([
  "module.require = replacement;",
  "const holder = { loader: module }; holder.loader.require = replacement;",
  "const holder = {}; holder.loader = module; holder.loader.require = replacement;",
])(
  "does not prove Electron exports after a delegate replacement: %s",
  (write) => {
    const analysis = analyzeJavaScriptStaticSource(
      `${write} const { BrowserWindow } = require("electron"); new BrowserWindow();`,
    );
    expect(analysis.electron.browser_windows).toEqual([]);
    expect(analysis.references).toEqual([
      expect.objectContaining({ kind: "require", specifier: null }),
    ]);
  },
);

it.each([
  [
    'const { app } = require("electron"); app.setAppPath("./other");',
    true,
    true,
  ],
  [
    'import { app as runtime } from "electron/main"; runtime.setAppPath(path);',
    true,
  ],
  [
    'import * as electron from "electron"; electron.app.setAppPath("./other");',
    true,
  ],
  [
    'const { app } = require("electron"); const runtime = app; runtime.setAppPath("./other");',
    true,
    true,
  ],
  [
    'const { app } = require("electron"); const copy = { ...{ app } }; copy.app.setAppPath("./other");',
    true,
    true,
  ],
  [
    'const { app } = require("electron"); const change = app.setAppPath; change("./other");',
    true,
    true,
  ],
  ['const app = { setAppPath() {} }; app.setAppPath("./other");', false],
  [
    'import { app } from "electron"; function local(app) { app.setAppPath("./other"); }',
    false,
  ],
  [
    'const electron = { app: { setAppPath() {} } }; electron.app.setAppPath("./other");',
    false,
  ],
])(
  "retains Electron application path changes by binding identity: %s",
  (source, expected, commonJs = false) => {
    const analysis = commonJs
      ? analyzeCommonJsStaticFixture(source)
      : analyzeJavaScriptStaticSource(source);
    expect(analysis.parse_error_count).toBe(0);
    expect(analysis.electron.app_path_changes ?? []).toEqual(
      expected
        ? [
            expect.objectContaining({
              module_key: null,
              location: expect.any(Object),
            }),
          ]
        : [],
    );
  },
);

it.each([
  ['app.setAppPath.call(app, "./other");', true],
  ['app.setAppPath.apply(app, ["./other"]);', true],
  ['Reflect.apply(app.setAppPath, app, ["./other"]);', true],
  [
    'const invoke = Reflect.apply; invoke(app.setAppPath, app, ["./other"]);',
    true,
  ],
  [
    'const invoke = Reflect.apply.bind(Reflect); invoke(app.setAppPath, app, ["./other"]);',
    true,
  ],
  [
    'const invoke = Reflect.apply; Reflect.apply = () => {}; invoke(app.setAppPath, app, ["./other"]);',
    true,
  ],
  ['const change = app.setAppPath.bind(app); change("./other");', true],
  ['app["setAppPath"][`call`](app, "./other");', true],
  [
    'const runtime = app; runtime.setAppPath.apply(runtime, ["./other"]);',
    true,
  ],
  ['const change = app.setAppPath; change.call(app, "./other");', true],
  ['function local(app) { app.setAppPath.call(app, "./other"); }', false],
  [
    'const local = { setAppPath() {} }; local.setAppPath.bind(local)("./other");',
    false,
  ],
  ['app.setAppPath.other(app, "./other");', false],
  [
    'const Reflect = { apply() {} }; Reflect.apply(app.setAppPath, app, ["./other"]);',
    false,
  ],
  [
    'Reflect.apply = () => {}; Reflect.apply(app.setAppPath, app, ["./other"]);',
    false,
  ],
  [
    'const local = { setAppPath() {} }; Reflect.apply(local.setAppPath, local, ["./other"]);',
    false,
  ],
])(
  "retains indirect application path changes by Electron identity: %s",
  (call, expected) => {
    const analysis = analyzeCommonJsStaticFixture(`
    const { app } = require("electron");
    ${call}
  `);
    expect(analysis.parse_error_count).toBe(0);
    expect(analysis.electron.app_path_changes ?? []).toEqual(
      expected
        ? [
            expect.objectContaining({
              module_key: null,
              location: expect.any(Object),
            }),
          ]
        : [],
    );
  },
);

const netTarget = '"https://api.example.test/v1/config"';

it.each([
  [`const { net } = require("electron"); net.fetch(${netTarget});`, true, true],
  [`import { net } from "electron/main"; net.request(${netTarget});`, true],
  [
    `import * as electron from "electron"; electron.net.fetch(${netTarget});`,
    true,
  ],
  [
    `const electron = require("electron"); electron.net.request(${netTarget}).end();`,
    true,
    true,
  ],
  [`import electron from "electron"; electron.net?.fetch(${netTarget});`, true],
  [
    `const { net } = require("electron"); const { fetch } = net; fetch(${netTarget});`,
    true,
    true,
  ],
  [
    `const net = { fetch(value) { return value; } }; net.fetch(${netTarget});`,
    false,
  ],
  [
    `import { net } from "electron"; function local(net) { net.request(${netTarget}); }`,
    false,
  ],
  [
    `const { net } = require("electron"); net.fetch = (value) => value; net.fetch(${netTarget});`,
    false,
    true,
  ],
  [`const net = require("net"); net.request(${netTarget});`, false, true],
])(
  "observes Electron net requests only through proven module identity: %s",
  (source, proven, commonJs = false) => {
    const analysis = commonJs
      ? analyzeCommonJsStaticFixture(source)
      : analyzeJavaScriptStaticSource(source);
    expect(analysis.parse_error_count).toBe(0);
    expect(
      analysis.endpoints.map(({ value, interpretation }) => ({
        value,
        interpretation,
      })),
    ).toEqual([
      {
        value: "https://api.example.test/v1/config",
        interpretation: proven ? undefined : "candidate",
      },
    ]);
  },
);

it("keeps Electron net requests candidates until the require loader is established", () => {
  const source = `
    const { net } = require("electron");
    const exact = "https://api.example.test/v1/exact";
    net.fetch(${netTarget});
    net.request(exact);
    net.request(runtimeOptions);
  `;
  const targets = (interpretation: "candidate" | undefined) => [
    {
      value: "https://api.example.test/v1/config",
      interpretation,
      resolution: undefined,
    },
    {
      value: "https://api.example.test/v1/exact",
      interpretation,
      resolution: undefined,
    },
    { value: "runtimeOptions", interpretation, resolution: "partial" },
  ];
  const summary = (
    analysis: ReturnType<typeof analyzeJavaScriptStaticSource>,
  ) =>
    analysis.endpoints.map(({ value, interpretation, resolution }) => ({
      value,
      interpretation,
      resolution,
    }));
  expect(summary(analyzeJavaScriptStaticSource(source))).toEqual(
    targets("candidate"),
  );
  expect(summary(analyzeCommonJsStaticFixture(source))).toEqual(
    targets(undefined),
  );
});

it("recovers APIs through an ES module default import of Electron", () => {
  const analysis = analyzeJavaScriptStaticSource(`
    import electron from "electron";
    const { ipcMain } = electron;
    new electron.BrowserWindow({ webPreferences: { preload: "./preload.js" } });
    electron.contextBridge.exposeInMainWorld("api", { ping: true });
    electron.ipcRenderer.invoke("default:ping");
    ipcMain.handle("destructured:ping", () => "pong");
    electron.default.ipcMain.handle("nested-default", () => "local");
  `);

  expect(analysis.electron.browser_windows).toMatchObject([
    { preload_path: "./preload.js" },
  ]);
  expect(analysis.electron.context_bridge_apis).toMatchObject([
    { api_key: "api", members: ["ping"] },
  ]);
  expect(
    analysis.electron.ipc.map(({ side, operation, channel }) => ({
      side,
      operation,
      channel,
    })),
  ).toEqual([
    { side: "renderer", operation: "invoke", channel: "default:ping" },
    { side: "main", operation: "handle", channel: "destructured:ping" },
  ]);
});

it("recovers APIs and sender checks written with optional chaining", () => {
  const analysis = analyzeCommonJsStaticFixture(`
    const { contextBridge, ipcMain, utilityProcess } = require("electron");
    contextBridge?.exposeInMainWorld("api", {});
    utilityProcess?.fork("./worker.js");
    ipcMain?.handle("optional:ping", (event) => {
      if (!event.senderFrame?.url.startsWith("file://")) return null;
      return event.sender?.getURL() === "file:///index.html";
    });
  `);

  expect(analysis.electron.context_bridge_apis).toMatchObject([
    { api_key: "api" },
  ]);
  expect(analysis.electron.utility_processes).toMatchObject([
    { module_path: "./worker.js" },
  ]);
  expect(analysis.electron.ipc).toMatchObject([
    { side: "main", operation: "handle", channel: "optional:ping" },
  ]);
  expect(
    analysis.electron.sender_validations.map(
      ({ subject, mechanism, expected }) => ({
        subject,
        mechanism,
        expected: expected.value,
      }),
    ),
  ).toEqual([
    {
      subject: "sender-url",
      mechanism: "call:startsWith",
      expected: "file://",
    },
    {
      subject: "sender-url",
      mechanism: "comparison:===",
      expected: "file:///index.html",
    },
  ]);
});

it("preserves empty and computed literal contextBridge member keys", () => {
  const analysis = analyzeCommonJsStaticFixture(`
    const { contextBridge } = require("electron");
    const dynamicKey = getKey();
    contextBridge.exposeInMainWorld("api", {
      "": { nested: { "": true } },
      ["computed"]: true,
    });
    contextBridge.exposeInMainWorld("dynamic", {
      [dynamicKey]: true,
    });
  `);

  const finding = analysis.electron.context_bridge_apis.find(
    ({ api_key }) => api_key === "api",
  );
  expect(finding).toMatchObject({
    api_status: "object-literal",
    members: ["", ".nested", ".nested.", "computed"],
    unknown_members: 0,
  });
  expect(finding?.resolution_basis).toBeUndefined();
  expect(analysis.electron.context_bridge_apis).toContainEqual(
    expect.objectContaining({
      api_key: "dynamic",
      unknown_members: 1,
    }),
  );
});

it("follows bundler namespace interop helpers without accepting other writes", () => {
  const analysis = analyzeCommonJsStaticFixture(`
    var __toESM = (mod) => mod;
    var __importStar = (mod) => mod;
    let electron = require("electron");
    electron = __toESM(electron);
    new electron.BrowserWindow({ webPreferences: { preload: "./rolldown.js" } });
    var import_electron = __toESM(require("electron"));
    new import_electron.BrowserWindow({ webPreferences: { preload: "./esbuild.js" } });
    function _interopRequireWildcard(mod) { return mod; }
    const Electron = __importStar(require("electron"));
    new Electron.BrowserWindow({ webPreferences: { preload: "./tsc.js" } });

    let replaced = require("electron");
    replaced = __toESM(require("./fake"));
    new replaced.BrowserWindow({ webPreferences: { preload: "./replaced.js" } });
    let rewritten = require("electron");
    rewritten = __toESM(rewritten);
    rewritten = fake;
    new rewritten.BrowserWindow({ webPreferences: { preload: "./rewritten.js" } });
    const babel = _interopRequireWildcard(require("electron"));
    new babel.BrowserWindow({ webPreferences: { preload: "./babel.js" } });
    function nested() {
      const __toESM = (mod) => mod;
      const scoped = __toESM(require("electron"));
      new scoped.BrowserWindow({ webPreferences: { preload: "./nested.js" } });
    }
  `);

  expect(
    analysis.electron.browser_windows.map(({ preload_path }) => preload_path),
  ).toEqual(["./rolldown.js", "./esbuild.js", "./tsc.js", "./babel.js"]);
});

it("does not trust unbound helper names or non-function helper values", () => {
  const analysis = analyzeJavaScriptStaticSource(`
    const __toESM = makeLookalike();
    const electron = __toESM(require("electron"));
    new electron.BrowserWindow({});
    let unbound = require("electron");
    unbound = __importStar(unbound);
    new unbound.BrowserWindow({});
  `);

  expect(analysis.electron.browser_windows).toEqual([]);
});

it("follows stable declaration aliases but not an assigned default parameter", () => {
  const analysis = analyzeCommonJsStaticFixture(`
    const direct = require("electron");
    const constAlias = direct;
    new constAlias.BrowserWindow({webPreferences:{preload:"./const.js"}});

    let letAlias = require("electron");
    new letAlias.BrowserWindow({webPreferences:{preload:"./let.js"}});

    const { BrowserWindow } = require("electron");
    new BrowserWindow({webPreferences:{preload:"./destructured.js"}});

    function withDefault(electron = require("./not-electron")) {
      if (flag) electron = require("electron");
      new electron.BrowserWindow({webPreferences:{preload:"./default.js"}});
    }
  `);

  expect(
    analysis.electron.browser_windows.map(({ preload_path }) => preload_path),
  ).toEqual(["./const.js", "./let.js", "./destructured.js"]);
});

it("preserves one initializer across variable redeclarations without accepting writes", () => {
  const analysis = analyzeCommonJsStaticFixture(`
    var electron;
    var electron = require("electron");
    var electron;
    new electron.BrowserWindow({webPreferences:{preload:"./redeclared.js"}});

    var replaced;
    var replaced = require("electron");
    replaced = fake;
    new replaced.BrowserWindow({webPreferences:{preload:"./replaced.js"}});

    var initializedTwice = require("electron");
    var initializedTwice = fake;
    new initializedTwice.BrowserWindow({});

    var conditional;
    if (flag) { var conditional = require("electron"); }
    new conditional.BrowserWindow({});
  `);

  expect(
    analysis.electron.browser_windows.map(({ preload_path }) => preload_path),
  ).toEqual(["./redeclared.js"]);
});

it("recovers bound IPC through a guard wrapper and a prebound channel", () => {
  const analysis = analyzeCommonJsStaticFixture(`
    const electron = require("electron");
    const handle = electron.ipcMain.handle.bind(electron.ipcMain);
    const raw = (channel, listener) =>
      handle(channel, async (event, ...args) => listener(event, ...args));
    const protect = (channel, listener) =>
      raw(channel, async (event, ...args) => listener(event, ...args));
    protect("sites:list", async () => []);
    const invoke = electron.ipcRenderer.invoke.bind(electron.ipcRenderer, "sites:list");
    invoke();
  `);
  expect(
    analysis.electron.ipc.map(({ side, operation, channel }) => ({
      side,
      operation,
      channel,
    })),
  ).toEqual(
    expect.arrayContaining([
      { side: "main", operation: "handle", channel: "sites:list" },
      { side: "renderer", operation: "invoke", channel: "sites:list" },
    ]),
  );
});

it.each(["Function.prototype.bind", "electron.ipcMain.handle.bind"])(
  "does not infer a registration after replacing %s",
  (bind) => {
    const analysis = analyzeCommonJsStaticFixture(`
      const electron = require("electron");
      ${bind} = replacement;
      const handle = electron.ipcMain.handle.bind(electron.ipcMain);
      handle("unproven", () => 1);
    `);
    expect(analysis.electron.ipc).toEqual([]);
  },
);

it.each([
  "first.bind = replacement",
  "alias.bind = replacement",
  'Object.defineProperty(alias, "bind", { value: replacement })',
])("keeps separate bound IPC identities when %s", (mutation) => {
  const analysis = analyzeCommonJsStaticFixture(`
    const { ipcMain } = require("electron");
    const first = ipcMain.handle.bind(ipcMain);
    const earlier = first.bind(ipcMain);
    const alias = first;
    ${mutation};
    const rebound = first.bind(ipcMain);
    const separate = ipcMain.handle.bind(ipcMain);
    earlier("earlier", () => 1);
    first("original", () => 1);
    rebound("unproven", () => 1);
    separate("separate", () => 1);
  `);
  expect(analysis.electron.ipc.map(({ channel }) => channel)).toEqual([
    "earlier",
    "original",
    "separate",
  ]);
});

const electronRoles = (main: string, preload: string) => {
  const analyze = (source: string) => {
    const analysis = source.startsWith("import")
      ? analyzeJavaScriptStaticSource(source)
      : analyzeCommonJsStaticFixture(source);
    expect(analysis.parse_error_count).toBe(0);
    return analysis.electron;
  };
  const roles = [
    analyze(`${main}
      new Win({ webPreferences: { preload: "./preload.js" } });
      ipc.handle("ch:ping", async () => "pong");
      function shadow(Win, ipc) { new Win(); ipc.handle("ch:decoy", () => null); }`),
    analyze(`${preload}
      bridge.exposeInMainWorld("api", { ping: () => ipc.invoke("ch:ping") });
      function shadow(bridge, ipc) { bridge.exposeInMainWorld("decoy", {}); ipc.invoke("ch:decoy"); }`),
  ];
  return {
    windows: roles.flatMap(({ browser_windows }) =>
      browser_windows.map(({ preload_path }) => preload_path),
    ),
    bridges: roles.flatMap(({ context_bridge_apis }) =>
      context_bridge_apis.map(({ api_key, members }) => [api_key, members]),
    ),
    ipc: roles.flatMap(({ ipc }) =>
      ipc.map(({ side, operation, channel }) => [side, operation, channel]),
    ),
  };
};

it.each([
  [
    "CommonJS binding chains",
    'const { BrowserWindow, ipcMain } = require("electron"); const First = BrowserWindow; const Win = First; const ipc = ipcMain;',
    'const { contextBridge, ipcRenderer } = require("electron"); const First = contextBridge; const bridge = First; const ipc = ipcRenderer;',
  ],
  [
    "static namespace members",
    'const electron = require("electron"); const copied = electron; copied.unrelated = {}; const Win = copied["BrowserWindow"]; const ipc = copied.ipcMain;',
    'const electron = require("electron"); const copied = electron; const bridge = copied.contextBridge; const ipc = copied["ipcRenderer"];',
  ],
  [
    "namespace destructuring",
    'const electron = require("electron"); const { BrowserWindow: Win, ipcMain: ipc } = electron;',
    'const electron = require("electron"); const { contextBridge: bridge, ipcRenderer: ipc } = electron;',
  ],
  [
    "unwritten let and var bindings",
    'const { BrowserWindow, ipcMain } = require("electron"); let Win = BrowserWindow; var ipc = ipcMain;',
    'const { contextBridge, ipcRenderer } = require("electron"); var bridge = contextBridge; let ipc = ipcRenderer;',
  ],
  [
    "ESM binding aliases",
    'import { BrowserWindow, ipcMain } from "electron"; const Win = BrowserWindow; const ipc = ipcMain;',
    'import { contextBridge, ipcRenderer } from "electron"; const bridge = contextBridge; const ipc = ipcRenderer;',
  ],
])("recovers Electron boundaries through %s", (_name, main, preload) => {
  expect(electronRoles(main, preload)).toEqual({
    windows: ["./preload.js"],
    bridges: [["api", ["ping"]]],
    ipc: [
      ["main", "handle", "ch:ping"],
      ["renderer", "invoke", "ch:ping"],
    ],
  });
});

it.each([
  [
    "reassigned aliases",
    'const { BrowserWindow, ipcMain } = require("electron"); let Win = BrowserWindow; let ipc = ipcMain; Win = class {}; ipc = { handle() {} };',
    'const { contextBridge, ipcRenderer } = require("electron"); let bridge = contextBridge; let ipc = ipcRenderer; bridge = { exposeInMainWorld() {} }; ipc = { invoke() {} };',
  ],
  [
    "conditional initializers",
    'const { BrowserWindow, ipcMain } = require("electron"); if (enabled) { var Win = BrowserWindow; var ipc = ipcMain; }',
    'const { contextBridge, ipcRenderer } = require("electron"); if (enabled) { var bridge = contextBridge; var ipc = ipcRenderer; }',
  ],
  [
    "dynamic property selections",
    'const electron = require("electron"); const Win = electron[windowKey]; const ipc = electron[ipcKey];',
    'const electron = require("electron"); const bridge = electron[bridgeKey]; const ipc = electron[ipcKey];',
  ],
  [
    "overwritten namespace exports",
    'const electron = require("electron"); const copied = electron; copied.BrowserWindow = class {}; electron.ipcMain = { handle() {} }; const Win = electron.BrowserWindow; const ipc = copied.ipcMain;',
    'const electron = require("electron"); electron.contextBridge = { exposeInMainWorld() {} }; electron.ipcRenderer = { invoke() {} }; const bridge = electron.contextBridge; const ipc = electron.ipcRenderer;',
  ],
  [
    "overwritten API methods",
    'const electron = require("electron"); const ipc = electron.ipcMain; ipc.handle = () => null; const Win = electron[windowKey];',
    'const electron = require("electron"); const bridge = electron.contextBridge; delete bridge.exposeInMainWorld; const ipc = electron.ipcRenderer; ipc.invoke++;',
  ],
  [
    "direct require namespace writes",
    'require("electron").BrowserWindow = class {}; require("electron").ipcMain = {handle() {}}; const {BrowserWindow: Win, ipcMain: ipc} = require("electron");',
    'require("electron").contextBridge = {}; require("electron").ipcRenderer = {}; const {contextBridge: bridge, ipcRenderer: ipc} = require("electron");',
  ],
  [
    "unknown namespace write keys",
    'const electron = require("electron"); electron[unknownKey] = {}; const {BrowserWindow: Win, ipcMain: ipc} = electron;',
    'const electron = require("electron"); electron[unknownKey] = {}; const {contextBridge: bridge, ipcRenderer: ipc} = electron;',
  ],
  [
    "destructuring assignment targets",
    'const electron = require("electron"); ({ BrowserWindow: electron.BrowserWindow, ipcMain: electron.ipcMain } = replacement); const {BrowserWindow: Win, ipcMain: ipc} = electron;',
    'const electron = require("electron"); [electron.contextBridge, electron.ipcRenderer] = replacements; const {contextBridge: bridge, ipcRenderer: ipc} = electron;',
  ],
  [
    "loop assignment targets",
    'const electron = require("electron"); for ({ BrowserWindow: electron.BrowserWindow, ipcMain: electron.ipcMain } of replacements) {} const {BrowserWindow: Win, ipcMain: ipc} = electron;',
    'const electron = require("electron"); for (electron.contextBridge in replacements) {} for (electron.ipcRenderer of replacements) {} const {contextBridge: bridge, ipcRenderer: ipc} = electron;',
  ],
  [
    "literal keys containing dots",
    'const electron = require("electron"); const Win = electron["fake.BrowserWindow"]; const ipc = electron["fake.ipcMain"]; electron["ipcMain.handle"]("ch:literal", () => null);',
    'const electron = require("electron"); const bridge = electron["fake.contextBridge"]; const ipc = electron["fake.ipcRenderer"];',
  ],
])("keeps Electron identity unresolved for %s", (_name, main, preload) => {
  expect(electronRoles(main, preload)).toEqual({
    windows: [],
    bridges: [],
    ipc: [],
  });
});
