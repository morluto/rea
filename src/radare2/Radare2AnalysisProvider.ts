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
import {
  MAX_BYTE_SEARCH_MATCHES,
  validateBytePatternValue,
} from "../domain/native/bytePattern.js";
import { MAX_INSTRUCTION_SEARCH_MATCHES } from "../domain/native/nativeInstructionSearch.js";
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

const RADARE2_VERIFIED_ARCHITECTURES = {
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
import { DEFAULT_POSIX_SEARCH_PATH } from "../process/executableSearch.js";
import {
  probeRadare2SessionVersion,
  parseRadare2Version,
  RADARE2_SESSION_FLOOR,
} from "./Radare2Doctor.js";
import { resolveWindowsProviderExecutableBounded } from "../process/resolveWindowsProviderExecutable.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  Radare2SessionManager,
  radare2LookupFailure,
  type Radare2CommandResult,
} from "./Radare2SessionManager.js";
import { RADARE2_PROCEDURE_SELECTOR } from "../domain/reverseEngineering.js";
import { radare2AnalysisCapabilities } from "./Radare2AnalysisCapabilities.js";
import {
  RADARE2_ANALYSIS_PROVIDER_IDENTITY,
  type Radare2AnalysisOperation,
} from "./Radare2AnalysisProviderMetadata.js";

const HEX_ADDRESS = /^0x[0-9a-f]+$/u;
const INTEGER_LITERAL = /^-?\d+$/u;
const RADARE2_CARRIED_PATH = /^[A-Za-z0-9._/\\:-]+$/u;

type NativeInteger = number | bigint;

type JsonReviverContext = { readonly source?: string };

const parseRadare2Json = (text: string): unknown =>
  JSON.parse(text, (_key, value, context?: JsonReviverContext) => {
    if (typeof value !== "number" || Number.isSafeInteger(value)) return value;
    const source = context?.source ?? "";
    return INTEGER_LITERAL.test(source) ? BigInt(source) : value;
  });

const hex = (value: unknown): string => {
  if (typeof value === "bigint") return `0x${value.toString(16)}`;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new TypeError("radare2 address is not a finite number");
  return `0x${Math.trunc(value).toString(16)}`;
};

const parseHex = (value: string): bigint => BigInt(value);

const nativeInteger = (value: unknown, what: string): NativeInteger => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value))
    return Number.isSafeInteger(value) ? value : BigInt(Math.trunc(value));
  throw new TypeError(`radare2 ${what} is not a finite integer`);
};

const plus = (value: NativeInteger, delta: NativeInteger): bigint =>
  BigInt(value) + BigInt(delta);

const jsonArray = (output: string): unknown[] => {
  const parsed: unknown = parseRadare2Json(output);
  if (!Array.isArray(parsed)) throw new TypeError("expected a JSON array");
  return parsed;
};

const field = (value: unknown, name: string): unknown =>
  isRecord(value) ? value[name] : undefined;

const entryAddress = (entry: unknown): NativeInteger =>
  nativeInteger(field(entry, "addr"), "function address");

interface TypeHeld {
  readonly kind: "struct" | "union" | "enum";
  readonly definition: string;
}

const describeType = (held: TypeHeld | undefined): string | undefined =>
  held === undefined ? undefined : `${held.kind} ${held.definition}`;

const mnemonicOf = (hit: Readonly<Record<string, unknown>>): string => {
  const text = field(hit, "opstr");
  return typeof text === "string" ? (text.trim().split(/\s+/u)[0] ?? "") : "";
};

const pdfInstructions = (text: string): unknown[] => {
  const parsed: unknown = parseRadare2Json(text);
  if (isRecord(parsed) && Array.isArray(parsed["ops"])) return parsed["ops"];
  throw new TypeError("expected a pdfj reply with an ops array");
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
      end: plus(nativeInteger(field(entry, "to"), "map end"), 1),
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
  const floor = RADARE2_SESSION_FLOOR;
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
      : (environment.PATH ?? DEFAULT_POSIX_SEARCH_PATH)
          .split(":")
          .map((entry) =>
            entry === ""
              ? command
              : entry.endsWith("/")
                ? entry + command
                : `${entry}/${command}`,
          )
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
  reason: `REA found ${broken.executable} but could not start it (${broken.reason}); radare2 analysis needs an executable that runs.`,
  remediation:
    "Repair or remove the broken executable, install radare2, or set REA_R2_COMMAND to an executable radare2.",
  diagnostics: {
    configured: environment.REA_R2_COMMAND !== undefined,
    command: broken.executable,
  },
});

interface LaunchAwareness {
  readonly unlaunchable: Set<string>;
  launchFailure:
    | { readonly executable: string; readonly reason: string }
    | undefined;
}

