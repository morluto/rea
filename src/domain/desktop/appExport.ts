import { parentPath } from "../inventoryParentPath.js";
import type { DownloadInstall } from "./appDownloadInstall.js";
import {
  desktopViewPolicy,
  type DesktopViewPolicyInput,
} from "./desktopViewPolicy.js";
import {
  INSTALL_SCRIPT,
  type ExportAptSource,
  type ExportPackageFile,
} from "./appExportInstall.js";
import {
  downloadDeclarations,
  downloadKind,
  installName,
  installNotes,
  installs,
} from "./appExportInstallText.js";
import {
  PYTHON_DATA_HOOKS,
  renderPythonHelpers,
  PYTHON_IMPORTS,
  PYTHON_MODULE_NAMES,
  PYTHON_READY_CHECK,
  PYTHON_WITHHELD_DATA_HOOKS,
  ownlessBody,
} from "./appExportPython.js";
import {
  withheldNotes,
  withheldSettingsClass,
  withheldToml,
} from "./appExportWithheld.js";
import type { WithheldFile } from "./appWithheld.js";
import {
  leftOutFiles,
  unownedReadmeNotes,
  type RuntimeSeeds,
} from "./appExportUnowned.js";
import type { DesktopApplicationCapture } from "./desktopCapture.js";
import type { DesktopApplicationState } from "./desktopState.js";
import { isWithinAny } from "./desktopStateDiff.js";
import { SQLITE_SIDECARS } from "./stateFormats.js";
import { SEED_HOME } from "./hostIdentity.js";
import {
  capturedFileUrl,
  type EmbeddedSeedArgument,
  type LaunchDocument,
  type TraversingSeedPath,
} from "./seedDocument.js";
import { posix } from "node:path";
import { relativeHomePath, roleFacts, stateDirectoryOf } from "./stateRoles.js";
import { shellQuote } from "./shellQuote.js";

export const DESKTOP_EXPORT_FRAMEWORK_VERSION = "0.9.1485";

export interface DesktopAppExportPlan {
  readonly viewPolicy?: DesktopViewPolicyInput | undefined;
  readonly name: string;
  readonly className: string;
  readonly title: string;
  readonly aptPackage: string;
  readonly aptRelease: string | null;
  readonly packageVersion: string | null;
  readonly libraryPackages: readonly string[];
  readonly aptSources: readonly ExportAptSource[];
  readonly architectures: readonly string[];
  readonly packageFile: ExportPackageFile | null;
  readonly download?: DownloadInstall;
  readonly executablePackage?: string;
  readonly extraPackages?: readonly string[];
  readonly electron: boolean;
  readonly command: readonly string[];
  readonly opens: LaunchDocument;
  readonly windowClass: string;
  readonly paths: readonly string[];
  readonly relaunchOnReset?: boolean;
  readonly capturedHome: string;
  readonly seedCheckpoint: string;
  readonly syntheticSeed: boolean;
  readonly seedFiles: readonly string[];
  readonly textSeeds: readonly string[];
  readonly seedModes: Readonly<Record<string, number>>;
  readonly stateAliases?: readonly {
    readonly alias: string;
    readonly target: string;
    /**
     * Whether the selected path is a directory. Captures written before kind
     * was recorded leave this unknown; the helper must not invent a directory.
     */
    readonly kind: "file" | "directory" | "unknown";
  }[];
  readonly unseededFiles: readonly string[];
  readonly leftOutLocks: readonly string[];
  readonly unownedFolders: readonly string[];
  readonly runtimeSeeds: readonly RuntimeSeeds[];
  readonly dconf: string;
  readonly captureEvidenceId: string;
  /** Files withheld from the seed as sign-in or licence state, each a secret setting a deploy takes from the environment. */
  readonly withheld?: readonly WithheldFile[];
  readonly consentedFiles?: readonly string[];
}

const REVERSE_DNS = /^[a-z][\w-]*(?:\.[a-z][\w-]*)+\.([^.]+)$/iu;
const TRAILING_VERSION = /(?<=.)[-_]\d+(?:\.\d+)*$/u;

