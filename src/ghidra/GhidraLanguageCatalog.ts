import { sha256Hex } from "../kernel/sha256Hex.js";
import { readdir } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { z } from "zod";
import { digestSchema } from "../domain/digests.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
} from "../domain/parseFailure.js";
import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import { parseXmlDocument } from "../domain/xmlDocument.js";
import { decodeXmlPlistText } from "../domain/propertyListXmlText.js";

import {
  ArtifactFileFailureGroup,
  ArtifactReaderFailure,
  type ArtifactResourceScope,
  artifactPrimaryCleanupLeases,
  assertArtifactReadActive,
  withArtifactRegularFile,
} from "../resources/index.js";
import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";
import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
import type { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { RegularFileOperationCancelled } from "../filesystem/RegularFile.js";
import { readBoundedFileBytes } from "../process/BoundedFileBytes.js";

/**
 * Files of a language definition that decide how Ghidra decodes, in the order
 * the profile commits them and the raw prepare script checks them. The
 * `.ldefs` entry names the other three, which Ghidra resolves beside it.
 */
export const GHIDRA_LANGUAGE_DEFINITION_FILES = [
  { role: "ldefs", source: "the .ldefs document that declares the language" },
  { role: "sla", source: "the compiled SLEIGH file that slafile names" },
  { role: "pspec", source: "the processor spec that processorspec names" },
  {
    role: "cspec",
    source: "the compiler spec that the selected compiler names",
  },
] as const;
export type GhidraLanguageDefinitionRole =
  (typeof GHIDRA_LANGUAGE_DEFINITION_FILES)[number]["role"];

const definitionFileSchema = z.strictObject({
  /** Path inside the installation directory, with "/" separators. */
  path: z.string().min(1),
  sha256: digestSchema,
});

/**
 * Version 1 of the catalog entry a caller-selected language resolves to. A
 * community module can change in place under the same language ID, so
 * identity covers these bytes, not only the ID. `address_bits` is the
 * entry's declared size; the import check requires the default address space
 * to match it.
 */
export const ghidraLanguageDefinitionSchema = z.strictObject({
  version: z.literal(1),
  address_bits: z.int().min(1).max(64),
  files: z.strictObject({
    ldefs: definitionFileSchema,
    sla: definitionFileSchema,
    pspec: definitionFileSchema,
    cspec: definitionFileSchema,
  }),
});
export type GhidraLanguageDefinitionCommitment = z.infer<
  typeof ghidraLanguageDefinitionSchema
>;

/** One language definition as its `.ldefs` entry declares it. */
export interface GhidraLanguageDefinition {
  readonly id: string;
  /** Declared size in bits; null when absent or not a decimal integer. */
  readonly size: number | null;
  /** File names the entry gives its compiled SLEIGH and processor spec. */
  readonly slaFile: string | null;
  readonly processorSpec: string | null;
  readonly compilers: readonly {
    readonly id: string;
    readonly spec: string | null;
  }[];
}

/** A catalog entry with the `.ldefs` document that declares it. */
export interface GhidraCatalogLanguage extends GhidraLanguageDefinition {
  readonly ldefsPath: string;
  /** SHA-256 of the `.ldefs` bytes this entry was parsed from. */
  readonly ldefsSha256: string;
}

interface GhidraLanguageCatalog {
  readonly definitions: readonly GhidraCatalogLanguage[];
  readonly oversizedFiles: readonly string[];
}

// Language definitions are small XML files; refuse anything implausibly large.
const MAX_LDEFS_BYTES = 4 * 1024 * 1024;
// Processor modules ship under Processors; installed extensions may add more.
const LANGUAGE_ROOTS = ["Ghidra/Processors", "Ghidra/Extensions"] as const;
const CATALOG_CONCURRENCY = 8;

/** Parse the `<language>` elements of one `.ldefs` document. */
const parseGhidraLanguageDefinitions = (
  text: string,
): readonly GhidraLanguageDefinition[] => {
  const definitions: GhidraLanguageDefinition[] = [];
  const parsed = parseXmlDocument(text, {
    doctype: "allow",
    lineEndings: "normalize",
  });
  if (!parsed.ok) throw parsed.error;
  const document = parsed.value;
  const root = document.documentElement;
  if (root?.tagName !== "language_definitions")
    throw malformedInput(
      "ghidra-language-definition",
      "Expected Ghidra language_definitions XML root",
    );
  for (const language of Array.from(root.getElementsByTagName("language"))) {
    if (language.parentNode !== root) continue;
    const id = language.getAttribute("id");
    if (id === null) continue;
    // Ghidra skips hidden languages outside development mode.
    if (language.getAttribute("hidden") === "true") continue;
    const compilers: { id: string; spec: string | null }[] = [];
    for (const compiler of Array.from(
      language.getElementsByTagName("compiler"),
    )) {
      if (compiler.parentNode !== language) continue;
      const compilerId = compiler.getAttribute("id");
      if (compilerId !== null)
        compilers.push({ id: compilerId, spec: compiler.getAttribute("spec") });
    }
    const size = language.getAttribute("size");
    definitions.push({
      id,
      size: size !== null && /^[0-9]{1,4}$/u.test(size) ? Number(size) : null,
      slaFile: language.getAttribute("slafile"),
      processorSpec: language.getAttribute("processorspec"),
      compilers,
    });
  }
  return definitions;
};

const languageDirectories = async (
  installDir: string,
  signal: AbortSignal | undefined,
): Promise<string[]> => {
  const directories: string[] = [];
  for (const root of LANGUAGE_ROOTS) {
    assertArtifactReadActive(signal);
    let modules: string[];
    try {
      modules = await readdir(join(installDir, root));
    } catch (cause: unknown) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        continue;
      throw cause;
    }
    for (const module of modules.sort())
      directories.push(join(installDir, root, module, "data", "languages"));
  }
  return directories;
};

