import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { WasmToolsArtifactProvider } from "../../../src/wasm/WasmToolsArtifactProvider.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { moduleWasmBytes } from "../../fixtures/wasm/artifact.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fixture = (name: string) =>
  readFile(new URL(`../../fixtures/wasm/${name}`, import.meta.url), "utf8");

it.skipIf(process.platform === "win32")(
  "keeps one wasm-tools inspection coherent while accepting environment changes on the next call",
  async () => {
    const directory = await createTestTempDirectory(
      "rea-wasm-tools-environment-",
    );
    const path = join(directory, "selected.wasm");
    const log = join(directory, "children.jsonl");
    const executable = join(directory, "wasm-tools");
    await writeFile(path, moduleWasmBytes());
    const replies = {
      dump: await fixture("objdump.txt"),
      wat: await fixture("decoded.wat"),
      skeleton: await fixture("skeleton.wat"),
    };
    await writeFile(
      executable,
      `#!${process.execPath}
const fs = require("node:fs");
const replies = ${JSON.stringify(replies)};
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  marker: process.env.REA_TEST_MARKER,
  empty: process.env.REA_TEST_EMPTY,
  absent: Object.hasOwn(process.env, "REA_TEST_ABSENT")
}) + "\\n");
const args = process.argv.slice(2);
process.stdout.write(
  args[0] === "--version" ? "wasm-tools 1.264.0\\n"
  : args[0] === "objdump" ? replies.dump
  : args[0] === "print" ? (args.includes("--skeleton") ? replies.skeleton : replies.wat)
  : "",
);
`,
      { mode: 0o700 },
    );
    const environment: NodeJS.ProcessEnv = {
      REA_WASM_TOOLS_PATH: executable,
      REA_TEST_MARKER: "selected-environment",
      REA_TEST_EMPTY: "",
    };
    let runtimeCreations = 0;
    const provider = new WasmToolsArtifactProvider(
      environment,
      undefined,
      () => {
        runtimeCreations += 1;
        if (runtimeCreations === 2) {
          environment.REA_WASM_TOOLS_PATH = join(directory, "unselected");
          environment.REA_TEST_MARKER = "changed-environment";
          environment.REA_TEST_EMPTY = "changed";
          environment.REA_TEST_ABSENT = "added";
        }
        return PrivateRuntimeRoot.create({
          prefix: "rea-wasm-tools-environment-",
        });
      },
    );
    onTestFinished(() => provider.close());
    const input = { path, glue_paths: [], candidate_paths: [] };
    const first = await provider.inspect(input);
    if (!first.ok) throw first.error;

    const second = await provider.inspect(input);
    if (!second.ok) throw second.error;
    expect(second.value.result).toEqual(first.value.result);
    const children = (await readFile(log, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(children).toEqual(
      Array.from({ length: 12 }, () => ({
        marker: "selected-environment",
        empty: "",
        absent: false,
      })),
    );
    expect(JSON.stringify(second.value)).not.toContain("selected-environment");
    const third = await provider.inspect(input);
    expect(third).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCapabilityUnavailableError" },
    });
    expect(runtimeCreations).toBe(2);
  },
);
