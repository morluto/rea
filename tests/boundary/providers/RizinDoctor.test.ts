import { expect, it } from "vitest";

import { probeRizinSessionVersion } from "../../../src/rizin/RizinDoctor.js";

it("reports cancellation when the version probe signal aborts", async () => {
  const controller = new AbortController();
  controller.abort();

  const probed = await probeRizinSessionVersion(
    process.env,
    "/missing/rizin-for-cancellation",
    controller.signal,
  );

  expect(probed.ok).toBe(false);
  if (probed.ok) return;
  expect(probed.error._tag).toBe("AnalysisCancelledError");
});
