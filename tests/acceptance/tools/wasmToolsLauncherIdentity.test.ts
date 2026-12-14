import { createHash } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  readFile,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { z } from "zod";

import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { wasmArtifactSchema } from "../../../src/domain/wasm/wasmArtifact.js";
import { observeProcessStartIdentity } from "../../../src/process/ProcessOwnershipObservation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { moduleWasmBytes } from "../../fixtures/wasm/artifact.js";

const TOOL = "wasm-tools";
const commandTraceSchema = z.object({
  arguments: z.array(z.string()),
  pid: z.int().positive(),
  cwd: z.string(),
  run_id: z.string(),
  version: z.boolean(),
  snapshot_sha256: z.string().nullable(),
});
const fixtureUrl = (name: string) =>
  fileURLToPath(new URL(`../../fixtures/wasm/${name}`, import.meta.url));

const createFixture = async () => {
  const root = await createTestTempDirectory("rea-wasm-tools-launcher-");
  const artifact = join(root, "selected module.wasm");
  const hold = join(root, "hold-decoder");
  const trace = join(root, "commands.jsonl");
  const scratch = join(root, "scratch");
  const runner = join(root, "wasm-tools-runner.cjs");
  await mkdir(scratch);
  const bytes = moduleWasmBytes();
  await writeFile(artifact, bytes);
  await writeFile(
    runner,
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    const version = args[0] === "--version";
    const snapshot_sha256 = version ? null : require("node:crypto").createHash("sha256").update(fs.readFileSync("module.wasm")).digest("hex");
    fs.appendFileSync(process.env.REA_WASM_TOOLS_TEST_TRACE, JSON.stringify({ arguments: args, pid: process.pid, version, cwd: process.cwd(), run_id: process.env.REA_PROCESS_RUN_ID, snapshot_sha256 }) + "\\n");
    const reply = (variable) => process.stdout.write(fs.readFileSync(process.env[variable]));
    if (version) {
      process.stdout.write("wasm-tools 1.264.0\\n");
      if (process.env.REA_WASM_TOOLS_TEST_REVOKE_COMMAND)
        fs.chmodSync(process.env.REA_WASM_TOOLS_TEST_REVOKE_COMMAND, 0);
    }
    else if (args[0] === "objdump") reply("REA_WASM_TOOLS_TEST_DUMP");
    else if (args[0] === "print" && args.includes("--skeleton")) reply("REA_WASM_TOOLS_TEST_SKELETON");
    else if (args[0] === "print") {
      const decode = () => reply("REA_WASM_TOOLS_TEST_WAT");
      if (fs.existsSync(process.env.REA_WASM_TOOLS_TEST_HOLD)) {
        setTimeout(decode, 4000);
      } else { decode(); }
    }
  `,
  );
  const install = async (directory: string, decoy = false) => {
    await mkdir(directory, { recursive: true });
    const path = join(directory, TOOL);
    await writeFile(
      path,
      decoy
        ? "#!/bin/sh\nprintf 'unselected-decoy\\n'\n"
        : `#!/bin/sh\nexec "$REA_WASM_TOOLS_TEST_NODE" "$REA_WASM_TOOLS_TEST_RUNNER" "$@"\n`,
      { mode: 0o700 },
    );
    return path;
  };
  const environment = {
    ...process.env,
    REA_WASM_TOOLS_TEST_NODE: process.execPath,
    REA_WASM_TOOLS_TEST_RUNNER: runner,
    REA_WASM_TOOLS_TEST_DUMP: fixtureUrl("objdump.txt"),
    REA_WASM_TOOLS_TEST_WAT: fixtureUrl("decoded.wat"),
    REA_WASM_TOOLS_TEST_SKELETON: fixtureUrl("skeleton.wat"),
    REA_WASM_TOOLS_TEST_HOLD: hold,
    REA_WASM_TOOLS_TEST_TRACE: trace,
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
  };
  return {
    root,
    artifact,
    bytes,
    hold,
    trace,
    scratch,
    install,
    environment,
  };
};

