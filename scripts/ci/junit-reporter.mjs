import { closeSync, openSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { JUnitReporter } from "vitest/node";

const BATCH_CHARACTERS = 256 * 1024;

const maximumFractionDigits = 10;
const quarterUnit = 10 ** -maximumFractionDigits / 4;
const seconds = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits,
});

function formatSeconds(value) {
  if (value >= 1e-6 && value < 1) {
    const roundedSeconds = Math.round(value * 1e9) / 1e9;
    if (Math.abs(value - roundedSeconds) < quarterUnit)
      return String(roundedSeconds);
  }
  return seconds.format(value);
}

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
      const name = asciiAttribute(task.name);
      const printable = classname !== undefined && name !== undefined;
      const skipped =
        printable &&
        task.mode === "skip" &&
        (!task.result || task.result.state === "skip");
      const passed = task.mode === "run" && task.result?.state === "pass";
      if (
        task.type !== "test" ||
        (!passed && !skipped) ||
        task.annotations.length ||
        task.benchmarks.length ||
        task.logs?.length
      ) {
        await super.writeTasks([task], filename, fileAbsPath);
        continue;
      }
      const time = formatSeconds((task.result?.duration ?? 0) / 1_000);
      if (printable) {
        const body = skipped ? "            <skipped/>\n" : "";
        this.log(
          `        <testcase classname="${classname}" name="${name}" time="${time}">\n${body}        </testcase>`,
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
