import { z } from "zod";
import { liveBinaryTargetSummaryVariants } from "../domain/liveBinaryTargetSummary.js";
import { openBinaryInputSchema } from "./sessionLifecycleInputs.js";
import { examplesFor } from "./toolContractHelpers.js";
import type { ToolContract } from "./toolContractTypes.js";
import { toolContractMetadata, toolEffects } from "./toolEffects.js";
import {
  analysisStartSchema,
  lifecycleResultOf,
} from "./toolOutputSchemaPrimitives.js";

export const openBinaryOutputSchema = lifecycleResultOf(
  z.union([
    ...liveBinaryTargetSummaryVariants.map((variant) =>
      variant.extend({ analysis_start: analysisStartSchema.optional() }),
    ),
  ]),
);

export const OPEN_BINARY_TOOL_CONTRACT = {
  name: "open_binary",
  ...toolContractMetadata(
    "open_binary",
    toolEffects({
      mutatesSession: true,
      writesFilesystem: true,
      launchesProcess: true,
      accessesNetwork: true,
      mayDiscardData: true,
    }),
  ),
  description:
    "Open a local artifact or analysis database. Same target/profile keeps engine and edits. Switching target/provider risks losing ephemeral Ghidra edits even on failure. Evidence cannot restore them. provider_id selects a provider or deterministic auto routing without fallback. Omit format for headers. dos-com accepts 1..65280 headerless bytes. raw-binary needs architecture and maps offset 0 at entry_point. ARM M-profile can use architecture_variant and base_address for vector Reset. Snapshots must match target/provider/profile. Reopen after edits before import. For Ghidra metadata across processes set a private absolute REA_GHIDRA_CHECKPOINT_DIR at startup (stock ELF/PE/Mach-O on Linux/macOS). Normal open/close restores/saves. analysis_mode=background starts Ghidra analysis and returns while the session owns that one attempt; binary_session reports analysis_start preparing, ready or failed, cancelling an analysis call releases only its own wait, and close_binary or shutdown stops the attempt. Default opens stay lazy. Errors give selection_at_failure and final target/provider. Check binary_session for current state. close_binary frees resources. reset_investigation clears records.",
  kind: "session",
  inputSchema: openBinaryInputSchema,
  outputSchema: openBinaryOutputSchema,
  examples: examplesFor("open_binary", openBinaryInputSchema),
} as const satisfies ToolContract<"open_binary", typeof openBinaryInputSchema>;
