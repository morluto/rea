import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { ZipReader } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { fixtureArtifact } from "../../tests/fixtures/artifactMetadata.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { expectZipPackageShortfall } from "../../tests/support/expectZipPackageShortfall.js";
import { expectZipEnumerationEntryLimit } from "../../tests/support/expectZipEnumerationEntryLimit.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { bufferByteSource } from "../domain/byteSource.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import {
  inspectPythonWheelInputSchema,
  pythonWheelSchema,
  type InspectPythonWheelInput,
} from "../domain/python/wheel.js";
import { ArtifactReaderFailure } from "../resources/index.js";
import {
  PYTHON_WHEEL_FIXTURE_DIST_INFO as DIST_INFO,
  PYTHON_WHEEL_FIXTURE_NAME,
  pythonWheelFixture,
  pythonWheelRecordHash,
} from "./PythonWheel.fixture.js";
import { parsePythonWheel, WHEEL_LIMITATIONS } from "./PythonWheelParser.js";
import { PythonWheelProvider } from "./PythonWheelProvider.js";

const defaults = inspectPythonWheelInputSchema.parse({
  path: `/artifacts/${PYTHON_WHEEL_FIXTURE_NAME}`,
});

const parse = async (
  bytes: Uint8Array,
  input: Partial<InspectPythonWheelInput> = {},
  signal?: AbortSignal,
) => {
  const selected = { ...defaults, ...input };
  return pythonWheelSchema.parse(
    await parsePythonWheel(
      bufferByteSource(bytes),
      fixtureArtifact(selected.path, bytes),
      selected,
      signal,
    ),
  );
};

const stateOf = (
  report: Awaited<ReturnType<typeof parse>>,
  path: string,
): string | undefined =>
  report.contents.find((member) => member.path === path)?.record;

const EXTENSION = "demo_pkg/_speedups.cpython-312-x86_64-linux-gnu.so";

it("reads name components, metadata, tags, entry points and a fully verified RECORD", async () => {
  const report = await parse(await pythonWheelFixture());
  expect(report.filename).toEqual({
    distribution: "demo_pkg",
    version: "1.2.3",
    build: null,
    python_tags: ["cp312"],
    abi_tags: ["cp312"],
    platform_tags: ["manylinux_2_17_x86_64"],
  });
  expect(report.dist_info).toBe(DIST_INFO);
  expect(report.metadata).toMatchObject({
    source: { path: `${DIST_INFO}/METADATA` },
    metadata_version: "2.1",
    name: "demo-pkg",
    version: "1.2.3",
    summary: "A tiny fixture distribution.",
    requires_python: ">=3.9",
    license: null,
    license_expression: "MIT",
    requires_dist: ["requests>=2.0", 'rich; extra == "cli"'],
    provides_extra: ["cli"],
  });
  expect(report.wheel).toMatchObject({
    wheel_version: "1.0",
    generator: "fixture (1.0)",
    root_is_purelib: false,
    build: null,
    tags: ["cp312-cp312-manylinux_2_17_x86_64"],
  });
  expect(report.entry_points).toEqual([
    { group: "console_scripts", name: "demo", value: "demo_pkg.cli:main" },
    {
      group: "demo.plugins",
      name: "extra",
      value: "demo_pkg.plugins:Extra [cli]",
    },
  ]);
  expect(report.record).toMatchObject({
    source: { path: `${DIST_INFO}/RECORD` },
    rows: 7,
    rows_without_member: [],
    rows_without_member_omitted: 0,
    signature_members: [],
  });
  expect(report.record_states).toEqual({
    verified: 6,
    hash_mismatch: 0,
    size_mismatch: 0,
    no_hash: 1,
    unsupported_algorithm: 0,
    not_listed: 0,
    record_signature: 0,
    not_verified: 0,
  });
  expect(stateOf(report, `${DIST_INFO}/RECORD`)).toBe("no-hash");
  expect(report.top_level).toEqual(["demo_pkg"]);
  expect(
    report.contents.find((member) => member.path === EXTENSION),
  ).toMatchObject({ role: "native-extension", record: "verified" });
  const hashed = report.contents
    .filter((member) => member.record === "verified")
    .reduce((total, member) => total + (member.uncompressed_size ?? 0), 0);
  expect(report.coverage).toMatchObject({
    status: "complete",
    entries: 7,
    verified_bytes: hashed,
  });
  expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.tagMismatch);
});

it("keeps every entry point and reports repeated names within a group", async () => {
  const path = `${DIST_INFO}/entry_points.txt`;
  const report = await parse(
    await pythonWheelFixture({
      members: {
        [path]: [
          "[console_scripts]",
          "demo = first:main",
          "demo=second:main",
          "Demo = third:main",
          "[demo.plugins]",
          "demo = plugin:main",
          "[console_scripts]",
          "demo = first:main",
        ].join("\n"),
      },
    }),
  );
  expect(report.entry_points).toEqual([
    { group: "console_scripts", name: "demo", value: "first:main" },
    { group: "console_scripts", name: "demo", value: "second:main" },
    { group: "console_scripts", name: "Demo", value: "third:main" },
    { group: "demo.plugins", name: "demo", value: "plugin:main" },
    { group: "console_scripts", name: "demo", value: "first:main" },
  ]);
  expect(stateOf(report, path)).toBe("verified");
  expect(report.limitations.filter((note) => note.includes(path))).toEqual([
    WHEEL_LIMITATIONS.duplicateEntryPoints(path, { count: 2, firstIndex: 1 }),
  ]);
});

