import { createHash } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import type { AnalysisOperation } from "../../../src/ports/AnalysisProvider.js";
import { RetainedRegularFileCleanupFailure } from "../../../src/process/RegularFileRead.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { ok, err } from "../../../src/domain/result.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import {
  createCacheProvider,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import { elfNoteFixture } from "../../../src/native/elf/ElfNotes.fixture.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { observed } from "../../fixtures/analysisExecution.js";
import { releaseOwnedCleanup } from "../../support/cleanupRelease.js";
import { interceptFileCloses } from "../../support/interceptFileCloses.js";

it.each(
  [true, false].flatMap((supported) =>
    [true, false].map((cancel) => ({ supported, cancel })),
  ),
)(
  "retains target admission and one descriptor through failed close (supported=$supported, cancelled=$cancel)",
  async ({ supported, cancel }) => {
    const directory = await createTestTempDirectory("rea-target-close-");
    const path = join(directory, supported ? "target.hop" : "target.bin");
    const bytes = Buffer.from("target source bytes");
    await writeFile(path, bytes);
    const resources = new ArtifactResourceScope();
    const controller = new AbortController();
    const reason = { caller: "cancel during target close" };
    let denied = true;
    const owners: OwnedFileHandle[] = [];
    interceptFileCloses(async ({ owner, close }) => {
      owners.push(owner);
      if (cancel) controller.abort(reason);
      if (denied) throw new Error("controlled target close denial");
      await close();
    });
    try {
      const result = await parseBinaryTarget(path, {
        resources,
        signal: controller.signal,
      });
      if (result.ok) throw new Error("Expected retained target cleanup");
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cause).toBeInstanceOf(
        RetainedRegularFileCleanupFailure,
      );
      const failure = result.error.cause as RetainedRegularFileCleanupFailure;
      expect(failure.owner).toBe(owners[0]);
      if (supported) {
        expect(result.error.diagnostics).toMatchObject({
          completed_target: {
            path,
            format: "analysis-database",
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        });
        if (cancel) {
          expect(result.error.cleanupPrimary).toMatchObject({
            _tag: "AnalysisCancelledError",
          });
          expect(result.error.cleanupPrimary?.cause).toBe(reason);
        }
      } else {
        expect(result.error.cleanupPrimary).toMatchObject({
          _tag: "BinaryTargetError",
          constraint: "file_format_rejected",
        });
      }
      const blocked = await parseBinaryTarget(path, { resources });
      if (blocked.ok)
        throw new Error(
          "Expected unresolved cleanup to block another admission",
        );
      expect(owners).toHaveLength(3);
      expect(owners.every((owner) => owner === failure.owner)).toBe(true);
      denied = false;
      await resources.retryCleanup();
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(blocked.error.cleanupIncomplete).toBe(false);
      expect(failure.owner.handle.fd).toBe(-1);
      if (supported && cancel)
        expect(result.error.cleanupPrimary?.diagnostics).toMatchObject({
          completed_target: { path },
        });
      expect((await parseBinaryTarget(path, { resources })).ok).toBe(supported);
    } finally {
      denied = false;
      await resources.close();
    }
  },
);

it.each([1, 2])(
  "keeps the caller's function map when close %i needs a retry",
  async (failing) => {
    const directory = await createTestTempDirectory("rea-target-map-close-");
    const path = join(directory, "program");
    const map = join(directory, "map.txt");
    await writeFile(path, elfNoteFixture({ bits: 64, type: 2 }));
    await writeFile(map, "0x1000-0x1080=merged\n");
    const resources = new ArtifactResourceScope();
    let closes = 0;
    const close = interceptFileCloses(async ({ close }) => {
      closes += 1;
      if (closes === failing) throw new Error("controlled close denial");
      await close();
    });
    try {
      const result = await parseBinaryTarget(path, {
        resources,
        functionBounds: { path: map, only: true },
      });
      if (!result.ok) throw result.error;
      expect(result.value.functionBounds).toMatchObject({
        path: map,
        only: true,
      });
      expect(closes).toBe(3);
    } finally {
      close.mockRestore();
      await resources.close();
    }
  },
);

it.each([true, false])(
  "keeps target completion or refusal when cancellation arrives during confirmed close (supported=%s)",
  async (supported) => {
    const directory = await createTestTempDirectory("rea-target-final-cancel-");
    const path = join(directory, supported ? "target.hop" : "target.bin");
    await writeFile(path, "target source bytes");
    const controller = new AbortController();
    const reason = "caller stopped after reading";
    interceptFileCloses(async ({ close }) => {
      await close();
      controller.abort(reason);
    });
    const result = await parseBinaryTarget(path, {
      signal: controller.signal,
    });
    if (result.ok) throw new Error("Expected refusal or cancellation");
    expect(result.error.cleanupIncomplete).toBe(false);
    if (supported) {
      expect(result.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
        diagnostics: { completed_target: { path } },
      });
    } else {
      expect(result.error).toMatchObject({
        _tag: "BinaryTargetError",
        constraint: "file_format_rejected",
      });
    }
  },
);

