import { expect } from "vitest";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { nativeExportsSchema } from "../../../src/domain/native/nativeExports.js";
import type { SharedMcpCall, TestCli } from "./cliFixture.js";

/** Read and validate a successful native export report on the caller's surface. */
export const readNativeExports = async (
  driver: Pick<TestCli, "run"> | { readonly call: SharedMcpCall },
  path: string,
) => {
  let document: unknown;
  if ("run" in driver) {
    const response = await driver.run({
      arguments: ["inspect-native-exports", path, "--json"],
    });
    expect(response.exitCode, response.stderr).toBe(0);
    document = response.json;
  } else {
    const response = await driver.call("inspect_native_exports", { path });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    document = response.structuredContent;
  }
  const evidence = toolContract("inspect_native_exports").outputSchema.parse(
    document,
  );
  return nativeExportsSchema.parse(evidence.normalized_result);
};
