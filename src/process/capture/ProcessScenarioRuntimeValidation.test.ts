import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  rm,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { delimiter, join } from "node:path";
import { expect, it } from "vitest";

import {
  AnalysisAccessDeniedError,
  AnalysisInputError,
} from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { resolveProcessScenarioRuntimePaths } from "./ProcessScenarioRuntimeValidation.js";
import { processScenarioSchema } from "../../domain/process/processScenario.js";
import { withoutSearchPermission } from "../../../tests/fixtures/permissionDenial.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";

it.skipIf(process.platform === "win32")(
  "resolves a literal backslash in a POSIX executable basename through PATH",
  async () => {
    const root = await createTestTempDirectory("rea-process-posix-basename-");
    const bin = join(root, "bin");
    await mkdir(bin);
    const command = "selected\\node";
    const selected = join(bin, command);
    await symlink(process.execPath, selected);
    const resolved = await resolveProcessScenarioRuntimePaths(
      processScenarioSchema.parse({
        executable: command,
        working_directory: root,
        environment: { PATH: bin },
      }),
      process.env,
      process.platform,
    );
    expect(resolved.executable).toBe(selected);
  },
);

it.skipIf(process.platform === "win32")(
  "preserves the caller-selected executable symlink for process invocation",
  async () => {
    const root = await createTestTempDirectory("rea-process-executable-alias-");
    const alias = join(root, "chosen-node");
    await symlink(process.execPath, alias);

    const resolved = await resolveProcessScenarioRuntimePaths(
      processScenarioSchema.parse({
        executable: alias,
        working_directory: root,
        environment: { PATH: "" },
      }),
      process.env,
      process.platform,
    );
    expect(resolved.executable).toBe(alias);
  },
);

it.skipIf(process.platform !== "win32")(
  "resolves a Windows executable using the scenario PATH and PATHEXT",
  async () => {
    const root = await createTestTempDirectory("rea-process-path-");
    const selected = join(root, "selected");
    const ambient = join(root, "ambient");
    await mkdir(selected);
    await mkdir(ambient);
    await writeFile(join(selected, "tool.com"), "");
    await writeFile(join(selected, "tool.exe"), "");
    await chmod(join(selected, "tool.exe"), 0o755);
    const scenario = processScenarioSchema.parse({
      executable: "tool",
      working_directory: root,
      environment: { Path: selected, PathExt: ".exe" },
    });
    const candidate = join(selected, "tool.exe");
    const resolved = await resolveProcessScenarioRuntimePaths(
      scenario,
      { PATH: ambient, PATHEXT: ".com;.exe" },
      "win32",
    );
    expect(resolved.executable).toBe(candidate);
  },
);

it("reports an invalid selected PATHEXT ahead of the inherited value", async () => {
  const root = await createTestTempDirectory("rea-process-invalid-pathext-");
  const scenario = processScenarioSchema.parse({
    executable: "tool",
    working_directory: root,
    environment: { PathExt: "EXE" },
  });
  await expect(
    resolveProcessScenarioRuntimePaths(
      scenario,
      { PATH: "C:\\tools", PATHEXT: ".EXE" },
      "win32",
    ),
  ).rejects.toMatchObject({
    issues: [
      {
        path: ["executable"],
        message: expect.stringContaining('PATHEXT entry "EXE"'),
      },
    ],
  });
});

const runtimePathOutcome = async (scenario: unknown): Promise<unknown> => {
  try {
    return await resolveProcessScenarioRuntimePaths(
      processScenarioSchema.parse(scenario),
      process.env,
      process.platform,
    );
  } catch (cause: unknown) {
    return cause;
  }
};

const expectInvalidPath = async (
  scenario: unknown,
  field: "working_directory" | "executable",
  selected: string,
  diagnostic: string,
) => {
  const failure = await runtimePathOutcome(scenario);
  if (!(failure instanceof AnalysisInputError))
    throw new Error("Expected invalid scenario input", { cause: failure });
  expect(failure.issues[0]?.message).toContain(diagnostic);
  expect(projectAnalysisError(failure)).toMatchObject({
    code: "invalid_request",
    details: {
      operation: "capture_process_scenario",
      issues: [
        {
          path: [field],
          reason: "invalid_value",
          message: expect.stringContaining(selected),
        },
      ],
    },
  });
};

it("reports the selected file or its alias as an invalid working directory", async () => {
  const root = await createTestTempDirectory("rea-process-invalid-cwd-");
  const file = join(root, "selected-file");
  await writeFile(file, "not a directory");
  const check = (selected: string) =>
    expectInvalidPath(
      { executable: process.execPath, working_directory: selected },
      "working_directory",
      selected,
      "not a directory",
    );
  await check(file);
  if (process.platform !== "win32") {
    const alias = join(root, "alias-file");
    await symlink(file, alias);
    await check(alias);
  }
});

it("reports an executable directory as invalid input", async () => {
  const root = await createTestTempDirectory(
    "rea-process-executable-directory-",
  );
  const directory = join(root, "tool-directory");
  await mkdir(directory);
  await expectInvalidPath(
    { executable: directory, working_directory: root },
    "executable",
    directory,
    "not a regular file",
  );
});

