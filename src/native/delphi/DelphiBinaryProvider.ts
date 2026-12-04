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
import { DELPHI_BINARY_PROVIDER } from "../../domain/investigationProviders.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import {
  MAX_INSPECT_PE_FILE_BYTES,
  peResourceEntryLimit,
} from "../../domain/native/peResources.js";
import { peResourceLimitBoundary } from "../../domain/pe/peResourceInventory.js";
import { PE_RESOURCE_TYPE_RCDATA } from "../../domain/pe/peResourceTreeFacts.js";
import { listPeResourceTypeEntries } from "../../domain/pe/peResourceLayout.js";
import { err, ok } from "../../domain/result.js";
import { readPeImageFromReader } from "../../domain/native/peImage.js";
import { peImageBaseHex } from "../../domain/native/peAddressSpace.js";
import { binaryMetadataArchitecture } from "../../domain/binaryMetadataArchitecture.js";
import {
  classifyDelphiBinary,
  decodePackageInfo,
  delphiBinarySchema,
  DVCLAL_RESOURCE_NAME,
  PACKAGEINFO_RESOURCE_NAME,
  PACKER_SECTION_NAMES,
  type DelphiBinaryReport,
  type InspectDelphiBinaryInput,
} from "../../domain/native/delphiBinary.js";
import {
  decodeDfm,
  dfmEventHandlers,
  DFM_SIGNATURE,
  type DfmBudget,
  type DfmForm,
} from "../../domain/native/delphiDfm.js";
import {
  scanDelphiVmts,
  type DelphiClass,
  type DelphiImageSegment,
} from "../../domain/native/delphiVmt.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

const OPERATION = "inspect_delphi_binary";
const HEADER_PREFIX_BYTES = 4096;
const PACKER_SECTIONS: ReadonlySet<string> = new Set(PACKER_SECTION_NAMES);

const LIMITATIONS = [
  "Classes are found by the VMT self-pointer of the Delphi 3-2007 and Delphi 2009+ Win32 layouts and the XE2+ Win64 layout, and reported only when the class name, instance size, parent and table pointers validate. Free Pascal VMTs, which have no self-pointer, and classes in a packed or encrypted image are not found.",
  "Published methods and fields come from the legacy vmtMethodTable and vmtFieldTable entries; extended RTTI, published properties and virtual or dynamic methods are not read. A parent or field class imported from a runtime package is unresolved.",
  "Forms are binary TPF0 streams in RT_RCDATA resources. Text DFM resources are not decoded, and ANSI strings outside ASCII are returned as bytes because the stream does not record their code page.",
  "Event handlers are ident values that name a published method of the form class or a resolved ancestor; handlers of a class that was not found are not reported. The executable is not run.",
] as const;

type Source = {
  readonly size: number;
  readonly prefix: Buffer;
  readRange(offset: number, length: number): Promise<Buffer>;
};

/** Portable reader for Delphi and C++Builder RTTI and forms, without executing the image. */
export class DelphiBinaryProvider {
  readonly identity = DELPHI_BINARY_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      DELPHI_BINARY_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: InspectDelphiBinaryInput, options?: ExecutionOptions) {
    let completed: DelphiBinaryReport | undefined;
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return ok(
        await this.#resources.run(async () =>
          withStableArtifactHandle<DelphiBinaryReport>(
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
                return delphiBinarySchema.parse(report);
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
      return err(delphiBinaryFailure(cause, input, observed, completed));
    }
  }
}

