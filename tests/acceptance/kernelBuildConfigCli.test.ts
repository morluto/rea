import { fileIdentity } from "../fixtures/evidenceSubject.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  bzImageGzipFixture,
  bzImageXzFixture,
} from "../../src/native/elf/KernelBuildConfig.fixture.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";

const contract = toolContract("inspect_kernel_build_config");

cliTest(
  "resolves a relative bzImage path and pages its inflated config",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-kernel-config-cli-rel-");
    await writeFile(join(root, "bzImage"), bzImageGzipFixture());
    const result = await cli.run({
      arguments: [
        "inspect-kernel-build-config",
        "bzImage",
        "--offset",
        "8",
        "--limit",
        "1",
        "--json",
      ],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = contract.outputSchema.parse(result.json);
    expect(evidence.normalized_result.payload).toMatchObject({
      container: "bzimage",
      status: "inflated",
    });
    expect(
      evidence.normalized_result.config.entries.map((entry) => entry.name),
    ).toEqual(["CONFIG_MODULE_SIG_FORCE"]);
    expect(evidence.subject?.local_path).toBe(join(root, "bzImage"));
    expect(fileIdentity(evidence.subject).format).toBe("file");
    expect(evidence.confidence).toBe("observed");
  },
);

cliTest(
  "names an xz payload as unsupported without claiming an absent config",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-kernel-config-cli-xz-");
    const path = join(root, "bzImage");
    await writeFile(path, bzImageXzFixture());
    const result = await cli.run({
      arguments: ["inspect-kernel-build-config", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = contract.outputSchema.parse(result.json);
    expect(evidence.normalized_result).toMatchObject({
      payload: { codec: "xz", status: "unsupported" },
      next_probe: { operation: "external_decompression" },
      config: { status: "unsupported" },
    });
  },
);

cliTest(
  "advertises inspect_kernel_build_config and reads a filtered gzip payload through packaged MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-kernel-config-mcp-");
    const path = join(root, "bzImage");
    await writeFile(path, bzImageGzipFixture());
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_kernel_build_config", {
      path,
      name: "CONFIG_MODULE_SIG",
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = contract.outputSchema.parse(response.structuredContent);
    expect(evidence.normalized_result).toMatchObject({
      payload: { container: "bzimage", codec: "gzip", status: "inflated" },
      banner: { status: "present", version: "6.6.0" },
      config: {
        status: "present",
        matched_count: 1,
        entries: [{ name: "CONFIG_MODULE_SIG", kind: "m" }],
      },
    });

    const cliResult = await cli.run({
      arguments: [
        "inspect-kernel-build-config",
        path,
        "--name",
        "CONFIG_MODULE_SIG",
        "--json",
      ],
    });
    expect(cliResult.exitCode, cliResult.stderr).toBe(0);
    expect(parseEvidence(cliResult.json).normalized_result).toEqual(
      parseEvidence(response.structuredContent).normalized_result,
    );
  },
);

fileInspectionTest(
  "advertises inspect_kernel_build_config over MCP",
  async ({ client }) => {
    await expectInspectionHints(client, "inspect_kernel_build_config");
  },
);
