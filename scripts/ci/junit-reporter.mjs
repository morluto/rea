import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { JUnitReporter } from "vitest/node";

const BATCH_CHARACTERS = 64 * 1024;

const seconds = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits: 10,
});

function asciiAttribute(value) {
  if (typeof value !== "string" || /[^ -~]/u.test(value)) return;
  if (/[&<"']/u.test(value))
    value = value
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&apos;")
      .replaceAll("<", "&lt;");
  return value.replaceAll(">", "&gt;");
}

class MergeJUnitReporter extends JUnitReporter {
  constructor(log) {
    super({ stdout: true });
    this.log = log;
  }

  async writeTasks(tasks, filename, fileAbsPath) {
    const classname = asciiAttribute(filename);
    for (const task of tasks) {
      if (
        task.type !== "test" ||
        task.mode !== "run" ||
        task.result?.state !== "pass" ||
        task.annotations.length ||
        task.benchmarks.length ||
        task.logs?.length
      ) {
        await super.writeTasks([task], filename, fileAbsPath);
        continue;
      }
      const time = seconds.format((task.result.duration ?? 0) / 1_000);
      const name = asciiAttribute(task.name);
      if (classname !== undefined && name !== undefined) {
        this.log(
          `        <testcase classname="${classname}" name="${name}" time="${time}">\n        </testcase>`,
        );
        continue;
      }
      await this.writeElement(
        "testcase",
        { classname: filename, name: task.name, time },
        async () => {},
      );
    }
  }
}

export default class BatchedJUnitReporter {
  onInit(ctx) {
    this.ctx = ctx;
  }

  async onTestRunEnd(modules, errors) {
    const ctx = this.ctx;
    const output = ctx.config.outputFile?.junit;
    if (!output)
      throw new Error("Expected --outputFile.junit for the CI report");
    const path = resolve(ctx.config.root, output);
    mkdirSync(dirname(path), { recursive: true });
    const file = openSync(path, "w");
    try {
      let pending = "";
      const flush = () => {
        writeFileSync(file, pending);
        pending = "";
      };
      const log = (line) => {
        pending += line + "\n";
        if (pending.length >= BATCH_CHARACTERS) flush();
      };
      const reporter = new MergeJUnitReporter(log);
      await reporter.onInit({
        config: { ...ctx.config, outputFile: undefined },
        getProjectByName: (name) => ctx.getProjectByName(name),
        logger: {
          formatError: (...args) => ctx.logger.formatError(...args),
          log,
        },
      });
      await reporter.onTestRunEnd(modules, errors);
      if (pending) flush();
    } finally {
      closeSync(file);
    }
    ctx.logger.log(`JUNIT report written to ${path}`);
  }
}
