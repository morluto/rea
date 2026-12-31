import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

import { expect, it } from "vitest";

import {
  gzipTarFixture,
  paxRecords,
  tarFixture,
  tarMembers,
  writeTarChecksum,
  type TarFixtureMember,
} from "../../tests/fixtures/tar.js";
import { bufferByteSource } from "../domain/byteSource.js";
import {
  inspectNpmPackageInputSchema,
  npmPackageSchema,
  type InspectNpmPackageInput,
} from "../domain/npm/npmPackage.js";
import {
  NPM_PACKAGE_LIMITATIONS,
  NPM_PACKAGE_PREFIX_BYTES,
  parseNpmPackage,
} from "./NpmPackageParser.js";

const PATH = "/artifacts/demo-1.0.0.tgz";

const manifest = (
  fields: Record<string, unknown>,
  name = "package/package.json",
): TarFixtureMember => ({
  name,
  data: JSON.stringify({ name: "demo", version: "1.0.0", ...fields }),
});

const postinstall = (command: string) => ({
  scripts: { postinstall: command },
});

const inspectBytes = async (
  bytes: Buffer,
  limits: Partial<InspectNpmPackageInput> = {},
  signal?: AbortSignal,
) =>
  npmPackageSchema.parse(
    await parseNpmPackage(
      bufferByteSource(bytes, NPM_PACKAGE_PREFIX_BYTES),
      {
        path: PATH,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      },
      inspectNpmPackageInputSchema.parse({ path: PATH, ...limits }),
      signal,
    ),
  );

const inspect = (
  members: readonly TarFixtureMember[],
  limits?: Partial<InspectNpmPackageInput>,
) => inspectBytes(gzipTarFixture(members), limits);

const commands = (report: Awaited<ReturnType<typeof inspect>>) =>
  report.install_scripts.map(({ location, command }) => [location, command]);

it("reads the last package.json in the archive, as npm keeps it", async () => {
  const members = [
    manifest({ ...postinstall("node first.js"), version: "1.0.0" }),
    { name: "package/index.js", data: "first" },
    { name: "package/index.js", data: "second!" },
    manifest(
      { ...postinstall("node last.js"), version: "2.0.0" },
      "other/package.json",
    ),
  ];
  for (const bytes of [gzipTarFixture(members), tarFixture(members)]) {
    const report = await inspectBytes(bytes);
    expect(report.manifest).toMatchObject({
      source: { name: "other/package.json" },
      version: "2.0.0",
    });
    expect(commands(report)).toEqual([[".", "node last.js"]]);
    expect(report.contents).toMatchObject([
      { name: "package/package.json", path: "package.json" },
      { name: "package/index.js", path: "index.js", bytes: 5 },
      { name: "package/index.js", path: "index.js", bytes: 7 },
      { name: "other/package.json", path: "package.json" },
    ]);
    expect(report.coverage.status).toBe("complete");
    expect(report.limitations).toEqual(
      expect.arrayContaining([
        NPM_PACKAGE_LIMITATIONS.repeatedManifest(2),
        NPM_PACKAGE_LIMITATIONS.repeatedPaths(1),
      ]),
    );
  }
});

it("lists the scripts of bundled packages by their location", async () => {
  const report = await inspect([
    manifest(
      postinstall("node inner.js"),
      "package/node_modules/a/package.json",
    ),
    manifest({ name: "b" }, "package/node_modules/@s/b/package.json"),
    { name: "package/node_modules/@s/b/binding.gyp", data: "{}" },
    { name: "package/node_modules/c/package.json", data: "not json" },
    manifest(
      postinstall("node fixture.js"),
      "package/test/node_modules/d/package.json",
    ),
    manifest({ bundleDependencies: ["a"], ...postinstall("node own.js") }),
  ]);
  expect(commands(report)).toEqual([
    [".", "node own.js"],
    ["node_modules/a", "node inner.js"],
    ["node_modules/@s/b", "node-gyp rebuild"],
  ]);
  expect(report.manifest?.bundle_dependencies).toEqual(["a"]);
  expect(report.coverage).toMatchObject({
    status: "partial",
    bundled_packages: 3,
    bundled_packages_read: 2,
  });
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      NPM_PACKAGE_LIMITATIONS.bundledScripts(2),
      NPM_PACKAGE_LIMITATIONS.bundledUnreadable(1),
    ]),
  );
});

