import { describe, expect, it } from "vitest";

import {
  analyzeCommonJsSemanticFixture,
  analyzeCommonJsStaticFixture,
} from "../../../tests/fixtures/javascriptCommonJsAnalysis.js";
import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";
import {
  ESBUILD_MINIFIED_MODULE_INTEROP,
  ESBUILD_MODULE_INTEROP,
  ROLLDOWN_1_4_MODULE_INTEROP,
  ROLLDOWN_MODULE_INTEROP,
  TYPESCRIPT_3_9_IMPORT_STAR,
  TYPESCRIPT_4_9_IMPORT_STAR,
  TYPESCRIPT_5_9_IMPORT_STAR,
  TYPESCRIPT_IMPORT_DEFAULT,
} from "./javascriptModuleInterop.fixture.js";
import { semanticRequireExportsIdentity } from "./javascriptSemanticRequireOrigin.js";

const NAMESPACE_HELPERS = [
  ["TypeScript 3.9 __importStar", TYPESCRIPT_3_9_IMPORT_STAR, "__importStar"],
  ["TypeScript 4.9 __importStar", TYPESCRIPT_4_9_IMPORT_STAR, "__importStar"],
  ["TypeScript 5.9 __importStar", TYPESCRIPT_5_9_IMPORT_STAR, "__importStar"],
  ["esbuild __toESM", ESBUILD_MODULE_INTEROP, "__toESM"],
  ["minified esbuild __toESM", ESBUILD_MINIFIED_MODULE_INTEROP, "f"],
  ["Rolldown __toESM", ROLLDOWN_MODULE_INTEROP, "__toESM"],
  ["Rolldown 1.4 __toESM", ROLLDOWN_1_4_MODULE_INTEROP, "__toESM"],
] as const;

const STAR = `${TYPESCRIPT_5_9_IMPORT_STAR}
  const ns = __importStar(require("child_process"));`;
const DEFAULT = `${TYPESCRIPT_IMPORT_DEFAULT}
  const cp = __importDefault(require("child_process"));`;

const BABEL_WILDCARD_BODY = `(obj) {
  if (obj && obj.__esModule) {
    return obj;
  } else {
    var newObj = {};
    if (obj != null) {
      for (var key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          var desc = Object.defineProperty && Object.getOwnPropertyDescriptor ? Object.getOwnPropertyDescriptor(obj, key) : {};
          if (desc.get || desc.set) {
            Object.defineProperty(newObj, key, desc);
          } else {
            newObj[key] = obj[key];
          }
        }
      }
    }
    newObj.default = obj;
    return newObj;
  }
}`;
const BABEL_WILDCARD_HELPER = `function _interopRequireWildcard${BABEL_WILDCARD_BODY}`;

const spawns = (source: string): number =>
  analyzeCommonJsSemanticFixture(source).childProcessSpawns.length;

const preloads = (source: string): readonly (string | null)[] =>
  analyzeCommonJsStaticFixture(source).electron.browser_windows.map(
    ({ preload_path }) => preload_path,
  );

const windowWithPreload = (path: string): string =>
  `const {BrowserWindow} = require("electron");
   new BrowserWindow({webPreferences:{preload:${path}.join(__dirname,"preload.js")}});`;

const BUILTIN_OPERATIONS = (
  read: (specifier: string) => string,
): string => `async function load() {
    await ${read("fs")}.promises.readFile("a");
    await ${read("fs/promises")}.readFile("b");
  }
  ${read("fs")}.writeFileSync("c", "d");
  const stream = ${read("fs")}.createReadStream("e");
  stream.close();
  ${read("http")}.request("http://host.example/a").end();
  ${read("https")}.get("https://host.example/b");
  const socket = ${read("net")}.connect(80, "host.example");
  socket.end();
  const timer = ${read("timers")}.setTimeout(() => {}, 1);
  ${read("timers")}.clearTimeout(timer);
  new ${read("vm")}.Script("1");
  new ${read("worker_threads")}.Worker(${read("path")}.join(__dirname, "worker.js"));
  const emitter = new ${read("events")}.EventEmitter();
  emitter.on("ready", () => {});
  const token = ${read("process")}.env.TOKEN;
  const child = ${read("child_process")}.fork("./child.js");
  child.on("exit", () => {});`;

const BUILTINS = [
  "fs",
  "fs/promises",
  "http",
  "https",
  "net",
  "timers",
  "vm",
  "worker_threads",
  "events",
  "process",
  "child_process",
  "path",
] as const;

const operationCounts = (
  helper: string,
  load: (specifier: string) => string,
  suffix = "",
) => {
  const name = (specifier: string) => `${specifier.replace("/", "_")}_1`;
  const source = `${helper}
    ${BUILTINS.map((builtin) => `const ${name(builtin)} = ${load(builtin)};`).join("\n")}
    ${BUILTIN_OPERATIONS((specifier) => `${name(specifier)}${suffix}`)}`;
  const ir = analyzeCommonJsSemanticFixture(source);
  const analysis = analyzeCommonJsStaticFixture(source);
  return {
    configuration: ir.configurationOperations.length,
    resources: ir.resourceOperations.length,
    requests: ir.requestOperations.length,
    timers: ir.timerOperations.length,
    events: ir.eventOperations.length,
    spawns: ir.childProcessSpawns.length,
    interactions: ir.childProcessInteractions.length,
    dynamicCode: analysis.electron.dynamic_code?.length,
    workers: analysis.references.flatMap(({ kind, specifier }) =>
      kind === "worker" ? [specifier] : [],
    ),
  };
};

