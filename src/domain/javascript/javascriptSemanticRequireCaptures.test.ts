import { expect, it } from "vitest";

import { analyzeCommonJsStaticFixture } from "../../../tests/fixtures/javascriptCommonJsAnalysis.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

it("keeps a self-defaulted module delegate as a possible load", () => {
  expect(
    analyzeJavaScriptStaticSource(
      `const box = { load: module.require };
box.load = box.load || null;
box.load.call(module, "./dep.cjs");`,
    ).references,
  ).toEqual([
    expect.objectContaining({
      kind: "require",
      specifier: null,
      operation: "load",
    }),
  ]);
});

it.each([
  "load('./dep.cjs')",
  "load.call(null,'./dep.cjs')",
  "load.apply(null,['./dep.cjs'])",
  "Reflect.apply(load,null,['./dep.cjs'])",
])("retains a createRequire filename through %s", (call) => {
  const result = analyzeJavaScriptStaticSource(
    `import {createRequire} from 'node:module';const load=createRequire(new URL('./sub/entry.cjs',import.meta.url));${call};`,
  );
  expect(result.references.filter(({ kind }) => kind === "require")).toEqual([
    expect.objectContaining({
      specifier: "./dep.cjs",
      resolution_base_path: "./sub/entry.cjs",
    }),
  ]);
});

it.each([
  "load.call(null,'./dep.cjs')",
  "Reflect.apply(load,null,['./dep.cjs'])",
])("keeps mixed createRequire bases unknown through %s", (call) => {
  const result = analyzeJavaScriptStaticSource(
    `import {createRequire} from 'node:module';const load=createRequire(flag?import.meta.url:new URL('./sub/entry.cjs',import.meta.url));${call};`,
  );
  expect(result.references.filter(({ kind }) => kind === "require")).toEqual([
    expect.objectContaining({ specifier: null }),
  ]);
  expect(
    result.references.every(
      (reference) => !("resolution_base_path" in reference),
    ),
  ).toBe(true);
});

const commonJsCreateRequireLoads = (base: string, before = "", after = "") =>
  analyzeCommonJsStaticFixture(
    `const{createRequire}=require('node:module');${before}const load=createRequire(${base});load('./dep.cjs');load.resolve('./dep.cjs');${after}`,
  )
    .references.filter(({ specifier }) => specifier !== "node:module")
    .map(({ kind, operation, specifier }) => ({ kind, operation, specifier }));

it.each(["__filename", "(__filename)"])(
  "anchors a CommonJS createRequire(%s) at the source file",
  (base) => {
    expect(commonJsCreateRequireLoads(base)).toEqual([
      { kind: "require", operation: "load", specifier: "./dep.cjs" },
      { kind: "require", operation: "resolve", specifier: "./dep.cjs" },
    ]);
  },
);

it("keeps an unbound filename anchor unknown in an ES module", () => {
  const { references } = analyzeJavaScriptStaticSource(
    'import { createRequire } from "node:module"; const load = createRequire(__filename); load("./dep.cjs"); load.resolve("./dep.cjs");',
  );
  expect(references.filter(({ kind }) => kind === "require")).toMatchObject([
    { operation: "load", specifier: null },
    { operation: "resolve", specifier: null },
  ]);
});

it.each([
  ["__dirname", "", ""],
  ["globalThis.__filename", "", ""],
  ["__filename", "__filename='/elsewhere/main.js';", ""],
  [
    "__filename",
    "const wrapperArguments=arguments;wrapperArguments[3]='/elsewhere/main.cjs';",
    "",
  ],
  ["__filename", "for (arguments[3] of ['/elsewhere/entry.cjs']) {}", ""],
  ["__filename", "for (arguments[3] in {'/elsewhere/entry.cjs': true}) {}", ""],
  ["__filename", "{let __filename='/elsewhere/main.js';", "}"],
])("keeps createRequire(%s) unknown with %j", (base, before, after) => {
  expect(commonJsCreateRequireLoads(base, before, after)).toEqual([
    { kind: "require", operation: "load", specifier: null },
    { kind: "require", operation: "resolve", specifier: null },
  ]);
});

