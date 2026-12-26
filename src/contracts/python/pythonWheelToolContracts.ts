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
      "Inspect a local Python wheel (.whl) offline without installing, importing, executing or resolving dependencies. Lists filename distribution/version/tags, METADATA name/version/Requires-Python/Requires-Dist/Provides-Extra, WHEEL generator/Root-Is-Purelib/Tag, entry_points.txt groups and ZIP roles by path. Checks RECORD (SHA-256/384/512). Reports verified, hash-mismatch, size-mismatch, no-hash, unsupported-algorithm, not-listed, not-verified, record-signature (RECORD.jws or RECORD.p7s) and absent files. Verification covers only the wheel's own RECORD. Signatures stay unchecked. Missing, ambiguous or unreadable .dist-info limits the inventory. Encrypted entries stay packed. Invalid ZIP fails. Summary covers identity, tags, RECORD state counts and coverage. Page with kind evidence-json. See detail on resource_constraint.",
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
