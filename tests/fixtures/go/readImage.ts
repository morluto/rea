import {
  readGoBinaryImageFromHandle,
  type ReadGoBinaryImageOptions,
} from "../../../src/go/GoBinaryImage.js";
import { bufferByteSource } from "../../../src/domain/byteSource.js";

export const readGoFixture = (
  bytes: Buffer,
  options?: ReadGoBinaryImageOptions,
) =>
  readGoBinaryImageFromHandle(
    bufferByteSource(bytes, 4096),
    options,
    async () => {},
  );