it.each([
  { closeMode: "clean", cancelAt: 1 },
  { closeMode: "retry", cancelAt: 1 },
  { closeMode: "retry", cancelAt: 2 },
  { closeMode: "retained", cancelAt: 1 },
  { closeMode: "retained", cancelAt: 2 },
  { closeMode: "retained", cancelAt: null },
])(
  "preserves the Info.plist descriptor outcome (close=$closeMode, cancelAt=$cancelAt)",
  async ({ closeMode, cancelAt }) => {
    const root = await createTestTempDirectory("rea-bundle-plist-close-");
    const bundle = join(root, "Fixture.app");
    const contents = join(bundle, "Contents");
    const plist = join(contents, "Info.plist");
    const programs = join(contents, "MacOS");
    await mkdir(programs, { recursive: true });
    await writeFile(
      plist,
      "<plist><dict><key>CFBundleExecutable</key><string>target.hop</string></dict></plist>",
    );
    await writeFile(join(programs, "target.hop"), "database bytes");

    const resources = new ArtifactResourceScope();
    const controller = new AbortController();
    const reason = { caller: "cancel during bundle metadata close" };
    const owners: OwnedFileHandle[] = [];
    let exerciseClose = true;
    interceptFileCloses(async ({ owner, close }) => {
      if (exerciseClose) {
        owners.push(owner);
        if (owners.length === cancelAt) controller.abort(reason);
        if (
          closeMode === "retained" ||
          (closeMode === "retry" && owners.length === 1)
        )
          throw new Error("controlled Info.plist close denial");
      }
      await close();
    });
    try {
      const result = await parseBinaryTarget(bundle, {
        resources,
        signal: controller.signal,
      });
      if (result.ok)
        throw new Error("Expected bundle metadata finalization failure");
      const retainedClose = closeMode === "retained";
      expect(result.error.cleanupIncomplete).toBe(retainedClose);
      const selectedPlist = await realpath(plist);
      expect(resources.cleanupResources).toEqual(
        retainedClose ? [selectedPlist] : [],
      );
      expect(owners).toHaveLength(closeMode === "clean" ? 1 : 2);
      expect(owners.every((owner) => owner === owners[0])).toBe(true);
      if (cancelAt !== null) {
        const primary = result.error.cleanupPrimary ?? result.error;
        expect(primary._tag).toBe("AnalysisCancelledError");
        expect(primary.cause).toBe(reason);
      }
      if (retainedClose) {
        expect(result.error.cleanup?.resources).toEqual([selectedPlist]);
        expect(owners[0]?.handle.fd).toBeGreaterThanOrEqual(0);
      }
      exerciseClose = false;
      await resources.retryCleanup();
      expect(owners[0]?.handle.fd).toBe(-1);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect((await parseBinaryTarget(bundle, { resources })).ok).toBe(true);
    } finally {
      exerciseClose = false;
      await resources.close();
      await Promise.all(owners.map((owner) => owner.close()));
    }
  },
);

