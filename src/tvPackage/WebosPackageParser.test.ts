import { describe, expect, it } from "vitest";
import { inspectWebosPackageInputSchema } from "../domain/tvPackage/tvPackage.js";
import { parseWebosPackage } from "./WebosPackageParser.js";

type Entry = { name: string; body?: string; type?: string; link?: string };
const tar = (entries: Entry[]) =>
  Buffer.concat([
    ...entries.flatMap(({ name, body = "", type = "0", link = "" }) => {
      const data = Buffer.from(body);
      const header = Buffer.alloc(512);
      header.write(name, 0, 100);
      header.write("0000644\0", 100);
      header.write("0000000\0", 108);
      header.write("0000000\0", 116);
      header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
      header.write("00000000000\0", 136);
      header.fill(32, 148, 156);
      header.write(type, 156);
      header.write(link, 157, 100);
      header.write("ustar\0", 257);
      header.write(
        header
          .reduce((a, b) => a + b, 0)
          .toString(8)
          .padStart(6, "0") + "\0 ",
        148,
      );
      return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)];
    }),
    Buffer.alloc(1024),
  ]);
const ar = (entries: [string, Buffer][]) =>
  Buffer.concat([
    Buffer.from("!<arch>\n"),
    ...entries.flatMap(([name, data]) => [
      Buffer.from(
        `${(name + "/").padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(data.length).padEnd(10)}\x60\n`,
      ),
      data,
      ...(data.length % 2 ? [Buffer.from("\n")] : []),
    ]),
  ]);
const input = inspectWebosPackageInputSchema.parse({ path: "/app.ipk" });
const pax = (key: string, value: string) => {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(body) + String(length).length !== length)
    length = Buffer.byteLength(body) + String(length).length;
  return `${length}${body}`;
};

describe("webOS archive boundaries", () => {
  it("applies local and global PAX path and linkpath overrides", async () => {
    const long = `apps/${"a".repeat(120)}/index.html`;
    const result = await parseWebosPackage(
      ar([
        [
          "data.tar",
          tar([
            { name: "global", type: "g", body: pax("linkpath", long) },
            { name: "local", type: "x", body: pax("path", long) },
            { name: "short", type: "2", link: "old" },
            { name: "second", type: "2", link: "old" },
          ]),
        ],
      ]),
      input,
    );
    expect(result.contents.map((x) => [x.path, x.link_target])).toEqual([
      [long, long],
      ["second", long],
    ]);
  });
  it.each(["control", "appinfo.json"])(
    "rejects duplicate and non-regular %s manifests",
    async (name) => {
      const archiveName = name === "control" ? "control.tar" : "data.tar";
      for (const entries of [
        [
          { name, body: "{}" },
          { name: `./${name}`, body: "{}" },
        ],
        [{ name, type: "2", link: "target" }],
      ]) {
        const result = await parseWebosPackage(
          ar([[archiveName, tar(entries)]]),
          { ...input, max_entries: 1 },
        );
        expect(name === "control" ? result.control : result.appinfo).toBeNull();
        expect(result.coverage.status).toBe("partial");
        expect(result.coverage.limitations.join(" ")).toMatch(
          /duplicate|regular/i,
        );
      }
    },
  );
  it("rejects partial tar headers and missing end markers", async () => {
    const complete = tar([{ name: "a", body: "x" }]);
    for (const broken of [
      complete.subarray(0, 1024),
      complete.subarray(0, 1025),
      complete.subarray(0, 1536),
    ]) {
      await expect(
        parseWebosPackage(ar([["data.tar", broken]]), input),
      ).rejects.toThrow(/tar/i);
    }
  });
  it("rejects partial ar headers", async () => {
    await expect(
      parseWebosPackage(Buffer.concat([ar([]), Buffer.from("x")]), input),
    ).rejects.toThrow(/ar/i);
  });
  it("bounds ar members and reports truncation", async () => {
    const result = await parseWebosPackage(
      ar([
        ["a", Buffer.alloc(0)],
        ["b", Buffer.alloc(0)],
      ]),
      { ...input, max_entries: 1 },
    );
    expect(result.ar_members).toHaveLength(1);
    expect(result.coverage.truncated).toBe(true);
    expect(result.coverage.limitations.join(" ")).toMatch(/ar.*truncat/i);
  });
  it("reports unknown main presence when the listing is truncated", async () => {
    const result = await parseWebosPackage(
      ar([
        [
          "data.tar",
          tar([
            { name: "appinfo.json", body: '{"main":"index.html"}' },
            { name: "index.html", body: "ok" },
          ]),
        ],
      ]),
      { ...input, max_entries: 1 },
    );
    expect(result.appinfo?.main_present).toBeNull();
  });
  it("honors cancellation", async () => {
    const controller = new AbortController();
    controller.abort("stop");
    await expect(
      parseWebosPackage(ar([["data.tar", tar([])]]), input, controller.signal),
    ).rejects.toMatchObject({ _tag: "AnalysisCancelledError" });
  });
});
