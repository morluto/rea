import { describe, expect, it } from "vitest";

import {
  inspectRafind2Provider,
  parseRafind2Version,
} from "../../../src/radare2/Rafind2Doctor.js";

it("parses the rafind2 version banner", () => {
  expect(
    parseRafind2Version("rafind2 6.2.6 +0 abi:174 @ darwin-arm_64\n"),
  ).toBe("6.2.6");
  expect(parseRafind2Version("rabin2 6.2.6\n")).toBeNull();
});

describe("rafind2 doctor inspection", () => {
  it("reports the selected executable and its version", async () => {
    const inspection = await inspectRafind2Provider(
      { REA_R2_COMMAND: "/opt/r2/bin/radare2" },
      {
        platform: "linux",
        runVersion: async () => ({
          ok: true,
          stdout: "rafind2 6.2.6 +0 abi:174 @ darwin-arm_64\n",
        }),
      },
    );
    expect(inspection).toMatchObject({
      id: "rafind2",
      configured: true,
      available: true,
      providerVersion: "6.2.6",
      checks: [],
    });
  });

  it("reports a missing executable as a missing dependency", async () => {
    const inspection = await inspectRafind2Provider(
      {},
      {
        platform: "linux",
        runVersion: async () => ({ ok: false, code: "ENOENT" }),
      },
    );
    expect(inspection).toMatchObject({
      id: "rafind2",
      configured: false,
      available: false,
      providerVersion: null,
      checks: [
        {
          name: "rafind2-executable",
          ok: false,
          code: "ENOENT",
          classification: "missing_dependency",
        },
      ],
    });
  });
});
