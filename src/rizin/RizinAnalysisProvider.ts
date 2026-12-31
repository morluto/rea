import { basename, join } from "node:path";
import { constants as fsConstants } from "node:fs";
import { access, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import type {
  AnalysisClient,
  AnalysisExecution,
  AnalysisOperation,
  AnalysisProfileResolution,
  AnalysisProfileResolutionOptions,
  AnalysisProviderCandidate,
  AnalysisProviderInspectionOptions,
  CapabilityDescriptor,
  ExecutionOptions,
  ProviderAvailability,
  ProviderIdentity,
  ProviderTargetSupport,
} from "../ports/AnalysisProvider.js";
import type {
  BinaryArchitecture,
  BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  occupiedHostCapacityConstraint,
  OwnerCancellation,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { createAnalysisExecution } from "../ports/AnalysisProvider.js";
import {
  createAnalysisProfile,
  type AnalysisProfileCommitment,
} from "../domain/analysisProfile.js";
import {
  analysisErrorWithCleanupDependencies,
  providerCleanupErrorFromFailures,
  withInheritedCleanupOwnership,
} from "../domain/analysisErrorCleanup.js";
import { err, ok, type Result } from "../domain/result.js";
import type { EngineCloseReport } from "../domain/engineCloseReport.js";
import type { EvidenceSubjectTarget } from "../domain/evidence.js";
import {
  binaryTargetIdentity,
  binaryTargetSelection,
  targetIdentityKey,
} from "../domain/targetIdentity.js";
import {
  MAX_BYTE_SEARCH_MATCHES,
  validateBytePatternValue,
} from "../domain/native/bytePattern.js";
import {
  INSTRUCTION_SEARCH_BUDGET_SETTING,
  MAX_INSTRUCTION_SEARCH_MATCHES,
} from "../domain/native/nativeInstructionSearch.js";
import { DEFAULT_GHIDRA_INSTRUCTION_SEARCH_MAX_INSTRUCTIONS } from "../domain/analysisResourceLimits.js";
import { currentAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  DEFAULT_GHIDRA_C_PARENTHESIS_DEPTH,
  DEFAULT_GHIDRA_SIGNATURE_MAX_UTF16,
  DEFAULT_GHIDRA_TYPE_DECLARATIONS_MAX_UTF16,
  MAXIMUM_GHIDRA_C_PARENTHESIS_DEPTH,
  MAXIMUM_GHIDRA_SIGNATURE_MAX_UTF16,
  MAXIMUM_GHIDRA_TYPE_DECLARATIONS_MAX_UTF16,
  MINIMUM_GHIDRA_C_PARENTHESIS_DEPTH,
  MINIMUM_GHIDRA_C_TEXT_UTF16,
} from "../domain/analysisResourceLimits.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { byteToHex } from "../kernel/byteToHex.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { matchRegexValues } from "../process/RegexMatcher.js";
import {
  execFileOutput,
  execFileOutputFailure,
  spawnCapacityExhausted,
} from "../process/ExecFileOutput.js";
import { posixPathCandidates } from "../process/executableSearch.js";

const RIZIN_VERIFIED_ARCHITECTURES = {
  x86: false,
  x86_64: true,
  arm: false,
  arm64: true,
  arm64_32: false,
  mips: false,
  "6502": false,
  riscv: false,
  powerpc: false,
  m68k: false,
  hexagon: false,
  xtensa: false,
  "8051": false,
} as const satisfies Record<BinaryArchitecture, boolean>;
import {
  probeRizinSessionVersion,
  parseRizinVersion,
  RIZIN_SESSION_FLOOR,
} from "./RizinDoctor.js";
import { resolveWindowsProviderExecutableBounded } from "../process/ProviderExecutable.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  RizinAnalysisSessionManager,
  type RizinCommandResult,
} from "./RizinAnalysisSessionManager.js";
import { rizinLookupFailure } from "./RizinExecutable.js";
import { rizinRollbackFailure } from "./RizinRollbackFailure.js";

import { rizinAnalysisCapabilities } from "./RizinAnalysisCapabilities.js";
import {
  RIZIN_ANALYSIS_PROVIDER_IDENTITY,
  type RizinAnalysisOperation,
} from "./RizinAnalysisProviderMetadata.js";

const HEX_ADDRESS = /^0x[0-9a-f]+$/u;
const INTEGER_LITERAL = /^-?\d+$/u;
const DEFAULT_POSIX_SEARCH_PATH = "/usr/local/bin:/usr/bin:/bin";
const RIZIN_CARRIED_PATH = /^[A-Za-z0-9._/\\:-]+$/u;
const RIZIN_PROCEDURE_SELECTOR = /^(?:0x[0-9a-fA-F]+|[A-Za-z0-9_.:\-]+)$/u;
const RIZIN_STRUCTURE_FLAG = /^(?:section\.|segment\.|aav\.)/u;

type NativeInteger = number | bigint;

type RizinPseudocodeObservation =
  | {
      readonly text: string;
      readonly representation: {
        readonly language: string;
        readonly representation: string;
      };
      readonly limitations: readonly string[];
    }
  | {
      readonly text: null;
      readonly absenceReason: string;
      readonly limitations: readonly string[];
    };

const RIZIN_DECOMPILER_PLUGINS = [
  {
    plugin: "ghidra",
    command: "pdg",
    limitation:
      "Pseudo-code comes from the rz-ghidra `pdg` decompiler plugin, not original source and not comparable with another provider's text.",
  },
  {
    plugin: "jsdec",
    command: "pdd",
    limitation:
      "Pseudo-code comes from the jsdec `pdd` decompiler plugin, not original source and not comparable with another provider's text.",
  },
] as const;

const JSDEC_PSEUDOCODE_BANNER = "/* jsdec pseudo code output */";
const isBenignJsdecStderr = (message: string): boolean =>
  message
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .every(
      (line) =>
        line.startsWith("ERROR: Command 'ec*' does not exist.") ||
        line.startsWith("ERROR: Displaying the help of command 'ec'.") ||
        line.startsWith("ERROR: Usage: ec[") ||
        line.startsWith("| "),
    );

type JsonReviverContext = { readonly source?: string };

const parseRizinJson = (text: string): unknown =>
  JSON.parse(text, (_key, value, context?: JsonReviverContext) => {
    if (typeof value !== "number" || Number.isSafeInteger(value)) return value;
    const source = context?.source ?? "";
    return INTEGER_LITERAL.test(source) ? BigInt(source) : value;
  });

const hex = (value: unknown): string => {
  if (typeof value === "bigint") return `0x${value.toString(16)}`;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new TypeError("rizin address is not a finite number");
  return `0x${Math.trunc(value).toString(16)}`;
};

const parseHex = (value: string): bigint => BigInt(value);

const pushMinHeap = <T>(
  heap: T[],
  item: T,
  compare: (left: T, right: T) => number,
): void => {
  heap.push(item);
  let index = heap.length - 1;
  while (index > 0) {
    const parent = (index - 1) >> 1;
    if (compare(heap[index]!, heap[parent]!) >= 0) break;
    const swap = heap[parent]!;
    heap[parent] = heap[index]!;
    heap[index] = swap;
    index = parent;
  }
};

const popMinHeap = <T>(
  heap: T[],
  compare: (left: T, right: T) => number,
): T | undefined => {
  if (heap.length === 0) return undefined;
  const top = heap[0];
  const last = heap.pop()!;
  if (heap.length === 0) return top;
  heap[0] = last;
  let index = 0;
  for (;;) {
    const left = index * 2 + 1;
    const right = left + 1;
    let smallest = index;
    if (left < heap.length && compare(heap[left]!, heap[smallest]!) < 0)
      smallest = left;
    if (right < heap.length && compare(heap[right]!, heap[smallest]!) < 0)
      smallest = right;
    if (smallest === index) break;
    const swap = heap[smallest]!;
    heap[smallest] = heap[index]!;
    heap[index] = swap;
    index = smallest;
  }
  return top;
};

const nativeInteger = (value: unknown, what: string): NativeInteger => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value))
    return Number.isSafeInteger(value) ? value : BigInt(Math.trunc(value));
  throw new TypeError(`rizin ${what} is not a finite integer`);
};

const plus = (value: NativeInteger, delta: NativeInteger): bigint =>
  BigInt(value) + BigInt(delta);

const jsonArray = (output: string): unknown[] => {
  const parsed: unknown = parseRizinJson(output);
  if (!Array.isArray(parsed)) throw new TypeError("expected a JSON array");
  return parsed;
};

const field = (value: unknown, name: string): unknown =>
  isRecord(value) ? value[name] : undefined;

const entryAddress = (entry: unknown): NativeInteger =>
  nativeInteger(
    field(entry, "addr") ?? field(entry, "offset") ?? field(entry, "address"),
    "function address",
  );

interface TypeHeld {
  readonly kind: "struct" | "union" | "enum" | "typedef";
  readonly definition: string;
}

const describeType = (held: TypeHeld | undefined): string | undefined =>
  held === undefined ? undefined : `${held.kind} ${held.definition}`;

const typeSizeBytes = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value / 8 : null;

const commentWriteCommand = (target: string, text: string): string =>
  `CC- @ ${target}; CCu base64:${Buffer.from(text, "utf8").toString("base64")} @ ${target}`;

const commentRestoreCommand = (
  target: string,
  prior: string | undefined,
): string =>
  prior !== undefined && prior.length > 0
    ? commentWriteCommand(target, prior)
    : `CC- @ ${target}`;

const prototypeWriteValue = (prototype: string): string | undefined => {
  const trimmed = prototype.trim();
  if (trimmed.length === 0) return undefined;
  const body = trimmed.endsWith(";") ? trimmed.slice(0, -1).trimEnd() : trimmed;
  return body.includes(";") ? undefined : body;
};

const isWordCharacter = (character: string | undefined): boolean =>
  character !== undefined && /\w/u.test(character);

const aliasNamesAt = (
  source: string,
  start: number,
): { names: string[]; end: number } => {
  const names: string[] = [];
  let cursor = start;
  for (;;) {
    while (cursor < source.length && /\s/u.test(source[cursor] ?? ""))
      cursor += 1;
    const name = /^[A-Za-z_]\w*/u.exec(source.slice(cursor))?.[0];
    if (name === undefined) return { names, end: cursor };
    names.push(name);
    cursor += name.length;
    while (cursor < source.length && /\s/u.test(source[cursor] ?? ""))
      cursor += 1;
    const separator = source[cursor];
    if (separator === ",") {
      cursor += 1;
      continue;
    }
    return { names, end: separator === ";" ? cursor + 1 : cursor };
  }
};

const collectBraceTypedefAliases = (source: string): string[] => {
  const names: string[] = [];
  let depth = 0;
  let typedefDepth = -1;
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (character === undefined) break;
    if (character === "{") {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === "}") {
      depth -= 1;
      index += 1;
      if (typedefDepth === depth) {
        const { names: aliases, end } = aliasNamesAt(source, index);
        names.push(...aliases);
        if (end > index) index = end;
        typedefDepth = -1;
      }
      continue;
    }
    if (
      source.startsWith("typedef", index) &&
      !isWordCharacter(source[index - 1]) &&
      !isWordCharacter(source[index + 7])
    ) {
      typedefDepth = depth;
      index += 7;
      continue;
    }
    if (character === ";" && typedefDepth === depth) typedefDepth = -1;
    index += 1;
  }
  return names;
};

const C_TYPE_KEYWORDS = new Set([
  "const",
  "volatile",
  "restrict",
  "unsigned",
  "signed",
  "long",
  "short",
  "int",
  "char",
  "void",
  "float",
  "double",
  "struct",
  "union",
  "enum",
  "typedef",
  "static",
  "extern",
  "inline",
  "_Atomic",
  "_Bool",
]);

const aliasNamesInDeclarator = (declarator: string): string[] => {
  const pointerAlias =
    /\(\s*\*+\s*(?:(?:const|volatile|restrict)\s+)*([A-Za-z_]\w*)\s*\)/u.exec(
      declarator,
    );
  if (pointerAlias?.[1] !== undefined) return [pointerAlias[1]];
  const beforeArray = declarator.split("[")[0] ?? declarator;
  const name = [...beforeArray.matchAll(/[A-Za-z_]\w*/gu)]
    .map((match) => match[0])
    .filter((word) => !C_TYPE_KEYWORDS.has(word))
    .pop();
  return name === undefined ? [] : [name];
};

const collectNonBraceTypedefAliases = (source: string): string[] => {
  const names: string[] = [];
  for (const match of source.matchAll(/\btypedef\b/gu)) {
    const start = match.index + match[0].length;
    let end = start;
    let nested = 0;
    let braced = false;
    while (end < source.length) {
      const character = source[end];
      if (character === "(" || character === "[" || character === "{") {
        if (character === "{") braced = true;
        nested += 1;
      } else if (character === ")" || character === "]" || character === "}") {
        nested -= 1;
      } else if (character === ";" && nested <= 0) break;
      end += 1;
    }
    if (braced) continue;
    let segmentStart = start;
    let depth = 0;
    for (let index = start; index <= end; index += 1) {
      const character = source[index];
      if (character === "(" || character === "[") depth += 1;
      else if (character === ")" || character === "]") depth -= 1;
      if ((character === "," && depth <= 0) || index === end) {
        names.push(
          ...aliasNamesInDeclarator(source.slice(segmentStart, index)),
        );
        segmentStart = index + 1;
      }
    }
  }
  return names;
};

type DeclaredTypeName = "struct" | "union" | "enum" | "typedef";

const collectDeclaredTypes = (
  source: string,
): Map<string, Set<DeclaredTypeName>> => {
  const declared = new Map<string, Set<DeclaredTypeName>>();
  const add = (name: string, kind: DeclaredTypeName): void => {
    const kinds = declared.get(name) ?? new Set<DeclaredTypeName>();
    kinds.add(kind);
    declared.set(name, kinds);
  };
  for (const match of source.matchAll(
    /\b(struct|union|enum)\s+([A-Za-z_]\w*)\s*\{/gu,
  )) {
    const kind = match[1] as "struct" | "union" | "enum" | undefined;
    const name = match[2];
    if (kind !== undefined && name !== undefined) add(name, kind);
  }
  for (const name of [
    ...collectBraceTypedefAliases(source),
    ...collectNonBraceTypedefAliases(source),
  ])
    add(name, "typedef");
  return declared;
};

const mnemonicOf = (hit: Readonly<Record<string, unknown>>): string => {
  const text =
    field(hit, "opstr") ?? field(hit, "disasm") ?? field(hit, "opcode");
  return typeof text === "string" ? (text.trim().split(/\s+/u)[0] ?? "") : "";
};

const pdfInstructions = (text: string): unknown[] => {
  const parsed: unknown = parseRizinJson(text);
  if (isRecord(parsed) && Array.isArray(parsed["ops"])) return parsed["ops"];
  throw new TypeError("expected a pdfj reply with an ops array");
};

const rizinReferenceKind = (type: string) => ({
  available: true as const,
  provenance: "rizin-analysis",
  type,
  flow: type === "CALL" || type === "CODE",
  call: type === "CALL",
  jump: type === "CODE",
  data: type === "DATA" || type === "STRING",
  read: false,
  write: false,
  indirect: false,
  computed: false,
  conditional: false,
  terminal: false,
  primary: false,
  operand_index: 0,
  external: false,
});

const rizinXrefReference = (
  entry: Record<string, unknown>,
  sourceAddress: string,
  targetAddress: string,
) => {
  const rawType = field(entry, "type");
  const type = typeof rawType === "string" ? rawType : "UNKNOWN";
  return {
    target_address: targetAddress,
    type,
    call: type === "CALL",
    jump: type === "CODE",
    indirect: false,
    computed: false,
    operand_index: 0,
    source_address: sourceAddress,
    data: type === "DATA" || type === "STRING",
    provenance: "rizin-analysis",
    source: "analysis",
  };
};

const rizinAddressOf = (
  entry: Record<string, unknown>,
  names: readonly string[],
): bigint | undefined => {
  for (const name of names) {
    const value = field(entry, name);
    if (typeof value === "number" && Number.isFinite(value))
      return BigInt(Math.trunc(value));
    if (typeof value === "bigint") return value;
  }
  return undefined;
};

const rizinInstructionFlow = (entry: Record<string, unknown>) => {
  const rawType = field(entry, "type");
  const type = typeof rawType === "string" ? rawType : "unknown";
  const call = ["call", "rcall", "icall", "ircall", "ucall"].includes(type);
  const jump = [
    "jmp",
    "cjmp",
    "rjmp",
    "ijmp",
    "irjmp",
    "ujmp",
    "ucjmp",
  ].includes(type);
  const computed = [
    "rcall",
    "icall",
    "ircall",
    "ucall",
    "rjmp",
    "ijmp",
    "irjmp",
    "ujmp",
  ].includes(type);
  const conditional = type === "cjmp" || type === "ucjmp";
  const destination = rizinAddressOf(entry, ["jump"]);
  const direct =
    destination !== undefined && !computed && (call || jump)
      ? [hex(destination)]
      : [];
  const kind = call
    ? "call"
    : jump
      ? "jump"
      : type === "ret"
        ? "return"
        : ["trap", "swi", "invalid", "illegal"].includes(type)
          ? "terminal"
          : type === "unknown"
            ? "unavailable"
            : "fallthrough";
  return {
    kind,
    conditional,
    computed,
    direct_destinations: direct,
    ...(type === "unknown"
      ? {}
      : {
          classification_evidence: [
            { source: "rizin-analysis-op-type", value: type },
          ],
        }),
  };
};

type RizinOperandComponent = {
  kind: "register" | "immediate" | "address" | "unknown";
  text: string;
  value: string | null;
  bit_width: number | null;
};

const RIZIN_OPERAND_TYPES: Readonly<Record<string, number>> = {
  reg: 1,
  imm: 2,
  mem: 3,
};

const rizinBitWidth = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;

const rizinSignedHex = (value: bigint): string =>
  value < 0n ? `-0x${(-value).toString(16)}` : `0x${value.toString(16)}`;

const rizinOperandTexts = (opcode: string, mnemonic: string): string[] => {
  const trimmed = opcode.trim();
  if (mnemonic.length === 0 || !trimmed.startsWith(mnemonic)) return [];
  const rest = trimmed.slice(mnemonic.length);
  if (!/^\s/u.test(rest)) return [];
  const operands = rest.trim();
  if (operands.length === 0) return [];
  const texts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < operands.length; index += 1) {
    const character = operands[index];
    if (character === "[" || character === "{" || character === "(") depth += 1;
    else if (character === "]" || character === "}" || character === ")")
      depth = Math.max(0, depth - 1);
    else if (character === "," && depth === 0) {
      texts.push(operands.slice(start, index).trim());
      start = index + 1;
    }
  }
  texts.push(operands.slice(start).trim());
  return texts;
};

const rizinOperandComponents = (
  operand: Record<string, unknown>,
): RizinOperandComponent[] => {
  const type = field(operand, "type");
  if (type === "reg") {
    const value = field(operand, "value");
    if (typeof value !== "string") return [];
    return [
      {
        kind: "register",
        text: value,
        value,
        bit_width: rizinBitWidth(field(operand, "nbits")),
      },
    ];
  }
  if (type === "imm") {
    const value = field(operand, "value");
    if (typeof value !== "number" && typeof value !== "bigint") return [];
    return [
      {
        kind: "immediate",
        text: String(value),
        value: rizinSignedHex(BigInt(value)),
        bit_width: rizinBitWidth(field(operand, "nbits")),
      },
    ];
  }
  if (type === "mem") {
    const components: RizinOperandComponent[] = [];
    for (const name of ["base", "index"]) {
      const register = field(operand, name);
      if (typeof register === "string" && register.length > 0)
        components.push({
          kind: "register",
          text: register,
          value: register,
          bit_width: rizinBitWidth(field(operand, "nbits")),
        });
    }
    const displacement = field(operand, "disp");
    if (
      (typeof displacement === "number" && displacement !== 0) ||
      (typeof displacement === "bigint" && displacement !== 0n)
    )
      components.push({
        kind: "immediate",
        text: String(displacement),
        value: rizinSignedHex(BigInt(displacement)),
        bit_width: null,
      });
    return components;
  }
  return [];
};

const rizinInstructionOperands = (entry: Record<string, unknown>) => {
  const operands = field(field(entry, "opex"), "operands");
  if (!Array.isArray(operands)) return [];
  const opcode =
    typeof field(entry, "opcode") === "string"
      ? String(field(entry, "opcode"))
      : "";
  const mnemonic =
    typeof field(entry, "mnemonic") === "string"
      ? String(field(entry, "mnemonic"))
      : "";
  const texts = rizinOperandTexts(opcode, mnemonic);
  return operands.map((operand, index) => {
    const record = isRecord(operand) ? operand : {};
    const type =
      typeof field(record, "type") === "string"
        ? String(field(record, "type"))
        : "unknown";
    return {
      index,
      raw: texts[index] ?? "",
      provider_type: RIZIN_OPERAND_TYPES[type] ?? 0,
      components: rizinOperandComponents(record),
      memory_addressing: "unavailable" as const,
    };
  });
};

const rizinProcedureInventory = (
  address: string,
  name: string,
  importStubs: ReadonlySet<string>,
) => {
  const stub = name.startsWith("sym.imp.") || importStubs.has(address);
  return { external: stub, thunk: stub, thunk_target: null };
};

const rizinProcedureClassification = (
  address: string,
  name: string,
  importStubs: ReadonlySet<string>,
) => {
  const inventory = rizinProcedureInventory(address, name, importStubs);
  return {
    ...inventory,
    provenance: inventory.external ? "rizin-import" : "rizin-function",
  };
};

interface NativeRange {
  readonly name: string;
  readonly start: bigint;
  readonly end: bigint;
}

const ioMapRanges = (maps: ReadonlyArray<unknown>): NativeRange[] =>
  maps
    .map((entry) => ({
      name: String(field(entry, "name") ?? "") || "io-map",
      start: BigInt(nativeInteger(field(entry, "from"), "map start")),
      end: BigInt(nativeInteger(field(entry, "to"), "map end")),
    }))
    .filter(({ start, end }) => end > start)
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));

type ScannedRange = NativeRange & {
  readonly segment: string;
  readonly mapped: boolean;
};

const patternMatchesAt = (
  data: readonly number[],
  offset: number,
  pattern: string,
): boolean => {
  for (let index = 0; index < pattern.length; index += 2) {
    const byte = data[offset + index / 2];
    if (byte === undefined) return false;
    const high = pattern[index];
    const low = pattern[index + 1];
    if (high === undefined || low === undefined) return false;
    if (high !== "." && Number.parseInt(high, 16) !== byte >> 4) return false;
    if (low !== "." && Number.parseInt(low, 16) !== (byte & 0xf)) return false;
  }
  return true;
};

const splitRangesAcrossIoMaps = (
  clipped: readonly NativeRange[],
  maps: readonly NativeRange[],
): ScannedRange[] => {
  const boundaries = new Set<bigint>();
  for (const range of clipped) {
    boundaries.add(range.start);
    boundaries.add(range.end);
  }
  const sortedMaps = [...maps].sort((left, right) =>
    left.start < right.start ? -1 : left.start > right.start ? 1 : 0,
  );
  const furthestEnd: bigint[] = [];
  for (const [index, map] of sortedMaps.entries())
    furthestEnd[index] =
      index === 0 || map.end > furthestEnd[index - 1]!
        ? map.end
        : furthestEnd[index - 1]!;
  for (const map of sortedMaps)
    for (const range of clipped) {
      if (map.start > range.start && map.start < range.end)
        boundaries.add(map.start);
      if (map.end > range.start && map.end < range.end) boundaries.add(map.end);
    }
  const ordered = [...boundaries].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  const segments: ScannedRange[] = [];
  for (const range of clipped) {
    const cuts = [
      range.start,
      ...ordered.filter((edge) => edge > range.start && edge < range.end),
      range.end,
    ];
    for (let cut = 0; cut < cuts.length - 1; cut += 1) {
      const start = cuts[cut]!;
      const end = cuts[cut + 1]!;
      let low = 0;
      let high = sortedMaps.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (sortedMaps[middle]!.start <= start) low = middle + 1;
        else high = middle;
      }
      let map: NativeRange | undefined;
      for (let probe = low - 1; probe >= 0; probe -= 1) {
        const candidate = sortedMaps[probe]!;
        if (candidate.end >= end) {
          map = candidate;
          break;
        }
        if (furthestEnd[probe]! < end) break;
      }
      segments.push({
        name: map?.name ?? range.name,
        segment: range.name,
        start,
        end,
        mapped: map !== undefined,
      });
    }
  }
  return segments.sort((left, right) =>
    left.start < right.start ? -1 : left.start > right.start ? 1 : 0,
  );
};

const mappedReadLength = (
  ranges: readonly NativeRange[],
  target: bigint,
  length: bigint,
): number => {
  let cursor = target;
  for (const { start, end } of ranges) {
    if (end <= cursor) continue;
    if (start > cursor) break;
    cursor = end;
    if (cursor - target >= length) return Number(length);
  }
  return Number(cursor - target);
};

const READ_CHUNK_BYTES = 1_048_576;

type SearchRequest =
  | { readonly mode: "literal"; readonly match: (text: string) => boolean }
  | {
      readonly mode: "regex";
      readonly pattern: string;
      readonly caseSensitive: boolean;
    };

const satisfiesSessionFloor = (version: string): boolean => {
  const [major, minor, patch = 0] = version.split(".").map(Number);
  if (major === undefined || minor === undefined) return false;
  const floor = RIZIN_SESSION_FLOOR;
  if (major !== floor.major) return major > floor.major;
  if (minor !== floor.minor) return minor > floor.minor;
  return (Number.isFinite(patch) ? patch : 0) >= floor.patch;
};

type ExecutableScan =
  | { readonly executable: string; readonly exhausted: false }
  | { readonly missing: true; readonly exhausted: boolean }
  | { readonly invalidPathext: string; readonly exhausted: false };

const EXECUTABLE_SCAN_DEADLINE_MS = 5_000;

const raceBounded = async (
  probe: Promise<boolean>,
  budgetMs: number,
): Promise<boolean | "expired"> => {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), budgetMs);
  });
  try {
    return await Promise.race([probe, expired]);
  } finally {
    clearTimeout(timer);
  }
};

const candidateLaunchFailure = (cause: unknown): string | undefined => {
  const failure = execFileOutputFailure(cause);
  if (failure?.spawnFailed !== true || spawnCapacityExhausted(failure))
    return undefined;
  return `spawn ${String(failure.code)}`;
};

const resolvePosixExecutable = async (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  skip: ReadonlySet<string> = new Set(),
): Promise<ExecutableScan> => {
  const candidates = (
    command.includes("/")
      ? [command]
      : [
          ...posixPathCandidates(
            command,
            environment.PATH ?? DEFAULT_POSIX_SEARCH_PATH,
            { relativeEntries: "skip" },
          ),
        ].map((candidate) => candidate.path)
  ).filter((candidate) => !skip.has(candidate));
  const began = performance.now();
  for (const candidate of candidates) {
    const budget = EXECUTABLE_SCAN_DEADLINE_MS - (performance.now() - began);
    if (budget <= 0) return { missing: true, exhausted: true };
    const usable = await raceBounded(
      (async () => {
        try {
          await access(candidate, fsConstants.X_OK);
          return (await stat(candidate)).isFile();
        } catch {
          return false;
        }
      })(),
      budget,
    );
    if (usable === "expired") return { missing: true, exhausted: true };
    if (usable) return { executable: candidate, exhausted: false };
  }
  return { missing: true, exhausted: false };
};

const unlaunchableAvailability = (
  broken: { readonly executable: string; readonly reason: string },
  environment: Readonly<NodeJS.ProcessEnv>,
): ProviderAvailability => ({
  status: "unavailable",
  code: "executable_missing",
  reason: `REA found ${broken.executable} but could not start it (${broken.reason}); rizin analysis needs an executable that runs.`,
  remediation:
    "Repair or remove the broken executable, install rizin, or set REA_RIZIN_COMMAND to an executable rizin.",
  diagnostics: {
    configured: environment.REA_RIZIN_COMMAND !== undefined,
    command: broken.executable,
  },
});

interface LaunchAwareness {
  readonly unlaunchable: Set<string>;
  launchFailure:
    | { readonly executable: string; readonly reason: string }
    | undefined;
}

interface RizinProcedureIdentity {
  readonly address: string;
  readonly name: string;
  readonly classification: {
    readonly external: boolean;
    readonly thunk: boolean;
    readonly thunk_target: string | null;
    readonly provenance: string;
  };
  readonly body:
    | { readonly available: false; readonly reason: string }
    | {
        readonly available: true;
        readonly provenance: "rizin-function";
        readonly ranges: readonly {
          readonly start: string;
          readonly end: string;
        }[];
        readonly total_bytes: number;
        readonly span_bytes: number;
        readonly non_contiguous: boolean;
        readonly contains_entry: boolean;
      };
}

