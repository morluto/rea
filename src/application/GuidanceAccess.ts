import { safeParseBase64UrlJson } from "../domain/safeJson.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  fileStatStamp,
  sameFileStatStamp,
  type FileStatStamp,
} from "../filesystem/FileStatStamp.js";
import { boundedList, type BoundedList } from "../domain/boundedList.js";
import { compareUtf16Strings } from "../domain/canonicalOrdering.js";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import {
  ArtifactResourceScope,
  AnalysisCleanupLease,
  ArtifactReaderFailure,
} from "../resources/index.js";
import {
  MANAGED_SKILL_FILES,
  readSkillFile,
  SkillFileTooLargeError,
} from "./SetupSkill.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import {
  MAX_SUBSECTION_POINTERS,
  readGuidanceSectionInputSchema,
  readGuidanceSectionOutputSchema,
  type ReadGuidanceSectionOutput,
  type SearchGuidanceOutput,
  searchGuidanceInputSchema,
  searchGuidanceOutputSchema,
} from "../contracts/guidanceContracts.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  type AnalysisCancelledError,
  AnalysisInputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { finalizedResult, runOwned } from "../providers/runOwned.js";
import { isAbortOf } from "../process/SignalAbort.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  bindRegularFileCleanup,
  RetainedRegularFileCleanupFailure,
} from "../process/RegularFileRead.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  parseGuidanceSections,
  type GuideSection,
} from "./GuidanceSections.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { isDigest } from "../domain/digests.js";

const GUIDANCE_CURSOR_PREFIX = "rea-guidance-page-v1.";
const GUIDANCE_LOCATOR_PREFIX = "rea-guide-v1.";
const SKILL_ROOT = `../../skills/${PRODUCT_IDENTITY.skillName}/`;
const GUIDANCE_ORIGIN = {
  source: "installed_rea_guidance",
  content_kind: "documentation",
} as const;

const formatGuidanceResult =
  <Output extends { readonly status: string }>(schema: z.ZodType<Output>) =>
  (payload: { readonly status: Output["status"] } & Record<string, unknown>) =>
    ok(schema.parse({ ...payload, ...GUIDANCE_ORIGIN }));

const searchGuidanceResult = formatGuidanceResult(searchGuidanceOutputSchema);
const readGuidanceSectionResult = formatGuidanceResult(
  readGuidanceSectionOutputSchema,
);

const MAX_GUIDE_FILE_BYTES = 1_048_576;
const MAX_GUIDE_BUNDLE_BYTES = 4_194_304;
interface GuidanceBundle {
  readonly digest: string;
  readonly sections: readonly GuideSection[];
  readonly sectionsByGuide: ReadonlyMap<
    string,
    ReadonlyMap<number, GuideSection>
  >;
  readonly ownWordsBySection: ReadonlyMap<GuideSection, ReadonlySet<string>>;
  readonly headingWordsBySection: ReadonlyMap<
    GuideSection,
    ReadonlySet<string>
  >;
}

const PACKAGED_GUIDE_PATHS: readonly string[] = MANAGED_SKILL_FILES.map(
  (relativePath) =>
    fileURLToPath(new URL(`${SKILL_ROOT}${relativePath}`, import.meta.url)),
);

let cachedPackagedBundle:
  | {
      readonly stamps: readonly FileStatStamp[];
      readonly bundle: GuidanceBundle;
    }
  | undefined;

const statPackagedGuides = async (): Promise<
  readonly FileStatStamp[] | undefined
> => {
  try {
    const stats = await Promise.all(
      PACKAGED_GUIDE_PATHS.map((filePath) => stat(filePath, { bigint: true })),
    );
    const stamps: FileStatStamp[] = [];
    for (const info of stats) {
      if (!info.isFile()) return undefined;
      stamps.push(fileStatStamp(info));
    }
    return stamps;
  } catch {
    return undefined;
  }
};

