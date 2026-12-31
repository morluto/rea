import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { rahash2InputSchema } from "../../../src/domain/reverseEngineering.js";
import {
  RAHASH2_PROVIDER_IDENTITY,
  rahash2Command,
} from "../../../src/radare2/Rahash2Command.js";

const path = resolve("fixture.bin");

describe("rahash2 command construction", () => {
  it("hashes a whole file with the default algorithm", () => {
    expect(rahash2Command({ operation: "hash", path })).toEqual([
      "-j",
      "-a",
      "sha256",
      path,
    ]);
  });

  it("hashes a file with selected algorithms", () => {
    expect(
      rahash2Command({
        operation: "hash",
        path,
        algorithms: ["md5", "sha256"],
      }),
    ).toEqual(["-j", "-a", "md5,sha256", path]);
  });

  it("hashes blocks with a block size", () => {
    expect(
      rahash2Command({
        operation: "block_hash",
        path,
        algorithms: ["md5"],
        block_size: 4096,
      }),
    ).toEqual(["-j", "-a", "md5", "-b", "4096", "-B", path]);
  });

  it("hashes the literal UTF-8 bytes of a string", () => {
    expect(
      rahash2Command({
        operation: "string_hash",
        input: "hello",
        algorithms: ["sha256"],
      }),
    ).toEqual(["-j", "-a", "sha256", "-s", "\\x68\\x65\\x6c\\x6c\\x6f"]);
  });

  it("encodes directive-like strings as literal bytes", () => {
    expect(
      rahash2Command({
        operation: "string_hash",
        input: "-",
        algorithms: ["sha256"],
      }),
    ).toEqual(["-j", "-a", "sha256", "-s", "\\x2d"]);
    expect(
      rahash2Command({
        operation: "string_hash",
        input: "a\\nb",
        algorithms: ["sha256"],
      }),
    ).toEqual(["-j", "-a", "sha256", "-s", "\\x61\\x5c\\x6e\\x62"]);
  });

  it("rejects encoded strings beyond the Windows command-line budget", () => {
    expect(
      rahash2InputSchema.safeParse({
        operation: "string_hash",
        input: "汉".repeat(3000),
      }).success,
    ).toBe(false);
  });

  it("names the rahash2 provider", () => {
    expect(RAHASH2_PROVIDER_IDENTITY).toEqual({
      id: "rahash2",
      name: "Rahash2",
      version: null,
    });
  });

  it("rejects invalid mode combinations and unknown fields", () => {
    expect(rahash2InputSchema.safeParse({ operation: "hash" }).success).toBe(
      false,
    );
    expect(
      rahash2InputSchema.safeParse({ operation: "block_hash", path }).success,
    ).toBe(false);
    expect(
      rahash2InputSchema.safeParse({
        operation: "string_hash",
        path,
        input: "hello",
      }).success,
    ).toBe(false);
    expect(
      rahash2InputSchema.safeParse({
        operation: "hash",
        path,
        extra: true,
      }).success,
    ).toBe(false);
  });
});
