import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "@zip.js/zip.js";
import { expect, it } from "vitest";

import {
  minimalElfImage,
  minimalMachoImage,
} from "../../fixtures/nativeHeaders.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  inventoryApplicationPackage,
  requireSuccessfulProjection,
} from "../../support/applicationSessionFixture.js";
import {
  projectAndroidApplicationEvidence,
  projectAppleApplicationEvidence,
  projectHarmonyApplicationEvidence,
} from "../../../src/application/InventoryProjectionEvidence.js";
import { androidApplicationProjectionResultSchema } from "../../../src/domain/android/androidApplication.js";
import { appleApplicationProjectionResultSchema } from "../../../src/domain/apple/appleApplication.js";
import { harmonyApplicationProjectionResultSchema } from "../../../src/domain/harmony/harmonyApplication.js";
import { hermesBytecodeFixture } from "../../fixtures/hermesBytecode.js";

const hermesBytecode = () => new Uint8ArrayReader(hermesBytecodeFixture());

const writePackage = async (
  name: string,
  entries: Readonly<Record<string, TextReader | Uint8ArrayReader>>,
): Promise<string> => {
  const path = join(await createTestTempDirectory("rea-hermes-mobile-"), name);
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [entry, reader] of Object.entries(entries))
    await writer.add(entry, reader);
  await writeFile(path, await writer.close());
  return path;
};

it("keeps a Hermes bundle as the JavaScript component of an Apple application", async () => {
  const path = await writePackage("Fixture.ipa", {
    "Payload/Fixture.app/Info.plist": new TextReader("<plist><dict/></plist>"),
    "Payload/Fixture.app/Fixture": new Uint8ArrayReader(
      Uint8Array.from(minimalMachoImage()),
    ),
    "Payload/Fixture.app/main.jsbundle": hermesBytecode(),
  });
  const projection = appleApplicationProjectionResultSchema.parse(
    requireSuccessfulProjection(
      projectAppleApplicationEvidence({
        inventory_evidence: [await inventoryApplicationPackage(path)],
      }),
    ).normalized_result,
  );

  expect(projection.components.javascript).toEqual([
    expect.objectContaining({
      path: "Payload/Fixture.app/main.jsbundle",
      format: "hermes-bytecode",
    }),
  ]);
  expect(projection.runtime_families).toEqual(
    expect.arrayContaining(["javascript", "native"]),
  );
  expect(projection.bridge_candidates).toContainEqual({
    source_path: "Payload/Fixture.app/main.jsbundle",
    native_path: "Payload/Fixture.app/Fixture",
    basis: "javascript-and-native-content",
  });
});

it("keeps a Hermes bundle as the JavaScript component of an Android application", async () => {
  const path = await writePackage("fixture.apk", {
    "AndroidManifest.xml": new Uint8ArrayReader(Uint8Array.from([3, 0, 8, 0])),
    "lib/arm64-v8a/libhermes.so": new Uint8ArrayReader(
      Uint8Array.from(minimalElfImage()),
    ),
    "assets/index.android.bundle": hermesBytecode(),
  });
  const projection = androidApplicationProjectionResultSchema.parse(
    requireSuccessfulProjection(
      projectAndroidApplicationEvidence({
        inventory_evidence: [await inventoryApplicationPackage(path)],
      }),
    ).normalized_result,
  );

  expect(projection.components.javascript).toEqual([
    expect.objectContaining({
      path: "assets/index.android.bundle",
      format: "hermes-bytecode",
    }),
  ]);
  expect(projection.runtime_families).toContain("javascript");
});

it("keeps a Hermes bundle as the JavaScript component of a HarmonyOS application", async () => {
  const path = await writePackage("Fixture.hap", {
    "module.json": new TextReader('{"module":{"name":"entry"}}'),
    "ets/modules.abc": new TextReader("panda bytecode"),
    "assets/app.hbc": hermesBytecode(),
  });
  const projection = harmonyApplicationProjectionResultSchema.parse(
    requireSuccessfulProjection(
      projectHarmonyApplicationEvidence({
        inventory_evidence: [await inventoryApplicationPackage(path)],
      }),
    ).normalized_result,
  );

  expect(projection.components.javascript).toEqual([
    expect.objectContaining({
      path: "assets/app.hbc",
      format: "hermes-bytecode",
    }),
  ]);
  expect(projection.runtime_families).toContain("javascript");
  expect(projection.unclassified_components).not.toContainEqual(
    expect.objectContaining({ path: "assets/app.hbc" }),
  );
});
