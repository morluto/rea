import { registerContractDocumentCommand } from "./contractDocumentCommand.js";
import { cliOutcomeFromResult } from "../cliLogging.js";
import { executeManagedMemberComparison } from "../application/managed/ManagedMemberComparisonService.js";
import { executeManagedNativeBoundaries } from "../application/managed/ManagedNativeVerificationService.js";
import { importManagedReconstructionEvidence } from "../application/managed/ManagedReconstructionService.js";
import { projectManagedApplicationGraphEvidence } from "../application/managed/ManagedApplicationGraphService.js";
import type { EvidenceLookup } from "../application/EvidenceInputResolver.js";
import { MANAGED_WORKFLOW_TOOL_CONTRACTS } from "../contracts/managed/managedWorkflowToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { runOnEvidenceTargets } from "./contractCommandRunners.js";
import type { DirectAnalysis } from "../composition/directAnalysis.js";
import { ok } from "../domain/result.js";
import {
  evidenceBundleOption,
  runEvidenceInputCommand,
} from "./evidenceInputCommand.js";
import type { Logger } from "pino";
import type { CliInstance } from "./types.js";
import { MANAGED_TOOL_CONTRACTS } from "../contracts/managed/managedToolContracts.js";
import type { JsonValue } from "../domain/jsonValue.js";

export const registerManagedWorkflowCommands = (
  cli: CliInstance,
  logger: Logger,
  runManagedProviderEvidence: DirectAnalysis["runManagedProviderEvidence"],
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(MANAGED_WORKFLOW_TOOL_CONTRACTS, "compare_managed_members"),
    {
      description:
        "Compare managed PE/CLI member inventories by exact declared type, name, and signature; names alone never form a match",
      evidenceTargets: {
        fields: {
          left: {
            name: "leftPath",
            description: "Baseline managed PE executable or assembly",
          },
          right: {
            name: "rightPath",
            description: "Candidate managed PE executable or assembly",
          },
        },
        source: {
          contract: contractNamed(
            MANAGED_TOOL_CONTRACTS,
            "inspect_managed_members",
          ),
          fields: {
            type_names: {
              name: "type",
              description:
                "Compare only members declared by this exact type full name on both sides, as selected by inspect-managed-members --type; use it when a whole-assembly comparison exceeds capacity (repeatable)",
            },
            max_snapshot_bytes: {},
            max_metadata_representation_bytes: {},
          },
        },
      },
    },
    runOnEvidenceTargets(
      (target, parameters, signal) =>
        runManagedProviderEvidence(
          target,
          "inspect_managed_members",
          parameters,
          signal,
        ),
      (input, { evidenceTargets, opening, signal }) => {
        const pathOf = (side: string) =>
          evidenceTargets.targets.find(({ field }) => field === side)!.target;
        const compared = executeManagedMemberComparison(input, undefined, {
          signal,
          selection: {
            leftPath: pathOf("left"),
            rightPath: pathOf("right"),
            inspection: opening as Readonly<Record<string, JsonValue>>,
          },
        });
        return Promise.resolve(
          compared.ok ? ok(compared.value.evidence) : compared,
        );
      },
    ),
  );
  registerManagedDocumentCommands(cli, logger);
};

const MANAGED_WORKFLOWS = [
  {
    name: "import_managed_reconstruction",
    description:
      "Import decompiler-produced managed reconstruction against exact static member evidence",
    document: "Inline managed reconstruction JSON or JSON file path",
    workflow: (
      input: unknown,
      lookup: EvidenceLookup | undefined,
      signal: AbortSignal,
    ) => importManagedReconstructionEvidence(input, lookup, { signal }),
  },
  {
    name: "verify_managed_native_boundaries",
    description:
      "Verify managed P/Invoke declarations against authenticated native Evidence",
    document: "Inline managed/native verification JSON or JSON file path",
    workflow: (
      input: unknown,
      lookup: EvidenceLookup | undefined,
      signal: AbortSignal,
    ) => {
      const result = executeManagedNativeBoundaries(input, lookup, { signal });
      return result.ok ? ok(result.value.evidence) : result;
    },
  },
  {
    name: "project_managed_application_graph",
    description:
      "Project authenticated managed static Evidence into an application graph",
    document: "Inline managed application graph JSON or JSON file path",
    workflow: (
      input: unknown,
      lookup: EvidenceLookup | undefined,
      signal: AbortSignal,
    ) => projectManagedApplicationGraphEvidence(input, lookup, { signal }),
  },
] as const;

const registerManagedDocumentCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  for (const { name, description, document, workflow } of MANAGED_WORKFLOWS)
    registerContractDocumentCommand(
      cli,
      logger,
      contractNamed(MANAGED_WORKFLOW_TOOL_CONTRACTS, name),
      {
        description,
        document,
        cliOptions: { evidenceBundle: evidenceBundleOption },
      },
      (input, { signal, operation, frame, cliOptions }) =>
        runEvidenceInputCommand(
          input,
          { operation, signal, frame, cliOptions },
          (lookup) => Promise.resolve(workflow(input, lookup, signal)),
        ).then(cliOutcomeFromResult),
    );
};
