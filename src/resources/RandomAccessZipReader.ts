import { Reader } from "@zip.js/zip.js";

import type { PrefixedByteSource } from "../domain/byteSource.js";
import {
  assertArtifactReadLength,
  malformedArtifactFor,
} from "./ArtifactReader.js";

export class RandomAccessZipReader extends Reader<undefined> {
  readonly #source: PrefixedByteSource;
  readonly #sourceLabel: string;

  constructor(source: PrefixedByteSource, path: string) {
    super(undefined);
    this.#source = source;
    this.#sourceLabel = `ZIP source ${path}`;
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
    assertArtifactReadLength(this.#sourceLabel, index, readBytes, bytes.length);
    return bytes;
  }
}