it.each(["console_scripts", "gui_scripts"])(
  "reports a shared launcher name when %s comes first",
  async (first) => {
    const second = first === "gui_scripts" ? "console_scripts" : "gui_scripts";
    const path = `${DIST_INFO}/entry_points.txt`;
    const report = await parse(
      await pythonWheelFixture({
        members: {
          [path]: `[${first}]\nprobe = a:main\n[${second}]\nprobe = b:main\n`,
        },
      }),
    );
    expect(report.entry_points).toEqual([
      { group: first, name: "probe", value: "a:main" },
      { group: second, name: "probe", value: "b:main" },
    ]);
    expect(stateOf(report, path)).toBe("verified");
    expect(report.limitations.filter((note) => note.includes(path))).toEqual([
      expect.stringMatching(
        /both console_scripts and gui_scripts.*entry_points\[1\]/u,
      ),
    ]);
  },
);

it("links launcher names to packaged scripts once per exact match", async () => {
  const path = `${DIST_INFO}/entry_points.txt`;
  const root = "demo_pkg-1.2.3.data/scripts";
  const report = await parse(
    await pythonWheelFixture({
      members: {
        [path]: [
          "[demo.plugins]",
          "plugin = demo:plugin",
          "[gui_scripts]",
          "view = demo:view",
          "[console_scripts]",
          "view = demo:other",
          "run = demo:run",
          "run = demo:repeat",
          "nested = demo:nested",
          "Case = demo:case",
          "foreign = demo:foreign",
        ].join("\n"),
        [`${root}/plugin`]: "",
        [`${root}/run`]: "",
        [`${root}/view`]: "",
        [`${root}/sub/nested`]: "",
        [`${root}/case`]: "",
        "other-1.0.data/scripts/foreign": "",
      },
    }),
  );
  expect(
    report.limitations.filter((note) => note.includes(".data/scripts")),
  ).toEqual([expect.stringMatching(/^2 .*entry_points\[1\].*contents\[8\]/u)]);
  expect(report.entry_points[1]?.name).toBe("view");
  expect(report.contents[8]).toMatchObject({
    path: `${root}/view`,
    record: "verified",
  });
  expect(stateOf(report, path)).toBe("verified");
});

it("verifies deflated members against RECORD with each supported algorithm", async () => {
  const body = new TextEncoder().encode("x = 1\n".repeat(4096));
  const report = await parse(
    await pythonWheelFixture({
      deflate: true,
      members: { "demo_pkg/big.py": body, "demo_pkg/other.py": "y = 2\n" },
      editRecord: (rows) =>
        rows.map(([path, hash, size]) =>
          path === "demo_pkg/big.py"
            ? [path, pythonWheelRecordHash(body, "sha512"), size]
            : path === "demo_pkg/other.py"
              ? [
                  path,
                  pythonWheelRecordHash(
                    new TextEncoder().encode("y = 2\n"),
                    "sha384",
                  ),
                  size,
                ]
              : [path, hash, size],
        ),
    }),
  );
  expect(stateOf(report, "demo_pkg/big.py")).toBe("verified");
  expect(stateOf(report, "demo_pkg/other.py")).toBe("verified");
  expect(report.record_states.verified).toBe(8);
});

it("checks long decimal RECORD sizes even when the member hash agrees", async () => {
  const sizes = new Map([
    ["padded.py", "0000000000000002"],
    ["large.py", "9007199254740991"],
    ["overflow.py", "9007199254740992"],
    ["match.py", "0000000000000001"],
  ]);
  const report = await parse(
    await pythonWheelFixture({
      members: Object.fromEntries([...sizes.keys()].map((name) => [name, "x"])),
      editRecord: (rows) =>
        rows.map(([path, hash, size]) => [path, hash, sizes.get(path) ?? size]),
    }),
  );
  expect(stateOf(report, "padded.py")).toBe("size-mismatch");
  expect(stateOf(report, "large.py")).toBe("size-mismatch");
  expect(stateOf(report, "overflow.py")).toBe("size-mismatch");
  expect(stateOf(report, "match.py")).toBe("verified");
  expect(report.record_states.size_mismatch).toBe(3);
});

it("reports each way a member can disagree with RECORD", async () => {
  const report = await parse(
    await pythonWheelFixture({
      members: { "demo_pkg/unlisted.py": "pass\n" },
      editRecord: (rows) => [
        ...rows.flatMap((row): (readonly [string, string, string])[] => {
          const [path, hash, size] = row;
          if (path === "demo_pkg/__init__.py")
            return [[path, pythonWheelRecordHash(new Uint8Array(3)), size]];
          if (path === "demo_pkg/cli.py") return [[path, hash, "1"]];
          if (path === EXTENSION)
            return [[path, "md5=AAAAAAAAAAAAAAAAAAAAAA", size]];
          if (path === `${DIST_INFO}/WHEEL`) return [[path, "", ""]];
          if (path === "demo_pkg/unlisted.py") return [];
          return [row];
        }),
        ["demo_pkg/removed.py", pythonWheelRecordHash(new Uint8Array(1)), "1"],
      ],
    }),
  );
  expect(stateOf(report, "demo_pkg/__init__.py")).toBe("hash-mismatch");
  expect(stateOf(report, "demo_pkg/cli.py")).toBe("size-mismatch");
  expect(stateOf(report, EXTENSION)).toBe("unsupported-algorithm");
  expect(stateOf(report, `${DIST_INFO}/WHEEL`)).toBe("no-hash");
  expect(stateOf(report, "demo_pkg/unlisted.py")).toBe("not-listed");
  expect(report.record?.rows_without_member).toEqual(["demo_pkg/removed.py"]);
  expect(report.record_states).toEqual({
    verified: 2,
    hash_mismatch: 1,
    size_mismatch: 1,
    no_hash: 2,
    unsupported_algorithm: 1,
    not_listed: 1,
    record_signature: 0,
    not_verified: 0,
  });
  expect(report.coverage.status).toBe("complete");
});

