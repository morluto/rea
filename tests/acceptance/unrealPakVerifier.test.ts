import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { createPakFixture } from "../fixtures/unreal/pak.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { testDeliveryEnvironment } from "../support/completeEvidenceByDefault.js";
import { processTest } from "../support/process/processFixture.js";

processTest(
  "starts the built Unreal pak verifier and passes on a decoded pak",
  async ({ processes }) => {
    // The registry bounds each run by the test's remaining deadline.
    const verify = async (
      arguments_: readonly string[],
      env: NodeJS.ProcessEnv = process.env,
    ) => {
      const result = await processes.run(
        process.execPath,
        ["scripts/verify-unreal-pak.mjs", ...arguments_],
        { env },
      );
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout;
    };
    expect(await verify(["--help"])).toContain("npm run verify:unreal:pak");
    const root = await createTestTempDirectory("rea-unreal-pak-verifier-");
    const path = join(root, "Game.pak");
    await writeFile(path, createPakFixture({ layout: "v12" }).bytes);
    const stdout = await verify(["--pak", path]);
    expect(stdout).toContain("[ok] CLI/MCP complete Evidence parity");
    expect(stdout).toContain("[ok] summary and page parity");
    expect(stdout).toContain("All asserted Unreal pak CLI/MCP checks passed");
    // Above the default CLI delivery budget the verifier must still read
    // complete Evidence, not the summary wrapper. The suite seeds a large
    // budget for every child, so drop it to run at the shipped default.
    const large = join(root, "Large.pak");
    const files = Array.from({ length: 600 }, (_, index) => ({
      path: `Content/Maps/Region${String(index).padStart(4, "0")}/Level.umap`,
      size: 16,
    }));
    await writeFile(large, createPakFixture({ layout: "v12", files }).bytes);
    const largeStdout = await verify(
      ["--pak", large],
      testDeliveryEnvironment(process.env, "budgeted"),
    );
    expect(largeStdout).toContain("600 entries");
    expect(largeStdout).toContain(
      "All asserted Unreal pak CLI/MCP checks passed",
    );
  },
);
