import { intelHexInventorySupportsFlatAddresses } from "./firmware/hexRecords.js";
import { readEvidencePayload } from "./evidenceValidation.js";
import type { EvidenceIntegrityError } from "./evidenceErrors.js";
import { ok, type Result } from "./result.js";
import {
  canBorrowParsedJsonSnapshot,
  immutableJsonSnapshotMember,
} from "./immutableJson.js";
import {
  artifactCrc32PairSchema,
  artifactDfuCrc32PairSchema,
  artifactIntegrityPairOf,
  artifactSha256PairSchema,
  artifactMd5PairSchema,
  artifactSha1PairSchema,
} from "./artifactIntegrity.js";
import { z } from "zod";
import { basename } from "node:path";

import {
  artifactInventoryResultSchema,
  artifactRootOccurrence,
  type ArtifactInventoryResult,
} from "./artifactGraph.js";
import { digestCanonicalValue } from "./canonicalDigest.js";
import { likelyFirmwareMembers } from "./firmware/firmwareArchiveMembers.js";
import { isJavaScriptSourcePath } from "./javascript/javascriptArtifactFiles.js";
import { isJavaScriptApplicationFormat } from "./javascript/javascriptApplicationFormats.js";
import { admitRawBinary } from "./rawBinary.js";
import {
  isStandaloneArtifactFormat,
  type StandaloneArtifactFormat,
} from "./artifactFormatRecognition.js";
import { boundedList } from "./boundedList.js";
import { uniqueSorted } from "./canonicalOrdering.js";
import { jarLookup } from "./java/jarClassSelection.js";
import { isZipJvmArchiveFormat } from "./zipPackageFormat.js";
import {
  evidenceSchema,
  immutableEvidence,
  isImmutableEvidence,
  type Evidence,
} from "./evidence.js";
import { offsetText } from "./firmware/espImageStructures.js";
import type { EspImageMetadata } from "./formatMetadata/firmwareMetadata.js";
import { ARM_M_PROFILE_VECTOR_PREFIX_BYTES } from "./firmware/armMProfileVectorWords.js";
import { ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES } from "./firmware/firmwareArmExceptions.js";
import { jsonValueSchema } from "./jsonValue.js";
import { prefixedDigestSchema } from "./../domain/digests.js";
import { nonEmptyTextSchema } from "./textSchemas.js";

const evidenceIdSchema = prefixedDigestSchema("ev");
const artifactIdSchema = prefixedDigestSchema("art");

const inspectionObservationSchema = z.strictObject({
  observation_id: prefixedDigestSchema("aio"),
  kind: z.enum([
    "root-manifest",
    "integrity",
    "container-header",
    "reconstruction",
  ]),
  subject: nonEmptyTextSchema,
  value: jsonValueSchema,
  evidence_id: evidenceIdSchema,
});

const inspectionHypothesisSchema = z.strictObject({
  hypothesis_id: prefixedDigestSchema("aih"),
  statement: nonEmptyTextSchema,
  confidence: z.enum(["medium", "low"]),
  basis_evidence_ids: z.array(evidenceIdSchema).min(1),
  limitation: nonEmptyTextSchema,
});

const inspectionContradictionBaseSchema = z.strictObject({
  contradiction_id: prefixedDigestSchema("aic"),
  statement: nonEmptyTextSchema,
  occurrence_id: prefixedDigestSchema("occ"),

  evidence_id: evidenceIdSchema,
});

const inspectionContradictionSchema = z.union([
  inspectionContradictionBaseSchema.extend(artifactSha256PairSchema.shape),
  inspectionContradictionBaseSchema.extend(artifactMd5PairSchema.shape),
  inspectionContradictionBaseSchema.extend(artifactSha1PairSchema.shape),
  inspectionContradictionBaseSchema.extend(artifactDfuCrc32PairSchema.shape),
  inspectionContradictionBaseSchema.extend(artifactCrc32PairSchema.shape),
]);

const nextProbeSchema = z.strictObject({
  operation: nonEmptyTextSchema,
  rationale: nonEmptyTextSchema,
  authority: z.enum([
    "artifact-bytes",
    "managed-static-analysis",
    "native-analysis-provider",
    "ast-static-analysis",
  ]),
});

const unexploredBranchSchema = z.strictObject({
  branch_id: prefixedDigestSchema("aib"),
  reason: z.enum(["format-specific-analysis-required", "unknown-format"]),
  detail: nonEmptyTextSchema,
  next_probe: nextProbeSchema.nullable(),
  evidence_id: evidenceIdSchema,
});

const inspectionSubstepFields = {
  substep_id: prefixedDigestSchema("ais"),
  operation: z.literal("inventory_artifact"),
  status: z.literal("completed"),
  evidence_id: evidenceIdSchema,
} as const;

