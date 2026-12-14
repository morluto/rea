import { expect, it } from "vitest";
import { buildNativePeFixture } from "../dotnet/ManagedPe.fixture.js";
import { engineLibrary } from "../../tests/fixtures/uniffiLibrary.js";
import { findUniffiExportConvention } from "./DesktopUniffiExports.js";

const reader = (bytes: Buffer) => (offset: number, length: number) =>
  Promise.resolve(bytes.subarray(offset, offset + length));
const scan = (bytes: Buffer, pause = () => Promise.resolve()) =>
  findUniffiExportConvention(reader(bytes), bytes.length, "x.dll", pause);

it("names the namespace a UniFFI contract-version export declares", async () => {
  await expect(scan(engineLibrary())).resolves.toEqual({ namespace: "engine" });
  await expect(scan(buildNativePeFixture())).resolves.toBeNull();
});

it("propagates cancellation from pause and the caller's read failures", async () => {
  const cancelled = new Error("cancelled");
  await expect(
    scan(engineLibrary(), () => Promise.reject(cancelled)),
  ).rejects.toBe(cancelled);
  const exhausted = new Error("budget");
  const bytes = engineLibrary();
  await expect(
    findUniffiExportConvention(
      () => Promise.reject(exhausted),
      bytes.length,
      "x.dll",
      () => Promise.resolve(),
    ),
  ).rejects.toBe(exhausted);
});
