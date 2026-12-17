import { access } from "node:fs/promises";
import { expect, it, vi } from "vitest";

import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { ArtifactReaderFailure } from "../resources/index.js";
import { DebTarStorage } from "./debTarStorage.js";

it("reads across retained decoded chunks by position", async () => {
  const storage = new DebTarStorage(12);
  try {
    await storage.append(Buffer.from("doc"));
    await storage.append(Buffer.from("umen"));
    await storage.append(Buffer.from("t"));
    const { stream, read } = storage.view();
    expect((await stream.read(4)).equals(Buffer.from("docu"))).toBe(true);
    expect((await stream.read(4)).equals(Buffer.from("ment"))).toBe(true);
    expect((await stream.read(1)).length).toBe(0);
    stream.close();
    expect((await read(2, 5)).equals(Buffer.from("cumen"))).toBe(true);
    expect((await read(3, 4)).equals(Buffer.from("umen"))).toBe(true);
  } finally {
    await storage.close();
  }
});

it("keeps spilled bytes readable and retries removal of the same storage", async () => {
  const root = await PrivateRuntimeRoot.create({ prefix: "rea-test-deb-tar-" });
  const create = vi.spyOn(PrivateRuntimeRoot, "create").mockResolvedValue(root);
  const storage = new DebTarStorage(4);
  try {
    await storage.append(Buffer.from("docs"));
    expect(create).not.toHaveBeenCalled();
    await storage.append(Buffer.from(" tail"));
    expect(create).toHaveBeenCalledTimes(1);
    const tail = { offset: 28, nonZeroBytes: 2 };
    const { stream, read } = storage.view(tail);
    expect((await stream.read(4)).equals(Buffer.from("docs"))).toBe(true);
    expect(await stream.trailingCarrierNonZero()).toEqual(tail);
    stream.close();
    expect((await read(3, 4)).equals(Buffer.from("s ta"))).toBe(true);
    expect((await read(3, 4)).equals(Buffer.from("s ta"))).toBe(true);

    const closeError = new Error("workspace close failed");
    const close = vi.spyOn(root, "close").mockRejectedValueOnce(closeError);
    await expect(storage.close()).rejects.toBe(closeError);
    expect(storage.cleanupResources).toEqual([root.path]);
    await access(root.path);
    await storage.close();
    expect(close).toHaveBeenCalledTimes(2);
    expect(storage.cleanupResources).toEqual([]);
    await expect(access(root.path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    create.mockRestore();
    await storage.close();
    await root.close();
  }
});

it("retains a workspace acquired after the decoded tar write was cancelled", async () => {
  const root = await PrivateRuntimeRoot.create({ prefix: "rea-test-deb-tar-" });
  const abort = new AbortController();
  const create = vi
    .spyOn(PrivateRuntimeRoot, "create")
    .mockImplementationOnce(async () => {
      abort.abort("stop after workspace acquisition");
      return root;
    });
  const storage = new DebTarStorage(0);
  try {
    const write = storage.append(Buffer.from("docs"), abort.signal);
    await expect(write).rejects.toBeInstanceOf(ArtifactReaderFailure);
    await expect(write).rejects.toMatchObject({ reason: "cancelled" });
    expect(storage.cleanupResources).toEqual([root.path]);
    await storage.close();
    await expect(access(root.path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    create.mockRestore();
    await storage.close();
    await root.close();
  }
});
