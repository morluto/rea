import { describe, expect, it } from "vitest";

import { analysisSnapshotSchema } from "./analysisSnapshot.js";
import {
  BINARY_ARCHITECTURES,
  RAW_ONLY_ARCHITECTURES,
} from "./binaryTargetTypes.js";
import { evidenceBundleSchema } from "./evidenceBundle.js";
import { evidenceSchema } from "./evidence.js";
import { evidenceSubjectFormatSchema } from "./evidenceSubject.js";
import { espAppTargetFixture } from "./espAppTarget.fixture.js";

const evidenceSubject = evidenceSchema.shape.subject;
const snapshotSubject =
  analysisSnapshotSchema.shape.entries.element.shape.execution.shape.subject;
const digest = "a".repeat(64);
const espAppSelection = {
  kind: "esp-app",
  version: 1,
  occurrence_id: espAppTargetFixture().espApp.occurrence_id,
  chip: "esp32c3",
  flash_offset: null,
  partition_table_offset: 0x9000,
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
            selection: format === "esp-app-program" ? espAppSelection : null,
          },
          name: "fixture",
          local_path: "/tmp/fixture",
        });
        const allowed =
          architecture !== "unsupported" &&
          (format === "gamecube-dol"
            ? architecture === "powerpc"
            : format === "esp-app-program"
              ? architecture === "riscv"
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

  it("requires a versioned ESP app occurrence in Evidence and snapshots", () => {
    const program = {
      kind: "file",
      sha256: digest,
      format: "esp-app-program",
      architecture: "riscv",
      selection: espAppSelection,
    };
    const accepts = (identity: unknown, kind: "executable" | "archive") => [
      evidenceSubject.safeParse({
        identity,
        name: "fixture",
        local_path: "/tmp/flash.bin",
      }).success,
      analysisSnapshotSchema.shape.target.safeParse({ kind, identity }).success,
    ];
    for (const chip of ["esp32c3", "esp32c6", "esp32h2"]) {
      const selection = { ...espAppSelection, chip };
      expect(accepts({ ...program, selection }, "executable")).toEqual([
        true,
        true,
      ]);
    }
    expect(
      accepts(
        { ...program, format: "esp-flash-image", architecture: null },
        "archive",
      ),
    ).toEqual([false, false]);
    expect(accepts({ ...program, architecture: "arm" }, "executable")).toEqual([
      false,
      false,
    ]);
    for (const selection of [
      null,
      {
        kind: "esp-flash",
        flash_offset: null,
        partition_table_offset: 0x9000,
      },
      { ...espAppSelection, version: 2 },
      { ...espAppSelection, occurrence_id: digest },
      { ...espAppSelection, chip: "esp32c61" },
      { ...espAppSelection, flash_offset: -1 },
    ]) {
      expect(accepts({ ...program, selection }, "executable")).toEqual([
        false,
        false,
      ]);
    }
  });
});