export const artifactInspectionResultSchema = z.strictObject({
  inspection_id: prefixedDigestSchema("ai"),
  subject: z.strictObject({
    manifest_id: prefixedDigestSchema("agm"),
    root_artifact_id: artifactIdSchema,
    root_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    root_format: nonEmptyTextSchema,
  }),
  substeps: z
    .array(
      z.strictObject({
        ...inspectionSubstepFields,
        evidence: evidenceSchema.safeExtend({
          operation: z.literal("inventory_artifact"),
          normalized_result: artifactInventoryResultSchema,
        }),
      }),
    )
    .min(1),
  observations: z.array(inspectionObservationSchema),
  hypotheses: z.array(inspectionHypothesisSchema),
  contradictions: z.array(inspectionContradictionSchema),
  unexplored_branches: z.array(unexploredBranchSchema),
  next_probes: z.array(nextProbeSchema),
  coverage: z.strictObject({
    status: z.enum(["complete-within-substeps", "partial", "truncated"]),
    substeps_completed: z.int().min(1),
    observations_retained: z.int().min(0),
    observations_omitted: z.int().min(0),
    hypotheses_retained: z.int().min(0),
    hypotheses_omitted: z.int().min(0),
    unexplored_branches_retained: z.int().min(0),
    unexplored_branches_omitted: z.int().min(0),
    next_probes_retained: z.int().min(0),
    next_probes_omitted: z.int().min(0),
  }),
  evidence_links: z.array(evidenceIdSchema).min(1),
  limitations: z.array(nonEmptyTextSchema),
});

export type ArtifactInspectionResult = z.infer<
  typeof artifactInspectionResultSchema
>;

type NativeImageFormat = "pe" | "elf" | "mach-o" | "mach-o-universal";

export interface ArtifactInspectionRootImage {
  readonly format: NativeImageFormat;
  readonly managed?: boolean | undefined;
}

export interface ArtifactInspectionRootPath {
  readonly path: string;
}

export const createArtifactInspection = (
  inventoryInput: unknown,
  rootImage?: ArtifactInspectionRootImage,
  rootPath?: ArtifactInspectionRootPath,
  parsedInventory?: ArtifactInventoryResult,
): ArtifactInspectionResult => {
  const inventoryEvidence = parseInventoryEvidence(inventoryInput);
  const inventory =
    parsedInventory !== undefined &&
    parsedInventory === inventoryEvidence.normalized_result
      ? parsedInventory
      : artifactInventoryResultSchema.parse(
          inventoryEvidence.normalized_result,
        );
  const observations = allObservations(
    inventory,
    inventoryEvidence.evidence_id,
  );
  const hypotheses = allHypotheses(
    inventory,
    inventoryEvidence.evidence_id,
    rootImage,
  );
  const nextProbes = probesFor(inventory, rootImage, rootPath);
  const branches = allUnexploredBranches(
    inventory,
    inventoryEvidence.evidence_id,
    nextProbes,
  );
  const semantic = {
    subject: {
      manifest_id: inventory.manifest.manifest_id,
      root_artifact_id: inventory.manifest.root_artifact_id,
      root_sha256: inventory.manifest.root_sha256,
      root_format: inventory.manifest.root_format,
    },
    substeps: [
      {
        substep_id: `ais_${digestCanonicalValue(
          {
            operation: "inventory_artifact",
            evidence_id: inventoryEvidence.evidence_id,
          },
          "Artifact inspection",
        )}`,
        operation: "inventory_artifact" as const,
        status: "completed" as const,
        evidence_id: inventoryEvidence.evidence_id,
        evidence: inventoryEvidence,
      },
    ],
    observations,
    hypotheses,
    contradictions: contradictions(inventory, inventoryEvidence.evidence_id),
    unexplored_branches: branches,
    next_probes: nextProbes,
    coverage: {
      status:
        inventory.coverage.status === "complete"
          ? "complete-within-substeps"
          : "partial",
      substeps_completed: 1 as const,
      observations_retained: observations.length,
      observations_omitted: 0,
      hypotheses_retained: hypotheses.length,
      hypotheses_omitted: 0,
      unexplored_branches_retained: branches.length,
      unexplored_branches_omitted: 0,
      next_probes_retained: nextProbes.length,
      next_probes_omitted: 0,
    },
    evidence_links: [inventoryEvidence.evidence_id],
    limitations: uniqueSorted([
      ...inventory.limitations,
      "Inspection derives bounded static hypotheses and next probes; it does not execute the artifact or claim format-specific semantics.",
    ]),
  };
  return constructedInspectionSchema.parse({
    ...semantic,
    inspection_id: `ai_${digestCanonicalValue(semantic, "Artifact inspection")}`,
  });
};

const constructedInspectionSchema = artifactInspectionResultSchema.safeExtend({
  substeps: z
    .array(
      z.strictObject({
        ...inspectionSubstepFields,
        evidence: z.custom<
          z.infer<
            typeof artifactInspectionResultSchema
          >["substeps"][number]["evidence"]
        >(
          (value) =>
            isImmutableEvidence(value as Evidence) &&
            (value as Evidence).operation === "inventory_artifact",
          "Expected the sealed inventory_artifact Evidence",
        ),
      }),
    )
    .min(1),
});

const parseInventoryEvidence = (input: unknown): Evidence => {
  const evidence = immutableEvidence(input);
  if (evidence.operation !== "inventory_artifact")
    throw new TypeError(
      "Artifact inspection substep requires inventory_artifact Evidence",
    );
  return evidence;
};

const allObservations = (
  inventory: ArtifactInventoryResult,
  evidenceId: string,
): ArtifactInspectionResult["observations"] => [
  observation(
    "root-manifest",
    inventory.manifest.root_artifact_id,
    inventory.manifest,
    evidenceId,
  ),
  ...inventory.integrity_contradictions.map((value) =>
    observation("integrity", value.contradiction_id, value, evidenceId),
  ),
  ...(inventory.ines === undefined
    ? []
    : [
        observation(
          "container-header",
          inventory.manifest.root_artifact_id,
          inventory.ines.header,
          evidenceId,
        ),
        observation(
          "reconstruction",
          inventory.manifest.root_artifact_id,
          inventory.ines.reconstruction,
          evidenceId,
        ),
      ]),
];

