import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, onTestFinished, vi } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import { PrivacyManifestProvider } from "../../src/native/apple/PrivacyManifestProvider.js";
import { ZipArtifactReader } from "../../src/resources/ZipArtifactReader.js";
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
import {
  phaseArrival,
  phaseGate,
  settledCause,
} from "../support/lifecycleHarness.js";
import { callStructured, mcpTest } from "../support/mcp/mcpFixture.js";
import {
  observeToolCall,
  observeTrackedToolCall,
} from "../support/mcpToolCallObserver.js";

const localMcp = lazyLocalToolsMcp();

mcpTest(
  "cancels privacy manifest inspection while the retained ZIP reader is closing",
  async ({ mcp }) => {
    const app = "Payload/Fixture.app";
    const domain = "fixture.example.test";
    const bytes = await zipWith([
      { name: `${app}/Info.plist`, data: INFO_PLIST },
      {
        name: `${app}/PrivacyInfo.xcprivacy`,
        data: plist(
          `<key>NSPrivacyTracking</key><true/><key>NSPrivacyTrackingDomains</key><array><string>${domain}</string></array>`,
        ),
      },
    ]);
    const path = join(
      await createTestTempDirectory("rea-privacy-cleanup-cancel-"),
      "Fixture.ipa",
    );
    await writeFile(path, bytes);

    const session = closedAfterTest(
      createTestBinarySession(() => {
        throw new Error(
          "Privacy manifest inspection must not start a deep provider",
        );
      }),
    );
    const server = createServer({ kind: "session", session });
    const client = await mcp.connect(server);
    const retry = phaseGate<ZipArtifactReader>();
    const inspect = vi.spyOn(PrivacyManifestProvider.prototype, "inspect");
    const scan = vi.spyOn(ZipArtifactReader.prototype, "entries");
    const originalClose = ZipArtifactReader.prototype.close;
    let retained: ZipArtifactReader | undefined;
    const close = vi
      .spyOn(ZipArtifactReader.prototype, "close")
      .mockImplementation(async function (this: ZipArtifactReader) {
        if (retained === undefined) {
          retained = this;
          throw new Error("ZIP close failed on the first attempt");
        }
        if (this === retained) await retry.hold(this);
        await originalClose.call(this);
      });
    onTestFinished(() => {
      retry.release();
      close.mockRestore();
      scan.mockRestore();
      inspect.mockRestore();
    });

    const request = { name: "inspect_privacy_manifests", arguments: { path } };
    const first = await client.callTool(request);
    expect(parseMcpToolError(first).error.code).toBe("cleanup_incomplete");
    const firstProviderCall = inspect.mock.results[0];
    if (firstProviderCall?.type !== "return")
      throw new Error("Expected the first provider call");
    const cleanupFailure = await firstProviderCall.value;
    if (cleanupFailure.ok) throw new Error("Expected a retained ZIP reader");
    expect(cleanupFailure.error.cleanupIncomplete).toBe(true);
    const scans = scan.mock.calls.length;
    expect(scans).toBeGreaterThan(0);
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const firstRecords = recordIds();

    const observed = observeTrackedToolCall(server, request.name);
    const controller = new AbortController();
    const reason = new Error("cancel while waiting for ZIP cleanup");
    try {
      const waiting = settledCause(
        client.callTool(request, { signal: controller.signal }),
      );
      expect(await retry.reached(waiting, reason.message)).toBe(retained);
      const providerCall = inspect.mock.results[1];
      const signal = inspect.mock.calls[1]?.[1]?.signal;
      if (providerCall?.type !== "return" || signal === undefined)
        throw new Error("Expected the waiting provider call");
      controller.abort(reason);
      await observed.cancelled(reason.message);
      expect(await waiting).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      expect(signal.aborted).toBe(true);
      const cancelled = await Promise.race([providerCall.value, nextTurn()]);
      if (cancelled === undefined)
        throw new Error("Cancellation stayed queued behind the ZIP close");
      if (cancelled.ok) throw new Error("Expected cancellation");
      expect(cancelled.error._tag).toBe("AnalysisCancelledError");
      expect(cancelled.error.cause).toBe(signal.reason);
      expect(cancelled.error.partialObservation).toBeUndefined();
      expect(cleanupFailure.error.cleanupIncomplete).toBe(true);
      expect(close).toHaveBeenCalledTimes(2);
      expect(close.mock.contexts[0]).toBe(retained);
      expect(close.mock.contexts[1]).toBe(retained);
      expect(scan).toHaveBeenCalledTimes(scans);
    } finally {
      controller.abort(reason);
      retry.release();
      await observed.restore();
    }
    expect(recordIds()).toEqual(firstRecords);
    expect(observed.replies).toEqual([]);
    await expect(client.ping()).resolves.toEqual({});
    const recovered = toolContract(
      "inspect_privacy_manifests",
    ).outputSchema.parse(
      await callStructured(client, request.name, request.arguments),
    ).normalized_result;
    expect(recovered.manifests).toMatchObject([
      { status: "valid", tracking_domains: [domain] },
    ]);
    expect(cleanupFailure.error.cleanupIncomplete).toBe(false);
    expect(scan.mock.calls.length).toBeGreaterThan(scans);
  },
);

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
