import type { z } from "zod";

import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
import {
  managedApplicationGraphReferenceInputSchema,
  managedApplicationGraphResultSchema,
} from "../../domain/managed/managedApplicationGraph.js";
import {
  compareManagedMembersRequestSchema,
  managedMemberComparisonResultSchema,
} from "../../domain/managed/managedMemberComparison.js";
import {
  managedNativeVerificationRequestSchema,
  managedNativeVerificationResultSchema,
} from "../../domain/managed/managedNativeVerificationSchemas.js";
import {
  managedReconstructionImportRequestSchema,
  managedReconstructionImportResultSchema,
} from "../../domain/managed/managedReconstruction.js";
import type { ToolContract } from "../toolContractTypes.js";
import {
  MANAGED_MEMBER_COMPARISON_EXAMPLE,
  MANAGED_NATIVE_VERIFICATION_EXAMPLE,
  MANAGED_APPLICATION_GRAPH_EXAMPLE,
  MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
} from "./managedWorkflowExamples.js";
import { toolContractMetadata, evidenceEffects } from "../toolEffects.js";

export const managedWorkflowOutputSchemas = {
  compare_managed_members: evidenceResultOf(
    managedMemberComparisonResultSchema,
  ),
  verify_managed_native_boundaries: evidenceResultOf(
    managedNativeVerificationResultSchema,
  ),
  import_managed_reconstruction: evidenceResultOf(
    managedReconstructionImportResultSchema,
  ),
  project_managed_application_graph: evidenceResultOf(
    managedApplicationGraphResultSchema,
  ),
} as const satisfies Readonly<Record<string, z.ZodObject>>;

export const MANAGED_WORKFLOW_TOOL_CONTRACTS = [
  {
    name: "compare_managed_members",
    cli: true,
    ...toolContractMetadata("compare_managed_members", evidenceEffects),
    description:
      "Compare two authenticated inspect_managed_members Evidence records, inline or retained, using unique exact type/name/signature/CIL or decoded structural matches. Names alone never establish correspondence; undecoded signatures, unresolved declaring types and ambiguous candidates remain unknown rather than added/removed. Structural cross-name matching cannot consume a member whose own type/name counterpart remains unpaired. Matched methods compare aligned call-site shapes and observed target names; unaligned or missing facts stay unknown. Tokens remain local to each artifact SHA-256/MVID; tuple hashes do not remap them. Matched fields also compare declared layout kind, packing, class size and explicit offset when recorded; unavailable declarations remain unknown. Runtime layout is not computed. Static call names do not prove overload identity or runtime dispatch.",
    kind: "application",
    inputSchema: compareManagedMembersRequestSchema,
    outputSchema: managedWorkflowOutputSchemas.compare_managed_members,
    examples: [
      {
        title: "Compare two managed member observations",
        input: { ...MANAGED_MEMBER_COMPARISON_EXAMPLE },
      },
    ],
  },
  {
    name: "verify_managed_native_boundaries",
    cli: true,
    ...toolContractMetadata(
      "verify_managed_native_boundaries",
      evidenceEffects,
    ),
    description:
      "Verify managed P/Invoke/native-boundary declarations against authenticated native export or function Evidence, with inline or exact retained sources, without executing managed code or translating managed metadata tokens into native addresses. The workflow preserves declaration-only, verified, inferred, contradicted, and unresolved states; a name candidate with missing managed or native module identity remains unresolved with its candidate evidence retained.",
    kind: "application",
    inputSchema: managedNativeVerificationRequestSchema,
    outputSchema: managedWorkflowOutputSchemas.verify_managed_native_boundaries,
    examples: [
      {
        title: "Verify a managed P/Invoke declaration against native Evidence",
        input: { ...MANAGED_NATIVE_VERIFICATION_EXAMPLE },
      },
    ],
  },
  {
    name: "import_managed_reconstruction",
    cli: true,
    ...toolContractMetadata("import_managed_reconstruction", evidenceEffects),
    description:
      "Import decompiler-produced managed reconstruction against authenticated inspect_managed_members Evidence supplied inline or by exact retained reference. The workflow locks each method to artifact SHA-256, MVID, metadata token, signature hash, and the limited decoded-IL tuple hash, records the decompiler identity and options, and marks C# or pseudocode as analyst inference rather than canonical byte observation.",
    kind: "application",
    inputSchema: managedReconstructionImportRequestSchema,
    outputSchema: managedWorkflowOutputSchemas.import_managed_reconstruction,
    examples: [
      {
        title: "Import a decompiler reconstruction for one managed method",
        input: { ...MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE },
      },
    ],
  },
  {
    name: "project_managed_application_graph",
    cli: true,
    ...toolContractMetadata(
      "project_managed_application_graph",
      evidenceEffects,
    ),
    description:
      "Project authenticated managed artifact, member, and native-boundary Evidence, supplied inline or by exact retained reference, into the provider-neutral application graph without executing managed code, loading assemblies, or translating managed metadata tokens to native addresses. The graph preserves managed static observations as managed-specific nodes linked to source Evidence, with in-module calls and field-access edges; other call and field-access sites are counted in limitations.",
    kind: "application",
    inputSchema: managedApplicationGraphReferenceInputSchema,
    outputSchema:
      managedWorkflowOutputSchemas.project_managed_application_graph,
    examples: [
      {
        title: "Project static managed observations into an application graph",
        input: { ...MANAGED_APPLICATION_GRAPH_EXAMPLE },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
