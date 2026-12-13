import { describe, expect, it } from "vitest";

import { artifactIntegrityPolicySchema } from "./artifactIntegrityPolicy.js";

describe("artifactIntegrityPolicySchema", () => {
  it("defaults undefined input to fail", () => {
    expect(artifactIntegrityPolicySchema.parse(undefined)).toBe("fail");
  });

  it("accepts explicit policy modes", () => {
    expect(artifactIntegrityPolicySchema.parse("fail")).toBe("fail");
    expect(artifactIntegrityPolicySchema.parse("record-and-continue")).toBe(
      "record-and-continue",
    );
  });

  it("rejects unknown or non-string policy values", () => {
    expect(artifactIntegrityPolicySchema.safeParse("ignore").success).toBe(
      false,
    );
    expect(artifactIntegrityPolicySchema.safeParse("").success).toBe(false);
    expect(artifactIntegrityPolicySchema.safeParse(null).success).toBe(false);
    expect(artifactIntegrityPolicySchema.safeParse(42).success).toBe(false);
  });
});