export const environmentName = (
  source: string,
  accepted: (name: string) => boolean,
): string => {
  const name =
    (REVERSE_DNS.exec(source)?.[1] ?? source.replace(TRAILING_VERSION, ""))
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+/u, "")
      .slice(0, 48)
      .replace(/-+$/u, "") || "app";
  return accepted(name) ? name : `app-${name}`;
};

const TAKEN_NAMES = new Set(["None", "True", "False", ...PYTHON_MODULE_NAMES]);

export const className = (name: string): string => {
  const candidate =
    name
      .split("-")
      .map((part) =>
        part.length === 0 ? "" : `${part[0]?.toUpperCase()}${part.slice(1)}`,
      )
      .join("")
      .replace(/^(?=\d)/u, "App") || "App";
  return TAKEN_NAMES.has(candidate) ? `${candidate}App` : candidate;
};

/** The class module's file; the framework imports it under its stem, which must not shadow another module. */
export const appModuleFile = (name: string): string =>
  `${name.replaceAll("-", "_")}_app.py`;

const SHARED_FOLDERS = new Set([
  "",
  ".config",
  ".local",
  ".local/share",
  ".local/state",
  ".cache",
]);

export const ownedPaths = (
  stateFiles: readonly string[],
  documents: readonly string[],
  stateDirectories: readonly string[],
): readonly string[] => {
  const folders = new Set<string>();
  const owner = (file: string, folder: string) =>
    SHARED_FOLDERS.has(folder) ? file : folder;
  for (const file of stateFiles)
    folders.add(
      owner(file, stateDirectoryOf(file, stateDirectories) ?? parentPath(file)),
    );
  for (const file of documents) folders.add(owner(file, parentPath(file)));
  const sorted = [...folders].filter((folder) => folder.length > 0).sort();
  // Only slash boundaries can end an owning ancestor. Keep lexical output
  // order even when an unrelated sibling sorts before the first descendant.
  return sorted.filter((folder) => {
    for (
      let at = folder.indexOf("/");
      at !== -1;
      at = folder.indexOf("/", at + 1)
    ) {
      if (at > 0 && folder[at - 1] !== "/" && folders.has(folder.slice(0, at)))
        return false;
      if (at + 1 < folder.length && folders.has(folder.slice(0, at + 1)))
        return false;
    }
    return true;
  });
};

const replaySegments = (path: string): string[] =>
  path.split("/").filter((part) => part !== "" && part !== ".");

const portableRelative = (path: string): string | null => {
  const parts = replaySegments(path);
  return parts.includes("..") ? null : parts.join("/");
};

