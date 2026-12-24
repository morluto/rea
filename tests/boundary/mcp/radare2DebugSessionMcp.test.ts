import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { expect, it } from "vitest";

import {
  createProviderEnvironmentMcpHarness,
  nodeExecutableShebang,
} from "../../support/reverseDebuggerMcpTestHelpers.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fakeProvider = `${nodeExecutableShebang}
if (process.argv.includes("-version")) {
  process.stdout.write("radare2 6.2.6 +0 abi:174 @ linux\\n");
  process.exit(0);
}
process.stdout.write("\\0");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    let command = "";
    try { command = JSON.parse(line).cmd ?? ""; } catch { continue; }
    process.stdout.write(JSON.stringify({ res: command + ":ok", error: false, value: 0, code: 0 }) + "\\0");
  }
});
`;

it.skipIf(process.platform === "win32")(
  "exposes the radare2 debug session tools over MCP",
  async () => {
    const directory = await createTestTempDirectory("rea-r2-debug-mcp-");
    const provider = join(directory, "radare2");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    await writeFile(provider, fakeProvider);
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "radare2-debug-session",
      serverOptions: { environment: { REA_R2_COMMAND: provider } },
    });

    const started = await client.callTool({
      name: "start_radare2_debug_session",
      arguments: { path: artifact },
    });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    const sessionId = z
      .object({ session_id: z.string().uuid() })
      .parse(started.structuredContent).session_id;

    const status = await client.callTool({
      name: "radare2_debug_session_status",
      arguments: { session_id: sessionId },
    });
    expect(status.isError).not.toBe(true);
    expect(status.structuredContent).toMatchObject({ state: "ready" });

    const closed = await client.callTool({
      name: "close_radare2_debug_session",
      arguments: { session_id: sessionId },
    });
    expect(closed.isError).not.toBe(true);
    expect(closed.structuredContent).toEqual({ closed: true });

    const expired = await client.callTool({
      name: "radare2_debug_command",
      arguments: { session_id: sessionId, command: "ij" },
    });
    expect(expired.isError).toBe(true);
    expect(JSON.stringify(expired.content)).toContain(
      '\\"operation\\":\\\"radare2_debug_command\\"',
    );
    expect(JSON.stringify(expired.content)).not.toContain(
      '\\"operation\\":\\\"radare2_command\\"',
    );
    const reclosed = await client.callTool({
      name: "close_radare2_debug_session",
      arguments: { session_id: sessionId },
    });
    expect(reclosed.isError).toBe(true);
    expect(JSON.stringify(reclosed.content)).toContain(
      '\\"operation\\":\\"close_radare2_debug_session\\"',
    );
  },
);
