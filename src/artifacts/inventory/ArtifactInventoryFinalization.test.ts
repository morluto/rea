import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { rename, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { afterEach, expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { ArtifactProvider } from "../ArtifactProvider.js";
import { AndroidSuperImageArtifactReader } from "../AndroidSuperImageArtifactReader.js";
import { androidSuperFixture } from "../../../tests/fixtures/androidSuperImage.js";
import {
  ArtifactReaderFailure,
  malformedArtifact,
} from "../../resources/ArtifactReader.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../resources/ArtifactResourceScope.js";
import { withArtifactInventoryMembersInScope } from "./ArtifactInventory.js";
import {
  ZipArtifactReader,
  DirectoryArtifactReader,
} from "../../resources/index.js";
import { OwnedFileHandle } from "../../filesystem/OwnedFileHandle.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  scanCanonicalArtifactInventoryForExtractionInScope,
  scanCanonicalArtifactInventoryInScope,
} from "./scanCanonical.js";

afterEach(() => vi.restoreAllMocks());

it.each(["carrier change", "cancellation"] as const)(
  "retains the record limit when %s prevents Android super revalidation",
  async (interruption) => {
    const root = await createTestTempDirectory(
      "rea-inventory-super-revalidate-",
    );
    const path = join(root, "super.img");
    const bytes = androidSuperFixture("raw");
    await writeFile(path, bytes);
    const controller = new AbortController();
    const metadata = AndroidSuperImageArtifactReader.prototype.formatMetadata;
    vi.spyOn(
      AndroidSuperImageArtifactReader.prototype,
      "formatMetadata",
    ).mockImplementation(function (this: AndroidSuperImageArtifactReader) {
      const observed = metadata.call(this);
      expect(observed?.copies).toMatchObject([{ slot: 0, copy: "primary" }]);
      if (interruption === "carrier change")
        appendFileSync(path, Buffer.from([1]));
      else controller.abort("cancel carrier revalidation");
      return observed;
    });
    const client = new ArtifactProvider({}).createClient({
      kind: "archive",
      format: "android-super-image",
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    try {
      const result = await client.execute(
        "inspect_artifact",
        {
          artifact_limits: { android_super_image: { record_count: 11 } },
        },
        { signal: controller.signal },
      );
      if (result.ok) throw new Error("Expected carrier identity failure");
      const failure = projectAnalysisError(result.error);
      expect(failure).toMatchObject({
        code:
          interruption === "carrier change" ? "artifact_changed" : "cancelled",
        details: {
          secondary_failures: [
            {
              code: "resource_constraint",
              details: {
                reader_limit: { effective_value: 11, required_value: 12 },
              },
            },
          ],
        },
      });
      expect(failure.details).not.toHaveProperty("partial_observation");
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  },
);

it("reports a cancelled ChangeTime settle as inventory cancellation", async () => {
  const root = await createTestTempDirectory("rea-inventory-settle-cancel-");
  await writeFile(join(root, "main.js"), "export const observed = 1;\n");
  const scope = new ArtifactResourceScope();
  const controller = new AbortController();
  const reason = new DOMException("This operation was aborted", "AbortError");
  controller.abort(reason);
  const failure: unknown = await scope
    .run(() =>
      scanCanonicalArtifactInventoryInScope(root, {
        resourceScope: scope,
        signal: controller.signal,
      }),
    )
    .catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ArtifactReaderFailure);
  expect(failure).toMatchObject({
    reason: "cancelled",
    cancellation: { reason },
  });
});

const zipFixture = async () => {
  const directory = await createTestTempDirectory(
    "rea-inventory-finalization-",
  );
  const path = join(directory, "input.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("member.txt", new TextReader("retained member evidence"));
  const bytes = await writer.close();
  await writeFile(path, bytes);
  return { path, sha256: createHash("sha256").update(bytes).digest("hex") };
};

it("does not complete a directory inventory after cancellation at the last entry", async () => {
  const root = await createTestTempDirectory("rea-directory-paused-");
  await writeFile(join(root, "member"), "data");
  const reader = new DirectoryArtifactReader(root);
  const controller = new AbortController();
  try {
    const entries = reader.entries(controller.signal)[Symbol.asyncIterator]();
    expect((await entries.next()).done).toBe(false);
    controller.abort();
    await expect(entries.next()).rejects.toMatchObject({ reason: "cancelled" });
  } finally {
    await reader.close();
  }
});

it.each(["close", "cancel"] as const)(
  "does not complete a ZIP inventory after %s at the last entry",
  async (interruption) => {
    const { path } = await zipFixture();
    const reader = new ZipArtifactReader(path, "zip");
    const controller = new AbortController();
    try {
      const entries = reader.entries(controller.signal)[Symbol.asyncIterator]();
      expect((await entries.next()).done).toBe(false);
      if (interruption === "close") await reader.close();
      else controller.abort();
      await expect(entries.next()).rejects.toMatchObject({
        reason: interruption === "close" ? "unavailable" : "cancelled",
      });
    } finally {
      await reader.close();
    }
  },
);

it.each([
  { transfer: false, readerFails: false, rootFails: false, cancelAt: "reader" },
  { transfer: false, readerFails: false, rootFails: false, cancelAt: "root" },
  { transfer: false, readerFails: true, rootFails: true, cancelAt: "reader" },
  { transfer: false, readerFails: true, rootFails: true, cancelAt: "root" },
  { transfer: true, readerFails: false, rootFails: false, cancelAt: "reader" },
  { transfer: true, readerFails: false, rootFails: true, cancelAt: "reader" },
  { transfer: true, readerFails: true, rootFails: false, cancelAt: "reader" },
])(
  "retains completed inventory and exact cleanup owners: %j",
  async (scenario) => {
    const { path, sha256 } = await zipFixture();
    const scope = new ArtifactResourceScope();
    const controller = new AbortController();
    const reason = { request: "cancel during inventory finalization" };
    let retry = false;
    const readerClose = ZipArtifactReader.prototype.close;
    const reader = vi
      .spyOn(ZipArtifactReader.prototype, "close")
      .mockImplementation(async function (this: ZipArtifactReader) {
        if (scenario.cancelAt === "reader") controller.abort(reason);
        if (scenario.readerFails && !retry)
          throw new Error("reader close denied");
        await readerClose.call(this);
      });
    const rootClose = OwnedFileHandle.prototype.close;
    const root = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (scenario.cancelAt === "root") controller.abort(reason);
        if (scenario.rootFails && !retry) throw new Error("root close denied");
        await rootClose.call(this);
      });
    const options = { resourceScope: scope, signal: controller.signal };
    const failure: unknown = await scope
      .run(async () => {
        if (scenario.transfer)
          await scanCanonicalArtifactInventoryForExtractionInScope(
            path,
            options,
          );
        else await scanCanonicalArtifactInventoryInScope(path, options);
      })
      .catch((cause: unknown) => cause);
    try {
      expect(failure).toBeInstanceOf(ArtifactReaderFailure);
      if (!(failure instanceof ArtifactReaderFailure))
        throw new Error("Expected inventory failure");
      const earlierCleanupFailure =
        scenario.readerFails && scenario.cancelAt === "root";
      expect(failure.reason).toBe(earlierCleanupFailure ? "io" : "cancelled");
      expect(failure.cancellation?.reason).toBe(
        earlierCleanupFailure ? undefined : reason,
      );
      expect(failure.partialObservation).toMatchObject({
        kind: "artifact-inventory",
        inventory: {
          manifest: { root_sha256: sha256, occurrence_count: 2 },
          coverage: { status: "complete" },
        },
      });
      expect(reader).toHaveBeenCalledTimes(1);
      expect(root).toHaveBeenCalledTimes(1);
      expect(failure.cleanupLeases).toHaveLength(
        Number(scenario.readerFails) + Number(scenario.rootFails),
      );
      expect(scope.hasPending).toBe(scenario.readerFails || scenario.rootFails);
      retry = true;
      await scope.retryCleanup();
      expect(scope.hasPending).toBe(false);
      expect(failure.cleanupLeases?.every((lease) => lease.released)).toBe(
        true,
      );
      expect(reader).toHaveBeenCalledTimes(scenario.readerFails ? 2 : 1);
      expect(root).toHaveBeenCalledTimes(scenario.rootFails ? 2 : 1);
    } finally {
      retry = true;
      await scope.close();
    }
  },
);

it("keeps an earlier inventory failure primary when cleanup is cancelled", async () => {
  const { path } = await zipFixture();
  const scope = new ArtifactResourceScope();
  const controller = new AbortController();
  const primary = malformedArtifact("zip", "member enumeration failed");
  const enumeration = vi
    .spyOn(ZipArtifactReader.prototype, "entries")
    .mockImplementation(async function* () {
      throw primary;
    });
  const close = ZipArtifactReader.prototype.close;
  vi.spyOn(ZipArtifactReader.prototype, "close").mockImplementation(
    async function (this: ZipArtifactReader) {
      controller.abort({ request: "later cleanup cancellation" });
      await close.call(this);
    },
  );
  try {
    await expect(
      scope.run(() =>
        scanCanonicalArtifactInventoryInScope(path, {
          resourceScope: scope,
          signal: controller.signal,
        }),
      ),
    ).rejects.toBe(primary);
    expect(enumeration).toHaveBeenCalledTimes(1);
    expect(scope.hasPending).toBe(false);
  } finally {
    await scope.close();
  }
});

it.each(["inventory_artifact", "inspect_artifact"] as const)(
  "reports finalization cancellation and retained inventory through provider %s",
  async (operation) => {
    const { path, sha256 } = await zipFixture();
    const controller = new AbortController();
    const reason = { request: "provider inventory cancellation" };
    const close = ZipArtifactReader.prototype.close;
    vi.spyOn(ZipArtifactReader.prototype, "close").mockImplementation(
      async function (this: ZipArtifactReader) {
        controller.abort(reason);
        await close.call(this);
      },
    );
    const client = new ArtifactProvider({}).createClient({
      kind: "archive",
      format: "zip",
      path,
      sha256,
    });
    try {
      const result = await client.execute(
        operation,
        {},
        { signal: controller.signal },
      );
      if (result.ok) throw new Error("Expected provider cancellation");
      expect(projectAnalysisError(result.error).code).toBe("cancelled");
      expect(result.error.cause).toBe(reason);
      expect(result.error.partialObservation).toMatchObject({
        kind: "artifact-inventory",
        inventory: { manifest: { root_sha256: sha256, occurrence_count: 2 } },
      });
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  },
);

class RetainedRootScope extends ArtifactResourceScope {
  root: OwnedFileHandle | undefined;
  closeCalls = 0;
  failFirstClose = false;
  onClose: (() => void) | undefined;
  readonly closeFailure = new Error("controlled root close failure");

  override async release(owner: ArtifactResourceOwner) {
    if (owner.kind === "file-handle" && this.root === undefined) {
      this.root = owner.handle;
      const close = owner.handle.handle.close.bind(owner.handle.handle);
      vi.spyOn(owner.handle.handle, "close").mockImplementation(async () => {
        this.closeCalls++;
        this.onClose?.();
        if (this.failFirstClose) {
          this.failFirstClose = false;
          throw this.closeFailure;
        }
        await close();
      });
    }
    return super.release(owner);
  }
}

const retainedRootFixture = async () => {
  const directory = await createTestTempDirectory("rea-retained-root-");
  const path = join(directory, "input.bin");
  const bytes = Buffer.from("retained root payload");
  await writeFile(path, bytes);
  return { path, bytes };
};

it.each([false, true])(
  "closes the retained descriptor when the consumer throws: %s",
  async (throws) => {
    const { path, bytes } = await retainedRootFixture();
    const scope = new RetainedRootScope();
    const failed = new Error("controlled consumer failure");
    try {
      const operation = withArtifactInventoryMembersInScope(
        path,
        { resourceScope: scope, retainRootSource: true },
        async (_inventory, members) => {
          expect(members.rootSize).toBe(bytes.length);
          expect(
            (await members.readRootBytes!(bytes.length)).toString("hex"),
          ).toBe(bytes.toString("hex"));
          expect((await members.readRootRange!(2, 5)).toString("hex")).toBe(
            bytes.subarray(2, 7).toString("hex"),
          );
          if (throws) throw failed;
        },
      );
      if (throws) await expect(operation).rejects.toBe(failed);
      else await operation;
      expect(scope.root?.handle.fd).toBe(-1);
      expect(scope.closeCalls).toBe(1);
      expect(scope.hasPending).toBe(false);
    } finally {
      await scope.close();
    }
  },
);

it.each([false, true])(
  "retains and retries the exact descriptor after explicit release: %s",
  async (explicit) => {
    const { path } = await retainedRootFixture();
    const scope = new RetainedRootScope();
    scope.failFirstClose = true;
    try {
      const operation = withArtifactInventoryMembersInScope(
        path,
        { resourceScope: scope, retainRootSource: true },
        async (_inventory, members) => {
          if (!explicit) return;
          const failures = await members.releaseResources();
          expect(failures).toHaveLength(1);
          expect(failures[0]?.owner).toMatchObject({
            kind: "file-handle",
            handle: scope.root,
          });
          expect(failures[0]?.lease.released).toBe(false);
          expect(scope.hasPending).toBe(true);
          await scope.retryCleanup();
          expect(failures[0]?.lease.released).toBe(true);
        },
      );
      if (explicit) await operation;
      else {
        const failure = await operation.catch((cause: unknown) => cause);
        expect(failure).toBeInstanceOf(ArtifactReaderFailure);
        if (!(failure instanceof ArtifactReaderFailure)) throw failure;
        expect(failure.cleanupLeases).toHaveLength(1);
        expect(failure.partialObservation).toMatchObject({
          kind: "artifact-inventory",
        });
        expect(scope.hasPending).toBe(true);
        expect(scope.root?.handle.fd).toBeGreaterThanOrEqual(0);
        await scope.retryCleanup();
        expect(failure.cleanupLeases?.[0]?.released).toBe(true);
      }
      expect(scope.closeCalls).toBe(2);
      expect(scope.root?.handle.fd).toBe(-1);
      expect(scope.hasPending).toBe(false);
    } finally {
      await scope.close();
    }
  },
);

it.each([
  { mutation: "replacement", range: false },
  { mutation: "replacement", range: true },
  { mutation: "truncation", range: false },
  { mutation: "truncation", range: true },
])(
  "rejects retained-root $mutation during range read: $range",
  async ({ mutation, range }) => {
    const { path, bytes } = await retainedRootFixture();
    const scope = new RetainedRootScope();
    try {
      await expect(
        withArtifactInventoryMembersInScope(
          path,
          { resourceScope: scope, retainRootSource: true },
          async (_inventory, members) => {
            if (mutation === "replacement") {
              await writeFile(
                path + ".replacement",
                Buffer.alloc(bytes.length, 0x79),
              );
              await rename(path + ".replacement", path);
            } else await truncate(path, 2);
            await (range
              ? members.readRootRange!(0, bytes.length)
              : members.readRootBytes!(bytes.length));
          },
        ),
      ).rejects.toMatchObject({
        reason: "integrity",
        integrityCheck: "container-identity",
      });
      expect(scope.root?.handle.fd).toBe(-1);
      expect(scope.hasPending).toBe(false);
    } finally {
      await scope.close();
    }
  },
);

it.each(["reading", "finalization"] as const)(
  "preserves cancellation during retained-root %s",
  async (stage) => {
    const { path, bytes } = await retainedRootFixture();
    const scope = new RetainedRootScope();
    const controller = new AbortController();
    const reason = { operation: "retained-root-cancel" };
    if (stage === "finalization")
      scope.onClose = () => controller.abort(reason);
    try {
      await expect(
        withArtifactInventoryMembersInScope(
          path,
          {
            resourceScope: scope,
            retainRootSource: true,
            signal: controller.signal,
          },
          async (_inventory, members) => {
            if (stage === "reading") controller.abort(reason);
            await members.readRootBytes!(bytes.length);
          },
        ),
      ).rejects.toMatchObject({
        reason: "cancelled",
        cancellation: { reason },
      });
      expect(scope.root?.handle.fd).toBe(-1);
      expect(scope.hasPending).toBe(false);
    } finally {
      await scope.close();
    }
  },
);
