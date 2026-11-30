import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

import {
  interfaceBuilderLocalizationKey,
  type AppleLocalizationEntry,
  type AppleLocalizationFile,
  type AppleLocalizationInput,
  type AppleLocalizationResult,
} from "../../domain/apple/appleLocalization.js";
import {
  decodeLocalizationTable,
  localizationVariationUnits,
  type LocalizationTableEntry,
} from "../../domain/apple/localizationTables.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { jsonByteLength } from "../../domain/jsonSerialization.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import {
  ArtifactReaderFailure,
  DirectoryArtifactReader,
  assertArtifactReadActive,
  assertArtifactSelectedSource,
  readStableArtifact,
  resolveArtifactSourcePath,
  unsupportedArtifact,
  type ArtifactResourceScope,
} from "../../resources/index.js";
import {
  collectDirectory,
  fileSource,
  localizationExtension,
  localizationName,
  recoverableFileFailure,
  type FileSource,
  type InspectionInventory,
} from "./AppleLocalizationInventory.js";

type FileMetadata = Pick<
  AppleLocalizationFile,
  "encoding" | "source_language" | "version"
> &
  Required<Pick<AppleLocalizationFile, "source_format">>;

const fileFailureStatus = (cause: unknown): AppleLocalizationFile["status"] => {
  if (cause instanceof ParseFailureError) {
    if (cause.kind === "limit") return "limit";
    if (cause.kind === "unsupported") return "unsupported";
    return "invalid";
  }
  return cause instanceof ArtifactReaderFailure && cause.reason === "limit"
    ? "limit"
    : "unreadable";
};

const conflictKey = ({
  contentRoot,
  source,
}: InspectionInventory["tables"][number]): string =>
  JSON.stringify([contentRoot, source.table]);

const catalogConflicts = (
  tables: InspectionInventory["tables"],
): ReadonlySet<string> => {
  const catalogs = new Set<string>();
  const compiled = new Set<string>();
  for (const table of tables) {
    const { source } = table;
    if (source.extension === ".xcstrings") catalogs.add(conflictKey(table));
    if (source.extension === ".strings" || source.extension === ".stringsdict")
      compiled.add(conflictKey(table));
  }
  return new Set([...catalogs].filter((key) => compiled.has(key)));
};

const searchEntry = (
  entry: LocalizationTableEntry,
  input: AppleLocalizationInput,
) => {
  const { key_filter: key, value_filter: value } = input;
  let matchesValue =
    value === undefined || (entry.value?.includes(value) ?? false);
  let missingOther = 0;
  for (const variation of localizationVariationUnits(entry)) {
    if (variation.missingOther) missingOther++;
    if (!matchesValue && value !== undefined)
      matchesValue = variation.values.some((unit) =>
        unit.value?.includes(value),
      );
  }
  return {
    matches: (key === undefined || entry.key.includes(key)) && matchesValue,
    missingOther,
  };
};

interface EntryContext {
  readonly format: FileMetadata;
  readonly documents: readonly string[];
  readonly base: Record<string, JsonValue> | undefined;
}

const reportEntry = (
  entry: LocalizationTableEntry,
  source: FileSource,
  context: EntryContext,
): AppleLocalizationEntry => {
  const { format, documents, base } = context;
  const { localization, ...row } = entry;
  const interfaceBuilder = interfaceBuilderLocalizationKey(
    entry.key,
    entry.comment,
    documents,
  );
  return {
    ...row,
    ...format,
    bundle_path: source.bundle_path,
    localization: localization ?? source.localization,
    table: source.table,
    source_file: source.path,
    ...(interfaceBuilder === undefined
      ? {}
      : { interface_builder: interfaceBuilder }),
    ...(base !== undefined && Object.hasOwn(base, entry.key)
      ? { base_info_plist_value: base[entry.key] }
      : {}),
  };
};

interface EntryPage {
  readonly rows: AppleLocalizationEntry[];
  total: number;
  matches: number;
  bytes: number;
  bytesLimited: boolean;
  missingOther: number;
}

const entryPage = (): EntryPage => ({
  rows: [],
  total: 0,
  matches: 0,
  bytes: 0,
  bytesLimited: false,
  missingOther: 0,
});

