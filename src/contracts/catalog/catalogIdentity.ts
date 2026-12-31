import canonicalize from "canonicalize";

import { contractsForToolFamilies } from "../toolFamilies.js";
import { promptsForToolFamilies } from "../promptToolFamilyScope.js";
import { PROMPT_CONTRACTS } from "../promptContracts.js";
import type { PromptContract } from "../promptContracts.js";
import { TOOL_CONTRACTS } from "../toolContracts.js";
import { describeToolPrerequisite } from "../toolAvailability.js";
import type { ToolContract } from "../toolContractTypes.js";
import { CLI_COMMANDS, cliCommandFor } from "../cliCommandNames.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";
import {
  advertisedInputJsonSchema,
  advertisedOutputJsonSchema,
} from "../toolSchemaMetadata.js";
import type { CompactInputSchemaPresentation } from "../compactInputSchema.js";
import {
  advertiseTool,
  type AdvertisedToolPresentation,
} from "../advertisedTool.js";
import {
  RECORDED_CATALOG_DIGEST_PROFILES,
  RECORDED_TOOL_PACK_DIGESTS,
  type CatalogDigestProfiles,
  type CatalogDigests,
} from "./recordedCatalogDigests.js";
import {
  advertisedToolPresentation,
  resolveMcpOutputSchemaProfile,
  type McpOutputSchemaProfile,
  COMPACT_INPUT_SCHEMA_PRESENTATION,
} from "../mcpSchemaPresentation.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

/**
 * Digested per-tool projection. Every contract field that changes what a
 * client receives belongs here, including `returns_target_content`: a server
 * that predates the untrusted-content framing must not digest equal to one
 * that emits `_meta.provenance`, or a stale process would report aligned.
 */
export const cliCommandNames = (
  contracts: readonly Pick<ToolContract, "name" | "cli">[],
): readonly string[] =>
  Object.freeze([
    ...contracts.flatMap(({ name, cli }) =>
      cli === true ? [cliCommandFor(name)] : [],
    ),
    ...Object.values(CLI_COMMANDS),
  ]);

export const CLI_COMMAND_NAMES = cliCommandNames(TOOL_CONTRACTS);

const createToolCatalog = (contracts: readonly ToolContract[]) =>
  contracts.map((contract) => ({
    name: contract.name,
    title: contract.title,
    surface: contract.kind,
    description: describeToolPrerequisite(
      contract.description,
      contract.availability,
    ),
    effects: { ...contract.effects },
    returns_target_content: contract.returnsTargetContent,
    annotations: contract.annotations,
    input_schema: advertisedInputJsonSchema(contract),
    output_schema: advertisedOutputJsonSchema(contract),
  }));

const presentToolCatalog = (
  catalog: ReturnType<typeof createToolCatalog>,
  presentation: AdvertisedToolPresentation,
) =>
  catalog.map((tool) => {
    const advertised = advertiseTool(
      {
        description: tool.description,
        inputSchema: tool.input_schema,
        outputSchema: tool.output_schema,
      },
      presentation,
    );
    return {
      ...tool,
      description: advertised.description ?? tool.description,
      input_schema: advertised.inputSchema ?? tool.input_schema,
      output_schema: advertised.outputSchema ?? tool.output_schema,
    };
  });

const createPromptCatalog = (contracts: readonly PromptContract[]) =>
  contracts
    .map((contract) => ({
      name: contract.name,
      title: contract.title,
      description: contract.description,
      objective: contract.objective,
      arguments: contract.arguments,
      steps: contract.steps,
    }))
    .sort((left, right) => compareUnicodeCodePoints(left.name, right.name));

const sortByName = (
  contracts: readonly ToolContract[],
): readonly ToolContract[] =>
  [...contracts].sort((left, right) =>
    compareUnicodeCodePoints(left.name, right.name),
  );

const canonicalJson = (value: unknown): string => {
  const encoded = canonicalize(value);
  if (encoded === undefined)
    throw new TypeError("Catalog is not canonical JSON");
  return encoded;
};

export const digestCatalogProjection = (value: unknown): string =>
  sha256Hex(canonicalJson(value));

const digestCatalogs = (
  catalog: ReturnType<typeof createToolCatalog>,
  prompts: ReturnType<typeof createPromptCatalog>,
  outputSchemaProfile: McpOutputSchemaProfile,
  compactPresentation?: CompactInputSchemaPresentation,
) => {
  const presentation = advertisedToolPresentation(
    outputSchemaProfile,
    compactPresentation,
  );
  const tools = canonicalJson({
    output_schema_profile: outputSchemaProfile,
    catalog: presentToolCatalog(catalog, presentation),
  });
  const promptCatalog = canonicalJson(prompts);
  // RFC 8785 writes an object as its members in key order, each value in its
  // own canonical form, so the combined document reuses the canonical tool and
  // prompt texts instead of canonicalizing the whole catalog a second time.
  const combined = `{"cli":${canonicalJson(CLI_COMMAND_NAMES)},"prompts":${promptCatalog},"tools":${tools}}`;
  return {
    tools_sha256: sha256Hex(tools),
    prompts_sha256: sha256Hex(promptCatalog),
    combined_sha256: sha256Hex(combined),
  } as const;
};