export const capturedHomePlan = (capture: DesktopApplicationCapture) => {
  const { home } = capture.host;
  const relative = (path: string) =>
    path === home ? "" : relativeHomePath(path, home);
  const portable = (path: string) => {
    const name = relative(path);
    return name === null ? null : portableRelative(name);
  };
  const replayName = (logical: string, physical: string) =>
    portable(logical) ??
    (relative(logical) === null ? null : portable(physical));
  const logical = capture.application.state_directories;
  const walked = capture.state.state_directories ?? [];
  const renamed = (walked.length === logical.length ? walked : []).flatMap(
    (physical, index) => {
      const path = logical[index]?.path;
      return path === undefined
        ? []
        : [{ physical, logical: path, target: replayName(path, physical) }];
    },
  );
  const selections = [...(capture.state.selected_paths ?? [])];
  const stateTargets = new Map<string, string>();
  for (const { physical, target } of renamed)
    if (target !== null && !stateTargets.has(physical))
      stateTargets.set(physical, target);
  const stateAliases = capturedStateAliases(selections, stateTargets, portable);
  const aliasPaths = new Map<string, CapturedStateAlias>();
  // Stable longest-first lookup used the first mapping for identical aliases.
  for (const entry of stateAliases)
    if (!aliasPaths.has(entry.alias)) aliasPaths.set(entry.alias, entry);
  const selectedSpelling = (path: string) => {
    const match = aliasPaths.get(path) ?? parentAlias(aliasPaths, path);
    return match === undefined
      ? path
      : match.target + path.slice(match.alias.length);
  };
  const recorded = [
    ...(capture.state.content_roots ?? []),
    ...(capture.state.state_directories ?? []),
    ...logical.map((entry) => entry.path),
    ...selections.flatMap(({ path, physical }) => [path, physical]),
  ];
  const directories = new Set<string>();
  for (const selected of selections)
    if (selected.kind === "directory") {
      directories.add(selected.path);
      directories.add(selected.physical);
    }
  for (const checkpoint of capture.state.checkpoints ?? [])
    for (const change of checkpoint.changes) {
      const facts = change.after ?? change.before;
      if (facts?.type === "directory") directories.add(change.path);
    }
  const known = new Set(recorded);
  for (const path of known) {
    let parent = path;
    for (;;) {
      const slash = parent.lastIndexOf("/");
      if (slash <= 0) break;
      parent = parent.slice(0, slash);
      if (known.has(parent)) directories.add(parent);
    }
  }
  const isDirectory = (path: string) => directories.has(path);
  // The longest physical path wins, whether it is a selected link or a walked
  // settings folder. A broad selection of ~/settings must not hide
  // ~/.config/notes when that folder was walked at ~/settings/notes.
  const spellings = [
    ...renamed,
    ...selections.map(({ physical, path }) => {
      const target = replayName(path, physical);
      return {
        physical,
        logical: path,
        target: target === null ? null : selectedSpelling(target),
      };
    }),
  ].sort((left, right) => right.physical.length - left.physical.length);
  const spell = (path: string) => {
    for (const { physical, target } of spellings) {
      if (target === null || !isWithinAny(path, [physical])) continue;
      const suffix = portableRelative(path.slice(physical.length));
      if (suffix !== null)
        return {
          spelled: [target, suffix].filter(Boolean).join("/"),
          specificity: physical.length,
        };
    }
    const plain = portable(path);
    return plain === null ? undefined : { spelled: plain, specificity: 0 };
  };
  const homePath = (path: string) => {
    const own = spell(path);
    for (const { suffix } of SQLITE_SIDECARS) {
      if (!path.endsWith(suffix)) continue;
      const database = path.slice(0, -suffix.length);
      const base = spell(database);
      if (
        isDirectory(database) ||
        base === undefined ||
        base.specificity === 0 ||
        (own !== undefined && base.specificity <= own.specificity)
      )
        continue;
      return `${base.spelled}${suffix}`;
    }
    return own?.spelled ?? null;
  };
  const traversed = spellings.flatMap(({ logical, physical, target }) => {
    const parts = replaySegments(logical);
    return parts.includes("..") && portableRelative(physical) !== null
      ? [{ logical: parts.join("/"), physical, portable: target !== null }]
      : [];
  });
  const replayTree = (
    physical: string,
    retained: ReadonlyMap<string, string>,
  ): string | null => {
    const mapped = homePath(physical);
    if (mapped === null) return null;
    for (const [file, seed] of retained) {
      if (!isWithinAny(file, [physical])) continue;
      const suffix = portableRelative(file.slice(physical.length));
      if (
        suffix === null ||
        selectedSpelling([mapped, suffix].filter(Boolean).join("/")) !== seed
      )
        return null;
    }
    return mapped;
  };
  const agree = (
    paths: ReadonlySet<string | null>,
  ): string | null | undefined =>
    paths.size === 0
      ? undefined
      : paths.size === 1
        ? (paths.values().next().value ?? null)
        : null;
  const launchPath = (
    absolute: string,
    retained: ReadonlyMap<string, string>,
    inferredPathObserved?: (physical: string) => boolean,
  ): TraversingSeedPath | null | undefined => {
    if (traversed.length === 0) return undefined;
    const parts = replaySegments(absolute);
    if (!parts.includes("..")) return undefined;
    const source = parts.join("/");
    const direct = new Set<string | null>();
    const parents = new Set<string | null>();
    let specificity = 0;
    for (const { logical, physical, portable } of traversed) {
      if (isWithinAny(source, [logical])) {
        const suffix = portableRelative(source.slice(logical.length));
        if (suffix === null || logical.length < specificity) continue;
        if (logical.length > specificity) direct.clear();
        specificity = logical.length;
        const file = suffix === "" ? physical : `${physical}/${suffix}`;
        if (
          inferredPathObserved !== undefined &&
          !inferredPathObserved(file) &&
          !recorded.some((path) => isWithinAny(path, [file]))
        )
          continue;
        direct.add(portable ? replayTree(file, retained) : null);
      } else if (isWithinAny(logical, [source])) {
        const suffix = logical.slice(source.length + 1);
        const target = portable ? replayTree(physical, retained) : null;
        parents.add(
          suffix === target
            ? ""
            : target?.endsWith(`/${suffix}`) === true
              ? target.slice(0, -(suffix.length + 1))
              : null,
        );
      }
    }
    if (specificity > 0 && direct.size === 0) return { kind: "unobserved" };
    const path = agree(specificity > 0 ? direct : parents);
    return typeof path === "string" ? { kind: "mapped", path } : path;
  };
  return { homePath, launchPath, stateAliases };
};