it.skipIf(process.platform === "win32")(
  "reports a non-executable regular file as invalid input",
  async () => {
    const root = await createTestTempDirectory("rea-process-non-executable-");
    const selected = join(root, "not-executable");
    await writeFile(selected, "not executable");
    await chmod(selected, 0o644);
    await expectInvalidPath(
      { executable: selected, working_directory: root },
      "executable",
      selected,
      "EACCES",
    );
  },
);

const SKIP_PERMISSIONS =
  process.platform === "win32" || process.getuid?.() === 0;

const deniedFixture = async () => {
  const root = await createTestTempDirectory("rea-process-denied-");
  const denied = join(root, "denied");
  await mkdir(join(denied, "cwd"), { recursive: true });
  const tool = join(denied, "tool");
  await writeFile(tool, "#!/bin/sh\n", { mode: 0o755 });
  return { root, denied, tool };
};

it.skipIf(SKIP_PERMISSIONS).each(["working_directory", "executable"] as const)(
  "reports search-denied %s as host access denial",
  async (field) => {
    const { root, denied, tool } = await deniedFixture();
    const cwd = join(denied, "cwd");
    const failure = await withoutSearchPermission(denied, () =>
      runtimePathOutcome(
        field === "working_directory"
          ? { executable: process.execPath, working_directory: cwd }
          : { executable: "denied/tool", working_directory: root },
      ),
    );
    if (!(failure instanceof AnalysisAccessDeniedError))
      throw new Error("Expected host access denial", { cause: failure });
    expect(projectAnalysisError(failure)).toMatchObject({
      code: "access_denied",
      details: {
        operation: "capture_process_scenario",
        path: field === "working_directory" ? cwd : tool,
        system_code: "EACCES",
        boundary: "filesystem-read",
      },
    });
  },
);

it.skipIf(SKIP_PERMISSIONS)(
  "continues a PATH search past a search-denied directory",
  async () => {
    const { root, denied } = await deniedFixture();
    const bin = join(root, "bin");
    await mkdir(bin);
    const tool = join(bin, "tool");
    await writeFile(tool, "#!/bin/sh\n", { mode: 0o755 });
    await withoutSearchPermission(denied, async () => {
      const resolved = await resolveProcessScenarioRuntimePaths(
        processScenarioSchema.parse({
          executable: "tool",
          working_directory: root,
          environment: { PATH: [denied, bin].join(delimiter) },
        }),
        process.env,
        process.platform,
      );
      expect(resolved.executable).toBe(tool);
      await expectInvalidPath(
        {
          executable: "tool",
          working_directory: root,
          environment: { PATH: denied },
        },
        "executable",
        join(denied, "tool"),
        "EACCES",
      );
    });
  },
);

it.skipIf(process.platform === "win32").each(["absolute", "relative", "PATH"])(
  "preserves native symlink/.. traversal for a %s executable",
  async (selection) => {
    const root = await createTestTempDirectory("rea-process-native-path-");
    const intended = join(root, "intended");
    await mkdir(join(intended, "nested"), { recursive: true });
    await symlink(join(intended, "nested"), join(root, "alias"));
    for (const [directory, text] of [
      [root, "decoy"],
      [intended, "intended"],
    ] as const)
      await writeFile(
        join(directory, "probe"),
        `#!/bin/sh\nprintf '${text}'\n`,
        { mode: 0o755 },
      );
    const command =
      selection === "absolute"
        ? `${root}/alias/../probe`
        : selection === "relative"
          ? "alias/../probe"
          : "probe";
    const { executable } = await resolveProcessScenarioRuntimePaths(
      processScenarioSchema.parse({
        executable: command,
        working_directory: root,
        environment: { PATH: "alias/.." },
      }),
      process.env,
      process.platform,
    );
    expect(await realpath(executable)).toBe(join(intended, "probe"));
    expect(execFileSync(executable, { encoding: "utf8", timeout: 2000 })).toBe(
      "intended",
    );
  },
);

it.skipIf(process.platform === "win32")(
  "distinguishes an unset PATH from empty and relative PATH selections",
  async () => {
    const root = await createTestTempDirectory("rea-process-absent-path-");
    const localShell = join(root, "sh");
    await writeFile(localShell, "#!/bin/sh\nprintf local-shell\n", {
      mode: 0o755,
    });
    const scenario = processScenarioSchema.parse({
      executable: "sh",
      working_directory: root,
    });
    const unset = await resolveProcessScenarioRuntimePaths(
      scenario,
      {},
      process.platform,
    );
    expect(unset.executable).not.toBe(localShell);
    expect(
      execFileSync(unset.executable, ["-c", "printf system-shell"], {
        env: {},
        encoding: "utf8",
        timeout: 2000,
      }),
    ).toBe("system-shell");
    for (const environment of [{ PATH: "" }, { PATH: "." }]) {
      const selected = await resolveProcessScenarioRuntimePaths(
        { ...scenario, environment },
        { PATH: "/usr/bin:/bin" },
        process.platform,
      );
      expect(selected.executable).toBe(localShell);
    }
    const inheritedEmpty = await resolveProcessScenarioRuntimePaths(
      scenario,
      {
        PATH: "",
      },
      process.platform,
    );
    expect(inheritedEmpty.executable).toBe(localShell);
    await rm(localShell);
    await expect(
      resolveProcessScenarioRuntimePaths(
        { ...scenario, environment: { PATH: "" } },
        {},
        process.platform,
      ),
    ).rejects.toBeInstanceOf(AnalysisInputError);
  },
);
