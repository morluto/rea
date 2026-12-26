import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import { lazyLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import {
  accessedApi,
  accessedApis,
  importingMacho,
} from "../fixtures/privacyManifest.js";
import { INFO_PLIST } from "../fixtures/provisioningProfile.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const localMcp = lazyLocalToolsMcp();

cliTest(
  "matches privacy reports and refusals across CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-privacy-cli-");
    const app = join(root, "Fixture.app");
    await mkdir(app);
    await writeFile(join(app, "Info.plist"), INFO_PLIST);
    await writeFile(
      join(app, "Fixture"),
      importingMacho(["_stat", "_mach_absolute_time"]),
    );
    await writeFile(
      join(app, "PrivacyInfo.xcprivacy"),
      accessedApis(accessedApi("FileTimestamp", ["C617.1"])),
    );
    const { client } = await localMcp();
    const inspect = (path: string) =>
      Promise.all([
        cli.run({ arguments: ["inspect-privacy-manifests", path, "--json"] }),
        client.callTool({
          name: "inspect_privacy_manifests",
          arguments: { path },
        }),
      ]);
    const [command, response] = await inspect(app);
    expect(command.exitCode, command.stderr).toBe(0);
    const contract = toolContract("inspect_privacy_manifests");
    const [fromCli, fromMcp] = [command.json, response.structuredContent].map(
      (value) => contract.outputSchema.parse(value).normalized_result,
    );
    expect(fromCli).toMatchObject({
      artifact: { path: app, format: "directory" },
      summary: { manifests: 1, invalid_manifests: 0, missing_declarations: 1 },
    });
    expect(fromMcp).toEqual(fromCli);

    const text = join(root, "notes.txt");
    await writeFile(text, "not an app");
    const [refused, refusedMcp] = await inspect(text);
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "unsupported_target",
      details: { failure_kind: "unrecognized" },
    });
    expect(parseMcpToolError(refusedMcp).error.code).toBe("unsupported_target");
  },
);
