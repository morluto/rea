import { createHash } from "node:crypto";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { writeTarChecksum } from "../../tests/fixtures/tar.js";
import {
  compressXz,
  replaceXzBindingForTests,
} from "../compression/xzDecoder.js";
import { abortXzDecodeOnPull } from "../deb/xzDecoder.fixture.js";
import * as expansionBudget from "../domain/artifactExpansionBudget.js";
import { inspectWebosPackageInputSchema } from "../domain/tvPackage/tvPackage.js";
import { parseWebosPackage } from "./WebosPackageParser.js";

type Entry = {
  name: string;
  body?: string | Buffer;
  type?: string;
  link?: string;
};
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
      header.write(type, 156);
      header.write(link, 157, 100);
      header.write("ustar\0", 257);
      writeTarChecksum(header);
      return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)];
    }),
    Buffer.alloc(1024),
  ]);
const ar = (entries: [string, Buffer][]) =>
  Buffer.concat([
    Buffer.from("!<arch>\n"),
    ...entries.flatMap(([name, data]) => {
      const headerName =
        name.startsWith("#1/") || name.startsWith("/") ? name : `${name}/`;
      return [
        Buffer.from(
          `${headerName.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(data.length).padEnd(10)}\x60\n`,
        ),
        data,
        ...(data.length % 2 ? [Buffer.from("\n")] : []),
      ];
    }),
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
  it("reads an XZ-compressed data archive", async () => {
    const result = await parseWebosPackage(
      ar([
        [
          "data.tar.xz",
          compressXz(tar([{ name: "appinfo.json", body: '{"id":"example"}' }])),
        ],
      ]),
      input,
    );
    expect(result.appinfo?.id).toBe("example");
  });
  it("reports the webOS operation when XZ decoding is cancelled", async () => {
    const controller = new AbortController();
    const reason = new Error("stop XZ decoding");
    const bytes = ar([["data.tar.xz", compressXz(tar([]))]]);
    abortXzDecodeOnPull(controller, reason);
    try {
      await expect(
        parseWebosPackage(bytes, input, controller.signal),
      ).rejects.toMatchObject({
        _tag: "AnalysisCancelledError",
        operation: "inspect_webos_package",
        cause: reason,
      });
    } finally {
      replaceXzBindingForTests(undefined);
    }
  });
  it("retains fields after a blank control continuation", async () => {
    const body =
      "Package: example\nDescription: summary\n \n continued\nVersion: 1.2\n";
    const result = await parseWebosPackage(
      ar([["control.tar", tar([{ name: "control", body }])]]),
      input,
    );
    expect(result.control?.description).toBe("summary\n\ncontinued");
    expect(result.control?.version).toBe("1.2");
  });

  it.each(["control", "data"])(
    "refuses duplicate %s archives even beyond the listing limit",
    async (role) => {
      const control = tar([{ name: "control", body: "Package: example" }]);
      const data = tar([{ name: "appinfo.json", body: '{"id":"example"}' }]);
      const result = await parseWebosPackage(
        ar([
          ["control.tar", control],
          ["data.tar", data],
          [`${role}.tar`, role === "control" ? control : data],
          [`${role}.tar`, role === "control" ? control : data],
        ]),
        { ...input, max_entries: 2 },
      );
      expect(role === "control" ? result.control : result.appinfo).toBeNull();
      expect(
        role === "control" ? result.appinfo : result.control,
      ).not.toBeNull();
      expect(result.coverage.unreadable_entries).toBe(1);
      expect(result.coverage.status).toBe("partial");
      expect(result.coverage.limitations.join(" ")).toMatch(
        new RegExp(`duplicate.*${role}.*archive`, "i"),
      );
      if (role === "data") expect(result.contents).toEqual([]);
    },
  );
  it("hashes only regular interesting tar entries", async () => {
    const result = await parseWebosPackage(
      ar([
        [
          "data.tar",
          tar([
            { name: "regular.js", body: "x" },
            { name: "legacy.js", type: "\0", body: "x" },
            { name: "symbolic.js", type: "2", link: "regular.js" },
            { name: "hard.js", type: "1", link: "regular.js" },
            { name: "device.js", type: "3" },
          ]),
        ],
      ]),
      input,
    );
    expect(
      result.interesting_members.map(({ path, bytes, sha256 }) => ({
        path,
        bytes,
        sha256,
      })),
    ).toEqual([
      ...["regular.js", "legacy.js"].map((path) => ({
        path,
        bytes: 1,
        sha256:
          "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
      })),
      ...["symbolic.js", "hard.js", "device.js"].map((path) => ({
        path,
        bytes: null,
        sha256: null,
      })),
    ]);
  });
  it("applies local and global PAX text and suppresses inheritance for one entry", async () => {
    const long = `apps/${"a".repeat(120)}/index.html`;
    const result = await parseWebosPackage(
      ar([
        [
          "data.tar",
          tar([
            { name: "global", type: "g", body: pax("linkpath", long) },
            { name: "local", type: "x", body: pax("path", long) },
            { name: "short", type: "2", link: "old" },
            { name: "local", type: "x", body: pax("linkpath", "") },
            { name: "reset", type: "2", link: "fixed" },
            { name: "second", type: "2", link: "old" },
          ]),
        ],
      ]),
      input,
    );
    expect(result.contents.map((x) => [x.path, x.link_target])).toEqual([
      [long, long],
      ["reset", "fixed"],
      ["second", long],
    ]);
  });
  it("uses PAX size to read data and locate the following entry", async () => {
    const data = "a".repeat(600);
    const archive = tar([
      { name: "pax", type: "x", body: pax("size", String(data.length)) },
      { name: "first", body: data },
      { name: "appinfo.json", body: '{"id":"example"}' },
    ]);
    // The header's size differs from the PAX override; update its checksum.
    const header = archive.subarray(1024, 1536);
    header.write("00000000000\0", 124);
    writeTarChecksum(header);
    const result = await parseWebosPackage(ar([["data.tar", archive]]), input);
    expect(result.contents.map((entry) => entry.path)).toEqual([
      "first",
      "appinfo.json",
    ]);
    expect(result.appinfo?.id).toBe("example");
  });
  it("charges global PAX text from both archives to the shared expansion budget", async () => {
    const link = "a".repeat(600);
    const archive = tar([
      { name: "global", type: "g", body: pax("linkpath", link) },
      { name: "first", type: "2" },
      { name: "second", type: "2" },
    ]);
    const bytes = ar([
      ["control.tar", archive],
      ["data.tar", archive],
    ]);
    const exact = 2 * archive.byteLength + 4 * link.length;
    const budget = vi.spyOn(expansionBudget, "artifactExpansionBudgetBytes");
    try {
      budget.mockReturnValue(exact - 1);
      await expect(parseWebosPackage(bytes, input)).rejects.toMatchObject({
        failure: {
          kind: "limit",
          limit: { name: "max_expansion_bytes", maximum: exact - 1 },
        },
        message: expect.stringContaining("global PAX text"),
      });
      budget.mockReturnValue(exact);
      const result = await parseWebosPackage(bytes, input);
      expect(result.contents.map((entry) => entry.link_target)).toEqual([
        link,
        link,
      ]);
    } finally {
      budget.mockRestore();
    }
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
          { ...input, max_entries: 2 },
        );
        expect(name === "control" ? result.control : result.appinfo).toBeNull();
        expect(result.coverage.status).toBe("partial");
        expect(result.coverage.limitations.join(" ")).toMatch(
          /duplicate|regular/i,
        );
      }
    },
  );
  it.each(["control", "appinfo.json"])(
    "does not select %s beyond max_entries",
    async (name) => {
      const archiveName = name === "control" ? "control.tar" : "data.tar";
      const result = await parseWebosPackage(
        ar([[archiveName, tar([{ name: "first" }, { name, body: "{}" }])]]),
        { ...input, max_entries: 1 },
      );
      expect(name === "control" ? result.control : result.appinfo).toBeNull();
      expect(result.coverage.truncated).toBe(true);
      expect(result.coverage.examined_manifest_bytes).toBe(0);
      expect(result.coverage.limitations).toContain(
        `${name} appears beyond the max_entries limit and was not parsed.`,
      );
      expect(result.coverage.limitations.join(" ")).not.toContain(
        `No ${name} file was found`,
      );
      expect(result.coverage.limitations.join(" ")).not.toContain(
        `No ${name} was found`,
      );
    },
  );
  it.each(["control", "appinfo.json"])(
    "rejects duplicate %s beyond max_entries",
    async (name) => {
      const archiveName = name === "control" ? "control.tar" : "data.tar";
      const result = await parseWebosPackage(
        ar([
          [
            archiveName,
            tar([
              { name, body: "{}" },
              { name, body: "{}" },
            ]),
          ],
        ]),
        { ...input, max_entries: 1 },
      );
      expect(name === "control" ? result.control : result.appinfo).toBeNull();
      expect(result.coverage.truncated).toBe(true);
      expect(result.coverage.limitations.join(" ")).toMatch(/duplicate/i);
    },
  );
  it.each([
    ["oversized", Buffer.from("Package: too long"), 1, /manifest.*budget/i, 0],
    ["invalid UTF-8", Buffer.from([0xff]), 100, /control.*UTF-8/i, 1],
  ])(
    "reports %s control manifests",
    async (_label, body, max, message, examined) => {
      const result = await parseWebosPackage(
        ar([["control.tar", tar([{ name: "control", body }])]]),
        { ...input, max_manifest_bytes: max },
      );
      expect(result.control).toBeNull();
      expect(result.coverage.unreadable_entries).toBe(1);
      expect(result.coverage.examined_manifest_bytes).toBe(examined);
      expect(result.coverage.limitations.join(" ")).toMatch(message);
    },
  );
  it.each([
    ["gz", gzipSync],
    ["xz", compressXz],
    ["zst", zstdCompressSync],
  ] as const)(
    "reports %s output budget exhaustion",
    async (suffix, compress) => {
      const control = tar([]);
      const bytes = ar([
        ["control.tar", control],
        [`data.tar.${suffix}`, compress(tar([{ name: "file", body: "x" }]))],
      ]);
      const budget = vi.spyOn(expansionBudget, "artifactExpansionBudgetBytes");
      try {
        for (const remaining of [0, 32]) {
          const maximum = control.byteLength + remaining;
          budget.mockReturnValue(maximum);
          await expect(parseWebosPackage(bytes, input)).rejects.toMatchObject({
            failure: {
              kind: "limit",
              limit: { name: "max_expansion_bytes", maximum },
            },
          });
        }
      } finally {
        budget.mockRestore();
      }
    },
  );
  it("reports malformed zstd streams", async () => {
    await expect(
      parseWebosPackage(ar([["data.tar.zst", Buffer.from("invalid")]]), input),
    ).rejects.toMatchObject({ failure: { kind: "malformed" } });
  });
  it("rejects truncated archive entry data", async () => {
    const complete = tar([{ name: "file", body: "x".repeat(1024) }]);
    const truncated = complete.subarray(0, 1024);
    await expect(
      parseWebosPackage(ar([["data.tar", truncated]]), input),
    ).rejects.toThrow(/truncated tar entry data/i);
  });
  it("reports GNU sparse tar entries as unsupported", async () => {
    await expect(
      parseWebosPackage(
        ar([["data.tar", tar([{ name: "sparse", type: "S" }])]]),
        input,
      ),
    ).rejects.toMatchObject({
      failure: { kind: "unsupported" },
      message: expect.stringContaining("GNU sparse entry"),
    });
  });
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
  it("reads a padded BSD inline ar name at the byte limit", async () => {
    const name = Buffer.alloc(4096);
    name.write("data.tar");
    const data = tar([{ name: "appinfo.json", body: '{"id":"example"}' }]);
    const result = await parseWebosPackage(
      ar([["#1/4096", Buffer.concat([name, data])]]),
      input,
    );
    expect(result.appinfo?.id).toBe("example");
  });
  it.each([
    ["BSD inline", ar([["#1/4097", Buffer.alloc(4097, "a")]])],
    [
      "GNU",
      ar([
        ["//", Buffer.from(`${"a".repeat(4097)}/\n`)],
        ["/0", Buffer.alloc(0)],
      ]),
    ],
  ])("rejects an oversized %s ar name", async (_, bytes) => {
    await expect(parseWebosPackage(bytes, input)).rejects.toMatchObject({
      failure: {
        kind: "limit",
        limit: { name: "ar_member_name_bytes", maximum: 4096, required: 4097 },
      },
    });
  });
  it.each([
    ["truncated", "#1/8", Buffer.from("short"), /extends past the end/],
    ["interior NUL", "#1/3", Buffer.from("a\0b"), /BSD ar name/],
    ["invalid UTF-8", "#1/1", Buffer.of(0xff), /BSD ar name/],
  ])(
    "rejects a BSD inline ar name with %s",
    async (_, name, bytes, message) => {
      await expect(
        parseWebosPackage(ar([[name, bytes]]), input),
      ).rejects.toMatchObject({
        failure: { kind: "malformed" },
        message: expect.stringMatching(message),
      });
    },
  );
  it.each([
    ["interior NUL", Buffer.from("a\0b/\n")],
    ["invalid UTF-8", Buffer.of(0xff, 0x2f, 0x0a)],
  ])("rejects a GNU ar name with %s", async (_, names) => {
    await expect(
      parseWebosPackage(
        ar([
          ["//", names],
          ["/0", Buffer.alloc(0)],
        ]),
        input,
      ),
    ).rejects.toMatchObject({
      failure: { kind: "malformed" },
      message: expect.stringContaining("GNU ar name"),
    });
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
  it("counts omitted tar entries and leaves omitted main presence unknown", async () => {
    const result = await parseWebosPackage(
      ar([
        [
          "data.tar",
          tar([
            { name: "appinfo.json", body: '{"main":"index.html"}' },
            { name: "directory/", type: "5" },
            { name: "index.html", body: "ok" },
            { name: "../omitted.wasm", body: "omitted" },
          ]),
        ],
      ]),
      { ...input, max_entries: 1 },
    );
    expect(result.appinfo?.main_present).toBeNull();
    expect(result.contents.map(({ path }) => path)).toEqual(["appinfo.json"]);
    expect(result.interesting_members).toEqual([]);
    expect(result.coverage).toMatchObject({
      entries: 1,
      total_entries: 3,
      truncated: true,
    });
    expect(result.coverage.limitations.join(" ")).not.toContain("omitted.wasm");
  });
  it("honors cancellation", async () => {
    const controller = new AbortController();
    controller.abort("stop");
    await expect(
      parseWebosPackage(ar([["data.tar", tar([])]]), input, controller.signal),
    ).rejects.toMatchObject({ _tag: "AnalysisCancelledError" });
  });
});

