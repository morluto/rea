import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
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
  "preserves GNU property order refusals through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-gnu-property-order-");
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const [label, secondType, wide] of [
      ["sorted", 0xc0008002, false],
      ["descending", 0xc0000001, false],
      ["duplicate", 0xc0000002, false],
      ["window-sorted", 0xc0000002, true],
      ["window-duplicate", 1, true],
    ] as const) {
      const descriptor = Buffer.alloc(65552);
      descriptor.writeUInt32LE(1, 0);
      descriptor.writeUInt32LE(65528, 4);
      descriptor.writeUInt32LE(4, 65540);
      descriptor.writeUInt32LE(3, 65544);
      const note = wide
        ? elfNote("GNU", 5, descriptor, true, 8)
        : gnuPropertyNote();
      note.writeUInt32LE(secondType, wide ? 16 + 65536 : note.length - 16);
      const bytes = elfNoteFixture({
        notes: note,
        ownership: "program",
        alignment: 8,
      });
      const path = join(root, `${label}.elf`);
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-binary-hardening", path, "--json"],
      });
      const response = await call("inspect_binary_hardening", { path });
      if (label === "sorted" || label === "window-sorted") {
        expect(result.exitCode, result.stderr).toBe(0);
        expect(response.isError).not.toBe(true);
        const contract = toolContract("inspect_binary_hardening");
        const cliReport = contract.outputSchema.parse(
          result.json,
        ).normalized_result;
        const mcpReport = contract.outputSchema.parse(
          response.structuredContent,
        ).normalized_result;
        expect(mcpReport).toEqual(cliReport);
        expect(cliReport.format).toBe("elf");
      } else {
        expect(result.exitCode, result.stderr).toBe(1);
        expect(result.json).toMatchObject({
          code: "unsupported_target",
          category: "unsupported_target",
          details: {
            failure_kind: "malformed",
            format: "elf",
            partial_observation: {
              kind: "file-snapshot-hash",
              path,
              bytes: bytes.length,
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
          },
        });
        expectAdapterErrorParity(
          parseMcpToolError(response).error,
          result.json,
          "inspect_binary_hardening",
        );
      }
      expect((await readFile(path)).equals(bytes)).toBe(true);
    }
  },
);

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
