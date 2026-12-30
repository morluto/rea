import { z } from "zod";
import { analysisDetailSchema } from "./analysisDetail.js";
import {
  evidenceEffects,
  providerNetworkEvidenceEffects,
} from "./toolEffects.js";
import { address, document } from "./toolContractHelpers.js";
import {
  MAX_READ_BYTES_LENGTH,
  READ_BYTES_CONTINUATION,
} from "../domain/native/nativeByteRead.js";
import {
  MAX_BYTE_SEARCH_MATCHES,
  bytePatternFields,
  validateBytePattern,
} from "../domain/native/bytePattern.js";

export const NATIVE_SEARCH_PAGING =
  "Repeat the same query and scope with normalized_result.next_cursor as cursor until null.";

export const HOPPER_MEMORY_TOOL_DEFINITIONS = [
  {
    name: "search_bytes",
    effects: evidenceEffects,
    description: `Find masked byte signatures in initialized analyzed memory. Hex byte pairs and ?? wildcards are supported; an optional equal-length hex mask selects bits. Bounds are inclusive. Without bounds, unloaded blocks and loaded overlays are skipped and listed separately; select an overlay address space with start or end to search it. Matches are ordered by provider address and may span adjacent eligible initialized blocks; gaps and excluded blocks end a contiguous range. A match’s segment and file offset describe its starting address. Coverage describes this page. ${NATIVE_SEARCH_PAGING} Uninitialized blocks are listed separately. Ghidra only; Hopper is unavailable.`,
    inputSchema: z
      .strictObject({
        ...bytePatternFields,
        document,
        start: address.optional(),
        end: address.optional(),
        limit: z.int().min(1).max(MAX_BYTE_SEARCH_MATCHES).default(100),
        cursor: z.string().min(1).optional(),
      })
      .superRefine(validateBytePattern),
  },
  {
    name: "read_bytes",
    effects: providerNetworkEvidenceEffects,
    description: `Read analyzed bytes from one provider-normalized virtual address. Ghidra and Kuna apply loader fixups, so bytes can differ from the original file; uninitialized memory is never returned as zeros. The hexadecimal payload reports the exact returned length; incomplete reads remain explicit and unsupported provider APIs return typed capability unavailability. ${READ_BYTES_CONTINUATION} Omitted detail returns complete Evidence inline when it fits the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary when it fits and can be retained; if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the retained record. For larger CLI results, delivery includes a summary when it fits. Follow delivery.next to page saved Evidence or delivery.rerun when no copy was saved. Other MCP sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains complete Evidence and returns address, byte counts, digest, and a bounded hex preview.`,
    inputSchema: z.object({
      address,
      length: z
        .int()
        .min(1)
        .max(MAX_READ_BYTES_LENGTH, { message: READ_BYTES_CONTINUATION })
        .default(256),
      document,
      detail: analysisDetailSchema,
    }),
    retainedSummary: { evidenceParameters: "omit-detail" as const },
  },
  {
    name: "address_to_file_offset",
    effects: evidenceEffects,
    description:
      "Map one provider-normalized virtual address to its original nonnegative file offset. The mapping is for that address; it does not imply a contiguous file range or that analyzed memory bytes equal file bytes. Hopper verifies the original bytes against the selected executable digest and translates FAT image-relative offsets using the loaded header. Results preserve the provider coordinate, image base, and source path. Unmapped addresses fail explicitly; changed or unavailable sources return typed errors retaining native mapping facts as partial evidence.",
    inputSchema: z.object({ address, document }),
  },
] as const;
