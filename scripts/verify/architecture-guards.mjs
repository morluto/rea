import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { unmarkedAdapterTestPairs } from "./adapter-test-pair-guard.mjs";
import { recordPredicateCounts } from "./record-predicate-guard.mjs";
import { mapWithConcurrency } from "./bounded-file-reads.mjs";
import {
  compareCountedBaseline,
  recordLoweredBaseline,
  reconcileBaselineFile,
} from "./counted-baseline.mjs";
import { localCompletenessEnumCount } from "./completeness-enum-guard.mjs";
import { adhocCompletenessTernaryCount } from "./completeness-ternary-guard.mjs";
import { countKeyedFirstMatches } from "./keyed-first-match.mjs";
import { budgetArithmeticCount } from "./budget-arithmetic-guard.mjs";
import { localLimitErrorClassCount } from "./limit-class-guard.mjs";
import { usesRetiredTargetFailureVocabulary } from "./retired-target-failure-vocabulary.mjs";
import { completedAbortReclassificationCount } from "./completed-abort-guard.mjs";
import { countDefaultValidationClients } from "./mcp-client-validation.mjs";
import {
  isComparisonOrCountFile,
  optionalFactDefaultCount,
} from "./optional-fact-default-guard.mjs";
import { unmarkedMatchCount } from "./reason-marker.mjs";
import { blankComments, tokenize } from "./source-tokens.mjs";
import { moduleReExportCount } from "./module-re-export-guard.mjs";
import {
  cliTextGuardSelects,
  cliTextOutsideCliCount,
} from "./cli-text-guard.mjs";
import {
  TOOL_REGISTRATION_OWNERS,
  toolRegistrationCount,
} from "./tool-registration-guard.mjs";
import { findTypedScriptSiblingDeclarations } from "./typed-script-declarations-guard.mjs";

// Architecture guards for the strict-identity / best-effort-inference split.
// - Composite dedup keys must not NUL-join variable-length or free-form
//   MIDDLE fields: ["a\0b"] collapses with ["a", "b"] and drops a finding.
//   The text check below only flags one spelling; it is not a complete audit.
// - Transparent wrappers unwrap in exactly one place
//   (javascriptAstValues.unwrapJavaScriptExpression); direct isTS* unwrapping
//   elsewhere drifts (the `satisfies` class of bug).

const root = fileURLToPath(new URL("../../", import.meta.url));

const sourceTextByPath = new Map();
const readSourceText = async (path) => {
  const cached = sourceTextByPath.get(path);
  if (cached !== undefined) return cached;
  const source = await readFile(path, "utf8");
  sourceTextByPath.set(path, source);
  return source;
};

const isTestSource = (name) => /\.(?:test|spec|fixture)\.ts$/u.test(name);
const isTypeScriptSource = (name) =>
  name.endsWith(".ts") && !isTestSource(name);

const listFiles = async (dir, acceptsName) => {
  const output = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      output.push(...(await listFiles(path, acceptsName)));
    else if (acceptsName(entry.name)) output.push(path);
  }
  return output;
};

const sources = await listFiles(join(root, "src"), isTypeScriptSource);
const files = await mapWithConcurrency(sources, async (path) => {
  const source = await readSourceText(path);
  const scanned =
    (source.includes("//") || source.includes("/*")) &&
    (source.includes("typeof") || source.includes("isRecord"))
      ? tokenize(source)
      : undefined;
  return {
    path: relative(root, path).split(sep).join("/"),
    content: blankComments(source, scanned?.comments),
    recordPredicates: recordPredicateCounts(source, scanned?.tokens),
    source,
  };
});
const failures = [];
const check = (label, selected, pattern, allow = []) => {
  const offenders = selected.filter(
    (file) => pattern.test(file.content) && !allow.includes(file.path),
  );
  if (offenders.length > 0)
    failures.push(
      `${label}:\n${offenders.map((file) => `  ${file.path}`).join("\n")}`,
    );
};

check(
  "completeness defaulted to true (leave it unknown or require the producer to state it)",
  files,
  /\b(?:complete|exhaustive|\w+Complete|\w+Exhaustive|\w+_complete|\w+_exhaustive)\w*\s*(?:\?\?\s*true\b|(?::\s*boolean\s*)?=\s*true\s*[,)])/u,
);

check(
  "provider-owned inspection lifetime (use src/ports/ProviderInspectionScope)",
  files,
  /providers\/ProviderInspectionScope\.js/,
);