cliTest.skipIf(process.platform === "win32")(
  "cleans up a real selected wasm-tools interpreter shim after a command deadline",
  async ({ cli }) => {
    const fixture = await createFixture();
    const selected = await fixture.install(
      join(fixture.root, "selected tools"),
    );
    const invoke = (timeout: number) =>
      cli.run({
        arguments: [
          "inspect-wasm-artifact",
          fixture.artifact,
          "--command-timeout-ms",
          String(timeout),
          "--json",
        ],
        environment: {
          ...fixture.environment,
          REA_WASM_TOOLS_PATH: selected,
        },
      });
    const control = await invoke(10_000);
    expect(control.exitCode, `${control.stderr}\n${control.stdout}`).toBe(0);
    const evidence = parseEvidence(control.json);
    const report = wasmArtifactSchema.parse(evidence.normalized_result);
    expect(report.artifact.sha256).toBe(
      createHash("sha256").update(fixture.bytes).digest("hex"),
    );
    expect(report.validation).toBe("valid");
    const trace = (await readFile(fixture.trace, "utf8"))
      .trim()
      .split("\n")
      .map((line) => commandTraceSchema.parse(JSON.parse(line)));
    expect(trace.map((command) => command.arguments)).toEqual([
      ["--version"],
      ...report.tool_profile.commands.map((command) => command.arguments),
    ]);
    expect(new Set(trace.map(({ cwd }) => cwd)).size).toBe(1);
    for (const command of trace) {
      expect(
        command.cwd.startsWith(join(fixture.scratch, "rea-wasm-tools-")),
      ).toBe(true);
      expect(command.run_id).toMatch(/^rea-wasm-tools-/u);
      expect(command.snapshot_sha256).toBe(
        command.version ? null : report.artifact.sha256,
      );
    }
    expect(await readdir(fixture.scratch)).toEqual([]);

    await writeFile(fixture.hold, "hold this invocation");
    try {
      const invocation = await invoke(2_000);
      expect(invocation.exitCode, invocation.stderr).toBe(1);
      const failure = analysisErrorProjectionSchema.parse(invocation.json);
      expect(failure, invocation.stdout).toMatchObject({
        code: "provider_timeout",
        details: {
          partial_observation: {
            normalized_result: {
              validation: "valid",
              artifact: { sha256: report.artifact.sha256 },
            },
          },
        },
      });
      expect(await readdir(fixture.scratch)).toEqual([]);
      expect((await readFile(fixture.artifact)).equals(fixture.bytes)).toBe(
        true,
      );
    } finally {
      const commands = (await readFile(fixture.trace, "utf8"))
        .trim()
        .split("\n")
        .map((line) => commandTraceSchema.parse(JSON.parse(line)));
      const decoder = commands.findLast(
        (command) =>
          command.arguments[0] === "print" &&
          !command.arguments.includes("--skeleton"),
      );
      if (decoder === undefined)
        throw new Error("No decoder process was observed");
      await expect
        .poll(() =>
          observeProcessStartIdentity(decoder.pid, undefined, decoder.run_id),
        )
        .toBeUndefined();
    }
  },
);

cliTest.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "retains completed wasm-tools version output when its post-command fingerprint read is denied",
  async ({ cli }) => {
    const fixture = await createFixture();
    const revoked = await fixture.install(join(fixture.root, "tools"));
    try {
      const invocation = await cli.run({
        arguments: ["inspect-wasm-artifact", fixture.artifact, "--json"],
        environment: {
          ...fixture.environment,
          REA_WASM_TOOLS_PATH: revoked,
          REA_WASM_TOOLS_TEST_REVOKE_COMMAND: revoked,
        },
      });
      expect(invocation.exitCode, invocation.stderr).toBe(1);
      const failure = analysisErrorProjectionSchema.parse(invocation.json);
      expect(failure, invocation.stdout).toMatchObject({
        code: "capability_unavailable",
        details: {
          captured_output: {
            stdout: "wasm-tools 1.264.0\n",
            stderr: "",
            truncated: false,
            exit_code: 0,
            signal: null,
          },
        },
      });
      expect((await readFile(fixture.artifact)).equals(fixture.bytes)).toBe(
        true,
      );
      expect(await readdir(fixture.scratch)).toEqual([]);
    } finally {
      await chmod(revoked, 0o700);
    }
  },
);

