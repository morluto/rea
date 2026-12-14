#!/usr/bin/env node
import assert from "node:assert/strict";
import { writeFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { createVerifierMcpOwner } from "./lib/verifier-mcp-owner.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import { ghidraCheckpointEnvironment } from "./lib/ghidra-checkpoint-environment.mjs";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";
import { requireMcpOperationResult } from "./lib/mcp-verifier-results.mjs";
import {
  createVerifierRun,
  completeVerifierRun,
  assertVerifierCleanupComplete,
} from "./lib/verifier-run.mjs";
import { sha256File } from "./lib/verifier-file-sha256.mjs";

const run = createVerifierRun();
const workspace = await VerifierFixture.open({
  prefix: "rea-ghidra-type-references-",
  private: false,
});
const root = workspace.path;
const commands = await createVerifierCommands();
const owner = createVerifierMcpOwner();
commands.adopt(owner, "type-reference MCP connection");
const env = ghidraCheckpointEnvironment(process.env, root);
const report = { verifier: "ghidra-type-references", status: "failed" };
try {
  await mkdir(env.TMPDIR);
  const source = join(root, "members.c"),
    target = join(root, "members");
  await writeFile(
    source,
    `enum Mode { IDLE=0, BUSY=5 };
volatile enum Mode busy = BUSY, idle = IDLE;
struct Bits { unsigned low:3; unsigned high:5; signed signed_value:4; };
struct Bits bits = { 2, 3, -1 };
__attribute__((noinline)) unsigned read_low(struct Bits *s) { return s->low; }
__attribute__((noinline)) void write_low(struct Bits *s, unsigned v) { s->low=v; }
__attribute__((noinline)) unsigned read_high(struct Bits *s) { return s->high; }
__attribute__((noinline)) int read_signed(struct Bits *s) { return s->signed_value; }
__attribute__((noinline)) struct Bits write_local(struct Bits s, unsigned v) { s.low=v; return s; }
int main(void) { write_low(&bits, 4); bits=write_local(bits, 2); return read_low(&bits)+read_high(&bits)+read_signed(&bits)+busy+idle; }
`,
  );
  await commands.exec(
    "cc",
    ["-O1", "-g", "-fno-inline", source, "-o", target],
    { timeout: 120000, maxBuffer: 16777216 },
  );
  const digest = await sha256File(target);
  const client = completeEvidenceClient(
    new Client({ name: "rea-type-reference-verifier", version: "1" }),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("./rea.mjs", import.meta.url)), "mcp"],
    env,
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  await owner.open(client, transport);
  const call = async (name, args = {}) =>
    requireMcpOperationResult(
      await client.callTool({ name, arguments: args }, { timeout: 240000 }),
      name,
    );
  await call("open_binary", { path: target, provider_id: "ghidra" });
  const names = await call("list_names");
  const address = (name) => {
    const found = names.find(
      (row) => row.value === name || row.value === "_" + name,
    );
    assert.ok(found, "Missing fixture symbol " + name);
    return found.address;
  };
  const enumType = await call("inspect_native_data_type", {
    address: address("busy"),
  });
  const bitType = await call("inspect_native_data_type", {
    address: address("bits"),
  });
  assert.equal(enumType.kind, "enum");
  assert.ok(
    enumType.members.some((row) => row.name === "BUSY" && row.value === "5"),
  );
  assert.equal(bitType.kind, "struct");
  assert.ok(
    bitType.fields.some((row) => row.name === "low" && row.bit_size === 3),
  );
  const typed = await call("find_native_type_references", { type: bitType.id });
  assert.ok(
    typed.references.some(
      (row) =>
        row.address === address("bits") &&
        row.source === "listing-typed-data" &&
        row.access === "declaration",
    ),
  );
  const enums = await call("find_native_type_references", {
    type: enumType.id,
    field: "BUSY",
  });
  const lows = await call("find_native_type_references", {
    type: bitType.id,
    field: "low",
  });
  assert.ok(
    lows.references.every((row) => /^0x[0-9a-f]+$/u.test(row.address)),
    JSON.stringify(lows.references),
  );
  const listingCodeUses = lows.references.filter(
    (row) => row.source === "listing-typed-data" && row.procedure !== null,
  );
  assert.ok(listingCodeUses.length > 0);
  assert.ok(listingCodeUses.every((row) => row.access !== "declaration"));
  assert.ok(
    lows.coverage.candidate_functions >= 3,
    "DWARF function types were not recovered",
  );
  const signed = await call("find_native_type_references", {
    type: bitType.id,
    field: "signed_value",
  });
  const signedRead = signed.references.some(
    (row) =>
      row.procedure?.name.endsWith("read_signed") && row.access === "read",
  );
  const localWrite = lows.references.some(
    (row) =>
      row.procedure?.name.endsWith("write_local") && row.access === "write",
  );
  const enumMatch = enums.references.some(
    (row) =>
      row.address === address("busy") && row.source === "listing-typed-data",
  );
  const enumFalsePositive = enums.references.some(
    (row) => row.address === address("idle"),
  );
  const fieldRead = lows.references.some(
    (row) =>
      row.procedure?.name.endsWith("read_low") &&
      ["read", "read-write"].includes(row.access),
  );
  const fieldWrite = lows.references.some(
    (row) =>
      row.procedure?.name.endsWith("write_low") &&
      ["write", "read-write"].includes(row.access),
  );
  const fieldFalsePositive = lows.references.some(
    (row) =>
      row.procedure?.name.endsWith("read_high") && row.access !== "declaration",
  );
  Object.assign(report, {
    enumMatch,
    listingCodeUses: listingCodeUses.length,
    enumFalsePositive,
    fieldRead,
    fieldWrite,
    fieldFalsePositive,
    signedRead,
    localWrite,
    signedResult: signed,
    enumResult: enums,
    bitResult: lows,
  });
  assert.equal(enumFalsePositive, false);
  assert.equal(fieldFalsePositive, false);
  {
    assert.equal(enumMatch, true);
    assert.equal(fieldRead, true);
    assert.equal(fieldWrite, true);
    assert.equal(signedRead, true);
    // Ghidra can lower a register-backed struct return to untyped arithmetic.
    // Keep its typed declarations, and report the missing named field as unknown.
    assert.ok(
      typed.references.some((row) =>
        row.procedure?.name.endsWith("write_local"),
      ),
    );
    if (!localWrite) {
      assert.ok(
        lows.limitations.some((text) => text.includes("untyped arithmetic")),
      );
      report.unrecoveredFieldUses = [
        "write_local: Ghidra emitted no named field token",
      ];
    }
    const bounded = await call("find_native_type_references", {
      type: bitType.id,
      field: "low",
      max_functions: 1,
    });
    assert.equal(bounded.coverage.complete, false);
    assert.ok(bounded.coverage.functions_skipped_budget > 0);
    const page = await call("find_native_type_references", {
      type: bitType.id,
      field: "low",
      limit: 1,
    });
    assert.equal(page.references.length, 1);
    assert.ok(page.next_cursor !== null);
  }
  await call("close_binary");
  assert.equal(await sha256File(target), digest);
  await owner.close();
  assert.deepEqual(await readdir(env.TMPDIR), []);
} catch (cause) {
  report.error = cause instanceof Error ? cause.stack : String(cause);
  process.exitCode = 1;
} finally {
  try {
    await workspace.closeEarly([() => commands.close()]);
    report.run = await completeVerifierRun(run);
    assertVerifierCleanupComplete(report.run.process_lineage);
    if (process.exitCode !== 1) await workspace.release();
  } catch (cause) {
    report.cleanup_error = String(cause);
    process.exitCode = 1;
  }
  report.status = process.exitCode === 1 ? "failed" : "verified";
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
