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
  closeArtifactScope,
  projectStableArtifactFailure,
  stagedArtifactFileFailure,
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
import {
  peDeclaredFileMappings,
  readPeImageFromReader,
} from "../../domain/native/peImage.js";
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
  dfmHandlerNames,
  DFM_INSPECTION_FAILED,
  DFM_SIGNATURE,
  type DfmBudget,
  type DfmForm,
  type DfmResourceKey,
} from "../../domain/native/delphiDfm.js";
import {
  scanDelphiVmts,
  type DelphiClass,
  type DelphiVmtScan,
  type DelphiImageSegment,
} from "../../domain/native/delphiVmt.js";
import { DelphiClassIndex } from "./delphiClassIndex.js";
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

/** Finished stages of an inspection, for a failure's partial observation. */
interface InspectionProgress {
  assemble?: () => DelphiBinaryReport;
}

/** A verified report, and the failure that ended the inspection early if any. */
interface StagedReport {
  readonly report: DelphiBinaryReport;
  readonly failure?: unknown;
}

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
    return closeArtifactScope(
      this.#resources,
      DELPHI_BINARY_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: InspectDelphiBinaryInput, options?: ExecutionOptions) {
    let completed: DelphiBinaryReport | undefined;
    let stagedFailure: { readonly cause: unknown } | undefined;
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      const staged = await this.#resources.run(async () =>
        withStableArtifactHandle<StagedReport>(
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
              completed = value.report;
              if (value.failure !== undefined)
                stagedFailure = { cause: value.failure };
            },
          },
          async (handle): Promise<StagedReport> => {
            const progress: InspectionProgress = {};
            try {
              const report = await inspectSource(
                handle,
                {
                  path: input.path,
                  sha256: handle.sha256,
                  bytes: handle.size,
                },
                input,
                progress,
                options?.signal,
              );
              return { report: delphiBinarySchema.parse(report) };
            } catch (cause) {
              const failure =
                isParseLimit(cause, "pe") &&
                !Object.is(cause, options?.signal?.reason)
                  ? cause
                  : artifactParseFailure(cause, options?.signal);
              // Return the finished stages so the handle verifies the file
              // identity before they are kept as the failure's partial
              // observation. Cancellation keeps nothing.
              if (
                progress.assemble === undefined ||
                options?.signal?.aborted === true
              )
                throw failure;
              return {
                report: delphiBinarySchema.parse(progress.assemble()),
                failure,
              };
            }
          },
        ),
      );
      if (staged.failure !== undefined) throw staged.failure;
      return ok(staged.report);
    } catch (cause) {
      // A failure staged with its verified report stays primary when closing
      // the file then fails or is cancelled.
      return err(
        delphiBinaryFailure(
          stagedFailure === undefined
            ? cause
            : stagedArtifactFileFailure(cause, stagedFailure.cause),
          input,
          observed,
          completed,
        ),
      );
    }
  }
}

