import { Reader } from "@zip.js/zip.js";

import type { PrefixedByteSource } from "../domain/byteSource.js";
import {
  ArtifactReaderFailure,
  malformedArtifactFor,
} from "./ArtifactReader.js";

/** Serve zip.js range reads from a stable artifact without retaining its bytes. */
export class RandomAccessZipReader extends Reader<undefined> {
  readonly #source: PrefixedByteSource;
  readonly #path: string;

  constructor(source: PrefixedByteSource, path: string) {
    super(undefined);
    this.#source = source;
    this.#path = path;
    this.size = source.size;
  }

  override async readUint8Array(
    index: number,
    length: number,
  ): Promise<Uint8Array> {
    const readBytes = Math.min(length, this.size - index);
    if (readBytes < 0)
      throw malformedArtifactFor(
        "zip",
        "ZIP archive",
      )(
        `read at ${String(index)} extends beyond the ${String(this.size)}-byte archive`,
      );
    const bytes = await this.#source.readRange(index, readBytes);
    if (bytes.length !== readBytes)
      throw new ArtifactReaderFailure(
        "integrity",
        `ZIP source ended before its admitted extent: ${this.#path}`,
        { integrityCheck: "read-coverage" },
      );
    return bytes;
  }
}
