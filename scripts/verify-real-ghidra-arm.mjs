#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import {
  VerifierStdioTransport,
  createVerifierMcpOwner,
} from "./lib/verifier-mcp-owner.mjs";
import { bindVerifierCommandInterruption } from "./lib/verifier-command-interruption.mjs";
import {
  completeEvidenceClient,
  completeEvidenceCliArguments,
} from "./lib/complete-evidence.mjs";
import { nativeAddressCoordinateInputSchema } from "../dist/domain/native/nativeAddress.js";
import { parseBinaryTarget } from "../dist/application/BinaryTargetResolver.js";
import {
  inspectArmReadelf,
  assertArmLoadedImage,
  assertArmProbe,
} from "../tests/conformance/ghidra/arm-checks.mjs";
import { parseEvidence } from "../dist/domain/evidence.js";
import { parseAnalysisSnapshot } from "../dist/domain/analysisSnapshot.js";
import { functionDossierSchema } from "../dist/domain/native/functionDossier.js";
import { BinaryReader } from "../dist/domain/binaryContainer.js";
import { inspectVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
import {
  buildArmCompatibilityFixtures,
  buildArmFixture,
} from "../tests/conformance/ghidra/arm-fixture.mjs";
import {
  requireMcpOutput,
  requireMcpToolError,
  requireMcpOperationResult,
} from "./lib/mcp-verifier-results.mjs";
import {
  assertVerifierCleanupComplete,
  createVerifierRun,
  completeVerifierRun,
} from "./lib/verifier-run.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { removeArmAttributes } from "./lib/arm-objcopy.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";

if (!["linux", "darwin"].includes(process.platform))
  throw new Error(
    "ARM verification requires a supported Linux/macOS Ghidra host",
  );
if (process.env.GHIDRA_INSTALL_DIR === undefined)
  throw new Error("Missing prerequisite: caller-supplied GHIDRA_INSTALL_DIR");
const installation = await inspectVerifierGhidraInstallation({
  environment: process.env,
  installDir: process.env.GHIDRA_INSTALL_DIR,
  ...(process.env.JAVA_HOME === undefined
    ? {}
    : { javaHome: process.env.JAVA_HOME }),
});
if (installation.status !== "available")
  throw new Error(
    `Ghidra prerequisite unavailable: ${JSON.stringify(installation)}`,
  );
const selectedObjcopy = process.env.REA_ARM_OBJCOPY;
const objcopyCandidates =
  selectedObjcopy === undefined
    ? ["llvm-objcopy", "llvm-objcopy-21", "objcopy"]
    : [selectedObjcopy];
const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const run = createVerifierRun();
const workspaceFixture = await VerifierFixture.open({
  prefix: "rea-arm-proof-",
  private: false,
});
const workspace = workspaceFixture.path;
const reports = [];
let completed;
let commandInterruption;
let verificationFailed = false;
try {
  const verifyArm = async () => {
    const connections = createVerifierMcpOwner();
    workspaceFixture.releaseAfter(() => connections.close());
    const runtime = join(workspace, "runtime");
    await mkdir(runtime);
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TMPDIR: runtime,
      REA_LOG_LEVEL: "silent",
      REA_ANALYSIS_PROVIDER: "ghidra",
      REA_PROCESS_RUN_ID: run.run_id,
      GHIDRA_INSTALL_DIR: installation.installDir,
      JAVA_HOME: installation.javaHome,
      HOPPER_LAUNCHER_PATH: "/rea-unconfigured-deep-provider/hopper",
    };
    for (const setting of ["GHIDRA_HEADLESS_MAXMEM", "GHIDRA_MAXMEM"]) {
      if (process.env[setting] !== undefined)
        env[setting] = process.env[setting];
    }
    const commands = await createVerifierCommands();
    workspaceFixture.releaseAfter(() => commands.close());
    commandInterruption = bindVerifierCommandInterruption(commands);
    const execute = commandInterruption.exec;
    workspaceFixture.releaseAfter(async () => {
      completed = await completeVerifierRun(run);
      assertVerifierCleanupComplete(completed.process_lineage);
    });
    commandInterruption.retainWorkspaceIfInterrupted(workspaceFixture);
    const fixture = await buildArmFixture(workspace, { exec: execute });
    const independent = await inspectArmReadelf(
      { exec: execute },
      fixture.path,
    );
    const resolved = await parseBinaryTarget(fixture.path);
    if (!resolved.ok) throw resolved.error;
    assert.equal(resolved.value.architecture, "arm");
    assert.deepEqual(
      resolved.value.arm,
      {
        elfClass: 32,
        byteOrder: "little",
        headerSize: 52,
        type: 2,
        flags: independent.flags,
        cpuArch: 10,
        cpuArchProfile: "A",
      },
      "REA ELF interpretation disagrees with GNU readelf or the declared ISA",
    );
    const readelfCommand = process.env.REA_ARM_READELF ?? "readelf";
    const readelfAttributes = await execute(
      readelfCommand,
      ["-A", fixture.path],
      { env: { ...process.env, LC_ALL: "C" }, timeout: 30000 },
    );
    assert.match(
      readelfAttributes.stdout,
      /Tag_CPU_arch:\s*v7\b/u,
      "The fixture must declare the v7 ISA the lane pins",
    );
    assert.match(
      readelfAttributes.stdout,
      /Tag_CPU_arch_profile:\s*Application\b/u,
      "The fixture must declare the Application profile the lane pins",
    );
    assert.equal(resolved.value.sha256, fixture.sha256);
    const compatibilityFixtures = await buildArmCompatibilityFixtures(
      workspace,
      { exec: execute },
    );
    const cortex = compatibilityFixtures.find(
      ({ name }) => name === "cortex-m3",
    );
    assert.ok(cortex);
    const cortexBytes = await readFile(cortex.path);
    const cortexEntry = new BinaryReader(cortexBytes, true, "elf").u32(24);
    assert.equal(cortexEntry & 1, 1);
    const snapshotPath = join(workspace, "arm.snapshot.json");
    const transport = new VerifierStdioTransport({
      command: process.execPath,
      args: [entrypoint, "mcp"],
      env,
      stderr: "pipe",
    });
    const client = completeEvidenceClient(
      new Client({ name: "rea-real-arm-proof", version: "1" }),
    );
    let stderr = "";
    transport.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-65536);
    });
    const cliEvidence = async (...args) => {
      const { stdout } = await execute(
        process.execPath,
        [
          entrypoint,
          ...(await completeEvidenceCliArguments([
            ...args,
            "--provider",
            "ghidra",
            "--json",
          ])),
        ],
        { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
      );
      return parseEvidence(JSON.parse(stdout));
    };
    const request = (name, args = {}) =>
      client.callTool(
        { name, arguments: args },
        { timeout: 180000, signal: commandInterruption.signal },
      );
    const call = async (name, args = {}) =>
      requireMcpOperationResult(await request(name, args), name);
    const observe = async (name, args) =>
      parseEvidence(requireMcpOutput(await request(name, args), name));
    let cortexProcedures;
    let cortexReplay;
    let connection;
    try {
      connection = await commandInterruption.untilInterrupted(
        connections.open(client, transport),
      );
      const selected = await call("open_binary", {
        path: fixture.path,
        provider_id: "ghidra",
      });
      assert.equal(selected.architecture, "arm");
      assert.equal(selected.sha256, fixture.sha256);
      const image = await call("inspect_native_load_image");
      assertArmLoadedImage(image.observations, fixture.sha256);
      const procedures = await call("list_procedures");
      const entry = procedures.find((p) => p.value === "rea_arm_entry");
      const leaf = procedures.find((p) => p.value === "rea_arm_leaf");
      const thumb = procedures.find((p) => p.value === "rea_arm_probe_thumb");
      assert.ok(entry, "Entry function missing from real Ghidra inventory");
      assert.ok(leaf, "Leaf function missing from real Ghidra inventory");
      assert.ok(
        thumb,
        "Thumb-2 interworked function missing from real Ghidra inventory",
      );
      const entryCoordinate = nativeAddressCoordinateInputSchema.parse(
        entry.address,
      );
      assert.ok(
        entryCoordinate.space === null || entryCoordinate.space === "ram",
      );
      assert.equal(
        entryCoordinate.offset,
        BigInt(independent.symbols.rea_arm_entry),
      );
      const armProbe = await call("inspect_native_instruction", {
        address: independent.symbols.rea_arm_probe_arm,
      });
      const thumbBase = BigInt(independent.symbols.rea_arm_probe_thumb);
      const thumbMovw = await call("inspect_native_instruction", {
        address: `0x${thumbBase.toString(16)}`,
      });
      const thumbMovt = await call("inspect_native_instruction", {
        address: `0x${(thumbBase + 4n).toString(16)}`,
      });
      assertArmProbe(armProbe, thumbMovw, thumbMovt);
      assert.equal(armProbe.architecture, "ARM:LE:32:v7");
      assert.equal(thumbMovw.architecture, "ARM:LE:32:v7");
      assert.equal(thumbMovt.architecture, "ARM:LE:32:v7");
      const global = await call("read_bytes", {
        address: independent.symbols.rea_arm_global,
        length: 4,
      });
      assert.equal(global.returned_bytes, 4);
      assert.equal(global.bytes_hex, "07000000");
      const marker = await call("read_bytes", {
        address: independent.symbols.rea_arm_marker,
        length: Buffer.byteLength("rea-arm-source-owned-fixture\0"),
      });
      assert.equal(
        marker.bytes_hex,
        Buffer.from("rea-arm-source-owned-fixture\0").toString("hex"),
      );
      const callees = await call("procedure_callees", {
        procedure: entry.address,
      });
      assert.ok(
        callees.includes(leaf.address),
        "Expected direct call not recovered",
      );
      assert.ok(
        callees.includes(thumb.address),
        "Expected interworking call into the Thumb probe not recovered",
      );
      const dossier = functionDossierSchema.parse(
        await call("analyze_function", {
          procedure: entry.address,
          detail: "complete",
        }),
      );
      assert.ok(dossier.pseudocode.trim().length > 0);
      const saved = await call("close_binary", { snapshot_path: snapshotPath });
      assert.ok(saved.evidence_records > 0);
      const snapshot = parseAnalysisSnapshot(
        JSON.parse(await readFile(snapshotPath, "utf8")),
      );
      assert.equal(snapshot.target.identity.architecture, "arm");
      const parameters = snapshot.binding.analysis_profile.parameters;
      assert.equal(parameters.language_id, "ARM:LE:32:v7");
      assert.equal(parameters.language_selection, "provider-pinned");
      assert.equal(
        parameters.arm_support_lane,
        "elf32-exec-le-eabi5-v7-pinned",
      );
      assert.deepEqual(parameters.arm_elf, {
        elf_class: 32,
        byte_order: "little",
        type: 2,
        flags: independent.flags,
        cpu_arch: 10,
        cpu_arch_name: "v7",
        cpu_arch_profile: "A",
        float_abi: "hard",
      });
      for (const evidence of snapshot.evidence_bundle.records)
        assert.equal(
          parseEvidence(evidence).subject?.identity.architecture,
          "arm",
        );
      await call("open_binary", {
        path: fixture.path,
        provider_id: "ghidra",
        snapshot_path: snapshotPath,
      });
      assert.deepEqual(await call("list_procedures"), procedures);
      await call("close_binary");

      await call("open_binary", { path: cortex.path, provider_id: "ghidra" });
      const inventory = await observe("list_procedures");
      cortexProcedures = inventory.normalized_result;
      const codeAddress = cortexEntry - 1;
      assert.ok(
        cortexProcedures.some(
          (p) =>
            p.value === "rea_arm_compatibility" &&
            nativeAddressCoordinateInputSchema.parse(p.address).offset ===
              BigInt(codeAddress),
        ),
      );
      const address = "0x" + codeAddress.toString(16);
      const operation = "inspect_native_instruction";
      const observed = await observe(operation, { address });
      assert.equal(
        observed.subject.identity.sha256,
        createHash("sha256").update(cortexBytes).digest("hex"),
      );
      const first = observed.normalized_result;
      assert.equal(first.status, "decoded");
      assert.equal(first.architecture, "ARM:LE:32:Cortex");
      assert.ok(
        first.decoder_context.some(
          ({ register, value }) => register === "TMode" && value === "1",
        ),
      );
      const cortexSnapshot = join(workspace, "cortex.snapshot.json");
      await call("close_binary", { snapshot_path: cortexSnapshot });
      const original = await readFile(cortexSnapshot);
      const { evidence_bundle } = parseAnalysisSnapshot(
        JSON.parse(original.toString("utf8")),
      );
      assert.deepEqual(
        evidence_bundle.records.find(
          (record) => record.evidence_id === observed.evidence_id,
        ),
        observed,
      );
      const before = await stat(cortexSnapshot, { bigint: true });
      const crossed = requireMcpToolError(
        await request("open_binary", {
          provider_id: "ghidra",
          path: fixture.path,
          snapshot_path: cortexSnapshot,
        }),
      );
      assert.equal(crossed.code, "evidence_integrity_mismatch");
      assert.equal((await call("binary_session")).open, false);
      const listing = await cliEvidence(
        "list-procedures",
        cortex.path,
        "--snapshot",
        cortexSnapshot,
      );
      assert.equal(listing.evidence_id, inventory.evidence_id);
      assert.deepEqual(listing.normalized_result, cortexProcedures);
      assert.deepEqual(await readFile(cortexSnapshot), original);
      assert.equal(
        (await stat(cortexSnapshot, { bigint: true })).ino,
        before.ino,
        "CLI replay replaced the Cortex-M snapshot",
      );
      await call("open_binary", {
        provider_id: "ghidra",
        path: cortex.path,
        snapshot_path: cortexSnapshot,
      });
      const restored = await observe(operation, { address });
      assert.notEqual(restored.evidence_id, observed.evidence_id);
      const replayNote = restored.limitations.at(-1);
      assert.match(replayNote, /snapshot.*did not re-run the provider/iu);
      assert.deepEqual(restored, {
        ...observed,
        evidence_id: restored.evidence_id,
        evidence_links: [...observed.evidence_links, observed.evidence_id],
        limitations: [...observed.limitations, replayNote],
      });
      await call("close_binary");
      assert.deepEqual(await readFile(cortexSnapshot), original);
      cortexReplay = {
        address,
        observed_instruction_id: observed.evidence_id,
        replayed_instruction_id: restored.evidence_id,
        procedures_id: listing.evidence_id,
        wrong_elf_refusal: crossed.code,
      };
    } catch (cause) {
      throw new Error(`ARM verification failed; MCP stderr: ${stderr}`, {
        cause,
      });
    } finally {
      if (connection !== undefined)
        await connections.closeConnection(connection);
    }

    const refusals = [];
    for (const [label, mask, set] of [
      ["eabi3", 0xff000000, 0x03000000],
      ["be8", 0x00800000, 0x00800000],
    ]) {
      const original = await readFile(fixture.path);
      const patched = Buffer.from(original);
      const flags = new BinaryReader(patched, true, "elf").u32(36);
      patched.writeUInt32LE((flags & ~mask) | set, 36);
      const variantPath = join(workspace, `arm-${label}.elf`);
      await writeFile(variantPath, patched);
      const transport = new VerifierStdioTransport({
        command: process.execPath,
        args: [entrypoint, "mcp"],
        env,
        stderr: "pipe",
      });
      const client = completeEvidenceClient(
        new Client({ name: "rea-real-arm-refusal", version: "1" }),
      );
      let connection;
      try {
        connection = await commandInterruption.untilInterrupted(
          connections.open(client, transport),
        );
        const rejected = await client.callTool(
          {
            name: "open_binary",
            arguments: { path: variantPath, provider_id: "ghidra" },
          },
          { timeout: 60000, signal: commandInterruption.signal },
        );
        const error = requireMcpToolError(rejected);
        const text = JSON.stringify(error);
        assert.match(text, label === "eabi3" ? /EABI5/u : /BE8/u);
        refusals.push({ variant: label, error });
      } finally {
        if (connection !== undefined)
          await connections.closeConnection(connection);
      }
    }

    const compiler = process.env.REA_ARM_CLANG ?? "clang";
    const v8Path = join(workspace, "arm-v8a.elf");
    await execute(
      compiler,
      [
        "--target=arm-linux-gnueabihf",
        "-march=armv8-a+crc+fp",
        "-mfloat-abi=hard",
        "-fno-pic",
        "-fuse-ld=lld",
        "-nostdlib",
        "-static",
        "-O0",
        "-Wl,-e,rea_arm_entry",
        "-Wl,--build-id=none",
        fileURLToPath(new URL("../tests/conformance/c/arm.c", import.meta.url)),
        fileURLToPath(
          new URL("../tests/conformance/ghidra/arm-probe.S", import.meta.url),
        ),
        "-o",
        v8Path,
      ],
      { timeout: 60000 },
    );
    const r5Path = join(workspace, "arm-r5.elf");
    await execute(
      compiler,
      [
        "--target=arm-linux-gnueabihf",
        "-mcpu=cortex-r5",
        "-mfloat-abi=hard",
        "-fno-pic",
        "-fuse-ld=lld",
        "-nostdlib",
        "-static",
        "-O0",
        "-Wl,-e,rea_arm_entry",
        "-Wl,--build-id=none",
        fileURLToPath(new URL("../tests/conformance/c/arm.c", import.meta.url)),
        fileURLToPath(
          new URL("../tests/conformance/ghidra/arm-probe.S", import.meta.url),
        ),
        "-o",
        r5Path,
      ],
      { timeout: 60000 },
    );
    const r5Attributes = await execute(readelfCommand, ["-A", r5Path], {
      env: { ...process.env, LC_ALL: "C" },
      timeout: 30000,
    });
    assert.match(
      r5Attributes.stdout,
      /Tag_CPU_arch:\s*v7\b/u,
      "The cortex-r5 variant must declare the v7 arch enum",
    );
    assert.match(
      r5Attributes.stdout,
      /Tag_CPU_arch_profile:\s*Realtime\b/u,
      "The cortex-r5 variant must declare the Realtime profile",
    );
    const armv5teApplicationSource = join(workspace, "arm-v5te-application.S");
    const armv5teApplicationPath = join(workspace, "arm-v5te-application.elf");
    await writeFile(
      armv5teApplicationSource,
      `.eabi_attribute 6, 4
.eabi_attribute 7, 65
.arm
.globl rea_arm_entry
rea_arm_entry:
  bx lr
`,
    );
    await execute(
      compiler,
      [
        "--target=arm-linux-gnueabi",
        "-march=armv5te",
        "-mfloat-abi=soft",
        "-fuse-ld=lld",
        "-nostdlib",
        "-static",
        "-Wl,-e,rea_arm_entry",
        "-Wl,--build-id=none",
        armv5teApplicationSource,
        "-o",
        armv5teApplicationPath,
      ],
      { timeout: 60000 },
    );
    const armv5teApplicationMetadata = await execute(
      readelfCommand,
      ["-h", "-A", armv5teApplicationPath],
      { env: { ...process.env, LC_ALL: "C" }, timeout: 30000 },
    );
    assert.match(armv5teApplicationMetadata.stdout, /^\s*Type:\s*EXEC\b/mu);
    assert.match(
      armv5teApplicationMetadata.stdout,
      /^\s*Flags:\s*0x5000200,/mu,
    );
    assert.match(armv5teApplicationMetadata.stdout, /Tag_CPU_arch:\s*v5TE\b/u);
    assert.match(
      armv5teApplicationMetadata.stdout,
      /Tag_CPU_arch_profile:\s*Application\b/u,
    );
    const noAttributesPath = join(workspace, "arm-v7-noattributes.elf");
    await writeFile(noAttributesPath, await readFile(fixture.path));
    const stripped = await removeArmAttributes(
      objcopyCandidates,
      execute,
      noAttributesPath,
      { fallback: selectedObjcopy === undefined },
    );
    const stripReceipt = {
      attribute_strip_tool: stripped.tool,
      attribute_strip_fallbacks: stripped.failures,
    };
    const variantMetadata = [
      {
        label: "v8a",
        path: v8Path,
        cpuArch: 14,
        profile: "A",
        patterns: [/v8-A/u],
      },
      {
        label: "r5-profile",
        path: r5Path,
        cpuArch: 10,
        profile: "R",
        patterns: [/Realtime profile/u],
      },
      {
        label: "armv5te-application",
        path: armv5teApplicationPath,
        cpuArch: 4,
        profile: "A",
        patterns: [
          /\bARMv5TE\b/u,
          /\bApplication profile\b/u,
          /\bTag_CPU_arch_profile\b/u,
          /\babsent\b/u,
          /\bNot Applicable \(NUL\)/iu,
        ],
      },
      {
        label: "no-attributes",
        path: noAttributesPath,
        cpuArch: null,
        profile: null,
        patterns: [/Tag_CPU_arch/u],
      },
    ];
    for (const variant of variantMetadata) {
      const variantResolved = await parseBinaryTarget(variant.path);
      if (!variantResolved.ok) throw variantResolved.error;
      assert.equal(
        variantResolved.value.arm.cpuArch,
        variant.cpuArch,
        `ISA declaration for the ${variant.label} variant`,
      );
      assert.equal(
        variantResolved.value.arm.cpuArchProfile,
        variant.profile,
        `Profile declaration for the ${variant.label} variant`,
      );
      const variantTransport = new VerifierStdioTransport({
        command: process.execPath,
        args: [entrypoint, "mcp"],
        env,
        stderr: "pipe",
      });
      const variantClient = completeEvidenceClient(
        new Client({
          name: "rea-real-arm-refusal",
          version: "1",
        }),
      );
      let connection;
      try {
        connection = await commandInterruption.untilInterrupted(
          connections.open(variantClient, variantTransport),
        );
        const rejected = await variantClient.callTool(
          {
            name: "open_binary",
            arguments: { path: variant.path, provider_id: "ghidra" },
          },
          { timeout: 60000, signal: commandInterruption.signal },
        );
        const error = requireMcpToolError(rejected);
        assert.equal(error.details?.selection_reason, "target_unsupported");
        const rejections = error.details?.rejections;
        assert.ok(Array.isArray(rejections));
        const ghidraRejection = rejections.find(
          ({ provider_id }) => provider_id === "ghidra",
        );
        assert.equal(ghidraRejection?.code, "architecture_unsupported");
        for (const pattern of variant.patterns)
          assert.match(
            ghidraRejection.reason,
            pattern,
            `Unexpected ${variant.label} refusal: ${ghidraRejection.reason}`,
          );
        refusals.push({ variant: variant.label, error });
      } finally {
        if (connection !== undefined)
          await connections.closeConnection(connection);
      }
    }

    const evidence = await cliEvidence(
      "function",
      fixture.path,
      "rea_arm_entry",
    );
    assert.equal(evidence.subject?.identity.architecture, "arm");
    assert.equal(evidence.subject?.identity.sha256, fixture.sha256);
    const cliDossier = functionDossierSchema.parse(evidence.normalized_result);
    assert.ok(cliDossier.pseudocode.trim().length > 0);
    assert.equal(
      createHash("sha256")
        .update(await readFile(fixture.path))
        .digest("hex"),
      fixture.sha256,
      "Analysis modified the source executable",
    );
    const compatibility = [];
    for (const variant of compatibilityFixtures) {
      const resolved = await parseBinaryTarget(variant.path);
      if (!resolved.ok) throw resolved.error;
      assert.equal(resolved.value.architecture, "arm");
      assert.equal(resolved.value.arm?.type, variant.type);
      assert.equal(resolved.value.arm?.flags, variant.flags);
      assert.equal(
        resolved.value.arm?.hasInterpreter === true,
        variant.hasInterpreter,
      );
      if (variant === cortex) {
        const listing = await cliEvidence("list-procedures", variant.path);
        assert.deepEqual(listing.normalized_result, cortexProcedures);
        const parameters = listing.analysis_profile.parameters;
        assert.equal(
          parameters.arm_support_lane,
          "elf32-exec-le-eabi5-v7-m-pinned",
        );
        assert.equal(
          parameters.arm_elf.declared_entry,
          "0x" + cortexEntry.toString(16),
        );
        assert.equal(parameters.language_id, "ARM:LE:32:Cortex");
        assert.equal(parameters.processor_labels, "not-applied");
        assert.deepEqual(await readFile(variant.path), cortexBytes);
        assert.equal(listing.subject.identity.sha256, resolved.value.sha256);
        compatibility.push({
          ...variant,
          sha256: resolved.value.sha256,
          replay: cortexReplay,
        });
        continue;
      }
      const evidence = await cliEvidence(
        "function",
        variant.path,
        "rea_arm_compatibility",
      );
      assert.equal(evidence.subject?.identity.sha256, resolved.value.sha256);
      assert.equal(
        evidence.analysis_profile?.parameters.arm_support_lane,
        "elf32-le-header-selected",
      );
      assert.equal(
        evidence.analysis_profile?.parameters.language_id,
        "auto-from-header",
      );
      const dossier = functionDossierSchema.parse(evidence.normalized_result);
      assert.match(dossier.pseudocode, /\* 3\b/u);
      assert.match(dossier.pseudocode, /\+ 7\b/u);
      assert.equal(
        createHash("sha256")
          .update(await readFile(variant.path))
          .digest("hex"),
        resolved.value.sha256,
        "Analysis modified the source executable",
      );
      compatibility.push({ ...variant, sha256: resolved.value.sha256 });
    }
    reports.push({
      ...fixture,
      independent_reader: independent,
      effective_language: "ARM:LE:32:v7",
      checks: [
        "independent ELF and symbols",
        "attributes-declared Tag_CPU_arch v7 admission",
        "pinned ARM:LE:32:v7 language checked after import",
        "ARM and Thumb-2 probe encodings",
        "typed refusals for EABI3, BE8, v8-A, Realtime profile, ARMv5TE Application profile, and absent attributes",
        "header-selected analysis of the hard-float PIE, soft-float ARMv5TE, and EABI4 fixtures",
        stripReceipt,
        "ARMv7-A snapshot round-trip and CLI parity",
        "Cortex-M3 saved instruction replay and wrong ELF refusal",
      ],
      refusals,
      compatibility,
      status: "passed",
    });
  };
  await withVerifierFixture(workspaceFixture, verifyArm, {
    retainOnFailure: "ARM verification failed; workspace: " + workspace,
  });
} catch (cause) {
  verificationFailed = true;
  throw cause;
} finally {
  const interrupted = commandInterruption?.finish();
  if (!verificationFailed && interrupted !== undefined) throw interrupted;
}
console.log(JSON.stringify({ ...completed, fixtures: reports }, null, 2));
