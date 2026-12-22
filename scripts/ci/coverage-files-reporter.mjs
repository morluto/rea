import { create } from "@vitest/istanbul-lib-report";

const BATCH_CHARACTERS = 64 * 1024;

export default class CoverageFilesReporter {
  constructor(options) {
    this.options = options;
  }

  execute(context) {
    this.writeReport(
      context,
      create("json-summary", this.options),
      "coverage-summary.json",
    );
    this.writeReport(context, create("lcov", this.options), "lcov.info");
  }

  writeReport(context, report, file) {
    const writer = Object.create(context.writer);
    let output;
    writer.writeFile = (name) => {
      if (name !== file) return context.writer.writeFile(name);
      output = context.writer.writeFile(name);
      const buffered = Object.create(output);
      let pending = "";
      const flush = () => {
        if (pending) output.write(pending);
        pending = "";
      };
      buffered.write = (chunk) => {
        pending += chunk;
        if (pending.length >= BATCH_CHARACTERS) flush();
      };
      buffered.close = flush;
      return buffered;
    };
    try {
      report.execute(Object.create(context, { writer: { value: writer } }));
    } finally {
      output?.close();
    }
  }
}
