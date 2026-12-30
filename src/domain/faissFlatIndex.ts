import {
  BinaryReader,
  safeUnsignedBinaryNumber,
  truncatedBinaryFileRange,
} from "./binaryContainer.js";
import {
  malformedInput,
  unrecognizedInput,
  unsupportedInput,
} from "./parseFailure.js";

const FORMAT = "faiss-flat";
export const FAISS_FLAT_HEADER_BYTES = 45;

export const FAISS_FLAT_KINDS = {
  IxF2: { indexType: "IndexFlatL2", metric: "squared-l2", metricType: 1 },
  IxFI: { indexType: "IndexFlatIP", metric: "inner-product", metricType: 0 },
} as const;

const isFlatTag = (tag: string): tag is keyof typeof FAISS_FLAT_KINDS =>
  Object.hasOwn(FAISS_FLAT_KINDS, tag);

export const hasFaissFlatMagic = (prefix: Buffer): boolean =>
  isFlatTag(prefix.toString("latin1", 0, 4));

const flatKind = (tag: string) => {
  if (isFlatTag(tag)) return { tag, ...FAISS_FLAT_KINDS[tag] };
  switch (tag) {
    case "IxFl":
    case "IwFl":
      throw unsupportedInput(
        FORMAT,
        "Only IndexFlatL2 and IndexFlatIP are supported",
        {
          field: "tag",
          offset: 0,
        },
      );
    default:
      throw unrecognizedInput(FORMAT, "Unrecognized FAISS flat index tag", {
        field: "tag",
        offset: 0,
      });
  }
};

export const parseFaissFlatIndex = (
  prefix: Uint8Array,
  fileSize = prefix.byteLength,
) => {
  if (!Number.isSafeInteger(fileSize) || fileSize < prefix.byteLength)
    throw malformedInput(
      FORMAT,
      "File size must be exact and cover the supplied prefix",
      {
        field: "file_size",
      },
    );
  const reader = BinaryReader.fromView(prefix, true, FORMAT);
  const kind = flatKind(reader.range(0, 4, "tag").toString("latin1"));
  reader.range(0, FAISS_FLAT_HEADER_BYTES, "header");
  const dimensions = reader.i32(4);
  const count = reader.i64(8);
  if (count < 0n)
    throw malformedInput(FORMAT, "Negative FAISS vector count", {
      field: "ntotal",
      offset: 8,
    });
  if (dimensions < 0)
    throw malformedInput(FORMAT, "Invalid FAISS vector dimension", {
      field: "d",
      offset: 4,
    });
  const trained = reader.u8(32);
  if (trained > 1)
    throw malformedInput(FORMAT, "Invalid FAISS training flag", {
      field: "is_trained",
      offset: 32,
    });
  if (reader.i32(33) !== kind.metricType)
    throw malformedInput(FORMAT, "Metric disagrees with the FAISS index tag", {
      field: "metric_type",
      offset: 33,
    });
  const elements = reader.word(37, 64);
  if (elements !== count * BigInt(dimensions))
    throw malformedInput(
      FORMAT,
      "Stored float count disagrees with ntotal and d",
      {
        field: "element_count",
        offset: 37,
      },
    );
  const bytes = elements * BigInt(Float32Array.BYTES_PER_ELEMENT);
  const available = BigInt(fileSize - FAISS_FLAT_HEADER_BYTES);
  if (bytes > available)
    throw truncatedBinaryFileRange(fileSize, bytes, {
      format: FORMAT,
      field: "payload",
      offset: FAISS_FLAT_HEADER_BYTES,
    });
  if (bytes < available)
    throw malformedInput(
      FORMAT,
      "Unexpected bytes after a standalone FAISS flat index",
      {
        field: "payload",
        offset: FAISS_FLAT_HEADER_BYTES + Number(bytes),
      },
    );
  const vectorCount = safeUnsignedBinaryNumber(count);
  if (vectorCount === null)
    throw unsupportedInput(
      FORMAT,
      "FAISS vector count exceeds exact integer precision",
      {
        field: "ntotal",
        offset: 8,
      },
    );
  return {
    ...kind,
    dimensions,
    vectorCount,
    isTrained: trained === 1,
    elementCount: Number(elements),
    payload: { offset: FAISS_FLAT_HEADER_BYTES, byteLength: Number(bytes) },
  };
};
