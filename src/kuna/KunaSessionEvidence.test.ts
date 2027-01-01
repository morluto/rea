import { describe, expect, it } from "vitest";
import { createAnalysisExecution } from "../ports/AnalysisProvider.js";
import { buildKunaExecution } from "./KunaSessionEvidence.js";
import type { KunaInstallation } from "./KunaInstallation.js";

const provider = { id: "fixture", name: "Fixture", version: "1.0" };

describe("KunaSessionEvidence pseudocodeRepresentation", () => {
  it("validates and retains pseudocodeRepresentation on AnalysisExecution", () => {
    const execution = createAnalysisExecution("fn main() {}", provider, {
      pseudocodeRepresentation: {
        language: "rust-language",
        representation: "decompiled-pseudocode",
      },
    });
    expect(execution.pseudocodeRepresentation).toEqual({
      language: "rust-language",
      representation: "decompiled-pseudocode",
    });
    expect(() =>
      createAnalysisExecution("fn main() {}", provider, {
        pseudocodeRepresentation: {},
      }),
    ).toThrow("Pseudocode representation must establish at least one fact.");
  });

  it("forwards Kuna pseudocodeRepresentation when reported and leaves it absent otherwise", () => {
    const installation = {
      version: "1.990",
      verified: true,
    } as KunaInstallation;
    const withoutFacts = buildKunaExecution(
      [],
      installation,
      {
        result: "unsafe fn f() {}",
        source: { kind: "single-function" },
        locations: [],
        limitations: [],
      },
      { state: "building" },
      "/tmp/target",
      undefined,
    );
    expect(withoutFacts.sourceDescriptor).toEqual({
      kind: "single-function-decompile",
    });
    expect(withoutFacts.pseudocodeRepresentation).toBeUndefined();
    expect(withoutFacts.rawResult ?? {}).not.toHaveProperty(
      "pseudocode_representation",
    );

    const withFacts = buildKunaExecution(
      [],
      installation,
      {
        result: "unsafe fn f() {}",
        source: { kind: "single-function" },
        pseudocodeRepresentation: { language: "rust-language" },
        locations: [],
        limitations: [],
      },
      { state: "building" },
      "/tmp/target",
      undefined,
    );
    expect(withFacts.pseudocodeRepresentation).toEqual({
      language: "rust-language",
    });
    expect(withFacts.rawResult).toMatchObject({
      pseudocode_representation: { language: "rust-language" },
    });
  });
});
