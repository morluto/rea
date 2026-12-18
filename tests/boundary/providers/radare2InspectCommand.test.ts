import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { radare2InspectInputSchema } from "../../../src/domain/reverseEngineering.js";
import {
  radare2InspectCommand,
  RADARE2_PROVIDER_IDENTITY,
} from "../../../src/radare2/Radare2Command.js";

const path = resolve("fixture.bin");

describe("radare2 inspect command construction", () => {
  it.each([
    ["file_info", "ij"],
    ["sections", "iSj"],
    ["segments", "iSSj"],
    ["symbols", "isj"],
    ["imports", "iij"],
    ["exports", "iEj"],
    ["relocations", "irj"],
    ["strings", "izj"],
    ["classes", "icj"],
    ["libraries", "ilj"],
    ["entrypoints", "iej"],
    ["hashes", "itj"],
  ] as const)("maps the %s operation to %s", (operation, command) => {
    expect(radare2InspectCommand({ path, operation })).toEqual([
      "-N",
      "-q",
      "-e",
      "scr.color=0",
      "-e",
      "scr.utf8=0",
      "-c",
      command,
      path,
    ]);
  });

  it("names the radare2 provider", () => {
    expect(RADARE2_PROVIDER_IDENTITY.id).toBe("radare2");
  });

  it("rejects unknown operations and extra fields", () => {
    expect(
      radare2InspectInputSchema.safeParse({ path, operation: "dwarf" }).success,
    ).toBe(false);
    expect(
      radare2InspectInputSchema.safeParse({
        path,
        operation: "sections",
        extra: true,
      }).success,
    ).toBe(false);
  });
});
