import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { z } from "zod";
import { nativeCallObservationInputSchema } from "../../../../src/domain/native/nativeCallObservation.js";
import {
  resolveXcrunTool,
  XcrunCommandRunner,
} from "../../../../src/providers/NativeCommandRunner.js";
import { LldbCallTracer } from "../../../../src/native/LldbCallTracer.js";
import { observeProcessStartIdentity } from "../../../../src/process/ProcessOwnershipObservation.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

const readySchema = z.object({
  pid: z.int().positive(),
  run_id: z.string().min(1),
  config_path: z.string(),
});
const shellArgument = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const exec = promisify(execFile);

const xcrunSelection = async (
  tool: string,
  environment: NodeJS.ProcessEnv,
): Promise<string> => {
  const { stdout } = await exec("/usr/bin/xcrun", ["--find", tool], {
    env: environment,
  });
  expect(stdout.endsWith("\n")).toBe(true);
  return stdout.slice(0, -1);
};

const commandLineToolsDirectory = "/Library/Developer/CommandLineTools";

/**
 * Command Line Tools ignore TOOLCHAINS, so xcrun would select the installed
 * tool and these cases would run the host's real nm or LLDB instead. The skip
 * depends on that host fact rather than on the probe's outcome, so a broken
 * fixture or an Xcode that stops honoring external toolchains fails before
 * any case launches the installed tool.
 */