const sameGuideStamps = (
  left: readonly FileStatStamp[],
  right: readonly FileStatStamp[],
): boolean =>
  left.length === right.length &&
  left.every((item, index) => sameFileStatStamp(item, right[index]!));

const indexSectionsByGuide = (
  sections: readonly GuideSection[],
): ReadonlyMap<string, ReadonlyMap<number, GuideSection>> => {
  const byGuide = new Map<string, Map<number, GuideSection>>();
  for (const section of sections) {
    let byOrdinal = byGuide.get(section.guide);
    if (byOrdinal === undefined) {
      byOrdinal = new Map<number, GuideSection>();
      byGuide.set(section.guide, byOrdinal);
    }
    byOrdinal.set(section.ordinal, section);
  }
  return byGuide;
};

const readPackagedGuide = (
  relativePath: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<string> =>
  readSkillFile(
    fileURLToPath(new URL(`${SKILL_ROOT}${relativePath}`, import.meta.url)),
    resources,
    MAX_GUIDE_FILE_BYTES,
    signal,
  );

type GuidanceInterruption = AnalysisCancelledError | ProviderCleanupError;

type GuidanceBundleRead =
  | { readonly kind: "available"; readonly bundle: GuidanceBundle }
  | { readonly kind: "unavailable"; readonly message: string }
  | {
      readonly kind: "failed";
      readonly error: GuidanceInterruption;
    };

const unavailableBundle = (message: string): GuidanceBundleRead => ({
  kind: "unavailable",
  message,
});

const guidanceInterruption = (
  cause: unknown,
  resources: ArtifactResourceScope,
  operation: string,
  signal: AbortSignal | undefined,
): GuidanceInterruption | undefined => {
  if (
    isAbortOf(cause, signal) ||
    (cause instanceof ArtifactReaderFailure &&
      cause.reason === "cancelled" &&
      cause.cleanup === undefined &&
      isAbortOf(cause.cancellation?.reason, signal))
  )
    return cancelledBy(operation, signal);
  const cleanupFailed =
    cause instanceof RetainedRegularFileCleanupFailure ||
    (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined);
  if (!cleanupFailed) return;
  const observation = ArtifactReaderFailure.cleanupObservation(
    cause,
    resources.cleanupResources,
  );
  const error = new ProviderCleanupError(
    "rea",
    resources.cleanupResources,
    { phase: "managed_guidance_read", reason: observation.reason },
    {
      operation,
      cause,
      cleanup: observation,
      remediationAction:
        "Close REA so it can retry releasing the retained guidance file handle. Do not repeat the request until cleanup completes.",
    },
  );
  bindRegularFileCleanup(cause, error);
  return error;
};

const readBundle = async (
  readGuide: GuidanceReader,
  resources: ArtifactResourceScope,
  operation: string,
  signal: AbortSignal | undefined,
): Promise<GuidanceBundleRead> => {
  const preReadStamps =
    readGuide === readPackagedGuide ? await statPackagedGuides() : undefined;
  signal?.throwIfAborted();
  if (
    preReadStamps !== undefined &&
    cachedPackagedBundle !== undefined &&
    sameGuideStamps(preReadStamps, cachedPackagedBundle.stamps)
  )
    return { kind: "available", bundle: cachedPackagedBundle.bundle };
  const files = new Map<string, string>();
  let bundleBytes = 0;
  try {
    for (const relativePath of MANAGED_SKILL_FILES) {
      signal?.throwIfAborted();
      const content = await readGuide(relativePath, resources, signal);
      signal?.throwIfAborted();
      bundleBytes += Buffer.byteLength(content, "utf8");
      if (bundleBytes > MAX_GUIDE_BUNDLE_BYTES)
        return unavailableBundle(
          "Installed REA guidance exceeds the 4 MiB bundle allowance; no partial bundle was indexed.",
        );
      files.set(relativePath, content.replaceAll("\r\n", "\n"));
    }
  } catch (cause: unknown) {
    const error = guidanceInterruption(cause, resources, operation, signal);
    if (error !== undefined) return { kind: "failed", error };
    return cause instanceof SkillFileTooLargeError
      ? unavailableBundle(
          "An installed REA guidance file exceeds the 1 MiB per-file allowance; no partial bundle was indexed.",
        )
      : unavailableBundle(
          "Installed REA guidance is missing or unreadable; no complete bundle could be indexed.",
        );
  }
  if (signal !== undefined) await dispatchQueuedInterrupts();
  signal?.throwIfAborted();
  const digest = sha256Hex(
    [...files]
      .map(([path, content]) => `${path}\0${sha256Hex(content)}\n`)
      .join(""),
  );
  const sections = parseGuidanceSections(files);
  if (sections === undefined)
    return unavailableBundle(
      "Installed REA guidance exceeds the 4,096-section or 25,165,824 expanded UTF-16-code-unit index allowance; no partial index was used.",
    );
  const ownWordsBySection = new Map<GuideSection, ReadonlySet<string>>();
  const headingWordsBySection = new Map<GuideSection, ReadonlySet<string>>();
  for (const section of sections) {
    ownWordsBySection.set(section, new Set(words(section.ownContent)));
    headingWordsBySection.set(section, new Set(words(section.heading)));
  }
  const bundle: GuidanceBundle = {
    digest,
    sections,
    sectionsByGuide: indexSectionsByGuide(sections),
    ownWordsBySection,
    headingWordsBySection,
  };
  if (preReadStamps !== undefined) {
    const postReadStamps = await statPackagedGuides();
    signal?.throwIfAborted();
    if (
      postReadStamps !== undefined &&
      sameGuideStamps(preReadStamps, postReadStamps)
    )
      cachedPackagedBundle = { stamps: postReadStamps, bundle };
  }
  return { kind: "available", bundle };
};

const WORD = /[\p{L}\p{N}]+/gu;
const words = (text: string): string[] => [
  ...new Set(text.toLowerCase().match(WORD) ?? []),
];

const GENERIC_QUERY_WORDS: ReadonlySet<string> = new Set([
  "a",
  "about",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "for",
  "from",
  "how",
  "i",
  "in",
  "is",
  "it",
  "my",
  "of",
  "on",
  "or",
  "should",
  "so",
  "that",
  "the",
  "their",
  "there",
  "they",
  "this",
  "to",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

const sectionLocator = (
  bundle: GuidanceBundle,
  section: GuideSection,
): string => {
  const identity = JSON.stringify({
    v: 1,
    bundle: bundle.digest,
    guide: section.guide,
    ordinal: section.ordinal,
    section: sha256Hex(section.content),
  });
  return `${GUIDANCE_LOCATOR_PREFIX}${Buffer.from(identity).toString("base64url")}`;
};

type GuidanceReader = (
  relativePath: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
) => Promise<string>;
type GuidanceResult<Value> = Result<Value, AnalysisError>;

const runGuidanceOperation = async <Value>(
  resources: ArtifactResourceScope,
  operationName: string,
  signal: AbortSignal | undefined,
  operation: (child: ArtifactResourceScope) => Promise<GuidanceResult<Value>>,
): Promise<GuidanceResult<Value>> => {
  let defect: { readonly cause: unknown } | undefined;
  const finalized = await runOwned(
    async () => {
      try {
        return await resources.run(async () => {
          signal?.throwIfAborted();
          const child = new ArtifactResourceScope();
          try {
            return await operation(child);
          } finally {
            if (child.hasPending)
              resources.retain({
                kind: "lease",
                resource: "managed guidance operation",
                lease: new AnalysisCleanupLease(() => child.close(), {
                  get cleanupResources() {
                    return child.cleanupResources;
                  },
                }),
              });
            else await child.close();
          }
        }, signal);
      } catch (cause: unknown) {
        const error = guidanceInterruption(
          cause,
          resources,
          operationName,
          signal,
        );
        if (error !== undefined) return err(error);
        defect = { cause };
        throw cause;
      }
    },
    {
      providerId: "rea",
      operation: operationName,
      signal,
      diagnostics: () => undefined,
    },
  );
  if (defect !== undefined) throw defect.cause;
  return finalizedResult(finalized);
};

export const searchGuidanceWithReader = (
  input: unknown,
  readGuide: GuidanceReader,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<GuidanceResult<SearchGuidanceOutput>> =>
  runGuidanceOperation(resources, "search_guidance", signal, (child) =>
    searchGuidanceInScope(input, readGuide, child, signal),
  );

export const readGuidanceSectionWithReader = (
  input: unknown,
  readGuide: GuidanceReader,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<GuidanceResult<ReadGuidanceSectionOutput>> =>
  runGuidanceOperation(resources, "read_guidance_section", signal, (child) =>
    readGuidanceSectionInScope(input, readGuide, child, signal),
  );

const invalidInput = (
  operation: string,
  input: unknown,
  issues: readonly z.core.$ZodIssue[],
  schema?: z.ZodType,
): Result<never, AnalysisInputError> =>
  err(analysisInputErrorFromIssues(operation, issues, input, { schema }));

export const searchGuidance = async (
  input: unknown,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<GuidanceResult<SearchGuidanceOutput>> =>
  searchGuidanceWithReader(input, readPackagedGuide, resources, signal);

const searchGuidanceInScope = async (
  input: unknown,
  readGuide: GuidanceReader,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
): Promise<GuidanceResult<SearchGuidanceOutput>> => {
  const parsed = searchGuidanceInputSchema.safeParse(input);
  if (!parsed.success)
    return invalidInput(
      "search_guidance",
      input,
      parsed.error.issues,
      searchGuidanceInputSchema,
    );
  const invalidCursor = (message: string) =>
    invalidInput("search_guidance", input, [
      { code: "custom", path: ["cursor"], message },
    ]);
  const cursor =
    parsed.data.cursor === undefined
      ? undefined
      : decodeGuidanceCursor(parsed.data.cursor);
  if (parsed.data.cursor !== undefined && cursor === undefined)
    return invalidCursor("Invalid guidance continuation token");
  const queryDigest = sha256Hex(parsed.data.query);
  if (cursor !== undefined && cursor.query !== queryDigest)
    return invalidCursor("The continuation token belongs to a different query");
  const loaded = await readBundle(
    readGuide,
    resources,
    "search_guidance",
    signal,
  );
  if (loaded.kind === "failed") return err(loaded.error);
  if (loaded.kind === "unavailable")
    return searchGuidanceResult({
      status: "bundle_unavailable",
      message: loaded.message,
    });
  const bundle = loaded.bundle;

  if (cursor !== undefined && cursor.bundle !== bundle.digest)
    return searchGuidanceResult({
      status: "stale_continuation",
      message:
        "The installed guidance changed since this search page was issued. Restart the search to continue with current content.",
    });

  const queryWords = words(parsed.data.query);
  const { coverage, ranked } = await rankSections(
    bundle,
    queryWords,
    queryWords.filter((word) => !GENERIC_QUERY_WORDS.has(word)),
    signal,
  );

  if (ranked.length === 0)
    return searchGuidanceResult({
      status: "no_matches",
      query: parsed.data.query,
      message:
        "No bundled guidance sections matched this query. This does not indicate whether an analysis capability is available.",
      total_matches: 0,
    });

  const offset = cursor?.offset ?? 0;
  if (cursor !== undefined && offset >= ranked.length)
    return invalidCursor(
      "The continuation token does not select a remaining result page",
    );
  const page = ranked.slice(offset, offset + parsed.data.limit);
  const hasMore = offset + page.length < ranked.length;
  return searchGuidanceResult({
    status: "matches",
    package: `${PRODUCT_IDENTITY.packageName}@${PRODUCT_IDENTITY.packageVersion}`,
    bundle_sha256: bundle.digest,
    query: parsed.data.query,
    matches: page.map((match) => presentMatch(bundle, match, coverage)),
    total_matches: ranked.length,
    offset,
    limit: parsed.data.limit,
    has_more: hasMore,
    ...(hasMore
      ? {
          next_cursor: encodeGuidanceCursor({
            v: 1,
            bundle: bundle.digest,
            query: queryDigest,
            offset: offset + page.length,
          }),
        }
      : {}),
  });
};

interface TermCoverage {
  readonly section: GuideSection;
  readonly own: readonly string[];
  readonly subtree: Set<string>;
  childCovers: boolean;
}

interface RankedSection {
  readonly section: GuideSection;
  readonly scope: "section" | "subsections";
  readonly matched: readonly string[];
  readonly score: number;
  readonly own: readonly string[];
  readonly scattered: readonly string[];
  readonly index: number;
}

interface SectionRanking {
  readonly coverage: readonly TermCoverage[];
  readonly ranked: readonly RankedSection[];
}

const GUIDANCE_RANKING_BATCH_SIZE = 128;

const rankSections = async (
  bundle: GuidanceBundle,
  queryWords: readonly string[],
  specificWords: readonly string[],
  signal: AbortSignal | undefined,
): Promise<SectionRanking> => {
  if (specificWords.length === 0) return { coverage: [], ranked: [] };
  signal?.throwIfAborted();
  let examined = 0;
  const batchComplete = () =>
    signal !== undefined && ++examined % GUIDANCE_RANKING_BATCH_SIZE === 0;
  const checkCancellation = async () => {
    await dispatchQueuedInterrupts();
    signal?.throwIfAborted();
  };
  const bySection = new Map<GuideSection, TermCoverage>();
  const coverage: TermCoverage[] = [];
  for (const section of bundle.sections) {
    if (batchComplete()) await checkCancellation();
    const own =
      bundle.ownWordsBySection.get(section) ??
      new Set(words(section.ownContent));
    const present = queryWords.filter((word) => own.has(word));
    const fact = {
      section,
      own: present,
      subtree: new Set(present),
      childCovers: false,
    };
    bySection.set(section, fact);
    coverage.push(fact);
  }
  const covers = (terms: ReadonlySet<string>): boolean =>
    specificWords.every((word) => terms.has(word));
  for (let index = coverage.length - 1; index >= 0; index -= 1) {
    if (batchComplete()) await checkCancellation();
    const fact = coverage[index]!;
    const parent =
      fact.section.parent === undefined
        ? undefined
        : bySection.get(fact.section.parent);
    if (parent === undefined) continue;
    for (const word of fact.subtree) parent.subtree.add(word);
    if (covers(fact.subtree)) parent.childCovers = true;
  }
  const ranked: RankedSection[] = [];
  for (let index = 0; index < coverage.length; index += 1) {
    if (batchComplete()) await checkCancellation();
    const fact = coverage[index]!;
    if (!covers(fact.subtree)) continue;
    const own = new Set(fact.own);
    const focused = covers(own);
    if (!focused && fact.childCovers) continue;
    const matched = focused
      ? fact.own
      : queryWords.filter((word) => fact.subtree.has(word));
    const headingWords =
      bundle.headingWordsBySection.get(fact.section) ??
      new Set(words(fact.section.heading));
    let headingHits = 0;
    for (const word of matched) if (headingWords.has(word)) headingHits += 1;
    ranked.push({
      section: fact.section,
      scope: focused ? "section" : "subsections",
      matched,
      score: matched.length + headingHits * 2,
      own: fact.own,
      scattered: specificWords.filter((word) => !own.has(word)),
      index,
    });
  }
  ranked.sort(
    (left, right) =>
      Number(left.scope === "subsections") -
        Number(right.scope === "subsections") ||
      right.score - left.score ||
      left.section.content.length - right.section.content.length ||
      compareUtf16Strings(left.section.guide, right.section.guide) ||
      left.section.ordinal - right.section.ordinal,
  );
  if (signal !== undefined) await checkCancellation();
  return { coverage, ranked };
};

const isWithin = (section: GuideSection, ancestor: GuideSection): boolean => {
  for (let parent = section.parent; parent !== undefined;) {
    if (parent === ancestor) return true;
    parent = parent.parent;
  }
  return false;
};

const subsectionPointers = (
  match: RankedSection,
  coverage: readonly TermCoverage[],
): BoundedList<TermCoverage> => {
  const descendants: TermCoverage[] = [];
  for (let index = match.index + 1; index < coverage.length; index += 1) {
    const fact = coverage[index];
    if (fact === undefined || !isWithin(fact.section, match.section)) break;
    descendants.push(fact);
  }
  const remaining = new Set(match.scattered);
  const pointers: TermCoverage[] = [];
  while (remaining.size > 0) {
    let best: TermCoverage | undefined;
    let bestCount = 0;
    for (const fact of descendants) {
      const count = fact.own.filter((word) => remaining.has(word)).length;
      if (count > bestCount) {
        best = fact;
        bestCount = count;
      }
    }
    if (best === undefined) break;
    for (const word of best.own) remaining.delete(word);
    pointers.push(best);
  }
  return boundedList(pointers, MAX_SUBSECTION_POINTERS);
};

const presentMatch = (
  bundle: GuidanceBundle,
  match: RankedSection,
  coverage: readonly TermCoverage[],
) => {
  const { section, scope, matched } = match;
  const common = {
    guide: section.guide,
    heading: section.heading,
    locator: sectionLocator(bundle, section),
    match_scope: scope,
    matched_terms: matched,
    content_length: section.content.length,
  };
  if (scope === "section")
    return {
      ...common,
      relevance: `Matched ${matched.join(", ")} in this section's own text.`,
      context: contextFor(section.ownContent, matched),
    };
  const { items: pointers, omitted } = subsectionPointers(match, coverage);
  return {
    ...common,
    relevance: `Matched ${matched.join(", ")} only across different subsections; no single subsection contains every term.`,
    context: contextFor(section.content, matched),
    own_text_terms: match.own,
    subsections: pointers.map((pointer) => ({
      heading: pointer.section.heading,
      locator: sectionLocator(bundle, pointer.section),
      matched_terms: pointer.own,
    })),
    ...(omitted === 0 ? {} : { omitted_subsections: omitted }),
  };
};

export const readGuidanceSection = async (
  input: unknown,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<GuidanceResult<ReadGuidanceSectionOutput>> =>
  readGuidanceSectionWithReader(input, readPackagedGuide, resources, signal);

const readGuidanceSectionInScope = async (
  input: unknown,
  readGuide: GuidanceReader,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
): Promise<GuidanceResult<ReadGuidanceSectionOutput>> => {
  const parsed = readGuidanceSectionInputSchema.safeParse(input);
  if (!parsed.success)
    return invalidInput(
      "read_guidance_section",
      input,
      parsed.error.issues,
      readGuidanceSectionInputSchema,
    );
  const identity = decodeLocator(parsed.data.locator);
  if (identity === undefined)
    return invalidInput("read_guidance_section", input, [
      {
        code: "custom",
        path: ["locator"],
        message: "Malformed or unsupported guidance locator",
      },
    ]);
  const loaded = await readBundle(
    readGuide,
    resources,
    "read_guidance_section",
    signal,
  );
  if (loaded.kind === "failed") return err(loaded.error);
  if (loaded.kind === "unavailable")
    return readGuidanceSectionResult({
      status: "bundle_unavailable",
      message: loaded.message,
    });
  const bundle = loaded.bundle;
  if (identity.bundle !== bundle.digest)
    return readGuidanceSectionResult({
      status: "stale_locator",
      message:
        "The installed guidance changed since this locator was issued. Search again for a current locator.",
    });
  const candidate = bundle.sectionsByGuide
    .get(identity.guide)
    ?.get(identity.ordinal);
  const section =
    candidate !== undefined && sha256Hex(candidate.content) === identity.section
      ? candidate
      : undefined;
  if (section === undefined)
    return readGuidanceSectionResult({
      status: "stale_locator",
      message:
        "The selected section is no longer present in the installed guidance. Search again.",
    });
  return readGuidanceSectionResult({
    status: "section",
    package: `${PRODUCT_IDENTITY.packageName}@${PRODUCT_IDENTITY.packageVersion}`,
    bundle_sha256: bundle.digest,
    guide: section.guide,
    heading: section.heading,
    locator: parsed.data.locator,
    content: section.content,
  });
};

interface LocatorIdentity {
  readonly v: 1;
  readonly bundle: string;
  readonly guide: string;
  readonly ordinal: number;
  readonly section: string;
}

interface GuidanceCursor {
  readonly v: 1;
  readonly bundle: string;
  readonly query: string;
  readonly offset: number;
}

const encodeGuidanceCursor = (cursor: GuidanceCursor): string =>
  `${GUIDANCE_CURSOR_PREFIX}${Buffer.from(JSON.stringify(cursor)).toString("base64url")}`;

const decodeGuidanceToken = (token: string, prefix: string) => {
  if (!token.startsWith(prefix)) return undefined;
  const parsed = safeParseBase64UrlJson(token.slice(prefix.length));
  if (!parsed.ok || !isRecord(parsed.value)) return undefined;
  const { v, bundle } = parsed.value;
  return v === 1 && isDigest(bundle)
    ? { bundle, value: parsed.value }
    : undefined;
};

const decodeGuidanceCursor = (cursor: string): GuidanceCursor | undefined => {
  const item = decodeGuidanceToken(cursor, GUIDANCE_CURSOR_PREFIX);
  if (item === undefined) return undefined;
  const { query, offset } = item.value;
  if (
    !isDigest(query) ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 1
  )
    return undefined;
  return { v: 1, bundle: item.bundle, query, offset };
};

const decodeLocator = (locator: string): LocatorIdentity | undefined => {
  const item = decodeGuidanceToken(locator, GUIDANCE_LOCATOR_PREFIX);
  if (item === undefined) return undefined;
  const { guide, ordinal, section } = item.value;
  if (
    typeof guide !== "string" ||
    !MANAGED_SKILL_FILES.some((file) => file === guide) ||
    typeof ordinal !== "number" ||
    !Number.isSafeInteger(ordinal) ||
    ordinal < 0 ||
    !isDigest(section)
  )
    return undefined;
  return { v: 1, bundle: item.bundle, guide, ordinal, section };
};

const originalOffset = (text: string, remaining: number): number => {
  let offset = 0;
  for (const character of text) {
    if (remaining <= 0) break;
    remaining -= character.toLowerCase().length;
    offset += character.length;
  }
  return offset;
};

const contextFor = (content: string, matched: readonly string[]): string => {
  const lines = content.split("\n");
  const heading = lines[0] ?? "";
  const limit = 500;
  const terms = new Set(matched.filter((term) => term.length <= limit));
  let bestIndex = 2;
  let bestScore = 0;
  for (let index = 1; index < lines.length; index += 1) {
    const score = words(lines[index]!).filter((word) => terms.has(word)).length;
    if (score <= bestScore) continue;
    bestScore = score;
    bestIndex = index;
  }
  const text = [
    heading,
    ...lines.slice(Math.max(1, bestIndex - 1), bestIndex + 2),
  ]
    .join(" ")
    .replaceAll(/\s+/gu, " ");
  if (text.length <= limit) return text;
  const lower = text.toLowerCase();
  let start = 0;
  for (const match of lower.matchAll(WORD)) {
    if (!terms.has(match[0])) continue;
    const offset =
      lower.length === text.length
        ? match.index
        : originalOffset(text, match.index);
    const length = match[0].length;
    if (offset + length > limit)
      start = Math.min(
        text.length - limit,
        offset - Math.floor((limit - length) / 2),
      );
    break;
  }
  return text
    .slice(start, start + limit)
    .replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/gu, "");
};