type CapturedStateAlias = NonNullable<
  DesktopAppExportPlan["stateAliases"]
>[number];

/** Portable alias names contain no empty components or trailing slashes. */
const parentAlias = (
  aliases: ReadonlyMap<string, CapturedStateAlias>,
  path: string,
): CapturedStateAlias | undefined => {
  for (
    let end = path.lastIndexOf("/");
    end > 0;
    end = path.lastIndexOf("/", end - 1)
  ) {
    const parent = aliases.get(path.slice(0, end));
    if (parent !== undefined) return parent;
  }
  return undefined;
};

const capturedStateAliases = (
  selections: NonNullable<DesktopApplicationCapture["state"]["selected_paths"]>,
  stateTargets: ReadonlyMap<string, string>,
  portable: (path: string) => string | null,
) => {
  const aliases = selections.flatMap(({ path, physical, kind }) => {
    const alias = portable(path);
    const target = stateTargets.get(physical) ?? null;
    const recorded: CapturedStateAlias["kind"] =
      kind === "directory" ? "directory" : kind === "file" ? "file" : "unknown";
    return alias === null ||
      alias === "" ||
      target === null ||
      target === "" ||
      alias === target
      ? []
      : [{ alias, target, kind: recorded }];
  });
  const retained: CapturedStateAlias[] = [];
  const byAlias = new Map<string, CapturedStateAlias>();
  for (const entry of aliases.toSorted(
    (left, right) => left.alias.length - right.alias.length,
  )) {
    const parent = parentAlias(byAlias, entry.alias);
    if (
      parent !== undefined &&
      `${parent.target}${entry.alias.slice(parent.alias.length)}` ===
        entry.target
    )
      continue;
    retained.push(entry);
    byAlias.set(entry.alias, entry);
  }
  return retained;
};

type StatePath = DesktopApplicationState["paths"][number];

export interface HomePathCollision {
  readonly home: string;
  readonly kept: string;
  readonly dropped: string;
}

export const stateFilesByHomePath = (
  paths: readonly StatePath[],
  homePath: (path: string) => string | null,
): {
  readonly files: ReadonlyMap<string, StatePath>;
  readonly dconf: ReadonlyMap<string, StatePath>;
  readonly collisions: readonly HomePathCollision[];
} => {
  const absent = (path: StatePath) =>
    path.versions[0]?.present === true ? 0 : 1;
  const files = new Map<string, StatePath>();
  const dconf = new Map<string, StatePath>();
  const collisions: HomePathCollision[] = [];
  for (const path of [...paths].sort(
    (left, right) => absent(left) - absent(right),
  )) {
    const home = homePath(path.path);
    if (home === null) continue;
    if (path.format === "dconf") {
      dconf.set(home, path);
      continue;
    }
    const kept = files.get(home);
    if (kept === undefined) files.set(home, path);
    else collisions.push({ home, kept: kept.path, dropped: path.path });
  }
  return { files, dconf, collisions };
};

