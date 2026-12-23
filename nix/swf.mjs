import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [, , cli, xz] = process.argv;
const actions = Buffer.of(0x96, 4, 0, 0, 111, 107, 0, 0x26, 0);
const frame = Buffer.of(0x36, 0xca, 0x7c, 0xa8, 0x80, 24, 1, 0);
const body = Buffer.concat([
  frame,
  Buffer.of(actions.length, 3),
  actions,
  Buffer.of(64, 0, 0, 0),
]);
const alone = execFileSync(xz, ["--format=lzma", "--stdout"], { input: body });
const header = Buffer.alloc(12);
header.write("ZWS");
header[3] = 13;
header.writeUInt32LE(body.length + 8, 4);
header.writeUInt32LE(alone.length - 13, 8);
const file = resolve("sample.swf");
writeFileSync(
  file,
  Buffer.concat([header, alone.subarray(0, 5), alone.subarray(13)]),
);

const run = (command, ...args) =>
  JSON.parse(
    execFileSync(cli, [command, file, ...args, "--json"], { encoding: "utf8" }),
  );
const result = run("inspect-artifact", "--detail", "complete");
const inventory =
  result.normalized_result.substeps[0].evidence.normalized_result;
const [movie, script] = inventory.occurrences;
assert.equal(movie.format_metadata.signature, "ZWS");
assert.deepEqual(script.format_metadata.reconstruction, {
  status: "inferred",
  source: 'trace("ok");',
});
const output = resolve("extracted");
run(
  "extract-artifact",
  "--occurrence-id",
  script.occurrence_id,
  "--output-root",
  output,
);
assert.deepEqual(readFileSync(join(output, script.logical_path)), actions);
