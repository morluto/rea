import { buffer } from "node:stream/consumers";

import type {
  ArtifactInventoryResult,
  ArtifactOccurrence,
} from "../../domain/artifactGraph.js";
import { projectAppleBundleAnatomy } from "../../domain/apple/appleBundleAnatomy.js";
import {
  assemblePrivacyManifestReport,
  PRIVACY_MANIFEST_NAME,
  privacyManifestBudgetLimit,
  type InspectPrivacyManifestsInput,
  type PrivacyImage,
  type PrivacyManifestBudget,
  type PrivacyManifestContent,
  type PrivacyManifestFile,
  type PrivacyManifestReport,
} from "../../domain/apple/privacyManifestReport.js";
import {
  invalidPropertyList,
  validatePrivacyManifestSteps,
} from "../../domain/apple/privacyManifestValidation.js";
import { isMachOFormat } from "../../domain/binaryTargetTypes.js";
import { PRIVACY_MANIFEST_PROVIDER } from "../../domain/investigationProviders.js";
import {
  decodeLimit,
  ParseFailureError,
  unrecognizedInput,
} from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import { ok, err } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { PrivacyManifestPort } from "../../ports/binaryDiagnostics/PrivacyManifestPort.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import {
  type ArtifactEntry,
  type ArtifactReader,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  assertArtifactReadActive,
  closeArtifactScope,
  yieldArtifactRead,
} from "../../resources/index.js";
import { decodeApplePropertyList } from "./ApplePropertyList.js";
import { readRequiredReasonImports } from "./MachoRequiredReasonImports.js";

const OPERATION = "inspect_privacy_manifests";
const FORMAT = "apple-application";
const PAYLOAD_APP = /^Payload\/[^/]+\.app(?:\/|$)/iu;

const INVENTORY_BUDGETS: Readonly<Record<string, PrivacyManifestBudget>> = {
  maximumEntries: "max_entries",
  maximumBytes: "max_total_bytes",
};

interface Member {
  readonly occurrence: ArtifactOccurrence;
  readonly format: string;
  readonly sha256: string | null;
  readonly size: number | null;
}

interface MemberAccess {
  readonly entryForOccurrence: (
    occurrenceId: string,
  ) =>
    | { readonly reader: ArtifactReader; readonly entry: ArtifactEntry }
    | undefined;
}

export type PrivacyInventoryReader = <T>(
  path: string,
  options: {
    readonly acquisitionLimits: {
      readonly maximumEntries: number;
      readonly maximumBytes: number;
      readonly whenExceeded: "fail";
    };
    readonly integrity: "record-and-continue";
    readonly resourceScope: ArtifactResourceScope;
    readonly signal: AbortSignal | undefined;
    readonly selectedPath: string;
  },
  consume: (
    inventory: ArtifactInventoryResult,
    members: MemberAccess,
  ) => Promise<T>,
) => Promise<T>;

export class PrivacyManifestProvider implements PrivacyManifestPort {
  readonly identity = PRIVACY_MANIFEST_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  constructor(private readonly readInventory: PrivacyInventoryReader) {}

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      PRIVACY_MANIFEST_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectPrivacyManifestsInput,
    options?: ExecutionOptions,
  ) {
    let selected: SelectedFile | undefined;
    try {
      return ok(
        await this.#resources.run(() =>
          this.readInventory(
            input.path,
            {
              acquisitionLimits: {
                maximumEntries: input.max_entries,
                maximumBytes: input.max_total_bytes,
                whenExceeded: "fail",
              },
              integrity: "record-and-continue",
              resourceScope: this.#resources,
              signal: options?.signal,
              selectedPath: input.path,
            },
            (inventory, access) => {
              selected = selectedFile(inventory);
              return inspectInventory(
                input,
                inventory,
                access,
                options?.signal,
              );
            },
          ),
        ),
      );
    } catch (cause: unknown) {
      return err(failure(cause, input, selected));
    }
  }
}

interface SelectedFile {
  readonly sha256: string;
  readonly bytes: number;
}

const selectedFile = ({
  manifest,
  nodes,
}: ArtifactInventoryResult): SelectedFile | undefined => {
  const root = nodes.find(
    ({ artifact_id }) => artifact_id === manifest.root_artifact_id,
  );
  return root === undefined || manifest.root_format === "directory"
    ? undefined
    : { sha256: root.sha256, bytes: root.size };
};