export const exportedStateFiles = (
  capture: DesktopApplicationCapture,
  state: DesktopApplicationState,
) => {
  const replay = capturedHomePlan(capture);
  const { homePath } = replay;
  const homePaths = (paths: readonly string[]) =>
    paths.map(homePath).filter((path): path is string => path !== null);
  const { files, dconf, collisions } = stateFilesByHomePath(
    state.paths,
    homePath,
  );
  const withRole = (role: string) =>
    [...files].filter(([, path]) => path.role === role).map(([home]) => home);
  const stateDirectories = homePaths([
    ...capture.application.state_directories.map((entry) => entry.path),
    ...(capture.state.state_directories ?? []),
  ]);
  const selected = homePaths(roleFacts(capture).selectedRoots);
  const isLeftOut = leftOutFiles(files, stateDirectories, selected);
  // A lock directly in the home or a shared folder must not own that path, as Poedit's `~/poedit.lock` would. One inside the app's own folder still marks the folder, so settings beside the lock stay seeded.
  const marksFolder = (home: string) => !SHARED_FOLDERS.has(parentPath(home));
  const paths = ownedPaths(
    withRole("application_state").filter(
      (home) => !isLeftOut(home) || marksFolder(home),
    ),
    withRole("document"),
    stateDirectories,
  );
  return {
    ...replay,
    files,
    dconf,
    collisions,
    paths,
    selected,
    isLeftOut,
  };
};

