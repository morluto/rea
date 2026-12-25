import {
  type capturedHomePlan,
  launchCommand,
  type DesktopAppExportPlan,
} from "../../domain/desktop/appExport.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { electronLaunchArguments } from "../../domain/desktop/appExportInstall.js";
import type { DesktopApplicationCapture } from "../../domain/desktop/desktopCapture.js";
import {
  versionAt,
  type DesktopApplicationState,
} from "../../domain/desktop/desktopState.js";
import { isWithinAny } from "../../domain/desktop/desktopStateDiff.js";
import { unwrapDesktopCommand } from "../../domain/desktop/desktopEntry.js";
import { openSeedDocument } from "../../domain/desktop/seedDocument.js";
import { isTextualFormat } from "../../domain/desktop/stateFormats.js";
import type { SeedVersion } from "./DesktopExportFiles.js";

type StatePath = DesktopApplicationState["paths"][number];

export const seedVersions = (
  files: ReadonlyMap<string, StatePath>,
  paths: readonly string[],
  seed: number,
  isLeftOut: (home: string) => boolean,
): {
  readonly seeds: ReadonlyMap<string, SeedVersion>;
  readonly textSeeds: readonly string[];
  readonly locks: readonly string[];
} => {
  const seeds = new Map<string, SeedVersion>();
  const textSeeds: string[] = [];
  const locks: string[] = [];
  for (const [home, path] of files) {
    const version = versionAt(path, seed);
    if (!isWithinAny(home, paths) || version?.present !== true) continue;
    if (isLeftOut(home)) locks.push(home);
    else if (version.sha256 !== null) {
      seeds.set(home, { sha256: version.sha256, format: version.format });
      if (isTextualFormat(version.format) && version.compression === undefined)
        textSeeds.push(home);
    }
  }
  return { seeds, textSeeds: textSeeds.sort(), locks: locks.sort() };
};

export const seedModes = (
  capture: DesktopApplicationCapture,
  seeds: ReadonlyMap<string, SeedVersion>,
  files: ReadonlyMap<string, StatePath>,
  seed: number,
): Readonly<Record<string, number>> => {
  const modes = new Map<string, number | null>();
  capture.state.checkpoints.forEach(({ changes }, index) => {
    for (const { path, before, after } of changes)
      if (index <= seed) modes.set(path, after?.mode ?? null);
      else if (!modes.has(path)) modes.set(path, before?.mode ?? null);
  });
  return Object.fromEntries(
    [...seeds.keys()].sort().flatMap((home) => {
      const mode = modes.get(files.get(home)?.path ?? "");
      return mode === undefined || mode === null || (mode & 0o777) === 0o644
        ? []
        : [[home, mode & 0o777] as const];
    }),
  );
};

const capturedLaunchPaths = (
  capture: DesktopApplicationCapture,
  files: ReadonlyMap<string, StatePath>,
  homeOf: (path: string) => string | null,
): ((path: string) => boolean) => {
  const { home } = capture.host;
  const captured = new Set<string>(files.keys());
  const remember = (absolute: string) => {
    if (!absolute.startsWith(`${home}/`)) return;
    const relative = absolute.slice(home.length + 1);
    captured.add(relative);
    const spelled = homeOf(absolute);
    if (spelled !== null) captured.add(spelled);
  };
  for (const entry of capture.application.state_directories)
    remember(entry.path);
  for (const directory of capture.state.state_directories ?? [])
    remember(directory);
  for (const selected of capture.state.selected_paths ?? []) {
    remember(selected.path);
    remember(selected.physical);
  }
  for (const file of files.values()) remember(file.path);
  const known = [...captured];
  return (path) =>
    captured.has(path) || known.some((file) => isWithinAny(file, [path]));
};

export const planLaunch = (
  capture: DesktopApplicationCapture,
  electron: boolean,
  seeds: ReadonlyMap<string, SeedVersion>,
  replay: Pick<
    ReturnType<typeof capturedHomePlan>,
    "homePath" | "launchPath"
  > & {
    readonly files: ReadonlyMap<string, StatePath>;
    readonly restoredFiles: Iterable<string>;
  },
): Pick<DesktopAppExportPlan, "command" | "opens"> => {
  const { application, host } = capture;
  const { files, homePath: homeOf } = replay;
  const isDocument = (home: string) => files.get(home)?.role === "document";
  const retained = new Map<string, string>();
  for (const home of replay.restoredFiles) {
    const file = files.get(home);
    if (file !== undefined) retained.set(file.path, home);
  }
  const fileSources = [...files.values()].map((file) => file.path);
  const observedFile = (path: string) =>
    fileSources.some((physical) => isWithinAny(physical, [path]));
  const mapTraversal = (path: string, as: "explicit" | "inferred") => {
    const mapped = replay.launchPath(
      path,
      retained,
      as === "inferred" ? observedFile : undefined,
    );
    if (mapped === null)
      throw new AnalysisInputError("export_desktop_application", {
        userMessage: `Captured paths under ${JSON.stringify(path)} do not agree on a replay location.`,
        remediationAction:
          "Capture the app again with an explicit state directory that does not traverse parent segments.",
        conformsToInputContract: true,
      });
    return mapped;
  };
  const capturedDirectory =
    application.application_working_directory ?? application.working_directory;
  const seedDirectory = (directory: string): string => {
    const mapped = mapTraversal(directory, "explicit");
    if (mapped?.kind === "mapped")
      return mapped.path === "" ? host.home : `${host.home}/${mapped.path}`;
    if (!directory.startsWith(`${host.home}/`)) return directory;
    const relative = directory.slice(host.home.length + 1);
    const seed = homeOf(directory) ?? relative;
    return seed === relative ? directory : `${host.home}/${seed}`;
  };
  const selectedSeed =
    application.application_working_directory === undefined
      ? null
      : homeOf(capturedDirectory);
  const workingDirectory =
    selectedSeed === null
      ? seedDirectory(capturedDirectory)
      : `${host.home}/${selectedSeed}`;
  const chdir =
    application.application_working_directory === undefined
      ? undefined
      : unwrapDesktopCommand(application.argv).chdir;
  const launch = openSeedDocument(application.argv, {
    home: host.home,
    workingDirectory: capturedDirectory,
    launchDirectory: workingDirectory,
    exec: application.desktop_entry?.exec ?? null,
    execContext: {
      name: application.desktop_entry?.name ?? null,
      icon: application.desktop_entry?.icon ?? null,
      location: application.desktop_entry?.path ?? null,
    },
    documents: [...seeds.keys()].filter(isDocument).sort(),
    isDocument,
    isCaptured: capturedLaunchPaths(capture, files, homeOf),
    spell: (path) => homeOf(`${host.home}/${path}`) ?? path,
    mapOutside: homeOf,
    mapTraversal,
  });
  const argv =
    chdir !== undefined
      ? [
          ...launch.argv.slice(0, chdir.start),
          ...(chdir.includesClearEnvironment ? ["-i"] : []),
          "-C",
          workingDirectory,
          ...launch.argv.slice(chdir.end),
        ]
      : launch.argv;
  const finalArgv = electronLaunchArguments(argv, electron);
  const embeddedSeed = launch.embeddedSeed;
  return {
    command: launchCommand(
      finalArgv,
      host.home,
      seedDirectory(application.working_directory),
      chdir === undefined ? undefined : workingDirectory,
      embeddedSeed === undefined
        ? undefined
        : {
            ...embeddedSeed,
            index: embeddedSeed.index + finalArgv.length - launch.argv.length,
          },
    ),
    opens: launch.opens,
  };
};
