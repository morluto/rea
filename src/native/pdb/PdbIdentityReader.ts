import {
  parsePdbInfo,
  PDB_INFO_HEADER_BYTES,
  PDB_INFO_STREAM,
} from "../../domain/pdb/pdbInfoStream.js";
import type { StableArtifactHandle } from "../../resources/index.js";
import { readContainer, readStream } from "./PdbParser.js";

export const readPdbIdentity = async (handle: StableArtifactHandle) => {
  const { superblock, streams } = await readContainer(handle);
  const stream = streams.stream(PDB_INFO_STREAM);
  return parsePdbInfo(
    stream === undefined || stream.bytes === null
      ? Buffer.alloc(0)
      : await readStream(handle, superblock, stream, {
          offset: 0,
          length: Math.min(PDB_INFO_HEADER_BYTES, stream.bytes),
        }),
  );
};
