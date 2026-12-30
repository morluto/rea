import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const execute = promisify(execFile);

it("requires actual cancellation and confirmed cleanup before the environment verifier passes", async () => {
  const { stdout } = await execute(process.execPath, [
    "--input-type=module",
    "-e",
    String.raw`
      const { verifyCancelledEnvironment } = await import(process.argv[1]);
      const { AnalysisCancelledError, AnalysisProtocolError } = await import(
        new URL("../../dist/domain/analysisErrorCore.js", process.argv[1])
      );
      const outcomes = [];
      for (const kind of ["cancelled", "protocol-error", "cleanup-failed", "completed", "cancelled-step", "incomplete-step"]) {
        let snapshots = 0;
        let aborted = false;
        const connection = {
          send: async () => ({ result: {
            type: "string",
            value: JSON.stringify({
              timeOrigin: ++snapshots,
              environment: { timezone: "Pacific/Honolulu", locale: "fr-FR", dpr: 2, width: 900, height: 600 },
            }),
          } }),
        };
        const error = kind === "protocol-error"
          ? new AnalysisProtocolError("controlled protocol failure")
          : new AnalysisCancelledError("capture_browser_scenario", kind === "cleanup-failed"
            ? { cleanup: { reason: "controlled cleanup failure", resources: ["browser_transport"] } }
            : undefined);
        const result = ["completed", "cancelled-step", "incomplete-step"].includes(kind)
          ? { ok: true, value: {
              steps: [{ status: kind === "completed" ? "completed" : "cancelled" }],
              browser: { cleanup: kind === "incomplete-step" ? "incomplete" : "disconnected-external" },
            } }
          : { ok: false, error };
        const provider = {
          captureScenario: (_scenario, { signal }) => new Promise((resolve) => {
            signal.addEventListener("abort", () => { aborted = true; resolve(result); }, { once: true });
          }),
        };
        let accepted = false;
        try {
          await verifyCancelledEnvironment(provider, connection, { actions: [{}] });
          accepted = true;
        } catch {}
        outcomes.push({ kind, accepted, aborted, snapshots });
      }
      console.log(JSON.stringify(outcomes));
    `,
    new URL(
      "../../../scripts/lib/browser-scenario-environment-e2e.mjs",
      import.meta.url,
    ).href,
  ]);
  expect(JSON.parse(stdout)).toEqual(
    [
      ["cancelled", true],
      ["protocol-error", false],
      ["cleanup-failed", false],
      ["completed", false],
      ["cancelled-step", true],
      ["incomplete-step", false],
    ].map(([kind, accepted]) => ({
      kind,
      accepted,
      aborted: true,
      snapshots: 2,
    })),
  );
});

it("keeps storage settings local when verifiers finish out of order", async () => {
  const root = await createTestTempDirectory("rea-storage-env-");
  const { stdout } = await execute(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`
      import assert from "node:assert/strict";
      const { verifyScenarioStorageFingerprints } = await import(process.argv[1]);
      const first = Promise.withResolvers();
      const second = Promise.withResolvers();
      const key = "REA_BROWSER_FINGERPRINT_VERIFIER_SECRET";
      const caller = process.env[key];
      const observed = [];
      const run = (entered, resume) => {
        const stopped = new Error("capture interrupted");
        return assert.rejects(
          verifyScenarioStorageFingerprints("browser", "http://localhost", async (scenario, env) => {
            const name = scenario.secrets[0].environment_variable;
            observed.push({
              unchanged: process.env[key] === caller,
              supplied: name === key && typeof env?.[name] === "string" && env[name] !== caller,
            });
            entered.resolve();
            await resume;
            throw stopped;
          }),
          (cause) => cause === stopped,
        );
      };
      const a = run(first, second.promise);
      await first.promise;
      const b = run(second, a);
      await Promise.all([a, b]);
      console.log(JSON.stringify({ observed, unchanged: process.env[key] === caller }));
    `,
      new URL(
        "../../../scripts/lib/browser-scenario-storage-fingerprints-e2e.mjs",
        import.meta.url,
      ).href,
    ],
    {
      env: {
        ...process.env,
        TMPDIR: root,
        TEMP: root,
        TMP: root,
        REA_BROWSER_FINGERPRINT_VERIFIER_SECRET: "caller",
      },
    },
  );
  expect(JSON.parse(stdout)).toEqual({
    observed: [
      { unchanged: true, supplied: true },
      { unchanged: true, supplied: true },
    ],
    unchanged: true,
  });
});
