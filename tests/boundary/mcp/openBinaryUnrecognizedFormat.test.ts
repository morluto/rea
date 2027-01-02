import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { lazyLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const sharedMcp = lazyLocalToolsMcp();

it("reports an unrecognized file's leading bytes and the tools that accept any file", async () => {
  const root = await createTestTempDirectory("rea-open-unrecognized-");
  const path = join(root, "image.bin");
  const content = "plain text, not an executable\n";
  await writeFile(path, content);
  const leadingBytes = Buffer.from(content.slice(0, 16)).toString("hex");
  const { call } = await sharedMcp();

  for (const name of ["open_binary", "inspect_artifact"]) {
    const refused = parseMcpToolError(await call(name, { path }));
    expect(refused.error, name).toMatchObject({
      details: {
        path,
        constraint: "file_format_rejected",
        file_bytes: content.length,
        leading_bytes: leadingBytes,
      },
    });
    const { action } = refused.error.remediation;
    for (const hint of [
      "details.leading_bytes",
      "tools/list",
      "read_file_bytes",
      "rea read-file-bytes PATH --offset N --length N",
      "inspect_byte_entropy",
      "inspect_file_strings",
      "inspect_raw_inventory",
      "inspect_yara_matches",
      "extract_firmware",
      "Linux and Unblob",
      'format "raw-binary", architecture and entry_point only for headerless machine code',
    ])
      expect(action, name).toContain(hint);
  }

  const entropy = await call("inspect_byte_entropy", { path });
  expect(entropy.isError, JSON.stringify(entropy.content)).not.toBe(true);
  const strings = await call("inspect_file_strings", { path });
  expect(strings.isError, JSON.stringify(strings.content)).not.toBe(true);
  const inventory = await call("inspect_raw_inventory", { path });
  expect(inventory.isError, JSON.stringify(inventory.content)).not.toBe(true);
  const bytes = await call("read_file_bytes", { path, offset: 0, length: 16 });
  expect(bytes.isError, JSON.stringify(bytes.content)).not.toBe(true);
  expect(bytes.structuredContent).toMatchObject({
    normalized_result: {
      hex: leadingBytes,
      next_offset: 16,
    },
  });

  const raw = await call("open_binary", {
    path,
    format: "raw-binary",
    architecture: "arm",
    entry_point: "0x0",
  });
  expect(raw.isError, JSON.stringify(raw.content)).not.toBe(true);
});

it.each([
  ["ELF64", "7f454c4602010100" + "00".repeat(8)],
  ["Mach-O", "cffaedfe"],
  ["MZ", "4d5a"],
])(
  "keeps the unrecognized-format advice off a truncated %s header",
  async (_format, hex) => {
    const root = await createTestTempDirectory("rea-open-truncated-header-");
    const path = join(root, "cut.bin");
    const bytes = Buffer.from(hex, "hex");
    await writeFile(path, bytes);
    const { call } = await sharedMcp();

    for (const name of ["open_binary", "inspect_artifact"]) {
      const refused = parseMcpToolError(await call(name, { path }));
      expect(refused.error, name).toMatchObject({
        details: {
          constraint: "file_format_rejected",
          file_bytes: bytes.length,
          leading_bytes: hex,
        },
      });
      expect(refused.error.remediation?.action, name).toBe(
        "Review the reported file-format reason and select a supported, well-formed target.",
      );
    }
  },
);
