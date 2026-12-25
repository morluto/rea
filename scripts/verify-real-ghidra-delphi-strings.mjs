#!/usr/bin/env node
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEvidence } from "../dist/domain/evidence.js";
import { functionDossierSchema } from "../dist/domain/native/functionDossier.js";
import { buildDelphiStringsFixture } from "../tests/conformance/ghidra/delphi-strings-fixture.mjs";
import { inspectVerifierGhidraFromEnvironment } from "./lib/ghidra-installation-inspection.mjs";
import { requireMcpOutput } from "./lib/mcp-verifier-results.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";
import { withLoggedVerifierMcpClient } from "./lib/verifier-mcp-owner.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "./lib/verifier-run.mjs";

const installation = await inspectVerifierGhidraFromEnvironment(process.env);
if (installation.status !== "available")
  throw new Error(
    `verify:ghidra:delphi-strings needs GHIDRA_INSTALL_DIR and a JDK: ${JSON.stringify(installation)}`,
  );

const hex = (address) => `0x${address.toString(16)}`;
const facts = (encoding, byteLength, layout, status) => ({
  encoding,
  ...(status === undefined ? {} : { encoding_status: status }),
  termination: "present_or_not_required",
  byte_length: byteLength,
  layout,
});
const ansi = "delphi_ansi_literal";

const run = createVerifierRun();
const fixture = await VerifierFixture.open({
  prefix: "rea-delphi-strings-",
  private: false,
});
fixture.releaseAfter(async () => {
  const { process_lineage: lineage } = await completeVerifierRun(run);
  assertVerifierCleanupComplete(lineage);
});
await withVerifierFixture(fixture, async () => {
  const delphi = buildDelphiStringsFixture();
  const wide = buildDelphiStringsFixture({ wide: true });
  const other = buildDelphiStringsFixture({ borland: false });
  const path = join(fixture.path, "delphi.exe");
  const otherPath = join(fixture.path, "other.exe");
  const widePath = join(fixture.path, "wide.exe");
  await writeFile(widePath, wide.bytes, { mode: 0o600 });
  await writeFile(path, delphi.bytes, { mode: 0o600 });
  await writeFile(otherPath, other.bytes, { mode: 0o600 });
  const { addresses } = delphi;
  const row = (name, value, string) => ({
    address: hex(addresses[name]),
    value,
    string,
  });
  const expected = [
    row("digit", "6", facts("US-ASCII", 1, ansi)),
    row("cyrillic", "Нет", facts("windows-1251", 3, ansi, "inferred")),
    row("declared", "né", facts("windows-1252", 2, ansi)),
    row("unicode", "Hello", facts("UTF-16LE", 10, "delphi_unicode_literal")),
    row("oem", "Нет", facts("IBM866", 3, ansi)),
    row("latin", "né", facts("ISO-8859-1", 2, ansi)),
    row("unsupported", "n\ufffd", facts("code page 57002", 2, ansi)),
    row("pointed", "clMaroon", facts("US-ASCII", 8, ansi)),
    row("inner", "innermst", facts("US-ASCII", 8, ansi)),
  ];

  await withLoggedVerifierMcpClient(
    {
      entrypoint: fileURLToPath(new URL("./rea.mjs", import.meta.url)),
      cwd: fixture.path,
      env: {
        PATH: process.env.PATH ?? "",
        REA_LOG_LEVEL: "silent",
        GHIDRA_INSTALL_DIR: process.env.GHIDRA_INSTALL_DIR,
        ...(process.env.JAVA_HOME === undefined
          ? {}
          : { JAVA_HOME: process.env.JAVA_HOME }),
      },
      name: "rea-delphi-strings-proof",
    },
    async (client) => {
      const call = async (name, arguments_) =>
        requireMcpOutput(
          await client.callTool(
            { name, arguments: arguments_ },
            { timeout: 180_000 },
          ),
          name,
        );
      const result = async (name, arguments_) =>
        parseEvidence(await call(name, arguments_)).normalized_result;
      const delphiRows = async () =>
        (await result("list_strings", {})).filter(
          ({ string }) => string?.layout !== undefined,
        );

      await call("open_binary", { path, provider_id: "ghidra" });
      assert.deepEqual(await delphiRows(), expected);
      assert.deepEqual(await result("search_strings", { pattern: "нет" }), [
        expected[1],
        expected[4],
      ]);
      const dossier = functionDossierSchema.parse(
        await result("analyze_function", {
          procedure: hex(delphi.entry),
          detail: "complete",
        }),
      );
      assert.deepEqual(
        dossier.referenced_strings
          .filter(({ string }) => string?.layout !== undefined)
          .map(({ source_address: _source, ...literal }) => literal),
        expected.slice(0, 7),
      );

      await call("open_binary", { path: otherPath, provider_id: "ghidra" });
      assert.deepEqual(await delphiRows(), []);

      await call("open_binary", { path: widePath, provider_id: "ghidra" });
      assert.deepEqual(await delphiRows(), [
        {
          address: hex(wide.addresses.pointed),
          value: "clMaroon",
          string: facts("US-ASCII", 8, ansi),
        },
      ]);
    },
  );
});
console.log(
  "PASS Delphi string literals: short, code page, UTF-16 and pointer-table text; rejected decoys, overlaps, 64-bit near-pointers and non-Borland program",
);
