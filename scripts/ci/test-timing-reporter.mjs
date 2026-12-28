import { appendFile, writeFile } from "node:fs/promises";
import { relative, sep } from "node:path";

/** @implements {import("vitest/node").Reporter} */
export default class TestTimingReporter {
  /**
   * @param {ReadonlyArray<import("vitest/node").TestModule>} modules
   * @param {ReadonlyArray<import("vitest/node").SerializedError>} errors
   * @param {import("vitest/node").TestRunEndReason} reason
   */
  async onTestRunEnd(modules, errors, reason) {
    const files = modules.map((module) => {
      const diagnostic = module.diagnostic();
      const phases = {
        execution: diagnostic.duration,
        preparation: diagnostic.prepareDuration,
        environment: diagnostic.environmentSetupDuration,
        imports: diagnostic.collectDuration,
        setup: diagnostic.setupDuration,
      };
      return {
        name: module.moduleId,
        state: module.state(),
        durationMs: Object.values(phases).reduce(
          (total, value) => total + value,
          0,
        ),
        phases,
      };
    });
    const success = reason === "passed" && errors.length === 0;
    const root = process.cwd();
    await writeFile(
      "test-timings.json",
      JSON.stringify({
        version: 1,
        root,
        success,
        reason,
        unhandledErrors: errors.length,
        files,
      }),
    );
    const selection = process.env.CI_CURATED_WINDOWS_SELECTION;
    const output = process.env.GITHUB_OUTPUT;
    if (!selection || !output || !success) return;
    const { parseTestSelection } = await import("./test-selection.mjs");
    const plan = parseTestSelection(selection);
    if (plan.mode !== "selected" || plan.shards !== 1) return;
    const paths = files.map(({ name }) =>
      relative(root, name).split(sep).join("/"),
    );
    if (
      files.every(({ state }) => state === "passed") &&
      new Set(paths.map((path) => path.toLowerCase())).size === files.length &&
      plan.files.every((file) => paths.includes(file))
    )
      await appendFile(output, "selection_passed=true\n");
  }
}
