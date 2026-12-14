import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

/** Check the reported ceiling against the host limit independently of REA. */
export async function captureAddressSpaceVerifier(toolPath, limiterPath) {
  const inheritedAddressSpace = (await readFile("/proc/self/limits", "utf8"))
    .split("\n")
    .find((line) => line.startsWith("Max address space "))
    ?.trim()
    .match(/^Max address space\s+(\S+)\s+(\S+)\s+bytes$/u);
  assert.ok(inheritedAddressSpace);
  const expectedAddressSpace = Math.min(
    1073741824,
    ...inheritedAddressSpace
      .slice(1)
      .map((value) => (value === "unlimited" ? Infinity : Number(value))),
  );
  return (report) => {
    assert.equal(report.limits.address_space_bytes, expectedAddressSpace);
    assert.equal(report.tool.configured_path, toolPath);
    assert.equal(
      report.resource_limiter.configured_path,
      limiterPath ?? "/usr/bin/prlimit",
    );
    assert.ok(
      report.resource_limiter.arguments.includes(
        `--as=${expectedAddressSpace}:${expectedAddressSpace}`,
      ),
    );
  };
}