/**
 * Parse one definition before its final close. An oversized file remains
 * unexamined. The caller's scope owns a descriptor whose close is unconfirmed.
 */
const readLanguageDefinitionFile = (
  path: string,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
): Promise<readonly GhidraCatalogLanguage[] | undefined> =>
  withArtifactRegularFile(
    path,
    resources,
    signal,
    async ({ handle: file }) => {
      const bytes = await readBoundedFileBytes(file, MAX_LDEFS_BYTES, {
        signal,
        cancellationFailure: (reason) =>
          new RegularFileOperationCancelled(reason),
      });
      // The XML byte owner validates encoding and declaration before syntax
      // parsing; a literal U+FFFD cannot diagnose invalid source bytes.
      if (bytes === undefined) return undefined;
      const ldefsSha256 = sha256(bytes);
      try {
        return parseGhidraLanguageDefinitions(decodeXmlPlistText(bytes)).map(
          (definition) => ({ ...definition, ldefsPath: path, ldefsSha256 }),
        );
      } catch (cause: unknown) {
        if (!(cause instanceof ParseFailureError)) throw cause;
        throw new GhidraAdmissionError(
          "language_definition_invalid",
          { path, parse_kind: cause.kind, parse_message: cause.message },
          { cause },
        );
      }
    },
    "follow",
  );

const mergeCatalogFailures = (
  failures: readonly { readonly index: number; readonly cause: unknown }[],
): unknown => {
  const ordered = [...failures].sort((left, right) => left.index - right.index);
  const primary = ordered[0]!.cause;
  const siblingCleanups = ordered
    .slice(1)
    .flatMap(({ cause }) =>
      cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined
        ? [cause]
        : [],
    );
  if (siblingCleanups.length === 0) return primary;
  const primaryLeases = artifactPrimaryCleanupLeases(primary);
  const siblingLeases = siblingCleanups.map(artifactPrimaryCleanupLeases);
  const cleanupLeases =
    primaryLeases === undefined || siblingLeases.includes(undefined)
      ? undefined
      : [
          ...new Set([
            ...primaryLeases,
            ...siblingLeases.flatMap((leases) => leases ?? []),
          ]),
        ];
  return new ArtifactFileFailureGroup(
    primary,
    {
      reason: siblingCleanups.map(({ cleanup }) => cleanup!.reason).join("; "),
      resources: [
        ...new Set(
          siblingCleanups.flatMap(({ cleanup }) => cleanup!.resources),
        ),
      ],
    },
    cleanupLeases,
  );
};