it("reads its own package.json first when bundled ones exceed the budget", async () => {
  const own = manifest(postinstall("node own.js"));
  const bundled = ["a", "b"].map((name) =>
    manifest(
      { ...postinstall(`node ${name}.js`), padding: "x".repeat(200) },
      `package/node_modules/${name}/package.json`,
    ),
  );
  const ownBytes = Buffer.byteLength(own.data!);
  const bundledBytes = Buffer.byteLength(bundled[0]!.data!);
  const report = await inspect([...bundled, own], {
    max_manifest_bytes: ownBytes + bundledBytes,
  });
  expect(commands(report)).toEqual([
    [".", "node own.js"],
    ["node_modules/a", "node a.js"],
  ]);
  expect(report.coverage).toEqual({
    status: "partial",
    entries: 3,
    examined_manifest_bytes: ownBytes + bundledBytes,
    bundled_packages: 2,
    bundled_packages_read: 1,
  });
  expect(report.limitations).toContain(
    NPM_PACKAGE_LIMITATIONS.bundledSkipped(1, ownBytes + bundledBytes),
  );
  await expect(
    inspect([...bundled, own], { max_manifest_bytes: ownBytes - 1 }),
  ).rejects.toMatchObject({
    failure: { limit: { name: "max_manifest_bytes", required: ownBytes } },
  });
});

it("keeps the file list and says what is unknown when package.json is unusable", async () => {
  const absent = await inspect([
    { name: "package.json", data: "{}" },
    { name: "package/link/package.json", data: "{}" },
    { name: "package/package.json", type: "2", linkname: "link/package.json" },
    { name: "package/../escape.js", data: "x" },
    { name: "package/PACKAGE.JSON", data: "{}" },
  ]);
  expect(absent).toMatchObject({
    install_scripts: [],
    manifest: null,
    contents: [
      { name: "package.json", path: null },
      { path: "link/package.json" },
      { name: "package/../escape.js", path: null },
      { path: "PACKAGE.JSON" },
    ],
    coverage: { status: "partial", entries: 4 },
  });
  expect(absent.limitations).toEqual(
    expect.arrayContaining([
      NPM_PACKAGE_LIMITATIONS.noManifest,
      NPM_PACKAGE_LIMITATIONS.installInputVariants(
        1,
        "package/PACKAGE.JSON",
        "package.json",
      ),
      NPM_PACKAGE_LIMITATIONS.refusedPaths(2),
      NPM_PACKAGE_LIMITATIONS.otherEntries(1),
    ]),
  );
  const malformed = await inspect([
    { name: "package/package.json", data: "{" },
  ]);
  expect(malformed).toMatchObject({
    manifest: null,
    contents: [{ path: "package.json" }],
    coverage: { status: "partial" },
  });
  expect(malformed.limitations).toContain(
    NPM_PACKAGE_LIMITATIONS.unreadManifest(
      "package/package.json",
      "not-a-json-object",
    ),
  );
});

it.each([
  ["package/PACKAGE.JSON", "package.json"],
  ["package/lib/PACKAGE.JSON", undefined],
  ["package/BINDING.GYP", "binding.gyp"],
  ["package/node_modules/dep/Package.json", "node_modules/dep/package.json"],
])("does not call an empty list complete after %s", async (name, path) => {
  const report = await inspect([manifest({}), { name, data: "{}" }]);
  expect(report.install_scripts).toEqual([]);
  expect(report.coverage.status).toBe(
    path === undefined ? "complete" : "partial",
  );
  if (path !== undefined)
    expect(report.limitations).toContain(
      NPM_PACKAGE_LIMITATIONS.installInputVariants(1, name, path),
    );
});

it("notices a bundled binding.gyp whose folder differs only in case", async () => {
  const dep = "package/node_modules/dep/package.json";
  const build = { name: "package/node_modules/DEP/binding.gyp", data: "{}" };
  const report = await inspect([manifest({}), manifest({}, dep), build]);
  expect(report).toMatchObject({
    install_scripts: [],
    coverage: { status: "partial" },
  });
  expect(report.limitations).toContain(
    NPM_PACKAGE_LIMITATIONS.installInputVariants(
      1,
      build.name,
      "node_modules/dep/binding.gyp",
    ),
  );
});

const scripted = manifest(postinstall("node last.js"));
const renamed = { ...scripted, name: "package/other.json" };
const extension = (type: string, data: string | Buffer, name = "PaxHeader") =>
  ({ name, type, data }) satisfies TarFixtureMember;