check("NUL-joined list key (use compositeKey)", files, /\.join\(["']\\0["']\)/);

const ERROR_ROOT = "src/domain/analysisErrorBase.ts";
const ERROR_ROOT_IMPORTS = new Set([
  "./analysisErrorClassification.js",
  "./analysisErrorProjection.js",
  "./analysisErrorRecovery.js",
  "./analysisSettings.js",
  "./evidence.js",
  "./jsonValue.js",
  "./process/processCapture.js",
  "./selectorRecovery.js",
]);
for (const { path, content } of files.filter(
  (file) => file.path === ERROR_ROOT,
)) {
  const outside = [...content.matchAll(/\bfrom\s+"([^"]+)"/gu)]
    .map((match) => match[1])
    .filter((specifier) => !ERROR_ROOT_IMPORTS.has(specifier));
  if (outside.length > 0)
    failures.push(
      `error-algebra root imports a feature module (type partial observations in their producer's module):\n${outside.map((specifier) => `  ${path}: ${specifier}`).join("\n")}`,
    );
}

check(
  "reader-side read of recorded opaque effects (ask javascriptSemanticEffectLog.ts or the javascriptSemanticEffectRecord.ts accessors)",
  files,
  /\.opaqueEffects\b/u,
  [
    "src/domain/javascript/javascriptSemanticEffectLog.ts",
    "src/domain/javascript/javascriptSemanticEffectRecord.ts",
  ],
);

check(
  "reader-side prototype-link member check (use isIntrinsicInstanceMethodCall)",
  files,
  /mayObserve\([^;]*\["__proto__"\]/u,
  ["src/domain/javascript/javascriptSemanticIntrinsicInstances.ts"],
);

check(
  "direct transparent-wrapper unwrap outside javascriptAstValues (use unwrapJavaScriptExpression)",
  files,
  /isTSAsExpression|isTSSatisfiesExpression|isTSNonNullExpression|isTSTypeAssertion|isTSInstantiationExpression|isParenthesizedExpression/,
  ["src/domain/javascript/javascriptAstValues.ts"],
);

check(
  "inline paired prlimit ceilings (use prlimitArgumentVector from src/process/LinuxResourceLimits)",
  files,
  /--core=0:0/,
  ["src/process/LinuxResourceLimits.ts"],
);

check(
  "bare prlimit value (a bare value sets both ceilings; use prlimitArgumentVector)",
  files,
  /--core=0(?!:)/,
);

// 2026-10-22: soft-only `resource:` options retain the inherited hard ceiling.
// EVMole budgets differ (3 GiB address space, 16 MiB file, 30 CPU seconds), so
// this lane must not call prlimitArgumentVector.
check(
  "soft-only prlimit ceilings (paired producers use prlimitArgumentVector)",
  files,
  /--core=0:(?!0)/,
  ["src/evm/EvmoleInterfaceProvider.ts"],
);

check(
  "inline resident-input budget (use BOUNDED_PRODUCER_LIMITS from src/domain/producerResourceLimits)",
  files,
  /input_bytes:\s*32 \* 1024 \* 1024/,
  ["src/domain/producerResourceLimits.ts"],
);

check(
  "new backtick-NUL composite key (audit against the rule above)",
  files,
  /`[^`\n]*\\0/,
  [
    "src/application/GuidanceAccess.ts",
    "src/application/javascript/ElectronBoundaryAnalysis.ts",
    "src/application/javascript/ElectronBoundaryGraphContext.ts",
    "src/browser/CdpCaptureCompleteness.ts",
    "src/browser/CdpCaptureEventHandlers.ts",
    "src/browser/CdpPageCapture.ts",
    "src/browser/WebSourceMapFetcher.ts",
    "src/domain/javascript/electronStaticAnalysisBrowser.ts",
    "src/domain/javascript/electronStaticAnalysisIpc.ts",
    "src/domain/javascript/javascriptApplicationChangeGraph.ts",
    "src/domain/javascript/javascriptApplicationVersionItems.ts",
    "src/domain/javascript/javascriptApplicationVersionKeys.ts",
    "src/domain/javascript/javascriptExportShapeSelection.ts",
    "src/domain/javascript/javascriptFeatureSeed.ts",
    "src/domain/javascript/javascriptFeatureTraversal.ts",
    "src/domain/javascript/javascriptNativeHandoff.ts",
    "src/domain/javascript/javascriptRuntimeReconciliationMatching.ts",
    "src/domain/javascript/javascriptRuntimeReconciliationSchemas.ts",
    "src/domain/javascript/javascriptStaticAnalysisBundler.ts",
    "src/domain/javascript/javascriptStaticAnalysisCalls.ts",
    "src/domain/javascript/javascriptStaticAnalysisFindings.ts",
    "src/domain/localPath.ts",
    "src/domain/process/processTraceEvaluation.ts",
    "src/domain/process/processTraceSpecification.ts",
    "src/domain/unicodeCodePointOrder.ts",
    "src/domain/webBundleAnalyzerInspection.ts",
  ],
);

check(
  "ABORT_ERR code comparison (use isAbortOf or isAbortWithReason from src/process/SignalAbort)",
  files,
  /(?:===|!==)\s*["']ABORT_ERR["']|["']ABORT_ERR["']\s*(?:===|!==)/u,
  ["src/process/SignalAbort.ts"],
);

check(
  "import of Hopper error types outside src/hopper (use the provider-neutral AnalysisError facts)",
  files.filter((file) => !file.path.startsWith("src/hopper/")),
  /from "\.{1,2}\/(?:[\w-]+\/)*HopperErrors\.js"/u,
);

check(
  "UnclassifiedProviderFailure construction outside classifyProviderOutcome (use the dialect's unclassified report)",
  files,
  /\bnew\s+UnclassifiedProviderFailure\b/u,
  ["src/process/classifyProviderOutcome.ts"],
);

const RECORD_PREDICATE_COPIES = [];
const mismatchedRecordCopies = files.filter(({ path, recordPredicates }) => {
  if (path === "src/kernel/isRecord.ts") return false;
  const { named, bodies } = recordPredicates;
  return (
    named !== 0 || bodies !== (RECORD_PREDICATE_COPIES.includes(path) ? 1 : 0)
  );
});
const pathsWithRecordCopies = new Set(files.map(({ path }) => path));
const missingRecordCopies = RECORD_PREDICATE_COPIES.filter(
  (path) => !pathsWithRecordCopies.has(path),
);
if (mismatchedRecordCopies.length > 0)
  failures.push(
    `local non-array record predicate count changed (import isRecord and update the baseline):\n${mismatchedRecordCopies.map(({ path }) => `  ${path}`).join("\n")}`,
  );
if (missingRecordCopies.length > 0)
  failures.push(
    `record predicate baseline references missing files; remove those entries:\n${missingRecordCopies.map((path) => `  ${path}`).join("\n")}`,
  );

check(
  "signed 32-bit bound literal (use MAX_NODE_TIMER_DELAY_MS or timerDurationMsSchema from src/domain/analysisResourceLimits for durations)",
  files,
  /\b2_?147_?483_?647\b/u,
  [
    "src/domain/analysisResourceLimits.ts",
    "src/android/JadxAnalysis.ts",
    "src/android/JadxConfiguration.ts",
    "src/domain/captures/packetCapture.ts",
    "src/domain/android/androidAnalysis.ts",
    "src/domain/javascript/javascriptSemanticResources.ts",
    "src/domain/native/recordedCrash.ts",
    "src/ghidra/GhidraInstallationPolicy.ts",
  ],
);

check(
  "native inventory rows parsed outside their fact contract (use executeFact or a contract from src/domain/native/nativeOperationFacts)",
  files,
  /\bnativeInventoryRowsSchemas\b|z\.array\(\s*addressedValueSchema\b|\baddressedValueSchema\s*\.\s*(?:safeParse|parse|pick)\b/,
  [
    "src/domain/native/nativeInventory.ts",
    "src/domain/native/nativeOperationFacts.ts",
    "src/hopper/HopperReplyContracts.ts",
    "src/contracts/toolOutputSchemaGroups.ts",
  ],
);

check(
  "local Mach-O load-command code (import LC from src/domain/apple/machoLoadCommandCodes)",
  files,
  /\bLC_[A-Z0-9_]+\s*=\s*(?:0x[0-9a-f]+|\d+)\b/iu,
  ["src/domain/apple/machoLoadCommandCodes.ts"],
);

const baselineDirectory = join(root, "scripts/verify/baselines");
const baselineTexts = new Map();
for (const name of await readdir(baselineDirectory)) {
  if (!name.endsWith(".json")) {
    failures.push(
      `${relative(root, join(baselineDirectory, name))} is not a guard baseline; only <guard-key>.json files belong in ${relative(root, baselineDirectory)}.`,
    );
    continue;
  }
  baselineTexts.set(
    name.slice(0, -".json".length),
    await readFile(join(baselineDirectory, name), "utf8"),
  );
}
const baselines = Object.fromEntries(
  [...baselineTexts].map(([key, text]) => [key, JSON.parse(text)]),
);
const checkedBaselineKeys = new Set();
const shrinkBaselines = process.argv.includes("--shrink-baselines");
let baselinesShrunk = false;
const checkCounted = (label, key, selected, pattern, owners) => {
  const counts = new Map();
  for (const file of selected) {
    if (owners.includes(file.path)) continue;
    const count =
      typeof pattern === "function"
        ? pattern(file.content, file)
        : (file.content.match(pattern)?.length ?? 0);
    if (count > 0) counts.set(file.path, count);
  }
  checkCounts(label, key, counts);
};
const checkCounts = (label, key, counts) => {
  checkedBaselineKeys.add(key);
  const compared = compareCountedBaseline(
    counts,
    baselines[key] ?? {},
    shrinkBaselines,
  );
  const lines = (differences) =>
    differences
      .map(
        ({ path, count, allowed }) =>
          `  ${path}: ${count} (baseline ${allowed})`,
      )
      .join("\n");
  if (compared.grown.length > 0)
    failures.push(
      `${label}; new copies are not allowed:\n${lines(compared.grown)}`,
    );
  if (recordLoweredBaseline(baselines, key, compared)) baselinesShrunk = true;
  if (compared.stale.length > 0)
    failures.push(
      `${label}; copies were removed, so lower the baseline with \`node scripts/verify/architecture-guards.mjs --shrink-baselines\`:\n${lines(compared.stale)}`,
    );
};

checkCounted(
  "optional fact defaulted to 0, [] or false in comparison or count code (keep it unknown)",
  "optional-fact-default",
  files.filter(({ path }) => isComparisonOrCountFile(path)),
  (_content, { source }) => optionalFactDefaultCount(source),
  [],
);

checkCounted(
  "captured output copied from a process snapshot (use capturedProviderOutput from src/process/capturedProviderOutput)",
  "captured-output-copy",
  files,
  /\bstdout: [\w.]+\.stdout\.text\b/gu,
  ["src/process/capturedProviderOutput.ts"],
);

checkCounted(
  "read of a JavaScript effect index outside the effect log (ask javascriptSemanticEffectLog.ts)",
  "javascript-effect-index-read",
  files,
  /\.(?:bindingWrites|memberWrites|escapedPaths|ambientWriteEffects|ambientEscapeEffects|ambientBindingWrites|ambientWrites|ambientEscapes)\b/gu,
  ["src/domain/javascript/javascriptSemanticEffectLog.ts"],
);

check(
  "semanticEffectTiming outside the effect log (ask semanticEffectMayPrecede or a query in javascriptSemanticEffectLog.ts)",
  files,
  /\bsemanticEffectTiming\b/u,
  [
    "src/domain/javascript/javascriptSemanticEffectLog.ts",
    "src/domain/javascript/javascriptSemanticMutationInitializers.ts",
  ],
);

checkCounted(
  "local completeness enum (use coverageStatusSchema from src/domain/coverage, or mark a detail level, lifecycle state or domain vocabulary with `// detail-level:`, `// lifecycle-state:` or `// domain-vocabulary:` and its reason)",
  "local-completeness-enum",
  files,
  localCompletenessEnumCount,
  ["src/domain/coverage.ts"],
);

checkCounted(
  "direct AnalysisCancelledError construction (use cancelledBy from src/domain/analysisErrorCore)",
  "analysis-cancelled-constructor",
  files,
  /new AnalysisCancelledError\(/gu,
  ["src/domain/analysisErrorCore.ts"],
);

checkCounted(
  "AbortError name comparison (use isAbortOf or isAbortWithReason from src/process/SignalAbort)",
  "abort-error-name",
  files,
  /\.name\s*===\s*["']AbortError["']/gu,
  ["src/process/SignalAbort.ts"],
);

checkCounted(
  "hand-built resource-constraint refusal (use parseLimitConstraint from src/domain/parseFailureAnalysisError when the cause is a parse limit)",
  "resource-constraint-constructor",
  files,
  /new AnalysisResourceConstraintError\(/gu,
  [
    "src/domain/analysisErrorCore.ts",
    "src/domain/parseFailureAnalysisError.ts",
  ],
);

checkCounted(
  "local limit class (use decodeLimit from src/domain/parseFailure, a named BinaryResourceFailure allowance, or an AnalysisRefusal)",
  "local-limit-error-class",
  files,
  (_content, { source }) => localLimitErrorClassCount(source),
  ["src/domain/analysisView/EnvironmentStateExtraction.ts"],
);

checkCounted(
  "hand-written budget arithmetic (use Budget from src/domain/budget, or mark a cursor or tally field with `// not-an-allowance: <reason>`)",
  "budget-arithmetic",
  files,
  budgetArithmeticCount,
  ["src/domain/budget.ts"],
);

checkCounted(
  "slice to a named maximum (use boundedList or BoundedListCollector from src/domain/boundedList so the omitted count travels with the items, or mark a generation or sample cap with its reason)",
  "constant-maximum-slice",
  files,
  (content, file) =>
    unmarkedMatchCount(
      file.source,
      content.matchAll(/\.slice\(\s*0\s*,\s*[A-Z][A-Z0-9_]*\s*\)/gu),
      ["generation-cap", "sample-cap"],
    ),
  ["src/domain/boundedList.ts"],
);

checkCounted(
  "hand-written ellipsis excerpt (use ellipsisExcerpt from src/domain/excerpt)",
  "ad-hoc-ellipsis",
  files,
  /\.slice\(\s*0\s*,[^)]*\)\)?\}(?:…|\.\.\.)/gu,
  ["src/domain/excerpt.ts"],
);

checkCounted(
  "wall-clock deadline computation (use Deadline from src/domain/deadline)",
  "wall-clock-deadline",
  files,
  /Date\.now\(\)\s*\+/gu,
  [],
);

checkCounted(
  "local tshark JSON envelope read (use parseTsharkJsonPackets or readTsharkJsonPackets from src/domain/pcap/tsharkJsonPackets)",
  "tshark-json-envelope",
  files,
  /\b_source\s*\.\s*layers\b/gu,
  ["src/domain/pcap/tsharkJsonPackets.ts"],
);

const ISOLATED_ERROR_MESSAGE_COPIES = new Map([
  ["src/browser/PlaywrightScenarioRequest.ts", 1],
  ["src/process/RegexMatcher.ts", 1],
]);
const inlineErrorMessage =
  /(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s+instanceof\s+Error\s*\?\s*\1\.message\s*:\s*String\(\s*\1\s*\)/gu;
checkCounted(
  "inline error-to-message conversion (use errorMessage from src/kernel/errorMessage)",
  "inline-error-message",
  files,
  (content, { path }) =>
    Math.max(
      0,
      (content.match(inlineErrorMessage)?.length ?? 0) -
        (ISOLATED_ERROR_MESSAGE_COPIES.get(path) ?? 0),
    ),
  ["src/kernel/errorMessage.ts"],
);

checkCounted(
  "inline byte-to-hex formatting (use byteToHex from src/kernel/byteToHex)",
  "inline-byte-hex",
  files,
  /\.toString\(16\)\s*\.padStart\(\s*2\s*,\s*"0"\s*\)/gu,
  ["src/kernel/byteToHex.ts"],
);

checkCounted(
  "one-shot SHA-256 hex digest (use sha256Hex from src/kernel/sha256Hex)",
  "inline-sha256-hex",
  files,
  /createHash\(\s*"sha256"\s*\)\s*\.update\((?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*\)\s*\.digest\(\s*"hex"\s*\)/gu,
  ["src/kernel/sha256Hex.ts"],
);

checkCounted(
  "inline non-array record check (use isRecord from src/kernel/isRecord)",
  "inline-record-check",
  files,
  (_content, { recordPredicates }) => recordPredicates.inline,
  ["src/kernel/isRecord.ts"],
);

checkCounted(
  "local strict UTF-8 TextDecoder (use strictUtf8Decoder, decodeStrictUtf8 or isStrictUtf8 from src/domain/strictUtf8)",
  "strict-utf8-decoder",
  files,
  /new TextDecoder\(\s*(?:(?:["'`]utf-?8["'`]|undefined)\s*,\s*)?\{[^}]*\bfatal:\s*true/giu,
  ["src/domain/strictUtf8.ts"],
);

checkCounted(
  "completed result reclassified by a hand-read abort signal (finalize through runOwned in src/providers/runOwned)",
  "completed-abort-reclassification",
  files,
  completedAbortReclassificationCount,
  ["src/providers/runOwned.ts"],
);

checkCounted(
  "AbortController.abort() without a reason (pass a CallerAbort or OwnerCancellation from src/domain/analysisErrorCore)",
  "abort-without-reason",
  files,
  /\.abort\(\s*\)/gu,
  [],
);

checkCounted(
  "GDB MI result record regex (use parseGdbMiResultRecord or parseGdbMiDoneRecord from src/gdb/GdbMiRecord)",
  "gdb-mi-record-regex",
  files,
  /\\\^\(?(?:\?:)?(?:done|running|connected|error|exit)\b/gu,
  ["src/gdb/GdbMiRecord.ts"],
);

checkCounted(
  "REA CLI option or command named outside the CLI layer (name the contract field or operation; src/cli owns option and command spellings)",
  "cli-option-text-outside-cli",
  files.filter(({ path }) => cliTextGuardSelects(path)),
  cliTextOutsideCliCount,
  [],
);

checkCounted(
  "MCP tool registered outside the shared binding table (bind it in src/server/serviceToolBindings.ts)",
  "bespoke-mcp-tool-registration",
  files.filter(({ path }) => path.startsWith("src/")),
  toolRegistrationCount,
  [...TOOL_REGISTRATION_OWNERS.keys()],
);

checkCounted(
  "hand-caught ConfigurationError (read runtime settings with readRuntimeSetting from src/config/runtimeAnalysisSettings)",
  "hand-caught-configuration-error",
  files,
  /\bcause instanceof ConfigurationError\b/gu,
  ["src/config/runtimeAnalysisSettings.ts"],
);

checkCounted(
  "re-export from another module (import the symbol from its owning module)",
  "module-re-export",
  files.filter(({ path }) => path.startsWith("src/")),
  (content, { source }) =>
    /\bexport\s*(?:type\s*)?[*{]/u.test(content)
      ? moduleReExportCount(source)
      : 0,
  ["src/resources/index.ts", "src/cli.ts", "src/cli/cliResultOutput.ts"],
);

const PARSER_FOLDERS = [
  "src/android/",
  "src/apkSignature/",
  "src/artifacts/",
  "src/dotnet/",
  "src/electron/",
  "src/erlang/",
  "src/evm/",
  "src/firmware/",
  "src/flutter/",
  "src/go/",
  "src/gpu/",
  "src/il2cpp/",
  "src/model/",
  "src/native/",
  "src/python/",
  "src/resources/",
  "src/rust/",
  "src/v8/",
  "src/wasm/",
  ...[
    "android",
    "apkSignature",
    "apple",
    "electron",
    "erlang",
    "evm",
    "firmware",
    "flutter",
    "go",
    "gpu",
    "il2cpp",
    "managed",
    "model",
    "native",
    "pcap",
    "python",
    "rust",
    "v8",
    "wasm",
    "windows",
    "zip",
  ].map((folder) => `src/domain/${folder}/`),
];
const parserFiles = files.filter((file) =>
  PARSER_FOLDERS.some((folder) => file.path.startsWith(folder)),
);

checkCounted(
  "raw Buffer or DataView numeric read (use BinaryReader from src/domain/binaryContainer)",
  "raw-buffer-read",
  files,
  /\.(?:read(?:Big)?U?Int(?:8|16|32|64)?(?:LE|BE)?|readBigUint64(?:LE|BE)|readUint(?:8|16|32)(?:LE|BE)?|read(?:Float|Double)(?:LE|BE)|get(?:Big)?(?:Uint|Int)(?:8|16|32|64)|getFloat(?:32|64))\(/gu,
  ["src/domain/binaryContainer.ts"],
);

// An input fault is a ParseFailureError; a broken internal assumption is a
// defect, not an input fault, and throws invariantViolation from
// src/domain/internalInvariant so callers never read it as bad bytes.
// Process-lifecycle owners in parser folders read their private helper's
// replies through schemas; their plain throws report the helper's startup,
// handshake and cleanup outcomes, which are process failures, not parse faults.
const PROCESS_LIFECYCLE_OWNERS = [
  "src/android/JadxWorkspaceRoot.ts",
  "src/native/pwntools/PwntoolsDecoder.ts",
];
const PLAIN_THROW = /throw new (?:Error|TypeError|RangeError)\(/gu;
checkCounted(
  "plain Error, TypeError or RangeError thrown by a parser (throw a ParseFailureError from src/domain/parseFailure for an input fault, or invariantViolation from src/domain/internalInvariant for a broken internal assumption)",
  "parser-plain-throw",
  parserFiles.filter((file) => !PROCESS_LIFECYCLE_OWNERS.includes(file.path)),
  PLAIN_THROW,
  [],
);
checkCounted(
  "plain Error, TypeError or RangeError thrown by a parser-folder process-lifecycle owner (keep its existing process-failure throws; throw a ParseFailureError for an input fault or invariantViolation for a broken internal assumption)",
  "lifecycle-plain-throw",
  parserFiles.filter((file) => PROCESS_LIFECYCLE_OWNERS.includes(file.path)),
  PLAIN_THROW,
  [],
);

checkCounted(
  "per-format failure class extending a host error (throw a ParseFailureError from src/domain/parseFailure)",
  "parser-format-failure-class",
  files,
  /class (?:\w*(?:Format|Parse|Document|Source|Decode|Decoding|Encoding|Syntax)|\w*(?:Plist|PropertyList|Archive)\w*)(?:Failure|Error|Issue) extends (?:Error|TypeError|RangeError|SyntaxError)\b/gu,
  ["src/domain/parseFailure.ts"],
);

checkCounted(
  "literal Mach-O load-command code (use LC from src/domain/apple/machoLoadCommandCodes)",
  "macho-load-command-literal",
  files.filter((file) =>
    /MachoLoadCommandCursor|readMachoLoadCommand|machoLoadCommandCodes/u.test(
      file.content,
    ),
  ),
  /\b(?:frame\.command|command\.kind|command|cmd)\s*[!=]==\s*(?:0x[0-9a-fA-F]+|\d+)\b|\[\s*(?:0x[0-9a-fA-F]+|\d+)(?:\s*,\s*(?:0x[0-9a-fA-F]+|\d+))*\s*,?\s*\]\s*\.(?:includes|indexOf)\(\s*(?:\w+\.)*(?:command|cmd|kind)\s*\)/gu,
  ["src/domain/apple/machoLoadCommandCodes.ts"],
);

checkCounted(
  "plain JSON.parse of parser input (state the duplicate-member policy; see src/domain/jsonDuplicateMember)",
  "parser-json-parse",
  parserFiles,
  /JSON\.parse\(/gu,
  [],
);

checkCounted(
  "raw JSON Schema keyword or x-rea marker in Zod .meta() (use a typed annotation from src/domain/schemaAnnotations, a Zod check, or a src/domain/schemaConstraints helper)",
  "raw-json-schema-meta",
  files,
  /\.meta\(\s*\{\s*"?(?:x-rea-[\w-]+|\$ref|not|allOf|anyOf|oneOf|if|then|else|dependentRequired|dependentSchemas|dependencies|uniqueItems|(?:min|max)(?:Length|Items|Properties|imum)|exclusive(?:Min|Max)imum|multipleOf|type|const|enum|format|pattern|patternProperties|properties|required|additionalProperties|items|prefixItems|contains|content(?:MediaType|Encoding|Schema)|propertyNames)"?\s*:/gu,
  ["src/domain/schemaConstraints.ts"],
);

checkCounted(
  "direct RangeError interpretation (use hostRangeErrorKind or parseFailureFromCause from src/domain/parseFailure)",
  "range-error-interpretation",
  files,
  /instanceof RangeError/gu,
  ["src/domain/parseFailure.ts"],
);

checkCounted(
  "bindCleanupDependencies() composition outside the error base (compose through analysisErrorWithCleanupDependencies, analysisErrorWithCloseRejection(s) for close rejections whose completion may be unknown, or runOwned, or copy lease claims)",
  "cleanup-dependency-binding",
  files,
  /\.bindCleanupDependencies\(/gu,
  ["src/domain/analysisErrorBase.ts", "src/domain/analysisErrorCleanup.ts"],
);

checkCounted(
  "PATH or PATHEXT split outside the executable search owner (use posixPathCandidates or windowsPathCandidates from src/process/executableSearch)",
  "path-search-split",
  files,
  /\.split\(\s*(?:posix\.|win32\.)?(?:delimiter|pathDelimiter)\s*\)|\bPATH\b[^\n]{0,12}\.split\(":"\)|\bPATHEXT\b[^\n]{0,60}\.split\(/gu,
  ["src/process/executableSearch.ts"],
);

const ambientHostRead = (property, osFunction) =>
  new RegExp(
    String.raw`\bprocess\.${property}\b|\bos\.${osFunction}\(\)|\bimport\s*(?:type\s*)?\{[^}]*\b(?:${property}|${osFunction})\b[^}]*\}\s*from\s*["'](?:node:)?(?:process|os)["']`,
    "gu",
  );
checkCounted(
  "ambient process.platform read (take HOST_PLATFORM from src/platform/HostPlatform at composition and pass the platform as a parameter)",
  "ambient-host-platform",
  files,
  ambientHostRead("platform", "platform"),
  ["src/platform/HostPlatform.ts"],
);
checkCounted(
  "ambient process.arch read (take HOST_PLATFORM from src/platform/HostPlatform at composition and pass the architecture as a parameter)",
  "ambient-host-architecture",
  files,
  ambientHostRead("arch", "arch"),
  ["src/platform/HostPlatform.ts"],
);

const testFiles = await mapWithConcurrency(
  [
    ...(await listFiles(join(root, "src"), isTestSource)),
    ...(await listFiles(join(root, "tests"), isTypeScriptSource)),
    ...(await listFiles(join(root, "tests"), isTestSource)),
  ],
  async (path) => ({
    path: relative(root, path).split(sep).join("/"),
    content: await readSourceText(path),
  }),
);
checkCounted(
  "test redefines process.platform or process.arch (inject the platform: pass it as a parameter or host option, or mock src/platform/HostPlatform)",
  "test-host-platform-stub",
  testFiles,
  /\b(?:defineProperty|spyOn)\(\s*(?:globalThis\.)?process\s*,\s*["'`](?:platform|arch)["'`]/gu,
  [],
);

checkCounted(
  "CLI command registered outside REA's command table (use registerCliCommand)",
  "cli-command-outside-registry",
  files,
  /\bcli\.command\(/gu,
  ["src/cli/commandRegistry.ts"],
);

checkCounted(
  "first-match section, program or command lookup (select through src/domain/keyedCollection)",
  "section-first-match",
  files,
  /\b(?:sections|programs|commands)\.find(?:Last)?\(/gu,
  ["src/application/GuidanceAccess.ts"],
);

checkCounted(
  "first-match lookup by key field in a parser (select through src/domain/keyedCollection)",
  "keyed-first-match",
  parserFiles,
  countKeyedFirstMatches,
  [],
);

const verifierScripts = await mapWithConcurrency(
  (await readdir(join(root, "scripts"), { recursive: true }))
    .map((path) => path.split(sep).join("/"))
    .filter(
      (path) =>
        /^(?:verify-[^/]+|verify\/.+)\.mjs$/u.test(path) &&
        path !== "verify/architecture-guards.mjs",
    ),
  async (path) => ({
    path: `scripts/${path}`,
    content: blankComments(await readSourceText(join(root, "scripts", path))),
  }),
);
const verifierRootSubjectsUnderTest = new Map([
  [
    "scripts/verify-windows-native.mjs",
    "PrivateRuntimeRoot.create({ parent: sharingParent.observation.path })",
  ],
]);
checkCounted(
  "verifier fixture root allocated outside VerifierFixture (use scripts/lib/verifier-fixture.mjs)",
  "verifier-fixture-root",
  verifierScripts.map((file) => {
    const subject = verifierRootSubjectsUnderTest.get(file.path);
    return subject === undefined
      ? file
      : { ...file, content: file.content.replace(subject, "") };
  }),
  /\b(?:mkdtemp(?:Sync)?|createCanonicalTemporaryDirectory)\(|\bPrivateRuntimeRoot\.create\(/gu,
  [],
);

const testsDirectoryFiles = testFiles.filter((file) =>
  file.path.startsWith("tests/"),
);
checkCounts(
  "paired CLI and MCP tests (keep one public workflow or explain the distinct coverage in either file with // distinct-adapter: <reason>)",
  "adapter-test-pair",
  unmarkedAdapterTestPairs(testsDirectoryFiles),
);

checkCounted(
  "MCP SDK client without shared schema validation in tests (pass createMcpSchemaValidation from tests/fixtures/mcpSchemaValidation or use mcpTest)",
  "test-mcp-client-default-validation",
  testsDirectoryFiles,
  countDefaultValidationClients,
  ["tests/boundary/mcp/outputValidatorReuse.test.ts"],
);

checkCounted(
  "static AnalysisViewService import in an application service (load it with await import on the summary or view branch)",
  "static-analysis-view-import",
  files.filter(
    (file) =>
      file.path.startsWith("src/application/") &&
      !file.path.startsWith("src/application/analysisView/") &&
      !file.path.endsWith(".test.ts"),
  ),
  /from\s+["'][^"']*analysisView\/AnalysisViewService\.js["']/gu,
  [],
);

checkCounted(
  'ad-hoc "complete" ternary in src/domain (use CoverageAccumulator or joinCoverageStatus from src/domain/coverageAccumulator)',
  "adhoc-completeness-ternary",
  files.filter((file) => file.path.startsWith("src/domain/")),
  adhocCompletenessTernaryCount,
  ["src/domain/coverage.ts", "src/domain/coverageAccumulator.ts"],
);

const siblingDeclarationFiles = await findTypedScriptSiblingDeclarations(root);
if (siblingDeclarationFiles.length > 0)
  failures.push(
    `typed script in tsconfig.scripts.json has a sibling declaration file (inline JSDoc types in the .mjs source instead):\n${siblingDeclarationFiles.map((file) => `  ${file}`).join("\n")}`,
  );

const listVocabularyFiles = async (dir, extensions) => {
  const output = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name === "node_modules") continue;
    if (entry.isDirectory())
      output.push(...(await listVocabularyFiles(path, extensions)));
    else if (extensions.some((extension) => entry.name.endsWith(extension)))
      output.push(path);
  }
  return output;
};
const vocabularyGuardPath =
  "scripts/verify/retired-target-failure-vocabulary.mjs";
const vocabularyGuardTestPath =
  "tests/evaluation/retiredTargetFailureVocabulary.test.ts";
const vocabularyFiles = await mapWithConcurrency(
  [
    ...(await listVocabularyFiles(join(root, "src"), [".ts", ".mts", ".py"])),
    ...(await listVocabularyFiles(join(root, "tests"), [".ts", ".mjs", ".py"])),
    ...(await listVocabularyFiles(join(root, "scripts"), [
      ".mjs",
      ".ts",
      ".py",
    ])),
    ...(await listVocabularyFiles(join(root, "bridge"), [".py"])),
  ],
  async (path) => ({
    path: relative(root, path).split(sep).join("/"),
    content: await readSourceText(path),
  }),
);
const retiredVocabulary = vocabularyFiles.filter(
  ({ path, content }) =>
    path !== vocabularyGuardPath &&
    path !== vocabularyGuardTestPath &&
    usesRetiredTargetFailureVocabulary(content),
);
if (retiredVocabulary.length > 0)
  failures.push(
    `retired target-failure vocabulary (raise a TargetFailure kind instead; see docs/reference/target-failures.md):\n${retiredVocabulary.map(({ path }) => `  ${path}`).join("\n")}`,
  );

for (const key of baselineTexts.keys())
  if (!checkedBaselineKeys.has(key))
    failures.push(
      `${relative(root, join(baselineDirectory, `${key}.json`))} names no counted guard; delete it or restore its guard.`,
    );
for (const key of checkedBaselineKeys) {
  const path = join(baselineDirectory, `${key}.json`);
  const shown = relative(root, path);
  const baselineFile = reconcileBaselineFile(
    baselineTexts.get(key),
    baselines[key],
    shrinkBaselines,
  );
  if (baselineFile.action === "write") {
    await writeFile(path, baselineFile.text);
    console.log(`Rewrote ${shown}.`);
  } else if (baselineFile.action === "delete") {
    await rm(path);
    console.log(`Removed ${shown}; its guard has no remaining copies.`);
  } else if (baselineFile.action === "reject")
    failures.push(
      `${shown} is not in its written form (paths sorted by code unit); rewrite it with \`node scripts/verify/architecture-guards.mjs --shrink-baselines\`.`,
    );
}
if (baselinesShrunk) console.log("Lowered counted baselines.");

if (failures.length > 0) {
  console.error(`Architecture guards failed:\n\n${failures.join("\n\n")}\n`);
  process.exit(1);
}
console.log(`Architecture guards passed across ${files.length} source files.`);
