import { describe, expect, it } from "vitest";

import {
  ARTIFACT_FORMAT_IDS,
  type ArtifactFormatId,
} from "../../domain/artifactGraph.js";
import { evidenceSubjectFormatSchema } from "../../domain/evidenceSubject.js";
import {
  ARTIFACT_FORMATS,
  type ArtifactReaderConstruction,
} from "../artifactFormats.js";
import { createArtifactReader } from "../createArtifactReader.js";

const NUITKA_FORMAT_ID = "nuitka" as ArtifactFormatId;

const construction = (
  admission?: ArtifactReaderConstruction["admission"],
): ArtifactReaderConstruction => ({
  environment: {},
  unreadableDirectories: "fail",
  admission,
});

describe("nuitka format identity contracts", () => {
  it("registers nuitka as an artifact format id", () => {
    expect(ARTIFACT_FORMAT_IDS).toContain("nuitka");
  });

  it("declares a container descriptor with its own reader limitation", () => {
    const descriptor = ARTIFACT_FORMATS[NUITKA_FORMAT_ID];

    expect(descriptor, "nuitka must have a format descriptor").toBeDefined();
    if (descriptor === undefined) return;
    expect(descriptor.occurrenceContainer).toBe(true);
    expect(descriptor.retainClassifiedSource).toBe(true);
    expect(descriptor.extractable).toBe(true);
    expect(descriptor.readerLimitation).toBeTruthy();
    expect("createReader" in descriptor).toBe(true);
  });

  it("accepts nuitka as a persisted evidence subject format", () => {
    expect(evidenceSubjectFormatSchema.parse("nuitka")).toBe("nuitka");
  });

  it("refuses nuitka reader construction without admission", () => {
    expect(() =>
      createArtifactReader("/target/app", NUITKA_FORMAT_ID, construction()),
    ).toThrowError(
      "Nuitka inventory requires its classifier admission carrying validated structure facts",
    );
  });

  it("keeps the undefined-reader refusal channel for formats without readers", () => {
    expect(
      createArtifactReader("/target/app", "file", construction()),
    ).toBeUndefined();
  });
});
