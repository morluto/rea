import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { Radare2SessionManager } from "../../../src/radare2/Radare2SessionManager.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fakeProvider = `#!${process.execPath}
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
  "starts, commands, and closes a Linux radare2 debug session",
  async () => {
    const directory = await createTestTempDirectory("rea-r2-debug-session-");
    const script = join(directory, "fake-radare2");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    await writeFile(script, fakeProvider);
    await chmod(script, 0o755);
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: script },
      { debug: true, platform: "linux" },
    );
    try {
      const started = await manager.start({ path: artifact });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const sessionId = started.value.session_id;
      const executed = await manager.execute(sessionId, "db info");
      expect(executed.ok).toBe(true);
      if (executed.ok) {
        expect(executed.value.result.output).toBe("db info:ok");
        expect(executed.value.result.command_error).toBe(false);
      }
      expect(manager.status(sessionId)).toMatchObject({ state: "ready" });
      expect(await manager.close(sessionId)).toEqual({
        ok: true,
        value: { closed: true },
      });
    } finally {
      await manager.closeAll();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "starts a debug session on macOS with the darwin platform",
  async () => {
    const directory = await createTestTempDirectory("rea-r2-debug-mac-");
    const script = join(directory, "fake-radare2");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    await writeFile(script, fakeProvider);
    await chmod(script, 0o755);
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: script },
      { debug: true, platform: "darwin" },
    );
    try {
      const started = await manager.start({ path: artifact });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const sessionId = started.value.session_id;
      expect(manager.status(sessionId)).toMatchObject({ state: "ready" });
      expect(await manager.close(sessionId)).toEqual({
        ok: true,
        value: { closed: true },
      });
    } finally {
      await manager.closeAll();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "refuses radare2 debug sessions on unverified platforms",
  async () => {
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "/bin/true" },
      { debug: true, platform: "freebsd" },
    );
    try {
      const started = await manager.start({ path: "/tmp/fixture" });
      expect(started.ok).toBe(false);
      if (started.ok) return;
      expect(started.error.message).toContain(
        "verified on Linux, macOS and Windows",
      );
    } finally {
      await manager.closeAll();
    }
  },
);
