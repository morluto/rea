import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import { createServer } from "../../src/server/createServer.js";
import { ToolResultDelivery } from "../../src/server/ToolResultDelivery.js";
import { zipWith } from "../fixtures/apkSignature/v1SignatureBlock.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";
import { lazyLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import {
  parseCancelledMcpDelivery,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import {
  accessedApi,
  accessedApis,
  importingMacho,
} from "../fixtures/privacyManifest.js";
import { INFO_PLIST, plist } from "../fixtures/provisioningProfile.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { closedAfterTest } from "../support/closedAfterTest.js";
import { phaseArrival, settledCause } from "../support/lifecycleHarness.js";
import { callStructured, mcpTest } from "../support/mcp/mcpFixture.js";
import { observeToolCall } from "../support/mcpToolCallObserver.js";

const localMcp = lazyLocalToolsMcp();

mcpTest(
  "stops validating tracking domains when the MCP caller cancels",
  async ({ mcp }) => {
    const owner = closedAfterTest(
      createTestBinarySession(() => {
        throw new Error(
          "Privacy manifest inspection must not start a deep provider",
        );
      }),
    );
    const client = await mcp.connect(
      createServer({ kind: "session", session: owner }),
    );
    const count = 768;
    const domains = Array.from(
      { length: count },
      (_, i) => `fixture-${i}.example.test`,
    );
    const targets = new Set(domains);
    const app = "Payload/Fixture.app";
    const bytes = await zipWith([
      { name: `${app}/Info.plist`, data: INFO_PLIST },
      { name: `${app}/Fixture`, data: importingMacho([]) },
      {
        name: `${app}/PrivacyInfo.xcprivacy`,
        data: plist(
          `<key>NSPrivacyTracking</key><true/><key>NSPrivacyTrackingDomains</key><array>${domains.map((domain) => `<string>${domain}</string>`).join("")}</array>`,
        ),
      },
    ]);
    const path = join(
      await createTestTempDirectory("rea-privacy-cancel-"),
      "Fixture.ipa",
    );
    await writeFile(path, bytes);

    const recordIds = () =>
      owner.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const before = recordIds();
    const request = { name: "inspect_privacy_manifests", arguments: { path } };
    const controller = new AbortController();
    const reason = new Error("cancel tracking domain validation");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const domainRule = /[/?#]/u.source;
    const { test } = RegExp.prototype;
    let visited = 0;
    const scan = vi
      .spyOn(RegExp.prototype, "test")
      .mockImplementation(function (this: RegExp, value: string) {
        if (
          this.source === domainRule &&
          this.flags === "u" &&
          targets.has(value) &&
          visited++ === 0
        ) {
          setImmediate(() => controller.abort(reason));
          queued.arrive();
        }
        return test.call(this, value);
      });
    const restore = () => {
      scan.mockRestore();
      delivery.mockRestore();
      observed.restore();
    };
    onTestFinished(() => {
      controller.abort();
      restore();
    });

    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, reason.message);
    expect.soft(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(new Promise<never>(() => undefined), request.name);
    const [prepared] = delivery.mock.results;
    restore();
    expect.soft(visited).toBeLessThan(count);
    expect(observed.replies).toHaveLength(0);
    expect(recordIds()).toEqual(before);
    if (prepared?.type !== "return")
      throw new Error("Expected cancellation delivery");
    const error = parseCancelledMcpDelivery(await prepared.value);
    expect(error.details?.partial_observation).toEqual({
      kind: "file-snapshot-hash",
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
    await expect(client.ping()).resolves.toEqual({});

    const result = toolContract("inspect_privacy_manifests").outputSchema.parse(
      await callStructured(client, request.name, request.arguments),
    ).normalized_result;
    expect(result.manifests).toMatchObject([
      { status: "valid", tracking_domains: domains },
    ]);
  },
);

cliTest(
  "matches privacy reports and refusals across CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-privacy-cli-");
    const app = join(root, "Fixture.app");
    await mkdir(app);
    await writeFile(join(app, "Info.plist"), INFO_PLIST);
    await writeFile(
      join(app, "Fixture"),
      importingMacho(["_stat", "_mach_absolute_time"]),
    );
    await writeFile(
      join(app, "PrivacyInfo.xcprivacy"),
      accessedApis(accessedApi("FileTimestamp", ["C617.1"])),
    );
    const { client } = await localMcp();
    const inspect = (path: string) =>
      Promise.all([
        cli.run({ arguments: ["inspect-privacy-manifests", path, "--json"] }),
        client.callTool({
          name: "inspect_privacy_manifests",
          arguments: { path },
        }),
      ]);
    const [command, response] = await inspect(app);
    expect(command.exitCode, command.stderr).toBe(0);
    const contract = toolContract("inspect_privacy_manifests");
    const [fromCli, fromMcp] = [command.json, response.structuredContent].map(
      (value) => contract.outputSchema.parse(value).normalized_result,
    );
    expect(fromCli).toMatchObject({
      artifact: { path: app, format: "directory" },
      summary: { manifests: 1, invalid_manifests: 0, missing_declarations: 1 },
    });
    expect(fromMcp).toEqual(fromCli);

    const text = join(root, "notes.txt");
    await writeFile(text, "not an app");
    const [refused, refusedMcp] = await inspect(text);
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "unsupported_target",
      details: { failure_kind: "unrecognized" },
    });
    expect(parseMcpToolError(refusedMcp).error.code).toBe("unsupported_target");
  },
);
