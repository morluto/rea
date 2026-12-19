import { expect } from "vitest";
import { elf } from "../../../src/domain/binaryTarget.fixture.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";

workspaceCliTest(
  "reports an explicit headless installation error before launching an interpreter",
  async ({ cli, workspace }) => {
    const target = await workspace.write("target.elf", elf(2, 1, 62));
    const installDir = workspace.path("missing-installation");
    const result = await cli.run({
      arguments: [
        "decompile",
        target,
        "main",
        "--provider",
        "binary-ninja-headless",
        "--json",
      ],
      environment: {
        ...workspace.environment,
        BINARY_NINJA_INSTALL_DIR: installDir,
        REA_LOG_LEVEL: "silent",
      },
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject({
      remediation: {
        action: expect.stringContaining("BINARY_NINJA_INSTALL_DIR"),
      },
      details: {
        selection_reason: "provider_unavailable",
        requested_provider_id: "binary-ninja-headless",
        rejections: expect.arrayContaining([
          expect.objectContaining({
            provider_id: "binary-ninja-headless",
            origin: "availability",
            reason: expect.stringContaining(installDir),
          }),
        ]),
      },
    });
    expect(result.json).not.toHaveProperty(
      "details.provider_id_at_open_completion",
    );
  },
);
