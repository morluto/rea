import { expect, it } from "vitest";

import { analyzeCommonJsStaticFixture } from "../../../tests/fixtures/javascriptCommonJsAnalysis.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const calls = (source: string, analyze = analyzeJavaScriptStaticSource) =>
  (analyze(source).native_bridge_calls ?? []).map((call) => ({
    operation: [call.service, call.action],
    ...(call.interpretation === undefined
      ? {}
      : { interpretation: call.interpretation }),
  }));

const literal = { operation: ["Camera", "take"] };
const candidate = { ...literal, interpretation: "candidate" };

it.each([
  'cordova.exec(ok, fail, "Camera", "take", []);',
  'cordova?.exec(ok, fail, "Camera", "take", []);',
  'window.cordova.exec(ok, fail, "Camera", "take", []);',
  '(0, cordova.exec)(ok, fail, "Camera", "take", []);',
  'cordova["exec"](ok, fail, `Camera`, "take");',
  'const exec = cordova.exec; exec(ok, fail, "Camera", "take", []);',
  'var bridge = window.cordova; bridge.exec(ok, fail, "Camera", "take", []);',
  'var exec = cordova.require("cordova/exec"); exec(ok, fail, "Camera", "take", []);',
  'var w = window, c = w.cordova; c.exec(ok, fail, "Camera", "take", []);',
  'import * as cordova from "cordova"; cordova.exec(ok, fail, "Camera", "take", []);',
  'import exec from "cordova/exec"; exec(ok, fail, "Camera", "take", []);',
  'cordova.define("p.Camera", function (require, exports, module) { var exec = require("cordova/exec"); exports.take = function () { exec(ok, fail, "Camera", "take", []); }; });',
  'cordova.define("p.Camera", function (require, exports, module) { var cordova = require("cordova"); exports.take = function () { cordova.exec(ok, fail, "Camera", "take", []); }; });',
  'cordova.define("p.Camera", function (require, exports, module) { require("cordova/exec")(ok, fail, "Camera", "take", []); });',
])("reads a literal native bridge operation: %s", (source) => {
  expect(calls(source)).toEqual([literal]);
});

it.each([
  'const exec = require("cordova/exec"); exec(ok, fail, "Camera", "take", []);',
  'const { exec } = require("cordova"); exec(ok, fail, "Camera", "take", []);',
])("reads a CommonJS native bridge operation: %s", (source) => {
  expect(calls(source, analyzeCommonJsStaticFixture)).toEqual([literal]);
});

it.each([
  'require("cordova/exec")(ok, fail, "Camera", "take", []);',
  'window.cordova = window.cordova || {}; cordova.exec(ok, fail, "Camera", "take", []);',
  'cordova.exec = replacement; cordova.exec(ok, fail, "Camera", "take", []);',
  'cordova.define("p.Camera", function (require) { require = other; require("cordova/exec")(ok, fail, "Camera", "take", []); });',
])("keeps an uncertain bridge as a candidate: %s", (source) => {
  expect(calls(source)).toEqual([candidate]);
});

it.each([
  'function exec() {} exec(ok, fail, "Camera", "take", []); cordova.version;',
  '/cordova/u.exec(ok, fail, "Camera", "take");',
  'const pattern = /cordova/u; pattern.exec("cordova", 0, "Camera", "take");',
  'import { exec } from "node:child_process"; exec("cordova build", options, "Camera", "take");',
  'require("child_process").exec("cordova build", options, "Camera", "take");',
  'function run(cordova) { cordova.exec(ok, fail, "Camera", "take", []); }',
  'const cordova = { exec() {} }; cordova.exec(ok, fail, "Camera", "take", []);',
  'let exec = cordova.exec; exec = other; exec(ok, fail, "Camera", "take", []);',
  'const { run } = cordova.exec; run(ok, fail, "Camera", "take", []);',
  'cordova.exec.call(cordova, ok, fail, "Camera", "take", []);',
  'define("p.Camera", function (require) { var exec = require("cordova/other"); exec(ok, fail, "Camera", "take", []); });',
  'import { exec } from "./cordova"; exec(ok, fail, "Camera", "take", []);',
])("reports no bridge operation: %s", (source) => {
  expect(analyzeJavaScriptStaticSource(source)).not.toHaveProperty(
    "native_bridge_calls",
  );
});

it("keeps dynamic operands with their expression and call location", () => {
  const source = [
    'const service = "Camera";',
    "function run(action, args) {",
    "  cordova.exec(ok, fail, service, action, args);",
    "}",
    "cordova.exec(...args);",
    "cordova.exec(ok, fail);",
  ].join("\n");
  const analysis = analyzeJavaScriptStaticSource(source);
  expect(analysis.native_bridge_calls).toMatchObject([
    {
      bridge: "cordova",
      service: "Camera",
      service_expression: null,
      action: null,
      action_expression: "action",
      value_basis: "static-value",
      location: { start: { line: 3, column: 2 }, end: { line: 3, column: 47 } },
    },
    {
      service: null,
      service_expression: "...args",
      action: null,
      action_expression: "...args",
    },
    {
      service: null,
      service_expression: "[missing-expression]",
      action: null,
      action_expression: "[missing-expression]",
    },
  ]);
  expect(analysis.analysis_coverage.semantics.unknown_findings).toBe(3);
});

it("keeps readable operations from a file with a syntax error", () => {
  const analysis = analyzeJavaScriptStaticSource(
    'cordova.exec(ok, fail, "Camera", "take", []);\nlet value = 1; let value = 2;',
  );
  expect(analysis.parse_status).toBe("partial");
  expect(analysis.native_bridge_calls).toMatchObject([
    { service: "Camera", action: "take" },
  ]);
});

it("resolves an alias chain beside a long call chain", () => {
  const aliases = Array.from(
    { length: 50 },
    (_, index) => `const a${String(index + 1)} = a${String(index)};`,
  );
  const steps = ".then(step)".repeat(200);
  const source = [
    "const a0 = cordova;",
    ...aliases,
    'a50.exec(ok, fail, "Camera", "take", []);',
    `start()${steps};`,
  ].join("\n");
  expect(calls(source)).toEqual([literal]);
});
