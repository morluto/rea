import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("names the raw-binary load when no route recognizes a file's header", async () => {
  const root = await createTestTempDirectory("rea-open-unrecognized-");
  const path = join(root, "image.bin");
  await writeFile(path, "plain text, not an executable\n");
  const { call } = await connectLocalToolsMcp();

  for (const name of ["open_binary", "inspect_artifact"]) {
    const refused = parseMcpToolError(await call(name, { path }));
    expect(refused.error, name).toMatchObject({
      details: { path, constraint: "file_format_rejected" },
      remediation: {
        action:
          'Select a supported, well-formed target. To analyze a headerless firmware or memory image, open it with format "raw-binary", architecture and entry_point.',
      },
    });
  }

  const raw = await call("open_binary", {
    path,
    format: "raw-binary",
    architecture: "arm",
    entry_point: "0x0",
  });
  expect(raw.isError, JSON.stringify(raw.content)).not.toBe(true);
});