export const createCatalogDigests = (
  contracts: readonly ToolContract[] = TOOL_CONTRACTS,
  promptContracts: readonly PromptContract[] = PROMPT_CONTRACTS,
  compactPresentation: CompactInputSchemaPresentation = COMPACT_INPUT_SCHEMA_PRESENTATION,
  outputSchemaProfile: McpOutputSchemaProfile = resolveMcpOutputSchemaProfile(
    undefined,
  ),
) =>
  digestCatalogs(
    createToolCatalog(sortByName(contracts)),
    createPromptCatalog(promptContracts),
    outputSchemaProfile,
    compactPresentation,
  );

export const createCatalogDigestProfiles = (
  contracts: readonly ToolContract[] = TOOL_CONTRACTS,
  promptContracts: readonly PromptContract[] = PROMPT_CONTRACTS,
): CatalogDigestProfiles => {
  const catalog = createToolCatalog(sortByName(contracts));
  const prompts = createPromptCatalog(promptContracts);
  return {
    off: digestCatalogs(catalog, prompts, "off"),
    compact: digestCatalogs(catalog, prompts, "compact"),
  };
};

export interface CatalogIdentityOptions {
  readonly compactPresentation?: CompactInputSchemaPresentation | undefined;
  readonly contracts?: readonly ToolContract[] | undefined;
  readonly outputSchemaProfile?: McpOutputSchemaProfile | undefined;
  readonly promptContracts?: readonly PromptContract[] | undefined;
}

const catalogCounts = (
  contracts: readonly ToolContract[],
  prompts: readonly PromptContract[],
) => ({
  cli_commands: CLI_COMMAND_NAMES.length,
  mcp_tools: contracts.length,
  mcp_prompts: prompts.length,
});

export const createCatalogIdentity = (options: CatalogIdentityOptions = {}) => {
  const {
    compactPresentation = COMPACT_INPUT_SCHEMA_PRESENTATION,
    contracts = TOOL_CONTRACTS,
    outputSchemaProfile = resolveMcpOutputSchemaProfile(undefined),
    promptContracts = PROMPT_CONTRACTS,
  } = options;
  const selectedPresentation = { budgetBytes: compactPresentation.budgetBytes };
  let catalogDigests: CatalogDigests | undefined =
    selectedPresentation.budgetBytes !==
      COMPACT_INPUT_SCHEMA_PRESENTATION.budgetBytes ||
    contracts !== TOOL_CONTRACTS ||
    promptContracts !== PROMPT_CONTRACTS
      ? undefined
      : RECORDED_CATALOG_DIGEST_PROFILES?.[outputSchemaProfile];
  return {
    counts: catalogCounts(contracts, promptContracts),
    get digests() {
      return (catalogDigests ??= createCatalogDigests(
        contracts,
        promptContracts,
        selectedPresentation,
        outputSchemaProfile,
      ));
    },
  } as const;
};

export const DEFAULT_CATALOG_IDENTITY = createCatalogIdentity();

export const catalogIdentityForToolFamilies = (
  compactPresentation: CompactInputSchemaPresentation,
  outputSchemaProfile: McpOutputSchemaProfile,
  advertisedToolFamilies: ReadonlySet<string> | undefined,
): ReturnType<typeof createCatalogIdentity> => {
  const standardBudget =
    compactPresentation.budgetBytes ===
    COMPACT_INPUT_SCHEMA_PRESENTATION.budgetBytes;
  if (
    advertisedToolFamilies === undefined &&
    standardBudget &&
    outputSchemaProfile === resolveMcpOutputSchemaProfile(undefined)
  )
    return DEFAULT_CATALOG_IDENTITY;

  const contracts = contractsForToolFamilies(advertisedToolFamilies);
  const promptContracts = promptsForToolFamilies(advertisedToolFamilies);
  if (standardBudget && advertisedToolFamilies !== undefined) {
    const pack = RECORDED_TOOL_PACK_DIGESTS?.find(
      ({ families }) =>
        families.length === advertisedToolFamilies.size &&
        families.every((id) => advertisedToolFamilies.has(id)),
    );
    if (pack !== undefined)
      return {
        counts: catalogCounts(contracts, promptContracts),
        digests: pack.profiles[outputSchemaProfile],
      };
  }
  return createCatalogIdentity({
    compactPresentation,
    contracts,
    outputSchemaProfile,
    promptContracts,
  });
};
