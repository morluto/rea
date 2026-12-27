import { z } from "zod";
import {
  FAISS_FLAT_HEADER_BYTES,
  FAISS_FLAT_KINDS,
} from "../faissFlatIndex.js";

export const faissFlatMetadataSchema = z
  .strictObject({
    kind: z.literal("faiss-flat"),
    tag: z.enum(["IxF2", "IxFI"]),
    index_type: z.enum(["IndexFlatL2", "IndexFlatIP"]),
    dimensions: z.int32().nonnegative(),
    vector_count: z.int().nonnegative(),
    is_trained: z.boolean(),
    metric: z.enum(["squared-l2", "inner-product"]),
    metric_type: z.union([z.literal(0), z.literal(1)]),
    float_count: z.int().nonnegative(),
    payload_offset: z.literal(FAISS_FLAT_HEADER_BYTES),
    payload_bytes: z.int().nonnegative(),
  })
  .refine((value) => {
    const expected = FAISS_FLAT_KINDS[value.tag];
    return (
      value.index_type === expected.indexType &&
      value.metric === expected.metric &&
      value.metric_type === expected.metricType &&
      value.float_count === value.dimensions * value.vector_count &&
      value.payload_bytes === value.float_count * Float32Array.BYTES_PER_ELEMENT
    );
  }, "FAISS flat index metadata disagrees with its tag or payload layout");
