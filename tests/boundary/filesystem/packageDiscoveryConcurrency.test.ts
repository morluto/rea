import { expect, it } from "vitest";

import { verifyPackageDiscovery } from "../../../scripts/verify-package-discovery.mjs";

const discoveryText =
  "setup update inspect-artifact extract-artifact import-reference-source " +
  "list-browser-targets inspect-web-page analyze-javascript-application " +
  "compare decompile function search inspect xrefs trace capabilities providers";

const doctor = JSON.stringify({
  checks: [
    { name: "node", ok: true },
    { name: "host", ok: true },
    { name: "hopper", ok: true },
  ],
  healthy: true,
});

it("starts the packaged help, topic and doctor probes together", async () => {
  let inFlight = 0;
  let peak = 0;
  const probe = async <T>(result: T): Promise<T> => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    inFlight--;
    return result;
  };
  const commands = {
    run: (_command: string, _arguments: readonly string[]) =>
      probe(discoveryText),
    runWithStatus: (_command: string, _arguments: readonly string[]) =>
      probe({ stdout: doctor, status: 0 }),
  };
  const result = await verifyPackageDiscovery({
    commands,
    cli: "rea",
    environment: {},
  });
  expect(peak).toBe(3);
  expect(result.supportedSetupHost).toBe(true);
});