const inspectSource = async (
  source: Source,
  artifact: DelphiBinaryReport["artifact"],
  input: InspectDelphiBinaryInput,
  signal: AbortSignal | undefined,
): Promise<DelphiBinaryReport> => {
  signal?.throwIfAborted();
  // The VMT scan reads section bytes, so every section must be in the file.
  const image = await readPeImageFromReader(source);
  const read = (offset: number, length: number) =>
    source.readRange(offset, length);
  const rcdata = await listPeResourceTypeEntries(
    source.prefix,
    source.size,
    read,
    PE_RESOURCE_TYPE_RCDATA,
    input.max_entries,
  );

  let packageInfo: DelphiBinaryReport["package_info"] = null;
  let dvclal: DelphiBinaryReport["dvclal"] = null;
  const formRanges: Pick<
    DfmForm,
    "resource" | "language" | "offset" | "bytes"
  >[] = [];
  for (const entry of rcdata)
    for (const payload of entry.payloads) {
      signal?.throwIfAborted();
      const range = { offset: payload.offset, bytes: payload.bytes };
      const name = entry.key.kind === "name" ? entry.key.name : undefined;
      if (name === PACKAGEINFO_RESOURCE_NAME && packageInfo === null)
        packageInfo = decodePackageInfo(
          await source.readRange(range.offset, range.bytes),
          range,
        );
      else if (name === DVCLAL_RESOURCE_NAME && dvclal === null)
        dvclal = {
          ...range,
          sha256: sha256Hex(await source.readRange(range.offset, range.bytes)),
        };
      else if (
        range.bytes >= DFM_SIGNATURE.length &&
        (await source.readRange(range.offset, DFM_SIGNATURE.length)).equals(
          DFM_SIGNATURE,
        )
      )
        formRanges.push({
          resource: entry.key,
          language: payload.language,
          ...range,
        });
    }

  // VMTs live in code and data sections; the resource section is not read
  // whole, only the resources decoded above.
  const resourceRva = image.pe_data_directories[2]?.address ?? 0;
  const segments: DelphiImageSegment[] = [];
  for (const section of image.sections) {
    if (!section.file_backed || section.size === 0) continue;
    if (
      resourceRva !== 0 &&
      resourceRva >= section.virtual_address &&
      resourceRva <
        section.virtual_address + Math.max(section.virtual_size, section.size)
    )
      continue;
    signal?.throwIfAborted();
    segments.push({
      name: section.name ?? "",
      rva: section.virtual_address,
      fileOffset: section.offset,
      bytes: await source.readRange(section.offset, section.size),
    });
  }
  const scan = await scanDelphiVmts(
    segments,
    image.image_base,
    image.bits === 64 ? 8 : 4,
    input.max_classes,
    signal,
  );

  const budget: DfmBudget = {
    objects: input.max_form_objects,
    properties: input.max_form_properties,
  };
  const forms: DfmForm[] = [];
  let spent: DfmForm["stop_reason"] = null;
  for (const range of formRanges) {
    signal?.throwIfAborted();
    if (spent !== null) {
      forms.push({
        ...range,
        status: "not_decoded",
        error: null,
        stop_reason: spent,
        root_class: null,
        root_name: null,
        root_class_vmt_rva: null,
        objects: [],
        collection_items: [],
        event_handlers: [],
        trailing_bytes: 0,
      });
      continue;
    }
    const decoded = decodeDfm(
      await source.readRange(range.offset, range.bytes),
      range.offset,
      budget,
    );
    if (
      decoded.stop_reason === "max_form_objects" ||
      decoded.stop_reason === "max_form_properties"
    )
      spent = decoded.stop_reason;
    const root = formClass(scan.classes, decoded.root_class);
    forms.push({
      ...range,
      ...decoded,
      root_class_vmt_rva: root?.vmt_rva ?? null,
      event_handlers:
        root === undefined
          ? []
          : dfmEventHandlers(decoded, inheritedMethods(scan.classes, root)),
    });
  }

  const report = {
    package_info: packageInfo,
    dvclal,
    vmt: {
      layouts: scan.layouts,
      classes: scan.classes,
      coverage: {
        status: scan.stopped ? ("partial" as const) : ("complete" as const),
        stop_reason: scan.stopped ? ("max_classes" as const) : null,
        sections: segments.map((segment) => segment.name),
        candidates: scan.candidates,
        rejected: scan.rejected,
      },
    },
    forms: {
      items: forms,
      coverage: {
        status: forms.some((form) => form.stop_reason !== null)
          ? ("partial" as const)
          : ("complete" as const),
        located: forms.length,
        decoded: forms.filter((form) => form.status === "decoded").length,
        objects: forms.reduce((total, form) => total + form.objects.length, 0),
        properties: input.max_form_properties - budget.properties,
      },
    },
    packer_sections: image.sections
      .map((section) => section.name)
      .filter(
        (name): name is string => name !== null && PACKER_SECTIONS.has(name),
      ),
  };
  return {
    artifact,
    format: image.bits === 64 ? "pe32-plus" : "pe32",
    architecture: binaryMetadataArchitecture(image.architecture) ?? null,
    image_base: peImageBaseHex(image.image_base),
    verdict: classifyDelphiBinary(report),
    ...report,
    limitations: [...LIMITATIONS],
  };
};

/** The one validated class a form's root object names; ambiguous names bind nothing. */
const formClass = (
  classes: readonly DelphiClass[],
  name: string | null,
): DelphiClass | undefined => {
  if (name === null) return undefined;
  const matches = classes.filter((entry) => entry.name === name);
  return matches.length === 1 ? matches[0] : undefined;
};

/** Published methods of `root` and its resolved ancestors; the nearest declaration wins. */
const inheritedMethods = (
  classes: readonly DelphiClass[],
  root: DelphiClass,
): Map<string, number> => {
  const byRva = new Map(classes.map((entry) => [entry.vmt_rva, entry]));
  const methods = new Map<string, number>();
  const seen = new Set<number>();
  for (
    let current: DelphiClass | undefined = root;
    current !== undefined && !seen.has(current.vmt_rva);
    current =
      current.parent.status === "resolved"
        ? byRva.get(current.parent.vmt_rva)
        : undefined
  ) {
    seen.add(current.vmt_rva);
    for (const method of current.published_methods) {
      const key = method.name.toLowerCase();
      if (!methods.has(key)) methods.set(key, method.rva);
    }
  }
  return methods;
};

const delphiBinaryFailure = (
  cause: unknown,
  input: InspectDelphiBinaryInput,
  observed?: { readonly sha256: string; readonly bytes: number },
  completed?: DelphiBinaryReport,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const reportedLimitContext = {
    max_file_bytes: input.max_file_bytes,
    max_entries: input.max_entries,
  };
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: DELPHI_BINARY_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "PE executable or DLL",
      fallbackMessage: "Delphi binary inspection failed.",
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
    DELPHI_BINARY_PROVIDER.id,
    OPERATION,
    observed,
  );
};
