import { describe, expect, it } from "vitest";

import {
  RoundedAsarSize,
  asarDeclaredSizeSchema,
  asarNodeSchema,
  retainRoundedAsarSize,
} from "./asarNode.js";

describe("asarNode", () => {
  it("accepts non-negative safe numbers and rejects negative or unsafe values", () => {
    expect(asarDeclaredSizeSchema.safeParse(0).success).toBe(true);
    expect(asarDeclaredSizeSchema.safeParse(4096).success).toBe(true);
    expect(
      asarDeclaredSizeSchema.safeParse(Number.MAX_SAFE_INTEGER).success,
    ).toBe(true);

    expect(asarDeclaredSizeSchema.safeParse(-1).success).toBe(false);
    expect(
      asarDeclaredSizeSchema.safeParse(Number.MAX_SAFE_INTEGER + 1).success,
    ).toBe(false);
    expect(
      asarDeclaredSizeSchema.safeParse(Number.POSITIVE_INFINITY).success,
    ).toBe(false);
  });

  it("retains RoundedAsarSize when JSON rounds a decimal to a safe integer", () => {
    const owner: Record<string, unknown> = { size: 9_007_199_254_740_990 };
    retainRoundedAsarSize(owner, 9_007_199_254_740_990, "9007199254740990.5");

    expect(owner.size).toBeInstanceOf(RoundedAsarSize);
    expect((owner.size as RoundedAsarSize).excerpt).toContain(
      "9007199254740990.5",
    );
  });

  it("leaves exact, negative, or non-safe-integer sizes untouched", () => {
    const exactOwner: Record<string, unknown> = { size: 128 };
    retainRoundedAsarSize(exactOwner, 128, "128");
    expect(exactOwner.size).toBe(128);

    const negativeOwner: Record<string, unknown> = { size: -5 };
    retainRoundedAsarSize(negativeOwner, -5, "-5");
    expect(negativeOwner.size).toBe(-5);

    const floatOwner: Record<string, unknown> = { size: 12.5 };
    retainRoundedAsarSize(floatOwner, 12.5, "12.5");
    expect(floatOwner.size).toBe(12.5);
  });

  it("parses valid ASAR node declarations and preserves unknown loose fields", () => {
    const parsed = asarNodeSchema.parse({
      size: 64,
      offset: "0",
      executable: true,
      integrity: { algorithm: "SHA256", hash: "deadbeef" },
      customField: "retained",
    });

    expect(parsed).toMatchObject({
      size: 64,
      offset: "0",
      executable: true,
      integrity: { algorithm: "SHA256", hash: "deadbeef" },
      customField: "retained",
    });
  });

  it("rejects non-record files entries on asarNodeSchema", () => {
    expect(asarNodeSchema.safeParse({ files: "not-a-record" }).success).toBe(
      false,
    );
  });
});
