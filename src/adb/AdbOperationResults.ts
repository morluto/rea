import { createAnalysisExecution } from "../ports/AnalysisProvider.js";
import type { AdbListingPage } from "../domain/adb/adbDeviceAnalysis.js";
import type { AdbUnparsedLines } from "./AdbUnparsedLines.js";
import type {
  AdbBinarySelection,
  AdbClientIdentity,
} from "./AdbConfiguration.js";

export const clientIdentityResult = (
  selection: AdbBinarySelection,
  identity: AdbClientIdentity,
) => ({
  binary_path: selection.binary,
  path_source: selection.pathSource,
  version: identity.version,
  installed_path: identity.installedPath,
});

export type AdbClientResult = ReturnType<typeof clientIdentityResult>;
export type AdbProviderIdentity = {
  id: string;
  name: string;
  version: string | null;
};

/** Slice a parsed listing by optional caller-selected offset and limit. */
export const pageListingItems = <T>(
  items: readonly T[],
  paging: {
    readonly limit?: number | undefined;
    readonly offset?: number | undefined;
  },
): { readonly items: T[]; readonly page: AdbListingPage } => {
  const offset = paging.offset ?? 0;
  const sliced = items.slice(
    offset,
    paging.limit === undefined ? undefined : offset + paging.limit,
  );
  const end = offset + sliced.length;
  return {
    items: sliced,
    page: {
      offset,
      limit: paging.limit ?? null,
      returned: sliced.length,
      total: items.length,
      next_offset: end < items.length ? end : null,
    },
  };
};

/**
 * Build a parsed-listing execution whose `unparsed_lines`, coverage, and
 * truncation limitation all derive from the parser's unrecognized-line facts,
 * so the limitation can never describe a field the result does not carry.
 */
export const parsedListingExecution = (
  result: Readonly<Record<string, unknown>>,
  unparsed: AdbUnparsedLines,
  provider: AdbProviderIdentity,
  limitations: readonly string[] = [],
) =>
  createAnalysisExecution(
    {
      ...result,
      unparsed_lines: unparsed.sample,
      coverage: unparsed.total > 0 ? "partial" : "complete",
    },
    provider,
    {
      limitations: [
        ...limitations,
        ...(unparsed.total > unparsed.sample.length
          ? [
              `unparsed_lines reports the first ${String(unparsed.sample.length)} of ${String(unparsed.total)} unrecognized lines`,
            ]
          : []),
      ],
    },
  );
