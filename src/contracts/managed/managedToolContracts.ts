import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
import { z } from "zod";

import type { ToolContract } from "../toolContractTypes.js";
import {
  managedArtifactSummaryViewResultSchema,
  managedMemberSummaryViewResultSchema,
} from "../../domain/analysisView/summarySchemas/managedSummarySchemas.js";
import {
  managedArtifactInspectionSchema,
  managedMemberInspectionSchema,
  managedNativeBoundaryInspectionSchema,
} from "../../domain/managed/managedArtifact.js";
import { toolContractMetadata, evidenceEffects } from "../toolEffects.js";
import { absoluteLocalPathStringSchema } from "../../domain/localPath.js";
import { distinctItems } from "../../domain/schemaConstraints.js";
import {
  analysisDetailSchema,
  analysisDetailOutputSchemaOf,
} from "../analysisDetail.js";
import { managedInspectionBudgetShape } from "../../domain/managed/managedInspectionLimits.js";

export const managedTargetInputSchema = z.strictObject({
  ...managedInspectionBudgetShape,
  path: absoluteLocalPathStringSchema
    .describe(
      "Explicit absolute managed PE/CLI path; omit to read the open target when it is a managed PE",
    )
    .optional(),
});

const managedArtifactInputSchema = managedTargetInputSchema.extend({
  detail: analysisDetailSchema,
});

export const managedMembersInputSchema = managedArtifactInputSchema.extend({
  detail: analysisDetailSchema.describe(
    `${analysisDetailSchema.description ?? ""} For managed-members counts, set collection to namespace_counts, type_member_counts or user_string_lengths.`,
  ),
  type_names: distinctItems(
    z
      .array(
        z
          .string()
          .min(1)
          .describe(
            "Exact declaring-type full_name: namespace-qualified for top-level types (System.Threading.Monitor); nested types report their bare name, so it selects every nested type of that name",
          ),
      )
      .min(1),
    "type_names must not repeat a name",
  )
    .describe(
      "Inspect only the fields, methods, call edges, and field accesses declared by these exact type full names, and the user strings their method bodies load; omit to inspect every type. Unmatched names are reported in selection.unmatched_type_names.",
    )
    .optional(),
  pdb_path: absoluteLocalPathStringSchema
    .describe(
      "Absolute path to an external Portable PDB. Supply either pdb_path or pdb_embedded.",
    )
    .optional(),
  pdb_embedded: z
    .boolean()
    .describe(
      "Read the assembly's embedded Portable PDB. Supply either pdb_embedded or pdb_path.",
    )
    .optional(),
});

export const managedOutputSchemas = {
  inspect_managed_artifact: analysisDetailOutputSchemaOf(
    managedArtifactInspectionSchema,
    managedArtifactSummaryViewResultSchema,
  ),
  inspect_managed_members: analysisDetailOutputSchemaOf(
    managedMemberInspectionSchema,
    managedMemberSummaryViewResultSchema,
  ),
  inspect_managed_native_boundaries: evidenceResultOf(
    managedNativeBoundaryInspectionSchema,
  ),
} as const satisfies Readonly<Record<string, z.ZodObject>>;

export const MANAGED_TOOL_CONTRACTS = [
  {
    name: "inspect_managed_artifact",
    cli: true,
    retainedSummary: { evidenceParameters: "omit-detail" },
    ...toolContractMetadata("inspect_managed_artifact", evidenceEffects),
    description:
      "Inspect PE/CLI identity, classification and metadata from a path or an open managed PE without loading or running code. The summary covers assembly/MVID, frameworks, coverage and counts of returned rows. Page references, resources and attributes with inspect_analysis_view kind managed. A summary requires MCP retention or CLI --evidence_output. If it exceeds the CLI budget, follow delivery.next for saved Evidence or delivery.rerun for an unsaved result. Check partial, malformed and unavailable metadata. Tokens are build-local. Use inspect_managed_members for methods, signatures and CIL anchors.",
    kind: "managed-provider",
    inputSchema: managedArtifactInputSchema,
    outputSchema: managedOutputSchemas.inspect_managed_artifact,
    examples: [
      {
        title: "Example inspect managed artifact request",
        input: { path: "/tmp/Example.dll" },
      },
      {
        title:
          "Inspect identity and coverage without unrelated metadata inventories",
        input: { path: "/tmp/Example.dll", detail: "summary" },
      },
    ],
  },
  {
    name: "inspect_managed_members",
    cli: true,
    retainedSummary: { evidenceParameters: "omit-detail" },
    ...toolContractMetadata("inspect_managed_members", evidenceEffects),
    description:
      "Inspect PE/CLI types, members, signatures, CIL hashes/instruction tuples, exception regions, static calls, field accesses and loaded #US strings without executing code. type_names selects exact declaring types and narrows every collection to them: member_refs to rows their bodies use, exported_types to selected names. Tokens remain local to artifact SHA-256/MVID; tuple hashes do not resolve them or fully commit control flow. Omitted detail returns collections when they fit the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary when it fits and can be retained; if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the retained record. The CLI returns delivery facts without a summary when the summary does not fit. Other MCP sessions return complete Evidence within the transport limit. detail complete requests inline Evidence within that limit; detail summary retains complete Evidence and returns its summary for inspect_analysis_view kind managed-members using parent_evidence_id. Page types/exported_types/fields/methods/member_refs/call_edges/field_accesses/user_strings or unresolved_definitions for checked rows with failed name columns. Use names or name_contains, declaring_types, namespaces (types/exported_types) and fields to narrow rows. Omit body to avoid IL anchors. Unmatched names and incomplete coverage stay explicit.",
    kind: "managed-provider",
    inputSchema: managedMembersInputSchema,
    outputSchema: managedOutputSchemas.inspect_managed_members,
    examples: [
      {
        title: "Example inspect managed members request",
        input: {},
      },
      {
        title: "Example inspect selected managed types request",
        input: {
          path: "/tmp/mscorlib.dll",
          type_names: ["System.Threading.Monitor"],
        },
      },
      {
        title: "Summarize selected managed types and retain their members",
        input: {
          path: "/tmp/mscorlib.dll",
          type_names: ["System.Threading.Monitor"],
          detail: "summary",
        },
      },
    ],
  },
  {
    name: "inspect_managed_native_boundaries",
    cli: true,
    ...toolContractMetadata(
      "inspect_managed_native_boundaries",
      evidenceEffects,
    ),
    description:
      "Inspect PE/CLI ModuleRef, ImplMap/PInvoke declarations, CLI native-header indicators, and non-IL method implementation flags without loading or executing target code. Results are managed declarations and degraded native-boundary observations, not verified native exports or addresses.",
    kind: "managed-provider",
    inputSchema: managedTargetInputSchema,
    outputSchema: managedOutputSchemas.inspect_managed_native_boundaries,
    examples: [
      {
        title: "Example inspect managed/native boundary request",
        input: {},
      },
    ],
  },
] as const satisfies readonly ToolContract[];

export type ManagedToolName = (typeof MANAGED_TOOL_CONTRACTS)[number]["name"];

export const managedProviderInputSchemas = {
  inspect_managed_artifact: managedTargetInputSchema,
  inspect_managed_members: managedMembersInputSchema.omit({ detail: true }),
  inspect_managed_native_boundaries: managedTargetInputSchema,
} as const satisfies Record<ManagedToolName, z.ZodObject>;

export const isManagedToolName = (name: string): name is ManagedToolName =>
  MANAGED_TOOL_CONTRACTS.some((contract) => contract.name === name);
