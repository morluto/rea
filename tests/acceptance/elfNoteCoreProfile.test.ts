import { fileIdentity } from "../fixtures/evidenceSubject.js";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import {
  corePrpsinfoNote,
  elfNoteFixture,
  gnuBuildIdNote,
} from "../../src/native/elf/ElfNotes.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "leaves CORE fields undecoded for a Solaris profile through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-elf-core-profile-");
    const path = join(root, "profile.core");
    const bytes = elfNoteFixture({
      type: 4,
      ownership: "program",
      notes: Buffer.concat([
        corePrpsinfoNote({ pid: 1234, uid: 70000 }),
        gnuBuildIdNote("0123456789abcdef"),
      ]),
    });
    bytes[7] = 6;
    await writeFile(path, bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const output = await cli.run({
      arguments: ["inspect-elf-notes", path, "--json"],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_elf_notes", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const schema = contractNamed(
      BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
      "inspect_elf_notes",
    ).outputSchema;
    for (const raw of [output.json, response.structuredContent]) {
      const evidence = schema.parse(raw);
      expect(fileIdentity(evidence.subject).sha256).toBe(hash);
      const report = evidence.normalized_result;
      expect(report.coverage).toMatchObject({
        status: "complete",
        examined_tables: 1,
        examined_entries: 2,
      });
      expect(report.entries[0]?.descriptor).toMatchObject({
        bytes: 136,
        sha256: createHash("sha256")
          .update(bytes.subarray(140, 276))
          .digest("hex"),
      });
      expect(report.entries[0]?.type_name).toBe("unknown");
      expect(report.entries[0]?.core).toBeNull();
      expect(report.limitations.join(" ")).toContain("OSABI 6");
      expect(report.entries[1]?.gnu?.build_id_hex).toBe("0123456789abcdef");
    }
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);
