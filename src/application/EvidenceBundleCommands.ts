import { resolveInvestigationEvidenceClosure } from "./investigation/InvestigationEvidence.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";

import {
  EvidenceFileError,
  type PublishedEvidenceFile,
} from "../domain/evidenceErrors.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { withInheritedCleanupOwnership } from "../domain/analysisErrorCleanup.js";
import { cancelledBy } from "../domain/analysisErrorCore.js";
import { indexEvidenceById, type Evidence } from "../domain/evidence.js";
import type { EvidenceBundle } from "../domain/evidenceBundle.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { ownedJsonValueSchema } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import type { BundleRecordPair } from "../domain/bundleComparison.js";
import { ArtifactResourceScope, writeTextParts } from "../resources/index.js";
import {
  readEvidenceBundle,
  readEvidenceImport,
  readImmutableEvidenceBundle,
  readComparisonEvidenceBundles,
  writeEvidenceBundle,
  evidenceBundleExportResult,
} from "./EvidenceBundleFiles.js";
import { inspectEvidenceBundle } from "./investigation/InspectEvidenceBundle.js";
import { compareBundleSources } from "./investigation/BundleComparisonEvidence.js";
import {
  finalizedResult,
  runOwned,
  type RunOwnedOptions,
} from "../providers/runOwned.js";

export const importEvidenceBundleCommand = async (
  path: string,
  snapshot: boolean,
  signal?: AbortSignal,
): Promise<Result<JsonValue, AnalysisError>> => {
  return withBundleReadResources(
    async (resources) => {
      const loaded = await readEvidenceImport(
        path,
        { snapshot },
        signal,
        resources,
      );
      if (!loaded.ok) return loaded;
      return ok({
        imported: loaded.value.records.length,
        unknowns_added: loaded.value.unknowns.length,
        total: loaded.value.records.length,
      });
    },
    "import_evidence_bundle",
    signal,
  );
};

export const exportEvidenceBundleCommand = async (
  sourcePath: string,
  outputPath: string,
  overwrite: boolean,
  signal?: AbortSignal,
): Promise<Result<JsonValue, AnalysisError>> =>
  publishBundleFile(
    sourcePath,
    { operation: "export_evidence_bundle", diagnostic: "evidence_bundle" },
    (bundle, resources) =>
      writeEvidenceBundle(
        bundle,
        outputPath,
        overwrite,
        resources,
        signal,
        "export_evidence_bundle",
        { operation: "export_evidence_bundle" },
      ),
    signal,
  );

