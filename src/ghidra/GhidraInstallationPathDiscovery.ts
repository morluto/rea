import { realpathSync, statSync } from "node:fs";
import { dirname, posix, win32 } from "node:path";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  posixPathCandidates,
  windowsPathCandidates,
  type PathSearchCandidate,
} from "../process/executableSearch.js";

export const discoverGhidraInstallationOnPath = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string | undefined => {
  if (platform !== HOST_PLATFORM.platform) return undefined;
  const path = platform === "win32" ? win32 : posix;
  if (platform !== "win32" && environment.PATH === undefined) return undefined;
  const windowsSearch =
    platform === "win32"
      ? windowsPathCandidates(
          ["ghidra.bat", "ghidraRun.bat", "ghidra.exe", "ghidraRun.exe"],
          environment,
          { allowBatch: true },
        )
      : undefined;
  const candidates: Iterable<PathSearchCandidate> =
    windowsSearch === undefined
      ? posixPathCandidates(["ghidra", "ghidraRun"], environment.PATH ?? "", {
          relativeEntries: "resolve",
        })
      : windowsSearch.ok
        ? windowsSearch.value
        : [];
  for (const { path: candidate } of candidates) {
    let resolved: string;
    try {
      if (!isExecutableFileSync(candidate)) continue;
      resolved = realpathSync.native(candidate);
    } catch (cause: unknown) {
      void cause;
      continue;
    }
    const directRoot = dirname(resolved);
    const candidateRoots =
      platform !== "win32" && path.basename(directRoot) === "bin"
        ? [directRoot, path.join(dirname(directRoot), "libexec")]
        : [directRoot];
    for (const root of candidateRoots) {
      const properties = path.join(root, "Ghidra", "application.properties");
      const headless = path.join(
        root,
        "support",
        platform === "win32" ? "analyzeHeadless.bat" : "analyzeHeadless",
      );
      try {
        if (statSync(properties).isFile() && isExecutableFileSync(headless))
          return stableGhidraInstallationRoot(root, platform);
      } catch (cause: unknown) {
        void cause;
      }
    }
  }
  return undefined;
};

const stableGhidraInstallationRoot = (
  root: string,
  platform: NodeJS.Platform,
): string => {
  if (platform !== "darwin") return root;
  const parsed = posix.parse(root);
  const segments = root.slice(parsed.root.length).split(posix.sep);
  const cellarIndex = segments.length - 4;
  const formula = segments[cellarIndex + 1];
  const version = segments[cellarIndex + 2];
  if (
    cellarIndex < 0 ||
    segments[cellarIndex] !== "Cellar" ||
    formula === undefined ||
    formula.length === 0 ||
    version === undefined ||
    version.length === 0 ||
    segments[cellarIndex + 3] !== "libexec"
  )
    return root;

  const prefix = posix.join(parsed.root, ...segments.slice(0, cellarIndex));
  const candidate = posix.join(prefix, "opt", formula, "libexec");
  try {
    return realpathSync.native(candidate) === root ? candidate : root;
  } catch (cause: unknown) {
    void cause;
    return root;
  }
};
