import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

/** An archive whose inventory alone is far larger than a refusal needs. */
const ENTRIES = Array.from(
  { length: 2000 },
  (_, index) => `res/raw/item${String(index)}.txt`,
);

it("refuses an unusable output_root before scanning, without inlining an inventory", async () => {
  const root = await createTestTempDirectory("rea-extraction-destination-");
  const path = join(root, "app.zip");
  await writeOrderedZip(path, ENTRIES);
  const existing = join(root, "existing");
  await mkdir(existing);
  await writeFile(join(existing, "caller.txt"), "caller bytes");
  const { call } = await connectLocalToolsMcp(
    {},
    onTestFinished,
    {},
    undefined,
    "budgeted",
  );
  const opened = await call("open_binary", { path });
  expect(opened.isError, JSON.stringify(opened)).not.toBe(true);

  const refused = await call("extract_artifact", { output_root: existing });
  const { error } = parseMcpToolError(refused);
  // The caller's output_root is refused, not the archive. The path satisfies
  // the input schema, so the recovery is the named fix, not the schema.
  expect(error).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    message: "Output root already exists",
    details: {
      operation: "extract_artifact",
      issues: [
        {
          path: ["output_root"],
          reason: "invalid_value",
          message: "Output root already exists",
        },
      ],
    },
  });
  expect(error).not.toHaveProperty("recovery");
  expect(error.remediation.action).toContain(
    "Choose a different destination path",
  );
  // The destination is refused before the archive is read, so the refusal
  // carries no inventory of it.
  expect(error.details).not.toHaveProperty("partial_observation");
  const text = (refused.content as { type: string; text: string }[])[0]!.text;
  expect(Buffer.byteLength(text)).toBeLessThan(8 * 1024);
  expect(await readdir(existing)).toEqual(["caller.txt"]);
});
