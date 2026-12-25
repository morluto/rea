import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { inspectVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
import {
  requireMcpOperationResult,
  requireMcpOutput,
} from "./lib/mcp-verifier-results.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { bindVerifierCommandInterruption } from "./lib/verifier-command-interruption.mjs";
import { closeVerifierResources } from "./lib/verifier-cleanup.mjs";
import {
  closeInterruptibleVerifierCommands,
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";
import {
  createVerifierMcpOwner,
  VerifierStdioTransport,
} from "./lib/verifier-mcp-owner.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "./lib/verifier-run.mjs";

const run = createVerifierRun();
const installation = await inspectVerifierGhidraInstallation({
  environment: process.env,
  installDir: process.env.GHIDRA_INSTALL_DIR,
  javaHome: process.env.JAVA_HOME,
});
if (process.platform !== "darwin" || installation.status !== "available")
  throw new Error(
    "The Objective-C stub and ARM64 __cstring verifier requires macOS, Xcode, and Ghidra; set GHIDRA_INSTALL_DIR and JAVA_HOME.",
  );

const root = fileURLToPath(new URL("..", import.meta.url));
const commands = await createVerifierCommands();
const commandInterruption = bindVerifierCommandInterruption(commands);
const execOwned = commandInterruption.exec;
const { untilInterrupted, throwIfInterrupted } = commandInterruption;
const finishCommandInterruption = () => commandInterruption.finish();
const fixture = await VerifierFixture.open({ prefix: "rea-ghidra-objc-stub-" });
const binary = join(fixture.path, "objc-stub.dylib");
const owner = createVerifierMcpOwner();
const client = new Client({
  name: "rea-ghidra-objc-stub-proof",
  version: "1",
});
const transport = new VerifierStdioTransport({
  command: process.execPath,
  args: [join(root, "scripts/rea.mjs"), "mcp"],
  env: {
    ...process.env,
    REA_LOG_LEVEL: "silent",
  },
});
let opened = false;
let verifierRun;
let summary;
fixture.releaseAfter(() =>
  closeVerifierResources([
    async () => {
      if (opened) await call("close_binary", {});
    },
    () => owner.close(),
    async () => {
      verifierRun = await completeVerifierRun(run);
      assertVerifierCleanupComplete(verifierRun.process_lineage);
    },
  ]),
);
commandInterruption.retainWorkspaceIfInterrupted(fixture);

await withVerifierFixture(fixture, async () => {
  let primaryFailure;
  try {
    await execOwned(
      "/usr/bin/xcrun",
      [
        "clang",
        "-arch",
        "arm64",
        "-dynamiclib",
        "-O0",
        "-fno-objc-arc",
        "-framework",
        "Foundation",
        "-lobjc",
        join(root, "tests/conformance/ghidra/objc-stub.m"),
        "-o",
        binary,
      ],
      { timeout: 30_000 },
    );
    await untilInterrupted(owner.open(client, transport));
    await call("open_binary", { path: binary, provider_id: "ghidra" });
    opened = true;

    const objc = await analyzeCaller("reaInvokeSelector");
    const edge = objc.outgoing_references.find(
      (reference) =>
        reference.objective_c_dispatch?.selector === "reaFixtureTransform:",
    );
    assert.ok(
      edge,
      "Expected one verified Objective-C selector at the fixture call",
    );
    const selector = edge.objective_c_dispatch;
    assert.ok(selector);
    assert.equal(edge.target_address, selector.stub_address);
    assert.equal(selector.dispatcher, "objc_msgSend");
    assert.equal(selector.provenance, "ghidra-arm64-macho-objc-stub-bytes");
    const resolved = await call("resolve_native_call_targets", {
      address: edge.source_address,
    });
    assert.ok(
      resolved.targets.some(
        (target) =>
          target.address === edge.target_address &&
          target.references.some((reference) => {
            if (reference.objective_c_dispatch === undefined) return false;
            assert.deepEqual(reference.objective_c_dispatch, selector);
            return true;
          }),
      ),
    );

    const ordinary = await analyzeCaller("reaInvokeOrdinary");
    assert.ok(
      ordinary.outgoing_references.some(
        (reference) => reference.kind.available && reference.kind.call,
      ),
    );
    assert.ok(
      ordinary.outgoing_references.every(
        (reference) => reference.objective_c_dispatch === undefined,
      ),
    );

    const targetString = await findString("REA_CSTRING_ADRP_FALLBACK_TARGET");
    const nearMatchString = await findString("REA_CSTRING_NEAR_MATCH_CONTROL");
    const targetEvidence = await callEvidence("xrefs", {
      address: targetString.address,
    });
    assert.ok(
      Array.isArray(targetEvidence.normalized_result) &&
        targetEvidence.normalized_result.length > 0,
      "Expected ADRP/ADD fallback xref for biased ARM64 __cstring literal",
    );
    assert.ok(
      Array.isArray(targetEvidence.limitations) &&
        targetEvidence.limitations.some((line) =>
          line.includes("Apple ARM64 ADRP/ADD literal address formations"),
        ),
      `Expected ADRP/ADD literal-formation limitation on fallback xrefs; got ${JSON.stringify(targetEvidence.limitations)}`,
    );
    assert.deepEqual(
      targetEvidence.raw_result?.literal_address_constructions,
      targetEvidence.normalized_result,
      "Expected literal_address_constructions provenance matching returned xrefs",
    );
    const nearMatchRefs = await call("xrefs", {
      address: nearMatchString.address,
    });
    assert.deepEqual(
      nearMatchRefs,
      [],
      "Near-match +1 ADRP/ADD construction must not match __cstring start",
    );

    summary = {
      objective_c_call: edge.source_address,
      ...selector,
      cstring_fallback_target: targetString.address,
      cstring_fallback_xrefs: targetEvidence.normalized_result,
      cstring_near_match: nearMatchString.address,
    };
  } catch (cause) {
    primaryFailure = cause;
  }
  await closeInterruptibleVerifierCommands({
    fixture,
    closeCommands: () => commands.close(),
    primaryFailure,
    interruptionReason: () => commandInterruption.reason(),
    label: "Objective-C stubs and ARM64 cstring xrefs",
  });
});
const releaseInterrupted = finishCommandInterruption();
if (releaseInterrupted !== undefined) throw releaseInterrupted;
console.log(JSON.stringify({ ...summary, verifier_run: verifierRun }));

async function analyzeCaller(symbol) {
  const matches = await call("search_procedures", { pattern: symbol });
  const entry = matches.find(
    (item) => item.value === symbol || item.value === `_${symbol}`,
  );
  assert.ok(entry, `Function ${symbol} was missing`);
  return call("analyze_function", {
    procedure: entry.address,
    detail: "complete",
  });
}

async function findString(needle) {
  const matches = await call("search_strings", { pattern: needle });
  const entry = matches.find((item) => item.value === needle);
  assert.ok(entry, `String ${needle} was missing`);
  return entry;
}

async function call(name, args) {
  throwIfInterrupted();
  return requireMcpOperationResult(
    await client.callTool({ name, arguments: args }, undefined, {
      timeout: 480_000,
      signal: commandInterruption.signal,
    }),
    name,
  );
}

async function callEvidence(name, args) {
  throwIfInterrupted();
  return requireMcpOutput(
    await client.callTool({ name, arguments: args }, undefined, {
      timeout: 480_000,
      signal: commandInterruption.signal,
    }),
    name,
  );
}
