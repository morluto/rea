import { expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const registrations = (source: string) =>
  analyzeJavaScriptStaticSource(source).bundler_registrations.map(
    (registration) => ({
      bundler: registration.bundler,
      runtime: registration.runtime,
      chunk_keys: registration.chunk_keys,
      async_chunk_keys: registration.async_chunk_keys,
      unknown_entry_module_keys: registration.unknown_entry_module_keys,
      modules: registration.modules.map(({ module_key, exports }) => ({
        module_key,
        exports,
      })),
    }),
  );

const chunk = {
  bundler: "webpack",
  runtime: "webpack-commonjs-chunk",
  async_chunk_keys: [],
  unknown_entry_module_keys: 0,
};

it.each([
  [
    "webpack 5",
    '"use strict";exports.ids=[480],exports.modules={480(r,t,e){e.r(t),e.d(t,{run:()=>n});var s=e(879);function n(r){return fetch(`/lazy/${r}`).then(()=>1+s.v)}}};',
    "480",
    ["run"],
  ],
  [
    "unminified webpack 5",
    `"use strict";
exports.ids = [480];
exports.modules = {

/***/ 480
(__unused_webpack_module, __webpack_exports__, __webpack_require__) {

__webpack_require__.r(__webpack_exports__);
/* harmony export */ __webpack_require__.d(__webpack_exports__, {
/* harmony export */   run: () => (/* binding */ run)
/* harmony export */ });
function run(x) { return x; }

/***/ }

};
;`,
    "480",
    ["run"],
  ],
  [
    "Next.js 15",
    '"use strict";exports.id=912,exports.ids=[912],exports.modules={4912:(a,b,c)=>{c.r(b),c.d(b,{q:()=>e,v:()=>d});let d=1,e=()=>fetch("https://api.example.test/secret")}};',
    "4912",
    ["q", "v"],
  ],
])(
  "recovers the modules of a %s CommonJS chunk file",
  (_compiler, source, key, exports) => {
    expect(registrations(source)).toEqual([
      {
        ...chunk,
        chunk_keys: [source.includes("912") ? "912" : "480"],
        modules: [{ module_key: key, exports }],
      },
    ]);
  },
);

it("recovers the async chunks of a webpack 4 CommonJS chunk file", () => {
  expect(
    registrations(
      'exports.ids=[2],exports.modules={5:function(n,t,u){"use strict";async function e(){return(await u.e(0).then(u.bind(null,4))).run(2)}u.r(t),u.d(t,"default",(function(){return e}))}};',
    ),
  ).toEqual([
    {
      ...chunk,
      chunk_keys: ["2"],
      async_chunk_keys: ["0"],
      modules: [{ module_key: "5", exports: ["default"] }],
    },
  ]);
});

it.each([
  [
    "assigned",
    '(()=>{var a={};a.id=535,a.ids=[535,912],a.modules={44:(a,b,c)=>{c(7)},7:a=>{a.exports=1}};var b=require("../../../webpack-runtime.js");b.C(a);var c=b.X(0,[887],()=>b(b.s=44));module.exports=c})();',
    ["535", "912"],
  ],
  [
    "initialized",
    '(()=>{var e={ids:[792]};e.modules={44(e,t,r){r(7)},7(e){e.exports=1}};var t=require("./runtime.js");t.C(e),t(44)})();',
    ["792"],
  ],
  [
    "unminified",
    `"use strict";
(() => {
var exports = {};
exports.id = 792;
exports.ids = [792];
exports.modules = {
/***/ 44: /***/ ((module, exports, __webpack_require__) => { __webpack_require__(7); }),
/***/ 7: /***/ ((module) => { module.exports = 1; })
};
// load runtime
var __webpack_require__ = require("./runtime.js");
__webpack_require__.C(exports);
var __webpack_exec__ = (moduleId) => (__webpack_require__(__webpack_require__.s = moduleId))
var __webpack_exports__ = (__webpack_exec__(44));
module.exports = __webpack_exports__;
})();`,
    ["792"],
  ],
])(
  "recovers an entry chunk handed to an external runtime: %s",
  (_form, source, chunk_keys) => {
    expect(registrations(source)).toEqual([
      {
        ...chunk,
        chunk_keys,
        unknown_entry_module_keys: 1,
        modules: [
          { module_key: "44", exports: [] },
          { module_key: "7", exports: ["default"] },
        ],
      },
    ]);
  },
);

it.each([
  [
    "assigned after its declaration",
    "var r=require('./runtime.js'),c;c={ids:[1],modules:{1(){}}};r.C(c);",
    [["1", "1"]],
  ],
  [
    "changed after the call",
    "var r=require('./runtime.js'),c={ids:[1],modules:{1(){}}};r.C(c);c.ids=[2];c.modules={2(){}};",
    [["1", "1"]],
  ],
  [
    "replaced after the call",
    "var r=require('./runtime.js'),c={ids:[1],modules:{1(){}}};r.C(c);c=load();",
    [["1", "1"]],
  ],
  [
    "overridden by a later spread",
    "var r=require('./runtime.js'),c={ids:[1],modules:{1(){}},...{ids:[2],modules:{2(){}}}};r.C(c);",
    [["2", "2"]],
  ],
  [
    "changed through an alias",
    "var r=require('./runtime.js'),c={ids:[1],modules:{1(){}}},d=c;d.modules={2(){}};r.C(c);",
    [["1", "2"]],
  ],
])(
  "reads an installed chunk as it was passed: %s",
  (_change, source, expected) => {
    expect(
      registrations(source).flatMap(({ chunk_keys, modules }) =>
        modules.map(({ module_key }) => [...chunk_keys, module_key]),
      ),
    ).toEqual(expected);
  },
);

const unresolved = (source: string) => {
  const { bundler_registrations, analysis_coverage } =
    analyzeJavaScriptStaticSource(source);
  return {
    registrations: bundler_registrations.length,
    unknown: analysis_coverage.semantics.unknown_findings,
  };
};

it.each([
  "delete c.modules;",
  "delete c.modules[2];",
  "c[key]=null;",
  "c.modules[2]=null;",
  "c.ids.push(3);",
  "log(c.modules);",
  "if(key)c.modules=null;",
  "for(const name in other)c[name]=null;",
  "Object.assign(c,{modules:null});",
  "log(c);",
  "const d=c;delete d.modules;",
  "const clear=()=>{c.modules=null};clear();",
  "const replace=()=>{c=load()};replace();",
])(
  "keeps an installed chunk unknown after an unresolved change: %s",
  (change) => {
    expect(
      unresolved(
        `const r=require('./runtime.js');let c={ids:[1],modules:{2(){}}};${change}r.C(c);`,
      ),
    ).toEqual({ registrations: 0, unknown: 2 });
  },
);

it.each([
  "exports[key]=null;",
  "exports.modules[2]=null;",
  "exports.ids.push(3);",
  "log(exports.modules);",
  "for(const name in other)exports[name]=null;",
  "for(const name of ['modules'])exports[name]=null;",
  "Object.assign(exports,{modules:null});",
  "log(exports);",
  "const e=exports;delete e.modules;",
  "module.exports=load();",
  "module.exports.modules=null;",
  "module.exports.modules[2]=null;",
  "const e=module.exports;e[key]=null;",
  "log(module);",
])(
  "keeps an exported chunk unknown after an unresolved change: %s",
  (change) => {
    expect(
      unresolved(`exports.ids=[1];exports.modules={2(){}};${change}`),
    ).toEqual({ registrations: 0, unknown: 1 });
  },
);

it.each([
  "globalThis[key]=load();",
  "const g=globalThis;g[key]??=load();",
  "log(globalThis);",
  "function store(){return globalThis[Symbol.for('store')]??=load()}",
  "module.exports.runtimes=load();",
])("keeps an exported chunk after an unrelated change: %s", (change) => {
  expect(
    unresolved(`exports.ids=[1];exports.modules={2(){}};${change}`),
  ).toEqual({ registrations: 1, unknown: 0 });
});

const installedExports =
  "exports.ids=[0];exports.modules={1(){}};var r=require('./runtime.js');r.C(exports);";

it("reports an installed exports object once", () => {
  expect(registrations(`${installedExports}module.exports=r(1);`)).toEqual([
    {
      ...chunk,
      chunk_keys: ["0"],
      unknown_entry_module_keys: 1,
      modules: [{ module_key: "1", exports: [] }],
    },
  ]);
});

it("keeps installed exports unknown when a later loop may have run", () => {
  expect(
    unresolved(
      `${installedExports}var o=exports,m=r(1);for(var k in m)o[k]=m[k];`,
    ),
  ).toEqual({ registrations: 0, unknown: 2 });
});

it.each([
  "exports.modules={1(){}};",
  "module.exports={};exports.ids=[1];exports.modules={2(m,e,cb){cb(7)}};",
  "exports.ids=[1];exports.modules={2(){}};delete exports.modules;",
  "exports.ids=[1];exports.modules={a:1,b(){}};",
  "var a={};a.ids=[1];a.modules={b(){}};",
  "function f(exports){exports.ids=[1];exports.modules={b(){}}}",
  "const sink={C(x){return x}},data={ids:[1],modules:{run(){}}};sink.C(data);",
  "const data={ids:[1],modules:{run(){}}};sink.C(data);",
  "function f(sink){const data={ids:[1],modules:{run(){}}};sink.C(data)}",
  "const {sink}=require('./sink.js'),data={ids:[1],modules:{run(){}}};sink.C(data);",
  "const r=require('./runtime.js'),c={ids:[1],modules:{1(){}},...{modules:null}};r.C(c);",
  "const r=require('./runtime.js'),c={ids:[1],modules:{1(){}},...load()};r.C(c);",
])("does not treat other objects as chunk files: %s", (source) => {
  expect(registrations(source)).toEqual([]);
});
