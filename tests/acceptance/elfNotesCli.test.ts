import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  androidIdentNote,
  compressedElfNoteFixture,
  compressedElfNoteSectionFixture,
  elfExtendedSectionCountFixture,
  elfNote,
  elfNoteFixture,
  elfNoteWithUnreadableSectionNameFixture,
} from "../../src/native/elf/ElfNotes.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, createSharedCliRunner } from "../support/cli/cliFixture.js";

import type { Client } from "@modelcontextprotocol/client";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "inspect_elf_notes";
const runCli = createSharedCliRunner(afterAll);
const inspect = async (client: Client, path: string) => {
  const result = await runCli(["inspect-elf-notes", path, "--json"]);
  expect(result.exitCode, result.stderr).toBe(0);
  const reply = await callStructured(client, operation, { path });
  expectCliMcpEvidenceParity(result.json, reply, path);
  return toolContract(operation).outputSchema.parse(result.json);
};

const refuse = async (client: Client, path: string) => {
  const result = await runCli(["inspect-elf-notes", path, "--json"]);
  expect(result.exitCode).toBe(1);
  const response = await client.callTool({
    name: operation,
    arguments: { path },
  });
  const { error } = parseMcpToolError(response);
  expectAdapterErrorParity(error, result.json, operation);
  return error;
};

fileInspectionTest(
  "advertises ELF notes and matches GNU build IDs in programs and sections",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const root = await createTestTempDirectory("rea-elf-notes-");
    for (const [bits, ownership] of [
      [64, "program"],
      [32, "section"],
    ] as const) {
      const path = join(root, ownership);
      await writeFile(path, elfNoteFixture({ bits, ownership }));
      const { normalized_result } = await inspect(client, path);
      expect(normalized_result.format).toBe(`elf${String(bits)}`);
      expect(
        normalized_result.entries.find(
          (entry) => entry.type_name === "gnu_build_id",
        )?.gnu?.build_id_hex,
      ).toBe("0123456789abcdef0123456789abcdef01234567");
    }
  },
);
fileInspectionTest(
  "reports FDO producer assertions in public ELF note Evidence",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-notes-fdo-cli-");
    const path = join(root, "program");
    const metadata = [{ soname: ["libdemo.so.1"], feature: "examples" }];
    const notes = elfNote(
      "FDO",
      0x407c0c0a,
      Buffer.from(JSON.stringify(metadata) + "\0"),
    );
    await writeFile(
      path,
      elfNoteFixture({
        ownership: "section",
        notes,
        sectionName: ".note.dlopen",
      }),
    );
    const evidence = await inspect(client, path);
    expect(evidence.normalized_result.entries[0]).toMatchObject({
      type_name: "fdo_dlopen_metadata",
      fdo: { metadata, issue: null },
    });
    expect(evidence.limitations).toContain(
      "FDO packaging and dlopen metadata are unverified producer declarations.",
    );
  },
);

fileInspectionTest(
  "resolves section note names from a compressed string table through CLI and MCP",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-notes-compressed-cli-");
    const path = join(root, "compressed-names.elf");
    const bytes = compressedElfNoteFixture(64, true, 2);
    await writeFile(path, bytes);
    const evidence = await inspect(client, path);
    expect(evidence.normalized_result.tables[0]?.name).toBe(
      ".note.gnu.build-id",
    );
    expect(evidence.normalized_result.entries[0]?.gnu?.build_id_hex).toBe(
      "0123456789abcdef0123456789abcdef01234567",
    );
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
  },
);

fileInspectionTest(
  "keeps GNU notes when section names cannot be read",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-notes-name-cli-");
    const path = join(root, "program");
    for (const [fault, reason] of [
      ["outside", /name offset.*string table/iu],
      ["unterminated", /name.*not NUL.terminated/iu],
    ] as const) {
      const bytes = elfNoteWithUnreadableSectionNameFixture(fault);
      await writeFile(path, bytes);
      const evidence = await inspect(client, path);
      expect(evidence.normalized_result.tables[0]?.name).toBeNull();
      expect(evidence.normalized_result.limitations.join(" ")).toMatch(reason);
      expect(evidence.normalized_result.entries[0]?.gnu?.build_id_hex).toBe(
        "0123456789abcdef0123456789abcdef01234567",
      );
      expect(evidence.normalized_result.coverage).toMatchObject({
        status: "complete",
        examined_tables: 1,
        examined_entries: 1,
      });
      expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
    }
  },
);