describe("Node builtins behind compiler module interop", () => {
  it.each(NAMESPACE_HELPERS)(
    "resolves namespace and default reads through %s",
    (_name, helper, wrap) => {
      const source = `${helper}
        const paths = ${wrap}(require("node:path"));
        const processes = ${wrap}(require("child_process"));`;
      for (const member of ["", ".default"]) {
        expect(
          preloads(`${source}${windowWithPreload(`paths${member}`)}`),
        ).toEqual(["preload.js"]);
        expect(spawns(`${source} processes${member}.spawn("tool");`)).toBe(1);
      }
    },
  );

  it("resolves builtin exports through Babel's wildcard import helper", () => {
    const source = `${BABEL_WILDCARD_HELPER}
      const processes = _interopRequireWildcard(require("child_process"));
      const defaults = _interopRequireWildcard(require("child_process")).default;
      const paths = _interopRequireWildcard(require("node:path"));`;
    expect(
      spawns(`${source} processes.spawn("tool"); defaults.fork("child");`),
    ).toBe(2);
    expect(preloads(`${source}${windowWithPreload("paths")}`)).toEqual([
      "preload.js",
    ]);
  });

  it("resolves only the default export of __importDefault", () => {
    const source = `${TYPESCRIPT_IMPORT_DEFAULT}
      const paths = __importDefault(require("path"));`;
    expect(preloads(`${source}${windowWithPreload("paths.default")}`)).toEqual([
      "preload.js",
    ]);
    expect(preloads(`${source}${windowWithPreload("paths")}`)).toEqual([null]);
    expect(spawns(`${DEFAULT} cp.spawn("tool");`)).toBe(0);
  });

  it("follows a binding that is converted in place", () => {
    const source = `${ROLLDOWN_1_4_MODULE_INTEROP}
      let cp = require("child_process");`;
    expect(spawns(`${source} cp = __toESM(cp); cp.default.fork("a");`)).toBe(1);
    expect(spawns(`${source} cp.default.fork("a"); cp = __toESM(cp);`)).toBe(0);
  });

  it.each([
    ["sequence callee", `${STAR} (0, ns.spawn)("tool");`],
    ["namespace alias", `${STAR} const copy = ns; copy.spawn("tool");`],
    ["member alias", `${DEFAULT} const run = cp.default.spawn; run("tool");`],
    ["destructured member", `${STAR} const {spawn} = ns; spawn("tool");`],
    [
      "destructured default",
      `${DEFAULT} const {default: {spawn}} = cp; spawn("tool");`,
    ],
    [
      "direct namespace call",
      `${TYPESCRIPT_5_9_IMPORT_STAR} __importStar(require("child_process")).spawn("tool");`,
    ],
    [
      "direct default call",
      `${TYPESCRIPT_IMPORT_DEFAULT} __importDefault(require("child_process")).default.spawn("tool");`,
    ],
    [
      "deferred read",
      `${DEFAULT} function run() { cp.default.spawn("tool"); }`,
    ],
    [
      "captured default in a deferred read",
      `${DEFAULT} const saved = cp.default; function run() { saved.spawn("tool"); } run();`,
    ],
    ["unwrapped sibling", `${STAR} require("child_process").spawn("tool");`],
  ])("records one spawn for a %s", (_name, source) => {
    expect(spawns(source)).toBe(1);
  });

  it("recognizes the same operations as unwrapped modules", () => {
    const direct = operationCounts("", (name) => `require("${name}")`);
    expect(direct).toEqual({
      configuration: 3,
      resources: 4,
      requests: 2,
      timers: 2,
      events: 2,
      spawns: 1,
      interactions: 1,
      dynamicCode: 1,
      workers: ["worker.js"],
    });
    const star = (name: string) => `__importStar(require("${name}"))`;
    const esm = (name: string) => `__toESM(require("${name}"))`;
    expect([
      operationCounts(TYPESCRIPT_5_9_IMPORT_STAR, star),
      operationCounts(TYPESCRIPT_5_9_IMPORT_STAR, star, ".default"),
      operationCounts(
        TYPESCRIPT_IMPORT_DEFAULT,
        (name) => `__importDefault(require("${name}"))`,
        ".default",
      ),
      operationCounts(ESBUILD_MODULE_INTEROP, esm),
      operationCounts(ESBUILD_MODULE_INTEROP, esm, ".default"),
    ]).toEqual([direct, direct, direct, direct, direct]);
  });

  it("follows long alias chains of builtin and local modules", () => {
    const chain = (specifier: string): string => {
      const aliases = [`const m0 = __importStar(require("${specifier}"));`];
      for (let index = 1; index <= 1000; index++)
        aliases.push(`const m${index} = m${index - 1};`);
      return `${TYPESCRIPT_5_9_IMPORT_STAR}
        ${aliases.join("\n")} m1000.spawn("tool");`;
    };
    expect(spawns(chain("child_process"))).toBe(1);
    expect(spawns(chain("./local.js"))).toBe(0);
  });

  it("keeps unknown loader authority on wrapped modules", () => {
    expect(
      analyzeJavaScriptSemantics(`${STAR} ns.spawn("tool");`)
        .childProcessSpawns,
    ).toMatchObject([{ builtinAuthority: "candidate" }]);
  });
});

