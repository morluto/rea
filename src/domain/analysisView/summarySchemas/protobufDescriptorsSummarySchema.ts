import { producerSummarySchema } from "../analysisViewBase.js";
import { protobufDescriptorsSummarySchema } from "../protobufDescriptorsView.js";

export const protobufDescriptorsSummaryViewResultSchema = producerSummarySchema(
  "recover_protobuf_descriptors",
  protobufDescriptorsSummarySchema,
);
