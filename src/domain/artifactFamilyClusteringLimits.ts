import type {
  ArtifactInventoryAllocation,
  InventorySet,
} from "./artifactInventoryEvidence.js";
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
    .optional()
    .describe("Maximum number of selected members."),
  max_index_nodes: parameterBudgetSchema(
    ARTIFACT_FAMILY_BUDGETS.max_index_nodes,
  )
    .removeDefault()
    .optional()
    .describe("Maximum graph-node entries parsed and indexed across members."),
  max_working_bytes: parameterBudgetSchema(
    ARTIFACT_FAMILY_BUDGETS.max_working_bytes,
  )
    .removeDefault()
    .optional()
    .describe(
      "Maximum estimated bytes for graph assembly and the member index.",
    ),
};

export const selectedArtifactFamilyBudgets = parameterBudgetDefaultsFor(
  ARTIFACT_FAMILY_BUDGETS,
);

const constraint = (
  parameter: keyof ArtifactFamilyBudgets,
  budgets: ArtifactFamilyBudgets,
  required?: number | bigint,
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
        ...(measured === undefined ? {} : { required: measured }),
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
 * Retained input buffers and wire serialization have separate owners; parser
 * assembly reservations are included before allocating the index.
 * This conservative representation reservation is not an RSS measurement.
 */
export const admitArtifactFamilyIndex = (
  members: readonly {
    readonly label: string;
    readonly inventory: InventorySet;
  }[],
  budgets: ArtifactFamilyBudgets,
  assemblyBytes = 0n,
): number => {
  let nodes = 0n;
  let workingBytes = 4096n + assemblyBytes;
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

/** Reserve parser representations before the owner clones or assembles graph rows.
 * These checks see a subtotal, so they cannot promise an exact retry value.
 */
export const createArtifactFamilyGraphAdmission = (
  memberCount: number,
  budgets: ArtifactFamilyBudgets,
) => {
  let nodeEntries = 0n;
  let bytes = BigInt(memberCount) * 256n;
  const checkMemory = () => {
    if (4096n + bytes > BigInt(budgets.max_working_bytes))
      throw constraint("max_working_bytes", budgets);
  };
  checkMemory();
  return {
    admit(allocation: ArtifactInventoryAllocation): void {
      nodeEntries += allocation.nodeEntries;
      if (nodeEntries > BigInt(budgets.max_index_nodes))
        throw constraint("max_index_nodes", budgets);
      bytes += allocation.records * 1024n;
      checkMemory();
    },
    get bytes(): bigint {
      return bytes;
    },
  };
};