const inspectInventory = async (
  input: InspectPrivacyManifestsInput,
  inventory: ArtifactInventoryResult,
  access: MemberAccess,
  signal: AbortSignal | undefined,
): Promise<PrivacyManifestReport> => {
  const members = inventoryMembers(inventory);
  const format = applicationFormat(inventory, members);
  const { roots, bundles } = projectAppleBundleAnatomy(
    members.map(({ occurrence, format: memberFormat, sha256, size }) => ({
      path: occurrence.logical_path,
      kind: occurrence.entry_kind,
      component:
        sha256 === null || size === null || occurrence.artifact_id === null
          ? undefined
          : {
              path: occurrence.logical_path,
              artifact_id: occurrence.artifact_id,
              sha256,
              size,
              format: memberFormat,
            },
    })),
    {
      name: input.path.replace(/[/\\]+$/u, ""),
      format,
      acceptsShallowApps: true,
    },
  );
  if (roots.length === 0)
    throw unrecognizedInput(
      FORMAT,
      "The selection has no .app bundle. Select an .app directory, an IPA, or a ZIP that holds an app",
    );
  const read = async (
    { occurrence, size }: Member,
    budget: "max_manifest_bytes" | "max_executable_bytes",
  ): Promise<Buffer | string> => {
    const maximum = input[budget];
    if (size === null) return "The file content was not read from the app.";
    if (size > maximum)
      return `The file has ${String(size)} bytes, above the ${String(maximum)}-byte ${budget} budget.`;
    const bound = access.entryForOccurrence(occurrence.occurrence_id);
    if (bound === undefined)
      return "The file content was not read from the app.";
    assertArtifactReadActive(signal);
    return buffer(await bound.reader.open(bound.entry, signal));
  };
  const manifests: PrivacyManifestFile[] = [];
  const images: PrivacyImage[] = [];
  for (const member of members) {
    const { logical_path: path, entry_kind: kind } = member.occurrence;
    if (kind !== "file") continue;
    if (path.split("/").at(-1) === PRIVACY_MANIFEST_NAME)
      manifests.push({
        path,
        sha256: member.sha256,
        ...(await manifestFacts(
          await read(member, "max_manifest_bytes"),
          signal,
        )),
      });
    else if (isMachOFormat(member.format))
      images.push({
        path,
        ...(await imageFacts(await read(member, "max_executable_bytes"))),
      });
  }
  return assemblePrivacyManifestReport({
    artifact: {
      path: input.path,
      sha256: inventory.manifest.root_sha256,
      format,
    },
    bundles,
    paths: new Set(members.map(({ occurrence }) => occurrence.logical_path)),
    symlinks: new Map(
      members.flatMap(({ occurrence }) =>
        occurrence.entry_kind === "symlink"
          ? [[occurrence.logical_path, occurrence.link_target?.text ?? null]]
          : [],
      ),
    ),
    manifests,
    images,
    complete: inventory.coverage.status === "complete",
    limitations: inventory.limitations,
  });
};

const inventoryMembers = (
  inventory: ArtifactInventoryResult,
): readonly Member[] => {
  const nodes = new Map(
    inventory.nodes.map((node) => [node.artifact_id, node]),
  );
  return inventory.occurrences.flatMap((occurrence) => {
    if (occurrence.logical_path === ".") return [];
    const node =
      occurrence.artifact_id === null
        ? undefined
        : nodes.get(occurrence.artifact_id);
    return [
      {
        occurrence,
        format: node?.format ?? occurrence.artifact_format,
        sha256: node?.sha256 ?? null,
        size: node?.size ?? null,
      },
    ];
  });
};

const applicationFormat = (
  { manifest }: ArtifactInventoryResult,
  members: readonly Member[],
): PrivacyManifestReport["artifact"]["format"] => {
  const { root_format: format } = manifest;
  if (format === "directory" || format === "ipa") return format;
  if (format !== "zip")
    throw unrecognizedInput(
      FORMAT,
      "The selection is not an .app directory, an IPA, or a ZIP that holds an app",
    );
  return members.some(({ occurrence }) =>
    PAYLOAD_APP.test(occurrence.logical_path),
  )
    ? "ipa"
    : "zip";
};

const manifestFacts = async (
  content: Buffer | string,
  signal: AbortSignal | undefined,
): Promise<PrivacyManifestContent> => {
  assertArtifactReadActive(signal);
  if (typeof content === "string") return { issue: content };
  try {
    const { values, limitations, repeatedKeys } =
      decodeApplePropertyList(content);
    const steps = validatePrivacyManifestSteps(values);
    try {
      for (;;) {
        const step = steps.next();
        if (signal !== undefined) await yieldArtifactRead(signal);
        if (step.done)
          return {
            facts: step.value,
            limitations,
            ambiguous: repeatedKeys !== null,
          };
      }
    } finally {
      steps.return(undefined as never);
    }
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return cause.kind === "limit" || cause.kind === "unsupported"
      ? { issue: cause.message }
      : {
          facts: invalidPropertyList(cause.message),
          limitations: [],
          ambiguous: false,
        };
  }
};

const imageFacts = async (
  content: Buffer | string,
): Promise<
  | { slices: Awaited<ReturnType<typeof readRequiredReasonImports>> }
  | { issue: string }
> => {
  if (typeof content === "string") return { issue: content };
  try {
    return { slices: await readRequiredReasonImports(content) };
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return { issue: cause.message };
  }
};

const failure = (
  cause: unknown,
  input: InspectPrivacyManifestsInput,
  selected: SelectedFile | undefined,
) =>
  projectOfflineArtifactFailure(
    cause,
    {
      providerId: PRIVACY_MANIFEST_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "Apple application",
      recognise: (failed) => {
        const budget =
          failed instanceof ArtifactReaderFailure &&
          failed.parserLimit !== undefined
            ? INVENTORY_BUDGETS[failed.parserLimit.name]
            : undefined;
        if (budget === undefined) return undefined;
        const maximum = input[budget];
        return parseLimitConstraint(
          OPERATION,
          "capacity",
          decodeLimit(
            FORMAT,
            `The app is larger than the ${budget} budget of ${String(maximum)}. A partial read cannot show that a manifest is absent, so nothing was reported.`,
            { name: budget, maximum },
            { cause: failed },
          ),
          {
            path: input.path,
            retryable: false,
            limit: privacyManifestBudgetLimit(budget, maximum),
          },
        );
      },
    },
    selected,
  );
