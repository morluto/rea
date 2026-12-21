import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { requireMcpOperationResult } from "./lib/mcp-verifier-results.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { closeVerifierResources } from "./lib/verifier-cleanup.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";
import {
  createVerifierMcpOwner,
  VerifierStdioTransport,
} from "./lib/verifier-mcp-owner.mjs";

if (
  process.platform !== "darwin" ||
  process.env.GHIDRA_INSTALL_DIR === undefined
)
  throw new Error(
    "The Objective-C stub verifier requires Xcode and Ghidra on macOS.",
  );

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = await VerifierFixture.open({ prefix: "rea-ghidra-objc-stub-" });
const binary = join(fixture.path, "objc-stub.dylib");
await withVerifierFixture(fixture, async () => {
  const commands = await createVerifierCommands();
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
  fixture.releaseAfter(() =>
    closeVerifierResources([
      async () => {
        if (opened) await call("close_binary", {});
      },
      () => owner.close(),
      () => commands.close(),
    ]),
  );
  await commands.exec(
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
  await owner.open(client, transport);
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
  console.log(
    JSON.stringify({ objective_c_call: edge.source_address, ...selector }),
  );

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

  async function call(name, args) {
    return requireMcpOperationResult(
      await client.callTool({ name, arguments: args }, undefined, {
        timeout: 480_000,
      }),
      name,
    );
  }
});