const runBoundedWorkers = async (
  count: number,
  concurrency: number,
  work: (index: number) => Promise<void>,
): Promise<void> => {
  if (count === 0) return;
  let nextIndex = 0;
  let stopped = false;
  const failures: Array<{ readonly index: number; readonly cause: unknown }> =
    [];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, count) }, async () => {
      while (!stopped) {
        const index = nextIndex++;
        if (index >= count) return;
        try {
          await work(index);
        } catch (cause: unknown) {
          stopped = true;
          failures.push({ index, cause });
          return;
        }
      }
    }),
  );
  if (failures.length > 0) throw mergeCatalogFailures(failures);
};

const discoverLanguageDefinitionFiles = async (
  directories: readonly string[],
  signal: AbortSignal | undefined,
): Promise<string[]> => {
  const slots: string[][] = Array.from(
    { length: directories.length },
    () => [],
  );
  await runBoundedWorkers(
    directories.length,
    CATALOG_CONCURRENCY,
    async (index) => {
      assertArtifactReadActive(signal);
      const directory = directories[index]!;
      let entries: string[];
      try {
        entries = await readdir(directory);
      } catch (cause: unknown) {
        // A module may contain no language directory; inability to read one is not absence.
        if (
          cause instanceof Error &&
          "code" in cause &&
          (cause.code === "ENOENT" || cause.code === "ENOTDIR")
        )
          return;
        throw cause;
      }
      const ldefs: string[] = [];
      for (const entry of entries.sort())
        if (entry.endsWith(".ldefs")) ldefs.push(join(directory, entry));
      slots[index] = ldefs;
    },
  );
  return slots.flat();
};

/**
 * Read every language definition shipped by one Ghidra installation. Admission
 * first retries cleanup the scope retains, so an unconfirmed close blocks reads
 * only until that exact owner releases.
 */
