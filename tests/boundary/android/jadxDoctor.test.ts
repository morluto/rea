import { createFakeJdk } from "../../fixtures/android/jadxJavaHome.js";
import {
  HOST_PLATFORM,
  type HostPlatform,
} from "../../../src/platform/HostPlatform.js";
import { createTestArtifactResourceScope } from "../../fixtures/artifactResourceScope.js";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it as test } from "vitest";

import { inspectJadxProvider as inspectProvider } from "../../../src/android/JadxDoctor.js";
import { JADX_RELEASE } from "../../../src/android/JadxRelease.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeJadxJarInventory } from "../../fixtures/android/jadxJar.js";
import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";

const inspectJadxProvider = (
  environment: Parameters<typeof inspectProvider>[0],
  host: HostPlatform = HOST_PLATFORM,
) =>
  inspectProvider(
    environment,
    createTestArtifactResourceScope().forCloseOwners(),
    host,
  );

const it = test.skipIf(process.platform === "win32");

const createInstallation = async (jdk: { readonly major?: number } = {}) => {
  const root = await createTestTempDirectory("rea-jadx-doctor-");
  const jar = join(root, "jadx-headless-mcp.jar");
  const javaHome = await createFakeJdk(root, jdk);
  await writeJadxJarInventory(jar);
  return { root, environment: { REA_JADX_MCP_JAR: jar, JAVA_HOME: javaHome } };
};

it.each([
  { settings: {}, timeoutMs: 120_000 },
  {
    settings: {
      REA_JADX_HEAP_MIB: "4096",
      REA_JADX_ACTIVE_PROCESSOR_COUNT: "8",
      REA_JADX_OPERATION_TIMEOUT_MS: "900000",
    },
    timeoutMs: 900_000,
  },
])(
  "publishes the validated selection for registration ($settings)",
  async ({ settings, timeoutMs }) => {
    const { root, environment } = await createInstallation();
    const link = join(root, "current.jar");
    await symlink(environment.REA_JADX_MCP_JAR, link);
    const selected = { ...environment, REA_JADX_MCP_JAR: link, ...settings };

    const inspection = await inspectJadxProvider({
      ...selected,
      UNRELATED_SETTING: "ignored",
    });

    expect(inspection).toMatchObject({
      id: "jadx",
      configured: true,
      available: true,
      providerVersion: null,
      checks: [
        {
          name: "configuration",
          ok: true,
          code: null,
          classification: "healthy",
          details: { operation_timeout_ms: timeoutMs },
        },
      ],
    });
    expect(inspection.registrationEnvironment).toEqual(selected);
  },
);

