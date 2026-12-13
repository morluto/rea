import type { z } from "zod";

import { boundedList } from "../../domain/boundedList.js";
import { committedProvidersEqual } from "../../domain/analysisProfile.js";
import { permitsCapabilityFallback } from "../CapabilityFallback.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { listNamesFact } from "../../domain/native/nativeOperationFacts.js";
import { ok } from "../../domain/result.js";
import {
  projectObjcClassCandidates,
  selectObjcClassCandidates,
  selectObjcImageClasses,
  type ObjcImageClassList,
} from "../../domain/symbolAnalysis.js";
import {
  nativeDispatchMetadataResultSchema,
  MAX_DISPATCH_METADATA_RECORDS,
  type ObjcClassDiscoveryCoverage,
  type ObjcClassListCoverage,
} from "../../domain/native/objcSwiftMetadata.js";
import { isMachOFormat } from "../../domain/binaryTargetTypes.js";
import {
  machoSelectionIsAdmittedSlice,
  machoTargetSelectionMatchesArchitecture,
  machoTargetSelectionMatchesFormat,
  profileMachoTargetSelection,
  sameMachoTargetSelection,
} from "../../domain/apple/machoTargetSelection.js";
import type { enhancedInputSchemas } from "../../contracts/enhancedInputs.js";
import type {
  AnalysisExecution,
  AnalysisOperationPort,
} from "../../ports/AnalysisProvider.js";
import { executeFact } from "../AnalysisOperationFacts.js";
import type { EnhancedResult } from "../EnhancedToolTypes.js";

const DISPATCH_METADATA = "inspect_native_dispatch_metadata";

/** The image class list a workflow did not read, with why. */
const unreadClassList = (
  coverage: ObjcClassListCoverage,
): ObjcImageClassList => ({
  coverage,
  classes: [],
  addresses: "file_declared",
});

/**
 * A metadata read whose refusal still leaves the provider's class labels
 * meaningful: the reader is unavailable, or its input admission refused the
 * target. Cancellation, integrity, cleanup and runtime failures stay errors.
 */
const classListRefusal = (
  error: AnalysisError,
): ObjcClassListCoverage | undefined => {
  if (permitsCapabilityFallback(error))
    return { status: "unsupported", reason: error.reason };
  if (
    error instanceof AnalysisResourceConstraintError &&
    !error.cleanupIncomplete
  )
    return {
      status: "unknown",
      reason: error.reason,
      failure: projectAnalysisError(error),
    };
  return undefined;
};

/**
 * Find Objective-C classes from provider class labels and, for a Mach-O
 * target, from the selected image's own class list. Decoded classes join
 * labels at program addresses only when the names provider proves its
 * program uses the image's declared addresses.
 */