it("checks the hashed byte count when the directory size matches RECORD's hash only", async () => {
  const report = await parse(
    await pythonWheelFixture({
      editRecord: (rows) =>
        rows.map(([path, hash]) => [path, hash, ""] as const),
    }),
  );
  expect(report.record_states.verified).toBe(6);
});

it("stops hashing at max_verified_bytes and reports the members left unverified", async () => {
  const bytes = await pythonWheelFixture();
  const complete = await parse(bytes);
  const first = complete.contents[0]!;
  const report = await parse(bytes, {
    max_verified_bytes: first.uncompressed_size ?? 0,
  });
  expect(stateOf(report, first.path)).toBe("verified");
  expect(report.record_states).toMatchObject({ verified: 1, not_verified: 5 });
  expect(report.coverage).toMatchObject({
    status: "partial",
    verified_bytes: first.uncompressed_size,
  });
  expect(report.limitations).toContain(
    WHEEL_LIMITATIONS.verificationStopped(5, first.uncompressed_size ?? 0),
  );
});

it("hashes nothing when max_verified_bytes is 0 and still reports directory size mismatches", async () => {
  const report = await parse(
    await pythonWheelFixture({
      editRecord: (rows) =>
        rows.map(([path, hash, size]) =>
          path === "demo_pkg/cli.py" ? [path, hash, "1"] : [path, hash, size],
        ),
    }),
    { max_verified_bytes: 0 },
  );
  expect(report.record_states).toMatchObject({
    verified: 0,
    size_mismatch: 1,
    not_verified: 5,
    no_hash: 1,
  });
  expect(report.coverage).toMatchObject({
    status: "partial",
    verified_bytes: 0,
  });
  expect(report.limitations).toContain(WHEEL_LIMITATIONS.verificationSkipped);
});

it("inventories a wheel without RECORD and verifies nothing", async () => {
  const report = await parse(
    await pythonWheelFixture({
      record: null,
      members: { ".//orphan/data.txt": "data" },
    }),
  );
  expect(report.record).toBeNull();
  expect(report.metadata?.name).toBe("demo-pkg");
  expect(report.top_level).toEqual(["demo_pkg"]);
  expect(stateOf(report, "/orphan/data.txt")).toBe("not-verified");
  expect(report.record_states).toMatchObject({ verified: 0, not_verified: 7 });
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      WHEEL_LIMITATIONS.missingMember(`${DIST_INFO}/RECORD`),
      WHEEL_LIMITATIONS.noRecord,
    ]),
  );
});

it("inventories a ZIP with no .dist-info directory and leaves metadata unknown", async () => {
  const report = await parse(
    await pythonWheelFixture({
      record: null,
      members: {
        [`${DIST_INFO}/METADATA`]: null,
        [`${DIST_INFO}/WHEEL`]: null,
        [`${DIST_INFO}/entry_points.txt`]: null,
      },
    }),
  );
  expect(report).toMatchObject({
    dist_info: null,
    metadata: null,
    wheel: null,
    record: null,
    entry_points: [],
  });
  expect(report.contents).toHaveLength(3);
  expect(report.limitations).toContain(WHEEL_LIMITATIONS.noDistInfo);
});

it.each([
  { version: "2.3", include: false, missing: false },
  { version: "2.4", include: true, missing: false },
  { version: "2.4", include: false, missing: true },
  { version: "2.10", include: false, missing: true },
])(
  "checks declared wheel licenses for metadata $version with the nested file present: $include",
  async ({ version, include, missing }) => {
    const nested = `${DIST_INFO}/licenses/vendor/COPYING`;
    const bytes = await pythonWheelFixture({
      members: {
        [`${DIST_INFO}/METADATA`]: `Metadata-Version: ${version}
Name: demo-pkg
Version: 1.2.3
License-File: LICENSE
license-file: vendor/COPYING
License-File: vendor/COPYING

License-File: body-only
`,
        [`${DIST_INFO}/licenses/LICENSE`]: "license",
        [`${DIST_INFO}/vendor/COPYING`]: "wrong directory",
        [nested]: include ? "required file" : null,
      },
    });
    const report = await parse(bytes);
    expect(report.record?.rows_without_member).toEqual([]);
    expect(report.metadata?.name).toBe("demo-pkg");
    expect(
      report.limitations.filter((line) => line.includes("License-File")),
    ).toEqual(
      missing
        ? [
            WHEEL_LIMITATIONS.missingLicenses(`${DIST_INFO}/licenses/`, [
              "vendor/COPYING",
            ]),
          ]
        : [],
    );
  },
);

it("unfolds License-File paths without collapsing spaces in the ZIP name", async () => {
  const root = `${DIST_INFO}/licenses/`;
  const longPath = `vendor/${"a".repeat(62)}/COPYING`;
  const bytes = await pythonWheelFixture({
    members: {
      [`${DIST_INFO}/METADATA`]: [
        "Metadata-Version: 2.4",
        "Name: demo-pkg",
        "Version: 1.2.3",
        "License-File: ",
        ` ${longPath}`,
        "License-File: vendor/Third",
        " Party.txt",
        "license-file: two",
        "  spaces.txt",
        "License-File: one",
        "  space.txt",
        "License-File: one  space.txt",
        "License-File: vendor/PRESENT ",
        "License-File: vendor/MISSING\u00a0",
      ].join("\r\n"),
      [`${root}${longPath}`]: "present",
      [`${root}vendor/Third Party.txt`]: "present",
      [`${root}two  spaces.txt`]: "present",
      [`${root}one space.txt`]: "different path",
      [`${root}vendor/PRESENT `]: "matching path",
      [`${root}vendor/MISSING`]: "different path",
    },
  });
  const report = await parse(bytes);
  expect(
    report.limitations.filter((line) => line.includes("License-File")),
  ).toEqual([
    WHEEL_LIMITATIONS.missingLicenses(root, [
      "one  space.txt",
      "vendor/MISSING\u00a0",
    ]),
  ]);
});

