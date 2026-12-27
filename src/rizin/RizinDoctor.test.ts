import { describe, expect, it } from "vitest";

import { parseRizinVersion } from "./RizinDoctor.js";

describe("RizinDoctor", () => {
  it("parses the version line emitted by rizin companion tools", () => {
    expect(
      parseRizinVersion("rizin 0.9.1 @ darwin-arm-64, package: 0.9.1_2"),
    ).toBe("0.9.1");
  });

  it("rejects an unrecognized banner", () => {
    expect(parseRizinVersion("not rizin")).toBeNull();
  });
});
