import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { elfNoteFixture } from "../../../src/native/elf/ElfNotes.fixture.js";
import { ZwordProvider } from "../../../src/zword/ZwordProvider.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.skipIf(process.platform === "win32")(
  "opens Zword and enforces document identity over MCP",
  async () => {
    const dir = await createTestTempDirectory("rea-zword-test-");
    const path = join(dir, "sample");
    const command = join(dir, "zword");
    const bytes = elfNoteFixture({ bits: 64, type: 2 });
    const binary_id = createHash("sha256").update(bytes).digest("hex");
    const sweep_id = "b".repeat(64);
    await writeFile(path, bytes);
    const replies = {
      import: { binary_id },
      "sweep-prepare": {
        binary_id,
        sweep_id,
        discovery_status: "complete",
        candidate_count: 1,
      },
      "sweep-page": {
        binary_id,
        sweep_id,
        offset: 0,
        entries: [{ candidate: { name: "main", address: 16 } }],
        next_offset: null,
      },
      decompile: {
        binary_id,
        address: "0x10",
        status: "complete",
        analysis_status: "complete",
        complete_text: true,
        pseudocode: "return 3;",
        decompilation: { status: "complete", artifact_id: sweep_id },
      },
    };
    await writeFile(
      command,
      `#!${process.execPath}
const op=process.argv[2];
console.log(op==="--version"?"zword 0.2.4":JSON.stringify(${JSON.stringify(replies)}[op]));
`,
      { mode: 0o700 },
    );
    const harness = await createApplicationMcpHarness({
      session: createTestBinarySession(new ZwordProvider(command)),
    });
    const call = (name: string, args: Record<string, string> = {}) =>
      harness.client.callTool({ name, arguments: args });
    try {
      expect((await call("open_binary", { path })).isError).not.toBe(true);
      expect(
        (await call("procedure_address", { procedure: "main", document: path }))
          .structuredContent,
      ).toMatchObject({ normalized_result: "0x10", provider: { id: "zword" } });
      expect(
        (
          await call("procedure_address", {
            procedure: "main",
            document: command,
          })
        ).isError,
      ).toBe(true);
      expect(
        (await call("procedure_pseudo_code", { procedure: "0x10" }))
          .structuredContent,
      ).toMatchObject({ normalized_result: "return 3;" });
      expect((await call("close_binary")).isError).not.toBe(true);
    } finally {
      await harness.close();
    }
  },
);
