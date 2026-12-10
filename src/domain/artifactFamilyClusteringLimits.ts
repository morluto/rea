import type { InventorySet } from "./artifactInventoryEvidence.js";
import {
  parameterBudgetDefaultsFor,
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "./parameterBudget.js";
import { decodeLimit } from "./parseFailure.js";
import { parseLimitConstraint } from "./parseFailureAnalysisError.js";

const countBudget = (defaultValue: number, minimum = 1) =>
  ({
    minimum,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: defaultValue,
    unit: "count",
  }) as const;

/** Per-call processing controls; delivery never changes retained clustering facts. */
export const ARTIFACT_FAMILY_BUDGETS = {
  max_members: countBudget(64, 2),
  max_index_nodes: countBudget(250_000),
  max_working_bytes: {
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 256 * 1024 * 1024,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;

export type ArtifactFamilyBudgets = {
  readonly [Key in keyof typeof ARTIFACT_FAMILY_BUDGETS]: number;
};

export const artifactFamilyBudgetShape = {
  max_members: parameterBudgetSchema(ARTIFACT_FAMILY_BUDGETS.max_members)
    .removeDefault()
    .optional(),
  max_index_nodes: parameterBudgetSchema(
    ARTIFACT_FAMILY_BUDGETS.max_index_nodes,
  )
    .removeDefault()
    .optional(),
  max_working_bytes: parameterBudgetSchema(
    ARTIFACT_FAMILY_BUDGETS.max_working_bytes,
  )
    .removeDefault()
    .optional(),
};

export const selectedArtifactFamilyBudgets = parameterBudgetDefaultsFor(
  ARTIFACT_FAMILY_BUDGETS,
);

const constraint = (
  parameter: keyof ArtifactFamilyBudgets,
  budgets: ArtifactFamilyBudgets,
  required: number | bigint,
) => {
  const measured =
    typeof required === "bigint" && required <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(required)
      : required;
  return parseLimitConstraint(
    "cluster_artifacts",
    parameter === "max_working_bytes" ? "memory" : "cpu",
    decodeLimit(
      "artifact-family-clustering",
      `Artifact clustering exceeds the ${parameter} processing budget.`,
      {
        name: `cluster_artifacts.${parameter}`,
        maximum: budgets[parameter],
        required: measured,
      },
    ),
    {
      limit: parameterBudgetLimit(
        parameter,
        ARTIFACT_FAMILY_BUDGETS[parameter],
        budgets[parameter],
        measured,
      ),
    },
  );
};

export const admitArtifactFamilyMembers = (
  count: number,
  budgets: ArtifactFamilyBudgets,
): void => {
  if (count > budgets.max_members)
    throw constraint("max_members", budgets, count);
};

/** Estimate new map, observation and result records before building the index.
 * Existing inventory buffers and wire serialization have separate owners.
 * This conservative representation reservation is not an RSS measurement.
 */
export const admitArtifactFamilyIndex = (
  members: readonly {
    readonly label: string;
    readonly inventory: InventorySet;
  }[],
  budgets: ArtifactFamilyBudgets,
): number => {
  let nodes = 0n;
  let workingBytes = 4096n;
  for (const member of members) {
    const count = BigInt(member.inventory.nodes.length);
    nodes += count;
    workingBytes += count * (1024n + 2n * BigInt(member.label.length));
  }
  if (nodes > BigInt(budgets.max_index_nodes))
    throw constraint("max_index_nodes", budgets, nodes);
  if (workingBytes > BigInt(budgets.max_working_bytes))
    throw constraint("max_working_bytes", budgets, workingBytes);
  return Number(nodes);
};
