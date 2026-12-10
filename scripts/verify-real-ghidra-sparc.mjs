#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { VerifierStdioTransport } from "./lib/verifier-mcp-owner.mjs";
import { parseEvidence } from "../dist/domain/evidence.js";
import { nativeAddressCoordinateInputSchema } from "../dist/domain/native/nativeAddress.js";
import { requireVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { bindVerifierCommandInterruption } from "./lib/verifier-command-interruption.mjs";
import { closeVerifierResources } from "./lib/verifier-cleanup.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";
import {
  requireMcpOutput,
  requireMcpLifecycleResult,
} from "./lib/mcp-verifier-results.mjs";
import {
  createVerifierRun,
  completeVerifierRun,
  assertVerifierCleanupComplete,
} from "./lib/verifier-run.mjs";

if (process.argv.length !== 2 || process.platform !== "linux")
  throw new Error(
    "Usage: node scripts/verify-real-ghidra-sparc.mjs (Linux with SPARC64 GCC and Ghidra)",
  );
for (const name of ["REA_GHIDRA_LANGUAGE_ID", "REA_GHIDRA_COMPILER_SPEC_ID"])
  if (process.env[name] !== undefined)
    throw new Error(
      "Unset " + name + ": this lane verifies header-selected import.",
    );
const installation = await requireVerifierGhidraInstallation(process.env);
const root = fileURLToPath(new URL("..", import.meta.url));
const run = createVerifierRun();
const fixture = await VerifierFixture.open({
  prefix: "rea-sparc-proof-",
  private: false,
});
const runtime = join(fixture.path, "runtime");
let commands;
let interruption;
let client;
let transport;
let runtimeCreated = false;
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  TMPDIR: runtime,
  REA_LOG_LEVEL: "silent",
  REA_ANALYSIS_PROVIDER: "ghidra",
  REA_PROCESS_RUN_ID: run.run_id,
  GHIDRA_INSTALL_DIR: installation.installDir,
  JAVA_HOME: installation.javaHome,
};
const entrypoint = join(root, "scripts", "rea.mjs");
let stderr = "";
let connected = false;
let opened = false;
let verifierRun;
const call = async (name, args = {}) => {
  interruption.throwIfInterrupted();
  return client.callTool(
    { name, arguments: args },
    { timeout: 240000, signal: interruption.signal },
  );
};
fixture.releaseAfter(async () => {
  await closeVerifierResources([
    async () => {
      if (opened)
        requireMcpLifecycleResult(
          await client.callTool(
            { name: "close_binary", arguments: {} },
            { timeout: 240000 },
          ),
          "close_binary",
        );
    },
    async () => {
      if (connected) await client.close();
    },
    () => transport?.close(),
    () => commands?.close(),
  ]);
  if (runtimeCreated)
    assert.deepEqual(
      await readdir(runtime),
      [],
      "owned Ghidra runtime survived cleanup",
    );
  verifierRun = await completeVerifierRun(run);
  assertVerifierCleanupComplete(verifierRun.process_lineage);
});
let report;
try {
  await withVerifierFixture(fixture, async () => {
    await mkdir(runtime);
    runtimeCreated = true;
    commands = await createVerifierCommands();
    interruption = bindVerifierCommandInterruption(commands);
    interruption.retainWorkspaceIfInterrupted(fixture);
    client = completeEvidenceClient(
      new Client({ name: "rea-real-sparc-proof", version: "1" }),
    );
    transport = new VerifierStdioTransport({
      command: process.execPath,
      args: [entrypoint, "mcp"],
      env,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-65536);
    });
    const execute = (command, args, options = {}) =>
      interruption.exec(command, args, {
        timeout: 30000,
        maxBuffer: 1024 * 1024,
        ...options,
      });
    const version = await execute("sparc64-linux-gnu-gcc", ["--version"]);
    const target = join(fixture.path, "sparcv9.elf");
    await execute("sparc64-linux-gnu-gcc", [
      "-m64",
      "-mcpu=v9",
      "-O0",
      "-fno-inline",
      "-fno-pie",
      "-no-pie",
      "-fno-stack-protector",
      "-nostdlib",
      "-Wl,--build-id=none",
      "-Wl,-e,sparc_entry",
      join(root, "tests/conformance/c/sparcv9.c"),
      "-o",
      target,
    ]);
    const bytes = await readFile(target);
    assert.equal(bytes.subarray(0, 4).toString("hex"), "7f454c46");
    assert.equal(bytes[4], 2, "fixture must be ELF64");
    assert.equal(bytes[5], 2, "fixture must be big endian");
    assert.equal(bytes.readUInt16BE(16), 2, "fixture must be ET_EXEC");
    assert.equal(bytes.readUInt16BE(18), 43, "fixture must declare EM_SPARCV9");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const symbols = await execute("sparc64-linux-gnu-readelf", ["-sW", target]);
    const disassembly = await execute("sparc64-linux-gnu-objdump", [
      "-d",
      target,
    ]);
    const addresses = {};
    for (const name of ["sparc_increment", "sparc_choose", "sparc_entry"]) {
      const match = symbols.stdout.match(
        new RegExp(
          "\\b([0-9a-fA-F]+)\\s+\\d+\\s+FUNC\\s+GLOBAL\\s+DEFAULT\\s+\\d+\\s+" +
            name +
            "\\s*$",
          "m",
        ),
      );
      assert.ok(match, "missing source-owned function " + name);
      addresses[name] = "0x" + BigInt("0x" + match[1]).toString(16);
    }
    assert.match(disassembly.stdout, /call\s+[0-9a-f]+\s+<sparc_increment>/u);
    await interruption.untilInterrupted(client.connect(transport));
    connected = true;
    const session = requireMcpLifecycleResult(
      await call("open_binary", { path: target, provider_id: "ghidra" }),
      "open_binary",
    );
    opened = true;
    assert.equal(session.architecture, "sparc");
    assert.equal(session.sha256, sha256);
    const evidence = (value) => {
      const parsed = parseEvidence(value);
      assert.equal(parsed.subject.identity.sha256, sha256);
      assert.equal(parsed.subject.identity.architecture, "sparc");
      return parsed;
    };
    const image = evidence(
      requireMcpOutput(
        await call("inspect_native_load_image"),
        "inspect_native_load_image",
      ),
    );
    // ELF reports measured import facts without claiming independent load attestation.
    assert.equal(image.normalized_result.status, "unsupported");
    assert.equal(
      image.normalized_result.observations.language_id,
      "sparc:BE:64:default",
    );
    assert.equal(
      image.analysis_profile.parameters.language_id,
      "auto-from-header",
    );
    assert.equal(image.analysis_profile.parameters.loader, "auto-from-header");
    const procedures = evidence(
      requireMcpOutput(await call("list_procedures"), "list_procedures"),
    );
    const selected = {};
    for (const [name, address] of Object.entries(addresses)) {
      const row = procedures.normalized_result.find(
        (entry) => entry.value === name,
      );
      assert.ok(row, "missing source-owned function " + name);
      const coordinate = nativeAddressCoordinateInputSchema.parse(row.address);
      assert.equal(coordinate.offset, BigInt(address));
      if (coordinate.space !== null)
        assert.equal(
          coordinate.space,
          image.normalized_result.observations.default_address_space,
        );
      selected[name] = row.address;
    }
    const pseudo = {};
    for (const name of ["sparc_increment", "sparc_choose"]) {
      const output = evidence(
        requireMcpOutput(
          await call("procedure_pseudo_code", { procedure: selected[name] }),
          "procedure_pseudo_code",
        ),
      );
      pseudo[name] = output.normalized_result;
      assert.ok(pseudo[name].trim().length > 0);
    }
    assert.match(pseudo.sparc_increment, /\+\s*(?:7|0x7)\b/u);
    assert.match(pseudo.sparc_choose, /sparc_increment\s*\(/u);
    requireMcpLifecycleResult(await call("close_binary"), "close_binary");
    opened = false;
    const cli = async (args) => {
      const output = await execute(
        process.execPath,
        [
          entrypoint,
          ...args,
          "--provider",
          "ghidra",
          "--detail",
          "complete",
          "--json",
        ],
        { env, timeout: 240000, maxBuffer: 4 * 1024 * 1024 },
      );
      return evidence(JSON.parse(output.stdout));
    };
    const cliImage = await cli(["inspect-native-load-image", target]);
    assert.deepEqual(cliImage.normalized_result, image.normalized_result);
    assert.equal(
      cliImage.analysis_profile.digest,
      image.analysis_profile.digest,
    );
    for (const name of ["sparc_increment", "sparc_choose"]) {
      const output = await cli(["decompile", target, selected[name]]);
      assert.equal(output.normalized_result, pseudo[name]);
    }
    assert.equal(
      createHash("sha256")
        .update(await readFile(target))
        .digest("hex"),
      sha256,
    );
    report = {
      ok: true,
      mocked: false,
      lane: "ghidra-sparcv9",
      compiler: version.stdout.split("\n")[0],
      provider: image.provider,
      target: {
        sha256,
        bytes: bytes.length,
        elf_class: 64,
        byte_order: "big",
        machine: 43,
        functions: addresses,
      },
      observed_language: image.normalized_result.observations.language_id,
      compiler_spec: image.normalized_result.observations.compiler_spec_id,
      profile_language: "auto-from-header",
      cli_mcp_load_image_and_decompilation_parity: true,
      source_unchanged: true,
    };
  });
} catch (cause) {
  if (stderr) process.stderr.write(stderr);
  throw cause;
} finally {
  interruption?.finish();
}
process.stdout.write(
  JSON.stringify({ ...report, verifier_run: verifierRun }) + "\n",
);
