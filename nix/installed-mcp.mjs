import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const require = createRequire(
  join(process.argv[2], "lib/node_modules/rea-agents/package.json"),
);
const { Client } = require("@modelcontextprotocol/client");
const { StdioClientTransport } = require("@modelcontextprotocol/client/stdio");

const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const { command, args } = (await json("before.json")).mcpServers.rea;
const client = new Client({ name: "rea-nix-check", version: "1" });
const call = async (name, input) => {
  const result = await client.callTool({ name, arguments: input });
  assert.ok(!result.isError, JSON.stringify(result.content));
  return result.structuredContent;
};

try {
  await client.connect(
    new StdioClientTransport({ command, args, env: process.env }),
  );
  await call("open_binary", { path: resolve("sample.swf") });
  const result = await call("inspect_artifact", { detail: "complete" });
  const inventory =
    result.normalized_result.substeps[0].evidence.normalized_result;
  const script = inventory.occurrences[1];
  assert.deepEqual(script, await json("script.json"));
  assert.equal(script.logical_path, "scripts/1.avm1");
  await call("extract_artifact", {
    occurrence_ids: [script.occurrence_id],
    output_root: resolve("mcp-output"),
  });
  assert.deepEqual(
    await readFile("mcp-output/scripts/1.avm1"),
    await readFile("expected.avm1"),
  );
} finally {
  await client.close();
}