const observation = (
  kind: ArtifactInspectionResult["observations"][number]["kind"],
  subject: string,
  value: unknown,
  evidenceId: string,
): ArtifactInspectionResult["observations"][number] => {
  const semantic = {
    kind,
    subject,
    value: jsonValueSchema.parse(value),
    evidence_id: evidenceId,
  };
  return {
    observation_id: `aio_${digestCanonicalValue(semantic, "Artifact inspection")}`,
    ...semantic,
  };
};

const allHypotheses = (
  inventory: ArtifactInventoryResult,
  evidenceId: string,
  rootImage: ArtifactInspectionRootImage | undefined,
): ArtifactInspectionResult["hypotheses"] => {
  const statements =
    inventory.manifest.root_format === "pe" && rootImage?.managed === undefined
      ? [
          "The PE artifact may contain managed CLI metadata or native code; inventory bytes alone do not distinguish them.",
        ]
      : ["asar", "javascript-bundle"].includes(inventory.manifest.root_format)
        ? [
            "The artifact may contain a recoverable JavaScript application graph.",
          ]
        : [];
  return statements.map((statement) => {
    const semantic = {
      statement,
      confidence: "low" as const,
      basis_evidence_ids: [evidenceId],
      limitation:
        "Format classification proposes a bounded follow-up; it is not semantic proof.",
    };
    return {
      hypothesis_id: `aih_${digestCanonicalValue(semantic, "Artifact inspection")}`,
      ...semantic,
    };
  });
};

const contradictions = (
  inventory: ArtifactInventoryResult,
  evidenceId: string,
): ArtifactInspectionResult["contradictions"] =>
  inventory.integrity_contradictions.map((value) => {
    const semantic = {
      statement:
        value.logical_path === "."
          ? "The container's declared integrity contradicts its observed bytes."
          : "signing_explanation" in value &&
              value.signing_explanation !== undefined
            ? `Declared integrity for ${value.logical_path} contradicts observed bytes; removing the Authenticode certificate table restores the declared SHA-256.`
            : `Declared integrity for ${value.logical_path} contradicts observed bytes.`,
      occurrence_id: value.occurrence_id,
      ...artifactIntegrityPairOf(value),
      evidence_id: evidenceId,
    };
    return {
      contradiction_id: `aic_${digestCanonicalValue(semantic, "Artifact inspection")}`,
      ...semantic,
    };
  });

const probesFor = (
  inventory: ArtifactInventoryResult,
  rootImage: ArtifactInspectionRootImage | undefined,
  rootPath: ArtifactInspectionRootPath | undefined,
): ArtifactInspectionResult["next_probes"] => {
  const probes = uniqueOperations([
    ...formatProbes(inventory, rootImage, rootPath),
    ...(rootImage === undefined ||
    rootImage.format === inventory.manifest.root_format
      ? []
      : nativeImageProbes(rootImage)),
  ]);
  return [
    ...probes.filter(
      ({ authority }) => authority !== "native-analysis-provider",
    ),
    ...probes.filter(
      ({ authority }) => authority === "native-analysis-provider",
    ),
  ];
};

const uniqueOperations = (
  probes: ArtifactInspectionResult["next_probes"],
): ArtifactInspectionResult["next_probes"] =>
  probes.filter(
    (probe, index) =>
      probes.findIndex(({ operation }) => operation === probe.operation) ===
      index,
  );

const formatProbes = (
  inventory: ArtifactInventoryResult,
  rootImage: ArtifactInspectionRootImage | undefined,
  rootPath: ArtifactInspectionRootPath | undefined,
): ArtifactInspectionResult["next_probes"] => {
  const format = inventory.manifest.root_format;
  if (format === "node-sea")
    return inventory.occurrences.some(
      (row) =>
        row.format_metadata?.kind === "node-sea-entry" &&
        row.format_metadata.role === "main-script" &&
        isJavaScriptSourcePath(row.logical_path),
    )
      ? [
          {
            operation: "analyze_javascript_application",
            rationale:
              "Extract the SEA main script with extract_artifact, then analyze the extracted JavaScript application.",
            authority: "ast-static-analysis",
          },
        ]
      : [];
  if (
    format === "intel-hex" ||
    format === "srec" ||
    format === "uf2" ||
    format === "dfuse"
  )
    return inventory.occurrences.some(
      (row) =>
        row.format_metadata?.kind === "hex-record-region" ||
        row.format_metadata?.kind === "uf2-region" ||
        row.format_metadata?.kind === "dfuse-element",
    )
      ? [
          extractionProbe(
            "Select the region with occurrence_ids. It may contain only data. " +
              "For suspected code, try inspect_firmware_architecture_candidates on the extracted file. Confirm the CPU and addresses from device or build information. " +
              "Use the default raw-binary mapping only for a confirmed code entry at offset zero. For Cortex-M, set architecture_variant and base_address. Omit entry_point to derive Reset from a known vector table.",
          ),
          ...(format === "intel-hex" ? intelHexProgramProbes(inventory) : []),
        ]
      : [];
  if (format === "bflt") return bfltProbes(inventory);
  if (format === "esp-image" || format === "esp-flash-image")
    return espImageProbes(inventory);
  if (format === "zip" || isZipJvmArchiveFormat(format))
    return format === "zip"
      ? [...zipPackageProbes(inventory), ...firmwareProbes(inventory)]
      : zipPackageProbes(inventory);
  if (format === "tar") return firmwareProbes(inventory);
  if (format === "fit") return fitProbes(inventory);
  if (
    format === "swf" &&
    inventory.occurrences.some(
      (row) =>
        row.format_metadata?.kind === "swf-binary-data" &&
        row.format_metadata.nested_swf_signature !== null,
    )
  )
    return [
      extractionProbe(
        "Extract a selected binary-data member, then inspect it separately to validate its embedded SWF signature.",
      ),
    ];
  if (format === "mcuboot") {
    const rootMeta = artifactRootOccurrence(inventory)?.format_metadata;
    const uncompressed = rootMeta?.kind === "mcuboot" && !rootMeta.compressed;
    return uncompressed &&
      inventory.occurrences.some(
        (row) =>
          row.format_metadata?.kind === "mcuboot-entry" &&
          row.format_metadata.role === "payload" &&
          !row.encrypted,
      )
      ? [
          {
            operation: "open_binary",
            rationale:
              'Extract payload.bin with extract_artifact, then open it as raw-binary (for ARM Cortex-M firmware, supply architecture: "arm", architecture_variant, and base_address set to ih_load_addr when ram-load is set or slot_base + header_size for XIP).',
            authority: "native-analysis-provider",
          },
        ]
      : [];
  }
  if (format === "dotnet-resources") return dotnetResourcesProbes(inventory);
  if (format === "android-dtbo") return androidDtboProbes(inventory);
  if (format === "directory") return directoryProbes(inventory);
  if (format === "pe")
    return nativeImageProbes({ format, managed: rootImage?.managed });
  const manifest = cargoManifestProbe(format, rootPath);
  if (manifest !== undefined) return [manifest];
  return probesForFormat(format);
};

