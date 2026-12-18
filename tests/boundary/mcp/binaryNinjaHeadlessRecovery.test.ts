import { unlink } from "node:fs/promises";
import { expect } from "vitest";

import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createBinaryNinjaHeadlessFixture } from "../../fixtures/binaryNinjaHeadless.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";
import { observeOutcome } from "../../support/lifecycleHarness.js";
import { waitForTestPidFile } from "../../support/process/pidFile.js";
import { testWaitDeadline, waitFor } from "../../support/testWait.js";

workspaceCliTest(
  "retires failed and cancelled headless loads before retrying in the same MCP session",
  async ({ processes, workspace }) => {
    const fixture = await createBinaryNinjaHeadlessFixture(
      workspace,
      processes,
    );
    const cleanups: (() => Promise<void>)[] = [];
    await withVerifierCleanup(async () => {
      const { call } = await connectLocalToolsMcp(
        fixture.environment,
        (cleanup) => cleanups.push(cleanup),
      );
      const refused = await workspace.write("Binary Ninja/refuse-load", "");
      const opened = await call("open_binary", {
        path: fixture.target,
        provider_id: "binary-ninja-headless",
      });
      expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
      const first = await call("list_procedures", {});
      expect(first.isError).toBe(true);
      const failure = parseMcpToolError(first);
      expect(failure.error).toMatchObject({
        details: {
          operation: "list_procedures",
          diagnostics: {
            startup_operation: "open",
            bridge_code: "load_failed",
          },
        },
      });
      expect(failure.error.message).toContain("BINARY_NINJA_INSTALL_DIR");
      expect(await fixture.events()).toBe("refused\n");
      await unlink(refused);

      const hold = await workspace.write("Binary Ninja/hold-load", "");
      const controller = new AbortController();
      const pending = observeOutcome(
        call("list_procedures", {}, { signal: controller.signal }),
      );
      try {
        const pid = await waitForTestPidFile(
          workspace.path("Binary Ninja", "loading.pid"),
          testWaitDeadline(),
        );
        controller.abort();
        expect(await pending).toMatchObject({
          ok: false,
          cause: { message: expect.stringContaining("AbortError") },
        });
        await waitFor(() => {
          expect(() => process.kill(pid, 0)).toThrowError(
            expect.objectContaining({ code: "ESRCH" }),
          );
        });
        expect(await fixture.events()).toBe("refused\nloading\n");
      } finally {
        controller.abort();
        await unlink(hold);
        await pending;
      }

      const recovered = await call("list_procedures", {});
      expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(
        true,
      );
      const evidence = parseEvidence(recovered.structuredContent);
      expect(evidence.subject.identity).toMatchObject({
        sha256: fixture.sha256,
      });
      expect(evidence.normalized_result).toMatchObject([
        { value: "main" },
        { value: "sub_2000" },
      ]);
      const closed = await call("close_binary", {});
      expect(closed.isError).not.toBe(true);
      expect(await fixture.events()).toBe("refused\nloading\nopened\nclosed\n");
    }, cleanups);
  },
);
