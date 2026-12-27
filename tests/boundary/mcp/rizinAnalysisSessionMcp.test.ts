import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { evidenceSchema } from "../../../src/domain/evidence.js";
import { RizinAnalysisSessionManager } from "../../../src/rizin/RizinAnalysisSessionManager.js";
import { parseRizinVersion } from "../../../src/rizin/RizinDoctor.js";
import { rizinAnalysisMcpServer } from "../../fixtures/debuggerMcp.js";
import { createSmallRizinTarget } from "../../fixtures/rizinSmallTarget.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

const execFileAsync = promisify(execFile);

const probeRizin = async (): Promise<string | null> => {
  try {
    const command = process.env.REA_RIZIN_COMMAND ?? "rizin";
    const { stdout } = await execFileAsync(command, ["-v"], {
      timeout: 10_000,
    });
    const version = parseRizinVersion(stdout);
    if (version === null) return null;
    const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
    if (major < 0 || (major === 0 && (minor < 9 || (minor === 9 && patch < 1))))
      return null;
    return version;
  } catch {
    return null;
  }
};

const version = await probeRizin();
const required = process.env.REA_REQUIRE_RIZIN !== undefined;
if (required && version === null)
  throw new Error("REA_REQUIRE_RIZIN is set but no usable rizin was found");

describe.skipIf(version === null)(
  `rizin analysis session MCP (${version ?? "unavailable"})`,
  () => {
    it("starts, executes and closes an analysis session through MCP", async () => {
      const manager = new RizinAnalysisSessionManager({
        ...process.env,
        REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
      });
      const server = rizinAnalysisMcpServer("rizin-analysis-session", manager);
      const client = await linkFixtureClient(server, {
        name: "rizin-analysis-session",
        version: "1",
      });
      let sessionId: string | undefined;
      try {
        const started = await client.callTool({
          name: "start_rizin_session",
          arguments: { path: await createSmallRizinTarget() },
        });
        expect(started.isError ?? false).toBe(false);
        sessionId = z
          .object({ session_id: z.string() })
          .parse(started.structuredContent).session_id;

        const command = await client.callTool({
          name: "rizin_command",
          arguments: { session_id: sessionId, command: "ij" },
        });
        expect(command.isError ?? false).toBe(false);
        const commandEvidence = evidenceSchema.parse(command.structuredContent);
        expect(
          z.object({ output: z.string() }).parse(commandEvidence.raw_result)
            .output,
        ).toContain('"core"');

        const status = await client.callTool({
          name: "rizin_session_status",
          arguments: { session_id: sessionId },
        });
        expect(status.isError ?? false).toBe(false);
        expect(
          z.object({ state: z.string() }).parse(status.structuredContent).state,
        ).toBe("ready");
      } finally {
        try {
          if (sessionId !== undefined) {
            const closed = await client.callTool({
              name: "close_rizin_session",
              arguments: { session_id: sessionId },
            });
            expect(closed.isError ?? false).toBe(false);
            expect(closed.structuredContent).toEqual({ closed: true });
          }
        } finally {
          await Promise.allSettled([
            client.close(),
            server.close(),
            manager.closeAll(),
          ]);
        }
      }
    });
  },
);
