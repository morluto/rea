import { readdir, realpath, type FileHandle } from "node:fs/promises";
import { posix } from "node:path";
import {
  readFatContainerHeader,
  validateFatSliceIdentity,
} from "../domain/apple/machoContainer.js";
import {
  readBoundedMachoLoadCommandTableHeader,
  validateMachoLoadCommandFraming,
  type MachoBoundedCommandTableFailure,
  type MachoHeaderDeclarations,
} from "../domain/apple/machoLoadCommands.js";
import {
  AnalysisCancelledError,
  cancelledBy,
  carriedReason,
  isAborted,
} from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  RegularFileCleanupFailure,
  regularFileCancellation,
  withOwnedRegularFile,
} from "../filesystem/OwnedRegularFile.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import { NonRegularFileReadError } from "../filesystem/RegularFile.js";
import { errorMessage } from "../kernel/errorMessage.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import {
  MAC_HOPPER_PYTHON_SETTINGS,
  type DoctorCheck,
} from "../ports/DoctorProviderInspection.js";
import {
  execFileOutputFailure,
  type execFileOutput,
} from "../process/ExecFileOutput.js";

/**
 * Hopper on macOS embeds no Python. It runs REA's bridge bootstrap with the
 * library named by its `PythonPath` user default, or with a framework it finds
 * itself. Without one, Hopper logs "Cannot execute Python script" and REA only
 * observes a startup timeout (#7954).
 *
 * These are the framework roots observed or reported for Hopper 6.6.2. They do
 * not establish Hopper's full search order, so the interpreter it will load
 * stays unknown.
 */
const frameworkRoots = (developerDirectory: string | undefined) => [
  { root: "/Library/Frameworks/Python.framework", library: "Python" },
  { root: "/usr/local/Frameworks/Python.framework", library: "Python" },
  ...(developerDirectory === undefined
    ? []
    : [
        {
          root: posix.join(
            developerDirectory,
            "Library/Frameworks/Python3.framework",
          ),
          library: "Python3",
        },
      ]),
];

const ARM64 = 0x0100000c;
const X86_64 = 0x01000007;
/** Magic, count and the largest fat table that the shared parser admits. */
const HEADER_BYTES = 8 + 128 * 32;
/** A slice's header and first load commands; framing reads further windows. */
const SLICE_PREFIX_BYTES = 4096;

/**
 * What a candidate's Mach-O structure establishes: a complete header and
 * load-command framing for a slice this host loads. A compatible image is not
 * proof that Hopper loads Python from it: Hopper 6.6.2 accepted a Python
 * executable and refused a compatible library that is not Python.
 */
type MacHopperImage =
  | { readonly state: "compatible" }
  | { readonly state: "incompatible"; readonly reason: string }
  | { readonly state: "missing" }
  | { readonly state: "unknown"; readonly reason: string };

type ResolvedPath =
  | { readonly state: "resolved"; readonly path: string }
  | { readonly state: "unknown"; readonly reason: string };

type DirectoryListing =
  | { readonly state: "listed"; readonly entries: readonly string[] }
  | { readonly state: "missing" }
  | { readonly state: "unknown"; readonly reason: string };

/** Read-only host access for {@link inspectMacHopperPython}. */
export interface MacHopperPythonHost {
  readonly run: (
    command: string,
    arguments_: readonly string[],
  ) => Promise<{ readonly stdout: string }>;
  /** The filesystem identity of a selected launcher. */
  readonly resolvePath: (path: string) => Promise<ResolvedPath>;
  /** The slices Hopper loads, from the hardware and Hopper's executable. */
  readonly hostCpus: (
    hopperExecutable: string | undefined,
  ) => Promise<HostCpus>;
  readonly image: (path: string, host: HostCpus) => Promise<MacHopperImage>;
  readonly listDirectory: (path: string) => Promise<DirectoryListing>;
}

