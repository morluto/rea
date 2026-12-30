import * as runner from "../../../src/process/OwnedCommand.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { callOk, structured } from "../../support/mcp/toolResult.js";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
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
        entries: [{ candidate: { name: "main", address: "exact-address" } }],
        next_offset: null,
      },
      decompile: {
        binary_id,
        address: "0xffffffff81000123",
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
console.log(op==="--version"?"zword 0.2.4":JSON.stringify(${JSON.stringify(replies)}[op]).replace('"exact-address"',0xffffffff81000123n.toString()));
`,
      { mode: 0o700 },
    );
    const harness = await createApplicationMcpHarness({
      session: createTestBinarySession(new ZwordProvider(command)),
    });
    try {
      await callOk(harness.client, "open_binary", { path });
      expect(
        (
          await callOk(harness.client, "procedure_address", {
            procedure: "main",
            document: path,
          })
        ).structuredContent,
      ).toMatchObject({
        normalized_result: "0xffffffff81000123",
        provider: { id: "zword" },
      });
      const refused = await harness.client.callTool({
        name: "procedure_address",
        arguments: { procedure: "main", document: command },
      });
      expect(structured(refused)).toMatchObject({
        error: { code: "invalid_request", category: "invalid_input" },
      });
      expect(
        (
          await callOk(harness.client, "procedure_pseudo_code", {
            procedure: "0xffffffff81000123",
          })
        ).structuredContent,
      ).toMatchObject({ normalized_result: "return 3;" });
      await callOk(harness.client, "close_binary");
    } finally {
      await harness.close();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "reopens after the version probe process confirms cleanup",
  async () => {
    const dir = await createTestTempDirectory("rea-zword-retry-");
    const path = join(dir, "sample");
    const command = join(dir, "zword");
    await writeFile(path, elfNoteFixture({ bits: 64, type: 2 }));
    await writeFile(
      command,
      `#!${process.execPath}
console.log("zword 0.2.4");
`,
      { mode: 0o700 },
    );
    const harness = await createApplicationMcpHarness({
      session: createTestBinarySession(new ZwordProvider(command)),
    });
    let released = false;
    const run = runner.runOwnedCommand;
    const spy = vi
      .spyOn(runner, "runOwnedCommand")
      .mockImplementationOnce((spawn, limits, options) =>
        run(spawn, limits, {
          ...options,
          launcher: async (launch) => {
            const child = await spawnOwnedProviderProcess(launch);
            return {
              ...child,
              cleanup: async () => {
                const result = await cleanupOwnedProcessGroup(child.ownership);
                return released
                  ? result
                  : { cleaned: false, reason: "unconfirmed probe cleanup" };
              },
            };
          },
        }),
      );
    try {
      const failed = await harness.client.callTool({
        name: "open_binary",
        arguments: { path },
      });
      expect(structured(failed)).toMatchObject({
        error: { code: "cleanup_incomplete" },
      });
      released = true;
      await callOk(harness.client, "close_binary");
      await callOk(harness.client, "open_binary", { path });
      await callOk(harness.client, "close_binary");
    } finally {
      released = true;
      spy.mockRestore();
      await harness.close();
    }
  },
);
