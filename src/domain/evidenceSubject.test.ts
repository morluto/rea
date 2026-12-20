import { describe, expect, it } from "vitest";

import { analysisSnapshotSchema } from "./analysisSnapshot.js";
import {
  BINARY_ARCHITECTURES,
  RAW_ONLY_ARCHITECTURES,
} from "./binaryTargetTypes.js";
import { evidenceBundleSchema } from "./evidenceBundle.js";
import { evidenceSchema } from "./evidence.js";
import { evidenceSubjectFormatSchema } from "./evidenceSubject.js";

const evidenceSubject = evidenceSchema.shape.subject;
const snapshotSubject =
  analysisSnapshotSchema.shape.entries.element.shape.execution.shape.subject;
const digest = "a".repeat(64);
const addressedSelection = {
  kind: "addressed-program",
  version: 1,
  architecture_variant: "armv7-m",
  vector_table_address: "0x8000000",
};

describe("persisted observation subject declarations", () => {
  it("keeps Evidence and cache admission aligned for every format and architecture", () => {
    expect(snapshotSubject).toBe(evidenceSubject);
    for (const format of evidenceSubjectFormatSchema.options) {
      for (const architecture of [
        ...BINARY_ARCHITECTURES,
        null,
        "unsupported",
      ]) {
        const declaration = { format, architecture };
        const evidence = evidenceSubject.safeParse({
          identity: {
            kind: "file",
            sha256: digest,
            ...declaration,
            selection:
              format === "intel-hex-program" ? addressedSelection : null,
          },
          name: "fixture",
          local_path: "/tmp/fixture",
        });
        const allowed =
          architecture !== "unsupported" &&
          (format === "gamecube-dol"
            ? architecture === "powerpc"
            : format === "intel-hex-program"
              ? architecture === "arm"
              : format === "raw-binary" ||
                !(RAW_ONLY_ARCHITECTURES as readonly unknown[]).includes(
                  architecture,
                ));
        expect(evidence.success, JSON.stringify(declaration)).toBe(allowed);
        const manifest = evidenceBundleSchema.shape.artifacts.element.safeParse(
          {
            ...declaration,
            digest: { sha256: digest },
          },
        );
        expect(manifest.success, JSON.stringify(declaration)).toBe(allowed);
      }
    }
  });

  it("pairs canonical addressed selections with the executable format", () => {
    const program = {
      kind: "file",
      sha256: digest,
      format: "intel-hex-program",
      architecture: "arm",
      selection: addressedSelection,
    };
    const archive = { ...program, format: "intel-hex", architecture: null };
    const accepts = (identity: unknown, kind: "executable" | "archive") => [
      evidenceSubject.safeParse({
        identity,
        name: "fixture",
        local_path: "/tmp/fixture.hex",
      }).success,
      analysisSnapshotSchema.shape.target.safeParse({ kind, identity }).success,
    ];
    expect(accepts(program, "executable")).toEqual([true, true]);
    expect(accepts({ ...archive, selection: null }, "archive")).toEqual([
      true,
      true,
    ]);
    expect(accepts(archive, "archive")).toEqual([false, false]);
    expect(
      accepts({ ...program, architecture: "arm64" }, "executable"),
    ).toEqual([false, false]);
    for (const selection of [
      null,
      { kind: "entry-point", entry_point: "0x8000000" },
      { ...addressedSelection, version: 2 },
      { ...addressedSelection, architecture_variant: "arm64" },
      { ...addressedSelection, entry_point: "0x8000100" },
      ...["0x08000000", "0xA000000", "0x100000000", "0x8000004"].map(
        (vector_table_address) => ({
          ...addressedSelection,
          vector_table_address,
        }),
      ),
    ]) {
      expect(accepts({ ...program, selection }, "executable")).toEqual([
        false,
        false,
      ]);
    }
  });

  it("preserves each persistence envelope's handling of additional fields", () => {
    expect(
      evidenceSubject.safeParse({
        identity: {
          kind: "file",
          sha256: digest,
          format: "pe",
          architecture: null,
          selection: null,
        },
        name: "fixture",
        local_path: "/tmp/fixture",
        extra: true,
      }).success,
    ).toBe(false);
  });
});
