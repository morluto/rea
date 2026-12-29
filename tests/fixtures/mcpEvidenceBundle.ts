import type { CallToolResult } from "@modelcontextprotocol/server";

import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { SESSION_TOOL_CONTRACTS } from "../../src/contracts/sessionToolContracts.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";

export const parseMcpEvidenceBundle = (response: CallToolResult) =>
  parseEvidenceBundle(
    contractNamed(
      SESSION_TOOL_CONTRACTS,
      "get_evidence_bundle",
    ).outputSchema.parse(response.structuredContent).result,
  );
