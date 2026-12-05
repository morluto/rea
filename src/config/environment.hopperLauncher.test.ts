import { describe, expect, it } from "vitest";

import { parseEnvironmentValues } from "./environment.js";

/**
 * A provider executable is a chosen path, not a name to search for: every
 * sibling setting (GHIDRA_INSTALL_DIR, JAVA_HOME, REA_ILSPY_CMD_PATH,
 * REA_GHIDRA_SEED_FILE) admits only an absolute path.
 */
const refusalFor = (value: string): string | undefined => {
  const parsed = parseEnvironmentValues({ HOPPER_LAUNCHER_PATH: value });
  return parsed.ok
    ? undefined
    : parsed.error.settings.find(
        (issue) => issue.setting === "HOPPER_LAUNCHER_PATH",
      )?.constraint;
};

describe("HOPPER_LAUNCHER_PATH admission", () => {
  it("refuses a bare name that would be found on the cwd or PATH", () => {
    expect(refusalFor("hopper")).toBe("HOPPER_LAUNCHER_PATH must be absolute");
  });

  it("refuses a path relative to the working directory", () => {
    expect(refusalFor("./bin/hopper")).toBe(
      "HOPPER_LAUNCHER_PATH must be absolute",
    );
  });

  it("admits an absolute launcher path", () => {
    const absolute =
      process.platform === "win32"
        ? "C:\\Program Files\\Hopper\\Hopper"
        : "/Applications/Hopper.app/Contents/MacOS/Hopper";
    // Parse directly. refusalFor reports no refusal for any unrelated failure,
    // so it cannot prove this value was admitted.
    expect(parseEnvironmentValues({ HOPPER_LAUNCHER_PATH: absolute }).ok).toBe(
      true,
    );
  });
});
