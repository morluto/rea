import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "vitest";

import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { androidResultSchemas } from "../../../src/domain/android/androidAnalysis.js";
import { writeJadxJarInventory } from "../../fixtures/android/jadxJar.js";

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

cliTest.skipIf(process.platform === "win32")(
  "keeps explicit JADX backend out of the JNI selection through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jni-jadx-cli-");
    const javaHome = join(root, "jdk");
    const javaBin = join(javaHome, "bin");
    const java = join(javaBin, "java");
    const apk = join(root, "fixture.apk");
    const jar = join(root, "fixture.jar");
    const bridge = fileURLToPath(
      new URL("../../fixtures/android/jadx-mcp.mjs", import.meta.url),
    );
    const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
    await mkdir(javaBin, { recursive: true });
    await writeFile(
      java,
      `#!/bin/sh
if [ "$1" = "--list-modules" ]; then
  printf 'java.base@21.0.0\\njdk.compiler@21.0.0\\n'
else
  exec ${quote(process.execPath)} ${quote(bridge)} "$@"
fi
`,
    );
    await chmod(java, 0o755);
    await writeOrderedZip(apk, ["AndroidManifest.xml", "classes.dex"]);
    await writeJadxJarInventory(jar);
    const environment = {
      JAVA_HOME: javaHome,
      REA_JADX_MCP_JAR: jar,
      REA_LOG_LEVEL: "silent",
    };
    const run = async (extra: readonly string[]) => {
      const result = await cli.run({
        arguments: [
          "inspect-android-jni-bindings",
          apk,
          "--detail",
          "complete",
          ...extra,
          "--json",
        ],
        environment,
      });
      expect(result.exitCode, result.stderr + result.stdout).toBe(0);
      const evidence = parseEvidence(result.json);
      return {
        evidence,
        report: androidResultSchemas.inspect_android_jni_bindings.parse(
          evidence.normalized_result,
        ),
      };
    };
    const omitted = await run([]);
    const explicit = await run(["--backend", "jadx"]);
    expect(explicit.evidence.provider.id).toBe("jadx");
    expect(explicit.report.selection).toEqual({});
    expect(explicit.evidence.normalized_result).toEqual(
      omitted.evidence.normalized_result,
    );
  },
);