interface Radare2ProcedureIdentity {
  readonly address: string;
  readonly name: string;
  readonly classification: {
    readonly external: false;
    readonly thunk: false;
    readonly thunk_target: null;
    readonly provenance: "radare2-function";
  };
  readonly body:
    | { readonly available: false; readonly reason: string }
    | {
        readonly available: true;
        readonly provenance: "radare2-function";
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

export class Radare2AnalysisProvider implements AnalysisProviderCandidate {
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
  #resolvedAvailability: ExecutableScan | undefined;
  readonly #launches: LaunchAwareness = {
    unlaunchable: new Set(),
    launchFailure: undefined,
  };

  constructor(environment: Readonly<NodeJS.ProcessEnv> = process.env) {
    this.#environment = { ...environment };
  }

  identity() {
    return RADARE2_ANALYSIS_PROVIDER_IDENTITY;
  }

  #probeVersion(executable: string): void {
    if (this.#versionProbe?.executable === executable) return;
    this.#versionSupport = undefined;
    const settled: Promise<void> = execFileOutput(executable, ["-version"], {
      timeout: 5_000,
      env: { ...this.#environment },
      stopSignal: "SIGTERM",
      maxBuffer: 64 * 1024,
    })
      .then((output) => {
        if (this.#versionProbe?.settled !== settled) return;
        const version =
          output.stdoutInvalidUtf8 === true || output.stderrInvalidUtf8 === true
            ? null
            : parseRadare2Version(output.stdout);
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
        if (reason !== undefined && this.#versionProbe?.settled === settled)
          this.#versionSupport = {
            executable,
            verdict: "unlaunchable",
            reason,
          };
      })
      .finally(() => {
        if (this.#versionProbe?.settled === settled)
          this.#versionProbe = undefined;
      });
    this.#versionProbe = { executable, settled };
  }

  async #availabilityExecutable(): Promise<ExecutableScan> {
    const command = this.#environment.REA_R2_COMMAND ?? "radare2";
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
    const command = this.#environment.REA_R2_COMMAND ?? "radare2";
    const skippable =
      HOST_PLATFORM.platform !== "win32" && !command.includes("/");
    if (skippable) {
      this.#launches.unlaunchable.clear();
      this.#launches.launchFailure = undefined;
    }
    const probed = new Map<string, number>();
    for (;;) {
      if (signal?.aborted) return this.#inspectAvailabilitySync();
      const resolution = await this.#availabilityExecutable();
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
    const command = this.#environment.REA_R2_COMMAND ?? "radare2";
    const resolution = this.#resolvedAvailability;
    if (resolution === undefined)
      return {
        status: "unavailable",
        code: "runtime_unavailable",
        reason: `REA has not resolved ${command} yet; discovery runs the filesystem scan and the -version probe.`,
        remediation: "Retry discovery; the scan runs under the discovery call.",
        diagnostics: {
          configured: this.#environment.REA_R2_COMMAND !== undefined,
          command,
        },
      };
    if ("invalidPathext" in resolution)
      return {
        status: "unavailable",
        code: "not_configured",
        reason: `PATHEXT contains the invalid entry ${JSON.stringify(resolution.invalidPathext)}; REA could not resolve ${command} for radare2 analysis.`,
        remediation: `Fix the PATHEXT entry ${JSON.stringify(resolution.invalidPathext)} in the environment that resolves REA_R2_COMMAND; every entry must name a filename extension starting with a dot. Install advice does not apply: the command itself was never searched.`,
        diagnostics: {
          configured: this.#environment.REA_R2_COMMAND !== undefined,
          command,
        },
      };
    const broken = this.#launches.launchFailure;
    if ("missing" in resolution)
      return broken === undefined
        ? {
            status: "unavailable",
            code: "executable_missing",
            reason: `REA did not find ${command} as an executable file; radare2 analysis needs the executable.`,
            remediation: `Install radare2, or set REA_R2_COMMAND to an executable radare2. Check execute permission on the command and search permission on its parent directories.`,
            diagnostics: {
              configured: this.#environment.REA_R2_COMMAND !== undefined,
              command,
            },
          }
        : unlaunchableAvailability(broken, this.#environment);
    const executable = resolution.executable;
    const verdict = this.#versionSupport;
    if (verdict !== undefined && verdict.executable === executable) {
      const floor = `${RADARE2_SESSION_FLOOR.major}.${RADARE2_SESSION_FLOOR.minor}.${RADARE2_SESSION_FLOOR.patch}`;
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
              ? `REA could not read a radare2 version from the banner that ${executable} printed, so it cannot confirm the ${floor} session protocol floor.`
              : `Radare2 at ${executable} is older than ${floor}, the minimum session protocol version.`,
          remediation:
            verdict.verdict === "unrecognized"
              ? `Point REA_R2_COMMAND at a radare2 installation whose -version banner names a release of ${floor} or newer.`
              : `Upgrade radare2 to ${floor} or newer, or point REA_R2_COMMAND at such an installation.`,
          diagnostics: {
            configured: this.#environment.REA_R2_COMMAND !== undefined,
            command: executable,
          },
        };
      return {
        status: "available",
        code: null,
        reason: null,
        diagnostics: { configured: true, command: executable },
      };
    }
    return {
      status: "unavailable",
      code: "runtime_unavailable",
      reason: `REA has no confirmed radare2 version verdict for ${executable}; discovery runs the -version probe and waits for it.`,
      remediation:
        "Retry discovery; the probe runs under the discovery call and waits for its verdict.",
      diagnostics: {
        configured: this.#environment.REA_R2_COMMAND !== undefined,
        command: executable,
      },
    };
  }

  capabilities(): readonly CapabilityDescriptor[] {
    return radare2AnalysisCapabilities(this.#inspectAvailabilitySync());
  }

  async resolveAnalysisProfile(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ): Promise<Result<AnalysisProfileResolution, AnalysisError>> {
    const support = this.inspectTargetSupport(target);
    if (support.status === "unsupported")
      return err(
        new AnalysisCapabilityUnavailableError(
          RADARE2_ANALYSIS_PROVIDER_IDENTITY.id,
          "open_binary",
          support.reason ?? "This target is not admitted for radare2 analysis.",
          { retry: "never" },
        ),
      );
    const signal = options?.signal;
    const resolved = await this.#ensureResolvedVersion(signal);
    if (!resolved.ok) return resolved;
    const identity = {
      ...RADARE2_ANALYSIS_PROVIDER_IDENTITY,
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
  ): Promise<Result<string, AnalysisError>> {
    const skippable =
      HOST_PLATFORM.platform !== "win32" &&
      !(this.#environment.REA_R2_COMMAND ?? "radare2").includes("/");
    const refuse = (
      reason: string,
      options: { readonly retry?: "never" } = {},
    ) =>
      err(
        new AnalysisCapabilityUnavailableError(
          RADARE2_ANALYSIS_PROVIDER_IDENTITY.id,
          "open_binary",
          reason,
          options,
        ),
      );
    const attempts = new Map<string, number>();
    for (;;) {
      const resolution = await this.#availabilityExecutable();
      if (!resolution.exhausted) this.#resolvedAvailability = resolution;
      const cached = this.#resolvedAvailability;
      const executable =
        cached !== undefined && "executable" in cached
          ? cached.executable
          : undefined;
      if (executable === undefined)
        return refuse(
          `REA could not resolve ${this.#environment.REA_R2_COMMAND ?? "radare2"} on the search path; install radare2 or set REA_R2_COMMAND.`,
        );
      const verdict = this.#versionSupport;
      if (verdict?.executable === executable) {
        if (verdict.verdict === "supported")
          return ok(verdict.version ?? executable);
        if (verdict.verdict === "unsupported")
          return refuse(
            `radare2 ${verdict.version ?? "unknown"} cannot provide the replies session-backed analysis requires; upgrade to ${RADARE2_SESSION_FLOOR.major}.${RADARE2_SESSION_FLOOR.minor}.${RADARE2_SESSION_FLOOR.patch} or newer.`,
            { retry: "never" },
          );
        if (verdict.verdict === "unrecognized")
          return refuse(
            `The radare2 version output from ${executable} was not a recognized radare2 banner; REA cannot confirm the release.`,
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
          `Unable to run ${executable} -version: ${verdict.reason ?? "the probe did not settle"}`,
        );
      }
      if (signal?.aborted) return err(cancelledBy("open_binary", signal));
      if ((attempts.get(executable) ?? 0) >= 2)
        return refuse(
          `The radare2 -version probe for ${executable} settled without a verdict ${String(attempts.get(executable) ?? 0)} times; retry the request.`,
        );
      attempts.set(executable, (attempts.get(executable) ?? 0) + 1);
      this.#probeVersion(executable);
      const probe = this.#versionProbe;
      if (probe === undefined)
        return refuse(
          `The radare2 version probe for ${executable} did not settle; retry the request.`,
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

  inspectTargetSupport(target: BinaryTarget): ProviderTargetSupport {
    if (target.kind === "executable") {
      if (target.format === "mach-o-universal")
        return {
          status: "unsupported",
          code: "target_format_unsupported",
          reason:
            "Radare2 analysis does not select a universal Mach-O slice in this build; analyze the extracted single-architecture Mach-O instead.",
          diagnostics: {
            target_kind: target.kind,
            target_format: target.format,
          },
        };
      if (target.format === "raw-binary")
        return {
          status: "unsupported",
          code: "target_format_unsupported",
          reason: `Radare2 analysis opens a raw binary with the engine's own mapping and decode settings and cannot apply the declared load base, architecture, or bitness in this build; refuse rather than answer reads from a different decode.`,
          diagnostics: {
            target_kind: target.kind,
            target_format: target.format,
          },
        };
      if (!RADARE2_VERIFIED_ARCHITECTURES[target.architecture])
        return {
          status: "unsupported",
          code: "architecture_unsupported",
          reason: `REA verified the radare2 provider on x86-64 and arm64; ${target.architecture} is not admitted yet.`,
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
      reason: "Radare2 analyzes executable images, not databases or archives.",
      diagnostics: { target_kind: target.kind, target_format: target.format },
    };
  }

  createClient(
    target: BinaryTarget,
    profile?: AnalysisProfileCommitment,
  ): AnalysisClient {
    return new Radare2AnalysisClient(
      target,
      this.#environment,
      this.#launches,
      profile !== undefined && profile.provider.id === "radare2"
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
    "radare2",
    failures,
    { reason: message },
    {
      operation: "close_binary",
      causes: errors,
    },
  );
};

interface BoundSession {
  readonly manager: Radare2SessionManager;
  readonly id: string;
}

class Radare2AnalysisClient implements AnalysisClient {
  readonly #target: BinaryTarget;
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #launches: LaunchAwareness;
  #manager: Radare2SessionManager | undefined;
  #sessionId: string | undefined;
  #analyzed = false;
  #analysisRun: Promise<Result<true, AnalysisError>> | undefined;
  #analysisAbort: AbortController | undefined;
  #analysisWaiters: number | undefined;
  readonly #sessionEdits = new Set<string>();
  readonly #sessionComments = new Map<
    string,
    { readonly kind: "comment" | "inline" }
  >();
  readonly #dataLabels = new Map<string, string>();
  #closing = false;
  #closed = false;
  readonly #providerIdentity: ProviderIdentity;

  #starting: Promise<Result<BoundSession, AnalysisError>> | undefined;
  #startAbort: AbortController | undefined;
  #typeLoadTail: Promise<void> = Promise.resolve();
  #stagedTypeHeaderDirectories = new Set<string>();
  #managersPendingCleanup = new Set<Radare2SessionManager>();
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
      options.provider ?? RADARE2_ANALYSIS_PROVIDER_IDENTITY;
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

  #subject() {
    return {
      path: this.#target.path,
      sha256: this.#target.sha256,
      format: "unknown" as const,
    };
  }

  #searchCursorBinding(
    operation: AnalysisOperation,
    queryParts: readonly string[],
  ): string {
    const identity = [this.#target.sha256, operation, ...queryParts].join(
      "\u0000",
    );
    return sha256Hex(identity);
  }

  async #resolvedCommand(
    operation: AnalysisOperation,
  ): Promise<Result<string, AnalysisError>> {
    const command = this.#environment.REA_R2_COMMAND ?? "radare2";
    if (HOST_PLATFORM.platform === "win32") {
      const resolved = await resolveWindowsProviderExecutableBounded(
        command,
        this.#environment,
      );
      if (!resolved.ok)
        return err(radare2LookupFailure(operation, command, resolved.error));
      return ok(resolved.value);
    }
    const scan = await resolvePosixExecutable(
      command,
      this.#environment,
      command.includes("/") ? undefined : this.#launches.unlaunchable,
    );
    return ok("executable" in scan ? scan.executable : command);
  }

  async #ensureVersion(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<{ command: string; version: string }, AnalysisError>> {
    const bare = !(this.#environment.REA_R2_COMMAND ?? "radare2").includes("/");
    if (bare) this.#launches.unlaunchable.clear();
    for (;;) {
      const resolved = await this.#resolvedCommand(operation);
      if (!resolved.ok) return resolved;
      const command = resolved.value;
      let stdout: string;
      try {
        const output = await execFileOutput(command, ["-version"], {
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
              "radare2",
              operation,
              "The radare2 version output was not readable UTF-8; discovery cannot confirm the release.",
              { retry: "never" },
            ),
          );
        stdout = output.stdout;
      } catch (cause) {
        const failed = execFileOutputFailure(cause);
        if (failed !== undefined && spawnCapacityExhausted(failed))
          return err(
            occupiedHostCapacityConstraint(
              operation,
              `Unable to start ${command} -version (${String(failed.code)}); the host lacked capacity to launch it.`,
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
            RADARE2_ANALYSIS_PROVIDER_IDENTITY.id,
            operation,
            `Unable to run ${command} -version: ${errorMessage(cause)}`,
            { retry: "change_first" },
          ),
        );
      }
      const version = parseRadare2Version(stdout);
      if (version === null || !satisfiesSessionFloor(version))
        return err(
          new AnalysisCapabilityUnavailableError(
            RADARE2_ANALYSIS_PROVIDER_IDENTITY.id,
            operation,
            `radare2 ${version ?? "unknown"} cannot provide the replies session-backed analysis requires; upgrade to ${RADARE2_SESSION_FLOOR.major}.${RADARE2_SESSION_FLOOR.minor}.${RADARE2_SESSION_FLOOR.patch} or newer.`,
            { retry: "never" },
          ),
        );
      return ok({ command, version });
    }
  }

  #clientRefusal(): AnalysisError {
    return new AnalysisInputError("radare2", {
      userMessage: "The radare2 analysis client is closing or closed.",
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
          RADARE2_ANALYSIS_PROVIDER_IDENTITY.id,
          operation,
          "The previous radare2 session retired holding unsaved edits; they no longer exist in any session.",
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
      manager = new Radare2SessionManager(
        { ...this.#environment, REA_R2_COMMAND: command },
        {
          versionCheck: (executable, signal) =>
            probeRadare2SessionVersion(this.#environment, executable, signal),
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
      { path: this.#target.path, expectedSha256: this.#target.sha256 },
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

  async #executeCommand(
    operation: AnalysisOperation,
    command: string,
    options: ExecutionOptions,
    requiresAnalysis = true,
  ): Promise<Result<Radare2CommandResult, AnalysisError>> {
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
    refused: Result<Radare2CommandResult, AnalysisError>,
    options: ExecutionOptions,
    requiresAnalysis = true,
  ): Promise<Result<Radare2CommandResult, AnalysisError>> {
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
  ): Promise<Result<Radare2CommandResult, AnalysisError>> {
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
  ): Promise<Result<Radare2CommandResult, AnalysisError>> {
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
        `The radare2 session that received the earlier write retired before ${command} ran (${errorMessage(executed.error)}); the result could not be verified in that session.`,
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
        this.#sessionComments.clear();
        this.#dataLabels.clear();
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
      this.#sessionComments.clear();
      this.#dataLabels.clear();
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
    result: Radare2CommandResult,
    what: string,
  ): Result<true, AnalysisError> {
    const errorLogs = result.command_logs.filter(
      (log) => log.type.toUpperCase() === "ERROR",
    );
    if (result.command_error || errorLogs.length > 0)
      return err(
        new AnalysisOutputError(
          operation,
          `${what} failed in radare2: ${result.command_logs.map((log) => log.message).join("; ") || result.command}`,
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

  #rejectedWrite(
    operation: AnalysisOperation,
    result: Radare2CommandResult,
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
      const awaited = this.#awaitShared(operation, shared, options.signal);
      if (options.signal !== undefined) {
        this.#analysisWaiters = (this.#analysisWaiters ?? 0) + 1;
        options.signal.addEventListener(
          "abort",
          () => {
            this.#analysisWaiters = (this.#analysisWaiters ?? 1) - 1;
            if (
              this.#analysisWaiters === 0 &&
              this.#analysisAbort !== undefined
            )
              this.#analysisAbort.abort(options.signal?.reason);
          },
          { once: true },
        );
      }
      return awaited;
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
    ).then((analyzed): Result<true, AnalysisError> => {
      if (this.#analysisRun === run && !analyzed.ok)
        this.#analysisRun = undefined;
      if (this.#analysisAbort === controller) this.#analysisAbort = undefined;
      if (analyzed.ok) this.#analyzed = true;
      return analyzed.ok ? ok(true) : err(analyzed.error);
    });
    this.#analysisRun = run;
    const awaited = this.#awaitShared(operation, run, options.signal);
    if (options.signal === undefined) return awaited;
    this.#analysisWaiters = (this.#analysisWaiters ?? 0) + 1;
    options.signal.addEventListener(
      "abort",
      () => {
        this.#analysisWaiters = (this.#analysisWaiters ?? 1) - 1;
        if (this.#analysisWaiters === 0 && this.#analysisAbort === controller)
          controller.abort(options.signal?.reason);
      },
      { once: true },
    );
    return awaited;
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
    switch (operation) {
      case "health":
        return ok(
          createAnalysisExecution(null, this.#providerIdentity, {
            subject: null,
            limitations: [
              "A live radare2 process is not retained for health probes; the probe only reports the provider as reachable.",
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
        return this.#listNames(operation, options);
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
        return this.#procedureText(operation, parameters, options, "pdc");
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
            RADARE2_ANALYSIS_PROVIDER_IDENTITY.id,
            operation,
            `REA's radare2 deep-analysis provider does not implement ${operation} in this build.`,
            { retry: "never" },
          ),
        );
    }
  }

  async #listProcedures(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const ready = await this.#ensureAnalyzed(operation, options);
    if (!ready.ok) return ready;
    const output = await this.#run(operation, "aflj", options);
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, (text) =>
      jsonArray(text).map((entry) => ({
        address: hex(entryAddress(entry)),
        value: String(field(entry, "name") ?? ""),
        procedure: { external: false, thunk: false, thunk_target: null },
      })),
    );
    return this.#execution(parsed, [
      "Radare2 procedure entries come from its own analysis (aaa); function boundaries are the engine's inference.",
    ]);
  }

  async #listNames(
    operation: AnalysisOperation,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const output = await this.#run(operation, "isj", options, undefined, false);
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, (text) =>
      jsonArray(text).map((entry) => ({
        address: hex(field(entry, "vaddr")),
        value: String(field(entry, "name") ?? ""),
        symbol: {
          primary: true,
          dynamic: false,
          external: false,
          type: String(field(entry, "type") ?? "FUNC"),
          source: "analysis" as const,
        },
      })),
    );
    return this.#execution(parsed, [
      "Radare2 symbol metadata reflects its parser and analysis; primary, dynamic and external facts are not independently verified.",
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
        : this.#addressSelector(operation, { address });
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
          (row) => selector === undefined || row.address === selector.value,
        ),
    );
    return this.#execution(parsed, [
      "Radare2 scans its mapped sections for printable runs; encodings and termination are the engine's report.",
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
            "radare2 reports section permissions, not memory-block permissions.",
        },
        provenance: "radare2-segment" as const,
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
      "Radare2 segment permissions come from its section view; memory-block provenance and initialization are not independently verified.",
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
      "omj",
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
        "radare2 reported no mapped range, so the search could not be bound to one.",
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
      !RADARE2_PROCEDURE_SELECTOR.test(procedure)
    )
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "procedure must be a function name or hexadecimal address without command characters.",
        }),
      );
    return ok(procedure);
  }

  #addressSelector(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
  ): Result<string, AnalysisError> {
    const address = parameters["address"];
    if (typeof address !== "string" || !HEX_ADDRESS.test(address))
      return err(
        new AnalysisInputError(operation, {
          userMessage: "address must be a hexadecimal address of the form 0x…",
        }),
      );
    return ok(address);
  }

  #procedureIdentity(entry: Record<string, unknown>): Radare2ProcedureIdentity {
    const addr = entryAddress(entry);
    const name = String(field(entry, "name") ?? "");
    const classification = {
      external: false,
      thunk: false,
      thunk_target: null,
      provenance: "radare2-function",
    } as const;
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
            "radare2 reported a block that could not be decoded; the body cannot be claimed complete.",
        },
      };
    const linearSize = Math.max(Number(field(entry, "size") ?? 0), 1);
    const realSize = Number(field(entry, "realsz") ?? NaN);
    if (ranges.length === 0) {
      const contiguous =
        entry["linear"] === true ||
        (Number.isFinite(realSize) && realSize === linearSize);
      const minAddrValue = field(entry, "minaddr");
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
              ? "radare2 did not report the function's minimum address; the fallback body cannot be anchored to it."
              : "radare2 reported a non-linear function body without block ranges.",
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
    classification: Radare2ProcedureIdentity["classification"],
    ranges: readonly { readonly start: string; readonly end: string }[],
    totalBytes: number,
  ): Radare2ProcedureIdentity {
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
        provenance: "radare2-function",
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
  ): Promise<Radare2ProcedureIdentity | AnalysisError> {
    const identity = this.#procedureIdentity(entry);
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
    return this.#identityWithRanges(
      parseHex(identity.address),
      identity.name,
      identity.classification,
      ranges,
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
          `radare2 did not resolve an unambiguous procedure ${selector}`,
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
        throw new TypeError("radare2 returned a malformed function entry");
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
      "The address is radare2's function entry for the supplied selector.",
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
      "Callers are the procedure entries containing the call sites radare2 found; unresolved indirect references may be absent.",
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
      `axffj @ ${selector.value}`,
      options,
    );
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, (text) => {
      const destinations = jsonArray(text)
        .filter((entry) => field(entry, "type") === "CALL")
        .map((entry) => nativeInteger(field(entry, "ref"), "call destination"))
        .map(hex);
      return [...new Set(destinations)];
    });
    return this.#execution(parsed, [
      "Addresses are the destinations of the CALL references radare2 found anywhere in the procedure, each reported once; a jump into another procedure is not a call.",
    ]);
  }

