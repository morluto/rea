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
const occurrences = (result) =>
  result.normalized_result.substeps[0].evidence.normalized_result.occurrences;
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
    const script = occurrences(result)[1];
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

  await call("open_binary", { path: resolve("media.swf") });
  const entries = occurrences(
    await call("inspect_artifact", { detail: "complete" }),
  );
  assert.deepEqual(entries, occurrences(await json("media-inventory.json")));
  const paths = ["audio/43.wav", "shapes/1.svg"];
  const media = entries.slice(1);
  assert.deepEqual(media.map((entry) => entry.logical_path).sort(), paths);
  for (const entry of media) assert.equal(entry.source_location, null);
  await call("extract_artifact", {
    occurrence_ids: media.map((entry) => entry.occurrence_id),
    output_root: resolve("mcp-media"),
  });
  for (const name of paths) {
    assert.deepEqual(
      await readFile(join("mcp-media", name)),
      await readFile(join("extracted-media", name)),
    );
  }
  const wav = await readFile("mcp-media/audio/43.wav");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(24), 22050);
  assert.equal(wav.readUInt32LE(40), 3);
  assert.deepEqual([...wav.subarray(44)], [0, 128, 255, 0]);
  const svg = await readFile("mcp-media/shapes/1.svg", "utf8");
  assert.match(svg, /fill="#1464b4"/);
  assert.match(svg, /Q3200 -300 6000 600/);
} finally {
  await client.close();
}
