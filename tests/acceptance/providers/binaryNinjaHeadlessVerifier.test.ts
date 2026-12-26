import { expect } from "vitest";
import { z } from "zod";

import { prefixedDigestSchema } from "../../../src/domain/digests.js";

import { createBinaryNinjaHeadlessFixture } from "../../fixtures/binaryNinjaHeadless.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";

workspaceCliTest.for([
  ["0x0000000000001004", true],
  ["0x1008", false],
] as const)(
  "checks the headless verifier against fixture call site %s",
  async ([site, correct], { processes, workspace }) => {
    const fixture = await createBinaryNinjaHeadlessFixture(
      workspace,
      processes,
    );
    const result = await processes.run(
      process.execPath,
      [
        "scripts/verify-real-binary-ninja-headless.mjs",
        "--target",
        fixture.target,
        "--procedure",
        "main",
        "--callee",
        "sub_2000",
        "--expected-string",
        "hello",
        "--expected-xref",
        site,
      ],
      { env: { ...process.env, ...fixture.environment } },
    );
    expect(await fixture.events(), result.stderr).toBe(
      "opened\nclosed\nopened\nclosed\n",
    );
    if (correct && process.platform !== "win32") {
      expect(result.exitCode, result.stderr).toBe(0);
      const report: unknown = JSON.parse(result.stdout);
      const id = prefixedDigestSchema("ev");
      const ids = z
        .object({
          evidence_id: id,
          mcp_evidence_id: id,
          session_limitations_id: id,
        })
        .parse(report);
      expect(new Set(Object.values(ids)).size).toBe(3);
      expect(report).toMatchObject({
        provider: "binary-ninja-headless",
        sha256: fixture.sha256,
        format: "elf",
        engine: {
          raw_sha256: fixture.sha256,
          raw_length: fixture.bytes.length,
        },
        procedure: "0x1000",
        call_site: "0x1004",
        cleanup: "verified",
      });
      return;
    }
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      correct
        ? "Verifier cleanup could not be verified"
        : "Missing known call site",
    );
  },
);