describe("Unproven builtin module interop", () => {
  const read = 'cp.default.spawn("tool");';
  const starRead = 'ns.spawn("tool");';
  const convert = 'const cp = __importDefault(require("child_process"));';
  const convertStar = 'const ns = __importStar(require("child_process"));';
  const convertEsm = 'const ns = __toESM(require("child_process"));';

  it.each([
    [
      "a lookalike default helper",
      `${TYPESCRIPT_IMPORT_DEFAULT.replace('"default": mod', '"default": other')} ${convert} ${read}`,
    ],
    [
      "a lookalike binding helper",
      `${TYPESCRIPT_5_9_IMPORT_STAR.replace("return m[k]", "return m[k2]")} ${convertStar} ${starRead}`,
    ],
    [
      "a lookalike copy helper",
      `${ESBUILD_MODULE_INTEROP.replace("get: () => from[key]", "get: () => to[key]")} ${convertEsm} ${starRead}`,
    ],
    [
      "a fake helper",
      `var __importStar = () => ({spawn: other}); ${convertStar} ${starRead}`,
    ],
    [
      "a reassigned helper",
      `${TYPESCRIPT_IMPORT_DEFAULT} __importDefault = other; ${convert} ${read}`,
    ],
    [
      "a reassigned helper part",
      `${TYPESCRIPT_5_9_IMPORT_STAR} __createBinding = other; ${convertStar} ${starRead}`,
    ],
    [
      "a helper supplied through this",
      `exports.__importDefault = other; ${TYPESCRIPT_IMPORT_DEFAULT} ${convert} ${read}`,
    ],
    [
      "a helper hidden by an inherited property",
      `${TYPESCRIPT_IMPORT_DEFAULT.replace("this.__importDefault", "this.toString")} ${convert} ${read}`,
    ],
    [
      "a helper defined after unknown code",
      `other(module.exports); ${TYPESCRIPT_IMPORT_DEFAULT} ${convert} ${read}`,
    ],
    [
      "a helper that is not ready",
      `${convert.replace("const", "var")} ${read} ${TYPESCRIPT_IMPORT_DEFAULT}`,
    ],
    [
      "a namespace read before conversion",
      `${TYPESCRIPT_IMPORT_DEFAULT} ${read} ${convert.replace("const", "var")}`,
    ],
    [
      "an alias read before conversion",
      `${TYPESCRIPT_IMPORT_DEFAULT} var run = cp.default; ${convert.replace("const", "var")} run.spawn("tool");`,
    ],
    [
      "a helper changed by direct eval",
      `${TYPESCRIPT_IMPORT_DEFAULT} eval(text); ${convert} ${read}`,
    ],
    [
      "an external helper package",
      `const tslib_1 = require("tslib"); const ns = tslib_1.__importStar(require("child_process")); ${starRead}`,
    ],
    ["a nested default", `${STAR} ns.default.default.spawn("tool");`],
    [
      "a default from an identity function",
      `function id(mod) { return mod; } const cp = id(require("child_process")); ${read}`,
    ],
    [
      "a local module",
      `${TYPESCRIPT_5_9_IMPORT_STAR} const ns = __importStar(require("./child_process")); ${starRead}`,
    ],
  ])("leaves %s unresolved", (_name, source) => {
    expect(spawns(source)).toBe(0);
  });

  it.each([
    ["namespace replaced", STAR.replace("const ns", "let ns"), "ns = other;"],
    ["namespace member replaced", STAR, "ns.spawn = other;"],
    ["namespace default member replaced", STAR, "ns.default.spawn = other;"],
    ["dynamic member replaced", STAR, "ns[key].spawn = other;"],
    ["namespace alias replaced", STAR, "const copy = ns; copy.spawn = other;"],
    ["namespace escaped", STAR, "other(ns);"],
    [
      "original module replaced",
      STAR,
      'require("node:child_process").spawn = other;',
    ],
  ])("leaves a changed namespace unresolved: %s", (_name, source, change) => {
    expect(spawns(`${source} ${starRead}`)).toBe(1);
    expect(spawns(`${source} ${change} ${starRead}`)).toBe(0);
  });

  it.each([
    ["default replaced", "cp.default = other;"],
    ["member replaced", "cp.default.spawn = other;"],
    [
      "member replaced in a call",
      "function change() { cp.default.spawn = other; } change();",
    ],
    [
      "member replaced through destructuring",
      "const {default: copy} = cp; copy.spawn = other;",
    ],
    [
      "member replaced through another conversion",
      '__importDefault(require("child_process")).default.spawn = other;',
    ],
    ["wrapper escaped", "other(cp);"],
    ["wrapper escaped in an object", "other({cp});"],
    [
      "conversion escaped in an array",
      'other([__importDefault(require("child_process"))]);',
    ],
  ])("leaves a changed default unresolved: %s", (_name, change) => {
    expect(spawns(`${DEFAULT} ${read}`)).toBe(1);
    expect(spawns(`${DEFAULT} ${change} ${read}`)).toBe(0);
  });

  it("preserves callable aliases captured before the original slot changes", () => {
    const capture = "const run = cp.default.spawn;";
    const replace = "cp.default.spawn = other;";
    expect(spawns(`${DEFAULT} ${capture} ${replace} run("tool");`)).toBe(1);
    expect(spawns(`${DEFAULT} ${replace} ${capture} run("tool");`)).toBe(0);
    expect(
      spawns(
        `${DEFAULT} const {default: {spawn}} = cp; ${replace} spawn("tool");`,
      ),
    ).toBe(1);
    expect(
      spawns(
        `${DEFAULT} ${capture} const copy = run; ${replace} copy("tool");`,
      ),
    ).toBe(1);
    expect(
      spawns(
        `${DEFAULT} const saved = cp.default; ${replace} saved.spawn("tool");`,
      ),
    ).toBe(0);
  });

  it.each([
    'Object.prototype.hasOwnProperty.call(value, "key");',
    'const has = Object.prototype.hasOwnProperty; has.call(value, "key");',
    'function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); } has(value, "key");',
    "Array.isArray(value);",
    "Array.from(value);",
  ])("resolves a conversion after %s", (before) => {
    const star = 'const ns = __importStar(require("child_process"));';
    const esm = 'const ns = __toESM(require("child_process"));';
    const run = 'ns.spawn("tool");';
    expect(
      spawns(`${TYPESCRIPT_5_9_IMPORT_STAR} ${before} ${star} ${run}`),
    ).toBe(1);
    expect(spawns(`${ESBUILD_MODULE_INTEROP} ${before} ${esm} ${run}`)).toBe(1);
  });

  it.each([
    "Object.prototype.hasOwnProperty.call = other;",
    "other(Object.prototype);",
    "other(Object);",
    "other(Array);",
    "Array.isArray = other; Array.isArray(value);",
  ])("leaves a conversion unresolved after %s", (change) => {
    const star = 'const ns = __importStar(require("child_process"));';
    const esm = 'const ns = __toESM(require("child_process"));';
    const run = 'ns.spawn("tool");';
    const [helper, convert] = change.includes("Array")
      ? [ESBUILD_MODULE_INTEROP, esm]
      : [TYPESCRIPT_5_9_IMPORT_STAR, star];
    expect(spawns(`${helper} ${change} ${convert} ${run}`)).toBe(0);
  });

  it("carries writes through a wrapper to the original module", () => {
    const direct = 'require("child_process").spawn("tool");';
    expect(spawns(`${DEFAULT} ${direct}`)).toBe(1);
    expect(spawns(`${DEFAULT} cp.default.spawn = other; ${direct}`)).toBe(0);
    expect(spawns(`${DEFAULT} other(cp); ${direct}`)).toBe(0);
    expect(
      spawns(
        `require("child_process").__esModule = true; ${DEFAULT} cp.spawn = other; ${direct}`,
      ),
    ).toBe(0);
  });

  it.each([
    ["identity function", "function id(x) { return x; }", "id(box).cp"],
    ["namespace helper", TYPESCRIPT_5_9_IMPORT_STAR, "__importStar(box).cp"],
    [
      "default helper",
      TYPESCRIPT_IMPORT_DEFAULT,
      "__importDefault(box).default.cp",
    ],
  ])(
    "keeps the module selected through a conversion: %s",
    (_name, helper, read) => {
      const source = `${helper} const box = {cp: require("child_process")};
      const saved = ${read}; box.cp = {};`;
      const direct = 'require("child_process").spawn("tool");';
      expect(spawns(`${source} ${direct}`)).toBe(1);
      expect(spawns(`${source} saved.spawn = other; ${direct}`)).toBe(0);
    },
  );

  it("leaves a default unresolved after changes to a module prototype", () => {
    const read = 'cp.default.spawn("tool");';
    expect(spawns(`${DEFAULT} ${read}`)).toBe(1);
    expect(
      spawns(
        `${TYPESCRIPT_IMPORT_DEFAULT}
         require("child_process").__proto__ = {__esModule: true};
         const cp = __importDefault(require("child_process")); ${read}`,
      ),
    ).toBe(0);
    expect(
      spawns(
        `${TYPESCRIPT_IMPORT_DEFAULT}
         require("child_process").__proto__.__esModule = true;
         const cp = __importDefault(require("child_process")); ${read}`,
      ),
    ).toBe(0);
  });

  it("leaves a default process import unresolved after its ancestor prototype changes", () => {
    const reads = (change: string): number =>
      analyzeCommonJsSemanticFixture(
        `${TYPESCRIPT_IMPORT_DEFAULT} ${change}
         const p = __importDefault(require("process"));
         const value = p.default.env.TOKEN;`,
      ).configurationOperations.length;
    expect(reads("")).toBe(1);
    expect(
      reads('require("events").prototype.__proto__ = {__esModule: true};'),
    ).toBe(0);
  });

  it("follows an await only to the value it settles", () => {
    const run = (value: string, change: string): number =>
      spawns(`${TYPESCRIPT_IMPORT_DEFAULT} ${TYPESCRIPT_5_9_IMPORT_STAR}
        function id(x) { return x; }
        async function run() {
          const cp = ${value};
          ${change}
          require("child_process").spawn("tool");
        }
        run();`);
    const load = 'import("child_process")';
    const write = "cp.default.spawn = other;";
    expect(run(`await id(${load})`, "")).toBe(1);
    expect(run(`await id(${load})`, write)).toBe(0);
    expect(run(`__importDefault(await ${load})`, write)).toBe(0);
    expect(run(`await (await __importDefault(${load})).default`, write)).toBe(
      0,
    );
    expect(run(`await __importDefault(${load})`, write)).toBe(1);
    expect(run(`await __importStar(${load})`, write)).toBe(1);
  });

  it.each(["__importDefault", "__importStar"])(
    "settles a marked import promise returned unchanged by %s",
    (convert) => {
      const conversion = `${convert}(promise)`;
      const source = (before: string, after = "", input = conversion) =>
        `${TYPESCRIPT_IMPORT_DEFAULT} ${TYPESCRIPT_5_9_IMPORT_STAR}
         async function read() {
           const promise = import("child_process");
           ${before}
           const cp = await ${input};
           ${after}
           cp.default.spawn = other;
           require("child_process").spawn("tool");
         }
         read();`;
      expect(spawns(source(""))).toBe(1);
      expect(spawns(source("promise.__esModule = true;"))).toBe(0);
      expect(spawns(source("promise.__esModule = false;"))).toBe(1);
      expect(spawns(source("", "promise.__esModule = true;"))).toBe(1);
      expect(spawns(source("patch(promise);"))).toBe(0);
      expect(spawns(source("const alias = promise; patch(alias);"))).toBe(0);
      const alias = "const alias = promise;";
      const marked = "promise.__esModule = true;";
      const aliasInput = `${convert}(alias)`;
      expect(spawns(source(alias, "", aliasInput))).toBe(1);
      expect(spawns(source(marked + alias, "", aliasInput))).toBe(0);
      expect(spawns(source(alias + marked, "", aliasInput))).toBe(0);
      expect(spawns(source(alias, marked, aliasInput))).toBe(1);
      expect(
        spawns(
          source(
            alias + marked + "promise.__esModule = false;",
            "",
            aliasInput,
          ),
        ),
      ).toBe(1);
      expect(spawns(source("", "patch(promise);"))).toBe(1);
      expect(spawns(source("", "", `(0, ${conversion})`))).toBe(1);
      expect(spawns(source("patch(promise);", "", `(0, ${conversion})`))).toBe(
        0,
      );
    },
  );

  it.each(["__importDefault", "__importStar"])(
    "keeps a possibly marked promise after an instance prototype change in %s",
    (convert) => {
      const count = (before: string, after = "") =>
        spawns(`${TYPESCRIPT_IMPORT_DEFAULT} ${TYPESCRIPT_5_9_IMPORT_STAR}
          async function read() {
            const promise = import("child_process");
            const alias = promise;
            ${before}
            const cp = await ${convert}(alias);
            ${after}
            cp.default.spawn = other;
            require("child_process").spawn("tool");
          }
          read();`);
      expect(count("")).toBe(1);
      const replace =
        "promise.__proto__ = {__proto__: promise.__proto__, __esModule: true};";
      const setPrototype =
        "Object.setPrototypeOf(promise, {__proto__: promise.__proto__, __esModule: true});";
      expect(count(replace)).toBe(0);
      expect(count(setPrototype)).toBe(0);
      expect(count("", replace)).toBe(1);
      expect(count("promise.unrelated = true;")).toBe(1);
    },
  );

  it.each(["__importDefault", "__importStar", "__toESM"])(
    "keeps settlement when the %s result may be thenable",
    (convert) => {
      const count = (before: string) =>
        spawns(`${TYPESCRIPT_IMPORT_DEFAULT} ${TYPESCRIPT_5_9_IMPORT_STAR}
          ${ESBUILD_MODULE_INTEROP}
          async function read() {
            const promise = import("child_process");
            ${before}
            const cp = await ${convert}(promise);
            cp.default.spawn = other;
            require("child_process").spawn("tool");
          }
          read();`);
      const then = "function (resolve) { resolve(this.default); }";
      expect(count("")).toBe(1);
      expect(count("Object.prototype.unrelated = true;")).toBe(1);
      expect(count(`Object.prototype.then = ${then};`)).toBe(0);
      expect(count(`Promise.prototype.then = ${then};`)).toBe(0);
      expect(count("patch(Promise.prototype);")).toBe(0);
    },
  );

  it.each(NAMESPACE_HELPERS)(
    "keeps settlement when %s copies an own then method",
    (_name, helper, wrap) => {
      const count = (before: string, after = "") =>
        spawns(`${helper}
          async function read() {
            const promise = import("child_process");
            ${before}
            const cp = await ${wrap}(promise);
            ${after}
            cp.default.spawn = other;
            require("child_process").spawn("tool");
          }
          read();`);
      const then =
        "function (resolve) { delete this.default.then; resolve(this.default); }";
      expect(count("")).toBe(1);
      expect(count("promise.unrelated = true;")).toBe(1);
      expect(count(`promise.then = ${then};`)).toBe(0);
      expect(
        count(`Object.defineProperty(promise, "then", {value: ${then}});`),
      ).toBe(0);
      expect(count("patch(promise);")).toBe(0);
      expect(count("", `promise.then = ${then};`)).toBe(1);
    },
  );

  it.each(["__importDefault", "__importStar"])(
    "settles the marked promise selected by an inline expression passed to %s",
    (convert) => {
      const source = (marker: boolean) =>
        `${TYPESCRIPT_IMPORT_DEFAULT} ${TYPESCRIPT_5_9_IMPORT_STAR}
         async function read() {
           const promise = import("child_process");
           const cp = await ${convert}((promise.__esModule = ${marker}, promise));
           cp.default.spawn = other;
           require("child_process").spawn("tool");
         }
         read();`;
      expect(spawns(source(false))).toBe(1);
      expect(spawns(source(true))).toBe(0);
    },
  );

  it.each([
    ["events.default.EventEmitter", "Function.prototype.__esModule = true;"],
    [
      "events.default.EventEmitter",
      "Function.prototype.__proto__ = {__esModule: true};",
    ],
    ["events.default", "Function.prototype.__esModule = true;"],
    [
      "events.default",
      'Object.defineProperty(Function.prototype, "__esModule", {value: true});',
    ],
    ["events.default", "Object.prototype.__esModule = true;"],
    ["events.default", "Function.prototype.__proto__ = {__esModule: true};"],
    ["events.default", "Function.prototype.__proto__.__esModule = true;"],
    ["events.default", "patch(Function.prototype);"],
    ["events.default", "patch(Object.prototype);"],
  ])("leaves %s unresolved after %s", (constructor, change) => {
    const registrations = (source: string): number =>
      analyzeCommonJsSemanticFixture(
        `${TYPESCRIPT_IMPORT_DEFAULT} ${source}
         const events = __importDefault(require("events"));
         const emitter = new ${constructor}(); emitter.on("ready");`,
      ).eventOperations.length;
    expect(registrations("")).toBe(0);
    expect(registrations(change)).toBe(1);
  });

  it("checks inherited markers when the helper runs", () => {
    const calls = (before: string, after = ""): number =>
      spawns(`${TYPESCRIPT_IMPORT_DEFAULT} ${before}
        const cp = __importDefault(require("child_process"));
        ${after} cp.default.spawn("tool");`);
    expect(calls("")).toBe(1);
    expect(calls("patch(Array.prototype);")).toBe(1);
    expect(calls("Object.prototype.unrelated = true;")).toBe(1);
    expect(calls("patch(Object.prototype);")).toBe(0);
    expect(calls("", "patch(Object.prototype);")).toBe(1);
  });

  it.each(["__importDefault", "__importStar"])(
    "checks the inherited Stream constructor marker for %s",
    (convert) => {
      const origins = (before: string, after = "") =>
        analyzeCommonJsSemanticFixture(
          `${TYPESCRIPT_IMPORT_DEFAULT} ${TYPESCRIPT_5_9_IMPORT_STAR}
           ${before}
           const ns = ${convert}(require("node:stream"));
           ${after}
           const saved = ns.default;
           module.exports = saved;`,
        ).bindings.find(({ name }) => name === "saved")?.provenance.origins;
      const stream = [
        {
          specifier: "node:stream",
          importedPath: [],
          resolutionMode: "require",
        },
      ];
      expect(origins("")).toEqual(stream);
      expect(origins('require("events").prototype.__esModule = true;')).toEqual(
        stream,
      );
      expect(origins("", 'require("events").__esModule = true;')).toEqual(
        stream,
      );
      expect(origins('require("events").__esModule = true;')).toEqual([]);
    },
  );

  it.each([
    ["cluster", 'require("events").prototype'],
    ["cluster", 'require("events").EventEmitter.prototype'],
    ["process", 'require("events").prototype'],
    ["stream", 'require("events")'],
    ["stream", 'require("stream").Stream'],
    ["cluster", 'require("cluster").constructor.prototype'],
    ["path", 'require("path").constructor.prototype'],
    ["process", 'require("process").constructor.prototype'],
    ["stream", 'require("stream").constructor.prototype'],
  ])("checks the inherited %s marker on %s", (specifier, ancestor) => {
    for (const convert of ["__importDefault", "__importStar"]) {
      const origins = (before: string, after = "") =>
        analyzeCommonJsSemanticFixture(
          `${TYPESCRIPT_IMPORT_DEFAULT} ${TYPESCRIPT_5_9_IMPORT_STAR}
           ${before}
           const ns = ${convert}(require("${specifier}"));
           ${after}
           const saved = ns.default;
           module.exports = saved;`,
        ).bindings.find(({ name }) => name === "saved")?.provenance.origins;
      const origin = [
        { specifier, importedPath: [], resolutionMode: "require" },
      ];
      const marked = `${ancestor}.__esModule = true;`;
      expect(origins("")).toEqual(origin);
      expect(origins(`${ancestor}.unrelated = true;`)).toEqual(origin);
      expect(origins("", marked)).toEqual(origin);
      expect(origins(marked)).toEqual([]);
      expect(origins(`${ancestor}.__proto__ = {__esModule: true};`)).toEqual(
        [],
      );
    }
  });

  it.each(["__importDefault", "__importStar"])(
    "observes the shared global console marker for %s",
    (convert) => {
      const origins = (before: string, after = "") =>
        analyzeCommonJsSemanticFixture(
          `${TYPESCRIPT_IMPORT_DEFAULT} ${TYPESCRIPT_5_9_IMPORT_STAR}
           ${before}
           const ns = ${convert}(require("node:console"));
           ${after}
           const saved = ns.default;
           module.exports = saved;`,
        ).bindings.find(({ name }) => name === "saved")?.provenance.origins;
      const consoleOrigin = [
        {
          specifier: "node:console",
          importedPath: [],
          resolutionMode: "require",
        },
      ];
      const marked = "console.__esModule = true;";
      expect(origins("")).toEqual(consoleOrigin);
      expect(origins(marked)).toEqual([]);
      expect(origins("globalThis.console.__esModule = true;")).toEqual([]);
      expect(
        origins(
          "const savedConsole = console; savedConsole.__esModule = true;",
        ),
      ).toEqual([]);
      expect(
        origins('Object.defineProperty(console, "__esModule", {value: true});'),
      ).toEqual([]);
      expect(origins("patch(console);")).toEqual([]);
      expect(
        origins(
          "const savedConsole = console; globalThis.console = {}; savedConsole.__esModule = true;",
        ),
      ).toEqual([]);
      expect(origins("console.unrelated = true;")).toEqual(consoleOrigin);
      expect(origins("", marked)).toEqual(consoleOrigin);
      expect(origins("const console = {}; " + marked)).toEqual(consoleOrigin);
      expect(origins("globalThis.console = {}; " + marked)).toEqual(
        consoleOrigin,
      );
    },
  );

  it.each([
    ["namespace read", "p.default.env.TOKEN"],
    ["argument read", "p.default.argv[2]"],
    ["alias read", "copy.env.TOKEN"],
    ["direct read", '__importDefault(require("process")).default.env.TOKEN'],
  ])("leaves a marked process unresolved: %s", (_name, value) => {
    const reads = (change: string): number =>
      analyzeCommonJsSemanticFixture(
        `${TYPESCRIPT_IMPORT_DEFAULT} ${change}
         const p = __importDefault(require("process")); const copy = p.default;
         const value = ${value};`,
      ).configurationOperations.length;
    expect(reads("")).toBe(1);
    expect(reads('require("process").__esModule = true;')).toBe(0);
    expect(reads('require("events").prototype.__esModule = true;')).toBe(0);
    expect(
      reads('require("process").constructor.prototype.__esModule = true;'),
    ).toBe(0);
    expect(
      reads('require("process").constructor.prototype.unrelated = true;'),
    ).toBe(1);
    expect(reads('require("fs").__esModule = true;')).toBe(1);
  });

  it.each([
    [
      "Object.defineProperty",
      TYPESCRIPT_5_9_IMPORT_STAR,
      convertStar,
      "Object.defineProperty = other;",
    ],
    [
      "Object.getOwnPropertyNames",
      TYPESCRIPT_5_9_IMPORT_STAR,
      convertStar,
      "Object.getOwnPropertyNames = other;",
    ],
    [
      "Object",
      TYPESCRIPT_4_9_IMPORT_STAR,
      convertStar,
      "globalThis.Object = other;",
    ],
    [
      "an intrinsic inside a called function",
      TYPESCRIPT_5_9_IMPORT_STAR,
      convertStar,
      "function change() { Object.defineProperty = other; } change();",
    ],
    [
      "Function.prototype.call",
      ESBUILD_MODULE_INTEROP,
      convertEsm,
      "Function.prototype.call = other;",
    ],
    [
      "array iteration",
      ESBUILD_MODULE_INTEROP,
      convertEsm,
      "Array.prototype[Symbol.iterator] = other;",
    ],
  ])("leaves conversion after replacing %s unresolved", (...row) => {
    const [, helper, conversion, change] = row;
    expect(spawns(`${helper} ${conversion} ${starRead}`)).toBe(1);
    expect(spawns(`${helper} ${change} ${conversion} ${starRead}`)).toBe(0);
  });

  it.each([
    ["esbuild", ESBUILD_MODULE_INTEROP, "__toESM"],
    ["minified esbuild", ESBUILD_MINIFIED_MODULE_INTEROP, "f"],
    ["Rolldown 1.4", ROLLDOWN_1_4_MODULE_INTEROP, "__toESM"],
  ])(
    "checks array iterator next before the %s for...of helper",
    (_name, helper, wrap) => {
      const read = (before: string, after = "") =>
        spawns(`${helper} ${before}
          const ns = ${wrap}(require("child_process"));
          ${after} ns.spawn("tool");`);
      const iterator = "Object.getPrototypeOf([][Symbol.iterator]())";
      const replace = `${iterator}.next = () => ({done: true});`;
      expect(read("")).toBe(1);
      expect(read(replace)).toBe(0);
      expect(read(`patch(${iterator});`)).toBe(0);
      expect(read("", replace)).toBe(1);
    },
  );

  it("checks escaped intrinsic owners at the helper dependency read", () => {
    const source = TYPESCRIPT_5_9_IMPORT_STAR;
    const escape = "patch(Object);";
    expect(spawns(`${source} ${escape} ${convertStar} ${starRead}`)).toBe(0);
    expect(
      spawns(`${source} function expose() { patch(Object); } expose();
      ${convertStar} ${starRead}`),
    ).toBe(0);
    expect(spawns(`${source} ${convertStar} ${escape} ${starRead}`)).toBe(1);
    expect(spawns(`${source} patch(Number); ${convertStar} ${starRead}`)).toBe(
      1,
    );
  });

  it("checks the captured call method when its callable escapes", () => {
    const source = TYPESCRIPT_4_9_IMPORT_STAR;
    const escape = "patch(Object.prototype.hasOwnProperty);";
    expect(spawns(`${source} ${convertStar} ${starRead}`)).toBe(1);
    expect(
      spawns(`${source} Object.prototype.hasOwnProperty.call(value, "key");
        ${convertStar} ${starRead}`),
    ).toBe(1);
    expect(spawns(`${source} ${escape} ${convertStar} ${starRead}`)).toBe(0);
    expect(
      spawns(`${source} const has = Object.prototype.hasOwnProperty; patch(has);
        ${convertStar} ${starRead}`),
    ).toBe(0);
    expect(spawns(`${source} ${convertStar} ${escape} ${starRead}`)).toBe(1);
  });

  it.each([
    "Object.__proto__ = {hasOwnProperty: {call() { return false; }}};",
    "Function.prototype.__proto__ = {hasOwnProperty: {call() { return false; }}};",
    "Function.prototype.hasOwnProperty = {call() { return false; }};",
  ])("checks inherited TypeScript helper reads after %s", (change) => {
    expect(
      spawns(`${TYPESCRIPT_3_9_IMPORT_STAR} ${convertStar} ${starRead}`),
    ).toBe(1);
    expect(
      spawns(
        `${TYPESCRIPT_3_9_IMPORT_STAR} ${change} ${convertStar} ${starRead}`,
      ),
    ).toBe(0);
    expect(
      spawns(
        `${TYPESCRIPT_3_9_IMPORT_STAR} ${convertStar} ${change} ${starRead}`,
      ),
    ).toBe(1);
    expect(
      spawns(
        `${TYPESCRIPT_4_9_IMPORT_STAR} ${change} ${convertStar} ${starRead}`,
      ),
    ).toBe(1);
  });

  it("checks a selected hasOwnProperty function's own prototype before reading call", () => {
    const read = (before: string, after = "") =>
      spawns(`${TYPESCRIPT_4_9_IMPORT_STAR} ${before}
        const ns = __importStar(require("child_process"));
        ${after} ns.spawn("tool");`);
    expect(read("")).toBe(1);
    const replace =
      "Object.prototype.hasOwnProperty.__proto__ = {call() { return false; }};";
    const setPrototype =
      "Object.setPrototypeOf(Object.prototype.hasOwnProperty, {call() { return false; }});";
    expect(read(replace)).toBe(0);
    expect(read(setPrototype)).toBe(0);
    expect(read("", replace)).toBe(1);
    expect(read("Object.prototype.hasOwnProperty.unrelated = true;")).toBe(1);
  });

  it("uses the marker at conversion for binding and export provenance", () => {
    const marked = 'require("child_process").__esModule = true;';
    const provenance = (before: string, after: string) => {
      const ir = analyzeCommonJsSemanticFixture(
        `${TYPESCRIPT_IMPORT_DEFAULT} ${before}
         const cp = __importDefault(require("child_process"));
         ${after} const saved = cp.default; module.exports = saved;`,
      );
      return ir.bindings.find(({ name }) => name === "saved")?.provenance;
    };
    const known = {
      status: "module",
      origins: [{ specifier: "child_process", importedPath: [] }],
    };
    expect(provenance("", "")).toMatchObject(known);
    expect(provenance(marked, "")?.origins).toEqual([]);
    expect(provenance("", marked)).toMatchObject(known);
    expect(
      spawns(`${TYPESCRIPT_IMPORT_DEFAULT} ${marked} ${convert} ${read}`),
    ).toBe(0);
    expect(spawns(`${DEFAULT} ${marked} ${read}`)).toBe(1);
  });

  it.each([
    ["__importDefault", TYPESCRIPT_IMPORT_DEFAULT, "__importDefault"],
    ["__importStar", TYPESCRIPT_5_9_IMPORT_STAR, "__importStar"],
    ["__toESM", ESBUILD_MODULE_INTEROP, "__toESM"],
  ] as const)(
    "checks %s markers written through repeated module self-aliases",
    (_name, helper, wrap) => {
      const origins = (module: string, before: string, after = "") =>
        analyzeCommonJsSemanticFixture(
          `${helper} ${before} const ns = ${wrap}(require("${module}"));
           ${after} const saved = ns.default; module.exports = saved;`,
        ).bindings.find(({ name }) => name === "saved")?.provenance.origins;
      const known = (specifier: string) => [
        { specifier, importedPath: [], resolutionMode: "require" },
      ];
      for (const [owner, slot, marked, unmarked] of [
        ["events", "EventEmitter", ["events", "stream"], ["process"]],
        ["stream", "Stream", ["stream"], ["events", "process"]],
      ] as const)
        for (const depth of [1, 2, 3]) {
          const alias = `require("${owner}")${`.${slot}`.repeat(depth)}`;
          const mark = `${alias}.__esModule = true;`;
          for (const module of marked) {
            expect(origins(module, mark)).toEqual([]);
            expect(origins(module, `patch(${alias});`)).toEqual([]);
            expect(origins(module, "", mark)).toEqual(known(module));
            expect(origins(module, `${alias}.unrelated = true;`)).toEqual(
              known(module),
            );
          }
          for (const module of unmarked)
            expect(origins(module, mark)).toEqual(known(module));
        }
      for (const module of ["process", "cluster"])
        for (const alias of ["EventEmitter", "EventEmitter.EventEmitter"])
          expect(
            origins(
              module,
              `require("events").${alias}.prototype.__esModule = true;`,
            ),
          ).toEqual([]);
    },
  );

  it.each([
    ["events", "EventEmitter"],
    ["stream", "Stream"],
  ])("validates each %s self-alias slot", (module, slot) => {
    const visited: string[][] = [];
    expect(
      semanticRequireExportsIdentity(module, [slot, slot, "member"], {
        visitAliasSlot: (owner, alias) => visited.push([owner, alias]),
      }),
    ).toEqual({ specifier: module, path: ["member"] });
    expect(visited).toEqual([
      [module, slot],
      [module, slot],
    ]);
    expect(semanticRequireExportsIdentity(module, [slot, slot])).toEqual({
      specifier: module,
      path: [slot],
    });
  });

  it.each([
    ["__importDefault", TYPESCRIPT_IMPORT_DEFAULT, "__importDefault"],
    ...NAMESPACE_HELPERS,
  ] as const)(
    "checks methods inherited by a %s wrapper",
    (_name, helper, wrap) => {
      const origins = (before: string, after = "") =>
        analyzeCommonJsSemanticFixture(
          `${helper} const ns = ${wrap}(require("child_process"));
           ${before} const saved = ns.default; ${after} module.exports = saved;`,
        ).bindings.find(({ name }) => name === "saved")?.provenance.origins;
      const origin = [
        {
          specifier: "child_process",
          importedPath: [],
          resolutionMode: "require",
        },
      ];
      for (const change of [
        "ns.__proto__ = {update: externalPatch};",
        'ns["__proto__"] = {update: externalPatch};',
        "const alias = ns; alias.__proto__ = {update: externalPatch};",
        "ns.__proto__.update = externalPatch;",
        "ns.constructor.prototype.update = externalPatch;",
        "patch(ns.__proto__);",
        "Object.setPrototypeOf(ns, {update: externalPatch});",
        "Reflect.setPrototypeOf(ns, {update: externalPatch});",
        "Object.prototype.update = externalPatch;",
      ]) {
        for (const call of ["ns.update();", "ns.update?.();", "ns.update``;"])
          expect(origins(`${change} ${call}`)).toEqual([]);
        expect(origins("ns.update();", `${change} ns.update();`)).toEqual(
          origin,
        );
      }
      for (const ordinary of [
        "ns.__proto__ = {update: externalPatch};",
        "ns.__proto__.other = externalPatch; ns.update();",
        'ns.__proto__.hasOwnProperty("key"); ns.update();',
        "other.__proto__ = {update: externalPatch}; ns.update();",
        'ns.spawn("tool");',
        'ns.default.spawn("tool");',
        "Array.isArray(value); ns.update();",
        "Object.prototype.hasOwnProperty.call(value, key); ns.update();",
      ])
        expect(origins(ordinary)).toEqual(origin);
    },
  );

  it("keeps a deferred receiver captured through a sequence unresolved", () => {
    expect(
      spawns(`${DEFAULT} const saved = (0, cp.default);
        function run() { saved.spawn("tool"); } run();`),
    ).toBe(0);
  });

  it.each([
    "const saved = cp.default;",
    "const alias = cp; const saved = alias.default;",
  ])(
    "validates the wrapped slot read in %s before publishing provenance",
    (read) => {
      const origins = (before: string, after: string) =>
        analyzeCommonJsSemanticFixture(
          `${DEFAULT} ${before} ${read} ${after} module.exports = saved;`,
        ).bindings.find(({ name }) => name === "saved")?.provenance.origins;
      expect(origins("", "cp.default = undefined;")).toEqual([
        {
          specifier: "child_process",
          importedPath: [],
          resolutionMode: "require",
        },
      ]);
      expect(origins("cp.default = undefined;", "")).toEqual([]);
      expect(origins("patch(cp);", "")).toEqual([]);
      expect(origins("", "patch(cp);")).toEqual([
        {
          specifier: "child_process",
          importedPath: [],
          resolutionMode: "require",
        },
      ]);
    },
  );

  it.each([
    ["__importDefault", TYPESCRIPT_IMPORT_DEFAULT, "__importDefault"],
    ...NAMESPACE_HELPERS,
  ] as const)(
    "checks methods called on a %s wrapper",
    (_name, helper, wrap) => {
      const origins = (before: string, after = "") =>
        analyzeCommonJsSemanticFixture(
          `${helper} const ns = ${wrap}(require("child_process"));
         ${before} const saved = ns.default; ${after} module.exports = saved;`,
        ).bindings.find(({ name }) => name === "saved")?.provenance.origins;
      const origin = [
        {
          specifier: "child_process",
          importedPath: [],
          resolutionMode: "require",
        },
      ];
      for (const call of [
        "ns.update();",
        "ns.update?.();",
        "ns.update``;",
        "ns[key]();",
        "const alias = ns; alias.update();",
      ]) {
        expect(origins(call)).toEqual(origin);
        expect(origins(`ns.update = externalPatch; ${call}`)).toEqual([]);
        expect(origins("ns.update = externalPatch;", call)).toEqual(origin);
      }
      expect(origins("ns.update = externalPatch; ns.toString();")).toEqual(
        origin,
      );
      expect(
        origins("Object.prototype.update = externalPatch; ns.update();"),
      ).toEqual([]);
    },
  );

  it.each(NAMESPACE_HELPERS)(
    "checks wrapper escapes before publishing a %s member",
    (_name, helper, wrap) => {
      const origins = (read: string, before: string, after = "") =>
        analyzeCommonJsSemanticFixture(
          `${helper} const ns = ${wrap}(require("child_process"));
           ${before} const saved = ${read}; ${after} module.exports = saved;`,
        ).bindings.find(({ name }) => name === "saved")?.provenance.origins;
      for (const read of ["ns.default", "ns.spawn", "ns.default.spawn"]) {
        const importedPath = read === "ns.default" ? [] : ["spawn"];
        const origin = [
          {
            specifier: "child_process",
            importedPath,
            resolutionMode: "require",
          },
        ];
        expect(origins(read, "")).toEqual(origin);
        expect(origins(read, "patch(ns);")).toEqual([]);
        expect(origins(read, "const alias = ns; patch(alias);")).toEqual([]);
        expect(origins(read, "", "patch(ns);")).toEqual(origin);
        expect(origins(read, 'ns.default.spawn("tool");')).toEqual(origin);
        expect(origins(read, 'ns.hasOwnProperty("spawn");')).toEqual(origin);
      }
    },
  );

  it("checks a builtin module passed as its own receiver method argument", () => {
    const origins = (argument: string) =>
      analyzeCommonJsSemanticFixture(
        `${TYPESCRIPT_IMPORT_DEFAULT}
         const p = __importDefault(require("process"));
         const saved = p.default;
         function run() { saved.nextTick(() => {}, ${argument}); } run();`,
      ).bindings.find(({ name }) => name === "saved")?.provenance.origins;
    expect(origins("0")).toEqual([
      { specifier: "process", importedPath: [], resolutionMode: "require" },
    ]);
    expect(origins("saved")).toEqual([]);
  });

  it("checks a converted path namespace slot before using its builtin methods", () => {
    const source = `${TYPESCRIPT_IMPORT_DEFAULT}
      const paths = __importDefault(require("path"));`;
    const preload = windowWithPreload("paths.default.posix");
    expect(preloads(`${source}${preload}`)).toEqual(["preload.js"]);
    expect(
      preloads(`${source} const saved = paths.default.posix;
        paths.default.posix = { join: custom }; ${windowWithPreload("saved")}`),
    ).toEqual(["preload.js"]);
    expect(
      preloads(`${source} paths.default.posix = { join: custom }; ${preload}`),
    ).toEqual([null]);
    expect(
      preloads(`${source} const saved = paths.default;
        paths.default.posix = { join: custom }; ${windowWithPreload("saved.posix")}`),
    ).toEqual([null]);
    const capturedJoin = `const { BrowserWindow } = require("electron");
      new BrowserWindow({ webPreferences: { preload: join(__dirname, "preload.js") } });`;
    expect(
      preloads(`${source} const saved = paths.default.posix;
        paths.default.posix = { join: custom }; const join = saved.join; ${capturedJoin}`),
    ).toEqual(["preload.js"]);
  });

  it("checks an escaped module owner before selecting its namespace alias", () => {
    const source = `${TYPESCRIPT_IMPORT_DEFAULT}
      const paths = __importDefault(require("path"));`;
    const preload = windowWithPreload("paths.default.posix");
    expect(preloads(`${source} patch(paths.default); ${preload}`)).toEqual([
      null,
    ]);
    expect(preloads(`${source} ${preload} patch(paths.default);`)).toEqual([
      "preload.js",
    ]);
    expect(
      preloads(`${source} paths.default.join("one", "two"); ${preload}`),
    ).toEqual(["preload.js"]);
  });

  it("checks an escaped namespace selected through a converted path module", () => {
    const source = `${TYPESCRIPT_IMPORT_DEFAULT}
      const paths = __importDefault(require("path"));`;
    const preload = windowWithPreload("paths.default.posix");
    expect(
      preloads(`${source} ${preload} patch(paths.default.posix);`),
    ).toEqual(["preload.js"]);
    expect(
      preloads(`${source} patch(paths.default.posix); ${preload}`),
    ).toEqual([null]);
    expect(
      preloads(`${source} paths.default.posix.join("one", "two"); ${preload}`),
    ).toEqual(["preload.js"]);
    expect(
      preloads(`${source} const saved = paths.default.posix;
        patch(paths.default.posix); ${windowWithPreload("saved")}`),
    ).toEqual([null]);
  });

  it("preserves a captured namespace when a different slot value escapes", () => {
    const source = `${TYPESCRIPT_IMPORT_DEFAULT}
      const paths = __importDefault(require("path"));`;
    expect(
      preloads(`${source} const saved = paths.default.posix;
        paths.default.posix = { join: custom }; patch(paths.default.posix);
        ${windowWithPreload("saved")}`),
    ).toEqual(["preload.js"]);
    expect(
      preloads(`${source} const saved = paths.default.posix;
        paths.default.posix = { join: custom }; patch(saved);
        ${windowWithPreload("saved")}`),
    ).toEqual([null]);
  });

  it("preserves the escape of a separate builtin passed as a receiver method argument", () => {
    const source = `${TYPESCRIPT_IMPORT_DEFAULT}
      const p = __importDefault(require("process"));
      const cp = require("child_process");
      function patch(other) { other.spawn = custom; }`;
    const laterCall = `setImmediate(() => { cp.spawn("tool"); });`;
    expect(
      spawns(`${source} p.default.nextTick(() => {}, 0); ${laterCall}`),
    ).toBe(1);
    expect(
      spawns(`${source} p.default.nextTick(patch, cp); ${laterCall}`),
    ).toBe(0);
  });

  it("leaves captured and deferred intrinsic replacements unresolved", () => {
    expect(
      spawns(
        `Object.create = other; ${ESBUILD_MODULE_INTEROP} ${convertEsm} ${starRead}`,
      ),
    ).toBe(0);
    expect(
      spawns(
        `${TYPESCRIPT_5_9_IMPORT_STAR} function run() { ${convertStar} ${starRead} }
         Object.defineProperty = other; run();`,
      ),
    ).toBe(0);
  });
});