export const readGhidraLanguageCatalog = (
  installDir: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<GhidraLanguageCatalog> =>
  resources.run(async () => {
    const directories = await languageDirectories(installDir, signal);
    const files = await discoverLanguageDefinitionFiles(directories, signal);
    // An empty scan starts no definition reads that could observe cancellation.
    assertArtifactReadActive(signal);
    const results = new Array<readonly GhidraCatalogLanguage[] | undefined>(
      files.length,
    );
    await runBoundedWorkers(
      files.length,
      CATALOG_CONCURRENCY,
      async (index) => {
        results[index] = await readLanguageDefinitionFile(
          files[index]!,
          resources,
          signal,
        );
      },
    );
    return {
      definitions: results.flatMap((result) => result ?? []),
      oversizedFiles: files.filter((_, index) => results[index] === undefined),
    };
  });

/**
 * Check a configured import language against the installation before launch,
 * returning a configuration error for a missing ID only after a complete scan.
 */
export const admitGhidraLanguageOverride = (
  override: GhidraLanguageOverride,
  catalog: GhidraLanguageCatalog,
  providerVersion: string,
): ConfigurationError | AnalysisResourceConstraintError | null => {
  const language = catalog.definitions.find(
    (value) => value.id === override.languageId,
  );
  if (language === undefined) {
    const path = catalog.oversizedFiles[0];
    if (path !== undefined)
      return definitionSizeRefusal(
        "ldefs",
        "The configured Ghidra language could not be confirmed because installed language definitions exceeded the size limit.",
        {
          path,
          oversized_definition_count: catalog.oversizedFiles.length,
          setting: "REA_GHIDRA_LANGUAGE_ID",
        },
      );
    return new ConfigurationError("Invalid REA environment configuration", {
      settings: [
        {
          setting: "REA_GHIDRA_LANGUAGE_ID",
          constraint: `is not a language defined by Ghidra ${providerVersion}`,
        },
      ],
    });
  }
  const compilerSpecIds = language.compilers.map((compiler) => compiler.id);
  if (
    override.compilerSpecId !== undefined &&
    !compilerSpecIds.includes(override.compilerSpecId)
  )
    return new ConfigurationError("Invalid REA environment configuration", {
      settings: [
        {
          setting: "REA_GHIDRA_COMPILER_SPEC_ID",
          constraint: `must be one of the selected language's compiler specs: ${compilerSpecIds.join(", ")}`,
        },
      ],
    });
  return null;
};

const sha256 = (bytes: Uint8Array): string => sha256Hex(bytes);

// Ghidra 12.1.4 and 12.2 refuse a compiled SLEIGH file over 16 MiB
// (SlaFormat.MAX_FILE_SIZE).
const MAX_SLA_BYTES = 16 * 1024 * 1024;

/**
 * The fixed read allowance of one installed definition file. A `.sla` larger
 * than Ghidra's own format limit cannot define a language Ghidra loads; the
 * XML descriptors are Ghidra's small installation files, never analysis input.
 * Neither has a runtime setting.
 */
const definitionReadAllowance = (role: GhidraLanguageDefinitionRole) =>
  role === "sla"
    ? {
        boundary: "compiled_sleigh_bytes",
        maxBytes: MAX_SLA_BYTES,
        options: fixedAllowanceOptions(
          "The Ghidra compiled SLEIGH read allowance",
          "input",
          {
            limit: MAX_SLA_BYTES,
            unit: "bytes",
            narrowing:
              "Select a language whose compiled SLEIGH file fits the reported size limit, which Ghidra also enforces.",
          },
        ),
      }
    : {
        boundary: "language_definition_bytes",
        maxBytes: MAX_LDEFS_BYTES,
        options: fixedAllowanceOptions(
          "The Ghidra language-definition read allowance",
          "input",
          {
            limit: MAX_LDEFS_BYTES,
            unit: "bytes",
            narrowing:
              "Use a Ghidra installation whose language definitions fit the reported size limit.",
          },
        ),
      };

/** Refuse an installed definition file over its fixed read allowance. */
const definitionSizeRefusal = (
  role: GhidraLanguageDefinitionRole,
  detail: string,
  diagnostics: NonNullable<AnalysisErrorOptions["diagnostics"]>,
): AnalysisResourceConstraintError => {
  const { boundary, maxBytes, options } = definitionReadAllowance(role);
  return parseLimitConstraint(
    "resolve_analysis_profile",
    "file-size",
    decodeLimit("ghidra-language-definition", detail, {
      name: boundary,
      maximum: maxBytes,
    }),
    { diagnostics, ...options },
  );
};

/**
 * Why a caller-selected language has no definition commitment: a selection
 * the caller can correct, or an installed definition file over its fixed read
 * allowance, which carries the limit and its recovery.
 */
export type GhidraLanguageDefinitionRefusal =
  | { readonly kind: "selection"; readonly reason: string }
  | { readonly kind: "limit"; readonly error: AnalysisResourceConstraintError };

const selectionRefused = (reason: string) =>
  err({ kind: "selection", reason } as const);

/** Ghidra resolves these names beside the `.ldefs` file; REA resolves nothing else. */
const isSiblingFileName = (name: string): boolean =>
  name !== "" && name !== "." && name !== ".." && !/[/\\]/u.test(name);

const digestFile = (
  path: string,
  maxBytes: number,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
): Promise<string | undefined> =>
  withArtifactRegularFile(
    path,
    resources,
    signal,
    async ({ handle: file }) => {
      const bytes = await readBoundedFileBytes(file, maxBytes, {
        signal,
        cancellationFailure: (reason) =>
          new RegularFileOperationCancelled(reason),
      });
      return bytes === undefined ? undefined : sha256(bytes);
    },
    "follow",
  );

/**
 * Resolve a caller-selected language to the one catalog entry that defines it
 * and digest the files Ghidra loads for it: the `.ldefs` document, and the
 * `.sla`, `.pspec` and `.cspec` it names. A refusal names what the caller can
 * correct, or the fixed read allowance an installed file exceeds; a failed
 * read throws. The digests are of the bytes read here, so
 * the raw prepare script compares them with the files Ghidra loaded.
 */
export const resolveGhidraLanguageDefinition = (
  installDir: string,
  selection: { readonly languageId: string; readonly compilerSpecId: string },
  providerVersion: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<
  Result<GhidraLanguageDefinitionCommitment, GhidraLanguageDefinitionRefusal>
> =>
  resources.run(async () => {
    const { languageId, compilerSpecId } = selection;
    const catalog = await readGhidraLanguageCatalog(
      installDir,
      resources,
      signal,
    );
    const installPath = (path: string): string =>
      relative(installDir, path).split(sep).join("/");
    // An oversized .ldefs is unexamined, so it could define this ID: neither
    // absence nor a single definition can be confirmed.
    const [unexamined] = catalog.oversizedFiles;
    if (unexamined !== undefined)
      return err({
        kind: "limit",
        error: definitionSizeRefusal(
          "ldefs",
          `REA cannot confirm that ${languageId} has exactly one .ldefs entry, because installed .ldefs files exceeded the size limit and were not examined.`,
          {
            path: unexamined,
            oversized_definition_count: catalog.oversizedFiles.length,
            input: "provider_language",
          },
        ),
      } as const);
    const matches = catalog.definitions.filter(
      (language) => language.id === languageId,
    );
    const language = matches[0];
    if (language === undefined)
      return selectionRefused(
        `${languageId} is not a language defined by Ghidra ${providerVersion}`,
      );
    if (matches.length > 1)
      return selectionRefused(
        `${languageId} is defined by more than one .ldefs entry (${matches
          .map((match) => installPath(match.ldefsPath))
          .join(", ")}); REA cannot tell which one Ghidra loads`,
      );
    const compiler = language.compilers.find(
      (candidate) => candidate.id === compilerSpecId,
    );
    if (compiler === undefined)
      return selectionRefused(
        `compiler_spec_id must be one of ${languageId}'s compiler specs: ${language.compilers
          .map((candidate) => candidate.id)
          .join(", ")}`,
      );
    if (language.size === null || language.size < 1 || language.size > 64)
      return selectionRefused(
        `${languageId} declares no address size from 1 to 64 bits in its .ldefs entry`,
      );
    const directory = dirname(language.ldefsPath);
    const siblings = new Set(await readdir(directory));
    const named = [
      ["sla", language.slaFile],
      ["pspec", language.processorSpec],
      ["cspec", compiler.spec],
    ] as const;
    const files: Partial<
      Record<
        GhidraLanguageDefinitionRole,
        { readonly path: string; readonly sha256: string }
      >
    > = {
      ldefs: {
        path: installPath(language.ldefsPath),
        sha256: language.ldefsSha256,
      },
    };
    for (const [role, name] of named) {
      if (name === null || !isSiblingFileName(name))
        return selectionRefused(
          `${languageId} names its ${role} file ${JSON.stringify(name)}; REA resolves definition files only beside the .ldefs file`,
        );
      if (!siblings.has(name))
        return selectionRefused(
          role === "sla"
            ? `${languageId} has no compiled SLEIGH file ${name}. Ghidra would compile it into its installation when it loads the language, and REA does not change the installation; compile the module first`
            : `${languageId} names ${role} file ${name}, which is not beside its .ldefs file`,
        );
      const path = join(directory, name);
      const { maxBytes } = definitionReadAllowance(role);
      const digest = await digestFile(path, maxBytes, resources, signal);
      if (digest === undefined)
        return err({
          kind: "limit",
          error: definitionSizeRefusal(
            role,
            `${languageId}'s ${role} file ${name} is larger than ${String(maxBytes)} bytes.`,
            { path, role, input: "provider_language" },
          ),
        } as const);
      files[role] = { path: installPath(path), sha256: digest };
    }
    return ok(
      ghidraLanguageDefinitionSchema.parse({
        version: 1,
        address_bits: language.size,
        files,
      }),
    );
  });

/** Content digests of a committed definition; paths do not move coordinates. */
export const ghidraLanguageDefinitionDigests = (
  definition: GhidraLanguageDefinitionCommitment,
): Readonly<Record<GhidraLanguageDefinitionRole, string>> => ({
  ldefs: definition.files.ldefs.sha256,
  sla: definition.files.sla.sha256,
  pspec: definition.files.pspec.sha256,
  cspec: definition.files.cspec.sha256,
});
