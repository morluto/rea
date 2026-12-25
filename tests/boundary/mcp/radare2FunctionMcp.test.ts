import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  createProviderEnvironmentMcpHarness,
  nodeExecutableShebang,
} from "../../support/reverseDebuggerMcpTestHelpers.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fakeRadare2FunctionProvider = `${nodeExecutableShebang}
if (process.argv.includes("-version")) {
  process.stdout.write("radare2 6.2.6 +0 abi:174 @ darwin-arm_64\\n");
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
    try {
      command = JSON.parse(line).cmd ?? "";
    } catch {
      continue;
    }
    let res = "";
    if (command.startsWith("pdfj")) res = JSON.stringify([{ offset: 0, disasm: "ret" }]);
    else if (command.startsWith("agcj")) res = JSON.stringify([]);
    else if (command.startsWith("axtj")) res = JSON.stringify([]);
    else if (command.startsWith("pdc")) res = "int main(void) { return 0; }";
    process.stdout.write(JSON.stringify({ res, error: false, value: 0, code: 0 }) + "\\0");
  }
});
`;

it.skipIf(process.platform === "win32")(
  "gathers a function dossier through radare2 over MCP",
  async () => {
    const directory = await createTestTempDirectory("rea-radare2-function-");
    const provider = join(directory, "fake-radare2");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    await writeFile(provider, fakeRadare2FunctionProvider);
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "radare2-function",
      serverOptions: { environment: { REA_R2_COMMAND: provider } },
    });

    const response = await client.callTool({
      name: "analyze_function_with_radare2",
      arguments: { path: artifact, function: "main" },
    });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      provider: { id: "radare2", name: "Radare2" },
      parameters: { path: artifact, function: "main" },
      normalized_result: {
        function: "main",
        disassembly: [{ offset: 0, disasm: "ret" }],
        call_graph: [],
        xrefs: [],
        pseudo_code: "int main(void) { return 0; }",
      },
    });
  },
);
