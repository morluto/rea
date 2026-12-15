import { join } from "node:path";

import { expect } from "vitest";

import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "rejects explicit ASC package inspection without JADX fallback and keeps omitted backend on JADX",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-asc-cli-package-");
    const apk = join(root, "fixture.apk");
    await writeOrderedZip(apk, ["AndroidManifest.xml", "classes.dex"]);
    const environment = { REA_LOG_LEVEL: "silent" };

    const asc = await cli.run({
      arguments: ["inspect-android-package", apk, "--backend", "asc", "--json"],
      environment,
    });
    expect(asc.exitCode).toBe(1);
    expect(asc.json).toMatchObject({
      code: "capability_unavailable",
      details: {
        provider_id: "asc",
        operation: "inspect_android_package",
        reason: expect.stringContaining(
          "DroidASC currently supports only search_android_classes",
        ),
      },
    });

    const omitted = await cli.run({
      arguments: ["inspect-android-package", apk, "--json"],
      environment,
    });
    expect(omitted.exitCode).toBe(1);
    expect(omitted.json).toMatchObject({
      code: "capability_unavailable",
      details: {
        provider_id: "jadx",
        operation: "inspect_android_package",
        reason: expect.stringContaining("REA_JADX_MCP_JAR"),
      },
    });
  },
);