it("decodes no metadata when more than one .dist-info directory is present", async () => {
  const report = await parse(
    await pythonWheelFixture({
      members: { "other-9.9.dist-info/METADATA": "Name: other\n" },
    }),
  );
  expect(report).toMatchObject({
    dist_info: null,
    metadata: null,
    record: null,
  });
  expect(report.limitations).toContain(
    WHEEL_LIMITATIONS.ambiguousDistInfo([DIST_INFO, "other-9.9.dist-info"]),
  );
  const vendored = await parse(
    await pythonWheelFixture({
      members: { "demo_pkg/_vendor/x-1.0.dist-info/METADATA": "Name: x\n" },
    }),
  );
  expect(vendored.dist_info).toBe(DIST_INFO);
});

it("reports absent and blank required headers even when METADATA matches RECORD", async () => {
  const path = `${DIST_INFO}/METADATA`;
  const report = await parse(
    await pythonWheelFixture({
      members: {
        [path]:
          "Name: \t\nRequires-Dist: demo-dep\n\nVersion: 1.2.3\nName: body\n",
      },
    }),
  );
  expect(stateOf(report, path)).toBe("verified");
  expect(report.metadata).toMatchObject({
    metadata_version: null,
    name: null,
    version: null,
    requires_dist: ["demo-dep"],
  });
  expect(report.limitations).toContain(
    WHEEL_LIMITATIONS.missingRequiredFields(path, [
      "metadata-version",
      "name",
      "version",
    ]),
  );
});

it.each(["", "Wheel-Version: \t\n"])(
  "reports missing Wheel-Version with %j despite matching tags and RECORD",
  async (header) => {
    const path = `${DIST_INFO}/WHEEL`;
    const tag = "cp312-cp312-manylinux_2_17_x86_64";
    const report = await parse(
      await pythonWheelFixture({
        members: {
          [path]: `${header}Root-Is-Purelib: false\nTag: ${tag}\n\nWheel-Version: 1.0\n`,
        },
      }),
    );
    expect(stateOf(report, path)).toBe("verified");
    expect(report.wheel).toMatchObject({ wheel_version: null, tags: [tag] });
    expect(report.limitations).toContain(
      WHEEL_LIMITATIONS.missingRequiredFields(path, ["wheel-version"]),
    );
  },
);

it("distinguishes repeated required headers from missing ones", async () => {
  const path = `${DIST_INFO}/METADATA`;
  const report = await parse(
    await pythonWheelFixture({
      members: {
        [path]: "Metadata-Version: 2.1\nName: first\nnAME: second\n",
        [`${DIST_INFO}/WHEEL`]: "Wheel-Version: 1.0\nwheel-version: 1.1\n",
      },
    }),
  );
  expect(report.limitations).toContain(
    WHEEL_LIMITATIONS.repeatedFields(path, ["name"]),
  );
  expect(report.limitations).toContain(
    WHEEL_LIMITATIONS.missingRequiredFields(path, ["version"]),
  );
  const wheel = `${DIST_INFO}/WHEEL`;
  expect(report.limitations).toContain(
    WHEEL_LIMITATIONS.repeatedFields(wheel, ["wheel-version"]),
  );
  expect(report.limitations).not.toContain(
    WHEEL_LIMITATIONS.missingRequiredFields(wheel, ["wheel-version"]),
  );
});

it("reports undecodable, repeated and unparsed metadata without guessing values", async () => {
  const report = await parse(
    await pythonWheelFixture({
      members: {
        [`${DIST_INFO}/METADATA`]:
          "Name: one\nName: two\nVersion: 1.2.3\nnot a field\n",
        [`${DIST_INFO}/WHEEL`]: Uint8Array.from([0xff, 0xfe, 0x00]),
      },
    }),
  );
  expect(report.metadata).toMatchObject({ name: null, version: "1.2.3" });
  expect(report.wheel).toBeNull();
  expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.noTags);
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      WHEEL_LIMITATIONS.repeatedFields(`${DIST_INFO}/METADATA`, ["name"]),
      WHEEL_LIMITATIONS.unparsedLines(`${DIST_INFO}/METADATA`, 1),
      WHEEL_LIMITATIONS.notUtf8(`${DIST_INFO}/WHEEL`),
    ]),
  );
  expect(stateOf(report, `${DIST_INFO}/WHEEL`)).toBe("verified");
});

it("stops folding wheel headers at malformed lines and resumes at the next field", async () => {
  const report = await parse(
    await pythonWheelFixture({
      members: {
        [`${DIST_INFO}/METADATA`]:
          "Name: demo-pkg\nBad Header: x\n orphan\n\tmore\nSummary: first\n second\n",
        [`${DIST_INFO}/WHEEL`]:
          "Tag: cp312-cp312-manylinux_2_17_x86_64\r\nmissing colon\r\n\torphan\r\n",
      },
    }),
  );
  expect(report.metadata).toMatchObject({
    name: "demo-pkg",
    summary: "first\nsecond",
  });
  expect(report.wheel?.tags).toEqual(["cp312-cp312-manylinux_2_17_x86_64"]);
  expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.tagMismatch);
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      WHEEL_LIMITATIONS.unparsedLines(`${DIST_INFO}/METADATA`, 3),
      WHEEL_LIMITATIONS.unparsedLines(`${DIST_INFO}/WHEEL`, 2),
    ]),
  );
});

it.each(["", "Tag:  \t\n"])(
  "reports no usable compatibility tags in a decoded WHEEL with %j",
  async (field) => {
    const report = await parse(
      await pythonWheelFixture({
        members: { [`${DIST_INFO}/WHEEL`]: `Wheel-Version: 1.0\n${field}` },
      }),
    );
    expect(report.wheel).toMatchObject({ wheel_version: "1.0", tags: [] });
    expect(report.limitations).toContain(WHEEL_LIMITATIONS.noTags);
    expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.tagMismatch);
  },
);

