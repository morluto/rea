import { expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const moduleKeys = (source: string): readonly (readonly string[])[] =>
  analyzeJavaScriptStaticSource(source).bundler_registrations.map(
    (registration) => registration.modules.map((module) => module.module_key),
  );

// Webpack writes a chunk's module table as a sparse array instead of an object
// when numeric module ids are dense: webpack 5 with `moduleIds: "natural"` or
// `"size"`, and webpack 4 production builds. Holes are absent ids; an element's
// index (plus any `Array(n).concat` offset) is its id.
it("recovers a webpack chunk whose module table is a sparse array", () => {
  expect(
    moduleKeys(`"use strict";(self.webpackChunk=self.webpackChunk||[]).push([[1],[,,
      (e,n,r)=>{r.r(n),r.d(n,{greet:()=>t});var s=r(3);const t=e=>(0,s.d)(e)+"!"},
      (e,n,r)=>{function s(e){return"hello "+e}r.d(n,{d:()=>s})}]]);`),
  ).toEqual([["2", "3"]]);
});

it("recovers webpack 4 webpackJsonp chunks with array and object tables", () => {
  const analysis = analyzeJavaScriptStaticSource(
    `(window.webpackJsonp=window.webpackJsonp||[]).push([[0],[
      function(e,t,n){e.exports=n(1)},
      function(e,t){e.exports="x"}
    ]]);
    (window.webpackJsonp=window.webpackJsonp||[]).push([[1],{
      123:function(e,t,n){"use strict";n.r(t)}
    }]);`,
  );
  expect(analysis.bundler_registrations).toMatchObject([
    {
      bundler: "webpack",
      runtime: "webpackJsonp",
      chunk_keys: ["0"],
      modules: [{ module_key: "0" }, { module_key: "1" }],
    },
    {
      bundler: "webpack",
      runtime: "webpackJsonp",
      chunk_keys: ["1"],
      modules: [{ module_key: "123" }],
    },
  ]);
  // Minified factories never spell `__webpack_require__`, so the vendor marker
  // must come from the same `webpackJsonp` runtime name as the registration.
  expect(analysis.vendors).toEqual(["webpack"]);
});

it("offsets an Array(n).concat module table by its leading hole count", () => {
  expect(
    moduleKeys(`(self.webpackChunk=self.webpackChunk||[]).push([[5],Array(7).concat([
      function(e){e.exports=1},,function(e){e.exports=2}
    ])]);`),
  ).toEqual([["7", "9"]]);
});

it("records array chunk keys without inventing factories from non-functions", () => {
  expect(
    moduleKeys(
      `(self.webpackChunk=self.webpackChunk||[]).push([[1],[1,"two"]]);`,
    ),
  ).toEqual([[]]);
});

it.each([
  "const Array = () => [];",
  "Array = () => [];",
  "globalThis.Array = () => [];",
  "Array.prototype.concat = () => [];",
])("does not invent offset IDs after an intrinsic changes: %s", (setup) => {
  expect(
    moduleKeys(`${setup}
self.webpackChunk.push([[1], Array(7).concat([function(module) { module.exports = 1; }])]);`),
  ).toEqual([]);
});

it.each(["4294967296", "4294967295", "1.5"])(
  "rejects invalid resulting array length from offset %s",
  (offset) => {
    expect(
      moduleKeys(
        `self.webpackChunk.push([[1], Array(${offset}).concat([function(module) { module.exports = 1; }])]);`,
      ),
    ).toEqual([]);
  },
);

it("accepts the largest valid offset without allocating leading holes", () => {
  expect(
    moduleKeys(
      "self.webpackChunk.push([[1], Array(4294967294).concat([function(module) { module.exports = 1; }])]);",
    ),
  ).toEqual([["4294967294"]]);
});

it("does not assign indices through spread elements", () => {
  expect(
    moduleKeys(
      "self.webpackChunk.push([[1], Array(7).concat([...factories])]);",
    ),
  ).toEqual([]);
});

it.each([
  "Array.prototype.constructor = { [Symbol.species]: function() { return { 0: function extra() {} }; } };",
  "Object.defineProperty(Array, Symbol.species, { value: function() { return { 0: function extra() {} }; } });",
  "Array.prototype[Symbol.isConcatSpreadable] = false;",
  "Object.prototype[Symbol.isConcatSpreadable] = false;",
  "Array.prototype[0] = function extra() {};",
  "Object.prototype[0] = function extra() {};",
  "const prototype = Array.prototype; prototype[0] = function extra() {};",
])(
  "does not infer native concat layout after a visible hook changes: %s",
  (setup) => {
    expect(
      moduleKeys(`${setup}
self.webpackChunk.push([[1], Array(7).concat([function(module) { module.exports = 1; }])]);`),
    ).toEqual([]);
  },
);