cliTest(
  "resolves a relative ELF path against the working directory",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-elf-notes-cli-rel-");
    await writeFile(
      join(root, "unsigned"),
      elfNoteFixture({ ownership: "none" }),
    );
    const result = await cli.run({
      arguments: ["inspect-elf-notes", "unsigned", "--json"],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = toolContract("inspect_elf_notes").outputSchema.parse(
      result.json,
    );
    expect(evidence.normalized_result.tables).toEqual([]);
    expect(evidence.subject?.local_path).toBe(join(root, "unsigned"));
  },
);

fileInspectionTest(
  "rejects compressed notes and aliased storage without mutating either file",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-notes-storage-");
    const aliased = compressedElfNoteSectionFixture(64, true, "both");
    aliased.writeBigUInt64LE(aliased.readBigUInt64LE(64 + 8) + 4n, 64 + 8);
    for (const [name, bytes] of [
      ["debug-notes.o", compressedElfNoteSectionFixture()],
      ["aliased.o", aliased],
    ] as const) {
      const path = join(root, name);
      await writeFile(path, bytes);
      expect(await refuse(client, path)).toMatchObject({
        code: "unsupported_target",
        message: expect.stringMatching(/compressed.*note/iu),
      });
      expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
    }
  },
);
fileInspectionTest(
  "reads notes from valid extended numbering without mutation",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-notes-extended-cli-");
    const path = join(root, "extended-count.elf");
    await writeFile(path, elfExtendedSectionCountFixture());
    const before = await readFile(path);
    const evidence = await inspect(client, path);
    expect(evidence.normalized_result).toMatchObject({
      artifact: {
        path,
        bytes: before.length,
        sha256: createHash("sha256").update(before).digest("hex"),
      },
      tables: [{ kind: "section", name: ".note.gnu.build-id" }],
      entries: [{ gnu: { build_id_hex: "12345678" } }],
      coverage: { status: "complete" },
    });
    expect((await readFile(path)).equals(before)).toBe(true);
  },
);

fileInspectionTest(
  "rejects dangling section-name references and preserves sectionless notes",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-notes-presence-cli-");
    const path = join(root, "program");
    for (const ownership of ["program", "none"] as const) {
      const bytes = elfNoteFixture({ ownership });
      bytes.writeUInt16LE(5, 62);
      await writeFile(path, bytes);
      expect(await refuse(client, path)).toMatchObject({
        code: "unsupported_target",
        category: "unsupported_target",
        details: {
          operation: "inspect_elf_notes",
          path,
          failure_kind: "malformed",
          format: "elf",
        },
      });
      expect((await readFile(path)).equals(bytes)).toBe(true);
      bytes.writeUInt16LE(0, 62);
      await writeFile(path, bytes);
      const evidence = await inspect(client, path);
      if (ownership === "program")
        expect(evidence.normalized_result.entries[0]?.gnu?.build_id_hex).toBe(
          "0123456789abcdef0123456789abcdef01234567",
        );
      expect(evidence.normalized_result.coverage.status).toBe("complete");
      expect(evidence.normalized_result.tables).toHaveLength(
        ownership === "none" ? 0 : 1,
      );
    }
  },
);
fileInspectionTest(
  "decodes Android .note.android.ident and preserves truncated descriptors over CLI and MCP",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-android-mcp-");
    const path = join(root, "libnative.so");
    await writeFile(
      path,
      elfNoteFixture({
        bits: 64,
        machine: 183,
        ownership: "section",
        sectionName: ".note.android.ident",
        notes: Buffer.concat([
          androidIdentNote({
            androidApi: 24,
            ndkVersion: "r27c",
            ndkBuildNumber: "12297006",
          }),
          elfNote("Android", 1, Buffer.from([0x18, 0x00])),
        ]),
      }),
    );
    const evidence = await inspect(client, path);
    expect(evidence.normalized_result.entries[0]?.android).toEqual({
      android_api: 24,
      ndk_version: "r27c",
      ndk_build_number: "12297006",
    });
    expect(evidence.normalized_result.entries[1]).toMatchObject({
      type_name: "android_ident",
      android: null,
      descriptor: { hex: "1800" },
    });
  },
);
