import { create } from "@vitest/istanbul-lib-report";

const BATCH_CHARACTERS = 64 * 1024;

export default class BatchedLcovReporter {
  constructor(options) {
    this.report = create("lcov", options);
  }

  execute(context) {
    const writer = Object.create(context.writer);
    let output;
    writer.writeFile = (name) => {
      if (name !== "lcov.info") return context.writer.writeFile(name);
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
      this.report.execute(
        Object.create(context, { writer: { value: writer } }),
      );
    } finally {
      output?.close();
    }
  }
}
