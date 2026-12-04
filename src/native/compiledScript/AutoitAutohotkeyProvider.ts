import {
  maxFileBytesReadBudget,
  PE_FILE_CEILING_BYTES,
} from "../../domain/artifactReadBudget.js";
import {
  artifactFileCeilingConstraint,
  artifactFilePrimaryFacts,
  artifactParseFailure,
  artifactReadBudgetConstraint,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  closeArtifactResources,
  projectStableArtifactFailure,
  withStableArtifactHandle,
} from "../../resources/index.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import { AUTOIT_AUTOHOTKEY_PROVIDER } from "../../domain/investigationProviders.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import {
  MAX_INSPECT_PE_FILE_BYTES,
  peResourceEntryLimit,
} from "../../domain/native/peResources.js";
import { peResourceLimitBoundary } from "../../domain/pe/peResourceInventory.js";
import { err, ok } from "../../domain/result.js";
import {
  readPeImageFromReader,
  type PeImageSection,
} from "../../domain/native/peImage.js";
import { computePeOverlay } from "../../domain/native/peOverlay.js";
import { locatePeResourcePayloads } from "../../domain/pe/peResourceLayout.js";
import { binaryMetadataArchitecture } from "../../domain/binaryMetadataArchitecture.js";
import {
  AU3_CONTAINER_HEADER_BYTES,
  AUTOHOTKEY_COMPILER_PROBE_BYTES,
  AUTOHOTKEY_SCRIPT_RESOURCE_ID,
  AUTOHOTKEY_SCRIPT_RESOURCE_NAME,
  AUTOHOTKEY_TEXT_JSON_CODE_UNITS,
  AUTOIT_SCRIPT_RESOURCE_NAME,
  autoitAutohotkeySchema,
  classifyCompiledScript,
  PACKER_SECTION_NAMES,
  readAu3Subtype,
  readAutohotkeyCompilerVersion,
  readAutohotkeyScript,
  RT_RCDATA,
  type AutohotkeyScript,
  type AutoitAutohotkeyReport,
  type AutoitContainer,
  type InspectAutoitAutohotkeyInput,
} from "../../domain/native/autoitAutohotkey.js";
import { jsonStringCodeUnits } from "../../domain/jsonSerialization.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

const OPERATION = "inspect_autoit_autohotkey";
const HEADER_PREFIX_BYTES = 4096;
const PACKER_SECTIONS: ReadonlySet<string> = new Set(PACKER_SECTION_NAMES);

const LIMITATIONS = [
  "AutoHotkey scripts are read from the RT_RCDATA resource Ahk2Exe writes (named >AUTOHOTKEY SCRIPT<, or ID 1 when it starts with Ahk2Exe's ; <COMPILER: vX> line). Scripts compiled before Ahk2Exe stored plain text, and scripts added by other tools, are not recognized.",
  "AutoIt is identified from the AU3 container in the RT_RCDATA SCRIPT resource, at the start of the PE overlay, or at the start of an .a3x file. The container's script is encrypted and compressed by the compiler and is not decrypted or decompiled.",
  "A UPX- or MPRESS-packed image keeps its resources compressed; unpack it before inspection. The executable is not run.",
] as const;

type Source = {
  readonly size: number;
  readonly prefix: Buffer;
  readRange(offset: number, length: number): Promise<Buffer>;
};

