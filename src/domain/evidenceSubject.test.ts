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

describe("persisted observation subject declarations", () => {
  it("keeps Evidence and cache admission aligned for every format and architecture", () => {
    // A snapshot entry commits to its Evidence record's subject, so cache
    // admission parses the Evidence subject declaration itself.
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
            selection: null,
          },
          name: "fixture",
          local_path: "/tmp/fixture",
        });
        const allowed =
          architecture !== "unsupported" &&
          (format === "gameboy-rom"
            ? architecture === "sm83"
            : format === "gamecube-dol"
              ? architecture === "powerpc"
              : format === "raw-binary" ||
                (architecture !== "sm83" &&
                  !(RAW_ONLY_ARCHITECTURES as readonly unknown[]).includes(
                    architecture,
                  )));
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
});