it.each([
  ["other-1.2.3.dist-info", true, false],
  ["demo_pkg-1.2.3rc1.dist-info", false, true],
  ["other-1.2.3+cpu.dist-info", true, true],
  ["Demo.Pkg-1.02.3.0.dist-info", false, false],
  ["demo_pkg-1..3.dist-info", false, false],
  ["demo-pkg-1.2.4.dist-info", false, false],
] as const)(
  "checks the identity of %s against METADATA independently of RECORD",
  async (distInfo, nameMismatch, versionMismatch) => {
    const report = await parse(await pythonWheelFixture({ distInfo }));
    expect(report.dist_info).toBe(distInfo);
    expect(report.metadata).toMatchObject({
      name: "demo-pkg",
      version: "1.2.3",
    });
    expect(report.record_states).toMatchObject({
      verified: 6,
      hash_mismatch: 0,
    });
    expect(report.coverage.status).toBe("complete");
    expect(
      report.limitations.includes(WHEEL_LIMITATIONS.distInfoNameMismatch),
    ).toBe(nameMismatch);
    expect(
      report.limitations.includes(WHEEL_LIMITATIONS.distInfoVersionMismatch),
    ).toBe(versionMismatch);
    expect(report.limitations).not.toContain(
      WHEEL_LIMITATIONS.distributionMismatch,
    );
    expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.versionMismatch);
  },
);

it("does not choose between conflicting Version fields for a directory comparison", async () => {
  const report = await parse(
    await pythonWheelFixture({
      members: {
        [`${DIST_INFO}/METADATA`]:
          "Metadata-Version: 2.1\nName: demo-pkg\nVersion: 1\nVersion: 2\n",
      },
    }),
  );
  expect(report.metadata?.version).toBeNull();
  expect(report.limitations).not.toContain(
    WHEEL_LIMITATIONS.distInfoVersionMismatch,
  );
});

it("flags a renamed distribution even when the tags and RECORD still match", async () => {
  const bytes = await pythonWheelFixture();
  const report = await parse(bytes, {
    path: `/artifacts/${PYTHON_WHEEL_FIXTURE_NAME.replace("demo_pkg", "demopkg")}`,
  });
  expect(report.filename?.distribution).toBe("demopkg");
  expect(report.metadata?.name).toBe("demo-pkg");
  expect(report.limitations).toContain(WHEEL_LIMITATIONS.distributionMismatch);
  expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.tagMismatch);
  expect(report.coverage.status).toBe("complete");
  expect(report.record_states.hash_mismatch).toBe(0);
});

it.each([
  ["1.2.4", "1.2.3", true],
  ["1.2", "1.2.0.1", true],
  ["9007199254740992", "9007199254740993", true],
  ["01.002.0.0", "1.2", false],
  ["0", "00.0", false],
  ["1.2", "1.2rc1", true],
  ["1.2a2", "1.2b2", true],
  ["1.2rc1", "1.2rc2", true],
  ["1.2", "1.2.post0", true],
  ["1.2", "1.2.dev0", true],
  ["1.2", "1!1.2", true],
  ["1.2rc1.post2.dev3+cpu", "1.2rc1.post2.dev4+cpu", true],
  ["1.2rc9007199254740992", "1.2rc9007199254740993", true],
  ["1.2rc1", "v0!1.2.0-Preview_01", false],
  ["1.2.post1", "1.2-01", false],
  ["1.2a0.post0.dev0", "1.2alpha.rev.dev", false],
  ["1!1.2b2+cpu.1", "01!1.2Beta02+CPU_01", false],
  ["1.2", "1..2rc1", false],
  ["1.2", "1.2rc1junk", false],
  ["1.2", "1.2.dev1.post1", false],
  ["1.2", "1.2rc1+cpu..1", false],
  ["1.3+local", "1.2", true],
  ["1.2+cpu", "1.2", true],
  ["1.2", "1.2+cpu", true],
  ["1.2+cpu", "1.2+cu124", true],
  ["1.2+cpu", "1.2+cpu.0", true],
  ["1.2+01a", "1.2+1a", true],
  ["1.2+9007199254740992", "1.2+9007199254740993", true],
  ["1.2.0+CPU.01.x", "1.02+cpu-1_X", false],
  ["1.2+cpu", "1.3+cpu..1", false],
  ["1.2+cpu", "1.3+", false],
  ["1.2+cpu", "1.3rc1+cpu", true],
  ["1.3", "1..2", false],
] as const)(
  "compares wheel version %s with METADATA Version %s",
  async (named, declared, mismatch) => {
    const bytes = await pythonWheelFixture({
      members: {
        [`${DIST_INFO}/METADATA`]: `Metadata-Version: 2.1\nName: demo-pkg\nVersion: ${declared}\n`,
      },
    });
    const report = await parse(bytes, {
      path: `/artifacts/${PYTHON_WHEEL_FIXTURE_NAME.replace("1.2.3", named)}`,
    });
    expect(report.filename?.version).toBe(named);
    expect(report.metadata?.version).toBe(declared);
    expect(report.limitations.includes(WHEEL_LIMITATIONS.versionMismatch)).toBe(
      mismatch,
    );
    expect(report.coverage.status).toBe("complete");
    expect(report.record_states).toMatchObject({
      verified: 6,
      hash_mismatch: 0,
    });
  },
);

