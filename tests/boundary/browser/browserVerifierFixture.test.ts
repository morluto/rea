import { mkdir, mkdtemp, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { it, expect } from "vitest";

import { openScenarioProfileFixture } from "../../../scripts/lib/browser-scenario-profiles.mjs";
import { verifierFailureReasons } from "../../../scripts/lib/verifier-cleanup.mjs";
import { withVerifierFixture } from "../../../scripts/lib/verifier-fixture.mjs";
import { fixturePathExists } from "../../fixtures/temporaryDirectory.js";
import { processTest } from "../../support/process/processFixture.js";

processTest(
  "closes an accepted HTTP socket that has not sent request headers",
  async ({ processes }) => {
    const result = await processes.run(process.execPath, [
      fileURLToPath(
        new URL("../../fixtures/browserVerifierSocket.mjs", import.meta.url),
      ),
    ]);
    expect(result.signal, result.stderr).toBeNull();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("accepted headerless socket closed\n");
  },
);

it("checks only its own scenario profiles and retries after release", async () => {
  const { fixture, temporary } = await openScenarioProfileFixture();
  await withVerifierFixture(fixture, async () => {
    expect(temporary).toEqual({
      TMPDIR: fixture.path,
      TMP: fixture.path,
      TEMP: fixture.path,
    });
    const profile = await mkdtemp(join(fixture.path, "rea-browser-scenario-"));
    try {
      const other = await openScenarioProfileFixture();
      await other.fixture.release();
      expect(await fixturePathExists(other.fixture.path)).toBe(false);
      const failure: unknown = await fixture
        .release()
        .catch((cause: unknown) => cause);
      expect(verifierFailureReasons(failure)).toContain(
        "A scenario profile survived cleanup",
      );
      expect(fixture.released).toBe(false);
      expect(await fixturePathExists(profile)).toBe(true);
    } finally {
      await rmdir(profile);
    }
  });
  expect(await fixturePathExists(fixture.path)).toBe(false);
});

it.each([1, 2])(
  "retains a profile created on cleanup attempt %i until it is released",
  async (attempt) => {
    const { fixture } = await openScenarioProfileFixture();
    const profile = join(fixture.path, "rea-browser-scenario-late");
    let calls = 0;
    fixture.releaseAfter(async () => {
      calls += 1;
      if (calls < attempt) throw new Error("close not confirmed");
      await mkdir(profile);
    });
    try {
      if (attempt === 2)
        await expect(fixture.release()).rejects.toMatchObject({
          cleanupLeases: [fixture],
        });
      const failure: unknown = await fixture
        .release()
        .catch((cause: unknown) => cause);
      expect(verifierFailureReasons(failure)).toContain(
        "A scenario profile survived cleanup",
      );
      expect(fixture.released).toBe(false);
      expect(await fixturePathExists(profile)).toBe(true);
    } finally {
      if (await fixturePathExists(profile)) await rmdir(profile);
      await fixture.release();
    }
    expect(calls).toBe(attempt);
    expect(await fixturePathExists(fixture.path)).toBe(false);
  },
);
