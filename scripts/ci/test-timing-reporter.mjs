import { writeFile } from "node:fs/promises";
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
    const selection = process.env.CI_CURATED_WINDOWS_SELECTION;
    let selectionPassed;
    if (success && selection) {
      const { parseTestSelection } = await import(
        new URL("./test-selection.mjs", import.meta.url).href
      );
      const plan = parseTestSelection(selection);
      const paths = files.map(({ name }) =>
        relative(root, name).split(sep).join("/"),
      );
      selectionPassed =
        plan.mode === "selected" &&
        plan.shards === 1 &&
        files.every(({ state }) => state === "passed") &&
        new Set(paths.map((path) => path.toLowerCase())).size ===
          files.length &&
        plan.files.every((file) => paths.includes(file));
    }
    await writeFile(
      "test-timings.json",
      JSON.stringify({
        version: 1,
        root,
        success,
        selectionPassed,
        reason,
        unhandledErrors: errors.length,
        files,
      }),
    );
  }
}