/** Portable reader for Ahk2Exe and Aut2Exe payloads, without executing the image. */
export class AutoitAutohotkeyProvider {
  readonly identity = AUTOIT_AUTOHOTKEY_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      AUTOIT_AUTOHOTKEY_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectAutoitAutohotkeyInput,
    options?: ExecutionOptions,
  ) {
    let completed: AutoitAutohotkeyReport | undefined;
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return ok(
        await this.#resources.run(async () =>
          withStableArtifactHandle<AutoitAutohotkeyReport>(
            input.path,
            PE_FILE_CEILING_BYTES,
            {
              readBudget: maxFileBytesReadBudget(
                input.max_file_bytes,
                MAX_INSPECT_PE_FILE_BYTES,
              ),
              retainBytes: (size) => Math.min(size, HEADER_PREFIX_BYTES),
              signal: options?.signal,
              resourceScope: this.#resources,
              onIdentity: (identity) => {
                observed = identity;
              },
              onVerifiedResult: (value) => {
                completed = value;
              },
            },
            async (handle) => {
              try {
                const report = await inspectSource(
                  handle,
                  {
                    path: input.path,
                    sha256: handle.sha256,
                    bytes: handle.size,
                  },
                  input,
                  options?.signal,
                );
                return autoitAutohotkeySchema.parse(report);
              } catch (cause) {
                if (
                  isParseLimit(cause, "pe") &&
                  !Object.is(cause, options?.signal?.reason)
                )
                  throw cause;
                throw artifactParseFailure(cause, options?.signal);
              }
            },
          ),
        ),
      );
    } catch (cause) {
      return err(autoitAutohotkeyFailure(cause, input, observed, completed));
    }
  }
}

const inspectSource = async (
  source: Source,
  artifact: AutoitAutohotkeyReport["artifact"],
  input: InspectAutoitAutohotkeyInput,
  signal: AbortSignal | undefined,
): Promise<AutoitAutohotkeyReport> => {
  signal?.throwIfAborted();
  const leading = readAu3Subtype(source.prefix);
  if (leading !== undefined)
    return finish({
      artifact,
      format: "a3x",
      architecture: null,
      autohotkey_scripts: [],
      autoit_containers: [
        { location: "file-start", offset: 0, bytes: source.size, ...leading },
      ],
      packer_sections: [],
    });
  const image = await readPeImageFromReader(source, "headers");
  const sections: readonly PeImageSection[] = image.sections;
  const read = (offset: number, length: number) =>
    source.readRange(offset, length);
  const locate = (name: string | number) =>
    locatePeResourcePayloads(
      source.prefix,
      source.size,
      read,
      RT_RCDATA,
      name,
      input.max_entries,
      "complete",
    );

  const scripts: AutohotkeyScript[] = [];
  // All kept text shares one Evidence record, so later scripts get what is left.
  let remainingTextCodeUnits = AUTOHOTKEY_TEXT_JSON_CODE_UNITS;
  for (const key of [
    AUTOHOTKEY_SCRIPT_RESOURCE_NAME,
    AUTOHOTKEY_SCRIPT_RESOURCE_ID,
  ] as const) {
    for (const range of await locate(key)) {
      signal?.throwIfAborted();
      // ID 1 is a common resource ID; only Ahk2Exe's first line ties it to
      // AutoHotkey, so an unrelated payload is ruled out before it is read.
      if (
        typeof key === "number" &&
        readAutohotkeyCompilerVersion(
          await source.readRange(
            range.offset,
            Math.min(range.bytes, AUTOHOTKEY_COMPILER_PROBE_BYTES),
          ),
        ) === null
      )
        continue;
      const bytes = await source.readRange(range.offset, range.bytes);
      const facts = readAutohotkeyScript(bytes, remainingTextCodeUnits);
      if (facts.text !== null)
        remainingTextCodeUnits -= jsonStringCodeUnits(facts.text);
      scripts.push({
        resource:
          typeof key === "string"
            ? { kind: "name", name: key }
            : { kind: "id", id: key },
        offset: range.offset,
        bytes: range.bytes,
        sha256: sha256Hex(bytes),
        ...facts,
      });
    }
  }

  const containers: AutoitContainer[] = [];
  for (const range of await locate(AUTOIT_SCRIPT_RESOURCE_NAME)) {
    const header = await source.readRange(
      range.offset,
      Math.min(range.bytes, AU3_CONTAINER_HEADER_BYTES),
    );
    const subtype = readAu3Subtype(header);
    if (subtype !== undefined)
      containers.push({
        location: "rcdata-script",
        offset: range.offset,
        bytes: range.bytes,
        ...subtype,
      });
  }
  const overlay = computePeOverlay(
    {
      sizeOfHeaders: image.pe_size_of_headers,
      sectionAlignment: image.pe_section_alignment,
      fileAlignment: image.pe_file_alignment,
      sections: sections.map((section, index) => ({
        index,
        name: section.name,
        pointerToRawData: section.raw_offset,
        sizeOfRawData: section.raw_size,
        characteristics: section.characteristics,
      })),
    },
    source.size,
    image.pe_data_directories[4],
  );
  // Probe the image end and every other overlay range: an AU3 container
  // appended after an Authenticode certificate table starts at that
  // range, not at the image end.
  const overlayStarts = new Set<number>([overlay.image_end]);
  for (const range of overlay.ranges)
    if (range.role === "other") overlayStarts.add(range.offset);
  for (const overlayStart of overlayStarts) {
    if (source.size - overlayStart < AU3_CONTAINER_HEADER_BYTES) continue;
    const subtype = readAu3Subtype(
      await source.readRange(overlayStart, AU3_CONTAINER_HEADER_BYTES),
    );
    if (subtype !== undefined)
      containers.push({
        location: "overlay",
        offset: overlayStart,
        bytes: source.size - overlayStart,
        ...subtype,
      });
  }

  return finish({
    artifact,
    format: "pe",
    architecture: binaryMetadataArchitecture(image.architecture) ?? null,
    autohotkey_scripts: scripts,
    autoit_containers: containers,
    packer_sections: sections
      .map((section) => section.name)
      .filter((name) => PACKER_SECTIONS.has(name)),
  });
};