it("compares distribution names after folding case and runs of separators", async () => {
  const bytes = await pythonWheelFixture({
    members: {
      [`${DIST_INFO}/METADATA`]:
        "Metadata-Version: 2.1\nName: Demo.-_Pkg\nVersion: 1.2.3\n",
    },
  });
  const report = await parse(bytes, {
    path: `/artifacts/${PYTHON_WHEEL_FIXTURE_NAME.replace("demo_pkg", "DEMO.pkg")}`,
  });
  expect(report.filename?.distribution).toBe("DEMO.pkg");
  expect(report.metadata?.name).toBe("Demo.-_Pkg");
  expect(report.limitations).not.toContain(
    WHEEL_LIMITATIONS.distributionMismatch,
  );
});

it("does not guess a distribution when the Name header is ambiguous", async () => {
  const bytes = await pythonWheelFixture({
    members: {
      [`${DIST_INFO}/METADATA`]:
        "Metadata-Version: 2.1\nName: one\nName: two\nVersion: 1.2.3\n",
    },
  });
  const report = await parse(bytes);
  expect(report.metadata?.name).toBeNull();
  expect(report.limitations).not.toContain(
    WHEEL_LIMITATIONS.distributionMismatch,
  );
});

it.each([
  ["7", "8", true],
  ["007a", "7a", false],
  ["7a", "7A", true],
  ["9007199254740992", "9007199254740993", true],
] as const)(
  "compares wheel build %s in the file name with Build %s without changing either spelling",
  async (named, declared, mismatch) => {
    const bytes = await pythonWheelFixture({
      members: {
        [`${DIST_INFO}/WHEEL`]: `Wheel-Version: 1.0\nRoot-Is-Purelib: false\nBuild: ${declared}\nTag: py3-none-any\n`,
      },
    });
    const report = await parse(bytes, {
      path: `/artifacts/demo_pkg-1.2.3-${named}-py3-none-any.whl`,
    });
    expect(report.filename?.build).toBe(named);
    expect(report.wheel?.build).toBe(declared);
    expect(report.limitations.includes(WHEEL_LIMITATIONS.buildMismatch)).toBe(
      mismatch,
    );
    expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.tagMismatch);
    expect(report.coverage.status).toBe("complete");
  },
);

it("does not choose a repeated Build field for comparison with the file name", async () => {
  const bytes = await pythonWheelFixture({
    members: {
      [`${DIST_INFO}/WHEEL`]:
        "Wheel-Version: 1.0\nRoot-Is-Purelib: false\nBuild: 8\nBuild: 9\nTag: py3-none-any\n",
    },
  });
  const report = await parse(bytes, {
    path: "/artifacts/demo_pkg-1.2.3-7-py3-none-any.whl",
  });
  expect(report.wheel?.build).toBeNull();
  expect(report.limitations).toContain(
    WHEEL_LIMITATIONS.repeatedFields(`${DIST_INFO}/WHEEL`, ["build"]),
  );
  expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.buildMismatch);
});

it("compares expanded wheel tags without losing their original spelling", async () => {
  const tags = ["py2-NONE-Any", "Py3-none-ANY", "py3-none-any"];
  const bytes = await pythonWheelFixture({
    members: {
      [`${DIST_INFO}/WHEEL`]: `Wheel-Version: 1.0\n${tags.map((tag) => `Tag: ${tag}\n`).join("")}`,
    },
  });
  const report = await parse(bytes, {
    path: "/artifacts/demo_pkg-1.2.3-PY2.py3-None-any.whl",
  });
  expect(report.filename?.python_tags).toEqual(["PY2", "py3"]);
  expect(report.wheel?.tags).toEqual(tags);
  expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.noTags);
  expect(report.limitations).not.toContain(WHEEL_LIMITATIONS.tagMismatch);
});

it("reports file name tags that differ from WHEEL and a name that is not a wheel's", async () => {
  const bytes = await pythonWheelFixture();
  const mismatched = await parse(bytes, {
    path: "/artifacts/demo_pkg-1.2.3-py3-none-any.whl",
  });
  expect(mismatched.limitations).toContain(WHEEL_LIMITATIONS.tagMismatch);
  const renamed = await parse(bytes, { path: "/artifacts/download.bin" });
  expect(renamed.filename).toBeNull();
  expect(renamed.metadata?.name).toBe("demo-pkg");
  expect(renamed.limitations).toContain(WHEEL_LIMITATIONS.notAWheelName);
  expect(renamed.limitations).not.toContain(WHEEL_LIMITATIONS.tagMismatch);
});

it("gives RECORD signature members their own state, since RECORD does not list them", async () => {
  const signatures = [`${DIST_INFO}/RECORD.jws`, `${DIST_INFO}/RECORD.p7s`];
  const report = await parse(
    await pythonWheelFixture({
      members: Object.fromEntries(signatures.map((path) => [path, "{}"])),
      editRecord: (rows) => rows.filter(([path]) => !signatures.includes(path)),
    }),
  );
  expect(report.record?.signature_members).toEqual(signatures);
  expect(signatures.map((path) => stateOf(report, path))).toEqual([
    "record-signature",
    "record-signature",
  ]);
  expect(report.record_states).toMatchObject({
    verified: 6,
    not_listed: 0,
    record_signature: 2,
  });
  expect(report.limitations).toContain(
    WHEEL_LIMITATIONS.signatures(signatures),
  );
  const elsewhere = await parse(
    await pythonWheelFixture({
      members: { "demo_pkg/RECORD.jws": "{}" },
      editRecord: (rows) =>
        rows.filter(([path]) => path !== "demo_pkg/RECORD.jws"),
    }),
  );
  expect(stateOf(elsewhere, "demo_pkg/RECORD.jws")).toBe("not-listed");
  expect(elsewhere.record?.signature_members).toEqual([]);
});