interface RizinReferenceEdge {
  readonly source_address: string;
  readonly target_address: string;
  readonly source_procedure: RizinProcedureIdentity | null;
  readonly target_procedure: RizinProcedureIdentity | null;
  readonly kind: ReturnType<typeof rizinReferenceKind>;
}

export class RizinAnalysisProvider implements AnalysisProviderCandidate {
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  #versionSupport:
    | {
        readonly executable: string;
        readonly verdict:
          | "supported"
          | "unsupported"
          | "unrecognized"
          | "unlaunchable";
        readonly reason?: string;
        readonly version?: string;
      }
    | undefined;
  #versionProbe:
    | { readonly executable: string; readonly settled: Promise<void> }
    | undefined;
  #versionGeneration = 0;
  #resolvedAvailability: ExecutableScan | undefined;
  readonly #launches: LaunchAwareness = {
    unlaunchable: new Set(),
    launchFailure: undefined,
  };

  constructor(environment: Readonly<NodeJS.ProcessEnv> = process.env) {
    this.#environment = { ...environment };
  }

  identity() {
    return RIZIN_ANALYSIS_PROVIDER_IDENTITY;
  }

  #probeVersion(executable: string): void {
    if (this.#versionProbe?.executable === executable) return;
    this.#versionSupport = undefined;
    const generation = ++this.#versionGeneration;
    const settled: Promise<void> = execFileOutput(executable, ["-v"], {
      timeout: 5_000,
      env: { ...this.#environment },
      stopSignal: "SIGTERM",
      maxBuffer: 64 * 1024,
    })
      .then((output) => {
        if (
          this.#versionGeneration !== generation ||
          this.#versionProbe?.settled !== settled
        )
          return;
        const version =
          output.stdoutInvalidUtf8 === true || output.stderrInvalidUtf8 === true
            ? null
            : parseRizinVersion(output.stdout);
        this.#versionSupport = {
          executable,
          verdict:
            version === null
              ? "unrecognized"
              : satisfiesSessionFloor(version)
                ? "supported"
                : "unsupported",
          ...(version === null ? {} : { version }),
        };
      })
      .catch((cause) => {
        const reason = candidateLaunchFailure(cause);
        if (
          reason !== undefined &&
          this.#versionGeneration === generation &&
          this.#versionProbe?.settled === settled
        )
          this.#versionSupport = {
            executable,
            verdict: "unlaunchable",
            reason,
          };
      })
      .finally(() => {
        if (
          this.#versionGeneration === generation &&
          this.#versionProbe?.settled === settled
        )
          this.#versionProbe = undefined;
      });
    this.#versionProbe = { executable, settled };
  }

  async #probeVersionForProfile(
    executable: string,
    signal?: AbortSignal,
  ): Promise<FreshVersionProbe> {
    try {
      const output = await execFileOutput(executable, ["-v"], {
        timeout: 10_000,
        env: { ...this.#environment },
        stopSignal: "SIGTERM",
        maxBuffer: 64 * 1024,
        ...(signal === undefined ? {} : { signal }),
      });
      if (signal?.aborted)
        return { verdict: "error", error: cancelledBy("open_binary", signal) };
      if (
        output.stdoutInvalidUtf8 === true ||
        output.stderrInvalidUtf8 === true
      )
        return { verdict: "unrecognized" };
      const version = parseRizinVersion(output.stdout);
      if (version === null) return { verdict: "unrecognized" };
      return satisfiesSessionFloor(version)
        ? { verdict: "supported", version }
        : { verdict: "unsupported", version };
    } catch (cause) {
      if (signal?.aborted)
        return { verdict: "error", error: cancelledBy("open_binary", signal) };
      const reason = candidateLaunchFailure(cause);
      if (reason !== undefined) return { verdict: "launch_failure", reason };
      return {
        verdict: "error",
        error: new AnalysisCapabilityUnavailableError(
          RIZIN_ANALYSIS_PROVIDER_IDENTITY.id,
          "open_binary",
          `Unable to run ${executable} -v: ${errorMessage(cause)}`,
          { retry: "change_first" },
        ),
      };
    }
  }

  #publishVersionSupport(
    executable: string,
    support:
      | { readonly verdict: "supported"; readonly version: string }
      | { readonly verdict: "unsupported"; readonly version: string }
      | { readonly verdict: "unrecognized" },
  ): void {
    this.#versionGeneration += 1;
    this.#versionProbe = undefined;
    this.#versionSupport =
      support.verdict === "unrecognized"
        ? { executable, verdict: "unrecognized" }
        : {
            executable,
            verdict: support.verdict,
            version: support.version,
          };
  }

  #invalidateVersionSupport(): void {
    this.#versionGeneration += 1;
    this.#versionProbe = undefined;
    this.#versionSupport = undefined;
  }

  async #availabilityExecutable(signal?: AbortSignal): Promise<ExecutableScan> {
    const command = this.#environment.REA_RIZIN_COMMAND ?? "rizin";
    if (HOST_PLATFORM.platform !== "win32") {
      return await resolvePosixExecutable(
        command,
        this.#environment,
        command.includes("/") ? undefined : this.#launches.unlaunchable,
      );
    }
    const resolved = await resolveWindowsProviderExecutableBounded(
      command,
      this.#environment,
      signal,
    );
    if (!resolved.ok)
      return resolved.error.kind === "expired"
        ? { missing: true, exhausted: true }
        : resolved.error.kind === "invalid_extension"
          ? { invalidPathext: resolved.error.extension, exhausted: false }
          : { missing: true, exhausted: false };
    return { executable: resolved.value, exhausted: false };
  }

  async inspectAvailability(
    options?: AnalysisProviderInspectionOptions,
  ): Promise<ProviderAvailability> {
    const signal = options?.signal;
    const command = this.#environment.REA_RIZIN_COMMAND ?? "rizin";
    const skippable =
      HOST_PLATFORM.platform !== "win32" && !command.includes("/");
    this.#invalidateVersionSupport();
    if (skippable) {
      this.#launches.unlaunchable.clear();
      this.#launches.launchFailure = undefined;
    }
    const probed = new Map<string, number>();
    for (;;) {
      if (signal?.aborted) return this.#inspectAvailabilitySync();
      const resolution = await this.#availabilityExecutable(signal);
      if (!resolution.exhausted) this.#resolvedAvailability = resolution;
      const cached = this.#resolvedAvailability;
      const executable =
        cached !== undefined && "executable" in cached
          ? cached.executable
          : undefined;
      const verdict = this.#versionSupport;
      if (
        skippable &&
        executable !== undefined &&
        verdict?.executable === executable &&
        verdict.verdict === "unlaunchable"
      ) {
        this.#launches.unlaunchable.add(executable);
        this.#launches.launchFailure = {
          executable,
          reason: verdict.reason ?? "spawn failed",
        };
        this.#versionSupport = undefined;
        continue;
      }
      const availability = this.#inspectAvailabilitySync();
      if (availability.code !== "runtime_unavailable") return availability;
      if (executable === undefined) return availability;
      if (verdict !== undefined && verdict.executable === executable)
        return availability;
      if ((probed.get(executable) ?? 0) >= 2) return availability;
      probed.set(executable, (probed.get(executable) ?? 0) + 1);
      if (signal?.aborted) return this.#inspectAvailabilitySync();
      this.#probeVersion(executable);
      const probe = this.#versionProbe;
      if (probe !== undefined) {
        if (signal !== undefined) {
          const aborted = new Promise<void>((resolve) => {
            const onAbort = (): void => resolve();
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort);
            void probe.settled.then(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            });
          });
          await Promise.race([probe.settled, aborted]);
        } else {
          await probe.settled;
        }
      }
    }
  }

  #inspectAvailabilitySync(): ProviderAvailability {
    const command = this.#environment.REA_RIZIN_COMMAND ?? "rizin";
    const resolution = this.#resolvedAvailability;
    if (resolution === undefined)
      return {
        status: "unavailable",
        code: "runtime_unavailable",
        reason: `REA has not resolved ${command} yet; discovery runs the filesystem scan and the -v probe.`,
        remediation: "Retry discovery; the scan runs under the discovery call.",
        diagnostics: {
          configured: this.#environment.REA_RIZIN_COMMAND !== undefined,
          command,
        },
      };
    if ("invalidPathext" in resolution)
      return {
        status: "unavailable",
        code: "not_configured",
        reason: `PATHEXT contains the invalid entry ${JSON.stringify(resolution.invalidPathext)}; REA could not resolve ${command} for rizin analysis.`,
        remediation: `Fix the PATHEXT entry ${JSON.stringify(resolution.invalidPathext)} in the environment that resolves REA_RIZIN_COMMAND; every entry must name a filename extension starting with a dot. Install advice does not apply: the command itself was never searched.`,
        diagnostics: {
          configured: this.#environment.REA_RIZIN_COMMAND !== undefined,
          command,
        },
      };
    const broken = this.#launches.launchFailure;
    if ("missing" in resolution)
      return broken === undefined
        ? {
            status: "unavailable",
            code: "executable_missing",
            reason: `REA did not find ${command} as an executable file; rizin analysis needs the executable.`,
            remediation: `Install rizin, or set REA_RIZIN_COMMAND to an executable rizin. Check execute permission on the command and search permission on its parent directories.`,
            diagnostics: {
              configured: this.#environment.REA_RIZIN_COMMAND !== undefined,
              command,
            },
          }
        : unlaunchableAvailability(broken, this.#environment);
    const executable = resolution.executable;
    const verdict = this.#versionSupport;
    if (verdict !== undefined && verdict.executable === executable) {
      const floor = `${RIZIN_SESSION_FLOOR.major}.${RIZIN_SESSION_FLOOR.minor}.${RIZIN_SESSION_FLOOR.patch}`;
      if (verdict.verdict === "unlaunchable")
        return unlaunchableAvailability(
          { executable, reason: verdict.reason ?? "spawn failed" },
          this.#environment,
        );
      if (verdict.verdict !== "supported")
        return {
          status: "unavailable",
          code: "unsupported_version",
          reason:
            verdict.verdict === "unrecognized"
              ? `REA could not read a rizin version from the banner that ${executable} printed, so it cannot confirm the ${floor} session protocol floor.`
              : `Rizin at ${executable} is older than ${floor}, the minimum session protocol version.`,
          remediation:
            verdict.verdict === "unrecognized"
              ? `Point REA_RIZIN_COMMAND at a rizin installation whose -v banner names a release of ${floor} or newer.`
              : `Upgrade rizin to ${floor} or newer, or point REA_RIZIN_COMMAND at such an installation.`,
          diagnostics: {
            configured: this.#environment.REA_RIZIN_COMMAND !== undefined,
            command: executable,
          },
        };
      return {
        status: "available",
        code: null,
        reason: null,
        diagnostics: {
          configured: this.#environment.REA_RIZIN_COMMAND !== undefined,
          command: executable,
        },
      };
    }
    return {
      status: "unavailable",
      code: "runtime_unavailable",
      reason: `REA has no confirmed rizin version verdict for ${executable}; discovery runs the -v probe and waits for it.`,
      remediation:
        "Retry discovery; the probe runs under the discovery call and waits for its verdict.",
      diagnostics: {
        configured: this.#environment.REA_RIZIN_COMMAND !== undefined,
        command: executable,
      },
    };
  }

  capabilities(): readonly CapabilityDescriptor[] {
    return rizinAnalysisCapabilities(this.#inspectAvailabilitySync());
  }

  async resolveAnalysisProfile(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ): Promise<Result<AnalysisProfileResolution, AnalysisError>> {
    const support = this.inspectTargetSupport(target);
    if (support.status === "unsupported")
      return err(
        new AnalysisCapabilityUnavailableError(
          RIZIN_ANALYSIS_PROVIDER_IDENTITY.id,
          "open_binary",
          support.reason ?? "This target is not admitted for rizin analysis.",
          { retry: "never" },
        ),
      );
    const signal = options?.signal;
    const resolved = await this.#ensureResolvedVersion(signal, true);
    if (!resolved.ok) return resolved;
    const identity = {
      ...RIZIN_ANALYSIS_PROVIDER_IDENTITY,
      version: resolved.value,
    };
    return ok({
      profile: createAnalysisProfile(
        identity,
        target.kind === "executable"
          ? {
              target_sha256: target.sha256,
              format: target.format,
              architecture: target.architecture,
            }
          : { target_sha256: target.sha256, format: target.format },
      ),
    });
  }

  async #ensureResolvedVersion(
    signal: AbortSignal | undefined,
    refresh = false,
  ): Promise<Result<string, AnalysisError>> {
    const skippable =
      HOST_PLATFORM.platform !== "win32" &&
      !(this.#environment.REA_RIZIN_COMMAND ?? "rizin").includes("/");
    const refuse = (
      reason: string,
      options: { readonly retry?: "never" } = {},
    ) =>
      err(
        new AnalysisCapabilityUnavailableError(
          RIZIN_ANALYSIS_PROVIDER_IDENTITY.id,
          "open_binary",
          reason,
          options,
        ),
      );
    if (refresh) return await this.#ensureFreshVersion(skippable, signal);
    const attempts = new Map<string, number>();
    for (;;) {
      const resolution = await this.#availabilityExecutable(signal);
      if (signal?.aborted) return err(cancelledBy("open_binary", signal));
      if (!resolution.exhausted) this.#resolvedAvailability = resolution;
      const cached = this.#resolvedAvailability;
      const executable =
        cached !== undefined && "executable" in cached
          ? cached.executable
          : undefined;
      if (executable === undefined)
        return refuse(
          `REA could not resolve ${this.#environment.REA_RIZIN_COMMAND ?? "rizin"} on the search path; install rizin or set REA_RIZIN_COMMAND.`,
        );
      const verdict = this.#versionSupport;
      if (verdict?.executable === executable) {
        if (verdict.verdict === "supported")
          return ok(verdict.version ?? executable);
        if (verdict.verdict === "unsupported")
          return refuse(
            `rizin ${verdict.version ?? "unknown"} cannot provide the replies session-backed analysis requires; upgrade to ${RIZIN_SESSION_FLOOR.major}.${RIZIN_SESSION_FLOOR.minor}.${RIZIN_SESSION_FLOOR.patch} or newer.`,
            { retry: "never" },
          );
        if (verdict.verdict === "unrecognized")
          return refuse(
            `The rizin version output from ${executable} was not a recognized rizin banner; REA cannot confirm the release.`,
            { retry: "never" },
          );
        if (skippable && verdict.verdict === "unlaunchable") {
          this.#launches.unlaunchable.add(executable);
          this.#launches.launchFailure = {
            executable,
            reason: verdict.reason ?? "spawn failed",
          };
          this.#versionSupport = undefined;
          continue;
        }
        return refuse(
          `Unable to run ${executable} -v: ${verdict.reason ?? "the probe did not settle"}`,
        );
      }
      if (signal?.aborted) return err(cancelledBy("open_binary", signal));
      if ((attempts.get(executable) ?? 0) >= 2)
        return refuse(
          `The rizin -v probe for ${executable} settled without a verdict ${String(attempts.get(executable) ?? 0)} times; retry the request.`,
        );
      attempts.set(executable, (attempts.get(executable) ?? 0) + 1);
      this.#probeVersion(executable);
      const probe = this.#versionProbe;
      if (probe === undefined)
        return refuse(
          `The rizin version probe for ${executable} did not settle; retry the request.`,
        );
      if (signal !== undefined) {
        const aborted = new Promise<void>((resolve) => {
          const onAbort = (): void => resolve();
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort);
          void probe.settled.then(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        await Promise.race([probe.settled, aborted]);
      } else {
        await probe.settled;
      }
      if (signal?.aborted) return err(cancelledBy("open_binary", signal));
    }
  }

  async #ensureFreshVersion(
    skippable: boolean,
    signal?: AbortSignal,
  ): Promise<Result<string, AnalysisError>> {
    if (skippable) {
      this.#launches.unlaunchable.clear();
      this.#launches.launchFailure = undefined;
    }
    const refuse = (
      reason: string,
      options: { readonly retry?: "never" } = {},
    ) =>
      err(
        new AnalysisCapabilityUnavailableError(
          RIZIN_ANALYSIS_PROVIDER_IDENTITY.id,
          "open_binary",
          reason,
          options,
        ),
      );
    const attempts = new Map<string, number>();
    for (;;) {
      const resolution = await this.#availabilityExecutable(signal);
      if (signal?.aborted) return err(cancelledBy("open_binary", signal));
      if (!resolution.exhausted) this.#resolvedAvailability = resolution;
      const cached = this.#resolvedAvailability;
      const executable =
        cached !== undefined && "executable" in cached
          ? cached.executable
          : undefined;
      if (executable === undefined)
        return refuse(
          `REA could not resolve ${this.#environment.REA_RIZIN_COMMAND ?? "rizin"} on the search path; install rizin or set REA_RIZIN_COMMAND.`,
        );
      if (skippable && this.#launches.unlaunchable.has(executable))
        return refuse(
          `REA could not resolve a launchable ${this.#environment.REA_RIZIN_COMMAND ?? "rizin"} on the search path; install rizin or set REA_RIZIN_COMMAND.`,
        );
      if ((attempts.get(executable) ?? 0) >= 2)
        return refuse(
          `The rizin -v probe for ${executable} did not produce a usable verdict; retry the request.`,
        );
      attempts.set(executable, (attempts.get(executable) ?? 0) + 1);
      const probe = await this.#probeVersionForProfile(executable, signal);
      if (signal?.aborted) return err(cancelledBy("open_binary", signal));
      if (probe.verdict === "supported") {
        this.#publishVersionSupport(executable, probe);
        return ok(probe.version);
      }
      if (probe.verdict === "unsupported") {
        this.#publishVersionSupport(executable, probe);
        return refuse(
          `rizin ${probe.version} cannot provide the replies session-backed analysis requires; upgrade to ${RIZIN_SESSION_FLOOR.major}.${RIZIN_SESSION_FLOOR.minor}.${RIZIN_SESSION_FLOOR.patch} or newer.`,
          { retry: "never" },
        );
      }
      if (probe.verdict === "unrecognized") {
        this.#publishVersionSupport(executable, probe);
        return refuse(
          `The rizin version output from ${executable} was not a recognized rizin banner; REA cannot confirm the release.`,
          { retry: "never" },
        );
      }
      if (probe.verdict === "error") {
        this.#invalidateVersionSupport();
        return err(probe.error);
      }
      this.#invalidateVersionSupport();
      if (skippable) {
        this.#launches.unlaunchable.add(executable);
        this.#launches.launchFailure = {
          executable,
          reason: probe.reason,
        };
        continue;
      }
      return refuse(`Unable to run ${executable} -v: ${probe.reason}`);
    }
  }

  inspectTargetSupport(target: BinaryTarget): ProviderTargetSupport {
    if (target.kind === "executable") {
      if (target.format === "mach-o-universal")
        return {
          status: "unsupported",
          code: "target_format_unsupported",
          reason:
            "Rizin analysis does not select a universal Mach-O slice in this build; analyze the extracted single-architecture Mach-O instead.",
          diagnostics: {
            target_kind: target.kind,
            target_format: target.format,
          },
        };
      if (target.format === "raw-binary") {
        if (target.rawLoad.architectureVariant !== undefined)
          return {
            status: "unsupported",
            code: "architecture_unsupported",
            reason: `Rizin raw-binary analysis does not apply the ${target.rawLoad.architectureVariant} ISA variant in this build; refuse rather than decode in a different ISA mode.`,
            diagnostics: {
              target_kind: target.kind,
              target_format: target.format,
              architecture: target.architecture,
              architecture_variant: target.rawLoad.architectureVariant,
            },
          };
        if (!RIZIN_VERIFIED_ARCHITECTURES[target.architecture])
          return {
            status: "unsupported",
            code: "architecture_unsupported",
            reason: `REA verified the rizin provider on x86-64 and arm64; raw ${target.architecture} is not admitted yet.`,
            diagnostics: {
              target_kind: target.kind,
              target_format: target.format,
              architecture: target.architecture,
            },
          };
        return {
          status: "supported",
          code: null,
          reason: null,
          diagnostics: {
            target_kind: target.kind,
            target_format: target.format,
            architecture: target.architecture,
            base_address: target.rawLoad.baseAddress,
            entry_point: target.rawLoad.entryPoint,
          },
        };
      }
      if (!RIZIN_VERIFIED_ARCHITECTURES[target.architecture])
        return {
          status: "unsupported",
          code: "architecture_unsupported",
          reason: `REA verified the rizin provider on x86-64 and arm64; ${target.architecture} is not admitted yet.`,
          diagnostics: {
            target_kind: target.kind,
            target_format: target.format,
            architecture: target.architecture,
          },
        };
      return {
        status: "supported",
        code: null,
        reason: null,
        diagnostics: { target_kind: target.kind, target_format: target.format },
      };
    }
    return {
      status: "unsupported",
      code: "target_kind_unsupported",
      reason: "Rizin analyzes executable images, not databases or archives.",
      diagnostics: { target_kind: target.kind, target_format: target.format },
    };
  }

  createClient(
    target: BinaryTarget,
    profile?: AnalysisProfileCommitment,
  ): AnalysisClient {
    return new RizinAnalysisClient(
      target,
      this.#environment,
      this.#launches,
      profile !== undefined && profile.provider.id === "rizin"
        ? { provider: profile.provider }
        : {},
    );
  }
}

const searchCursorMismatch = (
  operation: AnalysisOperation,
  details: {
    readonly boundTo: readonly string[];
    readonly remediation: string;
  },
): AnalysisInputError =>
  new AnalysisInputError(operation, {
    userMessage: `The continuation cursor does not match this search; it is bound to ${details.boundTo.join(", ")} and does not identify which of those differs.`,
    remediationAction: details.remediation,
    conformsToInputContract: true,
  });

const retainedSessionsCleanupFailure = (
  message: string,
  errors: readonly unknown[],
): AnalysisError => {
  const failures = errors.filter(
    (error): error is AnalysisError => error instanceof AnalysisError,
  );
  return providerCleanupErrorFromFailures(
    "rizin",
    failures,
    { reason: message },
    {
      operation: "close_binary",
      causes: errors,
    },
  );
};

interface BoundSession {
  readonly manager: RizinAnalysisSessionManager;
  readonly id: string;
}

type FreshVersionProbe =
  | { readonly verdict: "supported"; readonly version: string }
  | { readonly verdict: "unsupported"; readonly version: string }
  | { readonly verdict: "unrecognized" }
  | { readonly verdict: "launch_failure"; readonly reason: string }
  | { readonly verdict: "error"; readonly error: AnalysisError };

class RizinAnalysisClient implements AnalysisClient {
  readonly #target: BinaryTarget;
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #launches: LaunchAwareness;
  #manager: RizinAnalysisSessionManager | undefined;
  #sessionId: string | undefined;
  #analyzed = false;
  #analysisRun: Promise<Result<true, AnalysisError>> | undefined;
  #analysisAbort: AbortController | undefined;
  #analysisWaiters: number | undefined;
  readonly #sessionEdits = new Set<string>();
  readonly #callerDefinedTypes = new Set<string>();
  readonly #sessionComments = new Map<
    string,
    { readonly kind: "comment" | "inline" }
  >();
  readonly #dataLabels = new Map<string, string>();
  #importStubs: Set<string> | undefined;
  #closing = false;
  #closed = false;
  #operationTail: Promise<void> = Promise.resolve();
  readonly #providerIdentity: ProviderIdentity;

  #starting: Promise<Result<BoundSession, AnalysisError>> | undefined;
  #startAbort: AbortController | undefined;
  #typeLoadTail: Promise<void> = Promise.resolve();
  #stagedTypeHeaderDirectories = new Set<string>();
  #managersPendingCleanup = new Set<RizinAnalysisSessionManager>();
  #managerPendingStartupCleanup = false;
  #pendingCloseFailure: string | undefined;
  #pendingCloseEdits: readonly string[] | undefined;
  #lostSessionEdits = false;

  constructor(
    target: BinaryTarget,
    environment: Readonly<NodeJS.ProcessEnv>,
    launches: LaunchAwareness,
    options: { readonly provider?: ProviderIdentity } = {},
  ) {
    this.#target = target;
    this.#environment = environment;
    this.#launches = launches;
    this.#providerIdentity =
      options.provider ?? RIZIN_ANALYSIS_PROVIDER_IDENTITY;
  }

