import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { swfMovie } from "../fixtures/swfMovie.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const run = (...args: string[]) =>
  promisify(execFile)(
    process.execPath,
    [resolve("scripts/preview-swf.mjs"), ...args],
    { timeout: 15000 },
  );

const fixture = async () => {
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
  return { root, movie, output, args };
};

it("requires explicit movie trust and exactly one local selection", async () => {
  const { args, movie } = await fixture();
  expect((await run("--help")).stdout).toContain("--trusted-movie");
  await expect(run(...args.slice(2))).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("--trusted-movie"),
  });
  await expect(run(...args, "--trusted-movie", movie)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("--trusted-movie"),
  });
});

it("refuses an existing destination before loading the player", async () => {
  const { args, output } = await fixture();
  await mkdir(output);
  const frame = join(output, "frame.png");
  await writeFile(frame, "keep");
  await expect(run(...args)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new directory"),
  });
  expect(await readdir(output)).toEqual(["frame.png"]);
  expect(await readFile(frame, "utf8")).toBe("keep");
});

it("rejects an oversized source before decoding it", async () => {
  const { args, movie, root } = await fixture();
  await writeFile(movie, Buffer.alloc(8 * 1024 * 1024 + 1));
  await expect(run(...args)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("size limit"),
  });
  expect(await readdir(root)).toEqual(["sample.swf"]);
});

it("rejects appended content before launching a browser", async () => {
  const { args, movie, root } = await fixture();
  await writeFile(movie, Buffer.concat([swfMovie([], "CWS"), Buffer.of(0)]));
  await expect(run(...args)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("trailing data"),
  });
  expect(await readdir(root)).toEqual(["sample.swf"]);
});

it.each(["FWS", "CWS", "ZWS"])(
  "checks the supplied Ruffle files before playing %s",
  async (signature) => {
    const { args, movie, root } = await fixture();
    await writeFile(movie, swfMovie([], signature));
    await writeFile(join(root, "ruffle.js"), "modified");
    await expect(run(...args)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("unmodified Ruffle"),
    });
    expect((await readdir(root)).sort()).toEqual(["ruffle.js", "sample.swf"]);
  },
);
