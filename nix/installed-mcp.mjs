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
  for (const kind of ["avm1", "abc", "plain"]) {
    await call("open_binary", { path: resolve(`${kind}.swf`) });
    const result = await call("inspect_artifact", { detail: "complete" });
    const inventory =
      result.normalized_result.substeps[0].evidence.normalized_result;
    const script = inventory.occurrences[1];
    assert.deepEqual(script, await json(`${kind}.json`));
    const path = kind === "avm1" ? "scripts/1.avm1" : "scripts/1.abc";
    assert.equal(script.logical_path, path);
    await call("extract_artifact", {
      occurrence_ids: [script.occurrence_id],
      output_root: resolve(`mcp-${kind}`),
    });
    const payload = await readFile(join(`mcp-${kind}`, path));
    assert.deepEqual(payload, await readFile(join(`extracted-${kind}`, path)));
    if (kind === "plain") {
      const offset = (await readFile("plain.swf")).indexOf(payload);
      assert.ok(offset >= 8);
      assert.deepEqual(script.source_location, {
        offset,
        length: payload.length,
      });
      assert.deepEqual(
        script.format_metadata,
        (await json("abc.json")).format_metadata,
      );
    }
  }
} finally {
  await client.close();
}
