import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { HOPPER_TARGET_LEASE_DIRECTORY } from "./HopperLease.js";
import { leaseDirectory } from "./leaseDirectory.js";

describe("leaseDirectory", () => {
  it("roots a lease family under the platform temp directory", () => {
    expect(leaseDirectory("rea-decompile", 0)).toBe(
      join(tmpdir(), "rea-decompile-0"),
    );
  });

  it("names the owner in the directory", () => {
    expect(basename(leaseDirectory("rea-hopper", 501))).toBe("rea-hopper-501");
    expect(
      basename(leaseDirectory("rea-ghidra-checkpoint-leases", "user")),
    ).toBe("rea-ghidra-checkpoint-leases-user");
  });

  it("is absolute on every host, unlike a fixed POSIX temp spelling", () => {
    const directory = leaseDirectory("rea-x", 0);
    // On Windows a drive-relative "\tmp\..." resolves somewhere else than it
    // reads, so a lease identity spelled that way is not one directory.
    expect(resolve(directory)).toBe(directory);
  });

  it("keeps the Hopper lease family under the temp directory", () => {
    expect(dirname(HOPPER_TARGET_LEASE_DIRECTORY)).toBe(tmpdir());
  });
});
