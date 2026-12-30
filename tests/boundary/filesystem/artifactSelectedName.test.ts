import { projectCliAnalysisResult } from "../../../src/cli/projectCliAnalysisResult.js";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { createDirectAnalysis } from "../../../src/composition/directAnalysis.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { elf } from "../../../src/domain/binaryTarget.fixture.js";
import { ArtifactProvider } from "../../../src/artifacts/ArtifactProvider.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fixture = async (
  storedName = "content-addressed-archive",
  includeAndroidManifest = true,
) => {
  const root = await createTestTempDirectory("rea-artifact-selected-name-");
  const canonical = join(root, storedName);
  const writer = new ZipWriter(new Uint8ArrayWriter());
  if (includeAndroidManifest)
    await writer.add(
      "AndroidManifest.xml",
      new TextReader(
        '<manifest package="example.fixture"><application /></manifest>',
      ),
    );
  await writer.add("payload.txt", new TextReader("same packed bytes"));
  await writeFile(canonical, await writer.close());
  return { root, canonical };
};

it.skipIf(process.platform === "win32").each([
  ["selected.apk", "canonical.ipa", "apk", "apk", true],
  ["selected.ipa", "canonical.apk", "ipa", "ipa", true],
  ["selected.unknown", "canonical.apk", "apk", "apk", true],
  ["selected.aab", "content", "zip", "zip", true],
  ["selected.aar", "physical.apk", "zip", "zip", true],
  ["selected.asar", "content", "apk", "zip", true],
  ["selected.asar", "content", "zip", "zip", false],
] as const)(
  "keeps selected %s and stored %s identity with admission %s, inventory %s and Android manifest %s",
  async (
    name,
    stored,
    admittedFormat,
    inventoryFormat,
    includeAndroidManifest,
  ) => {
    const { root, canonical } = await fixture(stored, includeAndroidManifest);
    const selected = join(root, name);
    await symlink(canonical, selected);
    const admitted = await parseBinaryTarget(selected);
    if (!admitted.ok) throw admitted.error;
    expect(admitted.value.path).toBe(canonical);
    expect(admitted.value.format).toBe(admittedFormat);
    const { runProviderAnalysis } = createDirectAnalysis({});
    const observed = parseEvidence(
      await runProviderAnalysis(selected, "inventory_artifact", {}).then(
        projectCliAnalysisResult,
      ),
    );
    expect(observed.subject?.local_path).toBe(selected);
    expect(
      artifactInventoryResultSchema.parse(observed.normalized_result).manifest
        .root_format,
    ).toBe(inventoryFormat);
    const provider = new ArtifactProvider({});
    const client = provider.createClient(admitted.value);
    try {
      const execution = await client.execute("extract_artifact", {
        output_root: join(root, "output"),
        integrity_policy: "fail",
      });
      if (!execution.ok) throw execution.error;
      expect(execution.value.subject?.path).toBe(selected);
      const result = artifactExtractionResultSchema.parse(
        execution.value.result,
      );
      expect(result.manifest.root_format).toBe(inventoryFormat);
      expect(
        await readFile(join(result.output_root, "payload.txt"), "utf8"),
      ).toBe("same packed bytes");
    } finally {
      expect(await client.close()).toEqual({ ok: true, value: null });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "reopens the same packed file under distinct package selections and reuses unchanged selection",
  async () => {
    const { root, canonical } = await fixture();
    const apk = join(root, "selected.apk");
    const ipa = join(root, "selected.ipa");
    await symlink(canonical, apk);
    await symlink(canonical, ipa);
    const provider = new ArtifactProvider({});
    const created = vi.spyOn(provider, "createClient");
    const session = createTestBinarySession(provider);
    try {
      for (const [path, format, calls] of [
        [apk, "apk", 1],
        [apk, "apk", 1],
        [ipa, "ipa", 2],
      ] as const) {
        const opened = await session.open(path);
        if (!opened.ok) throw opened.error;
        expect(created).toHaveBeenCalledTimes(calls);
        const execution = await session.execute("inventory_artifact", {});
        if (!execution.ok) throw execution.error;
        expect(execution.value.subject?.path).toBe(path);
        expect(
          artifactInventoryResultSchema.parse(execution.value.result).manifest
            .root_format,
        ).toBe(format);
      }
    } finally {
      await session.close();
      created.mockRestore();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "does not reinterpret real executable bytes from an artifact alias suffix",
  async () => {
    const root = await createTestTempDirectory("rea-artifact-executable-name-");
    const canonical = join(root, "program");
    const selected = join(root, "selected.asar");
    await writeFile(canonical, elf(2, 1, 62));
    await symlink(canonical, selected);
    const admitted = await parseBinaryTarget(selected);
    if (!admitted.ok) throw admitted.error;
    expect(admitted.value.format).toBe("elf");
    expect(admitted.value.kind).toBe("executable");
  },
);

it.skipIf(process.platform === "win32")(
  "classifies a bundle's executable by its own name and keeps the bundle facts",
  async () => {
    const root = await createTestTempDirectory("rea-artifact-bundle-name-");
    const bundle = join(root, "Fixture.app");
    await mkdir(bundle);
    const infoPlist = join(bundle, "Info.plist");
    await writeFile(
      infoPlist,
      "<plist><dict><key>CFBundleExecutable</key><string>main.js</string></dict></plist>",
    );
    const executable = join(bundle, "main.js");
    await writeFile(executable, "export const value = 1;\n");
    const admitted = await parseBinaryTarget(bundle);
    if (!admitted.ok) throw admitted.error;
    expect(admitted.value).toMatchObject({
      path: executable,
      kind: "artifact",
      format: "javascript",
      bundleInfoPlist: infoPlist,
      artifactSelectedPath: bundle,
    });
  },
);

it.skipIf(process.platform === "win32")(
  "keeps the bundle facts when the executable is a script stub with a trailing archive",
  async () => {
    const root = await createTestTempDirectory("rea-artifact-bundle-zip-");
    const bundle = join(root, "Fixture.app");
    await mkdir(bundle);
    const infoPlist = join(bundle, "Info.plist");
    await writeFile(
      infoPlist,
      "<plist><dict><key>CFBundleExecutable</key><string>main</string></dict></plist>",
    );
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("payload.txt", new TextReader("appended archive"));
    const executable = join(bundle, "main");
    await writeFile(
      executable,
      Buffer.concat([Buffer.from("#!/bin/sh\nexit 0\n"), await writer.close()]),
    );
    const admitted = await parseBinaryTarget(bundle);
    if (!admitted.ok) throw admitted.error;
    expect(admitted.value).toMatchObject({
      path: executable,
      kind: "archive",
      format: "zip",
      bundleInfoPlist: infoPlist,
      artifactSelectedPath: bundle,
    });
  },
);

it("reports a CRLF Git LFS pointer instead of an unsupported binary format", async () => {
  const root = await createTestTempDirectory("rea-artifact-lfs-crlf-");
  const selected = join(root, "texture.ktx2");
  const oid = `sha256:${"a".repeat(64)}`;
  await writeFile(
    selected,
    `version https://git-lfs.github.com/spec/v1\r\noid ${oid}\r\nsize 261536\r\n`,
  );
  expect(await parseBinaryTarget(selected)).toMatchObject({
    ok: false,
    error: {
      constraint: "file_format_rejected",
      reason: expect.stringContaining(`${oid} (261536 bytes)`),
      remediationAction: expect.stringContaining("materialized file"),
    },
  });
});

it("reports a Git LFS pointer with blank lines between fields", async () => {
  const root = await createTestTempDirectory("rea-artifact-lfs-blank-line-");
  const selected = join(root, "texture.ktx2");
  const oid = `sha256:${"a".repeat(64)}`;
  await writeFile(
    selected,
    `version https://git-lfs.github.com/spec/v1\n\noid ${oid}\nsize 261536\n`,
  );
  expect(await parseBinaryTarget(selected)).toMatchObject({
    ok: false,
    error: {
      constraint: "file_format_rejected",
      reason: expect.stringContaining(`${oid} (261536 bytes)`),
      remediationAction: expect.stringContaining("materialized file"),
    },
  });
});

it("reports a Git LFS pointer whose extension name uses uppercase letters", async () => {
  const root = await createTestTempDirectory("rea-artifact-lfs-extension-");
  const selected = join(root, "texture.ktx2");
  const oid = `sha256:${"a".repeat(64)}`;
  await writeFile(
    selected,
    `version https://git-lfs.github.com/spec/v1\next-0-MyExt ${oid}\noid ${oid}\nsize 261536\n`,
  );
  expect(await parseBinaryTarget(selected)).toMatchObject({
    ok: false,
    error: {
      constraint: "file_format_rejected",
      reason: expect.stringContaining(`${oid} (261536 bytes)`),
      remediationAction: expect.stringContaining("materialized file"),
    },
  });
});
