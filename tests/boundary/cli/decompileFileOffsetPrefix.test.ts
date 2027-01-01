import { expect, it } from "vitest";

import { createCli } from "../../../src/cli.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

it("accepts an uppercase 0X prefix in decompile --file-offset", async () => {
  const cli = createCli({});
  const { stdout, exitCode } = await serveInProcessCli(cli, [
    "decompile",
    "does-not-exist",
    "--file-offset=0X210",
    "--json",
  ]);
  expect(exitCode).not.toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ code: "target_unavailable" });

  const agreeing = await serveInProcessCli(cli, [
    "decompile",
    "does-not-exist",
    "--file-offset=0X210",
    "--procedure=file-offset:0x210",
    "--json",
  ]);
  expect(agreeing.exitCode).not.toBe(0);
  expect(JSON.parse(agreeing.stdout)).toMatchObject({
    code: "target_unavailable",
  });
});