const docText = (value: string): string => value.replace(/["\\]/gu, "'");

export const launchCommand = (
  argv: readonly string[],
  capturedHome: string,
  workingDirectory: string,
  envWorkingDirectory?: string,
  embeddedSeed?: EmbeddedSeedArgument,
): readonly string[] => {
  const homeUrl = (value: string): string | undefined => {
    const parsed = capturedFileUrl(value);
    if (parsed === undefined) return undefined;
    const { url, path } = parsed;
    const root = posix.normalize(capturedHome);
    if (
      path !== root &&
      !(root === "/" ? path.startsWith("/") : path.startsWith(`${root}/`))
    )
      return undefined;
    const segments = url.pathname.split("/");
    const count = root.split("/").filter(Boolean).length;
    const encodedSuffix = segments.slice(count + 1).join("/");
    const suffix =
      (segments.length > count + 1 ? `/${encodedSuffix}` : "") +
      url.search +
      url.hash;
    const encodedHome = `"$(python3 -I -c 'import os,urllib.parse;print(urllib.parse.quote(os.environ["HOME"],safe="/"),end="")')"`;
    const prefix =
      /^file:\/\/(?:localhost)?(?=\/)/iu.exec(value)?.[0] ?? "file://";
    return `${shellQuote(prefix)}${encodedHome}${shellQuote(suffix)}`;
  };
  const underHome = (path: string) =>
    homeUrl(path) ??
    (path === capturedHome
      ? `"$HOME"`
      : path.startsWith(`${capturedHome}/`)
        ? `"$HOME"/${shellQuote(path.slice(capturedHome.length + 1))}`
        : undefined);
  const respell = (argument: string) => {
    const equals = argument.indexOf("=");
    const value =
      equals > 0 ? underHome(argument.slice(equals + 1)) : undefined;
    return (
      underHome(argument) ??
      (value === undefined
        ? undefined
        : `${shellQuote(argument.slice(0, equals + 1))}${value}`)
    );
  };
  const rendered = argv.map((argument, index) => {
    if (embeddedSeed?.index === index) {
      const path = underHome(embeddedSeed.path);
      if (path !== undefined)
        return `${shellQuote(embeddedSeed.prefix)}${path}${shellQuote(embeddedSeed.suffix)}`;
    }
    return respell(argument) ?? shellQuote(argument);
  });
  const command = `exec ${rendered.join(" ")}`;
  const directory = underHome(workingDirectory) ?? shellQuote(workingDirectory);
  const requiredDirectory =
    envWorkingDirectory !== undefined &&
    isWithinAny(posix.normalize(envWorkingDirectory), [capturedHome])
      ? underHome(envWorkingDirectory)
      : undefined;
  const prepare =
    requiredDirectory === undefined
      ? ""
      : `mkdir -p -- ${requiredDirectory} && `;
  return ["sh", "-c", `cd ${directory} 2>/dev/null; ${prepare}${command}`];
};

export const py = (value: string): string => JSON.stringify(value);
export const pyList = (values: readonly string[]): string =>
  `[${values.map(py).join(", ")}]`;

export const renderEnvToml = (
  plan: Pick<DesktopAppExportPlan, "name" | "className" | "withheld">,
): string =>
  [
    `type = "computer_app"`,
    `module = ${py(`${appModuleFile(plan.name)}:${plan.className}`)}`,
    `computer = "ubuntu-24.04"`,
    `driver = "reference"`,
    ...withheldToml(plan.withheld ?? []),
    "",
  ].join("\n");

const classBody = (plan: DesktopAppExportPlan): string => {
  const title = docText(plan.title);
  const withheld = plan.withheld ?? [];
  if (plan.paths.length > 0)
    return `    """${title}, launched at boot with the captured state in its home.

    Declaring data hooks switches off agentenv's default data plane, so these call its helpers: the seed is kept as
    the initial state, reset restores it, add writes files under PATHS, and get returns those files plus a typed JSON
    view of each.
    """
${withheldSettingsClass(withheld)}
    def __init__(self) -> None:
        super().__init__()
        if not INITIAL.exists():
            _seed_home(Path.home())
            _load_dconf(Path.home())${withheld.length === 0 ? "" : "\n            _write_withheld(Path.home(), self.settings, WITHHELD)"}
        _ensure_state_aliases(Path.home())
        keep_initial(self.paths)
${withheld.length === 0 ? PYTHON_DATA_HOOKS : PYTHON_WITHHELD_DATA_HOOKS}${PYTHON_READY_CHECK}`;
  return ownlessBody(
    title,
    plan.dconf.length > 0,
    plan.relaunchOnReset === true,
    (plan.stateAliases ?? []).length > 0,
  );
};

const aptPackages = (plan: DesktopAppExportPlan): readonly string[] => [
  ...new Set([
    ...(plan.packageFile?.dependencies ??
      (plan.download === undefined ? [installName(plan)] : [])),
    ...(plan.extraPackages ?? []),
    ...(plan.executablePackage === undefined ? [] : [plan.executablePackage]),
    ...plan.libraryPackages,
    ...(plan.dconf.length === 0 ? [] : ["dconf-cli"]),
  ]),
];

export const aptSources = (
  plan: Pick<DesktopAppExportPlan, "aptSources">,
): string =>
  plan.aptSources.length === 0
    ? ""
    : `\n    sources=[${plan.aptSources
        .map(
          (source) =>
            `AptSource(apt=${py(source.uri)}, suite=${py(source.suite)}, components=${pyList(source.components)}, key=${py(source.keyFile)})`,
        )
        .join(", ")}],`;

const packageFileInstall = ({ packageFile: file }: DesktopAppExportPlan) =>
  file === null
    ? ""
    : `\n    downloads=[Download(url=${py(file.url)}, sha256=${py(file.sha256)}, to=${py(file.path)}, arch=${py(file.architecture)})],\n    run=[RunScript(script=${py(INSTALL_SCRIPT)})],`;

export const renderInstallScript = (file: ExportPackageFile): string =>
  [
    "#!/bin/sh",
    "set -eu",
    `dpkg -i ${shellQuote(file.path)}`,
    `rm -f ${shellQuote(file.path)}`,
    "",
  ].join("\n");

const seedWording = ({
  name,
  seedCheckpoint,
  syntheticSeed,
}: Pick<DesktopAppExportPlan, "name" | "seedCheckpoint" | "syntheticSeed">) =>
  syntheticSeed
    ? {
        docstring: `The seed was made for the task, as saved at checkpoint ${docText(seedCheckpoint)}.`,
        origin: `made for the task, as saved at checkpoint \`${seedCheckpoint}\``,
        notice: `The seed was made for this task, not taken from a user's own data; read \`envs/${name}/seed/\` before publishing the bundle.`,
      }
    : {
        docstring: `The seed is the user's state at checkpoint ${docText(seedCheckpoint)}: keep this bundle local.`,
        origin: `from the user's home at checkpoint \`${seedCheckpoint}\``,
        notice:
          "The seed is the user's real data. Keep this bundle local; do not publish it.",
      };

export const renderAppClass = (plan: DesktopAppExportPlan): string => {
  const hooks = classBody(plan);
  return `"""${docText(plan.title)} as an agentenv computer app, exported by REA from a desktop application capture.

${plan.download === undefined ? `Package: ${plan.aptPackage}${plan.packageVersion === null ? "" : ` (captured at ${plan.packageVersion})`}` : `Downloaded: ${docText(plan.download.url)}`}. Capture Evidence: ${plan.captureEvidenceId}.
${seedWording(plan).docstring}
"""

${PYTHON_IMPORTS}${(plan.withheld ?? []).length === 0 ? "" : "from pydantic import SecretStr, create_model\n"}
HERE = Path(__file__).resolve().parent
SEED_HOME = ${py(SEED_HOME)}
PATHS = ${pyList(plan.paths)}
DCONF = ${py(plan.dconf)}
TEXT_SEEDS = frozenset(${pyList(plan.textSeeds)})
SEED_MODES = {${Object.entries(plan.seedModes)
    .map(([home, mode]) => `${py(home)}: 0o${mode.toString(8)}`)
    .join(", ")}}
STATE_ALIASES = [${(plan.stateAliases ?? []).map(({ alias, target, kind }) => `(${py(alias)}, ${py(target)}, ${py(kind)})`).join(", ")}]
WINDOW_CLASS = ${py(plan.windowClass)}
WITHHELD = {${(plan.withheld ?? []).map(({ setting, file }) => `${py(setting)}: ${py(file)}`).join(", ")}}
${renderPythonHelpers(desktopViewPolicy(plan.viewPolicy))}

@computer_app(supports=[{"os": {"type": "linux", "display": ["x11"]}, "arch": ${pyList(plan.architectures)}}])
@linux(
    packages=Packages(apt=${pyList(aptPackages(plan))}),${aptSources(plan)}${packageFileInstall(plan)}${downloadDeclarations(plan)}
    launch=Launch(at="boot", command=${pyList(plan.command)}, window={"class": ${py(plan.windowClass)}}, ready=Ready(window=True)),
    paths=PATHS,
    skill="SKILL.md",
)
class ${plan.className}(ComputerAppEnvironment):
${hooks}`;
};

export const renderSkill = (plan: DesktopAppExportPlan): string =>
  `---
description: Use ${plan.title} on this Linux desktop; its window has class ${plan.windowClass}.
---

# ${plan.title}

${plan.title} is open on the desktop at boot. Its window's class is \`${plan.windowClass}\`.
${
  plan.paths.length === 0
    ? ""
    : `
Its files live under ${markdownPathList(plan.paths, "~/")}. Work through the application's own
window and dialogs; the result is read from those files.
`
}`;

const NO_LAUNCH_DOCUMENT = "The app opens no document at launch";

export const launchDocumentLimitation = (
  opens: LaunchDocument,
): string | undefined =>
  opens.kind === "none"
    ? `${NO_LAUNCH_DOCUMENT}, since ${opens.reason}.`
    : undefined;

const launchDocumentNote = ({
  opens,
}: Pick<DesktopAppExportPlan, "opens">): string =>
  opens.kind === "seed"
    ? `\n- At launch the app opens \`~/${opens.document}\`, the seed's one document.`
    : opens.kind === "none"
      ? `\n- ${launchDocumentLimitation(opens)}`
      : "";

export interface SeedScrubReport {
  readonly scrubbed: readonly string[];
  readonly recompressed: readonly string[];
  readonly unscrubbed: readonly string[];
  readonly recovered?: readonly string[];
}

const markdownPathList = (paths: readonly string[], prefix = "") =>
  paths.map((path) => `\`${prefix}${path}\``).join(", ");

const scrubNotes = ({
  scrubbed,
  recompressed,
  unscrubbed,
  recovered = [],
}: SeedScrubReport): string =>
  [
    scrubbed.length === 0
      ? ""
      : `\n  Rewritten: ${markdownPathList(scrubbed)}.`,
    recompressed.length === 0
      ? ""
      : `\n  ${String(recompressed.length)} gzip file(s) were compressed again only to clear their headers, their content unchanged.`,
    recovered.length === 0
      ? ""
      : `\n- LibreOffice's list of the documents it had open, which would start it into document recovery instead of
  its window, is left out of ${markdownPathList(recovered)}.`,
    unscrubbed.length === 0
      ? ""
      : `\n- Still holding the capture host's name, user@host or home, in their name or in content REA does not rewrite:
  ${markdownPathList(unscrubbed)}. Read them before sharing the bundle.`,
  ].join("");

export const renderReadme = (
  plan: DesktopAppExportPlan,
  taskSection = "",
  scrub: SeedScrubReport = { scrubbed: [], recompressed: [], unscrubbed: [] },
): string =>
  `# ${plan.title} computer app

Exported by REA's \`export-desktop-application\` from a capture of the \`${plan.aptPackage}\` ${plan.download === undefined ? "package" : downloadKind(plan.download)}
(capture Evidence \`${plan.captureEvidenceId}\`). It targets agentenv-framework
${DESKTOP_EXPORT_FRAMEWORK_VERSION}.

- \`envs/${plan.name}/\` is a computer app on the \`ubuntu-24.04\` base with the \`reference\` driver, for
  ${plan.architectures.map((architecture) => `\`${architecture}\``).join(" and ")}. It installs ${installs(plan)}, launches \`${plan.command.join(" ")}\` at boot and is ready
  when a window of class \`${plan.windowClass}\` appears.${installNotes(plan)}${launchDocumentNote(plan)}
- Owned paths: ${plan.paths.length === 0 ? "none" : markdownPathList(plan.paths, "~/")}.
  \`data/get\` returns their files and a typed JSON view of each; \`data/reset\` restores the seed.
- Seed: ${plan.seedFiles.length} file(s) ${seedWording(plan).origin}${plan.dconf.length === 0 ? "" : ", and the application's dconf keys"}.
  Text files and dconf keys spell the capture host's name as \`localhost\`, \`user@host\` as \`user@localhost\`
  and the home as \`${SEED_HOME}\`, which the computer respells to its own at boot.${scrubNotes(scrub)}${
    plan.unseededFiles.length === 0
      ? ""
      : `
- Not seeded, because the capture did not retain their bytes at the seed: ${markdownPathList(plan.unseededFiles, "~/")}.
  Capture again with \`--state-path\` naming them, or a larger \`--max-file-bytes\`, to include them.`
  }${withheldNotes(plan)}${unownedReadmeNotes(plan.unownedFolders, plan.runtimeSeeds, plan.leftOutLocks)}
- \`tasks/smoke.json\` deploys the app.

${taskSection.length === 0 ? "Run it with `agent-env run <this folder>`." : "Run the task with `agent-env run <this folder>`, or only the deploy with `--task smoke`."}

${seedWording(plan).notice}
${plan.dconf.length === 0 ? "" : "dconf keys are compiled into the user's dconf database, with `dconf-cli`, once when the app first starts; `data/reset` does not restore them.\n"}${taskSection}`;

export const renderSmokeTask = (
  plan: Pick<DesktopAppExportPlan, "name">,
): string =>
  `${JSON.stringify([{ id: "env", type: "deploy_env", env_id: plan.name }], null, 2)}\n`;
