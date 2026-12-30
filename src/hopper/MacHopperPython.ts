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
const HEADER_BYTES = 8 + 128 * 32;
const SLICE_PREFIX_BYTES = 4096;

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

export interface MacHopperPythonHost {
  readonly run: (
    command: string,
    arguments_: readonly string[],
  ) => Promise<{ readonly stdout: string }>;
  readonly resolvePath: (path: string) => Promise<ResolvedPath>;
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

const isAbsent = (cause: unknown): boolean => {
  const code = cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
};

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

export interface HostCpus {
  readonly label: string;
  readonly loadable: readonly number[];
  readonly undetermined: readonly number[];
  readonly undeterminedReason?: string;
}

type Hardware = "apple_silicon" | "intel" | "unknown";

const INTEL: HostCpus = {
  label: "Intel x86_64",
  loadable: [X86_64],
  undetermined: [],
};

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
    if (/unknown oid/u.test(failure.stderr)) return "intel";
  }
  return "unknown";
};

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

type ImageReader = (
  handle: FileHandle,
  position: number,
  length: number,
) => Promise<Buffer>;

type ThinImageFailure = MachoBoundedCommandTableFailure;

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
      readonly limited: boolean;
    };

type ImageStructure =
  | { readonly kind: "slices"; readonly slices: readonly SliceFact[] }
  | { readonly kind: "settled"; readonly image: MacHopperImage };

const thinFailure = (failure: ThinImageFailure): MacHopperImage =>
  failure.kind === "limit"
    ? { state: "unknown", reason: failure.message }
    : { state: "incompatible", reason: failure.message };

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

  const readStructure = (
    path: string,
    relevant: readonly number[],
  ): Promise<ImageStructure> =>
    options.resourceScope.run(
      async () => {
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
      },
      signal,
      (reason) => {
        throw cancelledBy("doctor", carriedReason(reason), {
          diagnostics: { hopper_python: { image: path } },
        });
      },
    );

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

const appBundleOf = (launcherPath: string): string | undefined => {
  const index = launcherPath.lastIndexOf("/Contents/MacOS/");
  if (index < 0) return undefined;
  const bundle = launcherPath.slice(0, index);
  return bundle.toLowerCase().endsWith(".app") ? bundle : undefined;
};

type BundleIdentity =
  | {
      readonly state: "known";
      readonly identifier: string;
      readonly executable: string | undefined;
    }
  | { readonly state: "unknown"; readonly reason: string };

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
    if (
      failure.code === 1 &&
      [
        `(${bundle.identifier}, PythonPath) does not exist`,
        `Could not find key 'PythonPath' in domain '${bundle.identifier}'`,
        `Domain '${bundle.identifier}' not found`,
      ].some((message) => failure.stderr.includes(message))
    )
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

  if (pythonPath.state === "unknown")
    return check({
      ok: false,
      classification: "unknown",
      detail: `Hopper's PythonPath default could not be read: ${pythonPath.reason}`,
      remediation: `Resolve the reported reason, or select Hopper's application launcher with HOPPER_LAUNCHER_PATH, then rerun rea doctor --provider hopper.`,
    });
  if (pythonPath.state === "set") {
    const { image } = pythonPath;
    const path =
      pythonPath.path.trim() === pythonPath.path
        ? pythonPath.path
        : JSON.stringify(pythonPath.path);
    switch (image.state) {
      case "compatible":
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