/** Validate the entire source, then commit its counts and page rows together. */
const appendTable = (options: {
  entries: Iterable<LocalizationTableEntry>;
  source: FileSource;
  context: EntryContext;
  page: EntryPage;
  input: AppleLocalizationInput;
}) => {
  const { entries, source, context, page, input } = options;
  const table = entryPage();
  table.bytes = page.bytes;
  table.bytesLimited = page.bytesLimited;
  for (const entry of entries) {
    table.total++;
    const search = searchEntry(entry, input);
    table.missingOther += search.missingOther;
    if (!search.matches) continue;
    const index = page.matches + table.matches++;
    const rowCount = page.rows.length + table.rows.length;
    if (
      index < input.offset ||
      rowCount >= input.max_entries ||
      table.bytesLimited
    )
      continue;
    const row = reportEntry(entry, source, context);
    table.bytes += jsonByteLength(row) + (rowCount === 0 ? 0 : 1);
    if (table.bytes > input.max_entry_bytes) table.bytesLimited = true;
    else table.rows.push(row);
  }
  for (const row of table.rows) page.rows.push(row);
  page.bytes = table.bytes;
  page.bytesLimited = table.bytesLimited;
  page.total += table.total;
  page.matches += table.matches;
  page.missingOther += table.missingOther;
};

const collectFileResults = async (
  inventory: InspectionInventory,
  input: AppleLocalizationInput,
  signal: AbortSignal | undefined,
) => {
  const page = entryPage();
  const files: AppleLocalizationFile[] = [];
  const conflicts = catalogConflicts(inventory.tables);
  const limitations = inventory.limitations;
  let attempted = 0;
  let decoded = 0;
  let truncated = 0;
  for (const table of inventory.tables) {
    const { source, contentRoot, read, documents } = table;
    assertArtifactReadActive(signal);
    const reportFailure = (
      status: AppleLocalizationFile["status"],
      limitation: string,
      sha256?: string,
    ) => {
      if (status === "limit") truncated++;
      else limitations.push(source.path + ": " + limitation);
      files.push({
        ...source,
        status,
        limitation,
        ...(sha256 === undefined ? {} : { sha256 }),
      });
    };
    const { extension } = source;
    if (extension === ".loctable") {
      reportFailure(
        "unsupported",
        ".loctable files are inventoried without decoding.",
      );
      continue;
    }
    if (conflicts.has(conflictKey(table))) {
      reportFailure(
        "conflict",
        "A same-name String Catalog and compiled strings table coexist in this bundle or framework version.",
      );
      continue;
    }
    if (read === undefined) {
      reportFailure("not-followed", "Table symlink was not followed.");
      continue;
    }
    if (attempted >= input.max_files) {
      reportFailure(
        "limit",
        "Table was outside max_files " + String(input.max_files) + ".",
      );
      continue;
    }
    attempted++;
    let sha256: string | undefined;
    try {
      const { bytes, sha256: digest } = await read();
      sha256 = digest;
      const {
        format,
        entries: decodedEntries,
        ...metadata
      } = decodeLocalizationTable(
        bytes,
        extension,
        input.max_plist_decode_bytes,
      );
      const fileFormat = { source_format: format, ...metadata };
      const base =
        source.table === "InfoPlist" && contentRoot !== null
          ? inventory.baseValues.get(contentRoot)
          : undefined;
      appendTable({
        entries: decodedEntries,
        source,
        context: { format: fileFormat, documents, base },
        page,
        input,
      });
      decoded++;
      files.push({ ...source, ...fileFormat, status: "decoded", sha256 });
    } catch (cause: unknown) {
      if (!recoverableFileFailure(cause)) throw cause;
      reportFailure(fileFailureStatus(cause), errorMessage(cause), sha256);
    }
  }

  return { files, attempted, decoded, truncated, page };
};

