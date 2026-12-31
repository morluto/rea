import { expect, it } from "vitest";
import {
  artifactBatchConcurrencySchema,
  artifactBatchManifestSchema,
} from "./artifactBatchManifest.js";

const archive = { id: "build", path: "./build.zip" };

it("preserves caller paths, IDs and inspection controls and accepts an empty manifest", () => {
  const flash = {
    id: " flash ",
    path: "image.bin",
    format: "esp-flash-image",
    flash_offset: "0x1000",
    partition_table_offset: "0x8000",
    integrity_policy: "record-and-continue",
    artifact_limits: { expanded_bytes: 1024 },
  };
  const strict = { ...archive, id: "strict", integrity_policy: "fail" };
  const items = [archive, strict, flash];
  expect(artifactBatchManifestSchema.parse({ items })).toStrictEqual({ items });
  expect(artifactBatchManifestSchema.parse({ items: [] })).toEqual({
    items: [],
  });
});

it("identifies the later duplicate ID even for a different path", () => {
  expect(
    artifactBatchManifestSchema.safeParse({
      items: [archive, { ...archive, path: "other.zip" }],
    }),
  ).toMatchObject({
    success: false,
    error: { issues: [{ path: ["items", 1, "id"] }] },
  });
});

it.each([
  {},
  { items: null },
  { items: [], provider: "ida" },
  { items: [null] },
  { items: [{ id: "missing" }] },
  { items: [{ ...archive, id: " " }] },
  { items: [{ ...archive, path: "" }] },
  { items: [{ ...archive, path: "  " }] },
  { items: [{ ...archive, path: "https://example.test/build.zip" }] },
  { items: [{ ...archive, path: "a\0b" }] },
  { items: [{ ...archive, provider_id: "ghidra" }] },
  { items: [{ ...archive, tool: "open_binary" }] },
  { items: [{ ...archive, format: "raw-binary" }] },
  { items: [{ ...archive, flash_offset: "0x1000" }] },
  {
    items: [
      { ...archive, format: "esp-flash-image", partition_table_offset: "0x1" },
    ],
  },
  { items: [{ ...archive, integrity_policy: "ignore" }] },
  { items: [{ ...archive, integrity_policy: undefined }] },
  { items: [{ ...archive, artifact_limits: { expanded_bytes: 0 } }] },
  { items: [{ ...archive, artifact_limits: { zip: { unknown: 1 } } }] },
])("rejects invalid or non-inspection inputs %#", (manifest) => {
  expect(artifactBatchManifestSchema.safeParse(manifest).success).toBe(false);
});

it("defaults to four and permits only one through eight concurrent inspections", () => {
  expect(artifactBatchConcurrencySchema.parse(undefined)).toBe(4);
  for (const valid of [1, 8])
    expect(artifactBatchConcurrencySchema.parse(valid)).toBe(valid);
  for (const invalid of [0, -1, 1.5, 9, "2", null])
    expect(artifactBatchConcurrencySchema.safeParse(invalid).success).toBe(
      false,
    );
});
