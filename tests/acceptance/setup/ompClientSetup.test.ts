import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "OMP rejects a reserved profile name without writing a fallback",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-omp-invalid-profile-");
    const agent = join(home, "selected agent");
    const config = join(agent, "mcp.json");
    const original = '{"mcpServers":{"other":{"command":"other-server"}}}\n';
    await mkdir(agent);
    await writeFile(config, original);
    const run = (args: readonly string[], profile: string) =>
      cli.run({
        arguments: args,
        cwd: home,
        environment: {
          USERPROFILE: home,
          PI_CODING_AGENT_DIR: agent,
          OMP_PROFILE: profile,
        },
      });
    for (const option of ["--dry-run", "--yes"]) {
      const rejected = await run(
        ["setup", "--client", "omp", option, "--json"],
        "con.txt",
      );
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.json).toMatchObject({
        status: "needs_human",
        plannedActions: [],
        appliedActions: [],
        remediation: expect.stringContaining('Invalid OMP profile "con.txt"'),
      });
    }
    expect(await readFile(config, "utf8")).toBe(original);
    for (const path of [
      config + ".rea.backup",
      join(home, ".omp", "agent"),
      join(home, ".agents", "skills"),
    ])
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });

    const doctor = await run(
      ["doctor", "--client", "omp", "--json"],
      "con.txt",
    );
    expect(doctor.exitCode).not.toBe(0);
    expect(doctor.json).toMatchObject({
      identity: {
        registrations: expect.arrayContaining([
          expect.objectContaining({
            client: "omp",
            state: "unknown",
            command: [],
            command_identity: "unknown",
            remediation: expect.stringContaining(
              "Windows reserved device name",
            ),
          }),
        ]),
      },
      scope_checks: expect.arrayContaining([
        expect.objectContaining({
          name: "registration:omp",
          ok: false,
          classification: "unknown",
        }),
      ]),
    });
    const unrelated = await run(
      ["setup", "--client", "qwen_code", "--yes", "--json"],
      "Bad Name",
    );
    expect(unrelated.exitCode).toBe(0);
    expect(unrelated.json).toMatchObject({ status: "ready" });
  },
);