const CARGO_MANIFEST_FILE_NAME = "cargo.toml";

const cargoManifestProbe = (
  format: ArtifactInventoryResult["manifest"]["root_format"],
  rootPath: ArtifactInspectionRootPath | undefined,
): ArtifactInspectionResult["next_probes"][number] | undefined => {
  if (format !== "file" && format !== "unknown") return undefined;
  if (rootPath === undefined) return undefined;
  if (basename(rootPath.path).toLowerCase() !== CARGO_MANIFEST_FILE_NAME)
    return undefined;
  return {
    operation: "inspect_cargo_manifest",
    rationale:
      "Read this Cargo.toml with inspect_cargo_manifest: declarations are inventoried offline and no build, registry or network request runs.",
    authority: "artifact-bytes",
  };
};

const INTEL_HEX_PROGRAM_SUGGESTED_TABLES = 3;

const alignedVectorPrefixes = (
  inventory: ArtifactInventoryResult,
): readonly { readonly address: number; readonly startsRegion: boolean }[] =>
  inventory.occurrences.flatMap(({ format_metadata: region }) => {
    if (region?.kind !== "hex-record-region") return [];
    const { start_address: start, end_address: end } = region;
    const address =
      Math.ceil(start / ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES) *
      ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES;
    return address + ARM_M_PROFILE_VECTOR_PREFIX_BYTES - 1 <= end
      ? [{ address, startsRegion: address === start }]
      : [];
  });

const vectorTableSuggestion = (
  tables: ReturnType<typeof alignedVectorPrefixes>,
): string => {
  const { items, omitted } = boundedList(
    tables.filter(({ startsRegion }) => startsRegion),
    INTEL_HEX_PROGRAM_SUGGESTED_TABLES,
  );
  const starts = items.map(({ address }) => offsetText(address));
  const rest = omitted === 0 ? "" : `, then ${String(omitted)} later starts`;
  return starts.length === 0
    ? ""
    : `The table is often at the start of a region. If its address is unknown, try ${starts.join(", then ")}${rest}. REA refuses an address whose Reset word does not lead to an instruction in the file. `;
};

const intelHexProgramProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => {
  const root = artifactRootOccurrence(inventory)?.format_metadata;
  if (
    inventory.coverage.status !== "complete" ||
    root?.kind !== "hex-records" ||
    !intelHexInventorySupportsFlatAddresses(root) ||
    root.region_count < 2
  )
    return [];

  const tables = alignedVectorPrefixes(inventory);
  return tables.length > 0
    ? [
        {
          operation: "open_binary",
          rationale:
            "To follow Cortex-M startup across regions with Ghidra 12.2 on Linux or macOS, find the architecture variant from the device's chip. Ask the caller which device the file is for if unknown. " +
            "If they choose Ghidra, open the original file with provider_id ghidra, format intel-hex-program, architecture arm, and that architecture_variant. " +
            "Supply an explicit vector_table_address and omit base_address and entry_point. " +
            vectorTableSuggestion(tables) +
            "Use inspect_native_load_image to check the mapping and find where Reset starts (entry.address) for that table.",
          authority: "native-analysis-provider",
        },
      ]
    : [];
};

const dotnetResourcesProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => [
  extractionProbe(
    "Extract selected resources by occurrence ID into a fresh owned directory, then inspect each separately; serialized objects stay as stored bytes.",
  ),
  ...(inventory.occurrences.some(
    ({ logical_path, entry_kind }) =>
      entry_kind === "file" && logical_path.toLowerCase().endsWith(".baml"),
  )
    ? [
        {
          operation: "inspect_baml",
          rationale:
            "Extract a .baml member, then decode its element tree, names, bindings and resource references without loading WPF.",
          authority: "artifact-bytes" as const,
        },
      ]
    : []),
];

const bfltProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => {
  const root = artifactRootOccurrence(inventory)?.format_metadata;
  const text = inventory.occurrences.some(
    (row) =>
      row.format_metadata?.kind === "bflt-segment" &&
      row.format_metadata.segment === "text",
  );
  if (root?.kind !== "bflt" || !text) return [];
  const entryOffset = offsetText(root.entry);
  return [
    {
      operation: "open_binary",
      rationale: `Extract text.bin with extract_artifact (the bFLT header names no CPU; relocations are not applied). For ARM M-profile (Cortex-M) targets, open it with format raw-binary, architecture arm, an architecture_variant, base_address set to a chosen load base and entry_point set to that base plus ${entryOffset}. For other CPUs, raw-binary maps file offset 0 at entry_point and starts analysis there, which is the bFLT header, not code; the program entry is the chosen base plus ${entryOffset}, so code starts there.`,
      authority: "native-analysis-provider",
    },
  ];
};

const jvmExtractionHint = (inventory: ArtifactInventoryResult): string => {
  if (inventory.manifest.root_format !== "jar")
    return "Use occurrence_ids to extract a class or embedded archive, then open the extracted file separately.";
  const { storedName } = jarLookup(inventory);
  const hasClassFile = inventory.occurrences.some(
    (row) => row.entry_kind === "file" && storedName(row)?.endsWith(".class"),
  );
  return hasClassFile
    ? 'Use jar_class with one or more JVM internal names and a Java release, for example {"internal_name":"app/Main","java_release":17}, or use occurrence_ids for exact stored files. Open the extracted file separately.'
    : "Use occurrence_ids from the inventory to extract files, then open each extracted file separately.";
};

const zipPackageProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => {
  const probes: ArtifactInspectionResult["next_probes"] = [];
  if (
    inventory.occurrences.some(
      ({ logical_path, entry_kind }) =>
        logical_path === "extension.vsixmanifest" && entry_kind === "file",
    )
  )
    probes.push({
      operation: "inspect_vsix_package",
      rationale:
        "Decode the VS Code extension manifests, activation events and native members without installing or running the extension.",
      authority: "artifact-bytes",
    });
  const format = inventory.manifest.root_format;
  if (
    isZipJvmArchiveFormat(format) &&
    inventory.coverage.status === "complete" &&
    inventory.occurrences.some(
      (row) => row.parent_occurrence_id !== null && row.entry_kind === "file",
    )
  )
    probes.push(extractionProbe(jvmExtractionHint(inventory)));
  return probes;
};

const firmwareProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => {
  const { named, largestExtractable } = likelyFirmwareMembers(inventory);
  if (named.items.length === 0) return [];
  const names = [
    ...named.items.map(({ logical_path: path }) =>
      JSON.stringify(basename(path)),
    ),
    ...(named.omitted === 0 ? [] : [`${String(named.omitted)} more`]),
  ].join(", ");
  return [
    {
      operation: "extract_firmware",
      rationale: `If this is a device update, such as one for a router or camera, unpack the original file. ${names} may be the firmware. Unblob opens the layers inside it, such as a compressed file system, and returns the programs it finds. Needs Linux and Unblob.`,
      authority: "artifact-bytes",
    },
    ...(largestExtractable === undefined
      ? []
      : [
          extractionProbe(
            `Without Unblob, or for a small chip's program, extract occurrence ${largestExtractable.occurrence_id} on its own, then use inspect_artifact on that file.`,
          ),
        ]),
  ];
};

const hasBuildDigest = (image: EspImageMetadata | null): boolean => {
  const descriptor = image?.descriptor;
  return (
    descriptor?.kind === "app" &&
    descriptor.app_elf_sha256 !== null &&
    descriptor.app_elf_sha256 !== "0".repeat(64)
  );
};

const espImageProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => {
  const root = artifactRootOccurrence(inventory)?.format_metadata;
  if (root?.kind !== "esp-image" && root?.kind !== "esp-flash-image") return [];
  if (root.kind === "esp-flash-image") {
    const nvs = espNvsProbes(inventory);
    return root.apps.some(({ facts }) => hasBuildDigest(facts.image))
      ? [...nvs, espBuildProbe]
      : nvs;
  }
  const dump = root.flash_dump;
  if (dump === null) return hasBuildDigest(root) ? [espBuildProbe] : [];
  const offset = offsetText(dump.flash_offset);
  return [
    {
      operation: "open_binary",
      rationale: `Reopen the file with format esp-flash-image and flash_offset ${offset}, then inspect_artifact: it is a flash dump read from flash ${offset}, with a partition table at file offset ${offsetText(dump.table_file_offset)}.`,
      authority: "artifact-bytes",
    },
  ];
};

const espBuildProbe: ArtifactInspectionResult["next_probes"][number] = {
  operation: "inspect_artifact",
  rationale:
    "Skip this step unless you have the build ELF. Supply its absolute path. Compare the ELF result's subject.identity.sha256 with the app's app_elf_sha256. Even if they match, check addresses and bytes before using symbols.",
  authority: "artifact-bytes",
};

const espNvsProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => {
  const nvs = inventory.occurrences.find(
    (row) =>
      row.artifact_format === "esp-nvs" ||
      (row.format_metadata?.kind === "esp-flash-partition" &&
        row.format_metadata.type_name === "data" &&
        row.format_metadata.subtype_name === "nvs" &&
        (row.format_metadata.written_bytes ?? 0) > 0 &&
        row.source_location !== null &&
        row.source_location.length >= 4096),
  );
  if (nvs === undefined) return [];
  const loc = nvs.source_location;
  const rationale =
    loc !== null &&
    loc.offset % 4096 === 0 &&
    loc.length >= 4096 &&
    loc.length % 4096 === 0
      ? `Decode ${JSON.stringify(nvs.logical_path)} with inspect_esp_nvs using partition_offset ${String(loc.offset)} and partition_bytes ${String(loc.length)}, or extract_artifact first.`
      : `Extract ${JSON.stringify(nvs.logical_path)} with extract_artifact, then decode it with inspect_esp_nvs.`;
  return [
    {
      operation: "inspect_esp_nvs",
      rationale,
      authority: "artifact-bytes",
    },
  ];
};

const fitProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => {
  const images = inventory.occurrences.flatMap((row) =>
    row.format_metadata?.kind === "fit-image" &&
    row.format_metadata.compression === "none" &&
    row.format_metadata.cipher_present === false
      ? [{ row, image: row.format_metadata }]
      : [],
  );
  let rawProbe: ArtifactInspectionResult["next_probes"][number] | undefined;
  for (const { row, image } of images) {
    if (row.declared_size === null) continue;
    if (image.entry !== null && image.entry !== image.load) continue;
    if (image.unreadable_fields.includes("entry")) continue;
    const admitted = admitRawBinary({
      architecture: image.arch,
      entryPoint: image.load,
      fileBytes: row.declared_size,
    });
    if (!admitted.ok || "admit" in admitted.value) continue;
    rawProbe = {
      operation: "open_binary",
      rationale: `Extract ${JSON.stringify(row.logical_path)} with extract_artifact, then open those uncompressed, unciphered bytes with format raw-binary, architecture ${admitted.value.architecture} and entry_point ${admitted.value.load.entryPoint}. This maps offset 0 and seeds analysis at that address; the declared entry is absent or equal to load.`,
      authority: "native-analysis-provider",
    };
    break;
  }
  return [
    ...(images.some(({ image }) => image.type === "flat_dt")
      ? [
          {
            operation: "inspect_devicetree",
            rationale:
              "Extract images with extract_artifact, then inspect uncompressed, unciphered flat_dt images with inspect_devicetree.",
            authority: "artifact-bytes" as const,
          },
        ]
      : []),
    ...(rawProbe === undefined ? [] : [rawProbe]),
  ];
};

const androidDtboProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => {
  const entries = inventory.occurrences.flatMap((row) =>
    row.format_metadata?.kind === "android-dtbo-entry"
      ? [{ row, entry: row.format_metadata }]
      : [],
  );
  if (entries.length === 0) return [];
  const probes: ArtifactInspectionResult["next_probes"][number][] = [
    extractionProbe(
      "Extract DTBO entry payloads with extract_artifact into a fresh owned directory to inspect individual .dtbo blobs or decompress compressed entries separately.",
    ),
  ];
  if (entries.some(({ entry }) => entry.fdt_magic_valid)) {
    probes.push({
      operation: "inspect_devicetree",
      rationale:
        "Extract uncompressed DTBO entries starting with 0xd00dfeed using extract_artifact, then inspect those extracted .dtbo files with inspect_devicetree.",
      authority: "artifact-bytes",
    });
  }
  return probes;
};

const DIRECTORY_MEMBER_FORMATS: readonly ArtifactInventoryResult["manifest"]["root_format"][] =
  [
    "asar",
    "javascript-bundle",
    "hermes-bytecode",
    "mach-o-universal",
    "mach-o",
    "elf",
    "pe",
    "plist",
    "windows-shortcut",
    "jvm-class",
    "sqlite",
    "evtx",
    "nettrace",
    "windows-minidump",
    "python-pyc",
    "delphi-map",
    "maven-pom",
    "openapi-json",
  ];

const directoryProbes = (
  inventory: ArtifactInventoryResult,
): ArtifactInspectionResult["next_probes"] => {
  const present = new Set<ArtifactInventoryResult["manifest"]["root_format"]>();
  let wasmCandidate = false;
  for (const {
    entry_kind,
    artifact_format,
    logical_path,
  } of inventory.occurrences) {
    if (
      entry_kind === "symlink" &&
      isJavaScriptApplicationFormat(artifact_format)
    )
      continue;
    present.add(artifact_format);
    if (
      entry_kind === "file" &&
      artifact_format === "file" &&
      logical_path.toLowerCase().endsWith(".wasm")
    )
      wasmCandidate = true;
  }
  const probes = DIRECTORY_MEMBER_FORMATS.filter((format) =>
    present.has(format),
  ).flatMap(directoryMemberProbes);
  if (wasmCandidate)
    probes.push({
      operation: "inspect_wasm_artifact",
      rationale:
        "Validate and inspect a .wasm file from the directory without executing it. The filename alone does not establish a WebAssembly module.",
      authority: "artifact-bytes",
    });
  return uniqueOperations(probes);
};

const directoryMemberProbes = (
  format: ArtifactInventoryResult["manifest"]["root_format"],
): ArtifactInspectionResult["next_probes"] =>
  format === "hermes-bytecode"
    ? [
        {
          operation: "analyze_javascript_application",
          rationale:
            "Recover the application's JavaScript graph. Hermes bytecode bundles are reported as present but unanalyzed; REA recognizes them and does not decompile them.",
          authority: "ast-static-analysis",
        },
      ]
    : probesForFormat(format);

