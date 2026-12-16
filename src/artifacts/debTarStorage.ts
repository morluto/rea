import { open } from "node:fs/promises";
import { join } from "node:path";

import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import {
  ArtifactReaderFailure,
  assertArtifactReadActive,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  PlainTarStream,
  type TarByteStream,
  type TrailingCarrierBytes,
} from "./tar/TarByteStream.js";

const DECODED_TAR_MEMORY_BYTES = 64 * 1024 * 1024;

class BufferTarStream implements TarByteStream {
  #position = 0;

  constructor(
    private readonly buffer: Uint8Array,
    private readonly gzipTail?: TrailingCarrierBytes,
  ) {}

  get position(): number {
    return this.#position;
  }

  read(length: number): Promise<Buffer> {
    const end = Math.min(this.#position + length, this.buffer.length);
    const chunk = Buffer.from(this.buffer.subarray(this.#position, end));
    this.#position = end;
    return Promise.resolve(chunk);
  }

  skip(length: number): Promise<number> {
    const skipped = Math.min(length, this.buffer.length - this.#position);
    this.#position += skipped;
    return Promise.resolve(skipped);
  }

  trailingCarrierNonZero(): Promise<TrailingCarrierBytes> {
    return Promise.resolve(
      this.gzipTail ?? { offset: this.#position, nonZeroBytes: 0 },
    );
  }

  close(): void {
    this.#position = this.buffer.length;
  }
}

export interface DebTarView {
  readonly stream: TarByteStream;
  read(offset: number, length: number, signal?: AbortSignal): Promise<Buffer>;
}

/** Keep one decoded tar readable for inventory and repeated entry reads. */
export class DebTarStorage {
  readonly #chunks: Uint8Array[] = [];
  #size = 0;
  #root: PrivateRuntimeRoot | undefined;
  #file: OwnedFileHandle | undefined;

  constructor(private readonly memoryBytes = DECODED_TAR_MEMORY_BYTES) {}

  get cleanupResources(): readonly string[] {
    return this.#root === undefined ? [] : [this.#root.path];
  }

  async append(chunk: Uint8Array, signal?: AbortSignal): Promise<void> {
    assertArtifactReadActive(signal);
    if (
      this.#file === undefined &&
      chunk.length <= this.memoryBytes - this.#size
    ) {
      this.#chunks.push(chunk);
    } else {
      try {
        const file = this.#file ?? (await this.#spill(signal));
        await file.handle.writeFile(chunk);
      } catch (cause: unknown) {
        assertArtifactReadActive(signal);
        throw new ArtifactReaderFailure(
          "unavailable",
          `Cannot use temporary storage for the decoded Debian tar: ${errorMessage(cause)}`,
          { cause },
        );
      }
    }
    this.#size += chunk.length;
    assertArtifactReadActive(signal);
  }

  async #spill(signal?: AbortSignal): Promise<OwnedFileHandle> {
    this.#root = await PrivateRuntimeRoot.create({ prefix: "rea-deb-tar-" });
    assertArtifactReadActive(signal);
    const file = new OwnedFileHandle(
      await open(join(this.#root.path, "data.tar"), "wx+", 0o600),
    );
    this.#file = file;
    for (const chunk of this.#chunks) {
      assertArtifactReadActive(signal);
      await file.handle.writeFile(chunk);
    }
    this.#chunks.length = 0;
    return file;
  }

  view(gzipTail?: TrailingCarrierBytes): DebTarView {
    const size = this.#size;
    const file = this.#file;
    if (file !== undefined) {
      return {
        stream: new PlainTarStream(file.handle, size, 0, gzipTail),
        read: (offset, length, signal) =>
          readArtifactFileBytes(
            "deb",
            file.handle,
            offset,
            length,
            size,
            signal,
          ),
      };
    }
    const bytes =
      this.#chunks.length === 1
        ? this.#chunks[0]!
        : Buffer.concat(this.#chunks, size);
    this.#chunks.length = 0;
    return {
      stream: new BufferTarStream(bytes, gzipTail),
      read: (offset, length) =>
        Promise.resolve(Buffer.from(bytes.subarray(offset, offset + length))),
    };
  }

  async close(): Promise<void> {
    this.#chunks.length = 0;
    await this.#file?.close();
    this.#file = undefined;
    await this.#root?.close();
    this.#root = undefined;
  }
}
