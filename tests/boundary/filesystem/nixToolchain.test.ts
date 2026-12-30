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

it("runs the Nix npm and npx launchers through the bundled Node.js", async () => {
  const toolchain = await readFile(
    new URL("../../../nix/toolchain.nix", import.meta.url),
    "utf8",
  );
  const installPhase = toolchain.slice(
    toolchain.indexOf("installPhase ="),
    toolchain.indexOf("installCheckPhase ="),
  );
  const installCheckPhase = toolchain.slice(
    toolchain.indexOf("installCheckPhase ="),
  );
  expect(installPhase).toContain(
    'substituteInPlace "$out/lib/node_modules/npm/bin/$tool-cli.js"',
  );
  expect(installPhase).toContain(
    "--replace-fail '#!/usr/bin/env node' \"#!$out/bin/node\"",
  );
  expect(installCheckPhase).toContain(
    'test "$(PATH=/no-ambient-tools "$out/bin/$tool" --version)" = "${npmVersion}"',
  );
});
