import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { swfMovie } from "../fixtures/swfMovie.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  processTest,
  type TestProcesses,
} from "../support/process/processFixture.js";

const fixture = async (processes: TestProcesses) => {
  const run = (...args: string[]) =>
    processes.run(process.execPath, ["scripts/preview-swf.mjs", ...args]);
  const expectRefusal = async (reason: string, ...args: string[]) => {
    const result = await run(...args);
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.stderr).toContain(reason);
  };
  const root = await createTestTempDirectory("rea-swf-preview-");
  const movie = join(root, "sample.swf");
  const output = join(root, "result");
  const args = [
    "--trusted-movie",
    movie,
    "--ruffle",
    root,
    "--chromium",
    join(root, "absent"),
    "--output",
    output,
  ];
  return { root, movie, output, args, run, expectRefusal };
};

processTest(
  "requires explicit movie trust and exactly one local selection",
  async ({ processes }) => {
    const { args, movie, run, expectRefusal } = await fixture(processes);
    const help = await run("--help");
    expect(help.exitCode, help.stderr).toBe(0);
    expect(help.stdout).toContain("--trusted-movie");
    await expectRefusal("--trusted-movie", ...args.slice(2));
    await expectRefusal("--trusted-movie", ...args, "--trusted-movie", movie);
  },
);

processTest(
  "refuses an existing destination before loading the player",
  async ({ processes }) => {
    const { args, output, expectRefusal } = await fixture(processes);
    await mkdir(output);
    const frame = join(output, "frame.png");
    await writeFile(frame, "keep");
    await expectRefusal("new directory", ...args);
    expect(await readdir(output)).toEqual(["frame.png"]);
    expect(await readFile(frame, "utf8")).toBe("keep");
  },
);

processTest(
  "rejects an oversized source before decoding it",
  async ({ processes }) => {
    const { args, movie, root, expectRefusal } = await fixture(processes);
    await writeFile(movie, Buffer.alloc(8 * 1024 * 1024 + 1));
    await expectRefusal("size limit", ...args);
    expect(await readdir(root)).toEqual(["sample.swf"]);
  },
);

processTest(
  "rejects appended content before launching a browser",
  async ({ processes }) => {
    const { args, movie, root, expectRefusal } = await fixture(processes);
    await writeFile(movie, Buffer.concat([swfMovie([], "CWS"), Buffer.of(0)]));
    await expectRefusal("trailing data", ...args);
    expect(await readdir(root)).toEqual(["sample.swf"]);
  },
);

processTest.for(["FWS", "CWS", "ZWS"] as const)(
  "checks the supplied Ruffle files before playing %s",
  async (signature, { processes }) => {
    const { args, movie, root, expectRefusal } = await fixture(processes);
    await writeFile(movie, swfMovie([], signature));
    await writeFile(join(root, "ruffle.js"), "modified");
    await expectRefusal("unmodified Ruffle", ...args);
    expect((await readdir(root)).sort()).toEqual(["ruffle.js", "sample.swf"]);
  },
);