const inspectSource = async (
  source: Source,
  artifact: DelphiBinaryReport["artifact"],
  input: InspectDelphiBinaryInput,
  progress: InspectionProgress,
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
    "resource_index" | "language" | "offset" | "bytes"
  >[] = [];
  /** Each entry holding a form, stored once however many languages it has. */
  const formResources: DfmResourceKey[] = [];

  let scan: (DelphiVmtScan & { readonly sections: string[] }) | undefined;
  const budget: DfmBudget = {
    objects: input.max_form_objects,
    properties: input.max_form_properties,
  };
  const forms: DfmForm[] = [];
  let resourceClassificationComplete = false;
  /**
   * The report for the stages finished so far. A scan or form the
   * inspection has not reached is reported as unfinished with
   * `inspection_failed`, so a later read failure keeps these facts.
   */
  /** Decoded forms with a validated root class whose handlers are not bound yet. */
  const unbound: { readonly at: number; readonly root: DelphiClass }[] = [];
  /** Binds every form in `unbound` in one pass over the classes. */
  let bindHandlers = () => {};
  const assemble = (): DelphiBinaryReport => {
    bindHandlers();
    const unread = formRanges.slice(forms.length).map((range): DfmForm => ({
      ...range,
      status: "not_decoded",
      error: null,
      stop_reason: DFM_INSPECTION_FAILED,
      root_class: null,
      root_name: null,
      root_class_vmt_rva: null,
      objects: [],
      collection_items: [],
      event_handlers: [],
      trailing_bytes: 0,
    }));
    const items = [...forms, ...unread];
    const stopReason: DelphiBinaryReport["vmt"]["coverage"]["stop_reason"] =
      scan === undefined ? "inspection_failed" : scan.stopReason;
    const report = {
      package_info: packageInfo,
      dvclal,
      vmt: {
        layouts: scan?.layouts ?? [],
        classes: scan?.classes ?? [],
        coverage: {
          status:
            stopReason === null ? ("complete" as const) : ("partial" as const),
          stop_reason: stopReason,
          sections: scan?.sections ?? [],
          candidates: scan?.candidates ?? 0,
          rejected: scan?.rejected ?? 0,
        },
      },
      forms: {
        resources: formResources,
        items,
        coverage: {
          status:
            !resourceClassificationComplete ||
            items.some((form) => form.stop_reason !== null)
              ? ("partial" as const)
              : ("complete" as const),
          located: items.length,
          decoded: items.filter((form) => form.status === "decoded").length,
          objects: items.reduce(
            (total, form) => total + form.objects.length,
            0,
          ),
          properties: input.max_form_properties - budget.properties,
        },
      },
      // Headers may repeat a name; each is reported once, in header order.
      packer_sections: [
        ...new Set(
          image.sections
            .map((section) => section.name)
            .filter(
              (name): name is string =>
                name !== null && PACKER_SECTIONS.has(name),
            ),
        ),
      ],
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
  progress.assemble = assemble;

  for (const entry of rcdata) {
    let resourceIndex: number | undefined;
    for (const payload of entry.payloads) {
      signal?.throwIfAborted();
      const range = { offset: payload.offset, bytes: payload.bytes };
      const name = entry.key.kind === "name" ? entry.key.name : undefined;
      if (name === PACKAGEINFO_RESOURCE_NAME && packageInfo === null)
        packageInfo = decodePackageInfo(
          await source.readRange(range.offset, range.bytes),
          range,
          input.max_package_entries,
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
      ) {
        if (resourceIndex === undefined) {
          resourceIndex = formResources.length;
          formResources.push(entry.key);
        }
        formRanges.push({
          resource_index: resourceIndex,
          language: payload.language,
          ...range,
        });
      }
    }
  }

  resourceClassificationComplete = true;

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
  const classes = await scanDelphiVmts(
    segments,
    {
      image_base: image.image_base,
      bits: image.bits,
      mappings: peDeclaredFileMappings(image),
      zero_fills: image.zero_fills,
    },
    input.max_classes,
    input.max_published_members,
    signal,
  );
  scan = { ...classes, sections: segments.map((segment) => segment.name) };

  const index = new DelphiClassIndex(classes.classes);
  bindHandlers = () => {
    const queries = unbound.map(({ at, root }) => ({
      root,
      names: dfmHandlerNames(forms[at]!),
    }));
    const answers = index.nearestDeclarations(queries);
    for (const [position, { at }] of unbound.entries())
      forms[at] = {
        ...forms[at]!,
        event_handlers: dfmEventHandlers(forms[at]!, answers[position]!),
      };
    unbound.length = 0;
  };
  const dialect =
    assemble().verdict.status === "identified" ? "delphi" : "unknown";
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
      dialect,
    );
    if (
      decoded.stop_reason === "max_form_objects" ||
      decoded.stop_reason === "max_form_properties"
    )
      spent = decoded.stop_reason;
    const root = index.formClass(decoded.root_class);
    forms.push({
      ...range,
      ...decoded,
      root_class_vmt_rva: root?.vmt_rva ?? null,
      event_handlers: [],
    });
    if (root !== undefined) unbound.push({ at: forms.length - 1, root });
  }

  return assemble();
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
  // failures (close errors, cancellation during close) and later read
  // failures (its unfinished stages marked inspection_failed) as partial
  // Evidence.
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