const finish = (
  report: Omit<AutoitAutohotkeyReport, "verdict" | "limitations">,
): AutoitAutohotkeyReport => ({
  ...report,
  verdict: classifyCompiledScript(report),
  limitations: [...LIMITATIONS],
});

const autoitAutohotkeyFailure = (
  cause: unknown,
  input: InspectAutoitAutohotkeyInput,
  observed?: { readonly sha256: string; readonly bytes: number },
  completed?: AutoitAutohotkeyReport,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const reportedLimitContext = {
    max_file_bytes: input.max_file_bytes,
    max_entries: input.max_entries,
  };
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: AUTOIT_AUTOHOTKEY_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "PE executable or AutoIt .a3x file",
      fallbackMessage: "AutoIt and AutoHotkey inspection failed.",
      recognise: (failure, origin) => {
        const readBudget = artifactReadBudgetConstraint(
          OPERATION,
          failure,
          reportedLimitContext,
        );
        if (readBudget !== undefined) return readBudget;
        if (
          origin === "owned-or-classified" &&
          failure instanceof ArtifactReaderFailure &&
          failure.reason === "limit" &&
          failure.boundary === "file-size"
        )
          return artifactFileCeilingConstraint(
            OPERATION,
            failure,
            {
              name: "The PE whole-file ceiling (32-bit file offsets)",
              bytes: PE_FILE_CEILING_BYTES,
            },
            reportedLimitContext,
          );
        if (
          origin === "owned-or-classified" &&
          isParseLimit(failure, "pe") &&
          peResourceLimitBoundary(failure.failure.limit) === "capacity"
        )
          return parseLimitConstraint(OPERATION, "capacity", failure, {
            reportedLimitContext: {
              ...reportedLimitContext,
              max_entries: failure.failure.limit.maximum,
            },
            retryable: false,
            limit: peResourceEntryLimit(failure.failure.limit.maximum),
          });
        return undefined;
      },
    }),
  );
  // A report verified against the file identity survives finalization
  // failures (close errors, cancellation during close) as partial Evidence.
  if (completed !== undefined) primary.retainPartialObservation(completed);
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    AUTOIT_AUTOHOTKEY_PROVIDER.id,
    OPERATION,
    observed,
  );
};