const probesForFormat = (
  format: ArtifactInventoryResult["manifest"]["root_format"],
): ArtifactInspectionResult["next_probes"] => {
  if (format === "bun-standalone")
    return [
      extractionProbe(
        "Extract the stored module regions into a fresh owned directory, then inspect compatible source separately. Bytecode and source-map regions remain stored evidence; they are not decoded or executed.",
      ),
    ];
  if (format === "deno-standalone")
    return [
      extractionProbe(
        "Extract the stored virtual files into a fresh owned directory, then inspect compatible source separately. Environment-file values and CA certificate bytes remain in local Evidence with their counts and byte lengths, the npm snapshot stays undecoded, and the executable stays unrun.",
      ),
    ];
  if (format === "dotnet-assembly")
    return [
      managedProbe("The PE declares a CLI header; read its managed metadata."),
      extractionProbe(
        "Extract the embedded manifest resources into a fresh owned directory, then inspect each separately; a .resources member is a .NET resource set that inspect_artifact lists by resource name.",
      ),
    ];
  if (format === "dotnet-bundle")
    return [
      extractionProbe(
        "Extract members into a fresh owned directory, then inspect candidate files separately; bundle declarations do not establish their format.",
      ),
    ];
  if (["asar", "javascript-bundle"].includes(format))
    return [
      {
        operation: "analyze_javascript_application",
        rationale:
          "Recover bounded JavaScript modules, source maps, Electron boundaries, and application relationships.",
        authority: "ast-static-analysis",
      },
    ];
  if (
    format === "pe" ||
    format === "elf" ||
    format === "mach-o" ||
    format === "mach-o-universal"
  )
    return nativeImageProbes({ format });
  if (format === "plist")
    return [
      {
        operation: "inspect_plist",
        rationale: "Parse property-list values without executing the artifact.",
        authority: "artifact-bytes",
      },
    ];
  if (
    format === "jvm-class" ||
    format === "uefi" ||
    isStandaloneArtifactFormat(format)
  )
    return [
      {
        ...STANDALONE_FORMAT_READERS[format],
        authority: "artifact-bytes",
      },
    ];
  return [];
};

const STANDALONE_FORMAT_READERS = {
  "jvm-class": {
    operation: "inspect_jvm_members",
    rationale:
      'Open this class with open_binary. Select "fields", "methods" or "interfaces" for declarations, "class_constants" for stored class and array names, or "references" for symbolic member references. Each table includes original byte ranges.',
  },
  evtx: {
    operation: "inspect_evtx_archive",
    rationale:
      "Inventory EVTX file, chunk and record headers without decoding event XML or contacting the source system.",
  },
  nettrace: {
    operation: "inspect_nettrace",
    rationale:
      "List the .NET runtime events recorded in this saved trace, with counts by provider and any events the recorder lost, without contacting a running process.",
  },
  "windows-minidump": {
    operation: "inspect_windows_minidump",
    rationale:
      "List recorded threads, exception details, module names and present memory ranges from this saved dump.",
  },
  uefi: {
    operation: "inspect_uefi_firmware",
    rationale:
      "Map firmware volumes, FFS files, sections and compression without execution.",
  },
  sqlite: {
    operation: "inspect_sqlite_database",
    rationale:
      "Read the schema, tables and rows from a read-only snapshot of the database.",
  },
  "windows-shortcut": {
    operation: "inspect_windows_shortcut",
    rationale:
      "Read the Shell Link target, arguments and ExtraData without resolving or executing it.",
  },
  baml: {
    operation: "inspect_baml",
    rationale:
      "Decode the compiled XAML element tree, names, bindings and resource references without loading WPF.",
  },
  "python-pyc": {
    operation: "inspect_python_pyc",
    rationale:
      "Decode the pyc header and marshalled code objects without importing or running them.",
  },
  "maven-pom": {
    operation: "inspect_maven_gradle_metadata",
    rationale:
      "Read the Maven project coordinates and declared dependencies without resolving or building the project.",
  },
  "openapi-json": {
    operation: "inspect_api_contract",
    rationale:
      "List OpenAPI methods, paths and operation IDs without sending requests.",
  },
  "delphi-map": {
    operation: "inspect_delphi_map",
    rationale:
      "Look up recorded public symbols, source lines, and detailed segments by MAP coordinate.",
  },
  devicetree: {
    operation: "inspect_devicetree",
    rationale:
      "Decode the flattened devicetree header, reservations and node tree.",
  },
  "esp-nvs": {
    operation: "inspect_esp_nvs",
    rationale:
      "Decode ESP-IDF Non-Volatile Storage pages, CRC32 checksums, namespaces, keys and values without executing code.",
  },
  deb: {
    operation: "inspect_deb_package",
    rationale:
      "Read the ar container, control metadata, maintainer scripts and data.tar inventory without installing or executing the package.",
  },
  "labview-rsrc": {
    operation: "inspect_labview_artifact",
    rationale:
      "Inventory RSRC blocks, section codings and heap presence without executing the artifact.",
  },
} as const satisfies Record<
  "jvm-class" | "uefi" | StandaloneArtifactFormat,
  { readonly operation: string; readonly rationale: string }
>;

const STATIC_READER_RATIONALE =
  "Execution-free header read of the native image; no deep provider.";

const staticReaders = (
  operations: readonly string[],
): ArtifactInspectionResult["next_probes"] =>
  operations.map((operation) => ({
    operation,
    rationale: STATIC_READER_RATIONALE,
    authority: "artifact-bytes",
  }));

