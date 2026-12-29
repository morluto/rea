import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { verifyBrowserEvidenceReport } from "../../scripts/lib/browser-evidence-report-e2e.mjs";
import { VerifierFixture } from "../../scripts/lib/verifier-fixture.mjs";
import * as owners from "../../scripts/lib/verify-commands.mjs";

it.each([false, true])(
  "releases the report workspace only after CLI cleanup confirms (retry: %s)",
  async (retry) => {
    const commands = await owners.createVerifierCommands();
    const fixture = await VerifierFixture.open();
    const bundle = join(fixture.path, "bundle.json");
    const report = join(fixture.path, "report.html");
    const primary = new Error("report command failed");
    const close = vi.fn(async () => {
      await access(bundle);
      await access(report);
    });
    if (retry) close.mockRejectedValueOnce(new Error("cleanup pending"));

    vi.spyOn(VerifierFixture, "open").mockResolvedValueOnce(fixture);
    vi.spyOn(owners, "createVerifierCommands").mockResolvedValueOnce(commands);
    vi.spyOn(commands, "exec").mockImplementation(async () => {
      await writeFile(report, "partial report");
      commands.adopt({ close }, report);
      throw primary;
    });

    try {
      const failure: unknown = await verifyBrowserEvidenceReport(
        "unused",
      ).catch((cause: unknown) => cause);
      expect(close).toHaveBeenCalledTimes(1);
      if (retry) {
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).cause).toBe(primary);
        const { cleanupLeases } = failure as {
          cleanupLeases: VerifierFixture[];
        };
        expect(cleanupLeases).toHaveLength(1);
        expect(cleanupLeases[0]).toBe(fixture);
        expect(commands.cleanupResources).toEqual([report]);
        await access(bundle);
        expect(await readFile(report, "utf8")).toBe("partial report");
        await cleanupLeases[0]!.release();
        expect(close).toHaveBeenCalledTimes(2);
      } else {
        expect(failure).toBe(primary);
      }
      expect(commands.cleanupResources).toEqual([]);
      await expect(access(fixture.path)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      vi.restoreAllMocks();
      await commands.close();
      await fixture.release();
    }
  },
);