it("omits padding-only RECORD digests before matching member paths", async () => {
  const report = await parse(
    await pythonWheelFixture({
      editRecord: (rows) => [
        ["demo_pkg/cli.py", "sha256===", ""],
        ["removed.py", "sha256==", ""],
        ...rows,
      ],
    }),
  );
  expect(stateOf(report, "demo_pkg/cli.py")).toBe("verified");
  expect(report.record).toMatchObject({ rows: 7, rows_without_member: [] });
  expect(report.limitations).toContain(
    WHEEL_LIMITATIONS.malformedRecordRows(2),
  );
  expect(report.limitations).not.toContain(
    WHEEL_LIMITATIONS.duplicateRecordRows(1),
  );
});

it("counts malformed and repeated RECORD rows", async () => {
  const report = await parse(
    await pythonWheelFixture({
      editRecord: (rows) => [
        ...rows,
        rows[0]!,
        ["only-two-fields", "sha256=AAAA", ""].slice(
          0,
          2,
        ) as unknown as readonly [string, string, string],
      ],
    }),
  );
  expect(report.record?.rows).toBe(8);
  expect(report.record_states.verified).toBe(6);
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      WHEEL_LIMITATIONS.malformedRecordRows(1),
      WHEEL_LIMITATIONS.duplicateRecordRows(1),
    ]),
  );
});

it("matches a RECORD row against the stored member name or its logical path", async () => {
  const report = await parse(
    await pythonWheelFixture({
      members: {
        "./demo_pkg/dotted.py": "a = 1\n",
        "./demo_pkg/logical.py": "b = 2\n",
      },
      editRecord: (rows) =>
        rows.map((row) =>
          row[0] === "./demo_pkg/logical.py"
            ? (["demo_pkg/logical.py", row[1], row[2]] as const)
            : row,
        ),
    }),
  );
  expect(
    report.contents
      .filter(({ path }) => /dotted|logical/u.test(path))
      .map(({ name, path, record }) => [name, path, record]),
  ).toEqual([
    ["./demo_pkg/dotted.py", "demo_pkg/dotted.py", "verified"],
    ["./demo_pkg/logical.py", "demo_pkg/logical.py", "verified"],
  ]);
  expect(report.record?.rows_without_member).toEqual([]);
  expect(report.record_states.not_listed).toBe(0);
});

it("bounds the rows that name no member by max_entries and counts the rest", async () => {
  const stale = Array.from(
    { length: 40 },
    (_, index) => [`gone/${String(index)}.py`, "", ""] as const,
  );
  const bytes = await pythonWheelFixture({
    editRecord: (rows) => [...rows, ...stale, stale[0]!],
  });
  const report = await parse(bytes, { max_entries: 16 });
  expect(report.record).toMatchObject({
    rows: 7 + 41,
    rows_without_member: stale.slice(0, 16).map(([path]) => path),
    rows_without_member_omitted: 24,
  });
  expect(report.record_states.verified).toBe(6);
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      WHEEL_LIMITATIONS.rowsWithoutMemberOmitted(24, 16),
      WHEEL_LIMITATIONS.duplicateRecordRows(1),
    ]),
  );
});

it("refuses a metadata member above max_metadata_bytes with its required size", async () => {
  const bytes = await pythonWheelFixture();
  const failure: unknown = await parse(bytes, { max_metadata_bytes: 8 }).catch(
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(ParseFailureError);
  expect(failure).toMatchObject({
    failure: {
      kind: "limit",
      limit: { name: "max_metadata_bytes", maximum: 8 },
    },
  });
});

it("stops ZIP enumeration at the entry budget and reports the declared total", async () => {
  const bytes = await pythonWheelFixture({
    members: Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `demo_pkg/m${String(index)}.py`,
        "x",
      ]),
    ),
  });
  await expectZipEnumerationEntryLimit(bytes, (maximum) =>
    parse(bytes, { max_entries: maximum }),
  );
});

it("verifies a member whose local header omits its CRC32", async () => {
  const path = "demo_pkg/cli.py";
  const text = "x = 1\n";
  const bytes = Buffer.from(
    await pythonWheelFixture({ members: { [path]: text } }),
  );
  const local = bytes.indexOf(path) - 30;
  const central = bytes.lastIndexOf(path) - 46;
  bytes.writeUInt16LE(0, local + 6);
  bytes.writeUInt16LE(0, central + 8);
  bytes.writeUInt32LE(0, local + 14);
  bytes.writeUInt32LE(text.length, local + 18);
  bytes.writeUInt32LE(text.length, local + 22);
  expect(stateOf(await parse(bytes), path)).toBe("verified");
});

it("fails without partial success when a member's data does not match its checksum", async () => {
  const bytes = Buffer.from(
    await pythonWheelFixture({
      members: { "demo_pkg/cli.py": "AAAAAAAAAAAAAAAA" },
    }),
  );
  const at = bytes.indexOf(Buffer.from("AAAAAAAAAAAAAAAA"));
  bytes.write("BBBBBBBBBBBBBBBB", at);
  const failure: unknown = await parse(bytes).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ParseFailureError);
  expect(failure).toMatchObject({ failure: { kind: "malformed" } });
});

it("refuses a member that expands beyond the size the directory declares", async () => {
  const bytes = await pythonWheelFixture();
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (!entry.directory && entry.filename === EXTENSION)
          entry.getData = (async (sink: WritableStream<Uint8Array>) => {
            const writer = sink.getWriter();
            await writer
              .write(new Uint8Array(entry.uncompressedSize + 1))
              .catch(() => undefined);
            throw new TypeError("Invalid state: WritableStream is closed");
          }) as typeof entry.getData;
        yield entry;
      }
      return true;
    });
  try {
    const failure: unknown = await parse(bytes).catch(
      (cause: unknown) => cause,
    );
    expect(failure).toBeInstanceOf(ParseFailureError);
    expect(failure).toMatchObject({
      failure: {
        kind: "malformed",
        detail: expect.stringContaining("expands beyond its declared 4-byte"),
      },
    });
  } finally {
    enumeration.mockRestore();
  }
});