const STATIC_READERS: Readonly<Record<NativeImageFormat, readonly string[]>> = {
  pe: [
    "inspect_pe_imports",
    "inspect_native_exports",
    "inspect_pe_load_config",
    "inspect_pe_resources",
    "inspect_binary_hardening",
    "audit_release_exposure",
  ],
  elf: [
    "inspect_elf_dependencies",
    "inspect_native_exports",
    "inspect_binary_hardening",
    "audit_release_exposure",
  ],
  "mach-o": [
    "inspect_macho",
    "inspect_signature",
    "inspect_binary_hardening",
    "audit_release_exposure",
  ],
  "mach-o-universal": [
    "inspect_macho",
    "inspect_signature",
    "inspect_binary_hardening",
    "audit_release_exposure",
  ],
};

const extractionProbe = (
  rationale: string,
): ArtifactInspectionResult["next_probes"][number] => ({
  operation: "extract_artifact",
  rationale,
  authority: "artifact-bytes",
});

const managedProbe = (
  rationale: string,
): ArtifactInspectionResult["next_probes"][number] => ({
  operation: "inspect_managed_artifact",
  rationale,
  authority: "managed-static-analysis",
});

const nativeImageProbes = ({
  format,
  managed,
}: {
  readonly format: NativeImageFormat;
  readonly managed?: boolean | undefined;
}): ArtifactInspectionResult["next_probes"] => [
  ...(format === "pe" && managed === true
    ? [managedProbe("The PE declares a CLI header; read its managed metadata.")]
    : []),
  ...staticReaders(STATIC_READERS[format]),
  ...(format === "pe" && managed === undefined
    ? [
        managedProbe(
          "Only if the PE declares a CLI header (data directory 14).",
        ),
      ]
    : []),
  {
    operation: "open_binary",
    rationale: deepNativeRationale(format, managed),
    authority: "native-analysis-provider",
  },
];

const MANAGED_NATIVE_BOUNDARY =
  "only when managed inspection reports a native or mixed boundary";

const deepNativeRationale = (
  format: NativeImageFormat,
  managed: boolean | undefined,
): string => {
  if (format !== "pe" || managed === false)
    return "Bind a deep native provider for function-level analysis.";
  if (managed) return `Bind a deep native provider ${MANAGED_NATIVE_BOUNDARY}.`;
  return `Bind a deep native provider for function-level analysis; if the PE declares a CLI header, ${MANAGED_NATIVE_BOUNDARY}.`;
};

const allUnexploredBranches = (
  inventory: ArtifactInventoryResult,
  evidenceId: string,
  nextProbes: ArtifactInspectionResult["next_probes"],
): ArtifactInspectionResult["unexplored_branches"] => {
  const branches: ArtifactInspectionResult["unexplored_branches"] = [];
  branches.push(
    ...nextProbes.map((probe) =>
      branch(
        "format-specific-analysis-required",
        probe.operation === "inspect_artifact"
          ? "This inspection covered only the selected input."
          : `${probe.operation} was not run by provider-neutral artifact inspection.`,
        probe,
        evidenceId,
      ),
    ),
  );
  if (inventory.manifest.root_format === "unknown")
    branches.push(
      branch(
        "unknown-format",
        "Artifact bytes did not match an admitted format classifier.",
        null,
        evidenceId,
      ),
    );
  return branches;
};

const branch = (
  reason: ArtifactInspectionResult["unexplored_branches"][number]["reason"],
  detail: string,
  nextProbe: ArtifactInspectionResult["next_probes"][number] | null,
  evidenceId: string,
): ArtifactInspectionResult["unexplored_branches"][number] => {
  const semantic = {
    reason,
    detail,
    next_probe: nextProbe,
    evidence_id: evidenceId,
  };
  return {
    branch_id: `aib_${digestCanonicalValue(semantic, "Artifact inspection")}`,
    ...semantic,
  };
};

export const artifactInspectionSources = (
  inspection: ArtifactInspectionResult,
): readonly Evidence[] => {
  const substeps = immutableJsonSnapshotMember(inspection, "substeps");
  return Object.freeze(
    inspection.substeps.map((step, index) => {
      const ownedStep = immutableJsonSnapshotMember(substeps, String(index));
      immutableJsonSnapshotMember(ownedStep, "evidence");
      return step.evidence;
    }),
  );
};

const validatedInspectionSnapshots = new WeakSet<object>();

const isValidatedInspectionSnapshot = (
  value: unknown,
): value is ArtifactInspectionResult =>
  typeof value === "object" &&
  value !== null &&
  validatedInspectionSnapshots.has(value);

const borrowValidatedInspection = (
  input: unknown,
  parsed: ArtifactInspectionResult,
): ArtifactInspectionResult => {
  if (!canBorrowParsedJsonSnapshot(input, parsed)) return parsed;
  validatedInspectionSnapshots.add(input);
  return input;
};

export const parseArtifactInspectionResult = (
  input: unknown,
): ArtifactInspectionResult =>
  isValidatedInspectionSnapshot(input)
    ? input
    : borrowValidatedInspection(
        input,
        artifactInspectionResultSchema.parse(input),
      );

export const readArtifactInspectionSources = (
  evidence: Evidence,
): Result<readonly Evidence[], EvidenceIntegrityError> => {
  const result =
    immutableJsonSnapshotMember(evidence, "normalized_result") ??
    evidence.normalized_result;
  if (isValidatedInspectionSnapshot(result))
    return ok(artifactInspectionSources(result));
  const parsed = readEvidencePayload(artifactInspectionResultSchema, result);
  return parsed.ok
    ? ok(
        artifactInspectionSources(
          borrowValidatedInspection(result, parsed.value),
        ),
      )
    : parsed;
};