type PythonPath =
  | { readonly state: "unset" }
  | {
      readonly state: "set";
      readonly path: string;
      readonly image: MacHopperImage;
    }
  | { readonly state: "unknown"; readonly reason: string };

interface FrameworkFacts {
  readonly frameworks: readonly string[];
  readonly rejected: readonly UnusablePath[];
  readonly unreadable: readonly UnusablePath[];
}

interface UnusablePath {
  readonly path: string;
  readonly reason: string;
}

/** Only these errors confirm that a probed path does not exist. */
const isAbsent = (cause: unknown): boolean => {
  const code = cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * Only {@link MAC_HOPPER_PYTHON_SETTINGS} are inherited. Unrelated caller
 * settings are not, so a malformed one cannot stop the probe.
 */
const commandEnvironment = (
  environment: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv => {
  const selected: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  for (const name of MAC_HOPPER_PYTHON_SETTINGS) {
    const value = environment[name];
    if (value !== undefined && value !== "" && !value.includes("\0"))
      selected[name] = value;
  }
  return selected;
};

/** The slices a Hopper on this host loads, as far as the probe established. */
export interface HostCpus {
  readonly label: string;
  readonly loadable: readonly number[];
  /** Slices that may or may not load; {@link undeterminedReason} says why. */
  readonly undetermined: readonly number[];
  readonly undeterminedReason?: string;
}

type Hardware = "apple_silicon" | "intel" | "unknown";

const INTEL: HostCpus = {
  label: "Intel x86_64",
  loadable: [X86_64],
  undetermined: [],
};

/**
 * An arm64 REA establishes Apple silicon. An x64 REA runs on an Intel Mac or
 * under Rosetta, and only the hardware tells them apart: Apple silicon
 * reports `hw.optional.arm64` as 1, also to a translated process.
 */
const readHardware = async (
  architecture: NodeJS.Architecture,
  run: MacHopperPythonHost["run"],
): Promise<Hardware> => {
  if (architecture === "arm64") return "apple_silicon";
  try {
    const value = (
      await run("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"])
    ).stdout.trim();
    if (value === "1") return "apple_silicon";
    if (value === "0") return "intel";
  } catch (cause: unknown) {
    const failure = execFileOutputFailure(cause);
    if (failure === undefined) throw cause;
    // Intel Macs do not define the key.
    if (/unknown oid/u.test(failure.stderr)) return "intel";
  }
  return "unknown";
};

/**
 * Doctor starts Hopper through LaunchServices (`open -a`), which runs the
 * application's own executable natively unless it has no arm64 slice or the
 * user chose "Open using Rosetta". That choice is not observed, so on Apple
 * silicon an x86_64-only candidate stays undetermined.
 */
const hostCpusFor = (
  hardware: Hardware,
  architecture: NodeJS.Architecture,
  hopper: readonly number[] | undefined,
): HostCpus => {
  if (hardware === "intel") return INTEL;
  if (hardware === "unknown")
    return {
      label: `${architecture}, hardware not established`,
      loadable: [],
      undetermined: [ARM64, X86_64],
      undeterminedReason:
        "the hardware and Hopper's launch architecture are not established",
    };
  if (
    hopper !== undefined &&
    hopper.includes(X86_64) &&
    !hopper.includes(ARM64)
  )
    return {
      label: "Apple silicon, x86_64-only Hopper under Rosetta",
      loadable: [X86_64],
      undetermined: [],
    };
  return {
    label:
      hopper === undefined || hopper.length === 0
        ? "Apple silicon, Hopper's architectures not read"
        : "Apple silicon, native Hopper",
    loadable: [ARM64],
    undetermined: [X86_64],
    undeterminedReason:
      "Hopper loads an x86_64-only image only when it opens using Rosetta, which doctor does not observe",
  };
};

const BOTH_CPUS = [ARM64, X86_64] as const;

/** Positional reads that observe cancellation between chunks. */
type ImageReader = (
  handle: FileHandle,
  position: number,
  length: number,
) => Promise<Buffer>;

type ThinImageFailure = MachoBoundedCommandTableFailure;

/**
 * A thin image's CPU identity once its header, command table and framing hold.
 * The shared bounded admission caps the command table the framing walks.
 */
const readThinImage = async (
  read: ImageReader,
  handle: FileHandle,
  offset: number,
  size: number,
  prefix?: Uint8Array,
): Promise<
  Result<MachoHeaderDeclarations["identity"] | null, ThinImageFailure>
> => {
  const bytes =
    prefix ?? (await read(handle, offset, Math.min(SLICE_PREFIX_BYTES, size)));
  const table = readBoundedMachoLoadCommandTableHeader(bytes, size);
  if (!table.ok) return table;
  if (table.value === null) return ok(null);
  const framed = await validateMachoLoadCommandFraming(table.value, {
    prefix: bytes,
    fileSize: size,
    readWindow: (at, length) => read(handle, offset + at, length),
  });
  return framed.ok
    ? ok(table.value.identity)
    : err({ kind: "malformed", message: framed.error });
};

type SliceFact =
  | { readonly state: "complete"; readonly cpuType: number }
  | {
      readonly state: "unusable";
      readonly reason: string;
      /** A work limit stopped the check, so validity is not established. */
      readonly limited: boolean;
    };

type ImageStructure =
  | { readonly kind: "slices"; readonly slices: readonly SliceFact[] }
  | { readonly kind: "settled"; readonly image: MacHopperImage };

const thinFailure = (failure: ThinImageFailure): MacHopperImage =>
  failure.kind === "limit"
    ? { state: "unknown", reason: failure.message }
    : { state: "incompatible", reason: failure.message };

/** Each declared slice of a relevant CPU type, checked as a complete image. */
const readSlices = async (
  read: ImageReader,
  handle: FileHandle,
  fileSize: number,
  relevant: readonly number[],
): Promise<ImageStructure> => {
  const prefix = await read(handle, 0, Math.min(HEADER_BYTES, fileSize));
  const fat = readFatContainerHeader(prefix, fileSize);
  if (fat.state === "malformed" || fat.state === "truncated")
    return {
      kind: "settled",
      image: { state: "incompatible", reason: fat.reason },
    };
  if (fat.state === "needs-data")
    return {
      kind: "settled",
      image: { state: "unknown", reason: "the FAT table was not fully read" },
    };
  if (fat.state === "not-fat") {
    const thin = await readThinImage(read, handle, 0, fileSize, prefix);
    if (!thin.ok) return { kind: "settled", image: thinFailure(thin.error) };
    return thin.value === null
      ? {
          kind: "settled",
          image: { state: "incompatible", reason: "not a Mach-O image" },
        }
      : {
          kind: "slices",
          slices: [{ state: "complete", cpuType: thin.value.cpuType }],
        };
  }
  const slices: SliceFact[] = [];
  for (const [index, slice] of fat.slices.entries()) {
    if (!relevant.includes(slice.cpuType)) continue;
    const issue = fat.rangeIssues[index] ?? null;
    if (issue !== null) {
      slices.push({ state: "unusable", reason: issue.detail, limited: false });
      continue;
    }
    const thin = await readThinImage(read, handle, slice.offset, slice.size);
    if (!thin.ok) {
      slices.push({
        state: "unusable",
        reason: `slice ${index}: ${thin.error.message}`,
        limited: thin.error.kind === "limit",
      });
      continue;
    }
    if (thin.value === null) {
      slices.push({
        state: "unusable",
        reason: `slice ${index} does not contain a Mach-O image`,
        limited: false,
      });
      continue;
    }
    const mismatch = validateFatSliceIdentity(slice, thin.value);
    slices.push(
      mismatch === null
        ? { state: "complete", cpuType: thin.value.cpuType }
        : { state: "unusable", reason: mismatch, limited: false },
    );
  }
  return { kind: "slices", slices };
};

const completeCpuTypes = (slices: readonly SliceFact[]): readonly number[] =>
  slices.flatMap((slice) =>
    slice.state === "complete" ? [slice.cpuType] : [],
  );

const classifyImage = (
  structure: ImageStructure,
  host: HostCpus,
): MacHopperImage => {
  if (structure.kind === "settled") return structure.image;
  const { slices } = structure;
  const complete = completeCpuTypes(slices);
  if (complete.some((cpuType) => host.loadable.includes(cpuType)))
    return { state: "compatible" };
  if (complete.some((cpuType) => host.undetermined.includes(cpuType)))
    return {
      state: "unknown",
      reason: `no slice this host (${host.label}) certainly loads: ${host.undeterminedReason ?? "its loadability is not established"}`,
    };
  const limited = slices.find(
    (slice) => slice.state === "unusable" && slice.limited,
  );
  if (limited?.state === "unusable")
    return { state: "unknown", reason: limited.reason };
  const unusable = slices.find((slice) => slice.state === "unusable");
  return {
    state: "incompatible",
    reason:
      unusable?.state === "unusable"
        ? unusable.reason
        : `no Mach-O slice for this host (${host.label})`,
  };
};

/** Compose the read-only host that doctor uses on macOS. */
export const createMacHopperPythonHost = (options: {
  readonly run: typeof execFileOutput;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly architecture: NodeJS.Architecture;
  readonly resourceScope: RetainedResourceScope;
  readonly signal?: AbortSignal;
}): MacHopperPythonHost => {
  const env = commandEnvironment(options.environment);
  const run: MacHopperPythonHost["run"] = (command, arguments_) =>
    options.run(command, arguments_, { env });
  const { signal } = options;
  const read: ImageReader = (handle, position, length) =>
    readFileHandleRange(handle, position, length, () => {
      if (isAborted(signal)) throw cancelledBy("doctor", signal);
    });
  let hardware: Promise<Hardware> | undefined;

  // Files are read concurrently. Admitting each read to the probe scope makes
  // its close wait for every peer, so a close that fails after another read
  // rejected is retried and reported by that close.
  const readStructure = (
    path: string,
    relevant: readonly number[],
  ): Promise<ImageStructure> =>
    options.resourceScope.run(async () => {
      try {
        return await withOwnedRegularFile(
          path,
          {
            ...(signal === undefined ? {} : { signal }),
            retainFailedClose: (owner) =>
              options.resourceScope.retain(owner, path),
          },
          ({ handle, initial }) =>
            readSlices(read, handle, initial.size, relevant),
        );
      } catch (cause: unknown) {
        // Doctor recognizes only its own cancellation, so a file read's
        // cancellation keeps the caller's reason across this boundary.
        const cancellation = regularFileCancellation(cause);
        if (cancellation !== undefined)
          throw cancelledBy("doctor", carriedReason(cancellation.reason), {
            ...(cause instanceof RegularFileCleanupFailure
              ? {
                  cleanup: {
                    reason: errorMessage(cause.cleanupCause),
                    resources: [path],
                  },
                }
              : {}),
            diagnostics: { hopper_python: { image: path } },
          });
        throw cause;
      }
    });

  /** Only cancellation and retained cleanup failures stop the probe. */
  const settles = (cause: unknown): boolean =>
    cause instanceof AnalysisCancelledError ||
    cause instanceof RegularFileCleanupFailure;

  return {
    run,
    resolvePath: async (path) => {
      try {
        return { state: "resolved", path: await realpath(path) };
      } catch (cause: unknown) {
        return { state: "unknown", reason: errorMessage(cause) };
      }
    },
    hostCpus: async (hopperExecutable) => {
      const observed = await (hardware ??= readHardware(
        options.architecture,
        run,
      ));
      if (observed !== "apple_silicon" || hopperExecutable === undefined)
        return hostCpusFor(observed, options.architecture, undefined);
      let hopper: readonly number[] | undefined;
      try {
        const structure = await readStructure(hopperExecutable, BOTH_CPUS);
        hopper =
          structure.kind === "slices"
            ? completeCpuTypes(structure.slices)
            : undefined;
      } catch (cause: unknown) {
        if (settles(cause)) throw cause;
        hopper = undefined;
      }
      return hostCpusFor(observed, options.architecture, hopper);
    },
    image: async (path, host) => {
      try {
        return classifyImage(
          await readStructure(path, [...host.loadable, ...host.undetermined]),
          host,
        );
      } catch (cause: unknown) {
        if (settles(cause)) throw cause;
        if (isAbsent(cause)) return { state: "missing" };
        return cause instanceof NonRegularFileReadError
          ? { state: "incompatible", reason: "not a regular file" }
          : { state: "unknown", reason: errorMessage(cause) };
      }
    },
    listDirectory: async (path) => {
      try {
        return { state: "listed", entries: await readdir(path) };
      } catch (cause: unknown) {
        return isAbsent(cause)
          ? { state: "missing" }
          : { state: "unknown", reason: errorMessage(cause) };
      }
    },
  };
};

/** Command output, or undefined when the command itself reported a failure. */
const commandOutput = async (
  host: MacHopperPythonHost,
  command: string,
  arguments_: readonly string[],
): Promise<string | undefined> => {
  try {
    const output = (await host.run(command, arguments_)).stdout.trim();
    return output === "" ? undefined : output;
  } catch (cause: unknown) {
    if (execFileOutputFailure(cause) === undefined) throw cause;
    return undefined;
  }
};

/** `<bundle>.app` that contains a `Contents/MacOS` launcher, if any. */
const appBundleOf = (launcherPath: string): string | undefined => {
  const index = launcherPath.lastIndexOf("/Contents/MacOS/");
  if (index < 0) return undefined;
  const bundle = launcherPath.slice(0, index);
  // Hopper discovery accepts renamed bundles case-insensitively (`Hopper*.APP`).
  return bundle.toLowerCase().endsWith(".app") ? bundle : undefined;
};

type BundleIdentity =
  | {
      readonly state: "known";
      readonly identifier: string;
      /** The executable LaunchServices starts, when its Info.plist names one. */
      readonly executable: string | undefined;
    }
  | { readonly state: "unknown"; readonly reason: string };

/** Runtime launches the file behind an alias, so identify that file's bundle. */
const readBundleIdentity = async (
  host: MacHopperPythonHost,
  launcherPath: string,
): Promise<BundleIdentity> => {
  const resolved = await host.resolvePath(launcherPath);
  if (resolved.state === "unknown")
    return {
      state: "unknown",
      reason: `The Hopper launcher could not be resolved: ${resolved.reason}`,
    };
  const bundle = appBundleOf(resolved.path);
  if (bundle === undefined)
    return {
      state: "unknown",
      reason:
        "The Hopper launcher is not inside an application bundle, so its preferences domain is unknown.",
    };
  const info = posix.join(bundle, "Contents/Info");
  const [identifier, executable] = await Promise.all([
    commandOutput(host, "/usr/bin/defaults", [
      "read",
      info,
      "CFBundleIdentifier",
    ]),
    commandOutput(host, "/usr/bin/defaults", [
      "read",
      info,
      "CFBundleExecutable",
    ]),
  ]);
  return identifier === undefined
    ? {
        state: "unknown",
        reason:
          "The Hopper bundle identifier could not be read from its Info.plist.",
      }
    : {
        state: "known",
        identifier,
        executable:
          executable === undefined || executable.includes("/")
            ? undefined
            : posix.join(bundle, "Contents/MacOS", executable),
      };
};

const readPythonPath = async (
  host: MacHopperPythonHost,
  bundle: BundleIdentity,
  cpus: HostCpus,
): Promise<PythonPath> => {
  if (bundle.state === "unknown") return bundle;
  try {
    const { stdout } = await host.run("/usr/bin/defaults", [
      "read",
      bundle.identifier,
      "PythonPath",
    ]);
    // `defaults read` prints a string value unchanged plus one newline. Only
    // that newline is framing: trimming more would inspect a path other than
    // the stored one that Hopper reads.
    const path = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
    if (path === "") return { state: "unset" };
    if (!posix.isAbsolute(path))
      return {
        state: "set",
        path,
        image: {
          state: "unknown",
          reason: "PythonPath must be an absolute path",
        },
      };
    return { state: "set", path, image: await host.image(path, cpus) };
  } catch (cause: unknown) {
    const failure = execFileOutputFailure(cause);
    if (failure === undefined) throw cause;
    // `defaults read` exits 1 and names the missing pair when it is unset.
    if (failure.code === 1 && /does not exist/u.test(failure.stderr))
      return { state: "unset" };
    return {
      state: "unknown",
      reason: `defaults read ${bundle.identifier} PythonPath failed: ${failure.stderr.trim() || String(failure.code)}`,
    };
  }
};

const readFrameworkRoot = async (
  host: MacHopperPythonHost,
  { root, library }: { readonly root: string; readonly library: string },
  cpus: HostCpus,
): Promise<FrameworkFacts> => {
  const versions = posix.join(root, "Versions");
  const listing = await host.listDirectory(versions);
  if (listing.state !== "listed")
    return {
      frameworks: [],
      rejected: [],
      unreadable:
        listing.state === "missing"
          ? []
          : [{ path: versions, reason: listing.reason }],
    };
  const frameworks: string[] = [];
  const rejected: { path: string; reason: string }[] = [];
  const unreadable: { path: string; reason: string }[] = [];
  // Each root opens one candidate at a time.
  for (const version of [...listing.entries].sort()) {
    if (version === "Current") continue;
    const path = posix.join(versions, version, library);
    const image = await host.image(path, cpus);
    if (image.state === "compatible") frameworks.push(path);
    else if (image.state === "incompatible")
      rejected.push({ path, reason: image.reason });
    else if (image.state === "unknown")
      unreadable.push({ path, reason: image.reason });
  }
  return { frameworks, rejected, unreadable };
};

const pythonPathDetails = (pythonPath: PythonPath) =>
  pythonPath.state === "set"
    ? {
        state: "set",
        path: pythonPath.path,
        image: pythonPath.image.state,
        ...("reason" in pythonPath.image
          ? { reason: pythonPath.image.reason }
          : {}),
      }
    : { ...pythonPath };

/** Observe Hopper's Python configuration without launching Hopper. */
export const inspectMacHopperPython = async (
  host: MacHopperPythonHost,
  launcherPath: string,
): Promise<DoctorCheck> => {
  const [bundle, developerDirectory] = await Promise.all([
    readBundleIdentity(host, launcherPath),
    commandOutput(host, "/usr/bin/xcode-select", ["-p"]),
  ]);
  const roots = frameworkRoots(developerDirectory);
  const cpus = await host.hostCpus(
    bundle.state === "known" ? bundle.executable : undefined,
  );
  const [pythonPath, rootFacts] = await Promise.all([
    readPythonPath(host, bundle, cpus),
    Promise.all(roots.map((root) => readFrameworkRoot(host, root, cpus))),
  ]);
  return projectCheck(bundle, pythonPath, cpus, {
    searchedRoots: roots.map(({ root }) => root),
    frameworks: rootFacts.flatMap(({ frameworks }) => frameworks),
    rejected: rootFacts.flatMap(({ rejected }) => rejected),
    unreadable: rootFacts.flatMap(({ unreadable }) => unreadable),
  });
};

/** Decide the `hopper-python` doctor check from observed facts. */
const projectCheck = (
  bundle: BundleIdentity,
  pythonPath: PythonPath,
  cpus: HostCpus,
  facts: FrameworkFacts & { readonly searchedRoots: readonly string[] },
): DoctorCheck => {
  const domain =
    bundle.state === "known" ? bundle.identifier : "<Hopper bundle identifier>";
  const setPythonPath = `Quit Hopper, then point its PythonPath default at an installed Python framework library, for example: defaults write ${domain} PythonPath /Library/Frameworks/Python.framework/Versions/<version>/Python. Then rerun rea doctor --provider hopper.`;
  const check = (
    result: Omit<DoctorCheck, "name" | "details">,
  ): DoctorCheck => ({
    name: "hopper-python",
    ...result,
    details: {
      scope: "hopper_python_default_and_framework_roots",
      hopper_interpreter: "unknown",
      bundle_identifier: bundle.state === "known" ? bundle.identifier : null,
      host: cpus.label,
      python_path: pythonPathDetails(pythonPath),
      searched_roots: [...facts.searchedRoots],
      frameworks: [...facts.frameworks],
      rejected: facts.rejected.map((entry) => ({ ...entry })),
      unreadable: facts.unreadable.map((entry) => ({ ...entry })),
    },
  });

  // An unread PythonPath could hide a broken override, so frameworks found
  // elsewhere cannot settle readiness.
  if (pythonPath.state === "unknown")
    return check({
      ok: false,
      classification: "unknown",
      detail: `Hopper's PythonPath default could not be read: ${pythonPath.reason}`,
      remediation: `Resolve the reported reason, or select Hopper's application launcher with HOPPER_LAUNCHER_PATH, then rerun rea doctor --provider hopper.`,
    });
  if (pythonPath.state === "set") {
    const { image } = pythonPath;
    // Quote a value whose surrounding whitespace would otherwise be invisible.
    const path =
      pythonPath.path.trim() === pythonPath.path
        ? pythonPath.path
        : JSON.stringify(pythonPath.path);
    switch (image.state) {
      case "compatible":
        // Mach-O structure cannot establish that Hopper loads Python from the file.
        return check({
          ok: true,
          classification: "unknown",
          detail: `PythonPath=${path} is a compatible image; whether Hopper loads Python from it is not observed`,
        });
      case "missing":
      case "incompatible":
        return check({
          ok: false,
          classification: "config_drift",
          detail:
            image.state === "missing"
              ? `PythonPath does not name an existing file: ${path}`
              : `PythonPath does not name a loadable image: ${path} (${image.reason})`,
          remediation: `Hopper loads no Python from this setting and does not fall back, so REA's bridge bootstrap will not run ("Cannot execute Python script"). ${setPythonPath} To let Hopper choose a framework instead, run: defaults delete ${domain} PythonPath.`,
        });
      case "unknown":
        return check({
          ok: false,
          classification: "unknown",
          detail: `PythonPath ${path} could not be checked: ${image.reason}`,
          remediation: `Resolve the reported reason, for example by checking that this account can read ${path} or by pointing PythonPath at an image with a slice for this host, then rerun rea doctor --provider hopper.`,
        });
    }
  }
  if (facts.frameworks.length > 0)
    return check({
      ok: true,
      classification: "unknown",
      detail: `PythonPath unset; compatible framework candidates: ${facts.frameworks.join(", ")}; which one Hopper loads is not observed`,
    });
  const unchecked =
    facts.unreadable.length === 0
      ? ""
      : `; could not check ${facts.unreadable.map(({ path }) => path).join(", ")}`;
  return check({
    ok: false,
    classification: "unknown",
    detail: `PythonPath unset; no compatible Python framework found under ${facts.searchedRoots.join(", ")}${unchecked}`,
    remediation: `Hopper embeds no Python and may then fail to run REA's bridge bootstrap ("Cannot execute Python script" or "Python is Unavailable"). Hopper's own search beyond these roots is not observed. ${setPythonPath}`,
  });
};