it("refuses bytes that are not a ZIP as another format", async () => {
  const failure: unknown = await parse(Buffer.from("not a zip archive")).catch(
    (cause: unknown) => cause,
  );
  expect(failure).toMatchObject({
    constructor: ParseFailureError,
    failure: { kind: "unrecognized" },
  });
});

it("distinguishes incomplete ZIP records from a missing directory at an entry boundary", async () => {
  await expectZipPackageShortfall("python-wheel", parse);
});

it.each(["P", "PK", "PK\x03", "PK\x07"])(
  "reports a ZIP signature cut inside %j as a truncated header",
  async (signature) => {
    const bytes = Buffer.from(signature, "latin1");
    const failure: unknown = await parse(bytes).catch(
      (cause: unknown) => cause,
    );
    expect(failure).toMatchObject({
      constructor: ParseFailureError,
      failure: {
        kind: "truncated",
        format: "python-wheel",
        detail: "Python wheel ends inside its four-byte ZIP signature.",
        offset: 0,
        field: "header",
        extent: {
          availableBytes: bytes.length,
          requiredBytes: 4,
        },
      },
    });
  },
);

it("keeps a short retained prefix of a longer file unrecognized", async () => {
  const bytes = Buffer.from("PK example");
  const failure: unknown = await parsePythonWheel(
    bufferByteSource(bytes, 2),
    fixtureArtifact(defaults.path, bytes),
    defaults,
  ).catch((cause: unknown) => cause);
  expect(failure).toMatchObject({
    constructor: ParseFailureError,
    failure: { kind: "unrecognized", format: "python-wheel" },
  });
});

it("keeps a non-ZIP short prefix unrecognized", async () => {
  for (const bytes of [Buffer.from("PKX"), Buffer.from("XY")]) {
    const failure: unknown = await parse(bytes).catch(
      (cause: unknown) => cause,
    );
    expect(failure).toMatchObject({
      constructor: ParseFailureError,
      failure: { kind: "unrecognized", format: "python-wheel" },
    });
  }
});

it("reports unknown coverage when the central directory leaves bytes unaccounted", async () => {
  const packed = Buffer.from(await pythonWheelFixture());
  const eocd = packed.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const directory = packed.readUInt32LE(eocd + 16);
  const hidden = Buffer.alloc(64, 0x41);
  const bytes = Buffer.concat([
    packed.subarray(0, directory),
    hidden,
    packed.subarray(directory),
  ]);
  bytes.writeUInt32LE(directory + hidden.length, eocd + hidden.length + 16);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("unknown");
  expect(report.record_states.verified).toBe(6);
  expect(
    report.limitations.some((line) =>
      line.includes("does not account for 64 byte"),
    ),
  ).toBe(true);
});

it("reports unknown coverage for bytes appended after the EOCD", async () => {
  const packed = Buffer.from(await pythonWheelFixture());
  const bytes = Buffer.concat([packed, Buffer.alloc(64, 0xaa)]);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("unknown");
  expect(report.record_states.verified).toBe(6);
  expect(
    report.limitations.some((line) =>
      line.includes(
        `does not account for 64 byte(s) in 1 range(s) after the central directory records, first at offset ${String(packed.length)}`,
      ),
    ),
  ).toBe(true);
});

it("reports cancellation during member hashing with the caller's reason", async () => {
  const bytes = await pythonWheelFixture({ deflate: true });
  const source = bufferByteSource(bytes);
  const controller = new AbortController();
  controller.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  let zipSignal: AbortSignal | undefined;
  let interrupted = false;
  const reason = { source: "caller-request", operation: "cancel" };
  const readRange = (offset: number, length: number) => {
    const read = source.readRange(offset, length);
    if (zipSignal !== undefined && !controller.signal.aborted) {
      controller.abort(reason);
      interrupted = zipSignal.aborted;
    }
    return read;
  };
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (!entry.directory && entry.filename === EXTENSION) {
          const getData = entry.getData.bind(entry);
          entry.getData = (writer, options) => {
            zipSignal = options?.signal;
            return getData(writer, options);
          };
        }
        yield entry;
      }
      return true;
    });
  try {
    const failure: unknown = await parsePythonWheel(
      { ...source, readRange },
      fixtureArtifact(defaults.path, bytes),
      defaults,
      controller.signal,
    ).catch((cause: unknown) => cause);
    expect(interrupted).toBe(true);
    expect(failure).toBeInstanceOf(ArtifactReaderFailure);
    expect(failure).toMatchObject({ reason: "cancelled" });
    expect((failure as ArtifactReaderFailure).cancellation?.reason).toBe(
      reason,
    );
  } finally {
    enumeration.mockRestore();
  }
});

it("reads a wheel file through the provider and names the budget that stopped it", async () => {
  const root = await createTestTempDirectory("rea-wheel-provider-");
  const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
  const bytes = await pythonWheelFixture();
  await writeFile(path, bytes);
  const provider = closedAfterTest(new PythonWheelProvider());
  const read = await provider.inspect(
    inspectPythonWheelInputSchema.parse({ path }),
  );
  if (!read.ok) throw read.error;
  expect(read.value).toMatchObject({
    artifact: { path, bytes: bytes.length },
    record_states: { verified: 6 },
  });
  const refused = await provider.inspect(
    inspectPythonWheelInputSchema.parse({ path, max_metadata_bytes: 8 }),
  );
  if (refused.ok) throw new Error("expected the metadata budget refusal");
  expect(projectAnalysisError(refused.error)).toMatchObject({
    code: "resource_constraint",
    details: {
      limit: {
        control_kind: "parameter",
        parameter: "max_metadata_bytes",
        effective_value: 8,
        minimum: 1,
        maximum: 16 * 1024 * 1024,
      },
    },
  });
});
