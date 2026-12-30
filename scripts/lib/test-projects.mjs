import { matchesGlob, relative, resolve, sep } from "node:path";

export const LINUX_X64_BUILT_TEST_FILES = Object.freeze([
  "tests/boundary/binaryDiagnostics/pwntoolsDecoderOwnership.test.ts",
  "tests/boundary/binaryDiagnostics/pwntoolsInputBoundAdmission.test.ts",
  "tests/boundary/binaryDiagnostics/pwntoolsLayoutProvider.test.ts",
  "tests/boundary/binaryDiagnostics/recordedCrashProvider.test.ts",
  "tests/boundary/evm/evmoleInterfaceProvider.test.ts",
  "tests/boundary/filesystem/desktopNeededOrigin.test.ts",
  "tests/boundary/javascript-recovery/wakaruFileOwnership.test.ts",
  "tests/boundary/javascript-recovery/wakaruIntegration.test.ts",
  "tests/boundary/mcp/evmLimiterAvailability.test.ts",
  "tests/boundary/mcp/javascriptRecoveryMcp.test.ts",
  "tests/process-global/firmwarePublicationDeadline.test.ts",
]);

const groupedProjects = (group, projects) =>
  projects.map(({ name, ...settings }) => ({ name, group, ...settings }));

export const SOURCE_TEST_PROJECTS = groupedProjects("source", [
  {
    name: "domain",
    isolate: false,
    include: ["src/{contracts,domain,kernel,ports}/**/*.test.ts"],
  },
  {
    name: "services",
    isolate: false,
    include: ["src/application/**/*.test.ts"],
  },
  {
    name: "adapters",
    include: [
      "src/binaryNinja/**/*.test.ts",
      "src/*.test.ts",
      "src/{android,apkSignature,apktool,jeb,jvm,adb,artifacts,browser,captures,cli,compression,config,cutter,deb,desktop,dotnet,electron,erlang,evm,firmware,flutter,frida,pcap,ghidra,go,gpu,hopper,hopperPaths,ida,inspector,java,javascript,kuna,labview,main,native,nuget,oci,process,providers,python,reference,resources,rizin,rust,server,sqlite,uefi,v8,vsix,wasm,windows,yara}/**/*.test.ts",
    ],
  },
  {
    name: "composition",
    isolate: false,
    include: ["tests/composition/**/*.test.ts"],
  },
  {
    name: "conformance",
    isolate: false,
    include: ["tests/conformance/**/*.test.ts"],
    exclude: ["tests/conformance/providers/hopper/realHopperSearch.test.ts"],
  },
  {
    name: "evaluation",
    isolate: false,
    include: ["tests/evaluation/**/*.test.ts"],
  },
]);

export const BUILT_TEST_PROJECTS = groupedProjects("built", [
  {
    name: "boundary",
    include: [
      "tests/boundary/**/*.test.ts",
      "tests/conformance/providers/hopper/realHopperSearch.test.ts",
    ],
    exclude: [
      "tests/boundary/cli/**/*.test.ts",
      "tests/boundary/mcp/**/*.test.ts",
      "tests/boundary/process/**/*.test.ts",
    ],
  },
  {
    name: "cli-boundary",
    isolate: false,
    include: ["tests/boundary/cli/**/*.test.ts"],
  },
  {
    name: "process-boundary",
    include: ["tests/boundary/process/**/*.test.ts"],
  },
  {
    name: "mcp-boundary",
    isolate: false,
    include: ["tests/boundary/mcp/**/*.test.ts"],
  },
  {
    name: "acceptance",
    include: ["tests/acceptance/**/*.test.ts"],
  },
  {
    name: "process-global",
    include: ["tests/process-global/**/*.test.ts"],
  },
]);

const matchTestPath = (pattern) => {
  const prefix = /^[\w./-]*\//u.exec(pattern)?.[0] ?? "";
  const group = /^\{([\w-]+(?:,[\w-]+)+)\}\//u.exec(
    pattern.slice(prefix.length),
  );
  const byDirectory =
    group &&
    new Map(
      group[1]
        .split(",")
        .map((name) => [name, pattern.replace(group[0], name + "/")]),
    );
  return (path, repeated) => {
    if (repeated) return matchesGlob(path, pattern);
    if (!path.startsWith(prefix)) return false;
    if (!byDirectory) return matchesGlob(path, pattern);
    const end = path.indexOf("/", prefix.length);
    if (end < 0) return false;
    const glob = byDirectory.get(path.slice(prefix.length, end));
    return glob !== undefined && matchesGlob(path, glob);
  };
};

const projects = [...SOURCE_TEST_PROJECTS, ...BUILT_TEST_PROJECTS].map(
  (project) => ({
    project,
    include: project.include.map(matchTestPath),
    exclude: project.exclude?.map(matchTestPath),
  }),
);

export function relativeTestPath(root, name) {
  const posixRoot = sep === "/" && root.startsWith("/");
  const normalized =
    posixRoot &&
    !name.startsWith(".") &&
    !name.endsWith("/") &&
    !name.includes("//") &&
    !name.includes("/.");
  if (normalized && !name.startsWith("/")) return name;
  const absolute = normalized ? name : resolve(root, name);
  if (posixRoot) {
    const prefix = root + "/";
    if (absolute.startsWith(prefix)) return absolute.slice(prefix.length);
  }
  return relative(root, absolute).replaceAll(sep, "/");
}

export const projectForTest = (testPath) => {
  if (
    typeof testPath !== "string" ||
    testPath.startsWith("/") ||
    testPath.includes("\\") ||
    testPath.split("/").some((part) => part === ".." || part === ".") ||
    !testPath.endsWith(".test.ts")
  )
    throw new Error(`Expected a normalized repository test path: ${testPath}`);

  const repeated = testPath.includes("//");
  const owners = projects
    .filter(
      ({ include, exclude }) =>
        include.some((matches) => matches(testPath, repeated)) &&
        !exclude?.some((matches) => matches(testPath, repeated)),
    )
    .map(({ project }) => project);
  if (owners.length !== 1)
    throw new Error(
      owners.length === 0
        ? `No test project owns ${testPath}`
        : `Multiple test projects own ${testPath}: ${owners.map(({ name }) => name).join(", ")}`,
    );
  return owners[0];
};
