import { createHash } from "node:crypto";
import { lstat, truncate } from "node:fs/promises";
import { expect, it, vi } from "vitest";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import * as resources from "../../resources/index.js";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import * as artifactHash from "../ArtifactHash.js";
import { classifyAndHashRootForInventory } from "./classify.js";

it.each([
  {
    label: "first classification read returns partial bytes then EOF",
    partialBytes: 4,
    invalidByteCount: undefined,
    expectedCalls: 2,
    expectedReason: "integrity",
    expectedIntegrityCheck: "read-coverage",
    expectedMessage: "Root artifact read ended before the admitted file size",
  },
  {
    label: "first classification read returns immediate EOF",
    partialBytes: 0,
    invalidByteCount: undefined,
    expectedCalls: 1,
    expectedReason: "integrity",
    expectedIntegrityCheck: "read-coverage",
    expectedMessage: "Root artifact read ended before the admitted file size",
  },
  {
    label: "classification read returns more bytes than requested",
    partialBytes: undefined,
    invalidByteCount: 64 * 1024 + 1,
    expectedCalls: 1,
    expectedReason: "io",
    expectedIntegrityCheck: undefined,
    expectedMessage: "Root artifact descriptor returned an invalid byte count",
  },
  {
    label: "classification read returns a negative byte count",
    partialBytes: undefined,
    invalidByteCount: -1,
    expectedCalls: 1,
    expectedReason: "io",
    expectedIntegrityCheck: undefined,
    expectedMessage: "Root artifact descriptor returned an invalid byte count",
  },
] as const)(
  "rejects at classification boundary when $label within the admitted file size",
  async ({
    partialBytes,
    invalidByteCount,
    expectedCalls,
    expectedReason,
    expectedIntegrityCheck,
    expectedMessage,
  }) => {
    const content = Buffer.alloc(1024, 0x41);
    const expectedRootSha256 = createHash("sha256")
      .update(content)
      .digest("hex");
    const path = await createTestTempFile(
      "rea-root-classify-short-read-",
      "sample.bin",
      content,
    );
    const realOpen = resources.openRootArtifact;
    let calls = 0;
    let hashCompleted = false;
    const realDigest = artifactHash.classifyStableRootArtifactHandle;
    const digestSpy = vi
      .spyOn(artifactHash, "classifyStableRootArtifactHandle")
      .mockImplementation(async (...args) => {
        const result = await realDigest(...args);
        hashCompleted = true;
        return result;
      });
    const openSpy = vi
      .spyOn(resources, "openRootArtifact")
      .mockImplementation(async (targetPath, scope, signal) => {
        const opened = await realOpen(targetPath, scope, signal);
        const originalRead = opened.handle.read.bind(opened.handle);
        vi.spyOn(opened.handle, "read").mockImplementation((async (
          buffer: NodeJS.ArrayBufferView,
          offset: number,
          length: number,
          position: number | null,
        ) => {
          if (!hashCompleted)
            return originalRead(buffer, offset, length, position);
          calls += 1;
          if (invalidByteCount !== undefined && calls === 1)
            return { bytesRead: invalidByteCount, buffer };
          if (partialBytes !== undefined) {
            if (calls === 1 && partialBytes > 0)
              return originalRead(
                buffer,
                offset,
                Math.min(partialBytes, length),
                position,
              );
            return { bytesRead: 0, buffer };
          }
          return originalRead(buffer, offset, length, position);
        }) as typeof opened.handle.read);
        return opened;
      });
    const resourceScope = new ArtifactResourceScope();
    let failure: unknown;
    try {
      failure = await classifyAndHashRootForInventory(
        path,
        false,
        await lstat(path),
        { resourceScope, expectedRootSha256 },
      ).then(
        () => undefined,
        (cause: unknown) => cause,
      );
    } finally {
      openSpy.mockRestore();
      digestSpy.mockRestore();
      await resourceScope.close();
    }
    expect(calls).toBe(expectedCalls);
    expect(failure).toMatchObject({
      reason: expectedReason,
      ...(expectedIntegrityCheck === undefined
        ? {}
        : { integrityCheck: expectedIntegrityCheck }),
    });
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(expectedMessage);
  },
);

it("keeps container-identity when the root artifact shrinks during classification", async () => {
  const content = Buffer.alloc(1024, 0x41);
  const expectedRootSha256 = createHash("sha256").update(content).digest("hex");
  const path = await createTestTempFile(
    "rea-root-classify-shrink-",
    "sample.bin",
    content,
  );
  const realOpen = resources.openRootArtifact;
  let hashCompleted = false;
  let shrank = false;
  const realDigest = artifactHash.classifyStableRootArtifactHandle;
  const digestSpy = vi
    .spyOn(artifactHash, "classifyStableRootArtifactHandle")
    .mockImplementation(async (...args) => {
      const result = await realDigest(...args);
      hashCompleted = true;
      return result;
    });
  const openSpy = vi
    .spyOn(resources, "openRootArtifact")
    .mockImplementation(async (targetPath, scope, signal) => {
      const opened = await realOpen(targetPath, scope, signal);
      const originalRead = opened.handle.read.bind(opened.handle);
      vi.spyOn(opened.handle, "read").mockImplementation((async (
        buffer: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: number | null,
      ) => {
        if (!hashCompleted)
          return originalRead(buffer, offset, length, position);
        if (!shrank) {
          shrank = true;
          await truncate(targetPath, 4);
        }
        return originalRead(buffer, offset, length, position);
      }) as typeof opened.handle.read);
      return opened;
    });
  const resourceScope = new ArtifactResourceScope();
  let failure: unknown;
  try {
    failure = await classifyAndHashRootForInventory(
      path,
      false,
      await lstat(path),
      { resourceScope, expectedRootSha256 },
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
  } finally {
    openSpy.mockRestore();
    digestSpy.mockRestore();
    await resourceScope.close();
  }
  expect(failure).toMatchObject({
    reason: "integrity",
    integrityCheck: "container-identity",
  });
});
