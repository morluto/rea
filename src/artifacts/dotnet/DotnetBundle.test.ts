import { expect, it } from "vitest";
import { bufferByteSource } from "../../domain/byteSource.js";
import { dotnetBundleFixture } from "./DotnetBundle.fixture.js";
import {
  DOTNET_BUNDLE_SIGNATURE,
  findDotnetBundleHeader,
  readDotnetBundle,
} from "./DotnetBundle.js";

it("bounds the marker search independently of the manifest extent", async () => {
  const { bytes, headerOffset } = dotnetBundleFixture();
  const end =
    bytes.indexOf(DOTNET_BUNDLE_SIGNATURE) + DOTNET_BUNDLE_SIGNATURE.length;
  const source = bufferByteSource(bytes);
  expect(
    await findDotnetBundleHeader(source, undefined, end - 1),
  ).toBeUndefined();
  expect(await findDotnetBundleHeader(source, undefined, end)).toBe(
    headerOffset,
  );
  expect((await readDotnetBundle(source, headerOffset)).files[0]?.path).toBe(
    "App.dll",
  );
});

it("distinguishes a missing declared range from a short source read", async () => {
  const { bytes, headerOffset } = dotnetBundleFixture();
  const truncated = bufferByteSource(bytes.subarray(0, headerOffset + 2), 0);
  await expect(readDotnetBundle(truncated, headerOffset)).rejects.toMatchObject(
    { reason: "truncated" },
  );
  const short = { ...truncated, size: bytes.length };
  for (const result of [
    () => findDotnetBundleHeader(short),
    () => readDotnetBundle(short, headerOffset),
  ]) {
    await expect(result()).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
    });
  }
});