const longName = (type: string): TarFixtureMember => ({
  ...extension(type, "package/package.json\0", "././@LongLink"),
  dialect: "gnu",
});

it.each<readonly [string, readonly TarFixtureMember[]]>([
  [
    "a sparse name",
    [
      {
        ...scripted,
        pax: {
          "GNU.sparse.major": "1",
          "GNU.sparse.name": "package/data.bin",
        },
      },
    ],
  ],
  ["a sparse size", [{ ...scripted, pax: { "SCHILY.realsize": "9" } }]],
  [
    "a global path",
    [
      extension("g", paxRecords({ path: "package/other.json" })),
      { name: "package/a", data: "a" },
      scripted,
    ],
  ],
  [
    "a path inside another value",
    [{ ...renamed, pax: { comment: "x\n29 path=package/package.json" } }],
  ],
  [
    "a long name after a pax path",
    [
      extension("x", paxRecords({ path: "package/other.json" })),
      longName("L"),
      renamed,
    ],
  ],
  ["an old GNU long name", [longName("N"), renamed]],
  [
    "a file name that ends in a slash and hides an entry",
    [{ name: "package/dir/", data: tarMembers([scripted]) }],
  ],
  [
    "a long name that ends in a slash and hides an entry",
    [
      { ...longName("L"), data: "package/dir/\0" },
      { name: "package/a", data: tarMembers([scripted]) },
    ],
  ],
  [
    "a link name on a file that hides an entry",
    [{ name: "package/a", linkname: "x", data: tarMembers([scripted]) }],
  ],
  [
    "a pax path with a NUL",
    [{ ...renamed, pax: { path: "package/package.json\0x" } }],
  ],
  ["a pax path of digits", [{ ...scripted, pax: { path: "0" } }]],
])(
  "does not trust a list after %s, which npm reads differently",
  async (_, last) => {
    const report = await inspect([manifest({}), ...last]);
    expect(report).toMatchObject({
      install_scripts: [],
      coverage: { status: "partial" },
    });
    expect(report.limitations).toContain(
      NPM_PACKAGE_LIMITATIONS.differentHeaders(
        last.length === 3 && last[1]?.data === "a" ? 2 : 1,
      ),
    );
  },
);

it.each<readonly [string, TarFixtureMember]>([
  ["an empty pax path", { ...manifest({}), pax: { path: "" } }],
  [
    "a pax path that ends in a slash",
    { ...manifest({}), pax: { path: "package/package.json/" } },
  ],
  ["a link name", { ...manifest({}), linkname: "x" }],
  ["a pax entry type", { ...manifest({}), pax: { type: "Directory" } }],
  ["a pax parser field", { ...manifest({}), pax: { ignore: "1" } }],
])("does not trust a package.json with %s", async (_, last) => {
  const report = await inspect([scripted, last]);
  expect(report.coverage.status).toBe("partial");
});

const signChecksum = (header: Buffer) => {
  const declared = Number.parseInt(header.toString("latin1", 148, 154), 8);
  const highBytes = header.filter((byte) => byte > 127).length;
  header.write((declared - 256 * highBytes).toString(8).padStart(6, "0"), 148);
};

const editedHeader = (edit: (header: Buffer) => void, signed = false) => {
  const bytes = tarMembers([manifest({})]);
  const header = bytes.subarray(0, 512);
  edit(header);
  writeTarChecksum(header);
  if (signed) signChecksum(header);
  return bytes;
};

it.each<readonly [string, Buffer]>([
  [
    "a full-length prefix mark without a prefix",
    editedHeader((header) => header.writeUInt8(65, 475)),
  ],
  [
    "a signed checksum",
    editedHeader((header) => header.write("é/package.json\0", 0), true),
  ],
  [
    "a number form npm refuses",
    editedHeader((header) => header.writeUInt8(0x81, 329)),
  ],
])("does not trust a package.json with %s", async (_, last) => {
  const report = await inspectBytes(
    Buffer.concat([tarMembers([scripted]), last, Buffer.alloc(1024)]),
  );
  expect(report.coverage.status).toBe("partial");
});

it("does not trust a list before a last extension that npm reads differently", async () => {
  const records = paxRecords({
    comment: "y".repeat(499) + tarMembers([scripted]).toString("latin1"),
  });
  const last = tarMembers([extension("g", records, "é")]);
  signChecksum(last.subarray(0, 512));
  const report = await inspectBytes(
    Buffer.concat([tarMembers([manifest({})]), last, Buffer.alloc(1024)]),
  );
  expect(report).toMatchObject({
    install_scripts: [],
    coverage: { status: "partial" },
  });
  expect(report.limitations).toContain(
    NPM_PACKAGE_LIMITATIONS.differentHeaders(1),
  );
});

