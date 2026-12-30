import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import {
  elfNote,
  elfNoteFixture,
  gnuPropertyNote,
} from "../../src/native/elf/ElfNotes.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "locates a cut second GNU property at its absolute file offset",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-gnu-property-cut-");
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const notePrefixBytes = 16;
    const firstPropertyBytes = 16;
    const descriptor = gnuPropertyNote().subarray(notePrefixBytes);
    for (const [available, required] of [
      [3, 8],
      [12, 16],
    ] as const) {
      const bytes = elfNoteFixture({
        notes: elfNote(
          "GNU",
          5,
          descriptor.subarray(0, firstPropertyBytes + available),
          true,
          8,
        ),
        ownership: "program",
        alignment: 8,
      });
      const path = join(root, `cut-${available}.elf`);
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-binary-hardening", path, "--json"],
      });
      expect(result.exitCode, result.stderr).toBe(1);
      expect(result.json).toMatchObject({
        code: "unsupported_target",
        details: {
          failure_kind: "truncated",
          format: "elf",
          field: "gnu_property",
          offset: 64 + 56 + notePrefixBytes + firstPropertyBytes,
          available_bytes: available,
          required_bytes: required,
          partial_observation: {
            kind: "file-snapshot-hash",
            path,
            bytes: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        },
      });
      const response = await call("inspect_binary_hardening", { path });
      expectAdapterErrorParity(
        parseMcpToolError(response).error,
        result.json,
        "inspect_binary_hardening",
      );
      expect((await readFile(path)).equals(bytes)).toBe(true);
    }
  },
);