describe("webOS completed stages and exact compressed frames", () => {
  const controlTar = () =>
    tar([{ name: "control", body: "Package: example.app\nVersion: 1.2\n" }]);
  const dataTar = () =>
    tar([
      {
        name: "appinfo.json",
        body: '{"id":"example.app","main":"index.html"}',
      },
      { name: "index.html", body: "html" },
    ]);

  it("reads concatenated and skippable Zstandard frames as one tar", async () => {
    const data = dataTar();
    const split = Math.floor(data.length / 2);
    const skip = Buffer.alloc(12);
    skip.writeUInt32LE(0x184d2a50, 0);
    skip.writeUInt32LE(4, 4);
    const packed = Buffer.concat([
      zstdCompressSync(data.subarray(0, split)),
      skip,
      zstdCompressSync(data.subarray(split)),
    ]);
    const value = await parseWebosPackage(
      ar([
        ["control.tar", controlTar()],
        ["data.tar.zst", packed],
      ]),
      input,
    );
    expect(value.appinfo).toMatchObject({
      id: "example.app",
      main_present: true,
    });
    expect(value.coverage.status).toBe("complete");
  });

  it("distinguishes a truncated second Zstandard frame from trailing junk", async () => {
    const data = dataTar();
    const one = zstdCompressSync(data.subarray(0, 512));
    const two = zstdCompressSync(data.subarray(512));
    await expect(
      parseWebosPackage(
        ar([
          [
            "data.tar.zst",
            Buffer.concat([one, two.subarray(0, two.length - 2)]),
          ],
        ]),
        input,
      ),
    ).rejects.toMatchObject({ failure: { kind: "truncated" } });
    await expect(
      parseWebosPackage(
        ar([
          [
            "data.tar.zst",
            Buffer.concat([zstdCompressSync(data), Buffer.from("junk")]),
          ],
        ]),
        input,
      ),
    ).rejects.toMatchObject({
      failure: { kind: "malformed", field: "trailing_bytes" },
    });
  });

  it("retains control metadata before cancellation in XZ data decoding", async () => {
    const controller = new AbortController();
    const reason = new Error("stop data decode");
    const bytes = ar([
      ["control.tar", controlTar()],
      ["data.tar.xz", compressXz(dataTar())],
    ]);
    const observed: {
      partial?: import("./WebosPackageParser.js").ParsedWebosArchive;
    } = {};
    abortXzDecodeOnPull(controller, reason);
    try {
      await expect(
        parseWebosPackage(bytes, input, controller.signal, (stage) => {
          observed.partial = stage;
        }),
      ).rejects.toMatchObject({
        _tag: "AnalysisCancelledError",
        operation: "inspect_webos_package",
        cause: reason,
      });
      expect(observed.partial?.control).toMatchObject({
        package: "example.app",
        version: "1.2",
      });
      expect(observed.partial?.coverage.total_entries).toBeNull();
    } finally {
      replaceXzBindingForTests(undefined);
    }
  });

  it("marks regular member hashes skipped by the selected budget as partial", async () => {
    const value = await parseWebosPackage(
      ar([
        ["control.tar", controlTar()],
        [
          "data.tar",
          tar([
            {
              name: "appinfo.json",
              body: '{"id":"example.app","main":"index.html"}',
            },
            { name: "index.html", body: "html" },
            { name: "app.js", body: "x".repeat(64) },
          ]),
        ],
      ]),
      { ...input, max_member_bytes: 32 },
    );
    expect(value.coverage.status).toBe("partial");
    expect(
      value.interesting_members.find((item) => item.path === "app.js"),
    ).toMatchObject({ sha256: null });
    expect(value.coverage.limitations.join(" ")).toContain(
      "max_member_bytes=32",
    );
  });

  it("explains missing control and data archives", async () => {
    const value = await parseWebosPackage(ar([]), input);
    expect(value.coverage.status).toBe("partial");
    expect(value.coverage.limitations.join(" ")).toContain(
      "No unique control archive",
    );
    expect(value.coverage.limitations.join(" ")).toContain(
      "No unique data archive",
    );
  });
});

