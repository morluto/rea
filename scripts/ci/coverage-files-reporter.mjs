import { dirname } from "node:path";
import { create } from "@vitest/istanbul-lib-report";

const BATCH_CHARACTERS = 256 * 1024;

function bufferedWriter(writer, open) {
  const buffered = Object.create(writer);
  const directories = new Map();
  buffered.writerForDir = (dir) => {
    if (!directories.has(dir))
      directories.set(dir, bufferedWriter(writer.writerForDir(dir), open));
    return directories.get(dir);
  };
  buffered.writeFile = (name) => {
    const output = writer.writeFile(name);
    if (name === null || name === "-") return output;
    open.add(output);
    let pending = "";
    const flush = () => {
      if (pending) output.write(pending);
      pending = "";
    };
    return {
      println: output.println,
      colorize: (...args) => output.colorize(...args),
      write(chunk) {
        pending += chunk;
        if (pending.length >= BATCH_CHARACTERS) flush();
      },
      close() {
        flush();
        open.delete(output);
        output.close();
      },
    };
  };
  return buffered;
}

function directoryLinks(mapper) {
  const cached = Object.create(mapper);
  const links = new Map();
  let pageNode;
  let pagePath;
  let directory;
  cached.getPath = (source) => {
    if (source === pageNode || source === pagePath) return pagePath;
    pagePath = mapper.getPath(source);
    pageNode = source;
    const dir = dirname(pagePath);
    if (dir !== directory) {
      links.clear();
      directory = dir;
    }
    return pagePath;
  };
  cached.relativePath = (source, target) => {
    const from = cached.getPath(source);
    if (!links.has(target))
      links.set(target, mapper.relativePath(from, target));
    return links.get(target);
  };
  return cached;
}

export default class CoverageFilesReporter {
  constructor(options) {
    this.options = options;
  }

  execute(context) {
    const open = new Set();
    const writer = bufferedWriter(context.writer, open);
    const buffered = Object.create(context, { writer: { value: writer } });
    const errors = [];
    try {
      create("json-summary", this.options).execute(buffered);
      const lcov = create("lcov", this.options);
      lcov.html.linkMapper = directoryLinks(lcov.html.linkMapper);
      lcov.execute(buffered);
    } catch (error) {
      errors.push(error);
    }
    for (const output of open) {
      try {
        output.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length)
      throw new AggregateError(errors, "Coverage report failed");
  }
}