  #execution(
    parsed: Result<unknown, AnalysisError>,
    limitations: readonly string[],
  ): Result<AnalysisExecution, AnalysisError> {
    return parsed.ok
      ? ok(
          createAnalysisExecution(parsed.value, this.#providerIdentity, {
            subject: this.#subject(),
            limitations,
          }),
        )
      : parsed;
  }

  #subject(): EvidenceSubjectTarget {
    const selection = binaryTargetSelection(this.#target);
    return {
      path: this.#target.path,
      sha256: this.#target.sha256,
      format: this.#target.format,
      ...(this.#target.architecture === undefined
        ? {}
        : { architecture: this.#target.architecture }),
      ...(selection === null ? {} : { selection }),
    };
  }

  #searchCursorBinding(
    operation: AnalysisOperation,
    queryParts: readonly string[],
  ): string {
    const identity = [
      targetIdentityKey(binaryTargetIdentity(this.#target)),
      operation,
      ...queryParts,
    ].join("\u0000");
    return sha256Hex(identity);
  }

  async #resolvedCommand(
    operation: AnalysisOperation,
    signal?: AbortSignal,
  ): Promise<Result<string, AnalysisError>> {
    const command = this.#environment.REA_RIZIN_COMMAND ?? "rizin";
    if (HOST_PLATFORM.platform === "win32") {
      const resolved = await resolveWindowsProviderExecutableBounded(
        command,
        this.#environment,
        signal,
      );
      if (signal?.aborted) return err(cancelledBy(operation, signal));
      if (!resolved.ok)
        return err(rizinLookupFailure(operation, command, resolved.error));
      return ok(resolved.value);
    }
    const scan = await resolvePosixExecutable(
      command,
      this.#environment,
      command.includes("/") ? undefined : this.#launches.unlaunchable,
    );
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    if ("executable" in scan) return ok(scan.executable);
    if ("invalidPathext" in scan)
      return err(
        rizinLookupFailure(operation, command, {
          kind: "invalid_extension",
          extension: scan.invalidPathext,
        }),
      );
    return err(
      rizinLookupFailure(operation, command, {
        kind: scan.exhausted ? "expired" : "not_found",
      }),
    );
  }

  async #ensureVersion(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<{ command: string; version: string }, AnalysisError>> {
    const bare = !(this.#environment.REA_RIZIN_COMMAND ?? "rizin").includes(
      "/",
    );
    if (bare) this.#launches.unlaunchable.clear();
    for (;;) {
      const resolved = await this.#resolvedCommand(operation, options.signal);
      if (!resolved.ok) return resolved;
      const command = resolved.value;
      let stdout: string;
      try {
        const output = await execFileOutput(command, ["-v"], {
          timeout: 10_000,
          env: { ...this.#environment },
          stopSignal: "SIGTERM",
          maxBuffer: 64 * 1024,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        if (
          output.stdoutInvalidUtf8 === true ||
          output.stderrInvalidUtf8 === true
        )
          return err(
            new AnalysisCapabilityUnavailableError(
              "rizin",
              operation,
              "The rizin version output was not readable UTF-8; discovery cannot confirm the release.",
              { retry: "never" },
            ),
          );
        stdout = output.stdout;
      } catch (cause) {
        if (options.signal?.aborted)
          return err(cancelledBy(operation, options.signal));
        const failed = execFileOutputFailure(cause);
        if (failed !== undefined && spawnCapacityExhausted(failed))
          return err(
            occupiedHostCapacityConstraint(
              operation,
              `Unable to start ${command} -v (${String(failed.code)}); the host lacked capacity to launch it.`,
              {},
              {
                remediationAction:
                  "Retry the request; the host's process and file capacity freed as other work finished. Running fewer reverse-engineering operations at once avoids a repeat. No restart is required.",
              },
            ),
          );
        const reason = candidateLaunchFailure(cause);
        if (
          reason !== undefined &&
          bare &&
          !this.#launches.unlaunchable.has(command)
        ) {
          this.#launches.unlaunchable.add(command);
          this.#launches.launchFailure = { executable: command, reason };
          continue;
        }
        return err(
          new AnalysisCapabilityUnavailableError(
            RIZIN_ANALYSIS_PROVIDER_IDENTITY.id,
            operation,
            `Unable to run ${command} -v: ${errorMessage(cause)}`,
            { retry: "change_first" },
          ),
        );
      }
      const version = parseRizinVersion(stdout);
      if (version === null || !satisfiesSessionFloor(version))
        return err(
          new AnalysisCapabilityUnavailableError(
            RIZIN_ANALYSIS_PROVIDER_IDENTITY.id,
            operation,
            `rizin ${version ?? "unknown"} cannot provide the replies session-backed analysis requires; upgrade to ${RIZIN_SESSION_FLOOR.major}.${RIZIN_SESSION_FLOOR.minor}.${RIZIN_SESSION_FLOOR.patch} or newer.`,
            { retry: "never" },
          ),
        );
      return ok({ command, version });
    }
  }

  #clientRefusal(): AnalysisError {
    return new AnalysisInputError("rizin", {
      userMessage: "The rizin analysis client is closing or closed.",
    });
  }

  async #session(
    operation: AnalysisOperation,
    signal?: AbortSignal,
  ): Promise<Result<BoundSession, AnalysisError>> {
    if (this.#closed || this.#closing) return err(this.#clientRefusal());
    if (this.#pendingCloseFailure !== undefined)
      return err(retainedSessionsCleanupFailure(this.#pendingCloseFailure, []));
    if (this.#sessionId !== undefined && this.#manager !== undefined)
      return ok({ manager: this.#manager, id: this.#sessionId });
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    if (this.#takeLostSessionEdits())
      return err(
        new AnalysisCapabilityUnavailableError(
          RIZIN_ANALYSIS_PROVIDER_IDENTITY.id,
          operation,
          "The previous rizin session retired holding unsaved edits; they no longer exist in any session.",
          { retry: "same_call" },
        ),
      );
    if (this.#starting === undefined) {
      const controller = new AbortController();
      this.#startAbort = controller;
      const starting = this.#startSession(operation, controller.signal);
      this.#starting = starting;
      void starting.then(() => {
        if (this.#starting === starting) this.#starting = undefined;
        if (this.#startAbort === controller) this.#startAbort = undefined;
      });
    }
    return this.#awaitStart(operation, this.#starting, signal);
  }

  async #awaitStart(
    operation: AnalysisOperation,
    shared: Promise<Result<BoundSession, AnalysisError>>,
    signal?: AbortSignal,
  ): Promise<Result<BoundSession, AnalysisError>> {
    if (signal === undefined) return shared;
    if (signal.aborted) return err(cancelledBy(operation, signal));
    return new Promise((resolve) => {
      const onAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve(err(cancelledBy(operation, signal)));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void shared.then((result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      });
    });
  }

  async #startSession(
    operation: AnalysisOperation,
    signal?: AbortSignal,
  ): Promise<Result<BoundSession, AnalysisError>> {
    for (const pending of [...this.#managersPendingCleanup]) {
      try {
        await pending.closeAll();
        this.#managersPendingCleanup.delete(pending);
      } catch (cause) {
        return err(
          retainedSessionsCleanupFailure(
            errorMessage(cause),
            cause instanceof AggregateError ? cause.errors : [cause],
          ),
        );
      }
    }
    const supported = await this.#ensureVersion(
      operation,
      signal === undefined ? {} : { signal },
    );
    if (!supported.ok) return supported;
    if (
      this.#providerIdentity.version !== null &&
      supported.value.version !== this.#providerIdentity.version
    )
      return err(
        new AnalysisCapabilityUnavailableError(
          RIZIN_ANALYSIS_PROVIDER_IDENTITY.id,
          operation,
          `The rizin executable now reports ${supported.value.version}, but this analysis profile was created with ${this.#providerIdentity.version}; reopen the target to bind the new analysis.`,
          { retry: "same_call" },
        ),
      );
    const command = supported.value.command;
    if (this.#closed || this.#closing) return err(this.#clientRefusal());
    const retained = this.#manager;
    let manager =
      retained !== undefined &&
      retained.executable.ok &&
      retained.executable.value === command
        ? retained
        : undefined;
    if (manager === undefined) {
      if (retained !== undefined) {
        try {
          await retained.closeAll();
        } catch (cause) {
          this.#managersPendingCleanup.add(retained);
          this.#manager = undefined;
          return err(
            retainedSessionsCleanupFailure(
              errorMessage(cause),
              cause instanceof AggregateError ? cause.errors : [cause],
            ),
          );
        }
        if (this.#closed || this.#closing) return err(this.#clientRefusal());
      }
      manager = new RizinAnalysisSessionManager(
        { ...this.#environment, REA_RIZIN_COMMAND: command },
        {
          versionCheck: (executable, signal) =>
            probeRizinSessionVersion(this.#environment, executable, signal),
        },
      );
      this.#manager = manager;
    }
    if (this.#managerPendingStartupCleanup) {
      const retried = await manager.retryCleanupFailures();
      if (!retried.ok)
        return err(
          retainedSessionsCleanupFailure(retried.error.message, [
            retried.error,
          ]),
        );
      this.#managerPendingStartupCleanup = false;
    }
    const started = await manager.start(
      {
        path: this.#target.path,
        expectedSha256: this.#target.sha256,
        launchArguments: this.#rawLaunchArguments(),
      },
      signal,
    );
    if (!started.ok) {
      if (started.error.cleanupIncomplete)
        this.#managerPendingStartupCleanup = true;
      return started;
    }
    if (this.#closed || this.#closing || this.#manager !== manager) {
      await manager.closeAll().catch(() => undefined);
      return err(this.#clientRefusal());
    }
    this.#sessionId = started.value.session_id;
    return ok({ manager, id: this.#sessionId });
  }

  #rawLaunchArguments(): readonly string[] {
    const target = this.#target;
    if (target.kind !== "executable" || target.format !== "raw-binary")
      return [];
    const architecture =
      target.architecture === "x86_64"
        ? "x86"
        : target.architecture === "arm64"
          ? "arm"
          : undefined;
    if (architecture === undefined) return [];
    return [
      "-n",
      "-E",
      "little",
      "-a",
      architecture,
      "-b",
      "64",
      "-m",
      target.rawLoad.baseAddress,
      "-s",
      target.rawLoad.entryPoint,
    ];
  }

  async #executeCommand(
    operation: AnalysisOperation,
    command: string,
    options: ExecutionOptions,
    requiresAnalysis = true,
  ): Promise<Result<RizinCommandResult, AnalysisError>> {
    const session = await this.#session(operation, options.signal);
    if (!session.ok) return session;
    const executed = await this.#executeOnSession(
      operation,
      session.value,
      command,
      options,
    );
    if (executed.ok || !(executed.error instanceof AnalysisInputError))
      return executed;
    return this.#retryCommandOnFreshSession(
      operation,
      command,
      executed,
      options,
      requiresAnalysis,
    );
  }

  async #retryCommandOnFreshSession(
    operation: AnalysisOperation,
    command: string,
    refused: Result<RizinCommandResult, AnalysisError>,
    options: ExecutionOptions,
    requiresAnalysis = true,
  ): Promise<Result<RizinCommandResult, AnalysisError>> {
    if (this.#hasLostSessionEdits()) return refused;
    if (requiresAnalysis) {
      const ready = await this.#ensureAnalyzed(operation, options);
      if (!ready.ok) return ready;
    }
    const fresh = await this.#session(operation, options.signal);
    if (!fresh.ok) return fresh;
    const retried = await this.#executeOnSession(
      operation,
      fresh.value,
      command,
      options,
    );
    if (!retried.ok && retried.error instanceof AnalysisInputError)
      return refused;
    return retried;
  }

  async #executeOnSession(
    operation: AnalysisOperation,
    session: BoundSession,
    command: string,
    options: ExecutionOptions,
  ): Promise<Result<RizinCommandResult, AnalysisError>> {
    const executed = await session.manager.execute(
      session.id,
      command,
      options.signal,
    );
    if (!executed.ok) {
      const released = await this.#releaseCachedSession(session);
      if (!released.ok)
        return err(
          analysisErrorWithCleanupDependencies(
            executed.error,
            released.error,
            operation,
          ),
        );
      return executed;
    }
    const result = executed.value.result;
    if (result.output_invalid_utf8) {
      const released = await this.#releaseCachedSession(session);
      const failure = new AnalysisOutputError(
        operation,
        `${command} returned output that is not valid UTF-8; typed analysis requires exact text.`,
      );
      if (!released.ok)
        return err(
          analysisErrorWithCleanupDependencies(
            failure,
            released.error,
            operation,
          ),
        );
      return err(failure);
    }
    if (result.completion_status !== "complete") {
      const released = await this.#releaseCachedSession(session);
      if (!released.ok)
        return err(
          analysisErrorWithCleanupDependencies(
            new AnalysisOutputError(
              operation,
              `${command} did not complete (output or frame limit reached); completion is unknown.`,
            ),
            released.error,
            operation,
          ),
        );
    }
    return ok(result);
  }

  async #executeBound(
    operation: AnalysisOperation,
    session: BoundSession,
    command: string,
    options: ExecutionOptions,
  ): Promise<Result<RizinCommandResult, AnalysisError>> {
    const executed = await this.#executeOnSession(
      operation,
      session,
      command,
      options,
    );
    if (executed.ok || this.#sessionId === session.id) return executed;
    if (!(executed.error instanceof AnalysisInputError)) return executed;
    return err(
      new AnalysisOutputError(
        operation,
        `The rizin session that received the earlier write retired before ${command} ran (${errorMessage(executed.error)}); the result could not be verified in that session.`,
      ),
    );
  }

  async #releaseCachedSession(
    session: BoundSession,
  ): Promise<Result<null, AnalysisError>> {
    const cached = this.#sessionId === session.id;
    const status = session.manager.status(session.id);
    if (status === undefined) {
      if (cached) {
        if (this.#sessionEdits.size > 0) this.#lostSessionEdits = true;
        this.#sessionId = undefined;
        this.#analyzed = false;
        this.#analysisRun = undefined;
        this.#sessionEdits.clear();
        this.#callerDefinedTypes.clear();
        this.#sessionComments.clear();
        this.#dataLabels.clear();
        this.#importStubs = undefined;
      }
      return ok(null);
    }
    if (status.state !== "closed") return ok(null);
    const retired = await session.manager.close(session.id);
    if (!retired.ok) return retired;
    if (this.#sessionId === session.id) {
      if (this.#sessionEdits.size > 0) this.#lostSessionEdits = true;
      this.#sessionId = undefined;
      this.#analyzed = false;
      this.#analysisRun = undefined;
      this.#sessionEdits.clear();
      this.#callerDefinedTypes.clear();
      this.#sessionComments.clear();
      this.#dataLabels.clear();
      this.#importStubs = undefined;
    }
    return ok(null);
  }

  #hasLostSessionEdits(): boolean {
    return this.#lostSessionEdits;
  }

  #takeLostSessionEdits(): boolean {
    const held = this.#lostSessionEdits;
    this.#lostSessionEdits = false;
    return held;
  }

  async #run(
    operation: AnalysisOperation,
    command: string,
    options: ExecutionOptions,
    label = command,
    requiresAnalysis = true,
  ): Promise<Result<string, AnalysisError>> {
    const executed = await this.#executeCommand(
      operation,
      command,
      options,
      requiresAnalysis,
    );
    if (!executed.ok) return executed;
    const success = this.#requireCommandSuccess(
      operation,
      executed.value,
      label,
    );
    return success.ok ? ok(executed.value.output) : success;
  }

  async #runBound(
    operation: AnalysisOperation,
    session: BoundSession,
    command: string,
    options: ExecutionOptions,
    label = command,
  ): Promise<Result<string, AnalysisError>> {
    const executed = await this.#executeBound(
      operation,
      session,
      command,
      options,
    );
    if (!executed.ok) return executed;
    const success = this.#requireCommandSuccess(
      operation,
      executed.value,
      label,
    );
    return success.ok ? ok(executed.value.output) : success;
  }

  #requireCommandSuccess(
    operation: AnalysisOperation,
    result: RizinCommandResult,
    what: string,
    commandOptions?: { ignoreStderrNotices?: boolean },
  ): Result<true, AnalysisError> {
    const errorLogs = result.command_logs.filter(
      (log) => log.type.toUpperCase() === "ERROR",
    );
    const stderrFailure =
      result.command_error === true &&
      commandOptions?.ignoreStderrNotices !== true;
    if (stderrFailure || errorLogs.length > 0)
      return err(
        new AnalysisOutputError(
          operation,
          `${what} failed in rizin: ${result.command_logs.map((log) => log.message).join("; ") || result.command}`,
        ),
      );
    if (result.completion_status !== "complete")
      return err(
        new AnalysisOutputError(
          operation,
          `${what} did not complete: output or frame limit reached.`,
        ),
      );
    return ok(true);
  }

  async #readDecompilerOutput(
    operation: AnalysisOperation,
    command: string,
    options: ExecutionOptions,
    session?: BoundSession,
  ): Promise<Result<string, AnalysisError>> {
    const executed =
      session === undefined
        ? await this.#executeCommand(operation, command, options, true)
        : await this.#executeBound(operation, session, command, options);
    if (!executed.ok) return executed;
    if (
      command.startsWith("pdd @") &&
      executed.value.completion_status === "complete" &&
      executed.value.output.includes(JSDEC_PSEUDOCODE_BANNER) &&
      executed.value.command_logs.every(
        (log) =>
          log.type.toUpperCase() !== "STDERR" ||
          isBenignJsdecStderr(log.message),
      )
    )
      return ok(executed.value.output);
    const success = this.#requireCommandSuccess(
      operation,
      executed.value,
      command,
    );
    return success.ok ? ok(executed.value.output) : success;
  }

  #rejectedWrite(
    operation: AnalysisOperation,
    result: RizinCommandResult,
    what: string,
  ): AnalysisError | undefined {
    const checked = this.#requireCommandSuccess(operation, result, what);
    return checked.ok ? undefined : checked.error;
  }

  #withFlagProgress(
    failure: AnalysisError,
    applied: ReadonlyArray<readonly [string, true]>,
    persistence: "session" | "retired" | "unverified",
  ): AnalysisError {
    if (applied.length === 0) return failure;
    const names = applied.map(([name]) => name).join(", ");
    const note =
      persistence === "session"
        ? `Flags applied before this failure remain in the session: ${names}.`
        : persistence === "retired"
          ? `Flags applied before this failure (${names}) went to the retired session and no longer survive.`
          : `Flags applied before this failure (${names}) were acknowledged; whether they survive is unknown while cleanup stays unverified.`;
    let reported: AnalysisError =
      failure instanceof AnalysisOutputError
        ? new AnalysisOutputError(
            failure.operation,
            `${failure.userMessage ?? errorMessage(failure)} ${note}`,
            failure.cleanup === undefined
              ? undefined
              : { cleanup: failure.cleanup },
          )
        : failure;
    if (reported !== failure)
      reported = withInheritedCleanupOwnership(reported, failure);
    return reported.retainDiagnostics({
      applied_flags: applied.map(([name]) => name),
      applied_flags_session:
        persistence === "session"
          ? "retained"
          : persistence === "retired"
            ? "retired"
            : "unknown",
    });
  }

  async #ensureAnalyzed(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<true, AnalysisError>> {
    if (this.#analyzed) return ok(true);
    const shared = this.#analysisRun;
    if (shared !== undefined) {
      return await this.#awaitAnalysisRun(operation, shared, options.signal);
    }
    if (options.signal?.aborted)
      return err(cancelledBy(operation, options.signal));
    const controller = new AbortController();
    this.#analysisAbort = controller;
    const run = this.#runWithoutRetry(
      operation,
      "aaa",
      { ...options, signal: controller.signal },
      "aaa analysis",
      { ignoreStderrNotices: true },
    ).then((analyzed): Result<true, AnalysisError> => {
      if (this.#analysisRun === run && !analyzed.ok)
        this.#analysisRun = undefined;
      if (this.#analysisAbort === controller) this.#analysisAbort = undefined;
      if (analyzed.ok) this.#analyzed = true;
      return analyzed.ok ? ok(true) : err(analyzed.error);
    });
    this.#analysisRun = run;
    return await this.#awaitAnalysisRun(operation, run, options.signal);
  }

  async #awaitAnalysisRun(
    operation: AnalysisOperation,
    shared: Promise<Result<true, AnalysisError>>,
    signal: AbortSignal | undefined,
  ): Promise<Result<true, AnalysisError>> {
    this.#analysisWaiters = (this.#analysisWaiters ?? 0) + 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const remaining = Math.max(0, (this.#analysisWaiters ?? 1) - 1);
      this.#analysisWaiters = remaining;
      if (remaining === 0 && this.#analysisAbort !== undefined)
        this.#analysisAbort.abort(signal?.reason);
    };
    const onAbort = (): void => release();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.#awaitShared(operation, shared, signal);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release();
    }
  }

  async #awaitShared(
    operation: AnalysisOperation,
    shared: Promise<Result<true, AnalysisError>>,
    signal: AbortSignal | undefined,
  ): Promise<Result<true, AnalysisError>> {
    if (signal === undefined) return shared;
    if (signal.aborted) return err(cancelledBy(operation, signal));
    return new Promise((resolve) => {
      const onAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve(err(cancelledBy(operation, signal)));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void shared.then((result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      });
    });
  }

  async #runWithoutRetry(
    operation: AnalysisOperation,
    command: string,
    options: ExecutionOptions,
    label = command,
    commandOptions?: { ignoreStderrNotices?: boolean },
  ): Promise<Result<string, AnalysisError>> {
    const session = await this.#session(operation, options.signal);
    if (!session.ok) return session;
    const executed = await this.#executeOnSession(
      operation,
      session.value,
      command,
      options,
    );
    if (!executed.ok) return executed;
    const success = this.#requireCommandSuccess(
      operation,
      executed.value,
      label,
      commandOptions,
    );
    return success.ok ? ok(executed.value.output) : success;
  }

  #parse<T>(
    operation: AnalysisOperation,
    output: string,
    project: (value: string) => T,
  ): Result<T, AnalysisError> {
    try {
      return ok(project(output));
    } catch (cause) {
      return err(new AnalysisOutputError(operation, errorMessage(cause)));
    }
  }

  #project<T>(
    operation: AnalysisOperation,
    compute: () => T,
  ): Result<T, AnalysisError> {
    try {
      return ok(compute());
    } catch (cause) {
      return err(new AnalysisOutputError(operation, errorMessage(cause)));
    }
  }

  async execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions = {},
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const turn = await this.#waitForOperationTurn(operation, options.signal);
    if (!turn.ok) return turn;
    try {
      return await this.#executeOperation(operation, parameters, options);
    } finally {
      turn.value();
    }
  }

  async #executeOperation(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    switch (operation) {
      case "health":
        return ok(
          createAnalysisExecution(null, this.#providerIdentity, {
            subject: null,
            limitations: [
              "A live rizin process is not retained for health probes; the probe only reports the provider as reachable.",
            ],
          }),
        );
      case "list_documents":
        return ok(
          createAnalysisExecution(
            [basename(this.#target.path)],
            this.#providerIdentity,
            {
              subject: this.#subject(),
              limitations: [
                "The single document name is the caller-selected artifact basename.",
              ],
            },
          ),
        );
      case "list_procedures":
        return this.#listProcedures(operation, options);
      case "list_names":
        return this.#listNames(operation, parameters, options);
      case "list_strings":
        return this.#listStrings(operation, parameters, options);
      case "list_segments":
        return this.#listSegments(operation, options);
      case "procedure_address":
        return this.#procedureAddress(operation, parameters, options);
      case "procedure_callers":
        return this.#procedureCallers(operation, parameters, options);
      case "procedure_callees":
        return this.#procedureCallees(operation, parameters, options);
      case "xrefs":
        return this.#xrefs(operation, parameters, options);
      case "procedure_assembly":
        return this.#procedureText(operation, parameters, options, "pdf");
      case "procedure_pseudo_code":
        return this.#procedurePseudoCodeOperation(
          operation,
          parameters,
          options,
        );
      case "procedure_info":
        return this.#procedureInfo(operation, parameters, options);
      case "read_function_instructions":
        return this.#functionInstructions(operation, parameters, options);
      case "search_procedures":
        return this.#searchNames(operation, parameters, options);
      case "search_strings":
        return this.#searchStrings(operation, parameters, options);
      case "resolve_containing_procedure":
        return this.#containingProcedure(operation, parameters, options);
      case "search_bytes":
        return this.#searchBytes(operation, parameters, options);
      case "inspect_native_instruction":
        return this.#inspectInstruction(operation, parameters, options);
      case "resolve_native_call_targets":
        return this.#resolveCallTargets(operation, parameters, options);
      case "procedure_references":
        return this.#procedureReferences(operation, parameters, options);
      case "inspect_native_data_type":
        return this.#inspectDataType(operation, parameters, options);
      case "define_native_data_types":
        return this.#defineDataTypes(operation, parameters, options);
      case "search_instructions":
        return this.#searchInstructions(operation, parameters, options);
      case "inspect_native_load_image":
        return this.#loadImage(operation, options);
      case "analyze_function":
        return this.#analyzeFunction(operation, parameters, options);
      case "set_address_name":
        return this.#setAddressName(operation, parameters, options);
      case "set_addresses_names":
        return this.#setAddressesNames(operation, parameters, options);
      case "annotate_native_function":
        return this.#annotateFunction(operation, parameters, options);
      case "read_bytes":
        return this.#readBytes(operation, parameters, options);
      case "address_name":
        return this.#addressName(operation, parameters, options);
      case "address_to_file_offset":
        return this.#addressToFileOffset(operation, parameters, options);
      case "read_binary_inventory_summary":
        return this.#inventorySummary(operation, options);
      default:
        return err(
          new AnalysisCapabilityUnavailableError(
            RIZIN_ANALYSIS_PROVIDER_IDENTITY.id,
            operation,
            `REA's rizin deep-analysis provider does not implement ${operation} in this build.`,
            { retry: "never" },
          ),
        );
    }
  }

  async #importStubAddresses(
    operation: AnalysisOperation,
    options: ExecutionOptions,
    session?: BoundSession,
  ): Promise<Result<Set<string>, AnalysisError>> {
    if (this.#importStubs !== undefined) return ok(this.#importStubs);
    if (this.#target.format === "raw-binary") {
      this.#importStubs = new Set<string>();
      return ok(this.#importStubs);
    }
    const output =
      session === undefined
        ? await this.#run(operation, "iij", options, undefined, false)
        : await this.#runBound(operation, session, "iij", options);
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, (text) => {
      const addresses = new Set<string>();
      for (const entry of jsonArray(text)) {
        if (!isRecord(entry)) continue;
        const plt = field(entry, "plt");
        if (typeof plt !== "number" && typeof plt !== "bigint") continue;
        addresses.add(hex(plt));
      }
      return addresses;
    });
    if (!parsed.ok) return parsed;
    this.#importStubs = parsed.value;
    return parsed;
  }

  async #listProcedures(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(operation, "aflj", options);
    if (!output.ok) return output;
    const stubs = await this.#importStubAddresses(operation, options);
    if (!stubs.ok) return stubs;
    const parsed = this.#parse(operation, output.value, (text) =>
      jsonArray(text).map((entry) => {
        const address = hex(entryAddress(entry));
        const name = String(field(entry, "name") ?? "");
        return {
          address,
          value: name,
          procedure: rizinProcedureInventory(address, name, stubs.value),
        };
      }),
    );
    return this.#execution(parsed, [
      "Rizin procedure entries come from its own analysis (aaa); function boundaries are the engine's inference. Procedures at rizin import stub addresses are reported as external thunks without a resolved thunk target.",
    ]);
  }

  async #listNames(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = parameters["address"];
    const selector =
      address === undefined
        ? undefined
        : await this.#addressSelector(operation, { address }, options);
    if (selector !== undefined && !selector.ok) return selector;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const symbols = await this.#run(
      operation,
      "isj",
      options,
      undefined,
      false,
    );
    if (!symbols.ok) return symbols;
    const flags = await this.#run(operation, "flj", options, undefined, false);
    if (!flags.ok) return flags;
    const functions = await this.#run(operation, "aflj", options);
    if (!functions.ok) return functions;
    const registers = await this.#run(
      operation,
      "arj",
      options,
      undefined,
      false,
    );
    if (!registers.ok) return registers;
    const parsed = this.#project(operation, () => {
      const rows = new Map<
        string,
        {
          address: string;
          value: string;
          symbol: {
            primary: boolean;
            dynamic: boolean;
            external: boolean;
            type: string;
            source: "analysis" | "imported";
          };
        }
      >();
      const add = (
        address: string,
        value: string,
        symbol: {
          primary: boolean;
          dynamic: boolean;
          external: boolean;
          type: string;
          source: "analysis" | "imported";
        },
      ): void => {
        if (value.length === 0) return;
        const key = `${address}\u0000${value}`;
        if (!rows.has(key)) rows.set(key, { address, value, symbol });
      };
      const flagByName = new Map<string, string>();
      for (const entry of jsonArray(flags.value)) {
        if (!isRecord(entry)) continue;
        const name = field(entry, "name");
        if (typeof name !== "string") continue;
        const offset = rizinAddressOf(entry, ["offset", "addr"]);
        if (offset !== undefined) flagByName.set(name, hex(offset));
      }
      for (const entry of jsonArray(symbols.value)) {
        if (!isRecord(entry)) continue;
        const name = String(field(entry, "name") ?? "");
        const flagname =
          typeof field(entry, "flagname") === "string"
            ? String(field(entry, "flagname"))
            : name;
        const realname =
          typeof field(entry, "realname") === "string"
            ? String(field(entry, "realname"))
            : name;
        const external = field(entry, "is_imported") === true;
        const vaddr = rizinAddressOf(entry, ["vaddr", "paddr"]);
        const address =
          vaddr !== undefined
            ? hex(vaddr)
            : flagname !== ""
              ? flagByName.get(flagname)
              : undefined;
        if (address === undefined) continue;
        const symbol = {
          primary: true,
          dynamic: false,
          external,
          type: String(field(entry, "type") ?? "FUNC"),
          source: external ? ("imported" as const) : ("analysis" as const),
        };
        add(address, name, symbol);
        add(address, flagname, symbol);
        if (external) {
          add(address, realname, symbol);
          const library = field(entry, "lib");
          if (typeof library === "string" && library.length > 0)
            add(address, `${library}::${realname}`, symbol);
        }
      }
      const functionAddresses = new Set(
        jsonArray(functions.value).map((entry) => hex(entryAddress(entry))),
      );
      const registerProfile = parseRizinJson(registers.value);
      const registerNames = new Set(
        isRecord(registerProfile) ? Object.keys(registerProfile) : [],
      );
      for (const entry of jsonArray(flags.value)) {
        if (!isRecord(entry)) continue;
        const name = String(field(entry, "name") ?? "");
        if (
          name.length === 0 ||
          registerNames.has(name) ||
          RIZIN_STRUCTURE_FLAG.test(name)
        )
          continue;
        const address = hex(
          nativeInteger(
            field(entry, "offset") ?? field(entry, "addr"),
            "flag address",
          ),
        );
        add(address, name, {
          primary: true,
          dynamic: false,
          external: name.startsWith("sym.imp."),
          type: functionAddresses.has(address) ? "FUNC" : "LABEL",
          source: "analysis",
        });
      }
      return [...rows.values()].filter(
        (row) =>
          selector === undefined ||
          parseHex(row.address) === parseHex(selector.value),
      );
    });
    return this.#execution(parsed, [
      "Rizin names come from its symbol inventory (isj) and flag database (flj); external and type metadata reflect rizin's own report, and register and structural flags are excluded.",
    ]);
  }

  async #listStrings(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const output = await this.#run(
      operation,
      "izzj",
      options,
      undefined,
      false,
    );
    if (!output.ok) return output;
    const address = parameters["address"];
    const selector =
      address === undefined
        ? undefined
        : await this.#addressSelector(operation, { address }, options);
    if (selector !== undefined && !selector.ok) return selector;
    const parsed = this.#parse(operation, output.value, (text) =>
      jsonArray(text)
        .map((entry) => ({
          address: hex(field(entry, "vaddr")),
          value: String(field(entry, "string") ?? ""),
          string: {
            encoding: String(field(entry, "type") ?? "ascii"),
            termination: "present_or_not_required" as const,
            byte_length: Number(
              field(entry, "size") ?? field(entry, "length") ?? 0,
            ),
          },
        }))
        .filter(
          (row) =>
            selector === undefined ||
            parseHex(row.address) === parseHex(selector.value),
        ),
    );
    return this.#execution(parsed, [
      "Rizin scans its mapped sections for printable runs; encodings and termination are the engine's report.",
    ]);
  }

  async #mappingText(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<string, AnalysisError>> {
    const segments = await this.#run(
      operation,
      "iSSj",
      options,
      undefined,
      false,
    );
    if (!segments.ok) return segments;
    try {
      if (jsonArray(segments.value).length > 0) return segments;
    } catch {
      return segments;
    }
    return this.#run(operation, "iSj", options, undefined, false);
  }

  #segments(text: string) {
    return jsonArray(text).map((entry) => {
      const vaddr = nativeInteger(field(entry, "vaddr"), "segment address");
      const size = nativeInteger(field(entry, "vsize") ?? 0, "segment size");
      const perm = String(field(entry, "perm") ?? "");
      return {
        name: String(field(entry, "name") ?? ""),
        start: hex(vaddr),
        end: hex(plus(vaddr, size)),
        readable: perm.includes("r"),
        writable: perm.includes("w"),
        executable: perm.includes("x"),
        permissions: {
          available: false as const,
          reason:
            "rizin reports section permissions, not memory-block permissions.",
        },
        provenance: "rizin-segment" as const,
        initialized: true,
        overlay: false,
        sections: [] as [],
      };
    });
  }

  async #listSegments(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const output = await this.#mappingText(operation, options);
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, (text) =>
      this.#segments(text),
    );
    return this.#execution(parsed, [
      "Rizin segment permissions come from its section view; memory-block provenance and initialization are not independently verified.",
    ]);
  }

  async #searchRanges(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<readonly NativeRange[], AnalysisError>> {
    const segmentsOutput = await this.#mappingText(operation, options);
    if (!segmentsOutput.ok) return segmentsOutput;
    const ranges = this.#project(operation, () =>
      this.#segments(segmentsOutput.value)
        .map((segment) => ({
          name: segment.name,
          start: parseHex(segment.start),
          end: parseHex(segment.end),
        }))
        .filter((range) => range.end > range.start),
    );
    if (!ranges.ok || ranges.value.length > 0) return ranges;
    const maps = await this.#run(
      operation,
      "omlj",
      options,
      "mapping inventory",
      false,
    );
    if (!maps.ok) return maps;
    const fallback = this.#project(operation, () =>
      ioMapRanges(jsonArray(maps.value)),
    );
    if (!fallback.ok || fallback.value.length > 0) return fallback;
    return err(
      new AnalysisOutputError(
        operation,
        "rizin reported no mapped range, so the search could not be bound to one.",
      ),
    );
  }

  #procedureSelector(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
  ): Result<string, AnalysisError> {
    const procedure = parameters["procedure"];
    if (
      typeof procedure !== "string" ||
      procedure.length === 0 ||
      !RIZIN_PROCEDURE_SELECTOR.test(procedure)
    )
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "procedure must be a function name or hexadecimal address without command characters.",
        }),
      );
    return ok(procedure);
  }

  async #addressSelector(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<string, AnalysisError>> {
    const address = parameters["address"];
    if (
      typeof address !== "string" ||
      address.length === 0 ||
      !RIZIN_PROCEDURE_SELECTOR.test(address)
    )
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "address must be a hexadecimal address of the form 0x… or an analyzed name without command characters.",
        }),
      );
    if (/^0x[0-9a-fA-F]+$/u.test(address)) return ok(hex(parseHex(address)));
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const flags = await this.#run(operation, "flj", options, undefined, false);
    if (!flags.ok) return flags;
    const resolved = this.#project(operation, () => {
      for (const entry of jsonArray(flags.value)) {
        if (!isRecord(entry)) continue;
        if (field(entry, "name") !== address) continue;
        return hex(
          nativeInteger(
            field(entry, "offset") ?? field(entry, "addr"),
            "flag address",
          ),
        );
      }
      return undefined;
    });
    if (!resolved.ok) return resolved;
    if (resolved.value !== undefined) return ok(resolved.value);
    const symbols = await this.#run(
      operation,
      "isj",
      options,
      undefined,
      false,
    );
    if (!symbols.ok) return symbols;
    const fromSymbols = this.#project(operation, () => {
      const flagAddresses = new Map<string, string>();
      for (const entry of jsonArray(flags.value)) {
        if (!isRecord(entry)) continue;
        const name = field(entry, "name");
        if (typeof name !== "string") continue;
        const offset = rizinAddressOf(entry, ["offset", "addr"]);
        if (offset !== undefined) flagAddresses.set(name, hex(offset));
      }
      for (const entry of jsonArray(symbols.value)) {
        if (!isRecord(entry)) continue;
        const name = field(entry, "name");
        const flagname = field(entry, "flagname");
        if (name !== address && flagname !== address) continue;
        const vaddr = rizinAddressOf(entry, ["vaddr", "paddr"]);
        const mapped =
          vaddr !== undefined
            ? hex(vaddr)
            : typeof flagname === "string"
              ? flagAddresses.get(flagname)
              : undefined;
        if (mapped !== undefined) return mapped;
      }
      return undefined;
    });
    if (!fromSymbols.ok) return fromSymbols;
    if (fromSymbols.value === undefined)
      return err(
        new AnalysisInputError(operation, {
          userMessage: `No analyzed name ${JSON.stringify(address)} matches a rizin flag; use a hexadecimal address or a name that list_names reports.`,
        }),
      );
    return ok(fromSymbols.value);
  }

  #procedureIdentity(
    entry: Record<string, unknown>,
    importStubs: ReadonlySet<string>,
  ): RizinProcedureIdentity {
    const addr = entryAddress(entry);
    const name = String(field(entry, "name") ?? "");
    const classification = rizinProcedureClassification(
      hex(addr),
      name,
      importStubs,
    );
    const blocks = Array.isArray(entry["blocks"]) ? entry["blocks"] : [];
    const ranges: Array<{ start: string; end: string }> = [];
    let totalBytes = 0;
    let droppedBlock = false;
    for (const block of blocks) {
      try {
        const start = nativeInteger(
          field(block, "addr") ?? field(block, "offset"),
          "block address",
        );
        const size = nativeInteger(field(block, "size") ?? 0, "block size");
        const sizeValue = Number(size);
        if (sizeValue <= 0) continue;
        ranges.push({
          start: hex(start),
          end: hex(plus(start, sizeValue - 1)),
        });
        totalBytes += sizeValue;
      } catch {
        droppedBlock = true;
      }
    }
    if (droppedBlock)
      return {
        address: hex(addr),
        name,
        classification,
        body: {
          available: false as const,
          reason:
            "rizin reported a block that could not be decoded; the body cannot be claimed complete.",
        },
      };
    const linearSize = Math.max(Number(field(entry, "size") ?? 0), 1);
    const realSize = Number(field(entry, "realsz") ?? NaN);
    if (ranges.length === 0) {
      const contiguous =
        entry["linear"] === true ||
        (Number.isFinite(realSize) && realSize === linearSize);
      const minAddrValue = field(entry, "minbound");
      const minimum =
        typeof minAddrValue === "bigint"
          ? minAddrValue
          : typeof minAddrValue === "number" && Number.isFinite(minAddrValue)
            ? minAddrValue
            : undefined;
      if (!contiguous || minimum === undefined)
        return {
          address: hex(addr),
          name,
          classification,
          body: {
            available: false as const,
            reason: contiguous
              ? "rizin did not report the function's minimum address; the fallback body cannot be anchored to it."
              : "rizin reported a non-linear function body without block ranges.",
          },
        };
      ranges.push({
        start: hex(minimum),
        end: hex(plus(minimum, linearSize - 1)),
      });
      totalBytes = linearSize;
    }
    return this.#identityWithRanges(
      addr,
      name,
      classification,
      ranges,
      totalBytes,
    );
  }

  #identityWithRanges(
    addr: number | bigint,
    name: string,
    classification: RizinProcedureIdentity["classification"],
    ranges: readonly { readonly start: string; readonly end: string }[],
    totalBytes: number,
  ): RizinProcedureIdentity {
    const spanStarts = ranges.map((range) => parseHex(range.start));
    const spanEnds = ranges.map((range) => parseHex(range.end));
    const spanStart = spanStarts.reduce((low, value) =>
      value < low ? value : low,
    );
    const spanEnd = spanEnds.reduce((high, value) =>
      value > high ? value : high,
    );
    const spanBytes = Number(spanEnd - spanStart + 1n);
    return {
      address: hex(addr),
      name,
      classification,
      body: {
        available: true as const,
        provenance: "rizin-function",
        ranges,
        total_bytes: totalBytes,
        span_bytes: spanBytes,
        non_contiguous: ranges
          .map((range) => ({
            start: parseHex(range.start),
            end: parseHex(range.end),
          }))
          .sort((left, right) => (left.start < right.start ? -1 : 1))
          .some(
            (range, index, ordered) =>
              index > 0 && range.start > ordered[index - 1]!.end + 1n,
          ),
        contains_entry: ranges.some(
          (range) =>
            parseHex(range.start) <= addr && addr <= parseHex(range.end),
        ),
      },
    };
  }

  async #procedureIdentityWithBlocks(
    operation: AnalysisOperation,
    selector: string,
    entry: Record<string, unknown>,
    options: ExecutionOptions,
    session?: BoundSession,
  ): Promise<RizinProcedureIdentity | AnalysisError> {
    const stubs = await this.#importStubAddresses(operation, options, session);
    if (!stubs.ok) return stubs.error;
    const identity = this.#procedureIdentity(entry, stubs.value);
    if (identity.body.available) return identity;
    const blocksOutput =
      session === undefined
        ? await this.#run(operation, `afbj @ ${selector}`, options)
        : await this.#runBound(
            operation,
            session,
            `afbj @ ${selector}`,
            options,
          );
    if (!blocksOutput.ok) {
      if (blocksOutput.error instanceof AnalysisCancelledError)
        return blocksOutput.error;
      if (blocksOutput.error.cleanupIncomplete) return blocksOutput.error;
      if (
        session !== undefined &&
        session.manager.status(session.id)?.state !== "ready"
      )
        return blocksOutput.error;
      if (
        blocksOutput.error instanceof AnalysisCapabilityUnavailableError &&
        blocksOutput.error.retry === "same_call"
      )
        return blocksOutput.error;
      return identity;
    }
    const rows = this.#parse(operation, blocksOutput.value, (text) =>
      jsonArray(text).filter(isRecord),
    );
    if (!rows.ok) return identity;
    const ranges: Array<{ start: string; end: string }> = [];
    let totalBytes = 0;
    let droppedBlock = false;
    for (const block of rows.value) {
      try {
        const start = nativeInteger(
          field(block, "addr") ?? field(block, "offset"),
          "block address",
        );
        const size = nativeInteger(field(block, "size") ?? 0, "block size");
        const sizeValue = Number(size);
        if (sizeValue <= 0) continue;
        ranges.push({
          start: hex(start),
          end: hex(plus(start, sizeValue - 1)),
        });
        totalBytes += sizeValue;
      } catch {
        droppedBlock = true;
      }
    }
    if (droppedBlock || ranges.length === 0) return identity;
    const ordered = ranges
      .map((range) => ({
        start: parseHex(range.start),
        end: parseHex(range.end),
      }))
      .sort((left, right) => (left.start < right.start ? -1 : 1));
    const merged: Array<{ start: bigint; end: bigint }> = [];
    for (const range of ordered) {
      const previous = merged.at(-1);
      if (previous !== undefined && range.start <= previous.end + 1n) {
        if (range.end > previous.end) previous.end = range.end;
      } else {
        merged.push({ ...range });
      }
    }
    return this.#identityWithRanges(
      parseHex(identity.address),
      identity.name,
      identity.classification,
      merged.map((range) => ({ start: hex(range.start), end: hex(range.end) })),
      totalBytes,
    );
  }

  #procedureEntry(
    operation: AnalysisOperation,
    selector: string,
    output: string,
  ): Result<Record<string, unknown>, AnalysisError> {
    return this.#parse(operation, output, (text) => {
      const entries = jsonArray(text);
      const rows = entries.filter(isRecord);
      const isAddress = /^0x[0-9a-fA-F]+$/u.test(selector);
      const exact = isAddress
        ? this.#exactFunctionRow(rows, parseHex(selector))
        : rows.find((row) => row["name"] === selector);
      const entry = exact ?? (rows.length === 1 ? rows[0] : undefined);
      if (entry === undefined)
        throw new TypeError(
          `rizin did not resolve an unambiguous procedure ${selector}`,
        );
      entryAddress(entry);
      return entry;
    });
  }

  #exactFunctionRow(
    entries: readonly unknown[],
    address: bigint,
  ): Record<string, unknown> | undefined {
    let exact: Record<string, unknown> | undefined;
    for (const row of entries) {
      if (!isRecord(row))
        throw new TypeError("rizin returned a malformed function entry");
      if (BigInt(entryAddress(row)) === address) exact = row;
    }
    return exact;
  }

  async #procedureAddress(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(
      operation,
      `afij @ ${selector.value}`,
      options,
    );
    if (!output.ok) return output;
    const entry = this.#procedureEntry(operation, selector.value, output.value);
    if (!entry.ok) return entry;
    const parsed = this.#project(operation, () =>
      hex(entryAddress(entry.value)),
    );
    return this.#execution(parsed, [
      "The address is rizin's function entry for the supplied selector.",
    ]);
  }

  async #procedureCallers(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(
      operation,
      `axtj @ ${selector.value}`,
      options,
    );
    if (!output.ok) return output;
    const callSites = this.#parse(operation, output.value, (text) =>
      jsonArray(text).filter((entry) => field(entry, "type") === "CALL"),
    );
    if (!callSites.ok) return callSites;
    const callerOf = async (
      entry: Record<string, unknown>,
    ): Promise<Result<string | undefined, AnalysisError>> => {
      const container = field(entry, "fcn_addr");
      if (typeof container === "number" || typeof container === "bigint")
        return ok(hex(container));
      const site = field(entry, "from");
      if (typeof site !== "number" && typeof site !== "bigint")
        return ok(undefined);
      const probe = await this.#run(operation, `afij @ ${hex(site)}`, options);
      if (!probe.ok) return err(probe.error);
      const rows = this.#project(operation, () => jsonArray(probe.value));
      if (!rows.ok) return err(rows.error);
      const exact = rows.value.length === 1 ? rows.value[0] : undefined;
      if (exact === undefined || !isRecord(exact)) return ok(undefined);
      return ok(hex(entryAddress(exact)));
    };
    const callers: string[] = [];
    for (const entry of callSites.value) {
      if (!isRecord(entry)) continue;
      const caller = await callerOf(entry);
      if (!caller.ok) return err(caller.error);
      if (caller.value !== undefined && !callers.includes(caller.value))
        callers.push(caller.value);
    }
    return this.#execution(ok(callers), [
      "Callers are the procedure entries containing the call sites rizin found; unresolved indirect references may be absent.",
    ]);
  }

  async #procedureCallees(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(
      operation,
      `afxj @ ${selector.value}`,
      options,
    );
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, (text) => {
      const destinations = jsonArray(text)
        .filter((entry) => field(entry, "type") === "CALL")
        .map((entry) => nativeInteger(field(entry, "to"), "call destination"))
        .map(hex);
      return [...new Set(destinations)];
    });
    return this.#execution(parsed, [
      "Addresses are the destinations of the CALL references rizin found anywhere in the procedure, each reported once; a jump into another procedure is not a call.",
    ]);
  }

  async #xrefs(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = await this.#addressSelector(operation, parameters, options);
    if (!address.ok) return address;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(
      operation,
      `axtj @ ${address.value}`,
      options,
    );
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, (text) =>
      jsonArray(text)
        .map((entry) => field(entry, "from"))
        .filter(
          (value): value is NativeInteger =>
            typeof value === "number" || typeof value === "bigint",
        )
        .map(hex),
    );
    return this.#execution(parsed, [
      "Cross references are rizin reference sites; an empty result does not prove absence.",
    ]);
  }

  async #procedureText(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
    command: "pdf",
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(
      operation,
      `${command} @ ${selector.value}`,
      options,
    );
    if (!output.ok) return output;
    return ok(
      createAnalysisExecution(output.value, this.#providerIdentity, {
        subject: this.#subject(),
        limitations: [
          "Assembly text is rizin's engine output, not comparable with another provider's text.",
        ],
      }),
    );
  }

  async #procedurePseudoCodeOperation(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const pseudo = await this.#procedurePseudoCode(
      operation,
      selector.value,
      options,
      (command, tolerant) =>
        tolerant
          ? this.#readDecompilerOutput(operation, command, options)
          : this.#run(operation, command, options),
      () => this.#ensureAnalyzed(operation, options),
    );
    if (!pseudo.ok) return pseudo;
    return ok(
      createAnalysisExecution(pseudo.value.text, this.#providerIdentity, {
        subject: this.#subject(),
        limitations: pseudo.value.limitations,
        ...(pseudo.value.text === null
          ? {
              pseudocodeAbsence: {
                kind: "provider-failure" as const,
                reason: pseudo.value.absenceReason,
              },
            }
          : { pseudocodeRepresentation: pseudo.value.representation }),
      }),
    );
  }

  async #procedurePseudoCode(
    operation: AnalysisOperation,
    selector: string,
    options: ExecutionOptions,
    read: (
      command: string,
      tolerant?: boolean,
    ) => Promise<Result<string, AnalysisError>>,
    recover?: () => Promise<Result<true, AnalysisError>>,
  ): Promise<Result<RizinPseudocodeObservation, AnalysisError>> {
    const plugins = await read("Lc");
    if (!plugins.ok) return plugins;
    const installed = new Set(
      plugins.value.split(/\r?\n/u).map((line) => line.trim().split(":", 1)[0]),
    );
    const failures: string[] = [];
    for (const decompiler of RIZIN_DECOMPILER_PLUGINS) {
      if (!installed.has(decompiler.plugin)) continue;
      const decompiled = await read(
        `${decompiler.command} @ ${selector}`,
        true,
      );
      if (!decompiled.ok && !(decompiled.error instanceof AnalysisOutputError))
        return decompiled;
      if (decompiled.ok && decompiled.value.trim().length > 0) {
        return ok({
          text: decompiled.value,
          representation: {
            language: "c",
            representation: "decompiled-pseudocode",
          },
          limitations: [decompiler.limitation],
        });
      }
      failures.push(
        decompiled.ok
          ? `The \`${decompiler.command}\` command returned no decompiled text`
          : `The \`${decompiler.command}\` command failed (${errorMessage(decompiled.error)})`,
      );
      if (recover !== undefined) {
        const recovered = await recover();
        if (!recovered.ok) return recovered;
      }
    }
    const limitations = failures.map(
      (failure) => `${failure}; REA fell back to \`plf\` RzIL output.`,
    );
    const lifted = await read(`plf @ ${selector}`);
    if (!lifted.ok) return lifted;
    if (lifted.value.trim().length === 0)
      return ok({
        text: null,
        absenceReason:
          "Rizin `plf` returned no RzIL representation for this procedure.",
        limitations,
      });
    return ok({
      text: lifted.value,
      representation: {
        language: "rzil",
        representation: "rzil-lifted-ir",
      },
      limitations: [
        ...limitations,
        "Without an installed decompiler plugin, rizin 0.9.1 has no built-in C decompiler; this pseudo-code is RzIL lifted intermediate representation from `plf`, not C or original source and not comparable with another provider's decompiled pseudocode. Use procedure_assembly for instruction precision.",
      ],
    });
  }

  async #procedureInfo(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(
      operation,
      `afij @ ${selector.value}`,
      options,
    );
    if (!output.ok) return output;
    const entry = this.#procedureEntry(operation, selector.value, output.value);
    if (!entry.ok) return entry;
    const identity = await this.#procedureIdentityWithBlocks(
      operation,
      hex(entryAddress(entry.value)),
      entry.value,
      options,
    );
    if (identity instanceof AnalysisError) return err(identity);
    const parsed = this.#project(operation, () => {
      return {
        name: identity.name,
        entrypoint: identity.address,
        basicblock_count: Number(field(entry.value, "nbbs") ?? 0),
        length: Number(field(entry.value, "size") ?? 0),
        signature:
          typeof field(entry.value, "signature") === "string"
            ? (field(entry.value, "signature") as string)
            : null,
        locals: this.#procedureLocals(entry.value),
        classification: identity.classification,
        body: identity.body,
      };
    });
    return this.#execution(parsed, [
      "Procedure metadata comes from rizin analysis (aaa); locals are rizin stackvars and regvars.",
    ]);
  }

  async #functionInstructions(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const info = await this.#run(
      operation,
      `afij @ ${selector.value}`,
      options,
    );
    if (!info.ok) return info;
    const entry = this.#procedureEntry(operation, selector.value, info.value);
    if (!entry.ok) return entry;
    const output = await this.#run(
      operation,
      `pdfj @ ${hex(entryAddress(entry.value))}`,
      options,
    );
    if (!output.ok) return output;
    const identity = await this.#procedureIdentityWithBlocks(
      operation,
      hex(entryAddress(entry.value)),
      entry.value,
      options,
    );
    if (identity instanceof AnalysisError) return err(identity);
    const parsed = this.#project(operation, () => ({
      procedure: identity,
      instructions: pdfInstructions(output.value)
        .map((instruction) => field(instruction, "disasm"))
        .filter((value): value is string => typeof value === "string"),
      limitations: [
        "Instructions are rizin's disassembly text; operand formatting follows the engine.",
      ],
    }));
    return this.#execution(parsed, [
      "Instruction text comes from rizin's disassembler; engine-specific formatting applies.",
    ]);
  }

  #searchRequest(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
  ): Result<SearchRequest, AnalysisError> {
    const pattern = parameters["pattern"];
    const mode = parameters["mode"] ?? "literal";
    const caseSensitive = parameters["case_sensitive"] ?? false;
    if (typeof pattern !== "string" || pattern.length === 0)
      return err(
        new AnalysisInputError(operation, {
          userMessage: "pattern must be a non-empty search string.",
        }),
      );
    if (mode !== "literal" && mode !== "regex")
      return err(
        new AnalysisInputError(operation, {
          userMessage: "mode must be literal or regex.",
        }),
      );
    if (typeof caseSensitive !== "boolean")
      return err(
        new AnalysisInputError(operation, {
          userMessage: "case_sensitive must be a boolean.",
        }),
      );
    if (mode === "literal") {
      const needle = caseSensitive ? pattern : pattern.toLowerCase();
      return ok({
        mode: "literal",
        match: (text) =>
          (caseSensitive ? text : text.toLowerCase()).includes(needle),
      });
    }
    try {
      new RegExp(pattern, caseSensitive ? "" : "i");
    } catch (cause) {
      return err(
        new AnalysisInputError(operation, {
          userMessage: `pattern is not a valid regular expression: ${errorMessage(cause)}`,
        }),
      );
    }
    return ok({ mode: "regex", pattern, caseSensitive });
  }

  async #matchValues(
    operation: AnalysisOperation,
    request: SearchRequest,
    values: readonly string[],
    options: ExecutionOptions,
  ): Promise<Result<ReadonlySet<number>, AnalysisError>> {
    if (request.mode === "literal") {
      const matched = values.flatMap((value, index) =>
        request.match(value) ? [index] : [],
      );
      return ok(new Set(matched));
    }
    const matched = await matchRegexValues({
      operation,
      pattern: request.pattern,
      caseSensitive: request.caseSensitive,
      values,
      signal: options.signal,
    });
    return matched.ok ? ok(new Set(matched.value)) : matched;
  }

  async #searchNames(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const request = this.#searchRequest(operation, parameters);
    if (!request.ok) return request;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(operation, "aflj", options);
    if (!output.ok) return output;
    const entries = this.#parse(operation, output.value, (text) =>
      jsonArray(text),
    );
    if (!entries.ok) return entries;
    const matched = await this.#matchValues(
      operation,
      request.value,
      entries.value.map((entry) => String(field(entry, "name") ?? "")),
      options,
    );
    if (!matched.ok) return matched;
    const selected = entries.value.filter((_, index) =>
      matched.value.has(index),
    );
    const stubs = await this.#importStubAddresses(operation, options);
    if (!stubs.ok) return stubs;
    return this.#execution(
      this.#project(operation, () =>
        selected.map((entry) => {
          const address = hex(entryAddress(entry));
          const name = String(field(entry, "name") ?? "");
          return {
            address,
            value: name,
            procedure: rizinProcedureInventory(address, name, stubs.value),
          };
        }),
      ),
      [
        "Search covers rizin's analyzed function inventory (aaa); an empty result is not proof of absence.",
      ],
    );
  }

  async #searchStrings(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const request = this.#searchRequest(operation, parameters);
    if (!request.ok) return request;
    const output = await this.#run(
      operation,
      "izzj",
      options,
      undefined,
      false,
    );
    if (!output.ok) return output;
    const entries = this.#parse(operation, output.value, (text) =>
      jsonArray(text),
    );
    if (!entries.ok) return entries;
    const matched = await this.#matchValues(
      operation,
      request.value,
      entries.value.map((entry) => String(field(entry, "string") ?? "")),
      options,
    );
    if (!matched.ok) return matched;
    const selected = entries.value.filter((_, index) =>
      matched.value.has(index),
    );
    return this.#execution(
      this.#project(operation, () =>
        selected.map((entry) => ({
          address: hex(field(entry, "vaddr")),
          value: String(field(entry, "string") ?? ""),
          string: {
            encoding: String(field(entry, "type") ?? "ascii"),
            termination: "present_or_not_required" as const,
            byte_length: Number(
              field(entry, "size") ?? field(entry, "length") ?? 0,
            ),
          },
        })),
      ),
      [
        "Search covers rizin's scanned string inventory; an empty result is not proof of absence.",
      ],
    );
  }

  async #containingProcedure(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = await this.#addressSelector(operation, parameters, options);
    if (!address.ok) return address;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(
      operation,
      `afij @ ${address.value}`,
      options,
    );
    if (!output.ok) return output;
    const rows = this.#parse(operation, output.value, (text) => {
      const entries = jsonArray(text);
      const exact = this.#exactFunctionRow(entries, parseHex(address.value));
      return (
        exact ?? (entries[0] as Record<string, unknown> | undefined) ?? null
      );
    });
    if (!rows.ok) return rows;
    if (rows.value === null)
      return this.#execution(
        ok({
          query_address: address.value,
          found: false as const,
          procedure: null,
          reason: "not_in_procedure" as const,
        }),
        [
          "Containment is rizin's function analysis at the exact address; outside-segment and not-in-function cases are both reported as not_in_procedure.",
        ],
      );
    const procedure = await this.#procedureIdentityWithBlocks(
      operation,
      address.value,
      rows.value,
      options,
    );
    if (procedure instanceof AnalysisError) return err(procedure);
    const parsed = this.#project(operation, () => ({
      query_address: address.value,
      found: true as const,
      procedure,
    }));
    return this.#execution(parsed, [
      "Containment is rizin's function analysis at the exact address; outside-segment and not-in-function cases are both reported as not_in_procedure.",
    ]);
  }

  async #loadImage(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const infoExecuted = await this.#run(
      operation,
      "ij",
      options,
      "file information",
      false,
    );
    if (!infoExecuted.ok) return infoExecuted;
    const infoOutput = infoExecuted.value;
    const [segmentsOutput, entriesOutput] = await Promise.all([
      this.#mappingText(operation, options),
      this.#run(operation, "iej", options, undefined, false),
    ]);
    if (!segmentsOutput.ok) return segmentsOutput;
    if (!entriesOutput.ok) return entriesOutput;
    const infoText =
      infoOutput !== undefined && infoOutput.trim().length > 0
        ? infoOutput
        : undefined;
    const parsed = this.#parse(operation, segmentsOutput.value, () => {
      const segments = this.#segments(segmentsOutput.value);
      const info =
        infoText === undefined
          ? undefined
          : (parseRizinJson(infoText) as { bin?: { baddr?: unknown } });
      const reportedBase = info?.bin?.baddr;
      const imageBase =
        reportedBase === undefined
          ? undefined
          : hex(nativeInteger(reportedBase, "image base"));
      return {
        executable_format: this.#target.format,
        language_id: this.#target.architecture ?? "unknown",
        compiler_spec_id: "unknown",
        image_base: imageBase ?? "0x0",
        default_address_space: "ram",
        source_files: [],
        mappings: segments.map((segment) => ({
          block: segment.name,
          start: segment.start,
          end: segment.end,
          address_space: "ram",
          initialized: true,
          loaded: true,
          overlay: false,
          readable: segment.readable,
          writable: segment.writable,
          executable: segment.executable,
          length: Number(parseHex(segment.end) - parseHex(segment.start)),
          source_file_index: null,
          file_offset: null,
          sha256: null,
        })),
        relocations: [],
        entry_points: jsonArray(entriesOutput.value)
          .map((entry) => field(entry, "vaddr"))
          .filter(
            (value): value is NativeInteger =>
              typeof value === "number" || typeof value === "bigint",
          )
          .map((value) => hex(nativeInteger(value, "entry point"))),
        entry_context: [],
      };
    });
    if (!parsed.ok)
      return this.#execution(parsed, [
        "Mappings and entries come from rizin's section and entry views; relocation and register context are not reported.",
      ]);
    return this.#execution(
      ok({
        status: "unsupported" as const,
        reason:
          "Rizin maps the image from its section and entry views but performs none of the load-image verification checks this report records.",
        observations: parsed.value,
        limitations: [
          "Mappings and entries come from rizin's section and entry views; relocation and register context are not reported.",
        ],
      }),
      [
        "Mappings and entries come from rizin's section and entry views; relocation and register context are not reported.",
      ],
    );
  }

  #procedureLocals(entry: Record<string, unknown>) {
    const locals: Array<{
      readonly description: string;
      readonly provenance: "rizin-function";
      readonly name?: string | null;
      readonly stack_displacement?: string | null;
    }> = [];
    const add = (values: unknown, storageKey: "stack" | "reg"): void => {
      if (!Array.isArray(values)) return;
      for (const value of values) {
        if (!isRecord(value)) continue;
        const name = field(value, "name");
        const type = field(value, "type");
        const storage = field(value, "storage");
        const stack =
          storageKey === "stack" && isRecord(storage)
            ? field(storage, "stack")
            : undefined;
        locals.push({
          description:
            typeof type === "string" && type.length > 0
              ? type
              : storageKey === "stack"
                ? "stack variable"
                : "register variable",
          provenance: "rizin-function",
          ...(typeof name === "string" ? { name } : { name: null }),
          ...(storageKey === "stack" &&
          (typeof stack === "number" || typeof stack === "bigint")
            ? { stack_displacement: String(stack) }
            : {}),
        });
      }
    };
    add(field(entry, "stackvars"), "stack");
    add(field(entry, "regvars"), "reg");
    return locals;
  }

  async #procedureIdentityAtAddress(
    operation: AnalysisOperation,
    address: string,
    options: ExecutionOptions,
  ): Promise<Result<RizinProcedureIdentity | null, AnalysisError>> {
    const output = await this.#run(operation, `afij @ ${address}`, options);
    if (!output.ok) {
      if (
        output.error instanceof AnalysisCancelledError ||
        output.error.cleanupIncomplete ||
        (output.error instanceof AnalysisCapabilityUnavailableError &&
          output.error.retry === "same_call")
      )
        return err(output.error);
      return ok(null);
    }
    const rows = this.#parse(operation, output.value, (text) =>
      jsonArray(text).filter(isRecord),
    );
    if (!rows.ok) return err(rows.error);
    if (rows.value.length === 0) return ok(null);
    const target = parseHex(address);
    const exact =
      rows.value.find((row) => {
        try {
          return BigInt(entryAddress(row)) === target;
        } catch {
          return false;
        }
      }) ?? (rows.value.length === 1 ? rows.value[0] : undefined);
    if (exact === undefined) return ok(null);
    const identity = await this.#procedureIdentityWithBlocks(
      operation,
      hex(entryAddress(exact)),
      exact,
      options,
    );
    return identity instanceof AnalysisError ? err(identity) : ok(identity);
  }

  async #procedureReferenceData(
    operation: AnalysisOperation,
    selector: string,
    identity: RizinProcedureIdentity,
    direction: "incoming" | "outgoing",
    options: ExecutionOptions,
  ): Promise<
    Result<
      {
        readonly references: RizinReferenceEdge[];
        readonly unresolved_calls: {
          readonly address: string;
          readonly reason: string;
        }[];
      },
      AnalysisError
    >
  > {
    const output = await this.#run(
      operation,
      `${direction === "incoming" ? "axtj" : "afxj"} @ ${selector}`,
      options,
    );
    if (!output.ok) return output;
    const rows = this.#parse(operation, output.value, (text) =>
      jsonArray(text).filter(isRecord),
    );
    if (!rows.ok) return rows;
    const references: RizinReferenceEdge[] = [];
    for (const row of rows.value) {
      const from = rizinAddressOf(row, ["from"]);
      const to = rizinAddressOf(row, ["to"]);
      if (from === undefined || to === undefined) continue;
      const typeValue = field(row, "type");
      const type = typeof typeValue === "string" ? typeValue : "UNKNOWN";
      const sourceAddress = hex(from);
      const targetAddress = hex(to);
      const sourceProcedure =
        direction === "incoming"
          ? type === "CALL"
            ? await this.#procedureIdentityAtAddress(
                operation,
                sourceAddress,
                options,
              )
            : ok(null)
          : ok(identity);
      if (!sourceProcedure.ok) return sourceProcedure;
      const targetProcedure =
        direction === "incoming"
          ? ok(identity)
          : type === "CALL"
            ? await this.#procedureIdentityAtAddress(
                operation,
                targetAddress,
                options,
              )
            : ok(null);
      if (!targetProcedure.ok) return targetProcedure;
      references.push({
        source_address: sourceAddress,
        target_address: targetAddress,
        source_procedure: sourceProcedure.value,
        target_procedure: targetProcedure.value,
        kind: rizinReferenceKind(type),
      });
    }
    const unresolved_calls: { address: string; reason: string }[] = [];
    if (direction === "outgoing") {
      const assembly = await this.#run(
        operation,
        `pdfj @ ${selector}`,
        options,
      );
      if (!assembly.ok) return assembly;
      const parsed = this.#parse(operation, assembly.value, (text) =>
        pdfInstructions(text),
      );
      if (!parsed.ok) return parsed;
      for (const instruction of parsed.value) {
        if (!isRecord(instruction)) continue;
        const typeValue = field(instruction, "type");
        const type = typeof typeValue === "string" ? typeValue : "";
        if (!["call", "rcall", "icall", "ucall"].includes(type)) continue;
        const address = rizinAddressOf(instruction, ["offset", "addr"]);
        if (address === undefined) continue;
        const direct = rizinAddressOf(instruction, ["jump"]);
        const xrefsValue = field(instruction, "xrefs_from");
        const xrefs = Array.isArray(xrefsValue) ? xrefsValue : [];
        const hasTarget =
          direct !== undefined ||
          xrefs.some(
            (entry) =>
              isRecord(entry) &&
              field(entry, "type") === "CALL" &&
              rizinAddressOf(entry, ["addr", "to"]) !== undefined,
          );
        if (!hasTarget)
          unresolved_calls.push({
            address: hex(address),
            reason:
              type === "call"
                ? "rizin reports a direct call without a target address."
                : `rizin reports a ${type} instruction with no resolved target.`,
          });
      }
    }
    return ok({ references, unresolved_calls });
  }

  async #referencedStringsAndNames(
    operation: AnalysisOperation,
    references: readonly RizinReferenceEdge[],
    options: ExecutionOptions,
  ): Promise<
    Result<
      {
        readonly strings: Array<Record<string, unknown>>;
        readonly names: Array<Record<string, unknown>>;
      },
      AnalysisError
    >
  > {
    const strings: Array<Record<string, unknown>> = [];
    const names: Array<Record<string, unknown>> = [];
    if (references.length === 0) return ok({ strings, names });
    const stringReferences = references.filter(
      ({ kind }) => kind.type === "STRING",
    );
    if (stringReferences.length > 0) {
      const output = await this.#run(operation, "izj", options);
      if (
        !output.ok &&
        (output.error instanceof AnalysisCancelledError ||
          output.error.cleanupIncomplete)
      )
        return output;
      if (output.ok) {
        const parsed = this.#parse(operation, output.value, (text) =>
          jsonArray(text).filter(isRecord),
        );
        if (parsed.ok) {
          const byAddress = new Map<string, Record<string, unknown>>();
          for (const row of parsed.value) {
            const address = rizinAddressOf(row, ["vaddr", "paddr"]);
            if (address !== undefined) byAddress.set(hex(address), row);
          }
          for (const reference of stringReferences) {
            const row = byAddress.get(reference.target_address);
            if (row === undefined) continue;
            const value = field(row, "string");
            if (typeof value !== "string") continue;
            const size = field(row, "size");
            strings.push({
              address: reference.target_address,
              value,
              string: {
                encoding:
                  typeof field(row, "type") === "string"
                    ? (field(row, "type") as string)
                    : "unknown",
                termination: "present_or_not_required",
                byte_length:
                  typeof size === "number" && size >= 0
                    ? size
                    : Buffer.byteLength(value, "utf8"),
              },
              source_address: reference.source_address,
            });
          }
        }
      }
    }
    const nameReferences = references.filter(({ kind }) => kind.data);
    if (nameReferences.length > 0) {
      const output = await this.#run(operation, "flj", options);
      if (
        !output.ok &&
        (output.error instanceof AnalysisCancelledError ||
          output.error.cleanupIncomplete)
      )
        return output;
      if (output.ok) {
        const parsed = this.#parse(operation, output.value, (text) =>
          jsonArray(text).filter(isRecord),
        );
        if (parsed.ok) {
          const byAddress = new Map<string, string>();
          for (const row of parsed.value) {
            const offset = rizinAddressOf(row, ["offset"]);
            const value = field(row, "realname") ?? field(row, "name");
            if (offset !== undefined && typeof value === "string")
              byAddress.set(hex(offset), value);
          }
          for (const reference of nameReferences) {
            const value = byAddress.get(reference.target_address);
            if (value === undefined) continue;
            names.push({
              address: reference.target_address,
              value,
              source_address: reference.source_address,
            });
          }
        }
      }
    }
    return ok({ strings, names });
  }

  async #analyzeFunction(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
    session?: BoundSession,
    writtenComment?: {
      readonly address: string;
      readonly kind: "comment" | "inline";
      readonly text: string;
    },
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    let bound = session;
    const read = (command: string) =>
      bound === undefined
        ? this.#run(operation, command, options)
        : this.#runBound(operation, bound, command, options);
    const readPseudo = (command: string, tolerant = false) =>
      tolerant
        ? this.#readDecompilerOutput(operation, command, options, bound)
        : read(command);
    const recover = async (): Promise<Result<true, AnalysisError>> => {
      if (
        bound !== undefined &&
        bound.manager.status(bound.id)?.state === "ready"
      )
        return ok(true);
      const ready = await this.#ensureAnalyzed(operation, options);
      if (!ready.ok) return ready;
      const fresh = await this.#session(operation, options.signal);
      if (!fresh.ok) return fresh;
      bound = fresh.value;
      return ok(true);
    };
    if (bound === undefined) {
      const ready = await this.#ensureAnalyzed(operation, options);
      if (!ready.ok) return ready;
      const started = await this.#session(operation, options.signal);
      if (!started.ok) return started;
      bound = started.value;
    }
    const info = await read(`afij @ ${selector.value}`);
    if (!info.ok) return info;
    const entry = this.#procedureEntry(operation, selector.value, info.value);
    if (!entry.ok) return entry;
    const resolved = hex(entryAddress(entry.value));
    const assembly = await read(`pdfj @ ${resolved}`);
    if (!assembly.ok) return assembly;
    const pseudo = await this.#procedurePseudoCode(
      operation,
      resolved,
      options,
      readPseudo,
      recover,
    );
    if (!pseudo.ok) return pseudo;
    const stored =
      bound === undefined
        ? ok({ comments: [], limitations: [] as readonly string[] })
        : await this.#sessionStoredComments(
            operation,
            bound,
            entry.value,
            options,
            writtenComment,
          );
    if (!stored.ok) return stored;
    const storedViews = stored.value;
    const identity = await this.#procedureIdentityWithBlocks(
      operation,
      resolved,
      entry.value,
      options,
      bound,
    );
    if (identity instanceof AnalysisError) return err(identity);
    const outgoing = await this.#procedureReferenceData(
      operation,
      resolved,
      identity,
      "outgoing",
      options,
    );
    if (!outgoing.ok) return outgoing;
    const incoming = await this.#procedureReferenceData(
      operation,
      resolved,
      identity,
      "incoming",
      options,
    );
    if (!incoming.ok) return incoming;
    const blocksOutput = await read(`afbj @ ${resolved}`);
    if (!blocksOutput.ok) return blocksOutput;
    const blocks = this.#parse(operation, blocksOutput.value, (text) =>
      jsonArray(text).filter(isRecord),
    );
    if (!blocks.ok) return blocks;
    const referenced = await this.#referencedStringsAndNames(
      operation,
      outgoing.value.references,
      options,
    );
    if (!referenced.ok) return referenced;
    const parsed = this.#project(operation, () => {
      const uniqueProcedures = (
        values: readonly (RizinProcedureIdentity | null)[],
      ): RizinProcedureIdentity[] => {
        const byAddress = new Map<string, RizinProcedureIdentity>();
        for (const value of values) {
          if (value !== null) byAddress.set(value.address, value);
        }
        return [...byAddress.values()];
      };
      return {
        procedure: {
          ...identity,
          signature:
            typeof field(entry.value, "signature") === "string"
              ? (field(entry.value, "signature") as string)
              : null,
          locals: this.#procedureLocals(entry.value),
        },
        pseudocode: pseudo.value.text ?? "",
        assembly: pdfInstructions(assembly.value)
          .map((instruction) => field(instruction, "disasm"))
          .filter((value): value is string => typeof value === "string"),
        comments:
          writtenComment === undefined && storedViews.comments.length === 0
            ? []
            : [
                ...(writtenComment === undefined ? [] : [writtenComment]),
                ...storedViews.comments,
              ],
        callers: uniqueProcedures(
          incoming.value.references
            .filter(({ kind }) => kind.call)
            .map(({ source_procedure }) => source_procedure),
        ),
        callees: uniqueProcedures(
          outgoing.value.references
            .filter(({ kind }) => kind.call)
            .map(({ target_procedure }) => target_procedure),
        ),
        incoming_references: incoming.value.references,
        outgoing_references: outgoing.value.references,
        unresolved_calls: outgoing.value.unresolved_calls,
        referenced_strings: referenced.value.strings,
        referenced_names: referenced.value.names,
        basic_blocks: blocks.value.flatMap((block) => {
          const address = rizinAddressOf(block, ["addr", "offset"]);
          const size = rizinAddressOf(block, ["size"]);
          if (address === undefined || size === undefined || size <= 0n)
            return [];
          const successors = ["jump", "fail"]
            .map((name) => rizinAddressOf(block, [name]))
            .filter((value): value is bigint => value !== undefined)
            .map(hex);
          return [
            {
              start: hex(address),
              end: hex(address + size - 1n),
              successors: [...new Set(successors)],
            },
          ];
        }),
        native_api: null,
        native_value_flow: null,
        facet_availability: {
          pseudocode: {
            ...(pseudo.value.text === null
              ? {
                  available: false as const,
                  reason: pseudo.value.absenceReason,
                }
              : { available: true as const }),
          },
          assembly: { available: true as const },
          comments: { available: true as const },
          callers: { available: true as const },
          callees: { available: true as const },
          references: { available: true as const },
          strings_names: { available: true as const },
          cfg: { available: true as const },
        },
        limitations: [
          ...pseudo.value.limitations,
          "Basic blocks are rizin's afbj boundaries; successor edges are the reported jump and fail addresses.",
          "Reference procedure identities are resolved for CALL edges only; read/write, indirect, computed, conditional, terminal and primary reference flags are not reported by rizin xref output.",
          ...storedViews.limitations,
        ],
      };
    });
    return this.#execution(parsed, [
      "The dossier combines rizin analysis (aaa), afbj, pdfj, afxj and axtj; the pseudocode facet uses an installed Rizin decompiler plugin (`pdg` or `pdd`) when available and `plf` RzIL otherwise, and absent facets are declared in its limitations.",
    ]);
  }

  async #sessionStoredComments(
    operation: AnalysisOperation,
    bound: BoundSession,
    entry: unknown,
    options: ExecutionOptions,
    fresh:
      | {
          readonly address: string;
          readonly kind: "comment" | "inline";
          readonly text: string;
        }
      | undefined,
  ): Promise<
    Result<
      {
        readonly comments: {
          readonly address: string;
          readonly kind: "comment" | "inline";
          readonly text: string;
        }[];
        readonly limitations: readonly string[];
      },
      AnalysisError
    >
  > {
    const comments: {
      address: string;
      kind: "comment" | "inline";
      text: string;
    }[] = [];
    const notReported = (reason: string) =>
      ok({ comments, limitations: [reason] as readonly string[] });
    const sizeValue = field(entry, "size");
    const realszValue = field(entry, "realsz");
    const contiguous =
      field(entry, "linear") === true ||
      (typeof sizeValue === "number" &&
        typeof realszValue === "number" &&
        realszValue === sizeValue);
    const ranges: { readonly low: bigint; readonly high: bigint }[] = [];
    if (contiguous) {
      const minAddrValue = field(entry, "minbound");
      if (minAddrValue === undefined || sizeValue === undefined)
        return notReported(
          "Stored session annotations are not reported: rizin did not report the procedure's extent.",
        );
      try {
        const low = BigInt(
          nativeInteger(minAddrValue, "procedure minimum address"),
        );
        const size = BigInt(nativeInteger(sizeValue, "procedure size"));
        if (size <= 0n) throw new TypeError("procedure size is not positive");
        ranges.push({ low, high: low + size - 1n });
      } catch {
        return notReported(
          "Stored session annotations are not reported: rizin did not report the procedure's extent.",
        );
      }
    } else {
      const blocksOutput = await this.#runBound(
        operation,
        bound,
        `afbj @ ${hex(entryAddress(entry))}`,
        options,
      );
      if (!blocksOutput.ok) {
        const sessionUsable = bound.manager.status(bound.id)?.state === "ready";
        if (
          blocksOutput.error._tag === "AnalysisCancelledError" ||
          blocksOutput.error.cleanupIncomplete ||
          !sessionUsable
        )
          return err(blocksOutput.error);
        return notReported(
          "Stored session annotations are not reported: the procedure's block ranges could not be read.",
        );
      }
      const blocks = this.#project(operation, () =>
        jsonArray(blocksOutput.value).map(
          (block) =>
            ({
              low: BigInt(entryAddress(block)),
              high:
                BigInt(entryAddress(block)) +
                BigInt(nativeInteger(field(block, "size"), "block size")) -
                1n,
            }) satisfies { low: bigint; high: bigint },
        ),
      );
      if (!blocks.ok || blocks.value.length === 0)
        return notReported(
          "Stored session annotations are not reported: the procedure's block ranges could not be read.",
        );
      ranges.push(...blocks.value);
    }
    for (const [address] of this.#sessionComments) {
      if (fresh !== undefined && address === fresh.address) continue;
      let point: bigint;
      try {
        point = parseHex(address);
      } catch {
        continue;
      }
      if (!ranges.some(({ low, high }) => point >= low && point <= high))
        continue;
      const readBack = await this.#runBound(
        operation,
        bound,
        `CC. @ ${address}`,
        options,
      );
      if (!readBack.ok) {
        const sessionUsable = bound.manager.status(bound.id)?.state === "ready";
        if (
          readBack.error._tag === "AnalysisCancelledError" ||
          readBack.error.cleanupIncomplete ||
          !sessionUsable
        )
          return err(readBack.error);
        return notReported(
          "Stored session annotations could not be read back from the session.",
        );
      }
      const text = readBack.value.replace(/\r?\n$/u, "");
      if (text.length === 0) continue;
      const current = this.#sessionComments.get(address);
      if (current === undefined) continue;
      comments.push({ address, kind: current.kind, text });
    }
    comments.sort((left, right) => {
      const leftPoint = parseHex(left.address);
      const rightPoint = parseHex(right.address);
      return leftPoint < rightPoint ? -1 : leftPoint > rightPoint ? 1 : 0;
    });
    return ok({ comments, limitations: [] });
  }

  #lineValue(
    operation: AnalysisOperation,
    parameter: string,
    value: unknown,
  ): Result<string, AnalysisError> {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      /[\r\n\u0000"'`#;|&$!<>@]/u.test(value)
    )
      return err(
        new AnalysisInputError(operation, {
          userMessage: `${parameter} must be a non-empty single-line string without command syntax.`,
        }),
      );
    return ok(value);
  }

  #commentText(
    operation: AnalysisOperation,
    parameter: string,
    value: unknown,
  ): Result<string, AnalysisError> {
    if (typeof value !== "string" || /[\r\n\u0000]/u.test(value))
      return err(
        new AnalysisInputError(operation, {
          userMessage: `${parameter} must be a single-line string; empty text clears the comment.`,
        }),
      );
    return ok(value);
  }

  #parserLengthConstraint(
    operation: AnalysisOperation,
    field: string,
    text: string,
    requested: unknown,
    control: {
      readonly parameter: string;
      readonly unit: string;
      readonly minimum: number;
      readonly defaultValue: number;
      readonly maximum: number;
    },
  ): Result<null, AnalysisError> {
    const effective =
      typeof requested === "number" ? requested : control.defaultValue;
    const required = text.length;
    if (required <= effective) return ok(null);
    return err(
      parseLimitConstraint(
        operation,
        "cpu",
        decodeLimit(
          "c-declarations",
          `${field} has ${String(required)} ${control.unit}, above the ${control.parameter} bound of ${String(effective)}. rizin's type parser cannot be cancelled, so REA bounds the text it parses. Nothing in this call was applied`,
          { name: control.parameter, maximum: effective, required },
        ),
        {
          retryable: false,
          requestSent: false,
          limit: {
            control_kind: "parameter",
            parameter: control.parameter,
            effective_value: effective,
            unit: "count",
            minimum: control.minimum,
            maximum: control.maximum,
            default_value: control.defaultValue,
            applies_at: "next_call",
            required_value: required,
          },
        },
      ),
    );
  }

  #parserDepthConstraint(
    operation: AnalysisOperation,
    field: string,
    text: string,
    requested: unknown,
  ): Result<null, AnalysisError> {
    const effective =
      typeof requested === "number"
        ? requested
        : DEFAULT_GHIDRA_C_PARENTHESIS_DEPTH;
    let depth = 0;
    let required = 0;
    for (const character of text) {
      if (character === "(") {
        depth += 1;
        if (depth > required) required = depth;
      } else if (character === ")" && depth > 0) {
        depth -= 1;
      }
    }
    if (required <= effective) return ok(null);
    return err(
      parseLimitConstraint(
        operation,
        "cpu",
        decodeLimit(
          "c-declarations",
          `${field} nests parentheses ${String(required)} levels deep, above the parenthesis_max_depth bound of ${String(effective)}. rizin's type parser cannot be cancelled, so REA bounds the text it parses. Nothing in this call was applied`,
          {
            name: "parenthesis_max_depth",
            maximum: effective,
            required,
          },
        ),
        {
          retryable: false,
          requestSent: false,
          limit: {
            control_kind: "parameter",
            parameter: "parenthesis_max_depth",
            effective_value: effective,
            unit: "count",
            minimum: MINIMUM_GHIDRA_C_PARENTHESIS_DEPTH,
            maximum: MAXIMUM_GHIDRA_C_PARENTHESIS_DEPTH,
            default_value: DEFAULT_GHIDRA_C_PARENTHESIS_DEPTH,
            applies_at: "next_call",
            required_value: required,
          },
        },
      ),
    );
  }

  #flagName(
    operation: AnalysisOperation,
    parameter: string,
    value: unknown,
  ): Result<string, AnalysisError> {
    const checked = this.#lineValue(operation, parameter, value);
    if (!checked.ok) return checked;
    if (!/^[A-Za-z0-9_.:+\-]+$/u.test(checked.value))
      return err(
        new AnalysisInputError(operation, {
          userMessage: `${parameter} must be a single flag-name token.`,
        }),
      );
    if (/[-+]/u.test(checked.value))
      return err(
        new AnalysisInputError(operation, {
          userMessage: `${parameter} must not contain "-" or "+": rizin stores flag names with those characters normalized to "_", so the requested name would not match the stored label.`,
        }),
      );
    if (/^base64:/iu.test(checked.value))
      return err(
        new AnalysisInputError(operation, {
          userMessage: `${parameter} must not use the reserved base64: encoded-name prefix.`,
        }),
      );
    return checked;
  }

  async #setAddressName(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = await this.#addressSelector(operation, parameters, options);
    if (!address.ok) return address;
    const name = this.#flagName(operation, "name", parameters["name"]);
    if (!name.ok) return name;
    const bound = await this.#session(operation, options.signal);
    if (!bound.ok) return bound;
    const entry = await this.#executeBound(
      operation,
      bound.value,
      `afij @ ${address.value}`,
      options,
    );
    if (!entry.ok) return entry;
    const checkedLookup = this.#requireCommandSuccess(
      operation,
      entry.value,
      "The function lookup",
    );
    if (!checkedLookup.ok) return checkedLookup;
    const entryVerdict = this.#project(operation, () => {
      const entries = jsonArray(entry.value.output);
      const found = this.#exactFunctionRow(entries, parseHex(address.value));
      return found === undefined ? ("miss" as const) : ("entry" as const);
    });
    if (!entryVerdict.ok) return entryVerdict;
    const atFunctionEntry = entryVerdict.value === "entry";
    const applied = await this.#executeBound(
      operation,
      bound.value,
      atFunctionEntry
        ? `afn ${name.value} @ ${address.value}`
        : `f+ ${name.value} @ ${address.value}`,
      options,
    );
    if (!applied.ok) return applied;
    const checked = this.#requireCommandSuccess(
      operation,
      applied.value,
      atFunctionEntry ? "The function rename" : "The flag write",
    );
    if (!checked.ok) return checked;
    if (!atFunctionEntry)
      this.#dataLabels.set(hex(parseHex(address.value)), name.value);
    this.#sessionEdits.add("annotation");
    const limitations = [
      "The rename or flag changes rizin session metadata only; original executable bytes are unchanged and the name is lost when the session closes.",
    ];
    if (!atFunctionEntry)
      limitations.push(
        "A flag at an address that a later analysis pass turns into a function keeps the flag, but `address_name` there reports the function name instead: rizin adopts only `sym.`-prefixed flags when it creates a function and generates a name for any other flag.",
      );
    return ok(
      createAnalysisExecution(true, this.#providerIdentity, {
        subject: this.#subject(),
        limitations,
      }),
    );
  }

  async #setAddressesNames(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const names = parameters["names"];
    if (!isRecord(names) || Object.keys(names).length === 0)
      return err(
        new AnalysisInputError(operation, {
          userMessage: "names must be a non-empty object of name to address.",
        }),
      );
    const validated: Array<{
      readonly name: string;
      readonly checkedName: string;
      readonly address: string;
    }> = [];
    for (const [name, address] of Object.entries(names)) {
      if (typeof address !== "string" || !HEX_ADDRESS.test(address))
        return err(
          new AnalysisInputError(operation, {
            userMessage: `names.${name} must be a hexadecimal address of the form 0x…`,
          }),
        );
      const checked = this.#flagName(operation, `names.${name}`, name);
      if (!checked.ok) return checked;
      validated.push({ name, checkedName: checked.value, address });
    }
    const session = await this.#session(operation, options.signal);
    if (!session.ok) return session;
    const bound = session.value;
    const applied: Array<readonly [string, true]> = [];
    let flagWrites = 0;
    for (const { name, checkedName, address } of validated) {
      const entry = await this.#executeBound(
        operation,
        bound,
        `afij @ ${address}`,
        options,
      );
      let atFunctionEntry = false;
      let failure: AnalysisError | undefined;
      if (!entry.ok) failure = entry.error;
      else {
        const checkedLookup = this.#requireCommandSuccess(
          operation,
          entry.value,
          "The function lookup",
        );
        if (!checkedLookup.ok) failure = checkedLookup.error;
        else {
          const projected = this.#project(operation, () => {
            const entries = jsonArray(entry.value.output);
            const found = this.#exactFunctionRow(entries, parseHex(address));
            return found === undefined ? ("miss" as const) : ("entry" as const);
          });
          if (!projected.ok) failure = projected.error;
          else atFunctionEntry = projected.value === "entry";
        }
      }
      const write = atFunctionEntry
        ? `afn ${checkedName} @ ${address}`
        : `f+ ${checkedName} @ ${address}`;
      const label = atFunctionEntry ? "The function rename" : "The flag write";
      if (failure === undefined) {
        const written = await bound.manager.execute(
          bound.id,
          write,
          options.signal,
        );
        if (!written.ok) failure = written.error;
        else {
          const result = written.value.result;
          failure = result.output_invalid_utf8
            ? new AnalysisOutputError(
                operation,
                `${label} for ${name} returned output that is not valid UTF-8.`,
              )
            : result.completion_status !== "complete"
              ? new AnalysisOutputError(
                  operation,
                  `${label} for ${name} did not complete; the session may have been retired.`,
                )
              : this.#rejectedWrite(operation, result, `${label} for ${name}`);
        }
      }
      if (failure === undefined) {
        applied.push([name, true]);
        if (!atFunctionEntry) flagWrites += 1;
        this.#sessionEdits.add("annotation");
        if (!atFunctionEntry)
          this.#dataLabels.set(hex(parseHex(address)), checkedName);
        continue;
      }
      const released = await this.#releaseCachedSession(bound);
      if (!released.ok) {
        return err(
          this.#withFlagProgress(released.error, applied, "unverified"),
        );
      }
      return err(
        this.#withFlagProgress(
          failure,
          applied,
          this.#sessionId === bound.id ? "session" : "retired",
        ),
      );
    }
    return ok(
      createAnalysisExecution(
        Object.fromEntries(applied),
        this.#providerIdentity,
        {
          subject: this.#subject(),
          limitations: [
            "Renames and flags change rizin session metadata only; original executable bytes are unchanged and names are lost when the session closes.",
            ...(flagWrites > 0
              ? [
                  "A flag at an address that a later analysis pass turns into a function keeps the flag, but `address_name` there reports the function name instead: rizin adopts only `sym.`-prefixed flags when it creates a function and generates a name for any other flag.",
                ]
              : []),
          ],
        },
      ),
    );
  }

  async #annotateFunction(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    const name =
      parameters["name"] === undefined
        ? undefined
        : this.#flagName(operation, "name", parameters["name"]);
    if (name !== undefined && !name.ok) return name;
    const comment =
      parameters["comment"] === undefined
        ? undefined
        : this.#commentText(operation, "comment", parameters["comment"]);
    if (comment !== undefined && !comment.ok) return comment;
    const inline =
      parameters["inline_comment"] === undefined
        ? undefined
        : this.#commentText(
            operation,
            "inline_comment",
            parameters["inline_comment"],
          );
    if (inline !== undefined && !inline.ok) return inline;
    if (comment !== undefined && inline !== undefined)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "rizin stores one comment record per address; supply comment or inline_comment, not both.",
        }),
      );
    const signature =
      parameters["signature"] === undefined
        ? undefined
        : this.#lineValue(operation, "signature", parameters["signature"]);
    if (signature !== undefined && !signature.ok) return signature;
    if (signature !== undefined) {
      const length = this.#parserLengthConstraint(
        operation,
        "signature",
        signature.value,
        parameters["signature_max_utf16"],
        {
          parameter: "signature_max_utf16",
          unit: "UTF-16 code units",
          minimum: MINIMUM_GHIDRA_C_TEXT_UTF16,
          defaultValue: DEFAULT_GHIDRA_SIGNATURE_MAX_UTF16,
          maximum: MAXIMUM_GHIDRA_SIGNATURE_MAX_UTF16,
        },
      );
      if (!length.ok) return length;
      const depth = this.#parserDepthConstraint(
        operation,
        "signature",
        signature.value,
        parameters["parenthesis_max_depth"],
      );
      if (!depth.ok) return depth;
    }
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const bound = await this.#session(operation, options.signal);
    if (!bound.ok) return bound;
    const info = await this.#runBound(
      operation,
      bound.value,
      `afij @ ${selector.value}`,
      options,
    );
    if (!info.ok) return info;
    const entry = this.#procedureEntry(operation, selector.value, info.value);
    if (!entry.ok) return entry;
    const resolvedTarget = this.#project(operation, () =>
      hex(entryAddress(entry.value)),
    );
    if (!resolvedTarget.ok) return resolvedTarget;
    const target = resolvedTarget.value;
    const priorName = field(entry.value, "name");
    const priorSignature = field(entry.value, "signature");
    const priorNameToken =
      typeof priorName === "string" && /^[A-Za-z0-9_.:+\-]+$/u.test(priorName)
        ? priorName
        : undefined;
    const priorSignatureWrite =
      typeof priorSignature === "string"
        ? prototypeWriteValue(priorSignature)
        : undefined;
    if (
      signature === undefined &&
      (typeof priorSignature !== "string" || priorSignature.length === 0)
    )
      return err(
        new AnalysisOutputError(
          operation,
          "rizin records no prototype for this function; pass signature so annotate_native_function can report one.",
        ),
      );
    const writes: Array<{
      readonly command: string;
      readonly what: string;
      readonly undo: () => string | undefined;
      readonly text?: string;
      readonly kind?: "comment" | "inline";
    }> = [
      ...(signature === undefined
        ? []
        : [
            {
              command: `afs ${signature.value} @ ${target}`,
              what: "The signature write",
              undo: () =>
                priorSignatureWrite !== undefined
                  ? `afs ${priorSignatureWrite} @ ${target}`
                  : undefined,
            },
          ]),
      ...(signature !== undefined &&
      name === undefined &&
      priorNameToken !== undefined
        ? [
            {
              command: `afn ${priorNameToken} @ ${target}`,
              what: "The post-signature rename",
              undo: () => undefined,
            },
          ]
        : []),
      ...(name === undefined
        ? []
        : [
            {
              command: `afn ${name.value} @ ${target}`,
              what: "The rename",
              undo: () =>
                priorNameToken !== undefined
                  ? `afn ${priorNameToken} @ ${target}`
                  : undefined,
            },
          ]),
      ...(comment === undefined
        ? []
        : [
            comment.value.length === 0
              ? {
                  command: `CC- @ ${target}`,
                  what: "The comment clear",
                  undo: () => commentRestoreCommand(target, priorComment),
                  text: comment.value,
                  kind: "comment" as const,
                }
              : {
                  command: commentWriteCommand(target, comment.value),
                  what: "The comment write",
                  undo: () => commentRestoreCommand(target, priorComment),
                  text: comment.value,
                  kind: "comment" as const,
                },
          ]),
      ...(inline === undefined
        ? []
        : [
            inline.value.length === 0
              ? {
                  command: `CC- @ ${target}`,
                  what: "The inline comment clear",
                  undo: () => commentRestoreCommand(target, priorComment),
                  text: inline.value,
                  kind: "inline" as const,
                }
              : {
                  command: commentWriteCommand(target, inline.value),
                  what: "The inline comment write",
                  undo: () => commentRestoreCommand(target, priorComment),
                  text: inline.value,
                  kind: "inline" as const,
                },
          ]),
    ];
    let priorComment: string | undefined;
    if (writes.some(({ kind }) => kind !== undefined)) {
      const prior = await this.#runBound(
        operation,
        bound.value,
        `CC. @ ${target}`,
        options,
      );
      if (!prior.ok) return prior;
      priorComment = prior.value.replace(/\r?\n$/u, "");
    }
    const priorCommentState = this.#sessionComments.get(target);
    const hadAnnotationEdits = this.#sessionEdits.has("annotation");
    const applied: Array<{
      readonly undo: string | undefined;
      readonly what: string;
    }> = [];
    const rollback = async (
      failure: AnalysisError,
    ): Promise<Result<never, AnalysisError>> => {
      const unrestorable: string[] = [];
      for (const { undo, what } of [...applied].reverse()) {
        if (undo === undefined) {
          unrestorable.push(what);
          continue;
        }
        const undone = await this.#executeBound(
          operation,
          bound.value,
          undo,
          options,
        );
        if (
          !undone.ok ||
          !this.#requireCommandSuccess(
            operation,
            undone.value,
            `The rollback of ${what}`,
          ).ok
        )
          unrestorable.push(what);
      }
      if (unrestorable.length === 0 && !hadAnnotationEdits)
        this.#sessionEdits.delete("annotation");
      if (unrestorable.length === 0) {
        if (priorCommentState === undefined)
          this.#sessionComments.delete(target);
        else this.#sessionComments.set(target, priorCommentState);
      }
      return err(
        unrestorable.length === 0
          ? failure
          : rizinRollbackFailure(
              operation,
              failure,
              `${failure.message} The edits were rolled back, except ${unrestorable.join(" and ")}, which rizin could not restore.`,
            ),
      );
    };
    let writtenComment:
      | { address: string; kind: "comment" | "inline"; text: string }
      | undefined;
    for (const { command, what, undo, text, kind } of writes) {
      const annotated = await this.#executeBound(
        operation,
        bound.value,
        command,
        options,
      );
      if (!annotated.ok) return rollback(annotated.error);
      const checkedAnnotation = this.#requireCommandSuccess(
        operation,
        annotated.value,
        what,
      );
      if (!checkedAnnotation.ok) return rollback(checkedAnnotation.error);
      this.#sessionEdits.add("annotation");
      if (kind !== undefined) this.#sessionComments.set(target, { kind });
      applied.push({ undo: undo(), what });
      if (kind === undefined) continue;
      const readBack = await this.#runBound(
        operation,
        bound.value,
        `CC. @ ${target}`,
        options,
      );
      if (!readBack.ok) return rollback(readBack.error);
      const stored = readBack.value.replace(/\r?\n$/u, "");
      if (stored !== text)
        return rollback(
          new AnalysisOutputError(
            operation,
            `${what} did not round-trip: rizin holds ${JSON.stringify(stored)} at ${target} instead.`,
          ),
        );
      if (text.length > 0)
        writtenComment = { address: target, kind, text: stored };
    }
    const refreshed = await this.#analyzeFunction(
      operation,
      { ...parameters, procedure: target },
      options,
      bound.value,
      writtenComment,
    );
    if (!refreshed.ok) return rollback(refreshed.error);
    const dossier = refreshed.value.result as unknown as {
      procedure: { name: string; signature: string | null };
      comments: ReadonlyArray<{
        address: string;
        kind: "comment" | "inline";
        text: string;
      }>;
    };
    const reportedSignature =
      signature !== undefined
        ? signature.value
        : dossier.procedure.signature !== null &&
            dossier.procedure.signature.length > 0
          ? dossier.procedure.signature
          : undefined;
    if (reportedSignature === undefined)
      return rollback(
        new AnalysisOutputError(
          operation,
          "rizin records no prototype for this function; pass signature so annotate_native_function can report one.",
        ),
      );
    const callconv = field(entry.value, "calltype");
    return this.#execution(
      ok({
        annotations: {
          address: target,
          name: dossier.procedure.name,
          comment:
            dossier.comments.find(
              ({ address, kind }) => address === target && kind === "comment",
            )?.text ?? null,
          inline_comment:
            dossier.comments.find(
              ({ address, kind }) => address === target && kind === "inline",
            )?.text ?? null,
          signature: reportedSignature,
          signature_source:
            signature !== undefined ? "user_defined" : "analysis",
          calling_convention:
            typeof callconv === "string" && callconv.length > 0
              ? callconv
              : "unknown",
        },
        dossier,
        effects: {
          scope: "session-analysis-database" as const,
          source_bytes_modified: false as const,
          persists_after_close: false as const,
        },
      }),
      [],
    );
  }

  async #searchBytes(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const pattern = parameters["pattern"];
    const mask = parameters["mask"];
    if (typeof pattern !== "string" || pattern.trim().length === 0)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "pattern must be hexadecimal byte pairs or ?? wildcards.",
        }),
      );
    if (mask !== undefined) {
      if (typeof mask !== "string" || /[^fF\s]/u.test(mask))
        return err(
          new AnalysisInputError(operation, {
            userMessage:
              "rizin search supports ?? wildcards but not byte masks; omit mask or use an all-ff mask.",
          }),
        );
    }
    const grammar = validateBytePatternValue(
      pattern,
      typeof mask === "string" ? mask : undefined,
    );
    if (!grammar.ok) return err(grammar.error);
    const start = parameters["start"];
    const end = parameters["end"];
    const startAddress =
      start === undefined
        ? undefined
        : await this.#addressSelector(operation, { address: start }, options);
    if (startAddress !== undefined && !startAddress.ok) return startAddress;
    const endAddress =
      end === undefined
        ? undefined
        : await this.#addressSelector(operation, { address: end }, options);
    if (endAddress !== undefined && !endAddress.ok) return endAddress;
    if (
      startAddress !== undefined &&
      endAddress !== undefined &&
      parseHex(startAddress.value) > parseHex(endAddress.value)
    )
      return err(
        new AnalysisInputError(operation, {
          userMessage: "start must not exceed end.",
        }),
      );
    const limit = parameters["limit"];
    let budget = MAX_BYTE_SEARCH_MATCHES;
    if (limit !== undefined) {
      if (
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_BYTE_SEARCH_MATCHES
      )
        return err(
          new AnalysisInputError(operation, {
            userMessage: `limit must be an integer between 1 and ${String(MAX_BYTE_SEARCH_MATCHES)}.`,
          }),
        );
      budget = limit;
    }
    const cursor = parameters["cursor"];
    let resumeAfter: bigint | undefined;
    if (cursor !== undefined) {
      const mismatch = (): AnalysisInputError =>
        searchCursorMismatch(operation, {
          boundTo: ["target", "pattern", "mask", "bounds"],
          remediation:
            "Search the original target with the same pattern, mask and bounds, or start a new search without the cursor.",
        });
      if (typeof cursor !== "string") return err(mismatch());
      const separator = cursor.indexOf(":");
      if (separator <= 0) return err(mismatch());
      const binding = this.#searchCursorBinding("search_bytes", [
        pattern,
        typeof mask === "string" ? mask : "",
        startAddress?.value ?? "",
        endAddress?.value ?? "",
      ]);
      if (cursor.slice(0, separator) !== binding) return err(mismatch());
      const address = cursor.slice(separator + 1);
      if (!HEX_ADDRESS.test(address)) return err(mismatch());
      resumeAfter = parseHex(address);
    }
    const needle = pattern.replace(/\s+/gu, "").replace(/\?\?/gu, "..");
    const patternLength = BigInt(needle.length / 2);
    const ranges = await this.#searchRanges(operation, options);
    if (!ranges.ok) return ranges;
    if (resumeAfter !== undefined) {
      const covering = ranges.value.some(
        (range) =>
          resumeAfter! >=
            range.start - (patternLength - 1n > 0 ? patternLength - 1n : 0n) &&
          resumeAfter! <= range.end,
      );
      if (!covering)
        return err(
          searchCursorMismatch(operation, {
            boundTo: ["target", "pattern", "mask", "bounds"],
            remediation:
              "Search the original target with the same pattern, mask and bounds, or start a new search without the cursor.",
          }),
        );
    }
    let scanRanges: readonly ScannedRange[] = ranges.value.map((range) => ({
      ...range,
      segment: range.name,
      mapped: true,
    }));
    const mapsOutput = await this.#run(
      operation,
      "omlj",
      options,
      "mapping inventory",
      false,
    );
    let split = false;
    if (mapsOutput.ok) {
      const maps = this.#project(operation, () =>
        ioMapRanges(jsonArray(mapsOutput.value)),
      );
      if (maps.ok && maps.value.length > 0) {
        scanRanges = splitRangesAcrossIoMaps(ranges.value, maps.value);
        split = true;
      }
    } else if (
      mapsOutput.error instanceof AnalysisCancelledError ||
      mapsOutput.error.cleanupIncomplete ||
      (mapsOutput.error instanceof AnalysisCapabilityUnavailableError &&
        mapsOutput.error.retry === "same_call")
    ) {
      return err(mapsOutput.error);
    }
    if (startAddress !== undefined || endAddress !== undefined) {
      const lower =
        startAddress !== undefined ? parseHex(startAddress.value) : undefined;
      const upper =
        endAddress !== undefined ? parseHex(endAddress.value) + 1n : undefined;
      scanRanges = scanRanges
        .map((range) => ({
          ...range,
          start:
            lower !== undefined && range.start < lower ? lower : range.start,
          end: upper !== undefined && range.end > upper ? upper : range.end,
        }))
        .filter((range) => range.start < range.end);
    }
    const found = new Map<bigint, string>();
    const mapped = scanRanges
      .filter((range) => range.mapped)
      .sort((left, right) =>
        left.start < right.start ? -1 : left.start > right.start ? 1 : 0,
      );
    let pieceCursor = 0;
    const pieceAt = (address: bigint): ScannedRange | undefined => {
      if (pieceCursor > 0) {
        const prior = mapped[pieceCursor - 1]!;
        if (address < prior.start) pieceCursor = 0;
      }
      while (pieceCursor < mapped.length) {
        const piece = mapped[pieceCursor]!;
        if (address < piece.start) return undefined;
        if (address < piece.end) return piece;
        pieceCursor += 1;
      }
      return undefined;
    };
    const collectionCap =
      budget < MAX_BYTE_SEARCH_MATCHES
        ? budget + 1
        : MAX_BYTE_SEARCH_MATCHES + 1;
    const examined: ScannedRange[] = [];
    let stray: { readonly first: bigint; count: number } | undefined;
    scan: for (const piece of mapped) {
      let from =
        resumeAfter !== undefined && resumeAfter > piece.start
          ? resumeAfter
          : piece.start;
      if (from >= piece.end) continue;
      const pieceStart = from;
      for (;;) {
        const hitsOutput = await this.#run(
          operation,
          `/xj ${needle} @e:search.in=io.maps,search.flags=false,search.overlap=true,search.from=${hex(from)},search.to=${hex(piece.end + patternLength - 1n)},search.maxhits=${String(collectionCap)}`,
          options,
          undefined,
          false,
        );
        if (!hitsOutput.ok) return hitsOutput;
        const addresses = this.#parse(operation, hitsOutput.value, (text) =>
          jsonArray(text).map((hit) => BigInt(entryAddress(hit))),
        );
        if (!addresses.ok) return addresses;
        let reachedCap = false;
        let lastExamined: bigint | undefined;
        for (const address of addresses.value) {
          if (address >= piece.end && address < piece.end + patternLength - 1n)
            continue;
          if (found.has(address)) continue;
          const hitPiece = pieceAt(address);
          if (hitPiece === undefined) {
            stray ??= { first: address, count: 0 };
            stray.count += 1;
            continue;
          }
          found.set(address, hitPiece.segment);
          lastExamined = address;
          if (found.size >= collectionCap) {
            reachedCap = true;
            break;
          }
        }
        if (reachedCap) {
          examined.push({
            ...piece,
            start: pieceStart,
            end: (lastExamined ?? from) + 1n,
          });
          break scan;
        }
        if (addresses.value.length < collectionCap) {
          examined.push({ ...piece, start: pieceStart, end: piece.end });
          break;
        }
        const last = addresses.value[addresses.value.length - 1]!;
        if (last < from) {
          examined.push({ ...piece, start: pieceStart, end: piece.end });
          break;
        }
        from = last + 1n;
        if (from >= piece.end) {
          examined.push({ ...piece, start: pieceStart, end: piece.end });
          break;
        }
      }
    }
    if (patternLength >= 2n) {
      for (let index = 0; index < mapped.length - 1; index += 1) {
        const left = mapped[index]!;
        let end = left.end;
        let carried = 0n;
        for (let next = index + 1; next < mapped.length; next += 1) {
          const follower = mapped[next]!;
          if (follower.start > end) break;
          if (follower.end > end) {
            carried += follower.end - end;
            end = follower.end;
          }
          if (carried >= patternLength - 1n) break;
        }
        if (end === left.end) continue;
        const bandStart =
          left.end - patternLength + 1n < left.start
            ? left.start
            : left.end - patternLength + 1n;
        const bandEnd =
          left.end + patternLength - 1n > end
            ? end
            : left.end + patternLength - 1n;
        const resumedBandStart =
          resumeAfter !== undefined && bandStart < resumeAfter
            ? resumeAfter
            : bandStart;
        if (bandEnd <= resumedBandStart) continue;
        if (
          !examined.some(
            (range) =>
              range.start <= resumedBandStart && resumedBandStart < range.end,
          )
        )
          continue;
        if (resumeAfter !== undefined && left.end - 1n < resumeAfter) continue;
        const bandOutput = await this.#run(
          operation,
          `pxj ${bandEnd - resumedBandStart} @ ${hex(resumedBandStart)}`,
          options,
          "boundary bytes",
          false,
        );
        if (!bandOutput.ok) return bandOutput;
        const bytes = this.#parse(operation, bandOutput.value, (text) =>
          jsonArray(text).map((byte) => Number(byte)),
        );
        if (!bytes.ok) return bytes;
        const data = bytes.value;
        for (
          let offset = 0;
          offset + needle.length / 2 <= data.length;
          offset += 1
        ) {
          const address = resumedBandStart + BigInt(offset);
          if (address >= left.end) break;
          if (resumeAfter !== undefined && address < resumeAfter) continue;
          if (!patternMatchesAt(data, offset, needle)) continue;
          if (found.has(address)) continue;
          found.set(address, left.segment);
        }
      }
    }
    if (stray !== undefined)
      return err(
        new AnalysisOutputError(
          operation,
          `byte search reported ${String(stray.count)} hit(s) outside the searched io maps, the first at ${hex(stray.first)}; the reported coverage would be incomplete.`,
          { diagnostics: { stray_hits: stray.count } },
        ),
      );
    const parsed = this.#project(operation, () => {
      const matches = [...found]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([address, segment]) => ({
          address: hex(address),
          segment,
          file_offset: null,
          procedure: null,
        }));
      const truncated = matches.length > budget;
      const page = truncated ? matches.slice(0, budget) : matches;
      const resumeCandidate =
        truncated && matches[budget] !== undefined
          ? parseHex(matches[budget]!.address)
          : undefined;
      const binding = this.#searchCursorBinding("search_bytes", [
        pattern,
        typeof mask === "string" ? mask : "",
        startAddress?.value ?? "",
        endAddress?.value ?? "",
      ]);
      const blocks = examined.map((range) => ({
        segment: range.segment,
        start: hex(range.start),
        end: hex(range.end - 1n),
        bytes: Number(range.end - range.start),
      }));
      const covered = blocks.reduce((sum, block) => sum + block.bytes, 0);
      return {
        matches: page,
        searched: {
          blocks,
          bytes: covered,
          skipped_uninitialized: [],
          skipped_not_loaded: [],
          skipped_overlays: [],
        },
        complete: !truncated,
        next_cursor:
          truncated && resumeCandidate !== undefined
            ? `${binding}:${hex(resumeCandidate)}`
            : null,
      };
    });
    return this.#execution(parsed, [
      "Search runs rizin's hex search over each reported mapped range and nothing beyond them.",
      ...(split
        ? []
        : [
            "The io-map inventory was unavailable, so a match that straddles adjacent io-map boundaries may be missed.",
          ]),
    ]);
  }

  async #inspectInstruction(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = await this.#addressSelector(operation, parameters, options);
    if (!address.ok) return address;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(
      operation,
      `aoj @ ${address.value}`,
      options,
      undefined,
      false,
    );
    if (!output.ok) return output;
    const incoming = await this.#run(
      operation,
      `axtj @ ${address.value}`,
      options,
      undefined,
      false,
    );
    if (!incoming.ok) return incoming;
    const outgoing = await this.#run(
      operation,
      `axfj @ ${address.value}`,
      options,
      undefined,
      false,
    );
    if (!outgoing.ok) return outgoing;
    const incomingRows = this.#parse(operation, incoming.value, (text) =>
      jsonArray(text).filter(isRecord),
    );
    if (!incomingRows.ok) return incomingRows;
    const outgoingRows = this.#parse(operation, outgoing.value, (text) =>
      jsonArray(text).filter(isRecord),
    );
    if (!outgoingRows.ok) return outgoingRows;
    const incomingReferences = incomingRows.value.flatMap((row) => {
      const from = rizinAddressOf(row, ["from"]);
      const to = rizinAddressOf(row, ["to"]);
      if (from === undefined || to === undefined) return [];
      return [rizinXrefReference(row, hex(from), hex(to))];
    });
    const outgoingReferences = outgoingRows.value.flatMap((row) => {
      const from = rizinAddressOf(row, ["from"]);
      const to = rizinAddressOf(row, ["to"]);
      if (from === undefined || to === undefined) return [];
      return [rizinXrefReference(row, hex(from), hex(to))];
    });
    const parsed = this.#parse(operation, output.value, (text) => {
      const entry = jsonArray(text)[0] as Record<string, unknown> | undefined;
      const base = {
        address: address.value,
        procedure: (() => {
          const functionAddress = rizinAddressOf(entry ?? {}, ["fcn_addr"]);
          return functionAddress === undefined ? null : hex(functionAddress);
        })(),
        architecture: this.#target.architecture ?? "unknown",
        mode: "default",
        references: outgoingReferences,
        incoming_references: incomingReferences,
        limitations: [
          "Operand tokens come from rizin's opex operand descriptors and the opcode text; effective memory base, index and displacement roles and memory addressing modes are unavailable. provider_type values are rizin operand kinds (1 register, 2 immediate, 3 memory, 0 unknown).",
          "Rizin xref entries report call/jump/data/string types; read/write, indirect, computed, conditional, terminal and primary flags are not reported.",
        ],
      };
      if (entry === undefined)
        return {
          ...base,
          operands: [],
          status: "not-in-listing" as const,
          bytes: null,
          length: null,
          mnemonic: null,
          raw_disassembly: null,
          flow: {
            kind: "unavailable" as const,
            conditional: false,
            computed: false,
            direct_destinations: [],
          },
        };
      const size = Number(field(entry, "size") ?? 0);
      return {
        ...base,
        operands: rizinInstructionOperands(entry),
        status: "decoded" as const,
        bytes:
          typeof field(entry, "bytes") === "string"
            ? (field(entry, "bytes") as string)
            : null,
        length: size > 0 ? size : null,
        mnemonic:
          typeof field(entry, "mnemonic") === "string"
            ? (field(entry, "mnemonic") as string)
            : null,
        raw_disassembly:
          typeof field(entry, "disasm") === "string"
            ? (field(entry, "disasm") as string)
            : null,
        flow: rizinInstructionFlow(entry),
      };
    });
    return this.#execution(parsed, [
      "Instruction facts come from rizin's ao at the exact address; flow is classified from the ao op type, and xrefs supply outgoing and incoming reference addresses.",
    ]);
  }

  async #resolveCallTargets(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = await this.#addressSelector(operation, parameters, options);
    if (!address.ok) return address;
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(
      operation,
      `aoj @ ${address.value}`,
      options,
      undefined,
      false,
    );
    if (!output.ok) return output;
    const entry = this.#parse(operation, output.value, (text) => {
      const row = jsonArray(text)[0];
      return isRecord(row) ? row : undefined;
    });
    if (!entry.ok) return entry;
    if (entry.value === undefined) {
      const parsed = this.#project(operation, () => ({
        call_site: address.value,
        procedure: null,
        status: "unavailable" as const,
        mechanism: "unavailable" as const,
        targets: [],
        limitations: [
          "rizin decoded no instruction at the call site; call-target resolution is unavailable.",
        ],
      }));
      return this.#execution(parsed, [
        "The call site has no decoded instruction, so no call target can be classified.",
      ]);
    }
    const instruction = entry.value;
    const typeValue = field(instruction, "type");
    const type = typeof typeValue === "string" ? typeValue : "unknown";
    const procedure = await this.#procedureIdentityAtAddress(
      operation,
      address.value,
      options,
    );
    if (!procedure.ok) return procedure;
    const call = ["call", "rcall", "icall", "ircall", "ucall"].includes(type);
    if (!call) {
      const parsed = this.#project(operation, () => ({
        call_site: address.value,
        procedure: procedure.value?.address ?? null,
        status: "not-call" as const,
        mechanism: "unavailable" as const,
        targets: [],
        limitations: [
          `rizin classifies this instruction as ${type}; it is not a call.`,
        ],
      }));
      return this.#execution(parsed, [
        "The instruction is not classified as a call by rizin.",
      ]);
    }
    const direct = type === "call";
    const mechanism = direct
      ? ("direct" as const)
      : type === "icall"
        ? ("indirect" as const)
        : ("computed" as const);
    const jump = rizinAddressOf(instruction, ["jump"]);
    const outgoing = await this.#run(
      operation,
      `axfj @ ${address.value}`,
      options,
      undefined,
      false,
    );
    if (!outgoing.ok) return outgoing;
    const xrefs = this.#parse(operation, outgoing.value, (text) =>
      jsonArray(text).filter(isRecord),
    );
    if (!xrefs.ok) return xrefs;
    const targetAddresses = new Set<string>();
    if (jump !== undefined && direct) targetAddresses.add(hex(jump));
    for (const reference of xrefs.value) {
      if (field(reference, "type") !== "CALL") continue;
      const target = rizinAddressOf(reference, ["addr", "to"]);
      if (target !== undefined) targetAddresses.add(hex(target));
    }
    const targets: Array<{
      address: string;
      procedure: string | null;
      status: "direct" | "resolved-indirect" | "candidate";
      basis: "provider-reference";
      references: ReturnType<typeof rizinXrefReference>[];
    }> = [];
    for (const target of [...targetAddresses].sort()) {
      const identity = await this.#procedureIdentityAtAddress(
        operation,
        target,
        options,
      );
      if (!identity.ok) return identity;
      const reference = rizinXrefReference(
        { type: "CALL" },
        address.value,
        target,
      );
      targets.push({
        address: target,
        procedure: identity.value?.address ?? null,
        status: direct
          ? "direct"
          : targets.length === 0 && targetAddresses.size === 1
            ? "resolved-indirect"
            : "candidate",
        basis: "provider-reference",
        references: [
          {
            ...reference,
            indirect: mechanism === "indirect",
            computed: mechanism === "computed",
          },
        ],
      });
    }
    const status = direct
      ? "direct"
      : targets.length === 0
        ? "unresolved"
        : targets.length === 1
          ? "resolved-indirect"
          : "ambiguous";
    const parsed = this.#project(operation, () => ({
      call_site: address.value,
      procedure: procedure.value?.address ?? null,
      status,
      mechanism,
      targets,
      limitations:
        targets.length === 0
          ? [
              `rizin reports a ${type} instruction without a resolved target address; computed call targets are not reconstructed.`,
            ]
          : [
              "Call targets come from rizin ao jump and CALL xrefs; computed targets that rizin does not resolve remain unknown.",
            ],
    }));
    return this.#execution(parsed, [
      "Call-target resolution uses rizin's ao classification and CALL xrefs at the exact call site.",
    ]);
  }

  async #procedureReferences(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
    if (parameters["size"] !== undefined)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "size is not supported by the rizin provider; omit size or use the Ghidra provider for range-scoped references.",
        }),
      );
    const direction = parameters["direction"] ?? "outgoing";
    if (direction !== "incoming" && direction !== "outgoing")
      return err(
        new AnalysisInputError(operation, {
          userMessage: "direction must be incoming or outgoing.",
        }),
      );
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const info = await this.#run(
      operation,
      `afij @ ${selector.value}`,
      options,
    );
    if (!info.ok) return info;
    const entry = this.#procedureEntry(operation, selector.value, info.value);
    if (!entry.ok) return entry;
    const identity = await this.#procedureIdentityWithBlocks(
      operation,
      hex(entryAddress(entry.value)),
      entry.value,
      options,
    );
    if (identity instanceof AnalysisError) return err(identity);
    const data = await this.#procedureReferenceData(
      operation,
      selector.value,
      identity,
      direction,
      options,
    );
    if (!data.ok) return data;
    const parsed = this.#project(operation, () => ({
      procedure: identity,
      direction,
      reference_kinds_available: true,
      unresolved_calls: data.value.unresolved_calls,
      references: data.value.references,
    }));
    return this.#execution(parsed, [
      "Reference edges come from rizin axtj (incoming) or afxj (outgoing); CALL edges resolve source and target procedure identities, and unresolved call instructions are listed separately.",
    ]);
  }

  async #searchInstructions(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const mode = parameters["mode"] ?? "literal";
    if (mode !== "literal" && mode !== "regex")
      return err(
        new AnalysisInputError(operation, {
          userMessage: "mode must be literal or regex.",
        }),
      );
    const caseSensitive = parameters["case_sensitive"] ?? false;
    if (typeof caseSensitive !== "boolean")
      return err(
        new AnalysisInputError(operation, {
          userMessage: "case_sensitive must be a boolean.",
        }),
      );
    const mnemonic = parameters["mnemonic"];
    const operand = parameters["operand"];
    const scalar = parameters["scalar"];
    const procedure = parameters["procedure"];
    if (mnemonic === undefined && operand === undefined && scalar === undefined)
      return err(
        new AnalysisInputError(operation, {
          userMessage: "Supply at least one of mnemonic, operand, or scalar.",
        }),
      );
    if (
      mnemonic !== undefined &&
      (typeof mnemonic !== "string" ||
        mnemonic.length === 0 ||
        (mode === "literal" && !/^[A-Za-z][A-Za-z0-9.]*$/u.test(mnemonic)))
    )
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "mnemonic must be one instruction mnemonic token (letters, digits, dots), or a regular expression in regex mode.",
        }),
      );
    if (
      operand !== undefined &&
      (typeof operand !== "string" || operand.length === 0)
    )
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "operand must be a non-empty operand text or regular expression.",
        }),
      );
    if (scalar !== undefined)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "rizin instruction search does not support scalar matching; search the encoding with search_bytes or filter the returned instructions yourself.",
        }),
      );
    if (
      procedure !== undefined &&
      (parameters["start"] !== undefined || parameters["end"] !== undefined)
    )
      return err(
        new AnalysisInputError(operation, {
          userMessage: "procedure excludes start and end.",
        }),
      );
    if (mode === "regex") {
      for (const pattern of [mnemonic, operand]) {
        if (typeof pattern !== "string") continue;
        try {
          new RegExp(pattern, caseSensitive ? "u" : "iu");
        } catch (cause: unknown) {
          return err(
            new AnalysisInputError(operation, {
              userMessage: `mnemonic and operand must be regular expressions the provider can compile: ${errorMessage(cause)}.`,
            }),
          );
        }
      }
    }
    const mnemonicText = typeof mnemonic === "string" ? mnemonic : undefined;
    const operandText = typeof operand === "string" ? operand : undefined;
    const foldedMnemonic = mnemonicText?.toLowerCase() ?? "";
    const foldedOperand = operandText?.toLowerCase() ?? "";
    const literalMatchesMnemonic = (providerMnemonic: string): boolean =>
      caseSensitive
        ? providerMnemonic === mnemonicText
        : providerMnemonic.toLowerCase() === foldedMnemonic;
    const operandRequest: SearchRequest | undefined =
      operandText === undefined
        ? undefined
        : mode === "regex"
          ? { mode: "regex", pattern: operandText, caseSensitive }
          : {
              mode: "literal",
              match: (text) =>
                caseSensitive
                  ? text.includes(operandText)
                  : text.toLowerCase().includes(foldedOperand),
            };
    const limit = parameters["limit"];
    const startParameter = parameters["start"];
    const endParameter = parameters["end"];
    const cursor = parameters["cursor"];
    let resumeAfter: bigint | undefined;
    if (cursor !== undefined) {
      const mismatch = (): AnalysisInputError =>
        searchCursorMismatch(operation, {
          boundTo: ["target", "query", "scope"],
          remediation:
            "Repeat the original search on the original target with the same mnemonic, mode, case sensitivity, procedure or start/end bounds and limit, or start a new search without the cursor.",
        });
      if (typeof cursor !== "string") return err(mismatch());
      const separator = cursor.indexOf(":");
      if (separator <= 0) return err(mismatch());
      const binding = this.#searchCursorBinding("search_instructions", [
        mnemonicText === undefined ? "" : mnemonicText,
        operandText === undefined ? "" : operandText,
        mode,
        caseSensitive ? "1" : "0",
        parameters["procedure"] === undefined
          ? ""
          : String(parameters["procedure"]),
        startParameter === undefined ? "" : String(startParameter),
        endParameter === undefined ? "" : String(endParameter),
        limit === undefined ? "" : String(limit),
      ]);
      if (cursor.slice(0, separator) !== binding) return err(mismatch());
      const address = cursor.slice(separator + 1);
      if (!HEX_ADDRESS.test(address)) return err(mismatch());
      resumeAfter = parseHex(address);
    }
    let budget = MAX_INSTRUCTION_SEARCH_MATCHES;
    const budgetOverride =
      currentAnalysisOperationSnapshot()?.overrides?.[
        INSTRUCTION_SEARCH_BUDGET_SETTING
      ];
    const instructionBudget =
      typeof budgetOverride === "number" &&
      Number.isSafeInteger(budgetOverride) &&
      budgetOverride > 0
        ? budgetOverride
        : DEFAULT_GHIDRA_INSTRUCTION_SEARCH_MAX_INSTRUCTIONS;
    if (limit !== undefined) {
      if (
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_INSTRUCTION_SEARCH_MATCHES
      )
        return err(
          new AnalysisInputError(operation, {
            userMessage: `limit must be an integer from 1 to ${MAX_INSTRUCTION_SEARCH_MATCHES}.`,
          }),
        );
      budget = limit;
    }
    let windowStart: bigint | undefined;
    let windowEnd: bigint | undefined;
    if (startParameter !== undefined || endParameter !== undefined) {
      if (startParameter === undefined || endParameter === undefined)
        return err(
          new AnalysisInputError(operation, {
            userMessage: "start and end must be supplied together.",
          }),
        );
      const parseBound = (value: unknown): bigint | undefined => {
        if (typeof value !== "string" || !HEX_ADDRESS.test(value))
          return undefined;
        const parsed = parseHex(value);
        return parsed < 0n ? undefined : parsed;
      };
      windowStart = parseBound(startParameter);
      windowEnd = parseBound(endParameter);
      if (
        windowStart === undefined ||
        windowEnd === undefined ||
        windowStart > windowEnd
      )
        return err(
          new AnalysisInputError(operation, {
            userMessage:
              "start and end must be hexadecimal addresses of the form 0x… with start not after end.",
          }),
        );
    }
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const ranges = await this.#searchRanges(operation, options);
    if (!ranges.ok) return ranges;
    const analyzed = await this.#ensureAnalyzed(operation, options);
    if (!analyzed.ok) return analyzed;
    let procedureScope: { name: string; ranges: NativeRange[] } | undefined;
    if (procedure !== undefined) {
      const selector = this.#procedureSelector(operation, parameters);
      if (!selector.ok) return selector;
      const info = await this.#run(
        operation,
        `afij @ ${selector.value}`,
        options,
      );
      if (!info.ok) return info;
      const entry = this.#procedureEntry(operation, selector.value, info.value);
      if (!entry.ok) return entry;
      const identity = await this.#procedureIdentityWithBlocks(
        operation,
        hex(entryAddress(entry.value)),
        entry.value,
        options,
      );
      if (identity instanceof AnalysisError) return err(identity);
      if (!identity.body.available)
        return err(
          new AnalysisInputError(operation, {
            userMessage: `rizin reported no complete body for procedure ${selector.value}: ${identity.body.reason}`,
          }),
        );
      procedureScope = {
        name: identity.name,
        ranges: identity.body.ranges.map((range) => ({
          name: identity.name,
          start: parseHex(range.start),
          end: parseHex(range.end) + 1n,
        })),
      };
    }
    const clipped: NativeRange[] = [];
    let coveredEnd: bigint | undefined;
    for (const range of [...ranges.value].sort((left, right) =>
      left.start < right.start ? -1 : 1,
    )) {
      const start =
        coveredEnd !== undefined && coveredEnd > range.start
          ? coveredEnd
          : range.start;
      if (start >= range.end) continue;
      clipped.push({ name: range.name, start, end: range.end });
      coveredEnd =
        coveredEnd === undefined || range.end > coveredEnd
          ? range.end
          : coveredEnd;
    }
    const scanWindow =
      windowStart !== undefined && windowEnd !== undefined
        ? { start: windowStart, end: windowEnd + 1n, last: windowEnd }
        : undefined;
    const intersectRanges = (
      left: readonly NativeRange[],
      right: readonly NativeRange[],
    ): NativeRange[] => {
      const intersections: NativeRange[] = [];
      for (const outer of left)
        for (const inner of right) {
          const start = outer.start > inner.start ? outer.start : inner.start;
          const end = outer.end < inner.end ? outer.end : inner.end;
          if (start < end) intersections.push({ name: outer.name, start, end });
        }
      return intersections;
    };
    const scoped: NativeRange[] =
      procedureScope !== undefined
        ? intersectRanges(clipped, procedureScope.ranges)
        : scanWindow === undefined
          ? clipped
          : clipped
              .map((range) => ({
                name: range.name,
                start:
                  range.start > scanWindow.start
                    ? range.start
                    : scanWindow.start,
                end: range.end < scanWindow.end ? range.end : scanWindow.end,
              }))
              .filter((range) => range.start < range.end);
    let scanRanges: readonly ScannedRange[] = scoped.map((range) => ({
      ...range,
      segment: range.name,
      mapped: true,
    }));
    const mapsOutput = await this.#run(
      operation,
      "omlj",
      options,
      "mapping inventory",
    );
    if (mapsOutput.ok) {
      const maps = this.#project(operation, () =>
        ioMapRanges(jsonArray(mapsOutput.value)),
      );
      if (maps.ok && maps.value.length > 0) {
        scanRanges = splitRangesAcrossIoMaps(scoped, maps.value);
      }
    } else if (
      mapsOutput.error instanceof AnalysisCancelledError ||
      mapsOutput.error.cleanupIncomplete ||
      (mapsOutput.error instanceof AnalysisCapabilityUnavailableError &&
        mapsOutput.error.retry === "same_call")
    ) {
      return err(mapsOutput.error);
    }
    let inventoryIncomplete: string | undefined;
    const procedureRows: Array<{
      readonly name: string;
      readonly address: string;
      readonly start: bigint;
      readonly end: bigint;
      readonly lowerBound: bigint;
    }> = [];
    const proceduresOutput = await this.#run(operation, "aflj", options);
    if (proceduresOutput.ok) {
      const parsed = this.#parse(operation, proceduresOutput.value, (text) =>
        jsonArray(text).flatMap((row) => {
          if (!isRecord(row)) return [];
          try {
            const start = BigInt(
              nativeInteger(
                field(row, "offset") ?? field(row, "addr"),
                "procedure address",
              ),
            );
            const size = Number(
              nativeInteger(field(row, "size") ?? 0, "procedure size"),
            );
            if (size <= 0) return [];
            const minBoundField = field(row, "minbound");
            const maxBoundField = field(row, "maxbound");
            const minBound =
              typeof minBoundField === "number" &&
              Number.isFinite(minBoundField)
                ? BigInt(Math.trunc(minBoundField))
                : start;
            const maxBound =
              typeof maxBoundField === "number" &&
              Number.isFinite(maxBoundField)
                ? BigInt(Math.trunc(maxBoundField))
                : typeof maxBoundField === "bigint"
                  ? maxBoundField
                  : undefined;
            const lowerBound = minBound < start ? minBound : start;
            const end =
              maxBound !== undefined && maxBound > lowerBound
                ? maxBound
                : lowerBound + BigInt(size);
            return [
              {
                name:
                  typeof field(row, "name") === "string"
                    ? String(field(row, "name"))
                    : "",
                address: hex(start),
                start,
                end,
                lowerBound,
              },
            ];
          } catch {
            return [];
          }
        }),
      );
      if (!parsed.ok) return parsed;
      procedureRows.push(...parsed.value);
    } else if (
      proceduresOutput.error instanceof AnalysisCancelledError ||
      proceduresOutput.error.cleanupIncomplete
    ) {
      return proceduresOutput;
    } else {
      inventoryIncomplete =
        "rizin's function inventory (aflj) failed, so this search inspected no analyzed functions and complete: false reports the missing coverage.";
    }
    const inScope = (address: bigint): boolean =>
      scanRanges.some(
        (range) =>
          range.mapped && range.start <= address && address < range.end,
      );
    const functions: typeof procedureRows = [];
    const seenFunctions = new Set<bigint>();
    let failedFunctionStart: bigint | undefined;
    const sortedProcedures = [...procedureRows].sort((left, right) =>
      left.start < right.start ? -1 : left.start > right.start ? 1 : 0,
    );
    for (const row of sortedProcedures) {
      if (seenFunctions.has(row.start)) continue;
      if (
        !scanRanges.some(
          (range) => row.lowerBound < range.end && row.end > range.start,
        )
      )
        continue;
      seenFunctions.add(row.start);
      functions.push(row);
    }
    type ScannedInstruction = {
      readonly address: bigint;
      readonly hit: Record<string, unknown> | undefined;
      readonly matchedOperand: number | null;
      readonly procedure: {
        readonly address: string;
        readonly name: string;
      } | null;
    };
    const instructionOrder = (
      left: { readonly address: bigint },
      right: { readonly address: bigint },
    ): number =>
      left.address < right.address ? -1 : left.address > right.address ? 1 : 0;
    const reverseInstructionOrder = (
      left: { readonly address: bigint },
      right: { readonly address: bigint },
    ): number => -instructionOrder(left, right);
    const windowLimit =
      instructionBudget === Number.MAX_SAFE_INTEGER
        ? instructionBudget
        : instructionBudget + 1;
    const instructionWindow: ScannedInstruction[] = [];
    const windowByAddress = new Map<bigint, ScannedInstruction>();
    const retainInstruction = (entry: ScannedInstruction): void => {
      if (windowByAddress.has(entry.address)) return;
      if (instructionWindow.length < windowLimit) {
        pushMinHeap(instructionWindow, entry, reverseInstructionOrder);
        windowByAddress.set(entry.address, entry);
        return;
      }
      const largest = instructionWindow[0]!;
      if (instructionOrder(entry, largest) >= 0) return;
      popMinHeap(instructionWindow, reverseInstructionOrder);
      windowByAddress.delete(largest.address);
      pushMinHeap(instructionWindow, entry, reverseInstructionOrder);
      windowByAddress.set(entry.address, entry);
    };
    const orderedFunctions = [...functions].sort((left, right) =>
      left.lowerBound < right.lowerBound
        ? -1
        : left.lowerBound > right.lowerBound
          ? 1
          : 0,
    );
    let nextFunctionIndex = 0;
    let scanFailure: AnalysisError | undefined;
    const fillInstructions = async (): Promise<boolean> => {
      while (nextFunctionIndex < orderedFunctions.length) {
        if (
          instructionWindow.length >= windowLimit &&
          orderedFunctions[nextFunctionIndex]!.lowerBound >
            instructionWindow[0]!.address
        )
          break;
        const procedure = orderedFunctions[nextFunctionIndex]!;
        nextFunctionIndex += 1;
        const failedStart = procedure.start;
        const opsOutput = await this.#run(
          operation,
          `pdfj @ ${procedure.address}`,
          options,
        );
        if (!opsOutput.ok) {
          if (
            opsOutput.error instanceof AnalysisCancelledError ||
            opsOutput.error.cleanupIncomplete
          ) {
            scanFailure = opsOutput.error;
            return false;
          }
          inventoryIncomplete =
            "At least one analyzed function's disassembly (pdfj) failed, so that function was not searched and complete: false reports the missing coverage.";
          if (
            failedFunctionStart === undefined ||
            failedStart < failedFunctionStart
          )
            failedFunctionStart = failedStart;
          continue;
        }
        const hits = this.#parse(operation, opsOutput.value, (text) =>
          pdfInstructions(text).flatMap((hit) => {
            if (!isRecord(hit)) return [];
            return [{ address: BigInt(entryAddress(hit)), hit }];
          }),
        );
        if (!hits.ok) {
          scanFailure = hits.error;
          return false;
        }
        const scopedHits = hits.value.filter(
          ({ address }) =>
            inScope(address) &&
            (resumeAfter === undefined || address >= resumeAfter),
        );
        if (scopedHits.length === 0) continue;
        const cutoff =
          instructionWindow.length >= windowLimit
            ? instructionWindow[0]!.address
            : undefined;
        const eligibleHits =
          cutoff === undefined
            ? scopedHits
            : scopedHits.filter(({ address }) => address < cutoff);
        if (eligibleHits.length === 0) continue;
        const mnemonicValues = eligibleHits.map(({ hit }) => mnemonicOf(hit));
        const mnemonicMatches =
          mnemonicText === undefined
            ? ok(new Set(mnemonicValues.map((_value, index) => index)))
            : mode === "regex"
              ? await this.#matchValues(
                  operation,
                  { mode: "regex", pattern: mnemonicText, caseSensitive },
                  mnemonicValues,
                  options,
                )
              : ok(
                  new Set(
                    mnemonicValues.flatMap((value, index) =>
                      literalMatchesMnemonic(value) ? [index] : [],
                    ),
                  ),
                );
        if (!mnemonicMatches.ok) {
          scanFailure = mnemonicMatches.error;
          return false;
        }
        const operandEntries: Array<{
          readonly hit: number;
          readonly operand: number;
          readonly text: string;
        }> = [];
        if (operandRequest !== undefined)
          eligibleHits.forEach(({ hit }, hitIndex) => {
            const opcode =
              typeof field(hit, "opcode") === "string"
                ? String(field(hit, "opcode"))
                : "";
            rizinOperandTexts(opcode, mnemonicOf(hit)).forEach(
              (text, operandIndex) => {
                operandEntries.push({
                  hit: hitIndex,
                  operand: operandIndex,
                  text,
                });
              },
            );
          });
        let operandMatches: ReadonlyMap<number, number> | undefined;
        if (operandRequest !== undefined) {
          const matched = await this.#matchValues(
            operation,
            operandRequest,
            operandEntries.map((entry) => entry.text),
            options,
          );
          if (!matched.ok) {
            scanFailure = matched.error;
            return false;
          }
          const indices = new Map<number, number>();
          for (const entryIndex of matched.value) {
            const entry = operandEntries[entryIndex]!;
            if (!indices.has(entry.hit)) indices.set(entry.hit, entry.operand);
          }
          operandMatches = indices;
        }
        for (let hitIndex = 0; hitIndex < eligibleHits.length; hitIndex += 1) {
          const { address, hit } = eligibleHits[hitIndex]!;
          const operandIndex = operandMatches?.get(hitIndex);
          const matched =
            mnemonicMatches.value.has(hitIndex) &&
            (operandMatches === undefined || operandIndex !== undefined);
          retainInstruction({
            address,
            hit: matched ? hit : undefined,
            matchedOperand: operandIndex ?? null,
            procedure: {
              address: procedure.address,
              name: procedure.name,
            },
          });
        }
      }
      return true;
    };
    if (!(await fillInstructions())) return err(scanFailure!);
    const orderedWindow = [...instructionWindow].sort(instructionOrder);
    const extra =
      orderedWindow.length > instructionBudget
        ? orderedWindow[instructionBudget]
        : undefined;
    const examinedWindow =
      extra === undefined
        ? orderedWindow
        : orderedWindow.slice(0, instructionBudget);
    const matchedWindow = examinedWindow.flatMap((entry) =>
      entry.hit === undefined
        ? []
        : [
            {
              address: entry.address,
              hit: entry.hit,
              matchedOperand: entry.matchedOperand,
              procedure: entry.procedure,
            },
          ],
    );
    const truncated = matchedWindow.length > budget;
    const resumeCandidate = truncated ? matchedWindow[budget] : undefined;
    const examined = truncated ? matchedWindow.slice(0, budget) : matchedWindow;
    const decodedRows =
      resumeCandidate === undefined
        ? examinedWindow
        : examinedWindow.filter(
            (entry) => entry.address <= resumeCandidate.address,
          );
    const incomplete =
      truncated ||
      inventoryIncomplete !== undefined ||
      decodedRows.length >= instructionBudget;
    let continuation: bigint | undefined;
    if (incomplete && failedFunctionStart !== undefined)
      continuation =
        resumeCandidate === undefined ||
        failedFunctionStart < resumeCandidate.address
          ? failedFunctionStart
          : resumeCandidate.address;
    else if (resumeCandidate !== undefined)
      continuation = resumeCandidate.address;
    else if (!incomplete) continuation = undefined;
    else {
      const lastDecoded = decodedRows[decodedRows.length - 1]?.address;
      continuation =
        extra?.address ??
        (lastDecoded === undefined ? scanRanges[0]?.start : lastDecoded + 1n);
    }
    if (incomplete && continuation === undefined)
      return err(
        new AnalysisOutputError(
          operation,
          inventoryIncomplete ??
            "rizin instruction search stopped without a continuation address.",
        ),
      );
    const matches: Array<Record<string, unknown>> = [];
    try {
      for (const { hit, matchedOperand, procedure } of examined) {
        const address = hex(entryAddress(hit));
        const size = Number(field(hit, "size") ?? 0);
        const decodedMnemonic = mnemonicOf(hit);
        const opcode =
          typeof field(hit, "opcode") === "string"
            ? String(field(hit, "opcode"))
            : String(field(hit, "disasm") ?? "");
        const operandParts = rizinOperandTexts(opcode, decodedMnemonic);
        const bytesOutput =
          size > 0
            ? await this.#run(
                operation,
                `p8 ${String(size)} @ ${address}`,
                options,
              )
            : undefined;
        if (bytesOutput !== undefined && !bytesOutput.ok) return bytesOutput;
        const bytes = bytesOutput?.value.trim() ?? "";
        if (!/^(?:[0-9a-f]{2})+$/u.test(bytes) || bytes.length !== size * 2)
          return err(
            new AnalysisOutputError(
              operation,
              `rizin returned ${String(bytes.length)} hex characters for a ${String(size)}-byte instruction at ${address}`,
            ),
          );
        matches.push({
          address,
          procedure: procedure === null ? null : procedure,
          mnemonic: decodedMnemonic,
          operands: operandParts,
          bytes,
          matched_operand: matchedOperand,
          matched_scalar: null,
        });
      }
    } catch (cause) {
      return err(new AnalysisOutputError(operation, errorMessage(cause)));
    }
    const first = decodedRows[0]?.address;
    const last = decodedRows[decodedRows.length - 1]?.address;
    return this.#execution(
      ok({
        matches,
        searched: {
          scope:
            procedureScope !== undefined
              ? ("procedure" as const)
              : scanWindow === undefined
                ? ("program" as const)
                : ("range" as const),
          ranges:
            procedureScope !== undefined
              ? scoped.map((range) => ({
                  start: hex(range.start),
                  end: hex(range.end - 1n),
                }))
              : scanWindow === undefined
                ? scanRanges
                    .filter((range) => range.mapped)
                    .map((range) => ({
                      start: hex(range.start),
                      end: hex(range.end - 1n),
                    }))
                : [
                    {
                      start: hex(scanWindow.start),
                      end: hex(scanWindow.last),
                    },
                  ],
          skipped: scanRanges
            .filter((range) => !range.mapped)
            .map((range) => ({
              segment: range.segment,
              reason: "not_loaded" as const,
            })),
          instructions: decodedRows.length,
          first: first === undefined ? null : hex(first),
          last: last === undefined ? null : hex(last),
        },
        budget: {
          setting: INSTRUCTION_SEARCH_BUDGET_SETTING,
          max_instructions: instructionBudget,
        },
        truncated,
        complete: !incomplete,
        next_cursor:
          incomplete && continuation !== undefined
            ? `${this.#searchCursorBinding("search_instructions", [
                mnemonicText === undefined ? "" : mnemonicText,
                operandText === undefined ? "" : operandText,
                mode,
                caseSensitive ? "1" : "0",
                parameters["procedure"] === undefined
                  ? ""
                  : String(parameters["procedure"]),
                startParameter === undefined ? "" : String(startParameter),
                endParameter === undefined ? "" : String(endParameter),
                limit === undefined ? "" : String(limit),
              ])}:${hex(continuation)}`
            : null,
      }),
      [
        "rizin instruction search reads analyzed function instructions (pdfj) in each reported mapped range and reads each match's bytes with p8; instructions outside analyzed functions are not searched, operand text is matched against rizin's opcode operand strings, scalar criteria are not supported, and hits beyond the limit or ghidra.instruction_search_max_instructions budget are truncated.",
        ...(inventoryIncomplete === undefined ? [] : [inventoryIncomplete]),
      ],
    );
  }

  async #inspectDataType(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const type = parameters["type"];
    const address = parameters["address"];
    if ((type === undefined) === (address === undefined))
      return err(
        new AnalysisInputError(operation, {
          userMessage: "Supply exactly one of type or address.",
        }),
      );
    if (typeof type !== "string" || type.length === 0)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "address-linked type inspection is not supported in this batch; supply type.",
        }),
      );
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/u.test(type))
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "type must be a rizin type name (letters, digits, underscore, dot).",
        }),
      );
    const turn = await this.#waitForTypeLoadTurn(operation, options.signal);
    if (!turn.ok) return turn;
    try {
      const bound = await this.#session(operation, options.signal);
      if (!bound.ok) return bound;
      const declared = await this.#runBound(
        operation,
        bound.value,
        `tj ${type}`,
        options,
        `Reading the kind of type ${type}`,
      );
      if (!declared.ok) return declared;
      const info = this.#parse(operation, declared.value, (text) => {
        const value = parseRizinJson(text) as Record<string, unknown>;
        const rawKind = value.kind;
        if (
          rawKind !== "struct" &&
          rawKind !== "union" &&
          rawKind !== "enum" &&
          rawKind !== "typedef" &&
          rawKind !== "scalar" &&
          rawKind !== "atomic"
        )
          throw new TypeError("rizin returned an unknown type kind");
        const kind = rawKind === "atomic" ? "scalar" : rawKind;
        return {
          kind: kind as "struct" | "union" | "enum" | "typedef" | "scalar",
          sizeBytes: typeSizeBytes(value.size),
        };
      });
      if (!info.ok) return info;
      const kind = info.value.kind;
      const available = (
        reported:
          | "struct"
          | "union"
          | "enum"
          | "typedef"
          | "scalar"
          | "unsupported",
        facts: Readonly<Record<string, unknown>>,
      ) => ({
        status: "available" as const,
        reason: null,
        id: type,
        name: type,
        kind: reported,
        source: this.#callerDefinedTypes.has(type)
          ? ("caller-defined" as const)
          : ("analysis-database" as const),
        source_archive: null,
        address: null,
        size_bytes: null,
        alignment_bytes: null,
        packing_enabled: null,
        referenced_type: null,
        array_count: null,
        array_stride_bytes: null,
        fields: [],
        members: [],
        total_fields: 0,
        truncated: false,
        ...facts,
      });
      switch (kind) {
        case "struct":
        case "union": {
          const struct = await this.#executeBound(
            operation,
            bound.value,
            `${kind === "union" ? "tuj" : "tsj"} ${type}`,
            options,
          );
          if (!struct.ok) return struct;
          if (struct.value.completion_status !== "complete")
            return err(
              new AnalysisOutputError(
                operation,
                `Reading type ${type} did not complete: output or frame limit reached.`,
              ),
            );
          const layout = this.#parse(operation, struct.value.output, (text) => {
            const value = parseRizinJson(text) as Record<string, unknown>;
            const fieldEntries = Array.isArray(value.fields)
              ? (value.fields as unknown[])
              : [];
            const layoutAvailable =
              Array.isArray(value.fields) &&
              fieldEntries.every(
                (field) =>
                  isRecord(field) && typeof field["offset"] === "number",
              );
            const fields = layoutAvailable
              ? fieldEntries.map((field, index) => {
                  const entry = field as Record<string, unknown>;
                  return {
                    ordinal: index,
                    name:
                      typeof entry.name === "string" && entry.name.length > 0
                        ? entry.name
                        : null,
                    offset_bytes: Number(entry.offset),
                    size_bytes:
                      typeof entry.size === "number" ? entry.size : null,
                    type_id: String(entry.type ?? "unknown"),
                    bit_size: null,
                    bit_offset: null,
                    status: "observed" as const,
                    flexible_tail: "unknown" as const,
                  };
                })
              : [];
            return { fields, layoutAvailable };
          });
          if (!layout.ok) return layout;
          const sizeBytes = info.value.sizeBytes;
          return this.#execution(
            ok(
              available(kind, {
                size_bytes: sizeBytes,
                fields: layout.value.fields,
                total_fields: layout.value.fields.length,
                truncated: !layout.value.layoutAvailable,
                limitations: [
                  ...(layout.value.layoutAvailable
                    ? []
                    : [
                        `The installed rizin did not report this ${kind}'s fields; the layout is unavailable in this reply.`,
                      ]),
                  "rizin reports the fields and offsets of a struct or union; alignment, packing and bit-field metadata are not reported.",
                ],
              }),
            ),
            [
              "Type identity and kind come from rizin's type database; field layouts follow its C parser.",
            ],
          );
        }
        case "enum": {
          const enumExecuted = await this.#executeCommand(
            operation,
            `te ${type}`,
            options,
          );
          if (!enumExecuted.ok) return enumExecuted;
          if (enumExecuted.value.completion_status !== "complete")
            return err(
              new AnalysisOutputError(
                operation,
                `Reading type ${type} did not complete: output or frame limit reached.`,
              ),
            );
          const members = this.#parse(
            operation,
            enumExecuted.value.output,
            (text) => {
              const parsed = text
                .split("\n")
                .map((line) => line.trim())
                .filter((line) => /^[A-Za-z_]\w* = 0x[0-9a-f]+$/u.test(line))
                .map((line) => {
                  const [name, value] = line.split(" = ");
                  return {
                    name: name ?? "",
                    value: `0x${(value ?? "0").replace(/^0x/u, "")}`,
                  };
                });
              if (parsed.length === 0)
                throw new TypeError("rizin returned no enum members");
              return parsed;
            },
          );
          if (!members.ok) return members;
          return this.#execution(
            ok(
              available("enum", {
                members: members.value,
                limitations: [
                  "Enum members come from rizin's type database; the underlying width is not reported.",
                ],
              }),
            ),
            ["Type identity and kind come from rizin's type database."],
          );
        }
        case "typedef": {
          const typedefs = await this.#run(
            operation,
            "ttj",
            options,
            undefined,
            false,
          );
          if (!typedefs.ok) return typedefs;
          const referenced = this.#parse(operation, typedefs.value, (text) => {
            const value = parseRizinJson(text);
            if (!Array.isArray(value)) return null;
            const entry = value.find(
              (candidate) =>
                isRecord(candidate) && field(candidate, "name") === type,
            );
            return isRecord(entry) && typeof entry["type"] === "string"
              ? entry["type"]
              : null;
          });
          if (!referenced.ok) return referenced;
          return this.#execution(
            ok(
              available("typedef", {
                referenced_type: referenced.value,
                limitations: [
                  ...(referenced.value === null
                    ? [
                        "rizin names this a typedef but does not print the type it aliases.",
                      ]
                    : []),
                  "Typedef identity comes from rizin's type database; the underlying layout is not expanded.",
                ],
              }),
            ),
            ["Type identity and kind come from rizin's type database."],
          );
        }
        case "scalar": {
          return this.#execution(
            ok(
              available("scalar", {
                size_bytes: info.value.sizeBytes,
                limitations: [
                  "rizin names this a built-in type; its size comes from its type database and it has no members.",
                ],
              }),
            ),
            ["Type identity and kind come from rizin's type database."],
          );
        }
        default:
          return this.#execution(
            ok(
              available("unsupported", {
                limitations: [
                  `rizin holds ${type} as a ${kind}, whose layout is not reported.`,
                ],
              }),
            ),
            ["Type identity and kind come from rizin's type database."],
          );
      }
    } finally {
      turn.value();
    }
  }

  async #defineDataTypes(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const declarations = parameters["declarations"];
    if (typeof declarations !== "string" || declarations.trim().length === 0)
      return err(
        new AnalysisInputError(operation, {
          userMessage: "declarations must be non-empty C type definitions.",
        }),
      );
    const declaredLength = this.#parserLengthConstraint(
      operation,
      "declarations",
      declarations,
      parameters["declarations_max_utf16"],
      {
        parameter: "declarations_max_utf16",
        unit: "UTF-16 code units",
        minimum: MINIMUM_GHIDRA_C_TEXT_UTF16,
        defaultValue: DEFAULT_GHIDRA_TYPE_DECLARATIONS_MAX_UTF16,
        maximum: MAXIMUM_GHIDRA_TYPE_DECLARATIONS_MAX_UTF16,
      },
    );
    if (!declaredLength.ok) return declaredLength;
    const declaredDepth = this.#parserDepthConstraint(
      operation,
      "declarations",
      declarations,
      parameters["parenthesis_max_depth"],
    );
    if (!declaredDepth.ok) return declaredDepth;
    const withoutComments = declarations
      .replace(/\/\*[\s\S]*?\*\//gu, " ")
      .replace(/\/\/[^\n]*/gu, " ");
    if (this.#closing || this.#closed) return err(this.#clientRefusal());
    const declared = collectDeclaredTypes(withoutComments);
    if (declared.size === 0)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "declarations must define at least one struct, union, enum or typedef.",
        }),
      );
    const turn = await this.#waitForTypeLoadTurn(operation, options.signal);
    if (!turn.ok) return turn;
    try {
      return await this.#loadDataTypes(
        operation,
        declarations,
        [...declared].map(([name, kinds]) => ({ name, kinds: [...kinds] })),
        options,
      );
    } finally {
      turn.value();
    }
  }

  async #waitForTypeLoadTurn(
    operation: AnalysisOperation,
    signal?: AbortSignal,
  ): Promise<Result<() => void, AnalysisError>> {
    const previous = this.#typeLoadTail;
    let release!: () => void;
    this.#typeLoadTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (signal === undefined) {
      await previous;
      return ok(release);
    }
    if (signal.aborted) {
      void previous.then(release);
      return err(cancelledBy(operation, signal));
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
        void previous.then(release);
        resolve(err(cancelledBy(operation, signal)));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void previous.then(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(ok(release));
      });
    });
  }

  async #waitForOperationTurn(
    operation: AnalysisOperation,
    signal?: AbortSignal,
  ): Promise<Result<() => void, AnalysisError>> {
    const previous = this.#operationTail;
    let release!: () => void;
    this.#operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (signal === undefined) {
      await previous;
      return ok(release);
    }
    if (signal.aborted) {
      void previous.then(release);
      return err(cancelledBy(operation, signal));
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
        void previous.then(release);
        resolve(err(cancelledBy(operation, signal)));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void previous.then(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(ok(release));
      });
    });
  }

  async #loadDataTypes(
    operation: AnalysisOperation,
    declarations: string,
    names: ReadonlyArray<{
      readonly name: string;
      readonly kinds: readonly ("struct" | "union" | "enum" | "typedef")[];
    }>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const session = await this.#session(operation, options.signal);
    if (!session.ok) return session;
    const bound = session.value;
    const held: string[] = [];
    for (const { name } of names) {
      const probe = await this.#typeNameHeld(operation, bound, name, options);
      if (!probe.ok) return probe;
      if (probe.value) held.push(name);
    }
    if (held.length > 0)
      return err(
        new AnalysisInputError(operation, {
          userMessage: `The analysis database already holds ${held.join(", ")}; define_native_data_types refuses names the database already holds instead of replacing them. Pick distinct names, or close the session that holds them first.`,
        }),
      );
    const staging = await this.#typeHeaderDirectory(operation);
    if (!staging.ok) return staging;
    const directory = staging.value;
    let outcome: Result<AnalysisExecution, AnalysisError>;
    try {
      outcome = await this.#loadTypeHeader(
        operation,
        bound,
        join(directory, "types.h"),
        declarations,
        names,
        options,
      );
    } catch (cause) {
      outcome = err(
        new AnalysisOutputError(
          operation,
          `Loading the type header failed: ${errorMessage(cause)}`,
        ),
      );
    }
    try {
      await rm(directory, { recursive: true, force: true });
      this.#stagedTypeHeaderDirectories.delete(directory);
    } catch (cause) {
      this.#stagedTypeHeaderDirectories.add(directory);
      const cleanupFailure = new AnalysisOutputError(
        operation,
        `The temporary type header could not be removed: ${errorMessage(cause)} The staged directory is retained; removal is retried when the client closes.`,
        {
          cleanup: {
            reason:
              "The staged type header directory stays tracked for cleanup retries.",
            resources: [directory],
          },
        },
      );
      return outcome.ok
        ? err(cleanupFailure)
        : err(
            analysisErrorWithCleanupDependencies(
              outcome.error,
              cleanupFailure,
              operation,
            ),
          );
    }
    return outcome;
  }

  async #typeHeaderDirectory(
    operation: AnalysisOperation,
  ): Promise<Result<string, AnalysisError>> {
    const windows = HOST_PLATFORM.platform === "win32";
    const environment = this.#environment;
    const configured = windows
      ? [environment.TEMP, environment.TMP]
      : [environment.TMPDIR];
    const systemRoot = environment.SystemRoot ?? environment.SYSTEMROOT;
    const candidates = [
      ...configured,
      tmpdir(),
      windows ? join(systemRoot ?? "C:\\Windows", "Temp") : "/tmp",
    ].filter(
      (candidate): candidate is string =>
        candidate !== undefined && candidate.length > 0,
    );
    const failures: string[] = [];
    for (const candidate of candidates) {
      if (!RIZIN_CARRIED_PATH.test(candidate)) continue;
      try {
        return ok(await mkdtemp(join(candidate, "rea-r2-types-")));
      } catch (cause) {
        failures.push(`${candidate}: ${errorMessage(cause)}`);
      }
    }
    const reason =
      failures.join("; ") ||
      "each candidate path holds characters rizin cannot carry";
    return err(
      new AnalysisOutputError(
        operation,
        `Could not create a temporary type header directory: ${reason}`,
        {
          userMessage:
            "REA could not find a temporary directory that rizin can load a type header from.",
          remediationAction: `Point ${windows ? "TEMP" : "TMPDIR"} at an existing directory whose path contains only letters, digits, dots, dashes and underscores, then retry.`,
        },
      ),
    );
  }

  async #loadTypeHeader(
    operation: AnalysisOperation,
    session: BoundSession,
    header: string,
    declarations: string,
    names: ReadonlyArray<{
      readonly name: string;
      readonly kinds: readonly ("struct" | "union" | "enum" | "typedef")[];
    }>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    await writeFile(header, declarations, { mode: 0o600 });
    const hadTypeEdits = this.#sessionEdits.has("type");
    const rollbackTypes = async (
      failure: AnalysisError,
    ): Promise<Result<never, AnalysisError>> => {
      const unrestorable: string[] = [];
      for (const { name } of names) {
        const held = await this.#typeNameHeld(
          operation,
          session,
          name,
          options,
        );
        if (!held.ok) {
          unrestorable.push(name);
          continue;
        }
        if (!held.value) {
          this.#callerDefinedTypes.delete(name);
          continue;
        }
        const removed = await this.#executeBound(
          operation,
          session,
          `t- ${name}`,
          options,
        );
        if (
          !removed.ok ||
          !this.#requireCommandSuccess(
            operation,
            removed.value,
            `Removing type ${name} during rollback`,
          ).ok
        ) {
          unrestorable.push(name);
          continue;
        }
        const after = await this.#typeNameHeld(
          operation,
          session,
          name,
          options,
        );
        if (after.ok && !after.value) this.#callerDefinedTypes.delete(name);
        else unrestorable.push(name);
      }
      if (unrestorable.length === 0 && !hadTypeEdits)
        this.#sessionEdits.delete("type");
      else if (unrestorable.length > 0) this.#sessionEdits.add("type");
      return err(
        unrestorable.length === 0
          ? failure
          : rizinRollbackFailure(
              operation,
              failure,
              `${failure.message} The loaded types were rolled back, except ${unrestorable.join(", ")}, which rizin could not remove.`,
            ),
      );
    };
    const loaded = await this.#executeBound(
      operation,
      session,
      `to ${header}`,
      options,
    );
    if (!loaded.ok) return rollbackTypes(loaded.error);
    const checkedLoad = this.#requireCommandSuccess(
      operation,
      loaded.value,
      "Loading the type header",
    );
    if (!checkedLoad.ok) return rollbackTypes(checkedLoad.error);
    this.#sessionEdits.add("type");
    const types: Array<{
      id: string;
      name: string;
      kind: "struct" | "union" | "enum" | "typedef";
      size_bytes: number | null;
      status: "defined" | "unchanged";
    }> = [];
    for (const { name, kinds } of names) {
      const current = await this.#typeLoaded(
        operation,
        session,
        name,
        kinds,
        options,
      );
      if (!current.ok) return rollbackTypes(current.error);
      if (current.value === undefined) continue;
      this.#callerDefinedTypes.add(name);
      const metadata = await this.#runBound(
        operation,
        session,
        `tj ${name}`,
        options,
      );
      if (!metadata.ok) return rollbackTypes(metadata.error);
      const parsed = this.#parse(operation, metadata.value, (text) => {
        const value = parseRizinJson(text) as Record<string, unknown>;
        return typeSizeBytes(value.size);
      });
      if (!parsed.ok) return rollbackTypes(parsed.error);
      types.push({
        id: name,
        name,
        kind: current.value.kind,
        size_bytes: parsed.value,
        status: "defined",
      });
    }
    return this.#execution(
      ok({
        types,
        effects: {
          scope: "session-analysis-database" as const,
          source_bytes_modified: false as const,
        },
      }),
      [
        "Types are loaded into the rizin session with `to` from a private temporary C header; the header is deleted and original executable bytes are unchanged.",
      ],
    );
  }

  async #typeLoaded(
    operation: AnalysisOperation,
    session: BoundSession,
    name: string,
    kinds: readonly ("struct" | "union" | "enum" | "typedef")[],
    options: ExecutionOptions,
  ): Promise<Result<TypeHeld | undefined, AnalysisError>> {
    const probedKind = await this.#typeNameKind(
      operation,
      session,
      name,
      options,
    );
    if (!probedKind.ok) return probedKind;
    if (
      probedKind.value === undefined ||
      !(kinds as readonly string[]).includes(probedKind.value)
    )
      return ok(undefined);
    if (probedKind.value === "typedef") {
      const printed = await this.#runBound(
        operation,
        session,
        `tj ${name}`,
        options,
      );
      if (!printed.ok) return printed;
      const format = this.#parse(operation, printed.value, (text) => {
        const value = parseRizinJson(text) as Record<string, unknown>;
        return typeof value.format === "string" ? value.format : "";
      });
      if (!format.ok) return format;
      return ok({ kind: "typedef", definition: format.value });
    }
    const kind = probedKind.value as "struct" | "union" | "enum";
    return this.#typeDefinition(operation, session, name, kind, options);
  }

  async #typeNameHeld(
    operation: AnalysisOperation,
    session: BoundSession,
    name: string,
    options: ExecutionOptions,
  ): Promise<Result<boolean, AnalysisError>> {
    const probedKind = await this.#typeNameKind(
      operation,
      session,
      name,
      options,
    );
    if (!probedKind.ok) return probedKind;
    return ok(probedKind.value !== undefined);
  }

  async #typeNameKind(
    operation: AnalysisOperation,
    session: BoundSession,
    name: string,
    options: ExecutionOptions,
  ): Promise<Result<string | undefined, AnalysisError>> {
    const probedKind = await this.#executeBound(
      operation,
      session,
      "tj",
      options,
    );
    if (!probedKind.ok) return probedKind;
    const success = this.#requireCommandSuccess(
      operation,
      probedKind.value,
      "Reading the type inventory",
    );
    if (!success.ok) return success;
    const entries = this.#parse(operation, probedKind.value.output, (text) =>
      jsonArray(text),
    );
    if (!entries.ok) return entries;
    const entry = entries.value.find(
      (candidate) => isRecord(candidate) && field(candidate, "type") === name,
    );
    if (!isRecord(entry)) return ok(undefined);
    const kind = field(entry, "kind");
    if (typeof kind !== "string") return ok(undefined);
    return /^(struct|union|enum|typedef|atomic|type|func)$/u.test(kind)
      ? ok(kind === "atomic" ? "scalar" : kind)
      : ok(undefined);
  }

  async #typeDefinition(
    operation: AnalysisOperation,
    session: BoundSession,
    name: string,
    kind: "struct" | "union" | "enum",
    options: ExecutionOptions,
  ): Promise<Result<TypeHeld | undefined, AnalysisError>> {
    const command =
      kind === "enum"
        ? `te ${name}`
        : kind === "union"
          ? `tuj ${name}`
          : `tsj ${name}`;
    const executed = await this.#executeBound(
      operation,
      session,
      command,
      options,
    );
    if (!executed.ok) return executed;
    const verified = this.#requireCommandSuccess(
      operation,
      executed.value,
      `Verifying type ${name}`,
    );
    if (!verified.ok) return verified;
    const printed = executed.value.output.trim();
    if (printed.length === 0) return ok(undefined);
    if (kind === "enum") return ok({ kind, definition: printed });
    try {
      const value = parseRizinJson(printed) as Record<string, unknown>;
      return ok(
        value.name === name ? { kind, definition: printed } : undefined,
      );
    } catch {
      return ok(undefined);
    }
  }

  async #readBytes(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = await this.#addressSelector(operation, parameters, options);
    if (!address.ok) return address;
    const selectedAddress = address.value;
    const length = parameters["length"] ?? 256;
    if (typeof length !== "number" || !Number.isInteger(length) || length < 1)
      return err(
        new AnalysisInputError(operation, {
          userMessage: "length must be a positive integer.",
        }),
      );
    const session = await this.#session(operation, options.signal);
    if (!session.ok) return session;
    const maps = await this.#runBound(
      operation,
      session.value,
      "omlj",
      options,
      "mapping inventory",
    );
    if (!maps.ok) return maps;
    const mapped = this.#project(operation, () =>
      mappedReadLength(
        ioMapRanges(jsonArray(maps.value)),
        parseHex(selectedAddress),
        BigInt(length),
      ),
    );
    if (!mapped.ok) return mapped;
    const count = mapped.value;
    const unmapped = `rizin maps ${count === 0 ? "none" : `only ${String(count)}`} of the ${String(length)} requested bytes from ${selectedAddress}; a read past its last mapped byte would return 0xff fill bytes, not artifact bytes.`;
    if (count === 0)
      return this.#execution(
        ok({
          address: selectedAddress,
          requested_bytes: length,
          returned_bytes: 0,
          bytes_hex: "",
          complete: false,
        }),
        [
          unmapped,
          "Bytes come from rizin's virtual-memory view; unmapped or unreadable ranges can be short or absent.",
        ],
      );
    const bytes: number[][] = [];
    const chunk = BigInt(READ_CHUNK_BYTES);
    for (let offset = 0n; offset < BigInt(count); offset += chunk) {
      const remaining = BigInt(count) - offset;
      const chunkLength =
        remaining < chunk ? Number(remaining) : READ_CHUNK_BYTES;
      const output = await this.#runBound(
        operation,
        session.value,
        `pxj ${String(chunkLength)} @ ${hex(parseHex(selectedAddress) + offset)}`,
        options,
      );
      if (!output.ok) return output;
      const parsed = this.#parse(operation, output.value, (text) => {
        const chunkBytes = jsonArray(text).map((byte) => {
          if (
            typeof byte !== "number" ||
            !Number.isInteger(byte) ||
            byte < 0 ||
            byte > 255
          )
            throw new TypeError("rizin returned a non-byte value");
          return byte;
        });
        if (chunkBytes.length > chunkLength)
          throw new TypeError("rizin returned more bytes than requested");
        return chunkBytes;
      });
      if (!parsed.ok) return parsed;
      bytes.push(parsed.value);
      if (parsed.value.length < chunkLength) break;
    }
    const all = bytes.flat();
    return this.#execution(
      ok({
        address: selectedAddress,
        requested_bytes: length,
        returned_bytes: all.length,
        bytes_hex: all.map(byteToHex).join(""),
        complete: all.length === length,
      }),
      [
        ...(count < length ? [unmapped] : []),
        "Bytes come from rizin's virtual-memory view; unmapped or unreadable ranges can be short or absent.",
      ],
    );
  }

  async #addressName(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = await this.#addressSelector(operation, parameters, options);
    if (!address.ok) return address;
    const output = await this.#run(
      operation,
      `afij @ ${address.value}`,
      options,
    );
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, (text) => {
      const entries = jsonArray(text);
      const exact = this.#exactFunctionRow(entries, parseHex(address.value));
      if (exact === undefined) return null;
      const name = field(exact, "name");
      return typeof name === "string" && name.length > 0 ? name : null;
    });
    if (!parsed.ok) return parsed;
    if (parsed.value !== null)
      return this.#execution(ok(parsed.value), [
        "Names come from rizin's function analysis at the exact requested address.",
      ]);
    const flags = await this.#run(operation, "flj", options, undefined, false);
    if (!flags.ok) return flags;
    const label = this.#project(operation, () => {
      const target = parseHex(address.value);
      const expected = this.#dataLabels.get(hex(target));
      let first: string | null = null;
      for (const entry of jsonArray(flags.value)) {
        const flagAddress = hex(field(entry, "offset") ?? field(entry, "addr"));
        if (parseHex(flagAddress) !== target) continue;
        const name = String(field(entry, "name") ?? "");
        if (expected !== undefined && name === expected) return name;
        if (first === null) first = name;
      }
      return first;
    });
    return this.#execution(label, [
      "Names come from rizin's function analysis or its flag database at the exact requested address.",
    ]);
  }

  async #addressToFileOffset(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = await this.#addressSelector(operation, parameters, options);
    if (!address.ok) return address;
    const output = await this.#run(operation, "iSj", options, undefined, false);
    if (!output.ok) return output;
    const target = parseHex(address.value);
    const parsed = this.#parse(operation, output.value, (text) => {
      for (const entry of jsonArray(text)) {
        const vaddr = BigInt(
          nativeInteger(field(entry, "vaddr"), "section address"),
        );
        const vsize = BigInt(
          nativeInteger(field(entry, "vsize") ?? 0, "section size"),
        );
        const paddr = BigInt(
          nativeInteger(field(entry, "paddr"), "section file offset"),
        );
        const psize = BigInt(
          nativeInteger(field(entry, "size") ?? 0, "section extent"),
        );
        if (target >= vaddr && target < vaddr + vsize && target - vaddr < psize)
          return {
            address: address.value,
            file_offset: Number(paddr + (target - vaddr)),
          };
      }
      throw new TypeError("address is outside every file-backed section");
    });
    return this.#execution(parsed, [
      "The file offset is derived from rizin's section mapping; overlay and uninitialized ranges are not covered.",
    ]);
  }

  async #inventorySummary(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const [segmentsOutput, proceduresOutput, stringsOutput] = await Promise.all(
      [
        this.#mappingText(operation, options),
        this.#run(operation, "aflj", options),
        this.#run(operation, "izzj", options),
      ],
    );
    if (!segmentsOutput.ok) return segmentsOutput;
    if (!proceduresOutput.ok) return proceduresOutput;
    if (!stringsOutput.ok) return stringsOutput;
    const parsed = this.#parse(operation, segmentsOutput.value, () => ({
      document: basename(this.#target.path),
      segments: this.#segments(segmentsOutput.value).map((segment) => ({
        name: segment.name,
        start: segment.start,
        end: segment.end,
        readable: segment.readable,
        writable: segment.writable,
        executable: segment.executable,
      })),
      procedure_count: jsonArray(proceduresOutput.value).length,
      string_count: jsonArray(stringsOutput.value).length,
    }));
    return this.#execution(parsed, [
      "Counts and segment summaries come from rizin analysis (aaa) and its section view.",
    ]);
  }

  async close(
    options: Parameters<AnalysisClient["close"]>[0] = {},
  ): Promise<Result<EngineCloseReport | null, AnalysisError>> {
    if (this.#closed) return ok(null);
    if (this.#closing)
      return err(
        new AnalysisInputError("rizin", {
          userMessage: "The rizin analysis client is closing.",
        }),
      );
    this.#closing = true;
    this.#startAbort?.abort(OwnerCancellation.ownerClosed);
    try {
      const starting = this.#starting;
      if (starting !== undefined) await starting.catch(() => undefined);
      const heldEdits = [
        ...new Set([...(this.#pendingCloseEdits ?? []), ...this.#sessionEdits]),
      ];
      const failures: AnalysisError[] = [];
      const reportCleanupFailure = (cause: unknown): void => {
        const errors = cause instanceof AggregateError ? cause.errors : [cause];
        const typed = errors.filter(
          (error): error is AnalysisError => error instanceof AnalysisError,
        );
        for (const error of typed) options?.onCleanupFailure?.(error);
        failures.push(
          ...(typed.length > 0
            ? typed
            : [
                new AnalysisOutputError(
                  "close_rizin_session",
                  `Rizin cleanup failed: ${errorMessage(cause)}`,
                ),
              ]),
        );
      };
      if (this.#manager !== undefined) {
        this.#analysisAbort?.abort(OwnerCancellation.ownerClosed);
        try {
          await this.#manager.closeAll();
          this.#manager = undefined;
          this.#sessionId = undefined;
          this.#analyzed = false;
          this.#analysisRun = undefined;
        } catch (cause) {
          reportCleanupFailure(cause);
        }
      }
      await this.#typeLoadTail;
      const lateEdits = [...this.#sessionEdits];
      for (const pending of [...this.#managersPendingCleanup]) {
        try {
          await pending.closeAll();
          this.#managersPendingCleanup.delete(pending);
        } catch (cause) {
          reportCleanupFailure(cause);
        }
      }
      for (const directory of [...this.#stagedTypeHeaderDirectories]) {
        try {
          await rm(directory, { recursive: true, force: true });
          this.#stagedTypeHeaderDirectories.delete(directory);
        } catch (cause) {
          reportCleanupFailure(
            new AnalysisOutputError(
              "close_rizin_session",
              `The staged type header directory could not be removed: ${errorMessage(cause)}`,
              {
                cleanup: {
                  reason:
                    "The staged type header directory stays tracked for cleanup retries.",
                  resources: [directory],
                },
              },
            ),
          );
        }
      }
      if (failures.length > 0) {
        const message = failures.map((error) => errorMessage(error)).join("; ");
        this.#pendingCloseFailure = message;
        this.#pendingCloseEdits = [
          ...new Set([
            ...(this.#pendingCloseEdits ?? []),
            ...heldEdits,
            ...lateEdits,
          ]),
        ];
        return err(retainedSessionsCleanupFailure(message, failures));
      }
      this.#sessionEdits.clear();
      this.#sessionComments.clear();
      this.#pendingCloseFailure = undefined;
      this.#pendingCloseEdits = undefined;
      this.#closed = true;
      return ok(null);
    } finally {
      this.#closing = false;
    }
  }
}