it.each(["control", "data"] as const)(
  "retains %s metadata but reports bytes after the tar end marker",
  async (role) => {
    const control = tar([
      { name: "control", body: "Package: example\nVersion: 1.2\n" },
    ]);
    const data = tar([
      { name: "appinfo.json", body: '{"id":"example","version":"1.2"}' },
    ]);
    const hidden = tar([{ name: "hidden.txt", body: "hidden" }]);
    const bytes = (suffix: Buffer) =>
      ar([
        [
          "control.tar",
          role === "control" ? Buffer.concat([control, suffix]) : control,
        ],
        ["data.tar", role === "data" ? Buffer.concat([data, suffix]) : data],
      ]);
    const padded = await parseWebosPackage(bytes(Buffer.alloc(1024)), input);
    expect(padded.coverage.status).toBe("complete");
    const result = await parseWebosPackage(bytes(hidden), input);
    expect(result.control?.package).toBe("example");
    expect(result.appinfo?.id).toBe("example");
    expect(result.contents.some((entry) => entry.path === "hidden.txt")).toBe(
      false,
    );
    expect(result.coverage.status).toBe("partial");
    expect(
      result.coverage.limitations.some((message) =>
        message.includes("tar end marker"),
      ),
    ).toBe(true);
  },
);

it.each(["missing", "duplicates", "unsupported"] as const)(
  "keeps an unexamined %s data inventory count unknown",
  async (mode) => {
    const control = tar([{ name: "control", body: "Package: example\n" }]);
    const data: [string, Buffer][] =
      mode === "missing"
        ? []
        : mode === "duplicates"
          ? [
              ["data.tar", tar([])],
              ["data.tar", tar([])],
            ]
          : [["data.tar.bz2", Buffer.from("unsupported")]];
    const value = await parseWebosPackage(
      ar([["control.tar", control], ...data]),
      input,
    );
    expect(value.coverage.total_entries).toBeNull();
    expect(value.coverage.status).toBe("partial");
    expect(value.control?.package).toBe("example");
  },
);