const requireExternalToolchainSelection = async (
  context: Pick<TestContext, "skip">,
  bin: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> => {
  const { stdout } = await exec("/usr/bin/xcode-select", ["--print-path"], {
    env: environment,
  });
  if ((await realpath(stdout.trim())) === commandLineToolsDirectory)
    context.skip(
      "xcrun ignores external toolchains when Command Line Tools is the active developer directory; xcrun-selected tool coverage is unverified until Xcode is selected",
    );
  const probe = "rea-external-toolchain-probe";
  await writeFile(join(bin, probe), "#!/bin/sh\n", { mode: 0o755 });
  const selected = await xcrunSelection(probe, environment);
  expect(
    await realpath(dirname(selected)),
    "xcrun must select the synthetic external toolchain",
  ).toBe(await realpath(bin));
};

const externalToolchain = async (
  context: Pick<TestContext, "skip">,
  root: string,
  tool: string,
) => {
  const toolchains = join(root, "Toolchains");
  const toolchain = join(toolchains, "Audit.xctoolchain");
  const invocationPath = join(toolchain, "usr/bin", tool);
  const resolvedPath = join(root, "tool-implementation");
  await mkdir(dirname(invocationPath), { recursive: true });
  // LLVM documents this external toolchain layout and selection mechanism:
  // llvm/tools/xcode-toolchain/CMakeLists.txt. No installed toolchain is changed.
  await writeFile(
    join(toolchain, "Info.plist"),
    `<?xml version="1.0"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.rea.audit.selected</string>
<key>CompatibilityVersion</key><integer>2</integer>
</dict></plist>`,
  );
  await symlink(resolvedPath, invocationPath);
  const environment = {
    ...process.env,
    DEVELOPER_DIR: undefined,
    SDKROOT: undefined,
    EXTERNAL_TOOLCHAINS_DIR: toolchains,
    TOOLCHAINS: "org.rea.audit.selected",
    xcrun_nocache: "1",
  };
  await requireExternalToolchainSelection(
    context,
    dirname(invocationPath),
    environment,
  );
  return { invocationPath, resolvedPath, environment };
};

it.skipIf(process.platform !== "darwin")(
  "invokes the xcrun-selected native tool spelling and its sibling resources",
  async (context) => {
    const root = await createTestTempDirectory("rea-native-selection-");
    const tool = await externalToolchain(context, root, "nm");
    const source = `#!/bin/sh\nprintf '%s\\n' "$0"\ncat "$(dirname "$0")/selected-resource"\n`;
    await writeFile(tool.resolvedPath, source, { mode: 0o755 });
    await writeFile(
      join(dirname(tool.invocationPath), "selected-resource"),
      "selected sibling resource\n",
    );
    const selectedPath = await xcrunSelection("nm", tool.environment);

    const runner = new XcrunCommandRunner(tool.environment);
    try {
      const result = await runner.run("nm", [], {});
      if (!result.ok) throw result.error;
      expect(result.value.stdout).toBe(
        `${selectedPath}\nselected sibling resource\n`,
      );
      expect(result.value.executable).toBe(selectedPath);
      expect(result.value.executable).not.toBe(tool.resolvedPath);
      expect(result.value.executableSha256).toBe(
        createHash("sha256").update(source).digest("hex"),
      );
    } finally {
      expect(await runner.retryCleanup()).toEqual([]);
    }
  },
);

it.skipIf(process.platform !== "darwin")(
  "cleans an xcrun-selected LLDB wrapper after cancellation without requiring its pre-exec argv",
  async (context) => {
    const root = await createTestTempDirectory("rea-lldb-wrapper-");
    const tool = await externalToolchain(context, root, "lldb");
    const child = join(dirname(tool.invocationPath), "safe-child.mjs");
    const readyPath = join(root, "ready.json");
    // This producer launches no debugger or target. Its delayed self-exit also
    // bounds the baseline regression's deliberately refused cleanup.
    await writeFile(
      child,
      `import { readFileSync, writeFileSync } from 'node:fs';
const command = process.argv.find(value => value.startsWith('rea_trace '));
const configPath = command.slice('rea_trace '.length);
const config = JSON.parse(readFileSync(configPath, 'utf8'));
writeFileSync(config.result_path, JSON.stringify({
  status: 'launch-error', error: 'fixture deliberately launches no target',
  target_process_created: false, target_process_exit_observed: true
}));
for (const path of [config.observation_path, config.stdout_capture_path, config.stderr_capture_path])
  writeFileSync(path, '');
writeFileSync(${JSON.stringify(readyPath)}, JSON.stringify({
  pid: process.pid, run_id: process.env.REA_PROCESS_RUN_ID, config_path: configPath
}));
setTimeout(() => process.exit(0), 10000);
`,
    );
    const launcherText = `#!/bin/sh\nexec ${shellArgument(process.execPath)} "$(dirname "$0")/safe-child.mjs" "$@"\n`;
    await writeFile(tool.resolvedPath, launcherText);
    await chmod(tool.resolvedPath, 0o755);
    const { environment } = tool;
    const selected = await resolveXcrunTool("lldb", environment);
    if (!selected.ok) throw selected.error;
    expect(selected.value).toEqual({
      invocationPath: await xcrunSelection("lldb", environment),
      resolvedPath: await realpath(tool.invocationPath),
      sha256: createHash("sha256").update(launcherText).digest("hex"),
    });
    // Production discovery, acquisition and native process ownership terminate
    // the real child reached through this caller-selected external toolchain.
    const tracer = new LldbCallTracer(environment);
    const controller = new AbortController();
    const reason = new Error("caller cancels the acquired wrapper fixture");
    let started: z.infer<typeof readySchema> | undefined;
    try {
      const pending = tracer.trace(
        {
          executable: "/fixture/target-is-never-launched",
          architecture: "arm64",
          expectedSha256: "b".repeat(64),
          input: nativeCallObservationInputSchema.parse({
            breakpoints: [{ kind: "function", name: "main" }],
            duration_ms: 100,
          }),
        },
        controller.signal,
      );
      await expect
        .poll(async () => {
          started = readySchema.parse(
            JSON.parse(await readFile(readyPath, "utf8")),
          );
          return started.run_id;
        })
        .toEqual(expect.any(String));
      if (started === undefined) throw new Error("Wrapper did not start");
      const identity = await observeProcessStartIdentity(
        started.pid,
        undefined,
        started.run_id,
      );
      expect(identity?.state).toBe("readable");
      controller.abort(reason);
      const result = await pending;
      if (result.ok) throw new Error("Expected caller cancellation");
      expect(result.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
        cleanupIncomplete: false,
      });
      expect(result.error.cause).toBe(reason);
      expect(await observeProcessStartIdentity(started.pid)).toBeUndefined();
      await expect(access(dirname(started.config_path))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      controller.abort(reason);
      const closed = await tracer.close();
      if (!closed.ok && started !== undefined) {
        // The unpatched implementation retains its exact owner until the safe
        // fixture self-exits. Do not bypass ownership with an unverified PID kill.
        const pid = started.pid;
        await expect
          .poll(async () => await observeProcessStartIdentity(pid))
          .toBeUndefined();
        expect((await tracer.close()).ok).toBe(true);
      } else expect(closed.ok).toBe(true);
    }
  },
);

it.skipIf(process.platform !== "darwin")(
  "reports why the host could not establish the launched target's identity",
  async (context) => {
    const root = await createTestTempDirectory("rea-lldb-identity-");
    const tool = await externalToolchain(context, root, "lldb");
    const child = join(dirname(tool.invocationPath), "identity-child.mjs");
    // The fixture publishes the PID of a process that has already exited, as
    // a bridge would if its target vanished before the host read its identity.
    await writeFile(
      child,
      `import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const command = process.argv.find(value => value.startsWith('rea_trace '));
const config = JSON.parse(readFileSync(command.slice('rea_trace '.length), 'utf8'));
for (const path of [config.observation_path, config.stdout_capture_path, config.stderr_capture_path])
  writeFileSync(path, '');
writeFileSync(config.pid_path, String(spawnSync(process.execPath, ['-e', '0']).pid));
let ack;
while (ack === undefined) {
  try { ack = readFileSync(config.identity_ack_path, 'utf8').trim(); }
  catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
}
writeFileSync(config.result_path, JSON.stringify({
  status: 'target-identity-unavailable',
  error: 'host could not establish the launched process identity; target was stopped (ack ' + ack + ')',
  target_process_created: true
}));
`,
    );
    const launcherText = `#!/bin/sh\nexec ${shellArgument(process.execPath)} "$(dirname "$0")/identity-child.mjs" "$@"\n`;
    await writeFile(tool.resolvedPath, launcherText);
    await chmod(tool.resolvedPath, 0o755);
    const tracer = new LldbCallTracer(tool.environment);
    try {
      const result = await tracer.trace({
        executable: "/fixture/target-is-never-launched",
        architecture: "arm64",
        expectedSha256: "b".repeat(64),
        input: nativeCallObservationInputSchema.parse({
          breakpoints: [{ kind: "function", name: "main" }],
          duration_ms: 100,
        }),
      });
      if (result.ok) throw new Error("Expected an unavailable target identity");
      expect(result.error).toMatchObject({
        _tag: "ProviderAdapterError",
        diagnostics: {
          reason: expect.stringContaining("(ack unavailable)"),
          constraint: "target process start identity could not be verified",
          identity_observation: expect.stringMatching(
            /^PID \d+ had exited or was absent from the process table$/u,
          ),
        },
      });
    } finally {
      expect((await tracer.close()).ok).toBe(true);
    }
  },
);
