import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BinaryReader } from "#dist/domain/binaryContainer.js";
import { parseEvidence } from "#dist/domain/evidence.js";
import { completeEvidenceCliArguments } from "../../lib/complete-evidence.mjs";
import { requireMcpOutput } from "../../lib/mcp-verifier-results.mjs";
import { createCli, closeCliResources } from "#dist/cli-runtime/cli.js";
import { withVerifierCleanup } from "../../lib/verifier-cleanup.mjs";
import { withLoggedVerifierMcpClient } from "../../lib/verifier-mcp-owner.mjs";

const root = resolve(process.argv[2]);
const entrypoint = resolve("scripts/rea.mjs");
const descriptor = "(Ljava/lang/Object;)Ljava/lang/Object;";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inProcessCli = createCli();

const inspectCli = async (path, table, flags) => {
  const argv = await completeEvidenceCliArguments([
    "inspect-jvm-members",
    path,
    "--table",
    table,
    ...flags,
  ]);
  let stdout = "";
  await inProcessCli.serve([...argv, "--json"], {
    stdout: (chunk) => {
      stdout += chunk;
    },
    exit: (code) => assert.equal(code, 0, stdout),
  });
  assert.equal(process.exitCode ?? 0, 0, stdout);
  return parseEvidence(JSON.parse(stdout));
};

const verifyClass = async (release, call) => {
  const path = join(root, String(release), "fixtures", "Probe.class");
  const original = await readFile(path);
  const bytes = new BinaryReader(original, false, "JVM class");
  const sha256 = digest(original);
  assert.equal(bytes.u16(6), release + 44);
  await call("open_binary", { path });
  const compare = async (selection, ...flags) => {
    const cli = await inspectCli(path, selection.table, flags);
    const mcp = parseEvidence(await call("inspect_jvm_members", selection));
    assert.equal(cli.subject.identity.format, "jvm-class");
    assert.equal(cli.subject.identity.sha256, sha256);
    assert.deepEqual(mcp.subject.identity, cli.subject.identity);
    assert.deepEqual(mcp.normalized_result, cli.normalized_result);
    const page = cli.normalized_result;
    assert.equal(page.table, selection.table);
    assert.equal(page.internal_name, "fixtures/Probe");
    assert.equal(page.coverage.total, 1);
    assert.equal(page.coverage.exhausted, true);
    assert.deepEqual(page.limitations, []);
    assert.equal(page.items.length, 1);
    return page;
  };

  const relay = await compare(
    { table: "methods", name: "relay", descriptor, include_bytecode: true },
    "--name",
    "relay",
    "--descriptor",
    descriptor,
    "--include-bytecode",
  );
  const [method] = relay.items;
  assert.equal(method.name, "relay");
  assert.equal(method.descriptor, descriptor);
  const body = method.bytecode;
  assert.equal(body.status, "present");
  const code = original.subarray(
    body.byte_offset,
    body.byte_offset + body.byte_length,
  );
  assert.equal(code.toString("hex"), "2bb0");
  assert.equal(body.bytes_hex, code.toString("hex"));
  assert.equal(body.sha256, digest(code));

  const owner = "java/io/PrintStream";
  const references = await compare(
    { table: "references", owner },
    "--owner",
    owner,
  );
  assert.equal(references.filter_coverage.unresolved, 0);
  const [reference] = references.items;
  assert.equal(reference.kind, "method");
  assert.equal(reference.owner, owner);
  assert.equal(reference.name, "println");
  assert.equal(reference.descriptor, "(Ljava/lang/String;)V");
  assert.equal(reference.byte_length, 5);
  assert.equal(bytes.u8(reference.byte_offset), 10);
  assert.equal(bytes.u16(reference.byte_offset + 1), reference.class_index);
  assert.equal(
    bytes.u16(reference.byte_offset + 3),
    reference.name_and_type_index,
  );
  await call("close_binary", {});
  assert.ok((await readFile(path)).equals(original));
  console.log(
    JSON.stringify({
      release,
      host: process.platform,
      arch: process.arch,
      class_sha256: sha256,
      code_sha256: body.sha256,
      reference: `${reference.owner}.${reference.name}${reference.descriptor}`,
      constant_pool_index: reference.constant_pool_index,
      cli: "in-process",
      mcp: "stdio",
      cli_mcp_match: true,
    }),
  );
};

await withVerifierCleanup(
  () =>
    withLoggedVerifierMcpClient(
      { entrypoint, cwd: root, env: process.env, name: "rea-termux-jvm" },
      async (client) => {
        const call = async (name, args) =>
          requireMcpOutput(
            await client.callTool({ name, arguments: args }),
            name,
          );
        for (const release of [8, 21]) await verifyClass(release, call);
      },
    ),
  [closeCliResources],
);
