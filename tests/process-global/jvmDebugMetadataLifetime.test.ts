import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "@zip.js/zip.js";
import { rename, writeFile } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { JvmDebugMetadataService } from "../../src/application/java/JvmDebugMetadataService.js";
import { primaryAnalysisError } from "../../src/domain/analysisErrorBase.js";
import { OwnedFileHandle } from "../../src/filesystem/OwnedFileHandle.js";
import { sha256Hex } from "../../src/kernel/sha256Hex.js";
import { ZipArtifactReader } from "../../src/resources/index.js";
import * as stableRoot from "../../src/resources/StableRootArtifact.js";
import { jvmDebugClass } from "../fixtures/jvmDebugClass.js";
import { createDeferred } from "../fixtures/binarySession.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { awaitAcknowledgement } from "../fixtures/lifecycleAcknowledgement.js";
import { phaseGate } from "../support/lifecycleHarness.js";

const fixture = async (environment: NodeJS.ProcessEnv = {}) => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add(
    "META-INF/MANIFEST.MF",
    new TextReader("Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n"),
  );
  await writer.add("Example.class", new Uint8ArrayReader(jvmDebugClass()));
  const storedPath = "META-INF/versions/11/Example.class";
  const classBytes = jvmDebugClass({ majorVersion: 55 });
  await writer.add(storedPath, new Uint8ArrayReader(classBytes));
  const bytes = Buffer.from(await writer.close());
  const path = await createTestTempFile(
    "rea-jvm-debug-lifetime-",
    "example.jar",
    bytes,
  );
  const service = new JvmDebugMetadataService(environment);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await service.close();
  });
  return {
    service,
    input: { path, jar_class: { internal_name: "Example", java_release: 17 } },
    identity: {
      kind: "jvm-debug-artifact",
      artifact: { path, sha256: sha256Hex(bytes), bytes: bytes.length },
      selected_entry: {
        stored_path: storedPath,
        release: 11,
        sha256: sha256Hex(classBytes),
        bytes: classBytes.length,
      },
    },
  };
};

it("retains the selected artifact identity on cancellation during final close", async () => {
  const { service, input, identity } = await fixture();
  const controller = new AbortController();
  const started = createDeferred<void>();
  const release = createDeferred<void>();
  const close = OwnedFileHandle.prototype.close;
  vi.spyOn(OwnedFileHandle.prototype, "close").mockImplementationOnce(
    async function (this: OwnedFileHandle) {
      started.resolve(undefined);
      await release.promise;
      await close.call(this);
    },
  );
  const read = service.inspect(input, { signal: controller.signal });
  try {
    await awaitAcknowledgement(
      started.promise,
      read,
      "admitted JAR descriptor close",
    );
    const reason = new Error("cancel during JAR descriptor finalization");
    controller.abort(reason);
    release.resolve(undefined);
    const result = await read;
    if (result.ok) throw new Error("Cancelled JAR read published success");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      partialObservation: identity,
      cause: reason,
    });
  } finally {
    release.resolve(undefined);
    await read;
  }
});

it("retains both failed JAR owners and retries them before the next read", async () => {
  const { service, input, identity } = await fixture();
  const archiveClose = vi
    .spyOn(ZipArtifactReader.prototype, "close")
    .mockRejectedValueOnce(new Error("reader close failed"));
  const fileClose = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockRejectedValueOnce(new Error("descriptor close failed"));
  const result = await service.inspect(input);
  if (result.ok) throw new Error("JAR cleanup failure published success");
  expect(result.error).toMatchObject({
    cleanupIncomplete: true,
    partialObservation: identity,
  });
  expect(result.error.cleanupResources).toEqual([
    expect.stringContaining("JAR reader"),
    expect.stringContaining("JAR descriptor"),
  ]);
  const next = await service.inspect(input);
  if (!next.ok) throw next.error;
  expect(next.value.normalized_result).toMatchObject({
    artifact: identity.artifact,
    selected_entry: identity.selected_entry,
  });
  expect(archiveClose).toHaveBeenCalledTimes(3);
  expect(fileClose).toHaveBeenCalledTimes(3);
});