const refusals: readonly {
  readonly selection: string;
  readonly change: Readonly<Record<string, string | undefined>>;
  readonly host?: HostPlatform;
  readonly jdk?: { readonly major: number };
  readonly jar?: "malformed" | "partial";
  readonly code: string;
  readonly classification: string;
  readonly detail?: string;
  readonly repairs: readonly string[];
  readonly avoids?: string;
}[] = [
  {
    selection: "a missing Java runtime",
    change: { JAVA_HOME: "/missing-jdk" },
    code: "runtime_missing",
    classification: "missing_dependency",
    repairs: ["JAVA_HOME"],
    avoids: "REA_JADX_MCP_JAR",
  },
  {
    selection: "a relative JAVA_HOME",
    change: { JAVA_HOME: "relative/path" },
    code: "open_options_invalid",
    classification: "config_drift",
    repairs: ["JAVA_HOME"],
    avoids: "REA_JADX_MCP_JAR",
  },
  {
    selection: "an unset JAR",
    change: { REA_JADX_MCP_JAR: undefined },
    code: "not_configured",
    classification: "missing_analysis_engine",
    repairs: [JADX_RELEASE.url, JADX_RELEASE.sha256],
  },
  {
    selection: "a relative JAR",
    change: { REA_JADX_MCP_JAR: "tools/jadx-headless-mcp.jar" },
    code: "open_options_invalid",
    classification: "config_drift",
    detail: '"tools/jadx-headless-mcp.jar"',
    repairs: ["REA_JADX_MCP_JAR"],
  },
  {
    selection: "a file that is not a JAR",
    change: {},
    jar: "malformed",
    code: "version_unresolved",
    classification: "config_drift",
    detail: "REA_JADX_MCP_JAR",
    repairs: ["REA_JADX_MCP_JAR"],
  },
  {
    selection: "a JAR without the bridge classes",
    change: {},
    jar: "partial",
    code: "unsupported_version",
    classification: "config_drift",
    repairs: ["REA_JADX_MCP_JAR"],
  },
  {
    selection: "an invalid heap",
    change: { REA_JADX_HEAP_MIB: "not-a-number" },
    code: "open_options_invalid",
    classification: "config_drift",
    repairs: ["REA_JADX_HEAP_MIB"],
    avoids: "JAVA_HOME",
  },
  {
    selection: "an invalid deadline",
    change: { REA_JADX_OPERATION_TIMEOUT_MS: "2147483648" },
    code: "open_options_invalid",
    classification: "config_drift",
    repairs: ["REA_JADX_OPERATION_TIMEOUT_MS"],
    avoids: "REA_JADX_MCP_JAR",
  },
  {
    selection: "a Java runtime older than 17",
    change: {},
    jdk: { major: 11 },
    code: "unsupported_version",
    classification: "missing_dependency",
    repairs: ["JDK"],
    avoids: "REA_JADX_MCP_JAR",
  },
  {
    selection: "an unsupported host",
    change: {},
    host: { platform: "sunos", architecture: "x64" },
    code: "unsupported_host",
    classification: "unsupported_host",
    repairs: ["Linux"],
  },
  {
    selection: "missing Windows native controls",
    change: {},
    host: { platform: "win32", architecture: "x64" },
    code: "runtime_missing",
    classification: "missing_dependency",
    repairs: ["Windows x64 REA package"],
    avoids: "JAVA_HOME",
  },
];

it.each(refusals)(
  "classifies $selection and names its own repair",
  async (refusal) => {
    const { environment } = await createInstallation(refusal.jdk);
    if (refusal.jar === "malformed")
      await writeFile(environment.REA_JADX_MCP_JAR, "not a Java archive");
    if (refusal.jar === "partial")
      await writeOrderedZip(environment.REA_JADX_MCP_JAR, [
        "com/atxx/jhmcp/JadxSession.class",
      ]);
    const selected = { ...environment, ...refusal.change };

    const inspection = await inspectJadxProvider(selected, refusal.host);

    expect(inspection).toMatchObject({
      id: "jadx",
      configured: selected.REA_JADX_MCP_JAR !== undefined,
      available: false,
      providerVersion: null,
      checks: [
        {
          name: "configuration",
          ok: false,
          code: refusal.code,
          classification: refusal.classification,
          detail: expect.stringContaining(refusal.detail ?? ""),
        },
      ],
    });
    expect(inspection.registrationEnvironment).toEqual({});
    const remediation = inspection.checks[0]?.remediation;
    for (const repair of refusal.repairs) expect(remediation).toContain(repair);
    if (refusal.avoids !== undefined)
      expect(remediation).not.toContain(refusal.avoids);
  },
);

it("retains Java probe diagnostics and directs recovery for unparseable modules", async () => {
  const root = await createTestTempDirectory("rea-jadx-doctor-unparseable-");
  const jar = join(root, "jadx-headless-mcp.jar");
  await writeJadxJarInventory(jar);
  const javaHome = join(root, "fake-jdk");
  const bin = join(javaHome, "bin");
  const java = join(bin, "java");
  await mkdir(bin, { recursive: true });
  await writeFile(java, "#!/bin/sh\nprintf 'jdk.compiler@21\\n'\n");
  await chmod(java, 0o700);

  const inspection = await inspectJadxProvider({
    REA_JADX_MCP_JAR: jar,
    JAVA_HOME: javaHome,
  });

  expect(inspection.checks[0]?.code).toBe("version_unresolved");
  expect(inspection.checks[0]?.remediation).toContain("java --list-modules");
  expect(inspection.checks[0]?.remediation).not.toContain("REA_JADX_MCP_JAR");
  expect(inspection.checks[0]?.details).toMatchObject({
    java_executable: expect.any(String),
  });
});