it.each([
  [
    "a strict wrapper",
    "'use strict';",
    "arguments[3]='/elsewhere/entry.cjs';",
    "",
  ],
  ["a different parameter", "", "arguments[4]='/elsewhere';", ""],
  ["a write after capture", "", "", "arguments[3]='/elsewhere/entry.cjs';"],
  ["an empty loop", "", "for (arguments[3] of []) {}", ""],
])(
  "preserves the filename base with %s",
  (_label, directive, before, after) => {
    const { references } = analyzeCommonJsStaticFixture(
      `${directive}const{createRequire}=require('node:module');${before}const load=createRequire(__filename);${after}load('./dep.cjs');load.resolve('./dep.cjs');`,
    );
    expect(
      references
        .filter(({ specifier }) => specifier !== "node:module")
        .map(({ operation, specifier }) => ({ operation, specifier })),
    ).toEqual([
      { operation: "load", specifier: "./dep.cjs" },
      { operation: "resolve", specifier: "./dep.cjs" },
    ]);
  },
);

const linksFilenameDependency = (
  directive: string,
  before: string,
  after: string,
) =>
  analyzeCommonJsStaticFixture(
    `${directive}const{createRequire}=require('node:module');${before}const load=createRequire(__filename);${after}load('./dep.cjs');`,
  ).references.some(({ specifier }) => specifier === "./dep.cjs");

const elsewhere = "'/elsewhere/main.cjs'";
const filenameEval = `eval("__filename=${elsewhere}");`;
const assignArguments = `Object.assign(arguments,{3:${elsewhere}});`;

it.each([
  ["a direct eval", "", filenameEval],
  ["a direct eval in a strict wrapper", "'use strict';", filenameEval],
  [
    "a direct eval on a redeclared filename",
    "",
    `var __filename;${filenameEval}`,
  ],
  [
    "a direct eval through a local native eval",
    "",
    `const eval=globalThis.eval;${filenameEval}`,
  ],
  [
    "a direct eval through a stored native eval",
    "",
    `const h={};h.run=globalThis.eval;const eval=h.run;${filenameEval}`,
  ],
  [
    "a direct eval through a loop-bound native eval",
    "",
    `for(const eval of [globalThis.eval]){${filenameEval}}`,
  ],
  [
    "a call to any other local named eval",
    "",
    `const eval=()=>{};${filenameEval}`,
  ],
  ["a direct eval in a with statement", "", `with({}){${filenameEval}}`],
  [
    "a direct eval beside a block-scoped filename",
    "",
    `{let __filename;eval("arguments[3]=${elsewhere}");}`,
  ],
  [
    "a direct eval through an arguments alias",
    "",
    `const a=arguments;(function(__filename){eval("a[3]=${elsewhere}");})();`,
  ],
  [
    "a write to redeclared arguments",
    "",
    `var arguments;arguments[3]=${elsewhere};`,
  ],
  [
    "Object.assign on redeclared arguments",
    "",
    `var arguments;${assignArguments}`,
  ],
  ["Object.assign on arguments", "", assignArguments],
  [
    "Object.assign on an arguments alias",
    "",
    `const a=arguments;Object.assign(a,{3:${elsewhere}});`,
  ],
  [
    "Object.assign on arguments in an arrow",
    "",
    `(()=>{${assignArguments}})();`,
  ],
  [
    "Object.assign with a redeclared filename",
    "",
    `var __filename;${assignArguments}`,
  ],
  ["Reflect.set on arguments", "", `Reflect.set(arguments,3,${elsewhere});`],
  ["arguments passed to unknown code", "", "mutate(arguments);"],
])(
  "does not link createRequire(__filename) after %s",
  (_label, directive, before) => {
    expect(linksFilenameDependency(directive, before, "")).toBe(false);
  },
);

it.each([
  ["a direct eval after capture", "", "", filenameEval],
  ["an indirect eval alias", "", 'const run=eval;run("1");', ""],
  [
    "a write to block-scoped arguments",
    "",
    `{let arguments=[];arguments[3]=${elsewhere};}`,
    "",
  ],
  ["a redeclared filename", "", "var __filename;", ""],
  ["Object.assign after capture", "", "", assignArguments],
  [
    "Object.assign on arguments in a strict wrapper",
    "'use strict';",
    assignArguments,
    "",
  ],
  [
    "Object.assign on the arguments of an inner function",
    "",
    `(function(){${assignArguments}})();`,
    "",
  ],
  ["a read of arguments", "", "console.log(arguments.length);", ""],
])(
  "still links createRequire(__filename) with %s",
  (_label, directive, before, after) => {
    expect(linksFilenameDependency(directive, before, after)).toBe(true);
  },
);