export const discoverObjcClasses = async (
  analysis: AnalysisOperationPort,
  input: z.output<(typeof enhancedInputSchemas)["get_objc_classes"]>,
  signal?: AbortSignal,
): EnhancedResult => {
  const { pattern } = input;
  const inventory = await executeFact(
    analysis,
    listNamesFact,
    {},
    signal === undefined ? {} : { signal },
  );
  if (!inventory.ok) return inventory;
  const namesExecution = inventory.value.execution;
  const nameSubject = namesExecution.subject;
  const candidates = selectObjcClassCandidates(
    inventory.value.fact.map(({ address, value: name, objc_class_label }) => ({
      address,
      name,
      ...(objc_class_label === undefined ? {} : { objc_class_label }),
    })),
    pattern,
  );
  // Without class labels, import identity has nothing to join.
  const labelCoverage = (
    coverage: ObjcClassDiscoveryCoverage,
  ): ObjcClassDiscoveryCoverage =>
    candidates.length === 0
      ? { status: "not_applicable", reason: null }
      : coverage;
  const machoNames =
    nameSubject !== null &&
    nameSubject !== undefined &&
    isMachOFormat(nameSubject.format);
  const noClassList = unreadClassList(
    nameSubject === null || nameSubject === undefined
      ? {
          status: "unknown",
          reason:
            "The name inventory does not identify the analyzed image, so its own class list was not read.",
        }
      : { status: "not_applicable", reason: null },
  );
  if (candidates.length === 0 && !machoNames)
    return ok(
      projectObjcClassCandidates(
        candidates,
        {
          bindings: [],
          coverage: { status: "not_applicable", reason: null },
        },
        noClassList,
      ),
    );

  const addresses = [...new Set(candidates.map(({ address }) => address))];
  const scanned = boundedList(addresses, MAX_DISPATCH_METADATA_RECORDS);
  const bindingsExecution = await analysis.execute(
    DISPATCH_METADATA,
    {
      max_records: MAX_DISPATCH_METADATA_RECORDS,
      objc_class_import_addresses: [...scanned.items],
      objc_class_import_addresses_complete: scanned.omitted === 0,
      ...(input.max_input_bytes === undefined
        ? {}
        : { max_input_bytes: input.max_input_bytes }),
    },
    signal === undefined ? {} : { signal },
  );
  if (!bindingsExecution.ok) {
    const refusal = classListRefusal(bindingsExecution.error);
    if (refusal === undefined) return bindingsExecution;
    return ok(
      projectObjcClassCandidates(
        candidates,
        {
          bindings: [],
          coverage: labelCoverage({
            status: "unknown",
            reason: refusal.reason,
          }),
        },
        machoNames ? unreadClassList(refusal) : noClassList,
      ),
    );
  }

  const native = nativeDispatchMetadataResultSchema.safeParse(
    bindingsExecution.value.result,
  );
  const bindingSubject = bindingsExecution.value.subject;
  const nativeSelection = native.success
    ? native.data.result.target_selection
    : undefined;
  const sameImage =
    native.success &&
    nameSubject !== null &&
    nameSubject !== undefined &&
    bindingSubject !== null &&
    bindingSubject !== undefined &&
    nameSubject.sha256 === bindingSubject.sha256 &&
    nameSubject.architecture !== undefined &&
    nameSubject.architecture === bindingSubject.architecture &&
    isMachOFormat(nameSubject.format) &&
    nameSubject.format === bindingSubject.format &&
    native.data.target_sha256 === nameSubject.sha256 &&
    native.data.target_architecture === nameSubject.architecture &&
    committedProvidersEqual(
      native.data.provider,
      bindingsExecution.value.provider,
    ) &&
    nativeSelection !== undefined &&
    machoTargetSelectionMatchesArchitecture(
      nativeSelection,
      nameSubject.architecture,
    ) &&
    machoTargetSelectionMatchesFormat(nativeSelection, nameSubject.format);
  const namesProfileSelection = profileMachoTargetSelection(
    namesExecution.analysisProfile,
  );
  const namesSelectionProven =
    namesExecution.analysisProfile !== undefined &&
    committedProvidersEqual(
      namesExecution.analysisProfile.provider,
      namesExecution.provider,
    ) &&
    sameMachoTargetSelection(namesProfileSelection, nativeSelection);
  const sameSlice =
    sameImage &&
    (nameSubject.format === "mach-o" ||
      (machoSelectionIsAdmittedSlice(nativeSelection, nameSubject.selection) &&
        (namesProfileSelection === undefined ||
          sameMachoTargetSelection(namesProfileSelection, nativeSelection))));
  const imageClasses: ObjcImageClassList = !machoNames
    ? noClassList
    : !sameImage
      ? unreadClassList({
          status: "unknown",
          reason:
            "Native class-list facts did not prove the artifact, architecture and selected image of the name inventory.",
        })
      : !sameSlice
        ? unreadClassList({
            status: "unknown",
            reason:
              "The metadata reader's universal slice was not proven to be the slice the name inventory analyzed: its file range and CPU identity must match the selected slice, and any slice the names provider committed.",
          })
        : {
            coverage: classListCoverage(native.data.result.coverage),
            classes: selectObjcImageClasses(
              native.data.result.objc_classes,
              pattern,
            ),
            addresses: programUsesDeclaredAddresses(
              namesExecution,
              nameSubject.format,
              namesSelectionProven,
            )
              ? "program"
              : "file_declared",
          };
  if (
    !sameSlice ||
    !namesSelectionProven ||
    native.data.result.objc_class_import_bindings === undefined ||
    native.data.result.objc_class_import_binding_coverage === undefined
  )
    return ok(
      projectObjcClassCandidates(
        candidates,
        {
          bindings: [],
          coverage: labelCoverage({
            status: "unknown",
            reason:
              "Native class-import facts did not prove matching artifact, architecture, and complete producer identity.",
          }),
        },
        imageClasses,
      ),
    );

  const coverage = native.data.result.objc_class_import_binding_coverage;
  const inventoryLimitations = namesExecution.limitations;
  const inventoryIncomplete = inventoryLimitations.length > 0;
  const coverageReason = [
    coverage.reason,
    ...inventoryLimitations.map((limitation) => `list_names: ${limitation}`),
  ]
    .filter((reason): reason is string => reason !== null)
    .join("; ");
  return ok(
    projectObjcClassCandidates(
      candidates,
      {
        bindings: native.data.result.objc_class_import_bindings,
        coverage: labelCoverage({
          status:
            coverage.status === "not_requested"
              ? "unknown"
              : coverage.status === "complete" && inventoryIncomplete
                ? "partial"
                : coverage.status,
          reason: coverageReason.length === 0 ? null : coverageReason,
        }),
      },
      imageClasses,
    ),
  );
};

/**
 * A thin image names itself by digest; a universal slice also needs the
 * names provider's selection of that exact slice. Either way the provider
 * must prove its program was not rebased.
 */
const programUsesDeclaredAddresses = (
  namesExecution: AnalysisExecution,
  format: "mach-o" | "mach-o-universal",
  namesSelectionProven: boolean,
): boolean =>
  namesExecution.imageDeclaredAddresses === true &&
  (format === "mach-o" || namesSelectionProven);

/** The class-list coverage the metadata reader reported; absence is unknown. */
const classListCoverage = (
  facets: z.output<
    typeof nativeDispatchMetadataResultSchema
  >["result"]["coverage"],
): ObjcClassListCoverage => {
  const facet = facets.find(({ facet }) => facet === "objc_class_list");
  return facet === undefined
    ? {
        status: "unknown",
        reason: "The metadata reader did not report class-list coverage.",
      }
    : {
        status: facet.status,
        reason: facet.reason,
        examined: facet.examined,
        decoded: facet.decoded,
      };
};