cliTest.skipIf(process.platform === "win32")(
  "launches a selected wasm-tools symlink with its own sibling resources and fingerprints the canonical executable",
  async ({ cli }) => {
    const fixture = await createFixture();
    const targets = join(fixture.root, "canonical tools");
    const selected = join(fixture.root, "selected links");
    const target = await fixture.install(targets);
    await mkdir(selected);
    await writeFile(
      join(selected, "wasm-tools-environment"),
      "# selected installation resource\n",
    );
    const script = await readFile(target, "utf8");
    await writeFile(
      target,
      script.replace(
        "#!/bin/sh\n",
        '#!/bin/sh\n. "${0%/*}/wasm-tools-environment"\n',
      ),
    );
    const link = join(selected, TOOL);
    await symlink(target, link);
    const invocation = await cli.run({
      arguments: ["inspect-wasm-artifact", fixture.artifact, "--json"],
      environment: { ...fixture.environment, REA_WASM_TOOLS_PATH: link },
    });
    expect(
      invocation.exitCode,
      `${invocation.stderr}\n${invocation.stdout}`,
    ).toBe(0);
    const report = wasmArtifactSchema.parse(
      parseEvidence(invocation.json).normalized_result,
    );
    expect(report.tool_profile.commands.map(({ path }) => path)).toEqual(
      report.tool_profile.commands.map(() => target),
    );
    for (const command of report.tool_profile.commands)
      expect(command.sha256).toBe(
        createHash("sha256")
          .update(await readFile(command.path))
          .digest("hex"),
      );
    expect((await readFile(fixture.artifact)).equals(fixture.bytes)).toBe(true);
    expect(await readdir(fixture.scratch)).toEqual([]);
  },
);

cliTest.skipIf(process.platform === "win32")(
  "selects a wasm-tools path through literal symlink and parent traversal",
  async ({ cli }) => {
    const fixture = await createFixture();
    const intended = join(fixture.root, "intended");
    await mkdir(join(intended, "nested"), { recursive: true });
    await symlink(join(intended, "nested"), join(fixture.root, "alias"));
    const selected = await fixture.install(join(intended, "tools"));
    const decoy = await fixture.install(join(fixture.root, "tools"), true);
    const invocation = await cli.run({
      arguments: ["inspect-wasm-artifact", fixture.artifact, "--json"],
      environment: {
        ...fixture.environment,
        REA_WASM_TOOLS_PATH: `${fixture.root}/alias/../tools/${TOOL}`,
      },
    });
    expect(
      invocation.exitCode,
      `${invocation.stderr}\n${invocation.stdout}`,
    ).toBe(0);
    const report = wasmArtifactSchema.parse(
      parseEvidence(invocation.json).normalized_result,
    );
    expect(report.tool_profile.commands.map(({ path }) => path)).toEqual(
      report.tool_profile.commands.map(() => selected),
    );
    for (const command of report.tool_profile.commands)
      expect(command.sha256).toBe(
        createHash("sha256")
          .update(await readFile(command.path))
          .digest("hex"),
      );
    expect(report.artifact.path).toBe(fixture.artifact);
    expect((await readFile(fixture.artifact)).equals(fixture.bytes)).toBe(true);
    expect(await readdir(fixture.scratch)).toEqual([]);
    await expect(access(decoy)).resolves.toBeUndefined();
  },
);