it.each([
  ['const h={require:module.require};h.require("./shared.cjs");', true],
  [
    'const h={require:module.require};h.require.call(module,"./shared.cjs");',
    true,
  ],
  [
    'const h={require:module.require};h.require.apply(module,["./shared.cjs"]);',
    true,
  ],
  [
    'const h={inner:{require:module.require}};h.inner.require("./shared.cjs");',
    true,
  ],
  ['const h={require(){}};h.require("./shared.cjs");', false],
  ['const h={require(){}};h.require.call(module,"./shared.cjs");', false],
  [
    'const h={require:module.require};h.require=()=>{};h.require("./shared.cjs");',
    false,
  ],
  [
    'const h={require(){}};h.require=module.require;h.require("./shared.cjs");',
    true,
  ],
])(
  "follows the actual named delegate as well as its receiver: %s",
  (source, expected) => {
    expect(analyzeJavaScriptStaticSource(source).references).toEqual(
      expected
        ? [expect.objectContaining({ kind: "require", specifier: null })]
        : [],
    );
  },
);

it.each([
  ['(0,module).require("./shared.cjs");', true],
  ['(module,{}).require("./shared.cjs");', false],
  ['const get=()=>module;(0,get()).require("./shared.cjs");', true],
  ['const loader=(0,module);loader.require("./shared.cjs");', true],
  ['const load=(0,module.require);load("./shared.cjs");', true],
  ['const load=(module.require,()=>{});load("./shared.cjs");', false],
])(
  "selects only the final sequence value as a loader: %s",
  (source, expected) => {
    const result = analyzeJavaScriptStaticSource(source);
    expect(result.parse_error_count).toBe(0);
    expect(result.references).toEqual(
      expected
        ? [expect.objectContaining({ kind: "require", specifier: null })]
        : [],
    );
  },
);

it.each([
  [
    'const old={loader:module};const middle={...old};old.loader={};const box={...middle};middle.loader={};box.loader.require("./x");',
    true,
  ],
  [
    'const old={loader:{}};const middle={...old};old.loader=module;const box={...middle};middle.loader=module;box.loader.require("./x");',
    false,
  ],
  [
    'const old={loader:module};const middle={...old};old.loader={};const {...box}=middle;middle.loader={};box.loader.require("./x");',
    true,
  ],
  [
    'const old={loader:{}};const middle={...old};old.loader=module;const {...box}=middle;middle.loader=module;box.loader.require("./x");',
    false,
  ],
  [
    'const inner={loader:{}};const box={inner};inner.loader=module;box.inner.loader.require("./x");',
    true,
  ],
  [
    'const inner={loader:module};const box={inner};inner.loader={};box.inner.loader.require("./x");',
    false,
  ],
  [
    'let inner={loader:module};const box={inner};inner={loader:{}};inner.loader={};box.inner.loader.require("./x");',
    true,
  ],
  [
    'let inner={loader:{}};const box={inner};inner={loader:{}};inner.loader=module;box.inner.loader.require("./x");',
    false,
  ],
  [
    'const old={loader:module};const box={...old};old.loader={};box.loader.require("./x");',
    true,
  ],
  [
    'const old={loader:{}};const box={...old};old.loader=module;box.loader.require("./x");',
    false,
  ],
  [
    'const old={child:{loader:module}};const box={...old};old.child={loader:{}};box.child.loader.require("./x");',
    true,
  ],
  [
    'const old={child:{loader:module}};const box={...old};old.child.loader={};box.child.loader.require("./x");',
    false,
  ],
  [
    'const old={child:{loader:{}}};const box={...old};old.child.loader=module;box.child.loader.require("./x");',
    true,
  ],
  [
    'const old={child:{loader:{}}};const box={...old};old.child={loader:module};old.child.loader=module;box.child.loader.require("./x");',
    false,
  ],
  [
    'const old=[module];const box=[...old];old[0]={};box[0].require("./x");',
    true,
  ],
  [
    'const old=[{}];const box=[...old];old[0]=module;box[0].require("./x");',
    false,
  ],
  [
    'const old={loader:module};const {...box}=old;old.loader={};box.loader.require("./x");',
    true,
  ],
  [
    'const old={loader:{}};const {...box}=old;old.loader=module;box.loader.require("./x");',
    false,
  ],
  [
    'const old=[module];const [...box]=old;old[0]={};box[0].require("./x");',
    true,
  ],
  [
    'const old=[{}];const [...box]=old;old[0]=module;box[0].require("./x");',
    false,
  ],
])(
  "keeps module receiver capture and later member selection separate: %s",
  (source, expected) => {
    const result = analyzeJavaScriptStaticSource(source);
    expect(
      result.references
        .filter(({ kind }) => kind === "require")
        .map(({ specifier }) => specifier),
    ).toEqual(expected ? [null] : []);
  },
);
