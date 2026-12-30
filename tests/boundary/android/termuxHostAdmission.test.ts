import { join } from "node:path";

import { expect, it as test, vi } from "vitest";

import { inspectJadxAvailability } from "../../../src/android/JadxConfiguration.js";
import { createDoctorHostFixture } from "../../../src/application/Doctor.fixture.js";
import {
  runDoctor,
  systemDoctorHost,
} from "../../../src/application/Doctor.js";
import type { HostPlatform } from "../../../src/platform/HostPlatform.js";
import { createSystemProcessOwnershipHost } from "../../../src/process/ProcessOwnershipObservation.js";
import { createFakeJdk } from "../../fixtures/android/jadxJavaHome.js";
import { writeJadxJarInventory } from "../../fixtures/android/jadxJar.js";
import { createTestArtifactResourceScope } from "../../fixtures/artifactResourceScope.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

vi.mock(
  import("../../../src/contracts/catalog/defaultCatalogIdentity.js"),
  () =>
    import("../../../src/contracts/catalog/defaultCatalogIdentity.fixture.js"),
);

const it = test.skipIf(process.platform === "win32");

const androidHost: HostPlatform = {
  platform: "android",
  architecture: "arm64",
};

it.each([
  ["Termux identified by its version", { TERMUX_VERSION: "0.118.3" }, true],
  [
    "Termux identified by its prefix",
    { PREFIX: "/data/data/com.termux/files/usr" },
    true,
  ],
  ["Android outside Termux", {}, false],
  ["Android with a non-Termux prefix", { PREFIX: "/usr" }, false],
] as const)(
  "%s gets one host decision from doctor, JADX and process ownership",
  async (_name, markers, admitted) => {
    const root = await createTestTempDirectory("rea-termux-admission-");
    const jar = join(root, "jadx-headless-mcp.jar");
    await writeJadxJarInventory(jar);
    const environment = {
      REA_JADX_MCP_JAR: jar,
      JAVA_HOME: await createFakeJdk(root),
      ...markers,
    };

    const system = systemDoctorHost({ ...androidHost, environment });
    try {
      const report = await runDoctor(
        undefined,
        createDoctorHostFixture({
          ...androidHost,
          macosVersion: () => Promise.resolve(undefined),
          linuxDistribution: () => system.linuxDistribution(),
          executable: () => Promise.resolve(false),
        }),
      );
      expect(report.checks.find(({ name }) => name === "host")).toMatchObject(
        admitted
          ? { ok: true }
          : { ok: false, classification: "unsupported_host" },
      );
    } finally {
      await system.close?.();
    }

    await expect(
      inspectJadxAvailability(environment, {
        host: androidHost,
        resourceOwner: createTestArtifactResourceScope().forCloseOwners(),
      }),
    ).resolves.toMatchObject(
      admitted
        ? { status: "available" }
        : { status: "unavailable", code: "unsupported_host" },
    );

    const ownership = createSystemProcessOwnershipHost(
      androidHost.platform,
      environment,
    );
    expect(ownership.platform).toBe(admitted ? "linux" : "android");
    expect(ownership.processIdentities !== undefined).toBe(admitted);
  },
);