  async #xrefs(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = this.#addressSelector(operation, parameters);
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
      "Cross references are radare2 reference sites; an empty result does not prove absence.",
    ]);
  }

  async #procedureText(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
    command: "pdf" | "pdc",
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
    const value =
      command === "pdc" && output.value.length === 0 ? null : output.value;
    return ok(
      createAnalysisExecution(value, this.#providerIdentity, {
        subject: this.#subject(),
        limitations: [
          command === "pdc"
            ? "Pseudo-C is radare2's built-in reconstruction, not original source and not comparable with another provider's text."
            : "Assembly text is radare2's engine output, not comparable with another provider's text.",
        ],
      }),
    );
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
        locals: [],
        classification: identity.classification,
        body: identity.body,
      };
    });
    return this.#execution(parsed, [
      "Procedure metadata comes from radare2 analysis (aaa); locals are not reported in this batch.",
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
        "Instructions are radare2's disassembly text; operand formatting follows the engine.",
      ],
    }));
    return this.#execution(parsed, [
      "Instruction text comes from radare2's disassembler; engine-specific formatting applies.",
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
    return this.#execution(
      this.#project(operation, () =>
        selected.map((entry) => ({
          address: hex(entryAddress(entry)),
          value: String(field(entry, "name") ?? ""),
          procedure: { external: false, thunk: false, thunk_target: null },
        })),
      ),
      [
        "Search covers radare2's analyzed function inventory (aaa); an empty result is not proof of absence.",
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
        "Search covers radare2's scanned string inventory; an empty result is not proof of absence.",
      ],
    );
  }

  async #containingProcedure(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = this.#addressSelector(operation, parameters);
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
          "Containment is radare2's function analysis at the exact address; outside-segment and not-in-function cases are both reported as not_in_procedure.",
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
      "Containment is radare2's function analysis at the exact address; outside-segment and not-in-function cases are both reported as not_in_procedure.",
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
          : (parseRadare2Json(infoText) as { bin?: { baddr?: unknown } });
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
        "Mappings and entries come from radare2's section and entry views; relocation and register context are not reported.",
      ]);
    return this.#execution(
      ok({
        status: "unsupported" as const,
        reason:
          "Radare2 maps the image from its section and entry views but performs none of the load-image verification checks this report records.",
        observations: parsed.value,
        limitations: [
          "Mappings and entries come from radare2's section and entry views; relocation and register context are not reported.",
        ],
      }),
      [
        "Mappings and entries come from radare2's section and entry views; relocation and register context are not reported.",
      ],
    );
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
    const [pseudocode, assembly] = await Promise.all([
      read(`pdc @ ${resolved}`),
      read(`pdfj @ ${resolved}`),
    ]);
    if (!pseudocode.ok) return pseudocode;
    if (!assembly.ok) return assembly;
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
    const parsed = this.#project(operation, () => {
      return {
        procedure: {
          ...identity,
          signature:
            typeof field(entry.value, "signature") === "string"
              ? (field(entry.value, "signature") as string)
              : null,
          locals: [],
        },
        pseudocode: pseudocode.value,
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
        callers: [],
        callees: [],
        incoming_references: [],
        outgoing_references: [],
        referenced_strings: [],
        referenced_names: [],
        basic_blocks: [],
        native_api: null,
        native_value_flow: null,
        limitations: [
          "Callers, callees, references, strings, names and basic blocks are not reported in this batch.",
          "Pseudocode is radare2's built-in reconstruction (pdc), not original source; assembly text follows the engine.",
          ...storedViews.limitations,
        ],
      };
    });
    return this.#execution(parsed, [
      "The dossier combines radare2 analysis (aaa), pdc and pdfj; absent facets are declared in its limitations.",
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
      const minAddrValue = field(entry, "minaddr");
      if (minAddrValue === undefined || sizeValue === undefined)
        return notReported(
          "Stored session annotations are not reported: radare2 did not report the procedure's extent.",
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
          "Stored session annotations are not reported: radare2 did not report the procedure's extent.",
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
          `${field} has ${String(required)} ${control.unit}, above the ${control.parameter} bound of ${String(effective)}. radare2's type parser cannot be cancelled, so REA bounds the text it parses. Nothing in this call was applied`,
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
          `${field} nests parentheses ${String(required)} levels deep, above the parenthesis_max_depth bound of ${String(effective)}. radare2's type parser cannot be cancelled, so REA bounds the text it parses. Nothing in this call was applied`,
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
    const address = this.#addressSelector(operation, parameters);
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
        : `f ${name.value} @ ${address.value}`,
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
      "The rename or flag changes radare2 session metadata only; original executable bytes are unchanged and the name is lost when the session closes.",
    ];
    if (!atFunctionEntry)
      limitations.push(
        "A flag at an address that a later analysis pass turns into a function keeps the flag, but `address_name` there reports the function name instead: radare2 adopts only `sym.`-prefixed flags when it creates a function and generates a name for any other flag.",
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
        : `f ${checkedName} @ ${address}`;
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
            "Renames and flags change radare2 session metadata only; original executable bytes are unchanged and names are lost when the session closes.",
            ...(flagWrites > 0
              ? [
                  "A flag at an address that a later analysis pass turns into a function keeps the flag, but `address_name` there reports the function name instead: radare2 adopts only `sym.`-prefixed flags when it creates a function and generates a name for any other flag.",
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
            "radare2 stores one comment record per address; supply comment or inline_comment, not both.",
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
                typeof priorSignature === "string" && priorSignature.length > 0
                  ? `afs ${priorSignature} @ ${target}`
                  : undefined,
            },
          ]),
      ...(signature !== undefined &&
      name === undefined &&
      typeof priorName === "string" &&
      priorName.length > 0
        ? [
            {
              command: `afn ${priorName} @ ${target}`,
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
                typeof priorName === "string" && priorName.length > 0
                  ? `afn ${priorName} @ ${target}`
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
                  undo: () =>
                    priorComment !== undefined && priorComment.length > 0
                      ? `CCu base64:${Buffer.from(priorComment, "utf8").toString("base64")} @ ${target}`
                      : undefined,
                  text: comment.value,
                  kind: "comment" as const,
                }
              : {
                  command: `CCu base64:${Buffer.from(comment.value, "utf8").toString("base64")} @ ${target}`,
                  what: "The comment write",
                  undo: () =>
                    priorComment !== undefined && priorComment.length > 0
                      ? `CCu base64:${Buffer.from(priorComment, "utf8").toString("base64")} @ ${target}`
                      : `CC- @ ${target}`,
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
                  undo: () =>
                    priorComment !== undefined && priorComment.length > 0
                      ? `CCu base64:${Buffer.from(priorComment, "utf8").toString("base64")} @ ${target}`
                      : undefined,
                  text: inline.value,
                  kind: "inline" as const,
                }
              : {
                  command: `CCu base64:${Buffer.from(inline.value, "utf8").toString("base64")} @ ${target}`,
                  what: "The inline comment write",
                  undo: () =>
                    priorComment !== undefined && priorComment.length > 0
                      ? `CCu base64:${Buffer.from(priorComment, "utf8").toString("base64")} @ ${target}`
                      : `CC- @ ${target}`,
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
      priorComment = prior.value.replace(/\r?\n$/u, "").trim();
    }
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
      return err(
        unrestorable.length === 0
          ? failure
          : new AnalysisOutputError(
              operation,
              `${failure.message} The edits were rolled back, except ${unrestorable.join(" and ")}, which radare2 could not restore.`,
              { cause: failure },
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
            `${what} did not round-trip: radare2 holds ${JSON.stringify(stored)} at ${target} instead.`,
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
    if (!refreshed.ok) return refreshed;
    const dossier = refreshed.value.result as unknown as {
      procedure: { name: string; signature: string | null };
      comments: ReadonlyArray<{ kind: "comment" | "inline"; text: string }>;
    };
    const reportedSignature =
      signature !== undefined
        ? signature.value
        : dossier.procedure.signature !== null &&
            dossier.procedure.signature.length > 0
          ? dossier.procedure.signature
          : undefined;
    if (reportedSignature === undefined)
      return err(
        new AnalysisOutputError(
          operation,
          "radare2 records no prototype for this function; pass signature so annotate_native_function can report one.",
        ),
      );
    const callconv = field(entry.value, "callconv");
    return this.#execution(
      ok({
        annotations: {
          address: target,
          name: dossier.procedure.name,
          comment:
            dossier.comments.find(({ kind }) => kind === "comment")?.text ??
            null,
          inline_comment:
            dossier.comments.find(({ kind }) => kind === "inline")?.text ??
            null,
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
              "radare2 search supports ?? wildcards but not byte masks; omit mask or use an all-ff mask.",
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
        : this.#addressSelector(operation, { address: start });
    if (startAddress !== undefined && !startAddress.ok) return startAddress;
    const endAddress =
      end === undefined
        ? undefined
        : this.#addressSelector(operation, { address: end });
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
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)
        return err(
          new AnalysisInputError(operation, {
            userMessage: "limit must be a positive integer.",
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
      "omj",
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
          `/xj ${needle} @e:search.in=io.maps,search.flags=false,search.from=${hex(from)},search.to=${hex(piece.end + patternLength - 1n)},search.maxhits=${String(collectionCap)}`,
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
        if (bandEnd <= bandStart) continue;
        if (
          !examined.some(
            (range) => range.start <= bandStart && bandStart < range.end,
          )
        )
          continue;
        if (resumeAfter !== undefined && left.end - 1n < resumeAfter) continue;
        const bandOutput = await this.#run(
          operation,
          `pxj ${bandEnd - bandStart} @ ${hex(bandStart)}`,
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
          const address = bandStart + BigInt(offset);
          if (address >= left.end) break;
          if (resumeAfter !== undefined && address < resumeAfter) continue;
          if (!patternMatchesAt(data, offset, needle)) continue;
          if (found.has(address)) continue;
          found.set(address, left.segment);
          if (found.size >= collectionCap) break;
        }
      }
    }
    const oversized =
      budget === MAX_BYTE_SEARCH_MATCHES &&
      found.size > MAX_BYTE_SEARCH_MATCHES;
    if (stray !== undefined)
      return err(
        new AnalysisOutputError(
          operation,
          `byte search reported ${String(stray.count)} hit(s) outside the searched io maps, the first at ${hex(stray.first)}; the reported coverage would be incomplete.`,
          { diagnostics: { stray_hits: stray.count } },
        ),
      );
    const parsed = this.#project(operation, () => {
      if (oversized)
        throw new TypeError(
          `byte search returned more than ${String(MAX_BYTE_SEARCH_MATCHES)} matches; narrow the pattern`,
        );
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
      "Search runs radare2's hex search over each reported mapped range and nothing beyond them.",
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
    const address = this.#addressSelector(operation, parameters);
    if (!address.ok) return address;
    const output = await this.#run(
      operation,
      `aoj @ ${address.value}`,
      options,
      undefined,
      false,
    );
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, (text) => {
      const entry = jsonArray(text)[0] as Record<string, unknown> | undefined;
      const base = {
        address: address.value,
        procedure: null,
        architecture: this.#target.architecture ?? "unknown",
        mode: "default",
        operands: [],
        references: [],
        limitations: [
          "radare2 operand tokens and typed references are not reported in this batch.",
        ],
      };
      if (entry === undefined)
        return {
          ...base,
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
        flow: {
          kind: "unavailable" as const,
          conditional: false,
          computed: false,
          direct_destinations: [],
        },
      };
    });
    return this.#execution(parsed, [
      "Instruction facts come from radare2's ao at the exact address; flow and typed references are not reported.",
    ]);
  }

  async #resolveCallTargets(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = this.#addressSelector(operation, parameters);
    if (!address.ok) return address;
    const output = await this.#run(
      operation,
      `aoj @ ${address.value}`,
      options,
      undefined,
      false,
    );
    if (!output.ok) return output;
    const parsed = this.#parse(operation, output.value, () => ({
      call_site: address.value,
      procedure: null,
      status: "unavailable" as const,
      mechanism: "unavailable" as const,
      targets: [],
      limitations: [
        "radare2 does not report typed call references in this batch; call-target resolution remains unavailable.",
      ],
    }));
    return this.#execution(parsed, [
      "Call-target resolution is not implemented for radare2; the observation records the call site only.",
    ]);
  }

  async #procedureReferences(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const selector = this.#procedureSelector(operation, parameters);
    if (!selector.ok) return selector;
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
    const parsed = this.#project(operation, () => ({
      procedure: identity,
      direction,
      reference_kinds_available: false,
      unresolved_calls: [],
      references: [],
    }));
    return this.#execution(parsed, [
      "Radare2 reference edges are not mapped in this batch; the observation records the procedure identity and direction only.",
    ]);
  }

  async #searchInstructions(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    if (parameters["procedure"] !== undefined)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "search_instructions is program-scoped in the radare2 provider; procedure is not accepted. Filter the returned addresses yourself, or use the Ghidra provider for procedure-scoped searches.",
        }),
      );
    const mnemonic = parameters["mnemonic"];
    const operand = parameters["operand"];
    const scalar = parameters["scalar"];
    if (mnemonic === undefined && operand === undefined && scalar === undefined)
      return err(
        new AnalysisInputError(operation, {
          userMessage: "Supply at least one of mnemonic, operand, or scalar.",
        }),
      );
    if (
      typeof mnemonic !== "string" ||
      ((parameters["mode"] ?? "literal") === "literal" &&
        !/^[A-Za-z][A-Za-z0-9.]*$/u.test(mnemonic))
    )
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "mnemonic must be one instruction mnemonic token (letters, digits, dots), or a regular expression in regex mode.",
        }),
      );
    if (operand !== undefined)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "radare2 instruction search does not support operand matching in this batch; supply mnemonic only.",
        }),
      );
    if (scalar !== undefined)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "radare2 instruction search does not support scalar matching in this batch.",
        }),
      );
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
    const foldedMnemonic = mnemonic.toLowerCase();
    let mnemonicRegex: RegExp | undefined;
    if (mode === "regex") {
      try {
        mnemonicRegex = new RegExp(mnemonic, caseSensitive ? "u" : "iu");
      } catch (cause: unknown) {
        return err(
          new AnalysisInputError(operation, {
            userMessage: `mnemonic must be a regular expression the provider can compile: ${errorMessage(cause)}.`,
          }),
        );
      }
    }
    const matchesMnemonic = (providerMnemonic: string): boolean =>
      mnemonicRegex !== undefined
        ? mnemonicRegex.test(providerMnemonic)
        : caseSensitive
          ? providerMnemonic === mnemonic
          : providerMnemonic.toLowerCase() === foldedMnemonic;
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
        mnemonic,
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
    const scoped: NativeRange[] =
      scanWindow === undefined
        ? clipped
        : clipped
            .map((range) => ({
              name: range.name,
              start:
                range.start > scanWindow.start ? range.start : scanWindow.start,
              end: range.end < scanWindow.end ? range.end : scanWindow.end,
            }))
            .filter((range) => range.start < range.end);
    const candidates = new Map<bigint, Record<string, unknown>>();
    let scanRanges: readonly ScannedRange[] = scoped.map((range) => ({
      ...range,
      segment: range.name,
      mapped: true,
    }));
    const mapsOutput = await this.#run(
      operation,
      "omj",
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
    const decodedRows = new Set<bigint>();
    scan: for (let index = 0; index < scanRanges.length; index += 1) {
      const range = scanRanges[index]!;
      let from =
        resumeAfter !== undefined && resumeAfter > range.start
          ? resumeAfter
          : range.start;
      if (from >= range.end) continue;
      for (;;) {
        const hitsOutput = await this.#run(
          operation,
          `/amj${mode === "literal" ? ` ${mnemonic}` : ""} @e:search.in=io.maps,search.flags=false,search.from=${hex(from)},search.to=${hex(range.end)},search.maxhits=${(budget + 1).toString()}`,
          options,
        );
        if (!hitsOutput.ok) return hitsOutput;
        const hits = this.#parse(operation, hitsOutput.value, (text) => {
          const wrapper = parseRadare2Json(text) as { result?: unknown };
          if (!Array.isArray(wrapper.result))
            throw new TypeError(
              "radare2 instruction search reply has no result array",
            );
          return wrapper.result.map((hit: unknown) => ({
            address: BigInt(entryAddress(hit)),
            hit: hit as Record<string, unknown>,
          }));
        });
        if (!hits.ok) return hits;
        let lastReached: bigint | undefined;
        for (const { address, hit } of hits.value) {
          decodedRows.add(address);
          lastReached = address;
          try {
            const size = BigInt(nativeInteger(hit.size, "instruction size"));
            if (size > 0n) lastReached = address + size - 1n;
          } catch {
            lastReached = address;
          }
          if (matchesMnemonic(mnemonicOf(hit))) candidates.set(address, hit);
        }
        if (candidates.size >= budget + 1) {
          const leftOut = [...candidates].sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          )[budget]?.[0];
          const canLower =
            leftOut !== undefined &&
            scanRanges.some((rest, restIndex) => {
              if (restIndex <= index) return false;
              const restFrom =
                resumeAfter !== undefined && resumeAfter > rest.start
                  ? resumeAfter
                  : rest.start;
              return restFrom < rest.end && restFrom < leftOut;
            });
          if (!canLower) break scan;
          break;
        }
        if (hits.value.length < budget + 1) break;
        if (lastReached === undefined) break;
        from = lastReached + 1n;
        if (from >= range.end) break;
      }
    }
    const found = [...candidates].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const truncated = found.length > budget;
    const resumeCandidate = found[budget];
    const examined = truncated ? found.slice(0, budget) : found;
    const matches: Array<Record<string, unknown>> = [];
    try {
      for (const [, hit] of examined) {
        const address = hex(field(hit, "addr"));
        const size = Number(field(hit, "size") ?? 0);
        const disassembly =
          typeof field(hit, "opstr") === "string"
            ? String(field(hit, "opstr")).trim()
            : "";
        const decodedMnemonic = mnemonicOf(hit);
        const operandParts = disassembly.split(/\s+/u).slice(1);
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
              `radare2 returned ${String(bytes.length)} hex characters for a ${String(size)}-byte instruction at ${address}`,
            ),
          );
        matches.push({
          address,
          procedure: null,
          mnemonic: decodedMnemonic,
          operands: operandParts.length > 0 ? [operandParts.join(" ")] : [],
          bytes,
          matched_operand: null,
          matched_scalar: null,
        });
      }
    } catch (cause) {
      return err(new AnalysisOutputError(operation, errorMessage(cause)));
    }
    const decoded = [...decodedRows].sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const first = decoded[0];
    const last = decoded[decoded.length - 1];
    return this.#execution(
      ok({
        matches,
        searched: {
          scope:
            scanWindow === undefined
              ? ("program" as const)
              : ("range" as const),
          ranges:
            scanWindow === undefined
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
          instructions: decoded.length,
          first: first === undefined ? null : hex(first),
          last: last === undefined ? null : hex(last),
        },
        budget: {
          setting: "radare2.search_instructions",
          max_instructions: budget,
        },
        truncated,
        complete: !truncated,
        next_cursor:
          truncated && resumeCandidate !== undefined
            ? `${this.#searchCursorBinding("search_instructions", [
                mnemonic,
                mode,
                caseSensitive ? "1" : "0",
                parameters["procedure"] === undefined
                  ? ""
                  : String(parameters["procedure"]),
                startParameter === undefined ? "" : String(startParameter),
                endParameter === undefined ? "" : String(endParameter),
                limit === undefined ? "" : String(limit),
              ])}:${hex(resumeCandidate[0])}`
            : null,
      }),
      [
        "radare2 instruction search matches analyzed mnemonics (/amj) in each reported mapped range and reads each match's bytes with p8; operand and scalar criteria are not supported, and hits beyond the budget are truncated.",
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
            "type must be a radare2 type name (letters, digits, underscore, dot).",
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
        `tk ${type}`,
        options,
        `Reading the kind of type ${type}`,
      );
      if (!declared.ok) return declared;
      const kind = declared.value.trim();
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
        source: "analysis-database" as const,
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
            `tsj ${type}`,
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
            const value = parseRadare2Json(text) as Record<string, unknown>;
            const layoutAvailable = Array.isArray(value.fields);
            const fields = layoutAvailable
              ? (value.fields as unknown[]).map((field, index) => {
                  const entry = field as Record<string, unknown>;
                  return {
                    ordinal: index,
                    name:
                      typeof entry.name === "string" && entry.name.length > 0
                        ? entry.name
                        : null,
                    offset_bytes: Number(entry.offset ?? 0),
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
          const size = await this.#runBound(
            operation,
            bound.value,
            `tss ${type}`,
            options,
          );
          if (!size.ok) return size;
          const sizeBytes = Number.parseInt(size.value.trim(), 10);
          return this.#execution(
            ok(
              available(kind, {
                size_bytes: Number.isFinite(sizeBytes) ? sizeBytes : null,
                fields: layout.value.fields,
                total_fields: layout.value.fields.length,
                truncated: !layout.value.layoutAvailable,
                limitations: [
                  ...(layout.value.layoutAvailable
                    ? []
                    : [
                        `The installed radare2 did not report this ${kind}'s fields; the layout is unavailable in this reply.`,
                      ]),
                  "radare2 reports the fields and offsets of a struct or union; alignment, packing and bit-field metadata are not reported.",
                ],
              }),
            ),
            [
              "Type identity and kind come from radare2's type database; field layouts follow its C parser.",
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
                throw new TypeError("radare2 returned no enum members");
              return parsed;
            },
          );
          if (!members.ok) return members;
          return this.#execution(
            ok(
              available("enum", {
                members: members.value,
                limitations: [
                  "Enum members come from radare2's type database; the underlying width is not reported.",
                ],
              }),
            ),
            ["Type identity and kind come from radare2's type database."],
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
            const value = parseRadare2Json(text) as Record<string, unknown>;
            return typeof value[type] === "string" ? String(value[type]) : null;
          });
          if (!referenced.ok) return referenced;
          return this.#execution(
            ok(
              available("typedef", {
                referenced_type: referenced.value,
                limitations: [
                  ...(referenced.value === null
                    ? [
                        "radare2 names this a typedef but does not print the type it aliases.",
                      ]
                    : []),
                  "Typedef identity comes from radare2's type database; the underlying layout is not expanded.",
                ],
              }),
            ),
            ["Type identity and kind come from radare2's type database."],
          );
        }
        case "type": {
          const size = await this.#run(
            operation,
            `tss ${type}`,
            options,
            undefined,
            false,
          );
          if (!size.ok) return size;
          const sizeBytes = Number.parseInt(size.value.trim(), 10);
          return this.#execution(
            ok(
              available("scalar", {
                size_bytes: Number.isFinite(sizeBytes) ? sizeBytes : null,
                limitations: [
                  "radare2 names this a built-in type; its size comes from its type database and it has no members.",
                ],
              }),
            ),
            ["Type identity and kind come from radare2's type database."],
          );
        }
        case "":
          return this.#execution(
            ok({
              status: "unavailable" as const,
              reason: `radare2 has no type named ${type}.`,
              id: null,
              name: null,
              kind: "unavailable" as const,
              source: "analysis-database" as const,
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
              limitations: [
                "The type was not found in radare2's type database.",
              ],
            }),
            ["Type lookup is limited to the radare2 type database."],
          );
        default:
          return this.#execution(
            ok(
              available("unsupported", {
                limitations: [
                  `radare2 holds ${type} as a ${kind}, whose layout is not reported.`,
                ],
              }),
            ),
            ["Type identity and kind come from radare2's type database."],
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
    const withoutComments = declarations
      .replace(/\/\*[\s\S]*?\*\//gu, " ")
      .replace(/\/\/[^\n]*/gu, " ");
    if (this.#closing || this.#closed) return err(this.#clientRefusal());
    const declared = new Map<string, Set<"struct" | "union" | "enum">>();
    for (const match of withoutComments.matchAll(
      /(struct|union|enum)\s+([A-Za-z_]\w*)\s*\{/gu,
    )) {
      const name = match[2];
      if (name === undefined) continue;
      const kinds =
        declared.get(name) ?? new Set<"struct" | "union" | "enum">();
      kinds.add((match[1] ?? "struct") as "struct" | "union" | "enum");
      declared.set(name, kinds);
    }
    if (declared.size === 0)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "declarations must define at least one struct, union or enum.",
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

  async #loadDataTypes(
    operation: AnalysisOperation,
    declarations: string,
    names: ReadonlyArray<{
      readonly name: string;
      readonly kinds: readonly ("struct" | "union" | "enum")[];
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
      if (!RADARE2_CARRIED_PATH.test(candidate)) continue;
      try {
        return ok(await mkdtemp(join(candidate, "rea-r2-types-")));
      } catch (cause) {
        failures.push(`${candidate}: ${errorMessage(cause)}`);
      }
    }
    const reason =
      failures.join("; ") ||
      "each candidate path holds characters radare2 cannot carry";
    return err(
      new AnalysisOutputError(
        operation,
        `Could not create a temporary type header directory: ${reason}`,
        {
          userMessage:
            "REA could not find a temporary directory that radare2 can load a type header from.",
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
      readonly kinds: readonly ("struct" | "union" | "enum")[];
    }>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    await writeFile(header, declarations, { mode: 0o600 });
    const loaded = await this.#executeBound(
      operation,
      session,
      `to ${header}`,
      options,
    );
    if (!loaded.ok) return loaded;
    const checkedLoad = this.#requireCommandSuccess(
      operation,
      loaded.value,
      "Loading the type header",
    );
    if (!checkedLoad.ok) {
      this.#sessionEdits.add("type");
      return checkedLoad;
    }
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
      if (!current.ok) return current;
      if (current.value === undefined) continue;
      const size = await this.#runBound(
        operation,
        session,
        `tss ${name}`,
        options,
      );
      if (!size.ok) return size;
      const sizeBytes = Number.parseInt(size.value.trim(), 10);
      types.push({
        id: name,
        name,
        kind: current.value.kind,
        size_bytes: Number.isFinite(sizeBytes) ? sizeBytes : null,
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
        "Types are loaded into the radare2 session with `to` from a private temporary C header; the header is deleted and original executable bytes are unchanged.",
      ],
    );
  }

  async #typeLoaded(
    operation: AnalysisOperation,
    session: BoundSession,
    name: string,
    kinds: readonly ("struct" | "union" | "enum")[],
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
      `tk ${name}`,
      options,
    );
    if (!probedKind.ok) return probedKind;
    if (probedKind.value.completion_status !== "complete")
      return err(
        new AnalysisOutputError(
          operation,
          `Verifying type ${name} did not complete: output or frame limit reached.`,
        ),
      );
    const printedKind = probedKind.value.output.trim();
    if (!/^(struct|union|enum|typedef|type|func)$/u.test(printedKind))
      return ok(undefined);
    return ok(printedKind);
  }

  async #typeDefinition(
    operation: AnalysisOperation,
    session: BoundSession,
    name: string,
    kind: "struct" | "union" | "enum",
    options: ExecutionOptions,
  ): Promise<Result<TypeHeld | undefined, AnalysisError>> {
    const command = kind === "enum" ? `te ${name}` : `tsj ${name}`;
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
      const value = parseRadare2Json(printed) as Record<string, unknown>;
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
    const address = this.#addressSelector(operation, parameters);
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
      "omj",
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
    const unmapped = `radare2 maps ${count === 0 ? "none" : `only ${String(count)}`} of the ${String(length)} requested bytes from ${selectedAddress}; a read past its last mapped byte would return 0xff fill bytes, not artifact bytes.`;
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
          "Bytes come from radare2's virtual-memory view; unmapped or unreadable ranges can be short or absent.",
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
            throw new TypeError("radare2 returned a non-byte value");
          return byte;
        });
        if (chunkBytes.length > chunkLength)
          throw new TypeError("radare2 returned more bytes than requested");
        return chunkBytes;
      });
      if (!parsed.ok) return parsed;
      bytes.push(parsed.value);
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
        "Bytes come from radare2's virtual-memory view; unmapped or unreadable ranges can be short or absent.",
      ],
    );
  }

  async #addressName(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = this.#addressSelector(operation, parameters);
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
        "Names come from radare2's function analysis at the exact requested address.",
      ]);
    const flags = await this.#run(operation, "fj", options, undefined, false);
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
      "Names come from radare2's function analysis or its flag database at the exact requested address.",
    ]);
  }

  async #addressToFileOffset(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, unknown>>,
    options: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const address = this.#addressSelector(operation, parameters);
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
      "The file offset is derived from radare2's section mapping; overlay and uninitialized ranges are not covered.",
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
      "Counts and segment summaries come from radare2 analysis (aaa) and its section view.",
    ]);
  }

  #releasedSessionEdits(held?: readonly string[]): EngineCloseReport | null {
    const edits = held ?? [...this.#sessionEdits];
    return edits.length === 0
      ? null
      : {
          session_edits: {
            status: "discarded",
            scope: "session-analysis-database",
            edits: [...edits],
          },
        };
  }

  unsavedCloseReport(): EngineCloseReport | null {
    return this.#closed
      ? null
      : this.#releasedSessionEdits([
          ...new Set([
            ...(this.#pendingCloseEdits ?? []),
            ...this.#sessionEdits,
          ]),
        ]);
  }

  async close(
    options: Parameters<AnalysisClient["close"]>[0] = {},
  ): Promise<Result<EngineCloseReport | null, AnalysisError>> {
    if (this.#closed) return ok(null);
    if (this.#closing)
      return err(
        new AnalysisInputError("radare2", {
          userMessage: "The radare2 analysis client is closing.",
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
                  "close_radare2_session",
                  `Radare2 cleanup failed: ${errorMessage(cause)}`,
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
              "close_radare2_session",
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
      const released = this.#releasedSessionEdits([
        ...new Set([...heldEdits, ...lateEdits]),
      ]);
      this.#sessionEdits.clear();
      this.#sessionComments.clear();
      this.#pendingCloseFailure = undefined;
      this.#pendingCloseEdits = undefined;
      this.#closed = true;
      return ok(released);
    } finally {
      this.#closing = false;
    }
  }
}
