import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import * as t from "@babel/types";

import { onlyCallable } from "../../../src/domain/javascript/javascriptSemanticAnalysis.fixture.js";
import {
  analyzeJavaScriptSemantics,
  indexJavaScriptBindingsWithReceiversSteps,
} from "../../../src/domain/javascript/javascriptSemanticAnalysis.js";
import { completeSemanticSteps } from "../../../src/domain/javascript/javascriptSemanticTraversal.js";
import { parseJavaScriptSource } from "../../../src/domain/javascript/javascriptSourceParser.js";
import { analyzeJavaScriptStaticSource } from "../../fixtures/javascriptStaticAnalysis.js";
import { inspectBundlerRegistration } from "../../../src/domain/javascript/javascriptStaticAnalysisBundler.js";
import { createJavaScriptAnalysisAccumulator } from "../../../src/domain/javascript/javascriptStaticAnalysisState.js";
import { javascriptAsyncChunkCapacity } from "../../fixtures/javascriptAsyncChunkCapacity.js";

const count = 30_000;
const lines = (line: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => line(index));
assert.throws(
  () => [""].push(...lines(String)),
  RangeError,
  "The fixture must exceed V8's call argument capacity",
);

const cases: Record<string, () => void> = {
  "nested bridge members": () => {
    const members = lines((index) => `m${String(index)}(){}`).join(",");
    const { electron } = analyzeJavaScriptStaticSource(
      `const e=require("electron");e.contextBridge.exposeInMainWorld("desktop",{nested:{${members}}});`,
    );
    assert.equal(electron.context_bridge_apis[0]?.members.length, count + 1);
  },
  "aliases of one value": () => {
    const aliases = lines((index) => `const alias${String(index)} = value;`);
    const result = analyzeJavaScriptStaticSource(
      `const value = {};\n${aliases.join("\n")}\nvalue.property = 1;`,
    );
    assert.equal(result.parse_error_count, 0);
    assert.equal(result.parse_status, "complete");
  },
  "bulk insert rows": () => {
    const { endpoints } = analyzeJavaScriptStaticSource(`
      import {createClient} from "@supabase/supabase-js";
      const client = createClient("https://proj123.supabase.co", "public");
      await client.from("items").insert([${"{id:1},".repeat(count)}{title:"last"}]);
    `);
    assert.partialDeepStrictEqual(
      endpoints.filter(({ sdk_profile }) => sdk_profile === "supabase-js"),
      [
        {
          method: "POST",
          target_name: "items",
          argument_keys: ["id", "title"],
        },
      ],
    );
  },
  "chain of projected aliases": () => {
    const links = Array.from(
      { length: 500 },
      (_, index) =>
        `const a${String(index + 1)} = { p: b${String(index)} }; const b${String(index + 1)} = a${String(index + 1)}.p;`,
    );
    const ir = analyzeJavaScriptSemantics(
      `export function result(unknown) { const b0 = { v: 1 }; ${links.join(" ")} unknown(b500); return b0.v; }`,
      { alias_selections: 1 },
    );
    assert.ok(ir.coverage.resourceLimits?.includes("alias-selections"));
    const { value } = onlyCallable(ir, "result").returnSites[0] ?? {};
    assert.notEqual(value?.status, "literal");
  },
  "async chunk keys": () => {
    const { source, factory } = javascriptAsyncChunkCapacity(count);
    const file = parseJavaScriptSource(source);
    const statement = file?.program.body[0];
    assert.ok(
      file &&
        t.isExpressionStatement(statement) &&
        t.isCallExpression(statement.expression),
    );
    const { bindings } = completeSemanticSteps(
      indexJavaScriptBindingsWithReceiversSteps(file.program),
    );
    const accumulator = createJavaScriptAnalysisAccumulator(source.length);
    inspectBundlerRegistration(
      source,
      statement.expression,
      accumulator,
      bindings,
    );
    assert.equal(accumulator.registrations.length, 1);
    const registration = accumulator.registrations[0];
    assert.ok(registration);
    const keys = registration.async_chunk_keys;
    assert.equal(keys.length, count + 1);
    const kept = new Set(keys);
    assert.deepEqual(
      lines(String).filter((key) => !kept.has(key)),
      [],
    );
    assert.equal(keys[0], "0");
    assert.equal(keys.at(-1), "later");
    assert.equal(registration.unknown_async_chunk_keys, 1);
    assert.equal(registration.modules.length, 2);
    const column = source.indexOf(factory);
    assert.partialDeepStrictEqual(registration.modules[0], {
      module_key: "1",
      factory_require_name: "r",
      source_sha256: createHash("sha256").update(factory).digest("hex"),
      location: {
        start: { line: 1, column },
        end: { line: 1, column: column + factory.length },
      },
    });
  },
};

for (const [name, check] of Object.entries(cases))
  try {
    check();
  } catch (error: unknown) {
    console.error(name, error);
    process.exitCode = 1;
  }