it("cancels a JVM inspection waiting for a retained JAR reader to close", async () => {
  const { service, input, identity } = await fixture();
  const retry = phaseGate();
  const close = ZipArtifactReader.prototype.close;
  const archiveClose = vi
    .spyOn(ZipArtifactReader.prototype, "close")
    .mockRejectedValueOnce(new Error("reader close failed"))
    .mockImplementationOnce(async function (this: ZipArtifactReader) {
      await retry.hold();
      await close.call(this);
    });
  const open = vi.spyOn(stableRoot, "openRootArtifact");

  const first = await service.inspect(input);
  if (first.ok) throw new Error("JAR cleanup failure published success");
  expect(first.error.cleanupResources).toEqual([
    expect.stringContaining("JAR reader"),
  ]);
  const controller = new AbortController();
  const waiting = service.inspect(input, { signal: controller.signal });
  try {
    await retry.reached(waiting, "retained JAR reader close retry");
    const reason = new Error("cancel while waiting for earlier JAR cleanup");
    controller.abort(reason);
    const outcome = await Promise.race([
      waiting,
      nextTurn("waiting for earlier JAR cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    if (outcome.ok)
      throw new Error("Cancelled JAR inspection published success");
    expect(outcome.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
    });
    expect(outcome.error.partialObservation).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(1);
    expect(archiveClose.mock.contexts[1]).toBe(archiveClose.mock.contexts[0]);
    expect(first.error.cleanupIncomplete).toBe(true);
  } finally {
    retry.release();
    await waiting;
  }

  const next = await service.inspect(input);
  if (!next.ok) throw next.error;
  expect(next.value.normalized_result).toMatchObject({
    artifact: identity.artifact,
    selected_entry: identity.selected_entry,
  });
  expect(open).toHaveBeenCalledTimes(2);
  expect(archiveClose).toHaveBeenCalledTimes(3);
  expect(first.error.cleanupIncomplete).toBe(false);
});

it("keeps the member limit primary while a failed JAR close remains owned", async () => {
  const environment = { REA_ARTIFACT_MEMBER_COUNT: "1" };
  const { service, input, identity } = await fixture(environment);
  const archiveClose = vi
    .spyOn(ZipArtifactReader.prototype, "close")
    .mockRejectedValueOnce(new Error("reader close failed"));
  const result = await service.inspect(input);
  if (result.ok) throw new Error("The restricted JAR directory was admitted");
  expect(primaryAnalysisError(result.error)).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    limit: { setting: "artifact.member_count", effective_value: 1 },
  });
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toEqual([
    expect.stringContaining("JAR reader"),
  ]);
  expect(archiveClose).toHaveBeenCalledTimes(1);

  environment.REA_ARTIFACT_MEMBER_COUNT = "3";
  const next = await service.inspect(input);
  if (!next.ok) throw next.error;
  expect(next.value.normalized_result).toMatchObject({
    selected_entry: identity.selected_entry,
  });
  expect(archiveClose).toHaveBeenCalledTimes(3);
  expect(result.error.cleanupIncomplete).toBe(false);
});

it("keeps missing-member diagnostics when releasing the JAR reader also fails", async () => {
  const { service, input } = await fixture();
  vi.spyOn(ZipArtifactReader.prototype, "close").mockRejectedValueOnce(
    new Error("reader close failed"),
  );
  const result = await service.inspect({
    ...input,
    jar_class: { internal_name: "Missing", java_release: 17 },
  });
  if (result.ok) throw new Error("A missing JAR class published success");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.partialObservation).toBeUndefined();
  expect(primaryAnalysisError(result.error)).toMatchObject({
    detail: expect.stringContaining("Missing.class"),
  });
  const next = await service.inspect(input);
  expect(next.ok).toBe(true);
});

it.skipIf(process.platform === "win32")(
  "keeps identity failure primary when the hashed JAR is replaced before cleanup",
  async () => {
    const { service, input } = await fixture();
    const hash = stableRoot.hashStableRootArtifactHandle;
    vi.spyOn(stableRoot, "hashStableRootArtifactHandle").mockImplementationOnce(
      async (...args) => {
        const completed = await hash(...args);
        await rename(input.path, input.path + ".moved");
        await writeFile(input.path, "replacement");
        return completed;
      },
    );
    vi.spyOn(ZipArtifactReader.prototype, "close").mockRejectedValueOnce(
      new Error("reader close failed"),
    );
    const result = await service.inspect(input);
    if (result.ok) throw new Error("A replaced JAR published success");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.partialObservation).toBeUndefined();
    expect(primaryAnalysisError(result.error)).toMatchObject({
      integrityCheck: "container-identity",
    });
  },
);