export const evidenceHtmlCommand = async (
  sourcePath: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<Result<JsonValue, AnalysisError>> => {
  const operation = "evidence_html";
  const result = await publishBundleFile(
    sourcePath,
    { operation, diagnostic: "html_report" },
    async (bundle, resources) => {
      const { evidenceReportHtml } = await import("./evidenceReport/html.js");
      return writeTextParts(
        evidenceReportHtml(bundle),
        outputPath,
        false,
        resources,
        signal === undefined ? undefined : { signal, operation },
      );
    },
    signal,
  );
  return result.ok ? result : err(nonReplacingFailure(result.error));
};

type EvidenceFileWriter = (
  bundle: EvidenceBundle,
  resources: ArtifactResourceScope,
) => Promise<Result<PublishedEvidenceFile, AnalysisError>>;

const publishBundleFile = async (
  sourcePath: string,
  { operation, diagnostic }: { operation: string; diagnostic: string },
  write: EvidenceFileWriter,
  signal?: AbortSignal,
): Promise<Result<JsonValue, AnalysisError>> => {
  const loaded = await withBundleReadResources(
    (resources) =>
      readImmutableEvidenceBundle(sourcePath, signal, resources, operation),
    operation,
    signal,
  );
  if (!loaded.ok) return loaded;
  const written = await finalizeBundleWork(
    () => persistEvidenceFile(loaded.value, write),
    {
      providerId: "rea",
      operation,
      signal,
      close: dispatchQueuedInterrupts,
      diagnostics: (receipt) => ({ [diagnostic]: { ...receipt } }),
    },
  );
  return evidenceBundleExportResult(loaded.value, written);
};

export interface PublishedEvidenceDelivery {
  readonly delivered: Evidence;
  readonly evidenceBundle: PublishedEvidenceFile;
}

export const publishEvidenceDelivery = async (input: {
  readonly bundle: EvidenceBundle;
  readonly complete: Evidence;
  readonly delivered: Evidence;
  readonly outputPath: string;
  readonly operation: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<Result<PublishedEvidenceDelivery, AnalysisError>> => {
  const { signal, operation } = input;
  const sources = indexEvidenceById(input.bundle.records);
  const closure = resolveInvestigationEvidenceClosure(
    { evidenceForAnalysis: (id) => sources.get(id) },
    [input.complete.evidence_id],
  );
  if (!closure.ok)
    return err(closure.error.retainPartialObservation(input.complete));
  const written = await persistEvidenceFile(input.bundle, (bundle, resources) =>
    writeEvidenceBundle(
      bundle,
      input.outputPath,
      false,
      resources,
      signal,
      operation,
    ),
  );
  await dispatchQueuedInterrupts();
  if (!written.ok)
    return err(
      nonReplacingFailure(written.error).retainPartialObservation(
        input.complete,
      ),
    );
  if (signal?.aborted)
    return err(
      cancelledBy(operation, signal, {
        partialObservation: input.delivered,
        diagnostics: { evidence_bundle: { ...written.value } },
      }),
    );
  return ok({ delivered: input.delivered, evidenceBundle: written.value });
};

const nonReplacingFailure = (original: AnalysisError): AnalysisError =>
  original instanceof EvidenceFileError && original.reason === "exists"
    ? withInheritedCleanupOwnership(
        new EvidenceFileError(original.operation, original.reason, {
          cause: original,
          ...(original.path === undefined ? {} : { path: original.path }),
          userMessage:
            "Evidence file already exists. Choose another output path.",
          ...(original.cleanupIncomplete ? { cleanup: original.cleanup } : {}),
          diagnostics: original.diagnostics,
        }),
        original,
      )
    : original;

export const evidenceDeliveryCommitted = (error: AnalysisError): boolean =>
  error.diagnostics?.evidence_bundle !== undefined ||
  (error instanceof EvidenceFileError && error.published !== undefined);

const persistEvidenceFile = async (
  bundle: EvidenceBundle,
  write: EvidenceFileWriter,
): Promise<Result<PublishedEvidenceFile, AnalysisError>> => {
  const resources = new ArtifactResourceScope();
  const written = await write(bundle, resources);
  if (written.ok) return written;

  await resources.close().catch(() => undefined);
  if (
    !written.error.cleanupIncomplete &&
    written.error instanceof EvidenceFileError &&
    written.error.published?.path !== undefined
  ) {
    return ok({
      path: written.error.published.path,
      bytes: written.error.published.bytes,
    });
  }
  return written;
};

export const compareEvidenceBundlesCommand = async (input: {
  readonly leftPath: string;
  readonly rightPath: string;
  readonly recordPairs?: readonly BundleRecordPair[];
  readonly signal?: AbortSignal;
}): Promise<Result<JsonValue, AnalysisError>> => {
  return withBundleReadResources(
    async (resources) => {
      const loaded = await readComparisonEvidenceBundles(
        input.leftPath,
        input.rightPath,
        input.signal,
        resources,
      );
      if (!loaded.ok) return loaded;
      const compared = await compareBundleSources(
        { ...loaded.value, recordPairs: input.recordPairs },
        input.signal,
      );
      return compared.ok
        ? ok(ownedJsonValueSchema.parse(compared.value))
        : compared;
    },
    "compare_bundles",
    input.signal,
  );
};

export const inspectEvidenceBundleCommand = async (
  input: Parameters<typeof inspectEvidenceBundle>[1] & {
    readonly path: string;
  },
  signal?: AbortSignal,
) => {
  return withBundleReadResources(
    async (resources) => {
      const loaded = await readEvidenceBundle(
        input.path,
        signal,
        resources,
        "get_evidence_bundle",
      );
      return loaded.ok
        ? inspectEvidenceBundle(loaded.value, input, signal)
        : loaded;
    },
    "get_evidence_bundle",
    signal,
  );
};

const withBundleReadResources = async <Value extends JsonValue>(
  read: (
    resources: ArtifactResourceScope,
  ) => Promise<Result<Value, AnalysisError>>,
  operation: string,
  signal?: AbortSignal,
): Promise<Result<Value, AnalysisError>> => {
  const resources = new ArtifactResourceScope();
  return finalizeBundleWork(() => read(resources), {
    providerId: "rea",
    operation,
    signal,
    close: async (primary) => {
      try {
        await resources.close();
      } catch (cause: unknown) {
        // A failed read already owns its retained leases and observes their
        // resolution in place; a retry must not replace that failure. Only
        // a completed read leaves a close failure without another owner.
        if (primary.ok) throw cause;
      } finally {
        await dispatchQueuedInterrupts();
      }
    },
    fallbackResource: `${operation} bundle read resources`,
    diagnostics: (value) => ({ completed_result: value }),
  });
};

const finalizeBundleWork = async <Value>(
  work: () => Promise<Result<Value, AnalysisError>>,
  options: RunOwnedOptions<Value>,
): Promise<Result<Value, AnalysisError>> => {
  let defect: { readonly cause: unknown } | undefined;
  const finalized = await runOwned(async () => {
    try {
      return await work();
    } catch (cause: unknown) {
      defect = { cause };
      throw cause;
    }
  }, options);
  if (defect !== undefined) throw defect.cause;
  return finalizedResult(finalized);
};
