import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  access,
  chmod,
  open,
  rm,
  mkdir,
  readFile,
  readlink,
  readdir,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { ArtifactResourceScope } from "../../../../src/resources/ArtifactResourceScope.js";
import {
  copyExistingGhidraProject,
  fingerprintGhidraProject,
  resolveGhidraProject,
} from "../../../../src/ghidra/GhidraProjectSnapshot.js";
import { AnalysisCapabilityUnavailableError } from "../../../../src/domain/analysisErrorCore.js";
import { GhidraClient } from "../../../../src/ghidra/GhidraClient.js";
import { parseEnvironment } from "../../../../src/config/environment.js";
import { parseConfig } from "../../../../src/config/parseConfig.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

const destinationOpen = vi.hoisted(() => ({
  failures: new Map<unknown, Error>(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const failure = destinationOpen.failures.get(args[0]);
      if (failure !== undefined) throw failure;
      return actual.open(...args);
    },
  };
});

let resources: ArtifactResourceScope;
const GHIDRA_PROJECT_PROFILE_MISMATCH =
  "Selected Ghidra project content no longer matches the profile committed by open_binary; when it changed is not established";
beforeEach(() => {
  resources = new ArtifactResourceScope();
});
afterEach(async () => {
  await resources.close();
});
const fixture = async ({ sharedParent = false } = {}) => {
  const root = await createTestTempDirectory("rea-ghidra-selected-project-");
  const source = join(root, "source");
  const destination = join(sharedParent ? source : root, "runtime", "project");
  await mkdir(join(source, "selected.rep"), { recursive: true });
  await mkdir(destination, { recursive: true });
  await writeFile(join(source, "selected.gpr"), "marker");
  await writeFile(join(source, "selected.rep", "data"), "original program");
  return { source, destination };
};
const lockFromAnotherProcess = async (path: string) => {
  const child = spawn(
    join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; $file=[IO.File]::Open($env:REA_TEST_LOCK_PATH,'Open','ReadWrite','ReadWrite'); $file.Lock(0,$file.Length); [Console]::Out.WriteLine('LOCKED'); [void][Console]::In.Read()",
    ],
    {
      env: { ...process.env, REA_TEST_LOCK_PATH: path },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const exited = once(child, "exit");
  onTestFinished(async () => {
    child.stdin.end();
    await exited;
  });
  const [output] = await Promise.race([
    once(child.stdout, "data"),
    exited.then(() => ["lock process exited early"]),
  ]);
  expect(String(output).trim()).toBe("LOCKED");
};

it("rejects a copy whose last block differs from the committed project", async () => {
  const { source, destination } = await fixture();
  const data = join(source, "selected.rep", "data");
  const contents = Buffer.alloc(256 * 1024 + 1, 0x61);
  await writeFile(data, contents);
  const original = await fingerprintGhidraProject(
    source,
    "selected",
    resources,
  );
  contents[contents.length - 1] = 0x62;
  await writeFile(data, contents);
  expect(
    await fingerprintGhidraProject(source, "selected", resources),
  ).not.toBe(original);
  await expect(
    copyExistingGhidraProject(source, destination, {
      projectName: "selected",
      expectedSha256: original,
      resources,
    }),
  ).rejects.toMatchObject({
    _tag: "AnalysisArtifactChangedError",
    operation: "open_binary",
    path: source,
    reason: GHIDRA_PROJECT_PROFILE_MISMATCH,
  });
});

it("parses an opt-in project once for shared CLI/MCP configuration and rejects import overrides", () => {
  const environment = {
    REA_GHIDRA_PROJECT_PATH: join(process.cwd(), "existing.gpr"),
    REA_GHIDRA_PROGRAM_NAME: "program.elf",
    REA_GHIDRA_DISABLED_ANALYZERS: ", ,",
  };
  expect(parseConfig(environment)).toMatchObject({
    ok: true,
    value: {
      ghidraExistingProject: {
        path: environment.REA_GHIDRA_PROJECT_PATH,
        programName: "program.elf",
      },
    },
  });
  for (const extra of [
    { REA_GHIDRA_DISABLED_ANALYZERS: "Decompiler Parameter ID" },
    { REA_GHIDRA_LANGUAGE_ID: "x86:LE:64:default" },
    { REA_GHIDRA_SEED_FILE: join(process.cwd(), "seeds") },
    { REA_GHIDRA_PROGRAM_NAME: "*" },
  ])
    expect(parseEnvironment({ ...environment, ...extra }).ok).toBe(false);
  expect(parseEnvironment({ REA_GHIDRA_PROGRAM_NAME: "program.elf" }).ok).toBe(
    false,
  );
});

it("reports an invalid derived program name at its selection boundary", async () => {
  const { source } = await fixture();
  await expect(
    resolveGhidraProject(
      { path: join(source, "selected.gpr") },
      { path: "/tmp/*" },
      resources,
    ),
  ).rejects.toMatchObject({
    _tag: "ConfigurationError",
    settings: [{ setting: "REA_GHIDRA_PROGRAM_NAME" }],
  });
});

it("derives a bundle program from the resolved executable while preserving explicit names", async () => {
  const { source } = await fixture();
  const target = {
    path: join(source, "Demo.app", "Contents", "MacOS", "ActualExecutable"),
    sourcePath: join(source, "Demo.app"),
  };
  const selection = { path: join(source, "selected.gpr") };
  expect(
    (await resolveGhidraProject(selection, target, resources)).program_name,
  ).toBe("ActualExecutable");
  expect(
    (
      await resolveGhidraProject(
        { ...selection, programName: "CallerSelected" },
        target,
        resources,
      )
    ).program_name,
  ).toBe("CallerSelected");
});

it.each([null, "caller stopped", { kind: "stop-project-read" }])(
  "preserves project cancellation and its exact reason: %j",
  async (reason) => {
    const controller = new AbortController();
    controller.abort(reason);
    await expect(
      resolveGhidraProject(
        { path: join(process.cwd(), "absent.gpr") },
        { path: "/tmp/target" },
        resources,
        controller.signal,
      ),
    ).rejects.toMatchObject({ _tag: "AnalysisCancelledError", cause: reason });
  },
);

it.skipIf(process.platform === "win32")(
  "rejects a selected marker with a non-directory traversal before canonicalizing its parent",
  async () => {
    const root = await createTestTempDirectory("rea-ghidra-project-traversal-");
    await writeFile(join(root, "file"), "not a directory");
    await writeFile(join(root, "project.gpr"), "marker");
    await mkdir(join(root, "project.rep"));
    const path = `${root}/file/../project.gpr`;
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOTDIR" });
    await expect(
      resolveGhidraProject({ path }, { path: join(root, "target") }, resources),
    ).rejects.toMatchObject({ diagnostics: { system_code: "ENOTDIR" } });
  },
);

it("reports a missing project marker as an invalid REA_GHIDRA_PROJECT_PATH selection", async () => {
  const root = await createTestTempDirectory("rea-ghidra-project-missing-");
  await expect(
    resolveGhidraProject(
      { path: join(root, "missing", "app.gpr") },
      { path: join(root, "target") },
      resources,
    ),
  ).rejects.toMatchObject({
    _tag: "ConfigurationError",
    settings: [{ setting: "REA_GHIDRA_PROJECT_PATH" }],
    diagnostics: { system_code: "ENOENT" },
  });
});

it.skipIf(process.platform === "win32")(
  "follows native parent symlinks and preserves missing marker failures",
  async () => {
    const root = await createTestTempDirectory("rea-ghidra-project-selection-");
    await mkdir(join(root, "actual", "nested"), { recursive: true });
    await symlink("actual/nested", join(root, "link"));
    await writeFile(join(root, "actual", "project.gpr"), "marker");
    await mkdir(join(root, "actual", "project.rep"));
    const path = `${root}/link/../project.gpr`;
    const commitment = await resolveGhidraProject(
      { path },
      { path: join(root, "target") },
      resources,
    );
    expect(commitment).toMatchObject({
      configured_path: path,
      project_path: await realpath(join(root, "actual")),
      project_name: "project",
    });
    await writeFile(join(root, "missing.gpr"), "sibling decoy");
    await mkdir(join(root, "missing.rep"));
    await expect(
      resolveGhidraProject(
        { path: `${root}/link/../missing.gpr` },
        { path: join(root, "target") },
        resources,
      ),
    ).rejects.toMatchObject({ diagnostics: { system_code: "ENOENT" } });
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "preserves denied access between profile resolution and snapshot copying",
  async () => {
    const { source, destination } = await fixture();
    const project = await resolveGhidraProject(
      { path: join(source, "selected.gpr") },
      { path: "/tmp/target" },
      resources,
    );
    try {
      await chmod(source, 0);
      await expect(
        copyExistingGhidraProject(project.project_path, destination, {
          projectName: project.project_name,
          expectedSha256: project.sha256,
          resources,
        }),
      ).rejects.toMatchObject({
        _tag: "AnalysisAccessDeniedError",
        operation: "open_binary",
        systemCode: "EACCES",
        path: join(project.project_path, "selected.gpr"),
      });
    } finally {
      await chmod(source, 0o700);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps missing entries and symbolic links classified as invalid selections",
  async () => {
    const { source, destination } = await fixture();
    const expectedSha256 = await fingerprintGhidraProject(
      source,
      "selected",
      resources,
    );
    const selection = { projectName: "selected", expectedSha256, resources };
    await rm(join(source, "selected.gpr"));
    await expect(
      copyExistingGhidraProject(source, destination, selection),
    ).rejects.toMatchObject({ _tag: "ConfigurationError" });
    expect(await readdir(destination)).toEqual([]);
    await writeFile(join(source, "other.gpr"), "marker");
    await symlink("other.gpr", join(source, "selected.gpr"));
    await expect(
      copyExistingGhidraProject(source, destination, selection),
    ).rejects.toMatchObject({ _tag: "ConfigurationError" });
    expect(await readdir(destination)).toEqual([]);
  },
);

it("copies only the committed project with exact multi-chunk, empty and private files", async () => {
  const { source, destination } = await fixture({ sharedParent: true });
  const unrelated = join(source, "unrelated.gpr");
  if (process.platform === "win32")
    await writeFile(unrelated, "unrelated marker");
  else await symlink("unrelated-missing-project", unrelated);
  const large = Buffer.alloc(256 * 1024 + 17, 0x41);
  large[0] = 0x5a;
  large[256 * 1024] = 0x7e;
  await writeFile(join(source, "selected.rep", "data"), large);
  await writeFile(join(source, "selected.rep", "empty"), Buffer.alloc(0));

  const commitment = await resolveGhidraProject(
    { path: join(source, "selected.gpr"), programName: "target.elf" },
    { path: "/tmp/target.elf" },
    resources,
  );
  await copyExistingGhidraProject(source, destination, {
    projectName: "selected",
    expectedSha256: commitment.sha256,
    resources,
  });

  expect((await readdir(destination)).sort()).toEqual([
    "selected.gpr",
    "selected.rep",
  ]);
  expect(await readFile(join(destination, "selected.gpr"), "utf8")).toBe(
    "marker",
  );
  expect(
    (await readFile(join(source, "selected.rep", "data"))).equals(large),
  ).toBe(true);
  if (process.platform === "win32")
    expect(await readFile(unrelated, "utf8")).toBe("unrelated marker");
  else expect(await readlink(unrelated)).toBe("unrelated-missing-project");
  expect(
    (await readFile(join(destination, "selected.rep", "data"))).equals(large),
  ).toBe(true);
  expect(
    await readFile(join(destination, "selected.rep", "empty")),
  ).toHaveLength(0);
  expect(
    await fingerprintGhidraProject(destination, "selected", resources),
  ).toBe(commitment.sha256);
  if (process.platform !== "win32") {
    expect(
      (await stat(join(destination, "selected.rep", "data"))).mode & 0o777,
    ).toBe(0o600);
    expect(
      (await stat(join(destination, "selected.rep", "empty"))).mode & 0o777,
    ).toBe(0o600);
    expect((await stat(join(destination, "selected.rep"))).mode & 0o777).toBe(
      0o700,
    );
  }
});

it.each([null, "stop-copy"])(
  "preserves copy cancellation reason %j without leaving partial verification",
  async (reason) => {
    const { source, destination } = await fixture();
    const commitment = await resolveGhidraProject(
      { path: join(source, "selected.gpr"), programName: "target.elf" },
      { path: "/tmp/target.elf" },
      resources,
    );
    const controller = new AbortController();
    controller.abort(reason);
    await expect(
      copyExistingGhidraProject(source, destination, {
        projectName: "selected",
        expectedSha256: commitment.sha256,
        resources,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ _tag: "AnalysisCancelledError", cause: reason });
    expect(await readdir(destination)).toEqual([]);
  },
);

it("copies a project held open elsewhere without its leftover lock files", async () => {
  const { source, destination } = await fixture();
  for (const name of ["selected.lock", "selected.lock~"])
    await writeFile(join(source, name), "stale");
  const held = await open(join(source, "selected.rep", "data"), "r+");
  onTestFinished(() => held.close());
  const expectedSha256 = await fingerprintGhidraProject(
    source,
    "selected",
    resources,
  );
  await copyExistingGhidraProject(source, destination, {
    projectName: "selected",
    expectedSha256,
    resources,
  });
  expect((await readdir(destination)).sort()).toEqual([
    "selected.gpr",
    "selected.rep",
  ]);
  expect(await readFile(join(source, "selected.lock"), "utf8")).toBe("stale");
});

it.runIf(process.platform === "win32")(
  "names a project file locked by another process and how to recover",
  async () => {
    const { source, destination } = await fixture();
    const expectedSha256 = await fingerprintGhidraProject(
      source,
      "selected",
      resources,
    );
    const locked = join(await realpath(source), "selected.rep", "data");
    await lockFromAnotherProcess(locked);
    const message = `Ghidra project file is locked by another program, probably Ghidra (EBUSY): ${locked}. Close the program that has the project open, then retry.`;
    const failure = {
      _tag: "AnalysisCapabilityUnavailableError",
      reason: message,
      userMessage: message,
      retry: "same_call",
      cause: { code: "EBUSY" },
    };
    await expect(
      resolveGhidraProject(
        { path: join(source, "selected.gpr") },
        { path: join(source, "target.exe") },
        resources,
      ),
    ).rejects.toMatchObject({
      ...failure,
      operation: "resolve_analysis_profile",
    });
    await expect(
      copyExistingGhidraProject(source, destination, {
        projectName: "selected",
        expectedSha256,
        resources,
      }),
    ).rejects.toMatchObject({ ...failure, operation: "open_binary" });
  },
);

it.each(["open", "write"] as const)(
  "does not blame Ghidra when the private copy is busy on %s",
  async (syscall) => {
    const { source, destination } = await fixture();
    const expectedSha256 = await fingerprintGhidraProject(
      source,
      "selected",
      resources,
    );
    const copy = join(destination, "selected.gpr");
    const busy = Object.assign(new Error(`EBUSY: ${syscall}`), {
      code: "EBUSY",
      syscall,
      ...(syscall === "open" ? { path: copy } : {}),
    });
    if (syscall === "open") destinationOpen.failures.set(copy, busy);
    else {
      const probe = await open(join(source, "selected.gpr"));
      const write = vi
        .spyOn(Object.getPrototypeOf(probe) as typeof probe, "write")
        .mockRejectedValue(busy);
      await probe.close();
      onTestFinished(() => write.mockRestore());
    }
    onTestFinished(() => destinationOpen.failures.clear());
    const failure: unknown = await copyExistingGhidraProject(
      source,
      destination,
      { projectName: "selected", expectedSha256, resources },
    ).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ cause: busy });
    expect(failure).not.toBeInstanceOf(AnalysisCapabilityUnavailableError);
    expect(String(failure)).not.toContain("probably Ghidra");
  },
);

it("copies a project whose source and destination exceed 260 characters", async () => {
  const { source, destination } = await fixture();
  const nested = join(...Array.from({ length: 4 }, () => "d".repeat(70)));
  const longSource = join(source, nested);
  const longDestination = join(destination, nested);
  await mkdir(join(longSource, "selected.rep"), { recursive: true });
  await mkdir(longDestination, { recursive: true });
  await writeFile(join(longSource, "selected.gpr"), "marker");
  await writeFile(join(longSource, "selected.rep", "data"), "long program");
  const commitment = await resolveGhidraProject(
    { path: join(longSource, "selected.gpr") },
    { path: join(source, "target.exe") },
    resources,
  );
  await copyExistingGhidraProject(commitment.project_path, longDestination, {
    projectName: "selected",
    expectedSha256: commitment.sha256,
    resources,
  });
  expect(
    await readFile(join(longDestination, "selected.rep", "data"), "utf8"),
  ).toBe("long program");
});

it("keeps the runtime copy private and removes it when startup is cancelled", async () => {
  const { source } = await fixture();
  const targetPath = join(source, "target.exe");
  await writeFile(targetPath, "target");
  const windows = process.platform === "win32";
  const icacls = (...parameters: string[]) =>
    execFileSync(
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"),
      parameters,
      { encoding: "utf8" },
    );
  const everyoneFullControl = "*S-1-1-0:(OI)(CI)F";
  if (windows) icacls(source, "/grant", everyoneFullControl, "/T", "/Q");
  const expectedSha256 = await fingerprintGhidraProject(
    source,
    "selected",
    resources,
  );
  const controller = new AbortController();
  let runtimeRoot = "";
  let copied = "";
  let aclEntries: string[] = [];
  const client = new GhidraClient({
    targetPath,
    targetSha256: createHash("sha256").update("target").digest("hex"),
    providerVersion: "fixture",
    profileDigest: "b".repeat(64),
    launcher: {
      async launch(session) {
        runtimeRoot = session.runtimeRoot;
        const projectRoot = join(runtimeRoot, "project");
        await mkdir(projectRoot, { recursive: true });
        await copyExistingGhidraProject(source, projectRoot, {
          projectName: "selected",
          expectedSha256,
          resources,
        });
        const data = join(projectRoot, "selected.rep", "data");
        copied = await readFile(data, "utf8");
        if (windows)
          aclEntries = icacls(data)
            .split(/\r?\n/u)
            .filter((line) => line.includes(":("));
        controller.abort("stop after copy");
        controller.signal.throwIfAborted();
        throw new Error("unreachable");
      },
    },
  });
  onTestFinished(async () => {
    await client.close();
  });
  expect((await client.start(controller.signal)).ok).toBe(false);
  expect(copied).toBe("original program");
  if (windows) {
    const inheritedUserAndSystem = aclEntries;
    expect(inheritedUserAndSystem).toHaveLength(2);
    for (const entry of inheritedUserAndSystem)
      expect(entry).toMatch(/:\(I\)\(F\)/u);
  }
  await client.close();
  await expect(access(runtimeRoot)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(source, "selected.rep", "data"), "utf8")).toBe(
    "original program",
  );
});

it.runIf(process.platform === "win32")(
  "removes the partial runtime copy when a project file is locked",
  async () => {
    const { source } = await fixture();
    const targetPath = join(source, "target.exe");
    await writeFile(targetPath, "target");
    const expectedSha256 = await fingerprintGhidraProject(
      source,
      "selected",
      resources,
    );
    await lockFromAnotherProcess(join(source, "selected.rep", "data"));
    let runtimeRoot = "";
    let partial: string[] = [];
    const client = new GhidraClient({
      targetPath,
      targetSha256: createHash("sha256").update("target").digest("hex"),
      providerVersion: "fixture",
      profileDigest: "b".repeat(64),
      launcher: {
        async launch(session) {
          runtimeRoot = session.runtimeRoot;
          const projectRoot = join(runtimeRoot, "project");
          await mkdir(projectRoot, { recursive: true });
          try {
            await copyExistingGhidraProject(source, projectRoot, {
              projectName: "selected",
              expectedSha256,
              resources,
            });
          } finally {
            partial = await readdir(projectRoot);
          }
          throw new Error("unreachable");
        },
      },
    });
    onTestFinished(async () => {
      await client.close();
    });
    expect((await client.start()).ok).toBe(false);
    expect(partial).toContain("selected.gpr");
    await client.close();
    await expect(access(runtimeRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);
