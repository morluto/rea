import { mkdtemp, rmdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";

import { it, expect } from "vitest";

import { startBrowserVerifierSite } from "../../../scripts/fixtures/browser-verifier-site.mjs";
import { openScenarioProfileFixture } from "../../../scripts/lib/browser-scenario-profiles.mjs";
import { verifierFailureReasons } from "../../../scripts/lib/verifier-cleanup.mjs";
import { withVerifierFixture } from "../../../scripts/lib/verifier-fixture.mjs";
import { fixturePathExists } from "../../fixtures/temporaryDirectory.js";

it("closes an accepted HTTP socket that has not sent request headers", async () => {
  const site = await startBrowserVerifierSite();
  const { port } = new URL(site.origin);
  const socket = createConnection(Number(port), "127.0.0.1");
  let close: Promise<void> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const closing = site.close();
    close = closing;
    const closedBeforeDeadline = await Promise.race([
      closing.then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), 1_000);
      }),
    ]);
    expect(closedBeforeDeadline).toBe(true);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    socket.destroy();
    await (close ?? site.close());
  }
});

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
