import { join } from "node:path";

import { expect, it } from "vitest";

import { estimateJavaScriptStaticApplicationProjection } from "../../../src/domain/javascript/javascriptApplicationProjectionResources.js";
import { analyzeJavaScriptStaticSource } from "../../fixtures/javascriptStaticAnalysis.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../support/javascriptApplicationFixture.js";
import { reconstructJavaScriptFixture } from "../../support/javascriptApplicationScope.js";

const BACKSLASH = String.fromCharCode(92);

const chunk = (functions: number, keySuffix = ""): string =>
  Array.from(
    { length: functions },
    (_, index) =>
      `export function f${String(index)}(a){` +
      `localStorage.setItem("pref.${String(index % 5)}${keySuffix}",String(a));` +
      `const d=localStorage.getItem("pref.${String(index % 5)}${keySuffix}");` +
      `return fetch("/rpc/p${String(index % 7)}",{method:"POST",body:d});}`,
  ).join("\n");

it.each([
  { name: "short path, plain literals", directory: "", keySuffix: "" },
  {
    name: "nested path, escaped and multibyte literals",
    directory: "nested-directory/".repeat(8),
    keySuffix: `.${BACKSLASH}"q${BACKSLASH}"${BACKSLASH}${BACKSLASH}${BACKSLASH}t.é中😀`,
  },
])(
  "charges a bounded multiple of the application relationships it admits: $name",
  async ({ directory, keySuffix }) => {
    const text = chunk(400, keySuffix);
    const sourcePath = `${directory}chunk.js`;
    const root = await createTestTempDirectory("rea-projection-estimate-");
    await writeFixtureFiles(root, { [`assets/${sourcePath}`]: text });
    const result = await reconstructJavaScriptFixture(join(root, "assets"));
    const facts = analyzeJavaScriptStaticSource(text);
    const checkpointBytes = Buffer.byteLength(JSON.stringify(facts));
    const estimate = estimateJavaScriptStaticApplicationProjection(
      facts,
      checkpointBytes,
      sourcePath,
    );
    const serialized = Buffer.byteLength(JSON.stringify(result.graph));

    expect(facts.storage.length).toBeGreaterThanOrEqual(800);
    expect(estimate).toBeGreaterThanOrEqual(3 * serialized);
    expect(estimate).toBeLessThanOrEqual(8 * serialized);
  },
);
