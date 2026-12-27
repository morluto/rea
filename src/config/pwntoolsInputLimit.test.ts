import { describe, expect, it } from "vitest";

import { pwntoolsInputBytes } from "./pwntoolsInputLimit.js";
const setting = "REA_PWNTOOLS_MAX_INPUT_BYTES";

describe("pwntools input bound", () => {
  it.each([undefined, 1, 64 * 1024 * 1024, 172_879_872, 1024 * 1024 * 1024])(
    "resolves %j bytes",
    (value) => {
      const environment =
        value === undefined ? {} : { [setting]: String(value) };
      expect(pwntoolsInputBytes(environment)).toEqual({
        configured: true,
        bytes: value ?? 32 * 1024 * 1024,
        source: value === undefined ? "default" : "setting",
      });
    },
  );

  it.each([
    "",
    "0",
    "-1",
    "33554432.0",
    "1e8",
    " 67108864",
    "67_108_864",
    "0x2000000",
    "1073741825",
    "99999999999999999999",
    "not-a-number",
  ])("rejects %s instead of widening the bound silently", (value) => {
    const result = pwntoolsInputBytes({ [setting]: value });
    if (result.configured) throw new Error("Invalid input allowance accepted");
    expect(result.error).toContain(setting);
    expect(result.error).toContain("1 to 1073741824");
    expect(result.error).toContain("never installs Python or packages");
  });
});