it("names .gitignore files as npm installs them", async () => {
  const files = [
    "package/.gitignore",
    "package/a/.npmignore",
    "package/a/.gitignore",
    "package/b/.gitignore",
    "package/b/.npmignore",
    "package/c.gitignore",
  ];
  const report = await inspect([
    manifest({}),
    ...files.map((name) => ({ name, data: "x" })),
  ]);
  expect(report.contents.slice(1).map(({ path }) => path)).toEqual([
    ".npmignore",
    "a/.npmignore",
    null,
    "b/.npmignore",
    "b/.npmignore",
    "c.gitignore",
  ]);
  expect(report.contents[1]?.name).toBe("package/.gitignore");
  expect(report.limitations).toContain(
    NPM_PACKAGE_LIMITATIONS.skippedIgnoreFiles(1),
  );
  expect(report.coverage.status).toBe("complete");
});

it("keeps coverage complete after headers that npm reads the same way", async () => {
  const report = await inspect([
    extension("g", paxRecords({ comment: "0123456789abcdef" })),
    { name: "package/x", data: "x", pax: { path: "package/y", mtime: "1.5" } },
    longName("L"),
    renamed,
  ]);
  expect(report.install_scripts).toHaveLength(1);
  expect(report.coverage.status).toBe("complete");
});

it("warns that npm reads past damage where this reader stops", async () => {
  const first = tarMembers([manifest(postinstall("node first.js"))]);
  const last = tarFixture([manifest(postinstall("node last.js"))]);
  const report = await inspectBytes(
    Buffer.concat([first, Buffer.alloc(512, 0x7f), last]),
  );
  expect(commands(report)).toEqual([[".", "node first.js"]]);
  expect(report.coverage.status).toBe("unknown");
  expect(report.limitations).toContain(NPM_PACKAGE_LIMITATIONS.damaged);
});

it("notes a published shrinkwrap and fields that were not read", async () => {
  const report = await inspect([
    { name: "package/PACKAGE.JSON", data: "{}" },
    manifest({ version: undefined, devDependencies: { mocha: "1" } }),
    { name: "package/npm-shrinkwrap.json", data: "{}" },
  ]);
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      NPM_PACKAGE_LIMITATIONS.shrinkwrap,
      NPM_PACKAGE_LIMITATIONS.unreadFields(["version"]),
      NPM_PACKAGE_LIMITATIONS.devDependencies(1),
    ]),
  );
  expect(report.limitations).not.toContain(
    NPM_PACKAGE_LIMITATIONS.installInputVariants(
      1,
      "package/PACKAGE.JSON",
      "package.json",
    ),
  );
});

it("names the control that stops a large archive", async () => {
  const folders = Array.from({ length: 3 }, () => ({
    name: "./",
    type: "5",
  }));
  await expect(
    inspect([...folders, manifest({})], { max_entries: 2 }),
  ).rejects.toMatchObject({
    failure: { limit: { name: "max_entries", lowerBound: 3 } },
  });
  const members = [manifest({}), { name: "package/a", data: "a" }];
  const bytes = gzipTarFixture(members);
  const expanded = gunzipSync(bytes).length;
  await expect(inspectBytes(bytes, { max_entries: 1 })).rejects.toMatchObject({
    failure: { limit: { name: "max_entries", maximum: 1, lowerBound: 2 } },
  });
  await expect(
    inspectBytes(bytes, { max_expanded_bytes: expanded - 1 }),
  ).rejects.toMatchObject({
    failure: { limit: { name: "max_expanded_bytes", maximum: expanded - 1 } },
  });
  await expect(
    inspectBytes(bytes, { max_entries: 2, max_expanded_bytes: expanded }),
  ).resolves.toMatchObject({ coverage: { status: "complete" } });
});

it("refuses a file that is not a tarball and honors cancellation", async () => {
  await expect(inspectBytes(Buffer.from("not a tar"))).rejects.toMatchObject({
    failure: { kind: "unrecognized" },
  });
  const reason = new Error("caller stopped");
  await expect(
    inspectBytes(gzipTarFixture([manifest({})]), {}, AbortSignal.abort(reason)),
  ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
});
