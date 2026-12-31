import { describe, expect, it } from "vitest";

import {
  RIZIN_SUITE_SETTING,
  rizinSuiteExecutable,
  rizinSuiteRepair,
} from "./rizinSuiteIdentity.js";

describe("rizin suite identity", () => {
  it("uses the selected rizin command directly for rizin tools", () => {
    expect(rizinSuiteExecutable("rizin", "/opt/rizin/bin/rizin", "linux")).toBe(
      "/opt/rizin/bin/rizin",
    );
    expect(
      rizinSuiteExecutable("rizin-function", "/opt/rizin/bin/rizin", "linux"),
    ).toBe("/opt/rizin/bin/rizin");
  });

  it("infers companion tools beside an absolute rizin command", () => {
    expect(
      rizinSuiteExecutable("rz-bin", "/opt/rizin/bin/rizin", "linux"),
    ).toBe("/opt/rizin/bin/rz-bin");
  });

  it("infers companion tools from relative and bare rizin commands", () => {
    expect(rizinSuiteExecutable("rz-asm", "bin/rizin", "linux")).toBe(
      "bin/rz-asm",
    );
    expect(rizinSuiteExecutable("rz-hash", "./rizin", "linux")).toBe(
      "./rz-hash",
    );
    expect(rizinSuiteExecutable("rz-find", "rizin", "linux")).toBe("rz-find");
    expect(rizinSuiteExecutable("rz-bin", "././rizin", "linux")).toBe(
      "././rz-bin",
    );
  });

  it("preserves the executable suffix on Windows", () => {
    expect(
      rizinSuiteExecutable(
        "rz-bin",
        "C:\\Program Files\\Rizin\\bin\\rizin.exe",
        "win32",
      ),
    ).toBe("C:\\Program Files\\Rizin\\bin\\rz-bin.exe");
    expect(
      rizinSuiteExecutable("rz-diff", "C:\\Rizin\\bin\\rizin", "win32"),
    ).toBe("C:\\Rizin\\bin\\rz-diff.exe");
    expect(rizinSuiteExecutable("rz-asm", "rizin.exe", "win32")).toBe("rz-asm");
  });

  it("reports the shared setting and inferred companion in remediation", () => {
    expect(rizinSuiteRepair("rz-bin").setting).toBe(RIZIN_SUITE_SETTING);
    expect(rizinSuiteRepair("rz-bin").remediationAction).toContain(
      "infer rz-bin",
    );
    expect(rizinSuiteRepair("rizin").remediationAction).not.toContain(
      "infer rizin",
    );
  });
});
