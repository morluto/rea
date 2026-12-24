import { describe, expect, it } from "vitest";

import { suiteExecutableFrom } from "../../../src/radare2/SuiteCommand.js";

describe("suite executable derivation", () => {
  it("preserves explicit relative directory segments", () => {
    expect(
      suiteExecutableFrom({ REA_R2_COMMAND: "./radare2" }, "linux", "rahash2"),
    ).toBe("./rahash2");
    expect(
      suiteExecutableFrom(
        { REA_R2_COMMAND: "./bin/../radare2" },
        "linux",
        "rahash2",
      ),
    ).toBe("./bin/../rahash2");
  });

  it("derives a sibling from an absolute path", () => {
    expect(
      suiteExecutableFrom(
        { REA_R2_COMMAND: "/opt/r2/bin/r2" },
        "linux",
        "rabin2",
      ),
    ).toBe("/opt/r2/bin/rabin2");
  });

  it("derives a Windows sibling with its extension", () => {
    expect(
      suiteExecutableFrom(
        { REA_R2_COMMAND: ".\\radare2.exe" },
        "win32",
        "rahash2",
      ),
    ).toBe(".\\rahash2.exe");
    expect(
      suiteExecutableFrom(
        { REA_R2_COMMAND: "C:radare2.exe" },
        "win32",
        "rahash2",
      ),
    ).toBe("C:rahash2.exe");
  });

  it("keeps bare names for PATH lookup", () => {
    expect(
      suiteExecutableFrom({ REA_R2_COMMAND: "radare2" }, "linux", "rahash2"),
    ).toBe("rahash2");
  });
});
