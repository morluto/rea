import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { asRecord } from "../../../src/kernel/isRecord.js";

it("pins both Linux Node.js archives for the current Nix toolchain", async () => {
  const version = (
    await readFile(new URL("../../../.nvmrc", import.meta.url), "utf8")
  ).trim();
  const archives = asRecord(
    JSON.parse(
      await readFile(
        new URL("../../../nix/node-archives.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const arm = `node-v${version}-linux-arm64.tar.xz`;
  const x64 = `node-v${version}-linux-x64.tar.xz`;
  const digest = expect.stringMatching(/^sha256-[A-Za-z0-9+/]{43}=$/u);
  expect(archives).toEqual({ [arm]: digest, [x64]: digest });
  expect(archives?.[arm]).not.toBe(archives?.[x64]);
});
