import { withCanonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import {
  copyFile,
  mkdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { cpSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processTest } from "../../support/process/processFixture.js";
import { resolveSwiftcCompileTimeoutMs } from "../../../src/process/DarwinProcessRunTokenReader.js";

const preparationBudget =
  process.platform === "darwin" ? resolveSwiftcCompileTimeoutMs() : 0;

async function prepareController(controller: string) {
  await mkdir(join(controller, "scripts"), { recursive: true });
  await copyFile(
    "scripts/verify-release-artifact.mjs",
    join(controller, "scripts/verify-release-artifact.mjs"),
  );
  cpSync("scripts/lib", join(controller, "scripts/lib"), {
    recursive: true,
  });
  await mkdir(join(controller, "bridge"), { recursive: true });
  cpSync("bridge/process", join(controller, "bridge/process"), {
    recursive: true,
  });
  cpSync("src", join(controller, "src"), {
    recursive: true,
    filter: (source) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(source),
  });
  await copyFile("package.json", join(controller, "package.json"));
  await symlink(
    resolve("node_modules"),
    join(controller, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

processTest.skipIf(process.platform === "win32")(
  "fails without declared runtime, then rehearses an installed tarball and rejects catalog drift",
  { timeout: Math.min(2_147_483_647, 4 * preparationBudget + 210_000) },
  async ({ processes }) => {
    const root = await createTestTempDirectory("rea-release-canary-");
    const candidate = join(root, "candidate");
    const controller = join(root, "controller");
    const { version } = z
      .object({ version: z.string() })
      .parse(JSON.parse(await readFile("package.json", "utf8")));
    const harness = await createApplicationMcpHarness();
    let snapshot;
    try {
      const tools = await harness.client.listTools();
      const sessionDefinition = tools.tools.find(
        ({ name }) => name === "binary_session",
      );
      if (sessionDefinition === undefined)
        throw new Error("Canary snapshot omitted binary_session");
      snapshot = {
        serverInfo: harness.client.getServerVersion(),
        protocolVersion: harness.client.getNegotiatedProtocolVersion(),
        tools,
        reply: await harness.client.callTool(
          { name: "binary_session", arguments: {} },
          { toolDefinition: withCanonicalOutputSchema(sessionDefinition) },
        ),
      };
    } finally {
      await harness.close();
    }
    await mkdir(join(candidate, "scripts"), { recursive: true });
    await writeFile(
      join(candidate, "package.json"),
      JSON.stringify({
        name: "rea-agents",
        version,
        type: "module",
        files: ["scripts"],
        scripts: { preinstall: 'node -e "process.exit(42)"' },
      }),
    );
    await copyFile(
      "tests/fixtures/mcpDoctorReply.mjs",
      join(candidate, "scripts/replay.mjs"),
    );
    await writeFile(
      join(candidate, "scripts/reply.json"),
      JSON.stringify(snapshot),
    );
    await writeFile(
      join(candidate, "scripts/rea.mjs"),
      `
import { fileURLToPath } from "node:url";
if (process.argv[2] === "mcp") {
  process.argv[2] = fileURLToPath(new URL("./reply.json", import.meta.url));
  await import("./replay.mjs");
} else if (["--help", "--llms"].includes(process.argv[2])) {
  console.log("REA fixture CLI");
} else { process.exitCode = 1; }
`,
    );
    const pack = async () => {
      const result = await processes.run(
        "npm",
        ["pack", "--ignore-scripts", "--json"],
        { cwd: candidate },
      );
      expect(result.exitCode, result.stderr).toBe(0);
      const [{ filename }] = z
        .tuple([z.object({ filename: z.string() })])
        .parse(JSON.parse(result.stdout));
      return join(candidate, filename);
    };
    const tarball = await pack();
    await prepareController(controller);
    const invoke = (selected = tarball) =>
      processes.run(
        process.execPath,
        [
          join(controller, "scripts/verify-release-artifact.mjs"),
          selected,
          version,
        ],
        {
          cwd: controller,
          env: { ...process.env, npm_config_allow_scripts: "rea-test-control" },
          timeoutMs: Math.min(2_147_483_647, preparationBudget + 30_000),
        },
      );
    const missing = await invoke();
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("ERR_MODULE_NOT_FOUND");
    expect(missing.stderr).toMatch(
      /dist[/\\]config[/\\]mcpTargetEnvironment\.js/u,
    );
    await symlink(
      resolve("dist"),
      join(controller, "dist"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const successful = await invoke();
    expect(successful.exitCode, successful.stderr).toBe(0);
    const result = JSON.parse(successful.stdout);
    expect(result).toMatchObject({
      package: "rea-agents",
      version,
      source: tarball,
      mcpTools: snapshot.tools.tools.length,
      canonicalMcpTools: snapshot.tools.tools.length,
    });
    if (process.platform !== "win32")
      expect(result.verifier_run.process_lineage).toMatchObject({
        status: "verified",
        descendants: [],
      });
    snapshot.tools.tools.pop();
    await writeFile(
      join(candidate, "scripts/reply.json"),
      JSON.stringify(snapshot),
    );
    await pack();
    const drifted = await invoke();
    expect(drifted.exitCode).toBe(1);
    expect(drifted.stderr).toContain("invalid canonical tool catalog");
    for (const identity of [
      { name: "rea-agents", version: "0.0.0" },
      { name: "unexpected-package", version },
    ]) {
      await writeFile(
        join(candidate, "package.json"),
        JSON.stringify({ ...identity, type: "module", files: ["scripts"] }),
      );
      const mismatched = await invoke(await pack());
      expect(mismatched.exitCode).toBe(1);
      expect(mismatched.stderr).toContain(
        `Installed package identity is ${identity.name}@${identity.version}, expected rea-agents@${version}`,
      );
    }
  },
);
