import { describe, expect, it } from "vitest";
import { pseudocodeRepresentationSchema } from "./pseudocodeRepresentation.js";

describe("pseudocodeRepresentationSchema", () => {
  it("accepts language, representation, or both and trims whitespace", () => {
    expect(
      pseudocodeRepresentationSchema.parse({ language: " rust-language " }),
    ).toEqual({ language: "rust-language" });
    expect(
      pseudocodeRepresentationSchema.parse({
        representation: " ast-pseudocode ",
      }),
    ).toEqual({ representation: "ast-pseudocode" });
    expect(
      pseudocodeRepresentationSchema.parse({
        language: "c-language",
        representation: "project-export",
      }),
    ).toEqual({ language: "c-language", representation: "project-export" });
  });

  it("rejects empty objects, blank facts, and unknown properties", () => {
    expect(pseudocodeRepresentationSchema.safeParse({}).success).toBe(false);
    expect(
      pseudocodeRepresentationSchema.safeParse({ language: "   " }).success,
    ).toBe(false);
    expect(
      pseudocodeRepresentationSchema.safeParse({
        language: "c-language",
        extra: "unexpected",
      }).success,
    ).toBe(false);
  });
});
