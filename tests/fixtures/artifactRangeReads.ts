import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import type { StableArtifactFileSystem } from "../../src/resources/readStableArtifact.js";

export const artifactRangeReads = (shortAt?: number) => {
  const handles: FileHandle[] = [];
  const reads: { offset: number; length: number }[] = [];
  let maxBufferBytes = 0;
  const fileSystem: StableArtifactFileSystem = {
    lstat: (path) => lstat(path, { bigint: true }),
    realpath,
    open: async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      handles.push(handle);
      const originalRead = handle.read.bind(handle);
      let streamed = false;
      handle.read = (async (
        buffer: Buffer,
        bufOffset?: number | null,
        length?: number | null,
        position?: number | bigint | null,
      ) => {
        maxBufferBytes = Math.max(maxBufferBytes, buffer.length);
        const res = await originalRead(
          buffer,
          bufOffset ?? 0,
          length ?? buffer.length,
          position ?? null,
        );
        if (!streamed) {
          streamed = res.bytesRead === 0;
        } else if (typeof position === "number") {
          reads.push({ offset: position, length: length ?? buffer.length });
          if (reads.length - 1 === shortAt) return { bytesRead: 0, buffer };
        }
        return res;
      }) as typeof handle.read;
      return handle;
    },
  };
  return {
    fileSystem,
    reads,
    handles,
    get maxBufferBytes() {
      return maxBufferBytes;
    },
  };
};