it("reports zero only for an examined empty data archive", async () => {
  const value = await parseWebosPackage(ar([["data.tar", tar([])]]), input);
  expect(value.coverage.total_entries).toBe(0);
});

it("reads contiguous-file manifests and hashes through the shared tar type", async () => {
  const script = "export const ok = 1;";
  const value = await parseWebosPackage(
    ar([
      [
        "control.tar",
        tar([
          {
            name: "control",
            type: "7",
            body: "Package: contiguous\nVersion: 1\n",
          },
        ]),
      ],
      [
        "data.tar",
        tar([
          {
            name: "appinfo.json",
            type: "7",
            body: '{"id":"contiguous","main":"app.js"}',
          },
          { name: "app.js", type: "7", body: script },
        ]),
      ],
    ]),
    input,
  );
  expect(value.control?.package).toBe("contiguous");
  expect(value.appinfo).toMatchObject({ id: "contiguous", main_present: true });
  expect(value.coverage.status).toBe("complete");
  expect(
    value.interesting_members.find((entry) => entry.path === "app.js"),
  ).toMatchObject({
    bytes: Buffer.byteLength(script),
    sha256: createHash("sha256").update(script).digest("hex"),
  });
});

it("bounds repeated PAX metadata independently while retaining completed control facts", async () => {
  const link = 'café/"\\' + "a".repeat(8192);
  const bytes = ar([
    [
      "control.tar",
      tar([{ name: "control", body: "Package: example\nVersion: 1\n" }]),
    ],
    [
      "data.tar",
      tar([
        { name: "appinfo.json", body: '{"id":"example"}' },
        { name: "global", type: "g", body: pax("linkpath", link) },
        ...Array.from({ length: 128 }, (_, i) => ({
          name: "link" + String(i),
          type: "2",
        })),
      ]),
    ],
  ]);
  const observed: {
    partial?: {
      control: { package: string | null } | null;
      coverage: { total_entries: number | null };
    };
  } = {};
  await expect(
    parseWebosPackage(bytes, input, undefined, (partial) => {
      observed.partial = partial;
    }),
  ).rejects.toMatchObject({
    failure: {
      kind: "limit",
      limit: { name: "max_metadata_bytes", maximum: 1048576 },
    },
  });
  expect(observed.partial?.control?.package).toBe("example");
  expect(observed.partial?.coverage.total_entries).toBeNull();
  const complete = await parseWebosPackage(bytes, {
    ...input,
    max_metadata_bytes: 2 * 1024 * 1024,
  });
  expect(
    complete.contents.filter((entry) => entry.link_target === link),
  ).toHaveLength(128);
  expect(complete.coverage.status).toBe("complete");
});

it("counts escaped UTF-8 metadata exactly and honors a local PAX reset", async () => {
  const link = '界"\\target';
  const paths = [
    ["control", null],
    ["first", link],
    ["local", "short"],
    ["last", link],
  ];
  const exact = paths.reduce(
    (sum, fields) => sum + Buffer.byteLength(JSON.stringify(fields)),
    0,
  );
  const bytes = ar([
    ["control.tar", tar([{ name: "control", body: "Package: example\n" }])],
    [
      "data.tar",
      tar([
        { name: "global", type: "g", body: pax("linkpath", link) },
        { name: "first", type: "2" },
        { name: "reset", type: "x", body: pax("linkpath", "") },
        { name: "local", type: "2", link: "short" },
        { name: "last", type: "2" },
      ]),
    ],
  ]);
  await expect(
    parseWebosPackage(bytes, { ...input, max_metadata_bytes: exact - 1 }),
  ).rejects.toMatchObject({
    failure: { limit: { name: "max_metadata_bytes", maximum: exact - 1 } },
  });
  const value = await parseWebosPackage(bytes, {
    ...input,
    max_metadata_bytes: exact,
  });
  expect(
    value.contents.map((entry) => [entry.path, entry.link_target]),
  ).toEqual(paths.slice(1));
});
