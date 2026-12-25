import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { rafind2InputSchema } from "../../../src/domain/reverseEngineering.js";
import { magicSearchPath } from "../../../src/composition/reverseEngineering.js";
import {
  RAFIND2_PROVIDER_IDENTITY,
  rafind2Command,
} from "../../../src/radare2/Rafind2Command.js";

const path = resolve("fixture.bin");

describe("rafind2 magic helper search path", () => {
  it("keeps the configured suite directory ahead of PATH", () => {
    const suite = resolve("suite");
    const environment = {
      REA_R2_COMMAND: resolve("suite", "r2"),
      PATH: "/usr/bin:/bin",
    };
    expect(magicSearchPath(environment, "linux")).toBe(
      [suite, "/usr/bin", "/bin"].join(":"),
    );
  });

  it("resolves a relative configured command directory against the working directory", () => {
    const suite = resolve("suite");
    const environment = { REA_R2_COMMAND: "suite/r2", PATH: "/usr/bin" };
    expect(magicSearchPath(environment, "linux")).toBe(
      [suite, "/usr/bin"].join(":"),
    );
  });
});

describe("rafind2 command construction", () => {
  it.each([
    ["string", "-s"],
    ["wide_string", "-S"],
    ["regex", "-e"],
    ["hex", "-x"],
  ] as const)("maps the %s operation to %s", (operation, flag) => {
    expect(rafind2Command({ path, operation, pattern: "needle" })).toEqual([
      "-j",
      flag,
      "needle",
      path,
    ]);
  });

  it("maps magic to -m without a pattern", () => {
    expect(rafind2Command({ path, operation: "magic" })).toEqual([
      "-j",
      "-m",
      path,
    ]);
  });

  it("passes bounds and alignment before the file", () => {
    expect(
      rafind2Command({
        path,
        operation: "hex",
        pattern: "90..",
        from: "0x10",
        to: "0x100",
        alignment: 4,
      }),
    ).toEqual([
      "-j",
      "-x",
      "90..",
      "-f",
      "0x10",
      "-t",
      "0x100",
      "-a",
      "4",
      path,
    ]);
  });

  it("names the rafind2 provider", () => {
    expect(RAFIND2_PROVIDER_IDENTITY).toEqual({
      id: "rafind2",
      name: "Rafind2",
      version: null,
    });
  });

  it("rejects a missing pattern outside magic and unknown fields", () => {
    expect(
      rafind2InputSchema.safeParse({ path, operation: "string" }).success,
    ).toBe(false);
    expect(
      rafind2InputSchema.safeParse({
        path,
        operation: "magic",
      }).success,
    ).toBe(true);
    expect(
      rafind2InputSchema.safeParse({
        path,
        operation: "string",
        pattern: "a\nb",
      }).success,
    ).toBe(false);
    expect(
      rafind2InputSchema.safeParse({
        path,
        operation: "string",
        pattern: "a",
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("admits an interior slash escaped by a backslash pair and rejects a bare one", () => {
    expect(
      rafind2InputSchema.safeParse({
        path,
        operation: "regex",
        pattern: "/a\\\\\\\\/b/",
      }).success,
    ).toBe(true);
    expect(
      rafind2InputSchema.safeParse({
        path,
        operation: "regex",
        pattern: "/a\\\\/b/",
      }).success,
    ).toBe(true);
    expect(
      rafind2InputSchema.safeParse({
        path,
        operation: "regex",
        pattern: "/a\\\\b\\/",
      }).success,
    ).toBe(false);
  });
});
