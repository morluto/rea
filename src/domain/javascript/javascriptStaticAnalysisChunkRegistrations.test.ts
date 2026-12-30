import { expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const registrations = (source: string) =>
  analyzeJavaScriptStaticSource(source).bundler_registrations.map(
    ({ bundler, runtime, chunk_keys, modules }) => ({
      bundler,
      runtime,
      chunk_keys,
      modules: modules.map((module) => module.module_key),
    }),
  );

it.each([
  [
    "minified",
    `"use strict";(Array.isArray(self.webpackChunkshop)?self.webpackChunkshop:self.webpackChunkshop=[]).push([[170],{170(t,e,n){n.r(e)},775(t,e,n){n.d(e,{a:()=>1})}}]);`,
  ],
  [
    "unminified",
    `"use strict";
(Array.isArray(self["webpackChunkshop"]) ? self["webpackChunkshop"] : (self["webpackChunkshop"] = [])).push([[170],{
/***/ 170(module, exports, require) { require.r(exports); },
/***/ 775(module, exports, require) { require.d(exports, { a: () => 1 }); }
}]);`,
  ],
])("recovers %s webpack 5.113 chunk registrations", (_format, source) => {
  expect(registrations(source)).toEqual([
    {
      bundler: "webpack",
      runtime: "webpackChunkshop",
      chunk_keys: ["170"],
      modules: ["170", "775"],
    },
  ]);
});

it("recovers array module tables behind a webpack 5.113 registration", () => {
  expect(
    registrations(
      `(Array.isArray(self.webpackChunk)?self.webpackChunk:self.webpackChunk=[]).push([[5],Array(7).concat([function(e){e.exports=1},,function(e){e.exports=2}])]);`,
    ),
  ).toMatchObject([{ chunk_keys: ["5"], modules: ["7", "9"] }]);
});

it.each([
  "(ready ? self.webpackChunkA : self.webpackChunkB)",
  "(ready ? self.webpackChunkA : self.queue)",
  "(ready ? self.queue : self.webpackChunkA)",
  "(Array.isArray(self.webpackChunkA) ? self.queue : self.queue = [])",
])("does not name a chunk global its receiver may not be: %s", (receiver) => {
  expect(
    registrations(
      `${receiver}.push([[1],{2:function(module){module.exports=1}}]);`,
    ),
  ).toEqual([]);
});

it("keeps reading fallbacks after a conditional without a chunk global", () => {
  expect(
    registrations(
      `((ready ? self.queue : self.other) || self.webpackChunkA).push([[1],{2:function(module){module.exports=1}}]);`,
    ),
  ).toMatchObject([{ runtime: "webpackChunkA", modules: ["2"] }]);
});
