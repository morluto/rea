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

it("isolates inputs and releases temporary directories when storage verifier runs overlap", async () => {
  const root = await createTestTempDirectory("rea-storage-env-");
  const { stdout } = await execute(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`
      import assert from "node:assert/strict";
      import { access } from "node:fs/promises";
      const { runScenarioCli } = await import(new URL("./browser-scenario-verifier.mjs", process.argv[1]));
      const roots = new Set();
      const closed = new Set();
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
            let root;
            const createCommands = () => ({
              async exec(command, args, { env: child }) {
                assert.equal(child[name], env[name]);
                assert.equal(child.TEMP, child.TMPDIR);
                assert.equal(child.TMP, child.TMPDIR);
                root = child.TMPDIR;
                await access(root);
                roots.add(root);
                entered.resolve();
                await resume;
                throw stopped;
              },
              async close() {
                await access(root);
                closed.add(root);
              },
            });
            return runScenarioCli(scenario, createCommands, env);
          }),
          (cause) => cause === stopped,
        );
      };
      const a = run(first, second.promise);
      await Promise.race([first.promise, a]);
      const b = run(second, a);
      await Promise.all([a, b]);
      assert.equal(roots.size, 2);
      assert.deepEqual(closed, roots);
      assert.ok(!roots.has(process.env.TMPDIR));
      for (const root of roots) await assert.rejects(access(root), { code: "ENOENT" });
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

it("counts only direct scenario profiles created by the verifier process", async () => {
  const root = await createTestTempDirectory("rea-profile-owner-");
  const { stdout } = await execute(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`
      import { mkdtemp } from "node:fs/promises";
      import { tmpdir } from "node:os";
      import { basename, join } from "node:path";
      const { localScenarioProfiles } = await import(process.argv[1]);
      const prefix = join(tmpdir(), "rea-browser-scenario-" + process.pid);
      const own = await mkdtemp(prefix + "-");
      await mkdtemp(prefix + "0-");
      const profiles = await localScenarioProfiles();
      console.log(JSON.stringify({ count: profiles.size, found: profiles.has(basename(own)) }));
    `,
      new URL(
        "../../../scripts/lib/browser-scenario-verifier.mjs",
        import.meta.url,
      ).href,
    ],
    { env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root } },
  );
  expect(JSON.parse(stdout)).toEqual({ count: 1, found: true });
});