it("retries target and provider owners independently through the same MCP connection", async () => {
  const directory = await createTestTempDirectory("rea-target-mcp-close-");
  const first = join(directory, "first.hop");
  const second = join(directory, "second.hop");
  await writeFile(first, "first database bytes");
  await writeFile(second, "second database bytes");
  const provider = createCacheProvider([]);
  const providerFailure = new ProviderCleanupError(
    "fixture",
    ["provider-owned-resource"],
    { reason: "controlled provider close denial" },
  );
  let providerAllowed = false;
  const execute = vi.fn(async (operation: AnalysisOperation) => {
    if (operation === "health") return observed(null);
    if (operation === "address_name") return observed("fixture-name");
    throw new Error("Unexpected fixture operation");
  });
  provider.createClient = vi.fn(() => ({
    execute,
    close: async () => {
      if (!providerAllowed) return err(providerFailure);
      releaseOwnedCleanup(providerFailure);
      return ok(null);
    },
  }));
  const session = createTestBinarySession(provider);
  const opened = await session.open(first);
  if (!opened.ok) throw opened.error;
  const harness = await createApplicationMcpHarness({ session });
  const closeErrors: AnalysisError[] = [];
  const sessionClose = session.close.bind(session);
  vi.spyOn(session, "close").mockImplementation(async (...args) => {
    const result = await sessionClose(...args);
    if (!result.ok) closeErrors.push(result.error);
    return result;
  });
  let fileAllowed = false;
  const owners: OwnedFileHandle[] = [];
  const close = interceptFileCloses(async ({ owner, close }) => {
    owners.push(owner);
    if (!fileAllowed) throw new Error("controlled target close denial");
    await close();
  });
  try {
    const acquired = await harness.client.callTool({
      name: "address_name",
      arguments: { address: "0x1000", document: "fixture" },
    });
    expect(acquired.isError).not.toBe(true);
    expect(provider.createClient).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toBe("address_name");
    const refused = await harness.client.callTool({
      name: "open_binary",
      arguments: { path: second },
    });
    expect(parseMcpToolError(refused).error).toMatchObject({
      code: "cleanup_incomplete",
      details: { diagnostics: { completed_target: { path: second } } },
    });
    expect(provider.createClient).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toBe("address_name");
    expect(await session.status()).toMatchObject({ cleanup_pending: true });
    await harness.client.ping();
    const firstClose = await harness.client.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(parseMcpToolError(firstClose).error.code).toBe("cleanup_incomplete");
    const aggregate = closeErrors[0];
    if (aggregate === undefined)
      throw new Error("Expected mixed cleanup aggregate");
    expect(aggregate.cleanupResources).toEqual(
      expect.arrayContaining([second, "provider-owned-resource"]),
    );
    fileAllowed = true;
    const secondClose = await harness.client.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(parseMcpToolError(secondClose).error.code).toBe(
      "cleanup_incomplete",
    );
    expect(aggregate.cleanupIncomplete).toBe(true);
    expect(aggregate.cleanupResources).toEqual(["provider-owned-resource"]);
    const completedFileCalls = owners.length;
    providerAllowed = true;
    const released = await harness.client.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(released.isError).not.toBe(true);
    expect(owners).toHaveLength(completedFileCalls);
    expect(owners.every((owner) => owner === owners[0])).toBe(true);
    expect(owners[0]?.handle.fd).toBe(-1);
    expect(aggregate.cleanupIncomplete).toBe(false);
    expect(await session.status()).toMatchObject({ cleanup_pending: false });
  } finally {
    fileAllowed = true;
    providerAllowed = true;
    close.mockRestore();
    await harness.close();
    vi.restoreAllMocks();
  }
});

it("cancels target resolution while an earlier file cleanup retries", async () => {
  const directory = await createTestTempDirectory("rea-target-cleanup-wait-");
  const path = join(directory, "target.hop");
  await writeFile(path, "target source bytes");
  const resources = new ArtifactResourceScope();
  let resolveCleanup!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    resolveCleanup = resolve;
  });
  resources.retain({
    kind: "lease",
    resource: path,
    lease: { release: () => cleanup },
  });
  const waiting = new AbortController();
  const reason = new Error("Cancelled during retained cleanup");
  const resolving = parseBinaryTarget(path, {
    resources,
    signal: waiting.signal,
  });
  await nextTurn();
  waiting.abort(reason);
  try {
    const outcome = await Promise.race([
      resolving,
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    if (outcome.ok)
      throw new Error("Expected cancellation during retained cleanup");
    expect(outcome.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
    });
  } finally {
    resolveCleanup();
    await resolving;
    await resources.close();
  }
});
