import {
  inspectPythonWheelInputSchema,
  pythonWheelSchema,
} from "../../domain/python/wheel.js";
import { pythonWheelSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/pythonWheelSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const PYTHON_WHEEL_TOOL_CONTRACTS = [
  {
    name: "inspect_python_wheel",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_python_wheel", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local Python wheel (.whl) without installing, importing, executing, resolving dependencies, or contacting an index. Returns the file name's distribution, version and compatibility tags; METADATA name, version, Requires-Python, Requires-Dist and Provides-Extra; WHEEL generator, Root-Is-Purelib and Tag fields; entry_points.txt groups as declared text; and a ZIP contents inventory with path-derived roles (dist-info, data, python-source, python-bytecode, native-extension). Each member is compared with its RECORD row: verified (bytes hashed and matched, SHA-256/384/512), hash-mismatch, size-mismatch, no-hash, unsupported-algorithm, not-listed, record-signature (RECORD.jws or RECORD.p7s, which RECORD does not list), or not-verified. RECORD rows naming no member are listed. A missing, ambiguous, or undecodable .dist-info member succeeds with inventory and explicit limitations. Encrypted members are listed and not extracted; RECORD signatures are listed and not verified. Invalid ZIP input fails without partial success. A verified member matches the wheel's own RECORD, not a publisher or index. Omitted detail returns complete Evidence inline when it fits the agent result budget. In a retaining MCP session that offers inspect_analysis_view, a larger result returns the retained summary of identity, tags, RECORD state counts and coverage when it fits and can be retained; if that summary is withheld, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the complete record. Other sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains the complete record and returns the summary. inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: inspectPythonWheelInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      pythonWheelSchema,
      pythonWheelSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect wheel metadata and check members against RECORD",
        input: { path: "/artifacts/demo_pkg-1.2.3-py3-none-any.whl" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
