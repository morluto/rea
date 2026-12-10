import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import {
  createVerifierMcpOwner,
  VerifierStdioTransport,
} from "./verifier-mcp-owner.mjs";
import { withVerifierCleanup } from "./verifier-cleanup.mjs";

// The portable verifier launches this helper through its command owner, so
// the SDK's server and descendants remain in the same owned process family.
const [mode, serialized] = process.argv.slice(2);
assert.ok(mode === "pipe" || mode === "analysis", "Expected an MCP probe mode");
const { input_path, ...invocation } = JSON.parse(serialized);
assert.equal(typeof invocation.command, "string");
assert.ok(
  Array.isArray(invocation.args) &&
    invocation.args.every((arg) => typeof arg === "string"),
);
const client = new Client({ name: "rea-portable-verifier", version: "1.0.0" });
const errors = [];
let closed = false;
let phase = "opening";
let beforeTransportClose;
client.onerror = (cause) => {
  if (errors.length < 4) errors.push(String(cause).slice(0, 2048));
};
client.onclose = () => {
  closed = true;
};
class ProbeTransport extends VerifierStdioTransport {
  close() {
    beforeTransportClose ??= {
      phase,
      pid: this.pid,
      closed,
      errors: [...errors],
    };
    return super.close();
  }
}
const transport = new ProbeTransport({
  ...invocation,
  env: process.env,
  stderr: "inherit",
});
const owner = createVerifierMcpOwner();
try {
  const payload = await withVerifierCleanup(async () => {
    const connection = await owner.open(client, transport);
    const tool =
      mode === "pipe" ? "pipe_probe" : "analyze_javascript_application";
    assert.ok(
      connection.definitions.has(tool),
      "Missing expected probe tool: " + tool,
    );
    if (mode === "analysis") assert.equal(typeof input_path, "string");
    phase = "calling";
    const result = await client.callTool({
      name: tool,
      arguments: mode === "pipe" ? {} : { input_path },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const value =
      result.structuredContent ??
      JSON.parse(result.content.find(({ type }) => type === "text").text);
    phase = "pinging";
    await client.ping();
    phase = "complete";
    return value;
  }, [() => owner.close()]);
  process.stdout.write(JSON.stringify(payload) + "\n");
} catch (cause) {
  console.error(
    JSON.stringify({
      portable_mcp: {
        command: invocation.command,
        mode: invocation.args.at(-1),
        beforeTransportClose,
        pid: transport.pid,
        closed,
        errors,
      },
    }),
  );
  throw cause;
}
