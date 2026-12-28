import { createHash } from "node:crypto";

import * as t from "@babel/types";
import { expect, it } from "vitest";
import { javascriptAsyncChunkCapacity } from "../../fixtures/javascriptAsyncChunkCapacity.js";
import { indexJavaScriptBindingsWithReceiversSteps } from "../../../src/domain/javascript/javascriptSemanticAnalysis.js";
import { completeSemanticSteps } from "../../../src/domain/javascript/javascriptSemanticTraversal.js";
import { parseJavaScriptSource } from "../../../src/domain/javascript/javascriptSourceParser.js";
import { inspectBundlerRegistration } from "../../../src/domain/javascript/javascriptStaticAnalysisBundler.js";
import { createJavaScriptAnalysisAccumulator } from "../../../src/domain/javascript/javascriptStaticAnalysisState.js";

it("retains a wide factory's async keys before normalizing the registration", () => {
  const count = 130_000;
  const { source, factory } = javascriptAsyncChunkCapacity(count);
  const file = parseJavaScriptSource(source);
  const statement = file?.program.body[0];
  if (
    file === null ||
    !t.isExpressionStatement(statement) ||
    !t.isCallExpression(statement.expression)
  )
    throw new Error("The chunk fixture did not parse as one registration");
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
  expect(accumulator.registrations).toHaveLength(1);
  const registration = accumulator.registrations[0];
  if (registration === undefined) throw new Error("Missing registration");
  const keys = new Set(registration.async_chunk_keys);
  expect(registration.async_chunk_keys).toHaveLength(count + 1);
  expect(keys.size).toBe(count + 1);
  expect(
    Array.from({ length: count }, (_, index) => String(index)).every((key) =>
      keys.has(key),
    ),
  ).toBe(true);
  expect(registration.async_chunk_keys[0]).toBe("0");
  expect(registration.async_chunk_keys.at(-1)).toBe("later");
  expect(registration.unknown_async_chunk_keys).toBe(1);
  expect(registration.modules).toHaveLength(2);
  const start = source.indexOf(factory);
  expect(registration.modules[0]).toMatchObject({
    module_key: "1",
    factory_require_name: "r",
    source_sha256: createHash("sha256").update(factory).digest("hex"),
    location: {
      start: { line: 1, column: start },
      end: { line: 1, column: start + factory.length },
    },
  });
});
