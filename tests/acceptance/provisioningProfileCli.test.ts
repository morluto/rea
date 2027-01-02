import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { lazyLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import {
  APP_ENTITLEMENTS,
  cmsMessage,
  INFO_PLIST,
  profilePlist,
  signedMacho,
} from "../fixtures/provisioningProfile.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const localMcp = lazyLocalToolsMcp();

cliTest(
  "matches app bundle comparisons and refusals across CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-provisioning-cli-");
    const app = join(root, "Fixture.app");
    await mkdir(app);
    await writeFile(join(app, "Info.plist"), INFO_PLIST);
    await writeFile(
      join(app, "Fixture"),
      signedMacho({ xml: APP_ENTITLEMENTS }),
    );
    await writeFile(
      join(app, "embedded.mobileprovision"),
      cmsMessage(profilePlist()),
    );
    const { client } = await localMcp();
    const [command, response] = await Promise.all([
      cli.run({ arguments: ["inspect-provisioning-profile", app, "--json"] }),
      client.callTool({
        name: "inspect_provisioning_profile",
        arguments: { path: app },
      }),
    ]);
    expect(command.exitCode, command.stderr).toBe(0);
    const contract = contractNamed(
      BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
      "inspect_provisioning_profile",
    );
    const [fromCli, fromMcp] = [command.json, response.structuredContent].map(
      (value) => contract.outputSchema.parse(value).normalized_result,
    );
    expect(fromCli).toMatchObject({
      selection: "bundle",
      profile: { distribution: { kind: "development-or-ad-hoc" } },
      entitlement_comparison: { status: "compared" },
    });
    expect({ ...fromMcp, observed_at: null }).toEqual({
      ...fromCli,
      observed_at: null,
    });

    const text = join(root, "notes.mobileprovision");
    await writeFile(text, "not a profile");
    const [refused, refusedMcp] = await Promise.all([
      cli.run({ arguments: ["inspect-provisioning-profile", text, "--json"] }),
      client.callTool({
        name: "inspect_provisioning_profile",
        arguments: { path: text },
      }),
    ]);
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "unsupported_target",
      details: { failure_kind: "unrecognized" },
    });
    expect(parseMcpToolError(refusedMcp).error.code).toBe("unsupported_target");
  },
);
