import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";

const contextStack = `
function Context(type, prev) {
  this.type = type;
  this.prev = prev;
  this.line = { firstWord: "", indent: 0 };
}
function pushContext(state, type) {
  state.context = new Context(type, state.context);
  return type;
}
function popContext(state, currentIndent) {
  var contextIndent = state.context.indent - 2;
  state.context = state.context.prev;
  if (currentIndent) state.context.indent = contextIndent;
  return state.context.type;
}
function tokenBase(stream, state) {
  state.context.line.firstWord = stream.current();
  state.context.line.indent = stream.indentation();
}
module.exports = { pushContext, popContext, tokenBase };
`;

it("analyzes a parser context stack that pops through its own slot", async () => {
  const root = await createTestTempDirectory("rea-js-self-store-");
  await writeFile(join(root, "mode.js"), contextStack);
  const result = await analyzeJavaScriptFixtureResult(root, {
    max_heap_mb: 256,
  });
  expect(result.statistics).toMatchObject({
    parsed_javascript_files: 1,
    skipped_javascript_files: 0,
    parse_failures: 0,
  });
});