const buildReport = async (
  target: Pick<AppleLocalizationResult, "target_path" | "target_kind">,
  inventory: InspectionInventory,
  input: AppleLocalizationInput,
  signal: AbortSignal | undefined,
): Promise<AppleLocalizationResult> => {
  const { files, attempted, decoded, truncated, page } =
    await collectFileResults(inventory, input, signal);
  const { limitations } = inventory;
  const next = input.offset + page.rows.length;
  if (truncated > 0)
    limitations.push(
      String(truncated) +
        " table(s) were excluded by acquisition or decoding limits. See files for paths and specific limits.",
    );
  if (page.matches > next)
    limitations.push(
      page.bytesLimited
        ? "The entry byte budget ended the page. If the next row is too large to return, increase max_entry_bytes."
        : "More matching entries are available at next_offset.",
    );
  if (page.missingOther > 0)
    limitations.push(
      String(page.missingOther) + " plural rule(s) have no other category.",
    );
  return {
    ...target,
    bundles: inventory.bundles,
    files,
    entries: page.rows,
    coverage: {
      inventory: inventory.inventory,
      decoding:
        inventory.inventory === "complete" && decoded === files.length
          ? "complete"
          : "partial",
      files_seen: files.length,
      files_attempted: attempted,
      files_decoded: decoded,
      files_truncated: truncated,
      total_entries: page.total,
      matching_entries: page.matches,
      returned_entries: page.rows.length,
      offset: input.offset,
      next_offset: page.matches > next && page.rows.length > 0 ? next : null,
      entries_truncated: page.matches > page.rows.length,
      entry_bytes_limited: page.bytesLimited,
      plural_rules_missing_other: page.missingOther,
    },
    limitations,
  };
};

export const inspectAppleLocalizations = (
  path: string,
  input: AppleLocalizationInput,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
  admittedRoot?: string,
): Promise<AppleLocalizationResult> =>
  resources.run(async () => {
    assertArtifactReadActive(signal);
    const canonical = admittedRoot ?? (await resolveArtifactSourcePath(path));
    if (admittedRoot === undefined && !(await stat(canonical)).isDirectory()) {
      const extension = localizationExtension(path);
      if (extension === undefined || extension === ".loctable")
        throw unsupportedArtifact(
          "apple-localization",
          "Expected a directory or a .strings, .stringsdict, or .xcstrings file.",
        );
      const source = fileSource(
        basename(path),
        null,
        localizationName(basename(dirname(path))),
        extension,
      );
      const report = await buildReport(
        { target_path: path, target_kind: "file" },
        {
          bundles: [],
          tables: [
            {
              source,
              contentRoot: null,
              documents: [],
              read: () =>
                readStableArtifact(
                  canonical,
                  input.max_input_bytes,
                  signal,
                  undefined,
                  resources,
                ),
            },
          ],
          baseValues: new Map(),
          limitations: [],
          inventory: "complete",
        },
        input,
        signal,
      );
      await assertArtifactSelectedSource(canonical, path);
      assertArtifactReadActive(signal);
      return report;
    }
    const selectedPath = admittedRoot ?? path;
    const reader = new DirectoryArtifactReader(canonical, "omit");
    const outcome = await reader
      .rootObservation()
      .then(({ canonicalPath }) => {
        if (canonicalPath !== canonical)
          throw new ArtifactReaderFailure(
            "integrity",
            "The localization reader resolved to a different directory.",
            {
              integrityCheck: "admitted-identity",
              userMessage:
                "The selected artifact root was redirected. Reopen the selected app or choose a path, then retry.",
            },
          );
        return collectDirectory(reader, selectedPath, input, signal);
      })
      .then((inventory) =>
        buildReport(
          { target_path: path, target_kind: "directory" },
          inventory,
          input,
          signal,
        ),
      )
      .then(async (value) => {
        await assertArtifactSelectedSource(canonical, selectedPath);
        return value;
      })
      .then(
        (value) => ({ kind: "completed" as const, value }),
        (cause: unknown) => ({ kind: "failed" as const, cause }),
      );
    const released = await resources.release({
      kind: "reader",
      reader,
      resource: path,
    });
    const completed = outcome.kind === "completed" ? outcome.value : undefined;
    const final =
      completed !== undefined && signal?.aborted
        ? {
            kind: "failed" as const,
            cause: new ArtifactReaderFailure(
              "cancelled",
              "Localization inspection cancelled during reader finalization",
              { cause: signal.reason, partialObservation: completed },
            ),
          }
        : outcome;
    if (released.kind === "failed")
      throw resources.cleanupFailure(final, [released], completed);
    if (final.kind === "failed") throw final.cause;
    return final.value;
  });
