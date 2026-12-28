#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import { ghidraFixtureHome } from "./lib/ghidra-fixture-home.mjs";
import {
  buildArmCompatibilityFixtures,
  buildArmFixture,
} from "../tests/conformance/ghidra/arm-fixture.mjs";
import {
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
    const call = async (name, args = {}) => {
      const reply = await client.callTool(
        { name, arguments: args },
        { timeout: 180000, signal: commandInterruption.signal },
      );
      return requireMcpOperationResult(reply, name);
    };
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
        pattern: /v8-A/u,
      },
      {
        label: "r5-profile",
        path: r5Path,
        cpuArch: 10,
        profile: "R",
        pattern: /Realtime profile/u,
      },
      {
        label: "no-attributes",
        path: noAttributesPath,
        cpuArch: null,
        profile: null,
        pattern: /Tag_CPU_arch/u,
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
        const text = JSON.stringify(error);
        assert.match(
          text,
          variant.pattern,
          `The ${variant.label} variant must refuse with its typed ISA reason`,
        );
        refusals.push({ variant: variant.label, error });
      } finally {
        if (connection !== undefined)
          await connections.closeConnection(connection);
      }
    }

    const cli = await execute(
      process.execPath,
      [
        entrypoint,
        ...(await completeEvidenceCliArguments([
          "function",
          fixture.path,
          "rea_arm_entry",
          "--provider",
          "ghidra",
          "--json",
        ])),
      ],
      { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
    );
    const evidence = parseEvidence(JSON.parse(cli.stdout));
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
    for (const variant of await buildArmCompatibilityFixtures(workspace, {
      exec: execute,
    })) {
      const resolved = await parseBinaryTarget(variant.path);
      if (!resolved.ok) throw resolved.error;
      assert.equal(resolved.value.architecture, "arm");
      assert.equal(resolved.value.arm?.type, variant.type);
      assert.equal(resolved.value.arm?.flags, variant.flags);
      assert.equal(
        resolved.value.arm?.hasInterpreter === true,
        variant.hasInterpreter,
      );
      const analyze = async (procedure) => {
        const analyzed = await execute(
          process.execPath,
          [
            entrypoint,
            ...(await completeEvidenceCliArguments([
              "function",
              variant.path,
              procedure,
              "--provider",
              "ghidra",
              "--json",
            ])),
          ],
          { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
        );
        return parseEvidence(JSON.parse(analyzed.stdout));
      };
      const evidence = await analyze("rea_arm_compatibility");
      assert.equal(evidence.subject?.identity.sha256, resolved.value.sha256);
      const pinned = variant.name === "armhf-divide-exec";
      assert.equal(
        evidence.analysis_profile?.parameters.arm_support_lane,
        variant.baseFloat === true
          ? "elf32-le-eabi5-v7-base-float"
          : pinned
            ? "elf32-exec-le-eabi5-v7-pinned"
            : "elf32-le-header-selected",
      );
      assert.equal(
        evidence.analysis_profile?.parameters.language_id,
        pinned ? "ARM:LE:32:v7" : "auto-from-header",
      );
      assert.equal(
        evidence.limitations.some((item) =>
          item.includes("declares the soft-float ABI"),
        ),
        (variant.flags & 0x200) !== 0,
      );
      const dossier = functionDossierSchema.parse(evidence.normalized_result);
      assert.match(dossier.pseudocode, /\* 3\b/u);
      assert.match(dossier.pseudocode, /\+ 7\b/u);
      if (variant.baseFloat === true) {
        assert.equal(
          evidence.analysis_profile?.parameters.arm_calling_convention,
          "softfp-prototype-v1",
        );
        assert.doesNotMatch(
          dossier.pseudocode,
          /\b(?:in|extraout)_/u,
          "The float parameter was not read from r0",
        );
      }
      if (variant.hardwareDivide)
        for (const [procedure, pattern] of [
          ["rea_arm_divide", /\bvalue \/ divisor\b/u],
          ["rea_arm_divide_thumb", /\bvalue \/ divisor\b/u],
          ["rea_arm_privileged", /hvc[\s\S]*smc/iu],
        ])
          assert.match(
            functionDossierSchema.parse(
              (await analyze(procedure)).normalized_result,
            ).pseudocode,
            pattern,
            `${variant.name} ${procedure}`,
          );
      assert.equal(
        createHash("sha256")
          .update(await readFile(variant.path))
          .digest("hex"),
        resolved.value.sha256,
        "Analysis modified the source executable",
      );
      compatibility.push({ ...variant, sha256: resolved.value.sha256 });
    }
    const baseFloatTarget = (name) => {
      const target = compatibility.find((variant) => variant.name === name);
      assert.ok(target);
      return target.path;
    };
    const conventionFixtures = fileURLToPath(
      new URL("../tests/conformance/ghidra/", import.meta.url),
    );
    const bridgeSources = fileURLToPath(
      new URL("../bridge/ghidra/", import.meta.url),
    );
    assert.ok(installation.analyzeHeadlessPath);
    const conventionEnvironment = {
      ...env,
      ...(await ghidraFixtureHome(join(workspace, "arm-convention-home"), env)),
    };
    const probeConventions = async (name, probe) => {
      const conventionProject = join(workspace, `${name}-convention-proof`);
      await mkdir(conventionProject);
      const { stdout } = await execute(
        installation.analyzeHeadlessPath,
        [
          conventionProject,
          "ArmConventionProof",
          "-import",
          baseFloatTarget(name),
          "-readOnly",
          "-deleteProject",
          "-scriptPath",
          `${conventionFixtures};${bridgeSources}`,
          "-postScript",
          join(conventionFixtures, probe),
        ],
        {
          env: conventionEnvironment,
          timeout: 240000,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      return stdout;
    };
    assert.match(
      await probeConventions(
        "armv7-base-float-shared",
        "ReaGhidraArmBaseFloatProbe.java",
      ),
      /REA ARM convention preservation passed/u,
    );
    const softfp = "__stdcall_softfp";
    const importStates = async (name) => {
      const states = { imported: {}, assigned: {} };
      for (const [, row] of (
        await probeConventions(name, "ReaGhidraArmFreshImportProbe.java")
      ).matchAll(/REA ARM storage: (\[.*\])/gu)) {
        const [phase, procedure, ...state] = JSON.parse(row);
        states[phase][procedure] = state;
      }
      return states;
    };
    const optimized = await importStates("armv7-base-float-optimized-object");
    assert.deepEqual(optimized.assigned, {
      ...optimized.imported,
      rea_arm_compatibility: [softfp, "r0:4", ["r0:4"]],
      rea_arm_base_scale: [softfp, "r1:4,r0:4", ["r1:4,r0:4"]],
      rea_arm_base_load: [softfp, "r1:4,r0:4", ["r0:4"]],
      rea_arm_base_absolute: [softfp, "r0:4", ["r0:4"]],
      rea_arm_base_split: [softfp, "r1:4,r0:4", []],
      rea_arm_base_stack_load: [softfp, "r0:4", []],
    });
    for (const [procedure, ...parameters] of [
      ["rea_arm_vfp_scale", "d0:8"],
      ["rea_arm_vfp_load", "r0:4"],
      ["rea_arm_vfp_unchanged", "d0:8", "r0:4", "r1:4"],
      ["rea_arm_vfp_running_sum", "r0:4", "r1:4"],
      ["rea_arm_vfp_pop"],
      ["rea_arm_vfp_zero_test"],
    ]) {
      const [convention, ...storage] = optimized.assigned[procedure];
      assert.notEqual(convention, softfp, procedure);
      assert.deepEqual(storage, ["d0:8", parameters], procedure);
    }
    const untyped = await importStates("armv7-base-float-stripped-object");
    assert.equal(untyped.imported.rea_arm_vfp_scale[0], "unknown");
    assert.deepEqual(untyped.assigned, untyped.imported);
    const callbackTransport = new VerifierStdioTransport({
      command: process.execPath,
      args: [entrypoint, "mcp"],
      env,
      stderr: "pipe",
    });
    const callbackClient = completeEvidenceClient(
      new Client({ name: "rea-real-arm-callback", version: "1" }),
    );
    const callCallback = async (name, args = {}) =>
      requireMcpOperationResult(
        await callbackClient.callTool(
          { name, arguments: args },
          { timeout: 180000, signal: commandInterruption.signal },
        ),
        name,
      );
    let callbackConnection;
    try {
      callbackConnection = await commandInterruption.untilInterrupted(
        connections.open(callbackClient, callbackTransport),
      );
      await callCallback("open_binary", {
        path: baseFloatTarget("armv7-base-float-shared"),
        provider_id: "ghidra",
      });
      const { types } = await callCallback("define_native_data_types", {
        declarations:
          "typedef float (*rea_arm_callback)(float value); typedef float __stdcall (*rea_arm_explicit_callback)(float value);",
      });
      for (const [name, convention] of [
        ["rea_arm_callback", "__stdcall_softfp"],
        ["rea_arm_explicit_callback", "__stdcall"],
      ]) {
        const alias = await callCallback("inspect_native_data_type", {
          type: types.find((type) => type.name === name)?.id,
        });
        const pointer = await callCallback("inspect_native_data_type", {
          type: alias.referenced_type,
        });
        const callback =
          pointer.kind === "function"
            ? pointer
            : await callCallback("inspect_native_data_type", {
                type: pointer.referenced_type,
              });
        assert.equal(
          callback.function_definition?.calling_convention,
          convention,
        );
      }
      await callCallback("close_binary");
      await callCallback("open_binary", {
        path: baseFloatTarget("armv7-base-float-stripped-object"),
        provider_id: "ghidra",
      });
      for (const [procedure, convention] of [
        ["rea_arm_base_scale", softfp],
        ["rea_arm_vfp_scale", "__stdcall"],
      ]) {
        assert.match(
          await callCallback("procedure_pseudo_code", { procedure }),
          /\* 3\b[\s\S]*\+ 7\b/u,
          `${procedure} lost its arithmetic without debug information`,
        );
        const { annotations, dossier } = await callCallback(
          "annotate_native_function",
          { procedure, signature: `double ${procedure}(double value)` },
        );
        assert.equal(annotations.calling_convention, convention);
        assert.match(
          dossier.pseudocode,
          /return [^;]*\bvalue\b[^;]*\* 3\.0 \+\s+7\.0;/u,
        );
      }
      await callCallback("close_binary");
    } finally {
      if (callbackConnection !== undefined)
        await connections.closeConnection(callbackConnection);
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
        "typed refusals for EABI3, BE8, v8-A, Realtime profile, and absent attributes",
        "header-selected analysis of the hard-float PIE, soft-float ARMv5TE, ARMv5TEJ and ARMv7-A, shared library, and EABI4 fixtures",
        "hardware divide and HVC/SMC decoding in the header-selected and pinned languages",
        "base float convention in the unlabeled ARMv7-A object, executable, and shared library",
        "explicit VFP conventions preserved in imported functions and definitions",
        "fresh import of base and VFP functions in one object: labels, parameter and result storage, with nothing seeded",
        "base and VFP conventions for signatures supplied during the session",
        "base float convention in callback types defined during the session, with explicit conventions kept",
        stripReceipt,
        "snapshot round-trip and CLI parity",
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
