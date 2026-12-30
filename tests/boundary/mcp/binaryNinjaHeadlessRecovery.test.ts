import { unlink } from "node:fs/promises";
import { expect } from "vitest";

import {
  processMayExist,
  withVerifierCleanup,
} from "../../../scripts/lib/verifier-cleanup.mjs";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createBinaryNinjaHeadlessFixture } from "../../fixtures/binaryNinjaHeadless.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";
import { observeOutcome } from "../../support/lifecycleHarness.js";
import { waitForTestPidFile } from "../../support/process/pidFile.js";
import { testWaitDeadline, waitFor } from "../../support/testWait.js";

workspaceCliTest(
  "keeps valid missing and ambiguous procedures actionable in CLI and MCP",
  async ({ cli, processes, workspace }) => {
    const fixture = await createBinaryNinjaHeadlessFixture(
      workspace,
      processes,
    );
    await workspace.write("Binary Ninja/shared-name", "");
    const provider = "binary-ninja-headless";
    const cleanups: (() => Promise<void>)[] = [];
    await withVerifierCleanup(async () => {
      const { call } = await connectLocalToolsMcp(
        fixture.environment,
        (cleanup) => cleanups.push(cleanup),
      );
      const opened = await call("open_binary", {
        path: fixture.target,
        provider_id: provider,
      });
      expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
      for (const procedure of ["missing", "shared"]) {
        const direct = await cli.run({
          arguments: [
            "decompile",
            fixture.target,
            procedure,
            "--provider",
            provider,
            "--json",
          ],
          environment: fixture.environment,
          freshProcess: true,
        });
        expect(direct.exitCode, direct.stderr).toBe(1);
        const { error } = parseMcpToolError(
          await call("procedure_pseudo_code", { procedure }),
        );
        for (const refusal of [direct.json, error]) {
          expect(refusal).toMatchObject({ code: "invalid_request" });
          expect(refusal).not.toHaveProperty(
            "recovery.kind",
            "inspect_input_contract",
          );
          if (procedure === "shared") {
            expect(refusal).toMatchObject({
              details: {
                refusal: {
                  kind: "ambiguous_selector",
                  field: ["procedure"],
                  candidates: ["0x1000", "0x2000"],
                },
              },
            });
          } else {
            expect(refusal).toMatchObject({
              message: expect.stringContaining("missing"),
              remediation: { action: expect.stringContaining("inventory") },
            });
          }
        }
      }
      const corrected = await call("procedure_pseudo_code", {
        procedure: "0x1000",
      });
      expect(corrected.isError, JSON.stringify(corrected.content)).not.toBe(
        true,
      );
      expect((await call("close_binary", {})).isError).not.toBe(true);
    }, cleanups);
  },
);

workspaceCliTest(
  "reports headless initialization failure after import and retries without reopening the MCP session",
  async ({ cli, processes, workspace }) => {
    const fixture = await createBinaryNinjaHeadlessFixture(
      workspace,
      processes,
    );
    const refused = await workspace.write(
      "Binary Ninja/refuse-initialization",
      "",
    );
    const result = await cli.run({
      arguments: [
        "function",
        fixture.target,
        "main",
        "--provider",
        "binary-ninja-headless",
        "--json",
      ],
      freshProcess: true,
      environment: fixture.environment,
    });
    expect(result.exitCode, result.stderr).toBe(1);
    const failure = {
      message: expect.stringContaining(
        "RuntimeError: Fixture license unavailable",
      ),
      details: {
        diagnostics: {
          startup_operation: "startup",
          bridge_code: "initialization_failed",
        },
      },
    };
    expect(result.json).toMatchObject(failure);
    const cleanups: (() => Promise<void>)[] = [];
    await withVerifierCleanup(async () => {
      const { call } = await connectLocalToolsMcp(
        fixture.environment,
        (cleanup) => cleanups.push(cleanup),
      );
      const opened = await call("open_binary", {
        path: fixture.target,
        provider_id: "binary-ninja-headless",
      });
      expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
      const first = parseMcpToolError(await call("list_procedures", {}));
      expect(first.error).toMatchObject(failure);
      expect(first.error.message).not.toContain("could not be imported");
      expect(await fixture.events()).toBe(
        "initialization refused\ninitialization refused\n",
      );
      await unlink(refused);
      const retry = await call("list_procedures", {});
      expect(
        parseEvidence(retry.structuredContent).subject.identity,
      ).toMatchObject({
        sha256: fixture.sha256,
      });
      expect((await call("close_binary", {})).isError).not.toBe(true);
      expect(await fixture.events()).toBe(
        "initialization refused\ninitialization refused\nopened\nclosed\n",
      );
    }, cleanups);
  },
);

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
          expect(processMayExist(pid)).toBe(false);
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
