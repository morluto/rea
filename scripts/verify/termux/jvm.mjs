import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
        for (const release of [8, 21]) {
          const path = join(root, String(release), "fixtures", "Probe.class");
          const original = await readFile(path);
          assert.equal(original.readUInt16BE(6), release + 44);
          const argv = await completeEvidenceCliArguments([
            "inspect-jvm-members",
            path,
            "--table",
            "methods",
            "--name",
            "relay",
            "--descriptor",
            descriptor,
            "--include-bytecode",
          ]);
          let stdout = "";
          await inProcessCli.serve([...argv, "--json"], {
            stdout: (chunk) => {
              stdout += chunk;
            },
            exit: (code) => assert.equal(code, 0, stdout),
          });
          assert.equal(process.exitCode ?? 0, 0, stdout);
          const cli = parseEvidence(JSON.parse(stdout));
          await call("open_binary", { path });
          const mcp = parseEvidence(
            await call("inspect_jvm_members", {
              table: "methods",
              name: "relay",
              descriptor,
              include_bytecode: true,
            }),
          );
          assert.equal(cli.subject.identity.format, "jvm-class");
          assert.equal(cli.subject.identity.sha256, digest(original));
          assert.deepEqual(mcp.subject.identity, cli.subject.identity);
          assert.deepEqual(mcp.normalized_result, cli.normalized_result);
          const page = cli.normalized_result;
          assert.equal(page.internal_name, "fixtures/Probe");
          assert.equal(page.coverage.total, 1);
          assert.equal(page.coverage.exhausted, true);
          assert.deepEqual(page.limitations, []);
          assert.equal(page.items.length, 1);
          const [method] = page.items;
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
          await call("close_binary", {});
          assert.ok((await readFile(path)).equals(original));
          console.log(
            JSON.stringify({
              release,
              host: process.platform,
              arch: process.arch,
              class_sha256: digest(original),
              code_sha256: body.sha256,
              cli: "in-process",
              mcp: "stdio",
              cli_mcp_match: true,
            }),
          );
        }
      },
    ),
  [closeCliResources],
);
