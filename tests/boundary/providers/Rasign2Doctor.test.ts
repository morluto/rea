import { describe, expect, it } from "vitest";

import {
  inspectRasign2Provider,
  parseRasign2Version,
} from "../../../src/radare2/Rasign2Doctor.js";

it("parses the rasign2 version banner", () => {
  expect(
    parseRasign2Version("rasign2 6.2.6 +0 abi:174 @ darwin-arm_64\n"),
  ).toBe("6.2.6");
  expect(parseRasign2Version("rabin2 6.2.6\n")).toBeNull();
});

describe("rasign2 doctor inspection", () => {
  it("reports the selected executable and its version", async () => {
    const inspection = await inspectRasign2Provider(
      { REA_R2_COMMAND: "/opt/r2/bin/radare2" },
      {
        platform: "linux",
        runVersion: async () => ({
          ok: true,
          stdout: "rasign2 6.2.6 +0 abi:174 @ darwin-arm_64\n",
        }),
      },
    );
    expect(inspection).toMatchObject({
      id: "rasign2",
      configured: true,
      available: true,
      providerVersion: "6.2.6",
      checks: [],
    });
  });

  it("reports a missing executable as a missing dependency", async () => {
    const inspection = await inspectRasign2Provider(
      {},
      {
        platform: "linux",
        runVersion: async () => ({ ok: false, code: "ENOENT" }),
      },
    );
    expect(inspection.checks[0]).toMatchObject({
      name: "rasign2-executable",
      ok: false,
      code: "ENOENT",
      classification: "missing_dependency",
    });
  });
});
